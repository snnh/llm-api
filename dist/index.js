import { LLMError } from "./errors.js";
import { ConfigState, configJsonSchema, loadConfig, parseConfig, saveConfigFile, toView, } from "./config.js";
import { anthropicAdapter } from "./anthropic.js";
import { geminiAdapter } from "./gemini.js";
import { openaiChatAdapter } from "./openai-chat.js";
import { buildResponseContinuationBody, buildResponsesBody, buildResponsesInput, convertTools, parseResponsesResponse, responsesAdapter, } from "./responses.js";
import { selectArray, selectPath } from "./paths.js";
import { buildHeaders, PROTECTED_BODY_KEYS, resolveApiKey, isPresent, isUnsafeObjectKey, supportsOutputConfigEffort } from "./params.js";
import { requestJson } from "./transport.js";
import { EMPTY_USAGE, audioFormat, joinUrl, num, obj, errorEnvelope, parseBase64DataUrl, str, transportSpec } from "./adapter.js";
import { buildDecisionBody, decisionPath, isDecisionInterface, parseDecisionResponse, validateDecisionRequest, } from "./decision.js";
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
        if (ENDPOINT_CORE_KEYS[kind].has(key) || isUnsafeObjectKey(key))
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
    for (const suffix of ['/chat/completions', '/completions', '/messages', '/responses', '/systemone', '/decisions']) {
        if (endpoint.endsWith(suffix)) {
            endpoint = endpoint.slice(0, -suffix.length);
            break;
        }
    }
    return endpoint ? `${endpoint}/models` : '/models';
}
function estimateBytes(value) {
    let size = 0;
    const seen = new WeakSet();
    const stack = [value];
    while (stack.length > 0) {
        const item = stack.pop();
        if (item === null || item === undefined) {
            size += 4;
            continue;
        }
        if (typeof item === 'string') {
            size += Buffer.byteLength(item, 'utf8');
            continue;
        }
        if (typeof item === 'number' || typeof item === 'boolean') {
            size += 8;
            continue;
        }
        if (item instanceof Error) {
            size += 64 + Buffer.byteLength(item.message, 'utf8');
            continue;
        }
        if (item instanceof ArrayBuffer) {
            size += item.byteLength;
            continue;
        }
        if (ArrayBuffer.isView(item)) {
            size += item.byteLength;
            continue;
        }
        if (typeof item !== 'object') {
            size += 8;
            continue;
        }
        if (seen.has(item))
            continue;
        seen.add(item);
        if (Array.isArray(item)) {
            size += 2 + item.length;
            for (const child of item)
                stack.push(child);
            continue;
        }
        size += 2;
        for (const [key, child] of Object.entries(item)) {
            size += Buffer.byteLength(key, 'utf8') + 4;
            stack.push(child);
        }
    }
    return size;
}
class Queue {
    onCancel;
    items = [];
    head = 0;
    bufferedBytes = 0;
    waiters = [];
    ended = false;
    cancelled = false;
    maxItems = 0;
    maxBytes = 0;
    overflowItem;
    onOverflow;
    byteOverflowItem;
    onByteOverflow;
    constructor(onCancel) {
        this.onCancel = onCancel;
    }
    setOverflow(maxItems, overflowItem, onOverflow) {
        this.maxItems = maxItems;
        this.overflowItem = overflowItem;
        this.onOverflow = onOverflow;
    }
    setByteOverflow(maxBytes, overflowItem, onOverflow) {
        this.maxBytes = maxBytes;
        this.byteOverflowItem = overflowItem;
        this.onByteOverflow = onOverflow;
    }
    push(item) {
        if (this.ended)
            return;
        if (this.maxItems > 0 && this.items.length - this.head >= this.maxItems && this.overflowItem) {
            this.ended = true;
            this.items.push({ value: this.overflowItem(), bytes: 0 });
            try {
                this.onOverflow?.();
            }
            catch { /* aborting is best-effort */ }
            this.wake();
            return;
        }
        const bytes = this.maxBytes > 0 ? estimateBytes(item) : 0;
        if (this.maxBytes > 0 && this.bufferedBytes + bytes > this.maxBytes && this.byteOverflowItem) {
            this.ended = true;
            this.items.push({ value: this.byteOverflowItem(), bytes: 0 });
            try {
                this.onByteOverflow?.();
            }
            catch { /* aborting is best-effort */ }
            this.wake();
            return;
        }
        this.items.push({ value: item, bytes });
        this.bufferedBytes += bytes;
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
        this.bufferedBytes = 0;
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
            this.bufferedBytes = 0;
            return undefined;
        }
        const buffered = this.items[this.head];
        this.head += 1;
        this.bufferedBytes = Math.max(0, this.bufferedBytes - buffered.bytes);
        if (this.head > 1024 && this.head * 2 >= this.items.length) {
            this.items = this.items.slice(this.head);
            this.head = 0;
        }
        return buffered.value;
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
function validateRequestShape(request, context, options = {}) {
    const fail = (message) => {
        throw new LLMError('INVALID_REQUEST', message, context);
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
                case 'audio':
                    optionalString(raw.fileId, `${partPath}.fileId`);
                    optionalString(raw.data, `${partPath}.data`);
                    optionalString(raw.mediaType, `${partPath}.mediaType`);
                    optionalString(raw.url, `${partPath}.url`);
                    if (raw.sampleRate !== undefined &&
                        (typeof raw.sampleRate !== 'number' || !Number.isSafeInteger(raw.sampleRate))) {
                        fail(`${partPath}.sampleRate 必须是整数`);
                    }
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
    if (request.model.length > 256)
        fail('model 长度不能超过 256');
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
        if (messages.length === 0 && !options.allowEmptyMessages)
            return fail('messages 至少需要一条消息');
        for (const [index, message] of messages.entries()) {
            requireRecord(message, `messages[${index}] 必须是对象`);
            const role = message.role;
            if (role !== 'user' && role !== 'assistant' && role !== 'tool' && role !== 'system') {
                fail(`messages[${index}].role 不支持 ${String(role)}`);
            }
            optionalString(message.id, `messages[${index}].id`);
            const content = message.content;
            if (content !== undefined)
                validateContent(content, `messages[${index}].content`);
            const emptyContent = content === undefined || content === '' ||
                (Array.isArray(content) && content.length === 0);
            if ((role === 'user' || role === 'tool') && emptyContent) {
                fail(`messages[${index}].content 不能为空`);
            }
            if (role === 'assistant' && emptyContent &&
                !(Array.isArray(message.toolCalls) && message.toolCalls.length > 0) &&
                message.reasoning === undefined) {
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
    if (request.reasoningMode !== undefined && request.reasoningMode !== 'standard' && request.reasoningMode !== 'pro') {
        fail(`reasoningMode 不支持 ${String(request.reasoningMode)}`);
    }
    if (request.serviceTier !== undefined && (typeof request.serviceTier !== 'string' || request.serviceTier.length === 0)) {
        fail('serviceTier 必须是非空字符串');
    }
    if (request.persistentReasoning !== undefined && request.persistentReasoning !== '24h') {
        fail('persistentReasoning 只支持 "24h"');
    }
    optionalBoolean(request.background, 'background');
    optionalBoolean(request.store, 'store');
    if (request.previousResponseId !== undefined &&
        (typeof request.previousResponseId !== 'string' || request.previousResponseId.length === 0)) {
        fail('previousResponseId 必须是非空字符串');
    }
    if (request.backgroundOptions !== undefined) {
        requireRecord(request.backgroundOptions, 'backgroundOptions 必须是对象');
        const window = request.backgroundOptions.completionWindow;
        if (window !== undefined && window !== 'soonest' && window !== '2h' && window !== '8h') {
            fail(`backgroundOptions.completionWindow 不支持 ${String(window)}`);
        }
        if (request.backgroundOptions.continuationId !== undefined &&
            (typeof request.backgroundOptions.continuationId !== 'string' || request.backgroundOptions.continuationId.length === 0)) {
            fail('backgroundOptions.continuationId 必须是非空字符串');
        }
    }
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
                if (update.reasoning.experimental !== undefined) {
                    requireRecord(update.reasoning.experimental, `configurationUpdates[${index}].reasoning.experimental 必须是对象`);
                    if (update.reasoning.experimental.persistent !== undefined) {
                        requireRecord(update.reasoning.experimental.persistent, `configurationUpdates[${index}].reasoning.experimental.persistent 必须是对象`);
                        if (update.reasoning.experimental.persistent.deadline !== '24h') {
                            fail(`configurationUpdates[${index}].reasoning.experimental.persistent.deadline 只支持 "24h"`);
                        }
                    }
                }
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
    for (const diagnostic of state.familyDiagnostics())
        add(diagnostic);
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
function appendDiagnostics(out, extra) {
    const seen = new Set(out.map((diagnostic) => `${diagnostic.path}\u0000${diagnostic.message}`));
    for (const diagnostic of extra) {
        const key = `${diagnostic.path}\u0000${diagnostic.message}`;
        if (seen.has(key))
            continue;
        seen.add(key);
        out.push(diagnostic);
    }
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
        let truncated = false;
        let serviceTier;
        let responseId;
        let outputItems;
        let reasoningDeadline;
        let currentTime;
        const serverTools = [];
        const webSearchCalls = [];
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
                case 'reasoning_deadline':
                    reasoningDeadline = {
                        ...(event.id ? { id: event.id } : {}),
                        deadline: event.deadline,
                        ...(event.reason ? { reason: event.reason } : {}),
                    };
                    break;
                case 'current_time':
                    currentTime = event.currentTime;
                    break;
                case 'server_tool':
                    serverTools.push({ tool: event.tool, phase: event.phase });
                    break;
                case 'web_search_call':
                    webSearchCalls.push(event.item);
                    break;
                case 'done':
                    stopReason = event.stopReason;
                    truncated = event.truncated === true;
                    if (event.serviceTier)
                        serviceTier = event.serviceTier;
                    if (event.responseId)
                        responseId = event.responseId;
                    if (event.outputItems)
                        outputItems = event.outputItems;
                    if (event.reasoningDeadline)
                        reasoningDeadline = event.reasoningDeadline;
                    if (event.currentTime)
                        currentTime = event.currentTime;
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
            toolCalls.length === 0 &&
            serverTools.length === 0 &&
            webSearchCalls.length === 0 &&
            (outputItems?.length ?? 0) === 0) {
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
            ...(truncated ? { truncated: true } : {}),
            ...(serviceTier ? { serviceTier } : {}),
            ...(responseId ? { responseId } : {}),
            ...(outputItems ? { outputItems } : {}),
            ...(reasoningDeadline ? { reasoningDeadline } : {}),
            ...(currentTime ? { currentTime } : {}),
            ...(serverTools.length > 0 ? { serverTools } : {}),
            ...(webSearchCalls.length > 0 ? { webSearchCalls } : {}),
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
    if (isDecisionInterface(effective.interfaceType)) {
        throw new LLMError('UNSUPPORTED_FEATURE', '决策模型请使用 llm.decide()', {
            provider: effective.providerId,
            model: effective.id,
        });
    }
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
    if (opts.validateOnCreate) {
        const errors = diagnosticsOf(state).filter((diagnostic) => diagnostic.severity === 'error');
        if (errors.length > 0) {
            throw new LLMError('INVALID_CONFIG', errors.map((d) => `${d.path}: ${d.message}`).join('; '));
        }
    }
    const listeners = new Set();
    const discovered = new Map();
    let discoveredViewsCache;
    let discoveredIndex;
    const active = new Map();
    const waiting = new Map();
    const limits = new Map();
    const stats = new Map();
    function statsFor(provider) {
        const current = stats.get(provider) ?? { active: 0, queued: 0, peak: 0 };
        stats.set(provider, current);
        return current;
    }
    function wakeWaiters(provider, max = Infinity) {
        const queue = waiting.get(provider);
        if (!queue?.length)
            return;
        const batch = max === Infinity ? queue.splice(0) : queue.splice(0, Math.max(1, max));
        if (queue.length === 0)
            waiting.delete(provider);
        for (const wake of batch)
            wake();
    }
    function wakeNextIfCapacity(provider) {
        const limit = limits.get(provider);
        if (limit && limit > 0 && (active.get(provider) ?? 0) >= limit)
            return;
        wakeWaiters(provider, 1);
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
            if (signal?.aborted) {
                wakeNextIfCapacity(provider);
                throw new LLMError('ABORTED', '请求在排队时已取消');
            }
            const currentLimit = limits.get(provider);
            if (!currentLimit || currentLimit <= 0)
                break;
            if ((active.get(provider) ?? 0) < currentLimit)
                break;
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
                        wakeNextIfCapacity(provider);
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
            if (signal?.aborted) {
                wakeNextIfCapacity(provider);
                throw new LLMError('ABORTED', '请求在排队时已取消');
            }
        }
        if (signal?.aborted) {
            wakeNextIfCapacity(provider);
            throw new LLMError('ABORTED', '请求在排队时已取消');
        }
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
        // Wake one waiter per released slot; abort/requeue paths hand the slot on.
        wakeWaiters(provider, 1);
    }
    function validateRequest(effective, request) {
        const unsupported = (detail) => {
            throw new LLMError('UNSUPPORTED_FEATURE', `暂不支持该功能：${detail}`, {
                provider: effective.providerId,
                model: effective.id,
            });
        };
        // Scan messages/content once to detect everything the later checks need;
        // large text-only conversations otherwise walk the same parts 5-6 times.
        let hasVideo = false;
        let hasImage = false;
        let hasAudio = false;
        let hasCacheBreakpoint = false;
        let midSystem;
        for (const message of request.messages) {
            if (message.role === 'system' && !midSystem && (message.toolChanges || message.outputConfig)) {
                midSystem = message;
            }
            if (!Array.isArray(message.content))
                continue;
            let messageHasVideo = false;
            let messageHasImage = false;
            for (const part of message.content) {
                if (part.type === 'video') {
                    messageHasVideo = true;
                    if (message.role === 'user')
                        hasVideo = true;
                }
                else if (part.type === 'image') {
                    messageHasImage = true;
                    hasImage = true;
                }
                else if (part.type === 'audio') {
                    hasAudio = true;
                }
                if ((part.type === 'text' || part.type === 'audio') && part.promptCacheBreakpoint) {
                    hasCacheBreakpoint = true;
                }
            }
            if (message.role !== 'user' && messageHasVideo) {
                throw new LLMError('UNSUPPORTED_FEATURE', '视频输入只支持 user 消息', {
                    provider: effective.providerId,
                    model: effective.id,
                });
            }
            if (message.role !== 'user' && messageHasImage) {
                const allowed = (message.role === 'assistant' && effective.interfaceType === 'gemini-generate-content') ||
                    (message.role === 'tool' && effective.interfaceType !== 'gemini-generate-content');
                if (!allowed) {
                    throw new LLMError('UNSUPPORTED_FEATURE', `图片输入不支持 ${message.role} 消息（${effective.interfaceType}）`, {
                        provider: effective.providerId,
                        model: effective.id,
                    });
                }
            }
        }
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
        if (!effective.force && hasImage && effective.capabilities.modalities && !effective.capabilities.modalities.includes('image')) {
            throw new LLMError('UNSUPPORTED_FEATURE', `模型 ${effective.id} 未声明图片输入`, {
                provider: effective.providerId,
                model: effective.id,
            });
        }
        if (hasAudio) {
            for (const message of request.messages) {
                if (!Array.isArray(message.content))
                    continue;
                for (const part of message.content) {
                    if (part.type !== 'audio')
                        continue;
                    if (message.role !== 'user') {
                        throw new LLMError('UNSUPPORTED_FEATURE', '音频输入只支持 user 消息', {
                            provider: effective.providerId,
                            model: effective.id,
                        });
                    }
                    const fileId = 'fileId' in part ? part.fileId : undefined;
                    const data = 'data' in part ? part.data : undefined;
                    const url = 'url' in part ? part.url : undefined;
                    const mediaType = 'mediaType' in part ? part.mediaType : undefined;
                    const sampleRate = 'sampleRate' in part ? part.sampleRate : undefined;
                    const sources = [fileId, data, url].filter((value) => value !== undefined).length;
                    if (sources !== 1) {
                        throw new LLMError('INVALID_REQUEST', '音频块必须提供 fileId、data + mediaType 或 url 三者之一', {
                            provider: effective.providerId,
                            model: effective.id,
                        });
                    }
                    if (fileId !== undefined && (typeof fileId !== 'string' || fileId.length === 0)) {
                        throw new LLMError('INVALID_REQUEST', '音频 fileId 必须是非空字符串', {
                            provider: effective.providerId,
                            model: effective.id,
                        });
                    }
                    if (data !== undefined) {
                        if (typeof data !== 'string' || data.length === 0) {
                            throw new LLMError('INVALID_REQUEST', '音频 data 必须是非空 base64 字符串', {
                                provider: effective.providerId,
                                model: effective.id,
                            });
                        }
                        if (data.toLowerCase().startsWith('data:')) {
                            throw new LLMError('INVALID_REQUEST', '音频 data 必须是 raw base64，不能带 data: 前缀', {
                                provider: effective.providerId,
                                model: effective.id,
                            });
                        }
                        if (typeof mediaType !== 'string' || mediaType.length === 0) {
                            throw new LLMError('INVALID_REQUEST', '音频 data 必须提供 mediaType', {
                                provider: effective.providerId,
                                model: effective.id,
                            });
                        }
                        if (sampleRate !== undefined) {
                            if (typeof sampleRate !== 'number' || !Number.isSafeInteger(sampleRate) ||
                                sampleRate < 8000 || sampleRate > 48000) {
                                throw new LLMError('INVALID_REQUEST', '音频 sampleRate 必须是 8000–48000 的整数', {
                                    provider: effective.providerId,
                                    model: effective.id,
                                });
                            }
                            if (effective.interfaceType !== 'openai-responses') {
                                throw new LLMError('UNSUPPORTED_FEATURE', '音频 sampleRate 只在 openai-responses 上可用', {
                                    provider: effective.providerId,
                                    model: effective.id,
                                });
                            }
                            if (mediaType.toLowerCase() !== 'audio/pcm') {
                                throw new LLMError('INVALID_REQUEST', '音频 sampleRate 只适用于 audio/pcm', {
                                    provider: effective.providerId,
                                    model: effective.id,
                                });
                            }
                        }
                    }
                    if (sampleRate !== undefined && data === undefined) {
                        throw new LLMError('INVALID_REQUEST', '音频 sampleRate 只适用于 data + mediaType', {
                            provider: effective.providerId,
                            model: effective.id,
                        });
                    }
                    if (url !== undefined) {
                        if (typeof url !== 'string' || url.length === 0) {
                            throw new LLMError('INVALID_REQUEST', '音频 URL 必须是非空字符串', {
                                provider: effective.providerId,
                                model: effective.id,
                            });
                        }
                        if (url.toLowerCase().startsWith('data:') && !parseBase64DataUrl(url)) {
                            throw new LLMError('INVALID_REQUEST', '音频 data URL 必须是 base64 编码', {
                                provider: effective.providerId,
                                model: effective.id,
                            });
                        }
                        if (mediaType !== undefined && (typeof mediaType !== 'string' || mediaType.length === 0)) {
                            throw new LLMError('INVALID_REQUEST', '音频 URL 的 mediaType 必须是非空字符串', {
                                provider: effective.providerId,
                                model: effective.id,
                            });
                        }
                    }
                    const mediaTypeForCheck = mediaType ?? (url !== undefined ? parseBase64DataUrl(url)?.mediaType : undefined);
                    if (effective.interfaceType === 'openai-responses' &&
                        mediaTypeForCheck?.toLowerCase() === 'audio/pcm' &&
                        sampleRate === undefined) {
                        throw new LLMError('INVALID_REQUEST', 'Responses 的 audio/pcm 必须提供 sampleRate', {
                            provider: effective.providerId,
                            model: effective.id,
                        });
                    }
                    if (effective.interfaceType === 'anthropic-messages') {
                        unsupported('Anthropic Messages 不支持音频输入');
                    }
                    if (effective.interfaceType === 'openai-chat-completions') {
                        if (fileId !== undefined || url !== undefined) {
                            unsupported('Chat Completions 音频只支持内联 data + mediaType');
                        }
                        if (!mediaType || !audioFormat(mediaType)) {
                            throw new LLMError('UNSUPPORTED_FEATURE', 'Chat Completions 音频只支持 audio/wav 或 audio/mpeg（mp3）', {
                                provider: effective.providerId,
                                model: effective.id,
                            });
                        }
                    }
                    if (effective.interfaceType === 'gemini-generate-content') {
                        if (fileId !== undefined)
                            unsupported('Gemini 音频只支持 data 或 url，不支持 fileId');
                        if (url !== undefined && !url.toLowerCase().startsWith('data:') && !mediaType) {
                            throw new LLMError('INVALID_REQUEST', 'Gemini 音频 URL 必须提供 mediaType', {
                                provider: effective.providerId,
                                model: effective.id,
                            });
                        }
                    }
                }
            }
        }
        if (!effective.force && hasAudio && effective.capabilities.modalities && !effective.capabilities.modalities.includes('audio')) {
            throw new LLMError('UNSUPPORTED_FEATURE', `模型 ${effective.id} 未声明音频输入`, {
                provider: effective.providerId,
                model: effective.id,
            });
        }
        const responsesOnly = effective.interfaceType === 'openai-responses';
        if (request.persistentReasoning !== undefined) {
            if (!responsesOnly) {
                throw new LLMError('UNSUPPORTED_FEATURE', 'persistentReasoning 只在 openai-responses 上可用', {
                    provider: effective.providerId,
                    model: effective.id,
                });
            }
            if (request.effort !== undefined) {
                throw new LLMError('INVALID_REQUEST', 'persistentReasoning 不能与 effort 同时使用', {
                    provider: effective.providerId,
                    model: effective.id,
                });
            }
            if (request.reasoningMode === 'pro') {
                throw new LLMError('INVALID_REQUEST', 'persistentReasoning 不能与 reasoningMode=pro 同时使用', {
                    provider: effective.providerId,
                    model: effective.id,
                });
            }
            if (request.configurationUpdates?.some((update) => update.reasoning?.effort !== undefined)) {
                throw new LLMError('INVALID_REQUEST', 'persistentReasoning 不能与 configurationUpdates.reasoning.effort 同时使用', {
                    provider: effective.providerId,
                    model: effective.id,
                });
            }
            if (!effective.force && effective.capabilities.persistentReasoning !== true) {
                throw new LLMError('UNSUPPORTED_FEATURE', `模型 ${effective.id} 未声明 persistentReasoning 能力`, {
                    provider: effective.providerId,
                    model: effective.id,
                });
            }
            if (request.store === false && !effective.force && effective.capabilities.responsesEncryptedReplay !== true) {
                throw new LLMError('UNSUPPORTED_FEATURE', `模型 ${effective.id} 未声明无状态加密推理回放能力`, {
                    provider: effective.providerId,
                    model: effective.id,
                });
            }
        }
        if ((request.background === true || request.backgroundOptions !== undefined) && !responsesOnly) {
            throw new LLMError('UNSUPPORTED_FEATURE', 'background 只在 openai-responses 上可用', {
                provider: effective.providerId,
                model: effective.id,
            });
        }
        if (request.backgroundOptions !== undefined && request.background !== true && request.persistentReasoning === undefined) {
            throw new LLMError('INVALID_REQUEST', 'backgroundOptions 需要 background=true 或 persistentReasoning', {
                provider: effective.providerId,
                model: effective.id,
            });
        }
        if (request.previousResponseId !== undefined) {
            if (!responsesOnly) {
                throw new LLMError('UNSUPPORTED_FEATURE', 'previousResponseId 只在 openai-responses 上可用', {
                    provider: effective.providerId,
                    model: effective.id,
                });
            }
            if (request.rawBody) {
                throw new LLMError('INVALID_REQUEST', 'previousResponseId 不能与 rawBody 同时使用', {
                    provider: effective.providerId,
                    model: effective.id,
                });
            }
        }
        if (request.store !== undefined && !responsesOnly) {
            throw new LLMError('UNSUPPORTED_FEATURE', 'store 只在 openai-responses 上可用', {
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
            throw new LLMError('UNSUPPORTED_FEATURE', '暂不支持该功能：Gemini generateContent 不支持延迟加载工具', {
                provider: effective.providerId,
                model: effective.id,
            });
        }
        if (midSystem && effective.interfaceType !== 'anthropic-messages') {
            throw new LLMError('UNSUPPORTED_FEATURE', '工具变更/逐消息 effort 只在 anthropic-messages 上可用', {
                provider: effective.providerId,
                model: effective.id,
            });
        }
        if (midSystem && effective.interfaceType === 'anthropic-messages') {
            for (const message of request.messages) {
                if (message.role !== 'system')
                    continue;
                if (message.outputConfig?.effort && !effective.force && !supportsOutputConfigEffort(effective)) {
                    throw new LLMError('UNSUPPORTED_FEATURE', '暂不支持该功能：逐消息 outputConfig.effort 需要 Anthropic 思考形态或 outputConfigEffort 能力', {
                        provider: effective.providerId,
                        model: effective.id,
                    });
                }
                if (!message.toolChanges)
                    continue;
                const { add, remove } = message.toolChanges;
                if (add) {
                    for (const name of add) {
                        if (!toolNames.has(name)) {
                            throw new LLMError('INVALID_REQUEST', `工具变更引用了未声明的工具 ${name}`, {
                                provider: effective.providerId,
                                model: effective.id,
                            });
                        }
                    }
                }
                if (remove) {
                    for (const name of remove) {
                        if (!toolNames.has(name)) {
                            throw new LLMError('INVALID_REQUEST', `工具变更引用了未声明的工具 ${name}`, {
                                provider: effective.providerId,
                                model: effective.id,
                            });
                        }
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
            throw new LLMError('UNSUPPORTED_FEATURE', '暂不支持该功能：Responses API 不支持延迟加载工具', {
                provider: effective.providerId,
                model: effective.id,
            });
        }
        if (hasCacheBreakpoint && effective.interfaceType !== 'openai-responses') {
            throw new LLMError('UNSUPPORTED_FEATURE', 'promptCacheBreakpoint 只在 openai-responses 上可用', {
                provider: effective.providerId,
                model: effective.id,
            });
        }
        if (hasCacheBreakpoint) {
            for (const message of request.messages) {
                if (!Array.isArray(message.content))
                    continue;
                for (const part of message.content) {
                    if ((part.type !== 'text' && part.type !== 'audio') || !part.promptCacheBreakpoint)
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
            const isResponses = effective.interfaceType === 'openai-responses';
            const isChat = effective.interfaceType === 'openai-chat-completions';
            if (!isResponses && !isChat) {
                throw new LLMError('UNSUPPORTED_FEATURE', 'promptCacheOptions 只在 OpenAI 协议上可用', {
                    provider: effective.providerId,
                    model: effective.id,
                });
            }
            const { mode, ttl, prewarm } = request.promptCacheOptions;
            if (isChat) {
                if (mode !== undefined && mode !== 'implicit') {
                    throw new LLMError('INVALID_REQUEST', `promptCacheOptions.mode 在 openai-chat-completions 上不支持 ${String(mode)}`, {
                        provider: effective.providerId,
                        model: effective.id,
                    });
                }
                if (ttl !== undefined && ttl !== '5m' && ttl !== '1h') {
                    throw new LLMError('INVALID_REQUEST', `promptCacheOptions.ttl 在 openai-chat-completions 上不支持 ${String(ttl)}`, {
                        provider: effective.providerId,
                        model: effective.id,
                    });
                }
                if (prewarm === true) {
                    throw new LLMError('UNSUPPORTED_FEATURE', 'promptCacheOptions.prewarm 只在 openai-responses 上可用', {
                        provider: effective.providerId,
                        model: effective.id,
                    });
                }
            }
            else {
                if (mode !== undefined && mode !== 'implicit' && mode !== 'explicit') {
                    throw new LLMError('INVALID_REQUEST', `promptCacheOptions.mode 不支持 ${String(mode)}`, {
                        provider: effective.providerId,
                        model: effective.id,
                    });
                }
                if (ttl !== undefined && ttl !== '5m' && ttl !== '1h' && ttl !== '30m' && ttl !== '12h') {
                    throw new LLMError('INVALID_REQUEST', `promptCacheOptions.ttl 不支持 ${String(ttl)}`, {
                        provider: effective.providerId,
                        model: effective.id,
                    });
                }
            }
        }
        const thinkingStyle = effective.capabilities.thinkingStyle;
        const usesThinking = request.thinking !== undefined ||
            request.effort !== undefined ||
            request.thinkingBudgetTokens !== undefined;
        if (usesThinking) {
            if (!thinkingStyle)
                unsupported('模型没有声明 thinkingStyle');
            const styleUnsupported = (effective.interfaceType === 'anthropic-messages' &&
                (thinkingStyle === 'enable_thinking' || thinkingStyle === 'effort_only')) ||
                (effective.interfaceType === 'gemini-generate-content' && thinkingStyle === 'enable_thinking') ||
                (effective.interfaceType === 'openai-chat-completions' &&
                    (thinkingStyle === 'extended' || thinkingStyle === 'adaptive'));
            if (styleUnsupported)
                unsupported(`thinkingStyle=${thinkingStyle} 不适用于 ${effective.interfaceType}`);
            if (request.thinking !== undefined && effective.interfaceType === 'openai-responses') {
                unsupported('Responses 不支持 request.thinking');
            }
        }
        if (!effective.force && usesThinking) {
            if (request.thinking && effective.interfaceType === 'openai-chat-completions' && thinkingStyle === 'effort_only') {
                unsupported('effort_only 不能发送 thinking 开关');
            }
            if (request.thinking === 'disabled' && thinkingStyle === 'fixed') {
                unsupported('fixed 思考形态不支持 disabled');
            }
            if (request.thinking && effective.capabilities.thinking && !effective.capabilities.thinking.includes(request.thinking)) {
                throw new LLMError('INVALID_REQUEST', `模型 ${effective.id} 不支持思考模式 ${request.thinking}`, {
                    provider: effective.providerId,
                    model: effective.id,
                });
            }
            if (request.thinking === 'adaptive' && thinkingStyle === 'thinking' &&
                effective.interfaceType === 'openai-chat-completions') {
                unsupported('chat-completions 的 thinking 形态不支持 adaptive');
            }
            if (request.effort && effective.interfaceType === 'anthropic-messages' &&
                thinkingStyle === 'thinking' && !effective.capabilities.outputConfigEffort) {
                unsupported('Anthropic thinking 形态需要 outputConfigEffort 才能发送 effort');
            }
            if (request.effort && effective.interfaceType === 'gemini-generate-content' &&
                thinkingStyle !== 'effort_only' && thinkingStyle !== 'adaptive') {
                unsupported('Gemini 的 extended/fixed 思考形态不接受 effort');
            }
            if (request.thinkingBudgetTokens !== undefined) {
                const budgetSupported = (effective.interfaceType === 'anthropic-messages' && thinkingStyle === 'extended') ||
                    effective.interfaceType === 'gemini-generate-content';
                if (!budgetSupported)
                    unsupported(`${effective.interfaceType} 不支持 thinkingBudgetTokens`);
            }
        }
        if (request.reasoningMode !== undefined && effective.interfaceType !== 'openai-responses') {
            unsupported('reasoningMode 只在 openai-responses 上可用');
        }
        if (request.serviceTier !== undefined &&
            effective.interfaceType !== 'openai-responses' &&
            effective.interfaceType !== 'openai-chat-completions') {
            unsupported('serviceTier 只在 OpenAI 协议上可用');
        }
        if (!effective.force && effective.capabilities.parallelToolCalls === false &&
            effective.interfaceType !== 'openai-chat-completions' && request.tools?.length) {
            unsupported('parallelToolCalls 开关只在 chat-completions 上可用');
        }
        if (request.toolPairing !== undefined && request.toolPairing !== 'error' && request.toolPairing !== 'drop') {
            throw new LLMError('INVALID_REQUEST', 'toolPairing 必须是 error 或 drop', {
                provider: effective.providerId,
                model: effective.id,
            });
        }
        if (request.cacheBreakpoints?.length) {
            if (effective.interfaceType !== 'anthropic-messages') {
                unsupported('cacheBreakpoints 只在 anthropic-messages 上可用');
            }
            if (effective.caching !== 'explicit') {
                throw new LLMError('UNSUPPORTED_FEATURE', '暂不支持该功能：cacheBreakpoints 需要 caching: explicit', {
                    provider: effective.providerId,
                    model: effective.id,
                });
            }
        }
    }
    function onlyNoMatchDiagnostics(diagnostics) {
        const errors = diagnostics.filter((diagnostic) => diagnostic.severity === 'error');
        return errors.length > 0 && errors.every((diagnostic) => diagnostic.code === 'NO_MATCH');
    }
    function splitAddress(snapshot, model, provider) {
        // Exact declared ids/aliases and exact discovered ids win over slash parsing.
        if (snapshot.hasDeclaredAddress(model))
            return { name: model, ...(provider ? { provider } : {}) };
        const discovered = findDiscoveredCandidate(model, provider);
        if (discovered)
            return { name: model, provider: provider ?? discovered.providerId };
        if (provider) {
            return model.startsWith(`${provider}/`)
                ? { name: model.slice(provider.length + 1), provider }
                : { name: model, provider };
        }
        // Provider ids may contain `/`; use the longest matching prefix.
        let best;
        for (const item of snapshot.providers()) {
            if (!model.startsWith(`${item.id}/`))
                continue;
            if (!best || item.id.length > best.id.length)
                best = item;
        }
        if (best)
            return { name: model.slice(best.id.length + 1), provider: best.id };
        return { name: model };
    }
    function discoveredByModel() {
        if (discoveredIndex)
            return discoveredIndex;
        const index = new Map();
        for (const [providerId, candidates] of discovered) {
            for (const candidate of candidates) {
                let entries = index.get(candidate.id);
                if (!entries) {
                    entries = [];
                    index.set(candidate.id, entries);
                }
                // Match the previous provider scan: the first duplicate within one
                // provider wins, while the same id across providers remains ambiguous.
                if (!entries.some((entry) => entry.providerId === providerId)) {
                    entries.push({ providerId, candidate });
                }
            }
        }
        discoveredIndex = index;
        return index;
    }
    function findDiscoveredCandidate(model, provider) {
        const entries = discoveredByModel().get(model);
        if (!entries)
            return undefined;
        if (provider)
            return entries.find((entry) => entry.providerId === provider);
        return entries.length === 1 ? entries[0] : undefined;
    }
    /**
     * Prefer declared/family resolution. If a discovered model only fails because
     * no family matches, fall back to its provider-level draft so refresh() is
     * immediately usable without hand-writing a catch-all family.
     */
    function resolveRequested(snapshot, model, provider) {
        const address = splitAddress(snapshot, model, provider);
        const declared = snapshot.hasDeclaredAddress(address.name);
        const found = declared ? undefined : findDiscoveredCandidate(address.name, address.provider);
        const effective = snapshot.resolve(address.name, address.provider ?? found?.providerId);
        if (!found || effective.state !== 'error' || !onlyNoMatchDiagnostics(effective.diagnostics)) {
            return effective;
        }
        const draft = snapshot.resolveDiscovered(found.providerId, found.candidate);
        return draft.state === 'ok' ? draft : effective;
    }
    function discoveredViewFor(providerId, candidate) {
        let view = state.modelView(candidate.id, providerId);
        if (!view) {
            view = toView(state.resolveDiscovered(providerId, candidate));
        }
        else if (view.state === 'error' && onlyNoMatchDiagnostics(view.diagnostics)) {
            const draft = state.resolveDiscovered(providerId, candidate);
            if (draft.state === 'ok')
                view = toView(draft);
        }
        return {
            ...view,
            source: 'discovered',
            upstream: candidate.id,
            contextWindow: candidate.contextWindow ?? view.contextWindow,
            maxOutput: candidate.maxOutput ?? view.maxOutput,
        };
    }
    function discoveredViews() {
        if (discoveredViewsCache)
            return discoveredViewsCache.slice();
        const out = [];
        const declared = new Set();
        for (const model of state.raw.models ?? []) {
            declared.add(model.id);
            for (const alias of model.aliases ?? [])
                declared.add(alias);
        }
        const providerIds = new Set(state.providers().map((item) => item.id));
        for (const [providerId, candidates] of discovered) {
            if (!providerIds.has(providerId))
                continue;
            for (const candidate of candidates) {
                // A declared model already appears through state.views(); avoid showing
                // the same id twice with conflicting source/state metadata.
                if (declared.has(candidate.id))
                    continue;
                out.push(discoveredViewFor(providerId, candidate));
            }
        }
        discoveredViewsCache = out;
        return out.slice();
    }
    function effectiveFor(model, provider) {
        const effective = resolveRequested(state, model, provider);
        if (effective.state === 'error') {
            throw new LLMError('INVALID_CONFIG', effective.diagnostics.map((d) => `${d.path}: ${d.message}`).join('; '), {
                provider: effective.providerId,
                model: effective.id,
            });
        }
        return effective;
    }
    async function endpointCall(effective, mapping, defaultPath, body, signal, extraHeaders) {
        for (const field of ['path', 'readPath']) {
            const value = mapping?.[field];
            if (value !== undefined && value.trim().length === 0) {
                throw new LLMError('INVALID_CONFIG', `端点 ${field} 不能为空`, {
                    provider: effective.providerId,
                    model: effective.id,
                });
            }
        }
        const apiKey = resolveApiKey(effective, opts.env);
        const headers = buildHeaders(effective, apiKey, extraHeaders);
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
        const promptDetails = obj(usage.prompt_tokens_details);
        const inputDetails = obj(usage.input_tokens_details);
        return {
            inputTokens: num(usage.input_tokens) ?? num(usage.prompt_tokens) ?? 0,
            outputTokens: num(usage.output_tokens) ?? num(usage.completion_tokens) ?? 0,
            cacheRead: num(usage.cache_read_input_tokens) ?? num(promptDetails?.cached_tokens) ??
                num(inputDetails?.cached_tokens) ?? num(usage.cached_tokens) ?? 0,
            cacheWrite: num(usage.cache_creation_input_tokens) ?? num(promptDetails?.cache_write_tokens) ??
                num(inputDetails?.cache_write_tokens) ?? 0,
        };
    }
    function changed(previous, next) {
        const out = [];
        const byId = (list) => new Map((list ?? []).map((item) => [item.id, stableStringify(item)]));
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
        if (stableStringify({ version: previous.version, force: previous.force, defaults: previous.defaults }) !==
            stableStringify({ version: next.version, force: next.force, defaults: next.defaults })) {
            out.push('config:global:update');
        }
        const rootRest = (config) => {
            const rest = { ...config };
            delete rest.providers;
            delete rest.families;
            delete rest.models;
            delete rest.version;
            delete rest.force;
            delete rest.defaults;
            return rest;
        };
        if (stableStringify(rootRest(previous)) !== stableStringify(rootRest(next))) {
            out.push('config:root:update');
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
                    const candidate = request;
                    if (candidate === null || typeof candidate !== 'object' || Array.isArray(candidate)) {
                        throw new LLMError('INVALID_REQUEST', '请求必须是对象');
                    }
                    const requestedModel = candidate.model;
                    if (typeof requestedModel !== 'string' || requestedModel.trim().length === 0) {
                        throw new LLMError('INVALID_REQUEST', 'model 必须是非空字符串');
                    }
                    const requestedProvider = candidate.provider;
                    if (requestedProvider !== undefined && typeof requestedProvider !== 'string') {
                        throw new LLMError('INVALID_REQUEST', 'provider 必须是字符串');
                    }
                    const effective = resolveRequested(snapshot, requestedModel, requestedProvider);
                    const context = { provider: effective.providerId, model: effective.id };
                    validateRequestShape(request, context);
                    if (streamOpts.signal !== undefined && !(streamOpts.signal instanceof AbortSignal)) {
                        throw new LLMError('INVALID_REQUEST', 'stream signal 必须是 AbortSignal', context);
                    }
                    const signals = [
                        controller.signal,
                        ...(request.signal ? [request.signal] : []),
                        ...(streamOpts.signal ? [streamOpts.signal] : []),
                    ];
                    const signal = signals.length === 1 ? signals[0] : AbortSignal.any(signals);
                    const normalized = { ...request, messages: request.messages ?? [] };
                    if (effective.state === 'error') {
                        throw new LLMError('INVALID_CONFIG', effective.diagnostics.map((d) => `${d.path}: ${d.message}`).join('; '), {
                            provider: effective.providerId,
                            model: effective.id,
                        });
                    }
                    if (isDecisionInterface(effective.interfaceType)) {
                        throw new LLMError('UNSUPPORTED_FEATURE', '决策模型请使用 llm.decide()', context);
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
                    if (effective.maxBufferedBytes > 0) {
                        queue.setByteOverflow(effective.maxBufferedBytes, () => ({
                            type: 'error',
                            error: new LLMError('TRANSPORT', `事件缓冲区超过 ${effective.maxBufferedBytes} 字节上限`, {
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
                    queue.push({ type: 'error', error: cause instanceof LLMError ? cause : new LLMError('TRANSPORT', cause instanceof Error ? cause.message : String(cause), { cause }) });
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
    const jobEntries = new Map();
    const jobEntryBytes = new Map();
    let jobTotalBytes = 0;
    const MAX_JOB_ENTRIES = 1000;
    const MAX_JOB_BYTES = 64 * 1024 * 1024;
    function forgetJob(id) {
        if (!jobEntries.delete(id))
            return;
        jobTotalBytes -= jobEntryBytes.get(id) ?? 0;
        jobEntryBytes.delete(id);
    }
    function rememberJob(response, knownHistoryBytes) {
        if (!response.continuation)
            return;
        forgetJob(response.id);
        const historyBytes = knownHistoryBytes ?? estimateBytes(response.history);
        const alreadyTruncated = response.historyTruncated === true ||
            (knownHistoryBytes !== undefined && knownHistoryBytes > MAX_JOB_BYTES);
        const retainHistory = !alreadyTruncated && historyBytes <= MAX_JOB_BYTES;
        const history = retainHistory ? response.history.slice() : [];
        const storedBytes = retainHistory ? historyBytes : 0;
        jobEntries.set(response.id, {
            continuation: response.continuation,
            history,
            ...(retainHistory ? {} : { historyTruncated: true }),
            ...(response.reasoningDeadline ? { reasoningDeadline: response.reasoningDeadline } : {}),
            ...(response.currentTime ? { currentTime: response.currentTime } : {}),
        });
        jobEntryBytes.set(response.id, storedBytes);
        jobTotalBytes += storedBytes;
        while (jobEntries.size > MAX_JOB_ENTRIES || (jobTotalBytes > MAX_JOB_BYTES && jobEntries.size > 1)) {
            const oldest = jobEntries.keys().next().value;
            if (oldest === undefined)
                break;
            forgetJob(oldest);
        }
    }
    function endpointPathWithSuffix(path, fallback, suffix) {
        const raw = path ?? fallback;
        const hashIndex = raw.indexOf('#');
        const beforeHash = hashIndex >= 0 ? raw.slice(0, hashIndex) : raw;
        const hash = hashIndex >= 0 ? raw.slice(hashIndex) : '';
        const queryIndex = beforeHash.indexOf('?');
        const pathname = queryIndex >= 0 ? beforeHash.slice(0, queryIndex) : beforeHash;
        const query = queryIndex >= 0 ? beforeHash.slice(queryIndex) : '';
        const base = pathname.replace(/\/+$/, '');
        return `${base}${suffix}${query}${hash}`;
    }
    function responsesUrl(effective, id, action) {
        const suffix = id
            ? `/${encodeURIComponent(id)}${action ? `/${action}` : ''}`
            : '';
        return joinUrl(effective.baseUrl, endpointPathWithSuffix(effective.path, '/responses', suffix), '/responses', effective.query);
    }
    function responsesSpec(effective, method, url, body, signal, extraHeaders) {
        const apiKey = resolveApiKey(effective, opts.env);
        const spec = transportSpec(effective, { fetch: opts.fetch, signal }, url, buildHeaders(effective, apiKey, extraHeaders), body, method);
        // Responses POSTs create/advance server-side jobs. Retrying after an
        // ambiguous 5xx can duplicate a paid job, so keep POSTs single-attempt.
        if (method === 'POST')
            spec.retry = { ...effective.retry, maxAttempts: 1 };
        return spec;
    }
    async function responseJson(effective, method, url, body, signal, extraHeaders) {
        const spec = responsesSpec(effective, method, url, body, signal, extraHeaders);
        await acquire(effective.providerId, effective.maxConcurrent, signal);
        try {
            const { json } = await requestJson(spec);
            const root = obj(json);
            // `response.error` is a valid field on a failed Responses snapshot. Only
            // treat `error` as an envelope when the payload has no response id.
            if (root && !str(root.id)) {
                const envelope = errorEnvelope(root);
                if (envelope) {
                    throw new LLMError('TRANSPORT', envelope, {
                        provider: effective.providerId,
                        model: effective.id,
                    });
                }
            }
            return json;
        }
        finally {
            release(effective.providerId);
        }
    }
    function resolveJobProvider(id, rawOptions = {}) {
        if (rawOptions === null || typeof rawOptions !== 'object' || Array.isArray(rawOptions)) {
            throw new LLMError('INVALID_REQUEST', 'options 必须是对象');
        }
        const options = rawOptions;
        if (options.signal !== undefined && !(options.signal instanceof AbortSignal)) {
            throw new LLMError('INVALID_REQUEST', 'signal 必须是 AbortSignal');
        }
        if (options.provider !== undefined && (typeof options.provider !== 'string' || options.provider.length === 0)) {
            throw new LLMError('INVALID_REQUEST', 'provider 必须是非空字符串');
        }
        const known = id ? jobEntries.get(id) : undefined;
        const providerId = options.provider ?? known?.continuation.provider;
        // Re-resolve the declared model when possible so model-level baseUrl/path/auth
        // overrides are honored by retrieve/cancel/wait, not just by create.
        if (known?.continuation.model && (!options.provider || options.provider === known.continuation.provider)) {
            const modelEffective = resolveRequested(state, known.continuation.model, known.continuation.provider);
            if (modelEffective.state !== 'error' && modelEffective.interfaceType === 'openai-responses') {
                return modelEffective;
            }
        }
        if (providerId) {
            const provider = state.providers().find((item) => item.id === providerId);
            if (!provider)
                throw new LLMError('INVALID_CONFIG', `provider 不存在：${providerId}`);
            if (provider.enabled === false)
                throw new LLMError('INVALID_CONFIG', `provider 已停用：${providerId}`);
            const effective = state.providerEffective(providerId);
            if (effective.state === 'error') {
                throw new LLMError('INVALID_CONFIG', effective.diagnostics.map((d) => `${d.path}: ${d.message}`).join('; '), {
                    provider: effective.providerId,
                    model: effective.id,
                });
            }
            if (effective.interfaceType !== 'openai-responses') {
                throw new LLMError('UNSUPPORTED_FEATURE', 'Responses 后台任务只在 openai-responses 上可用', {
                    provider: effective.providerId,
                    model: effective.id,
                });
            }
            return effective;
        }
        const candidates = state.providers().filter((provider) => provider.enabled !== false && provider.interfaceType === 'openai-responses');
        if (candidates.length === 1) {
            const effective = state.providerEffective(candidates[0].id);
            if (effective.state === 'error') {
                throw new LLMError('INVALID_CONFIG', effective.diagnostics.map((d) => `${d.path}: ${d.message}`).join('; '), {
                    provider: effective.providerId,
                    model: effective.id,
                });
            }
            return effective;
        }
        throw new LLMError('INVALID_REQUEST', '存在多个 openai-responses provider，请显式传入 provider');
    }
    function responseHistory(body) {
        if (!Array.isArray(body.input))
            return [];
        return body.input
            .map((item) => obj(item))
            .filter((item) => item !== undefined);
    }
    function responseContinuation(effective, request, body) {
        const tools = Array.isArray(body.tools)
            ? body.tools.map((item) => obj(item)).filter((item) => item !== undefined)
            : undefined;
        return {
            store: body.store !== false,
            model: effective.id,
            provider: effective.providerId,
            ...(typeof body.instructions === 'string' ? { instructions: body.instructions } : {}),
            ...(tools?.length ? { tools } : {}),
            ...(request.persistentReasoning ? { persistentReasoning: request.persistentReasoning } : {}),
            ...(request.backgroundOptions ? { backgroundOptions: request.backgroundOptions } : {}),
            ...(typeof body.service_tier === 'string' ? { serviceTier: body.service_tier } : {}),
            ...(Array.isArray(body.include)
                ? { include: body.include.filter((item) => typeof item === 'string') }
                : {}),
            ...(obj(body.reasoning) ? { reasoning: obj(body.reasoning) } : {}),
            ...(obj(body.text) ? { text: obj(body.text) } : {}),
            ...(num(body.max_output_tokens) !== undefined ? { maxOutputTokens: num(body.max_output_tokens) } : {}),
            ...(num(body.temperature) !== undefined ? { temperature: num(body.temperature) } : {}),
            ...(num(body.top_p) !== undefined ? { topP: num(body.top_p) } : {}),
            ...(typeof body.prompt_cache_key === 'string' ? { promptCacheKey: body.prompt_cache_key } : {}),
            ...(obj(body.prompt_cache_options) ? { promptCacheOptions: obj(body.prompt_cache_options) } : {}),
        };
    }
    function responseContext(effective, body, request) {
        return {
            history: responseHistory(body),
            continuation: responseContinuation(effective, request, body),
        };
    }
    function waitDelay(ms, signal) {
        return new Promise((resolve, reject) => {
            if (signal?.aborted) {
                reject(new LLMError('ABORTED', signal.reason instanceof Error ? signal.reason.message : '请求已取消'));
                return;
            }
            const timer = setTimeout(() => {
                signal?.removeEventListener('abort', onAbort);
                resolve();
            }, ms);
            const onAbort = () => {
                clearTimeout(timer);
                reject(new LLMError('ABORTED', signal?.reason instanceof Error ? signal.reason.message : '请求已取消'));
            };
            signal?.addEventListener('abort', onAbort, { once: true });
        });
    }
    async function createResponse(request) {
        if (request === null || typeof request !== 'object' || Array.isArray(request)) {
            throw new LLMError('INVALID_REQUEST', '请求必须是对象');
        }
        if (typeof request.model !== 'string' || request.model.trim().length === 0) {
            throw new LLMError('INVALID_REQUEST', 'model 必须是非空字符串');
        }
        const normalized = {
            ...request,
            messages: request.messages ?? [],
            background: true,
        };
        const effective = effectiveFor(request.model, request.provider);
        const context = { provider: effective.providerId, model: effective.id };
        validateRequestShape(normalized, context);
        if (effective.interfaceType !== 'openai-responses') {
            throw new LLMError('UNSUPPORTED_FEATURE', 'llm.responses.create() 只在 openai-responses 上可用', context);
        }
        if (!effective.force && effective.capabilities.background !== true) {
            throw new LLMError('UNSUPPORTED_FEATURE', `模型 ${effective.id} 未声明 background 能力`, context);
        }
        if (normalized.rawBody && normalized.persistentReasoning) {
            throw new LLMError('INVALID_REQUEST', 'persistentReasoning 不能与 rawBody 同时使用', context);
        }
        if (normalized.rawBody?.stream !== undefined && normalized.rawBody.stream !== false) {
            throw new LLMError('INVALID_REQUEST', 'responses.create() 的 rawBody 不能启用 stream', context);
        }
        if (!normalized.rawBody)
            validateRequest(effective, normalized);
        const body = normalized.rawBody
            ? { ...normalized.rawBody, background: true }
            : buildResponsesBody(effective, normalized, false);
        const json = await responseJson(effective, 'POST', responsesUrl(effective), body, normalized.signal, normalized.headers);
        const response = parseResponsesResponse(json, {
            provider: effective.providerId,
            model: effective.id,
            ...responseContext(effective, body, normalized),
        });
        rememberJob(response);
        return response;
    }
    async function retrieveResponse(id, options = {}) {
        if (options === null || typeof options !== 'object' || Array.isArray(options)) {
            throw new LLMError('INVALID_REQUEST', 'options 必须是对象');
        }
        if (typeof id !== 'string' || id.length === 0)
            throw new LLMError('INVALID_REQUEST', 'response id 必须是非空字符串');
        const effective = resolveJobProvider(id, options);
        const known = jobEntries.get(id);
        const json = await responseJson(effective, 'GET', responsesUrl(effective, id), undefined, options.signal);
        const response = parseResponsesResponse(json, {
            provider: effective.providerId,
            model: known?.continuation.model ?? str(obj(json)?.model) ?? effective.id,
            ...(known
                ? {
                    history: known.history.slice(),
                    ...(known.historyTruncated ? { historyTruncated: true } : {}),
                    continuation: known.continuation,
                    ...(known.reasoningDeadline ? { reasoningDeadline: known.reasoningDeadline } : {}),
                    ...(known.currentTime ? { currentTime: known.currentTime } : {}),
                }
                : {}),
        });
        if (known)
            rememberJob(response, jobEntryBytes.get(id));
        return response;
    }
    async function cancelResponse(id, options = {}) {
        if (options === null || typeof options !== 'object' || Array.isArray(options)) {
            throw new LLMError('INVALID_REQUEST', 'options 必须是对象');
        }
        if (typeof id !== 'string' || id.length === 0)
            throw new LLMError('INVALID_REQUEST', 'response id 必须是非空字符串');
        const effective = resolveJobProvider(id, options);
        const known = jobEntries.get(id);
        const json = await responseJson(effective, 'POST', responsesUrl(effective, id, 'cancel'), undefined, options.signal);
        const response = parseResponsesResponse(json, {
            provider: effective.providerId,
            model: known?.continuation.model ?? str(obj(json)?.model) ?? effective.id,
            ...(known
                ? {
                    history: known.history.slice(),
                    ...(known.historyTruncated ? { historyTruncated: true } : {}),
                    continuation: known.continuation,
                    ...(known.reasoningDeadline ? { reasoningDeadline: known.reasoningDeadline } : {}),
                    ...(known.currentTime ? { currentTime: known.currentTime } : {}),
                }
                : {}),
        });
        if (known)
            rememberJob(response, jobEntryBytes.get(id));
        return response;
    }
    async function waitForResponse(id, options = {}) {
        if (options === null || typeof options !== 'object' || Array.isArray(options)) {
            throw new LLMError('INVALID_REQUEST', 'options 必须是对象');
        }
        if (options.onUpdate !== undefined && typeof options.onUpdate !== 'function') {
            throw new LLMError('INVALID_REQUEST', 'onUpdate 必须是函数');
        }
        const intervalMs = options.intervalMs ?? 2_000;
        const timeoutMs = options.timeoutMs ?? 25 * 60 * 60 * 1000;
        if (typeof intervalMs !== 'number' || !Number.isFinite(intervalMs) || intervalMs <= 0) {
            throw new LLMError('INVALID_REQUEST', 'intervalMs 必须是大于 0 的有限数字');
        }
        if (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs) || timeoutMs < 0) {
            throw new LLMError('INVALID_REQUEST', 'timeoutMs 必须是大于等于 0 的有限数字');
        }
        const started = Date.now();
        let last;
        for (;;) {
            last = await retrieveResponse(id, options);
            options.onUpdate?.(last);
            if (last.status !== 'queued' && last.status !== 'in_progress')
                return last;
            const remaining = timeoutMs - (Date.now() - started);
            if (remaining <= 0) {
                throw new LLMError('TRANSPORT', `等待 Responses 任务超时（${timeoutMs}ms）`, {
                    provider: last.provider,
                    model: last.model,
                    reason: 'background-timeout',
                });
            }
            await waitDelay(Math.min(intervalMs, remaining), options.signal);
        }
    }
    async function continueResponse(previous, request = {}) {
        if (request === null || typeof request !== 'object' || Array.isArray(request)) {
            throw new LLMError('INVALID_REQUEST', '续跑请求必须是对象');
        }
        if (previous === null || typeof previous !== 'object' || typeof previous.id !== 'string' || previous.id.length === 0) {
            throw new LLMError('INVALID_REQUEST', 'previous 必须是 ResponsesResponse');
        }
        if (previous.status !== 'completed' && previous.status !== 'incomplete') {
            throw new LLMError('INVALID_REQUEST', `只有 completed/incomplete 响应可以续跑，当前为 ${previous.status}`);
        }
        if (previous.historyTruncated === true) {
            throw new LLMError('INVALID_REQUEST', '该响应的历史超过保留上限已被丢弃，不能直接续跑；请重新创建请求');
        }
        const continuation = previous.continuation;
        const model = continuation?.model ?? previous.model;
        const provider = continuation?.provider ?? previous.provider;
        const effective = effectiveFor(model, provider);
        const context = { provider: effective.providerId, model: effective.id };
        if (effective.interfaceType !== 'openai-responses') {
            throw new LLMError('UNSUPPORTED_FEATURE', 'Responses 续跑只在 openai-responses 上可用', context);
        }
        if (!effective.force && effective.capabilities.background !== true) {
            throw new LLMError('UNSUPPORTED_FEATURE', `模型 ${effective.id} 未声明 background 能力`, context);
        }
        if (request.messages !== undefined && !Array.isArray(request.messages)) {
            throw new LLMError('INVALID_REQUEST', 'messages 必须是数组', context);
        }
        if (request.system !== undefined && typeof request.system !== 'string') {
            throw new LLMError('INVALID_REQUEST', 'system 必须是字符串', context);
        }
        if (request.renewDeadline !== undefined && typeof request.renewDeadline !== 'boolean') {
            throw new LLMError('INVALID_REQUEST', 'renewDeadline 必须是布尔值', context);
        }
        if (request.signal !== undefined && !(request.signal instanceof AbortSignal)) {
            throw new LLMError('INVALID_REQUEST', 'signal 必须是 AbortSignal', context);
        }
        if (request.tools !== undefined && !Array.isArray(request.tools)) {
            throw new LLMError('INVALID_REQUEST', 'tools 必须是数组', context);
        }
        if (request.configurationUpdates !== undefined && !Array.isArray(request.configurationUpdates)) {
            throw new LLMError('INVALID_REQUEST', 'configurationUpdates 必须是数组', context);
        }
        if (request.extra !== undefined &&
            (request.extra === null || typeof request.extra !== 'object' || Array.isArray(request.extra))) {
            throw new LLMError('INVALID_REQUEST', 'extra 必须是对象', context);
        }
        if (request.persistentReasoning !== undefined && request.persistentReasoning !== '24h') {
            throw new LLMError('INVALID_REQUEST', 'persistentReasoning 只支持 "24h"', context);
        }
        if (request.store !== undefined && typeof request.store !== 'boolean') {
            throw new LLMError('INVALID_REQUEST', 'store 必须是布尔值', context);
        }
        if (request.backgroundOptions !== undefined) {
            if (request.backgroundOptions === null || typeof request.backgroundOptions !== 'object' ||
                Array.isArray(request.backgroundOptions)) {
                throw new LLMError('INVALID_REQUEST', 'backgroundOptions 必须是对象', context);
            }
            const window = request.backgroundOptions.completionWindow;
            if (window !== undefined && window !== 'soonest' && window !== '2h' && window !== '8h') {
                throw new LLMError('INVALID_REQUEST', `backgroundOptions.completionWindow 不支持 ${String(window)}`, context);
            }
            if (request.backgroundOptions.continuationId !== undefined &&
                (typeof request.backgroundOptions.continuationId !== 'string' || request.backgroundOptions.continuationId.length === 0)) {
                throw new LLMError('INVALID_REQUEST', 'backgroundOptions.continuationId 必须是非空字符串', context);
            }
        }
        if (request.serviceTier !== undefined &&
            (typeof request.serviceTier !== 'string' || request.serviceTier.length === 0)) {
            throw new LLMError('INVALID_REQUEST', 'serviceTier 必须是非空字符串', context);
        }
        if (request.headers !== undefined) {
            if (request.headers === null || typeof request.headers !== 'object' || Array.isArray(request.headers)) {
                throw new LLMError('INVALID_REQUEST', 'headers 必须是对象', context);
            }
            for (const [key, value] of Object.entries(request.headers)) {
                if (typeof value !== 'string')
                    throw new LLMError('INVALID_REQUEST', `headers.${key} 必须是字符串`, context);
            }
        }
        if (request.persistentReasoning !== undefined && !effective.force &&
            effective.capabilities.persistentReasoning !== true) {
            throw new LLMError('UNSUPPORTED_FEATURE', `模型 ${effective.id} 未声明 persistentReasoning 能力`, context);
        }
        const messages = request.messages ?? [];
        const persistent = request.persistentReasoning ?? continuation?.persistentReasoning;
        if (persistent && !effective.force && effective.capabilities.persistentReasoning !== true) {
            throw new LLMError('UNSUPPORTED_FEATURE', `模型 ${effective.id} 未声明 persistentReasoning 能力`, context);
        }
        if (messages.length === 0 && request.renewDeadline !== true) {
            throw new LLMError('INVALID_REQUEST', '续跑至少需要一条新消息，或设置 renewDeadline=true');
        }
        if (request.renewDeadline === true && !persistent) {
            throw new LLMError('INVALID_REQUEST', 'renewDeadline 只适用于持续思考响应', context);
        }
        if (persistent && request.configurationUpdates?.some((update) => update.reasoning?.effort !== undefined)) {
            throw new LLMError('INVALID_REQUEST', 'persistentReasoning 不能与 configurationUpdates.reasoning.effort 同时使用', context);
        }
        if (previous.continuation?.store !== false && request.store === false && persistent &&
            !effective.force && effective.capabilities.responsesEncryptedReplay !== true) {
            throw new LLMError('UNSUPPORTED_FEATURE', `模型 ${effective.id} 未声明无状态加密推理回放能力`, context);
        }
        const synthetic = {
            model,
            messages,
            background: true,
            ...(request.tools ? { tools: request.tools } : {}),
            ...(request.persistentReasoning ? { persistentReasoning: request.persistentReasoning } : {}),
            ...(request.store !== undefined ? { store: request.store } : {}),
            ...(request.backgroundOptions ? { backgroundOptions: request.backgroundOptions } : {}),
            ...(request.serviceTier ? { serviceTier: request.serviceTier } : {}),
        };
        const validationRequest = {
            ...synthetic,
            ...(request.system !== undefined ? { system: request.system } : {}),
            ...(request.headers ? { headers: request.headers } : {}),
            ...(request.extra ? { extra: request.extra } : {}),
            ...(request.configurationUpdates ? { configurationUpdates: request.configurationUpdates } : {}),
        };
        validateRequestShape(validationRequest, context, { allowEmptyMessages: messages.length === 0 });
        validateRequest(effective, validationRequest);
        const newInput = messages.length > 0 ? buildResponsesInput(effective, synthetic) : [];
        // An explicit empty tools array means "clear the previous toolset"; only
        // undefined means reuse it.
        const wireTools = request.tools !== undefined ? (convertTools(effective, synthetic) ?? []) : undefined;
        const body = buildResponseContinuationBody(previous, newInput, {
            effective,
            ...(wireTools ? { tools: wireTools } : {}),
            ...(request.system !== undefined ? { instructions: request.system } : {}),
            ...(request.persistentReasoning ? { persistentReasoning: request.persistentReasoning } : {}),
            ...(request.renewDeadline === true ? { renewDeadline: true } : {}),
            ...(request.configurationUpdates ? { configurationUpdates: request.configurationUpdates } : {}),
            ...(request.store !== undefined ? { store: request.store } : {}),
            ...(request.backgroundOptions ? { backgroundOptions: request.backgroundOptions } : {}),
            ...(request.serviceTier ? { serviceTier: request.serviceTier } : {}),
            ...(request.extra ? { extra: request.extra } : {}),
        });
        const json = await responseJson(effective, 'POST', responsesUrl(effective), body, request.signal, request.headers);
        const nextContinuation = {
            store: body.store !== false,
            model: effective.id,
            provider: effective.providerId,
            ...(typeof body.instructions === 'string' ? { instructions: body.instructions } : {}),
            ...(Array.isArray(body.tools)
                ? { tools: body.tools.map((item) => obj(item)).filter((item) => item !== undefined) }
                : {}),
            ...(persistent ? { persistentReasoning: persistent } : {}),
            ...(request.backgroundOptions ?? continuation?.backgroundOptions
                ? { backgroundOptions: request.backgroundOptions ?? continuation?.backgroundOptions }
                : {}),
            ...(typeof body.service_tier === 'string' ? { serviceTier: body.service_tier } : {}),
            ...(Array.isArray(body.include)
                ? { include: body.include.filter((item) => typeof item === 'string') }
                : {}),
            ...(obj(body.reasoning) ? { reasoning: obj(body.reasoning) } : {}),
            ...(obj(body.text) ? { text: obj(body.text) } : {}),
            ...(num(body.max_output_tokens) !== undefined ? { maxOutputTokens: num(body.max_output_tokens) } : {}),
            ...(num(body.temperature) !== undefined ? { temperature: num(body.temperature) } : {}),
            ...(num(body.top_p) !== undefined ? { topP: num(body.top_p) } : {}),
            ...(typeof body.prompt_cache_key === 'string' ? { promptCacheKey: body.prompt_cache_key } : {}),
            ...(obj(body.prompt_cache_options) ? { promptCacheOptions: obj(body.prompt_cache_options) } : {}),
        };
        const controlUpdates = [
            ...(request.configurationUpdates ?? []).map((update) => ({
                type: 'configuration_update',
                ...(update.reasoning ? { reasoning: update.reasoning } : {}),
                ...(update.text ? { text: update.text } : {}),
            })),
            ...(request.renewDeadline === true && persistent
                ? [{
                        type: 'configuration_update',
                        reasoning: { experimental: { persistent: { deadline: persistent } } },
                    }]
                : []),
        ];
        const history = body.store === false
            ? responseHistory(body)
            : (previous.history ?? []).concat(previous.output ?? [], newInput, controlUpdates);
        const response = parseResponsesResponse(json, {
            provider: effective.providerId,
            model: effective.id,
            history,
            continuation: nextContinuation,
            ...(previous.reasoningDeadline ? { reasoningDeadline: previous.reasoningDeadline } : {}),
            ...(previous.currentTime ? { currentTime: previous.currentTime } : {}),
        });
        rememberJob(response);
        return response;
    }
    function assertChatRequest(request) {
        if (request === null || typeof request !== 'object')
            return;
        if (request.persistentReasoning !== undefined || request.background === true ||
            request.backgroundOptions !== undefined || request.previousResponseId !== undefined) {
            throw new LLMError('INVALID_REQUEST', '持续思考/后台任务请使用 llm.responses.create() 与 llm.responses.wait()', {
                ...(typeof request.model === 'string' ? { model: request.model } : {}),
                ...(typeof request.provider === 'string' ? { provider: request.provider } : {}),
            });
        }
    }
    let schemaCache;
    const llm = {
        responses: {
            create: createResponse,
            retrieve: retrieveResponse,
            cancel: cancelResponse,
            wait: waitForResponse,
            continue: continueResponse,
        },
        async chat(request) {
            assertChatRequest(request);
            return aggregate(eventsFor(request, {}, false), { allowEmpty: request?.promptCacheOptions?.prewarm === true });
        },
        chatStream(request, streamOpts = {}) {
            assertChatRequest(request);
            return eventsFor(request, streamOpts, true);
        },
        models() {
            return [...state.views(), ...discoveredViews()];
        },
        model(id, provider) {
            const address = splitAddress(state, id, provider);
            const declared = state.hasDeclaredAddress(address.name);
            const entries = discoveredByModel().get(address.name);
            const entry = address.provider
                ? entries?.find((item) => item.providerId === address.provider)
                : entries?.[0];
            const found = entry ? discoveredViewFor(entry.providerId, entry.candidate) : undefined;
            if (found && !declared)
                return found;
            const view = state.modelView(address.name, address.provider) ?? found;
            if (view && address.provider && view.provider !== address.provider)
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
            appendDiagnostics(diagnostics, diagnosticsOf(candidateState));
            return diagnostics;
        },
        apply(next) {
            const parsedConfig = parseConfig(next, opts);
            const diagnostics = [...parsedConfig.diagnostics];
            if (!parsedConfig.config)
                return { ok: false, changed: [], diagnostics };
            const candidate = parsedConfig.config;
            const candidateState = new ConfigState(candidate, opts);
            appendDiagnostics(diagnostics, diagnosticsOf(candidateState));
            const delta = changed(config, candidate);
            const previousErrors = new Set(diagnosticsOf(state)
                .filter((diagnostic) => diagnostic.severity === 'error')
                .map((diagnostic) => `${diagnostic.path}\u0000${diagnostic.message}`));
            const blocking = diagnostics.filter((diagnostic) => {
                if (diagnostic.severity !== 'error')
                    return false;
                return !previousErrors.has(`${diagnostic.path}\u0000${diagnostic.message}`);
            });
            if (blocking.length > 0)
                return { ok: false, changed: [], diagnostics };
            config = parsedConfig.config;
            state = candidateState;
            syncConcurrencyLimits(candidateState);
            for (const item of delta) {
                if (!item.startsWith('providers:'))
                    continue;
                const id = item.slice('providers:'.length, item.lastIndexOf(':'));
                if (id)
                    discovered.delete(id);
            }
            discoveredIndex = undefined;
            discoveredViewsCache = undefined;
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
            if (provider.discover?.path !== undefined && provider.discover.path.trim().length === 0) {
                throw new LLMError('INVALID_CONFIG', 'discover.path 不能为空', {
                    provider: effective.providerId,
                    model: effective.id,
                });
            }
            if (provider.discover?.readPath !== undefined && provider.discover.readPath.trim().length === 0) {
                throw new LLMError('INVALID_CONFIG', 'discover.readPath 不能为空', {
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
            discoveredIndex = undefined;
            discoveredViewsCache = undefined;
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
            const defaultRead = mapping?.readPath === undefined;
            const selected = defaultRead
                ? selectArray(json, '$.data')
                : selectPath(json, mapping.readPath);
            // A custom readPath may point at the container (`$.data`) rather than
            // its members. Unwrap one array level when the members look like
            // embeddings, but keep `$.data[0].embedding` (a single vector) intact.
            const container = selected.length === 1 ? selected[0] : undefined;
            const raw = Array.isArray(container) && container.length > 0 &&
                container.every((item) => Array.isArray(item) || obj(item)?.embedding !== undefined)
                ? container
                : selected;
            if (raw.length === 0) {
                throw new LLMError('EMPTY_RESPONSE', 'embedding 响应没有数据', {
                    provider: effective.providerId,
                    model: effective.id,
                });
            }
            const entries = raw.map((value, position) => {
                const entry = obj(value);
                const vector = entry && Array.isArray(entry.embedding) ? entry.embedding : value;
                const index = entry ? (num(entry.index) ?? position) : position;
                if (!Number.isSafeInteger(index) || index < 0) {
                    throw new LLMError('TRANSPORT', 'embedding 响应的 index 不是非负安全整数', {
                        provider: effective.providerId,
                        model: effective.id,
                    });
                }
                return { vector, index };
            });
            const seen = new Set();
            for (const entry of entries) {
                if (seen.has(entry.index)) {
                    throw new LLMError('TRANSPORT', `embedding 响应重复的 index：${entry.index}`, {
                        provider: effective.providerId,
                        model: effective.id,
                    });
                }
                seen.add(entry.index);
            }
            const expected = Array.isArray(request.input) ? request.input.length : undefined;
            if (expected !== undefined) {
                if (entries.length !== expected) {
                    throw new LLMError('TRANSPORT', `embedding 响应数量 ${entries.length} 与输入数量 ${expected} 不一致`, {
                        provider: effective.providerId,
                        model: effective.id,
                    });
                }
                for (let index = 0; index < expected; index += 1) {
                    if (!seen.has(index)) {
                        throw new LLMError('TRANSPORT', `embedding 响应缺少 index ${index}`, {
                            provider: effective.providerId,
                            model: effective.id,
                        });
                    }
                }
            }
            entries.sort((a, b) => a.index - b.index);
            const vectors = entries.map(({ vector }) => {
                if (!Array.isArray(vector) || vector.some((item) => typeof item !== 'number' || !Number.isFinite(item))) {
                    throw new LLMError('TRANSPORT', 'embedding 响应不是数字向量', {
                        provider: effective.providerId,
                        model: effective.id,
                    });
                }
                return vector;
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
                const entry = obj(item);
                if (!entry || (str(entry.url) === undefined && str(entry.b64_json) === undefined)) {
                    throw new LLMError('TRANSPORT', 'image 响应项缺少 url 或 b64_json', {
                        provider: effective.providerId,
                        model: effective.id,
                    });
                }
                return {
                    ...(str(entry.url) ? { url: str(entry.url) } : {}),
                    ...(str(entry.b64_json) ? { b64: str(entry.b64_json) } : {}),
                    ...(str(entry.media_type) ? { mediaType: str(entry.media_type) } : {}),
                };
            });
            return { images, usage: usageOf(json) };
        },
        async decide(request) {
            validateDecisionRequest(request);
            const effective = effectiveFor(request.model, request.provider);
            if (!isDecisionInterface(effective.interfaceType)) {
                throw new LLMError('UNSUPPORTED_FEATURE', `${effective.interfaceType} 不是决策模型协议，请使用 llm.chat()`, {
                    provider: effective.providerId,
                    model: effective.id,
                });
            }
            const body = buildDecisionBody(effective, request);
            const { json } = await endpointCall(effective, undefined, decisionPath(effective), body, request.signal, request.headers);
            return parseDecisionResponse(effective, json, request);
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
function positiveSafeInteger(value) {
    return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}
function stableStringify(value) {
    const normalize = (item) => {
        if (Array.isArray(item))
            return item.map(normalize);
        if (item !== null && typeof item === 'object') {
            const record = item;
            const out = {};
            for (const key of Object.keys(record).sort())
                out[key] = normalize(record[key]);
            return out;
        }
        return item;
    };
    return JSON.stringify(normalize(value));
}
function readCandidates(json, readPath, options = {}) {
    const root = obj(json);
    if (!root)
        return [];
    let items = [];
    if (readPath) {
        items = selectArray(root, readPath);
    }
    else if (Array.isArray(root.data)) {
        items = root.data;
    }
    else if (Array.isArray(root.models)) {
        items = root.models;
    }
    else if (root.models && typeof root.models === 'object') {
        items = Object.entries(root.models).map(([id, value]) => ({ ...(obj(value) ?? {}), id }));
    }
    const out = [];
    const seen = new Set();
    const add = (candidate) => {
        if (!candidate.id.trim() || candidate.id !== candidate.id.trim() || seen.has(candidate.id))
            return;
        if (candidate.id.length > 256 || /[\s\u0000-\u001f\u007f]/.test(candidate.id))
            return;
        seen.add(candidate.id);
        out.push(candidate);
    };
    const normalizeId = (rawId) => options.stripModelsPrefix ? rawId.replace(/^models\//, '') : rawId;
    for (const item of items) {
        if (typeof item === 'string') {
            add({ id: normalizeId(item) });
            continue;
        }
        const entry = obj(item);
        if (!entry)
            continue;
        const rawId = [entry.id, entry.model, entry.name]
            .find((value) => typeof value === 'string' && value.trim().length > 0);
        if (!rawId)
            continue;
        const id = normalizeId(rawId);
        if (!id)
            continue;
        const topProvider = obj(entry.top_provider);
        const contextWindow = positiveSafeInteger(entry.context_length) ?? positiveSafeInteger(entry.context_window) ??
            positiveSafeInteger(entry.contextWindow) ?? positiveSafeInteger(entry.max_context_length) ??
            positiveSafeInteger(entry.max_input_tokens) ?? positiveSafeInteger(entry.maxInputTokens) ??
            positiveSafeInteger(entry.inputTokenLimit) ?? positiveSafeInteger(topProvider?.context_length);
        const maxOutput = positiveSafeInteger(entry.max_output_tokens) ?? positiveSafeInteger(entry.max_completion_tokens) ??
            positiveSafeInteger(entry.max_tokens) ?? positiveSafeInteger(entry.maxOutput) ??
            positiveSafeInteger(entry.output_token_limit) ?? positiveSafeInteger(entry.outputTokenLimit) ??
            positiveSafeInteger(topProvider?.max_completion_tokens);
        const displayName = str(entry.display_name) ?? str(entry.displayName) ?? str(entry.name);
        add({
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