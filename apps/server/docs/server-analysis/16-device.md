# 16. 设备线

> 一句话定位：让 T3 Code 能把一台真实的手机/模拟器当作 agent 的运行目标——在一台"设备主机"（本机、SSH 机器、EAS 托管机、Simlock 网关）上装好设备 hub 与 agent 设备端，通过 HTTP 代理与设备端通信。

## 1. 这条线负责什么

- **设备主机（Device Host）**：一种能托管设备的目标机器。本地、SSH 远端、EAS（Expo 托管构建）、Simlock（网关）各一个实现，接口统一在 `DeviceHost`。
- **设备 hub 与 agent 设备端**：两个需要在设备主机上安装的原生工具（`expo-device-hub`、`agent-device`），带版本管理与自动维护。
- **设备代理**：`DeviceHubProxy` 把本服务器的 `/api/device-hub/*` 路由反向代理到设备主机上的 hub。
- **设备动作**：截图、安装/启动 app、操作模拟器等（`DeviceActions`）。
- **agent 目标**：让某个线程的 provider 直接跑在设备上（`AgentDeviceTarget` / `AgentDeviceShim`）。

## 2. 关键文件

| 文件路径                                            | 作用                                                                                                                                                                                                                                                                                                                                                       |
| --------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `apps/server/src/device/DeviceHost.ts`              | 设备主机接口（`Context.Service`，:190）。方法：`summary`、`inspect`、`platformAvailability`、`ensureReady`、`ensureAgentReady`、`current`、`stopAgent`、`stop`。注释说明 `stop` 只停辅助进程——**设备本身继续跑，设备是用户自己的**。错误：`DeviceHostError`（:16）、`DeviceHostTimeoutError`（:26）、`AgentDeviceStartError`（:35）。                      |
| `apps/server/src/device/DeviceService.ts`           | 设备服务（:177，`layer` :1775）。`DEVICE_HUB_ROUTE_PREFIX = "/api/device-hub"`（:88）。对外方法：`state`、`subscribe`、`configure`、`list`、`updateTool`、`inspect`、`retryHost`、`open`、`close`、`shutdown`、`detail`、`action`、`screenshot`，以及 host 相关（`testHost`、`easAccount`、`simlockIdentity`、`agentTarget`、`agentLauncher`，:180-217）。 |
| `apps/server/src/device/DeviceHubProxy.ts`          | 把 `/api/device-hub/*` 代理到设备主机上的 hub。`upstreamWebSocketConstructor`（:89）自定义上游 WS 构造，`layer`（:270）用 `HttpRouter.add("*", ...)` 挂载。路径裁剪在 :200。                                                                                                                                                                               |
| `apps/server/src/device/DeviceToolchain.ts`         | 工具版本管理：`DEVICE_HUB_VERSION = DEVICE_TOOL_VERSIONS[DEVICE_HUB_PACKAGE]`（:16）。                                                                                                                                                                                                                                                                     |
| `apps/server/src/device/deviceToolMaintenance.ts`   | 工具升级/清理维护。:146 生成 prune 命令——按包名与目标版本裁剪旧版本工具。                                                                                                                                                                                                                                                                                  |
| `apps/server/src/device/deviceHubNodeArgs.ts`       | 生成启动 hub 的 node 参数（`deviceHubNodeArgs`，:18）。                                                                                                                                                                                                                                                                                                    |
| `apps/server/src/device/LocalDeviceHost.ts`         | 本机主机实现（`make` :252，`layer` :999）。                                                                                                                                                                                                                                                                                                                |
| `apps/server/src/device/SshDeviceHost.ts`           | SSH 远端主机实现（`make` :244）。                                                                                                                                                                                                                                                                                                                          |
| `apps/server/src/device/EasDeviceHost.ts`           | EAS 托管主机实现（`make` :155），依赖 `ExpoApi`（`ExpoApi.ts` + `ExpoApi.graphql`）。`resolveSavedExpoCredential`（:150）。                                                                                                                                                                                                                                |
| `apps/server/src/device/SimlockDeviceHost.ts`       | Simlock 网关主机实现（`make` :241）。`machineSimlockToken`（:164）、`resolveSimlockToken`（:177）、`describeGatewayFailure`（:195）、`simlockIdentity`（:215）。                                                                                                                                                                                           |
| `apps/server/src/device/sshDeviceScript.ts`         | 通过 SSH 下发安装脚本；脚本里内联 hub 与 agent 的版本（:29）。                                                                                                                                                                                                                                                                                             |
| `apps/server/src/device/DeviceActions.ts`           | 设备动作执行：`runDeviceAction`（:181）、`readDeviceDetail`（:470）。                                                                                                                                                                                                                                                                                      |
| `apps/server/src/device/DeviceHubOperations.ts`     | `makeDeviceHubOperations`（:78）——对 hub 的操作集合。                                                                                                                                                                                                                                                                                                      |
| `apps/server/src/device/AgentDeviceTarget.ts`       | agent 在设备上的目标描述：`agentDeviceConfigPath`（:35）、`agentDeviceSession`（:45）、`writeAgentDeviceConfig`（:48）、`releaseAgentDeviceSession`（:79）。                                                                                                                                                                                               |
| `apps/server/src/device/AgentDeviceShim.ts`         | 设备端的 shim 脚本生成。`SHIM_DIR = "device/bin"`、`TARGETS_DIR = "device/targets"`（:8-9）；`quoteShell`（:13）做 shell 转义；`ensureAgentDeviceShim`（:259）、`bindAgentDeviceLauncher`（:273）、`pruneAgentDeviceLaunchers`（:288）、`agentDeviceCloseOutcome`（:306）。                                                                                |
| `apps/server/src/device/mjpegStillFrame.ts`         | 设备画面的 MJPEG 单帧抓取。                                                                                                                                                                                                                                                                                                                                |
| `apps/server/src/device/DeviceToolchain.test.ts` 等 | 版本与维护行为的测试。                                                                                                                                                                                                                                                                                                                                     |

## 3. 关键流程

### 3.1 把设备主机抽象成一个接口

`DeviceHost`（:190）是统一的端口：`ensureReady` / `ensureAgentReady` 接收一个 `onPhase` 回调，向 UI 汇报"安装中 / 启动中"两个阶段与可选细节；`platformAvailability`（:197）回答"这个主机支持哪些平台"。四种实现（Local / Ssh / Eas / Simlock）都填这一个接口，所以上层完全不需要知道设备在哪台机器上。

`stop` 的语义被明确区分（:210 的注释）：**只停辅助进程，设备本身继续运行，因为设备是用户自己的**。`stopAgent` 才是停 agent 端。

### 3.2 工具安装与版本

设备主机上需要两个工具：`expo-device-hub`（设备 hub）与 `agent-device`（设备端 agent）。版本来自 `deviceToolVersions.json`（`DeviceToolchain.ts` 读，`DEVICE_HUB_VERSION` :16）。安装脚本 `sshDeviceScript.ts` 把目标版本内联进脚本（:29），落盘时写 `.install-complete` 标记（见 `sshDeviceScript.test.ts:269`），用于判断是否需要重装。维护时 `deviceToolMaintenance.ts:146` 按包名与目标版本 prune 掉旧版本。

### 3.3 设备代理

`DeviceHubProxy.ts` 挂在 `/api/device-hub/*`（:270）。它自己实现上游 WS 构造（:89），因为默认的 WS 客户端不满足 hub 的握手要求；转发时把前缀裁掉（:200）。这一层让"移动端 App 连服务器"和"服务器连设备"变成一条对称的链路。

### 3.4 agent 跑在设备上

1. `AgentDeviceTarget.agentDeviceSession`（:45）用 `threadId + hostId + deviceId` 生成会话标识；`writeAgentDeviceConfig`（:48）把配置写到设备侧，`releaseAgentDeviceSession`（:79）释放。
2. `AgentDeviceShim` 生成设备端脚本：`SHIM_DIR`/`TARGETS_DIR`（:8-9）是落点，`quoteShell`（:13）负责引号转义（路径里可能有空格与单引号）。`ensureAgentDeviceShim`（:259）确保 shim 就位，`bindAgentDeviceLauncher`（:273）绑定启动器，`pruneAgentDeviceLaunchers`（:288）清理陈旧启动器。
3. `DeviceService.agentTarget`（:195）与 `agentLauncher`（:212）把这条链路接进线程编排。

## 4. 对外接口

- **WS 方法**：设备列表、配置、动作、截图等；scope 以 `terminal:*` 与设备相关 scope 为准（见 `auth/RpcAuthorization.ts`）。
- **HTTP**：`/api/device-hub/*`（`DeviceHubProxy.ts:270`）是给设备端 hub 反向连回来的代理入口。
- **设备面板**：移动端 App 的 Device 面板通过这些接口工作；配合 `test-t3-mobile` skill 做端到端验证。
- **MCP / CLI**：设备相关能力主要经由 `DeviceActions` 与 `DeviceService`，由 agent 通过服务方法触达。

## 5. 约束与陷阱

- **原生工具版本必须匹配**：`DEVICE_HUB_VERSION`（`DeviceToolchain.ts:16`）与设备端脚本内联的版本（`sshDeviceScript.ts:29`）必须一致，否则设备连不上或行为错乱。
- **设备工具链有原生依赖**：`node-pty` 之外还有 Expo/设备端二进制，升级路径要通过 `deviceToolMaintenance` 而不是手动替换文件。
- **停止语义要分清**：`stop` 不停设备（用户拥有设备），`stopAgent` 停 agent 端。混淆会导致"关掉面板设备就消失"这类误伤。
- **shell 转义不能省**：`AgentDeviceShim.ts:13` 的 `quoteShell` 处理路径中的空格与单引号；生成脚本时绕过它会在含空格路径上直接坏掉。
- **EAS 主机依赖外部服务与凭证**：`EasDeviceHost` 依赖 `ExpoApi` 与已保存的 Expo 凭据（:150），凭证缺失时的失败要与设备本身的问题区分开。
- **Simlock 网关失败要可诊断**：`describeGatewayFailure`（:195）专门描述网关失败原因，`simlockIdentity`（:215）解析身份。
- **代理路径裁剪要精确**：`DeviceHubProxy.ts:200` 裁掉前缀，前缀写错会让上游收到错误路径。
- **设备端工具会被 prune**：`deviceToolMaintenance.ts:146` 按版本裁剪，手工放进 `tools/` 的东西可能被清掉。

## 6. 与其他线的关系

<!-- related -->

> 相关线：[01 服务器生命周期](./01-server-lifecycle.md) · [02 WebSocket RPC](./02-transport-ws.md) · [03 HTTP 传输](./03-transport-http.md) · [05 线程与运行](./05-thread-run.md) · [06 Provider](./06-provider.md) · [17 项目与终端](./17-project-terminal.md)

- **01 服务器生命周期线**：`DeviceService` 的 `shutdown`（`DeviceService.ts:232`）在服务器停机时被调用。
- **02 WebSocket RPC 线**承载设备状态与动作。
- **03 HTTP 传输线**挂载 `/api/device-hub/*` 代理。
- **05 线程与运行线**：线程可以把 provider 跑在设备上（`agentTarget` / `agentLauncher`），与 06 Provider 线交叉。
- **17 项目与终端线**共享"外部进程/工具安装"的模式（版本固定 + 安装标记 + prune）。
