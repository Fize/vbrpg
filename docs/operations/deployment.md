# 部署与运维手册

面向 `apps/platform`（单包：`src/shared` 契约、`src/server` 进程侧、`src/browser` 控制台）。
安全边界见 `docs/security/phase1-auth-provider-threat-model.md`（供应商出网策略、SSRF 与限流都在那里），
认证与凭据设计见 `docs/design/phase1-auth-provider-secure-design.md`，HTTP 契约见 `docs/api/`。

## 1. 形态

**一个包，一个镜像，一个进程**（ADR-007）：

```bash
node apps/platform/dist/server/main.js     # HTTP + 控制台 + 对局推进，全在一起
```

- 控制台编译进同一镜像（`dist/browser`），由这个进程同源托管，因此 cookie 与 CSRF 都不跨站；
  `/v1/*` 之外未命中的路径回退到 `index.html`，`/v1/*` 未命中的路径返回平台错误体（探针别指向随机路径）。
- 对局推进是同一个进程里的一个循环：扫 `status in ('running','waiting')` 且
  `waiting.participantIds` 包含某 AI 席位的对局，按实例行锁逐个推进；顺带跑回合时钟。
  它和 HTTP 同进程是刻意的——哪一局推进了，这一局的订阅者就在手边，不需要跨进程广播。
- 实时通道在同一条路径上：`GET /v1/ws`（WebSocket，同源）。反向代理必须转发 `Upgrade`，
  例如 nginx 需要 `proxy_http_version 1.1`、`proxy_set_header Upgrade $http_upgrade`、
  `proxy_set_header Connection "upgrade"`；vite 开发服务器已在 `vite.config.ts` 里开了 `ws: true`。
  协议见 `docs/api/ws-protocol.md`。
- 曾经有过 `--role=api|worker` 的拆法（后台循环独立于请求量、可单独重启与扩容）。代价是每次推进都要
  跨进程通知，而收益对一个个人产品不成立，所以撤掉了：现在跑一个进程就够。真需要把 AI 吞吐独立扩时
  再拆，届时补一条 `LISTEN/NOTIFY` 做广播。
- 单包的理由与边界见 ADR-007；拆包门槛是「≥2 个消费者或需要纯度做隔离测试」。

## 2. 配置

| 变量 | 必需 | 说明 |
| --- | --- | --- |
| `DATABASE_URL` | 是 | PostgreSQL 连接串 |
| `PLATFORM_CREDENTIAL_KEY` | 生产必需 | base64 的 32 字节主密钥，用于封供应商凭据 |
| `PLATFORM_CREDENTIAL_KEY_VERSION` | 否（默认 `1`） | 与密文一起记录的密钥版本 |
| `TRUSTED_WEB_ORIGINS` | 生产必需 | 逗号分隔的精确来源，仅这些来源可发 cookie 鉴权的写请求 |
| `PORT` / `LOG_LEVEL` / `NODE_ENV` | 否 | 端口 / 日志级别 / 环境 |
| `WORKER_ID` / `WORKER_POLL_INTERVAL_MS` | 否 | worker 标识与轮询间隔（默认 1000ms） |
| `MATCH_TURN_TIMEOUT_MS` | 否（默认 `600000`） | 真人席位占着一个回合多久之后开始征询托管 |
| `MATCH_TAKEOVER_RESPONSE_MS` | 否（默认 `30000`） | 征询的应答窗口；无人应答即结束对局 |
| `MATCH_VIEWER_FRESHNESS_MS` | 否（默认 `600000`） | 多久之内有人读过这一局才算「有观众」 |
| `LOGIN_IP_LIMIT_PER_MINUTE` | 否（默认 `10`） | 同一来源每分钟登录次数上限（防爆破）；测试运行会调高 |
| `LOGIN_ACCOUNT_LIMIT_PER_MINUTE` | 否（默认 `5`） | 同一账号每分钟登录次数上限 |
| `DATABASE_POOL_MAX` | 否（默认 `10`） | 每个进程的 PostgreSQL 连接数上限（1–200）；容量见 §7 |

启动时的硬约束：生产环境缺主密钥直接拒绝启动；`TRUSTED_WEB_ORIGINS` 在生产必须全部是 `https://`；
生产环境会话 cookie 带 `Secure`。开发环境允许回环 HTTP，便于本地跑。

## 3. 本地运行

```bash
pnpm install --frozen-lockfile
pnpm build              # 服务端 tsc + 控制台 vite
pnpm migrate            # 需要 DATABASE_URL
pnpm dev                # 服务端（HTTP + 对局推进），需要先 pnpm build:web 才有控制台
pnpm dev:web            # 只想改界面时用：vite 开发服务器，把 /v1 反代到上面那个进程
```

整栈（PostgreSQL + 迁移 + 平台进程）：

```bash
export PLATFORM_CREDENTIAL_KEY=$(node -e "console.log(require('node:crypto').randomBytes(32).toString('base64'))")
docker compose -f docker-compose.platform.yml up -d --build
docker compose -f docker-compose.platform.yml exec platform \
  pnpm bootstrap-admin -- --username admin --password '<12 位以上>'
```

宿主 3000/5433 被占用时不必改容器：compose 已把平台端口映射到 8080；本地跑 vite 时把
`API_PROXY_TARGET` 指到 api 的实际端口即可。这套 compose 刻意跑 `NODE_ENV=development`（HTTP、cookie 不带
`Secure`），是本地测试栈，不是生产配置。

## 4. 首次上线

```bash
# 1. 迁移（幂等，可重复执行）
DATABASE_URL=… pnpm migrate

# 2. 第一个管理员（无自助注册；有活跃管理员时拒绝执行，取咨询锁防并发）
DATABASE_URL=… pnpm bootstrap-admin -- --username admin --password '<12 位以上>'

# 3. 供应商与模型（管理员在控制台「模型服务」做，或走 API）
# 4. 账号（控制台「用户管理」）
```

首次配置完成后就能开局：控制台「大厅 → 新建对局」，填席位（真人留空表示自己，AI 由供应商默认模型驱动）。

## 5. 升级与回滚

升级顺序：**先迁移，再换镜像**。

```bash
DATABASE_URL=… pnpm migrate            # 只向前；`.down.sql` 只用于回滚
docker compose -f docker-compose.platform.yml up -d --build
```

回滚：迁移都是可逆的，但 `.down.sql` 会丢数据（例如 `0001` 的 down 会删账号、会话、目录与审计表），
所以回滚前先导出。回滚顺序是**先停新版本，再 down 迁移，再上旧镜像**。

```bash
DATABASE_URL=… pnpm migrate:down -- --steps=1
```

主密钥轮换不走这条路：见 `credential-rotation.md`（轮换是对库的一次性迁移，与代码版本无关）。

## 6. 备份与恢复

见 `backup-restore.md`：备份策略、恢复步骤、演练命令与验证清单都在那里。
**备份里含供应商密文，恢复后仍需主密钥才能用**，因此备份与主密钥要分开存放。

## 7. 观测

- **日志**：结构化 JSON，每行带 `reqId`（即响应体里的 `requestId`），报障时先要这个编号。
- **审计**：`audit_logs` 记录账号、供应商目录与对局运维（暂停/恢复/取消）的操作，只记标识与结果，
  不记请求体、密钥或 cookie。删账号时 `actor_user_id` 置空，审计行保留。
- **对局记录**：`game_events` 是每局的完整历史，含模型调用的思考、工具调用与 token 用量，
  控制台房间页的「详细」档可以看到。
- **没有指标端点**：进程内计数与 `/v1/admin/metrics` 都拆了（个人产品，理由见路线图 M5）。
  出问题按这三处查：日志里的 `reqId`、`audit_logs` 的运维动作、`game_events` 的对局历史
  （模型调用与 token 用量也在那里）。5xx 与未捕获异常只落在日志里，没有单独的错误表。
- **健康检查**：`GET /health` 是唯一的探针接口。

## 7.1 容量

实测方法与数字见 `docs/m5-01-capacity-plan.md`。目标负载是 100 个活跃对局 / 1000 在线 / 每秒 20 次动作，
单进程实测读容量约 700–1000 次/秒（纯 CPU 上限），目标值约占三分之一。

部署时必须满足三条，缺一条都扛不住 1000 在线：

1. **`ulimit -n` ≥ 8192**：每个在线页面占一条长连接，macOS/容器默认的 256 会在几百人时就开始
   连接失败。容器用 `--ulimit nofile=16384:16384`，systemd 用 `LimitNOFILE=`。
2. **`DATABASE_POOL_MAX=40`**：读路径每个请求要三条连接（并发查实例 / 席位 / 记录），
   池 10 时 p99 差三倍。
3. **数据库与 API 同宿主或同网络**：跨层的每跳延迟会直接乘在每个请求上；读路径每次 5 条 SQL。

再往上加人就是加副本（进程无状态；登录与开局限流是每副本的，要么前面挡一层，要么按副本数折算）。
注意加副本之前要先解决「推进发生在 A 副本、订阅者在 B 副本」这件事：现在只有一个进程，所以不存在；
真加副本时用 `LISTEN/NOTIFY` 广播推进。改完用同一脚本复验：

```bash
ulimit -n 16384
DATABASE_URL=…/vbrpg_load LOAD_BASE_URL=http://127.0.0.1:8280 pnpm load:test   # 只对一次性库跑
```

## 7.2 回合时限与托管

一局只推进不等人这件事由平台负责，规则本身不看时钟：

- 真人席位被问到时开始计时（`MATCH_TURN_TIMEOUT_MS`，默认 10 分钟），**AI 席位不计时**；单局不设总时限。
- 到期后平台向这局**所有仍持真人席位的账号**征询「是否把该席位交给 AI」，窗口
  `MATCH_TAKEOVER_RESPONSE_MS`（默认 30 秒）：**无人应答即结束对局**；**任何一人拒绝立即结束**；
  无人拒绝且至少一人同意 → 窗口结束时席位换成一个新的随机 AI（新人格），该席位人类说过的话
  成为它的历史，往后的回合与其它 AI 席位完全一致。
- 这局已经没有真人席位时，改为问**在场观众**（`MATCH_VIEWER_FRESHNESS_MS` 内读过这一局的人）；
  连观众都没有 → 直接结束。在场信号来自读请求，写进 `game_instances.last_viewed_at`，每局最多一分钟写一次。
- 结束都写成 `cancelled`，并在 `game_events` 里留一条 `takeoverDecided`（`outcome` 是
  `applied` / `rejected` / `expired` / `noAudience`），记录、审计都保留。
- 模型调用失败会指数退避重试（1s/2s/4s/8s，最多 5 次尝试）；5 次都不通 → 对局 `paused`，
  进度不丢，恢复后从同一个等待点继续。

## 8. 排障清单

| 现象 | 先看什么 |
| --- | --- |
| 登录后立刻回到登录页 | 会话过期或 cookie 被拒：`TRUSTED_WEB_ORIGINS` 是否与实际访问来源一致（含端口与协议） |
| 写操作一律 403 | CSRF：刷新页面重取 token；确认请求带 `Origin` |
| AI 席位不动 | 是否启用了供应商与模型；worker 是否在跑；`select status from game_instances` 是否为 `running`/`waiting` |
| 模型调用失败 | 控制台「模型服务 → 测试连接」；失败原因是中文的（密钥被拒绝 / 触发限流 / 超时 …） |
| 供应商连接测试 500 | 主密钥与库中 `credential_key_version` 不匹配，按 `credential-rotation.md` 核对版本与密钥 |
| 对局卡在等待 | 房间页看「等谁」；真人席位会在 10 分钟后进入托管征询，界面会弹窗 |
| 出现「是否交给 AI 接管」却没弹窗 | 只有这局的玩家能表态（`takeover.canDecide`）；换没有席位的时间窗内没人应答会直接结束这局 |
| 对局被 `paused` | 模型供应商连续 5 次调用失败；修好供应商后管理员在对局运维里恢复 |

## 9. 明确不做

- **不做实时推送与断线恢复**：房间页靠「刷新」取最新记录（首版范围，见平台路线图）。
- **不做队列**：worker 用实例行锁推进（ADR-009），并发到数千对局时再按实测加回来。
- **不做多区域**：单库单区。
- **探针只有 `/health`**：没有 `/ready`。
- **供应商出网只允许公网 https**：内网、回环、元数据段一律拒绝，重定向不跟随。
