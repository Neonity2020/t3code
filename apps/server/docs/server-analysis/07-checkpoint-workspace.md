# 07. Checkpoint 与工作区线

> 这条线以 Git 隐藏 ref 保存线程运行前后的工作树快照，并由编排层把对话回滚、文件恢复和 worktree 归属作为一个有安全门槛的操作协调起来。

## 1. 这条线负责什么

Checkpoint 是线程运行与工作树状态的关联记录：编排服务按 checkpoint scope 与序号生成隐藏 ref，并把 checkpoint 元数据作为事件写入投影；VCS 驱动保存和恢复 Git 快照，diff 查询将这些快照转换成线程/项目文件变化。入口服务区分线程根目录与嵌套仓库 scope，避免恢复根目录时覆盖独立仓库或子目录自己的状态（`apps/server/src/orchestration-v2/CheckpointService.ts:37`、`apps/server/src/orchestration-v2/CheckpointService.ts:287`、`apps/server/src/orchestration-v2/CheckpointCaptureService.ts:126`、`apps/server/src/vcs/GitVcsDriver.ts:2286`）。

隐藏 ref 而不是用户分支上的普通提交，是因为实现需要一个可由 Git 树和提交对象表达、但不会移动 `HEAD` 或进入正常分支历史的快照锚点：驱动用 `git commit-tree` 创建对象，再以 `git update-ref` 写入 `refs/t3/orchestration-v2/checkpoints/...`；提交说明保留 checkpoint 标记，父提交用于追踪 `HEAD` 在快照之间如何移动（`apps/server/src/vcs/GitVcsDriver.ts:1987`、`apps/server/src/vcs/GitVcsDriver.ts:1997`、`apps/server/src/vcs/GitVcsDriver.ts:1998`、`apps/server/src/vcs/GitVcsDriver.ts:2111`）。普通提交会直接污染用户可见的分支历史；以上“为何不用普通提交”是从 ref 命名及不移动分支的实现行为得出的设计解释。

工作区线还管理 thread 与 worktree/task folder 的关系、缺失 checkout 的重建、分支变更回写，以及受权限约束的文件读写。工作区路径不仅是字符串：路径解析、symlink 真实路径判断、Git 元数据目录的写入拒绝、受管理 worktree 根目录校验共同构成边界（`apps/server/src/workspace/WorkspacePaths.ts:176`、`apps/server/src/workspace/WorkspaceFileSystem.ts:223`、`apps/server/src/worktreesDirectory.ts:47`）。

## 2. 关键文件

| 文件路径                                                                    | 作用                                                                            |
| --------------------------------------------------------------------------- | ------------------------------------------------------------------------------- |
| `apps/server/src/orchestration-v2/CheckpointService.ts`                     | 生成 scope/ref、调用 VCS 捕获/恢复，并汇总 scope、文件列表与 checkpoint 状态。  |
| `apps/server/src/orchestration-v2/CheckpointCaptureService.ts`              | 在运行完成后捕获根 scope 与仓库 scope，提交 checkpoint 事件和线程记录。         |
| `apps/server/src/orchestration-v2/CheckpointRestoreSafety.ts`               | 判断文件恢复是否位于独占 worktree，检查同路径线程、项目根与 task-folder 仓库。  |
| `apps/server/src/orchestration-v2/CheckpointRollbackService.ts`             | 校验回滚目标和 provider 能力，协调 worktree 修复、provider 对话回滚及文件恢复。 |
| `apps/server/src/checkpointing/CheckpointStore.ts`                          | 将 checkpoint 操作路由到 cwd 对应的 VCS driver。                                |
| `apps/server/src/checkpointing/CheckpointDiffQuery.ts`、`Diffs.ts`          | 计算 checkpoint 区间差异、过滤/解析 Git diff 输出。                             |
| `apps/server/src/vcs/GitVcsDriver.ts`                                       | 实现 Git 快照捕获、隐藏 ref 发布、差异查询和文件恢复。                          |
| `apps/server/src/orchestration-v2/WorktreeBranchSync.ts`                    | 将实际 checkout 分支变化同步到共享同一 worktree 的线程元数据。                  |
| `apps/server/src/workspace/restoreMissingWorktree.ts`                       | 按本地分支、远端跟踪 ref 或可解析基线重建丢失的 worktree。                      |
| `apps/server/src/workspace/TaskFolderStore.ts`、`TaskFolders.ts`            | 保存和恢复任务文件夹及其仓库 checkout 清单。                                    |
| `apps/server/src/workspace/WorkspacePaths.ts`、`WorkspaceFileSystem.ts`     | 规范化 workspace root，约束相对路径并实施文件读写与 symlink 安全检查。          |
| `apps/server/src/workspace/WorkspaceFolders.ts`                             | 解析线程 workspace 与嵌套仓库边界，供 checkpoint scope 枚举使用。               |
| `apps/server/src/worktreesDirectory.ts`、`apps/server/src/noCopyOnWrite.ts` | 验证受管理 worktree 位置；为需要原地操作的路径关闭 copy-on-write 优化。         |
| `packages/contracts/src/checkpointDiff.ts`                                  | 定义 checkpoint diff 的跨端数据结构及截断标记。                                 |

## 3. 关键流程

### 3.1 Checkpoint 捕获

运行完成后的 `CheckpointCaptureService.execute` 先取投影上下文并处理 at-least-once 重试：已结算且已有 checkpoint 的运行不会重复捕获；之后解析 root scope、需要保留的 baseline 和仓库 scopes，在同一线程命令锁内捕获快照并提交事件（`apps/server/src/orchestration-v2/CheckpointCaptureService.ts:72`、`apps/server/src/orchestration-v2/CheckpointCaptureService.ts:86`、`apps/server/src/orchestration-v2/CheckpointCaptureService.ts:126`、`apps/server/src/orchestration-v2/CheckpointCaptureService.ts:247`）。

`CheckpointService` 对每个 scope/ordinal 生成 `refs/t3/orchestration-v2/checkpoints/<scope-key>/ordinal/<n>`；scope key 是 scope ID 的 SHA-256 前缀编码，避免把业务 ID 直接放入 ref 路径（`apps/server/src/orchestration-v2/CheckpointService.ts:37`、`apps/server/src/orchestration-v2/CheckpointService.ts:287`）。Git 驱动通过独立 tree/commit 对象记下快照，完成对象发布后再更新目标 ref，因而快照不需要检出或改写用户分支（`apps/server/src/vcs/GitVcsDriver.ts:1998`、`apps/server/src/vcs/GitVcsDriver.ts:2023`、`apps/server/src/vcs/GitVcsDriver.ts:2111`）。

根目录、仓库和嵌套 scope 分别记录；恢复时 Git 驱动把有独立 checkpoint 的子路径加入排除 pathspec，防止父 scope 越界覆盖子 scope（`apps/server/src/orchestration-v2/CheckpointCaptureService.ts:130`、`apps/server/src/vcs/GitVcsDriver.ts:2286`）。非 Git 工作区可以记录 `missing` 状态，但不会凭空生成可恢复快照（`apps/server/src/orchestration-v2/CheckpointService.ts:215`）。

### 3.2 恢复与回滚的安全判定

Rollback 首先核实 thread/provider session、checkpoint 与 scope 一致且目标是线程根 scope；仓库 scope 的 checkpoint 不能作为线程对话的回滚点。默认需 `ready` 快照；`error`/`missing` 只能在不恢复文件的对话回退，特定 linked project folder 的 missing 情况允许继续处理其仓库（`apps/server/src/orchestration-v2/CheckpointRollbackService.ts:191`）。目标运行还必须能映射到该 provider thread 上的实际 provider turn（`apps/server/src/orchestration-v2/CheckpointRollbackService.ts:219`）。

恢复文件前要求 scope 位于隔离 worktree；共享 workspace、side chat 或其他线程同路径时拒绝文件恢复（`apps/server/src/orchestration-v2/CheckpointRestoreSafety.ts:20`、`apps/server/src/orchestration-v2/CheckpointRollbackService.ts:261`、`apps/server/src/orchestration-v2/CheckpointRollbackService.ts:346`）。项目 task folder 的仓库 checkout 也在隔离判断范围内，不能只看 thread 根路径（`apps/server/src/orchestration-v2/CheckpointRestoreSafety.ts:27`）。

回滚还要求当前 provider 可兼容地重新打开该 session；对话回滚能力策略要求 provider 能原生回滚，或能消费 handoff summary，并且 rollback 必须返回 provider thread snapshot（`apps/server/src/orchestration-v2/CheckpointRollbackService.ts:275`、`apps/server/src/orchestration-v2/CommandPolicy.ts:377`）。在潜在重建 worktree 之前会先做兼容性检查（`apps/server/src/orchestration-v2/CheckpointRollbackService.ts:284`）；真正执行时先打开 session 并调用 `session.rollbackThread`，成功后才调用文件恢复（`apps/server/src/orchestration-v2/CheckpointRollbackService.ts:407`、`apps/server/src/orchestration-v2/CheckpointRollbackService.ts:446`）。所以 provider 无法回滚/重开会话时，流程必须在文件恢复前拒绝；不能先改文件再发现对话无法回退。

### 3.3 Worktree 与分支同步

thread 持有 `worktreePath`/`branch` 关系；多个 thread 可以共享同一 checkout，因此一次分支变化可能更新多个 thread 元数据。`WorktreeBranchSync` 通过真实路径匹配投影中（包括 archived）的 worktree，确认 Git 当前分支仍与事件一致后，以 `expectedBranch` 和 `expectedWorktreePath` 条件更新，避免过期事件覆盖新的归属（`apps/server/src/orchestration-v2/WorktreeBranchSync.ts:25`、`apps/server/src/orchestration-v2/WorktreeBranchSync.ts:34`、`apps/server/src/orchestration-v2/WorktreeBranchSync.ts:47`、`apps/server/src/orchestration-v2/WorktreeBranchSync.ts:49`）。

缺失 worktree 修复会先 prune，再优先用同名本地分支重建；其次使用已存在的远端跟踪 ref 并创建本地分支；最后解析默认远端 HEAD 或当前 HEAD 作为基线创建分支。无法确定基线则报错，不盲目创建（`apps/server/src/workspace/restoreMissingWorktree.ts:157`、`apps/server/src/workspace/restoreMissingWorktree.ts:163`、`apps/server/src/workspace/restoreMissingWorktree.ts:169`、`apps/server/src/workspace/restoreMissingWorktree.ts:183`）。Task folder 可只缺一个仓库 worktree，因此修复入口会先交给 `TaskFolderStore`/`TaskFolders.restore` 逐 checkout 恢复，而非重建整个任务目录（`apps/server/src/workspace/restoreMissingWorktree.ts:196`）。

thread ID 与 worktree 并非一对一：`worktreePath` 是线程当前 workspace 位置，task folder 还能包含多个 repository checkout；目录不会因 thread 删除而自动移除（MCP 工具说明，`apps/server/src/mcp/toolkits/worktree/tools.ts:30`）。

### 3.4 工作区文件访问与路径规则

相对路径先拒绝绝对路径，再基于 workspace root 解析；空路径、根自身、`..` 逃逸及解析后绝对路径均拒绝（`apps/server/src/workspace/WorkspacePaths.ts:176`）。`WorkspaceFileSystem` 对路径进行 realpath 检查，读操作会考虑 symlink 是否逃出 root；网络路径必须仍在 workspace 内，避免触发 Windows 主机凭据（`apps/server/src/workspace/WorkspaceFileSystem.ts:253`、`apps/server/src/workspace/WorkspaceFileSystem.ts:267`、`apps/server/src/workspace/WorkspaceFileSystem.ts:302`）。

写入还会拒绝 Git 元数据目录及可识别的 Git 内部文件，且对 symlink 最终目标做 root 校验；因此词法路径在 root 内并不足以通过写入校验（`apps/server/src/workspace/WorkspaceFileSystem.ts:223`、`apps/server/src/workspace/WorkspaceFileSystem.ts:233`）。读 API 支持经授权的绝对主机路径，不能把“read path 必定在 workspace 内”作为普遍假设；写操作仍需已知 workspace 和 root 内路径（`apps/server/src/workspace/WorkspaceFileSystem.ts:253`、`apps/server/src/workspace/WorkspaceFileSystem.ts:656`）。

### 3.5 Git 操作的边界

`CheckpointStore` 不直接拼 Git 命令，而是按 cwd 解析 VCS driver，再转发 capture、restore、diff、ref 检查和清理请求（`apps/server/src/checkpointing/CheckpointStore.ts:125`、`apps/server/src/checkpointing/CheckpointStore.ts:137`）。Git 快照使用独立 checkpoint ref；恢复时只修改该 scope 管辖的文件，并显式排除子 scope（`apps/server/src/vcs/GitVcsDriver.ts:2286`、`apps/server/src/vcs/GitVcsDriver.ts:2334`）。checkpoint ref 生命周期由编排服务清理 stale refs，不与用户分支 ref 混用（`apps/server/src/orchestration-v2/CheckpointRollbackService.ts:457`）。

常规工作树操作经 `GitWorkflowService`/VCS workflow 边界执行；重建 worktree 要求路径由 `makeIsManagedWorktreePath` 验证为绝对、规范化且落在受管理目录下的“repo/branch”两级结构（`apps/server/src/worktreesDirectory.ts:47`、`apps/server/src/worktreesDirectory.ts:65`、`apps/server/src/worktreesDirectory.ts:85`）。

## 4. 对外接口

- **WS / 编排命令：** rollback 的 wire contract 是 `packages/contracts/src/orchestrationV2.ts:3877` 的 `checkpoint.rollback` 命令，由 `apps/server/src/orchestration-v2/Orchestrator.ts:15329` 接收并转成 `checkpoint.rollback-requested` 事件；Effect worker 调用 `CheckpointRollbackService` 执行副作用（`apps/server/src/orchestration-v2/EffectWorker.ts:583`）。实际 WS RPC 方法名未在本分析涉及的实现中确认。
- **MCP：** worktree 工具在 `apps/server/src/mcp/toolkits/worktree/tools.ts` 定义，处理器由对应 `handlers.ts` 实现；工具包含创建/切换 worktree 与列出 checkout 等能力。未发现独立 MCP checkpoint rollback 工具；checkpoint 生命周期由客户端/编排 command 路径驱动，若存在其他工具封装则未在代码中确认。
- **CLI：** `apps/server/src/cli/` 中未确认有专用 checkpoint rollback 或 workspace file 命令。Git 通用 CLI 能力与本服务 checkpoint 接口不是同一入口。
- **文件服务：** workspace 文件能力由 `WorkspaceFileSystem` 服务提供，RPC/授权映射位置未在本次涉及文件中确认；实现本身位于 `apps/server/src/workspace/WorkspaceFileSystem.ts`。

## 5. 约束与陷阱

- Checkpoint ref 是隐藏存储锚点，不是用户分支或提交历史里的“自动保存提交”；快照对象仍是 Git commit/tree 对象，只是通过专属 ref 管理（`apps/server/src/orchestration-v2/CheckpointService.ts:37`、`apps/server/src/vcs/GitVcsDriver.ts:1998`、`apps/server/src/vcs/GitVcsDriver.ts:2111`）。
- 对话回滚与文件恢复是两个能力门槛。仅 provider thread 能回滚不足以保证安全：必须先验证可重开 provider session、隔离 worktree 和有效快照；文件恢复发生在 provider rollback 成功之后（`apps/server/src/orchestration-v2/CheckpointRollbackService.ts:275`、`apps/server/src/orchestration-v2/CheckpointRollbackService.ts:346`、`apps/server/src/orchestration-v2/CheckpointRollbackService.ts:449`）。
- `missing` checkpoint 表示没有 Git 快照，不等价于空白快照；对话可回退不代表文件能恢复（`apps/server/src/orchestration-v2/CheckpointRollbackService.ts:199`）。
- 多个线程可能共享一个 worktree，分支元数据同步会覆盖同路径的活动与归档线程；文件回滚则因可能互相覆盖而要求隔离（`apps/server/src/orchestration-v2/WorktreeBranchSync.ts:25`、`apps/server/src/orchestration-v2/CheckpointRestoreSafety.ts:22`）。
- Task folder 可能组合多个仓库，根 scope restore 必须排除这些仓库/嵌套 scope；缺失的某个仓库 checkout 也要单独修复（`apps/server/src/vcs/GitVcsDriver.ts:2286`、`apps/server/src/workspace/restoreMissingWorktree.ts:200`）。
- 词法 `path.resolve` 检查不能独自防 symlink 逃逸；实际文件系统操作还要检查真实路径。反过来，读取绝对主机路径是有意支持的授权行为，不应误读成写入也能访问主机任意路径（`apps/server/src/workspace/WorkspaceFileSystem.ts:253`、`apps/server/src/workspace/WorkspacePaths.ts:185`）。

## 6. 与其他线的关系

<!-- related -->

> 相关线：[04 编排内核](./04-orchestration-core.md) · [05 线程与运行](./05-thread-run.md) · [06 Provider](./06-provider.md) · [09 MCP 工具面](./09-mcp-tools.md) · [13 VCS 与 PR](./13-vcs-pr.md) · [17 项目与终端](./17-project-terminal.md)

- **编排与事件持久化：** `CheckpointCaptureService` 和 `CheckpointRollbackService` 通过 `CheckpointService` 执行外部副作用，再由 `Orchestrator`/`EffectWorker` 提交事件和投影状态；checkpoint 本体不能脱离线程运行与 provider turn 记录解释（`apps/server/src/orchestration-v2/CheckpointCaptureService.ts:211`、`apps/server/src/orchestration-v2/Orchestrator.ts:15329`、`apps/server/src/orchestration-v2/EffectWorker.ts:583`）。
- **Provider/ACP：** 回滚对话由 provider adapter/session 能力决定，文件快照则由 VCS driver 决定；两者任一失败都会影响 rollback 的可执行性（`apps/server/src/orchestration-v2/CommandPolicy.ts:377`、`apps/server/src/orchestration-v2/CheckpointRollbackService.ts:449`）。
- **Git/VCS：** checkpoint 仅依赖通用 checkpoint driver 能力，Git 专属 ref、tree 与文件恢复细节封装于 `GitVcsDriver`；其他 VCS 能否支持同样完整语义，需以其 driver 实现为准（`apps/server/src/checkpointing/CheckpointStore.ts:125`）。
- **MCP 与工作区服务：** MCP worktree 工具使用 workspace/task-folder 服务改变线程工作目录；workspace 文件服务另有授权和路径校验，不能把 worktree 管理权限等同于任意文件系统访问权（`apps/server/src/mcp/toolkits/worktree/tools.ts:30`、`apps/server/src/workspace/WorkspaceFileSystem.ts:253`）。
- **跨端 contracts：** checkpoint rollback command 和 diff 数据结构位于 `packages/contracts`，服务端实现通过这些 wire 类型与客户端同步状态（`packages/contracts/src/orchestrationV2.ts:3877`、`packages/contracts/src/checkpointDiff.ts:1`）。
