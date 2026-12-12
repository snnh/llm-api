import { LLMError } from "./errors.js";
import { EMPTY_USAGE, transportSpec, errorEnvelope, imageData, joinUrl, num, obj, parseBase64DataUrl, resolveVideoQuality, readNonSseJson, str, } from "./adapter.js";
import { buildHeaders, isPresent, maxTokensValue, mergeBody, mergeMessageFields, mergeToolFields, resolveApiKey } from "./params.js";
import { openStream, readSse, requestJson } from "./transport.js";
/**
 * Native Gemini `generateContent` / `streamGenerateContent` wire.
 *
 * The endpoint is model-scoped, so the path is built here instead of being a
 * static provider default. `path` may use `{model}` and `{method}` placeholders
 * for gateways that mount Gemini behind a different route.
 */
function requestUrl(effective, stream) {
    const method = stream ? 'streamGenerateContent' : 'generateContent';
    const upstream = effective.upstream.replace(/^models\//, '');
    const fallback = `/models/${encodeURIComponent(upstream)}:${method}`;
    const path = effective.path
        ? effective.path
            .replaceAll('{model}', encodeURIComponent(upstream))
            .replaceAll('{method}', method)
        : fallback;
    const query = { ...(effective.query ?? {}) };
    if (stream)
        query.alt = 'sse';
    return joinUrl(effective.baseUrl, path, fallback, query);
}
function videoPart(effective, part) {
    let media;
    if ('data' in part) {
        media = { inlineData: { mimeType: part.mediaType, data: part.data } };
    }
    else {
        const parsed = parseBase64DataUrl(part.url);
        media = parsed
            ? { inlineData: { mimeType: parsed.mediaType, data: parsed.data } }
            : { fileData: { fileUri: part.url, ...(part.mediaType ? { mimeType: part.mediaType } : {}) } };
    }
    const quality = resolveVideoQuality(effective, part.quality);
    return {
        ...media,
        ...(part.fps !== undefined ? { videoMetadata: { fps: part.fps } } : {}),
        ...(quality !== undefined ? { mediaResolution: { level: quality } } : {}),
    };
}
function audioPart(part) {
    if ('data' in part) {
        return { inlineData: { mimeType: part.mediaType, data: part.data } };
    }
    if ('url' in part) {
        const parsed = parseBase64DataUrl(part.url);
        if (parsed)
            return { inlineData: { mimeType: parsed.mediaType, data: parsed.data } };
        return { fileData: { fileUri: part.url, ...(part.mediaType ? { mimeType: part.mediaType } : {}) } };
    }
    throw new LLMError('UNSUPPORTED_FEATURE', 'Gemini 音频只支持 data 或 url，不支持 fileId');
}
function contentParts(effective, content) {
    if (content === undefined)
        return [];
    if (typeof content === 'string')
        return content.length > 0 ? [{ text: content }] : [];
    return content.map((part) => {
        if (part.type === 'text') {
            return { text: part.text, ...(part.signature ? { thoughtSignature: part.signature } : {}) };
        }
        if (part.type === 'image') {
            const image = imageData(part);
            return { inlineData: { mimeType: image.mediaType, data: image.data } };
        }
        if (part.type === 'audio')
            return audioPart(part);
        if (part.type !== 'video') {
            throw new LLMError('UNSUPPORTED_FEATURE', 'Gemini 不支持该内容块', {
                provider: effective.providerId,
                model: effective.id,
            });
        }
        return videoPart(effective, part);
    });
}
function systemTexts(effective, request) {
    const texts = [];
    if (request.system?.length)
        texts.push(request.system);
    for (const message of request.messages) {
        if (message.role !== 'system')
            continue;
        if (message.toolChanges || message.outputConfig) {
            throw new LLMError('UNSUPPORTED_FEATURE', '工具变更/逐消息 effort 只在 anthropic-messages 上可用', {
                provider: effective.providerId,
                model: effective.id,
            });
        }
        if (message.content === undefined)
            continue;
        if (typeof message.content === 'string') {
            if (message.content.length)
                texts.push(message.content);
            continue;
        }
        for (const part of message.content) {
            if (part.type !== 'text') {
                throw new LLMError('UNSUPPORTED_FEATURE', 'Gemini systemInstruction 只支持文本', {
                    provider: effective.providerId,
                    model: effective.id,
                });
            }
            if (part.text.length)
                texts.push(part.text);
        }
    }
    if (request.systemSuffix?.length)
        texts.push(request.systemSuffix);
    return texts;
}
function toolResponse(context, content, isError) {
    let value;
    if (typeof content === 'string') {
        const text = content;
        try {
            value = JSON.parse(text);
        }
        catch {
            value = text;
        }
    }
    else {
        if (content.some((part) => part.type !== 'text')) {
            throw new LLMError('UNSUPPORTED_FEATURE', 'Gemini functionResponse 暂不支持图片/视频结果', context);
        }
        const text = content
            .filter((part) => part.type === 'text')
            .map((part) => part.text)
            .join('\n');
        try {
            value = JSON.parse(text);
        }
        catch {
            value = text;
        }
    }
    if (isError) {
        return { error: typeof value === 'string' ? value : JSON.stringify(value) };
    }
    if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
        return value;
    }
    if (value === undefined || value === '')
        return {};
    return { result: value };
}
function convertMessages(effective, request, systemAsMessage, texts) {
    const contents = [];
    const toolNames = new Map();
    const toolProviderIds = new Map();
    const push = (role, parts) => {
        if (parts.length === 0)
            return;
        const last = contents.at(-1);
        if (last?.role === role)
            last.parts.push(...parts);
        else
            contents.push({ role, parts });
    };
    for (const message of request.messages) {
        if (message.role === 'user') {
            push('user', contentParts(effective, message.content));
        }
        else if (message.role === 'assistant') {
            const parts = contentParts(effective, message.content);
            for (const call of message.toolCalls ?? []) {
                toolNames.set(call.id, call.name);
                if (call.providerId)
                    toolProviderIds.set(call.id, call.providerId);
                parts.push({
                    functionCall: {
                        ...(call.providerId ? { id: call.providerId } : {}),
                        name: call.name,
                        args: call.input ?? {},
                    },
                    ...(call.signature ? { thoughtSignature: call.signature } : {}),
                });
            }
            push('model', parts);
        }
        else if (message.role === 'tool') {
            const name = message.name ?? toolNames.get(message.toolCallId);
            if (!name) {
                throw new LLMError('INVALID_REQUEST', `Gemini 工具结果缺少工具名：${message.toolCallId}`, {
                    provider: effective.providerId,
                    model: effective.id,
                });
            }
            const providerId = toolProviderIds.get(message.toolCallId);
            push('user', [
                {
                    functionResponse: {
                        ...(providerId ? { id: providerId } : {}),
                        name,
                        response: toolResponse({ provider: effective.providerId, model: effective.id }, message.content, message.isError === true),
                    },
                },
            ]);
        }
        // system messages are folded into systemInstruction (or the first user turn).
    }
    if (texts.length > 0 && systemAsMessage) {
        const parts = texts.map((text) => ({ text }));
        const firstUser = contents.find((content) => content.role === 'user');
        if (firstUser)
            firstUser.parts.unshift(...parts);
        else
            contents.unshift({ role: 'user', parts });
    }
    const fields = mergeMessageFields(effective.messageFields);
    if (Object.keys(fields).length > 0) {
        for (const content of contents)
            Object.assign(content, fields);
    }
    return contents;
}
function declarations(effective, request) {
    if (!request.tools?.length)
        return undefined;
    if (!effective.force && effective.capabilities.tools === false) {
        throw new LLMError('INVALID_REQUEST', `模型 ${effective.id} 未声明 tools 能力`, {
            provider: effective.providerId,
            model: effective.id,
        });
    }
    if (request.deferredTools?.length || request.tools.some((tool) => tool.deferLoading)) {
        throw new LLMError('UNSUPPORTED_FEATURE', 'Gemini generateContent 不支持延迟加载工具', {
            provider: effective.providerId,
            model: effective.id,
        });
    }
    return request.tools.map((tool) => mergeToolFields(effective.toolFields, {
        name: tool.name,
        description: tool.description ?? '',
        parameters: tool.parameters,
    }));
}
function thinkingConfig(effective, request) {
    const style = effective.capabilities.thinkingStyle;
    if (!style || style === 'enable_thinking')
        return undefined;
    if (request.thinking === 'disabled' && style === 'effort_only') {
        throw new LLMError('INVALID_REQUEST', 'thinkingStyle: effort_only 的模型没有 thinking: disabled 形态', {
            provider: effective.providerId,
            model: effective.id,
        });
    }
    const out = {};
    if (request.thinking === 'disabled') {
        out.thinkingBudget = 0;
        out.includeThoughts = false;
    }
    else {
        if (isPresent(request.effort) && (style === 'effort_only' || style === 'adaptive')) {
            out.thinkingLevel = request.effort;
        }
        else if (isPresent(request.thinkingBudgetTokens)) {
            out.thinkingBudget = request.thinkingBudgetTokens;
        }
        if (request.thinking)
            out.includeThoughts = true;
        else if (style === 'fixed' || style === 'adaptive')
            out.includeThoughts = true;
    }
    return Object.keys(out).length > 0 ? out : undefined;
}
function buildGenerationConfig(effective, request) {
    const staticConfig = obj(effective.extraBody.generationConfig);
    const config = { ...(staticConfig ?? {}) };
    const maxTokens = maxTokensValue(effective, request);
    if (maxTokens !== undefined && !effective.compat.omitMaxTokens)
        config[effective.compat.maxTokensField ?? effective.fieldMap.maxTokens ?? 'maxOutputTokens'] = maxTokens;
    const applyDefaults = effective.defaults.apply === true;
    const temperature = request.temperature ?? (applyDefaults ? effective.defaults.temperature : undefined);
    const topP = request.topP ?? (applyDefaults ? effective.defaults.topP : undefined);
    const topK = request.topK ?? (applyDefaults ? effective.defaults.topK : undefined);
    if (isPresent(temperature))
        config.temperature = temperature;
    if (isPresent(topP))
        config[effective.fieldMap.topP ?? 'topP'] = topP;
    if (isPresent(topK))
        config[effective.fieldMap.topK ?? 'topK'] = topK;
    if (isPresent(request.stop))
        config.stopSequences = request.stop;
    if (isPresent(request.seed))
        config.seed = request.seed;
    if (request.jsonMode === true)
        config.responseMimeType = 'application/json';
    const thinking = thinkingConfig(effective, request);
    if (thinking)
        config.thinkingConfig = thinking;
    const extraConfig = obj(request.extra?.generationConfig);
    if (extraConfig)
        Object.assign(config, extraConfig);
    return Object.keys(config).length > 0 ? config : undefined;
}
function rejectsStreamingFunctionArgs(effective, request) {
    const roots = request.rawBody
        ? [request.rawBody.toolConfig]
        : [
            effective.extraBody.toolConfig,
            request.extra?.toolConfig,
            request.toolConfig,
        ];
    return roots.some((root) => {
        const config = obj(root)?.functionCallingConfig;
        return obj(config)?.streamFunctionCallArguments === true;
    });
}
function buildBody(ctx) {
    const { effective, request } = ctx;
    const systemAsMessage = effective.compat.systemPrompt === 'message';
    const texts = systemTexts(effective, request);
    const contents = convertMessages(effective, request, systemAsMessage, texts);
    const systemInstruction = !systemAsMessage && texts.length > 0
        ? { parts: texts.map((text) => ({ text })) }
        : undefined;
    const core = { contents };
    if (systemInstruction)
        core.systemInstruction = systemInstruction;
    const toolDeclarations = declarations(effective, request);
    if (toolDeclarations)
        core.tools = [{ functionDeclarations: toolDeclarations }];
    const generationConfig = buildGenerationConfig(effective, request);
    const body = mergeBody(effective, request, core);
    // Gemini's own shape is owned by this adapter, not by generic extra/extraBody.
    body.contents = contents;
    if (systemInstruction)
        body.systemInstruction = systemInstruction;
    else
        delete body.systemInstruction;
    if (generationConfig)
        body.generationConfig = generationConfig;
    else
        delete body.generationConfig;
    return body;
}
function usageFrom(value, base) {
    const usage = obj(value);
    if (!usage)
        return base;
    const candidates = num(usage.candidatesTokenCount);
    const thoughts = num(usage.thoughtsTokenCount);
    return {
        inputTokens: num(usage.promptTokenCount) ?? base.inputTokens,
        outputTokens: candidates === undefined && thoughts === undefined ? base.outputTokens : (candidates ?? 0) + (thoughts ?? 0),
        cacheRead: num(usage.cachedContentTokenCount) ?? base.cacheRead,
        cacheWrite: 0,
    };
}
function mapFinishReason(reason, hasToolCalls, sawOutput) {
    switch (reason) {
        case 'STOP':
            return hasToolCalls ? 'tool_use' : 'end_turn';
        case 'MAX_TOKENS':
        case 'CONTINUATION':
            return 'max_tokens';
        case 'SAFETY':
        case 'RECITATION':
        case 'LANGUAGE':
        case 'BLOCKLIST':
        case 'PROHIBITED_CONTENT':
        case 'SPII':
        case 'IMAGE_SAFETY':
        case 'IMAGE_PROHIBITED_CONTENT':
        case 'IMAGE_RECITATION':
        case 'PUP_LIMITED_DISABLED':
            return 'refusal';
        case 'MALFORMED_FUNCTION_CALL':
        case 'UNEXPECTED_TOOL_CALL':
        case 'TOO_MANY_TOOL_CALLS':
        case 'MISSING_THOUGHT_SIGNATURE':
        case 'MALFORMED_RESPONSE':
        case 'OTHER':
            return 'error';
        default:
            if (hasToolCalls)
                return 'tool_use';
            if (sawOutput)
                return 'end_turn';
            return 'error';
    }
}
function emptyState() {
    return {
        text: '',
        thinking: '',
        toolCalls: 0,
        usage: { ...EMPTY_USAGE },
        sawUsage: false,
        sawOutput: false,
    };
}
function functionInput(value, context) {
    if (typeof value === 'string') {
        try {
            return obj(JSON.parse(value)) ?? {};
        }
        catch {
            throw new LLMError('INVALID_TOOL_ARGUMENTS', 'Gemini functionCall.args 不是合法 JSON', { ...context, reason: 'tool-arguments-invalid' });
        }
    }
    return obj(value) ?? {};
}
function processCandidate(candidate, emit, state, context) {
    const content = obj(candidate.content);
    const parts = Array.isArray(content?.parts) ? content.parts : [];
    for (const raw of parts) {
        const part = obj(raw);
        if (!part)
            continue;
        const text = str(part.text);
        const signature = str(part.thoughtSignature);
        if (text !== undefined) {
            if (part.thought === true) {
                if (signature) {
                    state.thinkingSignature = signature;
                    state.sawOutput = true;
                }
                if (text.length > 0) {
                    state.sawOutput = true;
                    state.thinking += text;
                    emit({ type: 'thinking_delta', text });
                }
            }
            else {
                if (signature) {
                    state.textSignature = signature;
                    state.sawOutput = true;
                }
                if (text.length > 0) {
                    state.sawOutput = true;
                    state.text += text;
                    emit({ type: 'text_delta', text });
                }
            }
        }
        const call = obj(part.functionCall);
        if (call) {
            const name = str(call.name);
            if (!name)
                continue;
            const input = functionInput(call.args, context);
            const providerId = str(call.id);
            state.sawOutput = true;
            state.toolCalls += 1;
            emit({
                type: 'tool_call',
                id: providerId ?? `call_${state.toolCalls}`,
                name,
                input,
                ...(signature ? { signature } : {}),
                ...(providerId ? { providerId } : {}),
            });
        }
    }
    if (str(candidate.finishReason))
        state.finishReason = str(candidate.finishReason);
    if (Array.isArray(candidate.safetyRatings) && candidate.safetyRatings.some((rating) => obj(rating)?.blocked === true)) {
        state.blocked = 'SAFETY';
    }
}
function processRoot(root, emit, state, context) {
    const envelope = errorEnvelope(root);
    if (envelope)
        throw new LLMError('TRANSPORT', envelope, context);
    const candidate = obj(Array.isArray(root.candidates) ? root.candidates[0] : undefined);
    if (candidate)
        processCandidate(candidate, emit, state, context);
    const feedback = obj(root.promptFeedback);
    const block = str(feedback?.blockReason);
    if (block)
        state.blocked = block;
    if (obj(root.usageMetadata))
        state.sawUsage = true;
    state.usage = usageFrom(root.usageMetadata, state.usage);
}
function finalize(emit, state, options = {}) {
    if (state.thinking || state.thinkingSignature) {
        emit({
            type: 'thinking_end',
            text: state.thinking,
            ...(state.thinkingSignature ? { signature: state.thinkingSignature } : {}),
        });
    }
    if (state.text || state.textSignature) {
        emit({
            type: 'text_end',
            text: state.text,
            ...(state.textSignature ? { signature: state.textSignature } : {}),
        });
    }
    emit({ type: 'usage', ...state.usage });
    const truncated = options.stream === true && state.finishReason === undefined;
    let stopReason = state.blocked
        ? 'refusal'
        : truncated && options.terminalEvent !== 'optional'
            ? 'error'
            : mapFinishReason(state.finishReason, state.toolCalls > 0, state.sawOutput);
    if (truncated && stopReason === 'error' && options.terminalEvent === 'optional' && state.sawOutput) {
        stopReason = state.toolCalls > 0 ? 'tool_use' : 'end_turn';
    }
    emit({ type: 'done', stopReason, ...(truncated ? { truncated: true } : {}) });
}
function emitJson(ctx, emit, json) {
    const values = Array.isArray(json) ? json : [json];
    const state = emptyState();
    for (const value of values) {
        const root = obj(value);
        if (!root) {
            throw new LLMError('TRANSPORT', 'Gemini 响应不是对象', {
                provider: ctx.effective.providerId,
                model: ctx.effective.id,
            });
        }
        processRoot(root, emit, state, { provider: ctx.effective.providerId, model: ctx.effective.id });
    }
    if (!state.sawOutput && !state.textSignature && !state.thinkingSignature && !state.blocked && !state.finishReason) {
        throw new LLMError('EMPTY_RESPONSE', 'Gemini 响应没有候选内容', {
            provider: ctx.effective.providerId,
            model: ctx.effective.id,
        });
    }
    finalize(emit, state);
}
export const geminiAdapter = {
    async run(ctx, emit) {
        const { effective, request, stream } = ctx;
        if (rejectsStreamingFunctionArgs(effective, request)) {
            throw new LLMError('UNSUPPORTED_FEATURE', 'Gemini streamFunctionCallArguments（partialArgs）尚未支持', {
                provider: effective.providerId,
                model: effective.id,
            });
        }
        const apiKey = resolveApiKey(effective, ctx.env);
        const headers = buildHeaders(effective, apiKey, request.headers);
        const url = requestUrl(effective, stream);
        const body = request.rawBody ?? buildBody(ctx);
        const spec = transportSpec(effective, ctx, url, headers, body);
        if (!stream) {
            const { json, text } = await requestJson(spec);
            ctx.onRawEvent?.(text);
            emitJson(ctx, emit, json);
            return;
        }
        const handle = await openStream(spec);
        const contentType = (handle.response.headers.get('content-type') ?? '').toLowerCase();
        if (!contentType.includes('text/event-stream')) {
            const { json, text } = await readNonSseJson(handle, spec);
            ctx.onRawEvent?.(text);
            emitJson(ctx, emit, json);
            return;
        }
        const state = emptyState();
        // Gemini normally puts finishReason and usageMetadata in the same frame,
        // but some proxies split them. Keep reading one extra data frame (or until
        // a short grace timer fires) so a usage-only frame is not lost.
        let finishTimer;
        const armFinishTimer = () => {
            if (finishTimer)
                return;
            finishTimer = setTimeout(() => {
                finishTimer = undefined;
                handle.close();
            }, 1_000);
            finishTimer.unref?.();
        };
        const clearFinishTimer = () => {
            if (finishTimer)
                clearTimeout(finishTimer);
            finishTimer = undefined;
        };
        const onEvent = (event) => {
            ctx.onRawEvent?.(event.data);
            if (event.data === '[DONE]')
                return false;
            let data;
            try {
                data = JSON.parse(event.data);
            }
            catch {
                return true;
            }
            const wasFinishing = state.finishReason !== undefined;
            const root = obj(data);
            if (root)
                processRoot(root, emit, state, { provider: effective.providerId, model: effective.id });
            if (!state.finishReason)
                return true;
            if (state.sawUsage || wasFinishing) {
                clearFinishTimer();
                return false;
            }
            armFinishTimer();
            return true;
        };
        try {
            await readSse(handle, { ...spec }, onEvent);
        }
        finally {
            clearFinishTimer();
        }
        finalize(emit, state, { stream: true, terminalEvent: effective.compat.terminalEvent });
    },
};
//# sourceMappingURL=gemini.js.map