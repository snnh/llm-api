export type ErrorCode = 'MISSING_CREDENTIAL' | 'INVALID_REQUEST' | 'RATE_LIMITED' | 'QUOTA_EXHAUSTED' | 'INVALID_TOOL_ARGUMENTS'
/** @deprecated Use RATE_LIMITED or QUOTA_EXHAUSTED. */
 | 'QUOTA' | 'CONTEXT_WINDOW_EXCEEDED' | 'TRANSPORT' | 'EMPTY_RESPONSE' | 'INVALID_CONFIG' | 'UNSUPPORTED_FEATURE' | 'ABORTED' | 'UNKNOWN_MODEL';
export interface LLMErrorOptions {
    status?: number;
    provider?: string;
    model?: string;
    retryAfterMs?: number;
    reason?: string;
    cause?: unknown;
}
export declare class LLMError extends Error {
    readonly code: ErrorCode;
    readonly status?: number;
    readonly provider?: string;
    readonly model?: string;
    readonly retryAfterMs?: number;
    readonly reason?: string;
    constructor(code: ErrorCode, message: string, options?: LLMErrorOptions);
    toJSON(): Record<string, unknown>;
}
export declare function isLLMError(value: unknown): value is LLMError;
//# sourceMappingURL=errors.d.ts.map