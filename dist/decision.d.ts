import type { EffectiveModel } from './config.ts';
import type { DecisionRequest, DecisionResult, InterfaceType } from './types.ts';
export declare function isDecisionInterface(interfaceType: InterfaceType): boolean;
export declare function defaultDecisionPath(interfaceType: InterfaceType): string;
/** Resolve the decision endpoint path, expanding the `{model}` template. */
export declare function decisionPath(effective: EffectiveModel): string;
export declare function validateDecisionRequest(request: unknown): asserts request is DecisionRequest;
export declare function buildDecisionBody(effective: EffectiveModel, request: DecisionRequest): Record<string, unknown>;
export declare function parseDecisionResponse(effective: EffectiveModel, json: unknown, request: DecisionRequest): DecisionResult;
//# sourceMappingURL=decision.d.ts.map