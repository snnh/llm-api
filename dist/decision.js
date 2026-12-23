import { LLMError } from "./errors.js";
import { num, obj, str } from "./adapter.js";
import { isUnsafeObjectKey } from "./params.js";
export function isDecisionInterface(interfaceType) {
    return interfaceType === 'systemone' || interfaceType === 'openai-decisions';
}
export function defaultDecisionPath(interfaceType) {
    return interfaceType === 'openai-decisions' ? '/decisions' : '/systemone';
}
/** Resolve the decision endpoint path, expanding the `{model}` template. */
export function decisionPath(effective) {
    const fallback = defaultDecisionPath(effective.interfaceType);
    const template = effective.path ?? fallback;
    if (effective.interfaceType !== 'systemone')
        return template;
    const model = effective.upstream.replace(/^models\//, '');
    return template.replaceAll('{model}', encodeURIComponent(model));
}
function invalid(message) {
    throw new LLMError('INVALID_REQUEST', message);
}
function isRecord(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}
function isInstructionValue(value) {
    return typeof value === 'string' || (value !== null && typeof value === 'object');
}
export function validateDecisionRequest(request) {
    if (!isRecord(request))
        invalid('decision 请求必须是对象');
    if (typeof request.model !== 'string' || request.model.trim().length === 0)
        invalid('model 必须是非空字符串');
    if (request.provider !== undefined && typeof request.provider !== 'string')
        invalid('provider 必须是字符串');
    if (request.signal !== undefined && !(request.signal instanceof AbortSignal))
        invalid('signal 必须是 AbortSignal');
    if (request.extra !== undefined && !isRecord(request.extra))
        invalid('extra 必须是对象');
    if (request.headers !== undefined) {
        if (!isRecord(request.headers))
            invalid('headers 必须是对象');
        for (const [key, value] of Object.entries(request.headers)) {
            if (typeof value !== 'string')
                invalid(`headers.${key} 必须是字符串`);
        }
    }
    if (request.state === undefined || request.state === null ||
        (typeof request.state !== 'string' && typeof request.state !== 'object')) {
        invalid('state 必须是字符串、对象或数组');
    }
    if (!isRecord(request.questions))
        invalid('questions 必须是非空对象');
    const entries = Object.entries(request.questions);
    if (entries.length === 0)
        invalid('questions 不能为空');
    for (const [id, value] of entries) {
        if (id.trim().length === 0)
            invalid('问题 id 不能为空');
        if (isUnsafeObjectKey(id))
            invalid(`问题 id 不能使用保留键 ${id}`);
        if (!isRecord(value))
            invalid(`问题 ${id} 必须是对象`);
        const type = value.type;
        if (type !== 'noul' && type !== 'choice' && type !== 'score' && type !== 'locate' && type !== 'box') {
            invalid(`问题 ${id} 的 type 必须是 noul / choice / score / locate / box`);
        }
        if (value.instructions !== undefined && value.instructions !== null && !isInstructionValue(value.instructions)) {
            invalid(`问题 ${id} 的 instructions 必须是字符串、对象或数组`);
        }
        if (type === 'choice') {
            if (!isRecord(value.criteria))
                invalid(`choice 问题 ${id} 需要非空 criteria 对象`);
            const options = Object.entries(value.criteria);
            if (options.length === 0)
                invalid(`choice 问题 ${id} 的 criteria 不能为空`);
            for (const [option] of options) {
                if (option.trim().length === 0)
                    invalid(`choice 问题 ${id} 的选项名不能为空`);
                if (isUnsafeObjectKey(option))
                    invalid(`choice 问题 ${id} 的选项名不能使用保留键 ${option}`);
            }
        }
        else if (type === 'score') {
            if (!Array.isArray(value.criteria) || value.criteria.length === 0) {
                invalid(`score 问题 ${id} 需要非空 criteria 数组`);
            }
        }
        else if (type === 'noul') {
            if (value.criteria !== undefined && value.criteria !== null && !isRecord(value.criteria)) {
                invalid(`noul 问题 ${id} 的 criteria 必须是对象`);
            }
        }
        else if (type === 'locate' || type === 'box') {
            if (typeof value.instructions !== 'string' || value.instructions.trim().length === 0) {
                invalid(`${type} 问题 ${id} 需要非空字符串 instructions`);
            }
        }
    }
    if (request.image !== undefined && !isRecord(request.image))
        invalid('image 必须是对象');
    if (request.images !== undefined && (!Array.isArray(request.images) || request.images.some((item) => !isRecord(item)))) {
        invalid('images 必须是对象数组');
    }
    if (request.assets !== undefined) {
        if (!isRecord(request.assets))
            invalid('assets 必须是对象');
        for (const [key, value] of Object.entries(request.assets)) {
            if (key.trim().length === 0)
                invalid('assets 的 key 不能为空');
            if (isUnsafeObjectKey(key))
                invalid(`assets 的 key 不能使用保留键 ${key}`);
            if (!isRecord(value))
                invalid(`assets.${key} 必须是对象`);
        }
    }
    const presentImages = [request.image, request.images, request.assets].filter((value) => value !== undefined).length;
    if (presentImages > 1)
        invalid('image / images / assets 最多只能出现一个');
    if (request.mode !== undefined && request.mode !== 'web_grounding')
        invalid('mode 只支持 web_grounding');
    if (request.maxStaleness !== undefined &&
        (typeof request.maxStaleness !== 'number' || !Number.isSafeInteger(request.maxStaleness) || request.maxStaleness < 0)) {
        invalid('maxStaleness 必须是非负整数');
    }
    if (request.promptCacheKey !== undefined &&
        (typeof request.promptCacheKey !== 'string' || request.promptCacheKey.length > 64)) {
        invalid('promptCacheKey 必须是不超过 64 字符的字符串');
    }
    if (request.promptCacheOptions !== undefined) {
        if (!isRecord(request.promptCacheOptions))
            invalid('promptCacheOptions 必须是对象');
        for (const key of Object.keys(request.promptCacheOptions)) {
            if (key !== 'mode' && key !== 'ttl')
                invalid(`promptCacheOptions 不支持字段 ${key}`);
        }
        const { mode, ttl } = request.promptCacheOptions;
        if (mode !== undefined && mode !== 'implicit' && mode !== 'explicit')
            invalid('promptCacheOptions.mode 只支持 implicit / explicit');
        if (ttl !== undefined && ttl !== '30m')
            invalid('promptCacheOptions.ttl 只支持 30m');
    }
    if (request.safetyIdentifier !== undefined &&
        (typeof request.safetyIdentifier !== 'string' || request.safetyIdentifier.length > 128)) {
        invalid('safetyIdentifier 必须是不超过 128 字符的字符串');
    }
}
function decisionError(code, message, effective) {
    throw new LLMError(code, message, { provider: effective.providerId, model: effective.id });
}
function checkWireOptions(effective, request) {
    if (effective.interfaceType === 'systemone') {
        if (request.promptCacheKey !== undefined || request.promptCacheOptions !== undefined || request.safetyIdentifier !== undefined) {
            decisionError('UNSUPPORTED_FEATURE', 'System One 不支持 promptCacheOptions / promptCacheKey / safetyIdentifier', effective);
        }
        return;
    }
    if (request.mode !== undefined || request.maxStaleness !== undefined) {
        decisionError('UNSUPPORTED_FEATURE', 'OpenAI Decisions 不支持 mode / maxStaleness', effective);
    }
    if (request.image !== undefined || request.images !== undefined || request.assets !== undefined) {
        decisionError('UNSUPPORTED_FEATURE', 'OpenAI Decisions 不支持 image / images / assets；请把图片放入 OpenAI input 消息', effective);
    }
}
function systemOneQuestion(question) {
    const out = { type: question.type };
    if (question.instructions !== undefined && question.instructions !== null)
        out.instructions = question.instructions;
    if (question.type === 'choice') {
        const criteria = question.criteria;
        const safe = {};
        for (const [key, value] of Object.entries(criteria)) {
            if (!isUnsafeObjectKey(key))
                safe[key] = value;
        }
        out.criteria = safe;
    }
    else if (question.type === 'score') {
        out.criteria = question.criteria;
    }
    else if (question.type === 'noul') {
        if (question.criteria !== undefined && question.criteria !== null) {
            const criteria = question.criteria;
            const safe = {};
            for (const [key, value] of Object.entries(criteria)) {
                if (!isUnsafeObjectKey(key))
                    safe[key] = value;
            }
            if (Object.keys(safe).length > 0)
                out.criteria = safe;
        }
    }
    else if (question.type === 'locate' || question.type === 'box') {
        if (question.criteria !== undefined && question.criteria !== null)
            out.criteria = question.criteria;
    }
    return out;
}
function openAiInstructions(value, id) {
    if (typeof value === 'string')
        return value;
    if (Array.isArray(value) && value.length > 0 &&
        value.every((part) => isRecord(part) && typeof part.type === 'string' && part.type.startsWith('input_'))) {
        return value;
    }
    if (value === undefined || value === null)
        invalid(`OpenAI Decisions 问题 ${id} 需要 instructions`);
    return JSON.stringify(value);
}
function openAiQuestion(question, id, effective) {
    if (question.type === 'locate' || question.type === 'box') {
        decisionError('UNSUPPORTED_FEATURE', `OpenAI Decisions 不支持 ${question.type} 问题`, effective);
    }
    const out = {
        type: question.type === 'noul' ? 'predicate' : question.type,
        name: id,
        instructions: openAiInstructions(question.instructions, id),
    };
    if (question.type === 'noul') {
        const criteria = question.criteria;
        if (isRecord(criteria) && Object.keys(criteria).length > 0) {
            decisionError('UNSUPPORTED_FEATURE', `OpenAI Decisions 的 predicate 不支持 criteria（问题 ${id}），请改写 instructions`, effective);
        }
    }
    else if (question.type === 'choice') {
        const choices = Object.entries(question.criteria).map(([value, description]) => {
            if (typeof description === 'string')
                return { value, description };
            if (description === null || description === undefined)
                return { value };
            return { value, description: JSON.stringify(description) };
        });
        if (choices.length < 2)
            invalid(`OpenAI Decisions 的 choice 问题 ${id} 至少需要 2 个选项`);
        out.choices = choices;
    }
    else if (question.type === 'score') {
        const levels = question.criteria.map((level) => {
            if (typeof level === 'string')
                return { label: level };
            if (isRecord(level) && typeof level.label === 'string') {
                return {
                    label: level.label,
                    ...(typeof level.description === 'string' ? { description: level.description } : {}),
                };
            }
            return { label: JSON.stringify(level) };
        });
        if (levels.length < 2)
            invalid(`OpenAI Decisions 的 score 问题 ${id} 至少需要 2 个等级`);
        out.levels = levels;
    }
    return out;
}
function openAiInput(state) {
    if (typeof state === 'string')
        return state;
    if (Array.isArray(state) && state.length > 0 && state.every((item) => isRecord(item) && typeof item.role === 'string')) {
        return state;
    }
    if (isRecord(state)) {
        return [{ role: 'user', content: [{ type: 'input_json', data: state }] }];
    }
    if (Array.isArray(state) && state.every((item) => isRecord(item))) {
        return [{ role: 'user', content: [{ type: 'input_json', data: state }] }];
    }
    return [{ role: 'user', content: [{ type: 'input_text', text: JSON.stringify(state) }] }];
}
const DECISION_CORE_KEYS = new Set([
    'model', 'state', 'input', 'questions', 'mode', 'max_staleness',
    'image', 'images', 'assets',
    'prompt_cache_key', 'prompt_cache_options', 'safety_identifier', 'stream',
]);
export function buildDecisionBody(effective, request) {
    checkWireOptions(effective, request);
    const body = { model: effective.upstream };
    if (effective.interfaceType === 'systemone') {
        body.state = request.state;
        const questions = {};
        for (const [id, question] of Object.entries(request.questions)) {
            questions[id] = systemOneQuestion(question);
        }
        body.questions = questions;
        if (request.image !== undefined)
            body.image = request.image;
        if (request.images !== undefined)
            body.images = request.images;
        if (request.assets !== undefined)
            body.assets = request.assets;
        if (request.mode !== undefined)
            body.mode = request.mode;
        if (request.maxStaleness !== undefined)
            body.max_staleness = request.maxStaleness;
    }
    else {
        body.input = openAiInput(request.state);
        body.questions = Object.entries(request.questions).map(([id, question]) => openAiQuestion(question, id, effective));
        if (request.promptCacheKey !== undefined)
            body.prompt_cache_key = request.promptCacheKey;
        if (request.promptCacheOptions !== undefined) {
            const options = {};
            if (request.promptCacheOptions.mode !== undefined)
                options.mode = request.promptCacheOptions.mode;
            if (request.promptCacheOptions.ttl !== undefined)
                options.ttl = request.promptCacheOptions.ttl;
            if (Object.keys(options).length > 0)
                body.prompt_cache_options = options;
        }
        if (request.safetyIdentifier !== undefined)
            body.safety_identifier = request.safetyIdentifier;
    }
    for (const [key, value] of Object.entries(request.extra ?? {})) {
        if (DECISION_CORE_KEYS.has(key) || isUnsafeObjectKey(key))
            continue;
        if (value === undefined || value === null)
            continue;
        body[key] = value;
    }
    return body;
}
function usageFrom(json) {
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
function probabilitiesObject(value, effective) {
    const out = {};
    const record = obj(value);
    if (!record)
        return out;
    for (const [key, raw] of Object.entries(record)) {
        const probability = num(raw);
        if (probability === undefined)
            decisionError('TRANSPORT', `决策响应 probabilities.${key} 不是数字`, effective);
        if (isUnsafeObjectKey(key))
            continue;
        out[key] = probability;
    }
    return out;
}
function normalizeSystemOneAnswer(value, id, effective) {
    const entry = obj(value);
    if (!entry)
        decisionError('TRANSPORT', `决策响应 answers.${id} 必须是对象`, effective);
    const type = str(entry.type);
    if (type === 'noul') {
        const probability = num(entry.noul) ?? num(entry.probability);
        if (probability === undefined)
            decisionError('TRANSPORT', `决策响应 ${id} 缺少 noul 概率`, effective);
        return { type: 'noul', probability };
    }
    if (type === 'choice') {
        const choice = entry.choice;
        if (typeof choice !== 'string' && typeof choice !== 'boolean') {
            decisionError('TRANSPORT', `决策响应 ${id} 缺少 choice`, effective);
        }
        return {
            type: 'choice',
            choice,
            ...(num(entry.confidence) !== undefined ? { confidence: num(entry.confidence) } : {}),
            probabilities: probabilitiesObject(entry.probabilities, effective),
        };
    }
    if (type === 'score') {
        const score = num(entry.score);
        if (score === undefined)
            decisionError('TRANSPORT', `决策响应 ${id} 缺少 score`, effective);
        const legend = {};
        const rawLegend = obj(entry.legend);
        if (rawLegend) {
            for (const [key, raw] of Object.entries(rawLegend)) {
                if (isUnsafeObjectKey(key))
                    continue;
                if (typeof raw === 'string')
                    legend[key] = raw;
                else if (raw !== undefined && raw !== null)
                    legend[key] = JSON.stringify(raw);
            }
        }
        return {
            type: 'score',
            score,
            ...(num(entry.confidence) !== undefined ? { confidence: num(entry.confidence) } : {}),
            probabilities: probabilitiesObject(entry.probabilities, effective),
            ...(Object.keys(legend).length > 0 ? { legend } : {}),
        };
    }
    if (type === 'box') {
        const box = obj(entry.box);
        const top = num(box?.top);
        const bottom = num(box?.bottom);
        const left = num(box?.left);
        const right = num(box?.right);
        if (top === undefined || bottom === undefined || left === undefined || right === undefined) {
            decisionError('TRANSPORT', `决策响应 ${id} 的 box 不完整`, effective);
        }
        const confidence = num(entry.confidence);
        return {
            type: 'box',
            box: { top, bottom, left, right },
            ...(confidence !== undefined ? { confidence } : {}),
        };
    }
    if (type === 'locate') {
        if (!Array.isArray(entry.spans))
            decisionError('TRANSPORT', `决策响应 ${id} 缺少 spans`, effective);
        const spans = entry.spans.map((raw) => {
            const item = obj(raw);
            const text = str(item?.text);
            const start = num(item?.start);
            const end = num(item?.end);
            const score = num(item?.score);
            if (text === undefined || start === undefined || end === undefined || score === undefined) {
                decisionError('TRANSPORT', `决策响应 ${id} 的 span 不完整`, effective);
            }
            const searchResult = num(item?.search_result);
            return {
                text,
                start,
                end,
                score,
                ...(searchResult !== undefined ? { searchResult } : {}),
            };
        });
        return { type: 'locate', spans };
    }
    if (type === 'refusal') {
        const name = entry.name === null ? null : str(entry.name);
        return { type: 'refusal', ...(name !== undefined ? { name } : {}) };
    }
    decisionError('TRANSPORT', `决策响应 ${id} 的类型无法识别：${String(type)}`, effective);
}
function openAiProbabilityMap(value, keyField, effective) {
    const probabilities = {};
    const legend = {};
    if (!Array.isArray(value))
        return { probabilities };
    for (const raw of value) {
        const item = obj(raw);
        const probability = num(item?.probability);
        if (!item || probability === undefined)
            decisionError('TRANSPORT', 'OpenAI Decisions probabilities 项不完整', effective);
        const keyValue = item.value;
        const key = typeof keyValue === 'string' || typeof keyValue === 'number' || typeof keyValue === 'boolean'
            ? String(keyValue)
            : JSON.stringify(keyValue);
        if (isUnsafeObjectKey(key))
            continue;
        probabilities[key] = probability;
        if (keyField === 'label' && typeof item.label === 'string')
            legend[key] = item.label;
    }
    return { probabilities, ...(Object.keys(legend).length > 0 ? { legend } : {}) };
}
function normalizeOpenAiAnswer(value, fallbackId, effective) {
    const entry = obj(value);
    if (!entry)
        decisionError('TRANSPORT', 'OpenAI Decisions 答案项必须是对象', effective);
    const name = str(entry.name) ?? fallbackId;
    const id = name.length > 0 ? name : fallbackId;
    if (isUnsafeObjectKey(id))
        decisionError('TRANSPORT', `决策响应使用了保留键 ${id}`, effective);
    const type = str(entry.type);
    if (type === 'predicate') {
        const probability = num(entry.probability);
        if (probability === undefined)
            decisionError('TRANSPORT', `决策响应 ${id} 缺少 probability`, effective);
        return [id, { type: 'noul', probability }];
    }
    if (type === 'choice') {
        const choice = entry.choice;
        if (typeof choice !== 'string' && typeof choice !== 'boolean') {
            decisionError('TRANSPORT', `决策响应 ${id} 缺少 choice`, effective);
        }
        const { probabilities } = openAiProbabilityMap(entry.probabilities, 'value', effective);
        return [id, {
                type: 'choice',
                choice,
                ...(num(entry.confidence) !== undefined ? { confidence: num(entry.confidence) } : {}),
                probabilities,
            }];
    }
    if (type === 'score') {
        const score = num(entry.score);
        if (score === undefined)
            decisionError('TRANSPORT', `决策响应 ${id} 缺少 score`, effective);
        const { probabilities, legend } = openAiProbabilityMap(entry.probabilities, 'label', effective);
        return [id, {
                type: 'score',
                score,
                ...(num(entry.confidence) !== undefined ? { confidence: num(entry.confidence) } : {}),
                probabilities,
                ...(legend ? { legend } : {}),
            }];
    }
    if (type === 'refusal') {
        const rawName = entry.name;
        return [id, { type: 'refusal', name: rawName === null ? null : str(rawName) ?? null }];
    }
    decisionError('TRANSPORT', `OpenAI Decisions 答案类型无法识别：${String(type)}`, effective);
}
function optionalObjects(value) {
    if (!Array.isArray(value))
        return undefined;
    const out = value.map((item) => obj(item)).filter((item) => item !== undefined);
    return out.length > 0 ? out : undefined;
}
export function parseDecisionResponse(effective, json, request) {
    const root = obj(json);
    if (!root)
        decisionError('TRANSPORT', '决策响应必须是 JSON 对象', effective);
    const model = str(root.model) ?? effective.upstream;
    const requestId = str(root.request_id) ?? str(root.id);
    const latencyMs = num(root.latency_ms);
    const searchResults = optionalObjects(root.search_results);
    const fetchedResults = optionalObjects(root.fetched_results);
    const base = {
        model,
        provider: effective.providerId,
        usage: usageFrom(json),
        ...(requestId ? { requestId } : {}),
        ...(latencyMs !== undefined ? { latencyMs } : {}),
        ...(searchResults ? { searchResults } : {}),
        ...(fetchedResults ? { fetchedResults } : {}),
    };
    if (effective.interfaceType === 'systemone') {
        const answersRaw = obj(root.answers);
        if (!answersRaw)
            decisionError('TRANSPORT', 'System One 响应缺少 answers', effective);
        const answers = {};
        for (const [id, raw] of Object.entries(answersRaw)) {
            if (isUnsafeObjectKey(id))
                decisionError('TRANSPORT', `决策响应使用了保留键 ${id}`, effective);
            answers[id] = normalizeSystemOneAnswer(raw, id, effective);
        }
        for (const id of Object.keys(request.questions)) {
            if (!Object.hasOwn(answers, id))
                decisionError('TRANSPORT', `决策响应缺少问题 ${id} 的答案`, effective);
        }
        return { ...base, answers };
    }
    if (!Array.isArray(root.answers))
        decisionError('TRANSPORT', 'OpenAI Decisions 响应缺少 answers 数组', effective);
    const questionIds = Object.keys(request.questions);
    const answers = {};
    root.answers.forEach((raw, index) => {
        const fallbackId = questionIds[index] ?? String(index);
        const [id, answer] = normalizeOpenAiAnswer(raw, fallbackId, effective);
        if (isUnsafeObjectKey(id))
            decisionError('TRANSPORT', `决策响应使用了保留键 ${id}`, effective);
        if (Object.hasOwn(answers, id))
            decisionError('TRANSPORT', `OpenAI Decisions 响应包含重复答案 ${id}`, effective);
        answers[id] = answer;
    });
    for (const id of questionIds) {
        if (!Object.hasOwn(answers, id))
            decisionError('TRANSPORT', `决策响应缺少问题 ${id} 的答案`, effective);
    }
    return { ...base, answers };
}
//# sourceMappingURL=decision.js.map