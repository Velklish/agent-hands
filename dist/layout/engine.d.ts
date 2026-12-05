import { type ServerEntry } from './stdio.js';
import { type ResourceOwner } from './content.js';
import { type LayoutRule } from './rule-files.js';
import { type LayoutAdapterRegistry, type LayoutAgentResetAddress, type LayoutTarget } from './adapter.js';
import { type LayoutMcpPolicy, type LayoutDiagnostic } from './mcp-policy.js';
export interface LayoutFile {
    path: string;
    content: string | Uint8Array;
    executable?: boolean;
}
export type LayoutResource = {
    path: string;
    relativePath: string;
    owner: ResourceOwner;
};
export type LayoutNotice = {
    code: 'skipped-supporting-file';
    resource: LayoutResource;
    symbolic: boolean;
};
export declare class LayoutConflictError extends Error {
    readonly output: string;
    readonly first: string | undefined;
    readonly second: string;
    constructor(output: string, first: string | undefined, second: string);
}
export interface LayoutInput<T extends string = LayoutTarget> {
    root: string;
    target: T;
    skills: readonly {
        name: string;
        dirAbs: string;
        source?: string;
    }[];
    sharedDirs?: readonly {
        srcAbs: string;
        source?: string;
    }[];
    subagents: readonly {
        name: string;
        description: string;
        prompt: string;
        model?: string;
        tools?: readonly string[];
        source?: string;
        file?: string;
    }[];
    servers: readonly ServerEntry[];
    rules: readonly LayoutRule[];
    rulesMode?: 'copy' | 'select';
    env?: Readonly<Record<string, string>>;
    scope?: 'all' | 'resources' | 'mcp';
    mcp?: LayoutMcpPolicy;
    supportingFiles?: 'strict' | 'skip-nonregular';
    writeTools?: Readonly<Record<string, {
        source: string;
        write: readonly string[];
    }>>;
}
declare const planBrand: unique symbol;
export interface LayoutPlan<T extends string = LayoutTarget> {
    readonly [planBrand]: true;
    root: string;
    files: readonly LayoutFile[];
    rules?: readonly string[];
    resources: readonly LayoutResource[];
    notices: readonly LayoutNotice[];
    diagnostics: readonly LayoutDiagnostic<T>[];
    mcpFingerprints?: {
        path: string;
        current: Readonly<Record<string, string>>;
        legacy?: Readonly<Record<string, string>>;
    };
    requiredVars?: readonly string[];
    writeTools?: readonly {
        server: string;
        tool: string;
    }[];
}
export interface LayoutMcpKeyAddress {
    readonly section?: string;
    readonly key: string;
}
export interface LayoutState<T extends string = LayoutTarget> {
    target?: T;
    files: Record<string, string>;
    serverKeys?: Record<string, Record<string, string>>;
    createdMcp?: string[];
    mcpKeyAddresses?: Record<string, LayoutMcpKeyAddress>;
    agentResets?: string[];
    agentResetAddress?: LayoutAgentResetAddress;
    agentResetHashes?: Record<string, string>;
}
export interface LayoutResult<T extends string = LayoutTarget> {
    state: LayoutState<T>;
    written: string[];
    updated: string[];
    removed: string[];
    diagnostics: readonly LayoutDiagnostic<T>[];
}
export interface LayoutChangeSet<T extends string = LayoutTarget> {
    readonly writes: readonly (LayoutFile & {
        secure: boolean;
    })[];
    readonly removes: readonly string[];
    readonly state: LayoutState<T>;
    readonly diagnostics: readonly LayoutDiagnostic<T>[];
    assertCurrent(): void;
}
export interface LayoutApplyOptions<T extends string = LayoutTarget> {
    stage?: (changes: LayoutChangeSet<T>) => void | Promise<void>;
    publishOwnership?: (state: LayoutState<T>) => void | Promise<void>;
}
export declare function prepare<T extends string>(value: unknown, registry: LayoutAdapterRegistry<T>): LayoutPlan<T>;
export declare function prepareServers(input: Record<string, unknown>, policy: LayoutMcpPolicy, compatible: (raw: Record<string, unknown>) => Record<string, unknown> | undefined, skip?: boolean): {
    definitions: {
        [k: string]: Record<string, unknown>;
    };
    resolved: {
        [k: string]: Record<string, unknown>;
    };
    literal: Set<string>;
};
export declare function prepareJsonServer(raw: Record<string, unknown>): {
    [k: string]: unknown;
};
export declare function destination(root: string, rel: string): string;
export declare function readHashes(value: unknown): {
    [k: string]: string;
};
export declare function readLayoutState(value: unknown): LayoutState;
export declare function readLayoutState<T extends string>(value: unknown, registry: LayoutAdapterRegistry<T>): LayoutState<T>;
export declare function applyLayout<T extends string = LayoutTarget>(plan: LayoutPlan<T>, previous?: LayoutState<NoInfer<T>>, options?: LayoutApplyOptions<NoInfer<T>>): Promise<LayoutResult<T>>;
export {};
