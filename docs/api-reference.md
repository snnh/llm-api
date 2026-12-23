# API 参考

[简体中文](./api-reference.md) | [English](./en/api-reference.md)

本页覆盖 `@snnh/llm-api` 的主要公开导出、调用接口、流式事件、错误码与动态配置管理 API。完整类型定义见 [`src/types.ts`](../src/types.ts) 与 [`src/errors.ts`](../src/errors.ts)。

- 返回首页：[README.md](../README.md)
- 相关文档：[配置指南](./configuration.md) · [协议与多模态](./protocols-and-multimodal.md) · [内置 Preset](./presets.md)

---

## 目录

- [入口与实例化选项](#入口与实例化选项)
- [对话与工具调用](#对话与工具调用)
- [Responses 后台任务与持续思考](#responses-后台任务与持续思考)
- [决策模型（`decide()`）](#决策模型decide)
- [统一流式事件（LLMEvent）](#统一流式事件llmevent)
- [错误码与流截断](#错误码与流截断)
- [动态配置、服务发现与并发](#动态配置服务发现与并发)
- [向量、重排与生图](#向量重排与生图)
- [Web 参考控制台](#web-参考控制台)

---

## 入口与实例化选项

### 顶层导出

```ts
import {
  createLLM,
  loadConfig,
  parseConfig,
  saveConfigFile,
  configJsonSchema,
  ConfigState,
  LLMError,
  isLLMError,
} from '@snnh/llm-api';
```

### `createLLM(config, options?)`

| 选项 | 类型 | 默认值 | 说明 |
|---|---|---|---|
| `env` | `Record<string, string \| undefined>` | `process.env` | 自定义环境变量来源（用于解析 `apiKeyEnv` / `auth.env`） |
| `fetch` | `typeof fetch` | `globalThis.fetch` | 注入自定义 `fetch`（测试、代理或宿主集成） |
| `strict` | `boolean` | `false` | 将配置中的未知字段从 `warning` 提升为 `error` |
| `strictCapabilities` | `boolean` | `false` | 在配置期提前对当前 wire 暂不支持的能力声明报 `error` |
| `validateOnCreate` | `boolean` | `false` | 初始配置存在任意 `error` 诊断时直接抛出 `INVALID_CONFIG`（生产启动推荐） |
| `source` | `string` | — | 配置文件路径；调用 `llm.save()` 时原子写回该文件 |

---

## 对话与工具调用

### `llm.chat(request)` 与 `llm.chatStream(request, options?)`

`ChatRequest` 为联合类型：

- **普通请求（`NormalizedChatRequest`）**：`messages` 必填，经过完整的协议映射与能力/结构校验。
- **透传请求（`RawBodyChatRequest`）**：提供 `rawBody`，可省略 `messages`；协议体原样发送（库不会自动注入 `model`），但仍复用本库的认证、超时、重试、SSE 解析与错误分类。

`ChatStreamOptions`：

```ts
interface ChatStreamOptions {
  signal?: AbortSignal;
  /** 调试钩子：收到每个 SSE data 载荷（或非流式原始 JSON 文本）时回调。 */
  onRawEvent?: (raw: string) => void;
}
```

> 消费 `chatStream()` 时若提前 `break` / `return` 或抛错，库会自动 `abort` 上游 HTTP 请求。

### 多轮工具调用示例

```ts
const tools = [
  {
    name: 'get_weather',
    description: '查询指定城市的实时天气',
    parameters: {
      type: 'object',
      properties: { city: { type: 'string' } },
      required: ['city'],
    },
  },
];

const messages = [{ role: 'user' as const, content: '北京今天天气怎么样？' }];
const first = await llm.chat({ model: 'deepseek-chat', messages, tools });

if (first.toolCalls.length > 0) {
  const toolResults = first.toolCalls.map((call) => ({
    role: 'tool' as const,
    toolCallId: call.id,
    name: call.name,
    content: JSON.stringify({ city: call.input.city, tempC: 22, weather: '晴' }),
  }));

  const final = await llm.chat({
    model: 'deepseek-chat',
    tools,
    messages: [
      ...messages,
      {
        role: 'assistant',
        content: first.text,
        toolCalls: first.toolCalls,
        ...(first.thinking ? { reasoning: first.thinking } : {}),
      },
      ...toolResults,
    ],
  });
  console.log(final.text);
}
```

### `ChatResult` 字段

| 字段 | 类型 | 说明 |
|---|---|---|
| `text` | `string` | 聚合后的助手文本 |
| `textSignature` | `string?` | 文本签名（Gemini `thoughtSignature`） |
| `thinking` | `Thinking?` | 聚合后的思考内容（含 `text`、`signature`、`redacted`、`blocks`、`encrypted`、`item`、`items`） |
| `toolCalls` | `ToolCall[]` | 解析后的工具调用列表（含 `id`、`name`、`input`、`itemId`、`async`、`signature`、`providerId`） |
| `usage` | `Usage` | `{ inputTokens, outputTokens, cacheRead, cacheWrite }` |
| `stopReason` | `'end_turn' \| 'tool_use' \| 'max_tokens' \| 'refusal' \| 'pause_turn' \| 'error'` | 归一化结束原因（Anthropic `pause_turn` 原样保留） |
| `truncated` | `boolean?` | 上游流缺少终端事件时为 `true` |
| `serviceTier` | `string?` | 上游实际执行的 service tier（OpenAI 协议） |
| `responseId` | `string?` | Responses 上游 response id |
| `outputItems` | `Record<string, unknown>[]?` | Responses 完整 ordered output item（含 timing/tool 项） |
| `reasoningDeadline` | `ReasoningDeadline?` | 最新持续思考 deadline |
| `currentTime` | `string?` | 最新 hosted clock 时间 |
| `serverTools` | `{ tool, phase }[]?` | 聚合的流式服务端工具生命周期事件 |
| `webSearchCalls` | `Record<string, unknown>[]?` | 流中收到的 Responses `web_search_call` 项 |

---

## Responses 后台任务与持续思考

`llm.responses` 是 `openai-responses` 专用的后台生命周期接口。它不替代 `chat()`；普通一次性请求仍使用 `chat()`。

```ts
interface ResponsesClient {
  create(request: ResponseCreateRequest): Promise<ResponsesResponse>;
  retrieve(id: string, options?: ResponseLookupOptions): Promise<ResponsesResponse>;
  cancel(id: string, options?: ResponseLookupOptions): Promise<ResponsesResponse>;
  wait(id: string, options?: ResponseWaitOptions): Promise<ResponsesResponse>;
  continue(previous: ResponsesResponse, request?: ResponseContinueRequest): Promise<ResponsesResponse>;
}
```

### 持续思考请求

```ts
const job = await llm.responses.create({
  model: 'gpt-6.3-astra',
  messages: [{ role: 'user', content: '完成这次迁移并验证所有约束。' }],
  persistentReasoning: '24h',
  backgroundOptions: {
    completionWindow: 'soonest', // 'soonest' | '2h' | '8h'
    continuationId: 'migration-42',
  },
});
```

- `persistentReasoning` 只接受 `'24h'`；库自动发送 `background: true`、`tools: [{ type: 'clock' }]` 与 `reasoning.experimental.persistent.deadline`。
- 不能同时设置 `effort` 或 `reasoningMode: 'pro'`。
- 模型必须声明 `capabilities.persistentReasoning` 与 `capabilities.background`（`force` 只跳过能力声明，不跳过 wire 结构校验）。
- `backgroundOptions.completionWindow` 为 `'2h'` / `'8h'` 时强制 `service_tier: 'default'`，且不能与 `stream` 同时使用。

### 生命周期与状态

| 方法 | 行为 |
|---|---|
| `create` | 创建后台任务，立即返回 `queued` / `in_progress`；总是 `background: true` |
| `retrieve` | GET `/responses/{id}`；返回当前快照，不因 `failed` 自动抛错 |
| `cancel` | POST `/responses/{id}/cancel`，幂等 |
| `wait` | 显式轮询至 `completed` / `incomplete` / `failed` / `cancelled`，默认间隔 2s、总预算 25h |
| `continue` | 在上一轮 `completed` / `incomplete` 后追加新输入；自动选择 stored 或无状态回放 |

`ResponsesResponse` 的关键字段：

| 字段 | 说明 |
|---|---|
| `id` / `status` | 上游 response id 与 `queued` / `in_progress` / `completed` / `incomplete` / `failed` / `cancelled` |
| `output` | 完整 ordered output item，含 `reasoning_deadline`、`current_time_reminder`、`clock_call`、工具项与 reasoning item |
| `outputText` / `thinking` / `toolCalls` | 归一化后的文本、思考与工具调用 |
| `reasoningDeadline` | 最新 `{ id?, deadline, reason? }`；没有新 item 时沿用上一轮 |
| `currentTime` | 最新 `current_time_reminder.current_time` |
| `history` | 本轮可回放的 input item 历史 |
| `historyTruncated` | 为 `true` 时表示内部保留的历史超过上限被丢弃，不能直接 `continue()` |
| `continuation` | 续跑所需的 model/provider、tools、instructions、persistent 设置等元数据 |
| `raw` | 上游原始响应，便于调试 |

### 托管与无状态续跑

```ts
// 默认 stored：只发送 previous_response_id + 新输入
const next = await llm.responses.continue(done, {
  messages: [{ role: 'tool', toolCallId: call.id, name: call.name, content: '{"ok":true}' }],
});

// 无状态：创建时 store: false，库会回放 history + output + 新输入
const stateless = await llm.responses.create({
  model: 'gpt-6.3-astra',
  messages,
  persistentReasoning: '24h',
  store: false,
});
const result = await llm.responses.wait(stateless.id, { intervalMs: 2_000 });
await llm.responses.continue(result, {
  messages: [{ role: 'user', content: '继续。' }],
});
```

无状态回放保留 timing item、encrypted reasoning、assistant `phase`、工具调用与工具结果。后续响应若没有新的 timing item，`reasoningDeadline` / `currentTime` 会沿用上一个值。续跑时可显式切换 `store`；从 stateless 切回 stored 会先完整回放一次，不发送尚未存储的 `previous_response_id`。`continue({ renewDeadline: true })` 会在新工具结果之后追加 `configuration_update`，把 deadline 续到新的 24 小时窗口。

> `retrieve()` 会从响应 raw 重建 continuation 的 store/model/tools/instructions/reasoning 等默认值，但不会重建原始输入历史。跨进程的无状态全量回放仍需自行保留完整输入；stored 模式可直接使用 `previous_response_id`。

> **边界**：`wait()` 不会自动取消上游任务；`AbortSignal` 只停止本地等待。第一版不支持 WebSocket `response.steer` 中途干预。持续思考是 beta 能力，可能增加 token 与费用。

---

## 决策模型（`decide()`）

`systemone`（TypeSafe System One 协议；阿里百炼、TypeSafe Jev、Perplexity Decisions、Microsoft Foundry、Cloudflare Clef 等兼容端点）与 `openai-decisions`（OpenAI `/v1/decisions`，当前支持 `gpt-6-luna`）通过统一的 `llm.decide(request)` 调用，不生成文本：

```ts
const result = await llm.decide({
  model: 'jev-1.16.0',
  state: { ticket: '支付后 24 小时未到账' },
  questions: {
    department: {
      type: 'choice',
      instructions: '应该由哪个团队处理？',
      criteria: { billing: '支付与退款', technical: '产品故障' },
    },
    escalate: { type: 'noul', instructions: '是否需要立即升级？' },
    severity: { type: 'score', instructions: '严重程度？', criteria: ['轻微', '中等', '严重'] },
  },
});
result.answers.department; // { type: 'choice', choice: 'billing', confidence?, probabilities }
```

请求映射：

- `state`：System One 原样下发；OpenAI Decisions 映射为 `input`（字符串原样；对象或对象数组包装为单条 user 消息的 `input_json`；OpenAI 消息数组原样透传）。
- `questions`：以问题 id 为 key 的对象。OpenAI Decisions 按插入顺序转为带 `name` 的数组；`noul` → `predicate`，`choice.criteria` → `choices`，`score.criteria` → `levels`；`locate` / `box` 与 `noul.criteria` 在该 wire 上明确报 `UNSUPPORTED_FEATURE`。
- 仅 System One：`image` / `images` / `assets` 原样透传（三者互斥）；Perplexity 额外支持 `mode: 'web_grounding'` 与 `maxStaleness` → `max_staleness`。
- 仅 OpenAI Decisions：`promptCacheKey` → `prompt_cache_key`、`promptCacheOptions`（`mode: implicit | explicit`、`ttl: 30m`）→ `prompt_cache_options`、`safetyIdentifier` → `safety_identifier`。
- `headers` 合并到请求头（例如 `TypeSafe-Danger-Zone-Images: true`、`TypeSafe-Danger-Zone-Long-Context: true`）；`extra` 可附加厂商字段，但不能覆盖 `model` / `state` / `input` / `questions` / `image` / `images` / `assets` 等核心键。
- 决策模型不支持 `chat()` / `chatStream()`（明确报 `UNSUPPORTED_FEATURE`）；`decide()` 也只接受决策模型协议。

`DecisionResult` 字段：

| 字段 | 说明 |
|---|---|
| `model` / `provider` | 上游回显模型名与配置端点 id |
| `answers` | 按问题 id 归一化的答案表（见下表） |
| `usage` | 与对话一致的 `{ inputTokens, outputTokens, cacheRead, cacheWrite }` |
| `requestId` / `latencyMs` | 上游返回的请求 id 与服务端耗时（若有） |
| `searchResults` / `fetchedResults` | Perplexity `web_grounding` 证据（若有） |

答案类型：

| `type` | 字段 |
|---|---|
| `noul` | `probability`（0–1；OpenAI `predicate` 的 `probability` 也归一到此） |
| `choice` | `choice`（字符串或布尔）、`confidence?`、`probabilities`（选项 → 概率） |
| `score` | `score`（可落在两级之间）、`confidence?`、`probabilities`（等级索引字符串 → 概率）、`legend?`（等级说明） |
| `box` | `box: { top, bottom, left, right }`、`confidence?` |
| `locate` | `spans: { text, start, end, score, searchResult? }[]` |
| `refusal` | `name?`（OpenAI Decisions 拒绝回答某一题时） |

---

## 统一流式事件（`LLMEvent`）

| `event.type` | 关键字段 | 说明 |
|---|---|---|
| `text_delta` | `text` | 文本增量 |
| `text_end` | `text`, `signature?`, `itemId?`, `phase?` | 文本块结束；含 Responses `itemId`/`phase` 与 Gemini `signature` |
| `thinking_delta` | `text` | 思考过程增量 |
| `thinking_end` | `text`, `signature?`, `redacted?`, `encrypted?`, `block?`, `item?` | 思考块结束；Responses 完整 reasoning item 位于 `item`（聚合多条时按序位于 `ChatResult.thinking.items`） |
| `tool_call_delta` | `id`, `name?`, `argumentsDelta` | 工具参数 JSON 增量片段 |
| `tool_call` | `id`, `name`, `input`, `itemId?`, `async?`, `signature?`, `providerId?` | 完整解析后的工具调用 |
| `server_tool` | `tool`, `phase` (`'start' \| 'update' \| 'end'`) | 服务端内置工具实时活动状态 |
| `web_search_call` | `item` | Responses 内置搜索完整 item，可原样回放 |
| `reasoning_deadline` | `id?`, `deadline`, `reason?` | 持续思考 deadline 更新 |
| `current_time` | `id?`, `currentTime` | hosted clock 当前时间提醒 |
| `usage` | `inputTokens`, `outputTokens`, `cacheRead`, `cacheWrite` | Token 用量统计 |
| `done` | `stopReason`, `truncated?`, `serviceTier?`, `responseId?`, `outputItems?`, `reasoningDeadline?`, `currentTime?` | 流结束事件 |
| `error` | `error: LLMError` | 流内错误事件 |

---

## 错误码与流截断

### `LLMError` 与 `ErrorCode`

所有可预期错误统一抛出 `LLMError`（可用 `isLLMError(err)` 判定），包含 `code`、`message`、可选的 `status`、`provider`、`model`、`retryAfterMs`、`reason` 与 `cause`。

| `code` | 常见触发场景 |
|---|---|
| `MISSING_CREDENTIAL` | 环境变量未设置，或上游返回 `401` / 非配额类 `403` |
| `RATE_LIMITED` | 上游 `429` 限流（默认）；`reason: 'rate-limited'`，可能附带 `retryAfterMs` |
| `QUOTA_EXHAUSTED` | 上游 `400` / `403` / `429` 且响应体命中余额/额度耗尽提示；`reason: 'quota-exhausted'` |
| `INVALID_TOOL_ARGUMENTS` | 工具参数 JSON 非法或被截断；`reason: 'tool-arguments-invalid'` \| `'tool-arguments-truncated'` |
| `CONTEXT_WINDOW_EXCEEDED` | 上游 `400` 且响应体命中上下文超长提示 |
| `INVALID_REQUEST` | 请求参数/消息结构非法，或上游其它 `4xx` |
| `UNSUPPORTED_FEATURE` | 请求使用了模型未声明或当前协议不支持的能力 |
| `UNKNOWN_MODEL` | 未匹配到任何模型、家族或 provider |
| `INVALID_CONFIG` | 配置文件不存在、解析失败或存在配置 `error` |
| `TRANSPORT` | 网络错误、连接/空闲超时、响应体积超限、HTTP `5xx` 或 `200` 错误 envelope |
| `EMPTY_RESPONSE` | 上游返回空内容且无工具调用 |
| `ABORTED` | 请求被 `AbortSignal` 取消 |
| `QUOTA` | `@deprecated` 请改用 `RATE_LIMITED` 或 `QUOTA_EXHAUSTED` |

> 生产代码请依据 `err.code` 和 `err.reason` 做分支判断，不要依赖中文 `message` 文本。

```ts
import { isLLMError } from '@snnh/llm-api';

try {
  const res = await llm.chat({ model: 'gpt-6.3-astra', messages });
} catch (err) {
  if (isLLMError(err)) {
    if (err.code === 'RATE_LIMITED') {
      console.warn(`触发限流，建议等待 ${err.retryAfterMs ?? 1000}ms`);
    } else if (err.code === 'QUOTA_EXHAUSTED') {
      console.error('账户额度已耗尽');
    } else {
      console.error(err.code, err.reason, err.message);
    }
  }
}
```

### 流截断判定

当上游 SSE 流缺少协议终端事件（如 OpenAI `[DONE]`、Anthropic `message_stop`、Gemini `finishReason`）时：

- `done.truncated` 与 `ChatResult.truncated` 置为 `true`；
- 默认将 `stopReason` 判为 `'error'`；
- 若网关本身不发送终端事件，可在配置中设置 `compat.terminalEvent: 'optional'`，使其按正常结束收尾（仍保留 `truncated: true` 标记供观测）。

---

## 动态配置、服务发现与并发

```ts
// 1. 视图与 Schema
llm.schema;                  // JSON Schema，可直接驱动前端表单生成
llm.models();                // 所有已声明 + refresh() 缓存的模型视图
llm.model('deepseek-chat');  // 查询单个模型生效配置（支持第二参数 provider 消歧）
llm.providers();             // 所有端点视图（baseUrl userinfo/query 已脱敏）
llm.describe();              // 当前完整配置（密钥、敏感 URL 参数及嵌套 secret 均已脱敏）

// 2. 校验、事务式热替换与安全落盘
llm.validate(nextConfig);    // 返回带 JSON 路径的诊断列表（不传参则校验当前配置）
const res = llm.apply(next); // 事务式热替换：存在新增 error 则拒绝；在途请求保持旧快照
await llm.save();            // 原子写回 source：跟随 symlink、保留未知字段/原始密钥及 YAML 注释/flow style
const off = llm.onConfigChange((change) => {
  // change: { providers, families, models, global? }
});

// 3. 端点模型发现与并发监控
await llm.discover('deepseek'); // 拉取候选模型元数据，不落盘（未配 discover.path 时自动推导 /models）
await llm.refresh('deepseek');  // 拉取并写入内存缓存，models() 可见且未命中 family 也可直接 chat
llm.concurrency();              // { [providerId]: { active, queued, peak } }
```

---

## 向量、重排与生图

支持通过 provider 端点映射（`embed` / `rerank` / `image` 的 `path` 与 `readPath`）直接调用非对话接口：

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

- 默认路径：`/embeddings`、`/rerank`、`/images/generations`。
- `embed()` 默认按响应 `index` 排序，并对数组输入校验返回数量与索引完整性；`readPath` 支持 `$.data[0].embedding` 与 `$.data[*].embedding`。
- 请求级 `extra` 不能覆盖各端点核心字段（`model` / `input` / `dimensions` / `query` / `documents` / `top_n` / `prompt` / `size` / `n`）。

---

## Web 参考控制台

仓库内置零构建的本地 Web 参考示例（[`examples/web/server.mjs`](../examples/web/server.mjs)），包含 **配置编辑**（JSON 编辑 / 路径诊断 / 热应用 / 脱敏写回）、**模型管理**（声明列表 / 家族回退 / 端点发现加入草稿）与 **流式对话** 三个页面。**它只是本地样例，不是生产控制台：没有用户鉴权、只监听回环地址，请勿暴露到公网或不可信网络。**

```bash
pnpm build
pnpm web # 默认监听 http://127.0.0.1:8788

# 指定配置文件、端口与请求体上限：
node examples/web/server.mjs --config path/to/config.yaml --port 8788 --max-body-bytes 2097152
```

内置安全与事务保证：

- **密钥脱敏与安全还原**：页面通过 `describe()` 获取脱敏配置（含 `baseUrl` userinfo/query 及嵌套 `extraBody`）；保存时服务端按 provider id 或端点还原真实密钥，新 provider 不继承旧密钥，无法恢复的占位符直接拒绝写盘；删除 `apiKey` 视为显式清除。
- **事务与背压**：`/api/save` 先校验并应用再原子写盘，写盘失败自动回滚内存配置；`/api/chat` 在发送响应头前校验请求体，并对 SSE 写入施加背压、在浏览器断连时自动中止上游请求。
- **本地防护（仅样例级别）**：`/api/*` 仅接受 loopback Host（`127.0.0.1` / `localhost` / `[::1]`）的同源请求（防 DNS rebinding），附带 CSP 与 `X-Frame-Options: DENY` 等安全头；写接口严格校验 `application/json` 与 `{ config }`（异常返回 `415`/`400`/`413`）。这**不是生产级鉴权**，不要在公网或共享主机上运行。
