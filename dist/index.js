import { LLMError } from "./errors.js";
import { ConfigState, configJsonSchema, loadConfig, parseConfig, saveConfigFile, } from "./config.js";
import { anthropicAdapter } from "./anthropic.js";
import { geminiAdapter } from "./gemini.js";
import { openaiChatAdapter } from "./openai-chat.js";
import { responsesAdapter } from "./responses.js";
import { selectArray, selectPath } from "./paths.js";
import { buildHeaders, PROTECTED_BODY_KEYS, resolveApiKey, isPresent } from "./params.js";
import { requestJson } from "./transport.js";
import { EMPTY_USAGE, joinUrl, num, obj, errorEnvelope, parseBase64DataUrl, str } from "./adapter.js";
const ENDPOINT_CORE_KEYS = {
    embed: new Set(['model', 'input', 'dimensions']),
    rerank: new Set(['model', 'query', 'documents', 'top_n']),
    image: new Set(['model', 'prompt', 'size', 'n']),
};
function validateEndpointRequest(kind, request) {
    const fail = (message) => {
        throw new LLMError('INVALID_REQUEST', message);
    };
    const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
    const requireRecord = (value, message) => {
        if (!isRecord(value))
            fail(message);
    };
    requireRecord(request, `${kind} 请求必须是对象`);
    if (typeof request.model !== 'string' || request.model.trim().length === 0)
        fail('model 必须是非空字符串');
    if (request.provider !== undefined && typeof request.provider !== 'string')
        fail('provider 必须是字符串');
    if (request.signal !== undefined && !(request.signal instanceof AbortSignal))
        fail('signal 必须是 AbortSignal');
    if (request.extra !== undefined)
        requireRecord(request.extra, 'extra 必须是对象');
    if (kind === 'embed') {
        const input = request.input;
        if (typeof input !== 'string' &&
            (!Array.isArray(input) || input.some((item) => typeof item !== 'string'))) {
            fail('input 必须是字符串或字符串数组');
        }
        if (request.dimensions !== undefined &&
            (typeof request.dimensions !== 'number' || !Number.isSafeInteger(request.dimensions) || request.dimensions <= 0)) {
            fail('dimensions 必须是正整数');
        }
    }
    else if (kind === 'rerank') {
        if (typeof request.query !== 'string')
            fail('query 必须是字符串');
        if (!Array.isArray(request.documents) || request.documents.some((item) => typeof item !== 'string')) {
            fail('documents 必须是字符串数组');
        }
        if (request.topN !== undefined &&
            (typeof request.topN !== 'number' || !Number.isSafeInteger(request.topN) || request.topN <= 0)) {
            fail('topN 必须是正整数');
        }
    }
    else {
        if (typeof request.prompt !== 'string')
            fail('prompt 必须是字符串');
        optionalEndpointString(request.size, 'size');
        if (request.n !== undefined &&
            (typeof request.n !== 'number' || !Number.isSafeInteger(request.n) || request.n <= 0)) {
            fail('n 必须是正整数');
        }
    }
    function optionalEndpointString(value, path) {
        if (value !== undefined && typeof value !== 'string')
            fail(`${path} 必须是字符串`);
    }
}
function mergeEndpointExtra(body, extra, kind) {
    for (const [key, value] of Object.entries(extra ?? {})) {
        if (ENDPOINT_CORE_KEYS[kind].has(key))
            continue;
        if (!isPresent(value))
            continue;
        body[key] = value;
    }
    return body;
}
/**
 * Discovery defaults to `/models` under the directory that already serves the
 * provider's chat endpoint, so gateways mounted at `/v1/chat/completions`
 * discover `/v1/models` instead of the host root.
 */
function discoveryPath(provider) {
    if (provider.discover?.path)
        return provider.discover.path;
    let endpoint = provider.path?.split(/[?#]/)[0]?.replace(/\/+$/, '');
    if (!endpoint)
        return '/models';
    // Templates such as `/models/{model}:{method}` do not identify a stable
    // discovery directory; require an explicit discover.path for those.
    if (endpoint.includes('{') || endpoint.includes('}'))
        return '/models';
    if (endpoint.endsWith('/models'))
        return endpoint;
    for (const suffix of ['/chat/completions', '/completions', '/messages', '/responses']) {
        if (endpoint.endsWith(suffix)) {
            endpoint = endpoint.slice(0, -suffix.length);
            break;
        }
    }
    return endpoint ? `${endpoint}/models` : '/models';
}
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
    const isRecord = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
    const requireRecord = (value, message) => {
        if (!isRecord(value))
            fail(message);
    };
    const optionalString = (value, path) => {
        if (value !== undefined && typeof value !== 'string')
            fail(`${path} 必须是字符串`);
    };
    const optionalBoolean = (value, path) => {
        if (value !== undefined && typeof value !== 'boolean')
            fail(`${path} 必须是布尔值`);
    };
    const stringArray = (value, path) => {
        if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) {
            fail(`${path} 必须是字符串数组`);
        }
    };
    const validateContent = (content, path) => {
        if (typeof content === 'string')
            return;
        if (!Array.isArray(content))
            return fail(`${path} 必须是字符串或内容块数组`);
        for (const [index, raw] of content.entries()) {
            const partPath = `${path}[${index}]`;
            requireRecord(raw, `${partPath} 必须是对象`);
            if (raw.promptCacheBreakpoint !== undefined) {
                requireRecord(raw.promptCacheBreakpoint, `${partPath}.promptCacheBreakpoint 必须是对象`);
            }
            optionalString(raw.signature, `${partPath}.signature`);
            switch (raw.type) {
                case 'text':
                    if (typeof raw.text !== 'string')
                        fail(`${partPath}.text 必须是字符串`);
                    break;
                case 'image':
                    if (typeof raw.data !== 'string')
                        fail(`${partPath}.data 必须是字符串`);
                    if (typeof raw.mediaType !== 'string')
                        fail(`${partPath}.mediaType 必须是字符串`);
                    break;
                case 'video':
                    // Position and url/data/mediaType invariants stay in validateRequest()
                    // so their established error messages remain intact.
                    break;
                default:
                    fail(`${partPath}.type 不支持 ${String(raw.type)}`);
            }
        }
    };
    const validateToolCall = (raw, path) => {
        requireRecord(raw, `${path} 必须是对象`);
        if (typeof raw.id !== 'string' || raw.id.length === 0)
            fail(`${path}.id 必须是非空字符串`);
        if (typeof raw.name !== 'string' || raw.name.length === 0)
            fail(`${path}.name 必须是非空字符串`);
        if (!isRecord(raw.input))
            fail(`${path}.input 必须是对象`);
        optionalString(raw.itemId, `${path}.itemId`);
        optionalString(raw.signature, `${path}.signature`);
        optionalString(raw.providerId, `${path}.providerId`);
        optionalBoolean(raw.async, `${path}.async`);
    };
    const validateReasoning = (raw, path) => {
        requireRecord(raw, `${path} 必须是对象`);
        for (const key of ['text', 'signature', 'redacted', 'encrypted']) {
            optionalString(raw[key], `${path}.${key}`);
        }
        if (raw.item !== undefined)
            requireRecord(raw.item, `${path}.item 必须是对象`);
        if (raw.items !== undefined) {
            const items = raw.items;
            if (!Array.isArray(items))
                return fail(`${path}.items 必须是对象数组`);
            for (const [index, item] of items.entries()) {
                requireRecord(item, `${path}.items[${index}] 必须是对象`);
            }
        }
        if (raw.blocks !== undefined) {
            const blocks = raw.blocks;
            if (!Array.isArray(blocks))
                return fail(`${path}.blocks 必须是数组`);
            for (const [index, block] of blocks.entries()) {
                const blockPath = `${path}.blocks[${index}]`;
                requireRecord(block, `${blockPath} 必须是对象`);
                if (block.type !== 'thinking' && block.type !== 'redacted_thinking') {
                    fail(`${blockPath}.type 不支持 ${String(block.type)}`);
                }
                optionalString(block.text, `${blockPath}.text`);
                optionalString(block.signature, `${blockPath}.signature`);
                optionalString(block.data, `${blockPath}.data`);
            }
        }
    };
    if (request === null || typeof request !== 'object' || Array.isArray(request))
        fail('请求必须是对象');
    if (typeof request.model !== 'string' || request.model.trim().length === 0)
        fail('model 必须是非空字符串');
    if (request.provider !== undefined && typeof request.provider !== 'string')
        fail('provider 必须是字符串');
    if (request.signal !== undefined && !(request.signal instanceof AbortSignal))
        fail('signal 必须是 AbortSignal');
    if (request.system !== undefined && typeof request.system !== 'string')
        fail('system 必须是字符串');
    if (request.systemSuffix !== undefined && typeof request.systemSuffix !== 'string')
        fail('systemSuffix 必须是字符串');
    const rawBody = request.rawBody;
    if (rawBody !== undefined)
        requireRecord(rawBody, 'rawBody 必须是对象');
    const hasRawBody = rawBody !== undefined;
    if (!hasRawBody) {
        const messages = request.messages;
        if (!Array.isArray(messages))
            return fail('messages 必须是数组');
        for (const [index, message] of messages.entries()) {
            requireRecord(message, `messages[${index}] 必须是对象`);
            const role = message.role;
            if (role !== 'user' && role !== 'assistant' && role !== 'tool' && role !== 'system') {
                fail(`messages[${index}].role 不支持 ${String(role)}`);
            }
            const content = message.content;
            if (content !== undefined)
                validateContent(content, `messages[${index}].content`);
            if ((role === 'user' || role === 'tool') && content === undefined) {
                fail(`messages[${index}].content 不能为空`);
            }
            if (role === 'tool') {
                if (typeof message.toolCallId !== 'string' || message.toolCallId.length === 0) {
                    fail(`messages[${index}].toolCallId 必须是非空字符串`);
                }
                optionalString(message.name, `messages[${index}].name`);
                optionalBoolean(message.isError, `messages[${index}].isError`);
            }
            if (role === 'assistant') {
                const calls = message.toolCalls;
                if (calls !== undefined) {
                    if (!Array.isArray(calls))
                        fail(`messages[${index}].toolCalls 必须是数组`);
                    for (const [callIndex, call] of calls.entries()) {
                        validateToolCall(call, `messages[${index}].toolCalls[${callIndex}]`);
                    }
                }
                if (message.reasoning !== undefined)
                    validateReasoning(message.reasoning, `messages[${index}].reasoning`);
            }
            if (role === 'system') {
                const changes = message.toolChanges;
                if (changes !== undefined) {
                    if (!isRecord(changes))
                        fail(`messages[${index}].toolChanges 必须是对象`);
                    if (changes.add !== undefined)
                        stringArray(changes.add, `messages[${index}].toolChanges.add`);
                    if (changes.remove !== undefined)
                        stringArray(changes.remove, `messages[${index}].toolChanges.remove`);
                }
                const output = message.outputConfig;
                if (output !== undefined) {
                    if (!isRecord(output))
                        fail(`messages[${index}].outputConfig 必须是对象`);
                    optionalString(output.effort, `messages[${index}].outputConfig.effort`);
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
    if (request.thinking !== undefined && request.thinking !== 'enabled' && request.thinking !== 'disabled' && request.thinking !== 'adaptive') {
        fail(`thinking 不支持 ${String(request.thinking)}`);
    }
    optionalString(request.effort, 'effort');
    if (request.thinkingBudgetTokens !== undefined &&
        (typeof request.thinkingBudgetTokens !== 'number' || !Number.isSafeInteger(request.thinkingBudgetTokens) || request.thinkingBudgetTokens <= 0)) {
        fail('thinkingBudgetTokens 必须是正整数');
    }
    if (request.stop !== undefined)
        stringArray(request.stop, 'stop');
    if (request.seed !== undefined && (typeof request.seed !== 'number' || !Number.isFinite(request.seed))) {
        fail('seed 必须是有限数字');
    }
    optionalBoolean(request.jsonMode, 'jsonMode');
    optionalBoolean(request.serverWebSearch, 'serverWebSearch');
    if (request.configurationUpdates !== undefined) {
        if (!Array.isArray(request.configurationUpdates))
            fail('configurationUpdates 必须是数组');
        for (const [index, update] of request.configurationUpdates.entries()) {
            requireRecord(update, `configurationUpdates[${index}] 必须是对象`);
            if (update.reasoning !== undefined) {
                requireRecord(update.reasoning, `configurationUpdates[${index}].reasoning 必须是对象`);
                optionalString(update.reasoning.effort, `configurationUpdates[${index}].reasoning.effort`);
            }
            if (update.text !== undefined) {
                requireRecord(update.text, `configurationUpdates[${index}].text 必须是对象`);
                if (update.text.format !== undefined) {
                    requireRecord(update.text.format, `configurationUpdates[${index}].text.format 必须是对象`);
                }
            }
        }
    }
    if (request.cacheBreakpoints !== undefined)
        stringArray(request.cacheBreakpoints, 'cacheBreakpoints');
    if (request.promptCacheOptions !== undefined) {
        requireRecord(request.promptCacheOptions, 'promptCacheOptions 必须是对象');
        optionalString(request.promptCacheOptions.mode, 'promptCacheOptions.mode');
        optionalString(request.promptCacheOptions.ttl, 'promptCacheOptions.ttl');
        optionalBoolean(request.promptCacheOptions.prewarm, 'promptCacheOptions.prewarm');
    }
    optionalString(request.promptCacheKey, 'promptCacheKey');
    if (request.headers !== undefined) {
        requireRecord(request.headers, 'headers 必须是对象');
        for (const [key, value] of Object.entries(request.headers)) {
            if (typeof value !== 'string')
                fail(`headers.${key} 必须是字符串`);
        }
    }
    if (request.extra !== undefined)
        requireRecord(request.extra, 'extra 必须是对象');
    for (const key of Object.keys(request.extra ?? {})) {
        if (PROTECTED_BODY_KEYS.includes(key))
            fail(`extra 不允许覆盖核心字段 ${key}`);
    }
    if (request.tools !== undefined && !Array.isArray(request.tools))
        fail('tools 必须是数组');
    for (const [index, tool] of (request.tools ?? []).entries()) {
        requireRecord(tool, `tools[${index}] 必须是对象`);
        if (typeof tool.name !== 'string' || tool.name.length === 0) {
            fail(`tools[${index}].name 必须是非空字符串`);
        }
        if (!isRecord(tool.parameters))
            fail(`tools[${index}].parameters 必须是对象`);
        optionalString(tool.description, `tools[${index}].description`);
        optionalBoolean(tool.async, `tools[${index}].async`);
        optionalBoolean(tool.deferLoading, `tools[${index}].deferLoading`);
    }
    if (request.deferredTools !== undefined)
        stringArray(request.deferredTools, 'deferredTools');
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
        const thinkingItems = [];
        const thinkingEndTexts = [];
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
                    else if (event.text) {
                        thinkingEndTexts.push(event.text);
                    }
                    if (event.signature !== undefined)
                        signature = event.signature;
                    redacted = event.redacted ?? redacted;
                    encrypted = event.encrypted ?? encrypted;
                    if (event.item) {
                        const itemId = typeof event.item.id === 'string' ? event.item.id : undefined;
                        const existing = itemId ? thinkingItems.findIndex((item) => item.id === itemId) : -1;
                        if (existing >= 0)
                            thinkingItems[existing] = event.item;
                        else
                            thinkingItems.push(event.item);
                        thinkingItem = event.item;
                    }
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
        const effectiveThinking = thinkingBlocks.length > 0
            ? blockText
            : (thinking || thinkingEndTexts.join('\n\n'));
        if (!opts.allowEmpty &&
            stopReason !== 'refusal' &&
            !text &&
            !textSignature &&
            !effectiveThinking &&
            thinkingBlocks.length === 0 &&
            !signature &&
            !redacted &&
            thinkingItems.length === 0 &&
            toolCalls.length === 0) {
            throw new LLMError('EMPTY_RESPONSE', '模型返回了空响应');
        }
        return {
            text,
            ...(textSignature ? { textSignature } : {}),
            ...(effectiveThinking || thinkingBlocks.length > 0 || signature || redacted || encrypted || thinkingItems.length > 0
                ? {
                    thinking: {
                        text: effectiveThinking,
                        ...(signature ? { signature } : {}),
                        ...(redacted ? { redacted } : {}),
                        ...(thinkingBlocks.length > 0 ? { blocks: thinkingBlocks } : {}),
                        ...(encrypted ? { encrypted } : {}),
                        ...(thinkingItem ? { item: thinkingItem } : {}),
                        ...(thinkingItems.length > 1 ? { items: thinkingItems } : {}),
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
    const duplicates = state.globalDiagnostics.filter((diagnostic) => diagnostic.code === 'DUPLICATE_ID' && diagnostic.severity === 'error');
    if (duplicates.length > 0) {
        throw new LLMError('INVALID_CONFIG', duplicates.map((d) => `${d.path}: ${d.message}`).join('; '));
    }
    const listeners = new Set();
    const discovered = new Map();
    const active = new Map();
    const waiting = new Map();
    const limits = new Map();
    const stats = new Map();
    function statsFor(provider) {
        const current = stats.get(provider) ?? { active: 0, queued: 0, peak: 0 };
        stats.set(provider, current);
        return current;
    }
    function wakeWaiters(provider) {
        const queue = waiting.get(provider);
        if (!queue?.length)
            return;
        waiting.delete(provider);
        for (const wake of queue)
            wake();
    }
    function syncConcurrencyLimits(next) {
        limits.clear();
        for (const provider of next.providers()) {
            limits.set(provider.id, next.providerEffective(provider.id).maxConcurrent);
        }
        // A raised limit has spare capacity now; requeued waiters re-check the
        // current limit and can acquire without waiting for an in-flight release.
        for (const provider of [...waiting.keys()])
            wakeWaiters(provider);
    }
    async function acquire(provider, limit, signal) {
        if (!limits.has(provider))
            limits.set(provider, limit);
        const counters = statsFor(provider);
        for (;;) {
            const currentLimit = limits.get(provider);
            if (!currentLimit || currentLimit <= 0)
                break;
            if ((active.get(provider) ?? 0) < currentLimit)
                break;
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
                        if (queue.length === 0 && waiting.get(provider) === queue)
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
        const queue = waiting.get(provider);
        const wake = queue?.shift();
        if (queue && queue.length === 0 && waiting.get(provider) === queue)
            waiting.delete(provider);
        wake?.();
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
        const providerViews = new Map(state.providerViews().map((view) => [view.id, view]));
        for (const [providerId, candidates] of discovered) {
            const provider = state.providers().find((item) => item.id === providerId);
            if (!provider)
                continue;
            const providerView = providerViews.get(providerId);
            for (const candidate of candidates) {
                out.push({
                    id: candidate.id,
                    provider: providerId,
                    force: provider.force ?? state.raw.force ?? false,
                    upstream: candidate.id,
                    interfaceType: provider.interfaceType,
                    contextWindow: candidate.contextWindow ?? state.raw.defaults?.contextWindow ?? 256_000,
                    maxOutput: candidate.maxOutput ?? state.raw.defaults?.maxOutput ?? 65_536,
                    capabilities: {},
                    defaults: {},
                    caching: provider.caching ?? state.raw.defaults?.caching ?? 'auto',
                    enabled: provider.enabled !== false,
                    source: 'discovered',
                    state: providerView?.state ?? 'error',
                    diagnostics: providerView?.diagnostics ?? [],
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
        const url = joinUrl(effective.baseUrl, mapping?.path ?? defaultPath, defaultPath, effective.query);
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
            const envelope = errorEnvelope(json);
            if (envelope) {
                throw new LLMError('TRANSPORT', envelope, {
                    provider: effective.providerId,
                    model: effective.id,
                });
            }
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
        let started = false;
        const start = () => {
            if (started)
                return;
            started = true;
            void (async () => {
                try {
                    validateRequestShape(request);
                    if (streamOpts.signal !== undefined && !(streamOpts.signal instanceof AbortSignal)) {
                        throw new LLMError('INVALID_REQUEST', 'stream signal 必须是 AbortSignal');
                    }
                    const signals = [
                        controller.signal,
                        ...(request.signal ? [request.signal] : []),
                        ...(streamOpts.signal ? [streamOpts.signal] : []),
                    ];
                    const signal = signals.length === 1 ? signals[0] : AbortSignal.any(signals);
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
            syncConcurrencyLimits(candidateState);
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
            const effective = state.providerEffective(providerId);
            const discoveryErrors = effective.diagnostics.filter((diagnostic) => diagnostic.severity === 'error' && diagnostic.code !== 'NO_MATCH' && diagnostic.code !== 'AMBIGUOUS_MATCH');
            if (discoveryErrors.length > 0) {
                throw new LLMError('INVALID_CONFIG', discoveryErrors.map((d) => `${d.path}: ${d.message}`).join('; '), {
                    provider: effective.providerId,
                    model: effective.id,
                });
            }
            const apiKey = resolveApiKey(effective, opts.env);
            const headers = buildHeaders(effective, apiKey);
            const path = discoveryPath(provider);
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
            const envelope = errorEnvelope(json);
            if (envelope) {
                throw new LLMError('TRANSPORT', envelope, {
                    provider: providerId,
                    model: effective.id,
                });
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
            validateEndpointRequest('embed', request);
            const effective = effectiveFor(request.model, request.provider);
            const body = { model: effective.upstream, input: request.input };
            if (request.dimensions !== undefined)
                body.dimensions = request.dimensions;
            mergeEndpointExtra(body, request.extra, 'embed');
            const mapping = effective.provider.embed;
            const { json } = await endpointCall(effective, mapping, '/embeddings', body, request.signal);
            const raw = selectPath(json, mapping?.readPath ?? '$.data[*].embedding');
            const vectors = raw.map((value) => {
                if (!Array.isArray(value) || value.some((item) => typeof item !== 'number' || !Number.isFinite(item))) {
                    throw new LLMError('TRANSPORT', 'embedding 响应不是数字向量', {
                        provider: effective.providerId,
                        model: effective.id,
                    });
                }
                return value;
            });
            return { vectors, usage: usageOf(json) };
        },
        async rerank(request) {
            validateEndpointRequest('rerank', request);
            const effective = effectiveFor(request.model, request.provider);
            const body = {
                model: effective.upstream,
                query: request.query,
                documents: request.documents,
            };
            if (request.topN !== undefined)
                body.top_n = request.topN;
            mergeEndpointExtra(body, request.extra, 'rerank');
            const mapping = effective.provider.rerank;
            const { json } = await endpointCall(effective, mapping, '/rerank', body, request.signal);
            const items = selectArray(json, mapping?.readPath ?? '$.results');
            const results = items.map((item) => {
                const entry = obj(item);
                if (!entry) {
                    throw new LLMError('TRANSPORT', 'rerank 响应项必须是对象', {
                        provider: effective.providerId,
                        model: effective.id,
                    });
                }
                const itemIndex = num(entry.index);
                const score = num(entry.relevance_score) ?? num(entry.score);
                if (itemIndex === undefined || !Number.isSafeInteger(itemIndex) || itemIndex < 0 || score === undefined) {
                    throw new LLMError('TRANSPORT', 'rerank 响应缺少合法的 index 或 score', {
                        provider: effective.providerId,
                        model: effective.id,
                    });
                }
                return {
                    index: itemIndex,
                    score,
                    ...(str(entry.document) ? { document: str(entry.document) } : {}),
                };
            });
            return { results, usage: usageOf(json) };
        },
        async image(request) {
            validateEndpointRequest('image', request);
            const effective = effectiveFor(request.model, request.provider);
            const body = { model: effective.upstream, prompt: request.prompt };
            if (request.size !== undefined)
                body.size = request.size;
            if (request.n !== undefined)
                body.n = request.n;
            mergeEndpointExtra(body, request.extra, 'image');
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