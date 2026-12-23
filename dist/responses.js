import { LLMError } from "./errors.js";
import { EMPTY_USAGE, errorEnvelope, imageData, transportSpec, joinUrl, num, obj, str, videoDetailOptions, videoUrl, readNonSseJson, systemText, } from "./adapter.js";
import { buildHeaders, isPresent, maxTokensValue, mergeBody, mergeMessageFields, mergeToolFields, reasoningModeValue, resolveApiKey, serviceTierValue, PROTECTED_BODY_KEYS, isUnsafeObjectKey } from "./params.js";
import { openStream, readSse, requestJson } from "./transport.js";
/** OpenAI Responses rejects max_output_tokens values below 16. */
export const MIN_OUTPUT_TOKENS = 16;
function inputContent(effective, content, role) {
    if (typeof content === 'string') {
        return [{ type: role === 'assistant' ? 'output_text' : 'input_text', text: content }];
    }
    return content.map((part) => {
        if (part.type === 'text') {
            return {
                type: role === 'assistant' ? 'output_text' : 'input_text',
                text: part.text,
                ...(role !== 'assistant' && part.promptCacheBreakpoint
                    ? {
                        prompt_cache_breakpoint: {
                            mode: part.promptCacheBreakpoint.mode,
                            ...(part.promptCacheBreakpoint.ttl ? { ttl: part.promptCacheBreakpoint.ttl } : {}),
                        },
                    }
                    : {}),
            };
        }
        if (part.type === 'image') {
            const image = imageData(part);
            return { type: 'input_image', image_url: `data:${image.mediaType};base64,${image.data}` };
        }
        if (part.type === 'audio') {
            const audio = { type: 'input_audio' };
            if ('fileId' in part) {
                audio.file_id = part.fileId;
            }
            else if ('data' in part) {
                audio.audio_url = `data:${part.mediaType};base64,${part.data}`;
                if (part.sampleRate !== undefined)
                    audio.format = { type: 'audio/pcm', sample_rate: part.sampleRate };
            }
            else {
                audio.audio_url = part.url;
            }
            if (part.promptCacheBreakpoint) {
                audio.prompt_cache_breakpoint = {
                    mode: part.promptCacheBreakpoint.mode,
                    ...(part.promptCacheBreakpoint.ttl ? { ttl: part.promptCacheBreakpoint.ttl } : {}),
                };
            }
            return audio;
        }
        if (part.type !== 'video') {
            throw new LLMError('UNSUPPORTED_FEATURE', 'Responses 不支持该内容块', {
                provider: effective.providerId,
                model: effective.id,
            });
        }
        const options = videoDetailOptions(effective, part);
        return {
            type: 'input_video',
            video_url: Object.keys(options).length > 0 ? { url: videoUrl(part), ...options } : videoUrl(part),
        };
    });
}
function reasoningTextOf(item) {
    const summary = Array.isArray(item.summary) ? item.summary : [];
    const summaryText = summary.map((part) => str(obj(part)?.text) ?? '').join('\n\n');
    if (summaryText)
        return summaryText;
    const content = Array.isArray(item.content) ? item.content : [];
    return content.map((part) => str(obj(part)?.text) ?? '').join('\n\n');
}
function convertInput(effective, request) {
    const items = [];
    const system = systemText(request);
    if (system && effective.compat.systemPrompt === 'message') {
        items.push({ role: 'user', content: [{ type: 'input_text', text: system }] });
    }
    for (const message of request.messages) {
        if (message.role === 'user') {
            items.push(mergeMessageFields(effective.messageFields, { role: 'user', content: inputContent(effective, message.content, 'user') }));
        }
        else if (message.role === 'assistant') {
            // Responses replays output items in their original order: reasoning items
            // precede the assistant message/tool calls that follow them.
            const reasoningItems = message.reasoning?.items?.length
                ? message.reasoning.items
                : message.reasoning?.item ? [message.reasoning.item] : undefined;
            if (reasoningItems) {
                items.push(...reasoningItems);
            }
            else if (message.reasoning?.encrypted) {
                items.push({
                    type: 'reasoning',
                    ...(message.reasoning.signature ? { id: message.reasoning.signature } : {}),
                    encrypted_content: message.reasoning.encrypted,
                });
            }
            else if (message.reasoning?.text && effective.capabilities.reasoningContent) {
                items.push({
                    type: 'reasoning',
                    content: [{ type: 'reasoning_text', text: message.reasoning.text }],
                });
            }
            if (message.content !== undefined)
                items.push(mergeMessageFields(effective.messageFields, { role: 'assistant', content: inputContent(effective, message.content, 'assistant') }));
            for (const call of message.toolCalls ?? []) {
                items.push({
                    type: 'function_call',
                    ...(call.itemId ? { id: call.itemId } : {}),
                    call_id: call.id,
                    name: call.name,
                    arguments: JSON.stringify(call.input ?? {}),
                    ...(call.async ? { async: true } : {}),
                });
            }
        }
        else if (message.role === 'system') {
            if (message.toolChanges || message.outputConfig) {
                throw new LLMError('UNSUPPORTED_FEATURE', '工具变更/逐消息 effort 只在 anthropic-messages 上可用', {
                    provider: effective.providerId,
                    model: effective.id,
                });
            }
            items.push(mergeMessageFields(effective.messageFields, { role: 'system', content: inputContent(effective, message.content ?? '', 'system') }));
        }
        else {
            const output = typeof message.content === 'string'
                ? message.content
                : message.content.map((part) => {
                    if (part.type === 'text')
                        return { type: 'input_text', text: part.text };
                    if (part.type === 'image') {
                        const image = imageData(part);
                        return { type: 'input_image', image_url: `data:${image.mediaType};base64,${image.data}` };
                    }
                    throw new LLMError('UNSUPPORTED_FEATURE', 'Responses 的 function_call_output 暂不支持视频结果', {
                        provider: effective.providerId,
                        model: effective.id,
                    });
                });
            items.push(mergeMessageFields(effective.messageFields, {
                type: 'function_call_output',
                call_id: message.toolCallId,
                output,
            }));
        }
    }
    if (request.configurationUpdates?.length) {
        const updates = request.configurationUpdates.map((update) => ({
            type: 'configuration_update',
            ...(update.reasoning ? { reasoning: update.reasoning } : {}),
            ...(update.text ? { text: update.text } : {}),
        }));
        const index = items.findLastIndex((item) => item.role === 'user');
        items.splice(index < 0 ? items.length : index, 0, ...updates);
    }
    return items;
}
export function convertTools(effective, request) {
    const persistent = request.persistentReasoning === '24h';
    const hasTools = (request.tools?.length ?? 0) > 0 || request.serverWebSearch === true || persistent;
    if (!hasTools)
        return undefined;
    if (!effective.force && effective.capabilities.tools === false) {
        throw new LLMError('INVALID_REQUEST', `模型 ${effective.id} 未声明 tools 能力`, {
            provider: effective.providerId,
            model: effective.id,
        });
    }
    if (request.deferredTools?.length || request.tools?.some((tool) => tool.deferLoading)) {
        throw new LLMError('UNSUPPORTED_FEATURE', 'Responses API 不支持延迟加载工具', {
            provider: effective.providerId,
            model: effective.id,
        });
    }
    const tools = (request.tools ?? []).map((tool) => mergeToolFields(effective.toolFields, {
        type: 'function',
        name: tool.name,
        ...(tool.description ? { description: tool.description } : {}),
        parameters: tool.parameters,
        ...(tool.async === true ? { async: true } : {}),
    }));
    if (request.serverWebSearch === true)
        tools.push({ type: 'web_search' });
    if (persistent && !tools.some((tool) => tool.type === 'clock'))
        tools.push({ type: 'clock' });
    return tools.length > 0 ? tools : undefined;
}
export function buildResponsesBody(effective, request, stream) {
    return buildBody({ effective, request, stream });
}
function buildBody(ctx) {
    const { effective, request, stream } = ctx;
    const unsupported = (field) => {
        throw new LLMError('UNSUPPORTED_FEATURE', `Responses API 不支持 ${field}，请改用 effort / configurationUpdates 或 extra 显式透传`, {
            provider: effective.providerId,
            model: effective.id,
        });
    };
    if (isPresent(request.stop))
        unsupported('stop');
    if (request.seed !== undefined)
        unsupported('seed');
    if (request.topK !== undefined)
        unsupported('topK');
    if (request.thinking !== undefined)
        unsupported('thinking');
    if (request.backgroundOptions) {
        const window = request.backgroundOptions.completionWindow;
        if (window !== undefined && window !== 'soonest' && window !== '2h' && window !== '8h') {
            throw new LLMError('INVALID_REQUEST', `backgroundOptions.completionWindow 不支持 ${String(window)}`, { provider: effective.providerId, model: effective.id });
        }
        if (request.backgroundOptions.continuationId !== undefined &&
            (typeof request.backgroundOptions.continuationId !== 'string' || request.backgroundOptions.continuationId.length === 0)) {
            throw new LLMError('INVALID_REQUEST', 'backgroundOptions.continuationId 必须是非空字符串', { provider: effective.providerId, model: effective.id });
        }
        if (window === '2h' || window === '8h') {
            if (stream)
                throw new LLMError('INVALID_REQUEST', 'background 2h/8h 窗口不支持 stream', { provider: effective.providerId, model: effective.id });
            if (request.serviceTier && request.serviceTier !== 'default') {
                throw new LLMError('INVALID_REQUEST', 'background 2h/8h 窗口要求 serviceTier=default', { provider: effective.providerId, model: effective.id });
            }
        }
    }
    if (request.persistentReasoning === '24h' && request.effort !== undefined) {
        throw new LLMError('INVALID_REQUEST', 'persistentReasoning 不能与 effort 同时使用', { provider: effective.providerId, model: effective.id });
    }
    const core = {
        model: effective.upstream,
        input: convertInput(effective, request),
    };
    if (request.background === true || request.persistentReasoning === '24h')
        core.background = true;
    if (request.backgroundOptions) {
        const options = {};
        if (request.backgroundOptions.completionWindow)
            options.completion_window = request.backgroundOptions.completionWindow;
        if (request.backgroundOptions.continuationId)
            options.continuation_id = request.backgroundOptions.continuationId;
        if (Object.keys(options).length > 0)
            core.background_options = options;
    }
    if (request.previousResponseId)
        core.previous_response_id = request.previousResponseId;
    if (request.store !== undefined)
        core.store = request.store;
    const system = systemText(request);
    if (system && effective.compat.systemPrompt !== 'message')
        core.instructions = system;
    if (stream)
        core.stream = true;
    const maxTokens = maxTokensValue(effective, request);
    if (maxTokens !== undefined && !effective.compat.omitMaxTokens) {
        if (maxTokens < MIN_OUTPUT_TOKENS) {
            throw new LLMError('INVALID_REQUEST', `Responses API 的 maxTokens 至少为 ${MIN_OUTPUT_TOKENS}`, {
                provider: effective.providerId,
                model: effective.id,
            });
        }
        const field = effective.compat.maxTokensField ?? effective.fieldMap.maxTokens ?? 'max_output_tokens';
        core[field] = maxTokens;
    }
    const tools = convertTools(effective, request);
    if (tools)
        core.tools = tools;
    const reasoning = {};
    if (request.persistentReasoning === '24h') {
        reasoning.experimental = { persistent: { deadline: '24h' } };
    }
    else {
        const mode = reasoningModeValue(effective, request);
        if (mode)
            reasoning.mode = mode;
        if (request.effort && effective.capabilities.thinkingStyle)
            reasoning.effort = request.effort;
    }
    if (Object.keys(reasoning).length > 0)
        core.reasoning = reasoning;
    const tier = serviceTierValue(effective, request);
    const slowBackground = request.backgroundOptions?.completionWindow === '2h' ||
        request.backgroundOptions?.completionWindow === '8h';
    if (slowBackground)
        core.service_tier = 'default';
    else if (tier)
        core.service_tier = tier;
    if (request.jsonMode === true)
        core.text = { format: { type: 'json_object' } };
    if (request.promptCacheOptions) {
        const options = {};
        if (request.promptCacheOptions.mode)
            options.mode = request.promptCacheOptions.mode;
        if (request.promptCacheOptions.ttl)
            options.ttl = request.promptCacheOptions.ttl;
        if (request.promptCacheOptions.prewarm === true)
            options.prewarm = true;
        if (Object.keys(options).length > 0)
            core.prompt_cache_options = options;
    }
    if (request.promptCacheKey)
        core.prompt_cache_key = request.promptCacheKey;
    const applyDefaults = effective.defaults.apply === true;
    const temperature = request.temperature ?? (applyDefaults ? effective.defaults.temperature : undefined);
    const topP = request.topP ?? (applyDefaults ? effective.defaults.topP : undefined);
    if (temperature !== undefined)
        core.temperature = temperature;
    if (topP !== undefined)
        core[effective.fieldMap.topP ?? 'top_p'] = topP;
    const body = mergeBody(effective, request, core);
    const include = new Set();
    if (effective.capabilities.responsesEncryptedReplay || (request.persistentReasoning === '24h' && request.store === false)) {
        include.add('reasoning.encrypted_content');
    }
    if (Array.isArray(body.include)) {
        for (const item of body.include) {
            if (typeof item === 'string')
                include.add(item);
        }
    }
    if (include.size > 0)
        body.include = [...include];
    return body;
}
function usageFrom(value, context) {
    const usage = obj(value);
    const inputTokens = num(usage?.input_tokens);
    const outputTokens = num(usage?.output_tokens);
    if (inputTokens === undefined && outputTokens === undefined) {
        return { ...EMPTY_USAGE, seen: false };
    }
    const cached = num(obj(usage?.input_tokens_details)?.cached_tokens) ?? 0;
    const cacheWrite = num(obj(usage?.input_tokens_details)?.cache_write_tokens) ?? 0;
    if (!Number.isSafeInteger(cached) || cached < 0) {
        throw new LLMError('TRANSPORT', 'Responses 返回了非法的 cached_tokens', context);
    }
    if (!Number.isSafeInteger(cacheWrite) || cacheWrite < 0) {
        throw new LLMError('TRANSPORT', 'Responses 返回了非法的 cache_write_tokens', context);
    }
    return {
        inputTokens: inputTokens ?? 0,
        outputTokens: outputTokens ?? 0,
        cacheRead: cached,
        cacheWrite,
        seen: true,
    };
}
function argumentsText(value) {
    if (typeof value === 'string')
        return value;
    if (value !== null && typeof value === 'object')
        return JSON.stringify(value);
    return undefined;
}
function rememberOutputItem(state, item, outputIndex) {
    const id = str(item.id);
    const key = id
        ? `id:${id}`
        : outputIndex !== undefined
            ? `idx:${outputIndex}`
            : undefined;
    if (key) {
        const existing = state.outputKeys.get(key);
        if (existing !== undefined) {
            state.outputItems[existing] = item;
            return;
        }
        state.outputKeys.set(key, state.outputItems.length);
    }
    state.outputItems.push(item);
}
function captureTiming(emit, state, item) {
    const type = str(item.type);
    if (type === 'reasoning_deadline') {
        const deadline = str(item.deadline);
        if (!deadline)
            return;
        const id = str(item.id);
        const reason = str(item.reason);
        const previous = state.reasoningDeadline;
        state.reasoningDeadline = {
            ...(id ? { id } : {}),
            deadline,
            ...(reason ? { reason } : {}),
        };
        if (previous?.deadline === deadline && previous.reason === reason && previous.id === id)
            return;
        emit({
            type: 'reasoning_deadline',
            ...(id ? { id } : {}),
            deadline,
            ...(reason ? { reason } : {}),
        });
    }
    else if (type === 'current_time_reminder') {
        const currentTime = str(item.current_time);
        if (!currentTime)
            return;
        const id = str(item.id);
        const previous = state.currentTime;
        state.currentTime = currentTime;
        if (previous === currentTime)
            return;
        emit({ type: 'current_time', ...(id ? { id } : {}), currentTime });
    }
}
function rememberCall(calls, callIds, itemId, item, outputIndex) {
    let key = itemId ?? item?.id ?? item?.call_id ?? (outputIndex !== undefined ? `idx-${outputIndex}` : `unknown-${calls.size}`);
    let call = calls.get(key);
    // output_item.added 用 fc_ id，参数 delta 常只带 call_id；两者必须收敛到同一个槽位，
    // 否则同一次工具调用会在收尾时被发成两条。
    if (!call && item?.call_id) {
        const indexed = callIds.get(item.call_id);
        const linkedKey = indexed !== undefined ? indexed : undefined;
        const linked = linkedKey !== undefined ? calls.get(linkedKey) : undefined;
        if (linked) {
            key = linkedKey;
            call = linked;
        }
    }
    if (!call) {
        call = { callId: item?.call_id ?? key, name: item?.name ?? '', args: '' };
        calls.set(key, call);
    }
    if (item?.call_id)
        call.callId = item.call_id;
    if (item?.id)
        call.itemId = item.id;
    if (item?.name)
        call.name = item.name;
    if (item?.async === true)
        call.async = true;
    if (call.callId)
        callIds.set(call.callId, key);
    return call;
}
function emitCall(emit, call, context) {
    let input = {};
    if (call.args.trim()) {
        try {
            input = obj(JSON.parse(call.args)) ?? {};
        }
        catch {
            throw new LLMError('INVALID_TOOL_ARGUMENTS', `工具 ${call.name} 的参数不是合法 JSON（流可能被截断）`, { ...context, reason: 'tool-arguments-truncated' });
        }
    }
    emit({
        type: 'tool_call',
        id: call.callId,
        name: call.name,
        input,
        ...(call.itemId ? { itemId: call.itemId } : {}),
        ...(call.async === true ? { async: true } : {}),
    });
}
function emitWebSearch(emit, state, item) {
    const id = str(item.id);
    if (id && state.webSearchFinished.has(id))
        return;
    if (id)
        state.webSearchFinished.set(id, item);
    emit({ type: 'web_search_call', item });
}
function finishReasoning(emit, state, item, fallbackText) {
    const text = reasoningTextOf(item) || fallbackText || '';
    const id = str(item.id);
    if (id && state.reasoningFinished.has(id))
        return;
    if (id)
        state.reasoningFinished.set(id, { text, item });
    emit({
        type: 'thinking_end',
        text,
        item,
        ...(id ? { signature: id } : {}),
        ...(str(item.encrypted_content) ? { encrypted: str(item.encrypted_content) } : {}),
    });
}
function finishText(emit, state, acc, authoritative) {
    const text = authoritative ?? acc.text;
    if (acc.ended)
        return;
    acc.ended = true;
    if (acc.itemId)
        state.endedTextIds.add(acc.itemId);
    emit({
        type: 'text_end',
        text,
        ...(acc.itemId ? { itemId: acc.itemId } : {}),
        ...(acc.phase ? { phase: acc.phase } : {}),
    });
}
function handleOutputItem(emit, state, item, done, outputIndex) {
    const type = str(item.type);
    if (done) {
        rememberOutputItem(state, item, outputIndex);
        captureTiming(emit, state, item);
    }
    if (type === 'reasoning') {
        if (done) {
            const index = outputIndex ?? 0;
            const acc = state.reasoningAccums.get(index);
            state.reasoningAccums.delete(index);
            finishReasoning(emit, state, item, acc?.text);
            return;
        }
        if (outputIndex !== undefined) {
            const previous = state.reasoningAccums.get(outputIndex);
            state.reasoningAccums.set(outputIndex, {
                ...(str(item.id) ? { id: str(item.id) } : previous?.id ? { id: previous.id } : {}),
                text: previous?.text ?? '',
                item,
            });
        }
        return;
    }
    if (type === 'web_search_call' && done) {
        emitWebSearch(emit, state, item);
        return;
    }
    if (type === 'function_call') {
        const call = rememberCall(state.calls, state.callIds, str(item.id), item, outputIndex);
        const args = argumentsText(item.arguments);
        if (args !== undefined)
            call.args = args;
        if (!done) {
            emit({
                type: 'tool_call_delta',
                id: call.callId,
                ...(call.name ? { name: call.name } : {}),
                argumentsDelta: '',
            });
        }
        return;
    }
    if (type === 'message') {
        const index = outputIndex ?? 0;
        const acc = state.texts.get(index) ?? { text: '', ended: false };
        if (str(item.id))
            acc.itemId = str(item.id);
        if (str(item.phase))
            acc.phase = str(item.phase);
        state.texts.set(index, acc);
        if (done) {
            const content = Array.isArray(item.content) ? item.content : [];
            if (content.some((part) => str(obj(part)?.type) === 'refusal'))
                state.sawRefusal = true;
            const authoritative = content
                .map((part) => {
                const block = obj(part);
                if (str(block?.type) === 'refusal')
                    return str(block?.refusal) ?? '';
                return str(block?.text) ?? '';
            })
                .join('');
            if (authoritative.startsWith(acc.text) && authoritative.length > acc.text.length) {
                emit({ type: 'text_delta', text: authoritative.slice(acc.text.length) });
                acc.text = authoritative;
            }
            finishText(emit, state, acc, authoritative || acc.text);
        }
    }
}
function handleCompleted(emit, state, response, context) {
    state.finalStatus = str(response.status) ?? state.finalStatus;
    state.incompleteReason = str(obj(response.incomplete_details)?.reason) ?? state.incompleteReason;
    state.serviceTier = str(response.service_tier) ?? state.serviceTier;
    state.responseId = str(response.id) ?? state.responseId;
    const usage = usageFrom(response.usage, context);
    if (usage.seen)
        state.usage = usage;
    const output = Array.isArray(response.output) ? response.output : [];
    for (const [index, raw] of output.entries()) {
        const item = obj(raw);
        if (!item)
            continue;
        rememberOutputItem(state, item, index);
        captureTiming(emit, state, item);
        const type = str(item.type);
        if (type === 'function_call') {
            const call = rememberCall(state.calls, state.callIds, str(item.id), item);
            const args = argumentsText(item.arguments);
            if (args !== undefined)
                call.args = args;
        }
        else if (type === 'web_search_call') {
            emitWebSearch(emit, state, item);
        }
        else if (type === 'reasoning') {
            const id = str(item.id);
            const finished = id ? state.reasoningFinished.get(id) : undefined;
            if (finished) {
                const encrypted = str(item.encrypted_content);
                const storedEncrypted = str(finished.item.encrypted_content);
                if (encrypted && !storedEncrypted) {
                    const merged = { ...finished.item, encrypted_content: encrypted };
                    finished.item = merged;
                    emit({ type: 'thinking_end', text: finished.text, item: merged, ...(id ? { signature: id } : {}), encrypted });
                }
            }
            else {
                const match = id
                    ? [...state.reasoningAccums.entries()].find(([, acc]) => acc.id === id)
                    : undefined;
                if (match)
                    state.reasoningAccums.delete(match[0]);
                finishReasoning(emit, state, item, match?.[1].text);
            }
        }
        else if (type === 'message') {
            const id = str(item.id);
            if (id && state.endedTextIds.has(id))
                continue;
            const existing = id
                ? [...state.texts.entries()].find(([, acc]) => acc.itemId === id)
                : undefined;
            if (existing?.[1].ended)
                continue;
            const textIndex = existing?.[0] ?? index;
            handleOutputItem(emit, state, item, true, textIndex);
        }
    }
}
function doneReason(state) {
    if (state.finalStatus === 'incomplete') {
        if (state.incompleteReason === 'max_output_tokens')
            return 'max_tokens';
        if (state.incompleteReason === 'content_filter')
            return 'refusal';
        return 'error';
    }
    if (state.finalStatus === 'failed')
        return 'error';
    if (state.sawRefusal)
        return 'refusal';
    // No terminal event means the stream was truncated even if a tool call was
    // already visible; do not turn a broken stream into a successful tool_use.
    if (!state.sawStreamEnd)
        return 'error';
    if (state.calls.size > 0)
        return 'tool_use';
    if (state.finalStatus === 'completed')
        return 'end_turn';
    if (state.sawText || state.texts.size > 0)
        return 'end_turn';
    return 'error';
}
function emitNonStream(ctx, emit, json) {
    const root = obj(json);
    if (!root)
        throw new LLMError('TRANSPORT', '响应不是对象', { provider: ctx.effective.providerId, model: ctx.effective.id });
    const envelope = errorEnvelope(root);
    if (envelope) {
        throw new LLMError('TRANSPORT', envelope, {
            provider: ctx.effective.providerId,
            model: ctx.effective.id,
        });
    }
    if (str(root.status) === 'failed') {
        const reason = str(obj(root.incomplete_details)?.reason);
        throw new LLMError('TRANSPORT', reason ? `上游响应失败：${reason}` : '上游响应失败（status=failed）', {
            provider: ctx.effective.providerId,
            model: ctx.effective.id,
        });
    }
    const state = {
        calls: new Map(),
        callIds: new Map(),
        texts: new Map(),
        reasoningAccums: new Map(),
        reasoningFinished: new Map(),
        webSearchFinished: new Map(),
        usage: { ...EMPTY_USAGE, seen: false },
        sawRefusal: false,
        sawText: false,
        sawStreamEnd: true,
        finalStatus: str(root.status),
        endedTextIds: new Set(),
        outputItems: [],
        outputKeys: new Map(),
        ...(str(root.id) ? { responseId: str(root.id) } : {}),
    };
    const context = { provider: ctx.effective.providerId, model: ctx.effective.id };
    handleCompleted(emit, state, root, context);
    for (const call of state.calls.values())
        emitCall(emit, call, context);
    if (state.usage.seen)
        emit({ type: 'usage', ...state.usage });
    else
        emit({ type: 'usage', ...EMPTY_USAGE });
    emit({
        type: 'done',
        stopReason: doneReason(state),
        ...(state.serviceTier ? { serviceTier: state.serviceTier } : {}),
        ...(state.responseId ? { responseId: state.responseId } : {}),
        ...(state.outputItems.length > 0 ? { outputItems: state.outputItems } : {}),
        ...(state.reasoningDeadline ? { reasoningDeadline: state.reasoningDeadline } : {}),
        ...(state.currentTime ? { currentTime: state.currentTime } : {}),
    });
}
export function buildResponsesInput(effective, request) {
    return convertInput(effective, request);
}
function responseStatus(value) {
    switch (value) {
        case 'queued':
        case 'in_progress':
        case 'completed':
        case 'incomplete':
        case 'failed':
        case 'cancelled':
            return value;
        default:
            return value === undefined ? 'completed' : 'failed';
    }
}
function responseStopReason(status, reason, toolCalls, sawRefusal) {
    if (status === 'incomplete') {
        if (reason === 'max_output_tokens')
            return 'max_tokens';
        if (reason === 'content_filter')
            return 'refusal';
        return 'error';
    }
    if (status === 'failed' || status === 'cancelled')
        return 'error';
    if (sawRefusal)
        return 'refusal';
    if (toolCalls.length > 0)
        return 'tool_use';
    return 'end_turn';
}
function continuationFromResponse(root, context) {
    const tools = Array.isArray(root.tools)
        ? root.tools.map((item) => obj(item)).filter((item) => item !== undefined)
        : undefined;
    const reasoning = obj(root.reasoning);
    const persistent = str(obj(obj(reasoning?.experimental)?.persistent)?.deadline) === '24h'
        ? '24h'
        : undefined;
    const background = obj(root.background_options);
    const completionWindow = str(background?.completion_window);
    const continuationId = str(background?.continuation_id);
    const backgroundOptions = background
        ? {
            ...(completionWindow === 'soonest' || completionWindow === '2h' || completionWindow === '8h'
                ? { completionWindow }
                : {}),
            ...(continuationId ? { continuationId } : {}),
        }
        : undefined;
    return {
        store: root.store !== false,
        model: context.model,
        provider: context.provider,
        ...(typeof root.instructions === 'string' ? { instructions: root.instructions } : {}),
        ...(tools?.length ? { tools } : {}),
        ...(persistent ? { persistentReasoning: persistent } : {}),
        ...(backgroundOptions && Object.keys(backgroundOptions).length > 0 ? { backgroundOptions } : {}),
        ...(str(root.service_tier) ? { serviceTier: str(root.service_tier) } : {}),
        ...(Array.isArray(root.include)
            ? { include: root.include.filter((item) => typeof item === 'string') }
            : {}),
        ...(reasoning ? { reasoning } : {}),
        ...(obj(root.text) ? { text: obj(root.text) } : {}),
        ...(num(root.max_output_tokens) !== undefined ? { maxOutputTokens: num(root.max_output_tokens) } : {}),
        ...(num(root.temperature) !== undefined ? { temperature: num(root.temperature) } : {}),
        ...(num(root.top_p) !== undefined ? { topP: num(root.top_p) } : {}),
        ...(typeof root.prompt_cache_key === 'string' ? { promptCacheKey: root.prompt_cache_key } : {}),
        ...(obj(root.prompt_cache_options) ? { promptCacheOptions: obj(root.prompt_cache_options) } : {}),
    };
}
/** Parse a complete Responses envelope (including queued/in_progress snapshots). */
export function parseResponsesResponse(json, context) {
    const root = obj(json);
    if (!root) {
        throw new LLMError('TRANSPORT', '响应不是对象', { provider: context.provider, model: context.model });
    }
    const id = str(root.id);
    if (!id) {
        // A valid Responses object always has an id. Envelope-style gateway errors
        // (for example `{ "error": "..." }`) do not, so only use the envelope
        // fallback when this is not a response snapshot.
        const envelope = errorEnvelope(root);
        if (envelope) {
            throw new LLMError('TRANSPORT', envelope, { provider: context.provider, model: context.model });
        }
        throw new LLMError('TRANSPORT', 'Responses 响应缺少 id', { provider: context.provider, model: context.model });
    }
    const status = responseStatus(root.status);
    const output = (Array.isArray(root.output) ? root.output : [])
        .map((item) => obj(item))
        .filter((item) => item !== undefined);
    const outputTexts = [];
    const reasoningItems = [];
    const toolCalls = [];
    let sawRefusal = false;
    // Official semantics: when a response has no new timing item, the previous
    // absolute deadline remains authoritative for the conversation.
    let reasoningDeadline = context.reasoningDeadline;
    let currentTime = context.currentTime;
    for (const item of output) {
        const type = str(item.type);
        if (type === 'reasoning') {
            reasoningItems.push(item);
        }
        else if (type === 'function_call') {
            const callId = str(item.call_id) ?? str(item.id);
            if (callId) {
                const args = argumentsText(item.arguments) ?? '{}';
                let input = {};
                try {
                    input = obj(JSON.parse(args)) ?? {};
                }
                catch {
                    // A terminal-but-unsuccessful snapshot can contain a truncated
                    // function call. Preserve it in `output`, but do not surface an
                    // executable `toolCalls` entry; callers should inspect `status`.
                    if (status !== 'queued' && status !== 'in_progress' && status !== 'completed') {
                        continue;
                    }
                    throw new LLMError('INVALID_TOOL_ARGUMENTS', `工具 ${str(item.name) ?? callId} 的参数不是合法 JSON`, {
                        provider: context.provider,
                        model: context.model,
                        reason: 'tool-arguments-truncated',
                    });
                }
                toolCalls.push({
                    id: callId,
                    name: str(item.name) ?? '',
                    input,
                    ...(str(item.id) ? { itemId: str(item.id) } : {}),
                    ...(item.async === true ? { async: true } : {}),
                });
            }
        }
        else if (type === 'message') {
            for (const rawPart of Array.isArray(item.content) ? item.content : []) {
                const part = obj(rawPart);
                if (!part)
                    continue;
                if (str(part.type) === 'output_text')
                    outputTexts.push(str(part.text) ?? '');
                else if (str(part.type) === 'refusal') {
                    sawRefusal = true;
                    outputTexts.push(str(part.refusal) ?? '');
                }
            }
        }
        else if (type === 'reasoning_deadline') {
            const deadline = str(item.deadline);
            if (deadline) {
                const deadlineId = str(item.id);
                const reason = str(item.reason);
                reasoningDeadline = {
                    ...(deadlineId ? { id: deadlineId } : {}),
                    deadline,
                    ...(reason ? { reason } : {}),
                };
            }
        }
        else if (type === 'current_time_reminder') {
            currentTime = str(item.current_time) ?? currentTime;
        }
    }
    const usage = usageFrom(root.usage, { provider: context.provider, model: context.model });
    const error = obj(root.error);
    const incompleteReason = str(obj(root.incomplete_details)?.reason);
    const errorMessage = str(error?.message) ??
        (typeof root.error === 'string' ? root.error : undefined) ??
        (status === 'failed' ? incompleteReason ?? '上游响应失败（status=failed）' : undefined);
    const responseError = errorMessage
        ? {
            ...(str(error?.code) ?? str(error?.type) ? { code: str(error?.code) ?? str(error?.type) } : {}),
            message: errorMessage,
        }
        : undefined;
    const thinkingText = reasoningItems.map((item) => reasoningTextOf(item)).filter(Boolean).join('\n\n');
    const encrypted = [...reasoningItems].reverse().map((item) => str(item.encrypted_content)).find(Boolean);
    const thinking = reasoningItems.length > 0
        ? {
            text: thinkingText,
            ...(encrypted ? { encrypted } : {}),
            ...(reasoningItems.length === 1 ? { item: reasoningItems[0] } : {}),
            ...(reasoningItems.length > 1 ? { item: reasoningItems[reasoningItems.length - 1], items: reasoningItems } : {}),
        }
        : undefined;
    const continuation = context.continuation ?? continuationFromResponse(root, context);
    return {
        id,
        provider: context.provider,
        model: context.model,
        status,
        outputText: outputTexts.join(''),
        output,
        ...(thinking ? { thinking } : {}),
        toolCalls,
        usage: { inputTokens: usage.inputTokens, outputTokens: usage.outputTokens, cacheRead: usage.cacheRead, cacheWrite: usage.cacheWrite },
        ...(status === 'queued' || status === 'in_progress'
            ? {}
            : { stopReason: responseStopReason(status, incompleteReason, toolCalls, sawRefusal) }),
        ...(str(root.service_tier) ? { serviceTier: str(root.service_tier) } : {}),
        ...(reasoningDeadline ? { reasoningDeadline } : {}),
        ...(currentTime ? { currentTime } : {}),
        ...(responseError ? { error: responseError } : {}),
        history: context.history ?? [],
        ...(context.historyTruncated ? { historyTruncated: true } : {}),
        continuation,
        raw: root,
    };
}
/** Build a Responses continuation using stored ids or stateless replay. */
export function buildResponseContinuationBody(previous, newInput, options) {
    const continuation = previous.continuation;
    const persistent = options.persistentReasoning ?? continuation?.persistentReasoning;
    const store = options.store ?? continuation?.store ?? true;
    // A response created with store:false is not available through
    // previous_response_id. Switching back to stored mode must therefore replay
    // the full history once without sending that id.
    const storedReplay = store && continuation?.store !== false && previous.id.length > 0;
    const input = storedReplay
        ? newInput.slice()
        : (previous.history ?? []).concat(previous.output ?? [], newInput);
    const updates = [
        ...(options.configurationUpdates ?? []).map((update) => ({
            type: 'configuration_update',
            ...(update.reasoning ? { reasoning: update.reasoning } : {}),
            ...(update.text ? { text: update.text } : {}),
        })),
        ...(options.renewDeadline && persistent
            ? [{
                    type: 'configuration_update',
                    reasoning: { experimental: { persistent: { deadline: persistent } } },
                }]
            : []),
    ];
    input.push(...updates);
    const inheritedTools = options.tools ?? continuation?.tools;
    const tools = inheritedTools ? [...inheritedTools] : persistent ? [] : undefined;
    if (persistent && tools && !tools.some((tool) => tool.type === 'clock')) {
        tools.push({ type: 'clock' });
    }
    const backgroundOptions = options.backgroundOptions ?? continuation?.backgroundOptions;
    const serviceTier = options.serviceTier ?? continuation?.serviceTier;
    const slowBackground = backgroundOptions?.completionWindow === '2h' ||
        backgroundOptions?.completionWindow === '8h';
    if (slowBackground && serviceTier && serviceTier !== 'default') {
        throw new LLMError('INVALID_REQUEST', 'background 2h/8h 窗口要求 serviceTier=default', {
            provider: options.effective.providerId,
            model: options.effective.id,
        });
    }
    const include = new Set();
    if (!storedReplay && persistent)
        include.add('reasoning.encrypted_content');
    for (const item of continuation?.include ?? [])
        include.add(item);
    const body = {
        model: options.effective.upstream,
        background: true,
        store,
        input,
        ...(storedReplay ? { previous_response_id: previous.id } : {}),
        ...(options.instructions ?? continuation?.instructions
            ? { instructions: options.instructions ?? continuation?.instructions }
            : {}),
        ...(tools?.length ? { tools } : {}),
        ...(persistent
            ? { reasoning: { experimental: { persistent: { deadline: persistent } } } }
            : continuation?.reasoning
                ? { reasoning: continuation.reasoning }
                : {}),
        ...(continuation?.text ? { text: continuation.text } : {}),
        ...(continuation?.maxOutputTokens !== undefined ? { max_output_tokens: continuation.maxOutputTokens } : {}),
        ...(continuation?.temperature !== undefined ? { temperature: continuation.temperature } : {}),
        ...(continuation?.topP !== undefined ? { top_p: continuation.topP } : {}),
        ...(continuation?.promptCacheKey ? { prompt_cache_key: continuation.promptCacheKey } : {}),
        ...(continuation?.promptCacheOptions ? { prompt_cache_options: continuation.promptCacheOptions } : {}),
        ...(backgroundOptions && (backgroundOptions.completionWindow || backgroundOptions.continuationId)
            ? {
                background_options: {
                    ...(backgroundOptions.completionWindow ? { completion_window: backgroundOptions.completionWindow } : {}),
                    ...(backgroundOptions.continuationId ? { continuation_id: backgroundOptions.continuationId } : {}),
                },
            }
            : {}),
        ...(slowBackground
            ? { service_tier: 'default' }
            : serviceTier
                ? { service_tier: serviceTier }
                : {}),
    };
    for (const [key, value] of Object.entries(options.extra ?? {})) {
        if (key === 'include') {
            // Stateless persistent replay must never lose encrypted reasoning just
            // because the caller passes an additional include value.
            if (Array.isArray(value)) {
                for (const item of value) {
                    if (typeof item === 'string')
                        include.add(item);
                }
            }
            continue;
        }
        if (PROTECTED_BODY_KEYS.includes(key) || isUnsafeObjectKey(key))
            continue;
        if (!isPresent(value))
            continue;
        body[key] = value;
    }
    if (include.size > 0)
        body.include = [...include];
    return body;
}
export const responsesAdapter = {
    async run(ctx, emit) {
        const { effective, request, stream } = ctx;
        const apiKey = resolveApiKey(effective, ctx.env);
        const headers = buildHeaders(effective, apiKey, request.headers);
        const url = joinUrl(effective.baseUrl, effective.path, '/responses', effective.query);
        const body = request.rawBody
            ? { ...request.rawBody, ...(stream ? { stream: true } : {}) }
            : buildBody(ctx);
        const spec = transportSpec(effective, ctx, url, headers, body);
        if (!stream) {
            const { json, text } = await requestJson(spec);
            ctx.onRawEvent?.(text);
            emitNonStream(ctx, emit, json);
            return;
        }
        const handle = await openStream(spec);
        const contentType = (handle.response.headers.get('content-type') ?? '').toLowerCase();
        if (!contentType.includes('text/event-stream')) {
            const { json, text } = await readNonSseJson(handle, spec);
            ctx.onRawEvent?.(text);
            emitNonStream(ctx, emit, json);
            return;
        }
        const state = {
            calls: new Map(),
            callIds: new Map(),
            texts: new Map(),
            reasoningAccums: new Map(),
            reasoningFinished: new Map(),
            webSearchFinished: new Map(),
            usage: { ...EMPTY_USAGE, seen: false },
            sawRefusal: false,
            sawText: false,
            sawStreamEnd: false,
            endedTextIds: new Set(),
            outputItems: [],
            outputKeys: new Map(),
        };
        const onEvent = (event) => {
            ctx.onRawEvent?.(event.data);
            if (event.data === '[DONE]') {
                state.sawStreamEnd = true;
                return false;
            }
            let data;
            try {
                data = JSON.parse(event.data);
            }
            catch {
                return true;
            }
            const json = obj(data);
            const type = str(json?.type) ?? event.event;
            if (!type)
                return true;
            const outputIndex = num(json?.output_index);
            if (type === 'response.output_text.delta' || type === 'response.refusal.delta') {
                const piece = str(json?.delta) ?? (type === 'response.refusal.delta' ? str(json?.refusal) : undefined) ?? '';
                if (type === 'response.refusal.delta')
                    state.sawRefusal = true;
                const index = outputIndex ?? 0;
                const acc = state.texts.get(index) ?? { text: '', ended: false };
                if (str(json?.item_id))
                    acc.itemId = str(json?.item_id);
                acc.text += piece;
                state.texts.set(index, acc);
                if (piece) {
                    if (type === 'response.refusal.delta')
                        state.sawRefusal = true;
                    else
                        state.sawText = true;
                    emit({ type: 'text_delta', text: piece });
                }
                return true;
            }
            if (type === 'response.reasoning_summary_text.delta' || type === 'response.reasoning_text.delta') {
                const piece = str(json?.delta) ?? '';
                if (!piece)
                    return true;
                if (outputIndex !== undefined) {
                    const acc = state.reasoningAccums.get(outputIndex) ?? { text: '' };
                    acc.text += piece;
                    state.reasoningAccums.set(outputIndex, acc);
                }
                emit({ type: 'thinking_delta', text: piece });
                return true;
            }
            if (type === 'response.reasoning_summary_part.done') {
                if (outputIndex !== undefined) {
                    const acc = state.reasoningAccums.get(outputIndex) ?? { text: '' };
                    acc.text += '\n\n';
                    state.reasoningAccums.set(outputIndex, acc);
                }
                emit({ type: 'thinking_delta', text: '\n\n' });
                return true;
            }
            if (type === 'response.reasoning_text.done') {
                const full = str(json?.text) ?? '';
                if (full && outputIndex !== undefined) {
                    const acc = state.reasoningAccums.get(outputIndex) ?? { text: '' };
                    if (!acc.text)
                        acc.text = full;
                    state.reasoningAccums.set(outputIndex, acc);
                }
                return true;
            }
            if (type === 'response.web_search_call.in_progress') {
                emit({ type: 'server_tool', tool: 'web_search', phase: 'start' });
                return true;
            }
            if (type === 'response.web_search_call.searching') {
                emit({ type: 'server_tool', tool: 'web_search', phase: 'update' });
                return true;
            }
            if (type === 'response.web_search_call.completed') {
                emit({ type: 'server_tool', tool: 'web_search', phase: 'end' });
                return true;
            }
            if (type === 'response.created' || type === 'response.in_progress') {
                const response = obj(json?.response);
                if (str(response?.id))
                    state.responseId = str(response?.id);
                if (str(response?.service_tier))
                    state.serviceTier = str(response?.service_tier);
                return true;
            }
            if (type === 'response.output_item.added' || type === 'response.output_item.done') {
                const item = obj(json?.item);
                if (!item)
                    return true;
                if (type.endsWith('.done') && str(item.type) === 'reasoning') {
                    const index = outputIndex ?? 0;
                    const acc = state.reasoningAccums.get(index);
                    if (acc && str(item.id))
                        acc.id = str(item.id);
                    state.reasoningAccums.delete(index);
                    finishReasoning(emit, state, item, acc?.text);
                    return true;
                }
                if (type.endsWith('.done') && str(item.type) === 'message') {
                    const index = outputIndex ?? 0;
                    const acc = state.texts.get(index) ?? { text: '', ended: false };
                    if (str(item.id))
                        acc.itemId = str(item.id);
                    if (str(item.phase))
                        acc.phase = str(item.phase);
                    state.texts.set(index, acc);
                }
                handleOutputItem(emit, state, item, type.endsWith('.done'), outputIndex);
                return true;
            }
            if (type === 'response.function_call_arguments.delta') {
                const itemId = str(json?.item_id);
                const callId = str(json?.call_id);
                const call = rememberCall(state.calls, state.callIds, itemId, { ...(callId ? { call_id: callId } : {}), ...(str(json?.name) ? { name: str(json?.name) } : {}) }, outputIndex);
                const delta = str(json?.delta) ?? '';
                call.args += delta;
                emit({
                    type: 'tool_call_delta',
                    id: call.callId,
                    ...(call.name ? { name: call.name } : {}),
                    argumentsDelta: delta,
                });
                return true;
            }
            if (type === 'response.function_call_arguments.done') {
                const itemId = str(json?.item_id);
                const callId = str(json?.call_id);
                const call = rememberCall(state.calls, state.callIds, itemId, { ...(callId ? { call_id: callId } : {}), ...(str(json?.name) ? { name: str(json?.name) } : {}) }, outputIndex);
                const args = argumentsText(json?.arguments);
                if (args !== undefined)
                    call.args = args;
                return true;
            }
            if (type === 'response.completed' || type === 'response.incomplete') {
                const response = obj(json?.response);
                if (response)
                    handleCompleted(emit, state, response, { provider: effective.providerId, model: effective.id });
                state.sawStreamEnd = true;
                return false;
            }
            if (type === 'response.failed' || type === 'error') {
                const responseError = obj(obj(json?.response)?.error);
                const error = obj(json?.error) ?? responseError;
                const message = str(error?.message) ?? str(json?.message) ?? 'responses 流返回 error';
                throw new LLMError('TRANSPORT', message, {
                    provider: effective.providerId,
                    model: effective.id,
                    ...(num(error?.status) !== undefined ? { status: num(error?.status) } : {}),
                });
            }
            return true;
        };
        await readSse(handle, { ...spec }, onEvent);
        const emittedIds = new Set();
        for (const call of state.calls.values()) {
            if (emittedIds.has(call.callId))
                continue;
            emittedIds.add(call.callId);
            emitCall(emit, call, { provider: effective.providerId, model: effective.id });
        }
        // 端点只给 delta、没有 message item 收尾时，仍按每个 accumulator 发出
        // 权威 text_end，保留 itemId/phase 供 OWC 精确回放。
        for (const acc of state.texts.values()) {
            if (!acc.ended && acc.text)
                finishText(emit, state, acc, acc.text);
        }
        // 端点只给 reasoning delta、缺 output_item.done 时，仍用累积的 item/id
        // 收尾，避免丢失 signature/encrypted 等回放元数据。
        for (const acc of state.reasoningAccums.values()) {
            if (!acc.text && !acc.item)
                continue;
            const item = acc.item ?? {
                type: 'reasoning',
                ...(acc.id ? { id: acc.id } : {}),
            };
            finishReasoning(emit, state, item, acc.text);
        }
        if (state.usage.seen)
            emit({ type: 'usage', ...state.usage });
        else
            emit({ type: 'usage', ...EMPTY_USAGE });
        const truncated = !state.sawStreamEnd;
        let stopReason = doneReason(state);
        if (truncated && stopReason === 'error' && effective.compat.terminalEvent === 'optional' &&
            (state.sawText || state.calls.size > 0 || state.texts.size > 0)) {
            stopReason = state.calls.size > 0 ? 'tool_use' : 'end_turn';
        }
        emit({
            type: 'done',
            stopReason,
            ...(truncated ? { truncated: true } : {}),
            ...(state.serviceTier ? { serviceTier: state.serviceTier } : {}),
            ...(state.responseId ? { responseId: state.responseId } : {}),
            ...(state.outputItems.length > 0 ? { outputItems: state.outputItems } : {}),
            ...(state.reasoningDeadline ? { reasoningDeadline: state.reasoningDeadline } : {}),
            ...(state.currentTime ? { currentTime: state.currentTime } : {}),
        });
    },
};
//# sourceMappingURL=responses.js.map