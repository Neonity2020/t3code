# 02. WebSocket RPC 传输线

> `/ws` 是环境级 RPC 传输入口：HTTP upgrade 时验证会话，之后以 contracts 注册的 RPC 协议逐次授权并将请求交给 server services，订阅流复用同一双向 socket。

## 1. 这条线负责什么

这条线把客户端的 WebSocket 帧接入 `effect/rpc`：验证 orchestration protocol 兼容版本、认证 upgrade、建立带 JSON 序列化的 RPC server、将请求分发给 handler，并保持流式结果与推送直到连接或会话失效。`/ws` 路由定义于 `apps/server/src/ws.ts:3993`，并挂入总路由集合（`apps/server/src/server.ts:909`、`apps/server/src/server.ts:935`）。

它不把“socket 已连接”当成“客户端拥有全部能力”。upgrade 得到的 session 只提供身份和 scope；实际调用由 `RpcAuthorization` 对每个解码后的 RPC 重新检查。RPC 定义中的错误 schema 和授权中间件共同决定可作为协议错误返回的失败；认证失败发生在 upgrade 阶段，走 HTTP 响应而非 RPC 错误帧（`apps/server/src/ws.ts:4008`、`apps/server/src/ws.ts:4143`；`apps/server/src/auth/RpcAuthorization.ts:381`）。

## 2. 关键文件

| 文件路径                                              | 作用                                                                                                                             |
| ----------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `apps/server/src/ws.ts`                               | 注册 `/ws`、构造 `WsRpcGroup` 的 handlers、装配 authorization/instrumentation、绑定会话生命周期与 heartbeat。                    |
| `packages/contracts/src/rpc.ts`                       | 定义 `WS_METHODS`、各 `Rpc.make` 的输入/输出/错误 schema 和总 `WsRpcGroup`。                                                     |
| `packages/contracts/src/orchestrationV2.ts`           | 定义新 orchestration v2 的 WS 方法名和 wire schema。                                                                             |
| `apps/server/src/auth/EnvironmentAuth.ts`             | 验证 WebSocket ticket、DPoP 绑定及一次性证明，并返回 session/scopes（`apps/server/src/auth/EnvironmentAuth.ts:1553`、`:1584`）。 |
| `apps/server/src/auth/RpcAuthorization.ts`            | 将 RPC method/payload 映射到 scope，拒绝缺少 scope 的调用；细化依 payload 决定的授权。                                           |
| `packages/contracts/src/clientRpcPermissions.ts`      | 客户端受限方法的增量 scope 表；服务端仍会执行最终授权。                                                                          |
| `apps/server/src/auth/replayMarkers.ts`               | 定期清理 DPoP/cloud proof replay marker；不是 socket 重连或 RPC 请求去重机制。                                                   |
| `apps/server/src/observability/RpcInstrumentation.ts` | RPC 中间件记录调用观测信息（`apps/server/src/observability/RpcInstrumentation.ts:297`）。                                        |
| `apps/server/src/socketHeartbeat.ts`                  | 在 WebSocket writer 上每 20 秒写入 `Pong` wire frame，维持代理的空闲连接。                                                       |
| `apps/server/src/terminal/OutputProtocol.ts`          | 对 terminal 及部分长流 RPC 做 ACK 窗口和排队上限，限制慢消费者造成的积压。                                                       |
| `apps/server/src/httpResponseErrorGuard.ts`           | 在 Node HTTP upgrade socket 上监听写错误，避免底层 response/socket 错误成为未处理事件。                                          |
| `apps/server/src/eventStreamResponse.ts`              | HTTP SSE 的心跳/无缓存辅助；不是 `/ws` 的 RPC 传输层。                                                                           |
| `apps/server/src/server.ts`                           | 将 `Ws.layer` 合并进路由并启动 HTTP router。                                                                                     |

## 3. 关键流程

### 连接建立 → 鉴权

1. Node HTTP server 先由 `guardHttpResponseWriteErrors` 监听 upgrade socket 的 `error`；routes 完成装配后 `HttpRouter.serve` 接管请求（`apps/server/src/httpResponseErrorGuard.ts:7`、`apps/server/src/server.ts:1429`）。
2. `GET /ws` 读取 URL 并检查 orchestration protocol；不兼容时返回 HTTP 426 JSON，不进行 RPC 握手（`apps/server/src/ws.ts:3993`、`:3996`）。
3. `EnvironmentAuth.authenticateWebSocketUpgrade(request, "rpc")` 校验 RPC ticket。ticket 从认证 HTTP 路径取得，避免长期 bearer token 放进 socket URL；DPoP 票据要求对应 proof，proof 的 `jti` 在首次使用后不可重放（`apps/server/src/auth/EnvironmentAuth.ts:1553`、`:1584`、`:1603`）。`replayMarkers.ts` 只按小时清理过期 marker，并不为 RPC mutation 提供幂等性（`apps/server/src/auth/replayMarkers.ts:16`、`:25`）。

### 授权 → 分发

4. `authenticateWebSocketUpgrade` 返回 session 后，服务端以 `session.scopes` 构造 `RpcAuthorization.layer`，再通过 `RpcServer.make(ServerWsRpcGroup, WS_RPC_SERVER_OPTIONS)` 运行 RPC server（`apps/server/src/ws.ts:4028`、`:4030`、`:4034`）。因此认证只发生在连接入口，授权发生在每个 RPC 请求。
5. `requiredScopesForRpcCall` 先处理 payload-dependent 规则，再使用 `clientRpcRequiredScopes` 的受限方法表；没有额外 client-guard 时查完整的 `RPC_REQUIRED_SCOPES`。缺失声明直接抛错，避免新方法意外无保护；缺 scope 返回 `EnvironmentAuthorizationError`（`apps/server/src/auth/RpcAuthorization.ts:273`、`:310`、`:381`）。
6. 成功授权后才执行 handler；可选 `onAuthorized` 记录 feature 使用数据。middleware 的顺序是 `RpcInstrumentation` 包裹 authorization（`apps/server/src/ws.ts:757`、`:4034`；`apps/server/src/auth/RpcAuthorization.ts:368`）。
7. handlers 由 `layerWsRpc` 按 contracts RPC tag 映射到 service；RPC 数量较多时再依 `server`、`pullRequests`、`issues`、`issueTrackers`、`provider`、`orchestration` 前缀拆成两个 disjoint handler groups，以控制 TS 类型实例化开销，不改变 wire 方法集合（`apps/server/src/ws.ts:760`、`:765`、`:3958`）。

### 订阅/推送

8. subscription 是返回 `Stream` 的 RPC，而不是另一条 socket。例如 orchestration shell/thread、terminal output、provider auth、VCS、preview、device 和 server config 都在 RPC handler 映射为 stream（`apps/server/src/ws.ts:2441`、`:2447`、`:3612`、`:3681`）。传输层会把 stream item 编码成 RPC 响应帧，经同一 socket 发回。
9. shell/thread 增量流的恢复语义由领域层实现：客户端可带 `afterSequence`，服务端验证 replay 区间；超出可恢复边界则回退 snapshot，再接 live tail。shell 先发送初始 snapshot，再衔接 high-water 后的事件；被裁剪数据导致无法安全续传时走 snapshot（`apps/server/src/ws.ts:953`、`:1190`、`:1391`、`:1419`、`:1441`）。这让投影快照与事件 tail 有明确的序列边界，不等于所有订阅都有相同 replay 语义。
10. 对 terminal attach/observe 使用按字节窗口，限制为最多 8 个 pending chunks 或约 64 KiB；server config、shell、thread stream 使用按 chunk count 的窗口，避免多 MB 快照为计量而重复序列化（`apps/server/src/terminal/OutputProtocol.ts:16`、`:25`、`:30`、`:73`）。超大 frame 的拆分由 URL 中 `SOCKET_FRAME_PARTS_QUERY_PARAM` opt-in，外加 heartbeat wrapper（`apps/server/src/ws.ts:4113`、`:4122`）。未在代码中确认 `/ws` 通用入站消息大小上限；也未确认所有 stream 都受 `OutputProtocol` 窗口保护。

### 断开

11. handshake 成功后 `markConnected(sessionId)`；RPC socket 完成或异常退出、或 `awaitInvalidation(sessionId, proofKeyThumbprint)` 先完成时，`raceFirst` 结束请求，release 调用 `markDisconnected`（`apps/server/src/ws.ts:4128`、`:4131`、`:4141`）。因此撤销 session 能关闭已建立的 socket；token 到期本身与 session 撤销不是一回事，具体 renew 策略见 connection runtime 文档。
12. socket 断开不会由 server 在该连接上自动重放 mutation。客户端连接 supervisor 负责 transport retry；应用层订阅按其游标/缓存策略重新订阅（`docs/internals/09_connection-runtime.md`）。

## 4. 对外接口

方法全集以 `packages/contracts/src/rpc.ts:506` 的 `WS_METHODS`、`packages/contracts/src/orchestrationV2.ts:4257` 的 `ORCHESTRATION_V2_WS_METHODS` 和 `WsRpcGroup` 注册表为准（`packages/contracts/src/rpc.ts:2589`）。以下按命名空间归纳，非详尽逐方法清单：

| 方法名前缀                                                               | 负责领域                                               | 定义位置                                                                                        |
| ------------------------------------------------------------------------ | ------------------------------------------------------ | ----------------------------------------------------------------------------------------------- |
| `server.*`、`provider.*`                                                 | 服务状态/设置、更新、诊断、供应商登录与安装            | `packages/contracts/src/rpc.ts:506`、`apps/server/src/ws.ts:2820`                               |
| `orchestration.*`（v2）                                                  | thread 命令、shell/thread 读取与订阅、工作流及差异查询 | `packages/contracts/src/orchestrationV2.ts:4257`、`apps/server/src/ws.ts:2441`                  |
| `projects.*`、`filesystem.*`、`workspace.*`、`assets.*`、`attachments.*` | 项目文件、工作区、附件与资源 URL                       | `packages/contracts/src/rpc.ts:506`、`apps/server/src/ws.ts:3263`                               |
| `terminal.*`、`preview.*`、`device.*`                                    | 终端、预览和设备生命周期/事件                          | `packages/contracts/src/rpc.ts:506`、`apps/server/src/ws.ts:3581`                               |
| `vcs.*`、`git.*`、`sourceControl.*`、`review.*`                          | 本地版本控制与代码托管操作/读取                        | `packages/contracts/src/rpc.ts:506`、`apps/server/src/ws.ts:3153`                               |
| `pullRequests.*`、`issues.*`、`issueTrackers.*`                          | PR、issue 与 tracker 集成                              | `packages/contracts/src/rpc.ts:506`、`apps/server/src/ws.ts:2092`、`apps/server/src/ws.ts:3062` |
| `peerLinks.*`、`threadHandoff.*`                                         | 环境关联、远端 thread 读取/移动                        | `packages/contracts/src/rpc.ts:506`、`apps/server/src/ws.ts:2894`                               |
| `workflows.*`、`scheduledTasks.*`、`secrets.*`                           | 工作流、计划任务及 agent secret 请求                   | `packages/contracts/src/rpc.ts:506`、`apps/server/src/ws.ts:2458`                               |
| `mcpApps.*`、`agentSessions.*`、`cloud.*`                                | MCP Apps、agent session 与 relay 操作                  | `packages/contracts/src/rpc.ts:506`、`apps/server/src/ws.ts:2766`、`apps/server/src/ws.ts:3036` |

**订阅机制。** wire contract 用 `Rpc.make(..., { stream: true })` 声明流（例如 `packages/contracts/src/rpc.ts:894` 起的 provider handoff 定义）；服务端 handler 返回 Effect `Stream`，RPC 协议负责编码到同一 socket。具体订阅生命周期、cursor 与重连是否能续传取决于各 handler；只有 orchestration shell/thread 可从本文件明确看到 sequence replay/snapshot 机制（`apps/server/src/ws.ts:953`、`:1190`）。

**错误回传。** upgrade 前的协议不兼容返回 HTTP 426；ticket/认证失败转换成 `EnvironmentAuthInvalidError` 或 `EnvironmentInternalError` 再由 `HttpServerRespondable.toResponse` 输出 HTTP（`apps/server/src/ws.ts:3996`、`:4143`）。升级后的 scope 不足由 authorization middleware 失败为 `EnvironmentAuthorizationError`；各 `Rpc.make` 的 `error` schema 声明业务错误 union 与授权错误，RPC server 将可编码失败作为请求级协议错误返回。`WS_RPC_SERVER_OPTIONS.disableFatalDefects` 用来避免默认 socket 级 fatal defect frame 终止所有 pending 请求（`apps/server/src/ws.ts:3966`；示例 contract：`packages/contracts/src/rpc.ts:789`）。未被某个 RPC 错误 schema覆盖的 defect 如何编码，须按 Effect RPC 协议实现判定；本文件未逐项确认。

## 5. 约束与陷阱

- **socket 认证 ≠ 方法授权。** `session.scopes` 固定于已认证会话，但每个请求仍由 middleware 检查；不要把握手成功理解为全方法开放（`apps/server/src/ws.ts:4034`；`apps/server/src/auth/RpcAuthorization.ts:381`）。
- **客户端白名单是增量限制，不是服务端权限来源。** `CLIENT_GUARDED_RPC_SCOPES` 明确标为 incremental；服务端会结合它与 `RPC_REQUIRED_SCOPES` 检查，不能只改 client map（`packages/contracts/src/clientRpcPermissions.ts:21`；`apps/server/src/auth/RpcAuthorization.ts:35`）。
- **有些 scope 依请求内容变化。** settings patch、project mutation、资源类型、secret reference、特定 Git/peer/guest 操作会要求多个或不同 scopes；新增分支必须在授权函数与 contract 一起维护（`apps/server/src/auth/RpcAuthorization.ts:285`、`:310`；`packages/contracts/src/clientRpcPermissions.ts:119`）。
- **回压是按流选择的。** 不要假设所有长流都有统一字节预算；输出窗口只覆盖列出的 streams。通用 WebSocket frame/message 大小限制未在代码中确认（`apps/server/src/terminal/OutputProtocol.ts:25`）。
- **snapshot 与 stream 不是一个原子 payload。** orchestration 的 snapshot sequence/high-water 与 replay 边界共同保证衔接；绕过 `subscribeOrchestrationV2Shell/Thread` 自行拼接会破坏去重/续传一致性（`apps/server/src/ws.ts:966`、`:1419`）。
- **断线重连不等于请求重放。** client runtime 拥有重试；mutation 是否可安全重复由具体操作的幂等策略负责，不能依赖 transport 自动补发（`docs/internals/09_connection-runtime.md`）。
- **heartbeat 是协议 frame。** 每 20 秒的 `{"_tag":"Pong"}` 用来穿越会关闭 idle upstream 的代理；RPC 客户端把任何 decoded frame 视为存活，且忽略 unsolicited pong（`apps/server/src/socketHeartbeat.ts:6`、`:9`）。
- **replay marker 不提供业务幂等。** 其目标是拒绝 DPoP/cloud proof 重放并周期性清理，不要将其当成 RPC request id 去重存储（`apps/server/src/auth/replayMarkers.ts:12`、`:25`）。

## 6. 与其他线的关系

<!-- related -->

> 相关线：[03 HTTP 传输](./03-transport-http.md) · [04 编排内核](./04-orchestration-core.md) · [10 认证授权](./10-auth.md) · [17 项目与终端](./17-project-terminal.md)

- **认证与 HTTP 授权线：** `/ws` 使用 `EnvironmentAuth` 的 RPC audience ticket；ticket mint、DPoP 与 scope grant 属于 auth 线。MCP client 不是此 WebSocket audience，guest share token 也不是 session（`apps/server/src/auth/EnvironmentAuth.ts:1584`；`docs/internals/04_environment-auth.md`）。
- **Effect service 与 orchestration 线：** `ws.ts` 主要是协议 adapter/handler map，实际操作交给 orchestration、provider、workspace、VCS 等 services；订阅投影由对应领域 service 管理（`docs/internals/02_effect-services.md`；`apps/server/src/ws.ts:953`）。
- **client connection runtime：** web/desktop/mobile 共享客户端连接 owner；客户端负责 retry 与环境级注册，服务端 socket 负责单次会话和订阅流。缓存/游标策略不等于服务端保持旧 socket（`docs/internals/09_connection-runtime.md`）。
- **HTTP/SSE 与其它路由：** `eventStreamResponse` 服务于 SSE，使用文本 `: ping` 并设置 no-buffer headers；WebSocket 使用 RPC framed messages 和 `Pong`。两者心跳存在的原因相似，但帧、错误和重连语义不同（`apps/server/src/eventStreamResponse.ts:11`；`apps/server/src/socketHeartbeat.ts:9`）。总路由同时挂载 HTTP APIs、MCP、static、assets 与 `Ws.layer`（`apps/server/src/server.ts:909`、`:935`）。
- **terminal output backpressure：** terminal 长流与 shell/thread/config 流的排队节制在 `OutputProtocol`，属于传输适配边界；领域服务仍决定发什么事件，客户端仍负责维护消费状态（`apps/server/src/terminal/OutputProtocol.ts:73`）。
