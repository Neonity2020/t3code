# 11. 远程与云线

> 远程与云线负责让客户端经直连、Tailscale、peer link 或 T3 Connect 到达目标环境，同时让工作与凭证始终留在拥有工作区的服务器。

## 1. 这条线负责什么

远程访问改变的是网络路径，不改变执行归属：每个连接只加入一个 environment；项目文件、provider 进程、Git、终端和持久状态仍由该 environment 的 server 拥有。客户端自己的文件系统、provider 凭证和机器状态不得作为远端环境的替代品。`docs/internals/01_architecture.md:1` `docs/internals/05_remote.md:1`

这条线有三种不同机制：客户端通过直连/Tailscale/SSH/T3 Connect 到 server；peer link 让一个 environment 的 agent 以获批 OAuth 身份调用另一个 environment 的 `/mcp`；T3 Connect 则为 server 配置可达的托管隧道，并维护云端链接与控制面。relay 本身不是一般 HTTP/WS 流量的代理。`docs/internals/05_remote.md:4` `docs/internals/06_t3-connect.md:1`

## 2. 关键文件

| 文件路径                                                                                                                         | 作用                                                                          |
| -------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| `apps/server/src/peer/PeerLinks.ts`                                                                                              | 建立、校验、续用和撤销 peer OAuth 链接；保存目标地址及受保护 token。          |
| `apps/server/src/peer/PeerMcpClient.ts`                                                                                          | 对目标 `/mcp` 建立 MCP 会话、携带调用模式上限并归类传输失败。                 |
| `apps/server/src/peer/PeerForwarding.ts`                                                                                         | 将支持的 orchestrator/MCP 操作转发到目标 environment，并隔离幂等键命名空间。  |
| `apps/server/src/peer/RemoteDelegation.ts`                                                                                       | 启动目标环境中的 agent 任务，并在本地跟随进度、转交后续消息、取消或读取状态。 |
| `apps/server/src/peer/PeerThreadRelay.ts`、`apps/server/src/peer/linkThreadHttp.ts`                                              | 以标准只读 thread stream/history/item 格式呈现远端线程。                      |
| `apps/server/src/peer/PeerLinkRequests.ts`、`apps/server/src/peer/PeerClientPairing.ts`、`apps/server/src/peer/http.ts`          | 人工审批链接/配对请求及 peer 专用 HTTP 边界。                                 |
| `apps/server/src/cloud/CloudLink.ts`                                                                                             | 管理环境与 relay 的认证链接、签名证明、托管端点配置和恢复。                   |
| `apps/server/src/cloud/ManagedEndpointRuntime.ts`                                                                                | 托管 endpoint connector 的启动、状态与生命周期。                              |
| `apps/server/src/cloud/managedTunnelStartup.ts`、`apps/server/src/cloud/ConnectReachability.ts`                                  | 隧道注册/恢复重试与端到端可达性诊断。                                         |
| `apps/server/src/cloud/CliTokenManager.ts`、`apps/server/src/cloud/bootService.ts`                                               | 云 CLI 身份与后台服务启动/托管。                                              |
| `apps/server/src/cloud/serviceProtection.ts`、`apps/server/src/cloud/serviceSelectionLock.ts`                                    | 保护受管理服务与串行化服务选择/切换。                                         |
| `apps/server/src/cloud/selfUpdate.ts`、`apps/server/src/cloud/npmRelease.ts`、`apps/server/src/cloud/updateHandoff.ts`           | 查询/应用版本更新，并在替换 server 时交接隧道生命周期。                       |
| `apps/server/src/cloud/publicConfig.ts`、`apps/server/src/cloud/environmentKeys.ts`、`apps/server/src/cloud/http.ts`             | 云配置公开视图、环境签名密钥与云相关 HTTP 路由。                              |
| `apps/server/src/cloud/RelayClientLedger.ts`、`apps/server/src/cloud/relayTracing.ts`、`apps/server/src/cloud/userManagerOom.ts` | relay 子进程清理记录、请求追踪及服务资源故障处理。                            |
| `apps/server/src/relay/AgentAwarenessRelay.ts`、`apps/server/src/relay/relayEnvironmentClient.ts`                                | 将经签名的 agent 活跃状态发布到 relay；不承担线程内容代理。                   |
| `apps/server/src/relay/HeldHooksWaker.ts`                                                                                        | 隧道恢复后通知 relay 重放被暂存的 webhook。                                   |
| `packages/tailscale/src/tailscale.ts`                                                                                            | 查询本机 Tailscale 状态/exit node 等平台能力。                                |
| `packages/contracts/src/remoteAccess.ts`、`peerLink.ts`                                                                          | 远程端点能力与 peer link/线程读取/请求配对的 wire schema。                    |
| `packages/contracts/src/relay.ts`、`relayClient.ts`、`desktopAppActivation.ts`                                                   | relay 身份、隧道、云设备/客户端及 desktop 激活协议 schema。                   |

## 3. 关键流程

### 远程客户端接入

远程客户端先确定目标 environment 的 endpoint，再通过它自己的 HTTP/WS 完成环境认证；Tailscale 只提供可达地址，认证仍由环境负责。路由地址是不可信提示：peer 链接时 `PeerLinks` 会验证地址回答的是预期 `environmentId`，解析 token 时也只向仍回答为该 peer 的地址发送 token；无可用地址就报不可达，不回退到客户端 loopback。`apps/server/src/peer/PeerLinks.ts:448` `apps/server/src/peer/PeerLinks.ts:510` `apps/server/src/peer/PeerLinks.ts:730` `docs/internals/05_remote.md:10`

实际会话权限仍由目标环境验证：连接成功不意味着获得所有 RPC 权限，环境 session scopes 逐 RPC 检查；relay credential 也不是环境登录凭证。T3 Connect 的 bootstrap mint 是 DPoP 绑定的一次性凭证，客户端随后直接向环境兑换 session，relay 不接触 session token。`docs/internals/04_environment-auth.md:1` `docs/internals/06_t3-connect.md:10`

### 链接环境与跨环境转发

链接端对目标 `/mcp` 注册普通 OAuth client `t3code-peer-link`，用 pairing code 获批访问级别，并以 PKCE 交换 access token；链接记录保存 environment ID、地址、access 和过期时间。链接端随后用 MCP client 调目标 `/mcp`，并传 `T3-Mode-Limit`，目标只能把调用模式向下收窄到链接授权上限。`apps/server/src/peer/PeerLinks.ts:331` `apps/server/src/peer/PeerLinks.ts:560` `apps/server/src/peer/PeerMcpClient.ts:194` `docs/internals/05_remote.md:18`

非 full-access 链接启动的线程带不可变 `linkOrigin`，派生线程继续受其约束；其可操作范围被限制在同源线程，不能借此管理目标项目、设置、计划任务或再建链接。Full-access 不受此 fence 约束，是因为这类 agent 已以接收端 OS 用户权限运行；涉及项目布局命令时仍须逐次满足人的审批及 full-access 条件。`docs/internals/05_remote.md:23` `docs/internals/04_environment-auth.md:34`

`RemoteDelegation` 不是把本地线程/文件搬到远端，而是在选定 peer 上解析项目和 provider 能力、发起远端 launch，再在本地记录远端 task/thread 关联并持续跟随。后续消息、取消和状态读取都继续通过同一 peer forwarding 路径；调用者 modes 随调用传递。跨环境共享 session 会造成幂等键冲突，所以 forwarder 对 caller namespace 做哈希隔离。跟随失败会区分可重试的传输错误与永久拒绝；重试不会把不确定的发送当作确定未执行。`apps/server/src/peer/RemoteDelegation.ts:184` `apps/server/src/peer/RemoteDelegation.ts:269` `apps/server/src/peer/RemoteDelegation.ts:836` `apps/server/src/peer/PeerForwarding.ts:120` `apps/server/src/peer/PeerMcpClient.ts:76`

### T3 Connect 托管隧道

` t3 connect link`（命令实际无前导空格）在 server 端读取云 CLI 授权与所选 link mode，向 relay 请求 challenge，再由环境使用自身签名密钥对环境身份、loopback origin、endpoint provider 等签名；relay 返回的运行配置保存到环境 secret store。隧道 origin 必须是 server 自己的 loopback 地址，不能由请求方指定，因此 relay ingress 不可被用来探测任意内网 origin。`apps/server/src/cloud/CloudLink.ts:586` `apps/server/src/cloud/CloudLink.ts:880` `docs/internals/06_t3-connect.md:22`

普通客户端经分配的隧道 hostname 直接访问 server，relay Worker 不在普通 HTTP/WS 数据路径；relay 做的是链接、bootstrap、配置和 tunnel allocation 控制面。若选择 `publish_only`，link 请求会关闭托管隧道配置，但仍可发布环境信息，因此不能把“已链接”误读为“托管 tunnel 已启用”。`apps/server/src/cloud/CloudLink.ts:880` `docs/internals/06_t3-connect.md:4`

启动注册/期望链接 reconcile 的 relay 重试采用指数退避、jitter，delay 封顶 5 分钟并尊重 relay `Retry-After`；注册至少跨越 10 分钟窗口，持续不可用时保留意图供之后恢复。隧道恢复操作有单并发锁，首次 cooldown 2 分钟，连续失败可递增至 30 分钟；reachability 检查分别诊断 connector、DNS、origin 502 和 Cloudflare edge 情况。没有直连降级成“客户端本机 localhost”的安全回退；用户需修复网络/重启或重新链接。`apps/server/src/cloud/managedTunnelStartup.ts:43` `apps/server/src/cloud/managedTunnelStartup.ts:130` `apps/server/src/cloud/ConnectReachability.ts:91` `docs/internals/05_remote.md:10`

### 中继与保活

relay 与 peer 的边界是用途和数据路径不同：peer 是环境到环境的 OAuth `/mcp` 操作代理；T3 Connect relay 是云控制面/隧道 broker，普通客户端数据流穿过 cloudflared 建立的 tunnel 到环境，但不经 relay Worker 转发。relay 还接收带环境签名证明的 agent 活跃状态；该状态发布在未配置或关闭时停用，发布失败按线程调度重试并可做确认/清理，内容是活跃状态而非完整 transcript。`apps/server/src/relay/AgentAwarenessRelay.ts:453` `apps/server/src/relay/AgentAwarenessRelay.ts:536` `apps/server/src/relay/AgentAwarenessRelay.ts:953` `docs/internals/06_t3-connect.md:4`

离线 webhook 暂存是另一条特例：当开关启用且 relay connection 存在，server 在 tunnel 连接事件后合并短暂抖动，最多三次、每次 10 秒超时地请求 relay 唤醒 inbox。它不是通用 RPC queue，也不改变 webhook 最终由环境验证签名/令牌的职责。`apps/server/src/relay/HeldHooksWaker.ts:11` `apps/server/src/relay/HeldHooksWaker.ts:22` `docs/internals/06_t3-connect.md:4`

### 自更新与发布

云 CLI 的后台服务与当前 server 生命周期由 boot/service 管理；更新路径包含 runtime/version 选择、npm release 元数据和 `updateHandoff`。交接的关键是避免 server 更新重启时释放/销毁仍要使用的 tunnel；客户端安装的链接及 update handoff 可保留 tunnel，普通 CLI 退出则释放付费 tunnel、保留 hostname/allocation 供显示离线。具体版本选择、服务安装平台差异以相应 `cloud/` 模块实现为准。`apps/server/src/cloud/bootService.ts:1` `apps/server/src/cloud/selfUpdate.ts:1` `apps/server/src/cloud/npmRelease.ts:1` `apps/server/src/cloud/updateHandoff.ts:1` `docs/internals/06_t3-connect.md:32`

## 4. 对外接口

- **WS 方法：**远程客户端使用与本地客户端相同的环境 RPC/WS 协议，contracts 定义及授权见 `packages/contracts` 与 `apps/server/src/auth/RpcAuthorization.ts`；peer forwarding 走 MCP tools 而非为远端复制一套 WS 方法。peer thread 只读 stream/history/item 是 HTTP 路由。`docs/internals/01_architecture.md:1` `apps/server/src/peer/linkThreadHttp.ts:96`
- **HTTP 路由：**peer 线程读取路由在 `apps/server/src/peer/linkThreadHttp.ts`，peer link/client pairing 路由在 `apps/server/src/peer/http.ts` 与 `PeerClientPairing.ts`；云用户态路由组合在 `apps/server/src/cloud/http.ts`，具体 relay `/v1/...` 服务端点属于 relay 工程。精确路由清单未在本分析范围内逐项枚举。`apps/server/src/peer/linkThreadHttp.ts:96` `apps/server/src/peer/http.ts:1` `apps/server/src/cloud/http.ts:1`
- **CLI 命令：**`t3 connect link|unlink|status` 及相关 connect 子命令在 `apps/server/src/cli/connect.ts`；命令定义/参数入口在 `apps/server/src/cli/commands/connect.ts`（若版本中入口路径不同，以 CLI command registry 为准）。`apps/server/src/cli/connect.ts:1`
- **contracts 类型：**远程 endpoint 在 `packages/contracts/src/remoteAccess.ts`；peer 配对、链接和只读线程在 `peerLink.ts`；云 relay/tunnel proof、配置和 API 在 `relay.ts`；relay client 生命周期在 `relayClient.ts`；desktop 激活请求/响应在 `desktopAppActivation.ts`。`packages/contracts/src/remoteAccess.ts:41` `packages/contracts/src/peerLink.ts:12` `packages/contracts/src/relay.ts:155` `packages/contracts/src/relayClient.ts:3` `packages/contracts/src/desktopAppActivation.ts:10`

## 5. 约束与陷阱

- **不要混淆文件系统所有权。**“远程客户端绝不能用自己的文件系统/凭证替代环境的”由执行模型保证：provider、终端、Git、项目文件均在拥有环境的 server；客户端只持有连接状态与 session。远程端点失效时不能回退到客户端 loopback。`docs/internals/01_architecture.md:1` `docs/internals/05_remote.md:10`
- **路由验证先于发凭证。**地址回答错 environment、链接过期、target 不支持 linked agent limits 时均拒绝发送/使用凭证；HTTPS 配对不能降级为 HTTP。`apps/server/src/peer/PeerLinks.ts:510` `apps/server/src/peer/PeerLinks.ts:730` `docs/internals/05_remote.md:10`
- **scope 与 mode 是两层限制。**OAuth link access 和接收环境 MCP scope 是授权基础；`T3-Mode-Limit` 是进一步收窄，不可扩大。低权限 peer thread 的 `linkOrigin` fence 也不能由本地调用者绕开。`docs/internals/04_environment-auth.md:7` `docs/internals/05_remote.md:18`
- **失败后发送结果可能未知。**连接在请求离开后中断时，远端操作可能已经执行；读取可重试一次，发送/launch 应先查远端状态或告知用户结果未知，不能盲目重放。`apps/server/src/peer/PeerMcpClient.ts:76`
- **managed policy 能关掉远程能力。**CloudLink 从 `ManagedPolicy`/`managedLimits` 取托管限制，link、服务安装及 runtime 操作会检查该策略；具体每一 policy flag 的限制矩阵需结合 `apps/server/src/policy/ManagedPolicy.ts` 与调用点确认，未在此穷举。`apps/server/src/cloud/CloudLink.ts:98` `apps/server/src/cloud/CloudLink.ts:531`
- **“已 linked”不等于“当前可达”。**CLI 授权、期望公开状态、配置好的 tunnel 和运行中的 connector 生命周期分离；publish-only 模式没有 managed tunnel，connector/DNS/edge 异常也会令已 linked 环境不可达。`apps/server/src/cloud/CloudLink.ts:880` `apps/server/src/cloud/ConnectReachability.ts:91` `docs/internals/06_t3-connect.md:32`
- **relay 不是 peer。**relay 不保存 peer OAuth 会话，也不代理常规客户端流量；peer link 则不提供 hostname/tunnel，而是目标环境上的受限 MCP 身份。`docs/internals/05_remote.md:16` `docs/internals/06_t3-connect.md:1`

## 6. 与其他线的关系

<!-- related -->

> 相关线：[01 服务器生命周期](./01-server-lifecycle.md) · [04 编排内核](./04-orchestration-core.md) · [10 认证授权](./10-auth.md) · [12 CLI](./12-cli.md)

- **认证与授权：**环境 session、scope、DPoP、MCP client audience 由 auth 线执行；Cloud identity 仅用于 relay/cloud 控制面，不能当环境 session。`docs/internals/04_environment-auth.md:1`
- **编排与 provider：**远端委派最终仍调用目标环境的 MCP/orchestration 能力，provider 进程和工作区生命周期由目标 server 管理；本地只保存委派跟随关系。`apps/server/src/peer/RemoteDelegation.ts:269`
- **relay/infra：**环境侧 `CloudLink`、relay client 和签名证明对应 `infra/relay` 的身份校验、endpoint allocation 与 webhook inbox；真实 tunnel endpoint 解析/分配由 relay 管理，不应相信 caller 提供的任意 origin。`docs/internals/06_t3-connect.md:10`
- **客户端连接运行时：**web、desktop、mobile 复用环境连接与多环境状态，但 endpoint 路由由客户端解析；server 不把远端连接变成本机文件操作。`docs/internals/05_remote.md:4` `docs/internals/01_architecture.md:8`
- **更新与服务管理：**后台服务、self-update 与 update handoff 必须协同 tunnel 释放/保留策略，避免替换 server 时出现不必要的 DNS/路由传播空窗。`docs/internals/06_t3-connect.md:32`
