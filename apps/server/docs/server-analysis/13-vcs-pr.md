# 13. VCS 与 PR 线

> 这条线把环境内的 Git 工作区能力与托管平台上的 PR 能力分层，通过 contracts、Effect services 和 provider capabilities 暴露给客户端及 agent，并由 orchestration reactors 将 PR 状态接回线程生命周期。

## 1. 这条线负责什么

VCS 层由 server 在项目所在环境运行 Git，负责仓库识别、状态、refs、工作树、diff 和 checkpoint 等本地仓库操作；`VcsDriver` 定义通用端口，当前 registry 构造 Git 实现。它不是 GitHub/GitLab API 的封装：Git 的 push/fetch/checkout 等命令通过本地进程执行，托管站点的 PR、评论、检查及平台元数据由 source-control provider 访问（`apps/server/src/vcs/VcsDriver.ts:129`、`apps/server/src/vcs/VcsDriverRegistry.ts:64`、`apps/server/src/vcs/GitVcsDriver.ts:56`）。

Source control 是平台适配层，承接 remote 识别、仓库查询/创建/clone/publish 与平台授权；PR service 再将不同 provider 的变更请求适配成统一查询与操作模型。PR 同步 reactor 把读取结果写回 thread projection；watch reactor 在用户明确 watch 后跟踪状态变化并按需唤醒 agent。评审上下文则读取本地 Git 分支提交和 diff，不等同于远端 PR review（`apps/server/src/sourceControl/SourceControlRepositoryService.ts:44`、`apps/server/src/pullRequest/PullRequestService.ts:180`、`apps/server/src/orchestration-v2/PullRequestSyncReactor.ts:438`、`apps/server/src/orchestration-v2/PullRequestWatchReactor.ts:780`、`apps/server/src/review/ReviewService.ts:31`）。

## 2. 关键文件

| 文件路径                                                                                                           | 作用                                                                                       |
| ------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------ |
| `apps/server/src/vcs/VcsDriver.ts`                                                                                 | VCS 端口，包括通用执行、仓库探测、工作区文件、remote 和 checkpoint 操作。                  |
| `apps/server/src/vcs/GitVcsDriver.ts`、`GitVcsDriverCore.ts`、`VcsProcess.ts`                                      | Git 实现、核心 Git 操作及子进程执行边界；checkpoint 与普通 Git 命令同属本地 VCS。          |
| `apps/server/src/vcs/VcsDriverRegistry.ts`、`VcsStatusBroadcaster.ts`                                              | 按仓库识别/解析 VCS driver；广播与刷新仓库状态。                                           |
| `apps/server/src/sourceControl/SourceControlProviderRegistry.ts`                                                   | source-control provider 注册、remote discovery 与 provider 上下文解析。                    |
| `apps/server/src/sourceControl/builtInDrivers.ts`、`sourceControlDefinitions.ts`                                   | 组装已安装平台 driver，并提供各 host 的平台定义/配置入口。                                 |
| `apps/server/src/sourceControl/sourceControlHostSecrets.ts`                                                        | 将 source-control settings 中的密钥字段映射至 SecretResolver；定义稳定 secret slot 名称。  |
| `apps/server/src/sourceControl/SourceControlRepositoryService.ts`                                                  | 仓库 lookup、clone 生命周期和 publish；协调 provider API 与本地 Git clone/remote/push。    |
| `apps/server/src/pullRequest/PullRequestProviderRegistry.ts`                                                       | 从内建 source-control driver 收集可选 PR provider。                                        |
| `apps/server/src/pullRequest/PullRequestService.ts`                                                                | PR 统一业务服务：provider 选择、host 读取/操作、缓存、失效与 project 上下文。              |
| `apps/server/src/pullRequest/PullRequestReadCache.ts`                                                              | PR 读取缓存及共享读取协调。                                                                |
| `apps/server/src/pullRequest/PullRequestWatchService.ts`                                                           | watch/unwatch 用户意图服务。                                                               |
| `apps/server/src/orchestration-v2/PullRequestSyncReactor.ts`                                                       | 拉取已链接 PR 的状态/stack 并将变化 dispatch 为 orchestration 命令。                       |
| `apps/server/src/orchestration-v2/PullRequestWatchReactor.ts`、`pullRequestWatch.ts`                               | 定时及变更触发的 watch 读取、状态比较、结束与唤醒消息。                                    |
| `apps/server/src/orchestration-v2/noPullRequestRechecks.ts`                                                        | 控制“暂未发现 PR”的分支重查频率和每轮预算。                                                |
| `apps/server/src/orchestration-v2/ThreadPullRequestService.ts`、`ThreadSettlementService.ts`                       | 触发/消费分支 PR 检测与结算时的 no-PR recheck 策略。                                       |
| `apps/server/src/review/ReviewService.ts`                                                                          | 受 workspace 路径约束的本地 branch commits/diff/file-content 查询。                        |
| `apps/server/src/mcp/toolkits/pullRequests/tools.ts`、`handlers.ts`                                                | PR MCP 工具定义和薄业务处理入口。                                                          |
| `packages/source-control-core/src/server/SourceControlProvider.ts`、`PullRequestProvider.ts`                       | source-control 与 PR provider 合约；能力声明及可选操作。                                   |
| `packages/source-control-{github,gitlab,bitbucket,azure-devops,forgejo,gitcafe,cursor-origin,tanstack-source}/src` | 各平台 provider/driver 实现；能力差异在 provider capabilities 与 optional methods 中表达。 |
| `packages/source-control-definitions/src`                                                                          | 平台定义、识别规则及与 driver 组装分离的静态定义。                                         |
| `packages/contracts/src/vcs.ts`、`sourceControl.ts`、`pullRequest.ts`、`pullRequestReviewGuide.ts`                 | VCS/source-control/PR/评审指南的 wire schemas、错误与数据类型。                            |

## 3. 关键流程

### 本地 Git 访问

`VcsDriver` 声明统一接口；`VcsDriverRegistry` 创建 Git driver，并通过仓库探测处理 driver 解析。Git 实现的 `execute` 接收 operation、cwd、args、timeout/output 限制等参数，内部由 `VcsProcess` 启动命令。因此本地 refs、状态、diff、worktree、checkpoint 操作都在环境 server 侧完成；客户端拿到的是 contracts 定义的结果，而非直接操作远程机器文件系统（`apps/server/src/vcs/VcsDriver.ts:129`、`apps/server/src/vcs/VcsDriverRegistry.ts:64`、`apps/server/src/vcs/GitVcsDriver.ts:56`、`apps/server/src/vcs/VcsProcess.ts:1`）。

Git checkpoint 使用隐藏 refs 保存快照，避免在用户分支上制造提交；capture/restore/diff 属于 VCS driver 的 `checkpoints` 子接口，不是托管平台 PR 的数据（`apps/server/src/vcs/VcsDriver.ts:14`、`apps/server/src/vcs/VcsDriver.ts:93`；架构约束见 `docs/internals/01_architecture.md:35`）。

### Source-control 抽象与各平台 driver

registry 依照已注册 definitions 识别 remote，并解析 provider/context；provider context 绑定所选 remote，供多 remote 仓库的操作使用。`SourceControlRepositoryService` 调用 provider 获取 repo URL、执行 lookup/创建，再以本地 Git 处理 clone 与 push，因此“平台 API 负责仓库元信息和托管操作，本地 Git 负责工作区传输/修改”是主要边界（`apps/server/src/sourceControl/SourceControlProviderRegistry.ts:133`、`apps/server/src/sourceControl/SourceControlRepositoryService.ts:44`）。publish 的 push 失败会给出修复指引；clone snapshot 会清除 URL 凭证信息，避免将含凭证 remote 暴露给客户端（`apps/server/src/sourceControl/SourceControlRepositoryService.ts:119`、`apps/server/src/sourceControl/SourceControlRepositoryService.ts:149`）。

平台 PR provider 由 `PullRequestProviderRegistry` 从 `builtInDrivers` 中汇集，而不是在通用 PR service 内按平台名分支（`apps/server/src/pullRequest/PullRequestProviderRegistry.ts:17`）。平台能力由 `PullRequestProvider.capabilities` 与 optional operations 描述；各 driver 可支持不同的评论、review、reactions、viewed files、stack 等行为，调用端据 capabilities 决策。具体平台仍可因 API 能力不同而实现不同能力集合；不应将 capabilities 理解为每家功能完全相同（`packages/source-control-core/src/server/PullRequestProvider.ts:377`、`packages/source-control-core/src/server/PullRequestProvider.ts:407`、`packages/source-control-github/src/server/GitHubPullRequestProvider.ts:54`、`packages/source-control-azure-devops/src/server/AzureDevOpsPullRequestProvider.ts:88`）。

凭证按 host/source-control settings 配置并由 `sourceControlHostSecrets` 识别 secret fields，再通过 `resolveSettingsSecrets` 接 SecretResolver；GitHub 还有自身 credential policy，可基于 host 选择 Settings token、app sign-in 或 `gh` 来源并绑定 credential fingerprint。不要把 token 放进 RPC、普通 cache key 或 PR snapshot（`apps/server/src/sourceControl/sourceControlHostSecrets.ts:15`、`apps/server/src/sourceControl/sourceControlHostSecrets.ts:31`、`packages/source-control-github/src/server/GitHubRequestPolicy.ts:26`、`packages/source-control-github/src/server/GitHubRequestPolicy.ts:228`）。各平台凭证的具体来源及优先顺序并不完全相同，GitHub 策略不能外推到所有 provider。

### PR 数据获取与增量同步

PR API 由 `PullRequestService` 集中调用，读操作有按类型和状态区分的短期缓存；summary、detail、checks、diff 等缓存有独立 TTL，支持显式 invalidate 及共享 in-flight reads，以节省 host CLI/API 配额（`apps/server/src/pullRequest/PullRequestService.ts:124`、`apps/server/src/pullRequest/PullRequestService.ts:130`）。

`PullRequestSyncReactor` 读取带 PR link 的 threads，按 `projectId + PR key` 分组——project 维度不可省，因为 checkout 与凭证可能不同。只对未结算线程按需刷新：新 link、用户请求、状态变化、活跃 PR 的 quiet cadence、失败退避、未读 snapshot/stack 等均参与调度。必要时 invalidate 缓存后取 summary/stack，比较新旧字段；只有变化才 dispatch `thread.pull-request-link.sync`。stack siblings 按同一线程内的 key 防止重复 link；已存在的记录（含 tombstone）不重新添加。创建 PR 的 shell 输出也由 reactor 转成稳定 commandId 的 link 命令，避免重复 settlement 重复链接（`apps/server/src/orchestration-v2/PullRequestSyncReactor.ts:445`、`apps/server/src/orchestration-v2/PullRequestSyncReactor.ts:460`、`apps/server/src/orchestration-v2/PullRequestSyncReactor.ts:498`、`apps/server/src/orchestration-v2/PullRequestSyncReactor.ts:553`、`apps/server/src/orchestration-v2/PullRequestSyncReactor.ts:576`、`apps/server/src/orchestration-v2/PullRequestSyncReactor.ts:843`）。

同步的“避免重复推送”主要是避免无变化时重复发 sync command，另由每次 dispatch 的 commandId 和 orchestrator receipt 幂等保护重复命令；它不是远端 webhook delivery 去重。VCS 与 provider state-change streams 会触发 requestSync；外部读取在 reactor 中执行，不放在纯命令决策/数据库事务里（`apps/server/src/orchestration-v2/PullRequestSyncReactor.ts:897`、`apps/server/src/orchestration-v2/PullRequestSyncReactor.ts:914`；架构依据 `docs/internals/01_architecture.md:25`）。

`noPullRequestRechecks` 被 `ThreadPullRequestService` 与 `ThreadSettlementService` 共用，对“上次没有 PR”的分支采用活动时间相关退避，间隔限制在 30 分钟至 24 小时，每轮最多挑 4 个最久未读候选；上次发现有 PR 的分支会继续被选中。它降低大量 idle branches 的 Git/host 查询量，不是 PR link 的去重表（`apps/server/src/orchestration-v2/noPullRequestRechecks.ts:1`、`apps/server/src/orchestration-v2/noPullRequestRechecks.ts:10`、`apps/server/src/orchestration-v2/ThreadPullRequestService.ts:311`、`apps/server/src/orchestration-v2/ThreadSettlementService.ts:686`）。

### PR 同步反应器与去重：watch 节奏

watch 是单独的、由用户/MCP 设置的跟踪意图。reactor 周期最短为 2 分钟，单轮并行 group read 数为 4；安静 PR 没有 fingerprint 时每 10 分钟 reread，有 fingerprint 时仍每 30 分钟强制 detail reread，因为 fingerprint 不覆盖 review-thread comment edits。读取失败连续达到 8 次会停止 watch；host 变更 feed 可触发单 PR 的即时读取。全量 pass 由 semaphore 串行，避免读与记录新状态时重叠（`apps/server/src/orchestration-v2/PullRequestWatchReactor.ts:57`、`apps/server/src/orchestration-v2/PullRequestWatchReactor.ts:300`、`apps/server/src/orchestration-v2/PullRequestWatchReactor.ts:780`、`apps/server/src/orchestration-v2/PullRequestWatchReactor.ts:887`）。

watch 按 project 与 PR key 分组，隔离不同 checkout/凭证的读失败；`lastReads`、fingerprints、watch 生命周期和 persisted watch snapshot 一起避免重复读/重复通知。`pullRequestWatch.ts` 比较 head SHA、checks、评论时间/ID、merge queue、mergeability 与 rebase 要求；head 移动会重置旧 head 的 checks 观察结果，避免把旧检查误认作新提交结果。watch 的状态由 orchestration 命令落库；合并/关闭等终态用于结束 watch 和让 thread settlement 继续（`apps/server/src/orchestration-v2/PullRequestWatchReactor.ts:810`、`apps/server/src/orchestration-v2/PullRequestWatchReactor.ts:303`、`apps/server/src/orchestration-v2/pullRequestWatch.ts:72`、`apps/server/src/orchestration-v2/pullRequestWatch.ts:211`）。

### 评审上下文

`ReviewService` 为本地 review UI/MCP 使用：先 canonicalize `cwd` 并验证它位于配置 workspace root 或已知 workspace 内，再探测仓库并调用 GitVcsDriver 获取 branch commits、diff preview 或文件内容。它不是拉取平台 PR review comments 的 provider 服务；远端 PR review guide 则由 `PullRequestReviewGuideService` 与 contracts 中的 `pullRequestReviewGuide` 表达（`apps/server/src/review/ReviewService.ts:31`、`apps/server/src/review/ReviewService.ts:74`、`apps/server/src/review/ReviewService.ts:96`、`apps/server/src/review/ReviewService.ts:113`、`packages/contracts/src/pullRequestReviewGuide.ts:1`）。

## 4. 对外接口

- **WS 方法：** contracts 的 `rpc.ts` 用 `WS_METHODS` 和 `Rpc.make` 定义 PR 查询/变更、watch 状态、source-control 仓库与登录、VCS 状态/worktree/ref 等 wire contract；server 的 `ws.ts` 将这些入口映射到 service。PR 方法清单见 `packages/contracts/src/rpc.ts:1316`、`packages/contracts/src/rpc.ts:1637`，server handler 注册见 `apps/server/src/ws.ts:3153`、`apps/server/src/ws.ts:3439`。
- **MCP 工具：** PR 工具名、description 与 schema 定义在 `apps/server/src/mcp/toolkits/pullRequests/tools.ts:313` 起；读写/watch 的实际处理在 `apps/server/src/mcp/toolkits/pullRequests/handlers.ts:353` 起。工具包含 link/unlink/list/watch/unwatch 与 `pull_request_read/list/create/update/respond/review/merge` 等。VCS 的部分工具位于 worktree/project toolkit；不存在“每个 WS 方法都一一对应 MCP 工具”的保证。
- **CLI 命令：** `t3` 提供通用 CLI 和 agent/host CLI 命令，但在本次检查的 VCS/PR service 中未确认一个完整的、单独的 PR CLI 命令面。agent 在 shell 中运行 `gh`/`glab` 等 host CLI 属于外部命令；reactor 可从 shell command 输出识别创建的 PR 并链接。CLI 的具体 PR 子命令支持未在代码中确认（`apps/server/src/orchestration-v2/PullRequestSyncReactor.ts:843`）。
- **contracts 类型：** `packages/contracts/src/vcs.ts` 定义 VCS inputs/results/errors；`sourceControl.ts` 定义 provider、仓库和 sign-in 类型；`pullRequest.ts` 定义 PR summary/detail/actions/watch 等及错误；`pullRequestReviewGuide.ts` 定义评审指南结构。rpc schema 从这些 contracts 组合出传输层输入输出（`packages/contracts/src/vcs.ts:1`、`packages/contracts/src/sourceControl.ts:1`、`packages/contracts/src/pullRequest.ts:1`、`packages/contracts/src/pullRequestReviewGuide.ts:1`）。

## 5. 约束与陷阱

- server 是 workspace 与凭证的所有者；远程 client 不应在本机替代 server 做 Git 或使用本机凭证。PR 读写授权也分开，contracts 中 source-control 写方法按 scope 保护（`docs/internals/01_architecture.md:3`、`packages/contracts/src/clientRpcPermissions.ts:37`）。
- 不要混淆 Git transport 和平台 API：`git push` 的权限/认证可能来自 SSH agent、Git credential helper 等；PR API 使用 provider 的凭证解析及授权策略。publish 需要两边都成功，建 repo 成功不代表 push 成功（`apps/server/src/sourceControl/SourceControlRepositoryService.ts:149`）。
- 不要在通用逻辑中以平台名分支表达可用功能；先看 provider 的 `capabilities` 和 optional operation。能力未知/未注册时应按不支持处理，而非假定接口均可用（`packages/source-control-core/src/server/PullRequestProvider.ts:377`、`apps/server/src/pullRequest/PullRequestProviderRegistry.ts:22`）。
- 一个 PR key 在不同 project 下不是同一个同步权限上下文；project-specific credentials 可使可见列表不同，所以同步/watch 分组都保留 project 维度（`apps/server/src/orchestration-v2/PullRequestSyncReactor.ts:457`、`apps/server/src/orchestration-v2/PullRequestWatchReactor.ts:810`）。
- 区分三种去重：PR sync 比较 snapshot 并用 commandId；stack linking 检查已有 link/tombstone 与 sweep-local set；`noPullRequestRechecks` 仅限制无 PR 分支的重新探测频率。它们处理不同重复来源，不能互相替代（`apps/server/src/orchestration-v2/PullRequestSyncReactor.ts:553`、`apps/server/src/orchestration-v2/noPullRequestRechecks.ts:41`）。
- Watch 并非每分钟轮询，也不保证每条评论变化立即触发。周期、host feed 和 fingerprint 能力共同决定延迟；fingerprint 有遗漏面，因此存在 30 分钟兜底重读（`apps/server/src/orchestration-v2/PullRequestWatchReactor.ts:62`）。
- `ReviewService` 的 cwd 校验是边界条件，不能因内部调用或 MCP 调用而省略；review diff 读取始终发生在 server 本地 workspace（`apps/server/src/review/ReviewService.ts:74`）。

## 6. 与其他线的关系

<!-- related -->

> 相关线：[04 编排内核](./04-orchestration-core.md) · [07 Checkpoint 与工作区](./07-checkpoint-workspace.md) · [09 MCP 工具面](./09-mcp-tools.md) · [17 项目与终端](./17-project-terminal.md) · [18 辅助能力](./18-capabilities.md)

- **Project/workspace：** project checkout、remote 与仓库身份是 source-control discovery、PR provider routing 的上下文；实际 checkout 文件仍由 server 所在环境持有（`apps/server/src/sourceControl/SourceControlProviderRegistry.ts:133`、`apps/server/src/pullRequest/PullRequestService.ts:180`）。
- **Orchestration v2：** PR link/snapshot/watch 是 thread projection 状态。reactor 通过 `Orchestrator` dispatch 命令持久化，不在 provider 回调里直接修改数据库；PR 合并/关闭还会影响 thread settlement（`apps/server/src/orchestration-v2/PullRequestSyncReactor.ts:438`、`apps/server/src/orchestration-v2/PullRequestWatchReactor.ts:780`、`docs/internals/01_architecture.md:25`）。
- **Thread settlement：** PR 自动发现/无 PR 重查由 `ThreadPullRequestService` 驱动，结算路径也复用 recheck scheduler；PR link 已形成后的 host snapshot 同步则由 `PullRequestSyncReactor` 负责（`apps/server/src/orchestration-v2/ThreadPullRequestService.ts:311`、`apps/server/src/orchestration-v2/ThreadSettlementService.ts:686`、`apps/server/src/orchestration-v2/PullRequestSyncReactor.ts:492`）。
- **Agent/MCP：** MCP toolkits 调用与 WS 共用服务层；shell 创建 PR 的输出由 sync reactor 识别并链接，watch 工具可让 agent 交还控制后由 server 在后续变化时唤醒（`apps/server/src/mcp/toolkits/pullRequests/tools.ts:406`、`apps/server/src/orchestration-v2/PullRequestSyncReactor.ts:843`）。
- **Contracts 与多端：** wire schemas 位于 `packages/contracts`，WS handler 在 server，web/mobile/desktop 经共享 RPC 契约消费；server 所在环境负责执行 Git 和访问 provider（`packages/contracts/src/rpc.ts:1316`、`apps/server/src/ws.ts:3153`、`docs/internals/01_architecture.md:3`）。
- **Review guide：** 本地 ReviewService 提供提交/diff 上下文；PR review guide 是独立服务，能为远端 PR 生成 agent 可用的评审材料，两条线可在产品体验上衔接但实现与数据来源不同（`apps/server/src/review/ReviewService.ts:96`、`apps/server/src/pullRequest/PullRequestReviewGuideService.ts:1`、`packages/contracts/src/pullRequestReviewGuide.ts:1`）。
