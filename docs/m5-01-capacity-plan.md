# 容量验证（M5-01）

放量前先自证：100 个活跃对局、1000 个在线账号、每秒 20 次动作同时成立时，接口还回得动。
没有测量就没有结论，所以这一步的交付物是**一个可重复跑的负载脚本**加**一份实测数字**。

## Goal

- 一套能在本机复现目标负载的工具，脚本跑完直接给出「达标 / 不达标」。
- 三条曲线分开看：动作写入延迟、页面读取延迟、生成器自身的健康度。
- 服务端自己的口径（`/v1/admin/metrics`）与客户端观测对得上。

## Approach

1. `scripts/load-test.ts`（一个文件，不引入压测框架）：
   - **建账号与会话**：负载要的是「1000 在线」，登录限流本就是每 IP 10 次/分钟的运营约束，
     压测绕过它 —— 直接写 `users` + `auth_sessions`（token 明文留在内存），不调登录接口。
     所以这份报告**不证明登录接口能扛住 1000 次登录**，只证明「1000 个已登录会话在轮询」。
   - **建对局**：`POST /v1/instances`，每局 4 个真人席位、词对显式给定（不花模型调用），
     席位按用户名分配给已被建好的账号。
   - **读取负载**：每个观察者按真实节奏（3 秒一次）`GET /v1/instances/:id`，轮流分配到各活跃对局上。
   - **动作负载**：固定间隔发令牌限速到目标速率（默认 20/s）；每局一个驱动器，
     读一次当前等待点 → 由对应席位提交 → 再读，形成闭环。真人席位全是人操作，全程零模型调用。
   - **生成器自证**：套接字数量可配（默认 64，共享给所有身份，因为身份在 cookie 里），
     并用 `monitorEventLoopDelay` 报出生成器自己的循环延迟 —— 压测机的抖动不该算到被测系统头上。
   - **报告**：按类别统计次数 / 错误码 / p50 p90 p99，并与 `/v1/admin/metrics` 的服务端口径对照。
   - **达标判据**：动作速率达到目标、5xx 为 0、连接错误为 0。延迟只报数，判据见下文「结论」。
2. 压测打独立的库（`vbrpg_load`）与独立进程（`:8280`），不碰演示环境的数据与端口。
3. 实测发现的问题当场改；改完重跑同一脚本确认。

## 说明

- 页面轮询（3 秒）在这个量级下比动作写入更重：1000 在线 ≈ 333 次读/秒，而动作只有 20 次/秒。
  所以容量瓶颈大概率在读路径，脚本把两类分开报。
- 每个请求都要查一次会话 + 一次账号（`resolvePrincipal`）：读路径单次原本是 5 条 SQL、5 个串行往返。
- AI 回合不计入同步接口延迟（§10 已有约定），压测只覆盖人类席位驱动的对局。

## Impact

- `apps/platform/scripts/load-test.ts`：新增。
- `apps/platform/package.json`：`load:test` 脚本。
- `apps/platform/src/server/match/service.ts`：`read` 的三次查询改为并发发出。
- `apps/platform/src/server/config.ts`、`main.ts`：`DATABASE_POOL_MAX`（默认 10 → 可配，生产建议 40）。
- `docs/operations/deployment.md`：配置表、容量与压测入口、`ulimit -n`。
- `docs/platform-migration-plan.md`：`M5-01` 勾选与数字。

## Tasks

- [x] `apps/platform/scripts/load-test.ts`：建账号/会话、建对局、读取负载、动作负载、统计与判据。
- [x] `apps/platform/package.json`：加 `load:test`。
- [x] 建独立库 `vbrpg_load`（:5546 容器内），迁移到最新，起 `:8280` 实例。
- [x] 跑目标负载，记录数字（动作速率/分位、读取分位、错误码、服务端口径）。
- [x] 按实测缺陷修改：`DATABASE_POOL_MAX` 从写死的 10 变成可配（默认仍 10，生产建议 40）；
      `read` 的三次查询改为并发发出（少两个串行往返）。
- [x] `docs/m5-01-capacity-plan.md` 记结果；`docs/platform-migration-plan.md` 勾 `M5-01`。
- [x] 门禁：typecheck / 单测 / test:db / eslint / prettier / e2e。

## 实测

环境：12 核 arm64 macOS，Node 26.5，PostgreSQL 跑在 Docker Desktop（`127.0.0.1:5546`，端口转发进 VM），
压测机、API、数据库**同一台机器**；API 单进程（`--role=api`，无 worker），`DATABASE_POOL_MAX=40`。

### 目标负载（100 局 / 1000 观察者 / 20 次动作每秒，103 秒）

| 项 | 值 |
| --- | --- |
| 动作 | 2061 次，**20.0 次/秒**，全部 200，0 个 4xx/5xx/连接错误 |
| 动作延迟（客户端） | p50 23ms / p90 244ms / p99 760ms / max 975ms |
| 页面读取 | 32694 次（317 次/秒），全部 200 |
| 读取延迟（客户端） | p50 14ms / p90 181ms / p99 604ms / max 941ms |
| 服务端 `http.responses` | 36839，`serverErrors` 0，`errorRate` 0 |
| 服务端动作延迟分桶 | p50 25ms / p90 250ms / p99 1000ms |
| `matches.stuck` | 0 |
| 生成器自身循环延迟 | p50 10.2ms / p99 12.5ms / max 53.8ms |

判定：速率与错误率达标，**延迟未达标**（阈值 250ms / 500ms），原因见下。

### 连接池 A/B（同一负载，102 秒，只改 `DATABASE_POOL_MAX`）

| 池 | 动作 p99 | 读取 p99 |
| --- | --- | --- |
| 10（原写死值） | 2451ms | 2424ms |
| 40 | 828ms | 767ms |

池 10 时读路径同时要三条连接（并发查询），排队一眼可见：p99 差 3 倍。所以池大小从写死改成可配，
并把 40 写进部署手册。默认值仍是 10（不改变未配置时的行为）。

### 瓶颈定位

逐层排除后，尾巴不在平台代码里：

- **不是 Node 进程卡住**：满载时从另一个进程探 `/health`，2213 次采样 p99 3.1ms、max 18ms。
  空载 `/health` 27.6k 次/秒，p99 4ms。
- **不是 GC**：`node --trace-gc` 下 30 秒只有 6 次 Mark-Compact、37 次 Scavenge，没有一次暂停超过 20ms。
- **不是 CPU 打满**：单进程读路径约 1ms CPU/请求；`top` 采样 64 并发满打满算 63% 单核，
  单核上限约 700–1000 次读/秒，本次目标只用到约三分之一。
- **不是数据库算不过来**：压测中 `pg_stat_activity` 只有 27 条连接、1 条 active；
  `select 1` 连打 9.5 万次 p50 1ms / p99 3ms；写 20 次/秒时单行提交 p50 2ms / p99 7ms。
- **不是压测机**：生成器循环延迟 p99 12.5ms（见上表）；把套接字从 64 提到 256 后尾巴不变。
- **不是生成器/服务端谁慢**：把 `log_min_duration_statement` 调到 50ms，60 秒里只有 23 条语句超阈值，
  而且卡在 `bind`（等客户端把参数发过来）而不是 `execute` —— 查询本身没慢。

慢请求是**成簇**出现的：435 次 >100ms 的请求集中在 8 个整秒里，其余时间都很干净。
这形态配上「Postgres 在 Docker Desktop 里、经用户态端口转发、宿主上还跑着别的负载」，
更合理的解释是宿主/转发层的偶发停顿，而不是平台某一层饱和。**这一点无法在本机证死**，
所以不把它写成「已达标」，只写清楚测到了什么。

### 结论

- 目标负载**跑得完**：100 局、1000 会话、20 次动作/秒持续 103 秒，零错误、零 5xx、零卡局。
- 单进程的读容量实测约 700–1000 次/秒（CPU 上限），目标值 317 次/秒约占三分之一。
- **延迟 SLO 未认证**：本机数据库走 Docker Desktop，尾部延迟受宿主抖动影响；要在真实部署形态
  （Postgres 与 API 同宿主/同网络）重跑一次 `pnpm load:test` 才能签延迟。脚本已经是可重复的，
  这一步是「换机器再跑一次」，不是待开发的代码。

复现：

```bash
# 一次性：独立库 + 迁移 + 独立进程
docker exec <pg> psql -U <user> -c "create database vbrpg_load"
DATABASE_URL=…/vbrpg_load pnpm migrate
DATABASE_URL=…/vbrpg_load PORT=8280 DATABASE_POOL_MAX=40 TRUSTED_WEB_ORIGINS=http://127.0.0.1:8280 \
  pnpm start:api    # 或 node_modules/.bin/tsx src/server/main.ts --role=api

# 压测（ulimit 必须先抬，1000 个套接字在默认 256 下直接失败）
ulimit -n 16384
DATABASE_URL=…/vbrpg_load LOAD_BASE_URL=http://127.0.0.1:8280 pnpm load:test
```

可调：`LOAD_MATCHES`（默认 100）、`LOAD_VIEWERS`（1000）、`LOAD_ACTIONS_PER_SEC`（20）、
`LOAD_DURATION_MS`（100000）、`LOAD_VIEWER_INTERVAL_MS`（3000）、`LOAD_SOCKETS`（64）。

已知边界：
- 账号与对局跑完留在库里，脚本不清理；只能指向一次性数据库。
- 跑一局的动作数取决于游戏规则，语料用尽后速率会掉到语料允许的水平 —— 报告里会直接看到。
- 不测登录接口（会话是直接写库的），也不测 AI 回合（那部分延迟不进同步接口）。

## 本轮改动

| 文件 | 改动 | 为什么 |
| --- | --- | --- |
| `src/server/match/service.ts` | `read` 的 instance / participants / events 三次查询并发发出 | 读路径是热点（317 次/秒）；三次串行往返改成一次往返的等待时间，语义不变 |
| `src/server/config.ts`、`main.ts` | 新增 `DATABASE_POOL_MAX`（默认 10，1–200），两个角色都按它建连接池 | 池 10 是写死的上限，压测里直接把 p99 拖到 2.4 秒；生产要能调 |
| `scripts/load-test.ts`、`package.json` | 压测脚本与 `load:test` | M5-01 的测量工具本身是交付物 |
