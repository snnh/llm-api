export const ERROR_CODES = [
    'MISSING_CREDENTIAL',
    'INVALID_REQUEST',
    'RATE_LIMITED',
    'QUOTA_EXHAUSTED',
    'INVALID_TOOL_ARGUMENTS',
    /** @deprecated Use RATE_LIMITED or QUOTA_EXHAUSTED. */
    'QUOTA',
    'CONTEXT_WINDOW_EXCEEDED',
    'TRANSPORT',
    'EMPTY_RESPONSE',
    'INVALID_CONFIG',
    'UNSUPPORTED_FEATURE',
    'ABORTED',
    'UNKNOWN_MODEL',
];
export function isErrorCode(value) {
    return typeof value === 'string' && ERROR_CODES.includes(value);
}
export class LLMError extends Error {
    code;
    status;
    provider;
    model;
    retryAfterMs;
    reason;
    constructor(code, message, options = {}) {
        super(message, options.cause === undefined ? undefined : { cause: options.cause });
        this.name = 'LLMError';
        this.code = code;
        if (options.status !== undefined)
            this.status = options.status;
        if (options.provider !== undefined)
            this.provider = options.provider;
        if (options.model !== undefined)
            this.model = options.model;
        if (options.retryAfterMs !== undefined)
            this.retryAfterMs = options.retryAfterMs;
        if (options.reason !== undefined)
            this.reason = options.reason;
    }
    toJSON() {
        return {
            name: this.name,
            code: this.code,
            message: this.message,
            ...(this.status !== undefined ? { status: this.status } : {}),
            ...(this.provider !== undefined ? { provider: this.provider } : {}),
            ...(this.model !== undefined ? { model: this.model } : {}),
            ...(this.retryAfterMs !== undefined ? { retryAfterMs: this.retryAfterMs } : {}),
            ...(this.reason !== undefined ? { reason: this.reason } : {}),
        };
    }
}
export function isLLMError(value) {
    return value instanceof LLMError;
}
//# sourceMappingURL=errors.js.map