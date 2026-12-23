import { LLMError } from "./errors.js";
import { EMPTY_USAGE, transportSpec, joinUrl, mapStopReason, num, obj, str, errorEnvelope, audioFormat, imageData, videoDetailOptions, videoUrl, readNonSseJson, systemText, } from "./adapter.js";
import { applyThinking, buildHeaders, maxTokensField, maxTokensValue, mergeBody, mergeMessageFields, mergeToolFields, resolveApiKey, samplingBody, serviceTierValue } from "./params.js";
import { openStream, readSse, requestJson } from "./transport.js";
const TOOL_IMAGE_PLACEHOLDER = '[Image from tool result]';
const TOOL_ERROR_PREFIX = '[tool error] ';
function imageUrlPart(part) {
    const image = imageData(part);
    return { type: 'image_url', image_url: { url: `data:${image.mediaType};base64,${image.data}` } };
}
function convertContent(effective, content) {
    if (typeof content === 'string')
        return content;
    return content.map((part) => {
        if (part.type === 'text')
            return { type: 'text', text: part.text };
        if (part.type === 'image')
            return imageUrlPart(part);
        if (part.type === 'audio') {
            if (!('data' in part)) {
                throw new LLMError('UNSUPPORTED_FEATURE', 'Chat Completions 音频只支持内联 data + mediaType', {
                    provider: effective.providerId,
                    model: effective.id,
                });
            }
            const format = audioFormat(part.mediaType);
            if (!format) {
                throw new LLMError('UNSUPPORTED_FEATURE', 'Chat Completions 音频只支持 audio/wav 或 audio/mpeg（mp3）', {
                    provider: effective.providerId,
                    model: effective.id,
                });
            }
            return { type: 'input_audio', input_audio: { data: part.data, format } };
        }
        if (part.type !== 'video') {
            throw new LLMError('UNSUPPORTED_FEATURE', 'Chat Completions 不支持该内容块', {
                provider: effective.providerId,
                model: effective.id,
            });
        }
        return { type: 'video_url', video_url: { url: videoUrl(part), ...videoDetailOptions(effective, part) } };
    });
}
function convertMessages(effective, request) {
    const out = [];
    const system = systemText(request);
    if (system && effective.compat.systemPrompt !== 'field') {
        out.push({ role: 'system', content: system });
    }
    const extractToolImages = effective.compat.toolImages === 'extract';
    const inlineToolError = (message) => message.isError === true && effective.compat.toolErrorField !== true;
    const withToolErrorField = (message) => message.isError === true && effective.compat.toolErrorField === true;
    let pendingToolImages = [];
    const flushToolImages = () => {
        if (pendingToolImages.length === 0)
            return;
        const images = pendingToolImages;
        pendingToolImages = [];
        out.push(mergeMessageFields(effective.messageFields, {
            role: 'user',
            content: [
                { type: 'text', text: TOOL_IMAGE_PLACEHOLDER },
                ...images.map(imageUrlPart),
            ],
        }));
    };
    for (const message of request.messages) {
        if (message.role !== 'tool' && pendingToolImages.length > 0)
            flushToolImages();
        if (message.role === 'user') {
            out.push(mergeMessageFields(effective.messageFields, { role: 'user', content: convertContent(effective, message.content) }));
        }
        else if (message.role === 'assistant') {
            const entry = mergeMessageFields(effective.messageFields, { role: 'assistant' });
            if (message.content !== undefined)
                entry.content = convertContent(effective, message.content);
            if (message.reasoning?.text && effective.capabilities.reasoningContent) {
                entry[effective.fieldMap.reasoningContent ?? 'reasoning_content'] = message.reasoning.text;
            }
            if (message.toolCalls?.length) {
                entry.tool_calls = message.toolCalls.map((call) => ({
                    id: call.id,
                    type: 'function',
                    function: { name: call.name, arguments: JSON.stringify(call.input ?? {}) },
                }));
            }
            out.push(entry);
        }
        else if (message.role === 'system') {
            if (message.toolChanges || message.outputConfig) {
                throw new LLMError('UNSUPPORTED_FEATURE', '工具变更/逐消息 effort 只在 anthropic-messages 上可用', {
                    provider: effective.providerId,
                    model: effective.id,
                });
            }
            out.push(mergeMessageFields(effective.messageFields, { role: 'system', content: convertContent(effective, message.content ?? '') }));
        }
        else {
            if (extractToolImages && Array.isArray(message.content) &&
                message.content.some((part) => part.type === 'image')) {
                const texts = [];
                for (const part of message.content) {
                    if (part.type === 'image')
                        pendingToolImages.push(part);
                    else if (part.type === 'text')
                        texts.push(part.text);
                }
                const text = texts.join('\n');
                const content = inlineToolError(message)
                    ? (text.length > 0 ? `${TOOL_ERROR_PREFIX}${text}` : '[tool error]')
                    : (text.length > 0 ? text : TOOL_IMAGE_PLACEHOLDER);
                out.push(mergeMessageFields(effective.messageFields, {
                    role: 'tool',
                    tool_call_id: message.toolCallId,
                    content,
                    ...(withToolErrorField(message) ? { is_error: true } : {}),
                }));
                continue;
            }
            let content = typeof message.content === 'string'
                ? message.content
                : convertContent(effective, message.content);
            if (inlineToolError(message)) {
                if (typeof content === 'string') {
                    content = content.length > 0 ? `${TOOL_ERROR_PREFIX}${content}` : '[tool error]';
                }
                else if (Array.isArray(content)) {
                    content = [{ type: 'text', text: '[tool error]' }, ...content];
                }
            }
            out.push(mergeMessageFields(effective.messageFields, {
                role: 'tool',
                tool_call_id: message.toolCallId,
                content,
                ...(withToolErrorField(message) ? { is_error: true } : {}),
            }));
        }
    }
    flushToolImages();
    return out;
}
function convertTools(effective, request) {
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
    return request.tools.map((tool) => mergeToolFields(effective.toolFields, {
        type: 'function',
        function: {
            name: tool.name,
            ...(tool.description ? { description: tool.description } : {}),
            parameters: tool.parameters,
        },
        ...(deferred.has(tool.name) || tool.deferLoading ? { defer_loading: true } : {}),
    }));
}
function buildBody(ctx) {
    const { effective, request, stream } = ctx;
    const core = {
        model: effective.upstream,
        messages: convertMessages(effective, request),
    };
    const system = systemText(request);
    if (system && effective.compat.systemPrompt === 'field')
        core.system = system;
    if (stream)
        core.stream = true;
    const maxTokens = maxTokensValue(effective, request);
    if (maxTokens !== undefined && !effective.compat.omitMaxTokens)
        core[maxTokensField(effective)] = maxTokens;
    Object.assign(core, samplingBody(effective, request));
    const tools = convertTools(effective, request);
    if (tools) {
        core.tools = tools;
        if (effective.capabilities.parallelToolCalls === false)
            core.parallel_tool_calls = false;
    }
    Object.assign(core, applyThinking(effective, request, 'openai-chat-completions').openai ?? {});
    const tier = serviceTierValue(effective, request);
    if (tier)
        core.service_tier = tier;
    if (request.promptCacheOptions) {
        const options = {};
        if (request.promptCacheOptions.mode)
            options.mode = request.promptCacheOptions.mode;
        if (request.promptCacheOptions.ttl)
            options.ttl = request.promptCacheOptions.ttl;
        if (Object.keys(options).length > 0)
            core.prompt_cache_options = options;
    }
    if (stream && effective.includeUsage)
        core.stream_options = { include_usage: true };
    return mergeBody(effective, request, core);
}
function usageFrom(value) {
    const usage = obj(value);
    if (!usage)
        return undefined;
    const details = obj(usage.prompt_tokens_details);
    return {
        inputTokens: num(usage.prompt_tokens) ?? 0,
        outputTokens: num(usage.completion_tokens) ?? 0,
        cacheRead: num(details?.cached_tokens) ?? num(usage.cached_tokens) ?? 0,
        cacheWrite: num(details?.cache_write_tokens) ?? 0,
    };
}
function parseChunk(effective, data, emit, pending, state) {
    if (data === '[DONE]') {
        state.sawStreamEnd = true;
        return false;
    }
    let parsed;
    try {
        parsed = JSON.parse(data);
    }
    catch {
        return true;
    }
    const json = obj(parsed);
    if (!json)
        return true;
    const envelope = errorEnvelope(json);
    if (envelope) {
        throw new LLMError('TRANSPORT', envelope, { provider: effective.providerId, model: effective.id });
    }
    const usage = usageFrom(json.usage);
    if (usage)
        state.usage = usage;
    const serviceTier = str(json.service_tier);
    if (serviceTier)
        state.serviceTier = serviceTier;
    const choices = json.choices;
    if (!Array.isArray(choices) || choices.length === 0)
        return true;
    const choice = obj(choices[0]);
    if (!choice)
        return true;
    const delta = obj(choice.delta) ?? {};
    const content = delta.content;
    if (typeof content === 'string' && content.length > 0) {
        state.sawOutput = true;
        state.text += content;
        emit({ type: 'text_delta', text: content });
    }
    const reasoning = str(delta.reasoning_content) ?? str(delta.reasoning);
    if (reasoning) {
        state.sawOutput = true;
        state.thinking += reasoning;
        emit({ type: 'thinking_delta', text: reasoning });
    }
    const refusal = str(delta.refusal);
    if (refusal) {
        state.sawOutput = true;
        state.sawRefusal = true;
        state.text += refusal;
        emit({ type: 'text_delta', text: refusal });
    }
    const calls = delta.tool_calls;
    if (Array.isArray(calls)) {
        for (const raw of calls) {
            const call = obj(raw);
            if (!call)
                continue;
            const index = num(call.index) ?? 0;
            const fn = obj(call.function) ?? {};
            const current = pending.get(index) ?? { id: str(call.id) ?? `call_${index}`, name: '', args: '' };
            if (str(call.id))
                current.id = str(call.id);
            if (str(fn.name))
                current.name = str(fn.name);
            const argsDelta = str(fn.arguments) ?? '';
            current.args += argsDelta;
            pending.set(index, current);
            state.sawOutput = true;
            emit({
                type: 'tool_call_delta',
                id: current.id,
                ...(current.name ? { name: current.name } : {}),
                argumentsDelta: argsDelta,
            });
        }
    }
    const finish = str(choice.finish_reason);
    if (finish)
        state.finishReason = finish;
    return true;
}
/** finish_reason 缺失/未知：有 [DONE] 且已有产出按正常收尾，否则判 error 交给重试层。 */
function mapChatStopReason(reason, sawStreamEnd, sawOutput, hasToolCalls, sawRefusal) {
    if (reason === 'tool_calls' || reason === 'function_call')
        return 'tool_use';
    if (reason === 'length')
        return 'max_tokens';
    if (reason === 'content_filter' || reason === 'refusal' || sawRefusal)
        return 'refusal';
    if (reason === 'stop')
        return 'end_turn';
    if (sawStreamEnd && sawOutput)
        return hasToolCalls ? 'tool_use' : 'end_turn';
    return 'error';
}
function flushTools(effective, emit, pending) {
    for (const [index, call] of [...pending.entries()].sort((a, b) => a[0] - b[0])) {
        let input = {};
        if (call.args.trim().length > 0) {
            try {
                input = obj(JSON.parse(call.args)) ?? {};
            }
            catch {
                throw new LLMError('INVALID_TOOL_ARGUMENTS', `工具 ${call.name || index} 的参数不是合法 JSON`, {
                    provider: effective.providerId,
                    model: effective.id,
                    reason: 'tool-arguments-truncated',
                });
            }
        }
        emit({ type: 'tool_call', id: call.id, name: call.name, input });
    }
    pending.clear();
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
    const choice = obj(Array.isArray(root.choices) ? root.choices[0] : undefined);
    if (!choice)
        throw new LLMError('EMPTY_RESPONSE', '响应没有 choices', { provider: ctx.effective.providerId, model: ctx.effective.id });
    const message = obj(choice.message) ?? {};
    const text = str(message.content);
    if (text) {
        emit({ type: 'text_delta', text });
        emit({ type: 'text_end', text });
    }
    const refusal = str(message.refusal);
    if (refusal) {
        emit({ type: 'text_delta', text: refusal });
        emit({ type: 'text_end', text: refusal });
    }
    const reasoning = str(message.reasoning_content) ?? str(message.reasoning);
    if (reasoning) {
        emit({ type: 'thinking_delta', text: reasoning });
        emit({ type: 'thinking_end', text: reasoning });
    }
    const calls = message.tool_calls;
    if (Array.isArray(calls)) {
        calls.forEach((raw, index) => {
            const call = obj(raw);
            const fn = obj(call?.function) ?? {};
            const name = str(fn.name) ?? '';
            let input = {};
            const args = str(fn.arguments);
            if (args && args.trim()) {
                try {
                    input = obj(JSON.parse(args)) ?? {};
                }
                catch {
                    throw new LLMError('INVALID_TOOL_ARGUMENTS', `工具 ${name} 的参数不是合法 JSON`, { provider: ctx.effective.providerId, model: ctx.effective.id, reason: 'tool-arguments-invalid' });
                }
            }
            emit({ type: 'tool_call', id: str(call?.id) ?? `call_${index}`, name, input });
        });
    }
    const usage = usageFrom(root.usage) ?? EMPTY_USAGE;
    emit({ type: 'usage', ...usage });
    const finish = str(choice.finish_reason);
    const serviceTier = str(root.service_tier);
    emit({
        type: 'done',
        stopReason: str(message.refusal) || finish === 'refusal' || finish === 'content_filter' ? 'refusal' : mapStopReason(finish),
        ...(serviceTier ? { serviceTier } : {}),
    });
}
export const openaiChatAdapter = {
    async run(ctx, emit) {
        const { effective, request, stream } = ctx;
        const apiKey = resolveApiKey(effective, ctx.env);
        const headers = buildHeaders(effective, apiKey, request.headers);
        const url = joinUrl(effective.baseUrl, effective.path, '/chat/completions', effective.query);
        const body = request.rawBody
            ? { ...request.rawBody, ...(stream ? { stream: true } : {}) }
            : buildBody(ctx);
        const spec = transportSpec(effective, ctx, url, headers, body);
        if (!stream) {
            const { json, text } = await requestJson(spec);
            ctx.onRawEvent?.(text);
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
        const pending = new Map();
        const state = {
            sawStreamEnd: false,
            sawOutput: false,
            sawRefusal: false,
            text: '',
            thinking: '',
        };
        const onEvent = (event) => {
            ctx.onRawEvent?.(event.data);
            return parseChunk(effective, event.data, emit, pending, state);
        };
        await readSse(handle, { ...spec }, onEvent);
        const hadToolCalls = pending.size > 0;
        flushTools(effective, emit, pending);
        if (state.thinking)
            emit({ type: 'thinking_end', text: state.thinking });
        if (state.text)
            emit({ type: 'text_end', text: state.text });
        const usage = state.usage ?? EMPTY_USAGE;
        emit({ type: 'usage', ...usage });
        const truncated = !state.sawStreamEnd;
        let stopReason = mapChatStopReason(state.finishReason, state.sawStreamEnd, state.sawOutput, hadToolCalls, state.sawRefusal);
        if (truncated && stopReason === 'error' && effective.compat.terminalEvent === 'optional' && state.sawOutput) {
            stopReason = hadToolCalls ? 'tool_use' : 'end_turn';
        }
        emit({
            type: 'done',
            stopReason,
            ...(truncated ? { truncated: true } : {}),
            ...(state.serviceTier ? { serviceTier: state.serviceTier } : {}),
        });
    },
};
//# sourceMappingURL=openai-chat.js.map