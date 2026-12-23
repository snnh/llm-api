import { LLMError } from "./errors.js";
const PATH_EXPRESSION = /^\$(?:\.[A-Za-z0-9_$-]+|\[\d+\]|\[\*\])*$/;
export function isValidPathExpression(expression) {
    return expression.length > 0 && PATH_EXPRESSION.test(expression);
}
/** Minimal path reader: supports `$.a.b`, `[0]`/`.0` indexes, and `[*]` expansion. */
export function selectPath(root, expression) {
    if (!isValidPathExpression(expression)) {
        throw new LLMError('INVALID_CONFIG', `readPath 不是合法的路径表达式：${expression}`);
    }
    const segments = expression
        .replace(/^\$\.?/, '')
        .replace(/\[\*\]/g, '.[*]')
        .replace(/\[(\d+)\]/g, '.$1')
        .split('.')
        .filter(Boolean);
    const walk = (value, index) => {
        if (index >= segments.length)
            return value === undefined ? [] : [value];
        const segment = segments[index];
        if (segment === '[*]') {
            return Array.isArray(value) ? value.flatMap((item) => walk(item, index + 1)) : [];
        }
        if (Array.isArray(value)) {
            // Arrays only expose numeric indexes; `length` and other properties are not data fields.
            return /^\d+$/.test(segment) ? walk(value[Number(segment)], index + 1) : [];
        }
        if (value !== null && typeof value === 'object') {
            if (segment === '__proto__' || segment === 'constructor' || segment === 'prototype')
                return [];
            if (!Object.hasOwn(value, segment))
                return [];
            return walk(value[segment], index + 1);
        }
        return [];
    };
    return walk(root, 0);
}
/** Like selectPath, but unwraps a single array result so `$.results` and `$.data[*]` both work. */
export function selectArray(root, expression) {
    const out = selectPath(root, expression);
    // A wildcard already expands one level; unwrapping its single nested array would lose that level.
    if (!expression.includes('[*]') && out.length === 1 && Array.isArray(out[0]))
        return out[0];
    return out;
}
//# sourceMappingURL=paths.js.map