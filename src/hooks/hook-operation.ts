import { lstatSync, mkdirSync, realpathSync, unlinkSync } from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import { assertProtectedVolume, qualifyStagingHelper, type StagingRuntime } from './protected-rename.js';
import { sha256, writeAtomic } from '../layout/fs.js';
import { digest, upgradeLegacyTargets, applyTargets, checkJournalTemporaries, cleanJournalTemporaries, checkLatest, checkSnapshots, readHookImage, fileIdentity, journalLimit, newHookJournal, finishReconciliation, parseHookJournal, rollbackTargets, snapshot, type TargetChange } from './hook-journal.js';

export interface OperationScope {
  readonly directory: string;
  readonly root?:string;
  readonly pointers: readonly string[];
  readonly targets: readonly string[];
  readonly checkDirectories?: () => void;
  readonly checkPreimages?: () => void;
  readonly checkLocation?: () => void;
}

export function hookOperationPending(scope: Pick<OperationScope,'directory'|'pointers'>) {
  return snapshot(path.join(scope.directory,'pending.json')) !== null || scope.pointers.some(p => snapshot(p) !== null);
}
export function assertHookOperationIdle(scope: Pick<OperationScope,'directory'|'pointers'>) {
  if (hookOperationPending(scope)) throw new Error('Unfinished hook operation');
}

function workspaceId(scope:OperationScope) {
  const root = scope.root ?? path.dirname(scope.directory);
  const id = fileIdentity(root);
  if (!id || realpathSync(root) !== root) throw new Error('Protected workspace changed');
  return id;
}
function assertRoot(scope:OperationScope,journal:{version:number;rootId?:string}) {
  if (journal.version === 2 && journal.rootId !== workspaceId(scope)) throw new Error('Protected workspace changed');
}
function preflight(scope:OperationScope) {
  assertProtectedVolume([...scope.targets,...scope.pointers,path.join(scope.directory,'pending.json')]);
  const raw = snapshot(path.join(scope.directory,'pending.json'));
  if (raw !== null) {
    const saved = JSON.parse(raw);
    if (saved?.journal) {
      if (JSON.parse(saved.reference).pointers[0] !== scope.pointers[0]) throw new Error('Unfinished hook operation in another workspace');
      assertRoot(scope,saved.journal);
    }
  }
}

const participantDigest = (id:string) => 'json-sha256:'+sha256(JSON.stringify(id));

// Each target may need a forward and a rollback proof. Bound the exact serialized
// shape with maximum-width stat fields and a SHA-256, including terminal phase growth.
function writeJournal(file:string,reference:string,participant:string|undefined,journal:ReturnType<typeof parseHookJournal>,external:readonly ExternalHookChange[] = []) {
  const envelope = {reference,...(typeof participant === 'string' && JSON.parse(reference).participant === undefined && {participantDigest:participantDigest(participant)}),journal};
  const saved = JSON.stringify(envelope);
  const width = '9'.repeat(20);
  const id = width+':'+width+':-'+width;
  const proof = {directory:'.layout-XXXXXX',directoryId:id,from:id,fromHash:'f'.repeat(64)};
  const targets = journal.targets.map(row => {
    const steps = external.filter(step=>step.files.includes(row.file));
    const maxObserved = steps.map(()=>({sha256:'f'.repeat(64)}));
    const retained = steps.some(step=>step.retain?.includes(row.file));
    return {...row,...(steps.length && {observed:maxObserved}),
      ...(retained && Buffer.byteLength(JSON.stringify(row.after)) < Buffer.byteLength(JSON.stringify(maxObserved[0])) && {after:maxObserved[0]}),
      physical:{...row.physical,...(steps.length && {observed:steps.map(()=>id)}),after:id,restored:id,
        forward:proof,undo:proof,ancestor:{up:4096,id}}};
  });
  const reserved = JSON.stringify({...envelope,journal:{...journal,phase:'reconciling',targets}});
  if (Buffer.byteLength(saved) > journalLimit || Buffer.byteLength(reserved) > journalLimit)
    throw new Error('Operation exceeds snapshot limit');
  writeAtomic(file,saved,{mode:0o600});
}

function exclusive<T>(scope: OperationScope, run: (journal:string,helper:StagingRuntime) => T): T {
  const { directory, targets, pointers } = scope;
  if (path.resolve(directory) !== directory || !pointers.length || pointers.length > 32 || targets.length > 32 || !targets.length) throw new Error('Invalid operation scope');
  const files = [...targets,...pointers];
  if (new Set(files).size !== files.length || files.some(p => path.resolve(p) !== p || p === directory || p.startsWith(directory + path.sep))) throw new Error('Overlapping operation scope');
  scope.checkLocation?.();
  preflight(scope);
  const helper = qualifyStagingHelper();
  return withHookStateLock(directory, () => {
    scope.checkLocation?.();
    return run(path.join(directory,'pending.json'),helper);
  });
}

export function withHookStateLock<T>(directory: string, run: () => T, moving = false): T {
  mkdirSync(directory,{ recursive:true, mode:0o700 });
  const stat = lstatSync(directory);
  if (realpathSync(directory) !== directory || !stat.isDirectory() || (process.platform !== 'win32' && ((stat.mode & 0o077) || stat.uid !== process.getuid?.()))) throw new Error('Private operation directory required');
  const lock = path.join(directory,'writer.lock');
  const attr = lstatSync(lock,{ throwIfNoEntry:false });
  if (attr && (!attr.isFile() || attr.nlink !== 1)) throw new Error('Invalid operation lock');
  const db = new DatabaseSync(lock);
  try {
    // The lock database holds no application data. A move must not strand a path-bound SQLite journal.
    if (moving) db.exec('PRAGMA journal_mode=MEMORY');
    db.exec('BEGIN EXCLUSIVE');
    const result = run();
    if (result instanceof Promise) return result.finally(() => db.close()) as T;
    db.close();
    return result;
  } catch (error) { db.close(); throw error; }
}

function reference(scope: OperationScope, file: string, id: string, participant?: string | null, rootId?:string) {
  return JSON.stringify({ id,journal:file,pointers:scope.pointers,targets:scope.targets,participant,rootId });
}
export function withAccountLock<T>(home:string|undefined,scope:OperationScope,run:()=>T):T {
  if (!home) return run();
  preflight(scope);
  const project = path.join(path.dirname(scope.pointers[0]),'transaction');
  return exclusive({...scope,directory:project},() => {
    if (snapshot(path.join(project,'pending.json')) !== null) throw new Error('Unfinished local hook operation');
    return run();
  });
}

function checkReference(scope: OperationScope, file: string, raw: unknown): string {
  if (typeof raw === 'string') {
    let ref: unknown;
    try { ref = JSON.parse(raw); } catch { throw new Error('Invalid operation pointer'); }
    if (ref && typeof ref === 'object' && 'id' in ref && typeof ref.id === 'string' && /^[0-9a-f-]{36}$/.test(ref.id)) {
      const participant = 'participant' in ref ? ref.participant : undefined;
      const rootId = 'rootId' in ref ? ref.rootId : undefined;
      if ((rootId === undefined || (typeof rootId === 'string' && /^\d+:\d+:-?\d+$/.test(rootId))) && (participant === undefined || participant === null || (typeof participant === 'string' && participant.length)) &&
          reference(scope,file,ref.id,participant,rootId) === raw) return raw;
    }
  }
  throw new Error('Recovery scope mismatch');
}

export function findHookOperation(directory: string, pointers: readonly string[]): OperationScope | null {
  const file = path.join(directory,'pending.json');
  const raw = snapshot(file);
  const pointer = pointers.map(snapshot).find(value => value !== null);
  if (raw === null && pointer === undefined) return null;
  try {
    const envelope: unknown = raw === null ? null : JSON.parse(raw);
    const encoded = envelope && typeof envelope === 'object' && 'reference' in envelope ? envelope.reference : pointer;
    if (typeof encoded !== 'string') throw new Error();
    const ref: unknown = JSON.parse(encoded);
    if (!ref || typeof ref !== 'object' || !('pointers' in ref) || !('targets' in ref) || !Array.isArray(ref.pointers) || !Array.isArray(ref.targets) || ![...ref.targets,...ref.pointers].every(p => typeof p === 'string' && path.isAbsolute(p))) throw new Error();
    const scope = { directory,pointers:ref.pointers as string[],targets:ref.targets as string[] };
    checkReference(scope,file,encoded);
    if (pointer !== undefined && pointer !== encoded) {
      // A v1 operation can be interrupted while binding its pointers for upgrade.
      const saved = JSON.parse(encoded), current = JSON.parse(checkReference(scope,file,pointer));
      if (saved.rootId !== undefined || !current.rootId || JSON.stringify({...saved,rootId:current.rootId}) !== pointer) throw new Error();
    }
    return scope;
  } catch { throw new Error('Invalid pending hook operation reference'); }
}

function clear(file: string, reference: string, pointers: readonly string[]) {
  for (const p of pointers) {
    const value = snapshot(p);
    if (value === reference) unlinkSync(p);
    else if (value !== null) throw new Error('Unrecognized operation pointer');
  }
  unlinkSync(file);
}

function orphanPointer(scope:OperationScope, file:string) {
  if (snapshot(file) !== null) return null;
  const refs = scope.pointers.map(snapshot);
  const available = refs.filter(ref=>ref !== null).map(raw=> {
    checkReference(scope,file,raw);
    return JSON.parse(raw) as {id:string;participant?:string|null;rootId?:string};
  });
  if (!available.length) return null;
  const decoded = available.find(ref=>ref.rootId !== undefined) ?? available[0];
  const {rootId} = decoded;
  if (rootId !== undefined && workspaceId(scope) !== rootId) throw new Error('Protected workspace changed');
  const reference = JSON.stringify(decoded);
  if (available.some(ref => JSON.stringify({...ref,rootId:ref.rootId ?? rootId}) !== reference))
    throw new Error('Unrecognized operation pointer');
  return {reference,refs,...decoded};
}
export function inspectOrphanedHookOperation(scope:OperationScope) {
  const orphan = orphanPointer(scope,path.join(scope.directory,'pending.json'));
  return orphan && {id:orphan.id,participant:orphan.participant};
}
interface ReconciliationProof {
  operationId: string;
  participantSha256?: string;
}
function* reconcile(file:string,scope:OperationScope,helper:StagingRuntime,changes:readonly TargetChange[],proof?:ReconciliationProof,peer?:WorkspaceParticipant):Generator<Promise<void>,void> {
    const orphan = orphanPointer(scope,file);
    if (!orphan || changes.some(change => change.observed)) throw new Error('Reconciliation requires a missing journal and surviving operation pointer');
    const {refs,id,participant} = orphan;
    const rootId = orphan.rootId ?? workspaceId(scope);
    const bound = reference(scope,file,id,participant,rootId);
    if (proof && (proof.operationId !== id || participant === undefined)) throw new Error('Reconciliation operation proof does not match');
    if ((peer?.id ?? null) !== (participant ?? null)) throw new Error('Reconciliation requires the original transaction participant');
    const journal = newHookJournal(changes,scope.targets,'reconciling',rootId);
    checkSnapshots(journal.targets,'before');
    const anchor = {helper,directory:scope.root ?? path.dirname(scope.directory),id:journal.rootId!};
    if (peer) {
      if (!peer.verifyReconciliation || !proof?.participantSha256) throw new Error('Reconciliation requires verified participant evidence');
      yield peer.verifyReconciliation(id,proof.participantSha256);
      if (orphanPointer(scope,file)?.reference !== orphan.reference) throw new Error('Reconciliation operation pointer changed');
      checkSnapshots(journal.targets,'before');
    }
    const save = (phase:'reconciling'|'committed') => {
      assertRoot(scope,journal);
      writeJournal(file,bound,peer?.id,{...journal,phase});
    };
    assertRoot(scope,journal);
    for (const [i,pointer] of scope.pointers.entries()) if (refs[i] !== null && refs[i] !== bound)
      writeAtomic(pointer,bound,{mode:0o600});
    save('reconciling');
    scope.pointers.forEach((pointer,i) => { if (refs[i] === null) writeAtomic(pointer,bound,{ mode:0o600 }); });
    finishReconciliation(journal,() => save('reconciling'),anchor);
    save('committed');
    if (peer) yield peer.finish(id,'commit');
    assertRoot(scope,journal);
    cleanJournalTemporaries(journal);
    clear(file,bound,scope.pointers);
}
export function reconcileOrphanedHookOperation(scope:OperationScope,changes:readonly TargetChange[],proof?:ReconciliationProof,peer?:WorkspaceParticipant) {
  return exclusive(scope,(file,helper) => {
    const work = reconcile(file,scope,helper,changes,proof,peer);
    if (peer) return drive(work);
    work.next();
  });
}

export interface ExternalHookChange {
  readonly files: readonly string[];
  readonly retain?: readonly string[];
  readonly run: () => number | null;
  readonly verify: (before: readonly (string | null)[], after: readonly (string | null)[], exit: number | null) => boolean;
  readonly verifyFailure?: (before: readonly (string | null)[], after: readonly (string | null)[]) => boolean;
}

export interface WorkspaceParticipant {
  readonly id: string;
  stage(operationId: string): Promise<void>;
  beforeCommit?(operationId: string): Promise<void>;
  verifyReconciliation?(operationId: string, proofSha256: string): Promise<void>;
  finish(operationId: string, decision: 'commit'|'rollback'): Promise<void>;
}
function* commit(file: string,scope: OperationScope, helper:StagingRuntime, changes: readonly TargetChange[], external: readonly ExternalHookChange[], peer?: WorkspaceParticipant): Generator<Promise<void>,void> {
    const id = randomUUID();
    const rootId = workspaceId(scope);
    const ref = reference(scope,file,id,peer?.id ?? null,rootId);
    assertHookOperationIdle(scope);
    scope.checkPreimages?.();
    let journal = newHookJournal(changes,scope.targets,'staging',rootId);
    const anchor = {helper,directory:scope.root ?? path.dirname(scope.directory),id:journal.rootId!};
    if (changes.some(c => c.observed) || external.length > 4 || external.some(step => !step.files.length || new Set(step.files).size !== step.files.length || step.files.some(f => !scope.targets.includes(f)))) throw new Error('Invalid external step scope');
    checkSnapshots(journal.targets,'before');
    scope.checkPreimages?.();
    const save = (phase: typeof journal.phase) => {
      journal = {...journal,phase};
      assertRoot(scope,journal);
      writeJournal(file,ref,peer?.id,journal,external);
    };
    save('staging');
    for (const p of scope.pointers) writeAtomic(p,ref,{ mode:0o600 });
    try {
      if (peer) {
        yield peer.stage(id);
        scope.checkPreimages?.();
      }
      checkLatest(journal.targets);
      const writes = external.length > 0 || changes.some(row => row.before !== row.after);
      if (writes) save('pending');
      for (const step of external) {
        checkLatest(journal.targets);
        const preimages = step.files.map(readHookImage);
        const before = preimages.map(image => image.bytes);
        const exit = step.run();
        const published = step.files.map(readHookImage);
        const after = published.map(image => image.bytes);
        checkLatest(journal.targets.filter(row => !step.files.includes(row.file)));
        const confirmed = step.verify(before,after,exit);
        if (!confirmed && !(exit !== null && exit !== 0 && step.verifyFailure?.(before,after))) throw new Error('External hook step not confirmed');
        journal = { ...journal,targets:journal.targets.map(row => {
          const i = step.files.indexOf(row.file);
          if (i < 0) return row;
          const id = published[i].id;
          if (before[i] === after[i] && preimages[i].id === id) return row;
          row.physical!.observed.push(id);
          const observed = digest(after[i]);
          return { ...row,observed:[...(row.observed ?? []),observed],after:step.retain?.includes(row.file) ? observed : row.after };
        }) };
        save('pending');
        if (!confirmed) throw new Error('External hook step failed');
      }
      if (writes) applyTargets(journal,() => save('pending'),anchor);
      if (peer?.beforeCommit) yield peer.beforeCommit(id);
      scope.checkDirectories?.();
      if (!writes) scope.checkPreimages?.();
      checkSnapshots(journal.targets,'after');
    } catch (error) {
      // Reload the published checkpoint: an unrecorded external value is never authority for rollback.
      assertRoot(scope,journal);
      const persisted = JSON.parse(snapshot(file)!);
      if (persisted?.reference !== ref || (persisted.participant ?? JSON.parse(ref).participant ?? undefined) !== peer?.id || persisted.journal?.version !== 2)
        throw new Error('Recovery scope mismatch');
      journal = parseHookJournal(JSON.stringify(persisted.journal),scope.targets);
      if (journal.phase !== 'staging') {
        rollbackTargets(journal,() => save('pending'),anchor);
        save('aborted');
      }
      if (peer) yield peer.finish(id,'rollback');
      assertRoot(scope,journal);
      cleanJournalTemporaries(journal);
      clear(file,ref,scope.pointers);
      throw error;
    }
    save('committed');
    if (peer) yield peer.finish(id,'commit');
    assertRoot(scope,journal);
    cleanJournalTemporaries(journal);
    clear(file,ref,scope.pointers);
}
async function drive(steps: Generator<Promise<void>,void>) {
  let step = steps.next();
  while (!step.done) {
    try { await step.value; } catch (err) { step = steps.throw(err); continue; }
    step = steps.next();
  }
}
export function commitHookOperation(scope: OperationScope, changes: readonly TargetChange[], external: readonly ExternalHookChange[] = []) {
  exclusive(scope,(file,helper) => commit(file,scope,helper,changes,external).next());
}
export function commitWithParticipant(scope: OperationScope, changes: readonly TargetChange[], external: readonly ExternalHookChange[], participant: WorkspaceParticipant) {
  if (!participant.id || typeof participant.stage !== 'function' || typeof participant.finish !== 'function') throw new TypeError('Invalid workspace transaction participant');
  return exclusive(scope,(file,helper) => drive(commit(file,scope,helper,changes,external,participant)));
}
function matchesParticipant(envelope:object,version:number,recorded:string|null|undefined,id:string|undefined) {
  if (recorded !== undefined && recorded !== (id ?? null)) return false;
  if (version === 2 && 'participantDigest' in envelope) {
    if (typeof id !== 'string' || typeof envelope.participantDigest !== 'string') return false;
    if (envelope.participantDigest.startsWith('json-sha256:')) return envelope.participantDigest === participantDigest(id);
    // The prerelease hashed raw UTF-8. Its encoding cannot distinguish U+FFFD
    // from an unpaired surrogate, so such a digest cannot prove identity.
    return !Buffer.from(id).toString().includes('\uFFFD') && envelope.participantDigest === sha256(id);
  }
  return ('participant' in envelope ? envelope.participant : version === 2 ? recorded ?? undefined : undefined) === id;
}
function* recover(file:string,scope: OperationScope,helper:StagingRuntime, moved?: { from:string; to:string }, peer?: WorkspaceParticipant): Generator<Promise<void>,void> {
    const raw = snapshot(file);
    if (raw === null) throw new Error('Missing operation journal');
    let envelope: unknown;
    try { envelope = JSON.parse(raw); } catch { throw new Error('Invalid operation journal'); }
    if (!envelope || typeof envelope !== 'object' || !('reference' in envelope) || !('journal' in envelope)) throw new Error('Recovery scope mismatch');
    let reference = checkReference(scope,file,envelope.reference);
    const recorded = JSON.parse(reference) as {id:string;participant?:string|null;rootId?:string};
    if (recorded.rootId !== undefined && recorded.rootId !== workspaceId(scope)) throw new Error('Protected workspace changed');
    let original = parseHookJournal(JSON.stringify(envelope.journal),scope.targets);
    const participant = peer?.id;
    if (!matchesParticipant(envelope,original.version,recorded.participant,participant))
      throw new Error('Recovery requires the original transaction participant');
    const move = (candidate: string) => moved && candidate.startsWith(moved.from + path.sep) ? path.join(moved.to,path.relative(moved.from,candidate)) : candidate;
    const additionalPointers = scope.pointers.map(move).filter(p => !scope.pointers.includes(p));
    const terminal = original.phase === 'committed' || original.phase === 'aborted';
    const boundReference = JSON.stringify({...recorded,rootId:original.rootId ?? workspaceId(scope)});
    const matchesPointer = (raw:string|null) => raw === reference || (!recorded.rootId && raw === boundReference);
    if (moved && (!additionalPointers.length || !additionalPointers.every(p => matchesPointer(snapshot(p)) || (terminal && snapshot(p) === null)))) throw new Error('Moved operation pointer does not match');
    assertRoot(scope,original);
    const pointers = [...scope.pointers,...additionalPointers];
    if (pointers.some(p => { const v = snapshot(p); return v !== null && !matchesPointer(v); })) throw new Error('Unrecognized operation pointer');
    const relocated = original.targets.map(row => ({...row,file:move(row.file)}));
    if (new Set(relocated.map(row => row.file)).size !== relocated.length) throw new Error('Overlapping recovery targets');
    if (original.version === 1 && !terminal) {
      const rollback = original.phase === 'pending';
      const rootId:string = JSON.parse(boundReference).rootId;
      assertRoot(scope,{version:2,rootId});
      const targets = upgradeLegacyTargets(relocated,rollback,{helper,directory:scope.root ?? path.dirname(scope.directory),id:rootId});
      original = {version:2,rootId,phase:'reconciling',...(rollback && {recoveryDecision:'rollback'}),
        targets:targets.map((row,i)=>({...row,file:scope.targets[i]}))};
      assertRoot(scope,original);
      for (const p of pointers) if (snapshot(p) === reference) writeAtomic(p,boundReference,{mode:0o600});
      reference = boundReference;
      writeJournal(file,reference,participant,original);
    }
    const journal = {...original,targets:original.targets.map(row=>({...row,file:move(row.file)}))};
    const save = (phase:typeof journal.phase) => {
      assertRoot(scope,journal);
      writeJournal(file,reference,participant,{...original,phase});
    };
    const anchor = {helper,directory:scope.root ?? path.dirname(scope.directory),id:journal.rootId ?? workspaceId(scope)};
    let decision: 'commit'|'rollback' = journal.phase === 'committed' ? 'commit' : 'rollback';
    checkJournalTemporaries(journal,terminal);
    if (terminal) checkSnapshots(journal.targets,journal.phase === 'committed' ? 'after' : 'before',true);
    else if (journal.phase !== 'staging') {
      if (journal.phase === 'pending') rollbackTargets(journal,() => save('pending'),anchor);
      else {
        finishReconciliation(journal,() => save('reconciling'),anchor);
        decision = 'commit';
      }
      save(decision === 'commit' ? 'committed' : 'aborted');
    }
    assertRoot(scope,journal);
    if (peer) yield peer.finish(recorded.id,journal.recoveryDecision ?? decision);
    assertRoot(scope,journal);
    cleanJournalTemporaries(journal);
    clear(file,reference,[...scope.pointers,...additionalPointers]);
}
export function recoverHookOperation(scope: OperationScope, moved?: { from:string; to:string }) {
  exclusive(scope,(file,helper) => recover(file,scope,helper,moved).next());
}
export function recoverWithParticipant(scope: OperationScope, peer: WorkspaceParticipant) {
  return exclusive(scope,(file,helper) => drive(recover(file,scope,helper,undefined,peer)));
}
