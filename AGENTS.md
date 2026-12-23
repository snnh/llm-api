# AGENTS.md

本文件面向首次进入本仓库的 AI coding agent。内容以仓库当前实现为准。

## 项目概览

`@snnh/llm-api` 是一个配置驱动的轻量 TypeScript LLM 客户端库，定位是 LiteLLM / pi-ai 的调用层，而不是代理网关。厂商、端点、模型家族和单模型差异都写在配置里；新增模型优先通过 `presets/` 或用户配置完成，不改适配器代码。

核心架构：

```text
JSON/YAML 配置
  -> ConfigState / EffectiveModel（解析优先级 model > family > provider）
  -> validateRequest（能力/位置/wire 结构校验）
  -> adapterFor / llm.decide()（四类对话 wire + 两类决策 wire）
  -> transport（fetch、超时、取消、有限重试、SSE）
  -> ChatResult / ResponsesResponse / DecisionResult / 统一事件流
```

六类 wire：

- `openai-chat-completions`
- `anthropic-messages`
- `openai-responses`
- `gemini-generate-content`
- `systemone`（决策模型；`llm.decide()`）
- `openai-decisions`（决策模型；`llm.decide()`）

公开入口是 `createLLM()`，同时导出配置加载/校验/保存、`ConfigState`、错误类型和公共类型。

## 构建与测试

前置条件：

- Node.js >= 24（`package.json` 的 `engines`，仓库当前使用 Node 24）
- pnpm（仓库使用 `pnpm-lock.yaml`）

命令：

```sh
pnpm install
pnpm build       # tsc -p tsconfig.build.json -> dist/
pnpm typecheck   # tsc --noEmit
pnpm test        # 先 build，再 node --test tests/*.test.mjs（当前 292 个测试）
node --test tests/dialects.test.mjs   # 单个测试文件；需已有最新 dist
pnpm example     # examples/basic.mjs
pnpm web         # examples/web/server.mjs，默认 http://127.0.0.1:8788
pnpm verify:registry # 发布后核对 npm version / latest / deprecated
```

说明：

- 有基础 CI（`typecheck` / `test` / `build` + `git diff --exit-code -- dist` / `npm pack --dry-run`）；没有 lint、formatter 脚本，提交前至少运行 `pnpm typecheck` 和 `pnpm test`，并确认 `dist/` 与源码同步。
- 测试和示例都导入 `dist/index.js`，不是直接导入 `src/`。只跑 `node --test` 前先确认 `dist/` 已由最新源码构建。
- Node 24 专属（`node:fs`、`fetch`），不做浏览器/同构构建。

## 代码组织

| 路径 | 职责 |
|---|---|
| `src/index.ts` | `createLLM()`、请求校验、adapter 分发、模型解析/发现、并发队列、配置生命周期、`llm.responses` 后台生命周期 |
| `src/config.ts` | zod 配置 schema、三层合并、诊断、JSON Schema、`loadConfig` / `saveConfigFile` |
| `src/types.ts` | 公共类型：配置、消息、内容块、事件、结果、能力、错误相关类型 |
| `src/openai-chat.ts` | OpenAI Chat Completions 适配器 |
| `src/anthropic.ts` | Anthropic Messages 适配器（含尾部 system 更新、thinking 回放） |
| `src/responses.ts` | OpenAI Responses 适配器（含 reasoning、配置更新、缓存、异步工具、后台响应解析/续跑构造） |
| `src/gemini.ts` | Gemini 原生 `generateContent` / `streamGenerateContent` 适配器 |
| `src/decision.ts` | 决策模型（System One / OpenAI Decisions）请求校验、字段映射与响应归一化 |
| `src/adapter.ts` | 适配器公共 helper（URL 拼接、多模态归一化、usage/stopReason 映射、非 SSE JSON 读取） |
| `src/params.ts` | 认证 header、body 合并、采样参数、thinking / `reasoningMode` / `serviceTier` 字段映射 |
| `src/transport.ts` | `fetch`、超时/取消/重试、HTTP 错误分类、SSE 读取 |
| `src/paths.ts` | 配置路径选择辅助 |
| `src/errors.ts` | `LLMError`、错误码与类型守卫 |
| `presets/` | 内置主流配置（当前 `mainstream-2026-12.config.yaml`，27 端点 / 48 家族 / 51 模型） |
| `examples/` | 基础示例与网页参考实现；`examples/web` 只是本地样例，不是生产控制台（无鉴权、仅监听回环地址，勿暴露公网），也不是库本体 |
| `tests/` | `node:test` 契约测试；`tests/helpers/mock.mjs` 提供本地 mock HTTP 上游；`tests/type-contracts.ts` 参与 `tsc` 编译期契约检查 |
| `dist/` | `tsc` 构建产物，仓库跟踪并随源码提交 |
| `README.md` / `README.en.md` / `docs/` / `docs/en/` / `CHANGELOG.md` | 中英文首页入口、对应语言的分册技术文档（配置/协议与多模态/API/Preset）、版本记录；`PLAN.md` 为本地设计记录，不提交 |

## 核心原则

- **轻量、简洁**：优先用配置和现有调用层解决；不引入不必要的抽象、依赖、特判或兼容层。
- **最简请求**：上游必填字段必须发送；在保证上游接受的前提下，只发当前请求真正需要的字段，未提供、未声明、非必需的一律省略。
- **用户设定优先**：请求显式值 > model > family > provider > 全局 defaults；用户显式给出的值不被库的内置默认值或自动推断覆盖。上游硬性结构冲突时让上游错误原样暴露，库不静默改写用户值。
- **家族配置与 presets 是推荐**：`defaults` / `maxOutput` 是推荐 fallback，不是用户意图的替代；请求值优先。声明模型可以完全自描述，不强制绑定 family；没有 family 时只使用 provider/model 自身配置并给 warning。`capabilities` 用于声明上游可接受范围，不能用来静默覆盖请求值；请求超出声明时明确报错。
- **按条件发送**：请求里显式给出的可映射字段按用户值发送；普通可选字段不自动下发。`families/models[].defaults` 默认只作为模型视图；只有 `defaults.apply: true` 时才作为请求 fallback，且请求值优先。上游必填（Anthropic `max_tokens`）或用户显式启用的能力（`tools`、`thinkingStyle`、`caching: explicit`、`includeUsage`）需要相关字段时才发送；`maxOutput` 不作为普通可选字段的自动补全。
- **不支持的能力可以声明**：当前 wire 暂时无法映射的 capability 仍可写进配置；声明本身不把模型/路由标成 error。默认只有请求实际使用到该能力时才抛 `UNSUPPORTED_FEATURE`（“暂不支持该功能”）；`strictCapabilities: true` 可恢复配置期提前报错。
- **结构化错误**：429 区分 `RATE_LIMITED` 与 `QUOTA_EXHAUSTED`，工具参数 JSON 错误使用 `INVALID_TOOL_ARGUMENTS`；`LLMError.reason` 提供机器可读原因，不要靠中文文案分类。
- **流截断可判定**：`done.truncated` / `ChatResult.truncated` 标记缺少终端事件；`compat.terminalEvent: 'optional'` 允许不把这类流判成 `error`。

## 约定与边界

### 配置驱动

- 新增模型/端点优先改配置（`providers` / `families` / `models`）和 preset，不在源码里按模型 ID 写特判。
- 能力声明是承诺：`capabilities`（`modalities`、`tools`、`thinking`、`deferLoading` 等）未声明时不要暗自发送对应字段。
- 当前 wire 暂不支持的能力组合允许声明；不要把它们升级成配置错误。只有请求实际用到时才返回 `UNSUPPORTED_FEATURE`（“暂不支持该功能”）。
- 请求参数默认只来自调用方显式传参；`families/models[].defaults` 默认不作为普通可选字段的自动补全，只有 `defaults.apply: true` 时才参与 fallback。上游必填（Anthropic `max_tokens`：请求 → apply 时的 defaults.maxTokens → maxOutput）或用户显式启用的相关能力（如 `tools`、`thinkingStyle`、`caching: explicit`、`includeUsage`）需要相关字段时才发送。请求里显式给出的值优先，配置 defaults 不得覆盖。
- 声明模型不需要 family；family 只用于继承。完全自描述的模型没有 family 时给 warning，不能把它判成 error。
- 工具配对可用请求级 `toolPairing: 'error' | 'drop'` 覆盖配置，兼容中断回合后的宽松清理。
- 普通 `ChatRequest` 必须带 `messages`；`rawBody` 走独立 `RawBodyChatRequest` 变体。
- provider/family/model 的 `id`，以及 `models[].aliases`，允许汉字、字母、数字、点、下划线、短横线、冒号和斜杠；不要用空白、emoji 或超过 64 的值。
- `force: true` 只跳过运行时能力声明校验；配置 schema、wire 结构校验和其它配置期诊断仍然有效。
- “不瞎传”：`undefined` / `null` / 空数组 / 空对象不写入请求；未提供、未声明、非必需的字段不发送。
- `effort`、`unsupportedParams` 等是提示/透传语义，库不自行做厂商档位映射。

### 协议与多模态

- 各 wire 的结构差异应留在对应 adapter；共享逻辑放 `params.ts` / `transport.ts` / `adapter.ts`。
- 决策模型（`systemone` / `openai-decisions`）只走 `llm.decide()`，不参与 `chat()` / `chatStream()`；两者互相误用都明确报 `UNSUPPORTED_FEATURE`。`systemone` 的 `provider.path` 支持 `{model}` 模板展开（Cloudflare Clef）。
- 视频块当前只允许出现在 `user` 消息；`system` / `assistant` / `tool` 中的视频会被结构性拒绝。
- 音频块同样只允许出现在 `user` 消息；Responses 支持 `fileId` / `audio_url` / PCM（`audio/pcm` 必须带 `sampleRate`），Chat Completions 只支持内联 wav/mp3，Gemini native 支持 `inlineData` / `fileData`，Anthropic Messages 明确拒绝。
- `serviceTier` / `reasoningMode` 是 adapter-owned 字段；`extraBody` / `extra` / 顶层未知字段不能注入或覆盖 `service_tier` / `reasoning`，需要完全自定义时使用 `rawBody`。
- Anthropic Messages 的 `modalities: ['audio']` 是 deferred-capability 规则的例外：配置期直接报错，因为该 wire 没有 audio block。
- 视频 `fps` / `quality` 是块级参数；`quality` 通过 `capabilities.videoQuality` 做用户值到 wire 值的配置映射，未命中原样下发。
- 新增 wire 专属字段时，先判断是公共能力、配置映射还是必须新增 adapter；不要把 provider 细节塞进 `types.ts` 的公共请求对象。

### 构建产物与类型

- 不要手改 `dist/`。修改 `src/` 后运行 `pnpm build`，并把生成的 `dist/` 一起提交。
- `src/` 内 TypeScript 使用 ESM、NodeNext 和 `.ts` 导入后缀；构建配置会重写到 `.js`。
- 现有风格是 2 空格、单引号、分号；没有自动格式化脚本，跟随相邻代码。
- 改公共 API/配置形状时同步更新 `types.ts`、`README.md`、`README.en.md`、`docs/`、`docs/en/`、`CHANGELOG.md`，并补测试；中英文文档需保持内容同步，本地 `PLAN.md` 可按需同步，但不提交。

### 测试

- 使用 `node:test` + `node:assert/strict`；HTTP 测试使用 `startMock` / `sendJson` / `sendSse`，不依赖真实密钥或外网。
- 每个新 wire 行为、能力校验、错误路径和配置映射都应有本地 mock 断言。
- `tests/preset-mainstream.test.mjs` 会检查 preset 的数量和代表性解析；改 preset 后同步更新该测试、`README.md`、`README.en.md`、`docs/presets.md`、`docs/en/presets.md` 与 `AGENTS.md` 中的计数。

### 明确不做

- 不做价格统计/成本估算，不新增 pricing 字段。
- 库本体不做 HTTP 网关、产品级 UI、fallback/负载均衡、预算/虚拟密钥/配额。
- 不内置厂商 SDK；请求路径保持 `fetch`。
- 不提交 `.env`、真实密钥或其他凭据；凭据用 `apiKeyEnv` / `auth.env` 引用。

### 提交

- 现有历史使用 Conventional Commits 风格前缀：`feat:`、`fix:`、`build(dist):`，标题中英文均有；没有提交钩子强制。
- 提交前确认 `git diff --check`、`pnpm typecheck`、`pnpm test` 通过；不要擅自改写已有历史或推送远端。
