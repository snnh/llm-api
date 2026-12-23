# 内置主流 Preset 与方言矩阵

[简体中文](./presets.md) | [English](./en/presets.md)

本库提供开箱即用的主流厂商配置 [`presets/mainstream-2026-12.config.yaml`](../presets/mainstream-2026-12.config.yaml)（**27 个端点 / 48 个家族 / 51 个模型条目**，2026-12-23 核对），以及国内模型方言精简示例 [`examples/domestic.config.yaml`](../examples/domestic.config.yaml)。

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
  model: 'claude-opus-5-6', // 或 'anthropic/claude-opus-5-6' 显式指定端点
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
| 智谱 GLM | `anthropic-messages` | 5.4 / 5.3：`fixed`（恒开，不可关闭）；5.2 / 5：`thinking: { type }`（可开关） | 服务端自动（不发 `cache_control`） |
| Qwen / Qwen4 | `openai-chat-completions` | 顶层 `enable_thinking` + `reasoning_effort` / `reasoning_content` 回放 | 端点自动 |
| Kimi K3 / K3.2 / K2.x / for-coding | `openai-chat-completions` | K3：`reasoning_effort`（原样）/ 恒开；K2.x：`thinking: { type }`（可开关） | 端点自动；K3 支持 `promptCacheOptions` 5m/1h 缓存写入 |

---

## 主流 Preset 覆盖总览

以下对应 [`presets/mainstream-2026-12.config.yaml`](../presets/mainstream-2026-12.config.yaml)（27 端点 / 48 家族 / 51 模型，2026-12-23 核对）：

| 厂商 | 当前型号 | 上下文 / 输出 | 协议与方言要点 |
|---|---|---|---|
| **DeepSeek** | chat：`v4-pro` / `v4.1-flash`（wire `deepseek-flash`）/ `deepseek-reasoner`；Responses：`deepseek-flash` / `v4-pro-responses`；Anthropic：`*-anthropic` | 1M / 384K | chat：`thinking:{type}` + `reasoning_content`；Responses：`reasoning.effort` + 纯文本 reasoning；Anthropic：`thinking` + `output_config.effort` + 末尾工具变更 |
| **Qwen** | `qwen4-max` / `qwen4-35b-a3b`、`qwen3.8-max` / `qwen3.8-flash` / `qwen3.7`、`qwen3-coder` | 1M / 256K（Qwen4 非思考 128K）；1M / 64K | Qwen4 顶层 `enable_thinking` + `reasoning_effort`（low/high/xhigh）并回放 `reasoning_content`，支持文本/图片/视频输入；Qwen3.8 顶层 `enable_thinking` |
| **智谱 GLM** | `glm-5.4` / `5.3` / `5.2` / `5` | 1M / 128K | Anthropic 协议；5.4 新增图片/视频输入（参数与 5.3 一致）；5.4 / 5.3 思考恒开（不能关闭，`output_config.effort`），5.2 / 5 才允许 `thinking: disabled`；服务端自动缓存 |
| **Kimi** | `kimi-k3.2-flash` / `k3.1-pro` / `k3.1-pro-highspeed` / `k3` / `k2.6` / `k2.7` / `for-coding` | K3 系列 1M / 1M；K2.x 256K / 64K | K3 系列只收 `reasoning_effort`（low/high/max），支持图片/视频输入、`reasoning_content` 回放与 `prompt_cache_options` 5m/1h 缓存写入；K2.x 用 `thinking: { type }` 开关 |
| **MiniMax** | `M4`（Anthropic / OpenAI / Responses）、`M3.1-Flash` / `M3` / `M2` | M4：1M / 256K（Anthropic 默认 128K）；M3.1 / M3：1M / 128K；M2：256K / 64K | M4 三线适配：Anthropic 用 `thinking: adaptive` + `output_config.effort`；OpenAI 用 `reasoning_effort` + `reasoning_content`；Responses 用 `reasoning.effort`；三线均支持视频输入；M3.1 为 `effort_only`，M3 可开关思考，M2 不含 thinkingStyle |
| **百度** | `ernie-5.5-flash-preview` / `ernie-light-dt-1.0` / `4.5-vl` | 1M / 1M（默认 64K）；1M / 128K；256K / 64K | `thinking:{type}` + `reasoning_effort`（5.5：low/medium/high，Light DT：low/high/max）；5.5 与 Light DT 为纯文本，4.5-vl 支持视频输入 |
| **腾讯 / 豆包 / 阶跃** | `hy3` / `hy4`、`doubao-seed-2-1*` / 2.0 LTS、`step-*` | 256K / 64K | family 前缀匹配；豆包只保留现役 Seed 2.1 与 2.0 LTS |
| **OpenAI** | `gpt-6.3-astra`、`6.2-astra` / `6.2-sol`、`6-astra` / `6.1-sol` / `6-luna`；另有 `gpt-5.2` / `5.4` / `5.5` / `5.6` 系列 | 1.05M / 128K（GPT-5 系列保守 400K） | Responses；6.3 支持音频输入、Fast、priority tier、24h persistent reasoning 与 background；6/6.2 支持 Pro 与 Ultrafast；`reasoning.effort` + `prompt_cache_options` + 加密推理回放 + 异步工具 |
| **Anthropic** | `opus` / `sonnet 5.6`、`opus` / `sonnet` / `haiku 5.5`、`fable 5.2`（含现役 4.6–4.8 / Haiku 4.5） | 1M / 128K | adaptive 思考恒开 + `output_config.effort`（默认 medium），显式缓存断点；preset 的 Anthropic 端点发送 `anthropic-version: 2026-10-21`；5.6 拒绝 `thinking: disabled` / budget / sampling 参数 / 强制工具 / prefill |
| **Google** | `gemini-4-argon` / `gemini-3.8-flash`（兼容层）；`*-native`（原生） | 1M / 64K | 兼容层用 `extra: { thinking_level }`；原生线 `effort` → `thinkingLevel`，支持签名回放与音频/视频输入 |
| **xAI** | `grok-4.7` | 500K / 64K | `reasoning_effort` |
| **Mistral** | `mistral-large-4` | 1M / 64K | `max_completion_tokens` |
| **决策模型（System One）** | `decision-model`、`jev-1.16.0` / `1.14.0` / `1.13.0`、`pplx-decider-v1.3` / `flash-v1.3` / `guardian-1-decider`、`microsoft-decision-1.1`、`clef-2` / `clef` / `clef-flash` / `clef-omni` | 268K / 64K / 256K / 32K / 24K–65K；输出预算保守 4K | 统一 `systemone` wire + `llm.decide()`；阿里百炼支持 `image`/`images`/`assets`，Jev 1.16 为 LTSafe 24 个月，Perplexity v1.3 支持 `locate` 与 `web_grounding`，Microsoft / Cloudflare 需替换资源或账号占位地址 |
| **决策模型（OpenAI Decisions）** | `gpt-6-luna-decisions`（wire 模型 `gpt-6-luna`） | 1.05M / 128K | 独立 `openai-decisions` wire（`POST /v1/decisions`）：`noul` → `predicate`、`choice.criteria` → `choices`、`score.criteria` → `levels`；支持 `promptCacheOptions`（30m） |
| **聚合 / 本地** | OpenRouter、Ollama | 按家族 | OpenRouter 推荐显式传 `provider: 'openrouter'`；Ollama 需填非空占位 key |

---

## 厂商关键注意事项

- **数据核对**：上下文/输出为核对日官方值，生产前建议用 `llm.model(id)` 查看生效配置；preset 不含任何价格字段。
- **OpenAI GPT-6.2 / 6.3**：工具调用须走 Responses；不接受 `none` / `minimal` effort；官方建议 effort 非 `none` 时移除 `temperature` / `top_p` / `top_logprobs`（本地仅记入 `unsupportedParams` 不拦截）。推理项会因前缀编辑、`safety_identifier` 变化或跨家族被丢弃，多轮请保持前缀并原样回放输出项；WebSocket mid-turn steering 尚未封装。
- **OpenAI GPT-6.3**：preset 走 Responses，支持 `low` / `medium` / `high` / `xhigh` / `max`、音频输入与 Fast；不支持 `pro` / `ultrafast`。persistent reasoning（24h）通过 `llm.responses.*` 与 `persistentReasoning: '24h'` 使用；视频理解工具仍未建模，需要时用 `rawBody`。
- **MiniMax M4**：裸名 `MiniMax-M4` 默认走官方推荐的 Anthropic Messages（Bearer 鉴权），另提供 `MiniMax-M4-openai` 与 `MiniMax-M4-responses`。Anthropic 线仅接受 `enabled` / `adaptive`；OpenAI/Responses 线为 `effort_only`，用 `effort`（`low`–`max`）调深度。
- **DeepSeek**：Responses API 为无状态，不支持 `configuration_update`，直接通过请求级 `effort`（`none` / `low` / `high` / `max`）调节；Anthropic Messages 线则支持末尾 `role: 'system'` 更新工具与逐消息 effort。`deepseek-flash` 支持图片，`deepseek-v4-pro` 不支持。
- **Kimi K3 系列**：始终思考，只接受 `reasoning_effort`（`low` / `high` / `max`，默认 `max`），不接受 `thinking` 开关；`temperature=1`、`top_p=0.95` 等参数固定，请勿显式传入。`promptCacheOptions: { mode: 'implicit', ttl: '5m' | '1h' }` 映射到 `prompt_cache_options`；用量中的 `cache_write_tokens` 归一化为 `usage.cacheWrite`。`kimi-k3.2-flash` 为官方最新发布型号，API 开放进度以平台为准。
- **智谱 GLM**：5.4（1M / 128K，原生图片/视频）与 5.3 思考恒开，`thinking.type` 仅支持 `enabled`（不能发送 `disabled`）；5.2 / 5 才允许 `thinking: disabled`。5.4 推荐 `output_config.effort: max`；均通过 Anthropic Messages 协议接入。`examples/domestic.config.yaml` 也按 5.4/5.3 与 5.2/5 拆分家族，避免对恒开型号误发关闭思考。
- **Google Gemini**：OpenAI 兼容端点不声明音频输入；需要原生思考签名回放、音频输入或视频画质映射时请使用 `*-native`（`google-native`）。
- **Claude 5.6 系列**：`claude-opus-5-6` 与 `claude-sonnet-5-6` 均为 1M 上下文 / 128K 输出；思考恒为 adaptive、默认 effort `medium`（可设 `low` / `medium` / `high` / `xhigh` / `max`）；不能关闭思考或设置 thinking budget，拒绝 `temperature` / `top_p` / `top_k`、强制工具调用与 assistant prefill；Opus 5.6 还要求 30 天数据保留（符合 ZDR 资格的组织除外，否则官方 API 返回 400）。preset 的 Anthropic provider 使用最新 `anthropic-version: 2026-10-21`；`unsupportedParams` 仅作建议元数据，不拦截请求。
- **决策模型**：与对话模型不同，决策模型不生成文本；所有厂商统一走 `llm.decide({ model, state, questions })`，返回按问题 id 归一化的 `answers`（详见 [协议与多模态](./protocols-and-multimodal.md) 与 [API 参考](./api-reference.md)）。
  - 阿里百炼 `decision-model`：268,288 上下文；System One 协议；支持 `image` / `images` / `assets` 多模态输入。
  - TypeSafe Jev：64K 请求 / 32K 单题上下文；`jev-1.16.0` 为 LTSafe 版本（24 个月支持）；图片与 `box` 为预览能力，需要请求头 `TypeSafe-Danger-Zone-Images: true`。
  - Perplexity Decider：256K 上下文；`pplx-decider-v1.3` 支持 `locate`、`web_grounding` 与 `mode`；`guardian-1-decider` 为网络安全专用变体。
  - Microsoft-Decision-1.1：32,767 上下文；preset 中 `baseUrl` 与 `model` 为占位资源/部署名，需替换为自己的 Foundry 资源与部署；鉴权头为 `api-key`。
  - Cloudflare Clef：`clef-2` / `clef` / `clef-flash` / `clef-omni` 上下文分别为 65,536 / 65,536 / 24,576 / 64,000；preset 的 `baseUrl` 需替换 `YOUR_ACCOUNT_ID`，路径通过 `{model}` 模板展开。
  - OpenAI Decisions：仅 `gpt-6-luna` 可用；preset 以 `gpt-6-luna-decisions` 暴露，走 `/v1/decisions`，与 Responses 的 `gpt-6-luna` 互不冲突。
- **已下线模型清理**：preset 不再匹配 OpenAI `gpt-5` / `o3` / `o4` 旧前缀、Anthropic `claude-` 全通配、豆包 `doubao-` 全通配与 `ernie-5.0`；GPT-5 只保留现役 5.2/5.4/5.5/5.6，Claude 只保留现役 5.x 与 4.6+（含 Haiku 4.5），豆包只保留 Seed 2.1 与 2.0 LTS。
