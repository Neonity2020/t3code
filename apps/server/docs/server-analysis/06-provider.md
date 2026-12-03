# 06. Provider 线

> Provider 线把不同 agent CLI 的安装、配置、认证和原生协议接入包装成按实例寻址、可被编排层消费的运行时。

## 1. 这条线负责什么

它负责从服务器 settings 解析 provider instance，委托 driver 创建健康状态与认证/能力信息，并把实例的 orchestration adapter 接到 v2 会话运行时；它也提供模型目录、凭证访问、安装维护和用量限制的辅助能力。启动时的实例 hydration 注入内置 drivers、host 能力、ACP registry 支持和 secret resolver（`apps/server/src/provider/ProviderInstanceRegistryHydration.ts:195-216`）。

三个概念不要混为一谈：**driver** 是某一 provider kind 的集成定义，含配置 schema、默认值和构造逻辑；**provider instance** 是 settings 中一个可单独启停、命名并配置的实体，同一 driver 可有多个实例；**adapter** 是实例暴露给 orchestration-v2 的协议边界。实例 registry 的 `getInstance/listInstances` 按 `instanceId` 寻址，adapter registry 也以 `instanceId` 查找，而不是让编排服务按 `codex`、`claudeAgent` 等名称分支（`apps/server/src/provider/ProviderInstanceRegistry.ts:35-47`、`apps/server/src/orchestration-v2/ProviderAdapterRegistry.ts:68-83`）。

## 2. 关键文件

| 文件路径                                                                                                          | 作用                                                                                                                                                                                                                                                                                                                   |
| ----------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `apps/server/src/provider/builtInDrivers.ts`                                                                      | 集中列出编译进 server 的 drivers 与 usage readers；新 driver 的发现入口之一（`apps/server/src/provider/builtInDrivers.ts:19-61`）。                                                                                                                                                                                    |
| `apps/server/src/provider/ProviderInstanceRegistryHydration.ts`                                                   | 读取 settings、构造 registry，并提供 host、secret、ACP 和 orchestration adapter 基础设施（`apps/server/src/provider/ProviderInstanceRegistryHydration.ts:180-216`）。                                                                                                                                                  |
| `apps/server/src/provider/ProviderInstanceRegistry.ts`                                                            | 管理实例生命周期、配置解码、secret 解析、available/unavailable 状态及变更流（`apps/server/src/provider/ProviderInstanceRegistry.ts:35-60`、`apps/server/src/provider/ProviderInstanceRegistry.ts:290-365`）。                                                                                                          |
| `apps/server/src/provider/ProviderOrchestrationAdapterInfrastructure.ts`                                          | 组合 adapter 创建所需的 server 侧宿主能力（`apps/server/src/provider/ProviderOrchestrationAdapterInfrastructure.ts:41-71`）。                                                                                                                                                                                          |
| `apps/server/src/provider/ProviderRegistry.ts`                                                                    | 聚合对客户端/MCP 可见的 provider 快照，负责探测刷新、模型目录和 usage limits 刷新等读侧能力（`apps/server/src/provider/ProviderRegistry.ts:62-140`）。                                                                                                                                                                 |
| `apps/server/src/orchestration-v2/ProviderAdapterRegistry.ts`                                                     | 从实例获取 adapter、打开 session，并查询实例的 driver、continuation identity 和 capabilities（`apps/server/src/orchestration-v2/ProviderAdapterRegistry.ts:68-179`）。                                                                                                                                                 |
| `apps/server/src/orchestration-v2/ProviderSessionManager.ts`                                                      | 管理 adapter session 的打开、复用、关闭、释放与活动状态（`apps/server/src/orchestration-v2/ProviderSessionManager.ts:343-354`）。                                                                                                                                                                                      |
| `apps/server/src/orchestration-v2/ProviderTurnStartService.ts`                                                    | 将一次编排 turn 的策略、上下文和消息交给已取得的 provider session（`apps/server/src/orchestration-v2/ProviderTurnStartService.ts:393-425`）。                                                                                                                                                                          |
| `apps/server/src/orchestration-v2/ProviderEventIngestor.ts`                                                       | 把 adapter 事件规范化为带 thread/run/instance 标识的领域事件并写入编排事件流（`apps/server/src/orchestration-v2/ProviderEventIngestor.ts:240-297`）。                                                                                                                                                                  |
| `apps/server/src/provider/ProviderAuthService.ts`、`ProviderCredentialStore.ts`                                   | 认证流程生命周期与 T3 托管凭证的密钥存取（`apps/server/src/provider/ProviderAuthService.ts:29-73`、`apps/server/src/provider/ProviderCredentialStore.ts:6-23`）。                                                                                                                                                      |
| `apps/server/src/provider/ProviderInstallationGate.ts`、`providerInstallation.ts`、`providerMaintenanceRunner.ts` | 安装/卸载操作、与运行中会话的互斥协调、以及 provider 更新执行（`apps/server/src/provider/ProviderInstallationGate.ts:16-30`、`apps/server/src/provider/providerMaintenanceRunner.ts:58-73`）。                                                                                                                         |
| `apps/server/src/provider/ModelManifest.ts`、`model-manifest.json`、`providerCompatibility.ts`                    | 提供离线可用的模型/兼容性元数据，并在允许时刷新远端 manifest（`apps/server/src/provider/ModelManifest.ts:110-120`、`apps/server/src/provider/ModelManifest.ts:185-207`）。                                                                                                                                             |
| `apps/server/src/provider/*UsageLimits*`、`Drivers/*Usage*`                                                       | 将 provider 原生额度数据映射/读取为公共 usage limits；用量读取是 driver 的可选扩展（`apps/server/src/provider/ProviderRegistry.ts:133-140`、`apps/server/src/provider/builtInDrivers.ts:39-61`）。                                                                                                                     |
| `packages/provider-core`、`packages/provider-acp`、`packages/provider-acp-registry`                               | `provider-core` 定义 instance/driver contracts；ACP package 按 server 子路径导出 ACP adapter/session runtime；ACP registry package 自带 registry driver（`packages/provider-core/src/server/driver.ts:44-76`、`packages/provider-acp/package.json:1-40`、`packages/provider-acp-registry/src/server/driver.ts:615`）。 |

## 3. 关键流程

### 3.1 Driver 注册与发现

Server 将内置 driver 实例放进 `BUILT_IN_DRIVERS`；registry 建立时以这组 driver 创建 `driversById`，每项 settings 记录的 `driver` 决定使用哪个 config schema 和实例构造器。未知 driver 或被 managed policy 禁止的 driver 不会静默消失，而会形成 unavailable 快照供用户解释（`apps/server/src/provider/builtInDrivers.ts:19-37`、`apps/server/src/provider/ProviderInstanceRegistryHydration.ts:200-213`、`apps/server/src/provider/ProviderInstanceRegistry.ts:290-317`）。

`ProviderRegistry` 主要面向状态快照与发现；它不是创建 session 的 driver 列表。`ProviderInstanceRegistry` 维护活实例及其 adapter。像 `provider-core` 的 server driver contract 则把通用配置、快照/refresh 和 adapter 创建约定放到包边界，具体各家行为保留在各 driver/adapter 中（`apps/server/src/provider/ProviderRegistry.ts:62-105`、`apps/server/src/provider/ProviderInstanceRegistry.ts:35-47`）。

### 3.2 Provider 实例配置与凭证

公共 `ProviderInstanceConfig` 形状是 `driver` 必填，`displayName`、`accentColor`、`environment`、`enabled`、`usageAccess`、`config` 可选；其中 `config` 是 driver 自行解码的 unknown，未知 driver envelope 可原样往返（`packages/contracts/src/providerInstance.ts:79-88`）。server hydration 从 `providerInstances` 设置构造实例，校验 driver config；无效配置、缺 driver 等会转为 unavailable，而非让整个 registry 启动失败（`apps/server/src/provider/ProviderInstanceRegistryHydration.ts:185-213`、`apps/server/src/provider/ProviderInstanceRegistry.ts:302-339`）。

环境变量或 driver config 可以引用 secret。引用值由 resolver 在实例构造/刷新时读出；已配置引用不可读时会阻断实例，避免以空凭证启动或意外继承 server 环境凭证（`apps/server/src/provider/ProviderInstanceRegistry.ts:49-59`、`apps/server/src/provider/ProviderInstanceRegistry.ts:355-365`）。T3 管理的 provider auth credential key 是 driver 与 binding id 的哈希，实际字节通过 `ServerSecretStore` 存取；binding metadata 可被多个实例共享，认证变化会协调相关实例和 session（`apps/server/src/provider/ProviderCredentialStore.ts:6-23`、`apps/server/src/provider/ProviderAuthService.ts:98-112`）。凭证生命周期不是单一存储：由 driver auth controller 决定外部 CLI 自管还是 T3 托管，具体每种 driver 的生命周期以其 auth 实现为准。

### 3.3 会话建立与事件摄取

编排侧按 `providerInstanceId` 从 `ProviderAdapterRegistryV2` 取实例 adapter；registry 在打开前可检查 manifest 兼容性，并确保认证变更期间拒绝启动或持有凭证访问许可（`apps/server/src/orchestration-v2/ProviderAdapterRegistry.ts:78-109`、`apps/server/src/orchestration-v2/ProviderAdapterRegistry.ts:110-152`）。`ProviderSessionManager` 管理 session 生命周期，turn start service 使用该 session 执行 turn；具体 adapter 收到的事件交给 `ProviderEventIngestor` 转为领域事件，事件保留 driver、instance、thread、run、raw event id 等关联信息（`apps/server/src/orchestration-v2/ProviderSessionManager.ts:343-354`、`apps/server/src/orchestration-v2/ProviderTurnStartService.ts:398-425`、`apps/server/src/orchestration-v2/ProviderEventIngestor.ts:264-297`）。

Capabilities 由 adapter 以结构化对象报告，registry metadata 返回 capabilities 和 continuation identity；编排可以据此降级不支持的动作，不应推断所有 provider 都支持相同的 fork、rollback、steering 或 permission mode（`apps/server/src/orchestration-v2/ProviderAdapterRegistry.ts:51-58`、`apps/server/src/orchestration-v2/ProviderAdapterRegistry.ts:161-179`）。这是去 provider 名称分支的主要路径；少量确属 provider 特有的语义仍由 adapter 边界或兼容性策略处理。

### 3.4 模型与能力目录

每个 driver 提供/刷新自己的模型目录；`ModelManifest` 另提供 bundled manifest 和远端缓存，用于模型目录解析及版本兼容性策略。`current` 可从磁盘缓存读取而不等待网络；远端内容需通过 schema 解码，较旧的 `updatedAt` 不覆盖当前版本（`apps/server/src/provider/ModelManifest.ts:110-120`、`apps/server/src/provider/ModelManifest.ts:185-207`、`apps/server/src/provider/ModelManifest.ts:239-277`）。兼容性检查在开 session 前可拒绝已知有问题的 provider runtime；只有 adapter 声明握手时会检查版本才跳过该预检（`apps/server/src/orchestration-v2/ProviderAdapterRegistry.ts:85-107`）。模型、能力、权限支持程度仍以 driver/adapter 的实时声明为准，manifest 不等同于运行时 capability。

### 3.5 安装与维护、usage limits

安装管理服务限定可托管安装的 provider，并校验实例及自定义 binary path；更新根据 maintenance capabilities 找可执行更新动作，再对共享同一 installation lock 的实例调用 `ProviderInstallationGate.update`，等待在途工作完成后执行（`apps/server/src/provider/providerInstallation.ts:87-125`、`apps/server/src/provider/providerMaintenanceRunner.ts:410-418`、`apps/server/src/provider/providerMaintenanceRunner.ts:559-570`、`apps/server/src/provider/ProviderInstallationGate.ts:16-30`）。driver 的安装/更新能力并不统一；不支持 one-click update 的实例会返回明确错误（`apps/server/src/provider/providerMaintenanceRunner.ts:410-418`）。

Usage limits 是独立于完整 provider 健康探测的刷新路径，显式刷新避免触发 login shell PATH、maintenance 或模型发现；adapter/usage reader 把原生额度数据映射成公共结构，并可包含重置时间。事件摄取遇到 `usage_limit` 缺少 reset time 时使用统一 fallback；不能把 quota/rate limit 混作一般失败（`apps/server/src/provider/ProviderRegistry.ts:127-140`、`apps/server/src/orchestration-v2/ProviderEventIngestor.ts:708-744`）。

## 4. 对外接口

- **WebSocket RPC**：方法名与输入/输出 schema 在 `packages/contracts/src/rpc.ts` 定义；server 在 `apps/server/src/ws.ts` 将 RPC 映射到服务。provider auth、安装方法包括 `provider.auth.*`、`provider.install.*`；provider 刷新/状态经 `server.refreshProviders` 和 provider config/status stream 暴露（`packages/contracts/src/rpc.ts:540-556`、`packages/contracts/src/rpc.ts:866-945`、`apps/server/src/ws.ts:2623-2737`、`apps/server/src/ws.ts:2854-2872`）。
- **MCP**：没有确认到通用 provider 管理或 provider 登录/安装 MCP 工具。MCP 的 `orchestrator_capabilities` 提供 provider、models、options 与 runtime modes，`delegate_task`/thread 工具据此选择实例和模型（`apps/server/src/mcp/toolkits/orchestrator/tools.ts:80`、`apps/server/src/mcp/toolkits/thread/tools.ts:159`）。
- **CLI**：没有确认到 provider 安装/认证管理命令。thread CLI 的 `--provider` 参数取 provider instance id，并要求与 `--model` 一起使用；这属于创建/选择会话的入口（`apps/server/src/cli/thread.ts:879-906`、`apps/server/src/cli/thread.ts:1009-1019`）。
- **Settings 形状**：实例映射在 `ServerSettings.providerInstances`，project override 允许按 instance id 覆盖启用状态；实例 config 的 `driver` 决定配置 schema，其余通用字段见上文（`packages/contracts/src/settings.ts:1648`、`packages/contracts/src/providerInstance.ts:79-88`、`packages/contracts/src/settings.ts:1730-1741`）。

## 5. 约束与陷阱

- 不要把 `driver` 当 `instanceId`：同 driver 可以有多个独立配置、环境变量、认证绑定和 session；跨层 wire/state 应保留 instance id（`packages/contracts/src/providerInstance.ts:14-18`、`apps/server/src/orchestration-v2/ProviderEventIngestor.ts:290-293`）。
- 编排逻辑优先询问 adapter capability，而不是按 provider 名称猜测；协议缺少的能力必须显式关闭，permission mode 只能暴露 provider 原生执行的模式（`apps/server/src/orchestration-v2/ProviderAdapterRegistry.ts:161-179`）。
- Provider health/status 探测应保持被动；usage limits 刷新也特意与完整探测分开，避免后台刷新触发登录流程或重操作（`apps/server/src/provider/ProviderRegistry.ts:133-134`）。
- Secret reference 不能在保存配置后被当成普通字符串；不可读时实例应不可用，刷新时才重新解析，支持修复 secret 后无需重启（`apps/server/src/provider/ProviderRegistry.ts:76-91`、`apps/server/src/provider/ProviderInstanceRegistry.ts:355-365`）。
- 安装更新要通过 ownership 检查和 gate；不能更新用户自定义路径、包管理器或只读安装，除非 driver 能证明它控制该安装（`apps/server/src/provider/providerInstallation.ts:118-125`、`apps/server/src/provider/ProviderInstallationGate.ts:56-65`）。
- Bundled model manifest 用于离线启动；修改它必须更新 `updatedAt`，否则新 bundled 元数据可能被旧缓存/远端版本判断覆盖（`apps/server/src/provider/ModelManifest.ts:110-120`、`apps/server/src/provider/ModelManifest.ts:230-235`）。
- Drivers 差异明显：安装策略、认证归属、模型发现、usage 文件读取都可能是可选能力；`BUILT_IN_USAGE_DRIVERS` 与全部内置 drivers 是不同集合，不能假定每个 provider 都可查询用量（`apps/server/src/provider/builtInDrivers.ts:19-61`）。

## 6. 与其他线的关系

<!-- related -->

> 相关线：[04 编排内核](./04-orchestration-core.md) · [09 MCP 工具面](./09-mcp-tools.md) · [10 认证授权](./10-auth.md) · [12 CLI](./12-cli.md)

- **Orchestration-v2**：使用 `ProviderAdapterRegistry`、`ProviderSessionManager`、`ProviderTurnStartService` 和 `ProviderEventIngestor`；编排处理通用 session/turn/event，provider 语义留在 adapter（`apps/server/src/orchestration-v2/ProviderAdapterRegistry.ts:68-83`、`apps/server/src/orchestration-v2/ProviderEventIngestor.ts:264-297`）。
- **Contracts 与客户端**：settings、provider snapshot、capabilities 的 wire schemas 位于 contracts；WS 只负责解码并调用 provider 服务，客户端通过快照/增量流获知状态（`packages/contracts/src/providerInstance.ts:79-88`、`packages/contracts/src/rpc.ts:540-556`、`apps/server/src/ws.ts:2854-2872`）。
- **MCP 与 CLI**：MCP 提供发现和任务委派入口，CLI 提供 thread 创建时的 instance/model 选择；两者消费同一个 provider registry/session 运行时，不是另一套 provider driver 系统（`apps/server/src/mcp/toolkits/orchestrator/tools.ts:80`、`apps/server/src/cli/thread.ts:879-906`）。
- **认证/secret 与 host**：provider auth 使用 server secret store、凭证绑定及当前 server 的 host 能力；实例配置中的环境覆盖在 host 侧解析，意味着本地、远程或 relay 环境实际使用的是运行 provider 的 server 所属机器（`apps/server/src/provider/ProviderCredentialStore.ts:6-23`、`apps/server/src/provider/ProviderInstanceRegistryHydration.ts:195-213`）。
- **Provider packages**：`provider-core` 的 driver contract 将 snapshot、adapter、auth 等组合进 instance；`provider-acp` 对外导出 ACP session runtime 和 adapter；`provider-acp-registry` 提供 `AcpRegistryDriver`，由 server 注册为内置 driver。更细的包内分层未在代码中确认（`packages/provider-core/src/server/driver.ts:44-76`、`packages/provider-acp/package.json:1-40`、`packages/provider-acp-registry/src/server/driver.ts:615`、`apps/server/src/provider/builtInDrivers.ts:1-18`）。
