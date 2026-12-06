export declare function assertProtectedVolume(files: readonly string[]): void;
export interface StagingRuntime {
    binary: string;
    cwd: string;
    env: NodeJS.ProcessEnv;
    portable?: boolean;
}
export declare function qualifyStagingHelper(): StagingRuntime;
export interface DirectoryIdentity {
    directory: string;
    id: string;
}
export interface PublicationWorkspace extends DirectoryIdentity {
    helper: StagingRuntime;
}
export declare function stageImage(parent: string, ancestor: DirectoryIdentity, workspace: PublicationWorkspace | undefined, value: string | null, mode: number): {
    parentId: string;
    directory: string;
    directoryId: string;
    imageId: string | null;
};
export declare function protectedRename(from: string, to: string, exchange: boolean, anchor: DirectoryIdentity): void;
