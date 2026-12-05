import { realpathSync } from 'node:fs';
import path from 'node:path';
import { fileIdentity, snapshot } from './hook-journal.js';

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
  const directories = new Map<string,string>();
  const ids = files.map(fileIdentity);
  for (const file of files) {
    for (let dir = path.dirname(file); !directories.has(dir); dir = path.dirname(dir)) {
      const id = fileIdentity(dir);
      if (id !== null) directories.set(dir,id);
      if (dir === base) break;
    }
  }
  const bytes = files.map(snapshot);
  const assertDirectories = () => {
    try {
      checkLocation();
      if (realpathSync(root) === base && [...directories].every(([file,id]) => fileIdentity(file) === id)) return;
    } catch { /* A missing or unreadable preimage is stale as well. */ }
    throw new WorkspaceHookVerificationError('stale-snapshot');
  };
  const assertCurrent = () => {
    assertDirectories();
    try {
      if (files.every((file,i) => fileIdentity(file) === ids[i] && snapshot(file) === bytes[i])) return;
    } catch { /* Treat an unreadable target as a changed snapshot. */ }
    throw new WorkspaceHookVerificationError('stale-snapshot');
  };
  return {bytes,assertCurrent,assertDirectories};
}
