# 03. HTTP 传输线

> HTTP 是环境服务的请求/响应与流式适配层：把共享 API 合同、浏览器资源、访客分享、设备/预览代理和 MCP 接到同一个服务端口，同时把授权判定留给各自的认证边界。

## 1. 这条线负责什么

HTTP 与 WS 共用一个 `HttpRouter.serve` 服务入口，但承担不同交互形态。HTTP 提供有界请求、JSON/文件响应、OAuth、签名资源 URL、SSE 和代理；WS 层独立挂入 `/ws`，承担双向 RPC/同步。HTTP 不是 RPC 的旁路授权：`EnvironmentHttpApi` 只定义线协议，handler 还必须按 scope 授权；媒体路由则复用 WebSocket upgrade 的凭据解析方式。装配位置见 `apps/server/src/server.ts:909` 与 `apps/server/src/server.ts:1429`，媒体认证见 `apps/server/src/auth/http.ts:164`。

这条线也把本机 Web 构建文件与开发代理兜底在同一端口提供；开发模式会阻止若干应由 Vite 代理的路径，并将 loopback 主机名重定向到配置的 dev URL。路径归一化和静态根约束在兜底 handler 内，而不是依赖反向代理。`apps/server/src/http.ts:478`、`apps/server/src/http.ts:514`。

## 2. 关键文件

| 文件路径                                                                                     | 作用                                                                                                                                              |
| -------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `apps/server/src/server.ts`                                                                  | 合并 HttpApi、原始 Router、MCP、WS 与流路由，并启动同一 HTTP 服务。`apps/server/src/server.ts:909`                                                |
| `apps/server/src/http.ts`                                                                    | 共享 API body limit、CORS、trace/span、签名资源响应、上传和 SPA 静态兜底。`apps/server/src/http.ts:288`                                           |
| `apps/server/src/httpCors.ts`                                                                | 浏览器 API 允许的方法/头、桌面 renderer origins、MCP 路径常量。`apps/server/src/httpCors.ts:3`                                                    |
| `apps/server/src/auth/http.ts`                                                               | HttpApi 认证上下文、scope helper、cookie、媒体请求鉴权与 auth 路由。`apps/server/src/auth/http.ts:164`                                            |
| `apps/server/src/eventStreamResponse.ts`                                                     | SSE 编码、心跳与禁止缓存/代理缓冲的响应头。`apps/server/src/eventStreamResponse.ts:7`                                                             |
| `apps/server/src/requestUrl.ts`                                                              | 从请求安全解析绝对 URL，代理/隧道环境也使用此入口。`apps/server/src/requestUrl.ts:7`                                                              |
| `apps/server/src/httpResponseErrorGuard.ts`                                                  | 防止 Node HTTP response 写入错误变成未处理错误，并处理启动中拒绝请求。`apps/server/src/httpResponseErrorGuard.ts:7`                               |
| `apps/server/src/outboundHttp.ts`                                                            | Node/Undici 出站 fetch 的 HTTP/1、macOS socket 错误和 Happy Eyeballs 平台补丁。`apps/server/src/outboundHttp.ts:9`                                |
| `apps/server/src/assets/AssetAccess.ts`                                                      | 签发并校验限时资源 bearer URL，确认规范路径/文件身份。`apps/server/src/assets/AssetAccess.ts:77`                                                  |
| `apps/server/src/assets/AttachmentUpload.ts`                                                 | 有大小声明与 HMAC 的临时附件上传 URL、流式落盘与校验。`apps/server/src/assets/AttachmentUpload.ts:36`                                             |
| `apps/server/src/attachmentStore.ts`、`apps/server/src/attachmentPaths.ts`                   | 附件 ID、存储路径、待认领清理和相对路径规范化。`apps/server/src/attachmentStore.ts:19`                                                            |
| `apps/server/src/guest/http.ts`                                                              | 独立访客 cookie 的兑换、消息、SSE、历史、渲染与附件路由。`apps/server/src/guest/http.ts:108`                                                      |
| `apps/server/src/peer/http.ts`、`apps/server/src/peer/linkThreadHttp.ts`                     | peer link 专用认证以及只读线程流/历史/条目 relay。`apps/server/src/peer/linkThreadHttp.ts:41`                                                     |
| `apps/server/src/device/DeviceHubProxy.ts`                                                   | 受 allowlist 与 scope 限制的本机设备 hub HTTP/WebSocket 代理。`apps/server/src/device/DeviceHubProxy.ts:26`                                       |
| `apps/server/src/preview/PreviewTunnel.ts`、`apps/server/src/preview/ServerBrowserStream.ts` | 受权的 loopback 端口隧道与浏览器预览流/上传。`apps/server/src/preview/PreviewTunnel.ts:157`、`apps/server/src/preview/ServerBrowserStream.ts:304` |
| `apps/server/src/speech/http.ts`、`apps/server/src/speech/stream.ts`                         | 语音 HttpApi 与独立 WebSocket 音频流。`apps/server/src/speech/http.ts:79`、`apps/server/src/speech/stream.ts:117`                                 |
| `apps/server/src/mcp/McpHttpServer.ts`                                                       | MCP HTTP transport、自有认证中间件和 session 失效时的流取消。`apps/server/src/mcp/McpHttpServer.ts:304`                                           |
| `apps/server/src/cloud/http.ts`                                                              | Connect/云端相关环境 API handler。`apps/server/src/cloud/http.ts:111`                                                                             |

## 3. 关键流程

### 3.1 路由装配与中间件链

`layerMakeRoutes` 将 `EnvironmentHttpApi` 的各组 handler（auth、OAuth、peer pairing、cloud、orchestration、project、pull request、speech、metadata、webhook）与原始路由、MCP、WS 合并。API 默认请求体上限为 1 MiB；只对挂入 HttpApi 的 API layer 应用 `layerApiBodyLimit`，访客 multipart、自定义上传等路由设置自己的边界。`apps/server/src/server.ts:909`、`apps/server/src/http.ts:288`。

服务层外还有请求根 span 与按路径关闭 tracing 的 middleware。签名 URL 将路径参数标记为 redacted，OTLP trace 导出关闭 tracing 避免每秒导出再产生过多 span。启动阶段另有 command readiness middleware；HTTP response 写错误由 Node server guard 吸收。`apps/server/src/http.ts:380`、`apps/server/src/http.ts:401`、`apps/server/src/http.ts:426`、`apps/server/src/server.ts:1429`、`apps/server/src/httpResponseErrorGuard.ts:7`。

### 3.2 鉴权与 CORS

标准环境 API 的认证上下文由 `layerAuthenticatedAuth` 构建，但是否需要哪种 scope 由 endpoint handler 调用 `requireEnvironmentScope` 决定；认证成功不代表所有操作都获准。原始路由也不会自动继承该上下文，必须自行调用认证 helper。`apps/server/src/auth/http.ts:243`、`apps/server/src/auth/http.ts:253`。

CORS 对 `/mcp` 不做浏览器 CORS 包装。普通环境 API 允许 wildcard 的非凭据请求；开发 origin、桌面 renderer origin 与额外 dev origin 才启用 credentialed CORS。CORS 是浏览器访问控制，不替代服务端鉴权。`apps/server/src/http.ts:315`、`apps/server/src/http.ts:340`、`apps/server/src/httpCors.ts:3`。

访客分享凭据不是环境 session：访客先用 share credential `POST /redeem` 兑换仅限 guest 路径的 HttpOnly、Secure、SameSite=Strict cookie，随后各路由校验 guest session。它不具备普通 RPC/WS/MCP 权限。访客消息路由在读取 multipart 前先校验 session，以免未认证请求触发大体积解析。`apps/server/src/guest/http.ts:108`、`apps/server/src/guest/http.ts:181`、`apps/server/src/guest/http.ts:187`；guest stream 会因 share 结束、过期或 Connect hostname / beta 状态变化而结束。`apps/server/src/guest/GuestShareService.ts:613`、`apps/server/src/guest/GuestShareService.ts:623`。

设备代理与 Preview Tunnel 的浏览器媒体请求使用 `authenticateMediaRequest`：cookie 或短期 `wsTicket` 先经 WebSocket upgrade 认证，再检查读/操作权限；这也是 `<img>`、浏览器媒体 API 无法设置 bearer header 时的适配。`apps/server/src/auth/http.ts:164`、`apps/server/src/device/DeviceHubProxy.ts:216`、`apps/server/src/preview/PreviewTunnel.ts:169`。

### 3.3 SSE 与流式响应

`eventStreamResponse` 将每个事件编码为 `data:` 帧，与 20 秒心跳合并；响应设置 `no-store, no-transform` 和 `x-accel-buffering: no`，避免缓存及代理/压缩缓冲。单个事件编码失败只丢弃该事件并告警，不中断整个 reader。`apps/server/src/eventStreamResponse.ts:7`。

SSE 的生命周期来自其上游 stream：例如 guest stream 由 `GuestShareService` 在 share 关闭、过期、撤销等状态结束；HTTP 客户端断开后响应 stream 的作用域结束，底层取消由 Effect/Stream 的资源作用域承接。MCP stream 则显式将 session invalidation 接到 `Stream.interruptWhen`，但 `events/stream` 不在外层提前切断，以便先发送 terminated 通知。`apps/server/src/guest/GuestShareService.ts:623`、`apps/server/src/guest/GuestShareService.ts:735`、`apps/server/src/mcp/McpHttpServer.ts:324`、`apps/server/src/mcp/McpHttpServer.ts:336`。因此不要把“连接关闭”理解成应用层必定收到一个独立取消请求；以各 stream 资源作用域和中断信号为准。

### 3.4 静态资源与附件上传

`/api/assets/*` 不是通用文件服务：调用方先依据权限签发 HMAC 资源 URL，route 再验证 token、规范路径和文件身份；HTML/SVG/XML 使用 sandbox CSP，音视频支持 Range，媒体不缓存。文件预览 URL 会在读取时重新验证路径资源。`apps/server/src/http.ts:134`、`apps/server/src/http.ts:224`、`apps/server/src/assets/AssetAccess.ts:631`、`apps/server/src/assets/AssetAccess.ts:1005`。

附件上传的 `/api/attachments/upload/*` 是签名、短时、单对象写入凭证；claims 绑定大小，`Content-Length` 若存在必须精确相等，写入时流式计数/哈希并做独占创建，不是登录 API，也不接受任意目标路径。系统附件 ID 仅允许安全扩展名集合与 `.bin`，路径从 ID 派生。`apps/server/src/http.ts:350`、`apps/server/src/assets/AttachmentUpload.ts:67`、`apps/server/src/assets/AttachmentUpload.ts:150`、`apps/server/src/attachmentStore.ts:19`。

访客上传另有 multipart 上限：最多 4 个附件、每文件 10 MiB，解析总量上限是 10 MiB 加 64 KiB 字段开销；领域层还会校验附件总数/大小及类型。不能把 10 MiB 注释误读为每种上传通用限制。`apps/server/src/guest/http.ts:132`、`apps/server/src/guest/http.ts:187`、`apps/server/src/guest/guestAttachments.ts:112`、`packages/contracts/src/guestShare.ts:25`。

### 3.5 访客与设备代理

Guest API 的每个读写端点都在 handler 中取 guest cookie token，再交 `GuestShareService` 校验 share、thread 与资源归属；guest render 也重查 share，返回 no-store 且 HTML sandbox，guest 文件只允许受控图片 inline，其他附件强制下载。`apps/server/src/guest/http.ts:79`、`apps/server/src/guest/http.ts:230`、`apps/server/src/guest/http.ts:305`。

DeviceHubProxy 不接受任意转发路径：先按 HTTP/WS allowlist 区分读路径与可变路径，再检查对应权限，过滤上游头并代理响应流；上游无效时可中断响应流。Preview Tunnel 只连本机 loopback 预览端口、禁止隧道连接回 server 自身，并设置 5 秒建连超时和背压。`apps/server/src/device/DeviceHubProxy.ts:26`、`apps/server/src/device/DeviceHubProxy.ts:194`、`apps/server/src/device/DeviceHubProxy.ts:181`、`apps/server/src/preview/PreviewTunnel.ts:31`、`apps/server/src/preview/PreviewTunnel.ts:80`。

## 4. 对外接口

下表把同一用途的路由合并展示；动态路径常量以定义处为准。标准 API 的最终 path 与 schema 在 contracts 中定义，handler 的 scope 是运行时检查。

| 路径前缀或用途                                                                                              | 定义位置                                                                                           | 是否需要鉴权                                                                                                                    |
| ----------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `/api/auth/*`、`/oauth/token`                                                                               | `packages/contracts/src/environmentHttp.ts:595`，handler `apps/server/src/auth/http.ts:286`        | session 查询、创建浏览器 session、token exchange 走各自 credential/bootstrap 流程；pairing/client 管理等还要求 `access:write`。 |
| `/.well-known/oauth-*`、`/oauth/mcp/*`                                                                      | `packages/contracts/src/environmentHttp.ts:681`，handler `apps/server/src/auth/mcpOAuthHttp.ts:75` | metadata/register/authorize 依 OAuth 阶段公开；token、approval、decision、revoke 验证 OAuth 状态/凭据。                         |
| `/api/orchestration/*`                                                                                      | `packages/contracts/src/environmentHttp.ts:778`                                                    | 需要环境 session 与 endpoint scope；由各 handler 检查。                                                                         |
| `/api/projects*`、pull request API                                                                          | `packages/contracts/src/environmentHttp.ts:822` 及 `apps/server/src/pullRequest/http.ts:10`        | 环境 session 与对应读/写 scope。                                                                                                |
| `/api/voice/*`                                                                                              | `packages/contracts/src/environmentHttp.ts:858`，`apps/server/src/speech/http.ts:79`               | 环境 session；默认 `orchestration:operate`，保存云端 key 要 `settings:write`。`apps/server/src/speech/http.ts:86`               |
| `/api/peer-link/client-pairing`                                                                             | `packages/contracts/src/environmentHttp.ts:1074`，`apps/server/src/peer/http.ts:26`                | MCP client 身份且限定 peer-link session；不接受线程 session。                                                                   |
| Webhook 方法路由                                                                                            | `packages/contracts/src/environmentHttp.ts:1101`，`apps/server/src/server.ts:921`                  | relay delivery proof / webhook 自身签名校验，不等同浏览器 session。                                                             |
| `/mcp`                                                                                                      | `apps/server/src/mcp/McpHttpServer.ts:1613`                                                        | MCP 自己的 bearer / invocation context；每次请求认证，能力再按工具访问策略限制。                                                |
| `/api/assets/*`                                                                                             | `apps/server/src/http.ts:426`、`apps/server/src/assets/AssetAccess.ts:77`                          | 签名 URL bearer token；非普通 session。                                                                                         |
| `/api/attachments/upload/*`                                                                                 | `apps/server/src/http.ts:471`、`apps/server/src/assets/AttachmentUpload.ts:36`                     | HMAC 上传 token + 绑定 size；无需 session cookie。                                                                              |
| `/api/guest/*`：redeem、session、messages、stream、render、item、history、command output、attachment、media | `apps/server/src/guest/http.ts:108`                                                                | redeem 使用分享凭据；其余使用 guest session cookie。                                                                            |
| Peer thread stream/history/item                                                                             | `apps/server/src/peer/linkThreadHttp.ts:96`                                                        | peer-link OAuth session；拒绝浏览器 Origin，且仅 peer link 可读。                                                               |
| `/api/device-hub/*`                                                                                         | `apps/server/src/device/DeviceHubProxy.ts:270`                                                     | 依请求为媒体 cookie/ticket + `orchestration:read` 或 `orchestration:operate`。                                                  |
| `/api/preview/tunnel`、`/api/preview-stream/*`                                                              | `apps/server/src/preview/PreviewTunnel.ts:22`、`apps/server/src/preview/ServerBrowserStream.ts:30` | preview tunnel 需要 `terminal:operate` 媒体认证；preview stream 使用自己的认证/ticket 逻辑。                                    |
| 语音 WebSocket stream                                                                                       | `apps/server/src/speech/stream.ts:117`                                                             | WebSocket upgrade 凭据 + `orchestration:operate`。                                                                              |
| `GET *` 静态资源与 SPA fallback                                                                             | `apps/server/src/http.ts:656`                                                                      | 通常无需 session；只服务配置静态目录且受路径根限制。                                                                            |

## 5. 约束与陷阱

- `EnvironmentHttpApi` 的 schema/路由定义不是授权策略本身；共享 session middleware 只建立 principal，具体 scope 在 handler/helper 里。原始 Router 更不自动受保护。`apps/server/src/auth/http.ts:243`、`apps/server/src/server.ts:925`。
- Guest share token 不能当作普通登录 session 使用；guest 与 peer-link 均为独立 audience，peer relay 只允许 peer-link OAuth client。`apps/server/src/peer/linkThreadHttp.ts:41`、`apps/server/src/guest/http.ts:108`。
- 不要把 `/api/assets` 和 `/api/attachments/upload` 混为普通附件接口：前者签发读取资源能力，后者签发一次受约束的写入能力；两者都是 bearer URL，应避免泄漏到日志。`apps/server/src/http.ts:426`、`apps/server/src/http.ts:471`。
- 默认 API body 上限 1 MiB 只覆盖明确套用该 middleware 的 API；guest multipart 自定义 limit，stream upload 还校验声明长度与实际字节。`apps/server/src/http.ts:288`、`apps/server/src/server.ts:923`、`apps/server/src/assets/AttachmentUpload.ts:150`。
- `outboundHttp.ts` 没有一个统一的 HTTP 请求总超时策略；此文件处理的是 Node fetch/Undici 协议与平台差异：Node 26 的 bundled Undici 8 可能启用 HTTP/2，切为 HTTP/1 来规避 idle-timeout stream 问题；macOS 忽略可选 QoS 的 `EINVAL`；Happy Eyeballs 尝试至少 1 秒。具体请求超时需到调用点找，不能推断全局 deadline。`apps/server/src/outboundHttp.ts:9`、`apps/server/src/outboundHttp.ts:29`、`apps/server/src/outboundHttp.ts:39`、`apps/server/src/outboundHttp.ts:59`。
- 流式响应不应在编码失败时全局 fail，也不应把上游 session 撤销等同于立即关闭所有事件流；MCP event stream 需先终止通知，guest stream 有自身 share 生命周期。HTTP 客户端断连依赖 response stream scope 取消消费。`apps/server/src/eventStreamResponse.ts:15`、`apps/server/src/mcp/McpHttpServer.ts:324`、`apps/server/src/guest/GuestShareService.ts:623`。
- 静态 fallback 的 MIME、缓存和 CSP 会影响 HTML 安全与部署更新；HTML 不使用通用 304，带 hash 的文件只有出现在 manifest 才 immutable。`apps/server/src/http.ts:601`、`apps/server/src/http.ts:632`。

## 6. 与其他线的关系

<!-- related -->

> 相关线：[02 WebSocket RPC](./02-transport-ws.md) · [09 MCP 工具面](./09-mcp-tools.md) · [10 认证授权](./10-auth.md) · [11 远程与云](./11-remote-cloud.md) · [18 辅助能力](./18-capabilities.md)

- **WS 与同步线：**两者同端口但不是同一协议。WebSocket `/ws` 是交互式双向 RPC/事件同步；HTTP orchestration API 提供快照/历史等请求响应补充；图片、设备预览等不能方便带 bearer header 的媒体场景使用 ticket/cookie 认证。`apps/server/src/server.ts:935`、`apps/server/src/auth/http.ts:164`。
- **Effect 服务与领域线：**路由保持薄适配：HTTP handler 负责解析请求、认证、编码响应，实际 guest、资产、speech、cloud 等行为交由 Effect 服务。例：访客路由调用 `GuestShareService`，资源 route 调用 `resolveAsset`，语音 route 调用 `SpeechService`。`apps/server/src/guest/http.ts:181`、`apps/server/src/http.ts:426`、`apps/server/src/speech/http.ts:82`。
- **远程与 T3 Connect：**客户端仍直连目标 environment；Connect relay 通常不承载此 HTTP 数据面。请求 URL 要正确考虑反代/隧道转发头，peer-link 另有 bearer 身份和线程 relay；预览隧道则在目标环境一侧连接本机端口。`apps/server/src/requestUrl.ts:7`、`apps/server/src/peer/linkThreadHttp.ts:45`、`apps/server/src/preview/PreviewTunnel.ts:80`。
- **MCP 与 agent 能力线：**`/mcp` 是独立 HTTP transport 与认证 audience；不应把 MCP bearer 当普通环境 session。工具权限仍由工具访问策略/服务逻辑决定。`apps/server/src/mcp/McpHttpServer.ts:304`、`apps/server/src/mcp/McpHttpServer.ts:1613`。
