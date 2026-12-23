/** Wire protocols. */
export type InterfaceType = 'openai-chat-completions' | 'anthropic-messages' | 'openai-responses' | 'gemini-generate-content' | 'systemone' | 'openai-decisions';
export type CachingMode = 'explicit' | 'auto' | 'none';
export type Modality = 'text' | 'image' | 'video' | 'audio';
export type ReasoningMode = 'standard' | 'pro';
/** Known OpenAI tiers plus provider-specific custom strings. */
export type ServiceTier = 'fast' | 'priority' | 'ultrafast' | (string & {});
/** OpenAI Responses beta: persistent reasoning supports only a 24h deadline. */
export type PersistentReasoning = '24h';
export type ResponseStatus = 'queued' | 'in_progress' | 'completed' | 'incomplete' | 'failed' | 'cancelled';
export type ThinkingMode = 'enabled' | 'disabled' | 'adaptive';
export type ThinkingStyle = 'thinking' | 'enable_thinking' | 'effort_only' | 'fixed' | 'extended' | 'adaptive';
export interface Capabilities {
    modalities?: Modality[] | null;
    /** Map user-facing video quality keys to wire values; unmatched keys pass through. */
    videoQuality?: Record<string, string> | null;
    tools?: boolean | null;
    /** UI hint only: the library never maps or validates effort values. */
    effort?: string[] | false | null;
    /** Responses: reasoning.mode values the model accepts. */
    reasoningModes?: ReasoningMode[] | null;
    /** OpenAI Responses / Chat Completions: accepted service_tier values. */
    serviceTiers?: ServiceTier[] | null;
    /** Advisory only: request keys the model may reject (e.g. sampling params on GPT-6.2). */
    unsupportedParams?: string[] | null;
    thinking?: ThinkingMode[] | null;
    thinkingStyle?: ThinkingStyle | null;
    /** chat: replay `reasoning_content`; responses: replay plain-text reasoning items. */
    reasoningContent?: boolean | null;
    /** Anthropic messages: allow top-level effort for `thinking` style via output_config. */
    outputConfigEffort?: boolean | null;
    responsesEncryptedReplay?: boolean | null;
    /** Responses beta: GPT-6.3 persistent reasoning (24h deadline + hosted clock). */
    persistentReasoning?: boolean | null;
    /** Responses: background jobs (create/retrieve/cancel). */
    background?: boolean | null;
    deferLoading?: boolean | null;
    parallelToolCalls?: boolean | null;
}
/** Model-view defaults. Set `apply: true` to let request bodies fall back to them. */
export interface Defaults {
    /** Apply these defaults when the request omits the value. Defaults to false. */
    apply?: boolean | null;
    temperature?: number | null;
    topP?: number | null;
    topK?: number | null;
    maxTokens?: number | null;
}
export interface AuthConfig {
    header?: string;
    scheme?: string;
    env?: string;
}
export interface RetryPolicy {
    /** Total attempts including the initial request; 1 disables retries. */
    maxAttempts?: number;
    statuses?: number[];
    /** Retry fetch/DNS/connect failures before a response is received. Defaults to false. */
    networkErrors?: boolean;
}
export interface DiscoverConfig {
    path?: string;
    readPath?: string;
}
export interface EndpointMapping {
    path?: string;
    readPath?: string;
}
export interface Compat {
    systemPrompt?: 'field' | 'message';
    maxTokensField?: string | null;
    omitMaxTokens?: boolean;
    /** Anthropic tool_use/tool_result pairing policy. Defaults to `error`. */
    toolPairing?: 'error' | 'drop';
    /** Whether a stream must end with a protocol terminal event. Defaults to `required`. */
    terminalEvent?: 'required' | 'optional';
    /**
     * OpenAI Chat Completions handling for images inside `role: 'tool'` content.
     * `inline` sends image parts inside the tool message (default); `extract`
     * moves them into a synthetic trailing user message.
     */
    toolImages?: 'inline' | 'extract';
    /**
     * Send the non-standard `is_error` field on OpenAI Chat tool messages.
     * Defaults to false; when false an error is downgraded to a text prefix.
     */
    toolErrorField?: boolean;
}
export interface ProviderConfig {
    id: string;
    enabled?: boolean;
    /** Skip runtime capability checks for this provider (see LLMConfig.force). */
    force?: boolean;
    interfaceType: InterfaceType;
    displayName?: string;
    baseUrl?: string;
    path?: string;
    query?: Record<string, string>;
    headers?: Record<string, string>;
    auth?: AuthConfig;
    apiKey?: string;
    apiKeyEnv?: string;
    caching?: CachingMode;
    includeUsage?: boolean;
    extraBody?: Record<string, unknown>;
    toolFields?: Record<string, unknown>;
    messageFields?: Record<string, unknown>;
    fieldMap?: Record<string, string | null>;
    family?: string;
    maxConcurrent?: number;
    maxBufferedEvents?: number;
    /** Upper bound for buffered stream events in bytes; 0 disables the cap. */
    maxBufferedBytes?: number;
    streamIdleTimeoutMs?: number;
    /** Idle watchdog for non-SSE response bodies. Defaults to streamIdleTimeoutMs. */
    bodyIdleTimeoutMs?: number;
    connectTimeoutMs?: number;
    maxEventBytes?: number;
    maxResponseBytes?: number;
    retry?: RetryPolicy;
    discover?: DiscoverConfig;
    embed?: EndpointMapping;
    rerank?: EndpointMapping;
    image?: EndpointMapping;
    errors?: Record<string, string>;
    compat?: Compat;
}
export interface FamilyConfig {
    id: string;
    match?: string[];
    /** Skip runtime capability checks for this family; overrides provider/root. */
    force?: boolean;
    provider?: string;
    interfaceType?: InterfaceType;
    baseUrl?: string;
    contextWindow?: number;
    maxOutput?: number;
    defaults?: Defaults;
    capabilities?: Capabilities;
    caching?: CachingMode;
    extraBody?: Record<string, unknown>;
    toolFields?: Record<string, unknown>;
    messageFields?: Record<string, unknown>;
    fieldMap?: Record<string, string | null>;
    compat?: Compat;
}
export interface ModelConfig {
    id: string;
    aliases?: string[];
    /** Skip runtime capability checks for this model; most specific force wins. */
    force?: boolean;
    enabled?: boolean;
    provider?: string;
    family?: string;
    upstream?: string;
    interfaceType?: InterfaceType;
    baseUrl?: string;
    contextWindow?: number;
    maxOutput?: number;
    defaults?: Defaults;
    capabilities?: Capabilities;
    caching?: CachingMode;
    extraBody?: Record<string, unknown>;
    toolFields?: Record<string, unknown>;
    messageFields?: Record<string, unknown>;
    fieldMap?: Record<string, string | null>;
    compat?: Compat;
}
export interface GlobalDefaults {
    caching?: CachingMode;
    connectTimeoutMs?: number;
    maxConcurrent?: number;
    maxBufferedEvents?: number;
    /** Upper bound for buffered stream events in bytes; 0 disables the cap. */
    maxBufferedBytes?: number;
    streamIdleTimeoutMs?: number;
    /** Idle watchdog for non-SSE response bodies. Defaults to streamIdleTimeoutMs. */
    bodyIdleTimeoutMs?: number;
    maxEventBytes?: number;
    maxResponseBytes?: number;
    /** Default model context window when neither family nor model declares one. */
    contextWindow?: number;
    /** Default model output cap when neither family nor model declares one. */
    maxOutput?: number;
    retry?: RetryPolicy;
}
export interface LLMConfig {
    version: 1;
    /** Trust user settings: skip runtime capability checks (wire structure still enforced). */
    force?: boolean;
    defaults?: GlobalDefaults;
    providers: ProviderConfig[];
    families?: FamilyConfig[];
    models?: ModelConfig[];
}
export interface PromptCacheBreakpoint {
    mode: 'explicit';
    /** Overrides the request-level `promptCacheOptions.ttl` for this block. */
    ttl?: '30m' | '12h';
}
export interface VideoOptions {
    /** Frames per second; must be > 0. The accepted range is provider-specific. */
    fps?: number;
    /** User-facing quality key; resolved through `capabilities.videoQuality`. */
    quality?: string;
}
export type VideoPart = ({
    type: 'video';
    /** Public URL, `data:` URL, or provider file reference (e.g. `mm_file://...`). */
    url: string;
    mediaType?: string;
} & VideoOptions) | ({
    type: 'video';
    /** Raw base64 bytes; must not include a `data:` prefix. */
    data: string;
    mediaType: string;
} & VideoOptions);
export type AudioPart = {
    type: 'audio';
    /** OpenAI Responses / Files API file ID. */
    fileId: string;
    promptCacheBreakpoint?: PromptCacheBreakpoint;
} | {
    type: 'audio';
    /** Raw base64 bytes; must not include a `data:` prefix. */
    data: string;
    mediaType: string;
    /** Responses only: raw PCM sample rate (8,000–48,000 Hz). */
    sampleRate?: number;
    promptCacheBreakpoint?: PromptCacheBreakpoint;
} | {
    type: 'audio';
    /** Gemini file URI / public URL / data: URL. */
    url: string;
    mediaType?: string;
    promptCacheBreakpoint?: PromptCacheBreakpoint;
};
export type ContentPart = {
    type: 'text';
    text: string;
    promptCacheBreakpoint?: PromptCacheBreakpoint;
    /** Provider-opaque signature (Gemini: `thoughtSignature` on a text part). */
    signature?: string;
} | {
    type: 'image';
    data: string;
    mediaType: string;
} | VideoPart | AudioPart;
export interface ToolCall {
    id: string;
    name: string;
    input: Record<string, unknown>;
    itemId?: string;
    /** Responses API: the call was issued asynchronously. */
    async?: boolean;
    /** Provider-opaque signature (Gemini: `thoughtSignature` on a function call). */
    signature?: string;
    /** Provider-assigned call id (Gemini `functionCall.id`), replayed on the response. */
    providerId?: string;
}
export type ThinkingBlock = {
    type: 'thinking';
    text: string;
    signature?: string;
} | {
    type: 'redacted_thinking';
    data: string;
};
export interface Thinking {
    text: string;
    signature?: string;
    /** Anthropic: last/only encrypted `redacted_thinking` block, replayed verbatim. */
    redacted?: string;
    /** Anthropic: ordered thinking / redacted_thinking blocks, used for exact replay. */
    blocks?: ThinkingBlock[];
    /** Responses API: provider-encrypted reasoning payload, replayed verbatim. */
    encrypted?: string;
    /** Responses API: complete reasoning item as returned by the endpoint (id/status/
     * summary/content/encrypted_content). Use this when exact replay matters. */
    item?: Record<string, unknown>;
    /** Responses API: every reasoning item in output order. Present when an answer
     * contains more than one reasoning item, so callers can replay all of them. */
    items?: Record<string, unknown>[];
}
export interface PromptCacheOptions {
    /** OpenAI protocols. Chat Completions supports `implicit`; `explicit` is Responses-only and requires content-level cache breakpoints. */
    mode?: 'implicit' | 'explicit';
    /** Minimum cache lifetime: `30m`/`12h` for Responses, `5m`/`1h` for Chat Completions (and Kimi-style Responses). */
    ttl?: '5m' | '1h' | '30m' | '12h';
    /** Responses API only: prepare the cache without generating output. */
    prewarm?: boolean;
}
export type Message = {
    role: 'user';
    id?: string;
    content: string | ContentPart[];
} | {
    role: 'assistant';
    id?: string;
    content?: string | ContentPart[];
    toolCalls?: ToolCall[];
    reasoning?: Thinking;
} | {
    role: 'tool';
    id?: string;
    toolCallId: string;
    name?: string;
    content: string | ContentPart[];
    isError?: boolean;
} | {
    role: 'system';
    id?: string;
    /** Empty for an effort-only update. */
    content?: string | ContentPart[];
    /** Anthropic beta: reference tools declared in `tools`. */
    toolChanges?: {
        add?: string[];
        remove?: string[];
    };
    /** Anthropic beta: per-message output_config.effort. */
    outputConfig?: {
        effort?: string;
    };
};
export interface ToolDef {
    name: string;
    description?: string;
    parameters: Record<string, unknown>;
    deferLoading?: boolean;
    /** Responses API only: continue working while the tool runs. */
    async?: boolean;
}
/** Responses API: change reasoning effort / output format without editing the prefix. */
export interface ConfigurationUpdate {
    reasoning?: {
        effort?: string;
        experimental?: {
            persistent?: {
                deadline: PersistentReasoning;
            };
        };
    };
    text?: {
        format?: Record<string, unknown>;
    };
}
export interface ChatRequestBase {
    /** Model id, alias, or `provider/model`. */
    model: string;
    provider?: string;
    system?: string;
    /** Dynamic system tail: stable prefix must stay byte-identical for prompt caching. */
    systemSuffix?: string;
    tools?: ToolDef[];
    deferredTools?: string[];
    thinking?: ThinkingMode;
    /** Sent verbatim; the library has no effort mapping. */
    effort?: string;
    /** Responses only: reasoning.mode, gated by capabilities.reasoningModes. */
    reasoningMode?: ReasoningMode;
    /** OpenAI Responses / Chat Completions: service_tier, gated by capabilities.serviceTiers. */
    serviceTier?: ServiceTier;
    thinkingBudgetTokens?: number;
    /** Responses API only: inserted before the latest user message. */
    configurationUpdates?: ConfigurationUpdate[];
    maxTokens?: number;
    temperature?: number;
    topP?: number;
    topK?: number;
    stop?: string[];
    seed?: number;
    jsonMode?: boolean;
    cacheBreakpoints?: string[];
    /** OpenAI Responses / Chat Completions: map to `prompt_cache_options`. */
    promptCacheOptions?: PromptCacheOptions;
    /** Responses API only: separate cache accounting key. */
    promptCacheKey?: string;
    /** Responses API only: append the built-in `web_search` tool. */
    serverWebSearch?: boolean;
    /** Responses beta: use persistent reasoning for this request. Auto-adds hosted clock,
     * forces background mode and rejects `effort`. */
    persistentReasoning?: PersistentReasoning;
    /** Responses API only: run as a background job. `llm.responses.create()` forces this. */
    background?: boolean;
    /** Responses API only: background job scheduling options. */
    backgroundOptions?: BackgroundOptions;
    /** Responses API only: continue a stored response by id. */
    previousResponseId?: string;
    /** Responses API only: persist the response for `previous_response_id` continuation. */
    store?: boolean;
    /** Anthropic tool_use/tool_result pairing policy for this call. */
    toolPairing?: 'error' | 'drop';
    /** Extra request headers for this call (e.g. a dynamic User-Agent). */
    headers?: Record<string, string>;
    extra?: Record<string, unknown>;
    signal?: AbortSignal;
    /** Any other key is passed through to the request body verbatim. */
    [key: string]: unknown;
}
/** Normal request: messages are required and validated before transport. */
export interface NormalizedChatRequest extends ChatRequestBase {
    messages: Message[];
    /** Present only when the caller also supplies a rawBody escape hatch. */
    rawBody?: Record<string, unknown>;
}
/** Raw-body request: the library does not map a normal message list. */
export interface RawBodyChatRequest extends ChatRequestBase {
    messages?: undefined;
    /** Pre-built protocol body. When set the adapter sends it verbatim instead of
     * mapping `system`/`messages`/`tools`; auth, retry, timeout and event parsing
     * still go through the library. Callers are responsible for protocol validity. */
    rawBody: Record<string, unknown>;
}
export type ChatRequest = NormalizedChatRequest | RawBodyChatRequest;
export interface Usage {
    inputTokens: number;
    outputTokens: number;
    cacheRead: number;
    cacheWrite: number;
}
export type StopReason = 'end_turn' | 'tool_use' | 'max_tokens' | 'refusal' | 'pause_turn' | 'error';
export type LLMEvent = {
    type: 'text_delta';
    text: string;
} | {
    type: 'text_end';
    text: string;
    /** Opaque caller-owned signature (e.g. an OWC message item id). */
    signature?: string;
    /** Responses API: the authoritative `message` item id. */
    itemId?: string;
    /** Responses API: the message item phase, when provided by the endpoint. */
    phase?: string;
} | {
    type: 'thinking_delta';
    text: string;
} | {
    type: 'thinking_end';
    text: string;
    signature?: string;
    redacted?: string;
    encrypted?: string;
    block?: ThinkingBlock;
    /** Responses API: complete reasoning item, suitable for exact replay. */
    item?: Record<string, unknown>;
} | {
    type: 'tool_call_delta';
    id: string;
    name?: string;
    argumentsDelta: string;
} | {
    type: 'tool_call';
    id: string;
    name: string;
    input: Record<string, unknown>;
    itemId?: string;
    async?: boolean;
    /** Provider-opaque signature (Gemini `thoughtSignature`), replay on this call. */
    signature?: string;
    /** Provider-assigned call id (Gemini `functionCall.id`). */
    providerId?: string;
} | {
    type: 'server_tool';
    tool: string;
    phase: 'start' | 'update' | 'end';
} | {
    type: 'web_search_call';
    item: Record<string, unknown>;
} | {
    type: 'reasoning_deadline';
    id?: string;
    deadline: string;
    reason?: string;
} | {
    type: 'current_time';
    id?: string;
    currentTime: string;
} | ({
    type: 'usage';
} & Usage) | {
    type: 'done';
    stopReason: StopReason;
    truncated?: boolean;
    serviceTier?: string;
    responseId?: string;
    outputItems?: Record<string, unknown>[];
    reasoningDeadline?: ReasoningDeadline;
    currentTime?: string;
} | {
    type: 'error';
    error: import('./errors.ts').LLMError;
};
export interface ChatResult {
    text: string;
    /** Provider-opaque signature for the aggregated text (Gemini thought signature). */
    textSignature?: string;
    thinking?: Thinking;
    toolCalls: ToolCall[];
    usage: Usage;
    stopReason: StopReason;
    /** True when the stream ended without the protocol's terminal event. */
    truncated?: boolean;
    /** Actual service tier reported by the upstream (OpenAI protocols). */
    serviceTier?: string;
    /** Responses API: upstream response id, when present. */
    responseId?: string;
    /** Responses API: complete ordered output items, including timing/tool items. */
    outputItems?: Record<string, unknown>[];
    /** Responses API: latest persistent reasoning deadline item. */
    reasoningDeadline?: ReasoningDeadline;
    /** Responses API: latest hosted-clock reminder. */
    currentTime?: string;
    /** Aggregated streaming server-side tool lifecycle events. */
    serverTools?: {
        tool: string;
        phase: 'start' | 'update' | 'end';
    }[];
    /** Responses web_search_call items emitted during the stream. */
    webSearchCalls?: Record<string, unknown>[];
}
export type DiagnosticCode = 'INVALID_TYPE' | 'INVALID_URL' | 'UNKNOWN_FIELD' | 'UNRESOLVED_REF' | 'DUPLICATE_ID' | 'NO_MATCH' | 'AMBIGUOUS_MATCH' | 'UNSUPPORTED_FEATURE' | 'INVALID_VALUE' | 'INVALID_CONFIG' | 'UNKNOWN_MODEL';
export interface Diagnostic {
    path: string;
    code: DiagnosticCode;
    severity: 'error' | 'warning';
    message: string;
}
export type EntryState = 'ok' | 'error';
export interface ModelView {
    id: string;
    provider: string;
    /** Effective force flag: runtime capability checks are skipped. */
    force: boolean;
    upstream: string;
    interfaceType: InterfaceType;
    contextWindow: number;
    maxOutput: number;
    capabilities: Capabilities;
    defaults: Defaults;
    caching: CachingMode;
    enabled: boolean;
    /** Where the effective entry came from. */
    source: 'model' | 'family' | 'provider' | 'discovered';
    state: EntryState;
    diagnostics: Diagnostic[];
}
export interface ProviderView {
    id: string;
    displayName?: string;
    interfaceType: InterfaceType;
    /** Redacted URL: userinfo and secret query values are masked. */
    baseUrl?: string;
    /** Disabled entries stay visible so they can be repaired; this alone is not a config error. */
    enabled: boolean;
    family?: string;
    state: EntryState;
    diagnostics: Diagnostic[];
}
export interface ModelCandidate {
    id: string;
    name?: string;
    contextWindow?: number;
    maxOutput?: number;
}
export interface CreateOptions {
    env?: Record<string, string | undefined>;
    /** Override the global fetch implementation (tests / host integration). */
    fetch?: typeof fetch;
    /** Unknown fields become errors instead of warnings. */
    strict?: boolean;
    /** Restore 0.2.0-style config-time errors for unsupported capability declarations. */
    strictCapabilities?: boolean;
    /** Throw INVALID_CONFIG when the initial configuration has any error diagnostic. */
    validateOnCreate?: boolean;
    /** File the config was loaded from; `save()` writes back to it. */
    source?: string;
}
export interface ApplyResult {
    ok: boolean;
    changed: string[];
    diagnostics: Diagnostic[];
}
export interface ChangeEvent {
    providers: string[];
    families: string[];
    models: string[];
    /** Root-level changes such as `version`, `force` or `defaults`. */
    global?: string[];
}
export interface BackgroundOptions {
    /** Responses background scheduling hint. 2h/8h require standard service tier. */
    completionWindow?: 'soonest' | '2h' | '8h';
    /** Opaque caller-provided id used to prioritize related background requests.
     * It does not add prior history. */
    continuationId?: string;
}
export interface ReasoningDeadline {
    id?: string;
    deadline: string;
    /** activated | turn_start | updated | provider-specific */
    reason?: string;
}
export interface ResponseError {
    code?: string;
    message: string;
}
/** Core continuation defaults captured from the request; custom extras can be passed via `extra`. */
export interface ResponseContinuationState {
    store: boolean;
    model: string;
    provider: string;
    instructions?: string;
    /** Wire-level tools, including the hosted clock when persistent reasoning is active. */
    tools?: Record<string, unknown>[];
    persistentReasoning?: PersistentReasoning;
    backgroundOptions?: BackgroundOptions;
    serviceTier?: string;
    include?: string[];
    /** Wire-level reasoning config to repeat for non-persistent Responses. */
    reasoning?: Record<string, unknown>;
    /** Wire-level text config (for example JSON mode) to repeat. */
    text?: Record<string, unknown>;
    maxOutputTokens?: number;
    temperature?: number;
    topP?: number;
    promptCacheKey?: string;
    promptCacheOptions?: Record<string, unknown>;
}
export interface ResponsesResponse {
    id: string;
    provider: string;
    model: string;
    status: ResponseStatus;
    outputText: string;
    /** Complete ordered Responses output items, including timing and hosted-tool items. */
    output: Record<string, unknown>[];
    thinking?: Thinking;
    toolCalls: ToolCall[];
    usage: Usage;
    stopReason?: StopReason;
    serviceTier?: string;
    reasoningDeadline?: ReasoningDeadline;
    currentTime?: string;
    error?: ResponseError;
    /** Replayable input items accumulated for stateless continuation. */
    history: Record<string, unknown>[];
    /** True when stored history exceeded the retention limit and was dropped. */
    historyTruncated?: boolean;
    /** Continuation defaults captured when the response was created. */
    continuation?: ResponseContinuationState;
    raw: Record<string, unknown>;
}
export interface ResponseCreateRequest extends NormalizedChatRequest {
    /** llm.responses.create() always sends background=true; accepted for compatibility. */
    background?: boolean;
    backgroundOptions?: BackgroundOptions;
    persistentReasoning?: PersistentReasoning;
    previousResponseId?: string;
    store?: boolean;
}
export interface ResponseContinueRequest {
    /** Only new messages/tool results; prior output is supplied by the library. */
    messages?: Message[];
    /** Override the previous wire tools; otherwise the previous toolset is reused. */
    tools?: ToolDef[];
    system?: string;
    persistentReasoning?: PersistentReasoning;
    /** Append a configuration_update after the new tool result to renew the 24h deadline. */
    renewDeadline?: boolean;
    configurationUpdates?: ConfigurationUpdate[];
    store?: boolean;
    backgroundOptions?: BackgroundOptions;
    serviceTier?: ServiceTier;
    headers?: Record<string, string>;
    extra?: Record<string, unknown>;
    signal?: AbortSignal;
}
export interface ResponseLookupOptions {
    /** Required when more than one openai-responses provider is configured. */
    provider?: string;
    signal?: AbortSignal;
}
export interface ResponseWaitOptions extends ResponseLookupOptions {
    /** Poll interval. Defaults to 2 seconds. */
    intervalMs?: number;
    /** Total wait budget. Defaults to 25 hours. */
    timeoutMs?: number;
    onUpdate?: (response: ResponsesResponse) => void;
}
export interface ResponsesClient {
    create(request: ResponseCreateRequest): Promise<ResponsesResponse>;
    retrieve(id: string, options?: ResponseLookupOptions): Promise<ResponsesResponse>;
    cancel(id: string, options?: ResponseLookupOptions): Promise<ResponsesResponse>;
    wait(id: string, options?: ResponseWaitOptions): Promise<ResponsesResponse>;
    continue(previous: ResponsesResponse, request?: ResponseContinueRequest): Promise<ResponsesResponse>;
}
export interface LLM {
    chat(req: ChatRequest): Promise<ChatResult>;
    chatStream(req: ChatRequest, opts?: ChatStreamOptions): AsyncIterable<LLMEvent>;
    /** OpenAI Responses background lifecycle and persistent reasoning. */
    responses: ResponsesClient;
    models(): ModelView[];
    model(id: string, provider?: string): ModelView | undefined;
    providers(): ProviderView[];
    describe(): unknown;
    validate(next?: unknown): Diagnostic[];
    apply(next: unknown): ApplyResult;
    save(): Promise<void>;
    onConfigChange(fn: (change: ChangeEvent) => void): () => void;
    discover(providerId: string): Promise<ModelCandidate[]>;
    refresh(providerId: string): Promise<ModelCandidate[]>;
    embed(request: EmbedRequest): Promise<EmbedResult>;
    rerank(request: RerankRequest): Promise<RerankResult>;
    image(request: ImageRequest): Promise<ImageResult>;
    /** System One / OpenAI Decisions typed decision models. */
    decide(request: DecisionRequest): Promise<DecisionResult>;
    concurrency(): Record<string, ConcurrencyStats>;
    readonly schema: unknown;
}
export interface EmbedRequest {
    model: string;
    provider?: string;
    input: string | string[];
    dimensions?: number;
    extra?: Record<string, unknown>;
    signal?: AbortSignal;
    [key: string]: unknown;
}
export interface EmbedResult {
    vectors: number[][];
    usage: Usage;
}
export interface RerankRequest {
    model: string;
    provider?: string;
    query: string;
    documents: string[];
    topN?: number;
    extra?: Record<string, unknown>;
    signal?: AbortSignal;
    [key: string]: unknown;
}
export interface RerankResult {
    results: {
        index: number;
        score: number;
        document?: string;
    }[];
    usage: Usage;
}
export interface ImageRequest {
    model: string;
    provider?: string;
    prompt: string;
    size?: string;
    n?: number;
    extra?: Record<string, unknown>;
    signal?: AbortSignal;
    [key: string]: unknown;
}
export interface ImageResult {
    images: {
        url?: string;
        b64?: string;
        mediaType?: string;
    }[];
    usage: Usage;
}
export type DecisionQuestionType = 'noul' | 'choice' | 'score' | 'locate' | 'box';
export type DecisionState = string | Record<string, unknown> | unknown[];
export type DecisionInstructions = string | Record<string, unknown> | unknown[];
export interface DecisionNoulQuestion {
    type: 'noul';
    instructions?: DecisionInstructions;
    criteria?: {
        true?: unknown;
        false?: unknown;
    } | null;
}
export interface DecisionChoiceQuestion {
    type: 'choice';
    instructions?: DecisionInstructions;
    criteria: Record<string, unknown>;
}
export interface DecisionScoreQuestion {
    type: 'score';
    instructions?: DecisionInstructions;
    criteria: unknown[];
}
export interface DecisionLocateQuestion {
    type: 'locate';
    instructions?: DecisionInstructions;
    criteria?: unknown;
}
export interface DecisionBoxQuestion {
    type: 'box';
    instructions?: DecisionInstructions;
    criteria?: unknown;
}
export type DecisionQuestion = DecisionNoulQuestion | DecisionChoiceQuestion | DecisionScoreQuestion | DecisionLocateQuestion | DecisionBoxQuestion;
export interface DecisionPromptCacheOptions {
    mode?: 'implicit' | 'explicit';
    ttl?: '30m';
}
export interface DecisionBox {
    top: number;
    bottom: number;
    left: number;
    right: number;
}
export interface DecisionSpan {
    text: string;
    start: number;
    end: number;
    score: number;
    searchResult?: number;
}
export type DecisionAnswer = {
    type: 'noul';
    probability: number;
} | {
    type: 'choice';
    choice: string | boolean;
    confidence?: number;
    probabilities: Record<string, number>;
} | {
    type: 'score';
    score: number;
    confidence?: number;
    probabilities: Record<string, number>;
    legend?: Record<string, string>;
} | {
    type: 'box';
    box: DecisionBox;
    confidence?: number;
} | {
    type: 'locate';
    spans: DecisionSpan[];
} | {
    type: 'refusal';
    name?: string | null;
};
export interface DecisionResult {
    model: string;
    provider: string;
    answers: Record<string, DecisionAnswer>;
    usage: Usage;
    requestId?: string;
    latencyMs?: number;
    searchResults?: Record<string, unknown>[];
    fetchedResults?: Record<string, unknown>[];
}
export interface DecisionRequest {
    /** Model id, alias, or `provider/model`. */
    model: string;
    provider?: string;
    /** Input state: System One `state`, mapped to OpenAI Decisions `input`. */
    state: DecisionState;
    /** Named typed questions; OpenAI Decisions receives them as a named array in insertion order. */
    questions: Record<string, DecisionQuestion>;
    /**
     * System One shared image inputs. Passed through for providers that support
     * `image` / `images` / `assets`; rejected on `openai-decisions`.
     */
    image?: Record<string, unknown>;
    images?: Record<string, unknown>[];
    assets?: Record<string, Record<string, unknown>>;
    /** Perplexity Decisions web grounding mode. */
    mode?: 'web_grounding';
    /** Perplexity Decisions: accepted but currently ignored by the upstream. */
    maxStaleness?: number;
    /** OpenAI Decisions prompt caching. */
    promptCacheKey?: string;
    promptCacheOptions?: DecisionPromptCacheOptions;
    safetyIdentifier?: string;
    headers?: Record<string, string>;
    extra?: Record<string, unknown>;
    signal?: AbortSignal;
}
export interface ConcurrencyStats {
    active: number;
    queued: number;
    peak: number;
}
export interface ChatStreamOptions {
    signal?: AbortSignal;
    /** Debug hook: SSE `data` payloads (or raw JSON body for non-stream calls). */
    onRawEvent?: (raw: string) => void;
}
//# sourceMappingURL=types.d.ts.map