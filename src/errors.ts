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
] as const;

export type ErrorCode = (typeof ERROR_CODES)[number];

export function isErrorCode(value: unknown): value is ErrorCode {
  return typeof value === 'string' && (ERROR_CODES as readonly string[]).includes(value);
}

export interface LLMErrorOptions {
  status?: number;
  provider?: string;
  model?: string;
  retryAfterMs?: number;
  reason?: string;
  cause?: unknown;
}

export class LLMError extends Error {
  readonly code: ErrorCode;
  readonly status?: number;
  readonly provider?: string;
  readonly model?: string;
  readonly retryAfterMs?: number;
  readonly reason?: string;

  constructor(code: ErrorCode, message: string, options: LLMErrorOptions = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = 'LLMError';
    this.code = code;
    if (options.status !== undefined) this.status = options.status;
    if (options.provider !== undefined) this.provider = options.provider;
    if (options.model !== undefined) this.model = options.model;
    if (options.retryAfterMs !== undefined) this.retryAfterMs = options.retryAfterMs;
    if (options.reason !== undefined) this.reason = options.reason;
  }

  toJSON(): Record<string, unknown> {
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

export function isLLMError(value: unknown): value is LLMError {
  return value instanceof LLMError;
}
