export declare function isValidPathExpression(expression: string): boolean;
/** Minimal path reader: supports `$.a.b`, `[0]`/`.0` indexes, and `[*]` expansion. */
export declare function selectPath(root: unknown, expression: string): unknown[];
/** Like selectPath, but unwraps a single array result so `$.results` and `$.data[*]` both work. */
export declare function selectArray(root: unknown, expression: string): unknown[];
//# sourceMappingURL=paths.d.ts.map