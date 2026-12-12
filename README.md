# @snnh/llm-api

[![npm version](https://img.shields.io/npm/v/@snnh/llm-api)](https://www.npmjs.com/package/@snnh/llm-api)
[![node version](https://img.shields.io/node/v/@snnh/llm-api)](https://nodejs.org/)
[![license](https://img.shields.io/npm/l/@snnh/llm-api)](./LICENSE)

**配置驱动的轻量 LLM 客户端：厂商与模型写在配置里，不在代码里。**

定位是替代 LiteLLM / pi-ai 的**调用层**，而不是代理网关。新增模型改配置，新增同协议厂商加一条 `provider`，应用代码零改动。

- **三层配置**：`providers`（端点/协议/凭据）→ `families`（模型家族回退）→ `models`（单模型差异）
- **四类原生 Wire**：OpenAI Chat Completions、Anthropic Messages、OpenAI Responses、Gemini `generateContent`
- **统一调用接口**：`chat()` / `chatStream()`（流式工具调用、thinking、usage 归一），以及可配置映射的 `embed()` / `rerank()` / `image()`
- **热更新与配置治理**：内置 `schema` / `describe` / `validate` / `apply` / `save` / `onConfigChange` / `discover` / `refresh` / `concurrency`
- **参数克制**：未提供、未声明、非必需的字段一律不发送，绝不替上游臆造默认值

> **明确的非目标（Non-goals）**：不做 HTTP 网关、内置生产 UI、fallback/负载均衡、预算控制与虚拟密钥；**不做价格统计**（无 pricing 字段与成本估算 API）。
> 版本变更记录见 [CHANGELOG.md](./CHANGELOG.md)。

---

## 目录

- [安装](#安装)
- [快速开始](#快速开始)
- [三层配置与合并规则](#三层配置与合并规则)
- [参数克制与能力校验](#参数克制与能力校验)
- [协议特性与多模态](#协议特性与多模态)
- [请求字段归属矩阵](#请求字段归属矩阵)
- [流式事件、错误与截断](#流式事件错误与截断)
- [动态配置与服务发现 API](#动态配置与服务发现-api)
- [内置主流配置与方言矩阵](#内置主流配置与方言矩阵)
- [支持范围](#支持范围)
- [Web 参考控制台与本地开发](#web-参考控制台与本地开发)

---

## 安装

环境要求：**Node.js >= 24**（纯 ESM）。

```bash
npm install @snnh/llm-api
# 若使用 YAML 配置文件，安装可选 peer dependency：
npm install yaml
```

> - 仅使用 JSON 配置时无需安装 `yaml`；调用 `loadConfig()` / `save()` 读写 `.yaml` / `.yml` 时会按需加载。
> - 仓库内附带构建产物 `dist/`，也支持通过 git 依赖或 `npm ci --ignore-scripts` 直接使用。

---

## 快速开始

### 1. 编写配置（`llm-api.config.yaml`）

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
    capabilities:
      tools: true
      thinkingStyle: thinking
```

### 2. 发起对话与流式调用

```ts
import { createLLM, loadConfig } from '@snnh/llm-api';

const config = loadConfig('llm-api.config.yaml');
const llm = createLLM(config, {
  source: 'llm-api.config.yaml',
  // validateOnCreate: true, // 生产启动推荐：初始配置存在 error 诊断时直接抛错
});

// 非流式对话
const result = await llm.chat({
  model: 'deepseek-reasoner', // 或 'deepseek/deepseek-chat'
  system: '你是一个简洁的助手。',
  messages: [{ role: 'user', content: '你好' }],
});

// 流式对话
for await (const event of llm.chatStream({
  model: 'deepseek-reasoner',
  messages: [{ role: 'user', content: '讲个笑话' }],
})) {
  if (event.type === 'text_delta') process.stdout.write(event.text);
}
```

### 3. 直接使用内置主流 Preset

开箱即用，包含 21 个端点、38 个家族、29 个旗舰模型条目（2026-12-05 核对）：

```ts
import { createLLM, loadConfig } from '@snnh/llm-api';

const config = loadConfig('presets/mainstream-2026-12.config.yaml');
const llm = createLLM(config, { source: 'presets/mainstream-2026-12.config.yaml' });

await llm.chat({
  model: 'claude-opus-5-5',
  messages: [{ role: 'user', content: '你好' }],
});
```

---

## 三层配置与合并规则

| 层级 | 职责 | 关键字段 |
|---|---|---|
| `providers[]` | 怎么连 | `interfaceType`、`baseUrl`、`auth` / `apiKeyEnv`、`headers`、`caching`、`includeUsage`、`extraBody`、`toolFields`、`fieldMap`、`discover`、超时/重试/并发/字节上限 |
| `families[]` | 按命名规则兜底 | `match`（前缀/正则）、`contextWindow`、`maxOutput`、`defaults`、`capabilities` |
| `models[]` | 单模型差异补丁 | `upstream`、`aliases`、`interfaceType`、`capabilities`、`defaults` 等 |

### 合并与寻址规则

- **优先级**：`model > family > provider`。`models[]` 是可选补丁：标量替换、对象按 key 合并、设为 `null` 删除继承项。
- **自描述模型**：声明模型不强制绑定 `family`；未命中家族时使用 `provider` + `model` 自身配置并给出 `warning`。
- **ID 与寻址**：`id` 与 `aliases` 允许汉字、字母、数字、`.`、`_`、`-`、`:`、`/`（最长 64 字符）。精确声明的 `id`/`alias` 优先于 `provider/model` 拆分；provider id 含 `/` 时按最长前缀匹配；原始上游模型名建议写入 `upstream`。
- **核心字段保护**：`fieldMap` / `compat.maxTokensField` / `toolFields` 只能重命名厂商字段，禁止覆盖适配器拥有的 `model` / `messages` / `tools` / `role` / `content` / `reasoning` / `service_tier` 等 wire 核心字段（`validate()` 直接报错，且 `force: true` 不可绕过）。

### 顶层 `defaults` 与传输保护

以下字段可在顶层 `defaults` 设置全局兜底，并按需在单个 `provider` 上逐端点覆盖（`contextWindow` / `maxOutput` 也可在 `family` / `model` 覆盖）：

| 配置项 | 默认值 | 说明 |
|---|---|---|
| `connectTimeoutMs` | — | 连接超时 |
| `streamIdleTimeoutMs` | — | 流式 SSE 数据空闲超时（心跳注释不续命，`0` 为关闭） |
| `bodyIdleTimeoutMs` | 跟随 `streamIdleTimeoutMs` | 非流式响应体空闲超时 |
| `maxEventBytes` | `8 MiB` | 单个 SSE 事件最大字节数 |
| `maxResponseBytes` | `64 MiB` | 非流式响应体最大字节数 |
| `maxBufferedEvents` | `100000` | 流式事件队列缓冲条数上限（`0` 不限制） |
| `maxBufferedBytes` | `64 MiB` | 流式事件队列缓冲字节上限（`0` 不限制） |
| `maxConcurrent` | 不限制 | 按 provider 维度的并发上限 |
| `contextWindow` / `maxOutput` | `256000` / `65536` | 上下文与最大输出保守兜底 |
| `retry` | `maxAttempts: 3` | 包含首次请求的总尝试次数（`1` 为不重试）；`networkErrors: true` 才重试网络/DNS 错误；尊重 `Retry-After`（上限 60s）并带随机抖动 |

---

## 参数克制与能力校验

### 不瞎传原则

1. **空值剔除**：`undefined` / `null` / 空数组 / 空对象一律不写入请求体。
2. **未声明不发**：`caching: auto | none` 不打 `cache_control`；未声明 `thinkingStyle` 不发思考参数；未声明 `reasoningModes` / `serviceTiers` 不发 `reasoning.mode` / `service_tier`；`includeUsage: false` 不发 `stream_options`。
3. **尊重调用方意图**：`maxTokens` / `temperature` / `topP` / `topK` / `stop` / `seed` / `jsonMode` 仅在请求显式传入时发送。`families[].defaults` / `models[].defaults` 默认不参与请求 fallback，只有显式设置 `defaults.apply: true` 时才兜底（且请求值优先）。
4. **上游必填例外**：Anthropic 的 `max_tokens` 为协议必填，按 `请求 → (apply 时的) defaults.maxTokens → maxOutput → 65536` 取值。
5. **原样透传**：`effort` / `thinking` / `thinkingBudgetTokens` 原样下发，库不做档位映射。

### 能力声明（`capabilities`）与强制模式（`force`）

可声明字段：`modalities`、`videoQuality`、`tools`、`thinking`、`thinkingStyle`（沿用 openwebcode 六值）、`effort`（仅 UI 提示）、`reasoningModes`（Responses 的 `standard` / `pro`）、`serviceTiers`（OpenAI 协议的 tier 白名单，支持自定义字符串）、`unsupportedParams`（仅建议，不拦截）、`reasoningContent`、`outputConfigEffort`、`deferLoading`、`parallelToolCalls`、`responsesEncryptedReplay`。

- **延迟报错机制**：当前 wire 暂不支持的能力组合可照常声明，配置期默认不拒绝；只有请求实际用到时才抛 `UNSUPPORTED_FEATURE`（“暂不支持该功能”）。如需在配置期提前报错，实例化时传入 `{ strictCapabilities: true }`。例外：Anthropic Messages 的 `modalities: ['audio']` 没有上游映射，配置期直接报错。
- **双条件下发**：`reasoningMode` / `serviceTier` 只有请求显式设置、且对应模型 `capabilities` 声明包含该值时才发送；任一条件缺失就省略，不推断、不报错。`force: true` 只绕过声明检查，仍要求请求显式给出值。`service_tier` / `reasoning` 是 adapter-owned 字段，`extraBody` / `extra` / 顶层未知字段不能注入或覆盖；需要完全自定义时使用 `rawBody`。
- **强制模式（`force: true`）**：可写在配置根、`provider`、`family` 或 `model` 上（最具体层优先）。开启后跳过运行时的能力声明校验（图片/视频/音频、`thinking`、`tools`、`deferLoading`、`reasoningMode` / `serviceTier` 声明），直接按用户参数下发，交由上游决定：

```yaml
force: true # 全局开启
# 或仅对单个模型放开：
models:
  - id: my-model
    force: true
```

> `force: true` **不会绕过**配置 Schema、核心字段保护以及 wire 结构性校验（例如在非 Anthropic 上使用 `cacheBreakpoints`、在非 Responses 上使用异步工具等）。

---

## 协议特性与多模态

### OpenAI Responses（`openai-responses`）

- **会话中修改思考深度**：使用 `configurationUpdates`（自动插入最新 user 输入前），无需改请求级 `reasoning.effort`：

```ts
await llm.chat({
  model: 'gpt-6.2-astra',
  messages: [{ role: 'user', content: '继续分析失败模式。' }],
  configurationUpdates: [{ reasoning: { effort: 'high' } }],
});
```

- **推理模式与服务层级**：`reasoningMode` 映射到 `reasoning.mode`，`serviceTier` 映射到 `service_tier`；两者都受模型能力声明约束。`standard` / `pro` 与 `effort` 相互独立，可同时发送：

```ts
await llm.chat({
  model: 'gpt-6.2-sol',
  messages: [{ role: 'user', content: '审查这份迁移方案。' }],
  reasoningMode: 'pro',
  effort: 'medium',
  serviceTier: 'fast', // fast / priority / ultrafast / 自定义
});
```

- **Prompt 缓存控制（GPT-5.6+）**：通过 `promptCacheOptions`、`promptCacheKey` 与块级 `promptCacheBreakpoint` 控制缓存生命周期（`ttl` 仅接受 `'30m'` / `'12h'`；`prewarm: true` 只写缓存不生成输出）：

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
```

- **DeepSeek Responses 线**：使用请求级 `effort` 切换思考深度，并回放纯文本 reasoning：

```ts
await llm.chat({
  model: 'deepseek-flash', // 或 deepseek-v4-pro-responses
  messages: [{ role: 'user', content: '继续。' }],
  effort: 'max',
});
```

> **约束**：Responses 没有 `stop` / `seed` / `topK` / `thinking` 的直接字段，传入会结构性拒绝（需透传请用 `extra`）；`maxTokens < 16` 会直接抛 `INVALID_REQUEST` 而非静默改写。

---

### Anthropic Messages（`anthropic-messages`）

- **会话中动态更新工具与思考强度**：支持在 `messages` 中插入 `role: 'system'` 消息携带 `toolChanges` / `outputConfig`（适配器自动附加 `mid-conversation-tool-changes-2026-07-01` 与 `mid-conversation-output-config-2026-07-01` beta 头；普通 `role: 'system'` 文本走稳定能力不加 beta）：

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

- **多块 Thinking 回放**：多个 `thinking` / `redacted_thinking` 块（含空 `thinking` + `signature`）按顺序保存在 `Thinking.blocks` 中并可原样回放。（注：`Message.reasoning` 仍为聚合对象，暂不保留 reasoning 与 text/tool 的原始交错位置。）
- **严格工具配对**：默认要求 assistant 的 `toolCalls` 紧跟对应的 `tool` 结果，否则报 `INVALID_REQUEST`。设 `compat.toolPairing: 'drop'` 或请求级 `toolPairing: 'drop'` 可启用宽松丢弃模式。

---

### Google Gemini 原生协议（`gemini-generate-content`）

直连原生 `generateContent` / `streamGenerateContent`（非 OpenAI 兼容层）：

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

**Thought Signatures 多轮工具回放（Gemini 3+）**：

库自动保留 `ToolCall.signature`、`ToolCall.providerId`（对应 `functionCall.id`）及 `ChatResult.textSignature`，下一轮原样放回 assistant 消息即可通过签名校验：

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
      content: result.text
        ? [{ type: 'text', text: result.text, ...(result.textSignature ? { signature: result.textSignature } : {}) }]
        : [],
      toolCalls: result.toolCalls, // 自动携带 signature 与 providerId
    },
    { role: 'tool', toolCallId: call.id, name: call.name, content: '{"ok":true}' },
  ],
});
```

<details>
<summary>展开查看 Gemini 原生协议映射细节与当前限制</summary>

- **消息与系统指令**：`messages` → `contents`（`assistant` → `model`，连续同角色合并）；顶层 `system`、`role: 'system'` 与 `systemSuffix` → `systemInstruction.parts`（`compat.systemPrompt: 'message'` 可折进首条 user）；不支持 `toolChanges` / `outputConfig`。
- **工具调用**：`tools` → `tools[0].functionDeclarations`（缺 `description` 自动补空串）；`tool` 消息 → `functionResponse`（内容须为文本或可解析 JSON 对象）；不支持 `deferredTools` 与 `async: true`。
- **生成与思考参数**：`maxTokens` → `maxOutputTokens`；`topP` / `topK` / `stop` / `seed` / `jsonMode` → 对应 `generationConfig` 字段。`thinkingStyle` 为 `thinking` / `extended` / `fixed` 时映射 `thinkingConfig.thinkingBudget`，为 `effort_only` / `adaptive` 时映射 `thinkingLevel`；额外字段可通过 `extraBody.generationConfig` / `extra.generationConfig` 合并。
- **缓存与已知边界**：原生端点自动缓存（不适用 `caching: explicit` / `cacheBreakpoints`）；暂不映射非文本输出 part、built-in tools（`googleSearch` / `codeExecution` / `serverWebSearch`）与 `streamFunctionCallArguments`；`candidateCount > 1` 仅取首个 candidate；完全自定义请求体请使用 `rawBody`。

</details>

---

### 多模态：音频输入

统一音频内容块支持文件 ID、内联 base64 和文件 URI 三种来源（按 wire 取用）：

```ts
type AudioPart =
  | { type: 'audio'; fileId: string }
  | { type: 'audio'; data: string; mediaType: string; sampleRate?: number }
  | { type: 'audio'; url: string; mediaType?: string };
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

- **角色限制**：音频仅允许 `user` 消息；模型若声明了 `capabilities.modalities`，须包含 `'audio'`。
- **Responses**：`fileId` → `input_audio.file_id`；`data` → `audio_url` 的 base64 data URL；`url` → `audio_url`。`audio/pcm` 必须提供 `sampleRate`（8,000–48,000），映射为 `format: { type: 'audio/pcm', sample_rate }`；其他媒体类型不发送 `format`。支持音频块级 `promptCacheBreakpoint`。
- **Chat Completions**：只支持内联 `data + mediaType`，映射为 `input_audio: { data, format }`；`format` 仅支持 `audio/wav` 或 `audio/mpeg`（mp3），`fileId` / `url` 会被拒绝。库不会自动补 `modalities`；需要音频输出或兼容端点要求时，用 `extra: { modalities: ['text', 'audio'] }` 显式补充。
- **Gemini native**：`data` 或 base64 `data:` URL → `inlineData`；文件 URI / 公网 URL → `fileData`（必须提供 `mediaType`）；不支持 `fileId`。Gemini 的 OpenAI 兼容端点不声明音频。
- **Anthropic Messages**：官方没有 audio content block，声明或请求音频都会明确报 `UNSUPPORTED_FEATURE`。

### 多模态：视频与图片输入

统一视频内容块采用判别式联合（`url` 与 `data + mediaType` 二选一）：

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
- **画质映射（`capabilities.videoQuality`）**：可将通用档位映射到目标 wire 值（未命中原样下发），例如 preset 为 MiniMax 预置 `medium → default`（映射到 `detail`），为 Gemini native 预置 `medium/default → MEDIA_RESOLUTION_MEDIUM`（映射到 `mediaResolution.level`）。专有参数（如 `maxLongSidePixel`）请走 `rawBody`。
- **图片输入**：支持 `raw base64` 或 `data:` URL（自动归一化）；`user` 消息全 wire 支持，`tool` 结果支持 Anthropic / Responses，`assistant` 仅支持 Gemini，`system` 不支持。

---

### 向量、重排与生图（`embed` / `rerank` / `image`）

除对话外，支持通过 provider 的端点映射配置（`path` / `readPath`）直接调用：

```ts
const { vectors, usage } = await llm.embed({
  model: 'text-embedding-3-large',
  input: ['第一段文本', '第二段文本'],
  dimensions: 1024,
});

const { results } = await llm.rerank({
  model: 'bge-reranker-v2-m3',
  query: '什么是配置驱动',
  documents: ['文档 A', '文档 B'],
  topN: 5,
});

const { images } = await llm.image({
  model: 'gpt-image-1',
  prompt: '极简扁平风格架构图',
  size: '1024x1024',
});
```

> `embed()` 默认按响应 `index` 排序，并对数组输入校验返回数量与索引完整性；`readPath` 支持 `$.data[0].embedding` 与 `$.data[*].embedding`。

---

## 请求字段归属矩阵

在不支持的 wire 上使用专属结构会抛出 `UNSUPPORTED_FEATURE`（`force: true` **不可绕过**）：

| 请求字段 | 适用 Wire | 说明 |
|---|---|---|
| `configurationUpdates` | `openai-responses` | 在最新 user 输入前插入 `configuration_update`，动态改 effort/format |
| `promptCacheOptions` | `openai-responses` | `mode` / `ttl` / `prewarm` → `prompt_cache_options` |
| `promptCacheKey` | `openai-responses` | 独立缓存记账 → `prompt_cache_key` |
| `reasoningMode` | `openai-responses` | `standard` / `pro` → `reasoning.mode`；需模型声明 |
| `serviceTier` | `openai-responses` / `openai-chat-completions` | → `service_tier`；需模型声明，支持自定义 tier |
| `promptCacheBreakpoint` | `openai-responses` | 文本 / 音频块显式缓存断点 → `prompt_cache_breakpoint` |
| `async: true` 工具 | `openai-responses` | 异步工具声明与回放 |
| `serverWebSearch` | `openai-responses` | 在 `tools` 末尾附加内置 `{"type":"web_search"}` |
| `cacheBreakpoints` | `anthropic-messages` + `caching: explicit` | 按消息 `id` 设置 `cache_control` 断点（超过 4 个报错，不静默截断） |
| `role: 'system'` 的 `toolChanges` / `outputConfig` | `anthropic-messages` | 会话末尾动态增删工具与调整逐消息 effort |
| `deferredTools` / 工具级 `deferLoading` | `openai-chat-completions` / `anthropic-messages` | 需声明 `capabilities.deferLoading`，不会静默忽略 |
| text / tool `signature` | `gemini-generate-content` | 回放 `thoughtSignature`（Gemini 3+ 多轮工具调用需要） |
| `system` / `systemSuffix` | 全部 | `system` 为稳定前缀，`systemSuffix` 为动态尾部 |
| `headers` | 全部 | 请求级额外 HTTP 头（如动态 User-Agent） |
| `rawBody` | 全部 | `RawBodyChatRequest` 变体：直接发送预构造协议体，复用本库认证/重试/超时/SSE 解析 |

---

## 流式事件、错误与截断

### 统一流式事件（`chatStream()`）

事件类型：`text_delta` | `text_end` | `thinking_delta` | `thinking_end` | `tool_call_delta` | `tool_call` | `server_tool` | `web_search_call` | `usage` | `done` | `error`

- **`thinking_end`**：Responses 返回的完整 reasoning item 放在 `thinking_end.item`（聚合结果含多条时按序放在 `thinking.items`，`thinking.item` 保留最后一条兼容旧代码）；`signature` 保留 item id 或 Gemini thought signature。
- **`text_end` / `tool_call`**：`text_end.itemId` / `phase` 对应 Responses 权威标识；`text_end.signature` / `tool_call.signature` / `tool_call.providerId` 对应 Gemini 签名与调用 ID。
- **`server_tool` / `web_search_call`**：前者为实时活动，后者携带完整 item 可按 “Pass back as-is” 原样回放。
- **`done.serviceTier`**：OpenAI 协议返回的实际 service tier；`chat()` 聚合结果同时在 `ChatResult.serviceTier` 暴露，可用于识别 Fast 被上游降级为 `default`。
- **提前中止**：消费端 `break` / `return` / 抛错时，库会自动 `abort` 上游 HTTP 请求。

### 错误码与截断处理

- **`LLMError`**：
  - `code`：区分 `RATE_LIMITED`（429 默认）、`QUOTA_EXHAUSTED`（余额/额度耗尽）、`INVALID_TOOL_ARGUMENTS`（工具参数 JSON 解析失败）、`INVALID_REQUEST`、`INVALID_CONFIG`、`UNSUPPORTED_FEATURE`、`TRANSPORT`、`EMPTY_RESPONSE`、`ABORTED` 等。
  - `reason`：提供 `rate-limited` / `quota-exhausted` / `tool-arguments-invalid` / `tool-arguments-truncated` 等机器可读细分原因。
- **流截断**：上游流缺少协议终端事件（如 `[DONE]`）时，`done.truncated` 与 `ChatResult.truncated` 为 `true`，且默认将 `stopReason` 判为 `'error'`。若兼容特定网关，可设 `compat.terminalEvent: 'optional'` 使其以正常结束收尾（仍保留 `truncated: true` 标记）。

---

## 动态配置与服务发现 API

```ts
// 1. 视图与 Schema
llm.schema;                  // JSON Schema，可直接驱动前端表单生成
llm.models();                // 所有已声明 + refresh() 缓存的模型视图
llm.model('deepseek-chat');  // 查询单个模型生效配置（支持 provider 消歧）
llm.providers();             // 所有端点视图（baseUrl 已脱敏）
llm.describe();              // 当前完整配置（密钥、敏感 URL 参数及嵌套 secret 均已脱敏）

// 2. 校验、事务式热替换与安全落盘
llm.validate(nextConfig);    // 返回带 JSON 路径的诊断列表（不传参则校验当前配置）
const res = llm.apply(next); // 事务式热替换：存在新增 error 则拒绝；在途请求保持旧快照
await llm.save();            // 原子写回 source：跟随 symlink、保留未知字段/原始密钥及 YAML 注释
const off = llm.onConfigChange((change) => { /* providers / families / models / global */ });

// 3. 端点模型发现与并发监控
await llm.discover('deepseek'); // 拉取候选模型元数据，不落盘（未配 discover.path 时自动推导 /models）
await llm.refresh('deepseek');  // 拉取并写入内存缓存，models() 可见且未命中 family 也可直接 chat
llm.concurrency();              // { [providerId]: { active, queued, peak } }
```

---

## 内置主流配置与方言矩阵

### 国内方言矩阵（`examples/domestic.config.yaml`）

同一套代码零改动，仅通过配置即可适配主流国产模型协议方言（由 `tests/dialects.test.mjs` 逐字断言请求体）：

| 家族 | 协议 | 思考参数写法 | 缓存策略 |
|---|---|---|---|
| DeepSeek | `openai-chat-completions` | `thinking: { type }` | 端点自动 |
| 智谱 GLM | `anthropic-messages` | `thinking: { type }` | 服务端自动（不发 `cache_control`） |
| Qwen | `openai-chat-completions` | 顶层 `enable_thinking` | 端点自动 |
| Kimi K3 / for-coding | `openai-chat-completions` | `reasoning_effort`（原样）/ 恒开 | 端点自动 |

### 内置 Preset 覆盖总览（`presets/mainstream-2026-12.config.yaml`）

<details>
<summary>展开查看 21 端点 / 40 家族 / 30 旗舰模型覆盖表与厂商注意事项（2026-12-06 核对）</summary>

| 厂商 | 当前型号 | 上下文 / 输出 | 协议与方言要点 |
|---|---|---|---|
| **DeepSeek** | chat：`v4-pro` / `v4.1-flash`；Responses：`deepseek-flash` / `v4-pro-responses`；Anthropic：`*-anthropic` | 1M / 384K | chat：`thinking:{type}` + `reasoning_content`；Responses：`reasoning.effort` + 纯文本 reasoning；Anthropic：`thinking` + `output_config.effort` + 末尾工具变更 |
| **Qwen** | `qwen3.8-max` / `qwen3.8-flash` / `qwen3.7` | 1M / 64K | 顶层 `enable_thinking` |
| **智谱 GLM** | `glm-5.3` / `5.2` / `5` | 1M / 128K | Anthropic 协议；5.3 思考恒开（`output_config.effort`），服务端自动缓存 |
| **Kimi** | `kimi-k3` / `k2.6` / `k2.7` / `for-coding` | 1M、256K / 128K | k3 只收 `reasoning_effort`，支持动态工具加载 |
| **MiniMax** | `M4`（Anthropic / OpenAI / Responses）、`M3.1-Flash` / `M3` / `M2` | 1M / 256K（M4 Anthropic 默认 128K） | M4 三线适配：Anthropic 用 `thinking: adaptive` + `output_config.effort`；OpenAI 用 `reasoning_effort` + `reasoning_content`；Responses 用 `reasoning.effort`；三线均支持视频输入 |
| **百度** | `ernie-5.5-flash-preview` / `ernie-light-dt-1.0` / `4.5-vl` | 1M / 1M（默认 64K）；1M / 128K；256K / 64K | `thinking:{type}` + `reasoning_effort`（5.5：low/medium/high，Light DT：low/high/max）；5.5 与 Light DT 为纯文本，4.5-vl 支持视频输入 |
| **腾讯 / 豆包 / 阶跃** | `hy3` / `hy4`、`doubao-seed-2-1*` / 2.0 LTS、`step-*` | 256K / 64K | family 前缀匹配；豆包只保留现役 Seed 2.1 与 2.0 LTS |
| **OpenAI** | `gpt-6.3-astra`、`6.2-astra` / `6.2-sol`、`6-astra` / `6.1-sol` / `6-luna` | 1.05M / 128K | Responses；6.3 支持音频输入与 Fast；6/6.2 支持 Pro 与 Ultrafast；`reasoning.effort` + `prompt_cache_options` + 加密推理回放 + 异步工具 |
| **Anthropic** | `opus` / `sonnet` / `haiku 5.5`、`fable 5.2`（含现役 4.6–4.8 / Haiku 4.5） | 1M / 128K | adaptive 思考 + `output_config.effort`，显式缓存断点；4.5 及更早不再匹配 |
| **Google** | `gemini-4-argon` / `gemini-3.8-flash`（兼容层）；`*-native`（原生） | 1M / 64K | 兼容层用 `extra: { thinking_level }`；原生线 `effort` → `thinkingLevel`，支持签名回放 |
| **xAI** | `grok-4.7` | 500K / 64K | `reasoning_effort` |
| **Mistral** | `mistral-large-4` | 1M / 64K | `max_completion_tokens` |
| **聚合 / 本地** | OpenRouter、Ollama | 按家族 | OpenRouter 推荐显式传 `provider: 'openrouter'`；Ollama 需填非空占位 key |

**厂商关键注意事项**：
- **数据核对**：上下文/输出为核对日官方值，生产前建议用 `llm.model(id)` 核对；preset 不含任何价格字段。
- **OpenAI GPT-6.2 / 6.3**：工具调用须走 Responses；不接受 `none`/`minimal` effort；官方建议 effort 非 `none` 时移除 `temperature`/`top_p`/`top_logprobs`（本地仅记入 `unsupportedParams` 不拦截）。推理项会因前缀编辑、`safety_identifier` 变化或跨家族被丢弃，多轮请保持前缀并原样回放输出项；WebSocket mid-turn steering 尚未封装。
- **OpenAI GPT-6.3**：preset 走 Responses，支持 `low`/`medium`/`high`/`xhigh`/`max`、音频输入与 Fast；不支持 pro / ultrafast。视频理解工具和 persistent reasoning 仍未建模，需要时用 `rawBody`。
- **MiniMax M4**：裸名 `MiniMax-M4` 默认走官方推荐的 Anthropic Messages（Bearer 鉴权），另提供 `MiniMax-M4-openai` 与 `MiniMax-M4-responses`。Anthropic 线仅接受 `enabled`/`adaptive`；OpenAI/Responses 线为 `effort_only`，用 `effort`（`low`–`max`）调深度。
- **DeepSeek**：Responses API 为无状态，不支持 `configuration_update`，直接通过请求级 `effort`（`none`/`low`/`high`/`max`）调节；Anthropic Messages 线则支持末尾 `role: 'system'` 更新工具与逐消息 effort。`deepseek-flash` 支持图片，`deepseek-v4-pro` 不支持。
- **已下线模型清理**：preset 不再匹配 OpenAI `gpt-5` / `o3` / `o4` 旧前缀，Anthropic `claude-` 全通配，豆包 `doubao-` 全通配；GPT-5 只保留现役 5.2/5.4/5.5/5.6，Claude 只保留现役 5.x 与 4.6+，豆包只保留 Seed 2.1 与 2.0 LTS。

</details>

---

## 支持范围

| 能力 / 接口 | 状态 | 核心特性 |
|---|---|---|
| `openai-chat-completions` | ✅ | 流式/非流式、tools、usage、thinking、`reasoning_content`、`includeUsage`、音频输入、`service_tier` |
| `anthropic-messages` | ✅ | 流式/非流式、tools、thinking 签名与多块 `redacted_thinking` 回放、末尾 system/tool/effort 更新、explicit/auto 缓存、`deferLoading` |
| `openai-responses` | ✅ | 非流式 + SSE、`function_call`、异步工具、`configurationUpdates`、`promptCacheOptions` / `promptCacheKey` / 显式断点、加密与纯文本推理回放、Pro mode、`service_tier`、音频输入 |
| `gemini-generate-content` | ✅ | 原生流式/非流式、`contents/parts`、`systemInstruction`、function calling、`thinkingConfig`、usage、thought signature 回放、`discover()` |
| 音频输入 | ✅ | Responses `input_audio`（文件 ID / audio_url / PCM）、Chat `input_audio`（wav/mp3 内联）、Gemini `inlineData` / `fileData`；Anthropic 明确拒绝 |
| 视频输入 | ✅ | Chat `video_url`、Responses `input_video`、Anthropic `video`（MiniMax）、Gemini `inlineData` / `fileData`（仅 user 消息） |
| `embed` / `rerank` / `image` | ✅ | 端点 `path` / `readPath` 可配；embedding 自动按 `index` 排序并校验完整性 |
| 服务发现与并发控制 | ✅ | `discover()`、`refresh()`、按 provider `maxConcurrent` 排队与统计 |

---

## Web 参考控制台与本地开发

### Web 参考实现

仓库自带零构建的本地 Web 控制台，包含 **配置编辑**（JSON 编辑 / 路径诊断 / 热应用 / 脱敏写回）、**模型管理**（声明列表 / 家族回退 / 端点发现加入草稿）与 **流式对话** 三个页面：

```bash
pnpm build
pnpm web # 默认监听 http://127.0.0.1:8788
# 指定配置文件与端口：
node examples/web/server.mjs --config path/to/config.yaml --port 8788
```

<details>
<summary>展开查看 Web 控制台安全与写盘保证</summary>

- **密钥脱敏与安全还原**：页面通过 `describe()` 获取脱敏配置（含 `baseUrl` userinfo/query 及嵌套 `extraBody`）；保存时服务端按 provider id 或端点还原真实密钥，新 provider 不继承旧密钥，无法恢复的占位符直接拒绝写盘；删除 `apiKey` 视为显式清除。
- **事务与背压**：`/api/save` 先校验并应用再原子写盘，写盘失败自动回滚内存配置；`/api/chat` 在发送响应头前校验请求体，并对 SSE 写入施加背压、在浏览器断连时自动中止上游请求。
- **本地安全防护**：`/api/*` 仅接受 loopback Host（`127.0.0.1` / `localhost` / `[::1]`）的同源请求（防 DNS rebinding），附带 CSP 与 `X-Frame-Options: DENY` 等安全头；写接口严格校验 `application/json` 与 `{ config }`（异常返回 `415`/`400`/`413`）。

</details>

### 本地构建、示例与测试

```bash
pnpm install
pnpm build                              # 编译 tsc -> dist（含 source map 与 declaration map）
pnpm typecheck                          # 仅类型检查
pnpm test                               # 运行 213 个本地 mock 契约测试（node:test）
node --test tests/dialects.test.mjs     # 仅运行国内模型方言矩阵测试

# 运行基础流式示例
export DEEPSEEK_API_KEY=...
pnpm example

# 发布后校验 npm registry 版本与标签
pnpm verify:registry
```
