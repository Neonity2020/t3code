# 17. 项目与终端线

> 一句话定位：把"磁盘上的目录"变成"用户看得见的项目"（含从其他 agent 导入历史会话），并给每个线程提供一条真实可交互的 PTY 终端。

## 1. 这条线负责什么

- **项目（Project）**：一个挂在某个目录上的工作区记录。增删改查、按仓库身份识别、克隆状态跟踪、图标/仓库身份补全、setup 脚本执行。
- **受管项目目录**：`ManagedProjectFolders` 决定"新建项目"落在哪（用户命名目录 vs 托管的 scratch 目录），并把 scratch 线程晋升为正式项目。
- **历史会话导入**：扫描本机其他 agent（Claude Code、Codex…）留下的会话文件，解析成 transcript，导入成 T3 Code 的线程。
- **终端**：基于 `node-pty` 的真实 shell 会话，带输出流控、历史窗口、cwd 恢复、生命周期管理。

## 2. 关键文件

| 文件路径                                                                                           | 作用                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| -------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `apps/server/src/project/ProjectService.ts`                                                        | 项目服务（:147）。方法：`create`、`bootstrap`、`update`、`delete`、`getById`、`getByWorkspaceRoot`、`workspaceScanDirectory`、`snapshot`、`listPage`、`getShell`、`listShells`。错误按语义拆开：`ProjectNotFoundError`（:78）、`ProjectConflictError`（:87）、`ProjectNotEmptyError`（:100）、`ProjectInvalidError`（:110）、`ProjectOperationError`（:119）。`FOLDER_SYNC_INTERVAL_MS = 30_000`（:194）是目录同步周期。                                         |
| `apps/server/src/project/ProjectMutation.ts`                                                       | 项目字段变更的纯逻辑（校验、改名、副本等）。                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `apps/server/src/project/ManagedProjectFolders.ts`                                                 | 托管目录服务（:112）。`scratchFolderRoot`（:71）、`NamedProjectFolderError`（:84）、`NamedProjectCreateError`（:98）、`ScratchUnavailableError`（:31）/ `ScratchFolderError`（:46）/ `ScratchProjectError`（:58）。                                                                                                                                                                                                                                              |
| `apps/server/src/project/ScratchThreadPromotion.ts`                                                | 把 scratch 线程晋升为正式项目（setup script 跑完、用户确认之后）。                                                                                                                                                                                                                                                                                                                                                                                               |
| `apps/server/src/project/AgentSessionScanner.ts`                                                   | 扫描本机其他 agent 的会话文件（服务 :246，`make` :972，`layer` :2499）。`parseAgentSessionTranscript`（:560）解析 transcript，`decodeImportedTranscriptPayload`（:185）用可选解码容忍损坏文件。                                                                                                                                                                                                                                                                  |
| `apps/server/src/project/AgentSessionImporter.ts`                                                  | 把扫描到的候选导入成线程（服务 :594）。`isNativeHistoryPending`（:96）判断是否还有原生历史待处理。                                                                                                                                                                                                                                                                                                                                                               |
| `apps/server/src/project/AgentSessionJson.ts`                                                      | transcript JSON 的读取器与上限控制：`createTranscriptJsonSelector`（:10）、`TranscriptJsonLimitError`（:44）、`createTranscriptJsonReader`（:49）。                                                                                                                                                                                                                                                                                                              |
| `apps/server/src/project/ProjectEnrichmentService.ts`                                              | 后台补全项目元信息（仓库身份、favicon）。内部按职责分两条**工作通道**（work lane）：`repositoryIdentityLane` 与 `faviconLane`（:159-160），各自有队列与去重（`reservePending`/`removePending`，:166-174）。                                                                                                                                                                                                                                                      |
| `apps/server/src/project/RepositoryIdentityResolver.ts`                                            | 仓库身份解析（服务 :34），用于把不同路径的同一仓库认出来。                                                                                                                                                                                                                                                                                                                                                                                                       |
| `apps/server/src/project/ProjectFaviconResolver.ts`                                                | 项目图标解析。                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `apps/server/src/project/ProjectCloneTracker.ts`                                                   | 克隆进度跟踪（服务 :37）；`rejectCommandsDuringClone`（:489）——**克隆期间拒绝其他命令**。                                                                                                                                                                                                                                                                                                                                                                        |
| `apps/server/src/project/ProjectSetupScriptRunner.ts`                                              | 跑项目自带的 setup 脚本；错误含 `ProjectSetupScriptUnsupportedShellError`（:111）与 `ProjectSetupScriptProjectNotFoundError`（:97）。                                                                                                                                                                                                                                                                                                                            |
| `apps/server/src/project/T3ProjectFileLoader.ts`                                                   | 读取项目里的 T3 项目定义文件。                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `apps/server/src/project/worktreeContainer.ts`                                                     | 识别"容器仓库"（worktree 容器）；`parseGitfileTarget`（:9）解析 `.git` 文件里的目标路径。                                                                                                                                                                                                                                                                                                                                                                        |
| `apps/server/src/project/WorktreeSetupTracker.ts`、`gitCloneProgress.ts`、`threadWorkspaceRoot.ts` | worktree 初始化跟踪、克隆进度、线程工作区根目录解析。                                                                                                                                                                                                                                                                                                                                                                                                            |
| `apps/server/src/terminal/Manager.ts`                                                              | 终端管理器（服务 `TerminalManager`，:192）。方法：`open`、`getShell`、`attachStream`、`attachOutputStream`、`observeStream`、`resyncStream`、`write`、`resize`、`clear`、`close`、`closeOnSettle`、`closeIdle`、`hasActiveSubprocess`、`subscribe`、`listMetadata`、`subscribeMetadata`。另有 `TerminalCwdRecovery`（:188）、`BoundedTerminalHistory`（:1034）、`sanitizeTerminalHistoryChunk`（:1524）、`resolveProviderInstanceTerminalEnvironment`（:1840）。 |
| `apps/server/src/terminal/NodePtyAdapter.ts`                                                       | `node-pty` 的端口实现（`PtyAdapter` 服务），`NodePtyModuleLoaderRef`（:44）让测试可以替换原生模块加载——`node-pty` 是原生模块，不能在 Electron 主进程启动路径上直接 import（见架构文档的"Desktop process isolation"）。                                                                                                                                                                                                                                           |
| `apps/server/src/terminal/OutputProtocol.ts`                                                       | 终端输出的流控协议：`MAX_PENDING_CHUNKS = 8`、`MAX_PENDING_BYTES = 64 * 1024`、`EVENT_OVERHEAD = 128`（:16-19），`withOutputWindow`（:73）、`terminalOutputStream`（:155）。`BYTE_WINDOWED_STREAMS`（:25）与 `COUNT_WINDOWED_STREAMS`（:30）区分"按字节计"和"按条数计"的流。                                                                                                                                                                                     |

## 3. 关键流程

### 3.1 项目生命周期

1. **创建 / bootstrap**：`ProjectService.create`（:147 的接口）与 `bootstrap` 返回 `{ project, created }`，让调用方不必先查再建。
2. **目录同步**：项目状态由磁盘与事件共同决定；`FOLDER_SYNC_INTERVAL_MS = 30_000`（:194）说明存在周期性的目录对账。
3. **删除**：`delete` 走 `ProjectNotEmptyError`（:100）这类语义化拒绝——有内容时不静默删除。
4. **克隆中**：`ProjectCloneTracker.rejectCommandsDuringClone`（:489）把并发命令挡掉，避免在半个仓库上操作。
5. **元信息补全**：`ProjectEnrichmentService` 把补全工作放进两条独立通道（`repositoryIdentityLane` / `faviconLane`），每条通道有独立的队列与"进行中"去重表；`requestLane`（:252）先 `reservePending` 再入队，失败时 `removePending` 回滚。两条通道互不阻塞——一个慢的 favicon 解析不会拖住仓库身份解析。

### 3.2 受管目录与 scratch 晋升

`ManagedProjectFolders`（:112）区分两类项目：用户**命名**目录（`NamedProjectFolderError` :84 / `NamedProjectCreateError` :98）与**托管**的 scratch 目录（`scratchFolderRoot` :71，`ScratchUnavailableError` :31 / `ScratchFolderError` :46 / `ScratchProjectError` :58）。scratch 线程在满足条件后由 `ScratchThreadPromotion` 晋升为正式项目。

### 3.3 导入其他 agent 的会话

1. `AgentSessionScanner`（:246）扫描本机各 agent 的会话目录，产出候选。解析入口 `parseAgentSessionTranscript`（:560）。
2. 候选文件可能损坏，所以用 `decodeImportedTranscriptPayload`（:185）——**可选解码**，坏文件被跳过而不是让整个扫描失败。
3. `AgentSessionImporter`（:594）把候选导入为线程。`isNativeHistoryPending`（:96）用于判断是否还有"原生历史"没被转换成 transcript。
4. 读取大 transcript 时由 `AgentSessionJson.ts` 的 `TranscriptJsonLimitError`（:44）设上限，避免一次性把巨大文件读进内存。
5. 扫描器被刻意复用：`runtimeLayer.ts` 里同一个 scanner 同时服务"导入向导的扫描"和"真正的导入"，所以导入可以直接复用扫描出的候选，不会扫两遍。

### 3.4 终端会话

- `TerminalManager` 提供完整的终端生命周期：开、读写、改尺寸、清屏、关、随线程结算关闭（`closeOnSettle`）、空闲关闭（`closeIdle`）、订阅输出与元数据。
- 输出流有**背压窗口**：`OutputProtocol.ts` 的 `MAX_PENDING_CHUNKS` / `MAX_PENDING_BYTES` / `EVENT_OVERHEAD`（:16-19）。`queuedSize`（:40）会**给每个可变长字段都计费**，注释写明原因——否则一个未被计费的大字段就能绕过字节预算。终端输出按字节计窗，线程快照这类大对象按条数计窗（:23-24 的注释解释：给多 MB 的快照也套字节预算会导致它被序列化两次）。
- `TerminalCwdRecovery`（:188）处理 cwd 失效（目录被删）时的恢复。
- `sanitizeTerminalHistoryChunk`（:1524）与 `BoundedTerminalHistory`（:1034）保证历史不会无限增长。

## 4. 对外接口

- **WS 方法**：项目相关（`WS_METHODS.projectsMutate` 等，scope 见 `auth/RpcAuthorization.ts`）、终端相关（`terminal:read` / `terminal:operate` scope）。
- **HTTP**：`project/http.ts` 提供项目相关端点。
- **MCP**：`WorktreeMcpService`（在 09 线）操作 worktree；项目自身的操作多由 CLI 与 UI 触发。
- **CLI**：`t3 project`（`cli/project.ts`）、`t3 thread`（`cli/thread.ts`，含导入历史会话的入口）。
- **Agent 会话导入**：通过设置页与 `AgentSessionScanner` / `AgentSessionImporter` 暴露。

## 5. 约束与陷阱

- **`node-pty` 是原生模块**：`NodePtyAdapter` 用 `NodePtyModuleLoaderRef`（:44）间接加载，正是为了不让原生模块进入 Electron 主进程的启动路径；架构文档要求这类可能崩溃或卡死的原生能力放在隔离进程里并带超时。
- **终端输出的字节预算不能被绕过**：`queuedSize`（:40）给每个字段计费是刻意的；新增可变大小的字段时必须同时更新计费，否则预算形同虚设。
- **大对象流按条数计窗**：给多 MB 的线程快照套字节预算会导致重复序列化（`OutputProtocol.ts:23-24`），这是性能取舍不是疏漏。
- **克隆期间拒绝其他命令**（`ProjectCloneTracker.ts:489`）：新增项目命令时要确认它也走这道闸。
- **坏文件不能让整次扫描失败**：导入路径一律用可选解码（`AgentSessionScanner.ts:185`）。
- **scratch 与命名项目是两套错误语义**：`Scratch*Error` 与 `Named*Error` 分开，客户端据此给出不同提示。
- **项目错误必须区分 not-found / conflict / not-empty / invalid**：`ProjectService.ts:78-119`；合并成一个通用错误会丢掉用户可执行的下一步。
- **元信息补全不得阻塞主流程**：`ProjectEnrichmentService` 的两条通道是异步的，且带去重；不要把它改成同步等待。
- **终端历史有界**：任何新增"把历史全量发给客户端"的路径都要先看 `BoundedTerminalHistory`（:1034）。

## 6. 与其他线的关系

<!-- related -->

> 相关线：[04 编排内核](./04-orchestration-core.md) · [05 线程与运行](./05-thread-run.md) · [07 Checkpoint 与工作区](./07-checkpoint-workspace.md) · [13 VCS 与 PR](./13-vcs-pr.md) · [15 可观测性](./15-observability-telemetry.md)

- **04 编排内核线**持有项目的持久化投影（`orchestration-v2/ProjectStore.ts`），本线通过 `ProjectService` 操作它。
- **05 线程与运行线**在启动一轮时可能重建被删除的 worktree（`workspace/restoreMissingWorktree.ts`），本线的 `WorktreeSetupTracker` 与之配合。
- **07 Checkpoint 与工作区线**提供 worktree 与 Git 操作，本线提供"项目"这层视图。
- **13 VCS 与 PR 线**提供仓库身份与远程信息，本线的 `RepositoryIdentityResolver` 依赖它。
- **15 可观测性与遥测线**消费本线的操作（项目创建/删除等）。
- **12 CLI 线**的 `t3 project` / `t3 thread` 是本线最主要的 CLI 入口。
