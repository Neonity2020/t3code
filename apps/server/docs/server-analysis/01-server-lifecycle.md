# 01. 服务器进程与生命周期线

> 一句话定位：把 `t3` 这个可执行文件变成一个"拥有独占 T3 home 的服务器进程"——从进程入口、CLI 分派、配置派生，到所有权锁、启动阶段编排、路由挂载与优雅停机。

## 1. 这条线负责什么

- **进程入口与 CLI 分派**：`bin.ts` 判断自己是否是入口、决定走 service launcher / process launcher / 完整 CLI 三条路之一；`binMain.ts` 再把 `t3` 的子命令路由到具体实现，并为几条"热路径"子命令绕开完整 CLI 模块图。
- **配置派生**：`config.ts` 把 CLI flag、环境变量、`T3 home` 基目录派生成一整套路径（数据库、附件、日志、密钥、worktree 缓存…）与运行参数（端口、host、mode、日志级别、OTLP 端点）。
- **独占所有权**：一个 T3 home 同时只允许一个服务器进程。`serverOwnership.ts` 在打开数据库之前获取所有权锁，失败时区分"服务器已在运行"与"存在更老的 boot service"。
- **启动阶段编排**：`serverRuntimeStartup.ts` 定义启动阶段顺序（keybindings → settings → legacy v1 导入 → provider 恢复 → 委派任务恢复 → effect worker → 自动 bootstrap）、命令闸门（command gate）与停机时的对账。
- **能力装配与路由挂载**：`server.ts` 是全服务器的 Effect layer 装配点——把 40+ 个领域 layer 组装成一个 `Layer.launch` 的可运行应用，并把 HTTP/WS 路由、MCP HTTP server、浏览器流、预览隧道挂上去。
- **后台服务与 launcher 失联**：`serviceLauncher.ts` 负责以系统服务（launchd/systemd）方式托管；`launcherWatch.ts` 在 launcher 消失时决定是否停机。

## 2. 关键文件

| 文件路径                                  | 作用                                                                                                                                                                                                                                                                                                                                                 |
| ----------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `apps/server/src/bin.ts`                  | 打包后的 `t3` 可执行入口（`bin` 字段指向 `dist/bin.mjs`）。做入口判定、屏蔽 stdout/stderr 的写错误（否则 Node 的 unhandled stream error 会跳过 shutdown 直接崩进程），并按 `process.argv[2]` 分派到 `__service-launcher` / `__process-launcher` / 完整 CLI。SEA（单文件可执行）构建下用 `registerHooks` 把 `binMain.mjs` 作为 raw asset 注入模块图。 |
| `apps/server/src/entrypoint.ts`           | `isEntrypoint()`：判断当前模块是不是进程入口。`import.meta.main` 在 Node 22.16/22.17/23.11 上是 `undefined`，因此还要比较 module URL 与 `process.argv[1]`，并对 npm/npx 的符号链接做 `realpathSync` 兜底。                                                                                                                                           |
| `apps/server/src/binMain.ts`              | CLI 的第二层分派。`__document-text`、`acp-mcp-bridge`/`acp-mcp-call`、`__speech-worker`、`__cursor-sdk-worker` 是高频/短命子命令，单独 `import` 以避开完整 CLI 模块图（打包构建用 `require(esm)`，顶层 await 会破坏它），注释明确说明 ACP agent 每个 session、每次工具调用都会 spawn 这些进程。                                                      |
| `apps/server/src/binCli.ts`               | 真正的 `t3` 命令树（effect/cli）。`makeCli()` 组装 `start`/`serve`/`pair`/`up`/`connect`/`project`/`thread`/`workflow`/`service`/`update`/`install`/`doctor`/`policy`/`triage` 等子命令；没有 T3 Connect 公共配置的构建会退化成 `connectUnavailableCommand`。`runCli()` 里先装 socket 守卫、再 `offerCliInstall`，最后 `Command.run(cli, ...)`。     |
| `apps/server/src/cli/server.ts`           | `runDefaultServerCommand`（`t3`）、`startCommand`（`t3 start`）、`serveCommand`（`t3 serve`，headless 且不自动 bootstrap 项目）三个真正启动服务器的入口；`t3 ./my-project` 这种写法在这里被识别为"要新建项目的目录"。                                                                                                                                |
| `apps/server/src/config.ts`               | `ServerConfig`（`Context.Service`）承载全部派生路径与运行参数；`deriveServerPaths()` 从 `baseDir`/`cwd` 派生路径，`ensureServerDirectories()` 建目录。`DEFAULT_PORT = 3773`。                                                                                                                                                                        |
| `apps/server/src/serverOwnership.ts`      | `acquireServerOwnership()` 在打开数据库之前拿锁；`isServerOwnershipHeld()` 供外部探测；`ServerAlreadyRunningError` / `OlderBootServiceError` / `ServerOwnershipError` 区分三种失败语义。                                                                                                                                                             |
| `apps/server/src/legacyServerOwner.ts`    | 兼容旧版本服务管理器留下的 owner 记录（`legacyOwnerStartTimeCommand`、`legacyOwnerStartedBeforeRecord`），避免旧进程被误判为"当前服务器"。                                                                                                                                                                                                           |
| `apps/server/src/serverRuntimeState.ts`   | 把"当前服务器跑在哪、pid 多少、端口多少、是否被服务托管"持久化到 `serverRuntimeStatePath`，供 CLI 的 `up`/`status`/`connect` 发现本地服务器。                                                                                                                                                                                                        |
| `apps/server/src/serverRuntimeStartup.ts` | 启动阶段的编排者。`runOrderedV2StartupPhases()` 固定阶段顺序；`makeCommandGate()` 决定命令何时可用；finalizer 里做停机对账（interrupt effect worker → `providerSessions.shutdown` → `reconcile("shutdown")`）。                                                                                                                                      |
| `apps/server/src/server.ts`               | 装配点。`layerMakeRoutes`（:909）挂所有 HTTP/WS 路由；`layerMakeServer`（:1001）组装 layer 树并提供 `ServerActivation`；`runServer`（:1472）用 `Layer.launch` 启动。                                                                                                                                                                                 |
| `apps/server/src/serverActivation.ts`     | `ServerActivation`（`Context.Reference`）是"启动尚未完成"的信号；`forkParked` / `forkParkedFiber`（:23/:39）用于把 fiber 挂起到 activation 之后再跑，避免早期副作用。                                                                                                                                                                                |
| `apps/server/src/serviceLauncher.ts`      | 系统服务托管（launchd/systemd），`Launcher` 类（:970）、`serviceLauncherLockPath`、`serviceTaskName` 等。                                                                                                                                                                                                                                            |
| `apps/server/src/launcherWatch.ts`        | `awaitLauncherLoss()`（:23）与 `stopOnLauncherLoss()`（:47）：launcher 消失后如何收尾。                                                                                                                                                                                                                                                              |
| `apps/server/src/bootstrap.ts`            | 不是"启动"而是"跨进程传参"：`readBootstrapEnvelope()`（:74）从一个文件描述符读一行 JSON 信封（桌面 app 用它把 bootstrap token 交给服务器）。Linux 走 `/proc/self/fd/<fd>`、macOS 走 `/dev/fd/<fd>`、Windows 直接用 fd；WSL 继承的 stdin 管道无法重新打开，必须直读。                                                                                 |
| `apps/server/src/cli/serviceLauncher.ts`  | `parseServiceLauncherArgs()` / `runServiceLauncherCli()`：被 `bin.ts` 的 `__service-launcher` 分支调用。                                                                                                                                                                                                                                             |

## 3. 关键流程

### 3.1 从 `t3` 到一个活着的服务器

1. `bin.ts:36` 用 `isEntrypoint` 确认是入口；`bin.ts:45-46` 吞掉 stdout/stderr 的写错误——因为桌面 launcher 的管道可能已关闭，而 Node 会把失败的写升级成 unhandled stream error，直接跳过 shutdown 崩掉进程。
2. `bin.ts:52` 若 `argv[2] === "__service-launcher"`，走 `cli/serviceLauncher.ts`，**绕过 Effect CLI runtime**：注释写明"launcher owns shutdown until its child exits"。`bin.ts:56` 的 `__process-launcher` 分支用 `@effect/platform-node-shared/NodeChildProcessProxy` 启动被监护的子进程（单文件可执行把 launcher 嵌在自己里面，其他构建用 `node -e` 跑它）。
3. 其余情况进入 `binMain.ts:6` 的 `runCliCommand()`：先装 socket 守卫（`ignoreMacosTypeOfServiceEinval`、`extendConnectionAttemptTimeout`），再按子命令走热路径，最后 `binMain.ts:43` 开编译缓存、`binMain.ts:52` 调 `runCli()`。
4. `binCli.ts` 的 `makeCli()` 解析命令；`t3`（默认）/ `t3 start` / `t3 serve` 落到 `cli/server.ts` 的 `runServerCommand`，其余子命令各有自己的 `Command`。
5. `cli/server.ts:53` 的 `runDefaultServerCommand` 会把非路径参数当作"要新建项目的目录"，并用 `rejectRunningServer: true` 拒绝在已有服务器运行时再起一个。`serve`（:83）额外把 `startupPresentation` 设为 `"headless"`、`autoBootstrapProjectFromCwd` 置空——"serve 永不 bootstrap 项目"。

### 3.2 配置派生与"一个 home 一个服务器"

- `config.ts:66` 的 `ServerConfig` 把 `ServerDerivedPaths`（:38）与运行参数合并成一个服务；`deriveServerPaths()`（:144）从 `baseDir` 派生 20 余个路径，`ensureServerDirectories()`（:183）建目录。
- `server.ts:1005` 在**任何数据库被打开之前**调用 `ServerOwnership.acquireServerOwnership(config.serverRuntimeStatePath)`。注释写明了这个顺序的理由："Before anything opens the database: one server per T3 home."
- 失败时 `serverOwnership.ts` 用三类错误区分语义：已有服务器在跑（应该让用户连过去）、存在更老的 boot service（该清理）、所有权本身出错。
- `serverRuntimeState.ts` 把运行态（端口、pid、serviceManaged、managedPolicy）写到 `serverRuntimeStatePath`；`server.ts:1037` 的 `layerRuntimeState` 在 HTTP server 起来、地址确定后才写入，并在写失败时只记 warning 不崩。

### 3.3 启动阶段、命令闸门与停机

- `serverRuntimeStartup.ts:410` 的 `runOrderedV2StartupPhases` 固定顺序：**导入 legacy v1 线程外壳 → provider runtime 恢复 → 委派任务恢复 → 启动 effect worker → 自动 bootstrap**。这个顺序不是随意的：effect worker 必须在恢复之后启动，否则恢复时会向一个还不存在的 worker 投递副作用。
- 每个阶段用 `runStartupPhase`（:373）包一层 span（`server.startup.<phase>`），并在 span attributes 上打 `startup.phase`——注释说明用 span attribute 而非 annotation，是因为 annotation 会跟随长命 fiber 整个服务器生命周期。
- `makeCommandGate`（:103）决定"命令什么时候算就绪"。`server.ts:901` 的 `layerCommandReadiness` 是一个 global middleware，所有 HTTP 请求都要先 `awaitCommandReady`，未就绪直接失败。
- 停机在 `serverRuntimeStartup.ts` 的 `Effect.addFinalizer` 里：先让 command gate 失败（正在等的调用方立刻拿到"服务器正在停机"），再 interrupt effect worker，然后 `providerRuntimeRecovery.prepareForShutdown` + `providerSessions.shutdown`，最后 `reconcile("shutdown")` 做一次对账；整个 finalizer 包在 `server.shutdown` span 里，并 `catchCause` 只记 warning——停机对账失败不能反过来阻止停机。

### 3.4 装配与路由

- `server.ts:1472` 的 `runServer = Layer.launch(layerMakeServer...)` 是整个服务器唯一的运行入口；`Layer.launch` 让 layer 树的生命周期与 fiber 绑定，配合 `Effect.addFinalizer` 保证停机顺序。
- `server.ts:909` 的 `layerMakeRoutes` 挂载了三类东西：
  - **HttpApi 组**：`EnvironmentHttpApi`、`OrchestrationHttp`、`PullRequestHttp`、`ProjectHttp`、`speechHttpApiLayer`、`ServerHttp`（含 OTLP 代理、桌面就绪证明、静态资源、附件上传）、`WebhookRoute`、`GuestHttp`、`LinkThreadHttp`、`DeviceHubProxy`、`ServerBrowserStream`、`PreviewTunnel`、WS（`Ws.layer`）、语音流。
  - **MCP HTTP server**（`McpHttpServer.layer`）：给外部 MCP 客户端用。
  - **后台 worker**：`RemoteDelegation`（跟随链接环境里的委派任务）、`ThreadHandoff`（执行"等一轮结束才动"的搬迁）。
- `layerMakeServer`（:1001）里除了 layer 树，还有三个 `Deferred` 组成的**停泊点**：`activation`、`runtimeStateParked`、`cloudLinkParked`、`routesReady`、`tailscaleParked`。`ServerRuntimeStartup.layerWithOptions` 的 `awaitAuxiliaryParked` 会等这些全部就位——所以"服务器启动完成"不是一个时间点，而是多个子系统各自就绪的合取。
- **Tailscale Serve** 是一段有状态的装配（`server.ts:1065` 起）：先读 root holder 判断端口是不是被别人占着（`holder === "other"` 就不动），配置成功后每 30 秒复查，端口"死"了才修复；停机时只在确认 root route 是自己的（host 与 magicDNS 名一致、无 owner、无 ambiguous）时才关掉——"只有我们自己的路由才关"。
- **Cloud/T3 Connect** 的启动装配（`server.ts:1207` 的 `layerCloudDesiredLinkReconcile`）用随机 jitter 错开注册，避免一批更新同时打中 relay。

## 4. 对外接口

- **CLI**：`t3`（默认启动）、`t3 start`、`t3 serve`、`t3 pair`、`t3 up`、`t3 connect`、`t3 status`、`t3 service`、`t3 install` / `uninstall`、`t3 update`、`t3 doctor`、`t3 policy`、`t3 trace`、`t3 theme`、`t3 app`（控制同机桌面 app）。定义在 `apps/server/src/binCli.ts` 的 `makeCli()`，各子命令在 `apps/server/src/cli/` 下。
- **内部专用 CLI**：`__service-launcher`、`__process-launcher`、`__document-text`、`__managed-chatgpt-token`、`acp-mcp-bridge`、`acp-mcp-call`、`__speech-worker`、`__cursor-sdk-worker`。它们不是给用户用的，而是给 launcher / ACP agent / provider 调用的短命进程。
- **HTTP**：无独立"生命周期"路由；`ServerHttp` 提供静态资源、附件上传、OTLP 代理、桌面就绪证明。
- **WS**：`ServerRuntimeStartup` 的 `markHttpListening` / `awaitCommandReady` / `announceStartupPairingUrl`（:346）被 WS 与 HTTP 两侧共同消费，用于"服务器是否可用"的状态广播。
- **跨进程传参**：`bootstrap.ts` 的 fd 信封（桌面 app → server 的 bootstrap token）。

## 5. 约束与陷阱

- **单 home 单进程**：任何绕过 `acquireServerOwnership` 直接开库的行为都会破坏这条不变量。`server.ts:1005` 的注释就是这条约束的锚点。
- **不要把 Effect runtime 放进领域服务**：`ManagedRuntime.make` / `runPromise` 只允许出现在应用与框架边界（CLI、HTTP adapter、React、原生回调）。本线的 `binCli.ts` 与 `binMain.ts` 就是这类边界。
- **`bin.ts` 屏蔽 stdout/stderr 错误是有意的**：删掉它会在桌面 launcher 管道关闭或磁盘满时崩进程并跳过 shutdown。
- **热路径子命令不要引入完整 CLI 模块图**：`binMain.ts` 的注释说明打包构建用 `require(esm)`，顶层 await 会破坏它；同时 ACP agent 每个 session、每次工具调用都会 spawn 这些进程，加载成本是乘数级的。
- **`isEntrypoint` 的兼容分支不能省**：Node 22.16/22.17/23.11 上 `import.meta.main` 是 `undefined`；npm/npx 会在 `argv[1]` 里留符号链接，所以还要 `realpathSync` 比较。
- **启动阶段的顺序即契约**：改 `runOrderedV2StartupPhases` 的顺序前，先确认 effect worker 与 provider 恢复、委派任务恢复之间的依赖。
- **停机 finalizer 必须吞掉自己的错误**：对账失败只记 warning，否则会反过来阻止停机。
- **Tailscale Serve 的开关有"归属确认"**：端口被别人占用时不能抢；停机时不能关掉不是自己配置的 root route。
- **`ServerConfig` 是纯数据服务**：`config.ts:142` 用 `Layer.succeed` 提供，说明它不含运行时资源；改造成有资源的服务会让 layer 装配顺序变得难以推理。
- **`bootstrap.ts` 的 fd 处理是平台特化代码**：Linux `/proc/self/fd`、macOS `/dev/fd`、Windows 直用 fd、WSL 继承的 stdin 必须直读（`isBootstrapFdPathDuplicationError` 判断 `ENXIO`/`EINVAL`/`EPERM`/`EACCES`）。改这段前先想清楚目标平台。

## 6. 与其他线的关系

<!-- related -->

> 相关线：[02 WebSocket RPC](./02-transport-ws.md) · [03 HTTP 传输](./03-transport-http.md) · [04 编排内核](./04-orchestration-core.md) · [06 Provider](./06-provider.md) · [08 持久化](./08-persistence.md) · [11 远程与云](./11-remote-cloud.md) · [12 CLI](./12-cli.md)

- **02 WebSocket RPC 线**与 **03 HTTP 传输线**的路由都在 `server.ts:909` 挂载，依赖本线提供的 `ServerActivation`、command gate 与配置。
- **04 编排内核线**的启动阶段（恢复、effect worker、bootstrap）由本线编排；本线不懂编排语义。
- **06 Provider 线**的运行时恢复与 session 关闭在 `serverRuntimeStartup.ts` 的停机 finalizer 里被调用。
- **11 远程与云线**（T3 Connect / CloudLink / relay）与 **12 CLI 线**（`t3 up` / `t3 connect` / `t3 service`）都挂在本线的启动与停机流程上。
- **08 持久化线**提供数据库，而本线保证在打开数据库前已经拿到所有权锁。
