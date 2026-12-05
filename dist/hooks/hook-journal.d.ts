import { type DirectoryIdentity } from './protected-rename.js';
type Identity = string | null;
interface Publication {
    directory: string;
    directoryId: string;
    from: Identity;
    fromHash: string | null;
}
interface PhysicalImages {
    forward?: Publication;
    undo?: Publication;
    before: Identity;
    after?: Identity;
    restored?: Identity;
    observed: Identity[];
    ancestor: {
        up: number;
        id: string;
    };
}
export declare function fileIdentity(file: string): Identity;
export interface TargetChange {
    readonly file: string;
    readonly before: string | null;
    readonly after: string | null;
    readonly observed?: readonly (string | null)[];
    readonly physical?: PhysicalImages;
}
export interface Journal {
    readonly version: 1 | 2;
    readonly rootId?: string;
    readonly recoveryDecision?: 'rollback';
    readonly phase: 'staging' | 'pending' | 'committed' | 'aborted' | 'reconciling';
    readonly targets: readonly TargetChange[];
}
export declare const journalLimit: number;
export declare class UnsafeHookPathError extends Error {
    constructor(message?: string);
}
export declare function snapshot(file: string): string | null;
export declare function newHookJournal(changes: readonly TargetChange[], allowed: readonly string[], phase: Journal['phase'], rootId: string): Journal;
export declare function parseHookJournal(raw: string, allowed: readonly string[]): Journal;
export declare function readHookImage(file: string): {
    bytes: string | null;
    id: Identity;
};
export declare function checkSnapshots(targets: readonly TargetChange[], direction: 'before' | 'after', terminal?: boolean): void;
export declare function checkJournalTemporaries(journal: Journal, terminal?: boolean): void;
export declare function cleanJournalTemporaries(journal: Journal): void;
export declare function checkLatest(targets: readonly TargetChange[]): void;
export declare function applyTargets(journal: Journal, checkpoint?: () => void, workspace?: DirectoryIdentity): void;
export declare function finishReconciliation(journal: Journal, checkpoint?: () => void, workspace?: DirectoryIdentity): void;
export declare function rollbackTargets(journal: Journal, checkpoint?: () => void, workspace?: DirectoryIdentity): void;
export {};
