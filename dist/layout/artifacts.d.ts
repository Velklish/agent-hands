import type { Artifacts, Staged } from './writer.js';
export type LayoutArtifactEntry = Pick<Staged, 'rel' | 'newHash'> & {
    buf: Staged['buf'] | string;
    mode?: Staged['mode'];
};
export interface LayoutArtifactIdentity {
    readonly digest: string;
    readonly target: string;
}
type VerificationConflict = {
    status: 'conflict';
    code: 'address-mismatch' | 'outside-store' | 'broken-link' | 'not-directory' | 'modified-artifact' | 'foreign-artifact-files' | 'unreadable' | 'unverifiable-identity';
};
export type LayoutArtifactVerification = {
    status: 'verified';
    identity: LayoutArtifactIdentity;
    assertCurrent(): void;
} | {
    status: 'missing';
    identity: LayoutArtifactIdentity;
    assertCurrent(): void;
} | {
    status: 'incomplete';
    identity: LayoutArtifactIdentity;
    missing: readonly string[];
    assertCurrent(): void;
} | VerificationConflict;
export type LayoutArtifactRejection = 'broken-link' | 'outside-store' | 'not-directory' | 'foreign-files' | 'modified-artifact' | 'foreign-artifact-files';
export interface LayoutArtifactStoreIdentity {
    readonly path: string;
    readonly dev: string;
    readonly ino: string;
}
export interface LayoutArtifactStore {
    root: string;
    artifacts: string;
    renderer: unknown;
    nestedLinks?: ReadonlySet<string>;
    trustedArtifacts: LayoutArtifactStoreIdentity;
    reject?: (reason: LayoutArtifactRejection, location: string, files?: string[]) => never;
}
export interface ArtifactLayout extends Artifacts {
    prepare(group: string, entries: readonly LayoutArtifactEntry[]): string | null;
    identify(group: string, entries: readonly LayoutArtifactEntry[]): LayoutArtifactIdentity | null;
    verifyPublished(group: string, entries: readonly LayoutArtifactEntry[], target: string): LayoutArtifactVerification;
}
export declare function artifactLayout(groups: readonly string[], store: LayoutArtifactStore): ArtifactLayout;
export declare const artifactGroup: (groups: readonly string[], rel: string) => string | null;
export {};
