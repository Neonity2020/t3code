# 05. 线程与运行生命周期线

> 线程是持久会话与项目工作区的归属单元；run 是由命令、事件投影和 outbox 副作用推进的一次 provider turn。

## 1. 这条线负责什么

这条线管理项目/工作区与线程的关联、线程创建和导入、消息进入队列、provider session/turn 控制、run 执行与终态、后续 checkpoint 和线程 settlement。关键边界是 `Orchestrator` 决定事件而不做 I/O，`EventSink` 在事务内持久化事件、projection、receipt 与 effect，`EffectWorker` 在提交后执行副作用并回送命令；因此命令成功确认的是意图已提交，不代表 provider 或后续工作已完成（`apps/server/src/orchestration-v2/Orchestrator.ts:1722`、`apps/server/src/orchestration-v2/EventSink.ts:931`、`apps/server/src/orchestration-v2/EffectWorker.ts:839`）。

run 状态并非 provider 进程状态的简单镜像：创建/准备/启动阶段逐步进入 `preparing`、`starting`、`running`；等待输入/后台协作或终态收尾可经过 `waiting`；待执行消息为 `queued`；成功、失败、取消、打断则作为各自终态。具体状态及迁移由 Orchestrator 事件决策与 RunExecutionService 写入（`apps/server/src/orchestration-v2/Orchestrator.ts:3231`、`apps/server/src/orchestration-v2/Orchestrator.ts:8511`、`apps/server/src/orchestration-v2/RunExecutionService.ts:861`）。

## 2. 关键文件

| 文件路径                                                                                                                           | 作用                                                                                            |
| ---------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------- |
| `apps/server/src/orchestration-v2/Orchestrator.ts`                                                                                 | 串行处理命令，根据当前 projection 决定事件和 outbox effects；负责命令校验、状态迁移、队列推进。 |
| `apps/server/src/orchestration-v2/EventSink.ts`、`EffectWorker.ts`                                                                 | 分别原子提交事件/投影/receipt/effect，以及提交后执行副作用并回送结果命令。                      |
| `apps/server/src/orchestration-v2/ThreadManagementService.ts`、`ThreadLaunchService.ts`                                            | 线程查询/变更入口；创建线程的 workspace 准备、工作树和启动编排。                                |
| `apps/server/src/orchestration-v2/ThreadMessageIntake.ts`                                                                          | 消息附件、上下文和权限相关预处理，统一分发消息命令或启动线程。                                  |
| `apps/server/src/orchestration-v2/RunExecutionService.ts`、`RunMetrics.ts`                                                         | 把 provider 终态变为 run/attempt/item 事件，记录 turn 用时并安排后续 checkpoint。               |
| `apps/server/src/orchestration-v2/ProviderTurnStartService.ts`、`ProviderTurnControlService.ts`                                    | 启动 provider turn、维护活动 session，执行 interrupt/steer 等控制。                             |
| `apps/server/src/orchestration-v2/ProviderRuntimeRecoveryService.ts`、`ProviderContinuationService.ts`、`ProviderSwitchService.ts` | 运行时重启恢复、续跑和 provider 切换边界。                                                      |
| `apps/server/src/orchestration-v2/ThreadSettlementService.ts`、`RunFinalizationService.ts`                                         | 服务端判断线程 settlement；观察并协调 run 后置收尾。                                            |
| `apps/server/src/orchestration-v2/QueuedRunOrder.ts`、`DispatchModeLimit.ts`                                                       | 队列排序和并发/dispatch 模式限制。                                                              |
| `apps/server/src/orchestration-v2/ThreadForkService.ts`、`ThreadImportService.ts`、`ThreadDeletion.ts`                             | fork 的历史/运行复制规则，导入历史，以及删除计划。                                              |
| `apps/server/src/orchestration-v2/ThreadFind.ts`、`ThreadSearch.ts`、`ThreadViewers.ts`、`ThreadStream.ts`                         | 查找/搜索、查看者跟踪、线程数据流订阅。                                                         |
| `apps/server/src/orchestration-v2/ThreadLiveEventCoalescer.ts`、`threadHistoryPaging.ts`、`threadSnapshotBody.ts`                  | 合并高频 live 事件、限制历史页和快照 wire payload。                                             |
| `apps/server/src/orchestration-v2/ContextHandoffService.ts`、`ContextHandoffDelivery.ts`                                           | 跨线程 handoff 记录、上下文裁剪与投递。                                                         |
| `apps/server/src/orchestration-v2/CommandOutputHub.ts`、`NotificationMailbox.ts`                                                   | 命令原始输出的按需流订阅，以及通知/消息投递 mailbox。                                           |
| `apps/server/src/project/ProjectService.ts`、`ManagedProjectFolders.ts`                                                            | 项目记录、命名/临时项目目录管理及其文件系统边界。                                               |
| `apps/server/src/project/AgentSessionImporter.ts`、`AgentSessionScanner.ts`                                                        | 从 agent 原生存储发现并导入 session。                                                           |
| `apps/server/src/project/ScratchThreadPromotion.ts`                                                                                | 将 scratch thread 提升到项目归属。                                                              |

## 3. 关键流程

### 3.1 建线程

创建入口先由 `ThreadManagementService` 接收并处理创建来源/默认值，再交由 `ThreadLaunchService` 做 workspace 策略解析和准备；这段准备包含工作树、分支、setup 等有外部副作用的步骤，不能把“创建命令已确认”理解成 provider 已开跑（`apps/server/src/orchestration-v2/ThreadManagementService.ts:634`、`apps/server/src/orchestration-v2/ThreadLaunchService.ts:1490`、`apps/server/src/orchestration-v2/ThreadLaunchService.ts:1685`）。`Orchestrator` 的 `thread.create` 决策先记录 thread/run 意图，效果由 worker 后续处理（`apps/server/src/orchestration-v2/Orchestrator.ts:16627`）。项目层提供命名目录/临时目录；scratch promotion 和 agent session importer/scanner 是另外的归属/发现路径（`apps/server/src/project/ManagedProjectFolders.ts:322`、`apps/server/src/project/ScratchThreadPromotion.ts:120`、`apps/server/src/project/AgentSessionImporter.ts:1`）。

### 3.2 发消息与启动一轮

`ThreadMessageIntake.dispatchCommand` 负责进入 Orchestrator 前的消息整理；带附件的消息会先校验/认领附件，再派发 `message.dispatch`。Orchestrator 根据 thread 当前运行情况决定立即启动或入队，后者产生 `queued` run（`apps/server/src/orchestration-v2/ThreadMessageIntake.ts:131`、`apps/server/src/orchestration-v2/Orchestrator.ts:16846`、`apps/server/src/orchestration-v2/Orchestrator.ts:8511`）。Effect worker 领取 provider-turn effect 后，`ProviderTurnStartService` 准备 session 并调用适配器；provider 输出经 event ingestion 归入 run（`apps/server/src/orchestration-v2/EffectWorker.ts:839`、`apps/server/src/orchestration-v2/ProviderTurnStartService.ts:398`）。原始命令输出走 `CommandOutputHub` 的独立订阅通道，避免把每个 delta 写成 orchestration event（`apps/server/src/orchestration-v2/CommandOutputHub.ts:108`）。

### 3.3 steering 与排队

活动 run 收到新消息时，是否 steering、排队或限制并行由 Orchestrator 的命令决策和 dispatch mode 策略决定；排队消息以 `queued` run 持久化，不是客户端本地队列。队列顺序由 `QueuedRunOrder` 维护，完成/等待状态和 checkpoint effect 会影响何时可出队（`apps/server/src/orchestration-v2/Orchestrator.ts:16846`、`apps/server/src/orchestration-v2/QueuedRunOrder.ts:1`、`apps/server/src/orchestration-v2/DispatchModeLimit.ts:1`、`apps/server/src/orchestration-v2/Orchestrator.ts:3661`）。对支持原生 steering 的 provider，`ProviderTurnControlService` 和 provider adapter 执行控制；不能 steering 或当前 turn 尚未可控时，`steerWhenReadyRunId` 一类关联信息让排队消息在 turn 可控后插队投递。以代码判断具体 provider 行为，不应假设所有 adapter 同步或具有相同中断语义（`apps/server/src/orchestration-v2/ProviderTurnControlService.ts:1`、`apps/server/src/orchestration-v2/Orchestrator.ts:17808`）。

### 3.4 结束与结算

provider turn 的终止事件先让 run 进入终态并记录完成时间；之后才创建 `checkpoint.capture` outbox effect。注释和 effect 构造明确表示 turn-end checkpoint 在 run 完成后执行（`apps/server/src/orchestration-v2/RunExecutionService.ts:861`、`apps/server/src/orchestration-v2/RunExecutionService.ts:886`）。在 checkpoint 已提交前，Orchestrator 会让后续 steer/排队 turn 等待该 effect，因此读到 run `completed` 并不意味着后置工作 settled（`apps/server/src/orchestration-v2/Orchestrator.ts:3661`、`apps/server/src/orchestration-v2/Orchestrator.ts:3678`）。

`ThreadSettlementService` 基于持久化 thread/run 与后台工作状态计算并提交 `thread.settled`；thread settlement 是服务端拥有的状态，客户端不能用本地时钟或 PR 缓存自行推导（`apps/server/src/orchestration-v2/ThreadSettlementService.ts:334`、`apps/server/src/orchestration-v2/ThreadSettlementService.ts:903`）。`RunFinalizationService` 观察后置终结处理，不把 provider turn 的运行时长延长到 checkpoint/差异等收尾结束（`apps/server/src/orchestration-v2/RunFinalizationService.ts:67`）。

### 3.5 fork、import、delete

Fork 服务选择可复制的历史边界，并对 `waiting` 的含义作了明确说明：provider 已结束，但 checkpoint 仍可能在途，因此 fork 逻辑须尊重该边界（`apps/server/src/orchestration-v2/ThreadForkService.ts:34`、`apps/server/src/orchestration-v2/ThreadForkService.ts:163`）。`ThreadImportService` 将原生 session/history 转成线程与运行记录；导入后的继续动作通过独立命令发起（`apps/server/src/orchestration-v2/ThreadImportService.ts:94`、`apps/server/src/orchestration-v2/ThreadImportService.ts:245`）。删除由 Orchestrator 调用纯删除计划，再将相关记录/副作用纳入 command 处理（`apps/server/src/orchestration-v2/ThreadDeletion.ts:1`、`apps/server/src/orchestration-v2/Orchestrator.ts:16709`）。

## 4. 对外接口

- **WS 方法**：wire method 名称和 schema 在 `packages/contracts` 定义；服务端 handler 在 `apps/server/src/ws.ts` 的 RPC group 中绑定。线程服务注入点及消息处理位于 `apps/server/src/ws.ts:1497`、`apps/server/src/ws.ts:2129`、`apps/server/src/ws.ts:2314`；具体 `WS_METHODS` 常量归属 contracts（`packages/contracts/src`，逐个 schema 文件需按方法名检索）。
- **MCP 工具**：tool schema/name 在各 toolkit `tools.ts` 定义，handler 调用服务；thread 工具集中于 `apps/server/src/mcp/toolkits/thread/tools.ts` 和 `handlers.ts`，launch/import 位于 `apps/server/src/mcp/toolkits/project/tools.ts:135`、`apps/server/src/mcp/toolkits/project/handlers.ts:475`。
- **CLI 命令**：CLI 命令树/注册在 `apps/server/src/cli/`；线程自动化 client 与工具调用流程在 `apps/server/src/cli/thread.ts:973`、`apps/server/src/cli/thread.ts:1052`、`apps/server/src/cli/thread.ts:1102`。它通过 MCP 工具协议使用 `t3_thread_launch` / `t3_thread_send` / `t3_thread_read`，不是另一套服务端生命周期实现。

## 5. 约束与陷阱

- **命令已提交 ≠ 副作用完成**：receipt/ack 表示事务内意图已持久化；workspace、provider、checkpoint 等工作在 outbox worker 中异步执行。重试应沿用 command id/receipt 语义（`apps/server/src/orchestration-v2/EventSink.ts:931`、`apps/server/src/orchestration-v2/EffectWorker.ts:839`）。
- **provider 结束 ≠ thread settled**：run 的终态、checkpoint capture、后台子任务/通知/PR 同步和 thread settlement 是不同里程碑；终态时间不能被后置收尾延长（`apps/server/src/orchestration-v2/RunExecutionService.ts:861`、`apps/server/src/orchestration-v2/ThreadSettlementService.ts:334`）。
- **队列顺序是持久业务状态**：不要以接收时间或客户端列表顺序替代 `QueuedRunOrder` 的规则；取消、编辑、steering 与 checkpoint pending 都会影响推进（`apps/server/src/orchestration-v2/QueuedRunOrder.ts:1`、`apps/server/src/orchestration-v2/Orchestrator.ts:3661`）。
- **崩溃恢复不是盲目重放 provider 请求**：恢复服务重置未被接纳的启动记录、识别仍待处理 checkpoint，并处理失联 session 留下的 work；绑定到已丢失 provider 进程的 effect 不可简单重放（`apps/server/src/orchestration-v2/ProviderRuntimeRecoveryService.ts:176`、`apps/server/src/orchestration-v2/ProviderRuntimeRecoveryService.ts:249`、`apps/server/src/orchestration-v2/ProviderRuntimeRecoveryService.ts:268`）。
- **结算由服务端拥有**：`settledOverride`、活动/后台 work 和 thread 状态参与服务端决定；客户端只呈现持久化状态（`apps/server/src/orchestration-v2/ThreadSettlementService.ts:188`、`apps/server/src/orchestration-v2/ThreadSettlementService.ts:903`）。
- **传输要有界**：历史分页、快照裁剪及 live event coalescing 是避免长线程放大 websocket 负载的边界；raw command output 不应经 `turn_item.updated` 高频事件传输（`apps/server/src/orchestration-v2/threadHistoryPaging.ts:1`、`apps/server/src/orchestration-v2/threadSnapshotBody.ts:1`、`apps/server/src/orchestration-v2/ThreadLiveEventCoalescer.ts:1`、`apps/server/src/orchestration-v2/CommandOutputHub.ts:108`）。
- **别去找 `RunFinalizationQueue.ts`**：仓库里只有 `apps/server/src/orchestration-v2/RunFinalizationQueue.test.ts`，没有对应的实现文件——结算队列的逻辑目前落在 `RunFinalizationService.ts` 与 `RunFinalizationService.test.ts` 覆盖的路径上。文档层面未确认这两者的确切分工，改动结算流程前先读实现，不要按文件名推断。

## 6. 与其他线的关系

<!-- related -->

> 相关线：[04 编排内核](./04-orchestration-core.md) · [06 Provider](./06-provider.md) · [07 Checkpoint 与工作区](./07-checkpoint-workspace.md) · [09 MCP 工具面](./09-mcp-tools.md) · [14 调度与工作流](./14-scheduling-workflows.md) · [17 项目与终端](./17-project-terminal.md)

- **项目与工作区线**：项目服务拥有 workspace root、目录与 worktree；线程生命周期调用这些能力，但不把远端客户端文件系统当作权威（`apps/server/src/project/ProjectService.ts:1`、`apps/server/src/project/ManagedProjectFolders.ts:1`）。
- **provider/ACP 线**：provider adapter 隔离各 agent 协议差异；生命周期服务使用能力接口而非把不同 provider 的行为假定为一致（`apps/server/src/orchestration-v2/ProviderTurnStartService.ts:398`、`apps/server/src/orchestration-v2/ProviderTurnControlService.ts:1`）。
- **checkpoint/Git 线**：turn-end checkpoint 是 run 终态后的 effect；diff、restore 与 branch/worktree 状态属于 checkpoint/Git 子系统（`apps/server/src/orchestration-v2/RunExecutionService.ts:886`）。
- **远程与多客户端线**：WS/MCP/CLI 是不同 transport，最终汇入同一服务与 command 模型；合同定义 wire boundary，thread snapshots/history pages 需受 payload budget 约束（`apps/server/src/ws.ts:2129`、`apps/server/src/mcp/toolkits/thread/handlers.ts:1`、`apps/server/src/orchestration-v2/threadHistoryPaging.ts:1`）。
- **后台任务与通知线**：通知 mailbox、context handoff、子 agent 和 PR/issue 同步可能在根 run 结束后继续；它们影响 thread 活跃/settled 状态，但不应混入 provider turn 的计时（`apps/server/src/orchestration-v2/NotificationMailbox.ts:1`、`apps/server/src/orchestration-v2/ContextHandoffService.ts:285`、`apps/server/src/orchestration-v2/ThreadSettlementService.ts:334`）。
