/** Minimal path reader: supports `$.a.b`, `[0]`/`.0` indexes, and `[*]` expansion. */
export function selectPath(root, expression) {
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
        if (Array.isArray(value) && /^\d+$/.test(segment)) {
            return walk(value[Number(segment)], index + 1);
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
    if (out.length === 1 && Array.isArray(out[0]))
        return out[0];
    return out;
}
//# sourceMappingURL=paths.js.map