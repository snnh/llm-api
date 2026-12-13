import { z } from 'zod';
import type { Capabilities, CreateOptions, Diagnostic, FamilyConfig, InterfaceType, LLMConfig, ModelCandidate, ModelConfig, ModelView, ProviderConfig, ProviderView } from './types.ts';
/** Upper bound for events buffered by a slow stream consumer. */
export declare const DEFAULT_MAX_BUFFERED_BYTES: number;
export declare const llmConfigSchema: z.ZodObject<{
    version: z.ZodLiteral<1>;
    force: z.ZodOptional<z.ZodBoolean>;
    defaults: z.ZodOptional<z.ZodObject<{
        caching: z.ZodOptional<z.ZodEnum<{
            explicit: "explicit";
            auto: "auto";
            none: "none";
        }>>;
        connectTimeoutMs: z.ZodOptional<z.ZodNumber>;
        maxConcurrent: z.ZodOptional<z.ZodNumber>;
        maxBufferedEvents: z.ZodOptional<z.ZodNumber>;
        maxBufferedBytes: z.ZodOptional<z.ZodNumber>;
        streamIdleTimeoutMs: z.ZodOptional<z.ZodNumber>;
        bodyIdleTimeoutMs: z.ZodOptional<z.ZodNumber>;
        maxEventBytes: z.ZodOptional<z.ZodNumber>;
        maxResponseBytes: z.ZodOptional<z.ZodNumber>;
        contextWindow: z.ZodOptional<z.ZodNumber>;
        maxOutput: z.ZodOptional<z.ZodNumber>;
        retry: z.ZodOptional<z.ZodObject<{
            maxAttempts: z.ZodOptional<z.ZodNumber>;
            statuses: z.ZodOptional<z.ZodArray<z.ZodNumber>>;
            networkErrors: z.ZodOptional<z.ZodBoolean>;
        }, z.core.$loose>>;
    }, z.core.$loose>>;
    providers: z.ZodArray<z.ZodObject<{
        id: z.ZodString;
        enabled: z.ZodOptional<z.ZodBoolean>;
        force: z.ZodOptional<z.ZodBoolean>;
        interfaceType: z.ZodEnum<{
            "openai-chat-completions": "openai-chat-completions";
            "anthropic-messages": "anthropic-messages";
            "openai-responses": "openai-responses";
            "gemini-generate-content": "gemini-generate-content";
        }>;
        displayName: z.ZodOptional<z.ZodString>;
        baseUrl: z.ZodOptional<z.ZodString>;
        path: z.ZodOptional<z.ZodString>;
        query: z.ZodOptional<z.ZodRecord<z.ZodString, z.ZodString>>;
        headers: z.ZodOptional<z.ZodRecord<z.ZodString, z.ZodString>>;
        auth: z.ZodOptional<z.ZodObject<{
            header: z.ZodOptional<z.ZodString>;
            scheme: z.ZodOptional<z.ZodString>;
            env: z.ZodOptional<z.ZodString>;
        }, z.core.$loose>>;
        apiKey: z.ZodOptional<z.ZodString>;
        apiKeyEnv: z.ZodOptional<z.ZodString>;
        caching: z.ZodOptional<z.ZodEnum<{
            explicit: "explicit";
            auto: "auto";
            none: "none";
        }>>;
        includeUsage: z.ZodOptional<z.ZodBoolean>;
        extraBody: z.ZodOptional<z.ZodRecord<z.ZodString, z.ZodUnknown>>;
        toolFields: z.ZodOptional<z.ZodRecord<z.ZodString, z.ZodUnknown>>;
        messageFields: z.ZodOptional<z.ZodRecord<z.ZodString, z.ZodUnknown>>;
        fieldMap: z.ZodOptional<z.ZodRecord<z.ZodString, z.ZodNullable<z.ZodString>>>;
        family: z.ZodOptional<z.ZodString>;
        maxConcurrent: z.ZodOptional<z.ZodNumber>;
        maxBufferedEvents: z.ZodOptional<z.ZodNumber>;
        maxBufferedBytes: z.ZodOptional<z.ZodNumber>;
        streamIdleTimeoutMs: z.ZodOptional<z.ZodNumber>;
        bodyIdleTimeoutMs: z.ZodOptional<z.ZodNumber>;
        maxEventBytes: z.ZodOptional<z.ZodNumber>;
        maxResponseBytes: z.ZodOptional<z.ZodNumber>;
        connectTimeoutMs: z.ZodOptional<z.ZodNumber>;
        retry: z.ZodOptional<z.ZodObject<{
            maxAttempts: z.ZodOptional<z.ZodNumber>;
            statuses: z.ZodOptional<z.ZodArray<z.ZodNumber>>;
            networkErrors: z.ZodOptional<z.ZodBoolean>;
        }, z.core.$loose>>;
        discover: z.ZodOptional<z.ZodObject<{
            path: z.ZodOptional<z.ZodString>;
            readPath: z.ZodOptional<z.ZodString>;
        }, z.core.$loose>>;
        embed: z.ZodOptional<z.ZodObject<{
            path: z.ZodOptional<z.ZodString>;
            readPath: z.ZodOptional<z.ZodString>;
        }, z.core.$loose>>;
        rerank: z.ZodOptional<z.ZodObject<{
            path: z.ZodOptional<z.ZodString>;
            readPath: z.ZodOptional<z.ZodString>;
        }, z.core.$loose>>;
        image: z.ZodOptional<z.ZodObject<{
            path: z.ZodOptional<z.ZodString>;
            readPath: z.ZodOptional<z.ZodString>;
        }, z.core.$loose>>;
        errors: z.ZodOptional<z.ZodRecord<z.ZodString, z.ZodString>>;
        compat: z.ZodOptional<z.ZodObject<{
            systemPrompt: z.ZodOptional<z.ZodEnum<{
                message: "message";
                field: "field";
            }>>;
            maxTokensField: z.ZodOptional<z.ZodString>;
            omitMaxTokens: z.ZodOptional<z.ZodBoolean>;
            toolPairing: z.ZodOptional<z.ZodEnum<{
                error: "error";
                drop: "drop";
            }>>;
            terminalEvent: z.ZodOptional<z.ZodEnum<{
                required: "required";
                optional: "optional";
            }>>;
        }, z.core.$loose>>;
    }, z.core.$loose>>;
    families: z.ZodOptional<z.ZodArray<z.ZodObject<{
        id: z.ZodString;
        force: z.ZodOptional<z.ZodBoolean>;
        match: z.ZodOptional<z.ZodArray<z.ZodString>>;
        provider: z.ZodOptional<z.ZodString>;
        interfaceType: z.ZodOptional<z.ZodEnum<{
            "openai-chat-completions": "openai-chat-completions";
            "anthropic-messages": "anthropic-messages";
            "openai-responses": "openai-responses";
            "gemini-generate-content": "gemini-generate-content";
        }>>;
        baseUrl: z.ZodOptional<z.ZodString>;
        contextWindow: z.ZodOptional<z.ZodNumber>;
        maxOutput: z.ZodOptional<z.ZodNumber>;
        defaults: z.ZodOptional<z.ZodObject<{
            apply: z.ZodOptional<z.ZodNullable<z.ZodBoolean>>;
            temperature: z.ZodOptional<z.ZodNullable<z.ZodNumber>>;
            topP: z.ZodOptional<z.ZodNullable<z.ZodNumber>>;
            topK: z.ZodOptional<z.ZodNullable<z.ZodNumber>>;
            maxTokens: z.ZodOptional<z.ZodNullable<z.ZodNumber>>;
        }, z.core.$loose>>;
        capabilities: z.ZodOptional<z.ZodObject<{
            modalities: z.ZodOptional<z.ZodNullable<z.ZodArray<z.ZodEnum<{
                text: "text";
                image: "image";
                video: "video";
                audio: "audio";
            }>>>>;
            videoQuality: z.ZodOptional<z.ZodNullable<z.ZodRecord<z.ZodString, z.ZodString>>>;
            tools: z.ZodOptional<z.ZodNullable<z.ZodBoolean>>;
            effort: z.ZodOptional<z.ZodNullable<z.ZodUnion<[z.ZodArray<z.ZodString>, z.ZodLiteral<false>]>>>;
            reasoningModes: z.ZodOptional<z.ZodNullable<z.ZodArray<z.ZodEnum<{
                standard: "standard";
                pro: "pro";
            }>>>>;
            serviceTiers: z.ZodOptional<z.ZodNullable<z.ZodArray<z.ZodString>>>;
            unsupportedParams: z.ZodOptional<z.ZodNullable<z.ZodArray<z.ZodString>>>;
            thinking: z.ZodOptional<z.ZodNullable<z.ZodArray<z.ZodEnum<{
                enabled: "enabled";
                disabled: "disabled";
                adaptive: "adaptive";
            }>>>>;
            thinkingStyle: z.ZodOptional<z.ZodNullable<z.ZodEnum<{
                adaptive: "adaptive";
                thinking: "thinking";
                enable_thinking: "enable_thinking";
                effort_only: "effort_only";
                fixed: "fixed";
                extended: "extended";
            }>>>;
            reasoningContent: z.ZodOptional<z.ZodNullable<z.ZodBoolean>>;
            outputConfigEffort: z.ZodOptional<z.ZodNullable<z.ZodBoolean>>;
            responsesEncryptedReplay: z.ZodOptional<z.ZodNullable<z.ZodBoolean>>;
            persistentReasoning: z.ZodOptional<z.ZodNullable<z.ZodBoolean>>;
            background: z.ZodOptional<z.ZodNullable<z.ZodBoolean>>;
            deferLoading: z.ZodOptional<z.ZodNullable<z.ZodBoolean>>;
            parallelToolCalls: z.ZodOptional<z.ZodNullable<z.ZodBoolean>>;
        }, z.core.$loose>>;
        caching: z.ZodOptional<z.ZodEnum<{
            explicit: "explicit";
            auto: "auto";
            none: "none";
        }>>;
        extraBody: z.ZodOptional<z.ZodRecord<z.ZodString, z.ZodUnknown>>;
        toolFields: z.ZodOptional<z.ZodRecord<z.ZodString, z.ZodUnknown>>;
        messageFields: z.ZodOptional<z.ZodRecord<z.ZodString, z.ZodUnknown>>;
        fieldMap: z.ZodOptional<z.ZodRecord<z.ZodString, z.ZodNullable<z.ZodString>>>;
        compat: z.ZodOptional<z.ZodObject<{
            systemPrompt: z.ZodOptional<z.ZodEnum<{
                message: "message";
                field: "field";
            }>>;
            maxTokensField: z.ZodOptional<z.ZodString>;
            omitMaxTokens: z.ZodOptional<z.ZodBoolean>;
            toolPairing: z.ZodOptional<z.ZodEnum<{
                error: "error";
                drop: "drop";
            }>>;
            terminalEvent: z.ZodOptional<z.ZodEnum<{
                required: "required";
                optional: "optional";
            }>>;
        }, z.core.$loose>>;
    }, z.core.$loose>>>;
    models: z.ZodOptional<z.ZodArray<z.ZodObject<{
        id: z.ZodString;
        force: z.ZodOptional<z.ZodBoolean>;
        aliases: z.ZodOptional<z.ZodArray<z.ZodString>>;
        enabled: z.ZodOptional<z.ZodBoolean>;
        provider: z.ZodOptional<z.ZodString>;
        family: z.ZodOptional<z.ZodString>;
        upstream: z.ZodOptional<z.ZodString>;
        interfaceType: z.ZodOptional<z.ZodEnum<{
            "openai-chat-completions": "openai-chat-completions";
            "anthropic-messages": "anthropic-messages";
            "openai-responses": "openai-responses";
            "gemini-generate-content": "gemini-generate-content";
        }>>;
        baseUrl: z.ZodOptional<z.ZodString>;
        contextWindow: z.ZodOptional<z.ZodNumber>;
        maxOutput: z.ZodOptional<z.ZodNumber>;
        defaults: z.ZodOptional<z.ZodObject<{
            apply: z.ZodOptional<z.ZodNullable<z.ZodBoolean>>;
            temperature: z.ZodOptional<z.ZodNullable<z.ZodNumber>>;
            topP: z.ZodOptional<z.ZodNullable<z.ZodNumber>>;
            topK: z.ZodOptional<z.ZodNullable<z.ZodNumber>>;
            maxTokens: z.ZodOptional<z.ZodNullable<z.ZodNumber>>;
        }, z.core.$loose>>;
        capabilities: z.ZodOptional<z.ZodObject<{
            modalities: z.ZodOptional<z.ZodNullable<z.ZodArray<z.ZodEnum<{
                text: "text";
                image: "image";
                video: "video";
                audio: "audio";
            }>>>>;
            videoQuality: z.ZodOptional<z.ZodNullable<z.ZodRecord<z.ZodString, z.ZodString>>>;
            tools: z.ZodOptional<z.ZodNullable<z.ZodBoolean>>;
            effort: z.ZodOptional<z.ZodNullable<z.ZodUnion<[z.ZodArray<z.ZodString>, z.ZodLiteral<false>]>>>;
            reasoningModes: z.ZodOptional<z.ZodNullable<z.ZodArray<z.ZodEnum<{
                standard: "standard";
                pro: "pro";
            }>>>>;
            serviceTiers: z.ZodOptional<z.ZodNullable<z.ZodArray<z.ZodString>>>;
            unsupportedParams: z.ZodOptional<z.ZodNullable<z.ZodArray<z.ZodString>>>;
            thinking: z.ZodOptional<z.ZodNullable<z.ZodArray<z.ZodEnum<{
                enabled: "enabled";
                disabled: "disabled";
                adaptive: "adaptive";
            }>>>>;
            thinkingStyle: z.ZodOptional<z.ZodNullable<z.ZodEnum<{
                adaptive: "adaptive";
                thinking: "thinking";
                enable_thinking: "enable_thinking";
                effort_only: "effort_only";
                fixed: "fixed";
                extended: "extended";
            }>>>;
            reasoningContent: z.ZodOptional<z.ZodNullable<z.ZodBoolean>>;
            outputConfigEffort: z.ZodOptional<z.ZodNullable<z.ZodBoolean>>;
            responsesEncryptedReplay: z.ZodOptional<z.ZodNullable<z.ZodBoolean>>;
            persistentReasoning: z.ZodOptional<z.ZodNullable<z.ZodBoolean>>;
            background: z.ZodOptional<z.ZodNullable<z.ZodBoolean>>;
            deferLoading: z.ZodOptional<z.ZodNullable<z.ZodBoolean>>;
            parallelToolCalls: z.ZodOptional<z.ZodNullable<z.ZodBoolean>>;
        }, z.core.$loose>>;
        caching: z.ZodOptional<z.ZodEnum<{
            explicit: "explicit";
            auto: "auto";
            none: "none";
        }>>;
        extraBody: z.ZodOptional<z.ZodRecord<z.ZodString, z.ZodUnknown>>;
        toolFields: z.ZodOptional<z.ZodRecord<z.ZodString, z.ZodUnknown>>;
        messageFields: z.ZodOptional<z.ZodRecord<z.ZodString, z.ZodUnknown>>;
        fieldMap: z.ZodOptional<z.ZodRecord<z.ZodString, z.ZodNullable<z.ZodString>>>;
        compat: z.ZodOptional<z.ZodObject<{
            systemPrompt: z.ZodOptional<z.ZodEnum<{
                message: "message";
                field: "field";
            }>>;
            maxTokensField: z.ZodOptional<z.ZodString>;
            omitMaxTokens: z.ZodOptional<z.ZodBoolean>;
            toolPairing: z.ZodOptional<z.ZodEnum<{
                error: "error";
                drop: "drop";
            }>>;
            terminalEvent: z.ZodOptional<z.ZodEnum<{
                required: "required";
                optional: "optional";
            }>>;
        }, z.core.$loose>>;
    }, z.core.$loose>>>;
}, z.core.$loose>;
export declare function configJsonSchema(): unknown;
export interface ParsedConfig {
    config?: LLMConfig;
    diagnostics: Diagnostic[];
}
export declare function parseConfig(input: unknown, opts?: CreateOptions): ParsedConfig;
export declare function loadConfig(path: string, opts?: CreateOptions): LLMConfig;
export declare function saveConfigFile(path: string, raw: LLMConfig): void;
export interface EffectiveModel {
    id: string;
    upstream: string;
    provider: ProviderConfig;
    providerId: string;
    force: boolean;
    interfaceType: InterfaceType;
    baseUrl: string;
    path?: string;
    query?: Record<string, string>;
    headers: Record<string, string>;
    auth: {
        header: string;
        scheme: string;
        env?: string;
    };
    apiKey?: string;
    apiKeyEnv?: string;
    caching: 'explicit' | 'auto' | 'none';
    includeUsage: boolean;
    extraBody: Record<string, unknown>;
    toolFields: Record<string, unknown>;
    messageFields: Record<string, unknown>;
    fieldMap: Record<string, string>;
    compat: {
        systemPrompt: 'field' | 'message';
        maxTokensField?: string;
        omitMaxTokens?: boolean;
        toolPairing: 'error' | 'drop';
        terminalEvent: 'required' | 'optional';
    };
    contextWindow: number;
    maxOutput: number;
    defaults: Required<Pick<import('./types.ts').Defaults, 'temperature' | 'topP' | 'topK' | 'maxTokens'>> & import('./types.ts').Defaults;
    capabilities: Capabilities;
    connectTimeoutMs: number;
    streamIdleTimeoutMs: number;
    bodyIdleTimeoutMs: number;
    maxEventBytes: number;
    maxResponseBytes: number;
    maxConcurrent?: number;
    maxBufferedEvents: number;
    maxBufferedBytes: number;
    retry: {
        maxAttempts: number;
        statuses: number[];
        networkErrors: boolean;
    };
    discover?: {
        path?: string;
        readPath?: string;
    };
    errors: Record<string, string>;
    family?: FamilyConfig;
    model?: ModelConfig;
    source: 'model' | 'family' | 'provider' | 'discovered';
    state: 'ok' | 'error';
    diagnostics: Diagnostic[];
}
export declare class ConfigState {
    readonly raw: LLMConfig;
    /** Global diagnostics snapshot; retained as a compatibility alias. */
    readonly diagnostics: Diagnostic[];
    readonly globalDiagnostics: Diagnostic[];
    private viewsCache?;
    private familyDiagnosticsCache?;
    private providerViewsCache?;
    private readonly strictCapabilities;
    constructor(raw: LLMConfig, opts?: CreateOptions);
    private inspectGlobal;
    providers(): ProviderConfig[];
    providerViews(): ProviderView[];
    private familyIndex;
    private modelProviderId;
    private declaredFor;
    private splitAddress;
    private singleProvider;
    /** Provider-level effective config for endpoint discovery, independent of any model entry. */
    providerEffective(providerId: string): EffectiveModel;
    /**
     * Validate family-level settings without relying on a sample model id that
     * matches `family.match`. Regex-only families previously escaped validation
     * because no literal probe could be derived from their pattern.
     */
    familyDiagnostics(): Diagnostic[];
    /**
     * Resolve a discovered candidate as a provider-level draft when no declared
     * family matches its id. Chat can then use the provider defaults instead of
     * requiring a hand-written `families.match` entry for every discovered model.
     */
    resolveDiscovered(providerId: string, candidate: ModelCandidate): EffectiveModel;
    resolve(idOrAddress: string, providerHint?: string): EffectiveModel;
    private strictCapabilityDiagnostics;
    private buildEffective;
    private entryPath;
    views(): ModelView[];
    modelView(id: string, provider?: string): ModelView | undefined;
    describe(): unknown;
}
export declare function toView(effective: EffectiveModel): ModelView;
export declare function redact(value: unknown): unknown;
//# sourceMappingURL=config.d.ts.map