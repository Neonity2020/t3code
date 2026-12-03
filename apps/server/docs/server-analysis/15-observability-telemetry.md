# 15. 可观测性与遥测线

> 这条线把本机诊断、运行性能、产品分析、provider 用量与外部 OTLP 输出分层采集，并通过有界缓冲和契约将数据送到本地文件、客户端或配置的接收端。

## 1. 这条线负责什么

这里的“遥测”不是一个统一数据集：`observability/` 负责 span、指标、OTLP 与服务器运行诊断；`telemetry/` 负责可关闭、有身份边界的产品分析；`resourceTelemetry/` 采集宿主机和进程资源并供客户端诊断；`usage/` 读取 provider 本地记录并汇总用量；`milestones/` 发布工作流状态变化；provider NDJSON 则是本地排障日志。它们有不同的保留方式、消费者和隐私边界。

服务器可观测性由 `Observability.layer` 与 `ServerLogger.layer` 组成，trace 默认落本地文件，配置了 endpoint 后另行导出 OTLP traces/metrics/logs（`apps/server/src/observability/Observability.ts:24`、`apps/server/src/serverLogger.ts:54`）。产品分析事件由服务端缓冲并发送到 ingest，不由浏览器 SDK 直接发送（`apps/server/src/telemetry/AnalyticsService.ts:1`）。资源采样、provider 用量汇总和里程碑都不等同于产品分析事件。

## 2. 关键文件

| 文件路径                                                        | 作用                                                                         |
| --------------------------------------------------------------- | ---------------------------------------------------------------------------- |
| `apps/server/src/observability/RpcInstrumentation.ts`           | 为 WS RPC 统一记录请求计数、耗时并建立方法级 span。                          |
| `apps/server/src/observability/Observability.ts`                | 组装本地 trace sink、OTLP tracer/metrics、浏览器 trace 收集及序列化。        |
| `apps/server/src/observability/Metrics.ts`                      | 定义 RPC、运行、主机、事件循环及 OTLP 导出失败等指标。                       |
| `apps/server/src/observability/EventLoopMonitor.ts`             | 采样事件循环延迟、利用率、CPU/内存，记录明显阻塞并提供最近阻塞信息。         |
| `apps/server/src/observability/Attributes.ts`                   | 规范化指标标签，限制模型/provider 等标签的高基数。                           |
| `apps/server/src/observability/OtlpEndpointCheck.ts`            | 验证配置的 OTLP 接收端可达性。                                               |
| `apps/server/src/observability/OtlpExportFailures.ts`           | 将各 signal exporter 的失败计数送入统一指标。                                |
| `apps/server/src/observability/DefectReporter.ts`               | 报告服务缺陷；需结合代码中的脱敏边界阅读。                                   |
| `apps/server/src/observability/BrowserTraceCollector.ts`        | 接收并转发浏览器产生的 trace。                                               |
| `apps/server/src/resourceTelemetry/ResourceTelemetry.ts`        | 合并 native sidecar 与 desktop 主进程快照，管理订阅、历史及重试。            |
| `apps/server/src/resourceTelemetry/NativeTelemetryClient.ts`    | 管理 native resource monitor 子进程通信和健康状态。                          |
| `apps/server/src/resourceTelemetry/DesktopTelemetryReceiver.ts` | 接收 Electron 主进程上报的资源、电源等快照。                                 |
| `apps/server/src/resourceTelemetry/HostResources.ts`            | 读取宿主压力与资源摘要。                                                     |
| `apps/server/src/resourceTelemetry/ResourceAttribution.ts`      | 累积组件/操作级逻辑写入数、字节数和耗时归因。                                |
| `apps/server/src/telemetry/AnalyticsService.ts`                 | 管理产品分析的身份、退出策略、事件缓冲、重试与发送。                         |
| `apps/server/src/telemetry/Identify.ts`                         | 解析安装和 owner 身份；身份基于 T3 install，不来自 provider 登录。           |
| `apps/server/src/telemetry/FeatureUsage.ts`                     | 从命令类型映射低维度功能使用事件。                                           |
| `apps/server/src/telemetry/ProviderUsageAnalytics.ts`           | 从 provider turn/run 汇总 token、模型与来源维度的分析事件。                  |
| `apps/server/src/usage/UsageService.ts`                         | 扫描 provider 本地 usage 来源并提供汇总、刷新、缓存及限额相关数据。          |
| `apps/server/src/usage/usageAggregation.ts`                     | 合并 usage 桶、来源状态和 token/cost 汇总。                                  |
| `apps/server/src/orchestration-v2/UsageLimitRecoveryWorker.ts`  | 扫描并恢复到期的 usage-limit 线程。                                          |
| `apps/server/src/orchestration-v2/RunMetrics.ts`                | 对终态 run 去重并记录运行数、排队等待及运行耗时指标。                        |
| `apps/server/src/milestones/OrchestrationMilestones.ts`         | 将编排事件派生为 thread、guest、PR 与 workflow milestones。                  |
| `apps/server/src/milestones/MilestoneHub.ts`                    | 有界缓存、游标读取和实时跟随 milestone。                                     |
| `apps/server/src/milestones/MilestoneEvents.ts`                 | 将 milestone 暴露为 MCP events。                                             |
| `apps/server/src/diagnostics/ProcessDiagnostics.ts`             | 组合资源遥测，读取进程诊断并经校验后发信号。                                 |
| `apps/server/src/diagnostics/TraceDiagnostics.ts`               | 读取本地 trace 诊断信息。                                                    |
| `apps/server/src/serverLogger.ts`                               | 配置 console 与 OTLP logger，并脱敏 cause 中的凭据。                         |
| `apps/server/src/provider/EventNdjsonLogger.ts`                 | 将 provider/native/canonical/orchestration 事件异步、有界、轮转写入 NDJSON。 |
| `packages/contracts/src/resourceTelemetry.ts`                   | 定义资源快照、进程条目、压力、健康和历史 wire schema。                       |
| `packages/contracts/src/usage.ts`                               | 定义 usage 来源、桶、token 与费用汇总 schema。                               |
| `packages/contracts/src/rpc.ts`                                 | 定义诊断、资源遥测、usage 和 OTLP 检查等 WS RPC 名称与输入输出。             |

## 3. 关键流程

### span 与 RPC 插桩

所有 server WS RPC 组通过 `WsRpcGroup.middleware(RpcInstrumentation)` 安装统一 middleware（`apps/server/src/ws.ts:758`）。middleware 以 `ws.rpc.<完整方法名>` 创建 root span，通过 link 关联长寿命的 socket span，避免把整条连接下所有调用压进同一 trace；span 带 `rpc.transport`、`rpc.system`、`rpc.method` 和受控的 `rpc.aggregate` 属性（`apps/server/src/observability/RpcInstrumentation.ts:295`）。同时所有 RPC 都记录请求总量和耗时，少数会读取大型诊断数据或操作进程的方法关闭 tracing，但仍计入 metrics（`apps/server/src/observability/RpcInstrumentation.ts:278`）。

服务操作用 `Effect.fn("Service.operation")` 命名 span；热路径或已被外层 span 覆盖的循环/逐事件处理用 `Effect.fnUntraced` 控制开销（`apps/server/src/orchestration-v2/RunMetrics.ts:43`）。middleware 按 RPC 方法名建 span，不应在 handler 重复加同一请求 span；有 thread 等上下文时仅 annotate 当前 span（`docs/internals/02_effect-services.md`）。`withMetrics` 包装每次 RPC，结果标签按方法聚合而非输入负载（`apps/server/src/observability/RpcInstrumentation.ts:301`）。

### 事件循环与资源归因

Node sampler 使用 `monitorEventLoopDelay`、`eventLoopUtilization`、`process.resourceUsage()` 与 `process.memoryUsage()` 计算采样窗数据（`apps/server/src/observability/EventLoopMonitor.ts:63`）。每 30 秒采样；最大延迟扣除 1 秒直方图分辨率，超过 2 秒且 active time 足以排除休眠/idle poll 才判定 stall；5 秒及以上保留为最近可见 stall，最多 5 分钟（`apps/server/src/observability/EventLoopMonitor.ts:21`、`apps/server/src/observability/EventLoopMonitor.ts:110`）。每次 stall 会打 warning span，并写入轮转的 `event-loop-stalls.ndjson`；启动后的首个采样被跳过，以免迁移/bootstrap 被误报（`apps/server/src/observability/EventLoopMonitor.ts:177`、`apps/server/src/observability/EventLoopMonitor.ts:230`）。

资源遥测由 `ResourceTelemetry` 合并 native 与 desktop 两种来源，维护最新快照、变化流和历史读取（`apps/server/src/resourceTelemetry/ResourceTelemetry.ts:142`）。资源归因不是进程级 profiler：它累计明确埋点组件的逻辑写入统计，例如 trace sink flush 和 provider 日志 append（`apps/server/src/observability/Observability.ts:39`、`apps/server/src/provider/EventNdjsonLogger.ts:756`）。

### 用量与限额

`UsageService` 汇总 provider usage 文件/转录来源，并以来源指纹区分不同主机、home 与实际数据目录（`apps/server/src/usage/UsageService.ts:33`、`packages/contracts/src/usage.ts:70`）。usage summary 是本机可见 provider 消耗估算/报告，不代表 T3 计费，也不必然包含所有 provider 请求。WS `server.getUsageSummary` 提供汇总读取，刷新 rates 是单独 RPC（`apps/server/src/ws.ts:3015`、`packages/contracts/src/rpc.ts:1274`）。

`UsageLimitRecoveryWorker` 由 runtime layer 注册为 scheduler 任务；它监听影响资格的编排事件和设置变化，使用投影索引候选，而非每次扫完整线程历史（`apps/server/src/orchestration-v2/runtimeLayer.ts:458`、`apps/server/src/orchestration-v2/UsageLimitRecoveryWorker.ts:103`）。仅处理未归档、未 settle、无 pending runtime request 的 usage-limit 失败线程；先检查 reset 时间确实晚于失败时间，过期太久不 arm。满足设置时先幂等写入 recovery metadata，到 reset 时间后且未 snooze 才 dispatch“Continue where you left off.”；单线程 dispatch 失败记 warning，后续 sweep 重试（`apps/server/src/orchestration-v2/UsageLimitRecoveryWorker.ts:36`、`apps/server/src/orchestration-v2/UsageLimitRecoveryWorker.ts:141`）。

### 里程碑与性能指标

`RunMetrics` 在 EventSink 提交前准备终态 run outcome、提交发布时再更新指标；以有界 4096 run 集合去重，避免回滚事务留下已计数状态，也避免发布 lane 内 I/O（`apps/server/src/orchestration-v2/RunMetrics.ts:15`、`apps/server/src/orchestration-v2/RunMetrics.ts:43`）。指标包含 run outcome、queue wait 和 duration，并将模型标签归一化（`apps/server/src/orchestration-v2/RunMetrics.ts:70`）。

Milestone 与 provider turn 结束不是同一个事实：milestone 是稳定的业务状态变化，由 `OrchestrationMilestones` 派生并进入有界 `MilestoneHub`；它供外部 MCP poll/stream/webhook 消费（`apps/server/src/milestones/OrchestrationMilestones.ts:40`、`apps/server/src/milestones/MilestoneEvents.ts:69`）。checkpoint/diff 结算也不是单由 milestone 代表；其细节归属编排/checkpoint 流程，此处不将其解释为 provider token 或 run 指标。性能回归通过 trace、RPC/系统指标和事件循环 stall 找定位证据；基准捕获（`report:server`、`report:client`、`mobile:metrics`）属于仓库外层脚本，不是 server 在线遥测自动判定门禁（`docs/internals/16_performance-regressions.md`）。

### 日志落盘

server trace sink 按批次异步写本地文件，可轮转；OTLP trace 是可选的第二出口（`apps/server/src/observability/Observability.ts:35`）。server log 默认 console pretty；启用 OTLP logs 时使用 OTLP logger，并避免额外 `tracerLogger` 重复导出 span 内日志（`apps/server/src/serverLogger.ts:57`）。`EventNdjsonLogger` 对高频 delta 类型过滤/抑制，记录设有最大字符数、字段数、深度、缓冲字节和条目等上限，并采用异步轮转 sink；这些 provider 事件日志是本机排障数据，可能包含敏感事件载荷，应按本地日志而非匿名分析理解（`apps/server/src/provider/EventNdjsonLogger.ts:29`、`apps/server/src/provider/EventNdjsonLogger.ts:752`）。

## 4. 对外接口

- **WS 方法：** 名称及 schema 定义于 `packages/contracts/src/rpc.ts:650`、`packages/contracts/src/rpc.ts:1217`、`packages/contracts/src/rpc.ts:2577`；server 绑定 handler 在 `apps/server/src/ws.ts:3004` 与 `apps/server/src/ws.ts:3949`。涵盖 trace/process diagnostics、host resources、resource telemetry history/retry/subscribe、OTLP endpoint check、usage summary 与 client activity。具体权限由 RPC 授权 middleware 决定，单看此处无法确认每个方法的 scope。
- **HTTP 路由：** 浏览器 OTLP trace 代理是 `/api/observability/v1/traces`，定义和处理在 `apps/server/src/http.ts:74`、`apps/server/src/http.ts:441`；该路径在 request span instrumentation 中排除，避免对遥测上报本身继续采集 trace（`apps/server/src/http.ts:493`）。没有发现 server 向外提供通用 OTLP ingest receiver；该代理是浏览器到配置 exporter 的转发路径。
- **OTLP 端点：** traces/metrics 在 `apps/server/src/observability/Observability.ts:59`、`apps/server/src/observability/Observability.ts:91` 构造 exporter；logs 在 `apps/server/src/serverLogger.ts:57`。endpoint 配置来源由 `apps/server/src/cli/config.ts:114` 及 settings/bootstrap 合并逻辑解析。`server.checkOtlpEndpoint` 的 RPC schema/handler 分别位于 `packages/contracts/src/rpc.ts:1256` 与 `apps/server/src/ws.ts:3018`。
- **contracts 类型：** 资源、进程、pressure 与历史类型在 `packages/contracts/src/resourceTelemetry.ts:1`；usage schema 在 `packages/contracts/src/usage.ts:1`；milestone schema 在 `packages/contracts/src/milestones.ts:1`。这些经 `packages/contracts/src/index.ts:71`、`packages/contracts/src/index.ts:74` 导出。
- **MCP milestones：** event 类型与 poll/stream 定义在 `apps/server/src/milestones/MilestoneEvents.ts:69`，由 MCP server 挂接（`apps/server/src/mcp/McpHttpServer.ts:41`）。

## 5. 约束与陷阱

- span 名称和标签是可查询接口：RPC span 用 `ws.rpc.<method>`，聚合名有稳定映射；增加高基数属性或把原始入参放 span 会增大 collector 开销并破坏 dashboard（`apps/server/src/observability/RpcInstrumentation.ts:8`）。
- `Effect.fn` 默认创建可见 span；逐 delta、每条事件等热路径需复用外层 span或采用 `Effect.fnUntraced`，避免每个 chunk 生成 span（`docs/internals/02_effect-services.md:51`）。
- 产品分析和本地诊断日志有不同数据边界。分析身份不可从 provider 登录文件推导；只用 T3 install id/允许的 owner 观察关系（`docs/internals/08_product-analytics.md`）。原始 prompt、provider 凭据、命令输出等不应进入 analytics、span 属性或普通结构化日志；provider NDJSON 是另一种受限保留的本地诊断数据，不可据此推断 payload 全部已脱敏（`apps/server/src/provider/EventNdjsonLogger.ts:752`）。
- `AnalyticsService` 会受 DNT、CI 默认值、managed policy 和桌面 shell consent 状态约束；有界缓冲与重试不是“必定送达”的保证（`apps/server/src/telemetry/AnalyticsService.ts:152`、`apps/server/src/telemetry/AnalyticsService.ts:211`）。
- stall 采样有 1 秒分辨率修正及边界漏检可能；机器休眠时 libuv 时钟会走，因此还要求 active time 与延迟相符（`apps/server/src/observability/EventLoopMonitor.ts:21`、`apps/server/src/observability/EventLoopMonitor.ts:63`）。
- event-loop stall 能说明服务器线程曾被阻塞，但单凭指标不能指出具体函数；需关联 stall span、本地 trace 和日志时间。高频 provider output delta 会被过滤，故 NDJSON 不能视为完整逐事件审计流（`apps/server/src/provider/EventNdjsonLogger.ts:29`）。
- UsageLimitRecoveryWorker 的到期恢复由开关、snooze、归档/settled、runtime request 和 resetAt 共同约束；“限额恢复”不是绕过 provider 限额，而是 reset 后的自动续跑（`apps/server/src/orchestration-v2/UsageLimitRecoveryWorker.ts:36`）。
- 性能回归捕获分为在线信号和可重复负载基准：在线 trace/metrics 有采样与配置开销；基准必须使用一致 workload、重复样本和噪声 floor，不能把单次时间差当回归结论（`docs/internals/16_performance-regressions.md`）。

## 6. 与其他线的关系

<!-- related -->

> 相关线：[01 服务器生命周期](./01-server-lifecycle.md) · [04 编排内核](./04-orchestration-core.md) · [05 线程与运行](./05-thread-run.md) · [12 CLI](./12-cli.md) · [14 调度与工作流](./14-scheduling-workflows.md) · [18 辅助能力](./18-capabilities.md)

- **编排与 provider：** EventSink 提交 run 终态时生成 `RunMetrics`；provider adapter 提供 turn usage 与事件流，分别进入分析事件或本地 NDJSON，语义和留存不同（`apps/server/src/orchestration-v2/EventSink.ts:34`、`apps/server/src/telemetry/ProviderUsageAnalytics.ts:2`）。
- **配置与设置：** OTLP URL、协议、headers、export interval 汇入 `ServerConfig`；设置界面/桌面 bootstrap 只是来源之一，最终 endpoint 解析在 CLI/config 边界（`apps/server/src/cli/config.ts:477`）。
- **桌面/native：** Electron 主进程与 native monitor 是资源采集端，server 是合并者与订阅服务；desktop IPC 适配不能与普通 WS 资源查询混为一层（`apps/server/src/resourceTelemetry/ResourceTelemetry.ts:142`）。
- **MCP 与自动化：** milestones 通过 MCP events 让外部 agent/客户端跟踪状态；usage limit recovery 则是 server scheduler 内的后台工作，与 MCP event 消费互不替代（`apps/server/src/milestones/MilestoneEvents.ts:69`、`apps/server/src/orchestration-v2/UsageLimitRecoveryWorker.ts:141`）。
- **存储清理与性能：** provider event logs、trace 和 stall 文件均有轮转/保留约束；存储清理也引用 provider log 路径与恢复 worker 的 overdue 窗口，调整保留参数时需检查清理逻辑（`apps/server/src/storageCleanup.ts:54`）。
