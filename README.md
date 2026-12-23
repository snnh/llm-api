# @snnh/llm-api

[简体中文](./README.md) | [English](./README.en.md)

[![npm version](https://img.shields.io/npm/v/@snnh/llm-api)](https://www.npmjs.com/package/@snnh/llm-api)
[![node version](https://img.shields.io/node/v/@snnh/llm-api)](https://nodejs.org/)
[![license](https://img.shields.io/npm/l/@snnh/llm-api)](./LICENSE)

**配置驱动的轻量 LLM 客户端：厂商与模型写在配置里，不在代码里。**

定位是替代 LiteLLM / pi-ai 的**调用层**，而不是代理网关。新增模型改配置，新增同协议厂商加一条 `provider`，应用代码零改动。

- **三层配置**：`providers`（端点/协议/凭据）→ `families`（模型家族回退）→ `models`（单模型差异补丁）
- **六类原生 Wire**：OpenAI Chat Completions、Anthropic Messages、OpenAI Responses、Google Gemini `generateContent`，以及决策模型 `systemone` / `openai-decisions`
- **统一接口与多模态**：`chat()` / `chatStream()`（流式工具调用、thinking 回放、图片/音频/视频输入、usage 归一），可配置映射的 `embed()` / `rerank()` / `image()`，以及类型化决策 `decide()`
- **Responses 后台任务**：`llm.responses.create/retrieve/cancel/wait/continue`，支持 GPT-6.3 持续思考（`persistentReasoning: '24h'`）、托管/无状态续跑与 deadline 续期
- **热更新与配置治理**：内置 `schema` / `describe` / `validate` / `apply` / `save` / `onConfigChange` / `discover` / `refresh` / `concurrency`
- **参数克制**：未提供、未声明、非必需的字段一律不发送，绝不替上游臆造默认值

> **明确的非目标（Non-goals）**：不做 HTTP 网关、内置生产 UI、fallback/负载均衡、预算控制与虚拟密钥；**不做价格统计**（无 pricing 字段与成本估算 API）。
> 版本变更记录见 [CHANGELOG.md](./CHANGELOG.md)。

---

## 文档导航

| 文档 | 内容 |
|---|---|
| [配置指南与能力校验](./docs/configuration.md) | 三层配置合并与寻址、鉴权与 `compat`、全局 `defaults`、参数克制原则、`capabilities` 与 `force` |
| [协议特性与多模态](./docs/protocols-and-multimodal.md) | 六类协议专有能力（Responses `reasoningMode` / `serviceTier` / 缓存、Anthropic 动态工具、Gemini 签名回放、System One / OpenAI Decisions）、音频/视频/图片输入、请求字段归属矩阵 |
| [API 参考](./docs/api-reference.md) | 实例化选项、对话与多轮工具调用、Responses 后台任务、决策模型 `decide()`、13 种统一流式事件、结构化错误码与截断、动态配置/发现/并发、`embed`/`rerank`/`image`、Web 参考示例 |
| [内置 Preset 与方言矩阵](./docs/presets.md) | 主流 Preset（27 端点 / 48 家族 / 51 模型）加载方式、国内模型方言矩阵与厂商注意事项 |

### 目录

- [快速开始](#快速开始)
- [决策模型](#决策模型)
- [持续思考与 Responses 后台任务](#持续思考与-responses-后台任务)
- [支持范围](#支持范围)
- [Web 参考示例与本地开发](#web-参考示例与本地开发)

---

## 安装

环境要求：**Node.js >= 24**（纯 ESM）。

```bash
npm install @snnh/llm-api
# 若使用 YAML 配置文件，安装可选 peer dependency：
npm install yaml
```

> - 仅使用 JSON 配置时无需安装 `yaml`；调用 `loadConfig()` / `save()` 读写 `.yaml` / `.yml` 时按需加载。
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

### 2. 对话与流式调用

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
console.log(result.text);

// 流式对话（消费端 break/return 时会自动中止上游请求）
for await (const event of llm.chatStream({
  model: 'deepseek-reasoner',
  messages: [{ role: 'user', content: '讲个笑话' }],
})) {
  if (event.type === 'text_delta') process.stdout.write(event.text);
}
```

### 3. 工具调用与错误处理

```ts
import { isLLMError } from '@snnh/llm-api';

try {
  const first = await llm.chat({
    model: 'deepseek-chat',
    messages: [{ role: 'user', content: '查一下上海天气' }],
    tools: [
      {
        name: 'get_weather',
        description: '查询城市天气',
        parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] },
      },
    ],
  });

  if (first.toolCalls.length > 0) {
    const call = first.toolCalls[0]!;
    const final = await llm.chat({
      model: 'deepseek-chat',
      messages: [
        { role: 'user', content: '查一下上海天气' },
        { role: 'assistant', content: first.text, toolCalls: first.toolCalls },
        { role: 'tool', toolCallId: call.id, name: call.name, content: '{"tempC":21,"weather":"多云"}' },
      ],
    });
    console.log(final.text);
  }
} catch (err) {
  if (isLLMError(err)) {
    // 生产代码按 err.code / err.reason 分类，勿依赖中文文案
    console.error(err.code, err.reason, err.retryAfterMs);
  }
}
```

### 4. 直接使用内置主流 Preset

内置 [`presets/mainstream-2026-12.config.yaml`](./presets/mainstream-2026-12.config.yaml) 开箱即用，包含 **27 个端点、48 个家族、51 个模型条目**（2026-12-23 核对）：

```ts
import { fileURLToPath } from 'node:url';
import { createLLM, loadConfig } from '@snnh/llm-api';

// npm 安装后推荐通过子路径导出定位（不依赖当前工作目录）：
const presetPath = fileURLToPath(
  import.meta.resolve('@snnh/llm-api/presets/mainstream-2026-12.config.yaml'),
);
// 仓库内也可直接写：'presets/mainstream-2026-12.config.yaml'

const llm = createLLM(loadConfig(presetPath));

await llm.chat({
  model: 'claude-opus-5-6',
  messages: [{ role: 'user', content: '你好' }],
});
```

Preset 同时内置各厂商决策模型（阿里 `decision-model`、TypeSafe Jev、Perplexity Decider、Microsoft-Decision-1.1、Cloudflare Clef、OpenAI `gpt-6-luna-decisions`），通过下一节的 `llm.decide()` 调用。

---

## 决策模型

决策模型不生成自由文本：输入 `state` + 命名 `questions`，返回按问题 id 归一化的类型化 `answers`。当前支持两类 wire：

- `systemone`：阿里云百炼 `decision-model`、TypeSafe Jev、Perplexity Decider、Microsoft Foundry Decision、Cloudflare Clef；
- `openai-decisions`：OpenAI `/v1/decisions`（preset 中以 `gpt-6-luna-decisions` 暴露）。

```ts
const decision = await llm.decide({
  model: 'jev-1.16.0',
  state: { ticket: '订单支付后超过 24 小时仍未到账' },
  questions: {
    department: {
      type: 'choice',
      instructions: '应该由哪个团队处理？',
      criteria: { billing: '支付、退款与账单', technical: '产品故障与集成' },
    },
    escalate: { type: 'noul', instructions: '是否需要立即通知值班人员？' },
  },
});
console.log(decision.answers.department);
```

- 响应会归一化 `noul` / `choice` / `score` / `locate` / `box` / `refusal` 答案，并保留 `requestId` / `latencyMs` / 搜索证据。
- System One 支持 `image` / `images` / `assets` 多模态输入；Perplexity 支持 `mode: 'web_grounding'` 与 `maxStaleness`；OpenAI Decisions 支持 `promptCacheOptions` / `promptCacheKey` / `safetyIdentifier`。
- 决策模型只走 `llm.decide()`，与 `chat()` / `chatStream()` 互相误用都会明确报 `UNSUPPORTED_FEATURE`。完整参数见 [API 参考](./docs/api-reference.md)。

---

## 持续思考与 Responses 后台任务

GPT-6.3 Astra 的 persistent reasoning 是 Responses 的后台长任务，不应通过 `chat()` 同步等待。使用独立的 `llm.responses` 生命周期：

```ts
const job = await llm.responses.create({
  model: 'gpt-6.3-astra',
  messages: [{ role: 'user', content: '完成并验证这次数据库迁移。' }],
  persistentReasoning: '24h', // 自动 background=true、clock 工具，且禁止同时设置 effort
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

// 托管续跑：发送上一轮 output 后新增的 tool result / user 消息
const next = await llm.responses.continue(done, {
  messages: [{ role: 'user', content: '继续，但不要锁表。' }],
});
```

- `create()` 总是发送 `background: true`；`retrieve()` / `cancel()` / `wait()` 使用 response id。
- `persistentReasoning: '24h'` 只适用于 `openai-responses`，需要模型声明 `capabilities.persistentReasoning` 与 `background`。
- `store: false` 时使用无状态续跑：库会回放 `history + output + 新输入`，保留 timing item、encrypted reasoning、`phase` 与工具项，并发送 `include: ['reasoning.encrypted_content']`。跨进程仅用 `retrieve()` 恢复时没有原始输入历史，需自行保留或改用 stored 模式。
- `continue({ renewDeadline: true })` 会在新工具结果之后追加 `configuration_update`，续期 24 小时。
- `wait()` 只是显式轮询，不会在 `chat()` 内自动阻塞；任务排队时间也计入 deadline。持续思考可能显著增加 token 和费用。
- 第一版不支持 Responses WebSocket 的 `response.steer` 中途干预；`llm.chat()` / `chatStream()` 遇到后台字段会提示改用 `llm.responses.*`。

---

## 支持范围

| 能力 / 接口 | 状态 | 核心特性 |
|---|---|---|
| `openai-chat-completions` | ✅ | 流式/非流式、tools、usage（含 `cacheRead` / `cacheWrite`）、thinking、`reasoning_content`、`includeUsage`、`promptCacheOptions`（Kimi TTL 缓存写入）、音频/视频输入、`service_tier`、`deferLoading` |
| `anthropic-messages` | ✅ | 流式/非流式、tools、thinking 签名与多块 `redacted_thinking` 回放、末尾 system/tool/effort 更新、explicit/auto 缓存、视频输入（MiniMax）、`deferLoading` |
| `openai-responses` | ✅ | 非流式 + SSE、`function_call`、异步工具、`configurationUpdates`、`promptCacheOptions` / `promptCacheKey` / 显式断点、加密与纯文本推理回放、Pro mode、`service_tier`、音频/视频输入、`serverWebSearch`、后台任务与持续思考 |
| `gemini-generate-content` | ✅ | 原生流式/非流式、`contents/parts`、`systemInstruction`、function calling、`thinkingConfig`、usage、thought signature 回放、音频/视频输入、`discover()` |
| 决策模型（`systemone` / `openai-decisions`） | ✅ | `llm.decide()`：`state` + 命名 `questions` → 类型化 `answers`（`noul` / `choice` / `score` / `locate` / `box` / `refusal`），支持图片/资产、Perplexity `web_grounding` 与 OpenAI 缓存选项 |
| 音频输入 | ✅ | Responses `input_audio`（fileId / audio_url / PCM）、Chat `input_audio`（wav/mp3 内联）、Gemini `inlineData` / `fileData`；Anthropic 明确拒绝 |
| 视频与图片输入 | ✅ | 视频：Chat `video_url`、Responses `input_video`、Anthropic `video`、Gemini `inlineData`/`fileData`（仅 user 消息）；图片支持 base64 / `data:` URL |
| `embed` / `rerank` / `image` | ✅ | 端点 `path` / `readPath` 可配；embedding 自动按 `index` 排序并校验完整性 |
| 配置治理与服务发现 | ✅ | `schema` / `describe` / `validate` / `apply` / `save` / `onConfigChange`、`discover()` / `refresh()`、按 provider `maxConcurrent` 排队统计 |

---

## Web 参考示例与本地开发

仓库自带零构建的本地 Web 参考示例（[`examples/web/server.mjs`](./examples/web/server.mjs)），支持配置编辑与脱敏写回、模型发现管理与流式对话调试（安全与事务说明见 [API 参考](./docs/api-reference.md#web-参考控制台)）。**它只是本地样例，不是生产控制台**：没有用户鉴权、只监听 `127.0.0.1`，请勿暴露到公网或不可信网络。

```bash
pnpm install
pnpm build                              # 编译 tsc -> dist（含 source map 与 declaration map）
pnpm typecheck                          # 仅类型检查
pnpm test                               # 运行 292 个本地 mock 契约测试（node:test）
node --test tests/dialects.test.mjs     # 仅运行国内模型方言矩阵测试

# 启动本地 Web 参考示例（默认 http://127.0.0.1:8788；仅样例，勿暴露公网）
pnpm web

# 运行基础流式示例
export DEEPSEEK_API_KEY=...
pnpm example

# 发布后校验 npm registry 版本与标签
pnpm verify:registry
```
