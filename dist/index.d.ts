import { configJsonSchema, loadConfig, parseConfig, saveConfigFile } from './config.ts';
import type { CreateOptions, LLM, LLMConfig } from './types.ts';
export declare function createLLM(input: LLMConfig | unknown, opts?: CreateOptions): LLM;
export { loadConfig, configJsonSchema, saveConfigFile, parseConfig };
export { LLMError, isLLMError } from './errors.ts';
export type { ErrorCode } from './errors.ts';
export type * from './types.ts';
export type { EffectiveModel } from './config.ts';
export { ConfigState } from './config.ts';
//# sourceMappingURL=index.d.ts.map