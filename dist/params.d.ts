import type { EffectiveModel } from './config.ts';
import type { ChatRequest, ReasoningMode, ServiceTier } from './types.ts';
export declare const PROTECTED_BODY_KEYS: string[];
export declare const CORE_BODY_KEYS: string[];
export declare function isUnsafeObjectKey(key: string): boolean;
/**
 * Merge configured message extras without allowing them to replace wire fields
 * such as role/content/parts/type/call_id. Unknown fields still pass through.
 */
export declare function mergeMessageFields(fields: Record<string, unknown>, core?: Record<string, unknown>): Record<string, unknown>;
export declare function isToolCoreKey(key: string): boolean;
export declare function mergeToolFields(fields: Record<string, unknown>, core?: Record<string, unknown>): Record<string, unknown>;
/**
 * Field mappings are an escape hatch for vendor renames, not a way to replace
 * wire-owned fields. Returning a reason lets ConfigState surface a config-time
 * error instead of corrupting the request body at runtime.
 */
export declare function fieldMappingError(field: string, target: string | undefined, interfaceType?: string): string | undefined;
export declare function isPresent(value: unknown): boolean;
/** Request + capability must both opt in; force bypasses only the declaration check. */
export declare function reasoningModeValue(effective: EffectiveModel, request: ChatRequest): ReasoningMode | undefined;
/** Request + capability must both opt in; force bypasses only the declaration check. */
export declare function serviceTierValue(effective: EffectiveModel, request: ChatRequest): ServiceTier | undefined;
export declare function resolveApiKey(effective: EffectiveModel, env: Record<string, string | undefined> | undefined): string | undefined;
export declare function buildHeaders(effective: EffectiveModel, apiKey: string | undefined, extraHeaders?: Record<string, string>): Record<string, string>;
/** Request keys that are not normalized: forwarded verbatim. */
export declare function passthrough(request: ChatRequest): Record<string, unknown>;
/**
 * Merge order: static extraBody -> protocol core body -> request passthrough -> request.extra.
 * A request value always wins over a static default; core keys can only be written by the library.
 */
export declare function mergeBody(effective: EffectiveModel, request: ChatRequest, core: Record<string, unknown>): Record<string, unknown>;
/**
 * Request values always win. Configured defaults are applied only when
 * `defaults.apply` is explicitly true; Anthropic's required `max_tokens` has
 * its own maxOutput fallback in the adapter.
 */
export declare function maxTokensValue(effective: EffectiveModel, request: ChatRequest): number | undefined;
export declare function maxTokensField(effective: EffectiveModel): string;
export declare function samplingBody(effective: EffectiveModel, request: ChatRequest): Record<string, unknown>;
/** Whether Anthropic per-message/top-level `output_config.effort` can be sent. */
export declare function supportsOutputConfigEffort(effective: EffectiveModel): boolean;
export declare function applyThinking(effective: EffectiveModel, request: ChatRequest, target: 'openai-chat-completions' | 'anthropic-messages'): {
    openai?: Record<string, unknown>;
    anthropic?: Record<string, unknown>;
};
//# sourceMappingURL=params.d.ts.map