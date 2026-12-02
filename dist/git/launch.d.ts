import { gitRun } from './process.js';
export declare function childProcessDenied(error: unknown): error is Error & {
    code: 'ERR_ACCESS_DENIED';
    permission: 'ChildProcess';
};
export declare function runGitProbe(args: string[], options?: Parameters<typeof gitRun>[1]): ReturnType<typeof gitRun>;
