# Configuration & capability validation

[简体中文](../configuration.md) | [English](./configuration.md)

`@snnh/llm-api` uses a **three-layer configuration model** that keeps vendor endpoints, model-family rules, and per-model differences entirely in JSON/YAML configuration. Calling code stays free of vendor coupling.

- Back to home: [README.en.md](../../README.en.md)
- Related guides: [Protocols & multimodality](./protocols-and-multimodal.md) · [API reference](./api-reference.md) · [Built-in presets](./presets.md)

---

## Contents

- [Configuration layers and merge rules](#configuration-layers-and-merge-rules)
- [Authentication, endpoints, and compatibility options](#authentication-endpoints-and-compatibility-options)
- [Top-level defaults and transport safeguards](#top-level-defaults-and-transport-safeguards)
- [Parameter restraint (never send what wasn't asked for)](#parameter-restraint-never-send-what-wasnt-asked-for)
- [Capability declarations and force mode](#capability-declarations-and-force-mode)

---

## Configuration layers and merge rules

| Layer | Responsibility | Key fields |
|---|---|---|
| `providers[]` | How to connect | `interfaceType`, `baseUrl`, `path`, `query`, `headers`, `auth` / `apiKeyEnv`, `caching`, `includeUsage`, `extraBody`, `toolFields`, `messageFields`, `fieldMap`, `discover`, `embed`/`rerank`/`image`, `errors`, `compat`, timeout/retry/concurrency/byte limits |
| `families[]` | Name-based fallback | `match` (prefix or regex), `provider`, `contextWindow`, `maxOutput`, `defaults`, `capabilities`, `caching`, `compat` |
| `models[]` | Per-model patches | `upstream`, `aliases`, `enabled`, `provider`, `family`, `interfaceType`, `baseUrl`, `contextWindow`, `maxOutput`, `defaults`, `capabilities`, `compat` |

### Merge precedence and inheritance

- **Precedence**: `model > family > provider > top-level defaults`.
- **Incremental patches and deletion**: `models[]` entries are optional patches. Scalars replace inherited values; objects (`capabilities`, `defaults`, `fieldMap`, `extraBody`, `toolFields`, `messageFields`, `compat`) merge by key; writing `null` to a key under `capabilities` / `defaults` / `fieldMap` explicitly deletes the inherited value.
- **Self-describing models**: declared models are not required to bind to a `family`. When no family matches, the provider plus the model's own configuration are used and a `warning` diagnostic is emitted (it does not block calls).

### ID rules and model addressing

- **Allowed characters**: `id` on `provider` / `family` / `model` and `models[].aliases` accept CJK characters, letters, digits, `.`, `_`, `-`, `:`, and `/`, with length `1–64` (whitespace and emoji are rejected).
- **Resolution order**:
  1. An explicitly declared `models[].id` or alias takes precedence over `provider/model` splitting;
  2. When resolving `provider/model`, the longest matching `provider.id` prefix wins (including provider IDs that themselves contain `/`);
  3. Otherwise `families[].match` (prefix or regex) provides the fallback;
  4. Put the raw upstream model name in `upstream` so application code can keep a stable logical name.

### Core field protection

Mapping fields such as `capabilities`, `defaults`, and `fieldMap` accept `null` to delete inherited values.

`fieldMap`, `compat.maxTokensField`, `toolFields`, `messageFields`, `extraBody`, and `extra` exist for vendor field renaming or pass-through. They **must not override protocol fields owned by the adapter** (such as `model`, `messages`, `input`, `contents`, `tools`, `role`, `content`, `parts`, `reasoning`, `service_tier`, `max_tokens` / `max_completion_tokens` / `max_output_tokens`, and others):

- At configuration time, conflicts in `fieldMap` / `toolFields` / `compat.maxTokensField` are reported as `error` by `validate()`, and `force: true` **cannot bypass them**.
- At runtime, `extraBody` / `extra` / unknown top-level fields cannot inject or override core keys such as `reasoning` and `service_tier`. Use `rawBody` when you need full control of the request body.

---

## Authentication, endpoints, and compatibility options

### Default endpoints and auth headers

When a `provider` does not specify `baseUrl` or `auth.header` / `auth.scheme`, protocol-specific defaults apply:

| `interfaceType` | Default `baseUrl` | Default auth header |
|---|---|---|
| `openai-chat-completions` | `https://api.openai.com/v1` | `Authorization: Bearer <key>` |
| `openai-responses` | `https://api.openai.com/v1` | `Authorization: Bearer <key>` |
| `anthropic-messages` | `https://api.anthropic.com/v1` | `x-api-key: <key>` |
| `gemini-generate-content` | `https://generativelanguage.googleapis.com/v1beta` | `x-goog-api-key: <key>` |
| `systemone` | `https://api.typesafe.ai/v1` | `Authorization: Bearer <key>` |
| `openai-decisions` | `https://api.openai.com/v1` | `Authorization: Bearer <key>` |

`systemone` and `openai-decisions` are decision-model protocols called through `llm.decide()` (not `chat()`); their default paths are `/systemone` and `/decisions`. Only `systemone`'s `provider.path` supports the `{model}` placeholder (for example Cloudflare Clef's `/@cf/cloudflare/{model}`).

Credential resolution order: `apiKey` (hard-coding is discouraged) → `auth.env` → `apiKeyEnv`. Environment variable names must be valid shell names (start with a letter/underscore, then letters/digits/underscores), otherwise config validation reports an error. Remote `http://` endpoints send credentials in plaintext and produce a warning (local loopback endpoints are exempt). Custom auth (for example, MiniMax's Anthropic-compatible endpoint using Bearer) can be configured as follows:

```yaml
providers:
  - id: minimax-anthropic
    interfaceType: anthropic-messages
    baseUrl: https://api.minimax.io/anthropic   # China region: https://api.minimaxi.com/anthropic
    path: /v1/messages
    auth:
      header: authorization
      scheme: Bearer
      env: MINIMAX_API_KEY
```

### `compat` switches

Configurable on `provider` / `family` / `model`:

| Field | Values | Default | Description |
|---|---|---|---|
| `systemPrompt` | `'field'` \| `'message'` | Protocol default | Force the system prompt into a top-level field, or fold it into the first user message |
| `maxTokensField` | string \| `null` | Protocol default | Rename the max-output-token field; `null` clears an inherited mapping |
| `omitMaxTokens` | `boolean` | `false` | Do not send the max-output-token field |
| `toolPairing` | `'error'` \| `'drop'` | `'error'` | Anthropic tool-pairing policy; can be overridden per request |
| `terminalEvent` | `'required'` \| `'optional'` | `'required'` | Whether a missing stream terminal event (such as `[DONE]`) is still treated as normal completion (while keeping `truncated: true`) |
| `toolImages` | `'inline'` \| `'extract'` | `'inline'` | Images in OpenAI Chat Completions tool messages: `inline` sends an `image_url` content array in the tool message; `extract` moves them into a synthetic `user` message after that turn's tool results |
| `toolErrorField` | `boolean` | `false` | Whether to send the non-standard `is_error` field on failed OpenAI Chat tool messages; `false` (default) downgrades the error to a `[tool error]` text prefix, while `true` sends `is_error` |

`providers[].errors` maps **three-digit HTTP status codes** to `ErrorCode` values (for example `{ '418': 'QUOTA_EXHAUSTED' }`); keys must be three digits and values must be valid `ErrorCode`s, otherwise configuration validation reports an error.

---

## Top-level `defaults` and transport safeguards

The following fields can be set globally under top-level `defaults`; connection settings such as timeouts, concurrency, buffering, and retry can be overridden per `provider`, and `contextWindow` / `maxOutput` can be overridden on `family` / `model`:

| Option | Default | Description |
|---|---|---|
| `caching` | `'auto'` | Global cache policy: `'explicit'` \| `'auto'` \| `'none'` |
| `connectTimeoutMs` | `30000` (30s) | HTTP connection timeout in milliseconds |
| `streamIdleTimeoutMs` | `300000` (5m) | Streaming SSE data-idle timeout (heartbeat comments do not reset it; `0` disables it) |
| `bodyIdleTimeoutMs` | Follows `streamIdleTimeoutMs` | Non-streaming response-body idle timeout in milliseconds |
| `maxEventBytes` | `8 MiB` | Maximum size of a single SSE event |
| `maxResponseBytes` | `64 MiB` | Maximum non-streaming response-body size |
| `maxBufferedEvents` | `100000` | Maximum number of buffered stream events (`0` means unlimited) |
| `maxBufferedBytes` | `64 MiB` | Maximum buffered stream-event bytes (`0` means unlimited) |
| `maxConcurrent` | Unlimited | Per-`provider` concurrency limit |
| `contextWindow` / `maxOutput` | `256000` / `65536` | Conservative context and max-output fallbacks |
| `retry` | `{ maxAttempts: 3, statuses: [429, 500, 502, 503, 504], networkErrors: false }` | `maxAttempts` includes the first attempt (`1` disables retries); network/DNS errors are retried only when `networkErrors: true`; honors `Retry-After` (capped at 60s) with jitter |

---

## Parameter restraint (never send what wasn't asked for)

The library follows **minimal requests** and **caller intent first** when building request bodies:

1. **Drop empty values**: `undefined`, `null`, empty arrays, and empty objects are never written to request bodies.
2. **Do not send undeclared features**:
   - `caching: auto | none` does not add `cache_control` breakpoints;
   - no thinking parameters are sent unless `thinkingStyle` is declared;
   - `reasoning.mode` / `service_tier` are not sent unless `reasoningModes` / `serviceTiers` are declared;
   - `stream_options` is not sent when `includeUsage: false` (the default).
3. **Respect caller intent**: `maxTokens` / `temperature` / `topP` / `topK` / `stop` / `seed` / `jsonMode` are sent only when explicitly passed in the request. `families[].defaults` and `models[].defaults` **are model-view metadata by default** and do not fill in requests; they act as request fallbacks only when `defaults.apply: true` is explicitly set (and explicit request values always win).
4. **Upstream-required exception**: Anthropic Messages requires `max_tokens`; it resolves as `request maxTokens → (with apply: true) defaults.maxTokens → maxOutput → 65536`.
5. **Pass through verbatim**: `effort`, `thinking`, and `thinkingBudgetTokens` are sent as given; the library does not map vendor effort levels.

---

## Capability declarations and force mode

### Supported capability fields

| Field | Type | Description |
|---|---|---|
| `modalities` | `('text' \| 'image' \| 'video' \| 'audio')[]` | Supported input modalities; requests using an undeclared modality fail |
| `videoQuality` | `Record<string, string>` | Maps a caller-supplied video `quality` to the target wire value (unmatched values pass through) |
| `tools` | `boolean` | Whether tool calling is supported |
| `thinking` | `('enabled' \| 'disabled' \| 'adaptive')[]` | Accepted thinking switch values |
| `thinkingStyle` | `'thinking' \| 'enable_thinking' \| 'effort_only' \| 'fixed' \| 'extended' \| 'adaptive'` | Protocol dialect for thinking parameters |
| `effort` | `string[] \| false` | **UI hint only**; the library neither validates nor maps effort levels |
| `reasoningModes` | `('standard' \| 'pro')[]` | Accepted Responses `reasoning.mode` values |
| `serviceTiers` | `string[]` | Accepted OpenAI Responses / Chat Completions `service_tier` values (custom tiers allowed) |
| `unsupportedParams` | `string[]` | **Advisory only**; does not block request parameters |
| `reasoningContent` | `boolean` | Chat Completions replays `reasoning_content`; Responses replays plain-text reasoning items |
| `outputConfigEffort` | `boolean` | Anthropic Messages may send top-level `effort` through `output_config.effort` in the `thinking` style |
| `responsesEncryptedReplay` | `boolean` | Responses enables encrypted reasoning replay via `include: ['reasoning.encrypted_content']` |
| `persistentReasoning` | `boolean` | Responses beta: allows `persistentReasoning: '24h'` (auto clock + background) |
| `background` | `boolean` | Responses: allows `llm.responses.create()` background jobs |
| `deferLoading` | `boolean` | Supports `deferredTools` / per-tool `deferLoading` |
| `parallelToolCalls` | `boolean` | Declares support for parallel tool calls |

### Deferred errors and `strictCapabilities`

- **Default (deferred errors)**: capability combinations the current wire cannot support may still be declared without a configuration-time `error`; `UNSUPPORTED_FEATURE` ("feature not supported yet") is thrown only when a request actually uses the capability.
- **Strict configuration mode**: pass `createLLM(config, { strictCapabilities: true })` to report these errors during configuration diagnostics.
- **Explicit exception**: Anthropic Messages has no native audio block, so declaring `modalities: ['audio']` on `anthropic-messages` fails at configuration time.

### Dual gating for `reasoningMode` and `serviceTier`

`reasoningMode` and `serviceTier` follow a strict two-condition rule:

- The library writes `reasoning.mode` / `service_tier` only when **the request explicitly supplies the value** and **the model's `capabilities.reasoningModes` / `capabilities.serviceTiers` contains it**.
- If either condition is missing, the field is **silently omitted** (no inference, no error).
- `force: true` only skips the capability declaration check; the request must still supply the value explicitly.

### Force mode (`force: true`)

Can be set at the configuration root, on a `provider`, a `family`, or a `model` (the most specific level wins):

```yaml
force: true # global

# Or only for one model:
models:
  - id: experimental-model
    provider: openai
    force: true
```

- **Skips**: runtime capability declaration checks (image/video/audio modalities, `thinking`, `tools`, `deferLoading`, `reasoningMode` / `serviceTier` declaration checks).
- **Does not skip**: the configuration schema, core field protection, or wire structural validation (for example, `cacheBreakpoints` on a non-Anthropic wire, `async: true` tools on a non-Responses wire, or audio on Anthropic).
