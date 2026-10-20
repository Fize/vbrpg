# 回合时限与 AI 托管

现在没有「一个人不动手怎么办」的规则：整局只靠 30 分钟无人推进就作废兜底，等于一个人关掉页面
就把这张桌子废了。这一轮把三件事做完：**每个真人席位 10 分钟时限**、**超时后征得人类同意再把席位
换成 AI**、**依次发言（讨论与投票同样一席一问）**。单局不设总时限。

## Goal

- 真人席位被问到时 10 分钟内不动作 → 走征询流程；AI 席位完全不计时。
- 征询：问该局所有仍持真人席位的账号（含已出局者）。30 秒内**无人应答 → 结束对局**；
  任意一人**拒绝 → 结束对局**；至少一人同意且无人拒绝 → 托管该席位。
- 该局已经没有任何真人席位 → 改为问在场观众；同样 30 秒；没有观众 → 直接结束。
- 托管 = 该席位换成一个**新的随机 AI**（新人格），人类此前说过的话就是它的历史，
  之后与其它 AI 席位完全同一套上下文与动作约束，对局照常往下走。
- 推进顺序：描述、讨论、投票全部「一次只问一个席位」，按席位顺序；各自时钟独立。
- 模型调用失败：指数退避重试，最多 5 次；5 次都失败 → 对局 `paused`（不结束、不丢进度）。
- 原来的 30 分钟全局作废（`expireIdle` / `MATCH_IDLE_TIMEOUT_MS`）下线：它与「单局不设时间上限」冲突，
  其用途被上面两条覆盖。

## Approach

1. **依次发言**（`games/undercover.ts`）：`discussWaiting` 只问「本轮还没说过的第一个在世席位」，
   `voteWaiting` 只问「还没投票的第一个在世席位」。轮次推进仍按「所有在世席位都轮到过一轮」。
   `skipDiscussion` 仍然只作用于当前席位。
2. **时钟**：复用 `game_instances.updated_at`（每次状态推进都会写），它就是「当前等待点开始的时间」，
   不加新列。`claimAiTurn` / `releaseAiTurn` 不碰 `updated_at`，不会重置时钟。
3. **迁移 `0008_turn_timeout_takeover`**：
   - `game_instances.last_viewed_at timestamptz`：有人在读这局时节流更新（同一局一分钟最多一次写），
     用来判断「有没有观众」。
   - `seat_takeover_requests`：一次征询一行（席位、受众 `players|spectators`、截止时间、状态
     `pending|accepted|rejected|expired|applied`、`accepted_by`、`rejected_by`、`applied_at`），
     同一对局同时只允许一条 `pending`（部分唯一索引）。
4. **征询与判定**（`match/service.ts`）：
   - `sweepTurns({ timeoutMs, responseMs })`：worker 每轮调用，做三件事 ——
     ① 找出「当前等待席位里有人类、且 `updated_at` 早于 `now - timeoutMs`」的对局并发起征询
     （已有 pending 就跳过）；② 处理过期的 pending：有人拒绝或无人应答 → 结束对局，
     有人同意且无人拒绝 → 托管；③ 没有真人席位且 `last_viewed_at` 超过观众新鲜度的对局 → 直接结束。
   - `decideTakeover({ actor, instanceId, decision })`：只允许被征询的人表态，first-write-wins。
   - 结束对局写成 `cancelled` 并说明原因（`takeoverRejected` / `noAnswer` / `noAudience`），
     记录、事件、审计都留着。
5. **托管执行**：同一事务里 —— 写一条平台事件 `seatTakenOver`（游戏忽略未知类型，但记录里能读到是谁同意的）；
   把 `state_json` 里该席位的 `control` 改成 `ai`；把 `game_participants` 的 `control` 改 `ai`、
   `actor_user_id` 置空、换一个新人格。下一个 worker 扫描就会把它当普通 AI 席位打。
6. **模型重试**（`match/ai-seat.ts`）：调用抛错按 1s/2s/4s/8s/16s 退避重试，最多 5 次；
   仍失败 → `MatchService.pauseForModelFailure`（写 `aiFailed`，状态 `paused`，审计里写清模型与次数）。
   回合租约按「5 次调用 + 退避总和」重算。
7. **接口**：`read` 增加 `takeover`（有没有待处理征询、是否轮到我表态、截止时间、哪个席位）；
   `POST /v1/instances/:instanceId/takeover`：`{ decision: "accept" | "reject" }`，CSRF + 只允许被征询者。
8. **界面**：`MatchView` 轮询时若有待处理征询就弹窗（席位、截止倒计时、同意 / 拒绝）；
   等待点旁显示「等待玩家确认托管」。
9. **测试**：规则顺序（讨论、投票）、时钟挑选、征询三态判定、席位转换与 `state_json` 同步、
   观众口径、模型重试次数与 `paused`、浏览器弹窗与拒绝后对局结束。

## 说明

- 「所有人类玩家」= 该局仍持真人席位、且未被托管的账号；已出局的玩家也问（他在看这局）。
- 「观众」= 最近 10 分钟内读过该对局的人，**且不含**该局的席位持有者（他们已无从表态）。
- 30 秒与 10 分钟都进配置：`MATCH_TURN_TIMEOUT_MS`（默认 600000）、
  `MATCH_TAKEOVER_RESPONSE_MS`（默认 30000）、`MATCH_VIEWER_FRESHNESS_MS`（默认 600000）。
- 征询期间对局状态不变，仍是「等待行动」；不新增状态机状态。

## Impact

- `apps/platform/src/shared/domain.ts`：`seatTakenOver` 事件类型、`takeover` 契约。
- `apps/platform/src/server/games/undercover.ts`：讨论与投票改为一次一席。
- `apps/platform/src/server/match/service.ts`：`sweepTurns` / `decideTakeover` / `pauseForModelFailure`，
  `read` 带上 `takeover`，下线 `expireIdle`。
- `apps/platform/src/server/match/ai-seat.ts`：退避重试与失败即暂停、租约重算。
- `apps/platform/src/server/match/persona.ts`：单席位随机人格。
- `apps/platform/src/server/db/*`：迁移与仓库函数（征询、观众标记、席位转换）。
- `apps/platform/src/server/routes/matches.ts`：`POST .../takeover`。
- `apps/platform/src/server/main.ts`：worker 扫描换成 `sweepTurns`，去掉 `expireIdle`。
- `apps/platform/src/browser/views/MatchView.vue`：征询弹窗与文案。
- `docs/platform-migration-plan.md`、`docs/operations/deployment.md`。

## Tasks

- [x] `games/undercover.ts`：讨论与投票一次一席；`undercover.test.ts` 补顺序用例。
- [x] `migrations/0008_turn_timeout_takeover.sql` + `.down.sql`；`db/types.ts`、`db/repositories.ts`。
- [x] `match/service.ts`：`sweepTurns`（发起、判定、无观众回收）、`decideTakeover`、席位转换、下线 `expireIdle`。
- [x] `match/ai-seat.ts`：退避重试（5 次）+ `pauseForModelFailure` + 租约重算。
- [x] `shared/domain.ts` + `routes/matches.ts`：`takeover` 契约与提交端点。
- [x] `match/persona.ts`：单席位随机人格。
- [x] `browser/views/MatchView.vue`：征询弹窗、倒计时、等待文案。
- [x] 测试：单测（规则顺序、时钟、三态判定、重试次数）+ 集成（征询生命周期、席位转换、观众口径）+ 浏览器。
- [x] 文档：本文档记结果、路线图加 M8、部署手册加三个配置与征询行为。
- [x] 门禁：typecheck / 单测 / test:db / eslint / prettier / e2e。

## 结果

- **依次发言**：`describeWaiting` / `discussWaiting` / `voteWaiting` 三个函数各自只问下一个席位；
  讨论轮次与「这轮不说」的语义没变。
- **时限与征询**：`sweepTurns` 每轮做三件事 —— 关闭到期的征询（同意则托管、无人应答则结束）、
  发起新的席位征询、处理「已经没有真人」的对局（有观众就问观众、没观众就结束）。
- **席位换人**：`takeoverDecided`（`applied`）事件 + `handSeatToAi`；`state_json` 与
  `game_participants` 同时改，规则与数据库看到的是同一张桌子。人格重新随机，人类说过的话留在记录里。
- **模型失败**：每回合最多 5 次尝试、退避 1s/2s/4s/8s，之后 `paused`；租约改成
  `60s × 5 + 15s + 30s = 345s`。
- **真机**（`MATCH_TURN_TIMEOUT_MS=8000`、`MATCH_TAKEOVER_RESPONSE_MS=15000~20000`）三态各跑一次：
  同意 → `p1` 变 `ai`（公开只剩性别）并立刻用 `aiCall` + `seatMessage` 接着说；无人应答 → 对局
  `cancelled`、记录末行 `takeoverDecided expired`；拒绝 → 立刻 `cancelled`、`rejected`，
  `rejected_by_user_id` 落库。
- **真机发现并修掉的缺陷**：无人应答结束时只把对局改 `cancelled`，征询行仍停在 `pending`，
  于是已结束的对局还在返回 `takeover`。现在 `endMatch` 会一并关闭征询（只关闭还开着的，已答过的不覆盖）。
- **未覆盖**：观众分支（「已经没有真人 → 问观众」）没有真机跑到 —— 只有 API 与集成测试里的构造路径，
  因为要造一个「没有真人席位又还在推进」的对局得先让所有人被托管再断掉观众，代价大于收益。这一点
  按此记录，不宣称已验证。
