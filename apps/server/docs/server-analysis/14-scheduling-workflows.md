# 14. 调度、后台与工作流线

> 这一条线把持久化的定时意图、可恢复的 workflow run 与按活动/资源状态运行的后台工作连接起来；真正的执行仍由服务和编排层完成。

## 1. 这条线负责什么

`Scheduler` 是进程内周期唤醒器，不是任务队列或持久化时钟：服务注册一个 due-work Effect 后，启动时和每 5 秒尝试运行；定时任务与 usage-limit worker 自己查询持久化状态决定是否到期（`apps/server/src/scheduling/Scheduler.ts:21`、`apps/server/src/scheduling/Scheduler.ts:55`）。

用户定时任务存于 SQLite，支持 interval、固定时间、一次性和 webhook 触发；触发时会新建线程或向已绑定线程排队发送消息（`apps/server/src/scheduledTasks/ScheduledTaskService.ts:990`、`apps/server/src/scheduledTasks/ScheduledTaskService.ts:1091`）。Durable workflows 则从服务器 T3 home 的定义文件加载，由 workflow engine 持久化 run/step/wait 状态并在 sweep 中恢复（`apps/server/src/workflows/WorkflowRuntime.ts:1`、`apps/server/src/workflows/WorkflowEngine.ts:834`）。

后台策略回答某类工作是否值得在当前客户端活动、电源和设置下继续，不代表中断正在运行的 provider 进程；资源清理针对线程关联资源的显式释放（`apps/server/src/background/BackgroundPolicy.ts:150`、`apps/server/src/orchestration-v2/ResourceCleanupService.ts:26`）。

## 2. 关键文件

| 文件路径                                                                         | 作用                                                             |
| -------------------------------------------------------------------------------- | ---------------------------------------------------------------- |
| `apps/server/src/scheduling/Scheduler.ts`                                        | 周期唤醒注册表、每来源互斥、作用域生命周期                       |
| `apps/server/src/scheduledTasks/ScheduledTaskService.ts`                         | 定时任务持久化、到期扫描、线程派发、webhook 接收与恢复           |
| `apps/server/src/scheduledTasks/Schedule.ts`                                     | interval/fixed-time/once 的下一次运行和漏跑判断                  |
| `apps/server/src/workflows/WorkflowRuntime.ts`                                   | 从 T3 home 加载/热更新 workflow 定义，并提供读取、保存、删除入口 |
| `apps/server/src/workflows/workflow.ts`                                          | workflow DSL、定义及 trigger 类型                                |
| `apps/server/src/workflows/WorkflowEngine.ts`                                    | Durable workflow 开始、触发器扫描、wait/resume、取消收尾和清理   |
| `apps/server/src/workflows/WorkflowStore.ts`                                     | workflow runs、steps、waits、trigger 状态的数据库读写            |
| `apps/server/src/workflows/Workflows.ts`                                         | workflow 服务接口及 disabled/off 行为                            |
| `apps/server/src/background/BackgroundPolicy.ts`                                 | 客户端活动租约和主机状态驱动的后台工作决策                       |
| `apps/server/src/orchestration-v2/ResourceCleanupService.ts`                     | 删除线程时清理任务、终端、预览、设备 claim 和附件                |
| `apps/server/src/orchestration-v2/IdleCompactionService.ts`、`IdleCompaction.ts` | Claude 空闲窗口判定和 `/compact` 派发                            |
| `apps/server/src/orchestration-v2/UsageLimitRecoveryWorker.ts`                   | 到达用量重置时间后的恢复命令扫描                                 |
| `apps/server/src/orchestration-v2/DelegatedTaskQuestionReactor.ts`               | 子任务提问时唤醒父线程、必要时撤销排队唤醒                       |
| `apps/server/src/orchestration-v2/ContextHandoffService.ts`                      | fork/交接时筛选、拼接可见历史                                    |
| `apps/server/src/orchestration-v2/ThreadSearch.ts`                               | 线程与消息搜索读取，不是 workflow trigger 扫描器                 |
| `packages/contracts/src/scheduledTask.ts`、`packages/contracts/src/workflow.ts`  | 两类功能的 schema 与 wire 类型                                   |
| `apps/server/src/cli/workflow.ts`                                                | 通过 `t3_workflow` MCP 工具调用运行中服务的 CLI 命令             |

## 3. 关键流程

### 3.1 定时任务的注册与触发

`ScheduledTaskService` 构造服务时先恢复数据库中遗留的 `running` 状态：可解码任务被标记失败并按计划重新排期，异常/不可解码行只标记失败而不计算下一次时间；随后注册 `runDueTasks()` 到 `Scheduler`（`apps/server/src/scheduledTasks/ScheduledTaskService.ts:1383`、`apps/server/src/scheduledTasks/ScheduledTaskService.ts:1436`）。扫描按 `enabled`、`next_run_at` 和非 `running` 状态取到期任务，并串行逐个处理（`apps/server/src/scheduledTasks/ScheduledTaskService.ts:1330`）。

去重分两层：Scheduler 的每个注册来源有自己的 semaphore，同一来源已有一次执行时本 tick 跳过（`apps/server/src/scheduling/Scheduler.ts:29`）；任务本身会重新读数据库并校验仍启用且到期，避免旧扫描快照触发已暂停/改期的任务（`apps/server/src/scheduledTasks/ScheduledTaskService.ts:1002`）。run 的 `commandId`/`messageId` 根据任务、触发时间或 webhook delivery id 固定生成，向线程发送时可安全重放（`apps/server/src/scheduledTasks/ScheduledTaskService.ts:1091`）。重复 interval 若上次 occurrence 仍排队，会记为 missed 并向后排期，避免忙线程积累相同 prompt（`apps/server/src/scheduledTasks/ScheduledTaskService.ts:1037`）。

任务可绑定一个线程并选择 `continue`、`fresh_session` 或 `new_thread`；无绑定线程时 launch 新线程，且非 `new_thread` 模式会把新线程绑定回任务，后续执行就继续该线程（`apps/server/src/scheduledTasks/ScheduledTaskService.ts:218`、`apps/server/src/scheduledTasks/ScheduledTaskService.ts:1137`）。固定时间计划带本地时间语义，列表会返回服务器时区；工作流定时 trigger 也明确使用服务器本地时钟，均不是用户独立配置的时区（`apps/server/src/scheduledTasks/ScheduledTaskService.ts:1438`、`apps/server/src/workflows/WorkflowEngine.ts:118`）。固定时间漏跑是否跳过由 `isMissedFixedTimeRun` 决定，需结合 schedule helper，不应推断为补跑所有错过时段（`apps/server/src/scheduledTasks/ScheduledTaskService.ts:1365`、`apps/server/src/scheduledTasks/Schedule.ts:1`）。

### 3.2 工作流的定义与执行

定义来自 T3 home 的 workflows 文件夹，也可由 `T3CODE_WORKFLOWS` 指向单文件或文件夹覆盖；只加载符合命名规则的 `.ts`、`.mts`、`.js`、`.mjs` 文件，并支持运行时监听变化（`apps/server/src/workflows/WorkflowRuntime.ts:43`、`apps/server/src/workflows/WorkflowRuntime.ts:53`、`apps/server/src/workflows/WorkflowRuntime.ts:979`）。每个文件可用 `T3.workflow(...)` 注册或 default export workflow；定义加载失败时保留该文件上次成功版本（`apps/server/src/workflows/WorkflowRuntime.ts:1`、`apps/server/src/workflows/WorkflowRuntime.ts:134`）。

`Workflows.start` 按名称和可选版本找定义，校验 payload 后以 `(workflow, idempotencyKey)` 映射唯一 run；重复 start 返回既有 run，父子调用还检查 key 对应的 parent 是否一致（`apps/server/src/workflows/WorkflowEngine.ts:279`、`apps/server/src/workflows/WorkflowEngine.ts:323`）。执行引擎将 run/step/wait 落库；workflow 可暂停等 signal、人的 answer 或 pull request watch，再由 sweep 重新唤醒或恢复（`apps/server/src/workflows/Workflows.ts:95`、`apps/server/src/workflows/WorkflowEngine.ts:834`）。

workflow 的 schedule trigger 由 workflow sweep 单独处理，不是 `ScheduledTaskService` 的用户任务行；trigger 的 due 时间保存在 store，run key 含 trigger id 与 due 时间。启动失败不推进 due，下一 sweep 重试；成功后推进下次时间，固定时间过期的旧点按 missed-run 规则处理（`apps/server/src/workflows/WorkflowEngine.ts:377`、`apps/server/src/workflows/WorkflowEngine.ts:407`）。

### 3.3 后台任务与资源清理

客户端通过有 TTL 的 activity lease 报告活跃状态及关注 scope；租约最长 120 秒，15 秒清理一次过期租约。scope work 需要 scope 匹配的有效 lease，且客户端/主机电源策略允许；opportunistic work 需要前台 lease，host work 只看主机约束（`apps/server/src/background/BackgroundPolicy.ts:44`、`apps/server/src/background/BackgroundPolicy.ts:217`、`apps/server/src/background/BackgroundPolicy.ts:254`）。这是准入判断，不是自动终止 provider 的总开关。

线程资源清理服务的边界明确：删线程关联 scheduled tasks、关闭终端并删历史、关闭预览、释放设备 session claim（设备仍保持 booted），以及按 attachment id 删除附件文件及 sidecar；它不负责清理所有后台任务或 workflow run（`apps/server/src/orchestration-v2/ResourceCleanupService.ts:26`、`apps/server/src/orchestration-v2/ResourceCleanupService.ts:55`、`apps/server/src/orchestration-v2/ResourceCleanupService.ts:89`）。

### 3.4 委派任务与上下文交接

子任务提问 reactor 会把需要父线程处理的唤醒派发给 parent thread，并按父线程串行化 wake/cancel；当任务结束或问题不再有效时会撤销对应排队唤醒。终止状态包括 `completed`、`failed`、`cancelled`、`interrupted`（`apps/server/src/orchestration-v2/DelegatedTaskQuestionReactor.ts:64`、`apps/server/src/orchestration-v2/DelegatedTaskQuestionReactor.ts:109`、`apps/server/src/orchestration-v2/DelegatedTaskQuestionReactor.ts:231`）。

fork 的上下文交接从来源线程按 fork run 截断，排除 rollback/取消的不可见内容，并应用 `/clear` 等 context boundary；普通 fork 可沿祖先继承历史，side chat 不继承（`apps/server/src/orchestration-v2/ContextHandoffService.ts:137`、`apps/server/src/orchestration-v2/ContextHandoffService.ts:190`、`apps/server/src/orchestration-v2/ContextHandoffService.ts:220`）。这里构造的是提供给新会话的历史，不等同于后台调度。

### 3.5 空闲压缩与用量恢复

Idle compaction 监听 `run.updated` 完成事件，以 thread 为 key 管理内存 Fiber；较新的完成事件替换等待 timer。到期前会重新读取设置、线程、活动 provider thread、未完成后台项及最新 usage，再决定是否派发 agent `/compact`；固定 command/message id 保证重复事件对同一 run 幂等（`apps/server/src/orchestration-v2/IdleCompactionService.ts:33`、`apps/server/src/orchestration-v2/IdleCompactionService.ts:131`）。timer 仅在内存中，服务器重启会跳过仍在等待中的 compaction（`apps/server/src/orchestration-v2/IdleCompactionService.ts:25`）。

用量恢复 worker 通过 Scheduler 扫描 projection candidate；仅符合 usage-limit、未归档、未被 settled override、reset 时间有效且没有 pending runtime request 的线程才可能恢复。auto-resume 会在 reset 到时且未 snooze 后派发 continuation；过期时间或 run/reset identity 参与幂等 key，避免旧失败触发重复恢复（`apps/server/src/orchestration-v2/UsageLimitRecoveryWorker.ts:18`、`apps/server/src/orchestration-v2/UsageLimitRecoveryWorker.ts:58`、`apps/server/src/orchestration-v2/UsageLimitRecoveryWorker.ts:150`）。

## 4. 对外接口

- **WS 方法：** handlers 集中在 `apps/server/src/ws.ts:2458`。`workflows.*` 覆盖订阅、读取、回答、恢复、取消及定义读写；`scheduledTasks.*` 覆盖订阅、upsert、启停、删除、立即运行及 webhook delivery 管理（`apps/server/src/ws.ts:2458`、`apps/server/src/ws.ts:2496`）。方法名与输入输出 schema 在 `packages/contracts/src` 的 RPC 方法定义及 `scheduledTask.ts`、`workflow.ts` 中；具体 task schema 从 `packages/contracts/src/scheduledTask.ts:201`、`packages/contracts/src/scheduledTask.ts:248` 起，workflow run/definition schema 在 `packages/contracts/src/workflow.ts:34`、`packages/contracts/src/workflow.ts:145`。
- **MCP 工具：** workflow CLI 明确通过 MCP 工具 `t3_workflow` 调用运行中 server（`apps/server/src/cli/workflow.ts:61`）；workflow tool 的注册/输入分发位于 `apps/server/src/mcp`，scheduled task MCP 能力也由 MCP service 绑定 `ScheduledTaskService`（workflow 工具 schema 在 `apps/server/src/mcp/toolkits/workflow/tools.ts:18`，handler 在 `apps/server/src/mcp/toolkits/workflow/handlers.ts:21`；scheduled task MCP handler 在 `apps/server/src/mcp/OrchestratorMcpService.ts:2488`）。
- **CLI 命令：** `t3 workflow` 在 `apps/server/src/cli/workflow.ts:479` 定义，可 start/list/show/steer、signal/withdraw、questions/hooks 和读写 workflow store；它面向运行中的服务，并非本地直接执行定义文件（`apps/server/src/cli/workflow.ts:86`、`apps/server/src/cli/workflow.ts:480`）。
- **Contracts 类型：** scheduled task 的 schedule union 含 interval、fixed-time、once、webhook；workflow contracts 描述 run、question、hook、definition file 与订阅更新（`packages/contracts/src/scheduledTask.ts:201`、`packages/contracts/src/workflow.ts:99`、`packages/contracts/src/workflow.ts:145`）。

## 5. 约束与陷阱

- Scheduler tick 的“每 5 秒”只是检查频率，不是精确触发 SLA；未到期工作通常是无操作。每个 source 自身串行，但不同 source 可并发（`apps/server/src/scheduling/Scheduler.ts:29`、`apps/server/src/scheduling/Scheduler.ts:55`）。
- 定时任务的 wall-clock 与 workflow schedule 都按 server local zone 解释；搬迁服务器时区可能改变未来固定时间语义，contracts 没有 per-task timezone 字段（`apps/server/src/scheduledTasks/ScheduledTaskService.ts:1438`、`apps/server/src/workflows/WorkflowEngine.ts:118`）。
- schedule task 的数据库状态 `running` 在重启后会被改为 failed；这不会撤回已经成功送入线程的消息。webhook delivery 有独立 pending 状态与 dedupe；不能把“任务未成功”理解为“provider 没看到输入”（`apps/server/src/scheduledTasks/ScheduledTaskService.ts:1383`、`apps/server/src/scheduledTasks/ScheduledTaskService.ts:1091`）。
- 定时任务复用线程时发送模式为 queue；忙线程只对重复的非 once 定时触发做 occurrence 检查。一次性任务和 manual run 的处理语义不同（`apps/server/src/scheduledTasks/ScheduledTaskService.ts:1037`、`apps/server/src/scheduledTasks/ScheduledTaskService.ts:1195`）。
- Workflow run 的幂等范围依赖调用方提供稳定 key；不同 key 是不同 run。定义文件删除有运行中 run 兼容约束，engine journal 可在结束后 prune，但 run 自身记录继续保留（`apps/server/src/workflows/WorkflowEngine.ts:323`、`apps/server/src/workflows/WorkflowRuntime.ts:77`、`apps/server/src/workflows/WorkflowEngine.ts:99`）。
- workflow cancel 后，body 已不存在时 sweep 才运行 `onEnd`；它等待 in-flight step settled、检查 end step 防重，并在失败后按递增间隔重试。interrupt 不保证“立刻回滚外部副作用”（`apps/server/src/workflows/WorkflowEngine.ts:755`、`apps/server/src/workflows/WorkflowEngine.ts:97`）。
- Idle compaction 的等待 timer 不持久化，重启会漏掉待执行压缩；它针对 Claude session 且会避开仍有 pending background work 的线程（`apps/server/src/orchestration-v2/IdleCompactionService.ts:25`、`apps/server/src/orchestration-v2/IdleCompaction.ts:74`）。
- Resource cleanup 是按线程资源类型显式调用的清理集合，不是数据库全量 GC；设备清理释放 claim，不关闭设备本身（`apps/server/src/orchestration-v2/ResourceCleanupService.ts:26`、`apps/server/src/orchestration-v2/ResourceCleanupService.ts:30`）。ThreadSearch 是搜索投影/分页入口，不负责定时或 workflow 调度（`apps/server/src/orchestration-v2/ThreadSearch.ts:760`）。

## 6. 与其他线的关系

<!-- related -->

> 相关线：[04 编排内核](./04-orchestration-core.md) · [05 线程与运行](./05-thread-run.md) · [08 持久化](./08-persistence.md) · [09 MCP 工具面](./09-mcp-tools.md) · [12 CLI](./12-cli.md) · [15 可观测性](./15-observability-telemetry.md)

- **编排与线程服务：** scheduled task 通过 `ThreadLaunchService` 或 `ThreadManagementService` 进入 thread command；workflow agent step 也经 workflow agent adapter 操作既有线程/agent，调度层只提交意图（`apps/server/src/scheduledTasks/ScheduledTaskService.ts:53`、`apps/server/src/scheduledTasks/ScheduledTaskService.ts:1107`）。
- **持久化：** schedule task 的下一次时间和最近运行状态存 SQLite；workflow run 状态与 trigger due 分别由 `WorkflowStore` 保存。Scheduler 本身只保存在内存的 sources map（`apps/server/src/scheduling/Scheduler.ts:21`、`apps/server/src/workflows/WorkflowEngine.ts:414`）。
- **MCP/CLI/WS：** service 是共享能力边界；WS handlers、MCP tools 与 `t3 workflow` CLI 都调用服务而非复制工作流逻辑（`apps/server/src/ws.ts:2458`、`apps/server/src/cli/workflow.ts:61`）。
- **后台策略与编排：** BackgroundPolicy 提供活动/主机状态判断；具体 worker（如 idle compaction、usage recovery）自行决定何时查询和提交 orchestration command，不能把策略租约误作持久任务状态（`apps/server/src/background/BackgroundPolicy.ts:254`、`apps/server/src/orchestration-v2/UsageLimitRecoveryWorker.ts:150`）。
