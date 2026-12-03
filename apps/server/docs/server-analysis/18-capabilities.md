# 18. 辅助能力线

> 一句话定位：围绕"会话之外的杂项能力"——语音、标题/摘要生成、浏览器预览、Issue 跟踪、诊断分诊、用户反馈、资源与附件、快捷键、环境身份。

## 1. 这条线负责什么

这些能力彼此独立，但有一个共同特征：**它们都不是主链路（编排 → provider → 线程）**，却各自有完整的服务、错误语义和对外接口。放在一条线里讲，是因为它们共享同一套"服务 + 传输适配"的写法。

- **语音（speech）**：本地或云端的语音合成 / 转写，带模型下载与体积上限。
- **文本生成（textGeneration）**：标题生成、摘要等"用 provider 做一件小事"的场景，与主 provider 解耦。
- **浏览器预览（preview）**：给 agent 一个受控的无头浏览器，附带 Linux 上的沙箱/AppArmor 处理。
- **Issue 跟踪（issue）**：连接 Linear / Jira，读取与更新 issue。
- **分诊（triage）**：给"帮我排查问题"这类请求准备上下文与提示词。
- **反馈（feedback）**：用户提交反馈，附带自动脱敏。
- **资源与附件（assets）**：静态资源、图片与附件的上传/访问/签名。
- **快捷键（keybindings）**：服务器侧的按键绑定配置。
- **环境身份（environment）**：这台服务器的稳定身份与直连端点。
- **代码评审（review）**：给 PR 提供评审上下文。

## 2. 关键文件

| 文件路径                                                                                                           | 作用                                                                                                                                                                                                                                                                                                                                                                                              |
| ------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `apps/server/src/speech/SpeechService.ts`                                                                          | 语音服务（:137，`layer` :989）。`MAX_SPEECH_BYTES`（:47）限制响应体积；错误按原因拆开：`SpeechInvalidAudioError`（:50）、`SpeechOperationError`（:80）、`SpeechUnsupportedPlatformError`（:89）、`SpeechBusyError`（:94）、`SpeechModelNotFoundError`（:98）、`SpeechDownloadCancelledError`（:103）。`decodeSpeechPcm`（:55）把 PCM 字节解成 `Float32Array`。                                    |
| `apps/server/src/speech/CloudSpeech.ts`                                                                            | 云端语音（`CloudSpeech` 服务 :107），走 `SecretResolver` 取凭证。                                                                                                                                                                                                                                                                                                                                 |
| `apps/server/src/speech/native.ts`                                                                                 | 原生语音 worker（`__speech-worker` 子命令的落点）。                                                                                                                                                                                                                                                                                                                                               |
| `apps/server/src/textGeneration/TextGeneration.ts`                                                                 | 文本生成服务（:40），接口是 `ProviderTextGeneration`。                                                                                                                                                                                                                                                                                                                                            |
| `apps/server/src/textGeneration/TextGenerators.ts`                                                                 | 按 provider 路由到具体实现（`TextGenerators` 服务 :31，`make` :60）。                                                                                                                                                                                                                                                                                                                             |
| `apps/server/src/textGeneration/ClaudeTextGeneration.ts`、`CodexTextGeneration.ts`、`AntigravityTextGeneration.ts` | 各 provider 的实现（:128 / :92 / :107）。`isAntigravityTextGenerationAvailable`（:72）先判断可用性。                                                                                                                                                                                                                                                                                              |
| `apps/server/src/textGeneration/TranscriptionPostProcessing.ts`                                                    | 转写后处理的提示词构造（:4）。                                                                                                                                                                                                                                                                                                                                                                    |
| `apps/server/src/preview/PreviewBrowserHost.ts`                                                                    | 无头浏览器宿主。`SETUP_SUBCOMMAND = "browser setup"`（:8）、`NO_SANDBOX_SIGNATURE = "No usable sandbox"`（:10）、`sandboxDisabled`（:14）、`APPARMOR_PROFILE_PATH = "/etc/apparmor.d/t3-chrome-headless-shell"`（:19）、`APPARMOR_PROFILE`（:22）、`DEBIAN_PACKAGES`（:34）。错误：`PreviewBrowserSandboxError`（:54）、`PreviewBrowserLibrariesError`（:63）、`PreviewBrowserRootError`（:73）。 |
| `apps/server/src/preview/DesktopBrowserChannel.ts`                                                                 | 桌面端浏览器通道（`DesktopBrowserChannel` 服务 :39），`DesktopTabKey`（:32）标识一个标签页。                                                                                                                                                                                                                                                                                                      |
| `apps/server/src/preview/PreviewAgentActivity.ts`                                                                  | 预览活动状态——与运行编排共享同一个实例（见 `runtimeLayer.ts` 里 `PreviewAgentActivity.layer` 的复用）。                                                                                                                                                                                                                                                                                           |
| `apps/server/src/issue/IssueTrackerRegistry.ts`                                                                    | 追踪器注册表（服务 :16，`fromTrackers` :28）。                                                                                                                                                                                                                                                                                                                                                    |
| `apps/server/src/issue/IssueTrackerHostLive.ts`                                                                    | 真实追踪器宿主。`issueTrackerSecretName`（:21）、`encodeIssueTrackerCredential`（:43）、`decodeIssueTrackerCredential`（:49）——凭证以二进制编码存放。                                                                                                                                                                                                                                             |
| `apps/server/src/issue/IssueTrackerConnections.ts`                                                                 | 连接管理（服务 :40）。                                                                                                                                                                                                                                                                                                                                                                            |
| `apps/server/src/issue/IssueService.ts`                                                                            | Issue 服务（:196），`trackerDetail`（:104）把追踪器错误转成可展示的细节。                                                                                                                                                                                                                                                                                                                         |
| `apps/server/src/issue/linkedThreads.ts`                                                                           | `listLinkedIssueThreads`（:15）——issue 与线程的关联。                                                                                                                                                                                                                                                                                                                                             |
| `apps/server/src/triage/TriageService.ts`                                                                          | 分诊服务（:31）；`pickSourceRef`（:52）从 `ls-remote` 输出里挑一个源码 ref。                                                                                                                                                                                                                                                                                                                      |
| `apps/server/src/triage/triagePrompt.ts`                                                                           | `TRIAGE_PLAYBOOK`（:5）——一份写给模型看的排查手册；`buildTriageLaunchPrompt`（:175）、`buildTriageAppPrompt`（:183）、`buildTriageSeedPrompt`（:186）、`buildTriageContext`（:297）。                                                                                                                                                                                                             |
| `apps/server/src/triage/triageSession.ts`                                                                          | `describeServerProcess`（:23）、`triageSourceCacheDir`（:41）、`writeTriageSession`（:48）。                                                                                                                                                                                                                                                                                                      |
| `apps/server/src/feedback/FeedbackStore.ts`                                                                        | 反馈存储（服务 :65）。`FeedbackCard`（:45）、`UnpromptedReport`（:54）、`allowedBy`（:92）决定谁能提交。                                                                                                                                                                                                                                                                                          |
| `apps/server/src/feedback/scrubFeedback.ts`                                                                        | 反馈文本脱敏：`scrubFeedbackText`（:79）、`scrubFeedback`（:126）。                                                                                                                                                                                                                                                                                                                               |
| `apps/server/src/feedback/FeedbackTrace.ts`                                                                        | 反馈附带的会话轨迹：`FEEDBACK_TRACE_ITEM_TYPES`（:12）、`feedbackTraceWindow`（:62）、`buildFeedbackTrace`（:69）。                                                                                                                                                                                                                                                                               |
| `apps/server/src/feedback/FeedbackReport.ts`                                                                       | `FEEDBACK_TRACE_TURNS = 5`（:11）、`FeedbackInput`（:25）。                                                                                                                                                                                                                                                                                                                                       |
| `apps/server/src/assets/AssetAccess.ts`                                                                            | 资源访问。`ASSET_ROUTE_PREFIX = "/api/assets"`（:77）、`readMcpAppHtml`（:258）——MCP App 的 HTML 也要走资源校验。                                                                                                                                                                                                                                                                                 |
| `apps/server/src/assets/AssetSigner.ts`                                                                            | 资源访问签名（服务 :8），用 `PayloadSigner.make("asset-access-signing-key")`（:13）。                                                                                                                                                                                                                                                                                                             |
| `apps/server/src/assets/AttachmentUpload.ts`                                                                       | 附件上传。`ATTACHMENT_UPLOAD_ROUTE_PREFIX = "/api/attachments/upload"`（:36）、`issueAttachmentUploadUrl`（:67）、`validateAttachmentUploadToken`（:120）、`storeAttachmentUpload`（:150）、`deletePendingAttachment`（:270）。                                                                                                                                                                   |
| `apps/server/src/assets/MediaFile.ts`                                                                              | 媒体文件读取：`realPathWithoutNativeResolver`（:48）、`openMediaFile`（:51）、`mediaFileRevision`（:101）、`readFileRevision`（:105）、`readMediaFileHeader`（:110）、`statMediaFile`（:120）、`streamMediaFile`（:130）——支持按区间流式返回。                                                                                                                                                    |
| `apps/server/src/assets/NativeAppIconResolver.ts`、`icns.ts`                                                       | 原生应用图标解析与 macOS `.icns` 处理。                                                                                                                                                                                                                                                                                                                                                           |
| `apps/server/src/assets/WorkspacePreviewRevisions.ts`、`sourceControlMediaResponse.ts`                             | 工作区预览版本号、源码托管里的媒体响应。                                                                                                                                                                                                                                                                                                                                                          |
| `apps/server/src/keybindings.ts`                                                                                   | 快捷键服务（`Keybindings` 服务 :218，`layer` :797），`ResolvedKeybindingFromConfig`（:48）。                                                                                                                                                                                                                                                                                                      |
| `apps/server/src/environment/ServerEnvironment.ts`                                                                 | 服务器环境身份（`ServerEnvironment` :47、`ServerEnvironmentIdentity` :55），`ServerEnvironmentIdPersistenceError`（:31）。                                                                                                                                                                                                                                                                        |
| `apps/server/src/environment/DirectEndpoints.ts`                                                                   | 直连端点解析（服务 :40），`resolveBoundEndpoints`（:61）、`readIsolatedLinuxBridges`（:110）。                                                                                                                                                                                                                                                                                                    |
| `apps/server/src/review/ReviewService.ts`                                                                          | 代码评审服务（:31，`layer` :154）。                                                                                                                                                                                                                                                                                                                                                               |

## 3. 关键流程

### 3.1 语音：能力有限制，错误分得细

`SpeechService`（:137）既做合成也做转写，模型可能需要本地下载。错误被拆成六类，每一类对应不同的用户动作：

- `SpeechInvalidAudioError`（:50）——输入音频不合法；
- `SpeechUnsupportedPlatformError`（:89）——当前平台不支持；
- `SpeechBusyError`（:94）——正在忙；
- `SpeechModelNotFoundError`（:98）——模型缺失；
- `SpeechDownloadCancelledError`（:103）——下载被取消；
- `SpeechOperationError`（:80）——兜底。

`MAX_SPEECH_BYTES`（:47）是响应体积上限；`decodeSpeechPcm`（:55）说明返回的是裸 PCM 而不是容器格式——流式播放因此不需要解码器。

### 3.2 文本生成：标题等"小事"走独立 provider 通道

`TextGenerators`（:31）按 provider 分派到 `ClaudeTextGeneration` / `CodexTextGeneration` / `AntigravityTextGeneration`。`isAntigravityTextGenerationAvailable`（:72）说明"不可用"是一个需要单独判断的状态，而不是调用后报错。

这条线被 **05 线程与运行线** 的 `ThreadTitleRegenerationService` 使用——标题重生成有自己的一条通道（`runtimeLayer.ts` 里 `TextGeneration.layer` 被单独 provide），不占用主 provider 会话。

### 3.3 浏览器预览：沙箱是产品要求，不是可选项

`PreviewBrowserHost.ts` 里有一整套 Linux 适配：

- `NO_SANDBOX_SIGNATURE = "No usable sandbox"`（:10）——识别"没有可用沙箱"的浏览器输出；
- `sandboxDisabled`（:14）检测环境变量里的降级开关；
- `APPARMOR_PROFILE_PATH`（:19）与 `APPARMOR_PROFILE`（:22）——为 headless Chrome 写 AppArmor profile，让它能用沙箱；
- `DEBIAN_PACKAGES`（:34）——需要安装的系统依赖；
- `SETUP_SUBCOMMAND = "browser setup"`（:8）——由 CLI 触发的准备流程。

三个错误类分别对应：沙箱不可用（:54）、依赖库缺失（:63）、以 root 运行（:73）。

### 3.4 Issue 跟踪：凭证与错误是两个重点

`IssueTrackerHostLive.ts` 的 `encodeIssueTrackerCredential`（:43）/ `decodeIssueTrackerCredential`（:49）说明凭证不是明文存的；`issueTrackerSecretName`（:21）把它接到密钥系统。`IssueService.trackerDetail`（:104）把追踪器原始错误转成用户能看懂的一段说明——原始错误可能包含请求 URL 与凭证。

### 3.5 分诊：给模型的 playbook

`triage/triagePrompt.ts` 的 `TRIAGE_PLAYBOOK`（:5）是**写给模型看的文本**——按 `evals/README.md` 的规则，这类文本属于 model-facing 内容，改动会影响模型行为，应该跑对应的 eval。`buildTriageContext`（:297）组装上下文，`pickSourceRef`（`TriageService.ts:52`）从 `ls-remote` 输出里选一个 ref 作为源码基准。

### 3.6 反馈：先脱敏再存储

`FeedbackStore`（:65）存反馈卡片；`allowedBy`（:92）判断提交者是否有资格；`scrubFeedbackText`（:79）/ `scrubFeedback`（:126）在**入库前**脱敏；`buildFeedbackTrace`（`FeedbackTrace.ts:69`）附上最近若干轮上下文，窗口由 `feedbackTraceWindow`（:62）控制，`FeedbackReport.ts:11` 的 `FEEDBACK_TRACE_TURNS = 5` 是默认值。

### 3.7 资源与附件：三段式上传

1. `issueAttachmentUploadUrl`（`AttachmentUpload.ts:67`）签发带 token 的上传 URL；
2. `validateAttachmentUploadToken`（:120）校验；
3. `storeAttachmentUpload`（:150）落盘；未使用的上传由 `deletePendingAttachment`（:270）清理。

读取侧 `MediaFile.ts` 提供按区间流式读取（`streamMediaFile` :130）与版本号（`mediaFileRevision` :101 / `readFileRevision` :105）——版本号用于缓存失效。`AssetAccess.ts` 的 `readMcpAppHtml`（:258）提醒：**MCP App 的 HTML 同样要走资源访问校验**。

### 3.8 环境身份

`ServerEnvironment`（:47）与 `ServerEnvironmentIdentity`（:55）给这台服务器一个稳定身份（`ServerEnvironmentIdPersistenceError` :31 处理持久化失败）。`DirectEndpoints.resolveBoundEndpoints`（:61）与 `readIsolatedLinuxBridges`（:110）负责"客户端直连这台机器"的端点解析。

## 4. 对外接口

- **WS 方法**：语音、预览、issue、反馈、快捷键、环境信息各有对应方法；scope 分布见 `auth/RpcAuthorization.ts`。
- **HTTP**：`/api/assets`（`AssetAccess.ts:77`）、`/api/attachments/upload`（`AttachmentUpload.ts:36`）、语音流路由（`speechStreamRouteLayer`，挂在 `server.ts` 的 `layerMakeRoutes`）、预览隧道（`PreviewTunnel.routeLayer`）、`t3 browser` 相关的 CLI（`cli/browser.ts`）。
- **CLI**：`t3 browser`（含 `browser setup`，`PreviewBrowserHost.ts:8`）、`t3 triage`（`cli/triage.ts`）、`t3 feedback`（`cli/feedback.ts`）、`t3 theme`（`cli/theme.ts`）。
- **MCP**：`PreviewAutomationBroker`（在 09 线）让 agent 驱动预览浏览器。
- **contracts**：`packages/contracts/src/speech.ts`、`issue.ts`、`preview.ts`、`previewAutomation.ts`、`review.ts`、`agentFeedback.ts`。

## 5. 约束与陷阱

- **model-facing 文本改动要跑 eval**：`TRIAGE_PLAYBOOK`（`triagePrompt.ts:5`）、语音后处理提示词（`TranscriptionPostProcessing.ts:4`）都是给模型看的；按 `evals/README.md`，改这类文本前先读它并跑它指定的 eval。
- **反馈入库前必须脱敏**：`scrubFeedback.ts` 是入库前的闸门，不是导出时的。
- **资源访问是签名的**：`AssetSigner`（:8）用独立密钥；新增资源类型时必须走 `AssetAccess`，不要直接暴露文件路径。
- **MCP App 的 HTML 也要校验**（`AssetAccess.ts:258`）——它是外部提供的 HTML。
- **浏览器沙箱不能静默降级**：`NO_SANDBOX_SIGNATURE`（:10）与三个错误类说明"沙箱不可用"必须是显式错误，不是悄悄关掉沙箱继续跑。
- **语音响应是裸 PCM**：`decodeSpeechPcm`（:55）意味着客户端要自己处理字节流；换格式会同时改客户端。
- **预览浏览器与桌面浏览器是两个通道**：`PreviewBrowserHost`（agent 用）与 `DesktopBrowserChannel`（桌面端）不要混用。
- **Issue 凭证要编码存放**：`encodeIssueTrackerCredential`（:43）/ `decodeIssueTrackerCredential`（:49），同时 `trackerDetail`（:104）负责把原始错误脱敏后再展示。
- **环境身份持久化失败要有明确错误**：`ServerEnvironmentIdPersistenceError`（:31），不要降级成"每次启动随机 id"。

## 6. 与其他线的关系

<!-- related -->

> 相关线：[03 HTTP 传输](./03-transport-http.md) · [05 线程与运行](./05-thread-run.md) · [09 MCP 工具面](./09-mcp-tools.md) · [10 认证授权](./10-auth.md) · [13 VCS 与 PR](./13-vcs-pr.md) · [15 可观测性](./15-observability-telemetry.md)

- **05 线程与运行线**使用 `TextGeneration`（标题重生成）与 `PreviewAgentActivity`（预览活动）。
- **09 MCP 工具面线**使用 `PreviewAutomationBroker` 与 `AssetAccess.readMcpAppHtml`。
- **10 认证授权线**提供语音云端凭证（`SecretResolver`）与 issue tracker 凭证（`issueTrackerSecretName`）。
- **03 HTTP 传输线**挂载 `/api/assets`、`/api/attachments/upload`、语音流与预览隧道。
- **13 VCS 与 PR 线**与 `issue/`、`review/` 在"PR ↔ issue"上交叉（`packages/contracts/src/pullRequestReviewGuide.ts`、`PullRequestReviewGuides`）。
- **15 可观测性与遥测线**消费这些能力产生的日志与指标。
