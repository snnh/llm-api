import { type Adapter, type AdapterContext } from './adapter.ts';
import type { BackgroundOptions, ChatRequest, ConfigurationUpdate, NormalizedChatRequest, PersistentReasoning, ReasoningDeadline, ResponseContinuationState, ResponsesResponse } from './types.ts';
/** OpenAI Responses rejects max_output_tokens values below 16. */
export declare const MIN_OUTPUT_TOKENS = 16;
export declare function convertTools(effective: AdapterContext['effective'], request: ChatRequest): Record<string, unknown>[] | undefined;
export declare function buildResponsesBody(effective: AdapterContext['effective'], request: NormalizedChatRequest, stream: boolean): Record<string, unknown>;
export declare function buildResponsesInput(effective: AdapterContext['effective'], request: NormalizedChatRequest): Record<string, unknown>[];
export interface ResponsesParseContext {
    provider: string;
    model: string;
    history?: Record<string, unknown>[];
    historyTruncated?: boolean;
    continuation?: ResponseContinuationState;
    /** Carry the last observed timing state when a later snapshot has no new item. */
    reasoningDeadline?: ReasoningDeadline;
    currentTime?: string;
}
/** Parse a complete Responses envelope (including queued/in_progress snapshots). */
export declare function parseResponsesResponse(json: unknown, context: ResponsesParseContext): ResponsesResponse;
export interface ContinuationBuildOptions {
    effective: AdapterContext['effective'];
    /** Wire tools for this turn; omit to reuse the previous toolset. */
    tools?: Record<string, unknown>[];
    instructions?: string;
    persistentReasoning?: PersistentReasoning;
    renewDeadline?: boolean;
    configurationUpdates?: ConfigurationUpdate[];
    store?: boolean;
    backgroundOptions?: BackgroundOptions;
    serviceTier?: string;
    extra?: Record<string, unknown>;
}
/** Build a Responses continuation using stored ids or stateless replay. */
export declare function buildResponseContinuationBody(previous: ResponsesResponse, newInput: Record<string, unknown>[], options: ContinuationBuildOptions): Record<string, unknown>;
export declare const responsesAdapter: Adapter;
//# sourceMappingURL=responses.d.ts.map