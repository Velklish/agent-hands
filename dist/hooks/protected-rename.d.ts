declare function darwinStaging(ffi: typeof import('node:ffi')): {
    lib: import("node:ffi").DynamicLibrary;
    functions: import("node:ffi").WrappedFunctionsFromDefinitions<{
        readonly __openat: {
            readonly arguments: readonly ["i32", "pointer", "i32", "u16"];
            readonly return: "i32";
        };
        readonly mkdirat: {
            readonly arguments: readonly ["i32", "pointer", "u16"];
            readonly return: "i32";
        };
        readonly __error: {
            readonly arguments: readonly [];
            readonly return: "pointer";
        };
        readonly unlinkat: {
            readonly arguments: readonly ["i32", "pointer", "i32"];
            readonly return: "i32";
        };
    }>;
    errno: () => number;
} | undefined;
export declare function assertProtectedVolume(files: readonly string[]): void;
export type StagingRuntime = {
    mode: 'portable';
} | {
    mode: 'darwin-arm64';
    access: NonNullable<ReturnType<typeof darwinStaging>>;
} | {
    mode: 'helper';
    binary: string;
    cwd: string;
    env: NodeJS.ProcessEnv;
};
export declare function qualifyStagingHelper(): StagingRuntime;
export interface DirectoryIdentity {
    directory: string;
    id: string;
}
export interface PublicationWorkspace extends DirectoryIdentity {
    helper: StagingRuntime;
}
export interface StagingRequest {
    parent: string;
    ancestor: DirectoryIdentity;
    value: string | null;
    mode: number;
}
export interface StagingPaths {
    parts: string[];
    ancestorIndex: number;
    ancestorId: string;
}
export interface StagingProof {
    parentId: string;
    directory: string;
    directoryId: string;
    imageId: string | null;
    imageSize: number | null;
    imageMode: number | null;
}
export declare function stageImages(requests: readonly StagingRequest[], workspace?: PublicationWorkspace): StagingProof[];
export declare function stageImage(parent: string, ancestor: DirectoryIdentity, workspace: PublicationWorkspace | undefined, value: string | null, mode: number): StagingProof;
export declare function protectedRename(from: string, to: string, exchange: boolean, anchor: DirectoryIdentity): void;
export {};
