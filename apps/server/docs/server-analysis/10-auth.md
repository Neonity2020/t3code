# 10. 认证、授权与密钥线

> 一句话定位：回答三个问题——**你是谁**（会话、配对、DPoP）、**你能做什么**（scope → RPC 方法/工具）、**哪些能力被管理员锁死**（托管策略）——并把敏感配置交给 agent 时不泄露原文。

## 1. 这条线负责什么

- **凭据体系**：一次性配对链接（pairing link）→ 长期会话（session）→ WebSocket 票据 / MCP 客户端令牌。全部由 `EnvironmentAuth` 一个服务发出与吊销。
- **Scope 模型**：一组 `AuthEnvironmentScope`（`orchestration:read`、`orchestration:operate`、`providers:manage`、`settings:write`、`environment:maintain`、`terminal:*`、`filesystem:*`、`relay:*`、`access:*`、`diagnostics:read`、`preview:operate`、`source-control:write` 等），定义在 `packages/contracts/src/auth.ts:31-71`。
- **方法级授权**：把每个 WS 方法映射到所需 scope（`RpcAuthorization.ts:45` 的 `RPC_REQUIRED_SCOPES`）。**socket 认证通过 ≠ 每个方法都授权**——这是本线的核心不变量。
- **请求完整性**：DPoP 风格的请求绑定与重放防护（`dpop.ts`、`replayMarkers.ts`）。
- **访客分享**：`guest/` 提供一条完全不同的、给未登录外部人用的只读+发言路径。
- **托管策略**：`policy/` 决定这台服务器允许什么（能否远程客户端、能否连 T3 Connect、哪些 provider 可用、哪些设置被管理员接管），并能生成 macOS/Windows 的系统策略描述文件。
- **密钥**：服务器自身的 secret 存储（`auth/ServerSecretStore.ts`）与"设置里引用的 secret"（`secrets/`，可由 1Password 等 secret provider 解析）。

## 2. 关键文件

| 文件路径                                        | 作用                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| ----------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `apps/server/src/auth/EnvironmentAuth.ts`       | 认证中枢。所有凭据的签发、校验、吊销都在这里：`issuePairingCredential`（:587）、`issueStartupPairingCredential`（:593）、`issueSession`（:601）、`authenticateHttpRequest`（:628）、`authenticateWebSocketUpgrade`（:631）、`issueWebSocketTicket`（:635）、`issueStartupPairingUrl`（:639）、`authenticateMcpClient`（:642）、`issueMcpClientSession`（:651）、`consumeMcpApprovalCode`（:673）、`issueConnectCredential`（:561）、`revoke*` 系列（:584-625）。 |
| `apps/server/src/auth/EnvironmentAuthPolicy.ts` | `EnvironmentAuthPolicy` 服务（:14）与 `resolveServerAuthPolicy`（:22），决定这台服务器用哪种认证模式（本地 / 远程 / 托管）。                                                                                                                                                                                                                                                                                                                                     |
| `apps/server/src/auth/RpcAuthorization.ts`      | **方法级授权表**：`RPC_REQUIRED_SCOPES`（:45）把 WS 方法映射到 scope；`requiredScopeForRpcMethod`（:263）做查找；`rpcAuthorizationError`（:274）生成授权错误；`requiredScopeForDeviceList`（:391）处理"按输入参数决定 scope"的少数动态场景。                                                                                                                                                                                                                     |
| `apps/server/src/auth/SessionStore.ts`          | 会话存储与令牌签名校验。`IssuedSession`（:46）/ `VerifiedSession`（:56）/ `VerifiedWebSocketTicket`（:70）；错误被拆得很细（:84-148）：格式错误、签名错、载荷错、过期、未知、不可续期、已吊销——不同错误对应不同的客户端行为。                                                                                                                                                                                                                                    |
| `apps/server/src/auth/PayloadSigner.ts`         | 签名/验签抽象（:9 的接口、:35 的 `fromSecret`、:42 的 `make`）。                                                                                                                                                                                                                                                                                                                                                                                                 |
| `apps/server/src/auth/dpop.ts`                  | 请求绑定与重放防护：`checkRequestDpopProof`（:57）、`verifyRequestDpopProof`（:133）、`mapDpopReplayStoreError`（:43）；`DPOP_REPLAY_MARKER_PREFIX`（:22）。                                                                                                                                                                                                                                                                                                     |
| `apps/server/src/auth/replayMarkers.ts`         | 重放标记的保留期（`REPLAY_MARKER_MAX_AGE = 1 天`，:22）与定期清理（:25），`layer`（:58）挂到 Effect 运行时。                                                                                                                                                                                                                                                                                                                                                     |
| `apps/server/src/auth/PairingGrantStore.ts`     | 配对链接与 bootstrap 凭据的持久化。`BootstrapGrant`（:37）与一整套语义化错误（:46-206）：未知 / 过期 / proof key 不匹配 / 不可用 / scope 未授权 / 连接待批准 / 内部错误。                                                                                                                                                                                                                                                                                        |
| `apps/server/src/auth/ServerSecretStore.ts`     | 服务器自身的密钥存储（`ServerSecretStore` 服务，:152；`make`，:168）。错误按原因拆开：名称非法、读失败、临时路径失败、持久化失败、随机数生成失败、并发读失败、删除失败、解码/编码失败（:21-144）。                                                                                                                                                                                                                                                               |
| `apps/server/src/auth/http.ts`                  | HTTP 侧的认证中间件。`layerAuthenticatedAuth`（:253）在每个受保护请求前调 `authenticateHttpRequest`（:261）；DPoP 校验失败时追加 challenge header（:395-397）。                                                                                                                                                                                                                                                                                                  |
| `apps/server/src/auth/utils.ts`                 | 小工具：cookie 名解析（:18、:46）、loopback 绑定判定（:61）、远端可达 host 判定（:70）、base64url 编解码（:73、:79）、**定时安全比较**（:83）、客户端元数据派生（:182）。                                                                                                                                                                                                                                                                                        |
| `apps/server/src/auth/serverInternalPaths.ts`   | 服务器内部路径的判定（内部请求不走公网鉴权路径）。                                                                                                                                                                                                                                                                                                                                                                                                               |
| `apps/server/src/guest/GuestShareService.ts`    | 访客分享服务（:141），错误 `GuestShareAccessError`（:96），`layer`（:818）。                                                                                                                                                                                                                                                                                                                                                                                     |
| `apps/server/src/guest/http.ts`                 | 访客 HTTP 路由（`layer`，:355）与提交读取（`readSubmission`，:143）。                                                                                                                                                                                                                                                                                                                                                                                            |
| `apps/server/src/guest/guestAttachments.ts`     | 访客上传：`GUEST_UPLOAD_HEADER_BYTES = 12`（:38）、`matchesImageSignature`（:53）——**靠文件头魔数校验图片类型**、`guestHostImageType`（:68）、`classifyGuestUploads`（:107）。                                                                                                                                                                                                                                                                                   |
| `apps/server/src/guest/guestView.ts`            | 访客视图的裁剪（`guestThreadModel` :9、`guestShareView` :24）——访客看到的模型被重写。                                                                                                                                                                                                                                                                                                                                                                            |
| `apps/server/src/policy/ManagedPolicy.ts`       | 托管策略服务（:33），`load`（:175）、`fromDocument`（:79）、`loadedPolicy`（:51）、`deniedBy`（:71）。                                                                                                                                                                                                                                                                                                                                                           |
| `apps/server/src/policy/managedLimits.ts`       | 策略施加的限制：`allowsAuthPolicy`（:62）、`allowsRemoteClients`（:72）、`allowsConnect`（:76）、`refuseConnect`（:86）、`closeTailscaleServeTo`（:107）、`refuseRemoteClients`（:202）、`checkServerReachability`（:210）。                                                                                                                                                                                                                                     |
| `apps/server/src/policy/managedProviders.ts`    | 哪些 provider 被允许：`unmanagedProviders`（:132）、`disallowedDriverReason`（:142）、`providerHostEnvironment`（:160）、`makeManagedProviders`（:304）。                                                                                                                                                                                                                                                                                                        |
| `apps/server/src/policy/managedSettings.ts`     | 哪些设置被管理员接管：`unmanagedSettings`（:177）、`listManageableSettings`（:250）、`makeManagedSettings`（:280）。                                                                                                                                                                                                                                                                                                                                             |
| `apps/server/src/policy/policyTemplates.ts`     | 生成系统级策略文件：`windowsAdmx`（:232）、`windowsAdml`（:285）、`macosProfile`（:355）。                                                                                                                                                                                                                                                                                                                                                                       |
| `apps/server/src/secrets/SecretRequests.ts`     | agent 触发的密钥请求流程（`SecretRequests` 服务，:72；`layer`，:450）。                                                                                                                                                                                                                                                                                                                                                                                          |
| `apps/server/src/secrets/SecretResolver.ts`     | 把 settings 里的 secret 引用解析成实际值，driver 来自 `BUILT_IN_SECRET_PROVIDER_DRIVER_LIST`（1Password）。                                                                                                                                                                                                                                                                                                                                                      |
| `apps/server/src/secrets/SecretCheck.ts`        | 密钥可用性检查（`SecretCheck` 服务，:9）。                                                                                                                                                                                                                                                                                                                                                                                                                       |

## 3. 关键流程

### 3.1 凭据的三级发放

1. **配对链接**：`issuePairingCredential`（`EnvironmentAuth.ts:587`）签发一个带 scope 的、有限期的凭据；`issueStartupPairingUrl`（:639）生成启动时打印/展示的配对 URL。凭据本身由 `PairingGrantStore` 持久化，bootstrap 凭据有一整套细分错误（`PairingGrantStore.ts:46-206`），其中 `BootstrapCredentialConnectApprovalPendingError`（:92）表示"需要先在设备上批准"。
2. **会话**：`issueSession`（:601）把配对凭据换成带 subject、client 元数据、过期时间的会话令牌。
3. **传输专用票据**：`issueWebSocketTicket`（:635）签发一次性 WS 票据；`issueMcpClientSession`（:651）/ `consumeMcpApprovalCode`（:673）服务 MCP 客户端。

会话验证在 `SessionStore.ts`，错误被刻意细分（:84-148）——`SessionTokenExpiredError` 与 `SessionTokenRevokedError` 对客户端意味着不同的补救动作，不能合并成一个"未授权"。

### 3.2 认证 ≠ 授权

- 请求进来先**认证**：`auth/http.ts:261` 的 `authenticateHttpRequest` 或 WS 升级时的 `authenticateWebSocketUpgrade`（`EnvironmentAuth.ts:631`），确定调用方是谁、持有哪些 scope。
- 再**授权**：`RpcAuthorization.ts:45` 的 `RPC_REQUIRED_SCOPES` 为每个方法声明所需 scope；`requiredScopeForRpcMethod`（:263）查表。**没有列入表的方法走默认策略**——新增 WS 方法时如果忘了加表，行为会由 `CLIENT_GUARDED_RPC_SCOPES`（来自 `packages/contracts/src/clientRpcPermissions.ts`）与默认分支决定，这是本线最容易出错的地方。
- 少数方法的 scope 依赖输入参数（例如列出设备时按 host 决定），这类走 `requiredScopeForDeviceList`（:391）这类专用函数，而不是塞进静态表。

### 3.3 请求完整性与重放

`dpop.ts` 的 `checkRequestDpopProof`（:57）/ `verifyRequestDpopProof`（:133）把请求与某个密钥绑定；重放标记由 `replayMarkers.ts` 管理，保留 1 天（:22）并定期清理（:25）。HTTP 侧在 proof 校验失败时追加 challenge header（`auth/http.ts:395-397`），让客户端知道该怎么重试。

### 3.4 访客路径（与登录路径完全不同）

- 访客不拿会话，走 `guest/http.ts:355` 的独立路由组，读写由 `GuestShareService`（:141）把范围限制在被分享的那条线程上。
- 上传受限：`guestAttachments.ts:53` 的 `matchesImageSignature` 用**文件头魔数**校验类型（不信声明的 MIME），`GUEST_UPLOAD_HEADER_BYTES = 12`（:38）是要读的魔数长度。
- 访客看到的模型被 `guestView.ts` 重写（:9、:24），避免访客间接探测到不可见模型。
- 访客错误用 `GuestShareAccessError`（:96），不泄露"存在但无权"与"不存在"的区别。

### 3.5 托管策略的施加点

`ManagedPolicy`（:33）加载策略文档（:175），然后在不同领域各自解释：

- 能否有远程客户端：`managedLimits.ts:72` / `:202`。
- 能否连 T3 Connect：`:76` / `:86`。
- Tailscale Serve 要收到什么范围：`:107` 的 `closeTailscaleServeTo`。
- 可达性检查：`:210` 的 `checkServerReachability`。
- provider 白名单：`managedProviders.ts:142` 的 `disallowedDriverReason`。
- 设置接管：`managedSettings.ts:250` 的 `listManageableSettings`。
- 策略还能落到系统层：`policyTemplates.ts` 生成 Windows ADMX/ADML（:232、:285）与 macOS profile（:355）。

`deniedBy`（:71）提供统一的"因为策略 X 被拒绝"表达。

### 3.6 密钥的两条路

1. **服务器自己的密钥**（签名密钥、bootstrap secret 等）存 `ServerSecretStore`（:152）：写临时文件 → 原子落盘（`SecretStoreTemporaryPathError` / `SecretStorePersistError` 区分这两种失败）。
2. **settings 引用的外部密钥**：`secrets/SecretResolver.ts` 用 secret provider（1Password）解析；agent 需要某个密钥时走 `SecretRequests`（:72）——请求与下发分离，密钥原文不进入日志与事件。

## 4. 对外接口

- **WS 方法**：授权表在 `RpcAuthorization.ts:45`；scope 本身由 `packages/contracts/src/auth.ts:51` 定义，客户端从 `authScopeResponse`（`auth.ts:93`）/ `authScopeRequiredResponse`（:116）拿到可用与所需权限。
- **HTTP**：`auth/http.ts` 提供配对、会话、MCP OAuth 相关端点（`McpOAuth.ts` / `mcpOAuthHttp.ts` 专门处理 MCP 的 OAuth 流）；`guest/http.ts` 是访客端点。
- **CLI**：`t3 auth`（`cli/auth.ts`）、`t3 pair`（`cli/pair.ts`）、`t3 policy`（`cli/policy.ts`）、`t3 environment`（`cli/environment.ts`）。
- **MCP**：`authenticateMcpClient` / `issueMcpClientSession` / `consumeMcpApprovalCode` 是 MCP 接入的入口。
- **策略文件**：`policyTemplates.ts` 产出可下发的系统策略。

## 5. 约束与陷阱

- **认证通过不代表方法可用**：任何新增 WS 方法都必须显式进入 `RPC_REQUIRED_SCOPES` 或 `CLIENT_GUARDED_RPC_SCOPES`，否则授权模型会静默失效。这两个常量都在 `contracts` 包里，改动要跨包同步。
- **scope 是契约的一部分**：`packages/contracts/src/auth.ts:82` 有 `legacyScopes`，`:103` 有 `legacyParents`——旧 scope 的兼容映射，改 scope 名字要同步处理，否则老客户端会突然失权。
- **不要用"一个未授权错误"覆盖全部失败**：会话错误是拆开的（过期 / 吊销 / 未知 / 不可续期），客户端据此决定是重新配对还是提示用户。
- **比较令牌必须定时安全**：`auth/utils.ts:83` 的 `timingSafeEqualBase64Url`。
- **访客上传不能信 MIME 声明**：`guestAttachments.ts:53` 靠魔数。
- **访客视图要裁剪模型与内容**：`guestView.ts` 的存在就是为了这个。
- **策略是"能力上限"而非"提示"**：`managedLimits.ts` 里的 `refuse*` 必须真的拒绝，而不是警告。
- **策略文档可以被编辑**：`:79` 的 `fromDocument` 是把外部文档变成策略的唯一入口，加字段时注意向后兼容。
- **密钥原文不进日志/事件/错误**：错误属性里只放原因、长度、类别。
- **DPoP 重放标记只保留 1 天**（`replayMarkers.ts:22`）——延长它会直接放大存储。
- **不要在 `EnvironmentAuth` 之外签发凭据**：`authenticateHttpRequest` / `authenticateWebSocketUpgrade` / `authenticateMcpClient` 是仅有的三个校验入口。

## 6. 与其他线的关系

<!-- related -->

> 相关线：[02 WebSocket RPC](./02-transport-ws.md) · [03 HTTP 传输](./03-transport-http.md) · [09 MCP 工具面](./09-mcp-tools.md) · [11 远程与云](./11-remote-cloud.md) · [17 项目与终端](./17-project-terminal.md)

- **02 WebSocket RPC 线**依赖本线提供每个方法所需的 scope；WS 升级与票据发放都在 02 与 10 之间切分（02 管传输，10 管凭据语义）。
- **03 HTTP 传输线**的所有受保护路由走 `auth/http.ts` 的中间件；访客路由是其中唯一的例外分支。
- **09 MCP 工具面线**通过 `authenticateMcpClient` 与 MCP OAuth 接入；工具暴露范围受 scope 控制。
- **11 远程与云线**的 T3 Connect、relay、peer 都要经过本线的 scope 与策略闸门。
- **06 Provider 线**的凭证（provider auth）属于另一套体系（`provider/ProviderCredentialStore.ts`、`ProviderAuthService.ts`），不要与本线的服务器凭据混用。
- **17 项目与辅助能力线**的 settings 写入受 `settings:write` scope 与 `managedSettings` 双重约束。
