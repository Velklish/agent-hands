import { lstatSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { snapshot } from './hook-journal.js';

export type WorkspaceHookConflictCode =
  | 'unsupported-target' | 'pending-operation' | 'unsafe-state-location'
  | 'invalid-receipt' | 'invalid-document' | 'unsupported-encoding'
  | 'missing-callback' | 'ambiguous-callback' | 'callback-collision' | 'unreadable-state';

export type WorkspaceHookVerification =
  | {
      status: 'verified' | 'equivalent' | 'released' | 'mismatch';
      encoding: 'canonical' | 'legacy';
      owners: readonly string[];
      released: readonly string[];
      assertCurrent(): void;
    }
  | { status: 'missing-receipt' }
  | { status: 'conflict'; code: WorkspaceHookConflictCode };

export class WorkspaceHookVerificationError extends Error {
  constructor(readonly code: WorkspaceHookConflictCode | 'stale-snapshot', message: string = code) {
    super(message);
  }
}

// Pin existing ancestors as well as file entries. The writer lock can create previously absent directories.
export function hookPreimages(root: string, base: string, files: readonly string[], checkLocation: () => void) {
  const identities = new Map<string,string | null>();
  const identity = (file: string) => {
    const stat = lstatSync(file,{bigint:true,throwIfNoEntry:false});
    return stat ? `${stat.dev}:${stat.ino}:${stat.birthtimeNs}` : null;
  };
  for (const file of files) {
    identities.set(file,identity(file));
    for (let dir = path.dirname(file); !identities.has(dir); dir = path.dirname(dir)) {
      const id = identity(dir);
      if (id !== null) identities.set(dir,id);
      if (dir === base) break;
    }
  }
  const bytes = files.map(snapshot);
  const assertCurrent = () => {
    try {
      checkLocation();
      if (realpathSync(root) === base && [...identities].every(([file,id]) => identity(file) === id) &&
          files.every((file,i) => snapshot(file) === bytes[i])) return;
    } catch { /* A missing or unreadable preimage is stale as well. */ }
    throw new WorkspaceHookVerificationError('stale-snapshot');
  };
  return {bytes,assertCurrent};
}
