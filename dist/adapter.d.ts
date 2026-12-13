import type { EffectiveModel } from './config.ts';
import type { ChatRequest, LLMEvent, NormalizedChatRequest, StopReason, Usage, VideoPart } from './types.ts';
import { type RequestSpec, type StreamHandle } from './transport.ts';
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
export declare function transportSpec(effective: EffectiveModel, ctx: Pick<AdapterContext, 'fetch' | 'signal'>, url: string, headers: Record<string, string>, body: unknown, method?: 'POST' | 'GET'): {
    signal?: AbortSignal | undefined;
    fetch?: typeof fetch | undefined;
    url: string;
    method: "POST" | "GET";
    headers: Record<string, string>;
    body: unknown;
    streamIdleTimeoutMs: number;
    bodyIdleTimeoutMs: number;
    connectTimeoutMs: number;
    maxEventBytes: number;
    maxResponseBytes: number;
    retry: {
        maxAttempts: number;
        statuses: number[];
        networkErrors: boolean;
    };
    provider: string;
    model: string;
    errors: Record<string, string>;
};
export declare const EMPTY_USAGE: Usage;
/** Collapse the stable `system` prefix and dynamic `systemSuffix` into one string. */
export declare function systemText(request: ChatRequest): string | undefined;
/**
 * A streaming request can be answered with a non-SSE JSON body (for example a
 * gateway that ignores `stream: true`). Read and parse that fallback once.
 */
export declare function readNonSseJson(handle: StreamHandle, spec: RequestSpec): Promise<{
    json: unknown;
    text: string;
}>;
export declare function joinUrl(baseUrl: string, path: string | undefined, fallback: string, query?: Record<string, string>): string;
export declare function mapStopReason(reason: string | null | undefined): StopReason;
export declare function str(value: unknown): string | undefined;
export declare function num(value: unknown): number | undefined;
export declare function obj(value: unknown): Record<string, unknown> | undefined;
/** Extract a human-readable error from a 200 response envelope. */
export declare function errorEnvelope(value: unknown): string | undefined;
/** Parse a base64 `data:` URL; returns undefined for non-data URLs or malformed values. */
export declare function parseBase64DataUrl(value: string): {
    mediaType: string;
    data: string;
} | undefined;
/** Accept either raw base64 or an already-prefixed image data URL. */
export declare function imageData(part: {
    data: string;
    mediaType: string;
}): {
    mediaType: string;
    data: string;
};
/** OpenAI-style `video_url` value: URLs pass through, raw bytes become a data URL. */
export declare function videoUrl(part: VideoPart): string;
/** Chat Completions input_audio.format accepts only wav/mp3. */
export declare function audioFormat(mediaType: string): 'wav' | 'mp3' | undefined;
/** Resolve a user-facing quality key through the model's configured mapping. */
export declare function resolveVideoQuality(effective: EffectiveModel, quality: string | undefined): string | undefined;
/** MiniMax/Anthropic-style per-video options (`fps` + `detail`). */
export declare function videoDetailOptions(effective: EffectiveModel, part: VideoPart): {
    fps?: number;
    detail?: string;
};
//# sourceMappingURL=adapter.d.ts.map