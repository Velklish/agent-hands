import { realpathSync } from 'node:fs';
import path from 'node:path';
import { fileIdentity, snapshot } from './hook-journal.js';
export class WorkspaceHookVerificationError extends Error {
    code;
    constructor(code, message = code) {
        super(message);
        this.code = code;
    }
}
// Pin existing ancestors as well as file entries. The writer lock can create previously absent directories.
export function hookPreimages(root, base, files, checkLocation) {
    const directories = new Map();
    const ids = files.map(fileIdentity);
    for (const file of files) {
        for (let dir = path.dirname(file); !directories.has(dir); dir = path.dirname(dir)) {
            const id = fileIdentity(dir);
            if (id !== null)
                directories.set(dir, id);
            if (dir === base)
                break;
        }
    }
    const bytes = files.map(snapshot);
    const assertDirectories = () => {
        try {
            checkLocation();
            if (realpathSync(root) === base && [...directories].every(([file, id]) => fileIdentity(file) === id))
                return;
        }
        catch { /* A missing or unreadable preimage is stale as well. */ }
        throw new WorkspaceHookVerificationError('stale-snapshot');
    };
    const assertCurrent = () => {
        assertDirectories();
        try {
            if (files.every((file, i) => fileIdentity(file) === ids[i] && snapshot(file) === bytes[i]))
                return;
        }
        catch { /* Treat an unreadable target as a changed snapshot. */ }
        throw new WorkspaceHookVerificationError('stale-snapshot');
    };
    return { bytes, assertCurrent, assertDirectories };
}
