import { gitRun } from './process.js';
export function childProcessDenied(error) {
    return error instanceof Error && 'code' in error && error.code === 'ERR_ACCESS_DENIED'
        && 'permission' in error && error.permission === 'ChildProcess';
}
export function runGitProbe(args, options) {
    try {
        return gitRun(args, options);
    }
    catch (error) {
        if (!childProcessDenied(error))
            throw error;
        return { status: null, signal: null, pid: 0, stdout: '', stderr: '', output: ['', '', ''], error };
    }
}
