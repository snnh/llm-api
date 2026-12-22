# Built-in mainstream presets & dialect matrix

The library ships an out-of-the-box mainstream-vendor configuration: [`presets/mainstream-2026-12.config.yaml`](../../presets/mainstream-2026-12.config.yaml) (**21 endpoints / 42 families / 36 model entries**, verified on 2026-12-18), plus a compact Chinese-vendor dialect example: [`examples/domestic.config.yaml`](../../examples/domestic.config.yaml).

- Back to home: [README.en.md](../../README.en.md)
- Related guides: [Configuration](./configuration.md) · [Protocols & multimodality](./protocols-and-multimodal.md) · [API reference](./api-reference.md)

---

## Contents

- [Loading the built-in preset](#loading-the-built-in-preset)
- [Chinese-vendor dialect matrix](#chinese-vendor-dialect-matrix)
- [Mainstream preset coverage](#mainstream-preset-coverage)
- [Vendor notes](#vendor-notes)

---

## Loading the built-in preset

The package exports preset files through `exports["./presets/*"]` (reading/writing YAML requires the optional `yaml` dependency):

```ts
import { fileURLToPath } from 'node:url';
import { createLLM, loadConfig } from '@snnh/llm-api';

// After npm install (recommended; independent of the current working directory):
const presetPath = fileURLToPath(
  import.meta.resolve('@snnh/llm-api/presets/mainstream-2026-12.config.yaml'),
);

// Or use a relative path inside the repository:
// const presetPath = 'presets/mainstream-2026-12.config.yaml';

const config = loadConfig(presetPath);
const llm = createLLM(config);

const result = await llm.chat({
  model: 'claude-opus-5-5', // or 'anthropic/claude-opus-5-5' to pin the endpoint
  messages: [{ role: 'user', content: 'Hello' }],
});
```

> Set environment variables only for the vendors you actually call (such as `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `DEEPSEEK_API_KEY`, `GEMINI_API_KEY`). Unused endpoints do not validate credentials at startup.

---

## Chinese-vendor dialect matrix

The same application code adapts to mainstream Chinese model protocol dialects through configuration alone (see [`examples/domestic.config.yaml`](../../examples/domestic.config.yaml); request bodies are asserted verbatim by [`tests/dialects.test.mjs`](../../tests/dialects.test.mjs)):

| Family | Protocol | Thinking parameter style | Cache policy |
|---|---|---|---|
| DeepSeek | `openai-chat-completions` | `thinking: { type }` + `reasoning_content` | Endpoint automatic |
| Zhipu GLM | `anthropic-messages` | `thinking: { type }` | Server automatic (no `cache_control`) |
| Qwen / Qwen4 | `openai-chat-completions` | Top-level `enable_thinking` + `reasoning_effort` / `reasoning_content` replay | Endpoint automatic |
| Kimi K3 / K3.2 / for-coding | `openai-chat-completions` | `reasoning_effort` (verbatim) / always on | Endpoint automatic; K3 supports `promptCacheOptions` 5m/1h cache writes |

---

## Mainstream preset coverage

This corresponds to [`presets/mainstream-2026-12.config.yaml`](../../presets/mainstream-2026-12.config.yaml) (21 endpoints / 42 families / 36 models, verified on 2026-12-18):

| Vendor | Current models | Context / output | Protocol and dialect notes |
|---|---|---|---|
| **DeepSeek** | chat: `v4-pro` / `v4.1-flash` (wire `deepseek-flash`); Responses: `deepseek-flash` / `v4-pro-responses`; Anthropic: `*-anthropic` | 1M / 384K | chat: `thinking:{type}` + `reasoning_content`; Responses: `reasoning.effort` + plain-text reasoning; Anthropic: `thinking` + `output_config.effort` + trailing tool changes |
| **Qwen** | `qwen4-max` / `qwen4-35b-a3b`, `qwen3.8-max` / `qwen3.8-flash` / `qwen3.7` | 1M / 256K (Qwen4 non-thinking 128K); 1M / 64K | Qwen4 uses top-level `enable_thinking` + `reasoning_effort` (low/high/xhigh) and replays `reasoning_content`, with text/image/video input; Qwen3.8 uses top-level `enable_thinking` |
| **Zhipu GLM** | `glm-5.4` / `5.3` / `5.2` / `5` | 1M / 128K | Anthropic protocol; 5.4 adds image/video input (parameters match 5.3); from 5.3 thinking is always on (`output_config.effort`); server-side automatic cache |
| **Kimi** | `kimi-k3.2-flash` / `k3.1-pro` / `k3.1-pro-highspeed` / `k3` / `k2.6` / `k2.7` / `for-coding` | K3 series 1M / 1M; K2.x 256K / 64K | K3 series accepts only `reasoning_effort` (low/high/max), supports image/video input, `reasoning_content` replay, and `prompt_cache_options` 5m/1h cache writes |
| **MiniMax** | `M4` (Anthropic / OpenAI / Responses), `M3.1-Flash` / `M3` / `M2` | 1M / 256K (M4 Anthropic defaults to 128K) | M4 three-wire support: Anthropic uses `thinking: adaptive` + `output_config.effort`; OpenAI uses `reasoning_effort` + `reasoning_content`; Responses uses `reasoning.effort`; all three support video input |
| **Baidu** | `ernie-5.5-flash-preview` / `ernie-light-dt-1.0` / `4.5-vl` | 1M / 1M (64K default); 1M / 128K; 256K / 64K | `thinking:{type}` + `reasoning_effort` (5.5: low/medium/high; Light DT: low/high/max); 5.5 and Light DT are text-only; 4.5-vl supports video input |
| **Tencent / Doubao / StepFun** | `hy3` / `hy4`, `doubao-seed-2-1*` / 2.0 LTS, `step-*` | 256K / 64K | Family prefix matching; Doubao keeps only current Seed 2.1 and 2.0 LTS |
| **OpenAI** | `gpt-6.3-astra`, `6.2-astra` / `6.2-sol`, `6-astra` / `6.1-sol` / `6-luna` | 1.05M / 128K | Responses; 6.3 supports audio input, Fast, 24h persistent reasoning, and background; 6/6.2 support Pro and Ultrafast; `reasoning.effort` + `prompt_cache_options` + encrypted reasoning replay + async tools |
| **Anthropic** | `opus` / `sonnet` / `haiku 5.5`, `fable 5.2` (plus current 4.6–4.8 / Haiku 4.5) | 1M / 128K | Adaptive thinking + `output_config.effort`, explicit cache breakpoints; 4.5 and earlier no longer match |
| **Google** | `gemini-4-argon` / `gemini-3.8-flash` (compatibility layer); `*-native` (native) | 1M / 64K | Compatibility layer uses `extra: { thinking_level }`; native wire maps `effort` → `thinkingLevel` and supports signature replay plus audio/video input |
| **xAI** | `grok-4.7` | 500K / 64K | `reasoning_effort` |
| **Mistral** | `mistral-large-4` | 1M / 64K | `max_completion_tokens` |
| **Aggregators / local** | OpenRouter, Ollama | Per family | OpenRouter should be pinned with `provider: 'openrouter'`; Ollama needs a non-empty placeholder key |

---

## Vendor notes

- **Data checks**: context/output values are official values at the verification date; use `llm.model(id)` to inspect effective configuration before production. The preset contains no pricing fields.
- **OpenAI GPT-6.2 / 6.3**: tool calls must use Responses; `none` / `minimal` effort is not accepted; OpenAI recommends removing `temperature` / `top_p` / `top_logprobs` when effort is not `none` (recorded only in `unsupportedParams` locally, not blocked). Reasoning items are dropped when the prefix is edited, `safety_identifier` changes, or a different family is used; keep the prefix stable across turns and replay output items verbatim. WebSocket mid-turn steering is not wrapped yet.
- **OpenAI GPT-6.3**: the preset uses Responses and supports `low` / `medium` / `high` / `xhigh` / `max`, audio input, and Fast; it does not support `pro` / `ultrafast`. Persistent reasoning (24h) is available through `llm.responses.*` with `persistentReasoning: '24h'`; video-understanding tools are still unmodeled, so use `rawBody` when needed.
- **MiniMax M4**: the bare name `MiniMax-M4` defaults to the officially recommended Anthropic Messages wire (Bearer auth); `MiniMax-M4-openai` and `MiniMax-M4-responses` are also provided. The Anthropic wire accepts only `enabled` / `adaptive`; the OpenAI/Responses wires are `effort_only` and adjust depth with `effort` (`low`–`max`).
- **DeepSeek**: the Responses API is stateless and does not support `configuration_update`; use request-level `effort` (`none` / `low` / `high` / `max`) instead. The Anthropic Messages wire supports trailing `role: 'system'` tool updates and per-message effort. `deepseek-flash` supports images; `deepseek-v4-pro` does not.
- **Kimi K3 series**: always thinking and accepts only `reasoning_effort` (`low` / `high` / `max`, default `max`); it rejects the `thinking` switch. `temperature=1`, `top_p=0.95`, and similar parameters are fixed, so omit them. `promptCacheOptions: { mode: 'implicit', ttl: '5m' | '1h' }` maps to `prompt_cache_options`; `cache_write_tokens` in usage is normalized to `usage.cacheWrite`. `kimi-k3.2-flash` is the latest announced model; API availability follows the platform schedule.
- **Zhipu GLM-5.4**: 1M context / 128K output with native image and video input; `thinking.type` supports only `enabled`, and `reasoning_effort: max` is recommended; use it through Anthropic Messages.
- **Google Gemini**: the OpenAI-compatible endpoint does not declare audio input; use `*-native` (`google-native`) when you need native thought-signature replay, audio input, or video-quality mapping.
- **Retired-model cleanup**: the preset no longer matches old OpenAI `gpt-5` / `o3` / `o4` prefixes, the Anthropic `claude-` catch-all, the Doubao `doubao-` catch-all, or `ernie-5.0`; GPT-5 keeps only current 5.2/5.4/5.5/5.6, Claude keeps only current 5.x and 4.6+, and Doubao keeps only Seed 2.1 and 2.0 LTS.
