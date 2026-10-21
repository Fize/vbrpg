# 隐藏回合的可见性，与狼人杀作为第二个游戏

两件事一件计划：狼人杀会暴露平台的一个漏洞——**等待点目前对所有读者公开**，而狼人杀的夜里只有夜角色
被问，「谁在被问」本身就是身份。先把可见性补齐，再写游戏；反过来做必然返工。

## Goal

- 一个回合是否公开，由游戏的 `visibility` 决定，和普通变量同一套规则；不公开的回合，
  `waiting.participantIds` 只发给规则允许看见的人。
- 托管征询跟着这条规则走：**谁能看见这个回合，谁就被问、才能表态**（谁是卧底里是全场，狼人杀夜里
  是狼 / 预言家 / 女巫各自的范围）。
- 第二个游戏：狼人杀（10 人：3 狼 + 预言家 + 女巫 + 猎人 + 4 村民），用来证明 `GameModule` 真的
  够用——而不是只有一个实现的自说自话。

## 平台侧（先做）

1. **`waiting` 进 visibility**：游戏可以声明 `waiting: "public" | { role: … } | { participant: … }`。
   缺省（不声明）= 公开，谁是卧底的行为一模一样。
2. **`read` 的投影**：看不见这个回合的读者，`waiting` 只保留 `{kind, stepId}`（阶段名是公开的：
   「现在是夜晚」人人可见），`participantIds` 与 `actions` 返回空数组。看得见的人拿到完整等待点。
3. **征询范围**：`seat_takeover_requests.audience` 从 `players|spectators` 扩成「这一步的可见范围」。
   应答资格 = 能看见这个回合的人（席位持有者），观众只有在「没有真人」的兜底分支里才会被问。
   页面上的征询条也只给能看见的人渲染。
4. **推送同规则**：`match` 帧里的 `waiting` 用同一份投影，所以订阅者看到的和 HTTP 读到的完全一致。
5. **按席位计时**（并行等待点需要）：同一回合里有多个席位被问时，各自的 10 分钟独立计时；
   超时按上面的征询范围处理，一个接一个，不并发弹窗。

## 游戏侧：狼人杀

- 角色：`werewolf`×3、`seer`、`witch`、`hunter`、`villager`×4；`minSeats = maxSeats = 10`（先只做 10 人局）。
- 回合：`night`（子步：狼刀 → 预言家验 → 女巫救/毒）→ `dayAnnounce`（公布死讯）→ `dayDiscuss`
  （≤2 轮，一席一问）→ `dayVote`（一席一问）→ 结算 → `lastWords`（出局者）→ 可能的 `hunterShoot`
  → 回到 `night`；满足胜负条件即 `over`。
- 可见性：`night: { role: … }` 按子步变化；狼人互认用 `{ role: "werewolf" }`；预言家的验人结果、
  女巫的两瓶药进 `privateState`；投票前的票型不公开，结算后公开。
- 事件：`seatMessage`、`vote`、`nightKill`、`seerCheck`、`witchSave`、`witchPoison`、`hunterShoot`、
  `lastWords`、`passTurn`（跳过/空过）。派生事件驱动死讯公布与猎人开枪。
- 结算：`scores` 写清每人角色、存活回合、投票与技能使用；胜负按屠边/屠城规则取其一（先做屠边）。

### 时钟的语义（已落地）

`game_instances.turn_started_at` 是「当前等待点从什么时候开始」。`applyEvent` 在提交时比较
改写前后的等待点标识（`stepId` + 排序后的 `participantIds`，或「没有等待点」），不同才写新时间。
所以：托管把某个席位换成 AI、模型调用记一行、管理员暂停又恢复，都不会给还剩的席位续 10 分钟；
而「描述轮到下一位」「讨论进入下一轮」「投票问下一个」都会。

## 为什么要按这个顺序

- 狼人杀是第二个实现，`GameModule` 的每个钩子（`visibility` / `setup` / `briefing` / `actions` /
  `derived` 事件 / `scores`）都会被真正用到一次；现在只有一个实现时，「抽象够用」只是信念。
- 它同时压测平台的三个假设：一条一问（要改成并行）、等待点公开（要改成受可见性约束）、
  托管征询全场可见（要改成按范围）。

## Tasks

- [x] `game/projector.ts`：`projectWaiting(visibility, state, viewer)`——`waiting` 进可见性规则，
  缺省公开；看不见的读者只拿到 `{kind, stepId}`，`participantIds` 与 `actions` 为空。
- [x] `match/service.ts`：`read` 用投影后的等待点；`canDecide` 与 `decideTakeover` 都按「这个回合
  对谁可见」判定（公开回合仍是全场真人席位，隐藏回合只有被问到的席位）。
- [x] `ws/hub.ts`：帧里的 `waiting` 走同一投影（不另写一份）。它本来就只调 `matchService.read`，
  所以不另写就自动继承；WS 集成测试里的增量帧断言也仍在（被隐藏的行不进增量帧）。
- [x] **对局记录按受众投影**：`match/record-projection.ts` 一个函数，`read`、WS 帧（同一个 `read`）和
  跑 AI 的提示词都用它。`audience: "seat"` 的行只发给做出它的席位；`aiCall` 行按它请求的动作判定
  （请求了私密动作的模型行整行不给别人看）。看不见的行直接不出现，记录里留洞。
- [x] **回合时钟换成 `turn_started_at`**：只在等待点变化（stepId / 被问的席位集合 / 有无等待点）
  时才前进；平台自己的写入（托管生效、模型调用、管理员改状态）不动它。`updated_at` 仍然表示
  「这一行最后一次被写」，用于「没人在玩」的判定，两者语义分开。
- [ ] 迁移 `0009_waiting_visibility`：只改 `seat_takeover_requests.audience` 的取值域与索引，不动历史行。
- [x] `games/werewolf.ts` + `werewolf.test.ts`：规则、可见性、派生事件、结算。
      **规则与旧版实现逐条对齐**（旧版：`backend/src/games/werewolf/`）：狼人先按席位顺序各给一句意见
      再由决定者（第一个真人狼，否则席位最靠前）终裁、且只能刀好人；女巫一晚可用两瓶药、解药能救自己；
      白天从 1 号开始（之后从上一个死者的下一席）每人说一次；平票无人出局；只有被投出的猎人能开枪
      （被毒死不行），夜里死的人既不留遗言也不开枪；胜负是屠城（狼 ≥ 存活好人）。
      10 人局按随机种子洗牌发角色；夜里狼人各自选人（多数决、平票取席位靠前）、预言家验人、
      女巫用药；天亮公布死讯 → 猎人开枪（仅被狼刀死的猎人）→ 每人一句遗言 → 讨论两轮（一席一问）
      → 投票（一席一问，平票无人出局）→ 结算。胜负按屠边：狼全死好人胜，神职或村民清空狼胜。
      隐藏信息：`waiting` 按阶段绑角色、`pack` 只给狼、`checks` 只给预言家、`potions`/`killed` 只给女巫、
      票型不写进可见性（结算才公开）。`
      单测 8 例：发牌、夜间只问狼且只有狼看得见、狼票与验人是私密的、女巫救人、死讯与遗言、
      活猎人不能开枪、平票无人出局、狼全死后结算与 `scores`。
- [ ] `games/index.ts`：注册第二款游戏；房间的席位区间按游戏声明走（10 人，先只做整桌）。
- [ ] 界面：等待点为空时不说「等谁」；征询条只给范围内的人；角色表与夜间界面。
- [ ] 测试：谁是卧底回归（行为不变）、狼人杀单测（夜里信息不泄露：断言非夜角色读不到 `participantIds`）、
      集成（秘密回合的征询只有范围内的人能表态）、浏览器（一局狼人杀跑完）。
- [ ] 文档：本文档记结果、路线图加 M10、`ws-protocol.md` 补一句等待点按可见性投影。

## 素材：复用旧版（已完成拷贝与压缩）

旧版（只作参考的 `frontend/`）里有整套狼人杀美术，直接复用，不重画。逐文件清单：

| 用途 | 旧路径（`frontend/src/assets/images/werewolf/`） | 大小 |
| --- | --- | --- |
| 坐席表背景（竖版） | `werewolf-virtical.jpeg` | 1.6 MB |
| 坐席表背景（横版） | `werewolf-across.jpeg` | 1.6 MB |
| 桌面背景 | `werewolf-backgroud.jpeg` | 87 KB |
| 狼 1–3 | `roles/wolf1.jpeg`、`wolf2`、`wolf3` | 每张 77–86 KB |
| 预言家 | `roles/prophet.jpeg` | 88 KB |
| 女巫 | `roles/witch.jpeg` | 103 KB |
| 猎人 | `roles/hunter.jpeg` | 115 KB |
| 村民 1–4 | `roles/villager1.jpeg` … `villager4` | 每张 77–89 KB |

落地方式：

- 拷到 `apps/platform/src/browser/assets/werewolf/`，由组件 `import` 引用，Vite 负责指纹与产出；
  **只有被 import 的文件才会进产物**，所以拷贝与接 import 必须同一件事做完，否则只是仓库里的死重量。
- 一张图对应一个席位而不是一个角色：`werewolf` 有 3 张、`villager` 有 4 张，按席位序号取，
  这样同一角色在桌上看起来也不是同一个人。
- 图片只是「这个席位拿的是什么角色」的另一种画法，可见性和角色完全一致：只发给持有该角色的席位，
  观众和别的席位看不到。
- 已按这个方案落地：`apps/platform/src/browser/assets/werewolf/`，`sips` 重编码为
  背景 252 KB × 2 + 228 KB（长边 1600、质量 80），角色像 44–68 KB（长边 512、质量 82），
  从 4.1 MB 降到 1.2 MB；`index.ts` 给出角色 → 图片的映射与 `portraitFor(roleId, seat)`。

## 记录的受众投影（已解决）

状态层已经按可见性投影，但对局记录原来是另一条路：`read` 里 `record: rows.map(toRecordRow)` 把每一行
的 `payload` 发给所有人，不区分动作的受众。狼人杀的 `wolfOpinion`（谁想刀谁）、`prophetCheck`（验了谁）、
`vote`（谁投了谁）在事件行里对所有人可见；谁是卧底也有同一个洞（票型在结算前就能读到）。

现在 `read`、WS 帧（同一个 `read`）和跑 AI 的提示词读的都是 `match/record-projection.ts` 这一份投影：

- `audience: "room"` 的行是全场记录，人人可读；平台行（建局、托管、超时）同理。
- `audience: "seat"` 的行只发给做出它的席位。狼队的意见只给那只狼自己看（同伴的意见走 `opinions`
  变量，本来就是狼队可见的私有状态），验人和用药同理，投票在结算前谁都不给看。
- `aiCall` 行按它请求的动作判定：请求了私密动作的模型行整行不给别人看，否则保留（白天的发言、公开的
  投票结果照旧可读，详细档的 AI 思考不因此消失）。
- 看不见的行**不出现**，不改成空行：读者连「有人在这里做过事」都看不出来。代价是记录在别人的视角里
  有洞，序列号不连续——这本来就是秘密的意思。

## 明确不做

- 不做旧 Python 引擎的移植或兼容：只按规则重写（路线图 §9 的 greenfield 决定不变）。
- 不做 12 人局、警长、自爆、守卫等扩展角色：先把 10 人屠边跑通。
