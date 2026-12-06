import { type BigIntStats } from 'node:fs';
export declare function artifactDirectoryAccess(): {
    entry: (parent: number, name: string) => BigIntStats | string | undefined;
    names: (parent: number) => string[];
    openDirectory: (parent: number, name: string) => number;
    openFile: (parent: number, name: string) => number;
    createFile: (parent: number, name: string) => number;
    mkdir(parent: number, name: string, mode: number, existOK?: boolean): void;
    remove(parent: number, name: string, directory: boolean): void;
    publish(staging: number, name: string, store: number, digest: string): boolean;
    close: () => void;
} | undefined;
export type ArtifactDirectoryAccess = NonNullable<ReturnType<typeof artifactDirectoryAccess>>;
