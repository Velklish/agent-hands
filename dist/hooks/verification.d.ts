export type WorkspaceHookConflictCode = 'unsupported-target' | 'pending-operation' | 'unsafe-state-location' | 'invalid-receipt' | 'invalid-document' | 'unsupported-encoding' | 'missing-callback' | 'ambiguous-callback' | 'callback-collision' | 'unreadable-state';
export type WorkspaceHookVerification = {
    status: 'verified' | 'equivalent' | 'released' | 'mismatch';
    encoding: 'canonical' | 'legacy';
    owners: readonly string[];
    released: readonly string[];
    assertCurrent(): void;
} | {
    status: 'missing-receipt';
} | {
    status: 'conflict';
    code: WorkspaceHookConflictCode;
};
export declare class WorkspaceHookVerificationError extends Error {
    readonly code: WorkspaceHookConflictCode | 'stale-snapshot';
    constructor(code: WorkspaceHookConflictCode | 'stale-snapshot', message?: string);
}
export declare function hookPreimages(root: string, base: string, files: readonly string[], checkLocation: () => void): {
    bytes: (string | null)[];
    assertCurrent: () => void;
    assertDirectories: () => void;
};
