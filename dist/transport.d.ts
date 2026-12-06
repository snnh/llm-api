import { LLMError } from './errors.ts';
export interface TransportConfig {
    connectTimeoutMs: number;
    streamIdleTimeoutMs: number;
    /** Idle watchdog for non-SSE response bodies. Defaults to streamIdleTimeoutMs. */
    bodyIdleTimeoutMs?: number;
    retry: {
        maxAttempts: number;
        statuses: number[];
        networkErrors?: boolean;
    };
    provider?: string;
    model?: string;
    errors?: Record<string, string>;
    /** Upper bound for a single SSE data payload. Defaults to 8 MiB. */
    maxEventBytes?: number;
    /** Upper bound for a non-SSE response body. Defaults to 64 MiB. */
    maxResponseBytes?: number;
}
export interface RequestSpec extends TransportConfig {
    url: string;
    method?: string;
    headers: Record<string, string>;
    body?: unknown;
    signal?: AbortSignal;
    /** Optional fetch override; defaults to globalThis.fetch. */
    fetch?: typeof fetch;
}
export declare function classifyStatus(status: number, body: string, spec: {
    provider?: string;
    model?: string;
    errors?: Record<string, string>;
    retryAfterMs?: number;
}): LLMError;
/** Read a non-SSE response body with the same idle watchdog used for streams. */
export declare function readResponseText(res: Response, spec: RequestSpec): Promise<string>;
export declare function requestJson(spec: RequestSpec): Promise<{
    text: string;
    json: unknown;
}>;
export interface StreamHandle {
    response: Response;
    /** True once close() has been called by the consumer/adapter. */
    readonly closed: boolean;
    /** True when the last close was caused by the stream idle watchdog. */
    readonly idleTimedOut: boolean;
    /** Reset the idle watchdog after each received chunk. */
    touch(): void;
    /** Release the watchdog and abort the request. */
    close(): void;
}
export declare function openStream(spec: RequestSpec): Promise<StreamHandle>;
export interface RawEvent {
    event?: string;
    data: string;
}
export declare const DEFAULT_MAX_EVENT_BYTES: number;
export declare const DEFAULT_MAX_RESPONSE_BYTES: number;
export declare function readSse(handle: StreamHandle, spec: RequestSpec, onEvent: (event: RawEvent) => boolean | void): Promise<void>;
//# sourceMappingURL=transport.d.ts.map