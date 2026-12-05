import type { LayoutTarget } from './adapter.js';
export interface LayoutMcpPolicy {
    mode?: 'merge' | 'replace';
    placeholders?: 'native' | 'literal';
    compatibility?: 'strict' | 'report';
    unowned?: 'refuse' | 'preserve' | 'adopt-identical';
    removeEmpty?: 'created' | 'owned-keys' | 'keep';
    emitEmpty?: boolean;
    resetInheritedAgents?: boolean;
    comments?: readonly string[];
    transportReference?: string;
}
export type LayoutDiagnostic<T extends string = LayoutTarget> = {
    code: 'unsupported-fields' | 'unsupported-transport' | 'unresolved-placeholder' | 'invalid-timeout' | 'foreign-server' | 'transport-conflict' | 'invalid-document' | 'edited-server' | 'edited-agent-reset' | 'transport-reference-unavailable';
    target: T;
    path: string;
    server?: string;
    field?: string;
    keys?: readonly string[];
    reason?: string;
};
export declare class LayoutMcpError<T extends string = LayoutTarget> extends TypeError {
    readonly diagnostic: LayoutDiagnostic<T>;
    constructor(message: string, diagnostic: LayoutDiagnostic<T>);
}
export declare function readMcpPolicy(value: unknown): LayoutMcpPolicy;
