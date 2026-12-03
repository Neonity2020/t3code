# T3 Code Server 分线分析

> 对 `apps/server` 的逐条线分析。18 条线，每条一个文件。
>
> **这不是官方文档。** 官方内部文档在 `docs/internals/`，讲的是"为什么这样设计"；这套文档讲的是"代码长什么样、怎么串起来、哪里有坑"。两者互补，不要互相替代。

## 怎么读

| 你想做的事                 | 从哪开始                                                                                                 |
| -------------------------- | -------------------------------------------------------------------------------------------------------- |
| 第一次接触这个仓库         | 本文件 → [01 服务器生命周期](./01-server-lifecycle.md) → [04 编排内核](./04-orchestration-core.md)       |
| 改一个 WS 方法             | [02 WebSocket RPC](./02-transport-ws.md) → [10 认证授权](./10-auth.md)（scope 表）                       |
| 加一个 provider            | [06 Provider](./06-provider.md) → [04 编排内核](./04-orchestration-core.md)                              |
| 加一个 agent 能用的能力    | [09 MCP 工具面](./09-mcp-tools.md) → [02 WebSocket RPC](./02-transport-ws.md)                            |
| 排查"命令说成功了但没生效" | [04 编排内核](./04-orchestration-core.md)（命令/事件/副作用的边界）→ [05 线程与运行](./05-thread-run.md) |
| 排查跨设备 / 远程问题      | [11 远程与云](./11-remote-cloud.md) → [03 HTTP](./03-transport-http.md)                                  |
| 查数据存哪                 | [08 持久化](./08-persistence.md)                                                                         |

每篇的结构一致：**职责边界 → 关键文件 → 关键流程 → 对外接口 → 约束与陷阱 → 与其他线的关系**。

## 全局地图

```
                       ┌─────────────────────────────────────────────┐
  Web / Desktop / Mobile│              客户端（packages/client-runtime）│
                       └──────────────────────┬──────────────────────┘
                                              │ WS RPC（02） + HTTP（03）
  Agent（MCP 09） ────────────────────────────┤
                                              ▼
  ┌───────────────────────────────────────────────────────────────────────┐
  │ 传输层   WS RPC（02）      HTTP + SSE（03）      MCP HTTP/stdio（09）  │
  │           授权：scope 表在 auth/RpcAuthorization（10）                 │
  └───────────────┬───────────────────────────────────────┬───────────────┘
                  │                                       │
                  ▼                                       ▼
  ┌────────────────────────────────────┐   ┌──────────────────────────────┐
  │ 编排内核（04）                      │   │ 领域服务                      │
  │ Orchestrator → EventSink → 投影      │   │ 项目/终端（17） 认证（10）    │
  │            → EffectWorker → 副作用   │   │ Provider（06） 持久化（08）    │
  │            （无 I/O 的决策层）        │   │ VCS/PR（13） 远程/云（11）    │
  └───────────────┬────────────────────┘   │ 调度/工作流（14） 遥测（15）  │
                  │                        │ 设备（16） 辅助能力（18）     │
                  ▼                        └──────────────────────────────┘
  ┌───────────────────────────────────────────────────────────────────────┐
  │ Provider（06）：把 Codex / Claude Code / Cursor / OpenCode / Pi …      │
  │ 包装成统一的 adapter + capabilities；凭证、安装、模型目录、限额      │
  └───────────────────────────────────────────────────────────────────────┘

  CLI（12） ─── 与服务器同一套 Effect 服务；后台/工作流（14）─── 定时触发
```

**进程边界**：一个 T3 home 同时只有一个服务器进程（01）。远程客户端永远不能用自己的文件系统、凭证或机器状态替代环境的（架构文档的第一条约束）。

**数据边界**：编排状态先落成事件，再落成投影；投影是真相来源，事件日志只有有限的回放窗口（04 + 08）。

## 18 条线

| #                                     | 线                   | 一句话                                             | 主要目录                                                   |
| ------------------------------------- | -------------------- | -------------------------------------------------- | ---------------------------------------------------------- |
| [01](./01-server-lifecycle.md)        | 服务器进程与生命周期 | 把 `t3` 变成一个独占 T3 home 的服务器进程          | `bin*.ts` `config.ts` `server*.ts` `bootstrap.ts`          |
| [02](./02-transport-ws.md)            | WebSocket RPC 传输   | 客户端与服务器之间的主通道：认证、授权、分发、订阅 | `ws.ts` `socketHeartbeat.ts`                               |
| [03](./03-transport-http.md)          | HTTP 传输            | 资源、附件、事件流、访客、预览隧道                 | `http.ts` `assets/` `guest/` `htmlRender/`                 |
| [04](./04-orchestration-core.md)      | 编排内核             | 命令 → 事件 → 投影 → 副作用，无 I/O 的决策层       | `orchestration-v2/`                                        |
| [05](./05-thread-run.md)              | 线程与运行生命周期   | 建线程、发消息、steering、排队、结算、fork         | `orchestration-v2/Thread*` `Run*`                          |
| [06](./06-provider.md)                | Provider             | 把各家 agent CLI 包装成统一 provider               | `provider/` `packages/provider-*`                          |
| [07](./07-checkpoint-workspace.md)    | Checkpoint 与工作区  | 隐藏 Git ref 快照、回滚安全、worktree 与路径规则   | `checkpointing/` `workspace/` `git/`                       |
| [08](./08-persistence.md)             | 持久化               | SQLite schema、迁移、事件日志与投影的落盘          | `persistence/`                                             |
| [09](./09-mcp-tools.md)               | MCP 与 Agent 工具面  | 让 agent 通过 MCP 使用 T3 Code 的能力              | `mcp/` `mcpApps/`                                          |
| [10](./10-auth.md)                    | 认证、授权与密钥     | 你是谁 / 你能做什么 / 什么被策略锁死               | `auth/` `secrets/` `policy/` `guest/`                      |
| [11](./11-remote-cloud.md)            | 远程与云             | 远程接入、跨环境协作、T3 Connect 隧道              | `relay/` `peer/` `cloud/`                                  |
| [12](./12-cli.md)                     | CLI                  | `t3` 命令树：启动、配对、连接、诊断、升级          | `cli/`                                                     |
| [13](./13-vcs-pr.md)                  | VCS 与 PR            | Git 操作、源码托管平台驱动、PR 同步                | `vcs/` `sourceControl/` `pullRequest/`                     |
| [14](./14-scheduling-workflows.md)    | 调度、后台与工作流   | 定时任务、工作流、后台清理、委派任务               | `scheduledTasks/` `scheduling/` `workflows/` `background/` |
| [15](./15-observability-telemetry.md) | 可观测性与遥测       | span、指标、用量限额、里程碑                       | `observability/` `telemetry/` `usage/` `milestones/`       |
| [16](./16-device.md)                  | 设备                 | 把手机/模拟器当 agent 的运行目标                   | `device/`                                                  |
| [17](./17-project-terminal.md)        | 项目与终端           | 磁盘目录 → 用户看得见的项目；PTY 终端              | `project/` `terminal/`                                     |
| [18](./18-capabilities.md)            | 辅助能力             | 语音、文本生成、浏览器预览、Issue、反馈、资源      | `speech/` `textGeneration/` `preview/` `issue/` `assets/`  |

## 代码规模速查

按目录统计（`.ts` 文件数 / 总行数，含测试）。改动前先看这张表估影响面——超过 10 万行的目录不适合逐行读。

| 目录                 | 文件 |    行数 | 归属线            |
| -------------------- | ---: | ------: | ----------------- |
| `orchestration-v2/`  |  454 | 340,030 | 04 / 05 / 07 / 14 |
| `provider/`          |  155 |  72,673 | 06                |
| `mcp/`               |   92 |  45,349 | 09                |
| `vcs/`               |   25 |  35,983 | 13                |
| `persistence/`       |  194 |  16,492 | 08                |
| `cli/`               |   61 |  21,331 | 12                |
| `cloud/`             |   51 |  20,767 | 11                |
| `project/`           |   33 |  19,715 | 17                |
| `preview/`           |   25 |  19,357 | 18                |
| `device/`            |   37 |  17,159 | 16                |
| `workflows/`         |   22 |  16,090 | 14                |
| `peer/`              |   23 |  15,150 | 11                |
| `git/`               |   11 |  14,788 | 07                |
| `pullRequest/`       |   22 |  14,260 | 13                |
| `workspace/`         |   23 |  12,670 | 07 / 17           |
| `auth/`              |   29 |  12,324 | 10                |
| `usage/`             |   19 |  12,888 | 15                |
| `terminal/`          |   11 |  10,499 | 17                |
| `scheduledTasks/`    |   18 |   8,890 | 14                |
| `resourceTelemetry/` |   17 |   7,298 | 15                |
| `speech/`            |   24 |   5,787 | 18                |
| `textGeneration/`    |   17 |   5,525 | 18                |
| `assets/`            |   12 |   4,897 | 18 / 03           |
| `sourceControl/`     |   14 |   3,813 | 13                |
| `policy/`            |    9 |   3,037 | 10                |
| `guest/`             |    8 |   3,021 | 10 / 03           |
| `telemetry/`         |   11 |   2,758 | 15                |
| `environment/`       |   11 |   2,558 | 18                |
| `feedback/`          |    8 |   2,532 | 18                |
| `htmlRender/`        |    5 |   2,520 | 03                |
| `issue/`             |    9 |   2,866 | 18                |
| `relay/`             |    4 |   2,321 | 11                |
| `checkpointing/`     |    7 |   2,121 | 07                |
| `milestones/`        |    6 |   1,908 | 15                |
| `secrets/`           |    8 |   1,771 | 10                |
| `diagnostics/`       |    5 |   1,343 | 15                |
| `background/`        |    6 |   1,113 | 14                |
| `mcpApps/`           |    6 |     993 | 09                |
| `triage/`            |    6 |     923 | 18                |
| `desktopUpdate/`     |    4 |     648 | 01                |
| `review/`            |    2 |     472 | 13 / 18           |
| `scheduling/`        |    3 |     226 | 14                |

根目录散落文件（`ws.ts` `http.ts` `server.ts` `config.ts` `keybindings.ts` `bin*.ts` 等）另有约 40 个文件、3 万行，归属 01 / 02 / 03 / 10 / 18。

## 跨线的关键不变量

这几条贯穿多条线，理解它们比记住单个文件更重要：

1. **命令已提交 ≠ 副作用已完成。** 命令被接受只代表意图落库（04）。checkpoint 捕获、provider 启动、PR 同步都在 effect lane 上异步进行（04/05/07）。
2. **provider turn 结束 ≠ 这一轮结束。** 结算（checkpoint、diff、PR 同步）是另一个里程碑，由服务器拥有，不由客户端从本地时钟推导（04/05）。
3. **socket 认证通过 ≠ 每个方法都可用。** 每个 WS 方法单独声明所需 scope（02/10）。
4. **远程客户端不得替代环境。** 客户端提供的是 UI，不是文件系统、凭证或机器状态（01/11）。
5. **副作用永远在事务之外。** 事务里只放事件、投影、回执与 outbox 意图（04/08）。
6. **原生模块不进主进程启动路径。** `node-pty`、设备工具、可访问性助手都在隔离进程里并带超时（17/16）。
7. **用户可见的失败必须可区分。** 错误按原因拆类，而不是一个"未授权 / 失败了"（02/03/10/06）。
8. **密钥原文不进日志、事件与错误属性。** 错误属性只放原因、长度、类别（10/15）。

## 相关文档

- 官方内部文档：`docs/internals/`（架构决策与约束）
- 领域词汇：`docs/internals/00_glossary.md`
- 契约包：`packages/contracts/`（服务端与客户端之间的唯一 wire 边界）
