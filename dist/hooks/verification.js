import { lstatSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { snapshot } from './hook-journal.js';
export class WorkspaceHookVerificationError extends Error {
    code;
    constructor(code, message = code) {
        super(message);
        this.code = code;
    }
}
// Pin existing ancestors as well as file entries. The writer lock can create previously absent directories.
export function hookPreimages(root, base, files, checkLocation) {
    const identities = new Map();
    const identity = (file) => {
        const stat = lstatSync(file, { bigint: true, throwIfNoEntry: false });
        return stat ? `${stat.dev}:${stat.ino}:${stat.birthtimeNs}` : null;
    };
    for (const file of files) {
        identities.set(file, identity(file));
        for (let dir = path.dirname(file); !identities.has(dir); dir = path.dirname(dir)) {
            const id = identity(dir);
            if (id !== null)
                identities.set(dir, id);
            if (dir === base)
                break;
        }
    }
    const bytes = files.map(snapshot);
    const assertCurrent = () => {
        try {
            checkLocation();
            if (realpathSync(root) === base && [...identities].every(([file, id]) => identity(file) === id) &&
                files.every((file, i) => snapshot(file) === bytes[i]))
                return;
        }
        catch { /* A missing or unreadable preimage is stale as well. */ }
        throw new WorkspaceHookVerificationError('stale-snapshot');
    };
    return { bytes, assertCurrent };
}
