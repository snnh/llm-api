import type { Capabilities, CreateOptions, Diagnostic, FamilyConfig, InterfaceType, LLMConfig, ModelCandidate, ModelConfig, ModelView, ProviderConfig, ProviderView } from './types.ts';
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
        toolImages: 'inline' | 'extract';
        toolErrorField: boolean;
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
    private readonly providerById;
    private readonly providerIndexById;
    private readonly familyById;
    private readonly familyIndexById;
    private readonly modelAddressIndex;
    private readonly modelIndexById;
    private readonly providerIdsByLength;
    private readonly familyMatchCache;
    private readonly resolveCache;
    private readonly providerEffectiveCache;
    private singleProviderCache;
    constructor(raw: LLMConfig, opts?: CreateOptions);
    private inspectGlobal;
    providers(): ProviderConfig[];
    providerViews(): ProviderView[];
    private familyIndex;
    private modelProviderId;
    /** Whether a model id or alias is declared without scanning the models list. */
    hasDeclaredAddress(name: string): boolean;
    private bestFamilyFor;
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
    private resolveUncached;
    private strictCapabilityDiagnostics;
    private buildEffective;
    private entryPath;
    private errorModelView;
    views(): ModelView[];
    modelView(id: string, provider?: string): ModelView | undefined;
    describe(): unknown;
}
export declare function toView(effective: EffectiveModel): ModelView;
//# sourceMappingURL=config.d.ts.map