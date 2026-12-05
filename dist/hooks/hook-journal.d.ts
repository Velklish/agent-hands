import { type PublicationWorkspace } from './protected-rename.js';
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
type Image = string | null | {
    sha256: string;
};
interface JournalTarget extends Omit<TargetChange, 'before' | 'after' | 'observed'> {
    readonly before: Image;
    readonly after: Image;
    readonly observed?: readonly Image[];
}
export declare const digest: (value: string | null) => {
    sha256: string;
} | null;
export interface Journal {
    readonly version: 1 | 2;
    readonly rootId?: string;
    readonly recoveryDecision?: 'rollback';
    readonly phase: 'staging' | 'pending' | 'committed' | 'aborted' | 'reconciling';
    readonly targets: readonly JournalTarget[];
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
export declare function checkSnapshots(targets: readonly JournalTarget[], direction: 'before' | 'after', terminal?: boolean): void;
export declare function upgradeLegacyTargets(rows: readonly JournalTarget[], rollback: boolean, workspace: PublicationWorkspace): {
    file: string;
    before: {
        sha256: string;
    } | null;
    after: {
        sha256: string;
    } | null;
    physical: PhysicalImages;
}[];
export declare function checkJournalTemporaries(journal: Journal, terminal?: boolean): void;
export declare function cleanJournalTemporaries(journal: Journal): void;
export declare function checkLatest(targets: readonly JournalTarget[]): void;
export declare function applyTargets(journal: Journal, checkpoint?: () => void, workspace?: PublicationWorkspace): void;
export declare function finishReconciliation(journal: Journal, checkpoint?: () => void, workspace?: PublicationWorkspace): void;
export declare function rollbackTargets(journal: Journal, checkpoint?: () => void, workspace?: PublicationWorkspace): void;
export {};
