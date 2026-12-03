# 08. 持久化线

> 持久化线以 SQLite 保存服务端领域状态；编排事件是写入事实，投影和索引服务读取，而迁移、维护与旧库导入负责跨版本演进。

## 1. 这条线负责什么

`apps/server` 的数据库持久化分成三层：`Sqlite` 建立连接并设置 SQLite 运行参数；`persistence/` 中的 repository 保存鉴权、provider session、PR/issue 等状态；Orchestration V2 的 `EventStoreV2`、`ProjectionStore` 和 `EventSinkV2` 保存编排日志、投影、命令回执与 outbox。应用层通过 Effect 服务依赖这些能力，WS handler 通常只转调服务。(`apps/server/src/persistence/Sqlite.ts:67-100`, `apps/server/src/orchestration-v2/EventStore.ts:50-73`, `apps/server/src/orchestration-v2/EventSink.ts:859-902`, `apps/server/src/ws.ts:2106-2120`)

运行时数据库路径是状态目录下的 `statev2.sqlite`；`state.sqlite` 是早期版本的数据库。V2 启动时不会直接覆盖旧库，而会用 `VACUUM INTO` 生成紧凑快照并以硬链接发布到 V2 路径，旧库仍作为延迟导入 transcript 的来源。部分旧版 projection 表会随迁移被删除，因此不能把 `state.sqlite` 当作当前库，也不能假设启动时一次性搬完全部历史。(`apps/server/src/config.ts:150-155`, `apps/server/src/persistence/initializeV2Database.ts:29-40`, `apps/server/src/persistence/initializeV2Database.ts:60-105`, `apps/server/src/persistence/Migrations/063_DropUnusedV1Projections.ts:4-14`)

另有不在 SQLite 内的运行状态文件：`serverRuntimeState` 记录 PID、监听地址、版本等，读写采用原子文件写入；它用于发现正在运行的服务，不是领域数据库。(`apps/server/src/serverRuntimeState.ts:12-35`, `apps/server/src/serverRuntimeState.ts:87-103`)

## 2. 关键文件

| 文件路径                                                                                      | 作用                                                                                                                    |
| --------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| `apps/server/src/persistence/Sqlite.ts`                                                       | 建立 SQLite layer、配置 WAL/foreign keys/busy timeout，并在连接初始化阶段运行 schema migrations。                       |
| `apps/server/src/persistence/initializeV2Database.ts`                                         | V2 库不存在时，从旁边的 V1 `state.sqlite` 创建安全快照并发布为 V2 库。                                                  |
| `apps/server/src/persistence/Migrations.ts`                                                   | 有序迁移清单、迁移进度、预览版历史协调、迁移执行与历史校验。                                                            |
| `apps/server/src/persistence/Migrations/`                                                     | 数据库结构与数据修复迁移；`055_OrchestrationV2.ts` 建立 V2 表，`063_DropUnusedV1Projections.ts` 删除不再读取的旧投影。  |
| `apps/server/src/persistence/databaseMigrationHead.ts`                                        | 只读读取已记录 migration head，供启动/预检判断数据库版本。                                                              |
| `apps/server/src/persistence/DatabaseMigrationProgress.ts`                                    | 以 `Ref` 暴露本进程迁移进度。                                                                                           |
| `apps/server/src/persistence/OrchestrationEventStore.ts`                                      | 事件表的追加、解码、分页读取、序列与裁剪边界查询，以及提交后 PubSub。                                                   |
| `apps/server/src/orchestration-v2/EventStore.ts`                                              | 把编排层 EventStore 接口适配到 persistence event store。                                                                |
| `apps/server/src/orchestration-v2/ProjectionStore.ts`                                         | 查询与更新 V2 projection；将 shell、thread、run、turn item 等视图从 SQLite 提供给领域服务。                             |
| `apps/server/src/orchestration-v2/EventSink.ts`                                               | 事务性提交事件、投影、回执和 outbox，并在事务成功后发布事件。                                                           |
| `apps/server/src/persistence/OrchestrationCommandReceipts.ts`                                 | 以 `command_id` 唯一键保存命令结果，支持重试幂等。                                                                      |
| `apps/server/src/orchestration-v2/ProjectionMaintenance.ts`                                   | 按保留窗口裁剪可重放事件、清理已导入旧日志和已删除 thread 的内容。                                                      |
| `apps/server/src/persistence/DatabaseMaintenance.ts`                                          | 停服后执行 compact/VACUUM、WAL checkpoint，并安全检查/移除旧库。                                                        |
| `apps/server/src/persistence/DatabaseStorage.ts`                                              | 定期报告数据库大小并回收 freelist；需要离线修复时写请求文件并重启服务。                                                 |
| `apps/server/src/storageCleanup.ts`                                                           | 清理可回收 worktree、checkpoint、孤儿等文件/工作区资源；它读 projection 并驱动 Git/文件系统操作，不等同数据库 compact。 |
| `apps/server/src/serverRuntimeState.ts`                                                       | 原子读写独立 JSON 运行状态文件。                                                                                        |
| `apps/server/src/persistence/Errors.ts`                                                       | 将 SQL 与 schema decode 错误转为带操作名、有限诊断信息的持久化错误。                                                    |
| `apps/server/src/persistence/AuthSessions.ts`、`AuthPairingLinks.ts`、`AuthConnectDevices.ts` | 鉴权 session、配对链接、可信连接设备 repository。                                                                       |
| `apps/server/src/persistence/ProviderSessionRuntime.ts`                                       | 保存 provider session 与本地 runtime 关联状态。                                                                         |
| `apps/server/src/persistence/IssueTrackerBindings.ts`                                         | 保存项目与 issue tracker 的绑定。                                                                                       |
| `apps/server/src/persistence/PullRequestFilesViewed.ts`、`PullRequestReviewGuides.ts`         | 保存 PR 文件已读状态和 review guide。                                                                                   |
| `apps/server/src/persistence/reconcileV2PreviewMigration.ts`                                  | 在事务中把预览版本的 V2 migration 编号整理到正式编号，拒绝无法识别的历史。                                              |
| `apps/server/src/persistence/testkit/SqliteRouting.ts`                                        | 测试 SQLite 读写路由的 testkit。                                                                                        |

## 3. 关键流程

### 3.1 数据库创建与迁移

服务配置将数据库路径放在 `stateDir/statev2.sqlite`。`Sqlite.layerConfig` 先调用 `initializeV2Database(dbPath)`，再创建 SQLite client；文件库连接设置 `busy_timeout = 5000`、foreign keys、WAL、`synchronous = NORMAL`、checkpoint 与临时存储策略，随后 `makeLayerSetup` 执行 migrations。迁移因此发生在应用取得持久化 layer 的启动路径上，而非后台首次业务读写时。(`apps/server/src/config.ts:150-155`, `apps/server/src/persistence/Sqlite.ts:67-100`, `apps/server/src/persistence/Sqlite.ts:142-153`, `apps/server/src/server.ts:432-432`)

`Migrations.ts` 用 migration id 清单和 `effect_sql_migrations` 账本确定待执行项；每个迁移独立事务，单项失败时已完成迁移仍可保留，重启从账本继续。账本以最高 id 判断后续迁移，名字不匹配不会自动按名字重放，因此代码会检查缺号/分叉历史并警告或拒绝不兼容状态。V2 预览版历史先在单独事务中协调。(`apps/server/src/persistence/Migrations.ts:319-335`, `apps/server/src/persistence/Migrations.ts:344-395`, `apps/server/src/persistence/Migrations.ts:401-420`, `apps/server/src/persistence/reconcileV2PreviewMigration.ts:45-81`)

CLI 也可能打开同一数据库；若存在待迁移项，它必须先取得 server ownership lock，避免在仍运行的服务下面改 schema。服务本身以 `Sqlite.layerConfig` 接入持久化。(`apps/server/src/persistence/Sqlite.ts:53-65`, `apps/server/src/server.ts:432-432`)

### 3.2 事件日志与投影的写入

领域编排由 `Orchestrator` 决策，`EventSinkV2` 负责持久化。接受命令时，sink 在 `sql.withTransaction` 中预留回执、追加事件、应用 projection、写入 outbox、更新最终回执；失败会回滚这组写入。成功离开事务后才通知 outbox worker 和事件订阅者，因此订阅通知代表已提交数据。(`apps/server/src/orchestration-v2/EventSink.ts:821-875`, `apps/server/src/orchestration-v2/EventSink.ts:885-902`)

项目命令走同一边界：追加 project event、应用 `ProjectStore` projection、更新 receipt 后才发布。provider 批量事件也经事务提交，且事务失败时恢复批次内的暂存发布/投影 bookkeeping。projection 读取可使用只读 reader；其 snapshot 查询会在同一只读事务内读取 rows 与 sequence，保证快照自洽。(`apps/server/src/orchestration-v2/EventSink.ts:948-974`, `apps/server/src/orchestration-v2/EventSink.ts:1165-1193`, `apps/server/src/orchestration-v2/ProjectionStore.ts:9906-9929`)

V2 事件写在 `orchestration_events`，行上带 `application_event_version`；读取时按 `OrchestrationV2DomainEventJson` 解码。升级必须让保留中的历史 payload 仍可被当前 decoder 解码，必要时通过数据 migration 改写旧 payload；事件日志有裁剪边界且投影不能从空白日志完整重建。(`apps/server/src/persistence/OrchestrationEventStore.ts:177-182`, `apps/server/src/persistence/OrchestrationEventStore.ts:487-547`, `apps/server/src/orchestration-v2/ProjectionMaintenance.ts:54-56`, `apps/server/src/orchestration-v2/ProjectionMaintenance.ts:133-180`, `apps/server/src/orchestration-v2/ProjectionMaintenance.ts:561-573`)

### 3.3 命令回执与幂等

`orchestration_command_receipts.command_id` 是唯一幂等键。sink 先 `insertIfAbsent`；若已存在则读取并返回原有结果，不重复应用事件或 side effect。接受/拒绝结果与事件事务边界一致，project command 也遵循同一模式。(`apps/server/src/persistence/OrchestrationCommandReceipts.ts:53-90`, `apps/server/src/orchestration-v2/EventSink.ts:812-819`, `apps/server/src/orchestration-v2/EventSink.ts:927-934`, `apps/server/src/orchestration-v2/EventSink.ts:953-969`)

回执不是都按一天裁剪：V2 thread command receipts 保留以支持命令重试；旧 V1 的 `legacy` thread receipts 只在对应 transcript 已导入且边界到达后清掉。事件裁剪也会保留每个 stream 最新 head，以维护 stream version/high water。(`apps/server/src/orchestration-v2/ProjectionMaintenance.ts:537-538`, `apps/server/src/orchestration-v2/ProjectionMaintenance.ts:167-174`, `apps/server/src/orchestration-v2/ProjectionMaintenance.ts:258-288`)

### 3.4 维护与清理

在线维护每六小时运行一次事件 compact；一次 pass 固定读取 event/receipt 上界，裁剪进度用 metadata 记录。普通事件仅在对应投影已覆盖且保留 mark 已过一天后裁剪；boundary 会先写入 `event-log-pruned-through`，让落后客户端先走 snapshot resync，而不是收到不完整 replay。至少保留 1 天不意味着严格删除所有一天前事件：stream head、thread 创建事件、running run 和仍被借用的 prompt anchor 有额外保留条件。(`apps/server/src/persistence/DatabaseStorage.ts:22-24`, `apps/server/src/persistence/DatabaseStorage.ts:140-189`, `apps/server/src/orchestration-v2/ProjectionMaintenance.ts:54-61`, `apps/server/src/orchestration-v2/ProjectionMaintenance.ts:553-573`, `apps/server/src/orchestration-v2/ProjectionMaintenance.ts:156-180`)

删除 thread 的对话内容另有 purge：删除 tombstone 留在 projection，内容表按 50 行批次清理；若活跃 fork 仍展示其历史、有效 outbox 或父级 subagent 仍依赖它，则暂缓 purge。`storageCleanup` 负责 worktree 等外围资源；SQLite compact/VACUUM 是 `DatabaseMaintenance` 的职责。(`apps/server/src/orchestration-v2/ProjectionMaintenance.ts:65-81`, `apps/server/src/orchestration-v2/ProjectionMaintenance.ts:291-348`, `apps/server/src/orchestration-v2/ProjectionMaintenance.ts:396-463`, `apps/server/src/storageCleanup.ts:49-68`)

普通维护中的 `incremental_vacuum` 有页数上限并让出调度；全量 compact 需要服务停库，检查 exclusive lock 后执行事件清理、`VACUUM`、search rebuild 和 WAL truncate。用户请求 reclaim 时先落 `reclaim-requested` 文件，server 退出后才执行离线修复。(`apps/server/src/persistence/DatabaseStorage.ts:22-24`, `apps/server/src/persistence/DatabaseStorage.ts:120-137`, `apps/server/src/persistence/DatabaseStorage.ts:199-235`, `apps/server/src/persistence/DatabaseMaintenance.ts:235-263`, `apps/server/src/persistence/DatabaseMaintenance.ts:329-363`)

SQLite 仍是单写者模型。文件库 client 可用独立 writer worker 执行写入与 WAL checkpoint，读请求经 reader pool 分流；事务持有 writer lock，写入不会被并行化成多个 SQLite writer。server 设置 5 秒 `busy_timeout`，CLI 与 server 并发打开时等待锁，而不是立即以 `SQLITE_BUSY` 失败；数据库维护则改为 exclusive lock 并要求服务关闭。(`packages/shared/src/nodeSqliteClient.ts:35-48`, `packages/shared/src/nodeSqliteClient.ts:930-968`, `packages/shared/src/nodeSqliteClient.ts:1082-1110`, `apps/server/src/persistence/Sqlite.ts:67-73`, `apps/server/src/persistence/DatabaseMaintenance.ts:152-170`)

### 3.5 从 v1 到 v2 的迁移

若目标 `statev2.sqlite` 不存在且同目录有 `state.sqlite`，启动用 worker thread 对只读旧库执行 `VACUUM INTO` 快照，随后通过硬链接发布完整副本，避免覆盖并发创建的目标库；中断会等待 worker 退出再清临时目录。(`apps/server/src/persistence/initializeV2Database.ts:29-40`, `apps/server/src/persistence/initializeV2Database.ts:60-105`)

旧数据库复制过来的 V1 表不会都立即转成 V2。`LegacyV1ThreadImporter` 从 `projection_thread_messages` 读取旧 transcript，按批生成 V2 events，经 `EventSink` 写入；只有记录 `transcript_imported_at` 后，维护过程才删除已导入线程的 V1 events/legacy receipts。尚未导入的 V1 历史必须留下，否则 transcript source 会丢。另一方面，migration 063 删除仅 V1 使用且 V2 不读取的部分 projection 表；升级回滚所需的旧数据库副本由更新 launcher 单独保存，而不是在 V2 库内保留所有旧 projection。(`apps/server/src/orchestration-v2/legacy/LegacyV1ThreadImporter.ts:345-370`, `apps/server/src/orchestration-v2/legacy/LegacyV1ThreadImporter.ts:620-649`, `apps/server/src/orchestration-v2/legacy/LegacyV1ThreadImporter.ts:744-752`, `apps/server/src/orchestration-v2/ProjectionMaintenance.ts:222-288`, `apps/server/src/persistence/Migrations/063_DropUnusedV1Projections.ts:4-14`, `apps/server/src/serviceLauncher.ts:592-620`, `apps/server/src/serviceLauncher.ts:628-690`)

## 4. 对外接口

直接依赖 persistence repository 的主要领域服务包括：`EnvironmentAuth` 使用 `AuthSessions`、`AuthPairingLinks`、`AuthConnectDevices`；provider session 扫描/导入使用 `ProviderSessionRuntime`；PR 服务使用 `PullRequestFilesViewed` 与 `PullRequestReviewGuides`；Issue Tracker 连接使用 `IssueTrackerBindings`。repository 统一注入 `SqlClient`，上层服务承担业务错误与授权语义。(`apps/server/src/auth/EnvironmentAuth.ts:58-58`, `apps/server/src/project/AgentSessionImporter.ts:40-40`, `apps/server/src/project/AgentSessionScanner.ts:981-981`, `apps/server/src/pullRequest/PullRequestService.ts:792-792`, `apps/server/src/pullRequest/PullRequestReviewGuideService.ts:67-67`, `apps/server/src/persistence/Errors.ts:108-119`)

WS 层中会读写数据库的能力主要通过领域服务/编排服务间接触达持久化：

- 编排命令 `dispatchCommand` 经 intake/command executor 到 `EventSinkV2`；thread projection、shell snapshot 与订阅从 `ThreadManagementService`、`ProjectStore`、event stream 读取已持久化状态。(`apps/server/src/ws.ts:2106-2120`, `apps/server/src/ws.ts:1190-1204`, `apps/server/src/ws.ts:2270-2278`, `apps/server/src/ws.ts:2441-2448`)
- 鉴权访问快照组合 pairing links、client sessions 和 connect devices；这类读取/撤销经 `EnvironmentAuth`。(`apps/server/src/ws.ts:1892-1902`, `apps/server/src/ws.ts:2466-2467`)
- Issue tracker binding、PR files viewed/review guide 会经 `IssueTrackerConnections`、`PullRequestService`、`PullRequestReviewGuideService` 读取或写入。(`apps/server/src/ws.ts:2103-2105`, `apps/server/src/ws.ts:3089-3102`)
- 数据库空间状态订阅和 reclaim 请求分别读取维护状态、请求离线 compact；storage cleanup RPC 调用 cleanup 服务。(`apps/server/src/ws.ts:2890-2893`)

`ws.ts` 也有少量订阅/启动拼装代码直接取得 `SqlClient` 与 event store，例如 shell snapshot 协调；这不代表领域逻辑整体放在 WS handler。(`apps/server/src/ws.ts:1190-1204`, `apps/server/src/ws.ts:1493-1507`)

## 5. 约束与陷阱

- `state.sqlite` 是旧库，`statev2.sqlite` 是当前运行库；初始化只在 V2 文件不存在时复制快照。新数据不会因为旧库仍存在就自动双写回旧库。(`apps/server/src/config.ts:150-155`, `apps/server/src/persistence/initializeV2Database.ts:67-71`)
- V2 的 projection 是重建后的查询模型，不是可从当前 event log 完整回放的缓存；裁剪后游标过旧必须 snapshot resync。(`apps/server/src/orchestration-v2/ProjectionMaintenance.ts:54-56`, `apps/server/src/persistence/OrchestrationEventStore.ts:101-102`)
- 事件保留不是简单 TTL：一天是裁剪门槛，且还受投影 high-water、stream head、特殊事件和 payload 引用关系约束；V1 日志则按 transcript 导入完成与否决定能否删除。(`apps/server/src/orchestration-v2/ProjectionMaintenance.ts:133-180`, `apps/server/src/orchestration-v2/ProjectionMaintenance.ts:222-288`, `apps/server/src/orchestration-v2/ProjectionMaintenance.ts:561-583`)
- 保留的历史事件会经过当前 schema decoder；新版本若移除/收紧字段或改变事件结构，必须保留兼容解码能力或用迁移重写保留数据。否则数据库能打开但 replay 会在解码时报错。(`apps/server/src/persistence/OrchestrationEventStore.ts:177-182`, `apps/server/src/persistence/OrchestrationEventStore.ts:219-237`)
- 不能把 SQLite 写入并发理解成多 writer。应用内通过 writer semaphore/worker 串行化，跨进程靠 SQLite lock 与 `busy_timeout`；长事务会挡住其他写入。定期裁剪和 purge 因此分批执行并让出。(`packages/shared/src/nodeSqliteClient.ts:48-55`, `packages/shared/src/nodeSqliteClient.ts:1053-1076`, `apps/server/src/orchestration-v2/ProjectionMaintenance.ts:182-215`, `apps/server/src/orchestration-v2/ProjectionMaintenance.ts:403-414`)
- Schema migration 在启动获取持久化 layer 时同步发生；不应在已有运行 server 的 CLI 进程中绕过 ownership lock 改 schema。更新 launcher 在试运行新 runtime 前备份 SQLite，并在失败时恢复数据库文件；这条回滚边界独立于 V1 transcript 导入。(`apps/server/src/persistence/Sqlite.ts:53-65`, `apps/server/src/persistence/Sqlite.ts:142-153`, `apps/server/src/serviceLauncher.ts:592-620`, `apps/server/src/serviceLauncher.ts:628-690`)
- `serverRuntimeState`、`compacted-at-v2`、`reclaim-requested` 等状态文件不等于 SQLite 表；分析持久化或恢复时需分别检查。(`apps/server/src/serverRuntimeState.ts:87-103`, `apps/server/src/persistence/DatabaseStorage.ts:140-155`, `apps/server/src/persistence/DatabaseMaintenance.ts:323-363`)

## 6. 与其他线的关系

<!-- related -->

> 相关线：[01 服务器生命周期](./01-server-lifecycle.md) · [04 编排内核](./04-orchestration-core.md) · [05 线程与运行](./05-thread-run.md) · [06 Provider](./06-provider.md) · [10 认证授权](./10-auth.md) · [14 调度与工作流](./14-scheduling-workflows.md)

- 与 orchestration 线：`Orchestrator` 负责纯决策；`EventSink` 负责原子提交；`EffectWorker` 在提交后执行 outbox side effects。不能把 provider/Git/文件系统 I/O 放进数据库事务。(`apps/server/src/orchestration-v2/Orchestrator.ts:1-1`, `apps/server/src/orchestration-v2/EventSink.ts:859-902`, `apps/server/src/orchestration-v2/EffectWorker.ts:1-1`)
- 与 provider 线：provider runtime id 与恢复数据通过 `ProviderSessionRuntime` 和 V2 projection 关联；provider transcript 的历史导入由 `AgentSessionImporter` 变成 V2 事件。(`apps/server/src/persistence/ProviderSessionRuntime.ts`, `apps/server/src/project/AgentSessionImporter.ts:32-40`)
- 与 auth 线：session、pairing link、可信设备数据在 SQLite repository 中，由 `EnvironmentAuth` 封装并提供 WS/MCP 等调用方。(`apps/server/src/auth/EnvironmentAuth.ts:58-58`, `apps/server/src/persistence/AuthSessions.ts:111-149`, `apps/server/src/persistence/AuthPairingLinks.ts:138-171`)
- 与更新/启动线：server launcher 选定当前 runtime 与数据库路径；新 runtime 启动时完成迁移，更新失败时由 launcher 的 SQLite 快照边界恢复旧版本数据。(`apps/server/src/serviceLauncher.ts:1140-1140`, `apps/server/src/persistence/Sqlite.ts:142-153`, `docs/internals/07_server-updates.md`)
- 与 storage cleanup 线：`storageCleanup` 以 projection 状态决定何时清 worktree 等宿主文件；`ProjectionMaintenance` 与 `DatabaseMaintenance` 管理 SQLite 历史和页回收，两者相互参考但删除对象不同。(`apps/server/src/storageCleanup.ts:49-68`, `apps/server/src/orchestration-v2/ProjectionMaintenance.ts:26-46`, `apps/server/src/persistence/DatabaseMaintenance.ts:94-134`)
