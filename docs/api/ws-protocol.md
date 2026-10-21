# 实时通道协议（WebSocket）

一条连接，多个订阅，JSON 文本帧。**只推事实，不收写操作**：发言、投票、托管应答仍然走 HTTP
POST——幂等键、CSRF、错误码都在那条路上。这条通道负责把服务端知道的事实时送到浏览器。

- 端点：`GET /v1/ws`（同源，`ws://` 或 `wss://`，路径固定）
- 鉴权：升级请求带 `vbrpg_session` cookie；**同时校验 `Origin` 必须在 `TRUSTED_WEB_ORIGINS` 里**。
  WebSocket 不受 CSRF 保护，`Origin` 是唯一防线。
- 协议版本：每一帧都带 `v`（服务端帧）或按版本解释；当前 `v = 1`。版本不符客户端应关闭连接而不是猜。
- 订阅上限：每连接最多 8 个订阅。
- 帧定义在 `apps/platform/src/shared/ws.ts`（Zod），服务端与浏览器共用同一份。
- 保活：服务端每 25 秒发一帧**协议级 ping**（WebSocket 控制帧，不是上面的 JSON `ping`）。
  浏览器自动回 pong，页面不需要写任何代码；连续两次没有 pong 就判定对端已死并断开。
  反向代理的空闲超时（nginx 默认 60 秒）因此不会把连接掐掉。

## 连接生命周期

```
浏览器                                   服务端
  │ ── 升级（cookie + Origin） ─────────────▶ │  Origin 不在白名单 → close 4403
  │                                          │  cookie 无效 → close 4401
  │ ◀──────────────────── ready ──────────── │
  │ ── subscribe{id,topic} ────────────────▶ │
  │ ◀───────────────── subscribed{id,…} ──── │  先回执，告诉客户端服务端的 subscriptionId
  │ ◀───────────────── match / room ──────── │  再发快照
  │ ◀───────────────── match / room ──────── │  之后每次推进只发增量
  │ ── unsubscribe{subscriptionId} ────────▶ │
  │ ◀──────────────── unsubscribed ───────── │
```

断线后客户端指数退避重连（0.5s → 8s）；重连成功后把仍在订阅的 topic 重新 subscribe，
每次 subscribe 都以**快照**开始，所以断线期间的变化不会丢，也不需要客户端做补偿。

## 客户端 → 服务端

| `type` | 字段 | 说明 |
| --- | --- | --- |
| `subscribe` | `id`（客户端关联 id）、`topic` | 订阅一个对局或一个房间。服务端以 `subscribed` 回执，并立刻发一帧快照。 |
| `unsubscribe` | `id`、`subscriptionId`（服务端给的） | 取消订阅。未知 id 回 `UNKNOWN_SUBSCRIPTION`。 |
| `ping` | `id?` | 保活，服务端回 `pong`。 |

`topic` 是判别联合：

```json
{ "kind": "match", "instanceId": "…" }
{ "kind": "room",  "roomId": "…" }
```

两种 topic 的读权限与 HTTP 一致：任何已登录账号都能读任意对局与房间（旁观即读）。

## 服务端 → 客户端

| `type` | 字段 | 何时发 |
| --- | --- | --- |
| `ready` | `v`、`connectionId`、`user{id,username,role}`、`serverTime` | 升级成功、鉴权通过后第一帧 |
| `subscribed` | `id`（回执原 id）、`subscriptionId`、`topic` | 订阅成功，**在快照之前** |
| `unsubscribed` | `subscriptionId` | 取消订阅成功 |
| `match` | `subscriptionId`、`instanceId`、`from`、`sequence`、`state` | 订阅时（快照）与该对局每次推进 |
| `room` | `subscriptionId`、`roomId`、`state` | 订阅时（快照）与该房间每次变化 |
| `error` | `id`（可为 null）、`code`、`message` | 帧不合法、订阅被拒、订阅失效 |
| `pong` | `id` | 回应 `ping` |

### `match` 帧

`state` 与 HTTP `GET /v1/instances/:id` 的响应**同形**（`MatchDetail`），只有一处区别：

- `record` 只包含 `sequence > from` 的行，即这个读者还没见过的记录。

所以客户端是「替换 + 追加」：用 `state` 覆盖 `summary / seats / waiting / view / takeover`，
把 `state.record` 追加到已有记录后面。`from === 0` 表示这是一份快照，直接整体替换。

按连接的投影在服务端完成：一个席位的私有状态只出现在**这个席位自己的连接**上，
和 HTTP 读一样，别人的词永远不会出现在你的帧里。

`waiting`、`record` 与 `takeover` 也按同一条规则投影，所以订阅者看到的和 HTTP 读到的逐字一致：

- 游戏把某个回合声明为隐藏时，`waiting.participantIds` 与 `waiting.actions` 只发给能看见那个回合的
  席位，其他读者拿到的是「这一步是 _某一步_，但没人被点名」。
- `record` 里的 `audience: "seat"` 行只发给做出它的席位，帧里因此可能没有这一行（序列号不连续）。
- 征询条（`takeover`）问的是「某个席位要不要托管」，所以它在隐藏回合里同样只发给范围内的人。

### `room` 帧

房间很小、变得也少，所以每次变化发整份 `RoomDetail`。客户端整份替换即可。
注意「房间里的对局列表」不在 `RoomDetail` 里：那一份仍由 `GET /v1/rooms/:id/matches` 取，
页面在收到房间帧后自行刷新它。

### `error` 的 code

| code | 含义 |
| --- | --- |
| `MALFORMED_MESSAGE` | 不是这一版认识的帧 |
| `TOO_MANY_SUBSCRIPTIONS` | 单连接订阅超过 8 个 |
| `SUBSCRIPTION_FORBIDDEN` | topic 不可读 |
| `UNKNOWN_SUBSCRIPTION` | 退订一个不存在的订阅 |
| `SUBSCRIPTION_FAILED` | 订阅后加载失败（对局被删等），该订阅已被移除 |

## 关闭码

| code | 含义 |
| --- | --- |
| 4401 | 升级时没有有效会话（未登录 / 会话过期） |
| 4403 | `Origin` 缺失或不在 `TRUSTED_WEB_ORIGINS` |
| 4400 / 4429 | 帧超限（`maxPayload` 64 KiB）由底层库给出 |

## 谁在用

- 对局页（`MatchView`）：一次 HTTP 读负责首屏，之后订阅 `match`。
- 房间页（`RoomView`）：订阅 `room`，席位、准备状态、开局即时可见。
- 大厅仍是轮询：房间列表变化慢，不值得为它维护订阅。

## 明确不做

- 不做写操作（发言 / 投票 / 托管应答）走 WebSocket：那条路的幂等、CSRF 与错误码已经在 HTTP 上做对了。
- 不做订阅历史（`since`）补差：重连后重新订阅拿快照，比维护「客户端还差哪几帧」简单且不会漏。
- 不做跨进程广播：对局推进与 HTTP 在同一个进程里，推给订阅者就是一次函数调用（见 ADR-007 修订）。
