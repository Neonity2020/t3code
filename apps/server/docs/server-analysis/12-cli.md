# 12. CLI 线

> `apps/server` 的 CLI 是以 `effect/cli` 组装的终端适配层：既能启动本机服务器，也能调用已有服务器或操作本机安装、服务和配置。

## 1. 这条线负责什么

CLI 把参数、环境变量和配置解析为服务端配置，提供服务器启动入口、面向运行中环境的管理命令，以及若干本机维护工具。命令树入口在 `binCli.ts`，默认 `t3` 命令与 `start`、`serve` 最终进入 `runServerCommand`；项目、线程、工作流等子命令则通过运行时状态定位服务器并发起 HTTP/RPC 请求。服务管理、CLI 自更新、诊断与系统配置命令直接在本机执行。

命令不是“一律连接后台”的客户端，也不是“一律启动服务”的包装：是否启动服务取决于命令 handler。裸 `t3`/`t3 start`/`t3 serve` 是服务进程入口；`pair`、`project`、`thread`、`workflow` 等使用已运行服务；`service`、`install`、`update`、`doctor`、`policy`、`theme` 和 `trace` 主要读取或改变本机状态。入口分派与服务器启动见 `apps/server/src/binCli.ts:72`、`apps/server/src/cli/server.ts:25`、`apps/server/src/cli/server.ts:53`。

## 2. 关键文件

| 文件路径                                                                                               | 作用                                                                               |
| ------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------- |
| `apps/server/src/binCli.ts`                                                                            | 汇总公开和内部命令，按构建是否含 Connect 配置选择 Connect 命令；运行 CLI runtime。 |
| `apps/server/src/cli/config.ts`                                                                        | 共享 server flags、环境配置读取、优先级与 `ServerConfig` 解析。                    |
| `apps/server/src/cli/server.ts`                                                                        | 默认启动、`start`、`serve`；延迟载入 server 并设置启动表现。                       |
| `apps/server/src/cli/invocation.ts`                                                                    | 识别当前安装与启动器，构造指向同一安装的 `t3` 命令提示。                           |
| `apps/server/src/cli/automaticPort.ts`                                                                 | 启动前选择自动端口，避免 CLI/server 的端口探测与抢占逻辑散落。                     |
| `apps/server/src/cli/runningServer.ts`                                                                 | 从运行时记录解析目标并为管理命令建立到现存服务的请求上下文。                       |
| `apps/server/src/cli/pair.ts`                                                                          | 探测已有服务、协议兼容性、生成配对凭据与终端配对信息。                             |
| `apps/server/src/cli/up.ts`                                                                            | `up` 向导、Connect/LAN 设置与 `status --json`。                                    |
| `apps/server/src/cli/connect.ts`                                                                       | T3 Connect 登录、链接、发布、状态和解除链接流程。                                  |
| `apps/server/src/cli/auth.ts`                                                                          | 配对凭据、session 与连接设备的签发、列出、批准和撤销命令。                         |
| `apps/server/src/cli/service.ts`                                                                       | 当前用户的后台服务安装、状态、重启、卸载和保护配置。                               |
| `apps/server/src/cli/serviceLauncher.ts`、`servicePreflight.ts`                                        | 服务启动器及升级前数据库/协议预检入口。                                            |
| `apps/server/src/cli/install.ts`、`uninstall.ts`、`update.ts`                                          | 当前 CLI 安装到 PATH、卸载，以及下载/切换版本与服务衔接。                          |
| `apps/server/src/cli/doctor.ts`                                                                        | 本机数据状态诊断与可选修复。                                                       |
| `apps/server/src/cli/environment.ts`                                                                   | 环境链接的创建、查看与移除。                                                       |
| `apps/server/src/cli/project.ts`、`thread.ts`、`workflow.ts`                                           | 面向已有 server 的项目、线程和工作流管理命令。                                     |
| `apps/server/src/cli/browser.ts`                                                                       | Linux 浏览器运行环境的本机依赖配置。                                               |
| `apps/server/src/cli/policy.ts`、`theme.ts`、`trace.ts`                                                | 策略检查/模板、主题读写、trace 摘要等本机管理命令。                                |
| `apps/server/src/cli/feedback.ts`、`triage.ts`                                                         | 提交/列出反馈以及调用本机 agent CLI 做 triage。                                    |
| `apps/server/src/cli/sshHelper.ts`                                                                     | 仅供启动与 SSH 流程调用的端口、状态和存活辅助子命令。                              |
| `apps/server/src/cli/claudeHistory.ts`、`managedChatGptToken.ts`、`speechWorker.ts`、`acpMcpBridge.ts` | 内部子进程入口：历史导入、token 辅助、语音 worker、ACP/MCP bridge。                |

## 3. 关键流程

### 3.1 命令树、共享 flags 与 Effect CLI

`makeCli` 用 `Command.make("t3", ...)` 定义根命令 handler，并以 `Command.withSubcommands` 挂载子命令。子模块也用 `Command.make` 声明 handler/参数；未公开的 launcher、worker 和 preflight 命令仍在树中供内部调用。Connect 缺少 public config 时会替换成明确报错的不可用命令（`apps/server/src/binCli.ts:48`、`apps/server/src/binCli.ts:72`、`apps/server/src/binCli.ts:85`）。

根命令共享 `--mode`、`--port`、`--host`、`--base-dir`、位置参数 `cwd`、`--dev-url`、`--no-browser`、bootstrap fd、自动建项目、WebSocket 日志、Tailscale Serve 与 `--lan`（`apps/server/src/cli/config.ts:35`、`apps/server/src/cli/config.ts:230`）。`resolveServerConfig` 汇合显式 flags、配置环境变量、bootstrap 内容和默认值，并负责路径准备、可选运行中服务预检与自动端口选择（`apps/server/src/cli/config.ts:270`、`apps/server/src/cli/config.ts:310`、`apps/server/src/cli/config.ts:348`）。

CLI 执行由 `Command.run(cli, { version })` 接入 `NodeRuntime.runMain`，并提供 Node 平台、加密和网络服务（`apps/server/src/binCli.ts:126`）。`effect/cli` 将解析/用户错误显示为 CLI 错误输出与非零退出；项目未在本地 handler 中逐个手动映射为退出码。可直接确认的显式退出码例外是取消安装提示设为 `130`、launcher 捕获异常设为 `1`，以及 agent 子进程非零结果透传（`apps/server/src/binCli.ts:138`、`apps/server/src/cli/serviceLauncher.ts:20`、`apps/server/src/cli/triage.ts:261`）。

### 3.2 连接已有服务器 vs 本地执行

启动类命令共用 `runServerCommand`：先延迟 import `server.ts`，再解析配置、选择自动端口，运行 `runServer`；同时监听 launcher 停止信号并在退出时执行数据库 reclaim（`apps/server/src/cli/server.ts:25`、`apps/server/src/cli/server.ts:33`、`apps/server/src/cli/server.ts:38`）。根命令默认启动浏览器模式；`start` 和 `serve` 采用不同启动呈现/后台语义（`apps/server/src/cli/server.ts:53`、`apps/server/src/cli/server.ts:74`、`apps/server/src/cli/server.ts:83`）。

另一类命令读取 server runtime 状态并对目标服务发 HTTP 或 RPC；`pair` 先探测 well-known environment descriptor，再检查协议版本并提供配对信息（`apps/server/src/cli/pair.ts:220`、`apps/server/src/cli/pair.ts:531`）。`project`、`thread`、`workflow` 等命令以 `runningServer`/CLI auth 配置定位服务，而非自己启动服务（`apps/server/src/cli/project.ts:398`、`apps/server/src/cli/thread.ts:955`、`apps/server/src/cli/workflow.ts:63`）。

`service` 和大部分系统维护命令则使用本机的 `BootService`、文件系统、进程或配置服务；它们不会因为“管理 T3”就自动转成 RPC 调用（`apps/server/src/cli/service.ts:246`、`apps/server/src/cli/service.ts:350`）。`status` 读取本机设置；代码注释明确其只读取设置，不做连接探测（`apps/server/src/cli/up.ts:532`、`apps/server/src/cli/up.ts:549`）。

### 3.3 配对与 Connect

`pair` 根据运行时状态探测本机或指定地址的服务器；确认协议兼容后向服务端请求配对材料，最终打印 QR、Pairing URL、App link、token 和过期时间。它是“服务端 CLI 客户端”，并不启动 server（`apps/server/src/cli/pair.ts:220`、`apps/server/src/cli/pair.ts:531`）。

`up` 是设置入口，可安装/协调后台服务并决定 Connect、LAN 暴露策略；`connect` 是 `up --connect` 的简化入口，带 login/link/status/publish/unlink/logout 子命令（`apps/server/src/cli/up.ts:458`、`apps/server/src/cli/up.ts:495`、`apps/server/src/cli/connect.ts:615`）。CLI 登录遇到 SSH、显式 `--headless` 或非 TTY 时走 device authorization code flow；有交互终端且非 SSH 时才尝试本机交互 OAuth（`apps/server/src/cli/connect.ts:65`、`apps/server/src/cli/connect.ts:82`）。

`auth` 管理的是服务端拥有的 pairing credential、session 和 connect-device 请求；这些子命令通过服务端认证配置执行，区别于 `connect` 对本机 Connect 账户/tunnel 的管理（`apps/server/src/cli/auth.ts:103`、`apps/server/src/cli/auth.ts:293`、`apps/server/src/cli/auth.ts:383`）。

### 3.4 服务安装、自更新与安装脚本自举

`service install` 将当前 CLI 版本协调为当前用户后台服务；status/restart/uninstall 对应检查、重启和移除（`apps/server/src/cli/service.ts:246`、`apps/server/src/cli/service.ts:294`、`apps/server/src/cli/service.ts:323`）。内部 `__service-launcher` 由 `bin.ts` 的裸调用路径进入；根 CLI 保留同名隐藏命令，以便参数/help 解析一致，launcher 自己持有 shutdown 生命周期（`apps/server/src/binCli.ts:104`、`apps/server/src/cli/serviceLauncher.ts:20`）。

`update` 下载并切换本机 CLI 版本，必要时衔接已安装服务；服务重启可能中断正在运行的 agent、terminal 和远程客户端，因此命令会报告相关影响（`apps/server/src/cli/update.ts:345`、`apps/server/src/cli/update.ts:558`）。安装器脚本可在源码/单文件安装阶段布置 pinned runtime、launcher 和 PATH 链接；运行中的 `t3 install` 识别当前 standalone runtime 并安装为同一布局，且尽量只替换自身 launcher（`apps/server/src/cli/install.ts:38`、`apps/server/src/cli/install.ts:51`）。CLI 入口还会在命令解析前运行 `offerCliInstall`，但脚本/JSON/非交互等场景不应被交互提示阻塞或污染输出（`apps/server/src/binCli.ts:129`、`apps/server/src/cli/install.ts:238`）。

### 3.5 诊断类命令

`doctor` 检查本机数据并提供 `--fix`、`--dry-run`；修复可能暂停后台服务，且数据库重写耗时和磁盘开销较大（`apps/server/src/cli/doctor.ts:195`、`apps/server/src/cli/doctor.ts:101`）。`policy check` 检查策略文件，`policy show/settings/templates` 读取当前策略或列出支持项（`apps/server/src/cli/policy.ts:71`、`apps/server/src/cli/policy.ts:190`）；`trace summary` 汇总本机 trace 文件（`apps/server/src/cli/trace.ts:183`）。`browser setup` 则是 Linux 主机配置操作，可能调用 apt 安装依赖（`apps/server/src/cli/browser.ts:106`、`apps/server/src/cli/browser.ts:225`）。

## 4. 对外接口

下列为公开命令树的主要接口；以 `__` 开头或标记 `Command.unlisted` 的是内部接口。实现和实际 flag 以链接文件为准。

| 命令                                                                                 | 作用                                                              | 定义位置                                                                                                                                                                               |
| ------------------------------------------------------------------------------------ | ----------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `t3`、`t3 start`、`t3 serve`                                                         | 在本机运行 server；默认启动面向浏览器，`serve` 用于服务运行模式。 | `apps/server/src/cli/server.ts:53`                                                                                                                                                     |
| `t3 app`                                                                             | 应用/桌面相关入口。                                               | `apps/server/src/cli/app.ts:272`                                                                                                                                                       |
| `t3 pair`                                                                            | 配对到一个已运行的服务并输出配对凭据。                            | `apps/server/src/cli/pair.ts:531`                                                                                                                                                      |
| `t3 auth pairing create/list/revoke`                                                 | 管理 pairing credentials。                                        | `apps/server/src/cli/auth.ts:103`                                                                                                                                                      |
| `t3 auth session issue/list/revoke`                                                  | 签发、列出、撤销 session。                                        | `apps/server/src/cli/auth.ts:293`                                                                                                                                                      |
| `t3 auth connect-device list/approve/revoke`                                         | 管理设备连接授权。                                                | `apps/server/src/cli/auth.ts:192`                                                                                                                                                      |
| `t3 environment link/list/unlink`                                                    | 管理环境链接。                                                    | `apps/server/src/cli/environment.ts:208`                                                                                                                                               |
| `t3 project add/remove/rename`                                                       | 对已运行服务管理项目。                                            | `apps/server/src/cli/project.ts:398`                                                                                                                                                   |
| `t3 thread list/start/send/show`                                                     | 通过已运行服务操作线程。                                          | `apps/server/src/cli/thread.ts:955`                                                                                                                                                    |
| `t3 workflow ...`                                                                    | 操作 workflow、问题、hooks 与 store。                             | `apps/server/src/cli/workflow.ts:63`                                                                                                                                                   |
| `t3 up`、`t3 connect ...`、`t3 status`                                               | 设置远程访问/服务并查看设置；`status --json` 输出 JSON。          | `apps/server/src/cli/up.ts:458`、`apps/server/src/cli/up.ts:495`、`apps/server/src/cli/up.ts:532`                                                                                      |
| `t3 service install/status/restart/uninstall/protect`                                | 管理本机后台服务。                                                | `apps/server/src/cli/service.ts:493`                                                                                                                                                   |
| `t3 install`、`t3 uninstall`、`t3 update`                                            | 管理本机 CLI 安装与版本。                                         | `apps/server/src/cli/install.ts:233`、`apps/server/src/cli/uninstall.ts:199`、`apps/server/src/cli/update.ts:345`                                                                      |
| `t3 doctor`、`t3 browser setup`、`t3 policy ...`、`t3 theme ...`、`t3 trace summary` | 本机诊断、浏览器依赖、策略、主题与 trace 操作。                   | `apps/server/src/cli/doctor.ts:195`、`apps/server/src/cli/browser.ts:106`、`apps/server/src/cli/policy.ts:190`、`apps/server/src/cli/theme.ts:592`、`apps/server/src/cli/trace.ts:238` |
| `t3 feedback ...`、`t3 triage`                                                       | 反馈提交/列表；在本机调用 agent CLI 进行 triage。                 | `apps/server/src/cli/feedback.ts:123`、`apps/server/src/cli/triage.ts:172`                                                                                                             |
| `t3 acp-mcp-bridge`、`t3 acp-mcp-call`                                               | ACP/MCP bridge 工具入口。                                         | `apps/server/src/cli/acpMcpBridge.ts:7`、`apps/server/src/cli/acpMcpBridge.ts:13`                                                                                                      |

共享 server flags（挂在根命令、并由启动子命令复用）：

- `--mode`、`--port`、`--host`、`--base-dir`、`cwd`
- `--dev-url`、`--no-browser`、`--bootstrap-fd`、`--auto-bootstrap-project-from-cwd`
- `--log-websocket-events`（别名 `--log-ws-events`）、`--tailscale-serve`、`--tailscale-serve-port`、`--lan`
- 另有 `effect/cli` 的全局日志级别 flag；具体名称由 `GlobalFlag.LogLevel` 提供。定义见 `apps/server/src/cli/config.ts:35`、`apps/server/src/cli/config.ts:230`。

机器可读输出并非全 CLI 统一协议：`status --json` 支持 JSON，auth、environment、feedback 等部分 list/create 命令也有 `--json`；其余多数命令面向人类文本，不能假设所有输出均是稳定 JSON（`apps/server/src/cli/up.ts:510`、`apps/server/src/cli/auth.ts:69`、`apps/server/src/cli/environment.ts:279`）。

## 5. 约束与陷阱

- **CLI 与后台服务身份要分清。** `t3` 启动的是服务进程，`pair` 和管理命令连接已运行服务；`service` 管的是当前机器用户级服务定义，不等同于 server RPC。
- **SSH 下不能依赖 loopback 浏览器回调。** Connect 自动选择 device authorization；SSH 的 `t3 app` 不支持桌面 GUI 能力（`apps/server/src/cli/connect.ts:65`、`apps/server/src/cli/app.ts:35`、`apps/server/src/cli/app.ts:196`）。
- **配对要求协议兼容。** 服务与 CLI orchestration protocol 不一致时会拒绝并建议使用匹配版本（`apps/server/src/cli/pair.ts:90`、`apps/server/src/cli/pair.ts:553`）。
- **启动配置有优先级。** 显式参数通常先于环境配置，再到 bootstrap 和默认值；`--base-dir` 影响 userdata/server runtime 的归属，别把服务目录与工作目录 `cwd` 混为一谈（`apps/server/src/cli/config.ts:317`、`apps/server/src/cli/config.ts:332`、`apps/server/src/cli/config.ts:341`）。
- **`status --json` 不是连通性检测。** 它读本地服务和访问设置，不验证 Connect/relay 是否可达（`apps/server/src/cli/up.ts:534`、`apps/server/src/cli/up.ts:549`）。
- **JSON 能力按命令提供，不是全局保证。** `--json` 只在各命令自己的参数定义出现；全局安装提示会跳过 `--json`、`--yes` 等脚本友好调用（`apps/server/src/cli/install.ts:241`）。
- **安装脚本和 CLI 安装命令是两阶段自举。** 脚本准备 pinned runtime/launcher；`t3 install` 把当前运行版本暴露为 `t3`，不是下载最新版。更新另由 `t3 update` 执行（`apps/server/src/cli/install.ts:38`、`apps/server/src/cli/install.ts:233`、`apps/server/src/cli/update.ts:345`）。
- **后台更新不是无中断热替换。** 已安装服务被更新/重启时会断开其中运行的任务与远端连接（`apps/server/src/cli/update.ts:558`）。
- **内部命令不可视为稳定用户接口。** `__service-launcher`、`__ssh-helper`、`__speech-worker`、`__claude-history`、`__service-preflight` 等是进程间协作协议的一部分。

## 6. 与其他线的关系

<!-- related -->

> 相关线：[01 服务器生命周期](./01-server-lifecycle.md) · [11 远程与云](./11-remote-cloud.md) · [13 VCS 与 PR](./13-vcs-pr.md) · [17 项目与终端](./17-project-terminal.md)

CLI 是服务端能力的传输/进程边界之一：复杂业务应由 domain Effect service 提供，再由 CLI handler 调用；服务模块也可被 WebSocket、MCP 和定时任务复用（`docs/internals/02_effect-services.md`）。CLI 启动 server 时进入 `ServerConfig`、server runtime 和 orchestration；连接式命令复用 `apps/server/src/serverRuntimeState.ts`、认证和 HTTP/RPC 边界。`t3 connect` 依赖 cloud/relay、CLI token 和服务启动器；`t3 service`、`update` 与 cloud service launcher/ pinned runtime 共同维护后台进程；`pair` 与 auth 命令依赖环境认证及配对服务。客户端命令输出是用户界面的一部分，但 JSON 支持是逐命令定义，不能据此推断存在完整稳定的脚本 API。
