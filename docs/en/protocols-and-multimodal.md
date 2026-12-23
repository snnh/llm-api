# Protocol features & multimodal input

The library ships four chat wires and two decision wires with no vendor SDKs; all protocol details live in the corresponding adapter or decision module.

- Back to home: [README.en.md](../../README.en.md)
- Related guides: [Configuration](./configuration.md) · [API reference](./api-reference.md) · [Built-in presets](./presets.md)

---

## Contents

- [OpenAI Chat Completions](#openai-chat-completions)
- [OpenAI Responses](#openai-responses)
- [Anthropic Messages](#anthropic-messages)
- [Google Gemini native protocol](#google-gemini-native-protocol)
- [Decision models: System One](#decision-models-system-one)
- [Decision models: OpenAI Decisions](#decision-models-openai-decisions)
- [Multimodal input: audio](#multimodal-input-audio)
- [Multimodal input: video and images](#multimodal-input-video-and-images)
- [Request field ownership matrix](#request-field-ownership-matrix)

---

## OpenAI Chat Completions

Wire: `openai-chat-completions`

- **Thinking dialects**: `capabilities.thinkingStyle` selects the wire format:
  - `thinking` → `thinking: { type: 'enabled' | 'disabled' }` plus optional `reasoning_effort`
  - `enable_thinking` → top-level `enable_thinking: true | false`, plus optional `effort` → `reasoning_effort`
  - `effort_only` → top-level `reasoning_effort`
  - `fixed` → `thinking: { type: 'enabled' }` plus optional `reasoning_effort`
- **Reasoning replay**: when `capabilities.reasoningContent: true` is declared, multi-turn calls automatically write the assistant's `reasoning.text` back to `reasoning_content` (rename it with `fieldMap.reasoningContent` if needed).
- **Streaming usage**: `stream_options: { include_usage: true }` is sent only when the provider sets `includeUsage: true`.
- **Service tier**: `serviceTier` → `service_tier` (requires a model declaration in `capabilities.serviceTiers`); the actual tier is returned in `ChatResult.serviceTier` / `done.serviceTier`.
- **Dynamic tool loading**: `deferredTools` / per-tool `deferLoading` are supported (requires `capabilities.deferLoading: true`).

---

## OpenAI Responses

Wire: `openai-responses`

### Change reasoning depth mid-conversation (`configurationUpdates`)

A `configuration_update` item is inserted automatically before the latest user input, without rewriting the prefix or request-level `reasoning.effort`:

```ts
await llm.chat({
  model: 'gpt-6.2-astra',
  messages: [{ role: 'user', content: 'Continue analyzing the failure modes.' }],
  configurationUpdates: [{ reasoning: { effort: 'high' } }],
});
```

### Reasoning mode and service tier (`reasoningMode` / `serviceTier`)

`reasoningMode` (`'standard' | 'pro'`) maps to `reasoning.mode`; `serviceTier` maps to `service_tier`. Both are gated by model `capabilities`, and `reasoningMode` is independent of `effort`, so both can be sent together:

```ts
const res = await llm.chat({
  model: 'gpt-6.2-sol',
  messages: [{ role: 'user', content: 'Review this migration plan.' }],
  reasoningMode: 'pro',
  effort: 'medium',
  serviceTier: 'fast', // fast / priority / ultrafast / custom
});

console.log(res.serviceTier); // actual upstream tier (reveals Fast downgraded to default)
```

### Persistent reasoning and background jobs (GPT-6.3+)

Persistent reasoning uses Responses beta fields and must go through `llm.responses.*`; do not use synchronous `chat()`:

```ts
const job = await llm.responses.create({
  model: 'gpt-6.3-astra',
  messages: [{ role: 'user', content: 'Plan and verify an 11-week schedule.' }],
  persistentReasoning: '24h',
});
const done = await llm.responses.wait(job.id, { intervalMs: 2_000 });
```

Wire shape:

```json
{
  "background": true,
  "tools": [{ "type": "clock" }],
  "reasoning": { "experimental": { "persistent": { "deadline": "24h" } } }
}
```

- `reasoning.effort` is never sent; the two modes cannot be combined.
- `reasoning_deadline`, `current_time_reminder`, `clock_call`, and `clock_call_output` are preserved in `ResponsesResponse.output` and exposed as `reasoningDeadline` / `currentTime` or stream events.
- Stored continuation uses `previous_response_id`; stateless continuation uses `store: false` and replays `history + output + new input` in order, preserving encrypted reasoning, `phase`, and timing items.
- Queue time counts toward the 24h deadline. `wait()` is local polling and does not cancel the upstream job. WebSocket `response.steer` mid-turn steering is not implemented.

### Prompt cache control (OpenAI Responses / Chat Completions)

`promptCacheOptions` controls cache-write lifetime: Responses supports `mode: implicit | explicit`, `ttl: 30m | 12h` (and `5m | 1h` for Kimi-style endpoints), and `prewarm: true` (write the cache without generating output); Chat Completions (such as Kimi K3) supports `mode: implicit` and `ttl: 5m | 1h`. `promptCacheKey` and text/audio block-level `promptCacheBreakpoint` apply to Responses only:

```ts
await llm.chat({
  model: 'gpt-6.2-astra',
  messages: [
    {
      role: 'user',
      content: [
        {
          type: 'text',
          text: 'Stable prefix',
          promptCacheBreakpoint: { mode: 'explicit', ttl: '12h' },
        },
      ],
    },
  ],
  promptCacheOptions: { mode: 'explicit', ttl: '30m' },
  promptCacheKey: 'tenant:42',
});

// Kimi K3: cache-write TTL (default 5m; choose 5m or 1h)
await llm.chat({
  model: 'kimi-k3.1-pro',
  messages: [{ role: 'system', content: 'Stable prefix' }, { role: 'user', content: 'Question' }],
  promptCacheOptions: { mode: 'implicit', ttl: '1h' },
});
```

### Encrypted reasoning replay, async tools, and server-side search

- **Multi-item reasoning replay**: when `responsesEncryptedReplay: true` is declared, `include: ['reasoning.encrypted_content']` is sent automatically. Complete reasoning items are preserved in `thinking.item` (multiple items, in output order, in `thinking.items`); passing them back through `assistant.reasoning` replays them before the text/tool calls in their original order.
- **DeepSeek Responses wire**: stateless and does not support `configurationUpdates`; use request-level `effort` for reasoning depth and replay plain-text reasoning (`capabilities.reasoningContent: true`).
- **Async tools and built-in search**: declare a tool with `async: true` to enable asynchronous calls; setting `serverWebSearch: true` appends `{"type":"web_search"}` to `tools` and emits `server_tool` and `web_search_call` stream events.

> **Structural constraints**: Responses has no direct `stop` / `seed` / `topK` / `thinking` fields; supplying them is rejected structurally (use `extra` to pass them through). `maxTokens < 16` throws `INVALID_REQUEST` instead of being silently rewritten. `deferredTools` / `deferLoading` are not supported.

---

## Anthropic Messages

Wire: `anthropic-messages`

### Update tools and thinking effort during a conversation

Insert `role: 'system'` messages carrying `toolChanges` / `outputConfig` into `messages`. The adapter automatically adds the `mid-conversation-tool-changes-2026-07-01` and `mid-conversation-output-config-2026-07-01` beta headers (ordinary `role: 'system'` text uses the stable capability without betas):

```ts
await llm.chat({
  model: 'deepseek-flash-anthropic',
  messages: [
    { role: 'user', content: 'Check the weather, then query the database.' },
    {
      role: 'system',
      content: 'From now on, use only the database tool.',
      toolChanges: { remove: ['get_weather'], add: ['db_query'] },
      outputConfig: { effort: 'low' },
    },
    { role: 'assistant', content: 'Understood.' },
  ],
  // Tools referenced by toolChanges must be declared in tools first
  tools: [
    { name: 'get_weather', parameters: { type: 'object' } },
    { name: 'db_query', parameters: { type: 'object' } },
  ],
});
```

### Multi-block thinking replay and cache breakpoints

- **Multi-block thinking replay**: multiple `thinking` / `redacted_thinking` blocks (including empty `thinking` + `signature`) are preserved in order in `Thinking.blocks` and replayed verbatim. (Note: `Message.reasoning` remains an aggregate; the original interleaving of reasoning with text/tools is not preserved yet.)
- **Explicit cache breakpoints**: with `caching: 'explicit'`, `cacheBreakpoints` mark `cache_control: { type: 'ephemeral' }` by message `id`; more than 4 breakpoints is an error, not a silent truncation.
- **Strict tool pairing**: by default, assistant `toolCalls` must be followed immediately by matching `tool` results, otherwise `INVALID_REQUEST` is thrown. Set `compat.toolPairing: 'drop'` or per-request `toolPairing: 'drop'` for lenient dropping.

---

## Google Gemini native protocol

Wire: `gemini-generate-content`

Talks directly to native `generateContent` / `streamGenerateContent?alt=sse` (not the OpenAI compatibility layer):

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
  system: 'You are a concise assistant.',
  messages: [{ role: 'user', content: 'Hello' }],
  effort: 'high',
});
```

### Thought-signature replay for multi-turn tools (Gemini 3+)

The library preserves `ToolCall.signature`, `ToolCall.providerId` (the `functionCall.id`), and `ChatResult.textSignature`. Put them back into the assistant message unchanged on the next turn to pass signature validation:

```ts
const result = await llm.chat({ model: 'gemini-4-argon-native', messages });
const call = result.toolCalls[0];
if (!call) throw new Error('No tool call');

await llm.chat({
  model: 'gemini-4-argon-native',
  messages: [
    { role: 'user', content: 'Check the weather' },
    {
      role: 'assistant',
      content: result.text
        ? [{ type: 'text', text: result.text, ...(result.textSignature ? { signature: result.textSignature } : {}) }]
        : [],
      toolCalls: result.toolCalls, // includes signature and providerId automatically
    },
    { role: 'tool', toolCallId: call.id, name: call.name, content: '{"ok":true}' },
  ],
});
```

### Mapping details and boundaries

- **Messages and system instructions**: `messages` → `contents` (`assistant` → `model`, consecutive same-role entries merged); top-level `system`, `role: 'system'`, and `systemSuffix` → `systemInstruction.parts` (`compat.systemPrompt: 'message'` folds them into the first user message); `toolChanges` / `outputConfig` are not supported.
- **Tool calls**: `tools` → `tools[0].functionDeclarations` (a missing `description` is filled with an empty string); `tool` messages → `functionResponse` (content must be text or a parseable JSON object); `deferredTools` and `async: true` are not supported.
- **Generation and thinking parameters**: `maxTokens` → `maxOutputTokens`; `topP` / `topK` / `stop` / `seed` / `jsonMode` → corresponding `generationConfig` fields. `thinkingStyle` values `thinking` / `extended` / `fixed` map to `thinkingConfig.thinkingBudget`; `effort_only` / `adaptive` map to `thinkingLevel`. Extra fields can be merged through `extraBody.generationConfig` / `extra.generationConfig`.
- **Route templates**: custom gateways can use `{model}` and `{method}` placeholders in `provider.path` (default `/models/{model}:{method}`).
- **Known boundaries**: native endpoints cache automatically (`caching: explicit` / `cacheBreakpoints` do not apply); non-text output parts, built-in tools (`googleSearch` / `codeExecution` / `serverWebSearch`), and `streamFunctionCallArguments` are not mapped yet; `candidateCount > 1` uses only the first candidate; use `rawBody` for a fully custom request body.

---

## Decision models: System One

A non-generative protocol: one forward pass returns typed decisions, probability distributions, and confidence values; call it through `llm.decide()`. Compatible hosts include Alibaba Model Studio, TypeSafe Jev, Perplexity Decisions, Microsoft Foundry, and Cloudflare Clef.

- **Request path**: `POST` to `provider.path ?? '/systemone'`; `provider.path` supports the `{model}` placeholder (Cloudflare Clef uses `/@cf/cloudflare/{model}` expanded from `upstream`).
- **Request body**: `{ model, state, questions }`, plus optional `image` / `images` / `assets` (at most one of the three) and Perplexity's `mode: 'web_grounding'` / `max_staleness`. `model` comes from `upstream`.
- **Question types**: `noul` (yes/no probability), `choice` (`criteria` option map), `score` (`criteria` ordered level array), `locate` (Perplexity text spans), and `box` (TypeSafe experimental coordinates); `instructions` may be a string, object, or array.
- **Response**: `answers` is keyed by question id and normalized to `noul.probability`, `choice`, `score` (including `legend`), `box`, `locate.spans`, and `refusal`; `usage`, `request_id`, `latency_ms`, `search_results`, and `fetched_results` are preserved.
- **Auth and headers**: `Authorization: Bearer` by default; Microsoft Foundry uses `auth: { header: api-key, scheme: '' }`. TypeSafe images/Box require `TypeSafe-Danger-Zone-Images: true`, and long context requires `TypeSafe-Danger-Zone-Long-Context: true` (pass via `decide({ headers })`).
- **Image input**: Alibaba supports `image` (one), `images` (many), and `assets` (bound to questions by reference); TypeSafe uses `assets` plus reference strings. Request `image` / `images` / `assets` are passed through verbatim without content conversion.

---

## Decision models: OpenAI Decisions

- **Request path**: `POST` to `provider.path ?? '/decisions'`; currently only `gpt-6-luna` is supported (the preset exposes `gpt-6-luna-decisions` to avoid colliding with the Responses model).
- **Input mapping**: a string `state` becomes `input` verbatim; objects or arrays of objects are wrapped as one `user` message with an `input_json` content part; arrays of OpenAI messages pass through.
- **Question mapping**: the `questions` object becomes a named array in insertion order: `noul` → `predicate`, `choice.criteria` → `choices`, `score.criteria` → `levels`. `locate` / `box` and `noul.criteria` explicitly raise `UNSUPPORTED_FEATURE` on this wire.
- **Cache and safety fields**: `promptCacheKey` → `prompt_cache_key`, `promptCacheOptions` (`mode: implicit | explicit`, `ttl: 30m`) → `prompt_cache_options`, and `safetyIdentifier` → `safety_identifier`.
- **Response**: the `answers` array is normalized by question order and `name` into the shared answer map; `predicate` → `noul.probability`, `choice` / `score` probability arrays become maps, and `refusal` answers are preserved.

---

---

## Multimodal input: audio

The unified audio content block supports file IDs, inline base64, and file URIs (validated and mapped per wire):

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
      { type: 'text', text: 'What happened in this recording?' },
    ],
  }],
});
```

### Audio behavior by protocol

| Protocol | Supported sources | Wire mapping and constraints |
|---|---|---|
| `openai-responses` | `fileId`, `data + mediaType`, `url` | `fileId` → `input_audio.file_id`; `data` → `audio_url` (base64 data URL); `url` → `audio_url`. `audio/pcm` **requires** `sampleRate` (8,000–48,000) and maps to `format: { type: 'audio/pcm', sample_rate }`; other formats omit `format`. Block-level `promptCacheBreakpoint` is supported |
| `openai-chat-completions` | Inline `data + mediaType` only | Maps to `input_audio: { data, format }`; only `audio/wav` or `audio/mpeg` (mp3) are accepted; `fileId` / `url` are rejected. The library does not add `modalities` automatically; use `extra: { modalities: ['text', 'audio'] }` when needed |
| `gemini-generate-content` | `data + mediaType`, `url` | `data` or a base64 `data:` URL → `inlineData`; a file URI / public URL → `fileData` (requires `mediaType`); `fileId` is not supported. Gemini's OpenAI-compatible endpoint does not declare audio |
| `anthropic-messages` | Not supported | No official audio block; declaring it in configuration or sending it in a request fails explicitly (`UNSUPPORTED_FEATURE`) |

> **General constraints**: audio is allowed only in `user` messages; if a model declares `capabilities.modalities`, it must include `'audio'`.

---

## Multimodal input: video and images

### Video input (`VideoPart`)

A discriminated union (`url` or `data + mediaType`, not both):

```ts
type VideoPart = {
  type: 'video';
  fps?: number;     // > 0; the upper bound is provider-specific
  quality?: string; // free-form; mapped through capabilities.videoQuality
} & (
  | { url: string; mediaType?: string }  // public URL, data: URL, mm_file://
  | { data: string; mediaType: string }  // raw base64 (no data: prefix)
);
```

```ts
await llm.chat({
  model: 'MiniMax-M4',
  messages: [
    {
      role: 'user',
      content: [
        { type: 'text', text: 'What happens in this video?' },
        { type: 'video', url: 'https://cdn.example/clip.mp4', fps: 2, quality: 'high' },
      ],
    },
  ],
});
```

- **Role restrictions**: video is allowed only in `user` messages; if a model declares `capabilities.modalities`, it must include `'video'`.
- **Protocol mapping**: Chat → `video_url`; Responses → `input_video`; Anthropic → `{ type: 'video', source }` (supported by MiniMax); Gemini → URLs use `fileData` (Files API URI / YouTube), while base64 or `data:` URLs use `inlineData`.
- **Quality mapping (`capabilities.videoQuality`)**: maps generic levels to wire values (unmatched values pass through). For example, the preset maps MiniMax `medium → default` (to `detail`) and Gemini native `medium/default → MEDIA_RESOLUTION_MEDIUM` (to `mediaResolution.level`). Vendor-specific parameters (such as `maxLongSidePixel`) must use `rawBody`.

### Image input

- Accepts raw base64 or `data:` URLs (normalized automatically).
- Allowed message roles: `user` on every protocol; `tool` results on Anthropic / Responses / OpenAI Chat Completions; `assistant` only on Gemini; `system` is not supported.
- OpenAI Chat Completions tool images default to `compat.toolImages: 'inline'`, sending an `image_url` content array in the tool message. Set `'extract'` to keep text in the tool message (using placeholder text for image-only results) and batch images into one synthetic `user` message after that turn's tool results, for strict backends that reject non-standard multimodal tool content.

---

## Request field ownership matrix

Using a wire-specific structure on an unsupported protocol throws `UNSUPPORTED_FEATURE` (`force: true` **cannot bypass it**):

| Request field | Applicable wire | Description |
|---|---|---|
| `configurationUpdates` | `openai-responses` | Inserts `configuration_update` before the latest user input to change effort/format dynamically |
| `promptCacheOptions` | `openai-responses` / `openai-chat-completions` | Responses: `mode` / `ttl` (5m/1h/30m/12h) / `prewarm`; Chat: `mode: implicit` / `ttl` (5m/1h) → `prompt_cache_options` |
| `promptCacheKey` | `openai-responses` | Independent cache accounting → `prompt_cache_key` |
| `reasoningMode` | `openai-responses` | `standard` / `pro` → `reasoning.mode`; requires model declaration |
| `serviceTier` | `openai-responses` / `openai-chat-completions` | → `service_tier`; requires model declaration; custom tiers allowed |
| `promptCacheBreakpoint` | `openai-responses` | Text / audio block explicit cache breakpoint → `prompt_cache_breakpoint` |
| `async: true` tools | `openai-responses` | Async tool declaration and replay |
| `serverWebSearch` | `openai-responses` | Appends the built-in `{"type":"web_search"}` to `tools` |
| `persistentReasoning` | `openai-responses` + `llm.responses.*` | Automatically adds `background`, `clock`, and `reasoning.experimental.persistent`; requires model declaration |
| `background` / `backgroundOptions` | `openai-responses` + `llm.responses.*` | Background jobs and `soonest` / `2h` / `8h` windows |
| `store` / `previousResponseId` | `openai-responses` | Stored / stateless continuation controls; `continue()` selects the mode |
| `cacheBreakpoints` | `anthropic-messages` + `caching: explicit` | Sets `cache_control` breakpoints by message `id` (more than 4 is an error, not a silent truncation) |
| `role: 'system'` with `toolChanges` / `outputConfig` | `anthropic-messages` | Dynamically adds/removes tools and adjusts per-message effort at the end of the conversation |
| `deferredTools` / per-tool `deferLoading` | `openai-chat-completions` / `anthropic-messages` | Requires `capabilities.deferLoading`; never silently ignored |
| text / tool `signature` | `gemini-generate-content` | Replays `thoughtSignature` (required for Gemini 3+ multi-turn tool calls) |
| `toolPairing` | `anthropic-messages` | Per-request override of the tool-pairing policy (`'error'` \| `'drop'`) |
| `system` / `systemSuffix` | All | `system` is the stable prefix; `systemSuffix` is the dynamic tail |
| `headers` | All | Extra per-request HTTP headers (such as a dynamic User-Agent) |
| `rawBody` | All | `RawBodyChatRequest` variant: sends a prebuilt protocol body while reusing the library's auth/retry/timeout/SSE parsing |
