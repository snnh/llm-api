# 协议特性与多模态输入

[简体中文](./protocols-and-multimodal.md) | [English](./en/protocols-and-multimodal.md)

本库内置四类对话 wire 与两类决策 wire，不引入任何厂商 SDK，所有协议细节封装在对应适配器/决策模块中。

- 返回首页：[README.md](../README.md)
- 相关文档：[配置指南](./configuration.md) · [API 参考](./api-reference.md) · [内置 Preset](./presets.md)

---

## 目录

- [OpenAI Chat Completions](#openai-chat-completionsopenai-chat-completions)
- [OpenAI Responses](#openai-responsesopenai-responses)
- [Anthropic Messages](#anthropic-messagesanthropic-messages)
- [Google Gemini 原生协议](#google-gemini-原生协议gemini-generate-content)
- [决策模型：System One](#决策模型system-one)
- [决策模型：OpenAI Decisions](#决策模型openai-decisions)
- [多模态输入：音频](#多模态输入音频)
- [多模态输入：视频与图片](#多模态输入视频与图片)
- [请求字段归属矩阵](#请求字段归属矩阵)

---

## OpenAI Chat Completions（`openai-chat-completions`）

- **思考参数方言**：通过 `capabilities.thinkingStyle` 切换发送格式：
  - `thinking` → `thinking: { type: 'enabled' | 'disabled' }` + 可选 `reasoning_effort`
  - `enable_thinking` → 顶层 `enable_thinking: true | false`，可选 `effort` → `reasoning_effort`
  - `effort_only` → 顶层 `reasoning_effort`
  - `fixed` → `thinking: { type: 'enabled' }` + 可选 `reasoning_effort`
- **推理回放**：声明 `capabilities.reasoningContent: true` 时，多轮会自动将 assistant 的 `reasoning.text` 写回 `reasoning_content`（可通过 `fieldMap.reasoningContent` 重命名）。
- **流式 Usage**：仅当 provider 设置 `includeUsage: true` 时才发送 `stream_options: { include_usage: true }`。
- **Service Tier**：支持 `serviceTier` → `service_tier`（需模型 `capabilities.serviceTiers` 声明），实际 tier 回传于 `ChatResult.serviceTier` / `done.serviceTier`。
- **动态工具加载**：支持 `deferredTools` / 工具级 `deferLoading`（需声明 `capabilities.deferLoading: true`）。

---

## OpenAI Responses（`openai-responses`）

### 会话中修改思考深度（`configurationUpdates`）

在最新 user 输入前自动插入 `configuration_update` item，无需修改前缀或请求级 `reasoning.effort`：

```ts
await llm.chat({
  model: 'gpt-6.2-astra',
  messages: [{ role: 'user', content: '继续分析失败模式。' }],
  configurationUpdates: [{ reasoning: { effort: 'high' } }],
});
```

### 推理模式与服务层级（`reasoningMode` / `serviceTier`）

`reasoningMode`（`'standard' | 'pro'`）映射到 `reasoning.mode`，`serviceTier` 映射到 `service_tier`；两者都受模型 `capabilities` 声明约束，且 `reasoningMode` 与 `effort` 相互独立，可同时发送：

```ts
const res = await llm.chat({
  model: 'gpt-6.2-sol',
  messages: [{ role: 'user', content: '审查这份迁移方案。' }],
  reasoningMode: 'pro',
  effort: 'medium',
  serviceTier: 'fast', // fast / priority / ultrafast / 自定义
});

console.log(res.serviceTier); // 上游实际执行的 tier（可识别 Fast 被降级为 default）
```

### 持续思考与后台任务（GPT-6.3+）

持久思考使用 Responses beta 字段，必须通过 `llm.responses.*` 使用，不能走同步 `chat()`：

```ts
const job = await llm.responses.create({
  model: 'gpt-6.3-astra',
  messages: [{ role: 'user', content: '规划并验证 11 周赛程。' }],
  persistentReasoning: '24h',
});
const done = await llm.responses.wait(job.id, { intervalMs: 2_000 });
```

wire 形状：

```json
{
  "background": true,
  "tools": [{ "type": "clock" }],
  "reasoning": { "experimental": { "persistent": { "deadline": "24h" } } }
}
```

- 不发送 `reasoning.effort`；两者不能同时使用。
- `reasoning_deadline`、`current_time_reminder`、`clock_call`、`clock_call_output` 会保留在 `ResponsesResponse.output`，并分别暴露为 `reasoningDeadline` / `currentTime` 或流事件。
- 托管续跑使用 `previous_response_id`；无状态续跑使用 `store: false`，按顺序回放 `history + output + 新输入`，并保留 encrypted reasoning、`phase` 和 timing item。
- 任务排队时间计入 24h deadline；`wait()` 只是本地轮询，不自动取消上游任务。WebSocket `response.steer` 中途干预尚未实现。

### Prompt 缓存控制（OpenAI Responses / Chat Completions）

通过 `promptCacheOptions` 控制缓存写入生命周期：Responses 支持 `mode: implicit | explicit`、`ttl: 30m | 12h`（Kimi 等端点另支持 `5m | 1h`）与 `prewarm: true`（只写缓存不生成输出）；Chat Completions（如 Kimi K3）支持 `mode: implicit`、`ttl: 5m | 1h`。`promptCacheKey` 与文本/音频块级 `promptCacheBreakpoint` 仅适用于 Responses：

```ts
await llm.chat({
  model: 'gpt-6.2-astra',
  messages: [
    {
      role: 'user',
      content: [
        {
          type: 'text',
          text: '稳定前缀',
          promptCacheBreakpoint: { mode: 'explicit', ttl: '12h' },
        },
      ],
    },
  ],
  promptCacheOptions: { mode: 'explicit', ttl: '30m' },
  promptCacheKey: 'tenant:42',
});

// Kimi K3：缓存写入 TTL（默认 5m，可从 5m / 1h 中选择）
await llm.chat({
  model: 'kimi-k3.1-pro',
  messages: [{ role: 'system', content: '稳定前缀' }, { role: 'user', content: '问题' }],
  promptCacheOptions: { mode: 'implicit', ttl: '1h' },
});
```

### 加密推理回放、异步工具与服务端搜索

- **多条 Reasoning 回放**：声明 `responsesEncryptedReplay: true` 时自动附带 `include: ['reasoning.encrypted_content']`。响应中的完整 reasoning item 保存在 `thinking.item`（多条按输出顺序保存在 `thinking.items`），下一轮传入 `assistant.reasoning` 会按原顺序先于文本/工具调用回放。
- **DeepSeek Responses 线**：无状态，不支持 `configurationUpdates`；使用请求级 `effort` 切换思考深度，并回放纯文本 reasoning（`capabilities.reasoningContent: true`）。
- **异步工具与内置搜索**：工具声明 `async: true` 可开启异步调用；请求设置 `serverWebSearch: true` 会在 `tools` 末尾附加 `{"type":"web_search"}`，流式输出 `server_tool` 与 `web_search_call` 事件。

> **结构性约束**：Responses 没有 `stop` / `seed` / `topK` / `thinking` 的直接字段，传入会结构性拒绝（需透传请用 `extra`）；`maxTokens < 16` 会直接抛 `INVALID_REQUEST` 而非静默改写；不支持 `deferredTools` / `deferLoading`。

---

## Anthropic Messages（`anthropic-messages`）

### 会话中动态更新工具与思考强度

支持在 `messages` 中插入 `role: 'system'` 消息携带 `toolChanges` / `outputConfig`。适配器会自动附加 `mid-conversation-tool-changes-2026-07-01` 与 `mid-conversation-output-config-2026-07-01` beta 头（普通 `role: 'system'` 文本走稳定能力，不加 beta）：

```ts
await llm.chat({
  model: 'deepseek-flash-anthropic',
  messages: [
    { role: 'user', content: '检查天气，然后查数据库。' },
    {
      role: 'system',
      content: '从现在开始只用数据库工具。',
      toolChanges: { remove: ['get_weather'], add: ['db_query'] },
      outputConfig: { effort: 'low' },
    },
    { role: 'assistant', content: '好的。' },
  ],
  // toolChanges 引用的工具必须先在 tools 中声明
  tools: [
    { name: 'get_weather', parameters: { type: 'object' } },
    { name: 'db_query', parameters: { type: 'object' } },
  ],
});
```

### 多块 Thinking 回放与缓存断点

- **多块 Thinking 回放**：多个 `thinking` / `redacted_thinking` 块（含空 `thinking` + `signature`）按顺序保存在 `Thinking.blocks` 中并可原样回放。（注：`Message.reasoning` 仍为聚合对象，暂不保留 reasoning 与 text/tool 的原始交错位置。）
- **显式缓存断点**：`caching: 'explicit'` 下可通过 `cacheBreakpoints` 按消息 `id` 标记 `cache_control: { type: 'ephemeral' }`；超过 4 个断点直接报错，不静默截断。
- **严格工具配对**：默认要求 assistant 的 `toolCalls` 紧跟对应的 `tool` 结果，否则报 `INVALID_REQUEST`。设 `compat.toolPairing: 'drop'` 或请求级 `toolPairing: 'drop'` 可启用宽松丢弃模式。

---

## Google Gemini 原生协议（`gemini-generate-content`）

直连原生 `generateContent` / `streamGenerateContent?alt=sse`（非 OpenAI 兼容层）：

```yaml
providers:
  - id: google-native
    interfaceType: gemini-generate-content
    baseUrl: https://generativelanguage.googleapis.com/v1beta
    apiKeyEnv: GEMINI_API_KEY
```

```ts
await llm.chat({
  model: 'gemini-4-argon-native',
  system: '你是一个简洁的助手。',
  messages: [{ role: 'user', content: '你好' }],
  effort: 'high',
});
```

### Thought Signatures 多轮工具回放（Gemini 3+）

库自动保留 `ToolCall.signature`、`ToolCall.providerId`（对应 `functionCall.id`）及 `ChatResult.textSignature`，下一轮原样放回 assistant 消息即可通过签名校验：

```ts
const result = await llm.chat({ model: 'gemini-4-argon-native', messages });
const call = result.toolCalls[0];
if (!call) throw new Error('没有工具调用');

await llm.chat({
  model: 'gemini-4-argon-native',
  messages: [
    { role: 'user', content: '查一下天气' },
    {
      role: 'assistant',
      content: result.text
        ? [{ type: 'text', text: result.text, ...(result.textSignature ? { signature: result.textSignature } : {}) }]
        : [],
      toolCalls: result.toolCalls, // 自动携带 signature 与 providerId
    },
    { role: 'tool', toolCallId: call.id, name: call.name, content: '{"ok":true}' },
  ],
});
```

### 协议映射细节与边界

- **消息与系统指令**：`messages` → `contents`（`assistant` → `model`，连续同角色合并）；顶层 `system`、`role: 'system'` 与 `systemSuffix` → `systemInstruction.parts`（`compat.systemPrompt: 'message'` 可折进首条 user）；不支持 `toolChanges` / `outputConfig`。
- **工具调用**：`tools` → `tools[0].functionDeclarations`（缺 `description` 自动补空串）；`tool` 消息 → `functionResponse`（内容须为文本或可解析 JSON 对象）；不支持 `deferredTools` 与 `async: true`。
- **生成与思考参数**：`maxTokens` → `maxOutputTokens`；`topP` / `topK` / `stop` / `seed` / `jsonMode` → 对应 `generationConfig` 字段。`thinkingStyle` 为 `thinking` / `extended` / `fixed` 时映射 `thinkingConfig.thinkingBudget`，为 `effort_only` / `adaptive` 时映射 `thinkingLevel`；额外字段可通过 `extraBody.generationConfig` / `extra.generationConfig` 合并。
- **路由模板**：自定义网关可在 `provider.path` 使用 `{model}` 和 `{method}` 占位符（默认 `/models/{model}:{method}`）。
- **已知边界**：原生端点自动缓存（不适用 `caching: explicit` / `cacheBreakpoints`）；暂不映射非文本输出 part、built-in tools（`googleSearch` / `codeExecution` / `serverWebSearch`）与 `streamFunctionCallArguments`；`candidateCount > 1` 仅取首个 candidate；完全自定义请求体请使用 `rawBody`。

---

## 决策模型：System One（`systemone`）

非文本生成协议：一次前向返回类型化判定、概率分布与置信度；通过 `llm.decide()` 调用。兼容阿里百炼、TypeSafe Jev、Perplexity Decisions、Microsoft Foundry 与 Cloudflare Clef。

- **请求路径**：`POST` 到 `provider.path ?? '/systemone'`；`provider.path` 支持 `{model}` 占位符（Cloudflare Clef 用 `/@cf/cloudflare/{model}` 展开 `upstream`）。
- **请求体**：`{ model, state, questions }`；可选 `image` / `images` / `assets`（三者互斥）、Perplexity 的 `mode: 'web_grounding'` 与 `max_staleness`。`model` 取 `upstream`。
- **问题类型**：`noul`（是非概率）、`choice`（`criteria` 为选项对象）、`score`（`criteria` 为等级数组）、`locate`（Perplexity 文本定位）与 `box`（TypeSafe 实验性定位框）；`instructions` 可为字符串、对象或数组。
- **响应**：`answers` 以问题 id 为 key；统一归一化 `noul.probability`、`choice`、`score`（含 `legend`）、`box`、`locate.spans`、`refusal`，并保留 `usage`、`request_id`、`latency_ms`、`search_results`、`fetched_results`。
- **鉴权与头**：默认 `Authorization: Bearer`；Microsoft Foundry 用 `auth: { header: api-key, scheme: '' }`。TypeSafe 图片/Box 需请求头 `TypeSafe-Danger-Zone-Images: true`，长上下文需 `TypeSafe-Danger-Zone-Long-Context: true`（经 `decide({ headers })` 传入）。
- **图片输入**：阿里百炼支持 `image`（单图）、`images`（多图）与 `assets`（按引用绑定到题目）；TypeSafe 使用 `assets` + 引用字符串；请求 `image` / `images` / `assets` 原样透传，库不做内容转换。

---

## 决策模型：OpenAI Decisions（`openai-decisions`）

- **请求路径**：`POST` 到 `provider.path ?? '/decisions'`，当前仅支持 `gpt-6-luna`（preset 以 `gpt-6-luna-decisions` 暴露，避免与 Responses 同名模型冲突）。
- **输入映射**：`state` 字符串原样作为 `input`；对象或对象数组包装为单条 `user` 消息的 `input_json` content part；OpenAI 消息数组原样透传。
- **问题映射**：`questions` 对象按插入顺序转为带 `name` 的数组：`noul` → `predicate`、`choice.criteria` → `choices`、`score.criteria` → `levels`。`locate` / `box` 与 `noul.criteria` 在该 wire 上会明确报 `UNSUPPORTED_FEATURE`。
- **缓存与安全字段**：支持 `promptCacheKey` → `prompt_cache_key`、`promptCacheOptions`（`mode: implicit | explicit`、`ttl: 30m`）→ `prompt_cache_options`、`safetyIdentifier` → `safety_identifier`。
- **响应**：`answers` 数组按题序与 `name` 归一化为统一答案表；`predicate` → `noul.probability`，`choice` / `score` 的概率数组转为 map，`refusal` 保留。

---

---

## 多模态输入：音频

统一音频内容块支持文件 ID、内联 base64 与文件 URI 三种来源（按 wire 校验与映射）：

```ts
type AudioPart =
  | { type: 'audio'; fileId: string; promptCacheBreakpoint?: PromptCacheBreakpoint }
  | { type: 'audio'; data: string; mediaType: string; sampleRate?: number; promptCacheBreakpoint?: PromptCacheBreakpoint }
  | { type: 'audio'; url: string; mediaType?: string; promptCacheBreakpoint?: PromptCacheBreakpoint };
```

```ts
await llm.chat({
  model: 'gpt-6.3-astra',
  messages: [{
    role: 'user',
    content: [
      { type: 'audio', fileId: 'file-abc123' },
      { type: 'text', text: '这段录音里发生了什么？' },
    ],
  }],
});
```

### 音频跨协议行为表

| 协议 | 支持来源 | Wire 映射与约束 |
|---|---|---|
| `openai-responses` | `fileId`、`data + mediaType`、`url` | `fileId` → `input_audio.file_id`；`data` → `audio_url`（base64 data URL）；`url` → `audio_url`。`audio/pcm` **必须**提供 `sampleRate`（8,000–48,000），映射为 `format: { type: 'audio/pcm', sample_rate }`；其他格式不发送 `format`。支持块级 `promptCacheBreakpoint` |
| `openai-chat-completions` | 仅内联 `data + mediaType` | 映射为 `input_audio: { data, format }`；仅支持 `audio/wav` 或 `audio/mpeg`（mp3），`fileId` / `url` 会被拒绝。库不会自动补 `modalities`，需要时请用 `extra: { modalities: ['text', 'audio'] }` |
| `gemini-generate-content` | `data + mediaType`、`url` | `data` 或 base64 `data:` URL → `inlineData`；文件 URI / 公网 URL → `fileData`（必须提供 `mediaType`）；不支持 `fileId`。Gemini 的 OpenAI 兼容端点不声明音频 |
| `anthropic-messages` | 不支持 | 官方无 audio block；配置期声明或请求携带均明确报错（`UNSUPPORTED_FEATURE`） |

> **通用约束**：音频仅允许出现在 `user` 消息中；模型若声明了 `capabilities.modalities`，必须包含 `'audio'`。

---

## 多模态输入：视频与图片

### 视频输入（`VideoPart`）

采用判别式联合（`url` 与 `data + mediaType` 二选一）：

```ts
type VideoPart = {
  type: 'video';
  fps?: number;     // > 0，上限由上游决定
  quality?: string; // 自由字符串，经 capabilities.videoQuality 映射到 wire 值
} & (
  | { url: string; mediaType?: string }  // 公网 URL、data: URL、mm_file://
  | { data: string; mediaType: string }  // raw base64（不含 data: 前缀）
);
```

```ts
await llm.chat({
  model: 'MiniMax-M4',
  messages: [
    {
      role: 'user',
      content: [
        { type: 'text', text: '这段视频发生了什么？' },
        { type: 'video', url: 'https://cdn.example/clip.mp4', fps: 2, quality: 'high' },
      ],
    },
  ],
});
```

- **角色限制**：视频仅允许出现在 `user` 消息中；模型若声明了 `capabilities.modalities`，须包含 `'video'`。
- **协议映射**：Chat → `video_url`；Responses → `input_video`；Anthropic → `{ type: 'video', source }`（MiniMax 支持）；Gemini → URL 走 `fileData`（Files API URI / YouTube），base64 或 `data:` URL 走 `inlineData`。
- **画质映射（`capabilities.videoQuality`）**：将通用档位映射到目标 wire 值（未命中原样下发），例如 preset 为 MiniMax 预置 `medium → default`（映射到 `detail`），为 Gemini native 预置 `medium/default → MEDIA_RESOLUTION_MEDIUM`（映射到 `mediaResolution.level`）。专有参数（如 `maxLongSidePixel`）请走 `rawBody`。

### 图片输入

- 支持 `raw base64` 或 `data:` URL（自动归一化）。
- 允许出现的消息角色：`user` 全协议支持；`tool` 结果支持 Anthropic / Responses / OpenAI Chat Completions；`assistant` 仅支持 Gemini；`system` 不支持。
- OpenAI Chat Completions 的 tool 图片默认 `compat.toolImages: 'inline'`，直接在该 tool 消息的 `content` 数组发送 `image_url`；设为 `'extract'` 时，tool 消息保留文本（纯图片使用占位文本），图片合并到该轮 tool 结果之后的一条合成 `user` 消息，适合拒绝非标准 tool 多模态 content 的严格后端。

---

## 请求字段归属矩阵

在不支持的 wire 上使用专属结构会抛出 `UNSUPPORTED_FEATURE`（`force: true` **不可绕过**）：

| 请求字段 | 适用 Wire | 说明 |
|---|---|---|
| `configurationUpdates` | `openai-responses` | 在最新 user 输入前插入 `configuration_update`，动态改 effort/format |
| `promptCacheOptions` | `openai-responses` / `openai-chat-completions` | Responses：`mode` / `ttl`(5m/1h/30m/12h) / `prewarm`；Chat：`mode: implicit` / `ttl`(5m/1h) → `prompt_cache_options` |
| `promptCacheKey` | `openai-responses` | 独立缓存记账 → `prompt_cache_key` |
| `reasoningMode` | `openai-responses` | `standard` / `pro` → `reasoning.mode`；需模型声明 |
| `serviceTier` | `openai-responses` / `openai-chat-completions` | → `service_tier`；需模型声明，支持自定义 tier |
| `promptCacheBreakpoint` | `openai-responses` | 文本 / 音频块显式缓存断点 → `prompt_cache_breakpoint` |
| `async: true` 工具 | `openai-responses` | 异步工具声明与回放 |
| `serverWebSearch` | `openai-responses` | 在 `tools` 末尾附加内置 `{"type":"web_search"}` |
| `persistentReasoning` | `openai-responses` + `llm.responses.*` | 自动 `background` + `clock` + `reasoning.experimental.persistent`；需模型声明 |
| `background` / `backgroundOptions` | `openai-responses` + `llm.responses.*` | 后台任务与 `soonest` / `2h` / `8h` 窗口 |
| `store` / `previousResponseId` | `openai-responses` | stored / stateless 续跑控制；`continue()` 会自动选择 |
| `cacheBreakpoints` | `anthropic-messages` + `caching: explicit` | 按消息 `id` 设置 `cache_control` 断点（超过 4 个报错，不静默截断） |
| `role: 'system'` 的 `toolChanges` / `outputConfig` | `anthropic-messages` | 会话末尾动态增删工具与调整逐消息 effort |
| `deferredTools` / 工具级 `deferLoading` | `openai-chat-completions` / `anthropic-messages` | 需声明 `capabilities.deferLoading`，不会静默忽略 |
| text / tool `signature` | `gemini-generate-content` | 回放 `thoughtSignature`（Gemini 3+ 多轮工具调用需要） |
| `toolPairing` | `anthropic-messages` | 请求级覆盖工具配对策略（`'error'` \| `'drop'`） |
| `system` / `systemSuffix` | 全部 | `system` 为稳定前缀，`systemSuffix` 为动态尾部 |
| `headers` | 全部 | 请求级额外 HTTP 头（如动态 User-Agent） |
| `rawBody` | 全部 | `RawBodyChatRequest` 变体：直接发送预构造协议体，复用本库认证/重试/超时/SSE 解析 |
