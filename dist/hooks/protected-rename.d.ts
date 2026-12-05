export declare function assertProtectedVolume(files: readonly string[]): void;
export interface DirectoryIdentity {
    directory: string;
    id: string;
}
export declare function stageImage(parent: string, ancestor: DirectoryIdentity, workspace: DirectoryIdentity | undefined, value: string | null, mode: number): {
    parentId: string;
    directory: string;
    directoryId: string;
    imageId: string | null;
};
export declare function protectedRename(from: string, to: string, exchange: boolean, anchor: DirectoryIdentity): void;
