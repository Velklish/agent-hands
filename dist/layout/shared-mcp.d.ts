import { type LayoutChangeSet, type LayoutInput, type LayoutState } from './engine.js';
import { type LayoutDiagnostic, type LayoutMcpPolicy } from './mcp-policy.js';
export type SharedMcpLayoutInput = Pick<LayoutInput, 'root' | 'servers' | 'env'> & {
    mcp?: Pick<LayoutMcpPolicy, 'placeholders' | 'compatibility' | 'removeEmpty' | 'emitEmpty'> & {
        unowned?: 'refuse' | 'preserve';
    };
};
declare const sharedMcpPlanBrand: unique symbol;
export interface SharedMcpLayoutPlan {
    readonly [sharedMcpPlanBrand]: true;
    readonly root: string;
}
export interface SharedMcpState {
    readonly version: 1;
    readonly target: 'shared-mcp';
    readonly serverKeys: Readonly<Record<string, string>>;
    readonly created: boolean;
}
export type SharedMcpPrevious = {
    kind: 'empty';
} | {
    kind: 'current';
    state: SharedMcpState;
} | {
    kind: 'legacy-claude';
    state: LayoutState;
    unprovenNames?: readonly string[];
};
export interface SharedMcpDiagnostic extends Omit<LayoutDiagnostic, 'code' | 'target' | 'path'> {
    code: LayoutDiagnostic['code'] | 'invalid-ownership' | 'ownership-conflict' | 'stale-output';
    target: 'shared-mcp';
    path: '.mcp.json';
}
export declare class SharedMcpLayoutError extends TypeError {
    readonly diagnostic: SharedMcpDiagnostic;
    constructor(diagnostic: SharedMcpDiagnostic);
}
export interface SharedMcpChangeSet extends Omit<LayoutChangeSet, 'state' | 'diagnostics'> {
    readonly state: SharedMcpState;
    readonly diagnostics: readonly SharedMcpDiagnostic[];
    readonly remainingClaudeState?: LayoutState;
}
export declare function readSharedMcpState(value: unknown): SharedMcpState;
export declare function planSharedMcpLayout(input: SharedMcpLayoutInput): SharedMcpLayoutPlan;
export declare function stageSharedMcpLayout(plan: SharedMcpLayoutPlan, previous: SharedMcpPrevious): Promise<SharedMcpChangeSet>;
export {};
