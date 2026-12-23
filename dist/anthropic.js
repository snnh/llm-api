import { LLMError } from "./errors.js";
import { EMPTY_USAGE, transportSpec, errorEnvelope, imageData, joinUrl, mapStopReason, num, obj, parseBase64DataUrl, str, readNonSseJson, systemText, videoDetailOptions, } from "./adapter.js";
import { applyThinking, buildHeaders, isPresent, maxTokensValue, mergeBody, mergeMessageFields, mergeToolFields, resolveApiKey, supportsOutputConfigEffort } from "./params.js";
import { openStream, readSse, requestJson } from "./transport.js";
const MAX_CACHE_BREAKPOINTS = 4;
function videoBlock(effective, part) {
    const options = videoDetailOptions(effective, part);
    if ('data' in part) {
        return { type: 'video', source: { type: 'base64', media_type: part.mediaType, data: part.data, ...options } };
    }
    const parsed = parseBase64DataUrl(part.url);
    if (parsed) {
        return { type: 'video', source: { type: 'base64', media_type: parsed.mediaType, data: parsed.data, ...options } };
    }
    return { type: 'video', source: { type: 'url', url: part.url, ...(part.mediaType ? { media_type: part.mediaType } : {}), ...options } };
}
function contentBlocks(effective, content) {
    if (content === undefined)
        return undefined;
    if (typeof content === 'string')
        return [{ type: 'text', text: content }];
    return content.map((part) => {
        if (part.type === 'text')
            return { type: 'text', text: part.text };
        if (part.type === 'image') {
            const image = imageData(part);
            return { type: 'image', source: { type: 'base64', media_type: image.mediaType, data: image.data } };
        }
        if (part.type === 'audio') {
            throw new LLMError('UNSUPPORTED_FEATURE', 'Anthropic Messages 不支持音频输入', {
                provider: effective.providerId,
                model: effective.id,
            });
        }
        if (part.type !== 'video') {
            throw new LLMError('UNSUPPORTED_FEATURE', 'Anthropic Messages 不支持该内容块', {
                provider: effective.providerId,
                model: effective.id,
            });
        }
        return videoBlock(effective, part);
    });
}
function withCacheControl(blocks) {
    if (!blocks?.length)
        return blocks;
    const copy = blocks.map((block) => ({ ...block }));
    const last = copy[copy.length - 1];
    last.cache_control = { type: 'ephemeral' };
    return copy;
}
function convertMessages(effective, request, explicitCaching, maxMessageBreakpoints) {
    const out = [];
    const ids = [];
    const toolPairing = request.toolPairing ?? effective.compat.toolPairing;
    let pendingSystem = systemText(request);
    let pendingToolIndex;
    const validCallIds = new Set();
    const unanswered = [];
    for (let index = 0; index < request.messages.length; index += 1) {
        const message = request.messages[index];
        if (message.role !== 'assistant' || !message.toolCalls?.length)
            continue;
        const resultIds = new Set();
        for (let next = index + 1; next < request.messages.length; next += 1) {
            const result = request.messages[next];
            if (result.role !== 'tool')
                break;
            resultIds.add(result.toolCallId);
        }
        for (const call of message.toolCalls) {
            if (resultIds.has(call.id))
                validCallIds.add(call.id);
            else
                unanswered.push({ id: call.id, name: call.name });
        }
    }
    if (toolPairing === 'error' && unanswered.length > 0) {
        throw new LLMError('INVALID_REQUEST', `Anthropic 工具调用缺少紧随其后的 tool_result：${unanswered.map((call) => `${call.id}(${call.name})`).join(', ')}`, { provider: effective.providerId, model: effective.id });
    }
    const knownCalls = new Set();
    const answeredCalls = new Set();
    for (const message of request.messages) {
        if (message.role === 'user') {
            pendingToolIndex = undefined;
            let blocks = contentBlocks(effective, message.content);
            if (pendingSystem && effective.compat.systemPrompt === 'message') {
                blocks = [{ type: 'text', text: pendingSystem }, ...(blocks ?? [])];
                pendingSystem = undefined;
            }
            out.push(mergeMessageFields(effective.messageFields, { role: 'user', content: blocks }));
            ids.push(message.id ? [message.id] : []);
        }
        else if (message.role === 'assistant') {
            pendingToolIndex = undefined;
            const blocks = [];
            if (message.reasoning?.blocks?.length) {
                for (const block of message.reasoning.blocks) {
                    if (block.type === 'thinking') {
                        blocks.push({ type: 'thinking', thinking: block.text, ...(block.signature ? { signature: block.signature } : {}) });
                    }
                    else {
                        blocks.push({ type: 'redacted_thinking', data: block.data });
                    }
                }
            }
            else if (message.reasoning && (message.reasoning.text || message.reasoning.signature)) {
                blocks.push({
                    type: 'thinking',
                    thinking: message.reasoning.text,
                    ...(message.reasoning.signature ? { signature: message.reasoning.signature } : {}),
                });
            }
            if (!message.reasoning?.blocks?.length && message.reasoning?.redacted) {
                blocks.push({ type: 'redacted_thinking', data: message.reasoning.redacted });
            }
            const text = contentBlocks(effective, message.content);
            if (text)
                blocks.push(...text);
            for (const call of message.toolCalls ?? []) {
                // Dangling calls were rejected above in strict mode. In drop mode they
                // (and duplicate ids) are omitted rather than sent as an invalid wire.
                if (!validCallIds.has(call.id))
                    continue;
                if (knownCalls.has(call.id)) {
                    if (toolPairing === 'error') {
                        throw new LLMError('INVALID_REQUEST', `Anthropic 工具调用 id 重复：${call.id}`, {
                            provider: effective.providerId,
                            model: effective.id,
                        });
                    }
                    continue;
                }
                knownCalls.add(call.id);
                blocks.push({ type: 'tool_use', id: call.id, name: call.name, input: call.input ?? {} });
            }
            // In drop mode an assistant turn may consist only of dangling tool calls;
            // sending an empty assistant content block is invalid on the Messages wire.
            if (blocks.length === 0)
                continue;
            out.push(mergeMessageFields(effective.messageFields, { role: 'assistant', content: blocks }));
            ids.push(message.id ? [message.id] : []);
        }
        else if (message.role === 'system') {
            pendingToolIndex = undefined;
            const blocks = contentBlocks(effective, message.content) ?? [];
            for (const block of blocks) {
                if (block.type !== 'text') {
                    throw new LLMError('UNSUPPORTED_FEATURE', 'system 消息只支持文本与工具变更块', {
                        provider: effective.providerId,
                        model: effective.id,
                    });
                }
            }
            for (const name of message.toolChanges?.remove ?? []) {
                blocks.push({ type: 'tool_removal', tool: { type: 'tool_reference', name } });
            }
            for (const name of message.toolChanges?.add ?? []) {
                blocks.push({ type: 'tool_addition', tool: { type: 'tool_reference', name } });
            }
            const effort = message.outputConfig?.effort;
            if (effort && !effective.force && !supportsOutputConfigEffort(effective)) {
                throw new LLMError('UNSUPPORTED_FEATURE', '暂不支持该功能：逐消息 outputConfig.effort 需要 Anthropic 思考形态或 outputConfigEffort 能力', {
                    provider: effective.providerId,
                    model: effective.id,
                });
            }
            if (blocks.length === 0 && !effort)
                continue;
            out.push(mergeMessageFields(effective.messageFields, {
                role: 'system',
                content: blocks,
                ...(effort ? { output_config: { effort } } : {}),
            }));
            ids.push(message.id ? [message.id] : []);
        }
        else {
            // Orphaned or duplicate tool results are invalid in the Messages wire.
            const orphan = !validCallIds.has(message.toolCallId);
            const duplicate = answeredCalls.has(message.toolCallId);
            if (orphan || duplicate) {
                if (toolPairing === 'error') {
                    throw new LLMError('INVALID_REQUEST', duplicate
                        ? `Anthropic tool_result 重复：${message.toolCallId}`
                        : `Anthropic tool_result 没有匹配的工具调用：${message.toolCallId}`, { provider: effective.providerId, model: effective.id });
                }
                continue;
            }
            answeredCalls.add(message.toolCallId);
            const blocks = contentBlocks(effective, message.content) ?? [{ type: 'text', text: '' }];
            const block = {
                type: 'tool_result',
                tool_use_id: message.toolCallId,
                content: blocks,
                ...(message.isError === true ? { is_error: true } : {}),
            };
            if (pendingToolIndex !== undefined) {
                const target = out[pendingToolIndex];
                target.content.push(block);
                if (message.id)
                    (ids[pendingToolIndex] ??= []).push(message.id);
            }
            else {
                out.push(mergeMessageFields(effective.messageFields, {
                    role: 'user',
                    content: [block],
                }));
                ids.push(message.id ? [message.id] : []);
                pendingToolIndex = out.length - 1;
            }
        }
    }
    if (explicitCaching && maxMessageBreakpoints > 0) {
        const breakpoints = new Set(request.cacheBreakpoints ?? []);
        const idSet = new Set(ids.flat());
        const missingBreakpoints = [...breakpoints].filter((id) => !idSet.has(id));
        if (missingBreakpoints.length > 0) {
            throw new LLMError('INVALID_REQUEST', `缓存断点引用了不存在的消息 id：${missingBreakpoints.join(', ')}`, {
                provider: effective.providerId,
                model: effective.id,
            });
        }
        const targets = [];
        for (const [index, entryIds] of ids.entries()) {
            if (targets.length >= maxMessageBreakpoints)
                break;
            if (entryIds.some((id) => breakpoints.has(id)))
                targets.push(index);
        }
        const finalTargets = targets.length > 0 ? targets : [out.length - 1];
        for (const index of finalTargets) {
            const target = out[index];
            if (target)
                target.content = withCacheControl(target.content);
        }
    }
    return out;
}
function buildTools(effective, request, explicitCaching) {
    if (!request.tools?.length)
        return undefined;
    if (!effective.force && effective.capabilities.tools === false) {
        throw new LLMError('INVALID_REQUEST', `模型 ${effective.id} 未声明 tools 能力`, {
            provider: effective.providerId,
            model: effective.id,
        });
    }
    const deferred = new Set(request.deferredTools ?? []);
    const wantsDeferred = deferred.size > 0 || request.tools.some((tool) => tool.deferLoading === true);
    if (!effective.force && wantsDeferred && !effective.capabilities.deferLoading) {
        throw new LLMError('INVALID_REQUEST', `模型 ${effective.id} 未声明 deferLoading，不能推迟加载工具`, {
            provider: effective.providerId,
            model: effective.id,
        });
    }
    const tools = request.tools.map((tool) => mergeToolFields(effective.toolFields, {
        name: tool.name,
        ...(tool.description ? { description: tool.description } : {}),
        input_schema: tool.parameters,
        ...(deferred.has(tool.name) || tool.deferLoading ? { defer_loading: true } : {}),
    }));
    if (explicitCaching) {
        const last = tools[tools.length - 1];
        if (last)
            last.cache_control = { type: 'ephemeral' };
    }
    return tools;
}
function buildSystem(effective, request, explicitCaching) {
    const text = systemText(request);
    if (!text || effective.compat.systemPrompt === 'message')
        return undefined;
    if (!explicitCaching)
        return text;
    return [{ type: 'text', text, cache_control: { type: 'ephemeral' } }];
}
function buildBody(ctx) {
    const { effective, request, stream } = ctx;
    const explicitCaching = effective.caching === 'explicit';
    // `max_tokens` is required by Anthropic Messages. Keep the existing
    // request -> model defaults -> maxOutput fallback only for this wire.
    const maxTokens = maxTokensValue(effective, request) ?? effective.maxOutput;
    const system = buildSystem(effective, request, explicitCaching);
    const tools = buildTools(effective, request, explicitCaching);
    const reserved = explicitCaching ? (system !== undefined ? 1 : 0) + (tools !== undefined ? 1 : 0) : 0;
    const maxMessageBreakpoints = Math.max(0, MAX_CACHE_BREAKPOINTS - reserved);
    if (explicitCaching && new Set(request.cacheBreakpoints ?? []).size > maxMessageBreakpoints) {
        throw new LLMError('INVALID_REQUEST', `Anthropic 最多支持 ${MAX_CACHE_BREAKPOINTS} 个缓存断点；system/tools 已占用 ${reserved} 个，messages 最多 ${maxMessageBreakpoints} 个`, { provider: effective.providerId, model: effective.id });
    }
    const core = {
        model: effective.upstream,
        messages: convertMessages(effective, request, explicitCaching, maxMessageBreakpoints),
        max_tokens: maxTokens,
    };
    const outputField = effective.compat.maxTokensField ?? effective.fieldMap.maxTokens;
    if (outputField && outputField !== 'max_tokens') {
        core[outputField] = core.max_tokens;
        delete core.max_tokens;
    }
    if (system !== undefined)
        core.system = system;
    if (tools)
        core.tools = tools;
    const applyDefaults = effective.defaults.apply === true;
    const temperature = request.temperature ?? (applyDefaults ? effective.defaults.temperature : undefined);
    const topP = request.topP ?? (applyDefaults ? effective.defaults.topP : undefined);
    const topK = request.topK ?? (applyDefaults ? effective.defaults.topK : undefined);
    if (isPresent(temperature))
        core.temperature = temperature;
    if (isPresent(topP))
        core[effective.fieldMap.topP ?? 'top_p'] = topP;
    if (isPresent(topK))
        core[effective.fieldMap.topK ?? 'top_k'] = topK;
    if (isPresent(request.stop))
        core.stop_sequences = request.stop;
    if (request.seed !== undefined) {
        throw new LLMError('UNSUPPORTED_FEATURE', 'Anthropic Messages 不支持 seed', {
            provider: effective.providerId,
            model: effective.id,
        });
    }
    if (request.jsonMode === true) {
        throw new LLMError('UNSUPPORTED_FEATURE', 'Anthropic Messages 不支持 jsonMode', {
            provider: effective.providerId,
            model: effective.id,
        });
    }
    Object.assign(core, applyThinking(effective, request, 'anthropic-messages').anthropic ?? {});
    if (request.effort && (effective.force || supportsOutputConfigEffort(effective))) {
        core.output_config = { effort: request.effort };
    }
    if (stream)
        core.stream = true;
    return mergeBody(effective, request, core);
}
function usageFrom(value, base) {
    const usage = obj(value);
    if (!usage)
        return base;
    return {
        inputTokens: num(usage.input_tokens) ?? base.inputTokens,
        outputTokens: num(usage.output_tokens) ?? base.outputTokens,
        cacheRead: num(usage.cache_read_input_tokens) ?? base.cacheRead,
        cacheWrite: num(usage.cache_creation_input_tokens) ?? base.cacheWrite,
    };
}
function parseBlock(data, emit, blocks, state, context) {
    const json = obj(data);
    const type = str(json?.type);
    if (type === 'message_start') {
        state.usage = usageFrom(obj(json?.message)?.usage, state.usage);
        return;
    }
    if (type === 'content_block_start') {
        const block = obj(json?.content_block);
        const kind = str(block?.type) ?? 'text';
        const entry = { type: kind, text: '', args: '' };
        if (kind === 'tool_use') {
            entry.id = str(block?.id);
            entry.name = str(block?.name);
        }
        else if (kind === 'redacted_thinking') {
            entry.redacted = str(block?.data);
        }
        blocks.set(num(json?.index) ?? 0, entry);
        return;
    }
    if (type === 'content_block_delta') {
        const index = num(json?.index) ?? 0;
        const delta = obj(json?.delta);
        const draft = str(delta?.text);
        const thinking = str(delta?.thinking);
        const signature = str(delta?.signature);
        const partial = str(delta?.partial_json);
        const entry = blocks.get(index);
        if (draft !== undefined) {
            if (entry)
                entry.text += draft;
            emit({ type: 'text_delta', text: draft });
        }
        else if (thinking !== undefined) {
            if (entry)
                entry.text += thinking;
            emit({ type: 'thinking_delta', text: thinking });
        }
        else if (signature !== undefined) {
            if (entry)
                entry.signature = signature;
        }
        else if (partial !== undefined) {
            if (entry)
                entry.args += partial;
            emit({ type: 'tool_call_delta', id: entry?.id ?? `tool_${index}`, ...(entry?.name ? { name: entry.name } : {}), argumentsDelta: partial });
        }
        return;
    }
    if (type === 'content_block_stop') {
        const entry = blocks.get(num(json?.index) ?? 0);
        if (!entry)
            return;
        if (entry.type === 'text')
            emit({ type: 'text_end', text: entry.text });
        else if (entry.type === 'thinking') {
            const block = { type: 'thinking', text: entry.text, ...(entry.signature ? { signature: entry.signature } : {}) };
            emit({ type: 'thinking_end', text: entry.text, ...(entry.signature ? { signature: entry.signature } : {}), block });
        }
        else if (entry.type === 'redacted_thinking') {
            const block = { type: 'redacted_thinking', data: entry.redacted ?? '' };
            emit({ type: 'thinking_end', text: '', ...(entry.redacted ? { redacted: entry.redacted } : {}), block });
        }
        else if (entry.type === 'tool_use') {
            let input = {};
            if (entry.args.trim()) {
                try {
                    input = obj(JSON.parse(entry.args)) ?? {};
                }
                catch {
                    throw new LLMError('INVALID_TOOL_ARGUMENTS', `工具 ${entry.name} 的参数不是合法 JSON`, { ...context, reason: 'tool-arguments-invalid' });
                }
            }
            emit({ type: 'tool_call', id: entry.id ?? 'tool_0', name: entry.name ?? '', input });
        }
        return;
    }
    if (type === 'message_delta') {
        const stop = str(obj(json?.delta)?.stop_reason);
        if (stop)
            state.stopReason = stop;
        state.usage = usageFrom(json?.usage, state.usage);
        return;
    }
    if (type === 'message_stop') {
        state.sawStreamEnd = true;
        return;
    }
    if (type === 'error') {
        const error = obj(json?.error);
        throw new LLMError('TRANSPORT', str(error?.message) ?? '上游返回 error 事件', context);
    }
}
async function emitNonStream(ctx, emit, json) {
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
    const content = Array.isArray(root.content) ? root.content : [];
    if (content.length === 0 && str(root.stop_reason) !== 'refusal') {
        throw new LLMError('EMPTY_RESPONSE', '响应没有任何内容', {
            provider: ctx.effective.providerId,
            model: ctx.effective.id,
        });
    }
    for (const raw of content) {
        const block = obj(raw);
        const type = str(block?.type);
        if (type === 'text') {
            const text = str(block?.text) ?? '';
            if (text) {
                emit({ type: 'text_delta', text });
                emit({ type: 'text_end', text });
            }
        }
        else if (type === 'thinking') {
            const text = str(block?.thinking) ?? '';
            const signature = str(block?.signature);
            const thinkingBlock = { type: 'thinking', text, ...(signature ? { signature } : {}) };
            emit({ type: 'thinking_delta', text });
            emit({ type: 'thinking_end', text, ...(signature ? { signature } : {}), block: thinkingBlock });
        }
        else if (type === 'redacted_thinking') {
            const redacted = str(block?.data);
            if (redacted) {
                const thinkingBlock = { type: 'redacted_thinking', data: redacted };
                emit({ type: 'thinking_end', text: '', redacted, block: thinkingBlock });
            }
        }
        else if (type === 'tool_use') {
            emit({
                type: 'tool_call',
                id: str(block?.id) ?? 'tool_0',
                name: str(block?.name) ?? '',
                input: obj(block?.input) ?? {},
            });
        }
    }
    emit({ type: 'usage', ...usageFrom(root.usage, EMPTY_USAGE) });
    emit({ type: 'done', stopReason: mapStopReason(str(root.stop_reason)) });
}
function midConversationBetas(request) {
    let tools = false;
    let effort = false;
    for (const message of request.messages ?? []) {
        if (message.role !== 'system')
            continue;
        if ((message.toolChanges?.add?.length ?? 0) > 0 || (message.toolChanges?.remove?.length ?? 0) > 0)
            tools = true;
        if (message.outputConfig?.effort)
            effort = true;
    }
    // rawBody bypasses the adapter's message mapping, but the beta headers are
    // still required. Inspect the native Messages payload as well.
    const rawMessages = Array.isArray(request.rawBody?.messages) ? request.rawBody.messages : [];
    for (const raw of rawMessages) {
        const message = obj(raw);
        if (!message || message.role !== 'system')
            continue;
        const content = Array.isArray(message.content) ? message.content : [];
        for (const rawBlock of content) {
            const type = str(obj(rawBlock)?.type);
            if (type === 'tool_addition' || type === 'tool_removal')
                tools = true;
        }
        if (obj(message.output_config)?.effort)
            effort = true;
    }
    return [
        ...(tools ? ['mid-conversation-tool-changes-2026-07-01'] : []),
        ...(effort ? ['mid-conversation-output-config-2026-07-01'] : []),
    ];
}
function addBetas(headers, betas) {
    if (betas.length === 0)
        return;
    const key = Object.keys(headers).find((name) => name.toLowerCase() === 'anthropic-beta') ?? 'anthropic-beta';
    const existing = headers[key]?.split(',').map((value) => value.trim()).filter(Boolean) ?? [];
    headers[key] = [...new Set([...existing, ...betas])].join(',');
}
export const anthropicAdapter = {
    async run(ctx, emit) {
        const { effective, stream } = ctx;
        const apiKey = resolveApiKey(effective, ctx.env);
        const headers = buildHeaders(effective, apiKey, ctx.request.headers);
        addBetas(headers, midConversationBetas(ctx.request));
        const url = joinUrl(effective.baseUrl, effective.path, '/messages', effective.query);
        const body = ctx.request.rawBody
            ? { ...ctx.request.rawBody, ...(stream ? { stream: true } : {}) }
            : buildBody(ctx);
        const spec = transportSpec(effective, ctx, url, headers, body);
        if (!stream) {
            const { json, text } = await requestJson(spec);
            ctx.onRawEvent?.(text);
            const root = obj(json);
            const envelope = root ? errorEnvelope(root) : undefined;
            if (envelope) {
                throw new LLMError('TRANSPORT', envelope, {
                    provider: effective.providerId,
                    model: effective.id,
                });
            }
            await emitNonStream(ctx, emit, json);
            return;
        }
        const handle = await openStream(spec);
        const contentType = (handle.response.headers.get('content-type') ?? '').toLowerCase();
        if (!contentType.includes('text/event-stream')) {
            const { json, text } = await readNonSseJson(handle, spec);
            ctx.onRawEvent?.(text);
            await emitNonStream(ctx, emit, json);
            return;
        }
        const blocks = new Map();
        const state = { usage: { ...EMPTY_USAGE }, stopReason: undefined, sawStreamEnd: false };
        const onEvent = (event) => {
            ctx.onRawEvent?.(event.data);
            let data;
            try {
                data = JSON.parse(event.data);
            }
            catch {
                return true;
            }
            const type = str(obj(data)?.type) ?? event.event;
            if (type)
                parseBlock({ ...(obj(data) ?? {}), type }, emit, blocks, state, {
                    provider: effective.providerId,
                    model: effective.id,
                });
            return !state.sawStreamEnd;
        };
        await readSse(handle, { ...spec }, onEvent);
        emit({ type: 'usage', ...state.usage });
        const truncated = !state.sawStreamEnd;
        let stopReason = state.stopReason
            ? mapStopReason(state.stopReason)
            : state.sawStreamEnd ? 'end_turn' : 'error';
        if (truncated && stopReason === 'error' && effective.compat.terminalEvent === 'optional' && blocks.size > 0) {
            stopReason = 'end_turn';
        }
        emit({ type: 'done', stopReason, ...(truncated ? { truncated: true } : {}) });
    },
};
//# sourceMappingURL=anthropic.js.map