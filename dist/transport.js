import { createParser } from 'eventsource-parser';
import { LLMError } from "./errors.js";
import { isErrorCode } from "./errors.js";
function sleep(ms, signal) {
    return new Promise((resolve, reject) => {
        if (signal?.aborted)
            return reject(abortedError(signal));
        const timer = setTimeout(() => {
            signal?.removeEventListener('abort', onAbort);
            resolve();
        }, ms);
        const onAbort = () => {
            clearTimeout(timer);
            reject(abortedError(signal));
        };
        signal?.addEventListener('abort', onAbort, { once: true });
    });
}
function abortedError(signal) {
    const reason = signal?.reason;
    return new LLMError('ABORTED', reason instanceof Error ? reason.message : '请求已取消');
}
const MAX_RETRY_AFTER_MS = 60_000;
function retryAfterMs(res) {
    const header = res.headers.get('retry-after')?.trim();
    if (!header)
        return undefined;
    const seconds = Number(header);
    if (Number.isFinite(seconds))
        return Math.min(MAX_RETRY_AFTER_MS, Math.max(0, seconds * 1000));
    const date = Date.parse(header);
    if (Number.isFinite(date))
        return Math.min(MAX_RETRY_AFTER_MS, Math.max(0, date - Date.now()));
    return undefined;
}
function backoffMs(attempt) {
    const base = Math.min(8_000, 250 * 2 ** attempt);
    return base + Math.floor(base * 0.25 * Math.random());
}
function errorMessageFromBody(text) {
    try {
        const parsed = JSON.parse(text);
        const error = parsed.error;
        if (typeof error === 'string')
            return error;
        if (error && typeof error === 'object') {
            const message = error.message;
            if (typeof message === 'string')
                return message;
        }
        if (typeof parsed.message === 'string')
            return parsed.message;
        if (typeof parsed.detail === 'string')
            return parsed.detail;
        const base = parsed.base_resp;
        if (base && typeof base === 'object') {
            const record = base;
            const status = typeof record.status_code === 'string' ? Number(record.status_code) : record.status_code;
            if (typeof status === 'number' && Number.isFinite(status) && status !== 0 && typeof record.status_msg === 'string')
                return record.status_msg;
        }
    }
    catch {
        // not JSON
    }
    return undefined;
}
export function classifyStatus(status, body, spec) {
    const mapped = spec.errors?.[String(status)];
    const message = errorMessageFromBody(body) || body.trim().slice(0, 300) || `HTTP ${status}`;
    const contextHint = /context.{0,20}(length|window)|maximum context|too many tokens|context_length_exceeded|exceeds the maximum number of tokens|input token count/i.test(body);
    const quotaHint = /quota|credit|balance|billing|payment|额度|余额|欠费|配额/i.test(body);
    let code;
    let reason;
    if (mapped && isErrorCode(mapped))
        code = mapped;
    else if (status === 401)
        code = 'MISSING_CREDENTIAL';
    else if (status === 403 && quotaHint) {
        code = 'QUOTA_EXHAUSTED';
        reason = 'quota-exhausted';
    }
    else if (status === 403)
        code = 'MISSING_CREDENTIAL';
    else if (status === 429 && quotaHint) {
        code = 'QUOTA_EXHAUSTED';
        reason = 'quota-exhausted';
    }
    else if (status === 429) {
        code = 'RATE_LIMITED';
        reason = 'rate-limited';
    }
    else if (status === 400 && contextHint)
        code = 'CONTEXT_WINDOW_EXCEEDED';
    else if (status === 400 && quotaHint) {
        code = 'QUOTA_EXHAUSTED';
        reason = 'quota-exhausted';
    }
    else if (status >= 400 && status < 500)
        code = 'INVALID_REQUEST';
    else
        code = 'TRANSPORT';
    return new LLMError(code, message, {
        status,
        ...(spec.provider ? { provider: spec.provider } : {}),
        ...(spec.model ? { model: spec.model } : {}),
        ...(spec.retryAfterMs !== undefined ? { retryAfterMs: spec.retryAfterMs } : {}),
        ...(reason ? { reason } : {}),
    });
}
async function fetchOnce(spec, extraSignals = [], bodyText) {
    const connect = new AbortController();
    const signals = [
        ...(spec.signal ? [spec.signal] : []),
        connect.signal,
        ...extraSignals,
    ];
    const combined = AbortSignal.any(signals);
    let timedOut = false;
    const timer = setTimeout(() => {
        timedOut = true;
        connect.abort(new Error('connect timeout'));
    }, spec.connectTimeoutMs);
    try {
        return await (spec.fetch ?? fetch)(spec.url, {
            method: spec.method ?? 'POST',
            headers: spec.headers,
            ...(bodyText === undefined ? {} : { body: bodyText }),
            signal: combined,
        });
    }
    catch (cause) {
        if (spec.signal?.aborted)
            throw abortedError(spec.signal);
        const local = extraSignals.find((signal) => signal.aborted);
        if (local) {
            const reason = local.reason;
            throw new LLMError('ABORTED', reason instanceof Error ? reason.message : '请求已取消', {
                ...(spec.provider ? { provider: spec.provider } : {}),
                ...(spec.model ? { model: spec.model } : {}),
                cause,
            });
        }
        if (timedOut || (cause instanceof Error && cause.name === 'AbortError')) {
            throw new LLMError('TRANSPORT', `连接超时（${spec.connectTimeoutMs}ms）`, {
                ...(spec.provider ? { provider: spec.provider } : {}),
                ...(spec.model ? { model: spec.model } : {}),
                cause,
            });
        }
        throw new LLMError('TRANSPORT', cause instanceof Error ? cause.message : '网络请求失败', {
            ...(spec.provider ? { provider: spec.provider } : {}),
            ...(spec.model ? { model: spec.model } : {}),
            cause,
        });
    }
    finally {
        clearTimeout(timer);
    }
}
async function open(spec, extraSignals = []) {
    let attempt = 0;
    const maxAttempts = Math.max(1, spec.retry.maxAttempts);
    const bodyText = spec.body === undefined ? undefined : JSON.stringify(spec.body);
    for (;;) {
        let res;
        try {
            res = await fetchOnce(spec, extraSignals, bodyText);
        }
        catch (cause) {
            const retryable = spec.retry.networkErrors === true &&
                cause instanceof LLMError &&
                cause.code === 'TRANSPORT' &&
                attempt + 1 < maxAttempts;
            if (retryable) {
                await sleep(backoffMs(attempt), spec.signal);
                attempt += 1;
                continue;
            }
            throw cause;
        }
        if (res.ok)
            return res;
        // maxAttempts counts the initial request: 1 means no retries.
        const retryable = spec.retry.statuses.includes(res.status) &&
            attempt + 1 < maxAttempts;
        if (retryable) {
            const wait = retryAfterMs(res) ?? backoffMs(attempt);
            await res.body?.cancel().catch(() => { });
            await sleep(wait, spec.signal);
            attempt += 1;
            continue;
        }
        let text = '';
        try {
            text = await readResponseTextWithTimeout(res, spec);
        }
        catch (cause) {
            // The HTTP status is still useful for ordinary body failures, but an
            // abort must not be disguised as a generic status error.
            if (cause instanceof LLMError && cause.code === 'ABORTED')
                throw cause;
            const local = extraSignals.find((signal) => signal.aborted);
            if (local) {
                throw new LLMError('ABORTED', local.reason instanceof Error ? local.reason.message : '请求已取消', {
                    ...(spec.provider ? { provider: spec.provider } : {}),
                    ...(spec.model ? { model: spec.model } : {}),
                    cause,
                });
            }
        }
        throw classifyStatus(res.status, text, { ...spec, retryAfterMs: retryAfterMs(res) });
    }
}
async function readResponseTextWithTimeout(res, spec) {
    const timeoutMs = spec.bodyIdleTimeoutMs ?? spec.streamIdleTimeoutMs;
    const maxBytes = spec.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES;
    const declaredLength = Number(res.headers.get('content-length'));
    if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
        void res.body?.cancel().catch(() => { });
        throw new LLMError('TRANSPORT', `响应体超过 ${maxBytes} 字节上限`, {
            ...(spec.provider ? { provider: spec.provider } : {}),
            ...(spec.model ? { model: spec.model } : {}),
        });
    }
    if (!res.body) {
        let timer;
        let timedOut = false;
        try {
            const text = await new Promise((resolve, reject) => {
                if (timeoutMs > 0) {
                    timer = setTimeout(() => {
                        timedOut = true;
                        reject(new LLMError('TRANSPORT', `响应体读取超时（${timeoutMs}ms）`, {
                            ...(spec.provider ? { provider: spec.provider } : {}),
                            ...(spec.model ? { model: spec.model } : {}),
                        }));
                    }, timeoutMs);
                    timer.unref?.();
                }
                res.text().then(resolve, reject);
            });
            if (exceedsUtf8Bytes(text, maxBytes)) {
                throw new LLMError('TRANSPORT', `响应体超过 ${maxBytes} 字节上限`, {
                    ...(spec.provider ? { provider: spec.provider } : {}),
                    ...(spec.model ? { model: spec.model } : {}),
                });
            }
            return text;
        }
        catch (cause) {
            if (timedOut && cause instanceof LLMError)
                throw cause;
            throw cause;
        }
        finally {
            if (timer)
                clearTimeout(timer);
        }
    }
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let text = '';
    let received = 0;
    let timer;
    let timedOut = false;
    const timeoutError = () => new LLMError('TRANSPORT', `响应体读取超时（${timeoutMs}ms）`, {
        ...(spec.provider ? { provider: spec.provider } : {}),
        ...(spec.model ? { model: spec.model } : {}),
    });
    // Reset a single watchdog instead of allocating a timer + Promise per chunk.
    const arm = () => {
        if (timeoutMs <= 0)
            return;
        if (timer)
            clearTimeout(timer);
        timer = setTimeout(() => {
            timedOut = true;
            void reader.cancel().catch(() => { });
        }, timeoutMs);
        timer.unref?.();
    };
    try {
        for (;;) {
            arm();
            const result = await reader.read();
            if (timedOut)
                throw timeoutError();
            if (timer) {
                clearTimeout(timer);
                timer = undefined;
            }
            if (result.done)
                break;
            received += result.value.byteLength;
            if (received > maxBytes) {
                throw new LLMError('TRANSPORT', `响应体超过 ${maxBytes} 字节上限`, {
                    ...(spec.provider ? { provider: spec.provider } : {}),
                    ...(spec.model ? { model: spec.model } : {}),
                });
            }
            text += decoder.decode(result.value, { stream: true });
        }
        text += decoder.decode();
        return text;
    }
    catch (cause) {
        void reader.cancel().catch(() => { });
        if (timedOut)
            throw timeoutError();
        if (spec.signal?.aborted)
            throw abortedError(spec.signal);
        if (cause instanceof LLMError)
            throw cause;
        throw new LLMError('TRANSPORT', cause instanceof Error ? cause.message : '读取响应体失败', {
            ...(spec.provider ? { provider: spec.provider } : {}),
            ...(spec.model ? { model: spec.model } : {}),
            cause,
        });
    }
    finally {
        if (timer)
            clearTimeout(timer);
        try {
            reader.releaseLock();
        }
        catch { /* already released */ }
    }
}
/** Read a non-SSE response body with the same idle watchdog used for streams. */
export async function readResponseText(res, spec) {
    return readResponseTextWithTimeout(res, spec);
}
export async function requestJson(spec) {
    const res = await open(spec);
    const text = await readResponseTextWithTimeout(res, spec);
    let json;
    try {
        json = text.length ? JSON.parse(text) : undefined;
    }
    catch (cause) {
        throw new LLMError('TRANSPORT', '响应不是 JSON', { ...spec, cause });
    }
    return { text, json };
}
export async function openStream(spec) {
    const local = new AbortController();
    const response = await open(spec, [local.signal]);
    const timeoutMs = spec.streamIdleTimeoutMs;
    let idleTimer;
    let lastEventAt = Date.now();
    let closed = false;
    let idleTimedOut = false;
    const cancelBody = () => {
        void response.body?.cancel().catch(() => { });
    };
    const checkIdle = () => {
        idleTimer = undefined;
        if (timeoutMs <= 0)
            return;
        const elapsed = Date.now() - lastEventAt;
        if (elapsed >= timeoutMs) {
            idleTimedOut = true;
            local.abort(new Error('stream idle timeout'));
            cancelBody();
            return;
        }
        idleTimer = setTimeout(checkIdle, timeoutMs - elapsed);
        idleTimer.unref?.();
    };
    const arm = () => {
        if (timeoutMs <= 0)
            return;
        lastEventAt = Date.now();
        if (idleTimer)
            return;
        idleTimer = setTimeout(checkIdle, timeoutMs);
        idleTimer.unref?.();
    };
    // Do not arm the SSE idle watchdog until readSse() actually starts. A stream
    // request can fall back to a non-SSE JSON body, which is governed by
    // bodyIdleTimeoutMs and must not be aborted by the SSE watchdog.
    return {
        response,
        get closed() { return closed; },
        get idleTimedOut() { return idleTimedOut; },
        touch: arm,
        close: () => {
            if (closed)
                return;
            closed = true;
            if (idleTimer)
                clearTimeout(idleTimer);
            local.abort();
            cancelBody();
        },
    };
}
export const DEFAULT_MAX_EVENT_BYTES = 8 * 1024 * 1024;
export const DEFAULT_MAX_RESPONSE_BYTES = 64 * 1024 * 1024;
/**
 * UTF-8 bytes are at most 3x the UTF-16 code-unit length, so short strings can
 * skip the expensive Buffer.byteLength scan while keeping the exact limit.
 */
function exceedsUtf8Bytes(text, maxBytes) {
    return text.length * 3 > maxBytes && Buffer.byteLength(text, 'utf8') > maxBytes;
}
export async function readSse(handle, spec, onEvent) {
    const body = handle.response.body;
    if (!body) {
        handle.close();
        throw new LLMError('TRANSPORT', '响应没有可读的流', { ...spec });
    }
    const maxEventBytes = spec.maxEventBytes ?? DEFAULT_MAX_EVENT_BYTES;
    let stopped = false;
    let parserError;
    const parserFailure = () => {
        const type = parserError?.type;
        const detail = parserError instanceof Error ? parserError.message : '未知解析错误';
        return new LLMError('TRANSPORT', type === 'max-buffer-size-exceeded'
            ? `SSE 事件超过 ${maxEventBytes} 字节上限`
            : `SSE 解析失败：${detail}`, {
            ...(spec.provider ? { provider: spec.provider } : {}),
            ...(spec.model ? { model: spec.model } : {}),
        });
    };
    const parser = createParser({
        // eventsource-parser buffers an unterminated line/event before onEvent.
        // Bound that buffer too; the per-event byte check alone runs too late.
        maxBufferSize: maxEventBytes,
        onError: (error) => {
            parserError ??= error;
        },
        onEvent: (event) => {
            if (stopped)
                return;
            // Only data events reset the watchdog: proxy heartbeat comments must not
            // keep a half-open stream alive.
            handle.touch();
            if (exceedsUtf8Bytes(event.data, maxEventBytes)) {
                throw new LLMError('TRANSPORT', `SSE 事件超过 ${maxEventBytes} 字节上限`, {
                    ...(spec.provider ? { provider: spec.provider } : {}),
                    ...(spec.model ? { model: spec.model } : {}),
                });
            }
            const result = onEvent({ ...(event.event ? { event: event.event } : {}), data: event.data });
            if (result === false)
                stopped = true;
        },
    });
    const decoder = new TextDecoder();
    // Starting the watchdog here (not in openStream) keeps non-SSE fallbacks on
    // bodyIdleTimeoutMs while still timing out a silent SSE connection.
    handle.touch();
    try {
        for await (const chunk of body) {
            parser.feed(decoder.decode(chunk, { stream: true }));
            if (parserError)
                throw parserFailure();
            if (stopped)
                break;
        }
        if (!stopped) {
            parser.feed(decoder.decode());
            if (parserError)
                throw parserFailure();
            parser.reset({ consume: true });
        }
        if (!stopped && handle.idleTimedOut) {
            throw new LLMError('TRANSPORT', `流空闲超时（${spec.streamIdleTimeoutMs}ms）`, {
                ...(spec.provider ? { provider: spec.provider } : {}),
                ...(spec.model ? { model: spec.model } : {}),
            });
        }
    }
    catch (cause) {
        if (spec.signal?.aborted)
            throw abortedError(spec.signal);
        if (handle.closed)
            return;
        if (!stopped && handle.idleTimedOut) {
            throw new LLMError('TRANSPORT', `流空闲超时（${spec.streamIdleTimeoutMs}ms）`, {
                ...(spec.provider ? { provider: spec.provider } : {}),
                ...(spec.model ? { model: spec.model } : {}),
                cause,
            });
        }
        if (cause instanceof LLMError)
            throw cause;
        throw new LLMError('TRANSPORT', cause instanceof Error ? cause.message : '流中断', {
            ...(spec.provider ? { provider: spec.provider } : {}),
            ...(spec.model ? { model: spec.model } : {}),
            cause,
        });
    }
    finally {
        handle.close();
    }
}
//# sourceMappingURL=transport.js.map