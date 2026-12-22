# 内置主流 Preset 与方言矩阵

[简体中文](./presets.md) | [English](./en/presets.md)

本库提供开箱即用的主流厂商配置 [`presets/mainstream-2026-12.config.yaml`](../presets/mainstream-2026-12.config.yaml)（**21 个端点 / 42 个家族 / 36 个模型条目**，2026-12-18 核对），以及国内模型方言精简示例 [`examples/domestic.config.yaml`](../examples/domestic.config.yaml)。

- 返回首页：[README.md](../README.md)
- 相关文档：[配置指南](./configuration.md) · [协议与多模态](./protocols-and-multimodal.md) · [API 参考](./api-reference.md)

---

## 目录

- [加载内置 Preset](#加载内置-preset)
- [国内模型方言矩阵](#国内模型方言矩阵)
- [主流 Preset 覆盖总览](#主流-preset-覆盖总览)
- [厂商关键注意事项](#厂商关键注意事项)

---

## 加载内置 Preset

包内通过 `exports["./presets/*"]` 导出了 preset 文件（读写 YAML 需安装可选依赖 `yaml`）：

```ts
import { fileURLToPath } from 'node:url';
import { createLLM, loadConfig } from '@snnh/llm-api';

// npm 安装后（推荐，不依赖当前工作目录）：
const presetPath = fileURLToPath(
  import.meta.resolve('@snnh/llm-api/presets/mainstream-2026-12.config.yaml'),
);

// 或在仓库内直接使用相对路径：
// const presetPath = 'presets/mainstream-2026-12.config.yaml';

const config = loadConfig(presetPath);
const llm = createLLM(config);

const result = await llm.chat({
  model: 'claude-opus-5-5', // 或 'anthropic/claude-opus-5-5' 显式指定端点
  messages: [{ role: 'user', content: '你好' }],
});
```

> 只需为你实际调用的厂商配置对应环境变量（如 `OPENAI_API_KEY`、`ANTHROPIC_API_KEY`、`DEEPSEEK_API_KEY`、`GEMINI_API_KEY` 等），未用到的端点不会在启动时校验凭据。

---

## 国内模型方言矩阵

同一套业务代码零改动，仅通过配置即可适配主流国产模型协议方言（示例见 [`examples/domestic.config.yaml`](../examples/domestic.config.yaml)，由 [`tests/dialects.test.mjs`](../tests/dialects.test.mjs) 逐字断言请求体）：

| 家族 | 协议 | 思考参数写法 | 缓存策略 |
|---|---|---|---|
| DeepSeek | `openai-chat-completions` | `thinking: { type }` + `reasoning_content` | 端点自动 |
| 智谱 GLM | `anthropic-messages` | `thinking: { type }` | 服务端自动（不发 `cache_control`） |
| Qwen / Qwen4 | `openai-chat-completions` | 顶层 `enable_thinking` + `reasoning_effort` / `reasoning_content` 回放 | 端点自动 |
| Kimi K3 / K3.2 / for-coding | `openai-chat-completions` | `reasoning_effort`（原样）/ 恒开 | 端点自动；K3 支持 `promptCacheOptions` 5m/1h 缓存写入 |

---

## 主流 Preset 覆盖总览

以下对应 [`presets/mainstream-2026-12.config.yaml`](../presets/mainstream-2026-12.config.yaml)（21 端点 / 42 家族 / 36 模型，2026-12-18 核对）：

| 厂商 | 当前型号 | 上下文 / 输出 | 协议与方言要点 |
|---|---|---|---|
| **DeepSeek** | chat：`v4-pro` / `v4.1-flash`（wire `deepseek-flash`）；Responses：`deepseek-flash` / `v4-pro-responses`；Anthropic：`*-anthropic` | 1M / 384K | chat：`thinking:{type}` + `reasoning_content`；Responses：`reasoning.effort` + 纯文本 reasoning；Anthropic：`thinking` + `output_config.effort` + 末尾工具变更 |
| **Qwen** | `qwen4-max` / `qwen4-35b-a3b`、`qwen3.8-max` / `qwen3.8-flash` / `qwen3.7` | 1M / 256K（Qwen4 非思考 128K）；1M / 64K | Qwen4 顶层 `enable_thinking` + `reasoning_effort`（low/high/xhigh）并回放 `reasoning_content`，支持文本/图片/视频输入；Qwen3.8 顶层 `enable_thinking` |
| **智谱 GLM** | `glm-5.4` / `5.3` / `5.2` / `5` | 1M / 128K | Anthropic 协议；5.4 新增图片/视频输入（参数与 5.3 一致）；5.3 起思考恒开（`output_config.effort`），服务端自动缓存 |
| **Kimi** | `kimi-k3.2-flash` / `k3.1-pro` / `k3.1-pro-highspeed` / `k3` / `k2.6` / `k2.7` / `for-coding` | K3 系列 1M / 1M；K2.x 256K / 64K | K3 系列只收 `reasoning_effort`（low/high/max），支持图片/视频输入、`reasoning_content` 回放与 `prompt_cache_options` 5m/1h 缓存写入 |
| **MiniMax** | `M4`（Anthropic / OpenAI / Responses）、`M3.1-Flash` / `M3` / `M2` | 1M / 256K（M4 Anthropic 默认 128K） | M4 三线适配：Anthropic 用 `thinking: adaptive` + `output_config.effort`；OpenAI 用 `reasoning_effort` + `reasoning_content`；Responses 用 `reasoning.effort`；三线均支持视频输入 |
| **百度** | `ernie-5.5-flash-preview` / `ernie-light-dt-1.0` / `4.5-vl` | 1M / 1M（默认 64K）；1M / 128K；256K / 64K | `thinking:{type}` + `reasoning_effort`（5.5：low/medium/high，Light DT：low/high/max）；5.5 与 Light DT 为纯文本，4.5-vl 支持视频输入 |
| **腾讯 / 豆包 / 阶跃** | `hy3` / `hy4`、`doubao-seed-2-1*` / 2.0 LTS、`step-*` | 256K / 64K | family 前缀匹配；豆包只保留现役 Seed 2.1 与 2.0 LTS |
| **OpenAI** | `gpt-6.3-astra`、`6.2-astra` / `6.2-sol`、`6-astra` / `6.1-sol` / `6-luna` | 1.05M / 128K | Responses；6.3 支持音频输入、Fast、24h persistent reasoning 与 background；6/6.2 支持 Pro 与 Ultrafast；`reasoning.effort` + `prompt_cache_options` + 加密推理回放 + 异步工具 |
| **Anthropic** | `opus` / `sonnet` / `haiku 5.5`、`fable 5.2`（含现役 4.6–4.8 / Haiku 4.5） | 1M / 128K | adaptive 思考 + `output_config.effort`，显式缓存断点；4.5 及更早不再匹配 |
| **Google** | `gemini-4-argon` / `gemini-3.8-flash`（兼容层）；`*-native`（原生） | 1M / 64K | 兼容层用 `extra: { thinking_level }`；原生线 `effort` → `thinkingLevel`，支持签名回放与音频/视频输入 |
| **xAI** | `grok-4.7` | 500K / 64K | `reasoning_effort` |
| **Mistral** | `mistral-large-4` | 1M / 64K | `max_completion_tokens` |
| **聚合 / 本地** | OpenRouter、Ollama | 按家族 | OpenRouter 推荐显式传 `provider: 'openrouter'`；Ollama 需填非空占位 key |

---

## 厂商关键注意事项

- **数据核对**：上下文/输出为核对日官方值，生产前建议用 `llm.model(id)` 查看生效配置；preset 不含任何价格字段。
- **OpenAI GPT-6.2 / 6.3**：工具调用须走 Responses；不接受 `none` / `minimal` effort；官方建议 effort 非 `none` 时移除 `temperature` / `top_p` / `top_logprobs`（本地仅记入 `unsupportedParams` 不拦截）。推理项会因前缀编辑、`safety_identifier` 变化或跨家族被丢弃，多轮请保持前缀并原样回放输出项；WebSocket mid-turn steering 尚未封装。
- **OpenAI GPT-6.3**：preset 走 Responses，支持 `low` / `medium` / `high` / `xhigh` / `max`、音频输入与 Fast；不支持 `pro` / `ultrafast`。persistent reasoning（24h）通过 `llm.responses.*` 与 `persistentReasoning: '24h'` 使用；视频理解工具仍未建模，需要时用 `rawBody`。
- **MiniMax M4**：裸名 `MiniMax-M4` 默认走官方推荐的 Anthropic Messages（Bearer 鉴权），另提供 `MiniMax-M4-openai` 与 `MiniMax-M4-responses`。Anthropic 线仅接受 `enabled` / `adaptive`；OpenAI/Responses 线为 `effort_only`，用 `effort`（`low`–`max`）调深度。
- **DeepSeek**：Responses API 为无状态，不支持 `configuration_update`，直接通过请求级 `effort`（`none` / `low` / `high` / `max`）调节；Anthropic Messages 线则支持末尾 `role: 'system'` 更新工具与逐消息 effort。`deepseek-flash` 支持图片，`deepseek-v4-pro` 不支持。
- **Kimi K3 系列**：始终思考，只接受 `reasoning_effort`（`low` / `high` / `max`，默认 `max`），不接受 `thinking` 开关；`temperature=1`、`top_p=0.95` 等参数固定，请勿显式传入。`promptCacheOptions: { mode: 'implicit', ttl: '5m' | '1h' }` 映射到 `prompt_cache_options`；用量中的 `cache_write_tokens` 归一化为 `usage.cacheWrite`。`kimi-k3.2-flash` 为官方最新发布型号，API 开放进度以平台为准。
- **智谱 GLM-5.4**：1M 上下文 / 128K 输出，原生支持图片与视频输入；`thinking.type` 仅支持 `enabled`，推荐 `reasoning_effort: max`；通过 Anthropic Messages 协议接入。
- **Google Gemini**：OpenAI 兼容端点不声明音频输入；需要原生思考签名回放、音频输入或视频画质映射时请使用 `*-native`（`google-native`）。
- **已下线模型清理**：preset 不再匹配 OpenAI `gpt-5` / `o3` / `o4` 旧前缀、Anthropic `claude-` 全通配、豆包 `doubao-` 全通配与 `ernie-5.0`；GPT-5 只保留现役 5.2/5.4/5.5/5.6，Claude 只保留现役 5.x 与 4.6+，豆包只保留 Seed 2.1 与 2.0 LTS。
