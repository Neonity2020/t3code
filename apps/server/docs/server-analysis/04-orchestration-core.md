# 04. 编排内核线

> 一句话定位：编排内核把并发命令变成可持久化的领域事件和副作用意图，再由投影提供当前读状态、由 effect worker 在提交后执行外部工作。

## 1. 这条线负责什么

编排内核是服务端对线程和项目级协作状态的写入路径：`OrchestratorV2` 获取投影、按策略和锁序列化命令，生成领域事件及待执行 effect；`EventSinkV2` 协调事件存储、投影、命令回执与 effect outbox；`EffectWorker` 领取 outbox 工作并将结果作为新命令写回。`Orchestrator` 的层依赖明确包含这些服务，而 `dispatch` 是对外的主要命令入口（`apps/server/src/orchestration-v2/Orchestrator.ts:1722`、`apps/server/src/orchestration-v2/Orchestrator.ts:18389`、`apps/server/src/orchestration-v2/Orchestrator.ts:18143`）。

这里的“事件溯源”不是“可以删掉投影并从完整日志重建”：当前投影是服务查询和命令决策直接使用的持久读模型，事件日志只保留有限重放窗口（`apps/server/src/orchestration-v2/ProjectionStore.ts:2433`、`apps/server/src/orchestration-v2/ProjectionMaintenance.ts:54`）。

## 2. 关键文件

| 文件路径                                                                                                                | 作用                                                                                                                                                                                                                                                                                                                                                                          |
| ----------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `apps/server/src/orchestration-v2/Orchestrator.ts`                                                                      | 编排决策入口；读取投影、执行命令策略、生成事件/effect，并通过 `EventSink` 提交。它也集中处理线程锁、receipt 重放和部分内部恢复流程；大量 `dispatchX` 是按命令类型拆分的决策，不代表每个函数都执行外部 I/O（`apps/server/src/orchestration-v2/Orchestrator.ts:1722`、`apps/server/src/orchestration-v2/Orchestrator.ts:16595`）。                                              |
| `apps/server/src/orchestration-v2/EventSink.ts`                                                                         | 写入协调边界：将事件 append、投影 apply、outbox enqueue、receipt upsert 等放入 SQL transaction，提交成功后再通知 worker 和发布事件（`apps/server/src/orchestration-v2/EventSink.ts:801`、`apps/server/src/orchestration-v2/EventSink.ts:895`）。                                                                                                                              |
| `apps/server/src/orchestration-v2/EventStore.ts`                                                                        | 编排层事件存储端口，封装 append、按 sequence/thread/command 读取和最新 sequence；底层委托给应用级 `OrchestrationEventStore`（`apps/server/src/orchestration-v2/EventStore.ts:50`、`apps/server/src/orchestration-v2/EventStore.ts:79`）。                                                                                                                                     |
| `apps/server/src/orchestration-v2/ProjectionStore.ts`                                                                   | 持久化投影及面向命令/客户端的查询。纯函数 `applyToProjection` 描述事件对内存投影的语义，数据库层负责将事件应用到各投影表（`apps/server/src/orchestration-v2/ProjectionStore.ts:1068`、`apps/server/src/orchestration-v2/ProjectionStore.ts:2433`）。                                                                                                                          |
| `apps/server/src/orchestration-v2/CommandReceiptStore.ts`                                                               | 编排侧 receipt 端口及 application receipt 适配层；receipt 保存命令状态、类型、结果 sequence 和错误，用于重试去重（`apps/server/src/orchestration-v2/CommandReceiptStore.ts:40`、`apps/server/src/orchestration-v2/CommandReceiptStore.ts:130`）。                                                                                                                             |
| `apps/server/src/orchestration-v2/EffectOutbox.ts`                                                                      | 持久副作用队列，包含 effect 状态、claim/lease、重试、取消及进程丢失协调；并区分进程绑定工作与可安全重放工作（`apps/server/src/orchestration-v2/EffectOutbox.ts:150`、`apps/server/src/orchestration-v2/EffectOutbox.ts:164`）。                                                                                                                                               |
| `apps/server/src/orchestration-v2/EffectWorker.ts`                                                                      | effect 执行器和 daemon。执行 effect 后更新 outbox；失败时重试或终结，并由 executor 把外部结果转换成后续命令（`apps/server/src/orchestration-v2/EffectWorker.ts:90`、`apps/server/src/orchestration-v2/EffectWorker.ts:988`）。                                                                                                                                                |
| `apps/server/src/orchestration-v2/ThreadCommandExecutor.ts`                                                             | 提供按 `ThreadId` 的 keyed lock 和全局删除锁。它只解决进程内命令交错，不取代数据库事务（`apps/server/src/orchestration-v2/ThreadCommandExecutor.ts:8`、`apps/server/src/orchestration-v2/ThreadCommandExecutor.ts:19`）。                                                                                                                                                     |
| `apps/server/src/orchestration-v2/CommandPolicy.ts`                                                                     | 根据 provider capability 决定 queued message、steer、interrupt、fork、rollback 等操作是否可行；将 provider 差异限制在能力策略边界（`apps/server/src/orchestration-v2/CommandPolicy.ts:20`、`apps/server/src/orchestration-v2/CommandPolicy.ts:309`）。                                                                                                                        |
| `apps/server/src/orchestration-v2/ProjectionMaintenance.ts`                                                             | 修剪过期事件和旧历史、清理已删除 thread 的内容。它通过 prune boundary 告知客户端何时必须用 snapshot 重同步，并保留 command receipt（`apps/server/src/orchestration-v2/ProjectionMaintenance.ts:54`、`apps/server/src/orchestration-v2/ProjectionMaintenance.ts:536`）。                                                                                                       |
| `apps/server/src/orchestration-v2/IdleCompaction.ts`、`IdleCompactionService.ts`                                        | 计算空闲压缩窗口，并监听完成事件安排计时任务；到期时仍通过 `Orchestrator.dispatch` 发起普通 message command，而不是直接操作 provider（`apps/server/src/orchestration-v2/IdleCompactionService.ts:28`、`apps/server/src/orchestration-v2/IdleCompactionService.ts:109`）。                                                                                                     |
| `apps/server/src/orchestration-v2/runtimeLayer.ts`                                                                      | 组合 stores、sink、orchestrator、executor、worker 和 recovery service。生产层再合入 scheduled tasks、workflows 等周边服务（`apps/server/src/orchestration-v2/runtimeLayer.ts:73`、`apps/server/src/orchestration-v2/runtimeLayer.ts:428`、`apps/server/src/orchestration-v2/runtimeLayer.ts:442`）。                                                                          |
| `apps/server/src/persistence/OrchestrationEventStore.ts`、`apps/server/src/persistence/OrchestrationCommandReceipts.ts` | SQLite 持久化实现。前者编码并追加事件、读取 replay；后者提供 receipt 的 `insertIfAbsent`、`upsert` 和查询（`apps/server/src/persistence/OrchestrationEventStore.ts:47`、`apps/server/src/persistence/OrchestrationEventStore.ts:457`、`apps/server/src/persistence/OrchestrationCommandReceipts.ts:36`、`apps/server/src/persistence/OrchestrationCommandReceipts.ts:111`）。 |

## 3. 关键流程

### 3.1 命令如何成为事件和副作用

1. `dispatchWithReceipt` 先处理需在锁外等待的前置条件（例如 latest stable fork 等待 checkpoint capture），再取线程锁；message intake 还会取独立锁，避免同线程消息因投影读取让位而越序（`apps/server/src/orchestration-v2/Orchestrator.ts:17477`）。
2. `dispatchCommandWithReceipt` 检查已有 receipt；若命令 ID 已处理，则返回原结果或报告 ID 冲突。随后 `dispatchOnce` 按 command type 调用对应决策逻辑，产出 `events` 与 `effects`，自身没有 provider I/O（`apps/server/src/orchestration-v2/Orchestrator.ts:17165`、`apps/server/src/orchestration-v2/Orchestrator.ts:17177`、`apps/server/src/orchestration-v2/Orchestrator.ts:16595`）。
3. 有事件或 effect 时，Orchestrator 调用 `commitCommand`；EventSink 在 transaction 内预留 receipt、追加事件、应用投影、写入 outbox、更新最终 receipt，并可取消未完成 effect。写入成功后才通知 worker 和发布事件（`apps/server/src/orchestration-v2/Orchestrator.ts:17348`、`apps/server/src/orchestration-v2/EventSink.ts:801`、`apps/server/src/orchestration-v2/EventSink.ts:859`、`apps/server/src/orchestration-v2/EventSink.ts:874`、`apps/server/src/orchestration-v2/EventSink.ts:895`）。
4. 因此 RPC/命令成功代表“意图已提交”，不代表 provider turn、checkpoint 或其他后续工作已经完成；执行结果通常以新的内部 command 和事件回流（`apps/server/src/orchestration-v2/Orchestrator.ts:17348`、`apps/server/src/orchestration-v2/EffectWorker.ts:988`）。

### 3.2 事务边界、投影和发布

`EventSink.commitCommand` 通过 `commitThenPublish` 包住 SQL transaction；transaction 的业务体里完成 event append、projection apply、effect enqueue、receipt upsert。提交之后才执行 publish callback。发布 lane 被放在 transaction 提交路径中协调，避免并发写入出现顺序倒置；注释特别指出提交后必须在 writer 退出前通知订阅者（`apps/server/src/orchestration-v2/EventSink.ts:332`、`apps/server/src/orchestration-v2/EventSink.ts:348`、`apps/server/src/orchestration-v2/EventSink.ts:351`、`apps/server/src/orchestration-v2/EventSink.ts:895`）。

SQLite transaction 不包含 provider、Git/checkpoint 或其他外部副作用；这些工作只以 outbox 行形式在事务中持久化，提交后由 worker 执行。反过来，projection 不是异步消费者的最终产物，而是与 event 同事务更新的当前读模型（`apps/server/src/orchestration-v2/EventSink.ts:859`、`apps/server/src/orchestration-v2/EventSink.ts:874`）。

### 3.3 幂等与并发

命令级幂等由全局 `commandId` receipt 保证：Orchestrator 先读 receipt 快速重放；真正提交时又在事务内 `insertIfAbsent`，处理两个线程锁无法互斥的“同一 commandId 并发提交”情形。若已经存在，会用 receipt 和按 commandId 查询的事件重建结果；拒绝也会持久化 receipt。已被拒绝的 ID 重试仍返回之前拒绝，可能依赖可变权限/模式的拒绝则有意不记录，以免阻塞用户调整后重试（`apps/server/src/orchestration-v2/Orchestrator.ts:17177`、`apps/server/src/orchestration-v2/Orchestrator.ts:17248`、`apps/server/src/orchestration-v2/EventSink.ts:785`、`apps/server/src/orchestration-v2/EventSink.ts:807`、`apps/server/src/orchestration-v2/EventSink.ts:912`）。

锁与事务职责不同：thread keyed lock 让一个进程内同线程命令按序决策；fork/delete 等跨 thread 操作按固定顺序取多把锁，删除另有全局 deletion lock；数据库唯一约束/receipt 则兜住不同线程同时使用相同命令 ID 的竞争（`apps/server/src/orchestration-v2/ThreadCommandExecutor.ts:8`、`apps/server/src/orchestration-v2/Orchestrator.ts:17508`、`apps/server/src/orchestration-v2/EventSink.ts:807`）。

### 3.4 Outbox 执行和进程恢复

worker claim outbox effect 后执行 executor，并用 lease 与状态更新保证只能由持有者 settle。可重试失败按退避重排；达到次数或遇到不可重试失败时终结。若执行可能已经成功但 settle 失败，则按 effect 类型决定重排还是终结，避免把进程绑定操作盲目重复（`apps/server/src/orchestration-v2/EffectWorker.ts:988`、`apps/server/src/orchestration-v2/EffectWorker.ts:1012`、`apps/server/src/orchestration-v2/EffectWorker.ts:935`）。

进程启动恢复时，仍 pending/running 的 process-bound effects 会被取消；running 的 replay-safe effects 会清 lease 并重新排队。这个分类表达了一个重要取舍：provider turn start/interrupt/steer 等与旧进程生命周期绑定，不能在新进程假设原现场仍存在；checkpoint capture、cleanup 等明确可重放工作则可以恢复（`apps/server/src/orchestration-v2/EffectOutbox.ts:150`、`apps/server/src/orchestration-v2/EffectOutbox.ts:164`、`apps/server/src/orchestration-v2/EffectOutbox.ts:556`）。启动流程先跑 provider runtime recovery，再启动 effect worker（`apps/server/src/serverRuntimeStartup.ts:543`、`apps/server/src/serverRuntimeStartup.ts:548`）。

### 3.5 事件保留与客户端重放

`ProjectionMaintenance` 使用一天作为 retained replay history。它先写 `EVENT_LOG_PRUNED_THROUGH` 边界，再分批删除旧事件；这样恢复游标早于边界的客户端知道应拉 snapshot，而不是从一个缺口事件序列继续 replay。receipt 留存用于命令 ID 幂等；事件日志本身不能作为完整历史备份或投影全量重建来源（`apps/server/src/orchestration-v2/ProjectionMaintenance.ts:54`、`apps/server/src/orchestration-v2/ProjectionMaintenance.ts:536`、`apps/server/src/orchestration-v2/ProjectionMaintenance.ts:566`、`apps/server/src/orchestration-v2/ProjectionMaintenance.ts:568`）。

maintenance 会以固定 head 和 projection watermark 限定本轮边界，因此 prune 中途提交的新事件留给下一次；小批量删除还会在页间让出执行权。被删除 thread 的内容清理由另一条 purge 路径处理（`apps/server/src/orchestration-v2/ProjectionMaintenance.ts:552`、`apps/server/src/orchestration-v2/ProjectionMaintenance.ts:571`、`apps/server/src/orchestration-v2/ProjectionMaintenance.ts:575`）。

## 4. 对外接口

- **WebSocket RPC：** 合同名为 `orchestration.dispatchCommand`，RPC schema 在 `packages/contracts/src/rpc.ts:2220` 注册；server handler 在 `apps/server/src/ws.ts:2106` 定义，并通过 `ThreadMessageIntake.dispatchCommand` 接入（`apps/server/src/ws.ts:2123`）。这是 web/desktop/mobile 发命令的统一 wire 入口。
- **MCP：** MCP 不是另写一套编排决策；tool handler 从 thread management/service 获取 dispatch 能力并发 command。例如线程 fork/merge 的工具在 `apps/server/src/mcp/toolkits/thread/handlers.ts:182` 调用 `threads.dispatch`，编排型 MCP 工具也在 `apps/server/src/mcp/OrchestratorMcpService.ts:2137` 调用 thread management dispatch。
- **CLI：** CLI 是否直接调用 `OrchestratorV2.dispatch` 未在代码中确认；不能仅凭内核被 CLI runtime 组合，就推断 CLI 命令走统一 dispatch 入口。
- **定时任务/后台任务：** `IdleCompactionService` 监听 run completed 事件，到期后以稳定 command ID 调用 orchestrator dispatch（`apps/server/src/orchestration-v2/IdleCompactionService.ts:131`、`apps/server/src/orchestration-v2/IdleCompactionService.ts:109`）；effect worker 也会把 effect 完成、失败和恢复结果 dispatch 为新的命令（`apps/server/src/orchestration-v2/EffectWorker.ts:331`、`apps/server/src/orchestration-v2/EffectWorker.ts:988`）。生产 runtime 将 `ScheduledTaskService` 组合进来，但其是否直接调用 Orchestrator 未在代码中确认（`apps/server/src/orchestration-v2/runtimeLayer.ts:442`）。

## 5. 约束与陷阱

- **接受命令不是副作用完成。** receipt/sequence 表示命令结果已提交，UI 或调用者不能把它当成 provider 工作已完成；run 结束后的 checkpoint 等也可能继续挂在 outbox 中（`apps/server/src/orchestration-v2/Orchestrator.ts:17348`、`apps/server/src/orchestration-v2/EffectWorker.ts:988`）。
- **锁不是事务。** keyed lock 保护当前进程中的决策顺序；数据库 transaction 才原子化 event、projection、receipt、outbox，二者不能互相替代（`apps/server/src/orchestration-v2/ThreadCommandExecutor.ts:19`、`apps/server/src/orchestration-v2/EventSink.ts:351`）。
- **Event log 有界。** 客户端旧游标越过 prune boundary 必须 snapshot 重同步；不可假设永远可从 sequence 0 replay，也不可只靠事件日志重建全部投影（`apps/server/src/orchestration-v2/ProjectionMaintenance.ts:54`、`apps/server/src/orchestration-v2/ProjectionMaintenance.ts:568`）。
- **receipt 比事件窗口活得久。** 命令重试依赖 receipt；旧事件可以已被 prune，不能把 receipt 结果 sequence 理解为对应事件仍可按 command ID 找回。receipt 的维护清理有 legacy/import 特例（`apps/server/src/orchestration-v2/ProjectionMaintenance.ts:537`、`apps/server/src/orchestration-v2/ProjectionMaintenance.ts:579`）。
- **恢复策略依赖 effect 分类正确。** process-bound effect 被取消后，需要 recovery service 或后续命令修正 domain 状态；replay-safe effect 才能由 outbox 自动重排。给新 effect 选错列表会导致丢工作或重复执行（`apps/server/src/orchestration-v2/EffectOutbox.ts:150`、`apps/server/src/orchestration-v2/EffectOutbox.ts:164`、`apps/server/src/orchestration-v2/EffectOutbox.ts:556`）。
- **投影承载当前状态，且是命令决策输入。** 某些流程明确在提交前重新读取 live projection 验证状态；因此只更新事件、不更新 projection 会让之后的命令基于陈旧读模型运行（`apps/server/src/orchestration-v2/Orchestrator.ts:16642`、`apps/server/src/orchestration-v2/EventSink.ts:874`）。
- **idle compaction 的 timer 不持久化。** server 重启会跳过仍在等待的压缩 timer；它不是 outbox 工作。该限制在 service 注释中明确说明（`apps/server/src/orchestration-v2/IdleCompactionService.ts:25`）。

## 6. 与其他线的关系

<!-- related -->

> 相关线：[02 WebSocket RPC](./02-transport-ws.md) · [05 线程与运行](./05-thread-run.md) · [06 Provider](./06-provider.md) · [07 Checkpoint 与工作区](./07-checkpoint-workspace.md) · [08 持久化](./08-persistence.md) · [09 MCP 工具面](./09-mcp-tools.md) · [14 调度与工作流](./14-scheduling-workflows.md)

- **Provider 线：** Orchestrator 读取 `CommandPolicy` 与 adapter capability 决策能否 steer、interrupt、fork 或 rollback；实际 provider CLI/协议调用属于 effect executor 和 provider session/turn services，而非 command decision（`apps/server/src/orchestration-v2/CommandPolicy.ts:320`、`apps/server/src/orchestration-v2/EffectWorker.ts:90`、`apps/server/src/orchestration-v2/runtimeLayer.ts:382`）。
- **Checkpoint/Git 线：** 命令把 checkpoint capture/rollback 表达为 outbox effect；例如 fork latest stable 会在进入 thread locks 前等最近 run capture，避免从未稳定的工作区创建分支（`apps/server/src/orchestration-v2/Orchestrator.ts:17477`、`apps/server/src/orchestration-v2/Orchestrator.ts:17481`）。
- **RPC/客户端同步线：** `ws.ts` 只把客户端 command 交给 ThreadMessageIntake/Orchestrator；订阅者收到 EventSink 在提交后发布的事件，过期游标按 prune boundary 切换 snapshot（`apps/server/src/ws.ts:2106`、`apps/server/src/orchestration-v2/EventSink.ts:895`、`apps/server/src/orchestration-v2/ProjectionMaintenance.ts:568`）。
- **MCP 与自动化：** MCP handlers 与后台任务复用 thread management / orchestrator command 能力，使 agent 能触发同一套状态转换；外部接口只负责构造带 ID 的命令和映射错误，不应另建一套写状态流程（`apps/server/src/mcp/toolkits/thread/handlers.ts:182`、`apps/server/src/orchestration-v2/IdleCompactionService.ts:109`）。
- **Persistence/runtime：** `runtimeLayer` 将 SQLite event/receipt repositories、projection store、outbox、sink 和 orchestrator 组装成服务图；`serverRuntimeStartup` 在其上安排 recovery 与 worker 生命周期（`apps/server/src/orchestration-v2/runtimeLayer.ts:73`、`apps/server/src/orchestration-v2/runtimeLayer.ts:94`、`apps/server/src/serverRuntimeStartup.ts:543`）。
