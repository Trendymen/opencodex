# Trendymen Fork 差异与配置速查

本文件是 Trendymen Fork 相对 [lidge-jun/opencodex](https://github.com/lidge-jun/opencodex) 已 rebase 基线的唯一能力、配置与验收缺口真源。

- **当前官方基线**：`v2.100.21`（`239bfd4806d02ca832568c09a893be70cd8c67a6`）；包版本与版本源同步见 [package.json](package.json) 与 [scripts/release-version-sources.ts](scripts/release-version-sources.ts)。
- **分支与发布**：`dev` 是唯一开发与发布候选分支，发布后可继续开发；已发布状态由不可变 Fork Tag（`X.Y.Z-ben.N`，已发布 Tag 不移动）与正式 GitHub Release 确定，包版本相同不表示后续提交已发布。候选验证使用官方 `workflow_dispatch`（`ref=dev`、`lane=all`），核对同一完整 SHA 的 aggregate `ci` 与实际 checkout，不再依赖 `main` push CI。`dev-version-bump` 对 Fork `ben.N` 为显式 no-op，普通上游 stable/preview 的 pre-move 沿用官方流程。完整同步、双审与原子发布规则见 [FORK_SYNC_AUTOMATION.md](FORK_SYNC_AUTOMATION.md)。
- **文档与测试边界**：所有上游文档（含 [MAINTAINERS.md](MAINTAINERS.md)、`docs-site/`、`structure/`）保留当前官方基线原文；能力变化原地更新本文，发布记录见 Release Notes，历史材料查 Git 或 `.tmp/`。测试与 GUI suite 默认沿用官方基线，Fork 独有能力不新增专项回归，只保留版本与发布元数据必需的最小测试适配；官方测试不能视为完整覆盖 Fork 独有能力。

## 请求与工具兼容

| 能力与边界 | 实现入口 |
| --- | --- |
| **Chat Completions → GPT-6.2 前缀缓存**：经 `/v1/chat/completions` 转译（含经内部 Chat 桥接的入站，`parsed._chatCompletionsInput === true`）发往官方 ChatGPT Codex 端点（`isCanonicalOpenAiForwardProvider`）且最终模型为 `gpt-6.2-sol` 或 `gpt-6.2-astra` 的非压缩请求（`!parsed._compactionRequest`），在出站副本中移除非空顶层 `instructions` 并将其作为 `input[0]` 的 `developer` `input_text` 消息前插，使系统提示词参与 GPT-6.2 前缀缓存。原生 `/v1/responses`、`/v1/responses/compact`、无顶层 `instructions`、`parsed._rawBody` 及非官方目的地不受影响。已在 macOS 实机验证 `/v1/chat/completions` 调用 `gpt-6.2-sol` 的续轮前缀缓存命中。 | [passthrough.ts](src/adapters/openai-responses/passthrough.ts) |
| **Pool turn metadata Latin-1 转义**：仅在写回 HTTP header 时将 Pool 安装身份改写后的 turn metadata 中超出 `U+00FF` 的字符转为 JSON 转义，保留合法 Latin-1 字符及中文、emoji 与其他字段的 JSON 值，避免触发本地 `TypeError`。请求体 metadata 保持原序列化；账号身份隔离独立生效。 | [forward-transport-headers.ts](src/codex/forward-transport-headers.ts) |
| **GPT 官方订阅 23 项许可**：原生 Responses 最终发往 canonical ChatGPT Codex 时提供 23 项默认开启的处理许可（含 Direct/Pool 及新增账号，按每次最终目的地冻结评估，非官方目的地不继承父许可；第三方与转译入站不受影响）。Combo 因 Provider 413 换目标由完整原始上游正文判定（含脱敏结果为空的情况），脱敏正文只用于后续分类与交付。字段清单与私有凭据保护见下文[GPT 官方订阅 23 项许可](#gpt-官方订阅-23-项许可)。 | [codex-passthrough-contract.ts](src/fork/codex-passthrough-contract.ts)、[codex-passthrough-turn.ts](src/fork/codex-passthrough-turn.ts)、[codex-passthrough-secrets.ts](src/fork/codex-passthrough-secrets.ts)、[core-combo-failure.ts](src/server/responses/core-combo-failure.ts)、[CodexPassthroughSettings.tsx](gui/src/components/provider-workspace/CodexPassthroughSettings.tsx) |
| **原生 Responses 流式 Combo 必选工具**：实际 Codex 许可为 `synthesizeTerminalFailure: false` 时，带 `completed` 状态与 `output` 数组的真实 `response.done` 仍执行官方必选工具合同。有效 block 不被改写；`repairResponseToolCalls: false` 时不把客户端未收到的修复后名称计为履约；已观察到 hosted 工具效果等不可安全重放证据时禁止重发。 | [combo-required-tool-stream.ts](src/server/responses/combo-required-tool-stream.ts)、[passthrough-delivery.ts](src/server/responses/passthrough-delivery.ts) |
| **Canonical WS Lite 与参数清理**：仅在真实构造 canonical 上游 WS 帧时按 `bridgeLiteMetadata` 映射有效 Lite header，显式 HTTP 值优先同名 metadata，HTTP 请求体不预先合成 WS metadata。未声明 hosted-search 工具时的自动历史投影、canonical `additional_tools` 提升、citation 索引/title 修补及内部 `reasoning.enabled` 清理均受 `normalizeRequestParameters` 控制；Provider 显式 `projectResponsesLiteHostedSearchHistory` 与 input metadata 剥离保持独立。 | [passthrough.ts](src/adapters/openai-responses/passthrough.ts)、[codex-ws-request.ts](src/server/responses/codex-ws-request.ts) |
| **GPT 模型族与官方目的地判定**：分开判断 GPT 模型族、native 路由、保留别名和官方目的地；第三方托管 GPT 不等于官方服务，官方 OpenAI API Flex 共用同一目的地判定。 | [openai-model-identity.ts](src/providers/openai-model-identity.ts)、[openai-tiers-destination.ts](src/providers/openai-tiers-destination.ts) |
| **Ark / BigModel / Kimi 兼容与原生 reasoning 登记**：Ark GLM/Kimi、BigModel GLM 的 Responses schema lowering、尾部 user turn 与空 assistant 清理在出站副本运行，复用官方明文消息转换器。非 forward 路由命中 `arkKimiResponsesModels` 后，仅命中当前调用者、会话、模型、实际端点和凭据登记（条目 ID 与密文同记录配对）的 Kimi 原生 reasoning 可继续使用；主回环允许无 Relay Key 的本机客户端使用同会话已登记密文（WS 须绑定当前线程）。其他项可读内容按原位转历史消息，无可读内容则移除；上游明确拒收密文时重建优先清理。登记保存在进程内，重启、过期或淘汰后旧项按外来历史处理。 | [glm-kimi-compat.ts](src/fork/glm-kimi-compat.ts)、[kimi-reasoning-replay.ts](src/fork/kimi-reasoning-replay.ts) |
| **第三方工具 `encrypted` 清理**：普通第三方工具 schema 移除 ChatGPT 专用 `encrypted` 注解，保留同名属性与 literal；官方目的地及显式可信直接 key-auth relay 保留注解，Combo 不继承直接路由例外。清理器沿用官方逐路径副本与字段顺序，使 Chat 共享组合节点可展开，未改动 Responses 请求保持逐字节保真。 | [responses-tool-schema.ts](src/adapters/responses-tool-schema.ts)、[request-transport.ts](src/server/responses/request-transport.ts) |
| **V2 明文协作与 Kimi 碎片重组**：开启 V2 明文任务时，`arkKimiResponsesModels` 中未允许原生密文的非 forward Responses 路由会在已授权 `collaboration`（`spawn_agent`/`send_message`/`followup_task`）的 `message` 声明中要求完整明文；历史中整段匹配后端密文形态的 `message` 替换为省略标记（保留调用 ID 与结果），新返回密文形态时在 Codex 执行调用前终止响应并提示明文重发（不进续接缓存）。Kimi 将 `collaboration.spawn_agent`/`collaboration.wait_agent` 拆成无名碎片时，仅在确认同一次调用、顺序与完整 JSON 参数时重组；续接时过滤已确认失败碎片组与隔开调用及匹配结果的空助手项，桌面历史保留。 | [spawn-agent-compat.ts](src/fork/spawn-agent-compat.ts)、[kimi-plaintext-agent-guard.ts](src/fork/kimi-plaintext-agent-guard.ts)、[kimi-split-agent-call.ts](src/fork/kimi-split-agent-call.ts)、[passthrough-delivery.ts](src/server/responses/passthrough-delivery.ts) |
| **`agentMessageFormat`**：在出站副本按 `preserve`/`user_message` 处理，保留原请求与重放状态；官方目的地始终保留原生格式。未设置时 forward 鉴权在前后两次处理均采用官方原生合同，第三方显式 `user_message` 仍可转换完整可读文本/媒体；密文、未知 part 与空内容不做部分转换。 | [agent-message-format.ts](src/fork/agent-message-format.ts) |
| **多适配器进度提示**：OpenAI Chat、Google、Command Code、Anthropic、Kiro 和 Cursor 适配器在各自工具条件满足时追加进度提示，部分路径附带工具发现、补丁顺序与失败恢复提示（仅用当前可见工具）。模型 catalog 及派生缓存、原生 Responses 不自动追加，不保证模型输出可见进度；code-mode 结果回显与宿主提示沿用官方处理，代理不合成进度或自动执行补丁。 | [routed-progress-contract.ts](src/fork/routed-progress-contract.ts)、[tool-catalog-nudge.ts](src/adapters/tool-catalog-nudge.ts) |
| **`spawn_agent.fork_turns` 与 nested exec 修复**：为受支持的 `spawn_agent.fork_turns` 补字段说明，仅对当前授权工具的完成参数解包一层多余 JSON 字符串编码（重复键/未知 schema 跳过）。修复当前声明允许的 nested `functions.exec`/`web__run` 调用，保留工具身份、取消、preview/完成项与 continuation 边界，区分空成功与失败输出。 | [spawn-agent-compat.ts](src/fork/spawn-agent-compat.ts)、[nested-exec-call-repair.ts](src/responses/nested-exec-call-repair.ts)、[responses-nested-exec-call-repair.ts](src/server/responses-nested-exec-call-repair.ts) |
| **Custom tool output 与 Console Go 合并**：在官方 routed custom-tool 基础上，将 custom tool output 转为字符串，并在严格 Console Go 目的地合并可安全匹配的重复 `call_id` 输出；无调用标识的孤儿输出转用户消息时同时保留官方 item provenance 与合法具名来源标签（缺失/非法来源用官方 unknown 标记）。 | [custom-tool-output.ts](src/fork/custom-tool-output.ts)、[tool-output-recovery.ts](src/adapters/openai-responses/tool-output-recovery.ts) |

## 响应、恢复与模型配置

| 能力与边界 | 实现入口 |
| --- | --- |
| **模型级 phase 推断**：`inferResponsesMessagePhaseModels` 为显式列出的第三方原生 Responses 模型补 phase（含普通 JSON 交付），排除官方目的地与 GPT/OpenAI 模型族；宣布阶段的 `final_answer` 或缺省 phase 降为 `commentary`，由已有 phase 与后续工作/终态证据决定最终相位（失败或未完成回合不补终态 phase）。命中名单时优先使用 Fork 推断，避免两层缓冲吞掉 EOF 尾项；其他路由沿用官方 `messagePhaseInference`。 | [responses-message-phase.ts](src/fork/responses-message-phase.ts) |
| **Annotation chip**：入站改写识别的 Codex annotation 说明以请求裸指令（原生直通需 `rewriteAnnotationInstructions` 允许），输出侧去除规范指令反引号并保留代码块与其他正文（不按本轮注解数量启用，不处理跨行 code span）。 | [annotation-instructions.ts](src/fork/annotation-instructions.ts)、[annotation-directive.ts](src/responses/annotation-directive.ts) |
| **V2 故障转移到官方 OpenAI API**：Codex 订阅目标不可用时，故障转移 Combo 可把需解密的当前 V2 任务交由排在所有订阅目标之后的官方 OpenAI API 模型处理（无需 `agentTaskRecovery` 或 `allowEncryptedV2AgentTasks`）。Relay 经 HTTP/SSE 原样发密文到 `https://api.openai.com/v1/responses`，插件改写后再次核对实际 URL 与 API Key，禁止自动重定向。 | [official-openai-combo-agent-task.ts](src/fork/official-openai-combo-agent-task.ts)、[request-transport.ts](src/server/responses/request-transport.ts) |
| **Reasoning summary 投影与保留**：客户端请求 summary 时，仅对符合条件的转译适配器 content-channel reasoning 做投影（已有 summary 不重复投影，唯一序号按 32 字节计入共享 `translatorBudget`）。`openai-chat` 指向标准端口官方 xAI HTTPS 目的地时保留原始 reasoning content 并在完成前流式交付（SSE/JSON/已存重放均不投影）；原生 Responses 沿用官方 content 保真合同。`opencode-go` 预设缺省开启 `preserveResponsesReasoningContent: true`，显式 `false` 优先。 | [responses-reasoning-summary-rewrite.ts](src/server/responses-reasoning-summary-rewrite.ts)、[adapter-delivery.ts](src/server/responses/adapter-delivery.ts)、[entries-core.ts](src/providers/registry/entries-core.ts) |
| **SSE flush 与过载终态**：正常 EOF / synthetic failure tail 前 flush（reader error 与 nested-exec barrier 不承诺 flush），eager relay 按块先改写再判终态；派生错误先按通用规则与选中出站凭据脱敏再限长，保留真实 Responses terminal 及单枚 `[DONE]`。裸错误采用官方 `bare-upstream-error` 归并与分类，不加竞争 EOF 重放。关闭 `synthesizeTerminalFailure` 时，Codex 客户端的 canonical ChatGPT HTTP SSE 遇输出前确认过载且无终态正常结束，保留原错误帧并追加带 `Retry-After`（优先有效上游建议，缺省 1 秒）的 `server_is_overloaded` `response.failed`；WS 仅把无 `stream_id` 的官方无输出 `response.metadata` notice 视为安全前置帧，并对非 `completed` `response.done` 判预输出拒绝。 | [relay.ts](src/server/relay.ts)、[relay-eager.ts](src/server/relay-eager.ts)、[sse-payload-rewrite.ts](src/server/sse-payload-rewrite.ts)、[passthrough-delivery.ts](src/server/responses/passthrough-delivery.ts)、[codex-ws-exchange.ts](src/server/responses/codex-ws-exchange.ts)、[codex-overload-retry.ts](src/fork/codex-overload-retry.ts) |
| **Strict 加密任务恢复**：在官方 admission、发送预算、逻辑回合重放封存与完整响应体拒绝判定之上，支持 strict backend `NEW_TASK` / 严格子→父 `MESSAGE` 恢复（当前任务识别仅跳过尾部 `compaction_trigger`/`additional_tools`/`configuration_update`）、原生 transient 5xx 耗尽后的单次重放、父任务加密 `MESSAGE` 无密文超时提示和 `recovery_unreadable` 终局分类；strict 密文与恢复 body 不写入 continuation cache。恢复后因共享预算不足未发替代请求时还原 Pool WS 拒绝投影；固定 Pool 可选重建发送前因安装身份失效失败时保留原失败响应，取消返回 `499`。 | [encrypted-payload.ts](src/server/responses/encrypted-payload.ts)、[agent-task-recovery.ts](src/server/responses/agent-task-recovery.ts)、[passthrough-agent-task-recovery.ts](src/fork/passthrough-agent-task-recovery.ts)、[passthrough-dispatch.ts](src/server/responses/passthrough-dispatch.ts)、[agent-task-recovery.ts (类型)](src/types/agent-task-recovery.ts) |
| **自动暂停同 Provider 换号**：自动暂停后仅在凭据跳转预算允许且选中替补时，按有界错误读取保存失败响应并释放旧 body 的 pacing 槽，再发起替补；无预算、无替补或旧 body 被外部 reader 锁定时保留原响应，重建失败仍交付原失败正文。已预留跳转但物理发送准入因预算拒绝时保留官方本地 `429` 与实际账号归属。 | [account-auto-pause-recovery.ts](src/server/responses/account-auto-pause-recovery.ts)、[passthrough-dispatch.ts](src/server/responses/passthrough-dispatch.ts)、[adapter-dispatch.ts](src/server/responses/adapter-dispatch.ts) |
| **Key-auth 输出预算注入**：key-auth Responses 缺省 `max_output_tokens` 时按模型级优先于 Provider 默认值注入并按剩余上下文收紧；客户端显式值优先，forward 不注入。 | [passthrough.ts](src/adapters/openai-responses/passthrough.ts) |
| **Custom models 与保存回滚**：官方 `customModels` 上补严格校验、逐行 salvage、稳定 ID 并发合并、公开字段投影（未知 opaque 字段留内部）、`codexToolMode` API/CLI round trip 及替换发现项时保留 `pricingStatus`；仅填 Provider 和模型的旧配置参与路由校验并在加载时补稳定 ID。Provider 注册/更新（含 `setDefault: true`）与 `PUT /api/provider-context-caps` 未发布失败时恢复原 live 值，已发布错误（`ConfigWritePublishedError`）保留与磁盘一致的值。 | [custom-models.ts](src/config/custom-models.ts)、[model-routes.ts](src/server/management/model-routes.ts)、[provider-routes.ts](src/server/management/provider-routes.ts)、[provider-context-cap-routes.ts](src/server/management/provider-context-cap-routes.ts) |
| **Ark quota 与 BigModel 发现**：Ark 专用 quota 展示保留上游原文和 reset 时间并阻止自动重试，拒绝普通 overload 误判；BigModel Codex 动态发现支持 `models[].slug`。 | [ark-quota-display.ts](src/fork/ark-quota-display.ts)、[model-discovery.ts](src/providers/model-discovery.ts) |
| **独立搜索、图片与语音**：Codex Provider table 写入 `supports_standalone_web_search = true`。`/v1/alpha/search` 与独立图片接受有效 OCX Bearer（含主动带 Key 的回环请求），由配置 Pool、Direct 主账号（遵循等待期限）或独立后端转发；已知第三方模型经 ChatGPT 转发独立搜索时可使用 `webSearchSidecar.model`（非账号专属权限原生模型），受限 Key 须同时允许原对话路由与实际搜索模型；Direct 主账号硬锁且非 OpenAI 搜索后端就绪时，独立搜索延后 OpenAI 范围拒绝以允许路由会话改道并按实际搜索后端校验受限 Key。独立图片优先符合 Key 权限的已有图片后端，默认池发送前暂停时可回退已登录主账号。加入客户端创建的语音通话需携带 `x-opencodex-api-key`、`Authorization`（原 ChatGPT 账号 Bearer）与匹配 `chatgpt-account-id`，代理创建的语音别名继续绑定创建者 Key。 | [config-toml.ts](src/codex/inject/config-toml.ts)、[search.ts](src/server/search.ts)、[images.ts](src/server/images.ts)、[audio-live.ts](src/server/audio-live.ts) |

## 配置与开关速查

### 模型 API 辅助入口与按 Key 转换

- **`forkModelApiListener`**（默认 `{ enabled: false }`，仅接受 `enabled: boolean`；入口：[model-api-listener-config.ts](src/fork/model-api-listener-config.ts)、[model-api-listener.ts](src/fork/model-api-listener.ts)、[model-api-listener-status.ts](src/fork/model-api-listener-status.ts)、[serve-options.ts](src/server/index/serve-options.ts)、[websocket-handler.ts](src/server/index/websocket-handler.ts)）：
  - **辅助模式（auxiliary）**：主服务绑定回环且端口 `!= 10100` 时，主服务保留原管理/GUI，并在 `0.0.0.0:10100` 启同进程辅助模型入口；须先配置原生数据面 API Key/Token（admin token 不作数据凭据）。
  - **主模式（primary）**：主服务绑定非回环地址时，开启此项要求主端口为 `10100`，不再建辅助入口，保留主服务原路由、管理与鉴权行为。
  - **辅助入口边界**：仅放行经 `codexCompatibleUrl` 归一化后的 `/v1/` 原生数据面（模型发现、Responses/Compact、Chat、Messages/count、图片、音频及 WS/SSE），拒绝 `/v1/link-management`；对 GUI、管理 API、session、配对、health/readiness 和 Remote Workspace 在分发前一律返回 JSON `404`（含本机、admin 凭据和伪造 `Host`）。
  - **拓扑校验、恢复副本与状态查询**：[config.ts](src/config.ts)、[diagnostics.ts](src/config/diagnostics.ts)、[persist-unlocked.ts](src/config/persist-unlocked.ts) 与 [live-topology.ts](src/config/live-topology.ts) 在修复/降级前严格核对拓扑，非法显式配置抛 `ForkModelApiConfigurationError` 不静默关闭；保存仅影响下次启动，端口冲突直接失败不自动换口。主动读文件投影已移除的 OpenCode Free 配置时，在拓扑校验前用同一次读取的原始字节尝试保留恢复副本（passive 诊断不建副本），有效拓扑在修复后保留。`ocx status` / `ocx status --json`（保持 `schemaVersion: 1`）经同进程只读证明展示真实绑定与 `restartRequired`；无证明时 `active`/`restartRequired` 为 `null`（`inactiveReason: "unverified"`），未运行为 `not-running`，禁用为 `disabled`，主模式为 `primary-non-loopback`。
  - **直连回环与 `10100` 的 `x-opencodex-api-key` 归因与 V2 恢复**：
    - 本机直连回环主入口的 Responses、Compact 和 Responses WS 可通过 `x-opencodex-api-key` 将日志和用量归属原 Relay Key ID（保留回环准入，移除 Key 后仍可查历史用量；WS 逐轮重校指纹，ACP 保留会话按上游绑定握手主体与线程；`hasUsageKeyAttribution` 兼容筛选索引投影字段；V2 恢复仍需调用者自带原生 ChatGPT Bearer 与匹配账号，不把 Relay Key 发往上游）。
    - 本机经 `127.0.0.1:10100` 直连辅助入口且无代理转发时，Responses HTTP/WS 可用 `x-opencodex-api-key` 鉴权记账，并携带调用者原生 ChatGPT Bearer 与匹配 `chatgpt-account-id` 恢复 V2 密文（开启 `agentTaskRecovery.enabled`，Codex Desktop 保持 ChatGPT 登录和 `requires_openai_auth = true`，将 Relay Key 放入自定义 Provider 的 `http_headers` 并移除 `experimental_bearer_token`/`env_key`；发往恢复端点仅含 ChatGPT 凭据）。Codex Desktop 已实机验证经 HTTP 恢复原生 GPT 子代理发出的真实 V2 中途消息并归属原 Key ID。
- **`apiKeys[].modelConversion`**（仅辅助 `10100` 入口生效，primary 拓扑配启用非空规则拒绝启动；无 GUI 控件；入口：[model-conversion.ts](src/fork/model-conversion.ts)、[model-conversion-request.ts](src/fork/model-conversion-request.ts)）：
  - **字段与匹配**：`enabled`（默认关闭）、`rules: [{ match, exclude?, model, maxEffort }]`。`enabled: true` 且省略 `rules` 时默认采用 `[{ match: "gpt-*", exclude: ["*luna*"], model: "gpt-6.1-terra", maxEffort: "medium" }]`；`rules: []` 不转换。按顺序首条命中；`match`/`exclude` 为大小写敏感整模型名 glob（`*`/`?`，先剥离已识别 Provider/账号前缀）。
  - **覆盖范围与 effort 映射**：覆盖 Responses、Compact、Chat、Messages、Messages count 和 Responses WS（图片/音频等不变）。命中后替换目标模型、effort 上限封顶且缺失时补上限；Messages 映射 `minimal → low`、`ultra → max`、`none` 关闭 thinking 并省略 effort（保留 `output_config` 其他字段与启用中的 thinking token 预算）。主服务后续固定 effort、重定向、压缩或子代理回退仍可能覆盖。
  - **热更与单 Key 回退**：配置文件变更在下个 HTTP 请求或已连 WS 的下个独立新回合生效（进行中回合与控制/续接保持旧规则，启动时无策略也可运行时新增）。文件读取/解析失败或某 Key 规则无效时，该 Key 回退上次成功规则（无历史则透传模型与 effort 并保留鉴权与 scope，不影响其他 Key 更新）；删除 Key/策略、禁用或提供有效空规则清除旧快照。
  - **身份还原与预算**：响应协议模型字段及支持的模型 header 还原为客户端请求值，转换错误用固定文案避免泄露实际模型（保留 HTTP 状态、受支持分类与重试信息）；日志与用量记录主服务实际处理结果。启用转换的 Key 共享有界转换预算（须先读取再判匹配，排除模型也可能短暂等待或报容量错误）。

### Provider、Custom Models 与恢复配置项

| 配置项 | 默认值与行为要点 |
| --- | --- |
| `providers.<name>.agentMessageFormat` | `preserve` \| `user_message`；未设沿用目的地默认，官方目的地始终原生。API POST 省略保留现值、POST `null` 拒绝、PATCH `null` 清除。 |
| `providers.<name>.inferResponsesMessagePhaseModels` | 精确第三方模型 ID 列表（含普通 JSON），排除官方目的地与 GPT/OpenAI 族。API POST 省略保留现值、PATCH `null` 清除。 |
| `providers.<name>.defaultMaxOutputTokens` / `modelMaxOutputTokens` | key-auth Responses 缺省 `max_output_tokens` 注入（模型级 > Provider 级，客户端显式优先，forward 不注入）。有效窗口且估算余量 `> 512` 时取 `max(512, min(configured, remaining - headroom))`（`headroom` `256`–`4096`）；否则保留配置值交上游明确拒收。 |
| `customModels[].codexToolMode` | `code_mode_only` \| `shell` \| 继承（创建省略=继承，更新省略=保留，更新 `null`=清除）；CLI 使用 `--tool-mode code_mode_only\|shell\|inherit`。 |
| `webSearchSidecar.model` | 启用 `openai` 搜索后端时，为已知第三方模型经 ChatGPT 转发 `/v1/alpha/search` 指定无需账号专属权限的原生模型（如 `gpt-6.2-sol`）。 |
| `agentTaskRecovery` | 默认关闭（`enabled: false`）；默认 `model: "gpt-5.6-luna"`、`reasoningEffort: "medium"`、`cacheEntries: 200`、`retries: 0`（上限 `2`），完整 7 个可选字段见 [src/types/agent-task-recovery.ts](src/types/agent-task-recovery.ts)。已准入的 strict backend `NEW_TASK` 与严格子→父 `MESSAGE` 默认 `timeoutMs: 120000`、首字节/停滞上限 `45s`、`maxRetries: 2`（最多追加 2 次超时重试）；普通有效 Fernet 沿用官方单一 deadline（默认 `45000ms` 或配置的 `timeoutMs`），不用 `maxRetries`；`retries` 控制期限内瞬态传输重试；共享 flight 区分两类策略，取消与 `invalid_encrypted_content` 立即终止。 |

### GPT 官方订阅 23 项许可

`providers.<name>.codexPassthrough` 仅对 **原生 Responses（HTTP/SSE/WS）+ canonical ChatGPT Codex（`openai-responses` + `authMode: "forward"` + `https://chatgpt.com/backend-api/codex`）** 生效，23 项全默认 `true`（仅放行既有处理，不开启本身关闭的功能）。配置文件只接受布尔叶（删字段恢复默认）；`PATCH /api/providers?name=<name>` 按叶合并，`null` 清除覆盖（叶值恢复该叶、`localErrorPolicies: null` 清整组、`codexPassthrough: null` 清整对象）；`GET` 仅返存储覆盖。GUI 入口为 Provider 设置中的 **Official GPT subscription processing**，保存影响下个请求或下个 WS 回合。

| 分组 | 字段（相对 `codexPassthrough`） | 启用时允许的操作 / 关闭时的行为 |
| --- | --- | --- |
| **Request（6）** | `normalizeRequestParameters` | 官方参数清理、默认值、必要强制流式、未声明 hosted-search 的自动历史投影、canonical `additional_tools` 提升、citation 修补与内部 `reasoning.enabled` 清理（独立于 `projectResponsesLiteHostedSearchHistory`） |
| | `expandRequestHistory` | 按 `previous_response_id` 展开已保存续接历史 |
| | `normalizeEncryptedContent` | OCX1 解封与原生 compaction 密文身份切换规范化（关闭跳过） |
| | `snapshotSkillsCatalog` | 按既有 skills 设置应用 skills 目录快照 |
| | `rewriteAnnotationInstructions` | 将识别的 Codex annotation 说明改写为裸指令 |
| | `bridgeLiteMetadata` | 仅在构造 canonical 上游 WS 帧时映射有效 Lite header（显式 HTTP 值优先） |
| **Response（8）** | `backfillResponseFields` | 回填缺失 item ID、消息状态与文本注解（含非流式 Responses） |
| | `repairResponseToolCalls` | 已授权工具调用修复（沿用官方 namespace 规范化与未声明拒绝条件） |
| | `redactUpstreamErrors` | 通用上游错误脱敏与归一化（关闭不影响私有凭据保护） |
| | `privateSseReadDeadline` | 私有 SSE 首输出及不完整块固定 5 秒期限（关闭改用 `stallTimeoutSec`） |
| | `upstreamWsSilenceDeadline` | 官方上游 WS 等待首次响应的 90 秒静默期限（帧/pong 重置；关闭保留连接期限、ping、取消与预算） |
| | `privateErrorBodyReadDeadline` | 受保护 HTTP 错误正文固定 5 秒期限（含 pacing 重试保留正文；关闭改用 `stallTimeoutSec`，默认 300s，`0` 禁用停滞限制） |
| | `synthesizeTerminalFailure` | 缺失有效终态时合成失败（关闭仍保留 Codex HTTP SSE 预输出过载兜底、`response.done` 活动追踪与流式 Combo 必选工具检查） |
| | `normalizeHostedImages` | 托管图片结果转换及后续输入显示路径清理（关闭保留 `image_generation_call`） |
| **Headers（4）** | `synthesizeRoutingHint` | 按最终请求体生成 `x-codex-routing-hint`（关闭时 Provider 静态头优先于 caller 头） |
| | `synthesizeSessionId` | 补全缺失 `session_id` |
| | `addResponseRequestId` | 添加 `x-opencodex-request-id` |
| | `addResponseBrowserHeaders` | 添加浏览器 CORS / exposed-header 字段 |
| **Local error policies（5）** | `localErrorPolicies.resetReplayRefusal` | 关闭时不发可选重放拒绝说明与 `x-should-retry: false`（重置/超时返 502/504，仍不重放） |
| | `localErrorPolicies.requestPacingAdmission` | 关闭时跳过本次可选本地 pacing 准入 |
| | `localErrorPolicies.inputAdmissionPrecheck` | 关闭时跳过可选本地输入大小估算预检（硬上限仍生效） |
| | `localErrorPolicies.accountSoftPrecheck` | 关闭时跳过普通缓存额度/冷却预检（显式暂停、账号硬锁、重认证、信用/reserve 仍生效） |
| | `localErrorPolicies.transportErrorMapping` | 关闭时本地传输失败改用普通 502/504 而非可选 Codex 错误说明 |

**全关后仍强制保留的保护与硬边界**：

- 全关仅保留请求 JSON 值、字段存在性、未知字段与数组顺序（仍服从显式模型/Fast 路由、选中账号认证、必要传输规则及独立的 `projectResponsesLiteHostedSearchHistory`），不承诺逐字节隧道。
- **私有凭据保护不可关闭**：对实际由 OCX 注入的私有凭据（Pool/存储主账号与敏感配置头；大小写同名合并头经 `Headers` 规范化匹配后按原成员判断 caller 持有）执行 header、JSON 转义与跨 chunk 遮盖。受保护 HTTP 错误按 **64 KiB + 严格 UTF-8** 读取：合法 JSON 逐串遮盖，其他文本整体遮盖，标为 JSON 的非法体仅在不含反斜杠且整体遮盖无命中时保留，超限、解码失败或其余不安全非法 JSON 舍弃正文（Direct 默认返回仅含状态的 JSON，`redactUpstreamErrors: false` 返空体；Combo 保留状态无正文分类）。成功响应正文既非 SSE 也非 JSON 且含需保护私有值时，交付前取消上游并返回 `upstream_error_protection_failed`（已提交流则中止，不伪造成功终态）。
- **日志分离与不可绕过边界**：保护失败通过闭合 `private-*` 错误码、`local-refusal` 与 `synthetic` 归因本地；[request-log.ts](src/server/request-log.ts) 与 [log.ts](src/usage/log.ts) 持久化原始响应头 `upstreamHttpStatus`（不从最终状态反推）。真实上游错误（含 429）、`agentTaskRecovery` 失败、`model_not_allowed_for_key` 403、认证/身份、`fallback-policy` 与共享发送预算始终保留，关闭拒绝说明不增加代理重放。

### 诊断与本地安装

- **Provider 磁盘诊断**：`ocx debug provider on` 开启结构抓包（不存正文/Key/工具参数）；`ocx debug provider-text on|off`（CLI/API/GUI）独立控制脱敏文本样本（须同时开启 provider debug）。主日志与引用工件共用 **4 MiB 分组、7 天、20 GiB** 预算（淘汰先删主日志再删工件；手动清理 `provider-debug` 与 `provider-debug-artifacts` 前须停服）。`textRef`/`timelineRef` 跨平台统一使用 `/` 分隔相对路径（安全解析拒绝反斜杠），文件系统绝对路径保留本机格式；旧 home 仅收养带运行时标记的目录。入口：[debug-persistence.ts](src/fork/debug-persistence.ts)、[inbound-response-debug.ts](src/fork/inbound-response-debug.ts)、[outbound-debug.ts](src/fork/outbound-debug.ts)、[config-ownership.ts](src/lib/config-ownership.ts)。
- **本地安装（`bun run install:local [-- [--no-restart] [--force-gui]]`）**：入口 [install-local.ts](scripts/install-local.ts)、[install-local-vendor.ts](scripts/install-local-vendor.ts)、[install-local-volta.ts](scripts/install-local-volta.ts)、[transactional-install.mjs](src/update/transactional-install.mjs)。
  - **停服前**：完成安装位置、服务与 Volta 预检；未传 `--force-gui` 且 GUI 输入/产物指纹缓存与补丁校验命中时跳过 `build:gui`（仍跑 `prepare:package` 并复验字体栈与日志表格 `.logs-table-wrap{position:relative}` 补丁，覆盖主界面与 classic，日志源码保留官方定位，单独构建 GUI 不含补丁）；在目标同卷独占目录（`.ocx-local-prep-*`）并发组装生产依赖闭包（支持 `COPYFILE_FICLONE` CoW 零拷贝，排除 `devDependencies` 与 OS 噪声，拒绝敏感路径段、逃逸/循环软链及非普通条目），一次性完成包树、依赖闭包、内置 Bun、GUI 补丁与隔离 CLI `--version` 探针，不再经 `.tgz` 与两次离线 `npm install`。
  - **停服后与事务边界**：校验官方 stage 参数与唯一 `--prefix`，同卷移入 `stageRoot`（Windows 重试瞬时锁）并复验包树；沿用官方 `transactionalNpmUpdate`（同步 `mayReplacePackage` 授权、swap 后校验与适用回滚，不提供延迟提交或外部 rollback 句柄，不声明覆盖已撤回的目录身份/marker 写入保护）。仅对旧 `.ocx-transaction.json` 做只读 `lstat` 检查：存在条目或非 `ENOENT` 错误使新事务返回 `pending-existing` / `recoveryUnsafe: true`、启动恢复返回 `failed`（启动器仅警告继续），旧 marker 不自动删改，处理前须人工核查（检查后新建仍有竞态）。
  - **后续与恢复条件**：swap 成功后校验 live 身份与 GUI 补丁、同步并校验 Volta（同步自身失败使用内部补偿）、检查 launcher/CLI 并按条件处理服务、debug 与 readiness（包事务成功后的失败不自动回滚包，服务/readiness 失败不恢复 Volta）。事务失败且要求重启时，仅当 `recoveryUnsafe !== true` 且阶段为 `stage`/`verify`/`authorize`/`swap-backup` 之一或 `rolledBack: true` 才可尝试恢复原运行状态。macOS 通过单次 `plutil -extract EnvironmentVariables json` 探针检查并在缺失时原子补写 `OCX_DEBUG=1` 与 `OCX_PROVIDER_TEXT_DEBUG=1`（`--no-restart` 仅写 plist 不重载服务）。

## 维护、结构与保留边界

- **结构门禁与官方文档零差异**：所有上游文档（`MAINTAINERS.md`、`docs-site/`、`structure/`）与当前官方基线保持零差异；[scripts/structure-ssot.ts](scripts/structure-ssot.ts) 仅在未登记 `src/` 源码域检查处保留对 `src/fork/` 的 1 行门禁豁免，避免修改上游 `structure/manifest.json` 或 `structure/INDEX.md`。
- **版本序、降级与 Debian Child**：`X.Y.Z-ben.N` 先比核心版本再比修订号，同官方基线稳定版不覆盖 Fork；通过 `--version` 与 `--allow-downgrade` 显式降级时，npm/pnpm/Bun 更新子进程沿用确认目标与降级许可，最低版本 `2.97.0`（[version-policy.mjs](src/fork/version-policy.mjs)、[orchestrated-arguments.mjs](src/update/orchestrated-arguments.mjs)）。Debian 管理的 Child 更新到 `ben.N` Home 时，提示取得或构建匹配版本的 Debian 包并用包管理器安装（[child-ops-runners.ts](src/link/child-ops-runners.ts)）。
- **CI 历史对象与基线准备**：CI 的事件、job、条件、分片与预算跟随官方；[fork-prepare-release-history.cjs](.github/scripts/fork-prepare-release-history.cjs) 仅按固定 Tag/SHA 补齐缺失旧发布对象（禁 promisor 隐式补取，保持 checkout/refs/`FETCH_HEAD`），[release-evidence-policy.json](.github/scripts/release-evidence-policy.json) 单独登记 Fork 输入指纹。[prepare-fork-official-base.ts](scripts/prepare-fork-official-base.ts) 从包版本推导官方基线，核对固定官方 Release、Tag raw/peeled 与候选祖先（Ubuntu 预取 64 层，祖先检查未过先加深 64 层，仍不足再完整补取；本地对象完全匹配即复用，隔离 Git 凭据与对象库覆盖并拒 HEAD 漂移或 Tag 冲突）。
- **入站预算与 Remote Link 缺陷**：普通读取捕获 Fork 文本时，[request-decompress.ts](src/server/request-decompress.ts) 在解压与序列化测量后更新官方 `maxConcurrentInboundBodyBytes` reservation（`maxInboundBodyBytes > 256 MiB` 或携带 `Content-Encoding` 压缩正文时生效）再转移文本 lease；reservation 由 [inbound-body-admission.ts](src/server/inbound-body-admission.ts) 在响应 EOF/错误/取消后释放，文本 lease 由 [codex-passthrough-source.ts](src/fork/codex-passthrough-source.ts) 随 source 释放。Remote Link 已解析 body 先走官方限额与预算观察，仅按需额外保留一份序列化 JSON 文本；**已知缺陷**：深层合法 JSON 会在递归 `JSON.stringify` 时栈溢出并误报无效 JSON，Link WS 发布门保持关闭，开门前须修复。
- **已采用官方实现（不保留重复补丁）**：
  - `omitDisabledNativeModels` 默认关闭；Combo 页滚动由官方 [styles-combos-workspace.css](gui/src/styles-combos-workspace.css) 处理（已移除本地 Combo CSS 补丁；西班牙语界面补齐 Fork 订阅开关、日志和调试文案）；
  - 会话跟随辅助请求的调用方隔离由官方 `v2.100.16` 的 [shadow-follow-conversation.ts](src/server/responses/shadow-follow-conversation.ts) 与测试完整覆盖，重复 Fork 补丁已移除；
  - 自包含请求中 `agent_message`/`configuration_update` 的同源重放与跨 Provider 压缩恢复守卫采用官方实现（[reset-replay.ts](src/server/responses/reset-replay.ts)、[compaction-recovery.ts](src/server/responses/compaction-recovery.ts)）；
  - `v2.100.21` 按窗口主账号硬锁与路由侧改道、Ultra Fast 选号、优先包含额度、模型拒收避让、无 Key 回环搜索重放及用量来源筛选索引均采用官方实现（Fork 延迟多代理指引同步套用硬锁过滤）；
  - Antigravity Chat/Messages direct lane、Qoder keypool 预算、[fallback-policy.ts](src/routing/fallback-policy.ts)、`AgentAssertion` 认证边界（[authorization-scheme.ts](src/lib/authorization-scheme.ts)，附加断言不随 Pool 替换凭据发出）；
  - 裸上游错误 `recognizedUpstreamError`（[errors.ts](src/lib/errors.ts)）、Chat/Messages 共享错误词表（[client-error-body.ts](src/lib/client-error-body.ts)；原生 Responses 保留 Fork 本地 Kimi 确定性拒绝及 `x-should-retry: false`）；
  - 通用消息转换、Fernet multipart recovery、direct MCP 归一化、custom tool item type、分角色 Bun runtime/test-runner、官方 Chat 空 assistant 配对、[empty-assistant.ts](src/adapters/openai-responses/empty-assistant.ts) Kimi 原生端点清理、[code-mode-collab-surface.ts](src/server/responses/code-mode-collab-surface.ts) V1 协作面识别、[opengateway-input.ts](src/adapters/openai-responses/opengateway-input.ts) 精确工具投影，以及 [picker-listener.ts](src/claude/intercept/picker-listener.ts) 上传拒绝/有界 linger（Fork 保留无 body H1 400/503 同 socket 复用等行为）。
- **仍保留的窄边界与平台修补**：
  - **GPT-6.2 目录迁移**：[metadata.ts](src/codex/catalog/metadata.ts) 仅升级字段符合历史模板的旧回退 Astra/Sol 条目，并按当前 WS 配置写入字段。
  - **Responses / Combo 接线与重建不变量**：[core-pipeline.ts](src/server/responses/core-pipeline.ts)、[core-combo.ts](src/server/responses/core-combo.ts)、[core-lifetime.ts](src/server/responses/core-lifetime.ts)、[request-prepare.ts](src/server/responses/request-prepare.ts) 与 [combo-adapter-preflight.ts](src/fork/combo-adapter-preflight.ts) 在早退、预检、lease 包装、retention 与 canonical 重建（[codex-passthrough-request.ts](src/fork/codex-passthrough-request.ts)、[codex-passthrough-fetch.ts](src/fork/codex-passthrough-fetch.ts)、[fetch-helpers.ts](src/server/responses/fetch-helpers.ts)）中保留实际订阅许可、本地失败/重放标记、`replayThreadId`/`replayOwnerKey`、plaintext V2 与 native reasoning retention 选择，仅重放已获准的恢复替换项（不回灌整份旧输入）。[transport.ts](src/adapters/openai-responses/transport.ts) 保留 routing hint 转发与 `normalizeEncryptedContent` 控制；原生 reasoning 未知来源 opaque 内容不因同项正文被清理。
  - **决策模型、冷却与账号核验**：恢复加密任务前与重选路前拒绝 Command Code System One 决策模型（[command-code-decision-refusal.ts](src/server/responses/command-code-decision-refusal.ts) 返回 `404 model_not_found`）；Codex Pool 主账号 429 按实际请求模型额度组查询账号冷却；发送前确认选中 Pool 账号仍在当前配置并允许继承 Provider 出口（[core-codex-account.ts](src/server/responses/core-codex-account.ts)、[ws-upstream.ts](src/server/responses/ws-upstream.ts)）。
  - **WS 终态与活跃追踪**：关闭终态合成时，[codex-passthrough-response.ts](src/fork/codex-passthrough-response.ts) 按每个响应的首个原样终态结算且合法后继独立结算；原始 `response.done` 工具快照继续进入 [websocket-activity.ts](src/codex/websocket-activity.ts)（等客户端回传前不按 idle 回收）；预输出拒绝的 [codex-ws-wire.ts](src/server/responses/codex-ws-wire.ts) 可越过单次慢请求限制并保留上游禁止重放判定；转译 Combo compact 产出正文后沿用官方缓冲/静默期限（首段前保等待/取消与 nested exec 修复）。关闭 `resetReplayRefusal` 时的错误网关映射见 [passthrough-error.ts](src/server/responses/passthrough-error.ts) 与 [codex-passthrough-local-errors.ts](src/fork/codex-passthrough-local-errors.ts)。
  - **UI 与目录细节**：AGY profile 收窄推理档位时直接应用设置或只改上下文保留已保存默认档位（[ModelSettingsDialog.tsx](gui/src/components/ModelSettingsDialog.tsx)）；旧日志缺细分原因时按 HTTP 状态显示并保留恢复说明（[Logs.tsx](gui/src/pages/Logs.tsx)）；自定义模型保留上游 AGY 推理档位投影与 `pricingStatus` 缺省继承（[routed-gather.ts](src/codex/catalog/routed-gather.ts)）。
  - **平台专项修补**：Windows 桌面路由解锁以其他可用 Provider 推理额度为准（[routed-capacity.ts](src/codex/desktop-compatibility/routed-capacity.ts)）；Windows 原生账号协调打开 SQLite 前等待已登记重叠 ACL 并在同回合加固锁文件（[native-main-claim.ts](src/codex/native-main-claim.ts)）；macOS Antigravity ACP 进程树回收（[process.ts](src/adapters/agy-acp/process.ts)）在 `kill(-pid, SIGKILL/0)` 遇短暂 `EPERM`（进程组仅剩僵尸进程）时向 leader 发 `SIGKILL` 并轮询至 `ESRCH`（上游 `v2.100.17` `#9431` 仅改测试未改 `reapProcessTree` 生产代码，故保留）。
  - **删除红线**：删除剩余 Fork 补丁须证明官方代码与测试等价；旧 allowlist、Spark 专属规则、动态 Fork runner 和旧全局滚动 CSS 补丁不恢复。

## 验收缺口

以下场景尚未完成实机或端到端验收（官方测试、构建与审查不替代实机验收）：

- **GPT-6.2 前缀缓存**：`/v1/chat/completions` 调用 `gpt-6.2-sol` 已在 macOS 完成单次续轮命中实机验收；`gpt-6.2-astra` 及其他经内部 Chat 桥接入站的真实前缀缓存命中仍待实机验收。
- **官方订阅、App 与账号切换**：23 项许可各项开关组合、真实 GPT 官方订阅与 Codex App 端到端行为、真实 Pool 账号切换、独立搜索的 Codex App 界面表现，以及原生直通 annotation 的客户端渲染，均待实机验收。
- **加密任务与 Reasoning 边界**：真实 backend ciphertext 恢复、原生 reasoning 合成事件未统一重分配 `sequence_number`、`opencode-go` Provider 级 reasoning 保留的逐模型验证、DeepSeek 400 与清空正文的 live 复现，仍待验证。
- **辅助入口与热更**：`forkModelApiListener` 的部署运行态、外部设备连通、付费 Provider 访问、主回环直连归因运行服务验收，以及 `apiKeys[].modelConversion` 在运行服务中的配置热更，均待验收（Codex Desktop 经 HTTP 恢复原生 GPT 子代理 V2 中途消息并归属原 Key ID 已实机通过）。
- **Remote Link 内存与栈溢出缺陷**：真实 Remote Link 内存占用尚未验收；深层合法 JSON 递归 `JSON.stringify` 栈溢出缺陷未修复前，Link WS 发布门保持关闭。
- **本地安装与文件系统边界**：macOS 已完成单次冷缓存同卷直装验收，日志表格补丁产物已在 Chrome 检查桌面、窄屏和末行可达性；二次命中 GUI 指纹跳过、`--force-gui`、macOS 失败恢复、Windows/Linux 实机全局替换与服务恢复仍待验收。旧 `.ocx-transaction.json` 检查后竞态、PID reuse/断电/父目录替换竞态、Node 缺少通用 `openat`、debug ownership 元数据上限与旧 home 收养条件仍为既有边界。
