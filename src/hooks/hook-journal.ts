import { lstatSync, readFileSync, realpathSync, unlinkSync } from 'node:fs';
import path from 'node:path';
import { writeAtomic } from '../layout/fs.js';

type Identity = string | null;
interface PhysicalImages {
  before: Identity;
  after?: Identity;
  restored?: Identity;
  observed: Identity[];
  temporary?: string;
  ancestor: {up:number; id:string};
}
export function fileIdentity(file: string): Identity {
  const stat = lstatSync(file,{bigint:true,throwIfNoEntry:false});
  return stat ? `${stat.dev}:${stat.ino}:${stat.birthtimeNs}` : null;
}

function ancestor(file: string) {
  let directory = path.dirname(file);
  let up = 0;
  let id;
  while ((id = fileIdentity(directory)) === null) {
    directory = path.dirname(directory);
    up++;
  }
  return {up,id};
}
export interface TargetChange { readonly file: string; readonly before: string | null; readonly after: string | null; readonly observed?: readonly (string | null)[]; readonly physical?: PhysicalImages }
export interface Journal { readonly version: 1 | 2; readonly phase: 'staging' | 'pending' | 'committed' | 'aborted' | 'reconciling'; readonly targets: readonly TargetChange[] }
const limit = 4 * 1024 * 1024;
const text = (v: unknown): v is string | null => v === null || (typeof v === 'string' && Buffer.byteLength(v) <= limit && Buffer.from(v).toString() === v);
const invalid = (): never => { throw new Error('Invalid protected operation'); };

export class UnsafeHookPathError extends Error {
  constructor(message = 'Invalid protected operation') { super(message); }
}

function safePath(file: string) {
  if (!path.isAbsolute(file) || path.normalize(file) !== file || path.basename(file) === '') throw new UnsafeHookPathError();
  let parent = path.dirname(file);
  while (!lstatSync(parent,{ throwIfNoEntry: false })) parent = path.dirname(parent);
  if (realpathSync(parent) !== parent) throw new UnsafeHookPathError();
}

export function snapshot(file: string): string | null {
  safePath(file);
  const stat = lstatSync(file,{ throwIfNoEntry: false });
  if (!stat) return null;
  if (!stat.isFile() || stat.nlink !== 1) throw new UnsafeHookPathError();
  if (stat.size > limit) return invalid();
  const bytes = readFileSync(file);
  const value = bytes.toString();
  if (!Buffer.from(value).equals(bytes)) return invalid();
  return value;
}

function physicalImages(value: unknown, before: string|null, after: string|null, observed: readonly (string|null)[]): PhysicalImages {
  const id = (v: unknown): v is string => typeof v === 'string' && /^\d+:\d+:-?\d+$/.test(v);
  const matches = (key: unknown, bytes: string|null) => bytes === null ? key === null : id(key);
  if (!value || typeof value !== 'object' || !('before' in value) || !matches(value.before,before) ||
      ('after' in value && !matches(value.after,after)) || ('restored' in value && !matches(value.restored,before)) ||
      !('observed' in value) || !Array.isArray(value.observed) || value.observed.length !== observed.length ||
      !value.observed.every((key,i) => matches(key,observed[i])) || !('ancestor' in value)) return invalid();
  if ('temporary' in value && (typeof value.temporary !== 'string' || !/^\.layout-[0-9a-f-]{36}$/.test(value.temporary))) return invalid();
  const a = value.ancestor;
  if (!a || typeof a !== 'object' || !('up' in a) || typeof a.up !== 'number' || !Number.isSafeInteger(a.up) ||
      a.up < 0 || a.up > 4096 || !('id' in a) || !id(a.id)) return invalid();
  return value as PhysicalImages;
}

export function newHookJournal(changes: readonly TargetChange[], allowed: readonly string[], phase: Journal['phase']) {
  const targets = changes.map(row => ({...row,physical:{before:fileIdentity(row.file),ancestor:ancestor(row.file),observed:[]}}));
  return parseHookJournal(JSON.stringify({version:2,phase,targets}),allowed);
}

export function parseHookJournal(raw: string, allowed: readonly string[]): Journal {
  if (Buffer.byteLength(raw) > 32 * limit || allowed.length === 0 || allowed.length > 32 || new Set(allowed).size !== allowed.length) return invalid();
  let doc: unknown;
  try { doc = JSON.parse(raw); } catch { return invalid(); }
  if (!doc || typeof doc !== 'object' || !('version' in doc) || (doc.version !== 1 && doc.version !== 2) || !('phase' in doc) || (!(doc.version === 2 && doc.phase === 'staging') && doc.phase !== 'pending' && doc.phase !== 'committed' && doc.phase !== 'aborted' && doc.phase !== 'reconciling') || !('targets' in doc) || !Array.isArray(doc.targets) || doc.targets.length !== allowed.length) return invalid();
  const {version} = doc;
  const targets = doc.targets.map((row: unknown,i): TargetChange => {
    if (!row || typeof row !== 'object' || !('file' in row) || row.file !== allowed[i] || !('before' in row) || !text(row.before) || !('after' in row) || !text(row.after)) return invalid();
    safePath(allowed[i]);
    const observed = 'observed' in row ? row.observed : [];
    if (!Array.isArray(observed) || observed.length > 4 || !observed.every(text)) return invalid();
    const physical = version === 2 ? physicalImages('physical' in row ? row.physical : null,row.before,row.after,observed) : undefined;
    return { ...(physical && {physical}),file:allowed[i], before:row.before, after:row.after, ...(observed.length ? { observed } : {}) };
  });
  return { version, phase:doc.phase, targets };
}

function currentImage(row: TargetChange) {
  if (row.physical) {
    let directory = path.dirname(row.file);
    for (let i=0;i<row.physical.ancestor.up;i++) directory = path.dirname(directory);
    if (fileIdentity(directory) !== row.physical.ancestor.id) throw new Error('Protected target changed');
  }
  return readHookImage(row.file);
}

export function readHookImage(file: string) {
  const id = fileIdentity(file), bytes = snapshot(file);
  if (fileIdentity(file) !== id) throw new Error('Protected target changed');
  return {bytes,id};
}

function isImage(row: TargetChange, current: ReturnType<typeof currentImage>, direction: 'before'|'after') {
  if (current.bytes !== row[direction]) return false;
  const p = row.physical;
  if (!p) return true;
  if (direction === 'before') return current.id === p.before || current.id === p.restored;
  if (p.after !== undefined) return current.id === p.after;
  if (row.observed?.length) return current.bytes === row.observed.at(-1) && current.id === p.observed.at(-1);
  return row.before === row.after && current.id === p.before;
}
export function checkSnapshots(targets: readonly TargetChange[], direction: 'before' | 'after') {
  for (const row of targets) if (!isImage(row,currentImage(row),direction)) throw new Error('Protected target changed');
}

function writeTarget(row: TargetChange, direction: 'before'|'after', checkpoint: (() => void)|undefined, check: () => void) {
  const value = row[direction];
  const record = (temporary?: string) => {
    check();
    if (row.physical) {
      if (!checkpoint) throw new Error('Missing publication checkpoint');
      const id = temporary === undefined ? null : fileIdentity(temporary);
      if (temporary && id === null) throw new Error('Prepared hook file disappeared');
      row.physical[direction === 'after' ? 'after' : 'restored'] = id;
      row.physical.temporary = temporary && path.basename(temporary);
      row.physical.ancestor = ancestor(row.file);
      checkpoint();
      if (temporary) {
        const staged = readHookImage(temporary);
        if (staged.id !== id || staged.bytes !== value) throw new Error('Prepared hook file changed');
      }
      check();
    }
  };
  if (value === null) { record(); unlinkSync(row.file); }
  else writeAtomic(row.file,value,{mode:(lstatSync(row.file,{throwIfNoEntry:false})?.mode ?? 0o600) & 0o777,beforePublish:record});
}

// A crash can land after the identity checkpoint and before rename. Remove only our staged inode.
export function cleanJournalTemporaries(journal: Journal) {
  for (const row of journal.targets) {
    const p = row.physical;
    if (!p?.temporary) continue;
    const file = path.join(path.dirname(row.file),p.temporary);
    safePath(file);
    const id = fileIdentity(file);
    if (id !== null && (id === p.restored || id === p.after)) unlinkSync(file);
  }
}

function latestMatches(row: TargetChange, current: ReturnType<typeof currentImage>) {
  if (!row.observed?.length) return isImage(row,current,'before');
  return current.bytes === row.observed.at(-1) && (!row.physical || current.id === row.physical.observed.at(-1));
}
export function checkLatest(targets: readonly TargetChange[]) {
  for (const row of targets) if (!latestMatches(row,currentImage(row))) throw new Error('Protected target changed');
}

export function applyTargets(journal: Journal, checkpoint?: () => void) {
  if (journal.phase !== 'pending') throw new Error('Operation is terminal');
  checkLatest(journal.targets);
  for (const row of journal.targets) {
    if ((row.observed?.length ? row.observed.at(-1) : row.before) !== row.after)
      writeTarget(row,'after',checkpoint,() => checkLatest([row]));
  }
  checkSnapshots(journal.targets,'after');
}

export function finishReconciliation(journal: Journal, checkpoint?: () => void) {
  if (journal.phase !== 'reconciling') throw new Error('Operation is not a reconciliation');
  const pending = (row: TargetChange) => {
    const current = currentImage(row);
    if (isImage(row,current,'after')) return false;
    if (!isImage(row,current,'before')) throw new Error('Protected target has an unrecognized value');
    return true;
  };
  journal.targets.forEach(pending);
  cleanJournalTemporaries(journal);
  for (const row of journal.targets) if (pending(row))
    writeTarget(row,'after',checkpoint,() => checkSnapshots([row],'before'));
  checkSnapshots(journal.targets,'after');
}

export function rollbackTargets(journal: Journal, checkpoint?: () => void) {
  if (journal.phase !== 'pending') throw new Error('Operation is terminal');
  const pending = (row: TargetChange) => {
    const current = currentImage(row);
    if (isImage(row,current,'before')) return false;
    const observed = row.observed?.some((bytes,i) => bytes === current.bytes && (!row.physical || row.physical.observed[i] === current.id));
    if (!isImage(row,current,'after') && !observed) throw new Error('Protected target has an unrecognized value');
    return true;
  };
  journal.targets.forEach(pending);
  cleanJournalTemporaries(journal);
  for (const row of [...journal.targets].reverse()) if (pending(row))
    writeTarget(row,'before',checkpoint,() => { if (!pending(row)) throw new Error('Protected target changed'); });
  checkSnapshots(journal.targets,'before');
}
