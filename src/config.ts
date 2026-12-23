import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import { chmodSync, existsSync, lstatSync, readFileSync, readlinkSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, resolve } from 'node:path';
import { z } from 'zod';
import { LLMError, isErrorCode } from './errors.ts';
import { PROTECTED_BODY_KEYS, fieldMappingError, isToolCoreKey, isUnsafeObjectKey } from './params.ts';
import { isValidPathExpression } from './paths.ts';

const PROTECTED_BODY_KEY_SET = new Set(PROTECTED_BODY_KEYS);
import { DEFAULT_MAX_EVENT_BYTES, DEFAULT_MAX_RESPONSE_BYTES } from './transport.ts';
import type {
  Capabilities,
  CreateOptions,
  Diagnostic,
  FamilyConfig,
  InterfaceType,
  LLMConfig,
  ModelCandidate,
  ModelConfig,
  ModelView,
  ProviderConfig,
  ProviderView,
} from './types.ts';

const require = createRequire(import.meta.url);

/** Upper bound for events buffered by a slow stream consumer. */
const DEFAULT_MAX_BUFFERED_BYTES = 64 * 1024 * 1024;

/* ------------------------------------------------------------------ schema */

const interfaceType = z.enum([
  'openai-chat-completions',
  'anthropic-messages',
  'openai-responses',
  'gemini-generate-content',
  'systemone',
  'openai-decisions',
]);
const caching = z.enum(['explicit', 'auto', 'none']);
const thinkingStyle = z.enum(['thinking', 'enable_thinking', 'effort_only', 'fixed', 'extended', 'adaptive']);
const stringMap = z.record(z.string(), z.unknown());
const idSchema = z.string().regex(
  /^[A-Za-z0-9._:/\-\u3007\u3400-\u4DBF\u4E00-\u9FFF\uF900-\uFAFF]{1,64}$/,
  'id 只能包含汉字、字母、数字、点、下划线、短横线、冒号和斜杠，长度 1-64',
);

const capabilities = z
  .object({
    modalities: z.array(z.enum(['text', 'image', 'video', 'audio'])).nullable().optional(),
    videoQuality: z.record(z.string(), z.string()).nullable().optional(),
    tools: z.boolean().nullable().optional(),
    effort: z.array(z.string()).or(z.literal(false)).nullable().optional(),
    reasoningModes: z.array(z.enum(['standard', 'pro'])).nullable().optional(),
    serviceTiers: z.array(z.string()).nullable().optional(),
    unsupportedParams: z.array(z.string()).nullable().optional(),
    thinking: z.array(z.enum(['enabled', 'disabled', 'adaptive'])).nullable().optional(),
    thinkingStyle: thinkingStyle.nullable().optional(),
    reasoningContent: z.boolean().nullable().optional(),
    outputConfigEffort: z.boolean().nullable().optional(),
    responsesEncryptedReplay: z.boolean().nullable().optional(),
    persistentReasoning: z.boolean().nullable().optional(),
    background: z.boolean().nullable().optional(),
    deferLoading: z.boolean().nullable().optional(),
    parallelToolCalls: z.boolean().nullable().optional(),
  })
  .loose();

const defaults = z
  .object({
    apply: z.boolean().nullable().optional(),
    temperature: z.number().nullable().optional(),
    topP: z.number().nullable().optional(),
    topK: z.number().nullable().optional(),
    maxTokens: z.number().int().positive().nullable().optional(),
  })
  .loose();

const compat = z
  .object({
    systemPrompt: z.enum(['field', 'message']).optional(),
    maxTokensField: z.string().nullable().optional(),
    omitMaxTokens: z.boolean().optional(),
    toolPairing: z.enum(['error', 'drop']).optional(),
    terminalEvent: z.enum(['required', 'optional']).optional(),
    toolImages: z.enum(['inline', 'extract']).optional(),
    toolErrorField: z.boolean().optional(),
  })
  .loose();

const retry = z
  .object({
    maxAttempts: z.number().int().min(1).optional(),
    statuses: z.array(z.number().int()).optional(),
    networkErrors: z.boolean().optional(),
  })
  .loose();

const auth = z
  .object({ header: z.string().optional(), scheme: z.string().optional(), env: z.string().optional() })
  .loose();

const discover = z.object({ path: z.string().optional(), readPath: z.string().optional() }).loose();
const endpointMapping = z.object({ path: z.string().optional(), readPath: z.string().optional() }).loose();

const provider = z
  .object({
    id: idSchema,
    enabled: z.boolean().optional(),
    force: z.boolean().optional(),
    interfaceType,
    displayName: z.string().optional(),
    baseUrl: z.string().optional(),
    path: z.string().optional(),
    query: z.record(z.string(), z.string()).optional(),
    headers: z.record(z.string(), z.string()).optional(),
    auth: auth.optional(),
    apiKey: z.string().optional(),
    apiKeyEnv: z.string().optional(),
    caching: caching.optional(),
    includeUsage: z.boolean().optional(),
    extraBody: stringMap.optional(),
    toolFields: stringMap.optional(),
    messageFields: stringMap.optional(),
    fieldMap: z.record(z.string(), z.string().nullable()).optional(),
    family: z.string().optional(),
    maxConcurrent: z.number().int().positive().optional(),
    maxBufferedEvents: z.number().int().nonnegative().optional(),
    maxBufferedBytes: z.number().int().nonnegative().optional(),
    streamIdleTimeoutMs: z.number().int().nonnegative().optional(),
    bodyIdleTimeoutMs: z.number().int().nonnegative().optional(),
    maxEventBytes: z.number().int().positive().optional(),
    maxResponseBytes: z.number().int().positive().optional(),
    connectTimeoutMs: z.number().int().positive().optional(),
    retry: retry.optional(),
    discover: discover.optional(),
    embed: endpointMapping.optional(),
    rerank: endpointMapping.optional(),
    image: endpointMapping.optional(),
    errors: z.record(z.string().regex(/^\d{3}$/, 'HTTP 状态码必须是三位数字'), z.string().refine(isErrorCode, '未知 ErrorCode')).optional(),
    compat: compat.optional(),
  })
  .loose();

const family = z
  .object({
    id: idSchema,
    force: z.boolean().optional(),
    match: z.array(z.string()).optional(),
    provider: z.string().optional(),
    interfaceType: interfaceType.optional(),
    baseUrl: z.string().optional(),
    contextWindow: z.number().int().positive().optional(),
    maxOutput: z.number().int().positive().optional(),
    defaults: defaults.optional(),
    capabilities: capabilities.optional(),
    caching: caching.optional(),
    extraBody: stringMap.optional(),
    toolFields: stringMap.optional(),
    messageFields: stringMap.optional(),
    fieldMap: z.record(z.string(), z.string().nullable()).optional(),
    compat: compat.optional(),
  })
  .loose();

const model = z
  .object({
    id: idSchema,
    force: z.boolean().optional(),
    aliases: z.array(idSchema).optional(),
    enabled: z.boolean().optional(),
    provider: z.string().optional(),
    family: z.string().optional(),
    upstream: z.string().optional(),
    interfaceType: interfaceType.optional(),
    baseUrl: z.string().optional(),
    contextWindow: z.number().int().positive().optional(),
    maxOutput: z.number().int().positive().optional(),
    defaults: defaults.optional(),
    capabilities: capabilities.optional(),
    caching: caching.optional(),
    extraBody: stringMap.optional(),
    toolFields: stringMap.optional(),
    messageFields: stringMap.optional(),
    fieldMap: z.record(z.string(), z.string().nullable()).optional(),
    compat: compat.optional(),
  })
  .loose();

const llmConfigSchema = z
  .object({
    version: z.literal(1),
    force: z.boolean().optional(),
    defaults: z
      .object({
        caching: caching.optional(),
        connectTimeoutMs: z.number().int().positive().optional(),
        maxConcurrent: z.number().int().positive().optional(),
        maxBufferedEvents: z.number().int().nonnegative().optional(),
        maxBufferedBytes: z.number().int().nonnegative().optional(),
        streamIdleTimeoutMs: z.number().int().nonnegative().optional(),
        bodyIdleTimeoutMs: z.number().int().nonnegative().optional(),
        maxEventBytes: z.number().int().positive().optional(),
        maxResponseBytes: z.number().int().positive().optional(),
        contextWindow: z.number().int().positive().optional(),
        maxOutput: z.number().int().positive().optional(),
        retry: retry.optional(),
      })
      .loose()
      .optional(),
    providers: z.array(provider).min(1),
    families: z.array(family).optional(),
    models: z.array(model).optional(),
  })
  .loose();

export function configJsonSchema(): unknown {
  return z.toJSONSchema(llmConfigSchema);
}

/* -------------------------------------------------------------- diagnostics */

const KNOWN: Record<string, Set<string>> = {
  root: new Set(['version', 'force', 'defaults', 'providers', 'families', 'models']),
  globalDefaults: new Set(['caching', 'connectTimeoutMs', 'maxConcurrent', 'maxBufferedEvents', 'maxBufferedBytes', 'streamIdleTimeoutMs', 'bodyIdleTimeoutMs', 'maxEventBytes', 'maxResponseBytes', 'contextWindow', 'maxOutput', 'retry']),
  provider: new Set([
    'id', 'enabled', 'force', 'interfaceType', 'displayName', 'baseUrl', 'path', 'query', 'headers', 'auth',
    'apiKey', 'apiKeyEnv', 'caching', 'includeUsage', 'extraBody', 'toolFields', 'messageFields',
    'fieldMap', 'family', 'maxConcurrent', 'maxBufferedEvents', 'maxBufferedBytes', 'streamIdleTimeoutMs', 'bodyIdleTimeoutMs', 'connectTimeoutMs', 'maxEventBytes', 'maxResponseBytes', 'retry',
    'discover', 'embed', 'rerank', 'image', 'errors', 'compat',
  ]),
  family: new Set([
    'id', 'force', 'match', 'provider', 'interfaceType', 'baseUrl', 'contextWindow', 'maxOutput', 'defaults',
    'capabilities', 'caching', 'extraBody', 'toolFields', 'messageFields', 'fieldMap', 'compat',
  ]),
  model: new Set([
    'id', 'force', 'aliases', 'enabled', 'provider', 'family', 'upstream', 'interfaceType', 'baseUrl',
    'contextWindow', 'maxOutput', 'defaults', 'capabilities', 'caching', 'extraBody', 'toolFields',
    'messageFields', 'fieldMap', 'compat',
  ]),
  capabilities: new Set([
    'modalities', 'videoQuality', 'tools', 'effort', 'reasoningModes', 'serviceTiers', 'unsupportedParams', 'thinking',
    'thinkingStyle', 'reasoningContent', 'outputConfigEffort', 'responsesEncryptedReplay', 'persistentReasoning', 'background', 'deferLoading', 'parallelToolCalls',
  ]),
  defaults: new Set(['apply', 'temperature', 'topP', 'topK', 'maxTokens']),
  compat: new Set(['systemPrompt', 'maxTokensField', 'omitMaxTokens', 'toolPairing', 'terminalEvent', 'toolImages']),
  retry: new Set(['maxAttempts', 'statuses', 'networkErrors']),
  auth: new Set(['header', 'scheme', 'env']),
  discover: new Set(['path', 'readPath']),
  endpointMapping: new Set(['path', 'readPath']),
};

function unknownFields(value: unknown, kind: keyof typeof KNOWN, path: string, out: Diagnostic[]): void {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return;
  const known = KNOWN[kind];
  for (const key of Object.keys(value as Record<string, unknown>)) {
    if (!known?.has(key)) {
      out.push({ path: path ? `${path}.${key}` : key, code: 'UNKNOWN_FIELD', severity: 'warning', message: `未知字段 ${key}` });
    }
  }
}

function unknownFieldDiagnostics(raw: Record<string, unknown>): Diagnostic[] {
  const out: Diagnostic[] = [];
  unknownFields(raw, 'root', '', out);
  const providers = Array.isArray(raw.providers) ? raw.providers : [];
  providers.forEach((p, i) => {
    unknownFields(p, 'provider', `providers[${i}]`, out);
    if (p && typeof p === 'object') {
      unknownFields((p as Record<string, unknown>).compat, 'compat', `providers[${i}].compat`, out);
      unknownFields((p as Record<string, unknown>).retry, 'retry', `providers[${i}].retry`, out);
      unknownFields((p as Record<string, unknown>).auth, 'auth', `providers[${i}].auth`, out);
      unknownFields((p as Record<string, unknown>).discover, 'discover', `providers[${i}].discover`, out);
      unknownFields((p as Record<string, unknown>).embed, 'endpointMapping', `providers[${i}].embed`, out);
      unknownFields((p as Record<string, unknown>).rerank, 'endpointMapping', `providers[${i}].rerank`, out);
      unknownFields((p as Record<string, unknown>).image, 'endpointMapping', `providers[${i}].image`, out);
    }
  });
  for (const section of ['families', 'models'] as const) {
    const list = Array.isArray(raw[section]) ? (raw[section] as unknown[]) : [];
    list.forEach((entry, i) => {
      unknownFields(entry, section === 'families' ? 'family' : 'model', `${section}[${i}]`, out);
      if (entry && typeof entry === 'object') {
        const record = entry as Record<string, unknown>;
        unknownFields(record.capabilities, 'capabilities', `${section}[${i}].capabilities`, out);
        unknownFields(record.defaults, 'defaults', `${section}[${i}].defaults`, out);
        unknownFields(record.compat, 'compat', `${section}[${i}].compat`, out);
      }
    });
  }
  unknownFields(raw.defaults, 'globalDefaults', 'defaults', out);
  if (raw.defaults && typeof raw.defaults === 'object' && !Array.isArray(raw.defaults)) {
    unknownFields((raw.defaults as Record<string, unknown>).retry, 'retry', 'defaults.retry', out);
  }
  return out;
}

function zodDiagnostics(error: z.ZodError): Diagnostic[] {
  return error.issues.map((issue) => ({
    path: issue.path.length ? issue.path.join('.') : '',
    code: 'INVALID_TYPE' as const,
    severity: 'error' as const,
    message: issue.message,
  }));
}

export interface ParsedConfig {
  config?: LLMConfig;
  diagnostics: Diagnostic[];
}

export function parseConfig(input: unknown, opts: CreateOptions = {}): ParsedConfig {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    return { diagnostics: [{ path: '', code: 'INVALID_TYPE', severity: 'error', message: '配置必须是对象' }] };
  }
  const diagnostics: Diagnostic[] = [];
  const unknown = unknownFieldDiagnostics(input as Record<string, unknown>);
  for (const item of unknown) {
    if (opts.strict) diagnostics.push({ ...item, severity: 'error' });
    else diagnostics.push(item);
  }
  const parsed = llmConfigSchema.safeParse(input);
  if (!parsed.success) {
    diagnostics.push(...zodDiagnostics(parsed.error));
    return { diagnostics };
  }
  if (diagnostics.some((d) => d.severity === 'error')) return { diagnostics };
  return { config: parsed.data as LLMConfig, diagnostics };
}

/* -------------------------------------------------------------------- load */

export function loadConfig(path: string, opts: CreateOptions = {}): LLMConfig {
  if (!existsSync(path)) throw new LLMError('INVALID_CONFIG', `配置文件不存在：${path}`);
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (cause) {
    throw new LLMError('INVALID_CONFIG', `读取配置文件失败：${path}`, { cause });
  }
  const ext = path.toLowerCase().endsWith('.yaml') || path.toLowerCase().endsWith('.yml') ? 'yaml' : 'json';
  let raw: unknown;
  if (ext === 'yaml') {
    let mod: { parse: (value: string) => unknown };
    try {
      mod = require('yaml') as { parse: (value: string) => unknown };
    } catch (cause) {
      throw new LLMError('INVALID_CONFIG', `读取 YAML 需要安装可选依赖 yaml：pnpm add yaml`, { cause });
    }
    try {
      raw = mod.parse(text);
    } catch (cause) {
      throw new LLMError('INVALID_CONFIG', `YAML 解析失败：${path}`, { cause });
    }
  } else {
    try {
      raw = JSON.parse(text);
    } catch (cause) {
      throw new LLMError('INVALID_CONFIG', `JSON 解析失败：${path}`, { cause });
    }
  }
  const parsed = parseConfig(raw, opts);
  if (!parsed.config) {
    const message = parsed.diagnostics.filter((d) => d.severity === 'error').map((d) => `${d.path}: ${d.message}`).join('; ');
    throw new LLMError('INVALID_CONFIG', message || '配置不合法');
  }
  return parsed.config;
}

function resolveSaveTarget(path: string): string {
  let target = path;
  // `rename(tmp, symlink)` replaces the link, not the file it points at. Walk
  // a short link chain so dotfile/shared-config setups keep their target.
  for (let depth = 0; depth < 8; depth += 1) {
    try {
      if (!lstatSync(target).isSymbolicLink()) break;
      const link = readlinkSync(target);
      target = isAbsolute(link) ? link : resolve(dirname(target), link);
    } catch {
      break;
    }
  }
  return target;
}

export function saveConfigFile(path: string, raw: LLMConfig): void {
  let tmp: string | undefined;
  try {
    const target = resolveSaveTarget(path);
    const ext = target.toLowerCase();
    const yaml = ext.endsWith('.yaml') || ext.endsWith('.yml');
    const text = yaml ? yamlPatch(target, raw) ?? yamlStringify(raw) : `${JSON.stringify(raw, null, 2)}\n`;
    const mode = existsSync(target) ? statSync(target).mode & 0o777 : 0o600;
    tmp = `${target}.${process.pid}.${randomUUID()}.tmp`;
    writeFileSync(tmp, text, { encoding: 'utf8', mode });
    chmodSync(tmp, mode);
    renameSync(tmp, target);
  } catch (cause) {
    if (tmp) {
      try { unlinkSync(tmp); } catch { /* best-effort cleanup */ }
    }
    if (cause instanceof LLMError) throw cause;
    throw new LLMError('INVALID_CONFIG', `保存配置失败：${path}`, { cause });
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) &&
    (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
}

interface YamlNode {
  items?: { key?: { value?: unknown }; value?: unknown }[];
  toJSON?(): unknown;
  resolve?(doc: YamlDocument): unknown;
}

interface YamlDocument {
  contents: unknown;
  getIn(path: (string | number)[], keepScalar?: boolean): unknown;
  setIn(path: (string | number)[], value: unknown): void;
  deleteIn(path: (string | number)[]): void;
  createNode(value: unknown): unknown;
  toString(options?: unknown): string;
}

interface YamlModule {
  parseDocument(text: string): YamlDocument;
  isMap(node: unknown): boolean;
  isSeq(node: unknown): boolean;
  stringify(value: unknown, options?: unknown): string;
}

/**
 * Patch an existing YAML document instead of re-stringifying the whole config,
 * so top-level comments and comments on unchanged scalar/object nodes survive.
 * Falls back to yamlStringify when the file is new or cannot be parsed.
 */
function yamlPatch(path: string, value: unknown): string | undefined {
  if (!existsSync(path)) return undefined;
  let mod: YamlModule;
  try {
    mod = require('yaml') as YamlModule;
  } catch (cause) {
    throw new LLMError('INVALID_CONFIG', '保存 YAML 需要安装可选依赖 yaml：pnpm add yaml', { cause });
  }
  let doc: YamlDocument;
  try {
    doc = mod.parseDocument(readFileSync(path, 'utf8'));
  } catch {
    return undefined;
  }
  if (!doc.contents || !isPlainObject(value)) return undefined;

  const patch = (nodePath: (string | number)[], next: unknown, current: unknown): void => {
    // Keep anchors/aliases and comments when the semantic value is unchanged.
    let currentValue: unknown;
    let hasCurrentValue = false;
    try {
      const node = current as YamlNode | undefined;
      if (node && typeof node.resolve === 'function') {
        const resolved = node.resolve(doc) as YamlNode | undefined;
        currentValue = typeof resolved?.toJSON === 'function' ? resolved.toJSON() : resolved;
        hasCurrentValue = true;
      } else if (current !== undefined) {
        currentValue = doc.getIn(nodePath);
        hasCurrentValue = true;
      }
      if (!hasCurrentValue && current !== undefined) {
        currentValue = doc.getIn(nodePath);
        hasCurrentValue = true;
      }
      if (hasCurrentValue && JSON.stringify(currentValue) === JSON.stringify(next)) return;
    } catch {
      // Fall through to the structural patch.
    }
    if (isPlainObject(next) && mod.isMap(current)) {
      const keys = new Set(Object.keys(next));
      const children = new Map<string, unknown>();
      // Snapshot stale keys first: deleteIn() mutates the YAML map items array.
      const staleKeys: string[] = [];
      for (const item of (current as YamlNode).items ?? []) {
        const key = item.key?.value;
        if (typeof key !== 'string') continue;
        if (!children.has(key)) children.set(key, item.value);
        if (!keys.has(key)) staleKeys.push(key);
      }
      for (const key of staleKeys) doc.deleteIn([...nodePath, key]);
      for (const [key, child] of Object.entries(next)) {
        if (child === undefined) {
          doc.deleteIn([...nodePath, key]);
          continue;
        }
        patch([...nodePath, key], child, children.get(key));
      }
      return;
    }
    if (Array.isArray(next) && mod.isSeq(current)) {
      const items = ((current as YamlNode).items ?? []).length;
      // Delete from the tail so earlier indexes stay valid while splicing.
      for (let index = items - 1; index >= next.length; index -= 1) doc.deleteIn([...nodePath, index]);
      let removed = 0;
      for (let index = 0; index < next.length; index += 1) {
        const child = next[index];
        const target = index - removed;
        if (child === undefined) {
          doc.deleteIn([...nodePath, target]);
          removed += 1;
          continue;
        }
        // YAMLSeq.items holds item nodes directly and is updated in place by
        // deleteIn(), so no root-relative getIn lookup is needed per element.
        const childNode = ((current as YamlNode).items ?? [])[target];
        patch([...nodePath, target], child, childNode);
      }
      return;
    }
    if (current === undefined) doc.setIn(nodePath, next);
    else if (!hasCurrentValue || JSON.stringify(currentValue) !== JSON.stringify(next)) doc.setIn(nodePath, next);
  };

  try {
    patch([], value, doc.contents);
    return doc.toString({ lineWidth: 0 });
  } catch {
    return undefined;
  }
}

function yamlStringify(value: unknown): string {
  let mod: YamlModule;
  try {
    mod = require('yaml') as YamlModule;
  } catch (cause) {
    throw new LLMError('INVALID_CONFIG', '保存 YAML 需要安装可选依赖 yaml：pnpm add yaml', { cause });
  }
  return mod.stringify(value, { lineWidth: 0 });
}

/* ---------------------------------------------------------------- effective */

export interface EffectiveModel {
  id: string;
  upstream: string;
  provider: ProviderConfig;
  providerId: string;
  force: boolean;
  interfaceType: InterfaceType;
  baseUrl: string;
  path?: string;
  query?: Record<string, string>;
  headers: Record<string, string>;
  auth: { header: string; scheme: string; env?: string };
  apiKey?: string;
  apiKeyEnv?: string;
  caching: 'explicit' | 'auto' | 'none';
  includeUsage: boolean;
  extraBody: Record<string, unknown>;
  toolFields: Record<string, unknown>;
  messageFields: Record<string, unknown>;
  fieldMap: Record<string, string>;
  compat: { systemPrompt: 'field' | 'message'; maxTokensField?: string; omitMaxTokens?: boolean; toolPairing: 'error' | 'drop'; terminalEvent: 'required' | 'optional'; toolImages: 'inline' | 'extract'; toolErrorField: boolean };
  contextWindow: number;
  maxOutput: number;
  defaults: Required<Pick<import('./types.ts').Defaults, 'temperature' | 'topP' | 'topK' | 'maxTokens'>> & import('./types.ts').Defaults;
  capabilities: Capabilities;
  connectTimeoutMs: number;
  streamIdleTimeoutMs: number;
  bodyIdleTimeoutMs: number;
  maxEventBytes: number;
  maxResponseBytes: number;
  maxConcurrent?: number;
  maxBufferedEvents: number;
  maxBufferedBytes: number;
  retry: { maxAttempts: number; statuses: number[]; networkErrors: boolean };
  discover?: { path?: string; readPath?: string };
  errors: Record<string, string>;
  family?: FamilyConfig;
  model?: ModelConfig;
  source: 'model' | 'family' | 'provider' | 'discovered';
  state: 'ok' | 'error';
  diagnostics: Diagnostic[];
}

function cloneEffective(effective: EffectiveModel): EffectiveModel {
  return {
    ...effective,
    headers: { ...effective.headers },
    auth: { ...effective.auth },
    ...(effective.query ? { query: { ...effective.query } } : {}),
    extraBody: { ...effective.extraBody },
    toolFields: { ...effective.toolFields },
    messageFields: { ...effective.messageFields },
    fieldMap: { ...effective.fieldMap },
    compat: { ...effective.compat },
    ...(effective.discover ? { discover: { ...effective.discover } } : {}),
    errors: { ...effective.errors },
    defaults: { ...effective.defaults },
    capabilities: { ...effective.capabilities },
    retry: { ...effective.retry, statuses: [...effective.retry.statuses] },
    diagnostics: [...effective.diagnostics],
  };
}

const DEFAULT_BASE_URL: Record<InterfaceType, string> = {
  'openai-chat-completions': 'https://api.openai.com/v1',
  'anthropic-messages': 'https://api.anthropic.com/v1',
  'openai-responses': 'https://api.openai.com/v1',
  'gemini-generate-content': 'https://generativelanguage.googleapis.com/v1beta',
  'systemone': 'https://api.typesafe.ai/v1',
  'openai-decisions': 'https://api.openai.com/v1',
};

const DEFAULT_AUTH: Record<InterfaceType, { header: string; scheme: string }> = {
  'openai-chat-completions': { header: 'authorization', scheme: 'Bearer' },
  'anthropic-messages': { header: 'x-api-key', scheme: '' },
  'openai-responses': { header: 'authorization', scheme: 'Bearer' },
  'gemini-generate-content': { header: 'x-goog-api-key', scheme: '' },
  'systemone': { header: 'authorization', scheme: 'Bearer' },
  'openai-decisions': { header: 'authorization', scheme: 'Bearer' },
};

function mergeMaps<T extends object>(...sources: (T | undefined)[]): T {
  const out: Record<string, unknown> = {};
  for (const source of sources) {
    if (!source) continue;
    for (const [key, value] of Object.entries(source as Record<string, unknown>)) {
      if (isUnsafeObjectKey(key)) continue;
      if (value === null) delete out[key];
      else out[key] = value;
    }
  }
  return out as T;
}

function mergeDefaults(...sources: (import('./types.ts').Defaults | undefined)[]): EffectiveModel['defaults'] {
  return mergeMaps<import('./types.ts').Defaults>(...sources) as EffectiveModel['defaults'];
}

const regexCache = new Map<string, RegExp | null>();
const REGEX_CACHE_LIMIT = 256;

function regexFor(pattern: string): RegExp | null {
  if (regexCache.has(pattern)) {
    const cached = regexCache.get(pattern)!;
    regexCache.delete(pattern);
    regexCache.set(pattern, cached);
    return cached;
  }
  let regex: RegExp | null = null;
  try {
    regex = new RegExp(pattern);
  } catch {
    regex = null;
  }
  if (regexCache.size >= REGEX_CACHE_LIMIT) {
    const oldest = regexCache.keys().next().value;
    if (oldest !== undefined) regexCache.delete(oldest);
  }
  regexCache.set(pattern, regex);
  return regex;
}

function matchLength(family: FamilyConfig, id: string): number {
  let best = -1;
  for (const pattern of family.match ?? []) {
    let hit = false;
    if (pattern.startsWith('^') || pattern.endsWith('$')) {
      hit = regexFor(pattern)?.test(id) ?? false;
    } else {
      hit = id.startsWith(pattern);
    }
    if (hit) best = Math.max(best, pattern.length);
  }
  return best;
}

/** Longest matching pattern wins; equal specificity is ambiguous. */
function bestFamily(families: FamilyConfig[], id: string): { family?: FamilyConfig; ambiguous: FamilyConfig[] } {
  let bestLength = -1;
  let winners: FamilyConfig[] = [];
  for (const family of families) {
    const length = matchLength(family, id);
    if (length < 0) continue;
    if (length > bestLength) {
      bestLength = length;
      winners = [family];
    } else if (length === bestLength) {
      winners.push(family);
    }
  }
  if (winners.length === 1) return { family: winners[0], ambiguous: [] };
  return { ambiguous: winners.length > 1 ? winners : [] };
}

const HEADER_NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);
const UNANCHORED_REGEX_META = /[\\^$+?()[\]{}|*]/;

function isHttpUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return (url.protocol === 'http:' || url.protocol === 'https:') && url.hostname.length > 0;
  } catch {
    return false;
  }
}

function isLoopbackHost(hostname: string): boolean {
  if (LOOPBACK_HOSTS.has(hostname)) return true;
  if (!/^127(?:\.\d{1,3}){3}$/.test(hostname)) return false;
  return hostname.split('.').every((part) => Number(part) <= 255);
}

function isInsecureRemoteHttp(value: string): boolean {
  try {
    const url = new URL(value);
    if (url.protocol !== 'http:') return false;
    return !isLoopbackHost(url.hostname.toLowerCase());
  } catch {
    return false;
  }
}

function pickCompat<T>(...values: (T | null | undefined)[]): T | undefined {
  for (const value of values) {
    if (value === undefined) continue;
    if (value === null) return undefined;
    return value;
  }
  return undefined;
}

function hasInvalidHeaderValue(value: string): boolean {
  return /[\r\n]/.test(value);
}

export class ConfigState {
  readonly raw: LLMConfig;
  /** Global diagnostics snapshot; retained as a compatibility alias. */
  readonly diagnostics: Diagnostic[];
  readonly globalDiagnostics: Diagnostic[];
  private viewsCache?: ModelView[];
  private familyDiagnosticsCache?: Diagnostic[];
  private providerViewsCache?: ProviderView[];
  private readonly strictCapabilities: boolean;
  private readonly providerById = new Map<string, ProviderConfig>();
  private readonly providerIndexById = new Map<string, number>();
  private readonly familyById = new Map<string, FamilyConfig>();
  private readonly familyIndexById = new Map<string, number>();
  private readonly modelAddressIndex = new Map<string, ModelConfig[]>();
  private readonly modelIndexById = new Map<string, number>();
  private readonly providerIdsByLength: string[];
  private readonly familyMatchCache = new Map<string, { family?: FamilyConfig; ambiguous: FamilyConfig[] }>();
  private readonly resolveCache = new Map<string, EffectiveModel>();
  private readonly providerEffectiveCache = new Map<string, EffectiveModel>();
  private singleProviderCache: ProviderConfig | null | undefined;

  constructor(raw: LLMConfig, opts: CreateOptions = {}) {
    this.raw = raw;
    this.strictCapabilities = opts.strictCapabilities === true;
    raw.providers.forEach((provider, index) => {
      if (!this.providerById.has(provider.id)) {
        this.providerById.set(provider.id, provider);
        this.providerIndexById.set(provider.id, index);
      }
    });
    (raw.families ?? []).forEach((family, index) => {
      if (!this.familyById.has(family.id)) {
        this.familyById.set(family.id, family);
        this.familyIndexById.set(family.id, index);
      }
    });
    (raw.models ?? []).forEach((model, index) => {
      if (!this.modelIndexById.has(model.id)) this.modelIndexById.set(model.id, index);
      const keys = new Set([model.id, ...(model.aliases ?? [])]);
      for (const key of keys) {
        const list = this.modelAddressIndex.get(key);
        if (list) list.push(model);
        else this.modelAddressIndex.set(key, [model]);
      }
    });
    this.providerIdsByLength = raw.providers
      .map((provider) => provider.id)
      .sort((left, right) => right.length - left.length);
    this.globalDiagnostics = this.inspectGlobal();
    this.diagnostics = this.globalDiagnostics;
  }

  private inspectGlobal(): Diagnostic[] {
    const out: Diagnostic[] = [];
    const seen = new Set<string>();
    this.raw.providers.forEach((p, i) => {
      if (seen.has(p.id)) {
        out.push({ path: `providers[${i}].id`, code: 'DUPLICATE_ID', severity: 'error', message: `provider id 重复：${p.id}` });
      }
      seen.add(p.id);
      if (p.baseUrl !== undefined && !isHttpUrl(p.baseUrl)) {
        out.push({ path: `providers[${i}].baseUrl`, code: 'INVALID_URL', severity: 'error', message: 'baseUrl 必须是有效的 http/https URL' });
      } else if (p.baseUrl !== undefined && isInsecureRemoteHttp(p.baseUrl)) {
        out.push({ path: `providers[${i}].baseUrl`, code: 'INVALID_URL', severity: 'warning', message: '远程 http:// 端点会明文发送凭据，建议使用 https' });
      }
      if (p.apiKeyEnv !== undefined && !ENV_NAME.test(p.apiKeyEnv)) {
        out.push({ path: `providers[${i}].apiKeyEnv`, code: 'INVALID_VALUE', severity: 'error', message: 'apiKeyEnv 必须是合法的环境变量名' });
      }
      if (p.auth?.env !== undefined && !ENV_NAME.test(p.auth.env)) {
        out.push({ path: `providers[${i}].auth.env`, code: 'INVALID_VALUE', severity: 'error', message: 'auth.env 必须是合法的环境变量名' });
      }
      if (p.path !== undefined && p.path.trim().length === 0) {
        out.push({ path: `providers[${i}].path`, code: 'INVALID_VALUE', severity: 'error', message: 'provider.path 不能为空' });
      }
      if (p.auth?.header !== undefined && (p.auth.header.trim().length === 0 || !HEADER_NAME.test(p.auth.header))) {
        out.push({ path: `providers[${i}].auth.header`, code: 'INVALID_VALUE', severity: 'error', message: 'auth.header 必须是有效的 HTTP header 名' });
      }
      if (p.auth?.scheme !== undefined && hasInvalidHeaderValue(p.auth.scheme)) {
        out.push({ path: `providers[${i}].auth.scheme`, code: 'INVALID_VALUE', severity: 'error', message: 'auth.scheme 不能包含换行' });
      }
      for (const [key, value] of Object.entries(p.headers ?? {})) {
        if (isUnsafeObjectKey(key) || !HEADER_NAME.test(key) || hasInvalidHeaderValue(value)) {
          out.push({ path: `providers[${i}].headers.${key}`, code: 'INVALID_VALUE', severity: 'error', message: 'headers 包含无效或保留的 HTTP header 名或值' });
        }
      }
      for (const key of ['discover', 'embed', 'rerank', 'image'] as const) {
        const mapping = p[key];
        if (!mapping) continue;
        for (const field of ['path', 'readPath'] as const) {
          const value = mapping[field];
          if (value !== undefined && value.trim().length === 0) {
            // Endpoint mappings are only used by discover/embed/rerank/image;
            // keep chat usable while surfacing the malformed endpoint setting.
            out.push({ path: `providers[${i}].${key}.${field}`, code: 'INVALID_VALUE', severity: 'warning', message: `${key}.${field} 不能为空` });
          } else if (field === 'readPath' && value !== undefined && !isValidPathExpression(value)) {
            out.push({ path: `providers[${i}].${key}.${field}`, code: 'INVALID_VALUE', severity: 'warning', message: `${key}.${field} 不是合法的路径表达式` });
          }
        }
      }
      if (p.apiKey !== undefined && p.apiKeyEnv !== undefined) {
        out.push({ path: `providers[${i}]`, code: 'INVALID_VALUE', severity: 'warning', message: 'apiKey 与 apiKeyEnv 同时存在，优先 apiKey' });
      }
      for (const key of Object.keys(p.extraBody ?? {})) {
        if (PROTECTED_BODY_KEY_SET.has(key)) {
          out.push({ path: `providers[${i}].extraBody.${key}`, code: 'INVALID_VALUE', severity: 'error', message: `extraBody 不允许覆盖核心字段 ${key}` });
        } else if (isUnsafeObjectKey(key)) {
          out.push({ path: `providers[${i}].extraBody.${key}`, code: 'INVALID_VALUE', severity: 'error', message: `extraBody 不允许使用保留键 ${key}` });
        }
      }
    });
    const providerIds = new Set(this.raw.providers.map((provider) => provider.id));
    const familyIds = new Set<string>();
    (this.raw.families ?? []).forEach((f, i) => {
      if (familyIds.has(f.id)) {
        out.push({ path: `families[${i}].id`, code: 'DUPLICATE_ID', severity: 'error', message: `family id 重复：${f.id}` });
      }
      familyIds.add(f.id);
      if (f.provider !== undefined && !providerIds.has(f.provider)) {
        out.push({ path: `families[${i}].provider`, code: 'UNRESOLVED_REF', severity: 'error', message: `provider 不存在：${f.provider}` });
      }
      for (const pattern of f.match ?? []) {
        if (pattern.length === 0) {
          out.push({ path: `families[${i}].match`, code: 'INVALID_VALUE', severity: 'error', message: 'family.match 不能为空字符串' });
          continue;
        }
        if ((pattern.startsWith('^') || pattern.endsWith('$')) && !regexFor(pattern)) {
          out.push({ path: `families[${i}].match`, code: 'INVALID_VALUE', severity: 'error', message: `无效正则：${pattern}` });
        } else if (!pattern.startsWith('^') && !pattern.endsWith('$') && UNANCHORED_REGEX_META.test(pattern)) {
          out.push({ path: `families[${i}].match`, code: 'INVALID_VALUE', severity: 'warning', message: `match 模式按字面量前缀匹配，若要使用正则请加 ^ 或 $：${pattern}` });
        }
      }
    });
    this.raw.providers.forEach((p, i) => {
      if (p.family !== undefined && !familyIds.has(p.family)) {
        out.push({ path: `providers[${i}].family`, code: 'UNRESOLVED_REF', severity: 'error', message: `family 不存在：${p.family}` });
      }
    });
    const addresses = new Set<string>();
    (this.raw.models ?? []).forEach((m, i) => {
      if (addresses.has(m.id)) {
        out.push({ path: `models[${i}].id`, code: 'DUPLICATE_ID', severity: 'error', message: `model id 重复：${m.id}` });
      }
      addresses.add(m.id);
      if (m.provider !== undefined && !providerIds.has(m.provider)) {
        out.push({ path: `models[${i}].provider`, code: 'UNRESOLVED_REF', severity: 'error', message: `provider 不存在：${m.provider}` });
      }
      if (m.family !== undefined && !familyIds.has(m.family)) {
        out.push({ path: `models[${i}].family`, code: 'UNRESOLVED_REF', severity: 'error', message: `family 不存在：${m.family}` });
      }
      for (const alias of m.aliases ?? []) {
        if (addresses.has(alias)) {
          out.push({ path: `models[${i}].aliases`, code: 'DUPLICATE_ID', severity: 'warning', message: `别名重复：${alias}` });
        } else {
          addresses.add(alias);
        }
      }
    });
    (this.raw.families ?? []).forEach((f, i) => {
      if (f.baseUrl !== undefined && !isHttpUrl(f.baseUrl)) {
        out.push({ path: `families[${i}].baseUrl`, code: 'INVALID_URL', severity: 'error', message: 'baseUrl 必须是有效的 http/https URL' });
      } else if (f.baseUrl !== undefined && isInsecureRemoteHttp(f.baseUrl)) {
        out.push({ path: `families[${i}].baseUrl`, code: 'INVALID_URL', severity: 'warning', message: '远程 http:// 端点会明文发送凭据，建议使用 https' });
      }
      for (const key of Object.keys(f.extraBody ?? {})) {
        if (PROTECTED_BODY_KEY_SET.has(key)) {
          out.push({ path: `families[${i}].extraBody.${key}`, code: 'INVALID_VALUE', severity: 'error', message: `extraBody 不允许覆盖核心字段 ${key}` });
        } else if (isUnsafeObjectKey(key)) {
          out.push({ path: `families[${i}].extraBody.${key}`, code: 'INVALID_VALUE', severity: 'error', message: `extraBody 不允许使用保留键 ${key}` });
        }
      }
    });
    (this.raw.models ?? []).forEach((m, i) => {
      if (m.baseUrl !== undefined && !isHttpUrl(m.baseUrl)) {
        out.push({ path: `models[${i}].baseUrl`, code: 'INVALID_URL', severity: 'error', message: 'baseUrl 必须是有效的 http/https URL' });
      } else if (m.baseUrl !== undefined && isInsecureRemoteHttp(m.baseUrl)) {
        out.push({ path: `models[${i}].baseUrl`, code: 'INVALID_URL', severity: 'warning', message: '远程 http:// 端点会明文发送凭据，建议使用 https' });
      }
      if (m.upstream !== undefined && m.upstream.trim().length === 0) {
        out.push({ path: `models[${i}].upstream`, code: 'INVALID_VALUE', severity: 'error', message: 'model.upstream 不能为空' });
      }
      for (const key of Object.keys(m.extraBody ?? {})) {
        if (PROTECTED_BODY_KEY_SET.has(key)) {
          out.push({ path: `models[${i}].extraBody.${key}`, code: 'INVALID_VALUE', severity: 'error', message: `extraBody 不允许覆盖核心字段 ${key}` });
        } else if (isUnsafeObjectKey(key)) {
          out.push({ path: `models[${i}].extraBody.${key}`, code: 'INVALID_VALUE', severity: 'error', message: `extraBody 不允许使用保留键 ${key}` });
        }
      }
    });
    return out;
  }

  providers(): ProviderConfig[] {
    return this.raw.providers;
  }

  providerViews(): ProviderView[] {
    if (this.providerViewsCache) return this.providerViewsCache.slice();
    const singleProvider = this.singleProvider();
    this.providerViewsCache = this.raw.providers.map((p, index) => {
      const diagnostics: Diagnostic[] = [];
      const seen = new Set<string>();
      const add = (diagnostic: Diagnostic): void => {
        const key = `${diagnostic.path}\u0000${diagnostic.message}`;
        if (seen.has(key)) return;
        seen.add(key);
        diagnostics.push(diagnostic);
      };
      for (const diagnostic of this.globalDiagnostics) {
        if (diagnostic.path === `providers[${index}]` || diagnostic.path.startsWith(`providers[${index}].`)) add(diagnostic);
      }
      for (const diagnostic of this.providerEffective(p.id).diagnostics) add(diagnostic);
      const familyIds = new Set<string>();
      const familyIndexes = new Set<number>();
      (this.raw.families ?? []).forEach((family, familyIndex) => {
        if (family.provider !== p.id && (family.provider || singleProvider?.id !== p.id)) return;
        familyIds.add(family.id);
        familyIndexes.add(familyIndex);
      });
      for (const diagnostic of this.globalDiagnostics) {
        const match = /^families\[([^\]]+)\]/.exec(diagnostic.path);
        if (!match?.[1]) continue;
        const ref = match[1];
        if (familyIds.has(ref) || (/^\d+$/.test(ref) && familyIndexes.has(Number(ref)))) add(diagnostic);
      }
      for (const diagnostic of this.familyDiagnostics()) {
        const match = /^families\[([^\]]+)\]/.exec(diagnostic.path);
        if (match?.[1] && familyIds.has(match[1])) add(diagnostic);
      }
      return {
        id: p.id,
        ...(p.displayName ? { displayName: p.displayName } : {}),
        interfaceType: p.interfaceType,
        ...(p.baseUrl ? { baseUrl: redactUrl(p.baseUrl) } : {}),
        enabled: p.enabled !== false,
        ...(p.family ? { family: p.family } : {}),
        state: diagnostics.some((d) => d.severity === 'error') ? 'error' : 'ok',
        diagnostics,
      };
    });
    return this.providerViewsCache.slice();
  }

  private familyIndex(): FamilyConfig[] {
    return this.raw.families ?? [];
  }

  private modelProviderId(model: ModelConfig): string | undefined {
    if (model.provider) return model.provider;
    const family = model.family ? this.familyById.get(model.family) : undefined;
    return family?.provider;
  }

  /** Whether a model id or alias is declared without scanning the models list. */
  hasDeclaredAddress(name: string): boolean {
    return this.modelAddressIndex.has(name);
  }

  private bestFamilyFor(id: string): { family?: FamilyConfig; ambiguous: FamilyConfig[] } {
    const cached = this.familyMatchCache.get(id);
    if (cached) return cached;
    const match = bestFamily(this.familyIndex(), id);
    // Unknown ids can be attacker-controlled; bound the cache so a long-lived
    // client cannot grow it without limit.
    if (this.familyMatchCache.size >= 512) {
      const oldest = this.familyMatchCache.keys().next().value;
      if (oldest !== undefined) this.familyMatchCache.delete(oldest);
    }
    this.familyMatchCache.set(id, match);
    return match;
  }

  private declaredFor(name: string, hint?: string): {
    model?: ModelConfig;
    mismatch?: boolean;
  } {
    const matches = this.modelAddressIndex.get(name) ?? [];
    if (!hint) return { model: matches[0] };
    const exact = matches.find((model) => this.modelProviderId(model) === hint);
    if (exact) return { model: exact };
    // A model with no explicit provider can still be resolved through the
    // requested provider hint; models bound to another provider must not be.
    const unbound = matches.find((model) => this.modelProviderId(model) === undefined);
    if (unbound) return { model: unbound };
    return { mismatch: matches.length > 0 };
  }

  private splitAddress(value: string, hint?: string): { name: string; provider?: string } {
    if (hint) {
      return value.startsWith(`${hint}/`)
        ? { name: value.slice(hint.length + 1), provider: hint }
        : { name: value, provider: hint };
    }
    // Provider ids may themselves contain `/`; prefer the longest matching
    // prefix so `a/b/model` resolves provider `a/b`, not provider `a`.
    for (const providerId of this.providerIdsByLength) {
      if (value.startsWith(`${providerId}/`)) {
        return { name: value.slice(providerId.length + 1), provider: providerId };
      }
    }
    return { name: value };
  }

  private singleProvider(): ProviderConfig | undefined {
    if (this.singleProviderCache !== undefined) return this.singleProviderCache ?? undefined;
    let found: ProviderConfig | undefined;
    let enabled = 0;
    for (const provider of this.raw.providers) {
      if (provider.enabled === false) continue;
      enabled += 1;
      found = provider;
      if (enabled > 1) break;
    }
    this.singleProviderCache = enabled === 1 ? found ?? null : null;
    return this.singleProviderCache ?? undefined;
  }

  /** Provider-level effective config for endpoint discovery, independent of any model entry. */
  providerEffective(providerId: string): EffectiveModel {
    const cached = this.providerEffectiveCache.get(providerId);
    if (cached) return cached;
    const provider = this.providerById.get(providerId);
    if (!provider) throw new LLMError('INVALID_CONFIG', `provider 不存在：${providerId}`);
    const diagnostics: Diagnostic[] = [];
    const family = provider.family
      ? this.familyById.get(provider.family)
      : this.familyById.get('default');
    if (provider.family && !family) {
      diagnostics.push({
        path: `providers[${this.providerIndexById.get(provider.id) ?? this.raw.providers.indexOf(provider)}].family`,
        code: 'UNRESOLVED_REF',
        severity: 'error',
        message: `family 不存在：${provider.family}`,
      });
    }
    const effective = this.buildEffective(provider.id, undefined, family, provider, diagnostics);
    if (effective.diagnostics.some((diagnostic) => diagnostic.severity === 'error')) effective.state = 'error';
    if (this.providerEffectiveCache.size >= 256) {
      const oldest = this.providerEffectiveCache.keys().next().value;
      if (oldest !== undefined) this.providerEffectiveCache.delete(oldest);
    }
    this.providerEffectiveCache.set(providerId, effective);
    return effective;
  }

  /**
   * Validate family-level settings without relying on a sample model id that
   * matches `family.match`. Regex-only families previously escaped validation
   * because no literal probe could be derived from their pattern.
   */
  familyDiagnostics(): Diagnostic[] {
    if (this.familyDiagnosticsCache) return this.familyDiagnosticsCache.slice();
    const out: Diagnostic[] = [];
    for (const family of this.raw.families ?? []) {
      let provider = family.provider
        ? this.providerById.get(family.provider)
        : undefined;
      if (family.provider && !provider) continue;
      provider ??= this.singleProvider();
      if (!provider) continue;
      const diagnostics: Diagnostic[] = [];
      this.buildEffective(family.id, undefined, family, provider, diagnostics);
      const prefix = `families[${family.id}]`;
      for (const diagnostic of diagnostics) {
        if (diagnostic.path === prefix || diagnostic.path.startsWith(`${prefix}.`)) out.push(diagnostic);
      }
    }
    this.familyDiagnosticsCache = out;
    return out.slice();
  }

  /**
   * Resolve a discovered candidate as a provider-level draft when no declared
   * family matches its id. Chat can then use the provider defaults instead of
   * requiring a hand-written `families.match` entry for every discovered model.
   */
  resolveDiscovered(providerId: string, candidate: ModelCandidate): EffectiveModel {
    const provider = this.providerById.get(providerId);
    if (!provider) throw new LLMError('INVALID_CONFIG', `provider 不存在：${providerId}`);
    const effective = cloneEffective(this.providerEffective(providerId));
    effective.id = candidate.id;
    effective.upstream = candidate.id;
    if (candidate.contextWindow !== undefined &&
        Number.isSafeInteger(candidate.contextWindow) && candidate.contextWindow > 0) {
      effective.contextWindow = candidate.contextWindow;
    }
    if (candidate.maxOutput !== undefined &&
        Number.isSafeInteger(candidate.maxOutput) && candidate.maxOutput > 0) {
      effective.maxOutput = candidate.maxOutput;
    }
    effective.source = 'discovered';
    if (provider.enabled === false) {
      effective.diagnostics.push({
        path: `providers[${this.providerIndexById.get(provider.id) ?? this.raw.providers.indexOf(provider)}]`,
        code: 'INVALID_CONFIG',
        severity: 'error',
        message: `provider ${provider.id} 已停用`,
      });
      effective.state = 'error';
    }
    return effective;
  }

  resolve(idOrAddress: string, providerHint?: string): EffectiveModel {
    const key = `${providerHint ?? ''}\u0000${idOrAddress}`;
    const cached = this.resolveCache.get(key);
    if (cached) return cached;
    const effective = this.resolveUncached(idOrAddress, providerHint);
    if (this.resolveCache.size >= 512) {
      const oldest = this.resolveCache.keys().next().value;
      if (oldest !== undefined) this.resolveCache.delete(oldest);
    }
    this.resolveCache.set(key, effective);
    return effective;
  }

  private resolveUncached(idOrAddress: string, providerHint?: string): EffectiveModel {
    // An exact declared id/alias wins over provider/model address parsing. This
    // keeps OpenRouter-style ids containing `/` addressable without a hint.
    const exact = this.declaredFor(idOrAddress, providerHint);
    let name = idOrAddress;
    let hint = providerHint;
    if (!exact.model && !exact.mismatch) {
      const split = this.splitAddress(idOrAddress, providerHint);
      name = split.name;
      hint = split.provider;
    }

    const declaredLookup = exact.model || exact.mismatch ? exact : this.declaredFor(name, hint);
    const declared = declaredLookup.model;
    const diagnostics: Diagnostic[] = [];
    if (declaredLookup.mismatch) {
      diagnostics.push({
        path: `models[${name}]`,
        code: 'NO_MATCH',
        severity: 'error',
        message: `模型 ${name} 不属于 provider ${hint}`,
      });
    }
    if (declared?.enabled === false) {
      diagnostics.push({
        path: `models[${declared.id}]`,
        code: 'INVALID_CONFIG',
        severity: 'error',
        message: `模型 ${declared.id} 已停用`,
      });
    }

    let family: FamilyConfig | undefined;
    if (declared?.family) {
      family = this.familyById.get(declared.family);
      if (!family) diagnostics.push({ path: `models[${declared.id}]`, code: 'NO_MATCH', severity: 'error', message: `family 不存在：${declared.family}` });
    } else {
      let picked = this.bestFamilyFor(declared ? declared.id : name);
      // Allow a family pattern to target the full `provider/model` address
      // (e.g. Ollama local models) without breaking the stripped name lookup.
      if (!declared && hint && !picked.family && idOrAddress !== name) {
        const full = this.bestFamilyFor(idOrAddress);
        if (full.family) picked = full;
      }
      if (picked.ambiguous.length > 0) {
        diagnostics.push({
          path: `models[${declared?.id ?? name}]`,
          code: 'AMBIGUOUS_MATCH',
          severity: 'error',
          message: `家族匹配歧义（同等具体度）：${picked.ambiguous.map((f) => f.id).join(', ')}`,
        });
      }
      family = picked.family;
    }

    let provider: ProviderConfig | undefined;
    if (hint) {
      provider = this.providerById.get(hint);
      if (!provider) {
        diagnostics.push({ path: `models[${name}]`, code: 'UNRESOLVED_REF', severity: 'error', message: `provider 不存在：${hint}` });
      }
    }
    if (!provider && declared?.provider) {
      provider = this.providerById.get(declared.provider);
      if (!provider) {
        diagnostics.push({
          path: `models[${declared.id}]`,
          code: 'UNRESOLVED_REF',
          severity: 'error',
          message: `provider 不存在：${declared.provider}`,
        });
      }
    }
    const familyProviderId = family?.provider;
    if (!provider && familyProviderId) {
      provider = this.providerById.get(familyProviderId);
      if (!provider) {
        diagnostics.push({
          path: `families[${family?.id ?? ''}]`,
          code: 'UNRESOLVED_REF',
          severity: 'error',
          message: `provider 不存在：${familyProviderId}`,
        });
      }
    }
    if (!provider) provider = this.singleProvider();

    if (!provider) {
      const candidates = this.raw.providers.filter((p) => p.enabled !== false).map((p) => p.id);
      const multiple = enabledCount(this.raw.providers) > 1;
      diagnostics.push({
        path: `models[${name}]`,
        code: multiple ? 'AMBIGUOUS_MATCH' : 'NO_MATCH',
        severity: 'error',
        message:
          multiple
            ? `模型 ${name} 无法确定端点，请写成 provider/model 或在请求里指定 provider（候选：${candidates.join(', ')}）`
            : `没有可用端点，或模型 ${name} 未命中任何 family.match`,
      });
    } else if (provider.enabled === false) {
      diagnostics.push({
        path: `providers[${this.providerIndexById.get(provider.id) ?? this.raw.providers.indexOf(provider)}]`,
        code: 'INVALID_CONFIG',
        severity: 'error',
        message: `provider ${provider.id} 已停用`,
      });
    }

    if (!family) {
      const fallback = provider?.family
        ? this.familyById.get(provider.family)
        : this.familyById.get('default');
      if (fallback) family = fallback;
      else if (declared && !declared.family) {
        diagnostics.push({
          path: `models[${declared.id}]`,
          code: 'NO_MATCH',
          severity: 'warning',
          message: `模型 ${declared.id} 未绑定 family，使用 provider/model 自身配置；如需继承请声明 family`,
        });
      } else if (!declared && !provider) {
        diagnostics.push({ path: `models[${name}]`, code: 'NO_MATCH', severity: 'error', message: `模型 ${name} 未命中任何家族` });
      } else if (!declared && !this.familyById.has('default')) {
        diagnostics.push({
          path: `models[${name}]`,
          code: 'NO_MATCH',
          severity: 'error',
          message: `模型 ${name} 未命中任何 family.match，且没有 default 家族`,
        });
      }
    }

    if (!provider) {
      throw new LLMError('UNKNOWN_MODEL', diagnostics.map((d) => d.message).join('; ') || `未知模型：${name}`);
    }

    const effective = this.buildEffective(name, declared, family, provider, diagnostics);
    if (effective.diagnostics.some((d) => d.severity === 'error')) effective.state = 'error';
    return effective;
  }

  private strictCapabilityDiagnostics(
    interfaceType: InterfaceType,
    capabilities: Capabilities,
    caching: EffectiveModel['caching'],
    entryPath: string,
    diagnostics: Diagnostic[],
  ): void {
    if (capabilities.deferLoading && (interfaceType === 'openai-responses' || interfaceType === 'gemini-generate-content')) {
      diagnostics.push({ path: `${entryPath}.capabilities.deferLoading`, code: 'UNSUPPORTED_FEATURE', severity: 'error', message: `deferLoading 不适用于 ${interfaceType}` });
    }
    if (caching === 'explicit' && interfaceType !== 'anthropic-messages') {
      diagnostics.push({ path: `${entryPath}.caching`, code: 'UNSUPPORTED_FEATURE', severity: 'error', message: 'explicit 缓存断点只在 anthropic-messages 上可用' });
    }
    if (capabilities.outputConfigEffort && interfaceType !== 'anthropic-messages') {
      diagnostics.push({ path: `${entryPath}.capabilities.outputConfigEffort`, code: 'UNSUPPORTED_FEATURE', severity: 'error', message: 'outputConfigEffort 只属于 anthropic-messages' });
    }
    if (capabilities.thinkingStyle === 'enable_thinking' || capabilities.thinkingStyle === 'effort_only') {
      if (interfaceType === 'anthropic-messages') {
        diagnostics.push({ path: `${entryPath}.capabilities.thinkingStyle`, code: 'UNSUPPORTED_FEATURE', severity: 'error', message: `${capabilities.thinkingStyle} 不是 Messages 的思考形态` });
      }
    }
    if (capabilities.thinkingStyle === 'enable_thinking' && interfaceType === 'gemini-generate-content') {
      diagnostics.push({ path: `${entryPath}.capabilities.thinkingStyle`, code: 'UNSUPPORTED_FEATURE', severity: 'error', message: 'enable_thinking 不是 Gemini generateContent 的思考形态' });
    }
    if (capabilities.thinkingStyle === 'extended' || capabilities.thinkingStyle === 'adaptive') {
      if (interfaceType === 'openai-chat-completions') {
        diagnostics.push({ path: `${entryPath}.capabilities.thinkingStyle`, code: 'UNSUPPORTED_FEATURE', severity: 'error', message: `${capabilities.thinkingStyle} 不是 chat-completions 的思考形态` });
      }
    }
    if (capabilities.parallelToolCalls === false && interfaceType !== 'openai-chat-completions') {
      diagnostics.push({ path: `${entryPath}.capabilities.parallelToolCalls`, code: 'UNSUPPORTED_FEATURE', severity: 'error', message: 'parallelToolCalls 开关只在 chat-completions 上可用' });
    }
    const thinkingModes = capabilities.thinking ?? [];
    const effortModes = Array.isArray(capabilities.effort) ? capabilities.effort : [];
    const capabilityPath = `${entryPath}.capabilities`;
    if (thinkingModes.length > 0 && !capabilities.thinkingStyle) {
      diagnostics.push({ path: `${capabilityPath}.thinking`, code: 'INVALID_VALUE', severity: 'error', message: '声明了 thinking 但没有 thinkingStyle，思考模式不会下发' });
    }
    if (effortModes.length > 0 && !capabilities.thinkingStyle) {
      diagnostics.push({ path: `${capabilityPath}.effort`, code: 'INVALID_VALUE', severity: 'error', message: '声明了 effort 但没有 thinkingStyle，effort 不会下发' });
    }
    if (capabilities.thinkingStyle === 'effort_only' && thinkingModes.length > 0) {
      diagnostics.push({ path: `${capabilityPath}.thinking`, code: 'INVALID_VALUE', severity: 'error', message: 'effort_only 只消费 effort，不消费 thinking' });
    }
    if (capabilities.thinkingStyle === 'fixed' && thinkingModes.includes('disabled')) {
      diagnostics.push({ path: `${capabilityPath}.thinking`, code: 'INVALID_VALUE', severity: 'error', message: 'fixed 思考形态不支持 disabled' });
    }
    if (interfaceType === 'openai-responses' && thinkingModes.length > 0) {
      diagnostics.push({ path: `${capabilityPath}.thinking`, code: 'UNSUPPORTED_FEATURE', severity: 'error', message: 'Responses 不支持 request.thinking，请使用 effort' });
    }
    if (interfaceType === 'openai-chat-completions' && capabilities.thinkingStyle === 'thinking' && thinkingModes.includes('adaptive')) {
      diagnostics.push({ path: `${capabilityPath}.thinking`, code: 'UNSUPPORTED_FEATURE', severity: 'error', message: 'chat-completions 的 thinking 形态不支持 adaptive' });
    }
    if (interfaceType === 'anthropic-messages' && capabilities.thinkingStyle === 'thinking' &&
        effortModes.length > 0 && !capabilities.outputConfigEffort) {
      diagnostics.push({ path: `${capabilityPath}.effort`, code: 'UNSUPPORTED_FEATURE', severity: 'error', message: 'Anthropic thinking 形态需要 outputConfigEffort 才能下发 effort' });
    }
    if (capabilities.responsesEncryptedReplay && interfaceType !== 'openai-responses') {
      diagnostics.push({ path: `${entryPath}.capabilities.responsesEncryptedReplay`, code: 'UNSUPPORTED_FEATURE', severity: 'error', message: 'responsesEncryptedReplay 只属于 openai-responses' });
    }
    if (capabilities.persistentReasoning && interfaceType !== 'openai-responses') {
      diagnostics.push({ path: `${entryPath}.capabilities.persistentReasoning`, code: 'UNSUPPORTED_FEATURE', severity: 'error', message: 'persistentReasoning 只属于 openai-responses' });
    }
    if (capabilities.background && interfaceType !== 'openai-responses') {
      diagnostics.push({ path: `${entryPath}.capabilities.background`, code: 'UNSUPPORTED_FEATURE', severity: 'error', message: 'background 只属于 openai-responses' });
    }
    if (capabilities.reasoningModes?.length && interfaceType !== 'openai-responses') {
      diagnostics.push({ path: `${entryPath}.capabilities.reasoningModes`, code: 'UNSUPPORTED_FEATURE', severity: 'error', message: 'reasoningModes 只在 openai-responses 上可用' });
    }
    if (capabilities.serviceTiers?.length && interfaceType !== 'openai-responses' && interfaceType !== 'openai-chat-completions') {
      diagnostics.push({ path: `${entryPath}.capabilities.serviceTiers`, code: 'UNSUPPORTED_FEATURE', severity: 'error', message: 'serviceTiers 只在 OpenAI 协议上可用' });
    }
  }

  private buildEffective(
    name: string,
    model: ModelConfig | undefined,
    family: FamilyConfig | undefined,
    provider: ProviderConfig,
    diagnostics: Diagnostic[],
  ): EffectiveModel {
    const interfaceType = model?.interfaceType ?? family?.interfaceType ?? provider.interfaceType;
    const force = model?.force ?? family?.force ?? provider.force ?? this.raw.force ?? false;
    const auth = provider.auth;
    const baseUrl = model?.baseUrl ?? family?.baseUrl ?? provider.baseUrl ?? DEFAULT_BASE_URL[interfaceType];
    const caching = model?.caching ?? family?.caching ?? provider.caching ?? this.raw.defaults?.caching ?? 'auto';
    const maxTokensField = pickCompat(
      model?.compat?.maxTokensField,
      family?.compat?.maxTokensField,
      provider.compat?.maxTokensField,
    );
    const compat = {
      systemPrompt: model?.compat?.systemPrompt ?? family?.compat?.systemPrompt ?? provider.compat?.systemPrompt ??
        (interfaceType === 'openai-chat-completions' ? 'message' : 'field'),
      ...(maxTokensField !== undefined ? { maxTokensField } : {}),
      omitMaxTokens: model?.compat?.omitMaxTokens ?? family?.compat?.omitMaxTokens ?? provider.compat?.omitMaxTokens ?? false,
      toolPairing: model?.compat?.toolPairing ?? family?.compat?.toolPairing ?? provider.compat?.toolPairing ?? 'error',
      terminalEvent: model?.compat?.terminalEvent ?? family?.compat?.terminalEvent ?? provider.compat?.terminalEvent ?? 'required',
      toolImages: model?.compat?.toolImages ?? family?.compat?.toolImages ?? provider.compat?.toolImages ?? 'inline',
      toolErrorField: model?.compat?.toolErrorField ?? family?.compat?.toolErrorField ?? provider.compat?.toolErrorField ?? false,
    } as EffectiveModel['compat'];
    const capabilities = mergeMaps<Capabilities>(family?.capabilities, model?.capabilities);
    const defaults = mergeDefaults(family?.defaults, model?.defaults);
    const fieldMap = mergeMaps(provider.fieldMap, family?.fieldMap, model?.fieldMap) as Record<string, string>;
    const extraBody = mergeMaps(provider.extraBody, family?.extraBody, model?.extraBody);
    const toolFields = mergeMaps(provider.toolFields, family?.toolFields, model?.toolFields);
    const messageFields = mergeMaps(provider.messageFields, family?.messageFields, model?.messageFields);
    const mappingPath = this.entryPath(model, family, provider);
    for (const [field, target] of Object.entries(fieldMap)) {
      const reason = fieldMappingError(field, target, interfaceType);
      if (reason) {
        diagnostics.push({
          path: `${mappingPath}.fieldMap.${field}`,
          code: 'INVALID_VALUE',
          severity: 'error',
          message: `fieldMap.${field} ${reason}`,
        });
      }
    }
    const maxTokensTarget = compat.maxTokensField;
    if (maxTokensTarget !== undefined) {
      const reason = fieldMappingError('maxTokens', maxTokensTarget, interfaceType);
      if (reason) {
        diagnostics.push({
          path: `${mappingPath}.compat.maxTokensField`,
          code: 'INVALID_VALUE',
          severity: 'error',
          message: `maxTokensField ${reason}`,
        });
      }
    }
    for (const key of Object.keys(toolFields)) {
      if (isToolCoreKey(key)) {
        diagnostics.push({
          path: `${mappingPath}.toolFields.${key}`,
          code: 'INVALID_VALUE',
          severity: 'error',
          message: `toolFields 不能覆盖工具核心字段 ${key}`,
        });
      }
    }
    const maxConcurrent = provider.maxConcurrent ?? this.raw.defaults?.maxConcurrent;
    const maxBufferedEvents = provider.maxBufferedEvents ?? this.raw.defaults?.maxBufferedEvents ?? 100_000;
    const maxBufferedBytes = provider.maxBufferedBytes ?? this.raw.defaults?.maxBufferedBytes ?? DEFAULT_MAX_BUFFERED_BYTES;

    const effective: EffectiveModel = {
      id: model?.id ?? name,
      upstream: model?.upstream ?? model?.id ?? name,
      provider,
      providerId: provider.id,
      force,
      interfaceType,
      baseUrl,
      ...(provider.path ? { path: provider.path } : {}),
      ...(provider.query ? { query: provider.query } : {}),
      headers: { ...(provider.headers ?? {}) },
      auth: {
        header: auth?.header ?? DEFAULT_AUTH[interfaceType].header,
        scheme: auth?.scheme ?? DEFAULT_AUTH[interfaceType].scheme,
        ...(auth?.env ?? provider.apiKeyEnv ? { env: auth?.env ?? provider.apiKeyEnv } : {}),
      },
      ...(provider.apiKey ? { apiKey: provider.apiKey } : {}),
      ...(provider.apiKeyEnv ? { apiKeyEnv: provider.apiKeyEnv } : {}),
      caching,
      includeUsage: provider.includeUsage ?? false,
      extraBody: extraBody as Record<string, unknown>,
      toolFields: toolFields as Record<string, unknown>,
      messageFields: messageFields as Record<string, unknown>,
      fieldMap,
      compat,
      contextWindow: model?.contextWindow ?? family?.contextWindow ?? this.raw.defaults?.contextWindow ?? 256_000,
      maxOutput: model?.maxOutput ?? family?.maxOutput ?? this.raw.defaults?.maxOutput ?? 65_536,
      defaults,
      capabilities,
      connectTimeoutMs: provider.connectTimeoutMs ?? this.raw.defaults?.connectTimeoutMs ?? 30_000,
      streamIdleTimeoutMs: provider.streamIdleTimeoutMs ?? this.raw.defaults?.streamIdleTimeoutMs ?? 300_000,
      bodyIdleTimeoutMs: provider.bodyIdleTimeoutMs ?? this.raw.defaults?.bodyIdleTimeoutMs ?? provider.streamIdleTimeoutMs ?? this.raw.defaults?.streamIdleTimeoutMs ?? 300_000,
      maxEventBytes: provider.maxEventBytes ?? this.raw.defaults?.maxEventBytes ?? DEFAULT_MAX_EVENT_BYTES,
      maxResponseBytes: provider.maxResponseBytes ?? this.raw.defaults?.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES,
      ...(maxConcurrent !== undefined ? { maxConcurrent } : {}),
      maxBufferedEvents,
      maxBufferedBytes,
      retry: {
        maxAttempts: provider.retry?.maxAttempts ?? this.raw.defaults?.retry?.maxAttempts ?? 3,
        statuses: provider.retry?.statuses ?? this.raw.defaults?.retry?.statuses ?? [429, 500, 502, 503, 504],
        networkErrors: provider.retry?.networkErrors ?? this.raw.defaults?.retry?.networkErrors ?? false,
      },
      ...(provider.discover ? { discover: provider.discover } : {}),
      errors: { ...(provider.errors ?? {}) },
      ...(family ? { family } : {}),
      ...(model ? { model } : {}),
      source: model ? 'model' : family ? 'family' : 'provider',
      state: 'ok',
      diagnostics,
    };

    // Unsupported capability declarations are allowed by default. They are
    // rejected only when a request actually needs them; `strictCapabilities`
    // restores the opt-in config-time diagnostics.
    if (this.strictCapabilities) {
      this.strictCapabilityDiagnostics(interfaceType, capabilities, caching, this.entryPath(model, family, provider), diagnostics);
    }
    if (interfaceType === 'anthropic-messages' && capabilities.modalities?.includes('audio')) {
      diagnostics.push({
        path: `${this.entryPath(model, family, provider)}.capabilities.modalities`,
        code: 'UNSUPPORTED_FEATURE',
        severity: 'error',
        message: 'Anthropic Messages 不支持音频输入',
      });
    }
    if (compat.omitMaxTokens && interfaceType === 'anthropic-messages') {
      diagnostics.push({ path: `${this.entryPath(model, family, provider)}.compat.omitMaxTokens`, code: 'UNSUPPORTED_FEATURE', severity: 'error', message: 'Anthropic Messages 必须发送 max_tokens，omitMaxTokens 不适用' });
    }
    const providerIndex = this.providerIndexById.get(provider.id) ?? this.raw.providers.indexOf(provider);
    const familyIndex = family ? (this.familyIndexById.get(family.id) ?? (this.raw.families ?? []).indexOf(family)) : -1;
    const modelIndex = model ? (this.modelIndexById.get(model.id) ?? (this.raw.models ?? []).indexOf(model)) : -1;
    const prefixes = [
      `providers[${providerIndex}]`,
      ...(familyIndex >= 0 ? [`families[${familyIndex}]`] : []),
      ...(modelIndex >= 0 ? [`models[${modelIndex}]`] : []),
    ];
    for (const global of this.globalDiagnostics) {
      if (!prefixes.some((prefix) => global.path === prefix || global.path.startsWith(`${prefix}.`))) continue;
      if (!diagnostics.some((d) => d.path === global.path && d.message === global.message)) diagnostics.push(global);
    }
    return effective;
  }

  private entryPath(model: ModelConfig | undefined, family: FamilyConfig | undefined, provider: ProviderConfig): string {
    if (model) return `models[${model.id}]`;
    if (family) return `families[${family.id}]`;
    return `providers[${provider.id}]`;
  }

  private errorModelView(model: ModelConfig, cause: unknown): ModelView {
    return {
      id: model.id,
      provider: model.provider ?? '',
      force: model.force ?? this.raw.force ?? false,
      upstream: model.upstream ?? model.id,
      interfaceType: model.interfaceType ?? 'openai-chat-completions',
      contextWindow: model.contextWindow ?? 0,
      maxOutput: model.maxOutput ?? 0,
      capabilities: model.capabilities ?? {},
      defaults: model.defaults ?? {},
      caching: model.caching ?? 'auto',
      enabled: model.enabled !== false,
      source: 'model',
      state: 'error',
      diagnostics: [{ path: `models[${model.id}]`, code: 'INVALID_CONFIG', severity: 'error', message: (cause as Error).message }],
    };
  }

  views(): ModelView[] {
    if (this.viewsCache) return this.viewsCache.slice();
    const out: ModelView[] = [];
    for (const m of this.raw.models ?? []) {
      try {
        const effective = this.resolve(m.id, m.provider);
        out.push(toView(effective));
      } catch (cause) {
        out.push(this.errorModelView(m, cause));
      }
    }
    this.viewsCache = out;
    return out.slice();
  }

  modelView(id: string, provider?: string): ModelView | undefined {
    const exact = this.declaredFor(id, provider);
    let name = id;
    let hint = provider;
    if (!exact.model && !exact.mismatch) {
      const split = this.splitAddress(id, provider);
      name = split.name;
      hint = split.provider;
    }
    const declaredLookup = exact.model || exact.mismatch ? exact : this.declaredFor(name, hint);
    if (provider && declaredLookup.mismatch) return undefined;
    const declared = declaredLookup.model;
    try {
      const effective = this.resolve(name, hint);
      return toView(effective);
    } catch (cause) {
      if (!declared) return undefined;
      return this.errorModelView(declared, cause);
    }
  }

  describe(): unknown {
    return redact(this.raw);
  }
}

function enabledCount(providers: ProviderConfig[]): number {
  return providers.filter((p) => p.enabled !== false).length;
}

export function toView(effective: EffectiveModel): ModelView {
  return {
    id: effective.id,
    provider: effective.providerId,
    force: effective.force,
    upstream: effective.upstream,
    interfaceType: effective.interfaceType,
    contextWindow: effective.contextWindow,
    maxOutput: effective.maxOutput,
    capabilities: effective.capabilities,
    defaults: effective.defaults,
    caching: effective.caching,
    enabled: effective.provider.enabled !== false && effective.model?.enabled !== false,
    source: effective.source,
    state: effective.state,
    diagnostics: effective.diagnostics,
  };
}

/* --------------------------------------------------------------- redaction */

function maskSecret(value: string): string {
  return value.length === 0 ? '' : '••••••';
}

function isSecretKey(key: string): boolean {
  const normalized = key.replace(/[-_\s]/g, '').toLowerCase();
  // Config authors commonly use plural keys (`apiKeys`, `tokens`,
  // `credentials`). Normalize those before suffix matching so nested secrets
  // are masked by key context rather than by value shape.
  const singular = normalized.endsWith('s') && !normalized.endsWith('ss')
    ? normalized.slice(0, -1)
    : normalized;
  // Configuration fields such as `fieldMap.maxTokens` are not credentials.
  if (normalized.startsWith('max') && singular.endsWith('token')) return false;
  return singular === 'authorization' ||
    singular.endsWith('authorization') ||
    singular === 'cookie' ||
    singular.endsWith('cookie') ||
    singular === 'apikey' ||
    singular.endsWith('apikey') ||
    singular === 'accesstoken' ||
    singular.endsWith('accesstoken') ||
    singular === 'refreshtoken' ||
    singular.endsWith('refreshtoken') ||
    singular === 'token' ||
    singular.endsWith('token') ||
    singular === 'secret' ||
    singular.endsWith('secret') ||
    singular === 'password' ||
    singular.endsWith('password') ||
    singular.endsWith('passwd') ||
    singular.endsWith('privatekey') ||
    singular.endsWith('credential') ||
    singular === 'sig' ||
    singular.endsWith('signature') ||
    singular.endsWith('key');
}

function redactUrl(value: string): string {
  try {
    const url = new URL(value);
    let changed = false;
    if (url.username) {
      url.username = '••••';
      changed = true;
    }
    if (url.password) {
      url.password = '••••';
      changed = true;
    }
    for (const key of [...url.searchParams.keys()]) {
      if (!isSecretKey(key)) continue;
      const current = url.searchParams.get(key);
      if (current === null) continue;
      url.searchParams.set(key, maskSecret(current));
      changed = true;
    }
    return changed ? url.toString() : value;
  } catch {
    // Keep an invalid baseUrl editable, but still mask credentials/query
    // secrets that a user may have pasted into it.
    const userinfo = value.replace(/(\/\/)([^/?#@\s]+)@/, '$1••••@');
    return userinfo.replace(/([?&])([^=&#\s]+)=([^&#\s]*)/g, (match, prefix, key, secret) =>
      isSecretKey(key) ? `${prefix}${key}=${maskSecret(secret)}` : match,
    );
  }
}

function redactValue(value: unknown, secretContext = false): void {
  if (Array.isArray(value)) {
    for (let index = 0; index < value.length; index += 1) {
      const item = value[index];
      if (typeof item === 'string' && secretContext && item.length > 0) {
        value[index] = maskSecret(item);
      } else {
        redactValue(item, secretContext);
      }
    }
    return;
  }
  if (value === null || typeof value !== 'object') return;
  const record = value as Record<string, unknown>;
  for (const [key, child] of Object.entries(record)) {
    const secret = secretContext || isSecretKey(key);
    if (typeof child === 'string') {
      if (secret && child.length > 0) record[key] = maskSecret(child);
      else if (key.toLowerCase() === 'baseurl') record[key] = redactUrl(child);
    } else {
      redactValue(child, secret);
    }
  }
}

function redact(value: unknown): unknown {
  const clone = structuredClone(value);
  redactValue(clone);
  return clone;
}
