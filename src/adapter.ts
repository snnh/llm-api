import type { EffectiveModel } from './config.ts';
import type { ChatRequest, LLMEvent, NormalizedChatRequest, StopReason, Usage, VideoPart } from './types.ts';
import { classifyStatus, readResponseText, type RequestSpec, type StreamHandle } from './transport.ts';

export interface AdapterContext {
  effective: EffectiveModel;
  request: NormalizedChatRequest;
  stream: boolean;
  env?: Record<string, string | undefined> | undefined;
  fetch?: typeof fetch | undefined;
  signal?: AbortSignal | undefined;
  onRawEvent?: ((raw: string) => void) | undefined;
}

export type Emit = (event: LLMEvent) => void;

export interface Adapter {
  run(ctx: AdapterContext, emit: Emit): Promise<void>;
}

/** Shared request-spec construction for the four wire adapters (POST by default). */
export function transportSpec(
  effective: EffectiveModel,
  ctx: Pick<AdapterContext, 'fetch' | 'signal'>,
  url: string,
  headers: Record<string, string>,
  body: unknown,
  method: 'POST' | 'GET' = 'POST',
) {
  return {
    url,
    method,
    headers,
    body,
    streamIdleTimeoutMs: effective.streamIdleTimeoutMs,
    bodyIdleTimeoutMs: effective.bodyIdleTimeoutMs,
    connectTimeoutMs: effective.connectTimeoutMs,
    maxEventBytes: effective.maxEventBytes,
    maxResponseBytes: effective.maxResponseBytes,
    retry: effective.retry,
    provider: effective.providerId,
    model: effective.id,
    errors: effective.errors,
    ...(ctx.fetch ? { fetch: ctx.fetch } : {}),
    ...(ctx.signal ? { signal: ctx.signal } : {}),
  };
}

export const EMPTY_USAGE: Usage = { inputTokens: 0, outputTokens: 0, cacheRead: 0, cacheWrite: 0 };

/** Collapse the stable `system` prefix and dynamic `systemSuffix` into one string. */
export function systemText(request: ChatRequest): string | undefined {
  const base = request.system ?? '';
  const suffix = request.systemSuffix?.trim() ?? '';
  const text = [base, suffix].filter(Boolean).join('\n\n');
  return text || undefined;
}

/**
 * A streaming request can be answered with a non-SSE JSON body (for example a
 * gateway that ignores `stream: true`). Read and parse that fallback once.
 */
export async function readNonSseJson(
  handle: StreamHandle,
  spec: RequestSpec,
): Promise<{ json: unknown; text: string }> {
  let text = '';
  try {
    text = await readResponseText(handle.response, spec);
  } finally {
    handle.close();
  }
  try {
    return { json: JSON.parse(text) as unknown, text };
  } catch {
    throw classifyStatus(handle.response.status, text, { ...spec });
  }
}

export function joinUrl(baseUrl: string, path: string | undefined, fallback: string, query?: Record<string, string>): string {
  const suffix = path ?? fallback;
  // Keep the endpoint path before any query/fragment carried by baseUrl.
  // Naive concatenation turns `/v1?x=1` into `/v1?x=1/chat/completions`.
  const baseHash = baseUrl.indexOf('#');
  const baseWithoutHash = baseHash >= 0 ? baseUrl.slice(0, baseHash) : baseUrl;
  const fragment = baseHash >= 0 ? baseUrl.slice(baseHash) : '';
  const baseQueryIndex = baseWithoutHash.indexOf('?');
  const basePath = (baseQueryIndex >= 0 ? baseWithoutHash.slice(0, baseQueryIndex) : baseWithoutHash).replace(/\/+$/, '');
  const baseQuery = baseQueryIndex >= 0 ? baseWithoutHash.slice(baseQueryIndex + 1) : '';

  const suffixHash = suffix.indexOf('#');
  const suffixWithoutHash = suffixHash >= 0 ? suffix.slice(0, suffixHash) : suffix;
  const suffixFragment = suffixHash >= 0 ? suffix.slice(suffixHash) : '';
  const suffixQueryIndex = suffixWithoutHash.indexOf('?');
  const suffixPath = suffixQueryIndex >= 0 ? suffixWithoutHash.slice(0, suffixQueryIndex) : suffixWithoutHash;
  const suffixQuery = suffixQueryIndex >= 0 ? suffixWithoutHash.slice(suffixQueryIndex + 1) : '';

  let url = basePath + (suffixPath.startsWith('/') ? suffixPath : `/${suffixPath}`);
  const queries = [baseQuery, suffixQuery, query && Object.keys(query).length > 0 ? new URLSearchParams(query).toString() : '']
    .filter(Boolean);
  if (queries.length > 0) url += `?${queries.join('&')}`;
  url += suffixFragment || fragment;
  return url;
}

export function mapStopReason(reason: string | null | undefined): StopReason {
  switch (reason) {
    case 'stop':
    case 'end_turn':
    case 'stop_sequence':
      return 'end_turn';
    case 'length':
    case 'max_tokens':
    case 'model_context_window_exceeded':
      return 'max_tokens';
    case 'tool_calls':
    case 'function_call':
    case 'tool_use':
      return 'tool_use';
    case 'pause_turn':
      return 'pause_turn';
    case 'content_filter':
    case 'refusal':
      return 'refusal';
    default:
      return reason ? 'error' : 'end_turn';
  }
}

export function str(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

export function num(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

export function obj(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;
}

/** Extract a human-readable error from a 200 response envelope. */
export function errorEnvelope(value: unknown): string | undefined {
  const root = obj(value);
  if (!root) return undefined;
  if (typeof root.error === 'string' && root.error.length > 0) return root.error;
  const error = obj(root.error);
  if (error) {
    const message = str(error.message) ?? str(error.msg);
    if (message) return message;
    return str(error.code) ?? str(error.type) ?? '上游返回错误';
  }
  const base = obj(root.base_resp);
  if (base) {
    const code = num(base.status_code) ?? (typeof base.status_code === 'string' ? Number(base.status_code) : undefined);
    if (code !== undefined && Number.isFinite(code) && code !== 0) return str(base.status_msg) ?? `上游错误码 ${code}`;
  }
  return undefined;
}

/** Parse a base64 `data:` URL; returns undefined for non-data URLs or malformed values. */
export function parseBase64DataUrl(value: string): { mediaType: string; data: string } | undefined {
  const match = /^data:([^,]*);base64,([\s\S]+)$/i.exec(value);
  if (!match?.[1] || !match[2]) return undefined;
  const mediaType = match[1].split(';', 1)[0]?.trim();
  if (!mediaType) return undefined;
  return { mediaType, data: match[2] };
}

/** Accept either raw base64 or an already-prefixed image data URL. */
export function imageData(part: { data: string; mediaType: string }): { mediaType: string; data: string } {
  return parseBase64DataUrl(part.data) ?? { mediaType: part.mediaType, data: part.data };
}

/** OpenAI-style `video_url` value: URLs pass through, raw bytes become a data URL. */
export function videoUrl(part: VideoPart): string {
  return 'url' in part ? part.url : `data:${part.mediaType};base64,${part.data}`;
}

/** Chat Completions input_audio.format accepts only wav/mp3. */
export function audioFormat(mediaType: string): 'wav' | 'mp3' | undefined {
  switch (mediaType.toLowerCase()) {
    case 'audio/wav':
    case 'audio/x-wav':
      return 'wav';
    case 'audio/mpeg':
    case 'audio/mp3':
      return 'mp3';
    default:
      return undefined;
  }
}

/** Resolve a user-facing quality key through the model's configured mapping. */
export function resolveVideoQuality(effective: EffectiveModel, quality: string | undefined): string | undefined {
  if (!quality) return undefined;
  const map = effective.capabilities.videoQuality;
  return map && Object.prototype.hasOwnProperty.call(map, quality) ? map[quality] : quality;
}

/** MiniMax/Anthropic-style per-video options (`fps` + `detail`). */
export function videoDetailOptions(effective: EffectiveModel, part: VideoPart): { fps?: number; detail?: string } {
  const detail = resolveVideoQuality(effective, part.quality);
  return {
    ...(part.fps !== undefined ? { fps: part.fps } : {}),
    ...(detail !== undefined ? { detail } : {}),
  };
}
