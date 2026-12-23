import { LLMError } from './errors.ts';
import type { EffectiveModel } from './config.ts';
import type { ChatRequest, ReasoningMode, ServiceTier } from './types.ts';

export const PROTECTED_BODY_KEYS = [
  'model', 'messages', 'stream', 'tools', 'system', 'input', 'contents', 'systemInstruction',
  // Output budgets are library-owned; request/static extras must not override the computed value.
  'max_tokens', 'max_completion_tokens', 'max_output_tokens', 'maxOutputTokens',
  // Adapter-owned mode fields: typed request values must not be injected/overridden by extraBody or extra.
  'reasoning', 'service_tier', 'background', 'background_options', 'previous_response_id', 'store',
];
export const CORE_BODY_KEYS = [...PROTECTED_BODY_KEYS, 'generationConfig'];
const CORE_BODY_KEY_SET = new Set(CORE_BODY_KEYS);
const UNSAFE_OBJECT_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export function isUnsafeObjectKey(key: string): boolean {
  return UNSAFE_OBJECT_KEYS.has(key);
}

/** Message fields that must be owned by the adapter, not by provider.messageFields. */
const MESSAGE_CORE_KEYS = new Set([
  'role', 'content', 'parts', 'type', 'id', 'name', 'input', 'output', 'call_id',
  'tool_call_id', 'tool_calls', 'function_call', 'function_call_output', 'tool_use_id',
  'is_error', 'cache_control', 'text', 'image_url', 'video_url', 'input_text',
  'input_image', 'input_video', 'inlineData', 'fileData', 'functionCall', 'functionResponse',
  'thoughtSignature', 'videoMetadata', 'mediaResolution', 'thinking', 'signature', 'data',
  'tool', 'refusal', 'reasoning_content', 'arguments', 'status', 'summary', 'encrypted_content', 'output_config',
  'annotations', 'audio',
]);

/**
 * Merge configured message extras without allowing them to replace wire fields
 * such as role/content/parts/type/call_id. Unknown fields still pass through.
 */
export function mergeMessageFields(
  fields: Record<string, unknown>,
  core: Record<string, unknown> = {},
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(fields)) {
    if (!MESSAGE_CORE_KEYS.has(key) && !isUnsafeObjectKey(key)) out[key] = value;
  }
  return Object.assign(out, core);
}

/** Tool fields that must be owned by the adapter, not by provider.toolFields. */
const TOOL_CORE_KEYS = new Set([
  'type', 'name', 'description', 'parameters', 'input_schema', 'function', 'async',
  'defer_loading', 'cache_control',
]);

export function isToolCoreKey(key: string): boolean {
  return TOOL_CORE_KEYS.has(key);
}

export function mergeToolFields(
  fields: Record<string, unknown>,
  core: Record<string, unknown> = {},
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(fields)) {
    if (!TOOL_CORE_KEYS.has(key) && !isUnsafeObjectKey(key)) out[key] = value;
  }
  return Object.assign(out, core);
}

const MAPPING_CORE_KEYS = new Set([
  ...CORE_BODY_KEYS,
  'role', 'content', 'parts', 'text', 'image_url', 'video_url', 'inlineData', 'fileData',
  'functionCall', 'functionResponse', 'tool_calls', 'tool_call_id', 'call_id', 'name',
  'arguments', 'input', 'output', 'id', 'type',
]);

const SAMPLING_TARGETS = new Set([
  'temperature', 'top_p', 'top_k', 'topP', 'topK', 'stop', 'stop_sequences', 'stopSequences',
  'seed', 'response_format', 'responseMimeType', 'reasoning', 'reasoning_effort', 'thinking',
  'thinkingConfig', 'output_config', 'tool_choice', 'parallel_tool_calls', 'stream_options',
  'include', 'prompt_cache_options', 'prompt_cache_key',
]);

const TOKEN_TARGETS = new Set([
  'max_tokens', 'max_completion_tokens', 'max_output_tokens', 'maxOutputTokens',
]);

/**
 * Field mappings are an escape hatch for vendor renames, not a way to replace
 * wire-owned fields. Returning a reason lets ConfigState surface a config-time
 * error instead of corrupting the request body at runtime.
 */
export function fieldMappingError(
  field: string,
  target: string | undefined,
  interfaceType?: string,
): string | undefined {
  if (!target) return '目标字段不能为空';
  if (isUnsafeObjectKey(target)) return `不能使用保留字段 ${target}`;
  // maxTokens is the library-owned output budget field, so its standard token
  // targets (max_tokens / max_completion_tokens / max_output_tokens) stay valid.
  if (field === 'maxTokens' && TOKEN_TARGETS.has(target)) return undefined;
  if (MAPPING_CORE_KEYS.has(target)) return `不能覆盖核心字段 ${target}`;
  if (field === 'maxTokens') {
    if (SAMPLING_TARGETS.has(target)) return `maxTokens 不能写入 ${target}`;
    return undefined;
  }
  if (field === 'topP' || field === 'topK') {
    const gemini = interfaceType === 'gemini-generate-content';
    const own = field === 'topP'
      ? (gemini ? 'topP' : 'top_p')
      : (gemini ? 'topK' : 'top_k');
    if (SAMPLING_TARGETS.has(target) && target !== own) return `${field} 不能写入 ${target}`;
    if (TOKEN_TARGETS.has(target)) return `${field} 不能写入 ${target}`;
    return undefined;
  }
  if (field === 'reasoningContent' && target !== 'reasoning_content' && MESSAGE_CORE_KEYS.has(target)) {
    return `reasoningContent 不能覆盖消息字段 ${target}`;
  }
  if (SAMPLING_TARGETS.has(target) || TOKEN_TARGETS.has(target)) {
    return `不能覆盖核心字段 ${target}`;
  }
  return undefined;
}

const NORMALIZED_KEYS = new Set([
  'model', 'provider', 'system', 'systemSuffix', 'messages', 'tools', 'deferredTools', 'thinking', 'effort',
  'max_tokens', 'max_completion_tokens', 'max_output_tokens', 'maxOutputTokens',
  'reasoningMode', 'serviceTier', 'thinkingBudgetTokens', 'configurationUpdates', 'maxTokens', 'temperature', 'topP', 'topK', 'stop', 'seed', 'jsonMode',
  'cacheBreakpoints', 'promptCacheOptions', 'promptCacheKey', 'serverWebSearch', 'toolPairing', 'headers', 'rawBody', 'extra', 'signal',
  'persistentReasoning', 'background', 'backgroundOptions', 'previousResponseId', 'store',
]);

export function isPresent(value: unknown): boolean {
  if (value === undefined || value === null) return false;
  if (Array.isArray(value) && value.length === 0) return false;
  if (typeof value === 'object' && !Array.isArray(value) && Object.keys(value as object).length === 0) return false;
  return true;
}

/** Request + capability must both opt in; force bypasses only the declaration check. */
export function reasoningModeValue(effective: EffectiveModel, request: ChatRequest): ReasoningMode | undefined {
  const mode = request.reasoningMode;
  if (!mode) return undefined;
  if (!effective.force && !(effective.capabilities.reasoningModes ?? []).includes(mode)) return undefined;
  return mode;
}

/** Request + capability must both opt in; force bypasses only the declaration check. */
export function serviceTierValue(effective: EffectiveModel, request: ChatRequest): ServiceTier | undefined {
  const tier = request.serviceTier;
  if (typeof tier !== 'string' || tier.length === 0) return undefined;
  if (!effective.force && !(effective.capabilities.serviceTiers ?? []).includes(tier)) return undefined;
  return tier;
}

const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

function isValidEnvName(value: string): boolean {
  return ENV_NAME.test(value);
}

export function resolveApiKey(effective: EffectiveModel, env: Record<string, string | undefined> | undefined): string | undefined {
  if (effective.apiKey) return effective.apiKey;
  const reference = effective.auth.env ?? effective.apiKeyEnv;
  if (!reference) return undefined;
  const source = env ?? process.env;
  const value = isValidEnvName(reference) && Object.hasOwn(source, reference)
    ? source[reference]
    : undefined;
  if (!value) {
    throw new LLMError('MISSING_CREDENTIAL', `凭据 ${reference} 未解析到值`, {
      provider: effective.providerId,
      model: effective.id,
    });
  }
  return value;
}

function setHeader(headers: Record<string, string>, name: string, value: string): void {
  if (isUnsafeObjectKey(name)) return;
  const lower = name.toLowerCase();
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === lower) delete headers[key];
  }
  headers[name] = value;
}

function hasHeader(headers: Record<string, string>, name: string): boolean {
  return Object.keys(headers).some((key) => key.toLowerCase() === name.toLowerCase());
}

export function buildHeaders(
  effective: EffectiveModel,
  apiKey: string | undefined,
  extraHeaders?: Record<string, string>,
): Record<string, string> {
  const headers: Record<string, string> = {};
  setHeader(headers, 'content-type', 'application/json');
  for (const [key, value] of Object.entries(effective.headers)) setHeader(headers, key, value);
  if (effective.interfaceType === 'anthropic-messages' && !hasHeader(headers, 'anthropic-version')) {
    headers['anthropic-version'] = '2023-06-01';
  }
  if (apiKey) {
    const { header, scheme } = effective.auth;
    setHeader(headers, header, scheme ? `${scheme} ${apiKey}` : apiKey);
  }
  if (extraHeaders) {
    for (const [key, value] of Object.entries(extraHeaders)) setHeader(headers, key, value);
  }
  return headers;
}

/** Request keys that are not normalized: forwarded verbatim. */
export function passthrough(request: ChatRequest): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(request)) {
    if (NORMALIZED_KEYS.has(key) || isUnsafeObjectKey(key)) continue;
    if (!isPresent(value)) continue;
    out[key] = value;
  }
  return out;
}

/**
 * Merge order: static extraBody -> protocol core body -> request passthrough -> request.extra.
 * A request value always wins over a static default; core keys can only be written by the library.
 */
export function mergeBody(
  effective: EffectiveModel,
  request: ChatRequest,
  core: Record<string, unknown>,
): Record<string, unknown> {
  const body: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(effective.extraBody)) {
    if (CORE_BODY_KEY_SET.has(key) || isUnsafeObjectKey(key)) continue;
    if (!isPresent(value)) continue;
    body[key] = value;
  }
  Object.assign(body, core);
  for (const [key, value] of Object.entries(passthrough(request))) {
    if (CORE_BODY_KEY_SET.has(key) || isUnsafeObjectKey(key)) continue;
    body[key] = value;
  }
  for (const [key, value] of Object.entries(request.extra ?? {})) {
    if (CORE_BODY_KEY_SET.has(key) || isUnsafeObjectKey(key)) continue;
    if (!isPresent(value)) continue;
    body[key] = value;
  }
  return body;
}

/**
 * Request values always win. Configured defaults are applied only when
 * `defaults.apply` is explicitly true; Anthropic's required `max_tokens` has
 * its own maxOutput fallback in the adapter.
 */
export function maxTokensValue(effective: EffectiveModel, request: ChatRequest): number | undefined {
  return request.maxTokens ?? (effective.defaults.apply === true ? effective.defaults.maxTokens ?? undefined : undefined);
}

export function maxTokensField(effective: EffectiveModel): string {
  return effective.compat.maxTokensField ?? effective.fieldMap.maxTokens ?? 'max_tokens';
}

export function samplingBody(effective: EffectiveModel, request: ChatRequest): Record<string, unknown> {
  const body: Record<string, unknown> = {};
  const applyDefaults = effective.defaults.apply === true;
  const temperature = request.temperature ?? (applyDefaults ? effective.defaults.temperature : undefined);
  const topP = request.topP ?? (applyDefaults ? effective.defaults.topP : undefined);
  const topK = request.topK ?? (applyDefaults ? effective.defaults.topK : undefined);
  if (isPresent(temperature)) body.temperature = temperature;
  const topPField = effective.fieldMap.topP;
  const topKField = effective.fieldMap.topK;
  if (isPresent(topP)) body[topPField && !isUnsafeObjectKey(topPField) ? topPField : 'top_p'] = topP;
  if (isPresent(topK)) body[topKField && !isUnsafeObjectKey(topKField) ? topKField : 'top_k'] = topK;
  if (isPresent(request.stop)) body.stop = request.stop;
  if (isPresent(request.seed)) body.seed = request.seed;
  if (request.jsonMode === true) body.response_format = { type: 'json_object' };
  return body;
}

/** Whether Anthropic per-message/top-level `output_config.effort` can be sent. */
export function supportsOutputConfigEffort(effective: EffectiveModel): boolean {
  const style = effective.capabilities.thinkingStyle;
  return style === 'adaptive' || style === 'extended' || style === 'fixed' ||
    effective.capabilities.outputConfigEffort === true;
}

export function applyThinking(
  effective: EffectiveModel,
  request: ChatRequest,
  target: 'openai-chat-completions' | 'anthropic-messages',
): { openai?: Record<string, unknown>; anthropic?: Record<string, unknown> } {
  const style = effective.capabilities.thinkingStyle;
  if (!style) return {};
  if (target === 'openai-chat-completions') {
    switch (style) {
      case 'thinking': {
        const out: Record<string, unknown> = {};
        if (request.thinking) out.thinking = { type: request.thinking === 'disabled' ? 'disabled' : 'enabled' };
        if (isPresent(request.effort)) out.reasoning_effort = request.effort;
        return { openai: out };
      }
      case 'enable_thinking': {
        const out: Record<string, unknown> = {};
        if (request.thinking) out.enable_thinking = request.thinking !== 'disabled';
        if (isPresent(request.effort)) out.reasoning_effort = request.effort;
        return Object.keys(out).length > 0 ? { openai: out } : {};
      }
      case 'effort_only':
        if (isPresent(request.effort)) return { openai: { reasoning_effort: request.effort } };
        return {};
      case 'fixed': {
        const out: Record<string, unknown> = {};
        if (request.thinking) out.thinking = { type: 'enabled' };
        if (isPresent(request.effort)) out.reasoning_effort = request.effort;
        return { openai: out };
      }
      default:
        return {};
    }
  }
  switch (style) {
    case 'thinking':
      if (request.thinking) return { anthropic: { thinking: { type: request.thinking === 'disabled' ? 'disabled' : 'enabled' } } };
      return {};
    case 'extended':
      if (request.thinking !== 'disabled') {
        const thinking: Record<string, unknown> = { type: 'enabled' };
        if (typeof request.thinkingBudgetTokens === 'number') thinking.budget_tokens = request.thinkingBudgetTokens;
        return { anthropic: { thinking } };
      }
      return { anthropic: { thinking: { type: 'disabled' } } };
    case 'adaptive':
      if (request.thinking === 'disabled') return { anthropic: { thinking: { type: 'disabled' } } };
      return { anthropic: { thinking: { type: 'adaptive' } } };
    case 'fixed':
      return { anthropic: { thinking: { type: 'enabled' } } };
    default:
      return {};
  }
}
