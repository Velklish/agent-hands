export declare function assertProtectedVolume(files: readonly string[]): void;
export interface DirectoryIdentity {
    directory: string;
    id: string;
}
export declare function protectedRename(from: string, to: string, exchange: boolean, anchor: DirectoryIdentity): void;
