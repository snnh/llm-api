# 配置指南与能力校验

[简体中文](./configuration.md) | [English](./en/configuration.md)

`@snnh/llm-api` 采用**三层配置模型**，将厂商端点、模型家族规则和单模型差异完全留在 JSON/YAML 配置中，调用代码保持零厂商耦合。

- 返回首页：[README.md](../README.md)
- 相关文档：[协议与多模态](./protocols-and-multimodal.md) · [API 参考](./api-reference.md) · [内置 Preset](./presets.md)

---

## 目录

- [三层配置与合并规则](#三层配置与合并规则)
- [鉴权、端点与兼容选项](#鉴权端点与兼容选项)
- [顶层 defaults 与传输保护](#顶层-defaults-与传输保护)
- [参数克制原则（不瞎传）](#参数克制原则不瞎传)
- [能力声明（capabilities）与强制模式（force）](#能力声明capabilities与强制模式force)

---

## 三层配置与合并规则

| 层级 | 职责 | 关键字段 |
|---|---|---|
| `providers[]` | 怎么连 | `interfaceType`、`baseUrl`、`path`、`query`、`headers`、`auth` / `apiKeyEnv`、`caching`、`includeUsage`、`extraBody`、`toolFields`、`messageFields`、`fieldMap`、`discover`、`embed`/`rerank`/`image`、`errors`、`compat`、超时/重试/并发/字节上限 |
| `families[]` | 按命名规则兜底 | `match`（前缀或正则）、`provider`、`contextWindow`、`maxOutput`、`defaults`、`capabilities`、`caching`、`compat` |
| `models[]` | 单模型差异补丁 | `upstream`、`aliases`、`enabled`、`provider`、`family`、`interfaceType`、`baseUrl`、`contextWindow`、`maxOutput`、`defaults`、`capabilities`、`compat` |

### 合并优先级与继承

- **覆盖优先级**：`model > family > provider > 顶层 defaults`。
- **增量补丁与删除**：`models[]` 是可选补丁。标量直接替换；对象（`capabilities`、`defaults`、`fieldMap`、`extraBody`、`toolFields`、`messageFields`、`compat`）按 key 合并；在 `capabilities` / `defaults` / `fieldMap` 子键中写入 `null` 可显式删除继承值。
- **自描述模型**：声明模型不强制绑定 `family`。未命中家族时使用 `provider` + `model` 自身配置，并给出 `warning` 诊断（不会阻断调用）。

### ID 规范与模型寻址

- **允许字符**：`provider` / `family` / `model` 的 `id` 以及 `models[].aliases` 允许汉字（CJK）、字母、数字、`.`、`_`、`-`、`:`、`/`，长度 `1–64`（禁止空白与 emoji）。
- **解析顺序**：
  1. 精确声明的 `models[].id` 或 `aliases` 优先于 `provider/model` 拆分；
  2. 传入 `provider/model` 时按最长 `provider.id` 前缀匹配（支持 `provider.id` 本身含 `/`）；
  3. 未精确声明时按 `families[].match`（前缀或正则）兜底；
  4. 原始上游模型名建议写入 `upstream`，使业务代码可保留稳定逻辑名。

### 核心字段保护

配置中的 `capabilities`、`defaults`、`fieldMap` 等映射字段可写 `null` 删除继承值。

`fieldMap`、`compat.maxTokensField`、`toolFields`、`messageFields`、`extraBody`、`extra` 仅用于厂商字段重命名或透传，**禁止覆盖适配器拥有的协议核心字段**（如 `model`、`messages`、`input`、`contents`、`tools`、`role`、`content`、`parts`、`reasoning`、`service_tier`、`max_tokens` / `max_completion_tokens` / `max_output_tokens` 等）：

- 配置期 `fieldMap` / `toolFields` / `compat.maxTokensField` 冲突会在 `validate()` 直接报 `error`，且 `force: true` **不可绕过**。
- 运行期 `extraBody` / `extra` / 顶层未知字段无法注入或覆盖 `reasoning`、`service_tier` 等核心键；需要完全接管请求体请使用 `rawBody`。

---

## 鉴权、端点与兼容选项

### 默认端点与鉴权头

当 `provider` 未显式指定 `baseUrl` 或 `auth.header` / `auth.scheme` 时，按协议自动套用标准默认值：

| `interfaceType` | 默认 `baseUrl` | 默认鉴权头 |
|---|---|---|
| `openai-chat-completions` | `https://api.openai.com/v1` | `Authorization: Bearer <key>` |
| `openai-responses` | `https://api.openai.com/v1` | `Authorization: Bearer <key>` |
| `anthropic-messages` | `https://api.anthropic.com/v1` | `x-api-key: <key>` |
| `gemini-generate-content` | `https://generativelanguage.googleapis.com/v1beta` | `x-goog-api-key: <key>` |
| `systemone` | `https://api.typesafe.ai/v1` | `Authorization: Bearer <key>` |
| `openai-decisions` | `https://api.openai.com/v1` | `Authorization: Bearer <key>` |

`systemone` 与 `openai-decisions` 是决策模型协议，通过 `llm.decide()` 调用（不参与 `chat()`）；默认路径分别为 `/systemone` 与 `/decisions`。仅 `systemone` 的 `provider.path` 支持 `{model}` 占位符（如 Cloudflare Clef 的 `/@cf/cloudflare/{model}`）。

凭据解析优先级：`apiKey`（不推荐硬编码） → `auth.env` → `apiKeyEnv`。环境变量名必须是合法的 shell 变量名（字母/下划线开头，仅含字母、数字、下划线），否则配置校验报错。远程 `http://` 端点会明文发送凭据，校验会产生 warning（本地 loopback 端点除外）。自定义鉴权（例如 MiniMax Anthropic 线使用 Bearer）可写：

```yaml
providers:
  - id: minimax-anthropic
    interfaceType: anthropic-messages
    baseUrl: https://api.minimax.io/anthropic   # 国内可用 https://api.minimaxi.com/anthropic
    path: /v1/messages
    auth:
      header: authorization
      scheme: Bearer
      env: MINIMAX_API_KEY
```

### `compat` 兼容开关

可在 `provider` / `family` / `model` 配置：

| 字段 | 可选值 | 默认值 | 说明 |
|---|---|---|---|
| `systemPrompt` | `'field'` \| `'message'` | 协议默认 | 强制将 system prompt 放入顶层字段，或折入首条 user 消息 |
| `maxTokensField` | 字符串 \| `null` | 协议默认 | 重命名最大输出 token 字段；`null` 可清除继承的映射 |
| `omitMaxTokens` | `boolean` | `false` | 不发送最大输出 token 字段 |
| `toolPairing` | `'error'` \| `'drop'` | `'error'` | Anthropic 工具配对策略；可被请求级 `toolPairing` 覆盖 |
| `terminalEvent` | `'required'` \| `'optional'` | `'required'` | 缺少流终端事件（如 `[DONE]`）时是否仍视为正常结束（保留 `truncated: true`） |
| `toolImages` | `'inline'` \| `'extract'` | `'inline'` | OpenAI Chat Completions 的 tool 消息图片：`inline` 直接发送 `image_url` content 数组；`extract` 抽取为紧随该轮 tool 结果的合成 `user` 消息 |
| `toolErrorField` | `boolean` | `false` | OpenAI Chat Completions 的 tool 消息失败时是否发送非标准 `is_error`；默认 `false` 将错误降级为 `[tool error]` 文本前缀，设为 `true` 才发送 `is_error` |

`providers[].errors` 可把**三位 HTTP 状态码**映射到 `ErrorCode`（例如 `{ '418': 'QUOTA_EXHAUSTED' }`）；键必须是三位数字，值必须是合法 `ErrorCode`，否则配置校验报错。

---

## 顶层 `defaults` 与传输保护

以下字段可在顶层 `defaults` 设置全局兜底；超时/并发/缓冲/重试等连接字段可在单个 `provider` 上覆盖，`contextWindow` / `maxOutput` 可在 `family` / `model` 覆盖：

| 配置项 | 默认值 | 说明 |
|---|---|---|
| `caching` | `'auto'` | 全局缓存策略：`'explicit'` \| `'auto'` \| `'none'` |
| `connectTimeoutMs` | `30000`（30s） | HTTP 连接超时（毫秒） |
| `streamIdleTimeoutMs` | `300000`（5m） | 流式 SSE 数据空闲超时（心跳注释不续命，`0` 为关闭） |
| `bodyIdleTimeoutMs` | 跟随 `streamIdleTimeoutMs` | 非流式响应体空闲超时（毫秒） |
| `maxEventBytes` | `8 MiB` | 单个 SSE 事件最大字节数 |
| `maxResponseBytes` | `64 MiB` | 非流式响应体最大字节数 |
| `maxBufferedEvents` | `100000` | 流式事件队列缓冲条数上限（`0` 不限制） |
| `maxBufferedBytes` | `64 MiB` | 流式事件队列缓冲字节上限（`0` 不限制） |
| `maxConcurrent` | 不限制 | 按 `provider` 维度的并发上限 |
| `contextWindow` / `maxOutput` | `256000` / `65536` | 上下文与最大输出保守兜底 |
| `retry` | `{ maxAttempts: 3, statuses: [429, 500, 502, 503, 504], networkErrors: false }` | `maxAttempts` 包含首次尝试（`1` 为不重试）；`networkErrors: true` 才重试网络/DNS 错误；尊重 `Retry-After`（上限 60s）并带随机抖动 |

---

## 参数克制原则（不瞎传）

本库在构造请求体时遵循**最简请求**与**用户设定优先**：

1. **空值剔除**：`undefined`、`null`、空数组、空对象一律不写入请求体。
2. **未声明不发**：
   - `caching: auto | none` 不打 `cache_control` 断点；
   - 未声明 `thinkingStyle` 不发思考参数；
   - 未声明 `reasoningModes` / `serviceTiers` 不发 `reasoning.mode` / `service_tier`；
   - `includeUsage: false`（默认）不发 `stream_options`。
3. **尊重调用方意图**：`maxTokens` / `temperature` / `topP` / `topK` / `stop` / `seed` / `jsonMode` 仅在请求显式传入时发送。`families[].defaults` 与 `models[].defaults` **默认只作为模型视图**，不参与请求补全；仅当显式设置 `defaults.apply: true` 时才作为请求 fallback（且请求显式值始终优先）。
4. **上游必填例外**：Anthropic Messages 的 `max_tokens` 为协议必填项，按 `请求 maxTokens → (apply: true 时的) defaults.maxTokens → maxOutput → 65536` 取值。
5. **原样透传**：`effort`、`thinking`、`thinkingBudgetTokens` 原样下发，库不替厂商做档位映射。

---

## 能力声明（`capabilities`）与强制模式（`force`）

### 支持的能力字段

| 字段 | 类型 | 说明 |
|---|---|---|
| `modalities` | `('text' \| 'image' \| 'video' \| 'audio')[]` | 支持的输入模态；声明后请求使用未包含的模态会报错 |
| `videoQuality` | `Record<string, string>` | 将用户传入的视频 `quality` 映射到目标 wire 值（未命中原样下发） |
| `tools` | `boolean` | 是否支持工具调用 |
| `thinking` | `('enabled' \| 'disabled' \| 'adaptive')[]` | 允许的思考开关值 |
| `thinkingStyle` | `'thinking' \| 'enable_thinking' \| 'effort_only' \| 'fixed' \| 'extended' \| 'adaptive'` | 思考参数的协议映射方言 |
| `effort` | `string[] \| false` | **仅 UI 提示**；库不做校验或档位映射 |
| `reasoningModes` | `('standard' \| 'pro')[]` | Responses `reasoning.mode` 允许值 |
| `serviceTiers` | `string[]` | OpenAI Responses / Chat Completions `service_tier` 允许值（支持自定义 tier） |
| `unsupportedParams` | `string[]` | **仅建议提示**；不拦截请求参数 |
| `reasoningContent` | `boolean` | Chat Completions 回放 `reasoning_content`；Responses 回放纯文本 reasoning item |
| `outputConfigEffort` | `boolean` | Anthropic Messages 在 `thinking` 风格下允许通过 `output_config.effort` 发送顶层 `effort` |
| `responsesEncryptedReplay` | `boolean` | Responses 启用 `include: ['reasoning.encrypted_content']` 加密推理回放 |
| `persistentReasoning` | `boolean` | Responses beta：允许 `persistentReasoning: '24h'`（自动 clock + background） |
| `background` | `boolean` | Responses：允许 `llm.responses.create()` 后台任务 |
| `deferLoading` | `boolean` | 支持 `deferredTools` / 工具级 `deferLoading` |
| `parallelToolCalls` | `boolean` | 支持并行工具调用能力声明 |

### 延迟报错机制与 `strictCapabilities`

- **默认（延迟报错）**：当前 wire 暂不支持的能力组合可以照常写入配置，配置期不会标成 `error`；只有请求实际使用到该能力时，才抛出 `UNSUPPORTED_FEATURE`（“暂不支持该功能”）。
- **配置期严格模式**：实例化时传入 `createLLM(config, { strictCapabilities: true })` 可在配置诊断阶段提前报错。
- **明确例外**：Anthropic Messages 没有原生 audio block，因此在 `anthropic-messages` 上声明 `modalities: ['audio']` 会在配置期直接报错。

### `reasoningMode` 与 `serviceTier` 的双条件下发

`reasoningMode` 和 `serviceTier` 遵循严格的双条件原则：

- **必须同时满足**「请求显式传入」且「模型 `capabilities.reasoningModes` / `capabilities.serviceTiers` 包含该值」，库才会写入 `reasoning.mode` / `service_tier`。
- 任一条件不满足时，**静默省略该字段**（不自动推断、不报错）。
- 开启 `force: true` 仅跳过能力声明检查，仍要求请求本身显式传值。

### 强制模式（`force: true`）

可在配置根、`provider`、`family` 或 `model` 上设置（最具体层级优先）：

```yaml
force: true # 全局开启

# 或仅对单个模型放开：
models:
  - id: experimental-model
    provider: openai
    force: true
```

- **跳过**：运行时的能力声明检查（图片/视频/音频模态、`thinking`、`tools`、`deferLoading`、`reasoningMode` / `serviceTier` 声明检查）。
- **不会跳过**：配置 Schema、核心字段保护，以及 wire 结构性校验（例如在非 Anthropic 上使用 `cacheBreakpoints`、在非 Responses 上使用 `async: true` 工具、在 Anthropic 上发送音频等）。
