import { LLMError } from "./errors.js";
import { ConfigState, configJsonSchema, loadConfig, parseConfig, saveConfigFile, } from "./config.js";
import { anthropicAdapter } from "./anthropic.js";
import { geminiAdapter } from "./gemini.js";
import { openaiChatAdapter } from "./openai-chat.js";
import { responsesAdapter } from "./responses.js";
import { selectArray, selectPath } from "./paths.js";
import { buildHeaders, PROTECTED_BODY_KEYS, resolveApiKey } from "./params.js";
import { requestJson } from "./transport.js";
import { joinUrl, num, obj, parseBase64DataUrl, str } from "./adapter.js";
const EMPTY_USAGE = { inputTokens: 0, outputTokens: 0, cacheRead: 0, cacheWrite: 0 };
class Queue {
    onCancel;
    items = [];
    head = 0;
    waiters = [];
    ended = false;
    cancelled = false;
    maxItems = 0;
    overflowItem;
    onOverflow;
    constructor(onCancel) {
        this.onCancel = onCancel;
    }
    setOverflow(maxItems, overflowItem, onOverflow) {
        this.maxItems = maxItems;
        this.overflowItem = overflowItem;
        this.onOverflow = onOverflow;
    }
    push(item) {
        if (this.ended)
            return;
        if (this.maxItems > 0 && this.items.length - this.head >= this.maxItems && this.overflowItem) {
            this.ended = true;
            this.items.push(this.overflowItem());
            try {
                this.onOverflow?.();
            }
            catch { /* aborting is best-effort */ }
            this.wake();
            return;
        }
        this.items.push(item);
        this.wake();
    }
    end() {
        if (this.ended)
            return;
        this.ended = true;
        this.wake();
    }
    cancel() {
        if (this.ended)
            return;
        this.cancelled = true;
        this.ended = true;
        this.items = [];
        this.head = 0;
        try {
            this.onCancel?.();
        }
        catch { /* cancellation must not mask the original error */ }
        this.wake();
    }
    wake() {
        const waiters = this.waiters;
        this.waiters = [];
        for (const wake of waiters)
            wake();
    }
    take() {
        if (this.head >= this.items.length) {
            this.items = [];
            this.head = 0;
            return undefined;
        }
        const item = this.items[this.head];
        this.head += 1;
        if (this.head > 1024 && this.head * 2 >= this.items.length) {
            this.items = this.items.slice(this.head);
            this.head = 0;
        }
        return item;
    }
    async *[Symbol.asyncIterator]() {
        try {
            for (;;) {
                const item = this.take();
                if (item !== undefined) {
                    yield item;
                    continue;
                }
                if (this.ended)
                    return;
                await new Promise((resolve) => this.waiters.push(resolve));
            }
        }
        finally {
            // A consumer that stops early (break/return/throw) must abort the upstream
            // request instead of leaving it running in the background.
            if (!this.ended && !this.cancelled)
                this.cancel();
        }
    }
}
function validateRequestShape(request) {
    const fail = (message) => {
        throw new LLMError('INVALID_REQUEST', message);
    };
    if (request === null || typeof request !== 'object' || Array.isArray(request))
        fail('请求必须是对象');
    if (typeof request.model !== 'string' || request.model.trim().length === 0)
        fail('model 必须是非空字符串');
    if (request.provider !== undefined && typeof request.provider !== 'string')
        fail('provider 必须是字符串');
    if (request.system !== undefined && typeof request.system !== 'string')
        fail('system 必须是字符串');
    if (request.systemSuffix !== undefined && typeof request.systemSuffix !== 'string')
        fail('systemSuffix 必须是字符串');
    const rawBody = request.rawBody;
    if (rawBody !== undefined && (rawBody === null || typeof rawBody !== 'object' || Array.isArray(rawBody))) {
        fail('rawBody 必须是对象');
    }
    const hasRawBody = rawBody !== undefined;
    if (!hasRawBody) {
        const messages = request.messages;
        if (!Array.isArray(messages))
            return fail('messages 必须是数组');
        for (const [index, message] of messages.entries()) {
            if (message === null || typeof message !== 'object' || Array.isArray(message))
                fail(`messages[${index}] 必须是对象`);
            const role = message.role;
            if (role !== 'user' && role !== 'assistant' && role !== 'tool' && role !== 'system') {
                fail(`messages[${index}].role 不支持 ${String(role)}`);
            }
            const content = message.content;
            if (content !== undefined && typeof content !== 'string' && !Array.isArray(content)) {
                fail(`messages[${index}].content 必须是字符串或内容块数组`);
            }
            if ((role === 'user' || role === 'tool') && content === undefined) {
                fail(`messages[${index}].content 不能为空`);
            }
            if (role === 'tool' && typeof message.toolCallId !== 'string') {
                fail(`messages[${index}].toolCallId 必须是字符串`);
            }
            if (role === 'assistant') {
                const calls = message.toolCalls;
                if (calls !== undefined && !Array.isArray(calls))
                    fail(`messages[${index}].toolCalls 必须是数组`);
            }
            if (role === 'system') {
                const changes = message.toolChanges;
                if (changes !== undefined && (changes === null || typeof changes !== 'object' || Array.isArray(changes))) {
                    fail(`messages[${index}].toolChanges 必须是对象`);
                }
                const output = message.outputConfig;
                if (output !== undefined && (output === null || typeof output !== 'object' || Array.isArray(output))) {
                    fail(`messages[${index}].outputConfig 必须是对象`);
                }
            }
        }
    }
    else if (request.messages !== undefined && !Array.isArray(request.messages)) {
        fail('messages 必须是数组');
    }
    const maxTokens = request.maxTokens;
    if (maxTokens !== undefined && (typeof maxTokens !== 'number' || !Number.isSafeInteger(maxTokens) || maxTokens <= 0)) {
        fail('maxTokens 必须是正整数');
    }
    for (const key of ['temperature', 'topP', 'topK']) {
        const value = request[key];
        if (value !== undefined && (typeof value !== 'number' || !Number.isFinite(value)))
            fail(`${key} 必须是有限数字`);
    }
    if (request.cacheBreakpoints !== undefined &&
        (!Array.isArray(request.cacheBreakpoints) || request.cacheBreakpoints.some((id) => typeof id !== 'string'))) {
        fail('cacheBreakpoints 必须是字符串数组');
    }
    if (request.extra !== undefined && (request.extra === null || typeof request.extra !== 'object' || Array.isArray(request.extra))) {
        fail('extra 必须是对象');
    }
    for (const key of Object.keys(request.extra ?? {})) {
        if (PROTECTED_BODY_KEYS.includes(key))
            fail(`extra 不允许覆盖核心字段 ${key}`);
    }
    if (request.tools !== undefined && !Array.isArray(request.tools))
        fail('tools 必须是数组');
    for (const [index, tool] of (request.tools ?? []).entries()) {
        if (tool === null || typeof tool !== 'object' || Array.isArray(tool))
            fail(`tools[${index}] 必须是对象`);
        if (typeof tool.name !== 'string' || tool.name.length === 0) {
            fail(`tools[${index}].name 必须是非空字符串`);
        }
        const parameters = tool.parameters;
        if (parameters === null || typeof parameters !== 'object' || Array.isArray(parameters)) {
            fail(`tools[${index}].parameters 必须是对象`);
        }
    }
    if (request.deferredTools !== undefined &&
        (!Array.isArray(request.deferredTools) || request.deferredTools.some((name) => typeof name !== 'string'))) {
        fail('deferredTools 必须是字符串数组');
    }
}
function diagnosticsOf(state) {
    const out = [];
    const seen = new Set();
    const add = (diagnostic) => {
        const key = `${diagnostic.path}\u0000${diagnostic.message}`;
        if (seen.has(key))
            return;
        seen.add(key);
        out.push(diagnostic);
    };
    for (const diagnostic of state.globalDiagnostics)
        add(diagnostic);
    for (const view of state.views()) {
        for (const diagnostic of view.diagnostics)
            add(diagnostic);
    }
    for (const family of state.raw.families ?? []) {
        // Regex/anchored patterns cannot be represented by a literal probe; trying
        // to strip regex syntax produces false NO_MATCH diagnostics.
        const probe = (family.match ?? []).find((pattern) => !/[\\^$.*+?()[\]{}|]/.test(pattern));
        if (!probe)
            continue;
        try {
            const effective = state.resolve(probe, family.provider);
            for (const diagnostic of effective.diagnostics)
                add(diagnostic);
        }
        catch {
            // resolution failure is reported by the probe itself through views/global diagnostics
        }
    }
    return out;
}
function aggregate(events, opts = {}) {
    return (async () => {
        let text = '';
        let textSignature;
        let thinking = '';
        let signature;
        let redacted;
        let encrypted;
        let thinkingItem;
        const thinkingBlocks = [];
        const toolCalls = [];
        let usage = { ...EMPTY_USAGE };
        let stopReason = 'end_turn';
        for await (const event of events) {
            switch (event.type) {
                case 'text_delta':
                    text += event.text;
                    break;
                case 'text_end':
                    if (event.signature !== undefined)
                        textSignature = event.signature;
                    break;
                case 'thinking_delta':
                    thinking += event.text;
                    break;
                case 'thinking_end':
                    if (event.block) {
                        thinkingBlocks.push(event.block);
                    }
                    else {
                        thinking = event.text || thinking;
                    }
                    if (event.signature !== undefined)
                        signature = event.signature;
                    redacted = event.redacted ?? redacted;
                    encrypted = event.encrypted ?? encrypted;
                    thinkingItem = event.item ?? thinkingItem;
                    break;
                case 'tool_call':
                    toolCalls.push({
                        id: event.id,
                        name: event.name,
                        input: event.input,
                        ...(event.itemId ? { itemId: event.itemId } : {}),
                        ...(event.async ? { async: true } : {}),
                        ...(event.signature ? { signature: event.signature } : {}),
                        ...(event.providerId ? { providerId: event.providerId } : {}),
                    });
                    break;
                case 'usage':
                    usage = { inputTokens: event.inputTokens, outputTokens: event.outputTokens, cacheRead: event.cacheRead, cacheWrite: event.cacheWrite };
                    break;
                case 'done':
                    stopReason = event.stopReason;
                    break;
                case 'error':
                    throw event.error;
                default:
                    break;
            }
        }
        const blockText = thinkingBlocks
            .filter((block) => block.type === 'thinking')
            .map((block) => block.text)
            .join('');
        const effectiveThinking = thinkingBlocks.length > 0 ? blockText : thinking;
        if (!opts.allowEmpty &&
            stopReason !== 'refusal' &&
            !text &&
            !textSignature &&
            !effectiveThinking &&
            thinkingBlocks.length === 0 &&
            !signature &&
            !redacted &&
            !thinkingItem &&
            toolCalls.length === 0) {
            throw new LLMError('EMPTY_RESPONSE', '模型返回了空响应');
        }
        return {
            text,
            ...(textSignature ? { textSignature } : {}),
            ...(effectiveThinking || thinkingBlocks.length > 0 || signature || redacted || encrypted || thinkingItem
                ? {
                    thinking: {
                        text: effectiveThinking,
                        ...(signature ? { signature } : {}),
                        ...(redacted ? { redacted } : {}),
                        ...(thinkingBlocks.length > 0 ? { blocks: thinkingBlocks } : {}),
                        ...(encrypted ? { encrypted } : {}),
                        ...(thinkingItem ? { item: thinkingItem } : {}),
                    },
                }
                : {}),
            toolCalls,
            usage,
            stopReason,
        };
    })();
}
function adapterFor(effective) {
    if (effective.interfaceType === 'anthropic-messages')
        return anthropicAdapter;
    if (effective.interfaceType === 'openai-chat-completions')
        return openaiChatAdapter;
    if (effective.interfaceType === 'openai-responses')
        return responsesAdapter;
    if (effective.interfaceType === 'gemini-generate-content')
        return geminiAdapter;
    throw new LLMError('UNSUPPORTED_FEATURE', `尚未实现 ${effective.interfaceType}`, {
        provider: effective.providerId,
        model: effective.id,
    });
}
export function createLLM(input, opts = {}) {
    const parsed = parseConfig(input, opts);
    if (!parsed.config) {
        const message = parsed.diagnostics.filter((d) => d.severity === 'error').map((d) => `${d.path}: ${d.message}`).join('; ');
        throw new LLMError('INVALID_CONFIG', message || '配置不合法');
    }
    let config = parsed.config;
    let state = new ConfigState(config, opts);
    const listeners = new Set();
    const discovered = new Map();
    const active = new Map();
    const waiting = new Map();
    const stats = new Map();
    function statsFor(provider) {
        const current = stats.get(provider) ?? { active: 0, queued: 0, peak: 0 };
        stats.set(provider, current);
        return current;
    }
    async function acquire(provider, limit, signal) {
        if (!limit || limit <= 0)
            return;
        const counters = statsFor(provider);
        while ((active.get(provider) ?? 0) >= limit) {
            if (signal?.aborted)
                throw new LLMError('ABORTED', '请求在排队时已取消');
            counters.queued += 1;
            let queued = false;
            try {
                await new Promise((resolve, reject) => {
                    const queue = waiting.get(provider) ?? [];
                    const entry = () => {
                        signal?.removeEventListener('abort', onAbort);
                        resolve();
                    };
                    const onAbort = () => {
                        const index = queue.indexOf(entry);
                        if (index >= 0)
                            queue.splice(index, 1);
                        if (queue.length === 0)
                            waiting.delete(provider);
                        reject(new LLMError('ABORTED', '请求在排队时已取消'));
                    };
                    queue.push(entry);
                    waiting.set(provider, queue);
                    queued = true;
                    signal?.addEventListener('abort', onAbort, { once: true });
                    if (signal?.aborted)
                        onAbort();
                });
            }
            finally {
                if (queued)
                    counters.queued = Math.max(0, counters.queued - 1);
            }
        }
        if (signal?.aborted)
            throw new LLMError('ABORTED', '请求在排队时已取消');
        const next = (active.get(provider) ?? 0) + 1;
        active.set(provider, next);
        counters.active = next;
        counters.peak = Math.max(counters.peak, next);
    }
    function release(provider) {
        const next = Math.max(0, (active.get(provider) ?? 1) - 1);
        active.set(provider, next);
        const counters = statsFor(provider);
        counters.active = next;
        waiting.get(provider)?.shift()?.();
    }
    function entryIdOf(path, candidate) {
        const match = /^(providers|families|models)\[([^\]]+)\]/.exec(path);
        if (!match)
            return undefined;
        const section = match[1];
        const key = match[2] ?? '';
        const list = (candidate[section] ?? []);
        const id = /^\d+$/.test(key) ? list[Number(key)]?.id : key;
        return id ? `${section}:${id}` : undefined;
    }
    function validateRequest(effective, request) {
        for (const message of request.messages) {
            if (message.role === 'user' || !Array.isArray(message.content))
                continue;
            if (message.content.some((part) => part.type === 'video')) {
                throw new LLMError('UNSUPPORTED_FEATURE', '视频输入只支持 user 消息', {
                    provider: effective.providerId,
                    model: effective.id,
                });
            }
        }
        const hasVideo = request.messages.some((message) => message.role === 'user' && Array.isArray(message.content) && message.content.some((part) => part.type === 'video'));
        if (hasVideo) {
            for (const message of request.messages) {
                if (message.role !== 'user' || !Array.isArray(message.content))
                    continue;
                for (const part of message.content) {
                    if (part.type !== 'video')
                        continue;
                    const url = 'url' in part ? part.url : undefined;
                    const data = 'data' in part ? part.data : undefined;
                    if ((url === undefined) === (data === undefined)) {
                        throw new LLMError('INVALID_REQUEST', '视频块必须提供 url 或 data + mediaType，且只能二选一', {
                            provider: effective.providerId,
                            model: effective.id,
                        });
                    }
                    if (part.fps !== undefined && (typeof part.fps !== 'number' || !Number.isFinite(part.fps) || part.fps <= 0)) {
                        throw new LLMError('INVALID_REQUEST', '视频 fps 必须是大于 0 的有限数字', {
                            provider: effective.providerId,
                            model: effective.id,
                        });
                    }
                    if (part.quality !== undefined && (typeof part.quality !== 'string' || part.quality.length === 0)) {
                        throw new LLMError('INVALID_REQUEST', '视频 quality 必须是非空字符串', {
                            provider: effective.providerId,
                            model: effective.id,
                        });
                    }
                    if (url !== undefined) {
                        if (typeof url !== 'string' || url.length === 0) {
                            throw new LLMError('INVALID_REQUEST', '视频 URL 必须是非空字符串', {
                                provider: effective.providerId,
                                model: effective.id,
                            });
                        }
                        if (url.toLowerCase().startsWith('data:') && !parseBase64DataUrl(url)) {
                            throw new LLMError('INVALID_REQUEST', '视频 data URL 必须是 base64 编码', {
                                provider: effective.providerId,
                                model: effective.id,
                            });
                        }
                        if (part.mediaType !== undefined && (typeof part.mediaType !== 'string' || part.mediaType.length === 0)) {
                            throw new LLMError('INVALID_REQUEST', '视频 URL 的 mediaType 必须是非空字符串', {
                                provider: effective.providerId,
                                model: effective.id,
                            });
                        }
                    }
                    else {
                        if (typeof data !== 'string' || data.length === 0) {
                            throw new LLMError('INVALID_REQUEST', '视频 data 必须是非空 base64 字符串', {
                                provider: effective.providerId,
                                model: effective.id,
                            });
                        }
                        if (data.toLowerCase().startsWith('data:')) {
                            throw new LLMError('INVALID_REQUEST', '视频 data 必须是 raw base64，不能带 data: 前缀', {
                                provider: effective.providerId,
                                model: effective.id,
                            });
                        }
                        if (typeof part.mediaType !== 'string' || part.mediaType.length === 0) {
                            throw new LLMError('INVALID_REQUEST', '视频 data 必须提供 mediaType', {
                                provider: effective.providerId,
                                model: effective.id,
                            });
                        }
                    }
                }
            }
        }
        if (!effective.force && hasVideo && effective.capabilities.modalities && !effective.capabilities.modalities.includes('video')) {
            throw new LLMError('UNSUPPORTED_FEATURE', `模型 ${effective.id} 未声明视频输入`, {
                provider: effective.providerId,
                model: effective.id,
            });
        }
        const hasImage = request.messages.some((message) => Array.isArray(message.content) && message.content.some((part) => part.type === 'image'));
        if (!effective.force && hasImage && effective.capabilities.modalities && !effective.capabilities.modalities.includes('image')) {
            throw new LLMError('UNSUPPORTED_FEATURE', `模型 ${effective.id} 未声明图片输入`, {
                provider: effective.providerId,
                model: effective.id,
            });
        }
        const toolNames = new Set((request.tools ?? []).map((tool) => tool.name));
        for (const name of request.deferredTools ?? []) {
            if (!toolNames.has(name)) {
                throw new LLMError('INVALID_REQUEST', `deferredTools 引用了未声明的工具 ${name}`, {
                    provider: effective.providerId,
                    model: effective.id,
                });
            }
        }
        if (request.deferredTools?.length && !request.tools?.length) {
            throw new LLMError('INVALID_REQUEST', 'deferredTools 需要同时提供 tools', {
                provider: effective.providerId,
                model: effective.id,
            });
        }
        if (effective.interfaceType !== 'openai-responses' && request.tools?.some((tool) => tool.async === true)) {
            throw new LLMError('UNSUPPORTED_FEATURE', '异步工具只在 openai-responses 上可用', {
                provider: effective.providerId,
                model: effective.id,
            });
        }
        if (effective.interfaceType === 'gemini-generate-content' && (request.deferredTools?.length || request.tools?.some((tool) => tool.deferLoading))) {
            throw new LLMError('UNSUPPORTED_FEATURE', 'Gemini generateContent 不支持延迟加载工具', {
                provider: effective.providerId,
                model: effective.id,
            });
        }
        const midSystem = request.messages.find((message) => message.role === 'system' && (message.toolChanges || message.outputConfig));
        if (midSystem && effective.interfaceType !== 'anthropic-messages') {
            throw new LLMError('UNSUPPORTED_FEATURE', '工具变更/逐消息 effort 只在 anthropic-messages 上可用', {
                provider: effective.providerId,
                model: effective.id,
            });
        }
        if (midSystem && effective.interfaceType === 'anthropic-messages') {
            const declared = new Set((request.tools ?? []).map((tool) => tool.name));
            for (const message of request.messages) {
                if (message.role !== 'system' || !message.toolChanges)
                    continue;
                for (const name of [...(message.toolChanges.add ?? []), ...(message.toolChanges.remove ?? [])]) {
                    if (!declared.has(name)) {
                        throw new LLMError('INVALID_REQUEST', `工具变更引用了未声明的工具 ${name}`, {
                            provider: effective.providerId,
                            model: effective.id,
                        });
                    }
                }
            }
        }
        if (request.configurationUpdates?.length && effective.interfaceType !== 'openai-responses') {
            throw new LLMError('UNSUPPORTED_FEATURE', 'configurationUpdates 只在 openai-responses 上可用', {
                provider: effective.providerId,
                model: effective.id,
            });
        }
        if (request.serverWebSearch === true) {
            if (effective.interfaceType === 'gemini-generate-content') {
                throw new LLMError('UNSUPPORTED_FEATURE', 'Gemini 原生线暂未映射 serverWebSearch（built-in tools）', {
                    provider: effective.providerId,
                    model: effective.id,
                });
            }
            if (effective.interfaceType !== 'openai-responses') {
                throw new LLMError('UNSUPPORTED_FEATURE', 'serverWebSearch 只在 openai-responses 上可用', {
                    provider: effective.providerId,
                    model: effective.id,
                });
            }
        }
        if (effective.interfaceType === 'openai-responses' &&
            (request.deferredTools?.length || request.tools?.some((tool) => tool.deferLoading))) {
            throw new LLMError('UNSUPPORTED_FEATURE', 'Responses API 不支持延迟加载工具', {
                provider: effective.providerId,
                model: effective.id,
            });
        }
        const hasCacheBreakpoint = request.messages.some((message) => Array.isArray(message.content) && message.content.some((part) => part.type === 'text' && part.promptCacheBreakpoint));
        if (hasCacheBreakpoint && effective.interfaceType !== 'openai-responses') {
            throw new LLMError('UNSUPPORTED_FEATURE', 'promptCacheBreakpoint 只在 openai-responses 上可用', {
                provider: effective.providerId,
                model: effective.id,
            });
        }
        for (const message of request.messages) {
            if (!Array.isArray(message.content))
                continue;
            for (const part of message.content) {
                if (part.type !== 'text' || !part.promptCacheBreakpoint)
                    continue;
                const breakpoint = part.promptCacheBreakpoint;
                if (breakpoint === null || typeof breakpoint !== 'object') {
                    throw new LLMError('INVALID_REQUEST', 'promptCacheBreakpoint 必须是对象', {
                        provider: effective.providerId,
                        model: effective.id,
                    });
                }
                if (breakpoint.mode !== 'explicit') {
                    throw new LLMError('INVALID_REQUEST', 'promptCacheBreakpoint.mode 只支持 explicit', {
                        provider: effective.providerId,
                        model: effective.id,
                    });
                }
                if (breakpoint.ttl !== undefined && breakpoint.ttl !== '30m' && breakpoint.ttl !== '12h') {
                    throw new LLMError('INVALID_REQUEST', `promptCacheBreakpoint.ttl 不支持 ${String(breakpoint.ttl)}`, {
                        provider: effective.providerId,
                        model: effective.id,
                    });
                }
            }
        }
        if (request.promptCacheKey !== undefined) {
            if (effective.interfaceType !== 'openai-responses') {
                throw new LLMError('UNSUPPORTED_FEATURE', 'promptCacheKey 只在 openai-responses 上可用', {
                    provider: effective.providerId,
                    model: effective.id,
                });
            }
            if (typeof request.promptCacheKey !== 'string') {
                throw new LLMError('INVALID_REQUEST', 'promptCacheKey 必须是字符串', {
                    provider: effective.providerId,
                    model: effective.id,
                });
            }
        }
        if (request.promptCacheOptions) {
            if (effective.interfaceType !== 'openai-responses') {
                throw new LLMError('UNSUPPORTED_FEATURE', 'promptCacheOptions 只在 openai-responses 上可用', {
                    provider: effective.providerId,
                    model: effective.id,
                });
            }
            const { mode, ttl } = request.promptCacheOptions;
            if (mode !== undefined && mode !== 'implicit' && mode !== 'explicit') {
                throw new LLMError('INVALID_REQUEST', `promptCacheOptions.mode 不支持 ${String(mode)}`, {
                    provider: effective.providerId,
                    model: effective.id,
                });
            }
            if (ttl !== undefined && ttl !== '30m' && ttl !== '12h') {
                throw new LLMError('INVALID_REQUEST', `promptCacheOptions.ttl 不支持 ${String(ttl)}`, {
                    provider: effective.providerId,
                    model: effective.id,
                });
            }
        }
        if (!effective.force && request.thinking && effective.capabilities.thinking && !effective.capabilities.thinking.includes(request.thinking)) {
            throw new LLMError('INVALID_REQUEST', `模型 ${effective.id} 不支持思考模式 ${request.thinking}`, {
                provider: effective.providerId,
                model: effective.id,
            });
        }
        if (request.cacheBreakpoints?.length) {
            if (effective.interfaceType !== 'anthropic-messages') {
                throw new LLMError('UNSUPPORTED_FEATURE', 'cacheBreakpoints 只在 anthropic-messages 上可用', {
                    provider: effective.providerId,
                    model: effective.id,
                });
            }
            if (effective.caching !== 'explicit') {
                throw new LLMError('UNSUPPORTED_FEATURE', 'cacheBreakpoints 需要 caching: explicit', {
                    provider: effective.providerId,
                    model: effective.id,
                });
            }
        }
    }
    function discoveredViews() {
        const out = [];
        for (const [providerId, candidates] of discovered) {
            const provider = state.providers().find((item) => item.id === providerId);
            if (!provider)
                continue;
            for (const candidate of candidates) {
                out.push({
                    id: candidate.id,
                    provider: providerId,
                    force: state.raw.force ?? false,
                    upstream: candidate.id,
                    interfaceType: provider.interfaceType,
                    contextWindow: candidate.contextWindow ?? state.raw.defaults?.contextWindow ?? 256_000,
                    maxOutput: candidate.maxOutput ?? state.raw.defaults?.maxOutput ?? 65_536,
                    capabilities: {},
                    defaults: {},
                    caching: state.raw.defaults?.caching ?? 'auto',
                    enabled: provider.enabled !== false,
                    source: 'discovered',
                    state: 'ok',
                    diagnostics: [],
                });
            }
        }
        return out;
    }
    function effectiveFor(model, provider) {
        const effective = state.resolve(model, provider);
        if (effective.state === 'error') {
            throw new LLMError('INVALID_CONFIG', effective.diagnostics.map((d) => `${d.path}: ${d.message}`).join('; '), {
                provider: effective.providerId,
                model: effective.id,
            });
        }
        return effective;
    }
    async function endpointCall(effective, mapping, defaultPath, body, signal) {
        const apiKey = resolveApiKey(effective, opts.env);
        const headers = buildHeaders(effective, apiKey);
        const url = joinUrl(effective.baseUrl, mapping?.path ?? effective.path ?? defaultPath, defaultPath, effective.query);
        const spec = {
            url,
            method: 'POST',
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
            ...(opts.fetch ? { fetch: opts.fetch } : {}),
            ...(signal ? { signal } : {}),
        };
        const limit = effective.maxConcurrent;
        await acquire(effective.providerId, limit, signal);
        try {
            const { json } = await requestJson(spec);
            return { json };
        }
        finally {
            release(effective.providerId);
        }
    }
    function usageOf(json) {
        const root = obj(json);
        const usage = obj(root?.usage) ?? {};
        return {
            inputTokens: num(usage.input_tokens) ?? num(usage.prompt_tokens) ?? 0,
            outputTokens: num(usage.output_tokens) ?? num(usage.completion_tokens) ?? 0,
            cacheRead: num(usage.cache_read_input_tokens) ?? num(obj(usage.prompt_tokens_details)?.cached_tokens) ?? 0,
            cacheWrite: num(usage.cache_creation_input_tokens) ?? 0,
        };
    }
    function changed(previous, next) {
        const out = [];
        const byId = (list) => new Map((list ?? []).map((item) => [item.id, JSON.stringify(item)]));
        for (const section of ['providers', 'families', 'models']) {
            const before = byId(previous[section]);
            const after = byId(next[section]);
            for (const id of after.keys())
                if (!before.has(id))
                    out.push(`${section}:${id}:add`);
            for (const id of before.keys())
                if (!after.has(id))
                    out.push(`${section}:${id}:remove`);
            for (const [id, json] of after)
                if (before.get(id) !== undefined && before.get(id) !== json)
                    out.push(`${section}:${id}:update`);
        }
        if (JSON.stringify({ version: previous.version, force: previous.force, defaults: previous.defaults }) !==
            JSON.stringify({ version: next.version, force: next.force, defaults: next.defaults })) {
            out.push('config:global:update');
        }
        return out;
    }
    function eventsFor(request, streamOpts, stream) {
        const controller = new AbortController();
        const queue = new Queue(() => controller.abort(new Error('stream cancelled')));
        const snapshot = state;
        const requestSignal = request?.signal;
        const signals = [controller.signal, ...(requestSignal ? [requestSignal] : []), ...(streamOpts.signal ? [streamOpts.signal] : [])];
        const signal = signals.length === 1 ? signals[0] : AbortSignal.any(signals);
        let started = false;
        const start = () => {
            if (started)
                return;
            started = true;
            void (async () => {
                try {
                    validateRequestShape(request);
                    const normalized = { ...request, messages: request.messages ?? [] };
                    const effective = snapshot.resolve(normalized.model, normalized.provider);
                    if (effective.state === 'error') {
                        throw new LLMError('INVALID_CONFIG', effective.diagnostics.map((d) => `${d.path}: ${d.message}`).join('; '), {
                            provider: effective.providerId,
                            model: effective.id,
                        });
                    }
                    if (!normalized.rawBody)
                        validateRequest(effective, normalized);
                    if (effective.maxBufferedEvents > 0) {
                        queue.setOverflow(effective.maxBufferedEvents, () => ({
                            type: 'error',
                            error: new LLMError('TRANSPORT', `事件缓冲区超过 ${effective.maxBufferedEvents} 条上限`, {
                                provider: effective.providerId,
                                model: effective.id,
                            }),
                        }), () => controller.abort(new Error('event buffer overflow')));
                    }
                    const adapter = adapterFor(effective);
                    const limit = effective.maxConcurrent;
                    await acquire(effective.providerId, limit, signal);
                    try {
                        await adapter.run({
                            effective,
                            request: normalized,
                            stream,
                            env: opts.env,
                            ...(opts.fetch ? { fetch: opts.fetch } : {}),
                            ...(signal ? { signal } : {}),
                            ...(streamOpts.onRawEvent ? { onRawEvent: streamOpts.onRawEvent } : {}),
                        }, (event) => queue.push(event));
                    }
                    finally {
                        release(effective.providerId);
                    }
                }
                catch (cause) {
                    queue.push({ type: 'error', error: cause instanceof LLMError ? cause : new LLMError('TRANSPORT', cause.message, { cause }) });
                }
                finally {
                    queue.end();
                }
            })();
        };
        return {
            [Symbol.asyncIterator]() {
                start();
                return queue[Symbol.asyncIterator]();
            },
        };
    }
    let schemaCache;
    const llm = {
        async chat(request) {
            return aggregate(eventsFor(request, {}, false), { allowEmpty: request?.promptCacheOptions?.prewarm === true });
        },
        chatStream(request, streamOpts = {}) {
            return eventsFor(request, streamOpts, true);
        },
        models() {
            return [...state.views(), ...discoveredViews()];
        },
        model(id, provider) {
            const declared = (state.raw.models ?? []).some((item) => item.id === id || (item.aliases ?? []).includes(id));
            const found = discoveredViews().find((view) => view.id === id && (!provider || view.provider === provider));
            if (found && !declared)
                return found;
            const view = state.modelView(id, provider) ?? found;
            if (view && provider && view.provider !== provider)
                return undefined;
            return view;
        },
        providers() {
            return state.providerViews();
        },
        describe() {
            return state.describe();
        },
        validate(next) {
            const candidate = next === undefined ? config : next;
            const parsedConfig = parseConfig(candidate, opts);
            const diagnostics = [...parsedConfig.diagnostics];
            if (!parsedConfig.config)
                return diagnostics;
            const candidateState = new ConfigState(parsedConfig.config, opts);
            for (const diagnostic of diagnosticsOf(candidateState)) {
                if (!diagnostics.some((d) => d.path === diagnostic.path && d.message === diagnostic.message))
                    diagnostics.push(diagnostic);
            }
            return diagnostics;
        },
        apply(next) {
            const parsedConfig = parseConfig(next, opts);
            const diagnostics = [...parsedConfig.diagnostics];
            if (!parsedConfig.config)
                return { ok: false, changed: [], diagnostics };
            const candidate = parsedConfig.config;
            const candidateState = new ConfigState(candidate, opts);
            for (const diagnostic of diagnosticsOf(candidateState)) {
                if (!diagnostics.some((d) => d.path === diagnostic.path && d.message === diagnostic.message))
                    diagnostics.push(diagnostic);
            }
            const delta = changed(config, candidate);
            const changedEntries = new Set(delta.filter((item) => !item.endsWith(':remove')).map((item) => item.slice(0, item.lastIndexOf(':'))));
            const blocking = diagnostics.filter((diagnostic) => {
                if (diagnostic.severity !== 'error')
                    return false;
                const key = entryIdOf(diagnostic.path, candidate);
                return key === undefined || changedEntries.has(key);
            });
            if (blocking.length > 0)
                return { ok: false, changed: [], diagnostics };
            config = parsedConfig.config;
            state = candidateState;
            discovered.clear();
            const event = { providers: [], families: [], models: [], global: [] };
            for (const item of delta) {
                if (item.startsWith('config:')) {
                    event.global.push(item);
                    continue;
                }
                const [section] = item.split(':');
                event[section].push(item);
            }
            for (const listener of listeners) {
                try {
                    listener(event);
                }
                catch { /* config is already applied; a bad listener must not roll it back */ }
            }
            return { ok: true, changed: delta, diagnostics };
        },
        async save() {
            if (!opts.source)
                throw new LLMError('INVALID_CONFIG', '没有配置来源路径，无法 save()');
            saveConfigFile(opts.source, config);
        },
        onConfigChange(fn) {
            listeners.add(fn);
            return () => listeners.delete(fn);
        },
        async discover(providerId) {
            const provider = state.providers().find((p) => p.id === providerId);
            if (!provider)
                throw new LLMError('INVALID_CONFIG', `provider 不存在：${providerId}`);
            if (provider.enabled === false)
                throw new LLMError('INVALID_CONFIG', `provider 已停用：${providerId}`);
            const effective = state.resolve((state.raw.models ?? []).find((m) => m.provider === providerId)?.id ?? `${providerId}/discover`, providerId);
            const discoveryErrors = effective.diagnostics.filter((diagnostic) => diagnostic.severity === 'error' && diagnostic.code !== 'NO_MATCH' && diagnostic.code !== 'AMBIGUOUS_MATCH');
            if (discoveryErrors.length > 0) {
                throw new LLMError('INVALID_CONFIG', discoveryErrors.map((d) => `${d.path}: ${d.message}`).join('; '), {
                    provider: effective.providerId,
                    model: effective.id,
                });
            }
            const apiKey = resolveApiKey(effective, opts.env);
            const headers = buildHeaders(effective, apiKey);
            const path = provider.discover?.path ?? '/models';
            const url = joinUrl(effective.baseUrl, path, '/models', provider.query);
            const spec = {
                url,
                method: 'GET',
                headers,
                streamIdleTimeoutMs: effective.streamIdleTimeoutMs,
                bodyIdleTimeoutMs: effective.bodyIdleTimeoutMs,
                connectTimeoutMs: effective.connectTimeoutMs,
                maxEventBytes: effective.maxEventBytes,
                maxResponseBytes: effective.maxResponseBytes,
                retry: effective.retry,
                provider: providerId,
                model: effective.id,
                errors: effective.errors,
                ...(opts.fetch ? { fetch: opts.fetch } : {}),
            };
            await acquire(providerId, effective.maxConcurrent);
            let json;
            try {
                ({ json } = await requestJson(spec));
            }
            finally {
                release(providerId);
            }
            return readCandidates(json, provider.discover?.readPath, {
                stripModelsPrefix: provider.interfaceType === 'gemini-generate-content',
            });
        },
        async refresh(providerId) {
            const candidates = await llm.discover(providerId);
            discovered.set(providerId, candidates);
            return candidates;
        },
        async embed(request) {
            const effective = effectiveFor(request.model, request.provider);
            const body = { model: effective.upstream, input: request.input };
            if (request.dimensions !== undefined)
                body.dimensions = request.dimensions;
            Object.assign(body, request.extra ?? {});
            const mapping = effective.provider.embed;
            const { json } = await endpointCall(effective, mapping, '/embeddings', body, request.signal);
            const vectors = selectPath(json, mapping?.readPath ?? '$.data[*].embedding');
            return { vectors, usage: usageOf(json) };
        },
        async rerank(request) {
            const effective = effectiveFor(request.model, request.provider);
            const body = {
                model: effective.upstream,
                query: request.query,
                documents: request.documents,
            };
            if (request.topN !== undefined)
                body.top_n = request.topN;
            Object.assign(body, request.extra ?? {});
            const mapping = effective.provider.rerank;
            const { json } = await endpointCall(effective, mapping, '/rerank', body, request.signal);
            const items = selectArray(json, mapping?.readPath ?? '$.results');
            const results = items.map((item, index) => {
                const entry = obj(item) ?? {};
                return {
                    index: num(entry.index) ?? index,
                    score: num(entry.relevance_score) ?? num(entry.score) ?? 0,
                    ...(str(entry.document) ? { document: str(entry.document) } : {}),
                };
            });
            return { results, usage: usageOf(json) };
        },
        async image(request) {
            const effective = effectiveFor(request.model, request.provider);
            const body = { model: effective.upstream, prompt: request.prompt };
            if (request.size !== undefined)
                body.size = request.size;
            if (request.n !== undefined)
                body.n = request.n;
            Object.assign(body, request.extra ?? {});
            const mapping = effective.provider.image;
            const { json } = await endpointCall(effective, mapping, '/images/generations', body, request.signal);
            const items = selectArray(json, mapping?.readPath ?? '$.data[*]');
            const images = items.map((item) => {
                const entry = obj(item) ?? {};
                return {
                    ...(str(entry.url) ? { url: str(entry.url) } : {}),
                    ...(str(entry.b64_json) ? { b64: str(entry.b64_json) } : {}),
                    ...(str(entry.media_type) ? { mediaType: str(entry.media_type) } : {}),
                };
            });
            return { images, usage: usageOf(json) };
        },
        concurrency() {
            const out = {};
            for (const provider of state.providers()) {
                const current = statsFor(provider.id);
                out[provider.id] = { active: current.active, queued: current.queued, peak: current.peak };
            }
            return out;
        },
        get schema() {
            return schemaCache ??= configJsonSchema();
        },
    };
    return llm;
}
function readCandidates(json, readPath, options = {}) {
    const root = obj(json);
    if (!root)
        return [];
    let items = [];
    if (readPath) {
        const path = readPath.replace(/^\$\.?/, '');
        const [arrayPath] = path.split('[*]');
        let cursor = root;
        for (const segment of (arrayPath ?? '').split('.').filter(Boolean)) {
            cursor = obj(cursor)?.[segment];
        }
        items = Array.isArray(cursor) ? cursor : [];
    }
    else if (Array.isArray(root.data)) {
        items = root.data;
    }
    else if (Array.isArray(root.models)) {
        items = root.models;
    }
    else if (root.models && typeof root.models === 'object') {
        items = Object.entries(root.models).map(([id, value]) => ({ id, ...(obj(value) ?? {}) }));
    }
    const out = [];
    for (const item of items) {
        if (typeof item === 'string') {
            out.push({ id: item });
            continue;
        }
        const entry = obj(item);
        if (!entry)
            continue;
        const rawId = str(entry.id) ?? str(entry.model) ?? str(entry.name);
        if (!rawId)
            continue;
        const id = options.stripModelsPrefix ? rawId.replace(/^models\//, '') : rawId;
        const contextWindow = num(entry.context_window) ?? num(entry.contextWindow) ?? num(entry.max_input_tokens) ?? num(entry.maxInputTokens) ??
            num(entry.inputTokenLimit);
        const maxOutput = num(entry.max_tokens) ?? num(entry.maxOutput) ?? num(entry.output_token_limit) ?? num(entry.outputTokenLimit);
        const displayName = str(entry.display_name) ?? str(entry.displayName) ?? str(entry.name);
        out.push({
            id,
            ...(displayName ? { name: displayName } : {}),
            ...(contextWindow !== undefined ? { contextWindow } : {}),
            ...(maxOutput !== undefined ? { maxOutput } : {}),
        });
    }
    return out;
}
export { loadConfig, configJsonSchema, saveConfigFile, parseConfig };
export { LLMError, isLLMError } from "./errors.js";
export { ConfigState } from "./config.js";
//# sourceMappingURL=index.js.map