# @snnh/llm-api

配置驱动的轻量 LLM 客户端：**厂商与模型写在配置里，不在代码里**。定位是替代 LiteLLM / pi-ai 的调用层，而不是替代它们的代理网关。

- 三层配置：`providers`（端点/协议/凭据）→ `families`（模型家族回退）→ `models`（单模型差异）
- 加一个模型：改配置；加一个同协议厂商：加一条 provider
- 四类 wire：Chat Completions、Anthropic Messages、OpenAI Responses、Gemini `generateContent`
- 统一 `chat()` / `chatStream()`；流式工具调用、thinking、usage 归一
- 配置接口：`schema` / `describe` / `validate` / `apply` / `save` / `onConfigChange` / `discover`
- 参数克制：未提供、未声明、非必需的字段一律不发

详细设计记录保存在本地、不随仓库发布；版本记录见 [CHANGELOG.md](./CHANGELOG.md)。

> 已发布到 npm：`npm install @snnh/llm-api`。仓库也附带 `dist/`，支持 git 依赖或 `npm ci --ignore-scripts` 直接使用。

## 安装与构建

```sh
pnpm install
pnpm build          # tsc -> dist（库以 dist 发布，测试/示例都跑 dist）
```

`yaml` 是可选 peer dependency：只使用 JSON 配置时无需安装；`loadConfig` / `save` 处理 `.yaml` / `.yml` 时会提示安装。

## 快速开始

```yaml
version: 1
providers:
  - id: deepseek
    interfaceType: openai-chat-completions
    baseUrl: https://api.deepseek.com/v1
    apiKeyEnv: DEEPSEEK_API_KEY
families:
  - id: deepseek
    match: ['deepseek-']
    provider: deepseek
    contextWindow: 1000000
    capabilities: { tools: true, thinkingStyle: thinking }
```

```ts
import { createLLM, loadConfig } from '@snnh/llm-api';

const config = loadConfig('llm-api.config.yaml');
const llm = createLLM(config, { source: 'llm-api.config.yaml' });
// 生产启动可用 { validateOnCreate: true }：初始配置有 error 诊断时直接失败

const result = await llm.chat({
  model: 'deepseek-reasoner',            // 或 'deepseek/deepseek-chat'
  system: '你是一个简洁的助手。',
  messages: [{ role: 'user', content: '你好' }],
});

for await (const event of llm.chatStream({
  model: 'deepseek-reasoner',
  messages: [{ role: 'user', content: '讲个笑话' }],
})) {
  if (event.type === 'text_delta') process.stdout.write(event.text);
}
```

## 配置三层

| 层 | 作用 | 关键字段 |
|---|---|---|
| `providers[]` | 怎么连 | `interfaceType`、`baseUrl`、`auth` / `apiKeyEnv`、`headers`、`caching`、`includeUsage`、`extraBody`、`toolFields`、`fieldMap`、`discover`、超时/重试/并发/字节上限 |
| `families[]` | 没写 model 时用什么 | `match`（前缀/正则）、`contextWindow`、`maxOutput`、`defaults`、`capabilities` |
| `models[]` | 单个模型的差异 | `upstream`、`aliases`、`interfaceType`、`capabilities`、`defaults` 等 |

解析顺序：`model > family > provider`。`models` 是可选的补丁：标量替换、映射字段按 key 合并、`null` 删除。provider/family/model 的 `id` 与 `aliases` 允许汉字、字母、数字、点、下划线、短横线、冒号和斜杠（最长 64）；精确声明 id/alias 优先于 `provider/model` 解析，原始厂商名建议写入 `upstream`。`families[].defaults` / `models[].defaults` / `maxOutput` 是推荐 fallback，不是用户意图的替代；请求构造只采用请求显式传入的 `maxTokens` / `temperature` / `topP` / `topK`，只有 `defaults.apply: true` 时才让 defaults 作为请求 fallback，且请求值优先。只有上游必填（Anthropic 的 `max_tokens`）或用户显式启用的能力需要相关字段时才发送。声明模型可以完全自描述，不强制绑定 family；没有 family 时使用 provider/model 自身配置并给 warning。`capabilities` 仍用于声明上游可接受范围，超出声明会明确报错，而不是静默套用家族默认值。
`fieldMap` / `compat.maxTokensField` / `toolFields` 只能重命名厂商字段，不能覆盖适配器拥有的 `model` / `messages` / `tools` / `role` / `content` 等 wire 核心字段；危险映射会在 `validate()` 中报错，`force` 不会绕过。`compat.maxTokensField` 仍可正常命名为 `max_tokens` / `max_output_tokens` / `maxOutputTokens`。
顶层 `defaults` 提供生产环境可调的兜底项：`caching`、`connectTimeoutMs`、`streamIdleTimeoutMs`、`bodyIdleTimeoutMs`（非流式响应体空闲，默认跟随 `streamIdleTimeoutMs`）、`maxEventBytes`（单个 SSE 事件，默认 8 MiB）、`maxResponseBytes`（非流式响应体，默认 64 MiB）、`maxConcurrent`（默认不限制）、`maxBufferedEvents`（流式事件缓冲条数，默认 100000，0 表示不限制）、`maxBufferedBytes`（流式事件缓冲字节数，默认 64 MiB，0 表示不限制）、`contextWindow`（默认 256000）、`maxOutput`（默认 65536）和 `retry`。provider 上的 `connectTimeoutMs` / `streamIdleTimeoutMs` / `bodyIdleTimeoutMs` / `maxEventBytes` / `maxResponseBytes` / `maxConcurrent` / `maxBufferedEvents` / `maxBufferedBytes` / `retry` 可逐端点覆盖全局值；模型和家族仍可覆盖 `contextWindow` / `maxOutput`。`retry.maxAttempts` 是**包含首次请求的总尝试次数**（`1` 表示不重试，默认 `3`）；`retry.networkErrors: true` 才会重试连接/DNS 等 fetch 阶段错误；`Retry-After` 最长等待 60 秒，退避带随机抖动。


能力声明（`capabilities`）：`modalities`、`videoQuality`、`tools`、`thinking`、`thinkingStyle`（沿用 openwebcode 六值）、`effort`（仅 UI 提示，不映射）、`unsupportedParams`（模型可能拒绝的请求字段，仅建议）、`reasoningContent`、`outputConfigEffort`（Anthropic：thinking 形态也发 `output_config.effort`）、`deferLoading`、`parallelToolCalls`、`responsesEncryptedReplay`。当前 wire 暂不支持的能力组合**可以照常声明**，配置期默认不因此拒绝；只有请求实际使用到该能力时，才返回 `UNSUPPORTED_FEATURE`，消息为“暂不支持该功能”。需要 0.2.0 式配置期提前报错时，创建实例传 `strictCapabilities: true`。`modalities` 声明后带未列出的图片/视频、思考模式不在列表仍会在请求期报错；`unsupportedParams` 不拦截——参数原样下发，上游错误原样返回。

### 强制模式

配置根、provider、family、model 都可写 `force: true`，最具体层优先。开启后**跳过运行时的能力声明校验**（图片/视频、`thinking`、`tools`、`deferLoading`），按用户设置下发，模型拒绝时由上游报错：

```yaml
force: true              # 整份配置
# 或
models:
  - id: my-model
    force: true          # 只放开这一条
```

强制模式不绕过配置 schema、wire 结构校验（`cacheBreakpoints` 只能 Anthropic、异步工具只能 Responses、Gemini 不支持延迟工具/显式缓存）；暂不支持的能力声明仍可保留，真正使用时才报“暂不支持该功能”，不会因为声明本身把模型标成 error。

Responses 线改思考深度用 `configurationUpdates`，不必改请求级 `reasoning.effort`：

```ts
await llm.chat({
  model: 'gpt-6.2-astra',
  messages: [{ role: 'user', content: '继续分析失败模式。' }],
  configurationUpdates: [{ reasoning: { effort: 'high' } }],
});
```

GPT-5.6 及以后在 Responses 上用 `promptCacheOptions` 控制缓存生命周期；`mode: 'explicit'` 时可在文本块上放断点，块级 `ttl` 覆盖请求级值：

```ts
await llm.chat({
  model: 'gpt-6.2-astra',
  messages: [{
    role: 'user',
    content: [{
      type: 'text',
      text: '稳定前缀',
      promptCacheBreakpoint: { mode: 'explicit', ttl: '12h' },
    }],
  }],
  promptCacheOptions: { mode: 'explicit', ttl: '30m' },
  promptCacheKey: 'tenant:42',
});
```

`ttl` 只接受 `'30m'` / `'12h'`；`prewarm: true` 用于只写缓存、不生成输出；`promptCacheKey` 用于独立缓存记账。`promptCacheOptions`、`promptCacheBreakpoint` 与 `promptCacheKey` 都只在 `openai-responses` 上可用，其他 wire 会结构性拒绝。

Responses 没有 `stop` / `seed` / `topK` / `thinking` 的直接字段，这四个请求参数会结构性拒绝；需要透传时用 `extra`。`maxTokens` 低于 16 会返回 `INVALID_REQUEST`，不会被静默改成 16。

DeepSeek 的 Responses 线用请求级 effort 切换，并回放纯文本 reasoning：

```ts
const llm = createLLM(loadConfig('presets/mainstream-2026-12.config.yaml'));
await llm.chat({
  model: 'deepseek-flash',           // 或 deepseek-v4-pro-responses
  messages: [{ role: 'user', content: '继续。' }],
  effort: 'max',
});
```

### 会话末尾更新工具/思考

Anthropic Messages 线支持在 `messages` 末尾追加 `role: 'system'` 的更新消息；`tool_addition` / `tool_removal` 引用的是请求 `tools` 里已声明的工具，`output_config.effort` 改变后续轮次的思考强度：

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
  // 两个工具都必须先在这里声明
  tools: [
    { name: 'get_weather', parameters: { type: 'object' } },
    { name: 'db_query', parameters: { type: 'object' } },
  ],
});
```

适配器会自动带上 `mid-conversation-tool-changes-2026-07-01` 和 `mid-conversation-output-config-2026-07-01` beta 头；当前只在 `anthropic-messages` 上生效。

Anthropic 的多个 `thinking` / `redacted_thinking` 块会按顺序保存在 `Thinking.blocks` 中，并可原样回放；空 `thinking` + `signature` 也会保留。仍未建模的是 reasoning 块与文本/tool 调用之间的原始交错位置——`Message.reasoning` 仍是一个聚合对象。

工具配对默认严格：assistant 的 `toolCalls` 必须紧跟着 `tool` 结果，否则报 `INVALID_REQUEST`；设 `compat.toolPairing: drop` 或请求级 `toolPairing: 'drop'` 可恢复丢弃无结果调用/孤立结果/重复结果的宽松行为。

### Google Gemini 原生协议

`interfaceType: gemini-generate-content` 走原生 `generateContent` / `streamGenerateContent`，不是 OpenAI 兼容层：

```yaml
providers:
  - id: google
    interfaceType: gemini-generate-content
    baseUrl: https://generativelanguage.googleapis.com/v1beta
    apiKeyEnv: GEMINI_API_KEY
```

```ts
await llm.chat({
  model: 'gemini-4-argon-native',
  system: '你是一个简洁的助手。',
  messages: [{ role: 'user', content: '你好' }],
  thinking: 'enabled',
  thinkingBudgetTokens: 2048,
});
```

映射规则：

- `messages` → `contents`（`assistant` → `model`）；图片 → `inlineData`；视频 URL → `fileData`，视频 base64 / data URL → `inlineData`；连续同角色内容合并。
- 顶层 `system`、所有 `role: 'system'` 消息和 `systemSuffix` → `systemInstruction.parts`；原生协议没有会话中 system 角色，`toolChanges` / `outputConfig` 仍结构性拒绝。`compat.systemPrompt: message` 则折进第一条 user 内容。
- `tools` → `tools[0].functionDeclarations`；缺少 `description` 时补空字符串（官方 proto 标记为 required）。`tool` 消息 → `functionResponse`，工具结果必须是文本或可解析为 JSON 对象。本库未映射 Gemini 的延迟加载/异步工具，`deferredTools` 与 `async: true` 会拒绝。
- `maxTokens` → `maxOutputTokens`；`topP` / `topK` / `stop` / `seed` / `jsonMode` → `generationConfig.topP` / `topK` / `stopSequences` / `seed` / `responseMimeType: "application/json"`。
- `thinkingStyle` 决定思考字段：`thinking` / `extended` / `fixed` 映射 `thinkingConfig.thinkingBudget`（调用方给 `thinkingBudgetTokens`，库不臆造），`effort_only` / `adaptive` 把 `effort` 原样映射 `thinkingLevel`；`enable_thinking` 在 Gemini 上可以声明，但请求实际使用 thinking/effort 时返回“暂不支持该功能”；`effort_only` + `thinking: disabled` 会拒绝。额外的 `generationConfig` 字段可用 `extraBody.generationConfig` 或 `extra.generationConfig` 合并。
- 原生端点自动缓存；`caching: explicit` 与 `cacheBreakpoints` 不适用。

**Thought signatures**：Gemini 3+ 的多轮工具调用需要回放 `thoughtSignature`。库把 function call 上的签名放到 `ToolCall.signature`（流式事件 `tool_call.signature`），把 text part 上的签名放到 `ContentPart.signature`（流式事件 `text_end.signature`；聚合结果 `ChatResult.textSignature`）；provider 返回的 `functionCall.id` 保留在 `ToolCall.providerId`，回放时同时写入 `functionCall.id` 与 `functionResponse.id`。原样放回 assistant 消息即可：

```ts
const result = await llm.chat({ model: 'gemini-4-argon-native', messages: [...] });
const call = result.toolCalls[0];
if (!call) throw new Error('没有工具调用');
await llm.chat({
  model: 'gemini-4-argon-native',
  messages: [
    { role: 'user', content: '查一下天气' },
    {
      role: 'assistant',
      content: result.text ? [{ type: 'text', text: result.text, ...(result.textSignature ? { signature: result.textSignature } : {}) }] : [],
      toolCalls: result.toolCalls,       // 含 signature 与 providerId
    },
    { role: 'tool', toolCallId: call.id, name: call.name, content: '{"ok":true}' },
  ],
});
```

原生响应中的非文本 part（例如图片输出）暂不进入统一事件模型；`candidateCount > 1` 时只取第一个 candidate；assistant 文本与 tool call 会按「先 text、后 functionCall」重组，不保留原始 part 交错。Gemini 的 built-in tools（`googleSearch` / `codeExecution` 等）与 `streamFunctionCallArguments`（`partialArgs`）尚未映射，`extra.tools` 不会注入，`serverWebSearch` 与 `streamFunctionCallArguments` 对应的 `toolConfig` 会结构性拒绝；`rawBody` 仍可用于完全接管请求体。

### 视频输入

视频块是判别式联合，`url` 与 `data + mediaType` 二选一：

```ts
type VideoPart = {
  type: 'video';
  fps?: number;                 // > 0；上限由上游决定
  quality?: string;             // 自由值，经 capabilities.videoQuality 映射
} & (
  { url: string; mediaType?: string } |       // 公网 URL、data: URL、mm_file://
  { data: string; mediaType: string }         // raw base64，不含 data: 前缀
);
```

```ts
await llm.chat({
  model: 'MiniMax-M4',
  messages: [{
    role: 'user',
    content: [
      { type: 'text', text: '这段视频发生了什么？' },
      { type: 'video', url: 'https://cdn.example/clip.mp4', fps: 2, quality: 'high' },
    ],
  }],
});
```

- 视频只允许出现在 `user` 消息；`system` / `assistant` / `tool` 中的视频会结构性拒绝；工具结果不接收视频。
- 若模型声明了 `capabilities.modalities`，其中必须包含 `video`，否则请求报 `UNSUPPORTED_FEATURE`；未声明 `modalities` 时与图片一致，不做额外限制。`force: true` 可跳过能力声明，但不跳过位置与形状校验。
- 映射：Chat → `video_url`；Responses → `input_video`；Anthropic → `{type:'video', source}`（MiniMax 支持，原生 Claude 不声明 video 即可本地拒绝）；Gemini → URL 走 `fileData`（Files API URI 或 YouTube），base64/data URL 走 `inlineData`。
- `video_url` / `input_video` 主要面向 MiniMax、Qwen、OpenRouter 等兼容端点；OpenAI 官方 Chat 端点不收视频，未在配置里声明 `video` 的模型会被本地拒绝。
- `data:` URL 会在 Anthropic/Gemini 上拆成 base64 + MIME；Chat 原样作为 `video_url`，Responses 原样作为 `input_video.video_url`。普通公网视频在 Gemini 上需先上传为 Files API URI，或改用 base64。
- `fps` 映射到 Chat/Responses/Anthropic 的视频 `fps`，以及 Gemini 的 `videoMetadata.fps`；库只校验 `> 0`，范围由上游决定。
- 这些字段名按 wire 固定，是否接受取决于上游；preset 只给 MiniMax 与 Gemini native 预置了 `quality` 映射，其他端点请自行确认或继续用 `rawBody`。
- `quality` 是自由字符串；模型/家族的 `capabilities.videoQuality` 把用户值映射为 wire 值，未命中则原样下发。preset 给 MiniMax `medium → default`，给 Gemini native `medium/default → MEDIA_RESOLUTION_MEDIUM`；MiniMax 映射到 `detail`，Gemini 映射到 `mediaResolution.level`。

```yaml
capabilities:
  videoQuality:
    medium: default
    high: high
```

- `maxLongSidePixel` 等 MiniMax 专有精细控制仍未抽象，需要时用 `rawBody`。

## 请求字段与 wire 归属

| 字段 | 适用 wire | 说明 |
|---|---|---|
| `configurationUpdates` | `openai-responses` | 在最新 user 输入前插入 `configuration_update`，会话中改 effort/format |
| `promptCacheOptions` | `openai-responses` | `mode` / `ttl` / `prewarm` → `prompt_cache_options` |
| `promptCacheKey` | `openai-responses` | 独立缓存记账 → `prompt_cache_key` |
| `promptCacheBreakpoint` | `openai-responses` | 文本内容块上的显式断点 → `prompt_cache_breakpoint` |
| `cacheBreakpoints` | `anthropic-messages` + `caching: explicit` | 按消息 id 选择 `cache_control` 断点；超过 4 个直接报错，不会静默截断 |
| `role: 'system'` 消息 | `anthropic-messages` | 普通文本走官方稳定的会话中 system 能力，不额外加 beta；`toolChanges` / `outputConfig` 仍按对应 beta 发送 |
| `deferredTools` / 工具级 `deferLoading` | chat-completions / anthropic-messages | 两者都要求 `capabilities.deferLoading`，否则报错；不会静默去掉标志 |
| `async: true` 工具 | `openai-responses` | 异步工具声明与回放 |
| `serverWebSearch` | `openai-responses` | 在 `tools` 末尾附加内置 `{"type":"web_search"}`；Chat/Anthropic/Gemini 结构性拒绝 |
| `system` / `systemSuffix` | 全部 | `system` 是稳定前缀，`systemSuffix` 是追加在末尾的动态尾部 |
| `headers` | 全部 | 请求级额外 header（如动态 User-Agent） |
| `rawBody` | 全部 | `RawBodyChatRequest` 变体：协议 body 由调用方预构造、`messages` 不参与映射；认证/重试/超时/事件解析仍由库处理 |
| 视频内容块 | chat-completions / anthropic-messages / openai-responses / gemini-generate-content | `url` 或 `data` + `mediaType`；可选 `fps` / `quality`；仅 user 消息；声明 `modalities` 时需包含 `video` |
| 图片内容块 | chat-completions / anthropic-messages / openai-responses / gemini-generate-content | user 消息通用；tool 结果仅 Anthropic / Responses；assistant 仅 Gemini；system 不支持；`data` 可为 raw base64 或 `data:` URL，库会归一化 |
| text / tool `signature` | `gemini-generate-content` | 回放 `thoughtSignature`（Gemini 3+ 多轮工具调用需要） |

wire 不支持的结构会抛 `UNSUPPORTED_FEATURE`，`force: true` 不绕过这些结构性校验。

## 事件与增量边界

`chatStream()` 统一事件：`text_delta` / `text_end` / `thinking_delta` / `thinking_end` /
`tool_call_delta` / `tool_call` / `server_tool` / `web_search_call` / `usage` / `done` / `error`。

- `thinking_end.item`：Responses 返回的完整 reasoning item，适合原样回放；`signature` 保留 item id / Gemini thought signature。聚合结果包含多个 reasoning item 时，`thinking.items` 按输出顺序给出全部 item（`thinking.item` 保留最后一个以兼容旧代码）。
- `text_end.itemId` / `phase`：Responses message item 的权威 id/phase，调用方可自行编码成签名落盘。
- `text_end.signature` / `tool_call.signature`：Gemini `thoughtSignature`，原样回放才能通过多轮工具签名校验；`tool_call.providerId` 是 provider 的 `functionCall.id`，应与 `functionResponse.id` 配对。
- `server_tool` 是实时活动；`web_search_call` 携带完整 item，按「Pass back as-is」回放。
- `rawBody` 适合宿主已有协议构造器时只接管传输层；库仍负责 SSE 分帧、idle 超时、事件上限、
  HTTP 错误分类与取消。

## 不瞎传

1. `undefined` / `null` / 空数组 / 空对象不写进请求；
2. 没声明的不发：`caching: auto|none` 不打 `cache_control`、未声明 `thinkingStyle` 不发思考参数、`includeUsage: false` 不发 `stream_options`；请求显式使用暂不支持的思考/能力字段时返回“暂不支持该功能”，而不是静默忽略；
3. 非必需的不发：`max_tokens` / `temperature` / `top_p` / `top_k` / `stop` / `seed` / `response_format` 只在请求显式给出时发；`families[].defaults` / `models[].defaults` 默认不会替请求补这些字段，只有 `defaults.apply: true` 时才参与 fallback；上游必填或显式启用的能力字段是例外；
4. Anthropic 的 `max_tokens` 是上游必填，按 `请求 → apply 时的 defaults.maxTokens → maxOutput` 取值；`maxOutput` 未配置时使用库的保守默认值 65536；
5. `effort` / `thinking` / `thinkingBudgetTokens` 原样下发，库不做档位映射。

## 错误与截断

- `LLMError.code`：429 默认是 `RATE_LIMITED`，余额/额度耗尽（如 `insufficient quota`、`credit balance is too low`）是 `QUOTA_EXHAUSTED`；工具参数 JSON 解析失败是 `INVALID_TOOL_ARGUMENTS`。`LLMError.reason` 提供 `rate-limited` / `quota-exhausted` / `tool-arguments-invalid` / `tool-arguments-truncated` 等机器可读原因。
- 流缺少协议终端事件时，`done.truncated` 和 `ChatResult.truncated` 为 `true`；默认仍把 `stopReason` 判为 `error`。`compat.terminalEvent: 'optional'` 让“网关本来就不发终端事件”的流以 `end_turn`/`tool_use` 收尾，但仍保留 `truncated: true`，避免下游无脑重试。
- 请求级 `toolPairing: 'drop'` 覆盖 `compat.toolPairing`，用于中断回合后清理无结果调用/孤立结果。

## 配置接口

```ts
llm.schema        // JSON Schema，可直接喂表单生成器
llm.describe()    // 当前配置，密钥/URL 凭据脱敏；ProviderView.baseUrl 同样脱敏
llm.validate(next) // 带 JSON 路径的诊断，不动线上配置；不传参数时检查当前配置（含未知字段警告）
llm.apply(next)   // 事务式热替换：失败则旧配置不变；在途请求保持旧快照
await llm.save()  // 原子写回 source；source 是符号链接时写目标文件而非替换链接，并保留不认识的字段、原始密钥与未变字段的 YAML 注释
llm.onConfigChange(fn)
// createLLM(config, { validateOnCreate: true }) 可在启动时把初始 error 诊断直接抛出
// createLLM(config, { strictCapabilities: true }) 恢复 0.2.0 式配置期能力错误
await llm.discover('deepseek') // 候选元数据，不落盘
await llm.refresh('deepseek')  // 候选进内存缓存，models() 能看到
// 未配置 discover.path 时，从 provider.path 推导同目录的 /models
// （例如 /v1/chat/completions -> /v1/models）；不依赖第一个模型条目。
// 发现模型支持 provider/model 地址（如 p/live-1）；非法 contextWindow/maxOutput 会被忽略。
// paths/readPath 支持 $.data[0].embedding 与 $.data[*].embedding 两种写法。
// 重复 alias 可由显式 provider 提示消歧；没有提示时沿用首个声明（保留兼容 warning）。
// 发现结果优先命中 family（或 provider/default family）；未命中时使用
// provider 级 draft 直接 chat，capabilities 等未声明项保持为空。
llm.concurrency()              // { active, queued, peak }，按 provider
```

## 网页参考实现

```sh
pnpm build
pnpm web        # http://127.0.0.1:8788
# 或指定配置：node examples/web/server.mjs --config path/to/config.yaml --port 8788
```

三块页面：配置（JSON 编辑 + 校验路径 + 应用 + 写回 + 脱敏）、模型（声明列表 + 家族回退 + 端点发现/加入草稿）、对话（流式 text/thinking/tool/usage）。Web 对 HTTP 错误、前端网络错误和 SSE error 都会给出明确提示；“加入 models”会生成符合 `idSchema` 的安全 id，把候选原始 id 写入 `upstream`，按最长 provider 兼容 family 匹配并保留上下文/输出元数据。网页由 `describe()` 拿脱敏配置，保存时服务端把掩码密钥还原（含 `baseUrl` 的 userinfo/敏感 query、provider/family/model 的 `extraBody` 等嵌套值），不会写坏文件；provider id 重命名时密钥按 id 或端点恢复；同位置的新 provider 不会继承旧密钥，无法恢复的占位符直接拒绝写盘，删除 `apiKey` 视为显式清除。`/api/*` 只接受 Host 为 `127.0.0.1` / `localhost` / `[::1]` 的同源请求；静态页面和 JSON/SSE 响应带 CSP、`X-Frame-Options: DENY` 等安全头，静态路径查询不会走对象原型链。
写配置的接口要求 `application/json` 和 `{ config }`，非 JSON / 非法 JSON / 缺少 config / 超大 body 分别返回 `415` / `400` / `400` / `413`；`/api/save` 先应用再写回；写盘失败会回滚内存配置，避免“页面显示已应用但文件没变”。`/api/chat` 在写 200/SSE 响应头前校验请求体，并对 SSE 写入施加背压，避免浏览器慢读时无限堆积。

## 示例与测试

```sh
export DEEPSEEK_API_KEY=...
pnpm example    # 流式打印，展示生效模型视图
pnpm test       # 213 个契约测试（node:test + 本地 mock 上游）
pnpm verify:registry  # 发布后核对 npm version / latest / deprecated
# CI 会同时执行 typecheck、test 和 npm pack --dry-run
# 发布包包含 source map / declaration map，并保留 src/ 供映射回源码
node --test tests/dialects.test.mjs   # 国内模型方言矩阵：只改配置
```

## 方言矩阵

`examples/domestic.config.yaml` 是同一套代码适配四家方言的配置样例：

| 家族 | 协议 | 思考写法 | 缓存 |
|---|---|---|---|
| deepseek | chat-completions | `thinking: {type}` | 端点自动 |
| glm | anthropic-messages | `thinking: {type}` | 服务端自动（不发 `cache_control`） |
| qwen | chat-completions | 顶层 `enable_thinking` | 端点自动 |
| kimi-k3 / kimi-for-coding | chat-completions | `reasoning_effort`（原样）/ 恒开 | 端点自动 |

`tests/dialects.test.mjs` 用同一份配置打 mock 上游，逐字断言请求体——这就是"加模型不改代码"的证据。

## 内置主流配置（2026-12-05 核对）

`presets/mainstream-2026-12.config.yaml`：21 个端点、38 个家族、29 个旗舰模型条目，开箱即用。

```ts
const config = loadConfig('presets/mainstream-2026-12.config.yaml');
const llm = createLLM(config, { source: 'presets/mainstream-2026-12.config.yaml' });
await llm.chat({ model: 'claude-opus-5-5', messages: [...] });
```

覆盖与关键事实（仅声明已核对的项）：

| 厂商 | 当前型号 | 上下文 / 输出 | 方言 |
|---|---|---|---|
| DeepSeek | chat：v4-pro / v4.1-flash；Responses：deepseek-flash / v4-pro-responses；Anthropic：*-anthropic | 1M / 384K | chat：`thinking:{type}` + `reasoning_content` 回放；Responses：`reasoning.effort` + plain-text reasoning；Anthropic：`thinking` + `output_config.effort` + 末尾工具变更 |
| Qwen | qwen3.8-max / qwen3.8-flash / qwen3.7 | 1M / 64K | 顶层 `enable_thinking` |
| 智谱 GLM | glm-5.3 / 5.2 / 5 | 1M / 128K | Anthropic 协议；5.3 思考恒开（`output_config.effort`），服务端自动缓存 |
| Kimi | kimi-k3 / k2.6 / k2.7 / for-coding | 1M、256K / 128K | k3 只收 `reasoning_effort`，动态工具加载 |
| MiniMax | M4（Anthropic / OpenAI / Responses）、M3.1-Flash / M3 / M2 | 1M / 256K（M4，Anthropic 默认 128K）；1M、256K / 128K | M4 三条线；Anthropic 用 `thinking: adaptive` + `output_config.effort`，OpenAI 用 `reasoning_effort` + `reasoning_content`，Responses 用 `reasoning.effort`；M3.1 用 `reasoning_effort` |
| 百度 | ernie-5 / 4.5-vl | 256K / 64K | `thinking:{type}`，视频输入 |
| 腾讯 / 豆包 / 阶跃 | hy3 / hy4、doubao-*、step-* | 256K / 64K | family 前缀匹配，具体 ID 用 `discover()` 取 |
| OpenAI | gpt-6.2-astra / 6.2-sol、6-astra / 6.1-sol / 6-luna | 1.05M / 128K | Responses；`reasoning.effort`（6.2 不收 `none` / `minimal`，且建议移除 `temperature` / `top_p` / `top_logprobs`）+ `prompt_cache_options` + 加密推理回放 + 异步工具 |
| Anthropic | opus / sonnet / haiku 5.5、fable 5.2 | 1M / 128K | adaptive 思考 + `output_config.effort`，显式缓存断点 |
| Google | gemini-4-argon / gemini-3.8-flash（OpenAI 兼容）；`*-native`（原生） | 1M / 64K | 兼容层用 `extra: { thinking_level }`；原生线 `effort` → `thinkingLevel`，签名可回放 |
| xAI | grok-4.7 | 500K / 64K | `reasoning_effort` |
| Mistral | mistral-large-4 | 1M / 64K | `max_completion_tokens` |
| 聚合 / 本地 | OpenRouter、Ollama | 按家族 | OpenRouter 推荐显式 `provider: 'openrouter'`；斜杠/冒号 id 可直接声明，原始名写 `upstream` |

注意：

- 上下文/输出是核对日的官方值；不确定的取保守值并写在注释里，生产前用 `llm.model(id)` 核对。
- **不做价格统计**，preset 里没有任何价格字段。
- OpenRouter 的路由名形如 `anthropic/claude-opus-5-5`。写入 `upstream` 最清晰；若直接作为模型 id，精确声明 id 优先于 `provider/model` 解析，显式 `provider: 'openrouter'` 仍然推荐。provider id 也可含 `/`，按最长 provider 前缀匹配。
- Ollama 用占位 key（本地服务通常不校验，但兼容层要求非空）。
- 模型下线只改 `match` / `models`，不用改代码。
- **GPT-6.2**：工具调用只能走 Responses，preset 的 `openai` 端点即 Responses；`none` / `minimal` 会被服务端 400，preset 只声明 `low`–`max`；官方要求 reasoning effort 非 `none` 时移除 `temperature` / `top_p` / `top_logprobs`（Chat 还要移除 `logprobs`），本地只把这些写进 `unsupportedParams` 建议、不拦截，原样发给上游，400 也原样返回。
- **GPT-6.2 的推理项**会因前缀编辑、`safety_identifier` 变化或跨模型家族被服务端丢弃；多轮请保持前缀不变并回放完整输出项。会话中改思考深度用 `configurationUpdates`（插在最新 user 消息前）；prompt cache 生命周期用 `promptCacheOptions`。WebSocket 的 mid-turn steering 尚未封装。
- **MiniMax M4** 默认裸名 `MiniMax-M4` 走官方推荐的 Anthropic Messages（Bearer 鉴权）；`MiniMax-M4-openai` 与 `MiniMax-M4-responses` 分别走另外两条线。Anthropic 线只接受 `enabled` / `adaptive`；OpenAI/Responses 线是 `effort_only`，不接受 `thinking` 开关，用 `effort` 调深度。`effort` 支持 `low`–`max`。三条线都接受统一的视频块。
- **DeepSeek 没有 `configuration_update`**：Responses API 是 stateless 的，input item 里的其他类型会被忽略；改思考深度直接改请求级 `reasoning.effort`（`none` / `low` / `high` / `max`）。**Anthropic Messages 线**则用末尾 `role: 'system'` 消息更新工具与逐消息 effort。`deepseek-flash` 支持图片，`deepseek-v4-pro` 不支持。

## 支持范围

| 接口 | 状态 |
|---|---|
| `openai-chat-completions` | ✅ 流式/非流式、tools、usage、thinking、includeUsage |
| `anthropic-messages` | ✅ 流式/非流式、tools、thinking 签名与多块 `redacted_thinking` 回放、末尾 system/tool/effort 更新、explicit/auto 缓存、deferLoading |
| `openai-responses` | ✅ 非流式 + SSE、function_call、异步工具（`async: true`）、`configurationUpdates`、`promptCacheOptions` / `promptCacheKey` / 显式断点、加密/纯文本推理回放 |
| `gemini-generate-content` | ✅ 原生流式/非流式、`contents/parts`、`systemInstruction`、function calling、thinkingConfig、usage、thought signature 回放、`discover()` |
| 视频输入 | ✅ Chat `video_url`、Responses `input_video`、Anthropic `video`（MiniMax）、Gemini `inlineData` / `fileData`；仅 user 消息 |
| embeddings / rerank / images | ✅ 端点映射可配（`embed` / `rerank` / `image`）；embedding 默认按响应 `index` 排序，数组输入会校验数量与索引完整性；`readPath` 支持 `[0]` 和 `[*]` |
| 模型发现 / 刷新 / 并发 | ✅ `discover()`、`refresh()`、`maxConcurrent` |

不做：HTTP 网关、内置 UI、fallback/负载均衡、预算与虚拟密钥（这些属于 LiteLLM Router/Proxy 层）；**不做价格统计**（不建 pricing 字段、无成本估算 API）。
