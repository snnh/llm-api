# API reference

This page covers the main public exports, call interfaces, stream events, error codes, and dynamic configuration management APIs of `@snnh/llm-api`. See [`src/types.ts`](../../src/types.ts) and [`src/errors.ts`](../../src/errors.ts) for complete type definitions.

- Back to home: [README.en.md](../../README.en.md)
- Related guides: [Configuration](./configuration.md) · [Protocols & multimodality](./protocols-and-multimodal.md) · [Built-in presets](./presets.md)

---

## Contents

- [Entry point and instantiation options](#entry-point-and-instantiation-options)
- [Chat and tool calls](#chat-and-tool-calls)
- [Responses background jobs and persistent reasoning](#responses-background-jobs-and-persistent-reasoning)
- [Decision models (`decide()`)](#decision-models-decide)
- [Unified stream events](#unified-stream-events)
- [Error codes and stream truncation](#error-codes-and-stream-truncation)
- [Dynamic config, discovery, and concurrency](#dynamic-config-discovery-and-concurrency)
- [Embeddings, reranking, and images](#embeddings-reranking-and-images)
- [Web console](#web-console)

---

## Entry point and instantiation options

### Top-level exports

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

| Option | Type | Default | Description |
|---|---|---|---|
| `env` | `Record<string, string \| undefined>` | `process.env` | Custom environment source (used to resolve `apiKeyEnv` / `auth.env`) |
| `fetch` | `typeof fetch` | `globalThis.fetch` | Inject a custom `fetch` (tests, proxies, or host integration) |
| `strict` | `boolean` | `false` | Promote unknown configuration fields from `warning` to `error` |
| `strictCapabilities` | `boolean` | `false` | Report capability declarations unsupported by the current wire as configuration-time `error`s |
| `validateOnCreate` | `boolean` | `false` | Throw `INVALID_CONFIG` when the initial configuration has any `error` diagnostic (recommended for production startup) |
| `source` | `string` | — | Configuration file path; `llm.save()` writes back to it atomically |

---

## Chat and tool calls

### `llm.chat(request)` and `llm.chatStream(request, options?)`

`ChatRequest` is a union:

- **Normal request (`NormalizedChatRequest`)**: `messages` is required and goes through full protocol mapping plus capability/structure validation.
- **Raw-body request (`RawBodyChatRequest`)**: provide `rawBody` and omit `messages`; the protocol body is sent verbatim (the library does not inject `model`), while still reusing the library's auth, timeout, retry, SSE parsing, and error classification.

`ChatStreamOptions`:

```ts
interface ChatStreamOptions {
  signal?: AbortSignal;
  /** Debug hook: called for each SSE data payload (or the raw JSON text for non-streaming calls). */
  onRawEvent?: (raw: string) => void;
}
```

> If a `chatStream()` consumer calls `break` / `return` early or throws, the library aborts the upstream HTTP request automatically.

### Multi-turn tool-call example

```ts
const tools = [
  {
    name: 'get_weather',
    description: 'Get real-time weather for a city',
    parameters: {
      type: 'object',
      properties: { city: { type: 'string' } },
      required: ['city'],
    },
  },
];

const messages = [{ role: 'user' as const, content: 'What is the weather in Beijing today?' }];
const first = await llm.chat({ model: 'deepseek-chat', messages, tools });

if (first.toolCalls.length > 0) {
  const toolResults = first.toolCalls.map((call) => ({
    role: 'tool' as const,
    toolCallId: call.id,
    name: call.name,
    content: JSON.stringify({ city: call.input.city, tempC: 22, weather: 'sunny' }),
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

### `ChatResult` fields

| Field | Type | Description |
|---|---|---|
| `text` | `string` | Aggregated assistant text |
| `textSignature` | `string?` | Text signature (Gemini `thoughtSignature`) |
| `thinking` | `Thinking?` | Aggregated thinking content (includes `text`, `signature`, `redacted`, `blocks`, `encrypted`, `item`, `items`) |
| `toolCalls` | `ToolCall[]` | Parsed tool calls (including `id`, `name`, `input`, `itemId`, `async`, `signature`, `providerId`) |
| `usage` | `Usage` | `{ inputTokens, outputTokens, cacheRead, cacheWrite }` |
| `stopReason` | `'end_turn' \| 'tool_use' \| 'max_tokens' \| 'refusal' \| 'pause_turn' \| 'error'` | Normalized stop reason (`pause_turn` from Anthropic is preserved) |
| `truncated` | `boolean?` | `true` when the upstream stream lacked a terminal event |
| `serviceTier` | `string?` | The actual service tier reported by the upstream (OpenAI protocols) |
| `responseId` | `string?` | Responses upstream response id |
| `outputItems` | `Record<string, unknown>[]?` | Complete ordered Responses output items (including timing/tool items) |
| `reasoningDeadline` | `ReasoningDeadline?` | Latest persistent-reasoning deadline |
| `currentTime` | `string?` | Latest hosted-clock time |
| `serverTools` | `{ tool, phase }[]?` | Aggregated streaming server-side tool lifecycle events |
| `webSearchCalls` | `Record<string, unknown>[]?` | Responses `web_search_call` items emitted during the stream |

---

## Responses background jobs and persistent reasoning

`llm.responses` is the `openai-responses` background lifecycle. It does not replace `chat()`; use `chat()` for ordinary one-shot requests.

```ts
interface ResponsesClient {
  create(request: ResponseCreateRequest): Promise<ResponsesResponse>;
  retrieve(id: string, options?: ResponseLookupOptions): Promise<ResponsesResponse>;
  cancel(id: string, options?: ResponseLookupOptions): Promise<ResponsesResponse>;
  wait(id: string, options?: ResponseWaitOptions): Promise<ResponsesResponse>;
  continue(previous: ResponsesResponse, request?: ResponseContinueRequest): Promise<ResponsesResponse>;
}
```

### Persistent request

```ts
const job = await llm.responses.create({
  model: 'gpt-6.3-astra',
  messages: [{ role: 'user', content: 'Complete the migration and verify every constraint.' }],
  persistentReasoning: '24h',
  backgroundOptions: {
    completionWindow: 'soonest', // 'soonest' | '2h' | '8h'
    continuationId: 'migration-42',
  },
});
```

- `persistentReasoning` accepts only `'24h'`. The library sends `background: true`, `tools: [{ type: 'clock' }]`, and `reasoning.experimental.persistent.deadline`.
- It cannot be combined with `effort` or `reasoningMode: 'pro'`.
- The model must declare `capabilities.persistentReasoning` and `capabilities.background` (`force` skips only capability declarations, not wire constraints).
- `backgroundOptions.completionWindow` of `'2h'` / `'8h'` forces `service_tier: 'default'` and cannot be used with `stream`.

### Lifecycle and status

| Method | Behavior |
|---|---|
| `create` | Creates a background job and returns `queued` / `in_progress` immediately; always `background: true` |
| `retrieve` | GET `/responses/{id}`; returns a snapshot without throwing for `failed` |
| `cancel` | POST `/responses/{id}/cancel`, idempotent |
| `wait` | Explicit polling until `completed` / `incomplete` / `failed` / `cancelled`; defaults to 2s interval and a 25h budget |
| `continue` | Appends new input after a `completed` / `incomplete` response; selects stored or stateless replay automatically |

Key `ResponsesResponse` fields:

| Field | Description |
|---|---|
| `id` / `status` | Upstream response id and `queued` / `in_progress` / `completed` / `incomplete` / `failed` / `cancelled` |
| `output` | Complete ordered output items, including `reasoning_deadline`, `current_time_reminder`, `clock_call`, tool items, and reasoning items |
| `outputText` / `thinking` / `toolCalls` | Normalized text, thinking, and tool calls |
| `reasoningDeadline` | Latest `{ id?, deadline, reason? }`; the previous item still applies when no new item appears |
| `currentTime` | Latest `current_time_reminder.current_time` |
| `history` | Replayable input history for this response |
| `historyTruncated` | When `true`, stored history exceeded the retention limit and was dropped; `continue()` rejects this response |
| `continuation` | Model/provider, tools, instructions, and persistent settings needed to continue |
| `raw` | Upstream raw response for debugging |

### Stored and stateless continuation

```ts
// Stored by default: only previous_response_id + new input.
const next = await llm.responses.continue(done, {
  messages: [{ role: 'tool', toolCallId: call.id, name: call.name, content: '{"ok":true}' }],
});

// Stateless: create with store: false; the library replays history + output + new input.
const stateless = await llm.responses.create({
  model: 'gpt-6.3-astra',
  messages,
  persistentReasoning: '24h',
  store: false,
});
const result = await llm.responses.wait(stateless.id, { intervalMs: 2_000 });
await llm.responses.continue(result, {
  messages: [{ role: 'user', content: 'Continue.' }],
});
```

Stateless replay preserves timing items, encrypted reasoning, assistant `phase`, tool calls, and tool results. If a later response has no new timing items, `reasoningDeadline` / `currentTime` carry forward from the previous value. `store` may be switched explicitly; moving from stateless back to stored replay performs one full replay and does not send an unstored `previous_response_id`. `continue({ renewDeadline: true })` appends a `configuration_update` after the new tool result to renew the 24-hour window.

> `retrieve()` reconstructs continuation defaults such as store/model/tools/instructions/reasoning from the raw response, but not the original input history. Cross-process stateless replay still requires retaining the full input; stored mode can use `previous_response_id` directly.

> **Boundaries**: `wait()` does not cancel the upstream job; `AbortSignal` stops only local waiting. The first release does not implement WebSocket `response.steer` mid-turn steering. Persistent reasoning is beta and can materially increase tokens and cost.

---

## Decision models (`decide()`)

`systemone` (the TypeSafe System One protocol; compatible hosts include Alibaba Model Studio, TypeSafe Jev, Perplexity Decisions, Microsoft Foundry, and Cloudflare Clef) and `openai-decisions` (OpenAI `/v1/decisions`, currently `gpt-6-luna`) are called through the unified `llm.decide(request)` API and never generate free-form text:

```ts
const result = await llm.decide({
  model: 'jev-1.16.0',
  state: { ticket: 'The payment has not arrived after 24 hours' },
  questions: {
    department: {
      type: 'choice',
      instructions: 'Which team should handle this?',
      criteria: { billing: 'Payments and refunds', technical: 'Product bugs' },
    },
    escalate: { type: 'noul', instructions: 'Should the on-call engineer be notified now?' },
    severity: { type: 'score', instructions: 'How severe is this?', criteria: ['Low', 'Medium', 'High'] },
  },
});
result.answers.department; // { type: 'choice', choice: 'billing', confidence?, probabilities }
```

Request mapping:

- `state`: sent verbatim on System One; mapped to `input` on OpenAI Decisions (strings pass through; objects or arrays of objects become one user message with `input_json`; arrays of OpenAI messages pass through).
- `questions`: an object keyed by question id. OpenAI Decisions receives a named array in insertion order; `noul` → `predicate`, `choice.criteria` → `choices`, `score.criteria` → `levels`; `locate` / `box` and `noul.criteria` explicitly raise `UNSUPPORTED_FEATURE` on that wire.
- System One only: `image` / `images` / `assets` pass through verbatim (at most one of the three); Perplexity additionally supports `mode: 'web_grounding'` and `maxStaleness` → `max_staleness`.
- OpenAI Decisions only: `promptCacheKey` → `prompt_cache_key`, `promptCacheOptions` (`mode: implicit | explicit`, `ttl: 30m`) → `prompt_cache_options`, and `safetyIdentifier` → `safety_identifier`.
- `headers` merge into request headers (for example `TypeSafe-Danger-Zone-Images: true` or `TypeSafe-Danger-Zone-Long-Context: true`); `extra` may add vendor fields but cannot override core keys such as `model` / `state` / `input` / `questions` / `image` / `images` / `assets`.
- Decision models reject `chat()` / `chatStream()` with `UNSUPPORTED_FEATURE`; `decide()` likewise accepts only decision-model protocols.

`DecisionResult` fields:

| Field | Description |
|---|---|
| `model` / `provider` | Model name echoed by the upstream and the configured provider id |
| `answers` | Answers normalized by question id (see below) |
| `usage` | Same `{ inputTokens, outputTokens, cacheRead, cacheWrite }` shape as chat |
| `requestId` / `latencyMs` | Upstream request id and server-side latency when returned |
| `searchResults` / `fetchedResults` | Perplexity `web_grounding` evidence when present |

Answer types:

| `type` | Fields |
|---|---|
| `noul` | `probability` (0–1; OpenAI `predicate` probabilities normalize here too) |
| `choice` | `choice` (string or boolean), `confidence?`, `probabilities` (option → probability) |
| `score` | `score` (may fall between levels), `confidence?`, `probabilities` (level index string → probability), `legend?` (level labels) |
| `box` | `box: { top, bottom, left, right }`, `confidence?` |
| `locate` | `spans: { text, start, end, score, searchResult? }[]` |
| `refusal` | `name?` (when OpenAI Decisions declines a question) |

---

## Unified stream events

| `event.type` | Key fields | Description |
|---|---|---|
| `text_delta` | `text` | Text delta |
| `text_end` | `text`, `signature?`, `itemId?`, `phase?` | End of a text block; carries Responses `itemId`/`phase` and Gemini `signature` |
| `thinking_delta` | `text` | Thinking delta |
| `thinking_end` | `text`, `signature?`, `redacted?`, `encrypted?`, `block?`, `item?` | End of a thinking block; Responses' complete reasoning item is in `item` (multiple items, in order, in `ChatResult.thinking.items`) |
| `tool_call_delta` | `id`, `name?`, `argumentsDelta` | Incremental JSON fragment for tool arguments |
| `tool_call` | `id`, `name`, `input`, `itemId?`, `async?`, `signature?`, `providerId?` | Fully parsed tool call |
| `server_tool` | `tool`, `phase` (`'start' \| 'update' \| 'end'`) | Live activity state of a server-side built-in tool |
| `web_search_call` | `item` | Complete Responses built-in search item, replayable verbatim |
| `reasoning_deadline` | `id?`, `deadline`, `reason?` | Persistent-reasoning deadline update |
| `current_time` | `id?`, `currentTime` | Hosted-clock reminder |
| `usage` | `inputTokens`, `outputTokens`, `cacheRead`, `cacheWrite` | Token usage |
| `done` | `stopReason`, `truncated?`, `serviceTier?`, `responseId?`, `outputItems?`, `reasoningDeadline?`, `currentTime?` | Stream completion event |
| `error` | `error: LLMError` | In-stream error event |

---

## Error codes and stream truncation

### `LLMError` and `ErrorCode`

All expected errors are thrown as `LLMError` (detect with `isLLMError(err)`), including `code`, `message`, and optional `status`, `provider`, `model`, `retryAfterMs`, `reason`, and `cause`.

| `code` | Typical trigger |
|---|---|
| `MISSING_CREDENTIAL` | Environment variable not set, or upstream `401` / non-quota `403` |
| `RATE_LIMITED` | Upstream `429` rate limiting (default); `reason: 'rate-limited'`; may include `retryAfterMs` |
| `QUOTA_EXHAUSTED` | Upstream `400` / `403` / `429` whose body indicates exhausted balance/quota; `reason: 'quota-exhausted'` |
| `INVALID_TOOL_ARGUMENTS` | Tool argument JSON is invalid or truncated; `reason: 'tool-arguments-invalid'` \| `'tool-arguments-truncated'` |
| `CONTEXT_WINDOW_EXCEEDED` | Upstream `400` whose body indicates an overlong context |
| `INVALID_REQUEST` | Invalid request parameters/message structure, or another upstream `4xx` |
| `UNSUPPORTED_FEATURE` | Request uses a capability the model did not declare or the current protocol does not support |
| `UNKNOWN_MODEL` | No model, family, or provider matched |
| `INVALID_CONFIG` | Configuration file missing, unparsable, or containing a configuration `error` |
| `TRANSPORT` | Network error, connect/idle timeout, response size limit, HTTP `5xx`, or a `200` error envelope |
| `EMPTY_RESPONSE` | Upstream returned empty content with no tool calls |
| `ABORTED` | Request cancelled via `AbortSignal` |
| `QUOTA` | `@deprecated`; use `RATE_LIMITED` or `QUOTA_EXHAUSTED` |

> Branch on `err.code` and `err.reason` in production code; never depend on message text.

```ts
import { isLLMError } from '@snnh/llm-api';

try {
  const res = await llm.chat({ model: 'gpt-6.3-astra', messages });
} catch (err) {
  if (isLLMError(err)) {
    if (err.code === 'RATE_LIMITED') {
      console.warn(`Rate limited; suggested wait: ${err.retryAfterMs ?? 1000}ms`);
    } else if (err.code === 'QUOTA_EXHAUSTED') {
      console.error('Account quota exhausted');
    } else {
      console.error(err.code, err.reason, err.message);
    }
  }
}
```

### Stream truncation detection

When an upstream SSE stream lacks the protocol terminal event (such as OpenAI `[DONE]`, Anthropic `message_stop`, or Gemini `finishReason`):

- `done.truncated` and `ChatResult.truncated` are set to `true`;
- `stopReason` defaults to `'error'`;
- If the gateway itself never sends a terminal event, set `compat.terminalEvent: 'optional'` in configuration to finish normally (while still keeping `truncated: true` for observability).

---

## Dynamic config, discovery, and concurrency

```ts
// 1. Views and schema
llm.schema;                  // JSON Schema, ready to drive form generation
llm.models();                // all declared models plus refresh() cache
llm.model('deepseek-chat');  // effective configuration for one model (second arg disambiguates provider)
llm.providers();             // all endpoint views (baseUrl userinfo/query redacted)
llm.describe();              // full current configuration (keys, sensitive URL params, nested secrets redacted)

// 2. Validation, transactional hot replacement, and safe persistence
llm.validate(nextConfig);    // diagnostics with JSON paths (validates the current config when omitted)
const res = llm.apply(next); // transactional hot swap: rejects new errors; in-flight requests keep their old snapshot
await llm.save();            // atomic write back to source: follows symlinks, preserves unknown fields/secrets and YAML comments/flow style
const off = llm.onConfigChange((change) => {
  // change: { providers, families, models, global? }
});

// 3. Endpoint model discovery and concurrency monitoring
await llm.discover('deepseek'); // fetch candidate metadata without persisting (derives /models when discover.path is unset)
await llm.refresh('deepseek');  // fetch and write into the in-memory cache; models() sees them and chat works even without a family match
llm.concurrency();              // { [providerId]: { active, queued, peak } }
```

---

## Embeddings, reranking, and images

Non-chat endpoints can be called directly through provider endpoint mappings (`path` and `readPath` for `embed` / `rerank` / `image`):

```ts
const { vectors, usage } = await llm.embed({
  model: 'text-embedding-3-large',
  input: ['First document', 'Second document'],
  dimensions: 1024,
});

const { results } = await llm.rerank({
  model: 'bge-reranker-v2-m3',
  query: 'What is config-driven design?',
  documents: ['Document A', 'Document B'],
  topN: 5,
});

const { images } = await llm.image({
  model: 'gpt-image-1',
  prompt: 'Minimal flat-style architecture diagram',
  size: '1024x1024',
});
```

- Default paths: `/embeddings`, `/rerank`, `/images/generations`.
- `embed()` sorts by response `index` by default and validates returned counts and index completeness for array inputs; `readPath` supports `$.data[0].embedding` and `$.data[*].embedding`.
- Per-request `extra` cannot override endpoint core fields (`model` / `input` / `dimensions` / `query` / `documents` / `top_n` / `prompt` / `size` / `n`).

---

## Web console

The repository includes a zero-build local Web reference sample ([`examples/web/server.mjs`](../../examples/web/server.mjs)) with three pages: **config editing** (JSON editing / path diagnostics / live apply / redacted write-back), **model management** (declared models / family fallback / discovery into draft), and **streaming chat**. **It is a local sample, not a production console: it has no user authentication and only binds to loopback; do not expose it to the public internet or untrusted networks.**

```bash
pnpm build
pnpm web # defaults to http://127.0.0.1:8788

# Specify config file, port, and request body limit:
node examples/web/server.mjs --config path/to/config.yaml --port 8788 --max-body-bytes 2097152
```

Built-in security and transactional guarantees:

- **Secret redaction and safe restoration**: the page obtains redacted configuration through `describe()` (including `baseUrl` userinfo/query and nested `extraBody`); on save, the server restores real secrets by provider ID or endpoint. New providers do not inherit old secrets, and unrecoverable placeholders are rejected before writing. Deleting `apiKey` is treated as an explicit clear.
- **Transactions and backpressure**: `/api/save` validates and applies before atomically writing; a disk-write failure rolls back the in-memory config. `/api/chat` validates the request body before sending response headers, applies backpressure to SSE writes, and aborts the upstream request when the browser disconnects.
- **Local protections (sample-level only)**: `/api/*` accepts only same-origin requests with loopback Hosts (`127.0.0.1` / `localhost` / `[::1]`) to prevent DNS rebinding, and sends CSP and `X-Frame-Options: DENY` headers. Write endpoints strictly require `application/json` and `{ config }` (returning `415`/`400`/`413` on violations). This is **not production authentication**; do not run it on the public internet or shared hosts.
