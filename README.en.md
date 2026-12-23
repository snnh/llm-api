# @snnh/llm-api

[简体中文](./README.md) | [English](./README.en.md)

[![npm version](https://img.shields.io/npm/v/@snnh/llm-api)](https://www.npmjs.com/package/@snnh/llm-api)
[![node version](https://img.shields.io/node/v/@snnh/llm-api)](https://nodejs.org/)
[![license](https://img.shields.io/npm/l/@snnh/llm-api)](./LICENSE)

**A config-driven, lightweight LLM client: providers and models live in configuration, not code.**

It is designed as a **calling layer** to replace LiteLLM / pi-ai, not a proxy gateway. Adding a model means changing configuration; adding another vendor on the same protocol means adding one `provider` entry. Application code stays untouched.

- **Three configuration layers**: `providers` (endpoint/protocol/credentials) → `families` (model-family fallback) → `models` (per-model patches)
- **Six native wires**: OpenAI Chat Completions, Anthropic Messages, OpenAI Responses, Google Gemini `generateContent`, plus decision models over `systemone` / `openai-decisions`
- **Unified interface and multimodality**: `chat()` / `chatStream()` (streaming tool calls, thinking replay, image/audio/video input, normalized usage), configurable `embed()` / `rerank()` / `image()`, and typed decisions via `decide()`
- **Responses background jobs**: `llm.responses.create/retrieve/cancel/wait/continue`, including GPT-6.3 persistent reasoning (`persistentReasoning: '24h'`), stored/stateless continuation, and deadline renewal
- **Hot reload and config governance**: built-in `schema` / `describe` / `validate` / `apply` / `save` / `onConfigChange` / `discover` / `refresh` / `concurrency`
- **Parameter restraint**: fields that are not supplied, not declared, or not required are never sent; the library never invents upstream defaults

> **Explicit non-goals**: no HTTP gateway, built-in production UI, fallback/load balancing, budget control, or virtual keys; **no pricing** (no pricing fields or cost-estimation API).
> See [CHANGELOG.md](./CHANGELOG.md) for release history.

---

## Documentation

| Guide | Contents |
|---|---|
| [Configuration & capability validation](./docs/en/configuration.md) | Three-layer merge and addressing, auth and `compat`, global `defaults`, parameter restraint, `capabilities` and `force` |
| [Protocols & multimodality](./docs/en/protocols-and-multimodal.md) | Protocol-specific features across six wires (Responses `reasoningMode` / `serviceTier` / caching, Anthropic dynamic tools, Gemini signature replay, System One / OpenAI Decisions), audio/video/image input, request-field ownership matrix |
| [API reference](./docs/en/api-reference.md) | Instantiation options, chat and multi-turn tool calls, Responses background jobs, decision models via `decide()`, 13 unified stream events, structured error codes and truncation, dynamic config/discovery/concurrency, `embed`/`rerank`/`image`, Web reference sample |
| [Built-in presets & dialect matrix](./docs/en/presets.md) | How to load the mainstream preset (27 endpoints / 48 families / 51 models), Chinese-vendor dialect matrix, vendor notes |

### Contents

- [Quick start](#quick-start)
- [Decision models](#decision-models)
- [Persistent reasoning and Responses background jobs](#persistent-reasoning-and-responses-background-jobs)
- [Support matrix](#support-matrix)
- [Web reference sample & local development](#web-reference-sample--local-development)

---

## Installation

Requires **Node.js >= 24** (pure ESM).

```bash
npm install @snnh/llm-api
# Install the optional peer dependency if you use YAML config files:
npm install yaml
```

> - `yaml` is unnecessary for JSON-only configuration; `loadConfig()` / `save()` load it on demand when reading or writing `.yaml` / `.yml`.
> - Build output is shipped in `dist/`, so git dependencies and `npm ci --ignore-scripts` are also supported.

---

## Quick start

### 1. Write a configuration file (`llm-api.config.yaml`)

```yaml
version: 1
providers:
  - id: deepseek
    interfaceType: openai-chat-completions
    baseUrl: https://api.deepseek.com/v1
    apiKeyEnv: DEEPSEEK_API_KEY
    includeUsage: true

families:
  - id: deepseek
    match: ['deepseek-']
    provider: deepseek
    contextWindow: 1000000
    capabilities:
      tools: true
      thinkingStyle: thinking
```

### 2. Chat and streaming

```ts
import { createLLM, loadConfig } from '@snnh/llm-api';

const config = loadConfig('llm-api.config.yaml');
const llm = createLLM(config, {
  source: 'llm-api.config.yaml',
  // validateOnCreate: true, // recommended in production: fail fast on initial error diagnostics
});

// Non-streaming chat
const result = await llm.chat({
  model: 'deepseek-reasoner', // or 'deepseek/deepseek-chat'
  system: 'You are a concise assistant.',
  messages: [{ role: 'user', content: 'Hello' }],
});
console.log(result.text);

// Streaming chat (breaking/returning early aborts the upstream request)
for await (const event of llm.chatStream({
  model: 'deepseek-reasoner',
  messages: [{ role: 'user', content: 'Tell me a joke' }],
})) {
  if (event.type === 'text_delta') process.stdout.write(event.text);
}
```

### 3. Tool calls and error handling

```ts
import { isLLMError } from '@snnh/llm-api';

try {
  const first = await llm.chat({
    model: 'deepseek-chat',
    messages: [{ role: 'user', content: 'What is the weather in Shanghai?' }],
    tools: [
      {
        name: 'get_weather',
        description: 'Get the weather for a city',
        parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] },
      },
    ],
  });

  if (first.toolCalls.length > 0) {
    const call = first.toolCalls[0]!;
    const final = await llm.chat({
      model: 'deepseek-chat',
      messages: [
        { role: 'user', content: 'What is the weather in Shanghai?' },
        { role: 'assistant', content: first.text, toolCalls: first.toolCalls },
        { role: 'tool', toolCallId: call.id, name: call.name, content: '{"tempC":21,"weather":"cloudy"}' },
      ],
    });
    console.log(final.text);
  }
} catch (err) {
  if (isLLMError(err)) {
    // Branch on err.code / err.reason in production; never match on message text.
    console.error(err.code, err.reason, err.retryAfterMs);
  }
}
```

### 4. Use the built-in mainstream preset

The shipped [`presets/mainstream-2026-12.config.yaml`](./presets/mainstream-2026-12.config.yaml) works out of the box and contains **27 endpoints, 48 families, and 51 model entries** (verified on 2026-12-23):

```ts
import { fileURLToPath } from 'node:url';
import { createLLM, loadConfig } from '@snnh/llm-api';

// With an npm install, resolve the subpath export (independent of the current working directory):
const presetPath = fileURLToPath(
  import.meta.resolve('@snnh/llm-api/presets/mainstream-2026-12.config.yaml'),
);
// Inside the repository you can also use: 'presets/mainstream-2026-12.config.yaml'

const llm = createLLM(loadConfig(presetPath));

await llm.chat({
  model: 'claude-opus-5-6',
  messages: [{ role: 'user', content: 'Hello' }],
});
```

The preset also includes decision models from multiple vendors (Alibaba `decision-model`, TypeSafe Jev, Perplexity Decider, Microsoft-Decision-1.1, Cloudflare Clef, OpenAI `gpt-6-luna-decisions`), called through `llm.decide()` below.

---

## Decision models

Decision models do not generate free-form text: they take `state` plus named `questions` and return typed `answers` keyed by question id. Two wires are supported:

- `systemone`: Alibaba `decision-model`, TypeSafe Jev, Perplexity Decider, Microsoft Foundry Decision, and Cloudflare Clef;
- `openai-decisions`: OpenAI `/v1/decisions` (exposed in the preset as `gpt-6-luna-decisions`).

```ts
const decision = await llm.decide({
  model: 'jev-1.16.0',
  state: { ticket: 'The payment has not arrived after 24 hours' },
  questions: {
    department: {
      type: 'choice',
      instructions: 'Which team should handle this?',
      criteria: { billing: 'Payments, refunds, and invoices', technical: 'Product bugs and integration' },
    },
    escalate: { type: 'noul', instructions: 'Should the on-call engineer be notified now?' },
  },
});
console.log(decision.answers.department);
```

- Responses normalize `noul` / `choice` / `score` / `locate` / `box` / `refusal` answers while preserving `requestId` / `latencyMs` / search evidence.
- System One supports `image` / `images` / `assets` multimodal input; Perplexity supports `mode: 'web_grounding'` and `maxStaleness`; OpenAI Decisions supports `promptCacheOptions` / `promptCacheKey` / `safetyIdentifier`.
- Decision models only run through `llm.decide()`; mixing them with `chat()` / `chatStream()` raises `UNSUPPORTED_FEATURE`. See the [API reference](./docs/en/api-reference.md) for the full request shape.

---

## Persistent reasoning and Responses background jobs

GPT-6.3 Astra persistent reasoning is a long-running Responses background job; do not block `chat()` on it. Use the dedicated `llm.responses` lifecycle:

```ts
const job = await llm.responses.create({
  model: 'gpt-6.3-astra',
  messages: [{ role: 'user', content: 'Complete and verify this database migration.' }],
  persistentReasoning: '24h', // forces background=true + hosted clock; effort is rejected
});

const done = await llm.responses.wait(job.id, {
  intervalMs: 2_000,
  timeoutMs: 25 * 60 * 60 * 1000,
  onUpdate: (response) => console.log(response.status),
});

if (done.status === 'completed') {
  console.log(done.outputText);
  console.log(done.reasoningDeadline); // { deadline, reason, ... }
}

// Stored continuation: send only new tool results / user messages.
const next = await llm.responses.continue(done, {
  messages: [{ role: 'user', content: 'Continue, but do not lock the table.' }],
});
```

- `create()` always sends `background: true`; `retrieve()` / `cancel()` / `wait()` operate on a response id.
- `persistentReasoning: '24h'` is OpenAI Responses only and requires `capabilities.persistentReasoning` and `capabilities.background`.
- With `store: false`, continuation is stateless: the library replays `history + output + new input`, preserving timing items, encrypted reasoning, `phase`, and tool items, and sends `include: ['reasoning.encrypted_content']`. A response restored only through `retrieve()` in another process has no original-input history; retain it yourself or use stored mode.
- `continue({ renewDeadline: true })` appends a `configuration_update` after the new tool result to renew the 24-hour window.
- `wait()` is explicit polling; it never blocks inside `chat()`. Queue time counts toward the deadline. Persistent reasoning can materially increase tokens and cost.
- The first release does not implement Responses WebSocket `response.steer` mid-turn steering. `llm.chat()` / `chatStream()` reject background fields with a pointer to `llm.responses.*`.

---

## Support matrix

| Capability / interface | Status | Highlights |
|---|---|---|
| `openai-chat-completions` | ✅ | Streaming/non-streaming, tools, usage (including `cacheRead` / `cacheWrite`), thinking, `reasoning_content`, `includeUsage`, `promptCacheOptions` (Kimi TTL cache writes), audio/video input, `service_tier`, `deferLoading` |
| `anthropic-messages` | ✅ | Streaming/non-streaming, tools, thinking signatures and multi-block `redacted_thinking` replay, trailing system/tool/effort updates, explicit/auto caching, video input (MiniMax), `deferLoading` |
| `openai-responses` | ✅ | Non-streaming + SSE, `function_call`, async tools, `configurationUpdates`, `promptCacheOptions` / `promptCacheKey` / explicit breakpoints, encrypted and plain-text reasoning replay, Pro mode, `service_tier`, audio/video input, `serverWebSearch`, background jobs and persistent reasoning |
| `gemini-generate-content` | ✅ | Native streaming/non-streaming, `contents/parts`, `systemInstruction`, function calling, `thinkingConfig`, usage, thought-signature replay, audio/video input, `discover()` |
| Decision models (`systemone` / `openai-decisions`) | ✅ | `llm.decide()`: `state` + named `questions` → typed `answers` (`noul` / `choice` / `score` / `locate` / `box` / `refusal`), with images/assets, Perplexity `web_grounding`, and OpenAI cache options |
| Audio input | ✅ | Responses `input_audio` (fileId / audio_url / PCM), Chat `input_audio` (inline wav/mp3), Gemini `inlineData` / `fileData`; Anthropic rejects explicitly |
| Video and image input | ✅ | Video: Chat `video_url`, Responses `input_video`, Anthropic `video`, Gemini `inlineData`/`fileData` (user messages only); images accept base64 / `data:` URLs |
| `embed` / `rerank` / `image` | ✅ | Configurable endpoint `path` / `readPath`; embeddings sorted by `index` with completeness checks |
| Config governance & discovery | ✅ | `schema` / `describe` / `validate` / `apply` / `save` / `onConfigChange`, `discover()` / `refresh()`, per-provider `maxConcurrent` queueing and stats |

---

## Web reference sample & local development

The repository includes a zero-build local Web reference sample ([`examples/web/server.mjs`](./examples/web/server.mjs)) for config editing with redacted write-back, model discovery management, and streaming chat debugging (security and transactional guarantees are documented in the [API reference](./docs/en/api-reference.md#web-console)). **It is a local sample, not a production console**: it has no user authentication and only binds to `127.0.0.1`; do not expose it to the public internet or untrusted networks.

```bash
pnpm install
pnpm build                              # tsc -> dist (with source and declaration maps)
pnpm typecheck                          # type-check only
pnpm test                               # run 292 local mock contract tests (node:test)
node --test tests/dialects.test.mjs     # run only the Chinese-vendor dialect matrix tests

# Start the local Web reference sample (defaults to http://127.0.0.1:8788; sample only)
pnpm web

# Run the basic streaming example
export DEEPSEEK_API_KEY=...
pnpm example

# Verify the published npm registry version and tags
pnpm verify:registry
```
