---
title: Trendymen Fork 扩展
description: 相对已 rebase 上游版本的兼容与维护差异。
---

本附录描述 Trendymen Fork 相对上游增加的行为。其他参考页保留上游原文；配置差异见 [Fork 配置](/zh-cn/reference/configuration/fork-extensions/)。

## 兼容差异

- Pool 账号身份改写将 turn metadata 中超出 U+00FF 的字符转为 JSON 转义后再写入 HTTP header，保留合法 Latin-1 字符和 JSON 值，避免中文或 emoji 导致本地请求头错误；关闭兼容处理时，账号身份隔离仍然生效。
- 原生 GPT 官方订阅 Responses 请求提供 23 项 Provider 级处理许可，全部默认开启，覆盖请求/响应兼容、生成头和可选本地错误，包含 Direct 与 Pool 账号。各功能仍受原条件约束，其他目的地和转译入站沿用既有行为。逐项配置及保留的恢复、预算和凭据保护见 [GPT 官方订阅处理](/zh-cn/reference/configuration/fork-extensions/#gpt-官方订阅处理)。
- Ark GLM/Kimi 和 BigModel GLM 的 Responses 路由转换不支持的工具 schema，并处理 assistant prefill 限制。已配置的非 forward Kimi 路由保留当前调用者、会话和上游身份已登记的原生推理项。其他项有可读内容时在原位置转为历史消息，无可读内容时移除。上游明确拒绝原生状态时，重建请求会先清理。重启、过期或淘汰后，旧项按外来历史处理。
- 普通第三方工具清理 ChatGPT 专用 `encrypted` 注解，保留同名属性和 literal。官方目的地和显式可信直接 relay 保留注解，combo 不继承直接路由例外。
- 开启 V2 明文任务后，`arkKimiResponsesModels` 中未允许原生密文的非 forward Responses 路由会要求 Kimi 用明文填写完整协作正文。发往这些路由的历史中，若协作调用的 `message` 整段像密文，Relay 会把该值换成省略标记，保留调用和结果。新生成的协作消息若仍是这种形态，Relay 会终止工具调用并提示用明文重发。
- Kimi 把 `collaboration.spawn_agent` 或 `collaboration.wait_agent` 的调用拆成多个碎片时，Relay 只在能确认它们属于同一调用并验证完整参数时重组。继续会话时，发给 Kimi 的请求会跳过能确认已失败的碎片和对应解析错误，桌面历史保留。
- OpenAI Chat、Google、Command Code、Anthropic、Kiro 和 Cursor 适配器在各自工具条件满足时为请求加入进度提示，部分路径还加入工具发现和补丁顺序提示。模型 catalog 和原生 Responses 不自动追加这些提示，模型是否输出可见进度不作保证。code-mode 结果回显和宿主提示沿用官方处理；代理不合成进度，不执行或自动重试补丁。
- 当前声明允许的 nested `functions.exec` / `web__run` 及受支持的 `spawn_agent.fork_turns` 完成参数执行有界修复。官方 routed custom-tool 基础保持不变；Fork 将 custom tool output 转为字符串，并在 Console Go 严格目的地合并可安全匹配的重复 `call_id` 输出。工具声明仍决定授权范围。
- 按模型启用的原生 Responses phase 推断包含普通 JSON 交付，并保留官方 Provider 级 SSE 选项。reasoning 摘要投影在客户端请求时用于符合条件的转译适配器响应。`openai-chat` 指向已识别的标准端口官方 xAI HTTPS 目的地时不做该投影，并在 SSE、JSON 和已存重放中保留原始 reasoning 内容。原生 Responses 在 SSE、JSON 和已存重放中保留 content-channel reasoning。
- 注解说明使用裸 chip 指令。输出修复保留代码块，但不按本轮注解数量启用，也不处理跨行 code span；native 直通仅在许可允许时改写入站说明。
- 对应处理许可开启时，SSE flush 和终态处理保留有效上游错误与单枚 `[DONE]`。Canonical 转发只在构造上游 WebSocket 帧时桥接 Lite header，显式 HTTP 值优先同名 metadata。HTTP 请求 metadata 保持原样。
- Ark quota 错误保留原消息和 reset，阻止自动重试。BigModel Codex 发现接受 `models[].slug`。
- Codex 独立网页搜索接受 OCX Bearer key，使用配置的搜索后端或 ChatGPT 账号。当前 key 没有可用的其他图片后端时，Direct 模式的独立图片可使用已登录的主账号。加入客户端创建的语音通话时，用 `x-opencodex-api-key` 提交 OCX key，用 `Authorization` 提交原 ChatGPT 账号的 Bearer，并用 `chatgpt-account-id` 提交与之匹配的账号 ID。
- 经 `/v1/chat/completions` 转译（含经内部 Chat 桥接的入站）发往官方 ChatGPT Codex 端点且最终模型为 `gpt-6.2-sol` 或 `gpt-6.2-astra` 的非压缩请求，会把非空顶层 `instructions` 字符串移到出站 `input` 数组首位作为 `developer` 消息，让系统提示词参与 GPT-6.2 前缀缓存。原生 `/v1/responses`、压缩请求、非官方 ChatGPT Codex 目的地、无顶层 `instructions` 的请求及 `parsed._rawBody` 保持不变。不新增 Fork 专项单测；既有上游回归不直接覆盖该 Chat 前插路径，当前通过类型检查与隔离运行探针验证，已在 macOS 实机验证 `/v1/chat/completions` 调用 `gpt-6.2-sol` 的续轮前缀缓存命中，`gpt-6.2-astra` 及其他桥接入站仍待实机验收。

## 恢复与维护

可选模型 API 入口把回环管理服务与 `10100` 端口上的局域网数据入口分开。它复用原生模型路由和凭据，辅助入口拒绝管理和配对，并通过已验证的本机管理读取报告真实状态。默认关闭，拓扑变更需要重启。两种有效配置和原生 primary 模式边界见[模型 API 入口](/zh-cn/reference/configuration/fork-extensions/#模型-api-入口)。

辅助入口可按 API key 配置模型转换和 effort 上限。规则变更在下个 HTTP 请求或已连接 WebSocket 的下个独立新回合生效。返回客户端的协议模型身份会还原，主服务收到转换后的请求。配置和限制见[按 key 转换模型](/zh-cn/reference/configuration/fork-extensions/#按-key-转换模型)。

加密子任务恢复增加 strict backend envelope、原生 transient 5xx 重试耗尽后的单次重放，以及已准入父任务 `MESSAGE` 超时后的无密文通知。拒解密文是终局，不转发到普通第三方路由，也不写 continuation state；恢复保持显式启用。

`install:local` 在同卷组装前修补主界面与 classic 的 GUI 产物 CSS，让状态读屏辅助文字保持在日志表格的滚动区域内。未传 `--force-gui` 且本地忽略的 GUI 指纹缓存与补丁校验均命中时跳过 `build:gui`，但仍执行 `prepare:package` 并复验补丁；GUI 源码保持原样，单独构建 GUI 不包含这项补丁。

Debian 包管理的 Child 需要升级到 Home 的 `ben.N` 版本时，请向维护者取得匹配的 Debian 包，或从对应 Tag 构建，再在 Child 上通过包管理器安装。Fork 发布默认只提供源码归档。

Fork 提供磁盘诊断、独立文本样本开关和 `install:local` 同卷直装暂存。停服前，`install:local` 直接在目标同卷的独占目录按生产依赖闭包组装预备包（支持 CoW 时零拷贝）并完成包树、内置 Bun、GUI 补丁与隔离 CLI 探针，不再打包 tarball 或执行离线 `npm install`；停服后将该预备包直接移入唯一的官方 `stageRoot`。macOS 使用单次 `plutil` JSON 探针检查 `OCX_DEBUG=1` 和 `OCX_PROVIDER_TEXT_DEBUG=1`。包事务成功后的失败不会自动回滚包；服务或 readiness 失败不会自动恢复 Volta 登记。`ben.N` 先比较上游主版本，再比较 Fork 修订；同主版本 stable 不覆盖 Fork，已发布 Tag 保持不变。

开发和发布候选统一使用 `dev`。已发布版本由不可变 Fork Tag 和正式 GitHub Release 确定；发布前使用官方 workflow 对精确 dev 提交执行完整 `workflow_dispatch` 检查，不再依赖 main push CI。

Standalone web search 标识、`gpt-6.2-astra` 及其他桥接 Chat 入站的真实前缀缓存命中（`/v1/chat/completions` 的 `gpt-6.2-sol` 已在 macOS 实机验收）、真实 backend ciphertext 恢复、GUI 指纹缓存命中跳过、`--force-gui`、macOS 失败恢复，以及 Windows/Linux 实机全局替换与服务恢复仍需绑定实现的端到端验收（macOS 已完成单次冷缓存 `install:local` 实机验收）；官方测试不能证明这些结果。
