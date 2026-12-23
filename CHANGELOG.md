# Changelog

## 0.4.5 — 2026-12-23

- 适配 Claude Opus 5.6 / Sonnet 5.6：1M 上下文 / 128K 输出、adaptive 思考恒开、默认 effort `medium`、拒绝 `thinking: disabled` / thinking budget / sampling 参数 / 强制工具选择 / assistant prefill；Preset Anthropic 端点改用 `anthropic-version: 2026-10-21`，并为 5.6 标注 `unsupportedParams` 建议元数据。
- 新增两类决策模型 wire：`systemone`（TypeSafe System One；覆盖阿里云百炼 `decision-model`、TypeSafe Jev、Perplexity Decisions、Microsoft Foundry Decision、Cloudflare Clef）与 `openai-decisions`（OpenAI `/v1/decisions`，`gpt-6-luna`）。
- 新增 `llm.decide()`：统一 `state` + 命名 `questions` 请求，映射 `noul` / `choice` / `score`（OpenAI 侧转 `predicate` / `choices` / `levels`），支持 System One 的 `image` / `images` / `assets`、Perplexity `mode: web_grounding` / `maxStaleness` 与 OpenAI `promptCacheOptions` / `promptCacheKey` / `safetyIdentifier`；响应归一化为 `noul` / `choice` / `score` / `box` / `locate` / `refusal` 答案表并保留 `requestId` / `latencyMs` / 搜索证据。
- `systemone` 的 `provider.path` 支持 `{model}` 模板展开（Cloudflare Clef），决策模型与对话模型互相误用明确报 `UNSUPPORTED_FEATURE`。
- Preset 更新为 27 端点 / 48 家族 / 51 模型：新增 Claude 5.6 两个型号与 6 个决策端点（阿里 decision-model、TypeSafe Jev 1.16/1.14/1.13、Perplexity Decider v1.3/Flash/Guardian、Microsoft-Decision-1.1、Cloudflare Clef 4 型号、OpenAI `gpt-6-luna-decisions`）。
- 修复全仓库审查发现：Web 参考示例在 provider 端点变化时不再复用旧掩码密钥（并记录其仅为本地样例、非生产控制台）；决策响应拒绝原型键并校验问题答案完整性；`providers[].errors` 限制三位状态码与合法 `ErrorCode`；请求侧 token 别名不再能覆盖 `maxTokens`；Anthropic 多 `tool_result` 缓存断点、逐消息 `outputConfig.effort` 门控、非 SSE 空响应与 `pause_turn` / `model_context_window_exceeded` 映射修复；OpenAI Chat tool 错误默认降级为文本（`compat.toolErrorField` 可开启非标准 `is_error`）；Responses 历史截断标记 `historyTruncated`、聚合空响应只含托管工具、`continue()` 校验、`readPath` 语法与通配数组、配置保存/读取错误包装、`apply()` 键序与发现清理、并发释放与字节估算等修复；同步 GLM 5.3/5.4 不可关闭思考的示例与文档。
- 测试扩展至 292 个本地 mock 契约测试。

## 0.4.4 — 2026-12-22

- 适配 GLM-5.4（1M / 128K、图片/视频输入、恒开思考 + effort）以及 Kimi K3.2 Flash / K3.1 Pro / K3.1 Pro Highspeed（K3 系列 1M 上下文 / 1M 输出、图片/视频输入、`reasoning_effort` low/high/max）。
- `openai-chat-completions` 支持 `promptCacheOptions` → `prompt_cache_options`（Kimi 缓存写入：`mode: implicit`、`ttl: 5m/1h`）；Responses 的 `ttl` 同步支持 `5m/1h`；Chat 用量解析 `prompt_tokens_details.cache_write_tokens` 到 `Usage.cacheWrite`（并兼容顶层 `cached_tokens`）。
- 修正 preset 中 `deepseek-v4.1-flash` 的 wire 模型名为 `deepseek-flash`（服务端当前为 V4.1-Flash-1214）。
- 测试扩展至 269 个本地 mock 契约测试。

## 0.4.3 — 2026-12-17

- 支持 `openai-chat-completions` 的 tool 结果图片输入：默认 `compat.toolImages: 'inline'` 直接发送 `image_url` 多模态 content 数组；设为 `'extract'` 时保留 tool 文本并将图片合并为紧随该轮 tool 结果的合成 `user` 消息。
- 测试扩展至 267 个本地 mock 契约测试。

## 0.4.2 — 2026-12-17

- 新增 Qwen4 preset：`qwen4-max` 与 `qwen4-35b-a3b`（1M 上下文 / 思考模式 256K、非思考 128K 输出；文本/图片/视频输入；厂商默认开启思考，支持 `enable_thinking` 开关、`reasoning_effort` low/high/xhigh 与 `reasoning_content` 回放）。
- `openai-chat-completions` 的 `enable_thinking` 思考方言支持同时发送 `effort` → `reasoning_effort`，用于 Qwen4 等同时提供开关与档位参数的模型。
- 加固请求与配置校验：Responses POST 禁用自动重试以避免重复创建收费任务；校验 `apiKeyEnv` / `auth.env` 环境变量名并防止原型属性读取；拒绝空 `family.match`，对未锚点正则元字符和远程明文 `http://` 端点给出诊断；`compat.maxTokensField` 支持 `null` 清除继承值。
- 修复边界行为：`selectPath()` 缺失字段返回空结果而不是 `[undefined]`；补全 `role: 'tool'` 空内容校验拦截；`data:` URL 支持 `;charset=...;base64` 参数；同名大小写 HTTP 头归一化覆盖；400 上下文/配额错误分类更准确；拒绝 `__proto__` 等原型链键。
- 性能与内存：缓存 discovered 模型视图避免 `llm.model()` / `models()` 重复全量解析；Responses 任务快照增加 64 MiB 字节预算并复用 stateless 输入历史；移除 `estimateBytes` 深度截断；重试请求只序列化一次 body；`describe()` 掩码缩短可见密钥前后缀；`ConfigState` 缓存模型声明地址、家族匹配与单端点探测；`validateRequest()` 合并消息/内容块扫描并跳过无缓存断点的遍历；YAML 保存直接遍历节点避免重复 `getIn`；SSE 事件与响应体字节上限对短文本跳过 UTF-8 精确扫描。
- 脚本与文档：修复 Windows 下 `verify:registry` 的 `.cmd` 执行；`prepare` 在缺少 TypeScript 时跳过构建；`examples/basic.mjs` 参数缺值给出明确错误；同步配置文档与 MiniMax 端点说明。
- 测试扩展至 264 个本地 mock 契约测试。

## 0.4.1 — 2026-12-13

- 新增 `llm.responses` 后台生命周期：`create()` / `retrieve()` / `cancel()` / `wait()` / `continue()`，用于 OpenAI Responses 的长任务与 GPT-6.3 Astra persistent reasoning。`create()` 总是发送 `background: true`；`wait()` 显式轮询，默认 2 秒间隔、25 小时预算。
- 新增 `persistentReasoning: '24h'`：自动注入 `reasoning.experimental.persistent.deadline` 与 hosted `clock` 工具，强制后台模式，并拒绝与 `effort` / `reasoningMode: 'pro'` 同时使用。模型需声明 `capabilities.persistentReasoning` 与 `capabilities.background`。
- 新增 `ResponsesResponse`：保留完整 ordered `output`（含 `reasoning_deadline`、`current_time_reminder`、clock 与工具项）、`history`、`continuation`、`reasoningDeadline`、`currentTime` 与归一化文本/思考/工具调用。
- 支持 stored 与 stateless 两种续跑：默认使用 `previous_response_id`；`store: false` 时按顺序回放 `history + output + 新输入`，保留 encrypted reasoning、`phase` 与 timing item，并发送 `include: ['reasoning.encrypted_content']`。`continue({ renewDeadline: true })` 会追加 `configuration_update` 续期 24 小时；非持久续跑会重复 `reasoning`、`text`、max tokens、temperature、top_p 与 prompt cache 设置。
- 后台失败/未完成快照按 `status` 返回，不因顶层 `error` 或截断的 function call arguments 抛普通传输错误；截断工具调用只保留在 `output`，不进入可执行的 `toolCalls`。
- 新增 `backgroundOptions`（`soonest` / `2h` / `8h`）；慢窗口强制 `service_tier: 'default'` 且拒绝流式。`llm.chat()` / `chatStream()` 遇到后台字段会提示改用 `llm.responses.*`。
- `ChatResult` 与统一事件补齐 Responses `responseId`、`outputItems`、`reasoningDeadline`、`currentTime`；新增 `reasoning_deadline` / `current_time` 流事件。
- GPT-6.3 preset 标记 `persistentReasoning` 与 `background` 能力。当前仍不实现 Responses WebSocket `response.steer` 中途干预；persistent reasoning 为 beta，可能显著增加 token 与费用。
- 修复 Responses 后台续跑：后续快照缺失 timing item 时沿用上一个 `reasoningDeadline` / `currentTime`；`retrieve()` / `cancel()` 会从响应 raw 重建 store/model/tools/instructions/reasoning 等续跑默认值。
- 修复 stored / stateless 切换：从 `store: false` 切回 stored 时完整回放一次，不发送尚未存储的 `previous_response_id`；显式 `tools: []` 清空继承工具，额外 `include` 会与 `reasoning.encrypted_content` 合并。
- 加强输入校验：`responses.create()` 拒绝启用 `stream` 的 `rawBody`，`continue()` 校验 `signal`。
- 测试扩展至 245 个本地 mock 契约测试；README、API 参考与协议文档同步更新。

## 0.4.0 — 2026-12-12

- 清理 preset 中已下线或即将下线的闭源模型：OpenAI 移除 `gpt-5` / `o3` / `o4` 宽前缀，仅保留现役 GPT-5.2/5.4/5.5/5.6；Anthropic 将 `claude-` 收窄为现役 5.x 与 4.6+（移除 Claude 4.5 及更早）；豆包只保留 Seed 2.1 与 2.0 LTS（移除 260215 旧版）。
- 新增 GPT-6.3 Astra preset 适配：`gpt-6.3-astra`（1.05M 上下文 / 128K 输出，Responses，`low`–`max` effort，加密推理回放、音频输入与 Fast mode）；persistent reasoning 尚未建模（0.4.1 已支持）。
- 新增跨协议音频输入：Responses 支持 `input_audio` 文件 ID / `audio_url` / PCM `format`，Chat Completions 支持 wav/mp3 内联 `input_audio`，Gemini native 支持 `inlineData` / `fileData`；Anthropic Messages 明确拒绝。音频仅允许 `user` 消息，并受 `modalities: ['audio']` 能力声明约束；Responses 的 `audio/pcm` 必须提供 `sampleRate`。
- 新增 Responses `reasoningMode: 'standard' | 'pro'` 与 OpenAI 协议 `serviceTier`：请求和模型声明同时满足才下发，支持自定义 tier；`ChatResult` / `done` 事件返回上游实际 `serviceTier`。`service_tier` / `reasoning` 为 adapter-owned，`extraBody` / `extra` / 顶层未知字段不能注入或覆盖。
- 内置 preset 的百度家族适配 `ernie-5.5-flash-preview`（1M 上下文 / 1M 输出上限，默认 64K；纯文本，支持工具调用，`thinking:{type}` + `reasoning_effort` low/medium/high）并新增 `ernie-light-dt-1.0`（1M / 128K；`thinking:{type}` + `reasoning_effort` low/high/max）；`ernie-5.0` 不再由 preset 匹配。

## 0.3.1 — 2026-12-06

### 修复与兼容

- 完全自描述的声明模型不再强制绑定 family；没有 family 时使用 provider/model 自身配置并给 warning，而不是整条路由 `NO_MATCH` error。
- `families/models[].defaults` 增加 `apply` 开关（默认 `false`）：设为 `true` 时恢复 0.2.0 的请求 fallback 行为，请求显式值仍优先。preset 的 MiniMax M4 已显式打开。
- `createLLM(config, { strictCapabilities: true })` 可恢复 0.2.0 式配置期能力错误；默认仍在请求实际使用时返回 `UNSUPPORTED_FEATURE`（“暂不支持该功能”）。
- 新增 `RATE_LIMITED`、`QUOTA_EXHAUSTED`、`INVALID_TOOL_ARGUMENTS` 错误码和 `LLMError.reason` 结构化原因；429 不再一律归为 `QUOTA`。
- 流缺少终端事件时新增 `done.truncated` / `ChatResult.truncated`；`compat.terminalEvent: 'optional'` 可让这类流以成功收尾，避免网关不发送 `[DONE]` 时白重试。
- 新增请求级 `toolPairing: 'error' | 'drop'`，可覆盖 provider/family/model 的配置。
- `ChatRequest` 拆成普通请求和 `RawBodyChatRequest` 变体：普通请求的 `messages` 变为必填，`rawBody` 不再让所有消费者处理可选 messages。
- 发布卫生：`0.3.0` 将标记 deprecated；新增 registry 校验脚本，发布后核对版本与 `latest`。

## 0.2.1 — 2026-12-06

- provider/family/model 的 `id` 和 `aliases` 现在接受汉字（CJK 统一表意文字、扩展 A、兼容表意文字及 `〇`），仍拒绝空白、emoji 和超长值。
- 暂不支持的能力声明（如 `deferLoading`、`thinkingStyle`、`parallelToolCalls`、`caching: explicit`）不再在配置期报错；声明保留，只有请求实际使用到该能力时才返回 `UNSUPPORTED_FEATURE`，消息为“暂不支持该功能”。
- 请求构造默认只发送调用方显式传入的可选参数：`families/models[].defaults` / `maxOutput` 是推荐 fallback，不是用户意图的替代；只有上游必填（Anthropic `max_tokens`：请求 → defaults.maxTokens → maxOutput）或用户显式启用的能力（如 `tools`、`thinkingStyle`、`caching: explicit`、`includeUsage`）需要相关字段时才发送。请求里显式给出的值优先，配置 defaults 不得覆盖；`capabilities` 仍用于声明上游可接受范围，超出声明会明确报错。
- 明确 `rawBody` 不会自动注入 `model` 字段，并补回归测试。

## 0.2.0 — 2026-12-06

### 协议与模型适配

- 新增原生 `gemini-generate-content`：`generateContent` / `streamGenerateContent?alt=sse`、`contents/parts`、`systemInstruction`、function calling、`generationConfig`、thinkingConfig、usage 与 `discover()`。
- Gemini thought signature 进入统一模型：文本 part 的 `ContentPart.signature` / `ChatResult.textSignature`、function call 的 `ToolCall.signature`；流式对应 `text_end.signature` / `tool_call.signature`，可原样回放多轮工具调用。provider 的 `functionCall.id` 保留为 `ToolCall.providerId`，并回放到 `functionResponse.id`。
- Gemini 原生线拒绝 `deferLoading`、`enable_thinking`、`caching: explicit`、异步工具和会话中 system 工具/effort 更新；缺少工具描述时补空字符串，`effort_only` + `thinking: disabled` 拒绝，`streamFunctionCallArguments` / `partialArgs` 暂不支持并结构性拒绝。
- `serverWebSearch` 在 Gemini 原生线上结构性拒绝（built-in tools 尚未映射）；其他 wire 保持原行为。
- preset 保留 Google OpenAI 兼容端点，新增 `google-native` 与两个 `*-native` 模型（Gemini 适配后为 19 端点 / 35 家族 / 26 模型）。
- MiniMax M4 三线适配：新增 `minimax-anthropic`（Bearer 鉴权）与 `minimax-responses`；`MiniMax-M4` 默认走 Anthropic，`MiniMax-M4-openai` / `MiniMax-M4-responses` 走另外两条线。M4 思考恒开，支持 `effort: low..max`；Anthropic 默认 `max_tokens` 为 128K，显式可到 256K。preset 更名为 `mainstream-2026-12.config.yaml`（当前 21 端点 / 38 家族 / 29 模型）。
- 新增统一视频输入 `ContentPart`：`url` 或 `data + mediaType` 二选一，仅允许 user 消息；Chat → `video_url`、Responses → `input_video`、Anthropic → `video` + `source`、Gemini → `fileData` / `inlineData`。MiniMax M4 与 preset 中已声明视频的模型启用 `modalities: video`。
- 视频块支持 `fps?: number` 与自由字符串 `quality?: string`；`capabilities.videoQuality` 提供用户值到 wire 值的配置映射（未命中原样下发），preset 为 MiniMax 提供 `medium → default`、为 Gemini native 提供 `MEDIA_RESOLUTION_*` 预设。`maxLongSidePixel` 等专有控制仍走 `rawBody`。

### 传输与事件

- 新增请求级 `headers`、`rawBody` 与 Responses `serverWebSearch`；宿主可复用既有协议构造器，仅把认证、超时、SSE 解析和错误分类交给本库。
- Responses 事件补齐完整 `reasoning` item、`text_end.itemId/phase`、`server_tool` 与 `web_search_call`，支持 OWC 的原样回放与服务端搜索。
- SSE 单事件上限 8 MiB；idle 超时只由 data 事件重置（心跳注释不再续命），`0` 表示关闭。
- `createLLM` 支持注入 `fetch`；chat 截断（无 finish_reason/`[DONE]`）与 Responses/Anthropic 截断统一以 `done.stopReason="error"` 收尾。


### 修复与生产可用性

- 审查修复：`describe()` 现在也脱敏根级未知字段；Web 保存可通用恢复根级/provider/family/model 未知字段中的掩码值，但不再按数组位置把旧 provider 的密钥转给同位置的新 provider。
- Web 参考服务对 WHATWG URL 无法解析的请求目标返回 400，不再因异步 handler 拒绝而退出；`maxTokens` 只接受 JSON 数字，不再把字符串/数组强转成数字。
- 配置校验改用真正的 URL 解析（接受大小写 scheme，拒绝 `https://` 等无 host 值），并校验 `auth.header`、provider headers、空 `discover/embed/rerank/image` path/readPath；端点专属空 path 以 warning + 调用期错误处理，避免影响 chat。
- `joinUrl()` 将 baseUrl 查询串保留在端点路径之后；`baseUrl: .../v1?api-version=...` 不再生成 `...?api-version=.../chat/completions`。
- assistant 消息必须至少有 content、toolCalls 或 reasoning，空消息在传输前被拒绝；Anthropic 与其它 wire 对 `fieldMap.maxTokens/topP/topK` 的处理保持一致。
- `embed()` 自定义 `readPath` 支持直接指向 `$.data` 容器；发现结果按 id 去重、`models` 映射以 key 为模型 id、Gemini 字符串 id 也会去掉 `models/` 前缀。
- Web “加入 models” 生成 id 时会同时避开已有模型 id 和 alias，避免草稿落入重复 alias 的歧义状态。

- 智谱 GLM 的 Anthropic 兼容端点补上 `/v1/messages` 路径，preset 与国内示例不再请求 `/api/anthropic/messages`。
- `describe()` 脱敏支持复数密钥名、`signature`/`sig`、数组和对象内的嵌套 secret；`ProviderView.baseUrl` 也经过 URL 脱敏，Web `/api/state` 不再把 userinfo/敏感 query 带给浏览器。
- `fieldMap` / `maxTokensField` / `toolFields` 增加 wire 核心字段保护：危险映射在配置期报 `validate()` 错误，`force` 不绕过；`toolFields` 不能再覆盖工具名、schema、描述或 `defer_loading`；Anthropic `maxTokensField: max_tokens` 保留必填字段。
- `saveConfigFile()` 现在跟随符号链接写入目标文件，写/改权限/rename 失败会清理临时文件，不再替换用户的 symlink。
- Responses 接受 function_call 的对象 arguments；`content_filter` 映射为 `refusal`，无终态事件的工具流不再误判为 `tool_use`；delta-only 收尾保留 `text_end.itemId/phase` 与 reasoning item/id/signature。
- 逐工具 `deferLoading` 现在和 `deferredTools` 一样要求模型声明 `capabilities.deferLoading`，不能绕过能力校验。
- 重复 alias 在显式 provider 提示下按模型绑定端点消歧；无提示保持首个声明并保留兼容 warning。发现模型支持 `provider/model` 地址，非法 contextWindow/maxOutput 会被忽略。
- `embed()` 默认按响应 index 排序，并校验数组输入数量与索引完整性；图片 `data` 支持 raw base64 或 data URL，统一归一化，避免双重前缀。
- 错误响应体读取期间发生 abort 时保留 `ABORTED`，不再伪装成 HTTP 状态错误；`LLMError.toJSON()` 输出可序列化的 message/context。
- `createLLM(config, { validateOnCreate: true })` 可在启动时把初始 error 诊断直接抛出，默认仍保持按需修复的宽松行为。
- Anthropic 顶层的 system 前缀折叠到第一条 user（即使前面有 assistant），普通会话中 system 文本按官方 stable 能力发送且不额外加 beta。
- Web 配置错误、网络错误和 SSE error 都有明确提示；保存失败会回滚内存配置；“加入 models”会生成安全 id、写入 upstream、按最长 provider 兼容 family 匹配并带上元数据。
- 模型/端点 id 允许 `/` 和 `:`；精确声明 id/alias 优先于 `provider/model` 解析，provider id 含 `/` 时按最长前缀匹配；`upstream` 仍用于原始厂商名。
- `selectPath()`/`readPath` 支持 `$.data[0].embedding` 等 bracket 索引；空的 `provider.path` / `model.upstream` 进入配置错误。
- `ProviderView` 现在合并 provider family 的诊断，family 级 wire 错误不再显示为 `ok`。
- 能力声明增加配置期一致性诊断：Responses 不接受 `thinking`、`effort_only` 不消费 `thinking`、fixed 不支持 disabled、Anthropic thinking 形态需要 `outputConfigEffort` 才能下发 effort；preset 已同步清理这些过度声明。
- Gemini 原生 tool 结果图片在请求校验阶段直接拒绝，与适配器能力一致；Anthropic/Responses 仍支持。
- 低风险性能：ConfigState 缓存 views/family diagnostics/provider views，discovered views 复用 provider id 集合，避免重复解析与线性扫描。
- Web 静态页面/JSON/SSE 增加 CSP、`X-Frame-Options`、`Referrer-Policy` 等安全头；静态路径改用自有属性查询，`/__proto__` 不再触发 500；`--port` 校验允许 0（测试临时端口）并拒绝非法范围。
- 传输层补齐响应体上限（`maxResponseBytes`，默认 64 MiB）、SSE 事件上限（`maxEventBytes`）与非流式响应体空闲超时（`bodyIdleTimeoutMs`，默认跟随 `streamIdleTimeoutMs`）；`openStream()` 不再让 SSE watchdog 误伤非 SSE fallback。
- SSE 流取消、`[DONE]` 收尾、空闲超时、消费者异常和缓冲区溢出统一收尾；事件队列支持 `maxBufferedEvents` 与 `maxBufferedBytes`（默认 64 MiB）上限并中止慢消费者。
- 发现结果按真实配置解析：命中 family/default 的候选复用 capabilities/defaults，未命中的候选使用 provider 级 draft 直接可调用（`source: "discovered"`，未声明 capabilities 为空）；`readCandidates()` 支持 OpenRouter 等常见 `context_length` / `max_context_length` / `max_completion_tokens` 字段。
- `validate()` / `apply()` 会独立校验 regex-only 家族的 wire 约束；`apply()` 按“新增错误集合”阻断，并比较根级未知字段（`config:root:update`），避免继承出新错误或空事件替换配置。
- 请求形状校验补齐空 `messages`、空 user/assistant content 与图片所在角色（Chat 的 assistant/tool、Anthropic/Responses 的 assistant/system 等结构性拒绝），并给 `INVALID_REQUEST` 带上 provider/model。
- Responses 非流式响应统一解码 200 错误 envelope（含 `base_resp`），`status: "failed"` 抛 `TRANSPORT`；Anthropic 对 `rawBody` 中的会话中 system 更新同样自动附加 beta header。
- 脱敏覆盖 `subscription-key`、`client_secret` 等更宽的 key 后缀；`describe()` 继续保留 `apiKeyEnv` 等引用名。
- `retry.networkErrors` 可选重试 fetch/DNS/连接错误；`Retry-After` 上限 60 秒，退避加入随机抖动。并发队列释放时唤醒全部等待者，避免 abort 竞态导致其余请求滞留。
- 非流式响应体读取改为复用单个 idle watchdog；Responses 工具增量用 `call_id` 索引；SSE 事件队列继续使用 head 指针，避免大流量下的 `shift()` 开销。
- 配置临时文件加入随机后缀；移除不可达的 `SUPPORTED` 检查与重复 `systemText`/非 SSE fallback 代码，四个适配器共用 `readNonSseJson()`。
- `rawBody` 可省略 `messages`，TypeScript 的 `ChatRequest.messages` 也改为可选；跳过对应的映射/能力校验，Anthropic 的 raw-body beta 判定不再依赖 `messages`。
- Anthropic 工具配对默认严格：未回答的 `tool_use` 抛 `INVALID_REQUEST`；`compat.toolPairing: drop` 保留宽松丢弃模式。
- 配置上限、全局 defaults、`enabled:false`、错误 envelope、refusal、Responses reasoning item、Anthropic 采样参数与缓存断点等行为补齐；`messageFields` 不再覆盖 `role`/`content`/`parts`/`type`/`call_id` 等 wire 核心字段。
- Web 参考实现补 Save 当前草稿、密钥掩码恢复、XSS 防护、断连取消、请求体上限与同源 API 校验；`/api/state` 不再返回未消费的 schema，并增加 Web API 集成测试。
- Web 写配置接口统一要求 `application/json` + `{ config }`：非法 JSON / 缺 config 返回 400，非 JSON 返回 415，超大 body 返回 413；同源比较规范化默认端口与 Host，保存前先应用再落盘；浏览器断连会取消上游流。
- Web 以 loopback Host（`127.0.0.1` / `localhost` / `[::1]`）白名单阻断 DNS rebinding 的 Host/Origin 同源伪造；provider id 重命名时按 id 或端点恢复掩码密钥，同位置的新 provider 不继承旧密钥，无法恢复的脱敏占位符直接拒绝写盘，删除 `apiKey` 视为显式清除。
- YAML 保存改为基于文档 AST 的增量 patch，保留未变字段的注释、flow style 和未变 anchor/alias；补 flow style、anchor 与掩码密钥保存回归测试。
- 修复 YAML 增量 patch 在删除多个 map key 时跳过条目、缩短数组时残留尾部条目的问题；新增多 key 删除、provider/family/model 数组缩短和嵌套数组清空回归测试。
- 请求校验补齐内容块、toolCalls、reasoning、toolChanges、configurationUpdates、headers、stop/seed/thinking 等嵌套结构，畸形输入统一为 `INVALID_REQUEST` 而不是适配器 `TRANSPORT`；SSE 解析器增加 `maxBufferSize`，未闭合超长事件在缓冲阶段即中止。
- Responses 对 `stop` / `seed` / `topK` / `thinking` 显式拒绝，`maxTokens < 16` 返回 `INVALID_REQUEST` 而不是静默改写；多个 reasoning item 按输出顺序保存到 `thinking.items` 并在下一轮按序回放，修复 reasoning 在 assistant 内容之后发送的问题。
- Anthropic adaptive 支持 `thinking: disabled`；strict 工具配对会拒绝重复/孤儿 `tool_result`，超过 4 个缓存断点直接报错而不是截断。effort-only system 按官方要求保留空 `content: []`。
- embed/rerank/image 使用各自端点默认路径（不再误用 provider.path），请求级 `extra` 不能覆盖 model/input 等核心字段；200 错误 envelope 统一抛 `TRANSPORT`，rerank 缺失 index/score 不再伪造 0。
- Gemini 流缺少 `finishReason` 时以 `done.stopReason="error"` 收尾；discover 改用 provider 级配置并从 `provider.path` 推导 `/models`，discovered 视图复用 provider 诊断/force/caching。
- `createLLM()` 拒绝重复 provider/family/model id，alias 请求使用声明模型的 id 作为 upstream。
- 配置合并支持在 `capabilities` / `defaults` / `fieldMap` 子键写 `null` 删除继承值；strict 模式补齐 `embed/rerank/image` 与 `defaults.retry` 未知字段诊断；`families.match` 的无效正则进入配置诊断，不再静默当作不匹配。
- `describe()` 递归脱敏 provider/family/model 的 `extraBody` 等嵌套秘密，并对 `baseUrl` 的 userinfo / 敏感 query 参数脱敏；Web 保存同步恢复这些掩码值；`displayName` 进入 `ProviderView`。
- 连接超时不再依赖 fetch 的 `AbortError` 名称；`retry.maxAttempts` 明确为包含首次请求的总尝试次数（`1` 不重试）。
- 并发队列改为动态读取 `limits`，`apply()` 提高 `maxConcurrent` 时立即唤醒等待者；Web `/api/chat` 先校验 body 再发 SSE，并对慢客户端施加背压。
- 构建改为 clean build，CI 校验 `dist` 同步；presets 增加 `./presets/*` 子路径导出；移除 transport 死分支、未使用的 `requestJson.status`、重复的 `EMPTY_USAGE`，复用 `KNOWN.endpointMapping`。
- `dist` 生成 source map / declaration map 并随包发布（保留 `src/` 供映射），增加基础 CI workflow；测试扩展至 197 个本地 mock 契约测试。

## 0.1.0 — 2026-11-21

首个可运行版本。

### 配置

- 三层配置：`providers` / `families` / `models`，支持 JSON 与可选 YAML。
- 模型寻址：`provider/model`、模型 id、别名、家族前缀/正则回退。
- 配置接口：`schema`、`describe`、`validate`、`apply`、`save`、`onConfigChange`。
- 声明式能力校验：图片、thinking、tools、deferLoading，支持 `force` 覆盖。
- 内置 `presets/mainstream-2026-11.config.yaml`（现为 `mainstream-2026-12.config.yaml`）：18 端点 / 35 家族 / 24 模型。

### 接口

- `openai-chat-completions`：流式/非流式、工具、usage、thinking、`reasoning_content`。
- `anthropic-messages`：流式/非流式、thinking 签名与多块 `redacted_thinking` 回放、末尾 system 工具/effort 更新（含工具名本地校验）、显式缓存。
- `openai-responses`：流式/非流式、工具、异步工具、`configurationUpdates`、`promptCacheOptions` / `promptCacheKey` / 显式断点、加密与纯文本推理回放。
- `embed` / `rerank` / `image`、模型发现与刷新、按 provider 并发队列。

### 传输与错误

- `fetch` 单一路径、超时、取消、有限重试、`Retry-After`。
- 稳定错误码：凭据、限流、配置、上游、空响应、中止等。

### 测试

- 67 个 `node:test` 契约测试，全部使用本地 mock 上游。
