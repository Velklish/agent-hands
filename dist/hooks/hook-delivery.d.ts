import { type HookEntry, type HookTarget } from './hook-plan.js';
import { type TargetChange } from './hook-journal.js';
export interface ManagedHooks {
    readonly target: HookTarget;
    readonly document: string;
    readonly state: string;
    readonly intents: readonly HookEntry[];
    readonly release?: readonly string[];
    readonly restore?: readonly string[];
    readonly ownershipOnly?: boolean;
    readonly expectedState?: string | null;
    readonly reconcile?: boolean;
    readonly legacy?: {
        readonly document: string;
        readonly entries: readonly HookEntry[];
    };
    readonly projectDocument?: (text: string | null, original: string | null) => string | null;
}
export declare function confirmedHookIntents(spec: Pick<ManagedHooks, 'target' | 'document' | 'state'>): HookEntry[];
export declare function inspectHookOwnership(spec: Pick<ManagedHooks, 'target' | 'document' | 'state'>): {
    owners: string[];
    released: string[];
} | null;
export declare function prepareHookDocument(spec: ManagedHooks, document?: string | null, state?: string | null): {
    encoding: "legacy" | "canonical";
    changes: TargetChange[];
    shifted: boolean;
    released: string[];
};
type HookFiles = Pick<ManagedHooks, 'target' | 'document' | 'state'>;
export declare function verifyHookDocument(files: HookFiles, document: string | null, state: string, wanted?: readonly HookEntry[]): {
    readonly status: "released" | "mismatch" | "verified" | "equivalent";
    readonly encoding: "legacy" | "canonical";
    readonly owners: string[];
    readonly released: string[];
};
export {};
