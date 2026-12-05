import {
  closeSync, constants, existsSync, fstatSync, lstatSync, openSync, readFileSync, readdirSync,
  realpathSync, mkdirSync, mkdtempSync, writeFileSync, chmodSync, renameSync, rmdirSync, type BigIntStats,
} from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { sha256, toPosix, isInside, isInnerRelPath, switchDirectoryBinding, sealSnapshot, removeTemporarySnapshot } from './fs.js';
import type { Artifacts, OutputMutations, Ownership, Staged } from './writer.js';

export type LayoutArtifactEntry = Pick<Staged, 'rel' | 'newHash'> & {
  buf: Staged['buf'] | string;
  mode?: Staged['mode'];
};
export interface LayoutArtifactIdentity {
  readonly digest: string;
  readonly target: string;
}
type VerificationConflict = {
  status: 'conflict';
  code: 'address-mismatch' | 'outside-store' | 'broken-link' | 'not-directory'
    | 'modified-artifact' | 'foreign-artifact-files' | 'unreadable' | 'unverifiable-identity';
};
export type LayoutArtifactVerification =
  | { status: 'verified'; identity: LayoutArtifactIdentity; assertCurrent(): void }
  | { status: 'missing'; identity: LayoutArtifactIdentity; assertCurrent(): void }
  | { status: 'incomplete'; identity: LayoutArtifactIdentity; missing: readonly string[]; assertCurrent(): void }
  | VerificationConflict;
export type LayoutArtifactRejection = 'broken-link' | 'outside-store' | 'not-directory'
  | 'foreign-files' | 'modified-artifact' | 'foreign-artifact-files';
export interface LayoutArtifactStore {
  root: string; artifacts: string; renderer: unknown; nestedLinks?: ReadonlySet<string>;
  reject?: (reason: LayoutArtifactRejection, location: string, files?: string[]) => never;
}
export interface ArtifactLayout extends Artifacts {
  prepare(group: string, entries: readonly LayoutArtifactEntry[]): string | null;
  identify(group: string, entries: readonly LayoutArtifactEntry[]): LayoutArtifactIdentity | null;
  verifyPublished(group: string, entries: readonly LayoutArtifactEntry[], target: string): LayoutArtifactVerification;
}
type Store = LayoutArtifactStore & Required<Pick<LayoutArtifactStore, 'reject'>>;
type Row = [rel: string, hash: string, mode: number];
type PlannedArtifact = { identity: LayoutArtifactIdentity; entries: LayoutArtifactEntry[]; rows: Row[]; parents: Set<string> };
type StorePath = { location: string; boundary: string };
type StoreDirectory = { location: string; ancestry: string[]; exists: boolean };
type PublishedArtifact = { target: string; absoluteTarget: string; assertCurrent(): void };
type Inspection = VerificationConflict
  | { status: 'missing'; scope: StoreDirectory }
  | { status: 'verified' | 'incomplete'; scope: StoreDirectory; preimages: Map<string, string>; missing: string[] };
type ConflictCode = VerificationConflict['code'];

const conflict = (code: ConflictCode): VerificationConflict => ({ status: 'conflict', code });
const errno = (error: unknown) => (error as NodeJS.ErrnoException).code;
const stats = { bigint: true, throwIfNoEntry: false } as const;
const entryId = (stat: BigIntStats) => `${stat.dev}:${stat.ino}`;
const preimage = (stat: BigIntStats) => `${entryId(stat)}:${stat.mode}:${stat.size}:${stat.nlink}:${stat.mtimeNs}:${stat.ctimeNs}`;
const execBits = 0o111;

function filesIn(dir: string, prefix = ''): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) return filesIn(path.join(dir, entry.name), rel);
    return [rel];
  });
}

function validateOld(root: string, group: string, old: Ownership, store: Store) {
  const dir = path.join(root, group);
  let stat;
  try { stat = lstatSync(dir); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false; throw error; }
  if (stat.isSymbolicLink()) {
    if (!existsSync(dir)) store.reject('broken-link', group);
    if (!isInside(store.root, dir)) store.reject('outside-store', group);
  } else if (!stat.isDirectory()) store.reject('not-directory', group);
  const files = filesIn(dir).flatMap((rel) => {
    const file = path.join(dir, rel);
    if (!store.nestedLinks?.has(`${group}/${rel}`) || !lstatSync(file).isSymbolicLink()) return [rel];
    if (!existsSync(file) || !isInside(store.root, file)) store.reject('outside-store', `${group}/${rel}`);
    return filesIn(file, rel);
  });
  const changed = files.filter((rel) => {
    const file = path.join(dir, rel);
    return !lstatSync(file).isFile() || old.files[`${group}/${rel}`] !== sha256(readFileSync(file));
  });
  if (changed.length) store.reject('foreign-files', group, changed);
  return true;
}

function planArtifact(group: string, entries: readonly LayoutArtifactEntry[], select: Artifacts['group'],
  store: LayoutArtifactStore): PlannedArtifact | null {
  const selected = entries.filter(entry => {
    if (typeof entry?.rel !== 'string') throw new TypeError(`Invalid staged artifact: ${group}`);
    return select(entry.rel) === group;
  }).sort((a, b) => a.rel.localeCompare(b.rel));
  if (!selected.length) return null;
  const files = new Set<string>();
  const parents = new Set<string>();
  const rows: Row[] = selected.map(({ rel, newHash, mode, buf }) => {
    const relative = rel.slice(group.length + 1);
    const name = path.posix.normalize('/' + toPosix(relative)).slice(1);
    if (!isInnerRelPath(rel) || /\0/.test(relative) || !name || name.endsWith('/')
      || (process.platform === 'win32' && relative.includes(':')) || files.has(name)
      || (mode != null && (!Number.isSafeInteger(mode) || mode < 0))
      || (typeof buf !== 'string' && !Buffer.isBuffer(buf)) || sha256(buf) !== newHash)
      throw new TypeError(`Invalid staged artifact: ${group}`);
    files.add(name);
    for (let parent = path.posix.dirname(name); parent !== '.'; parent = path.posix.dirname(parent)) parents.add(parent);
    return [name, newHash, mode ?? 0];
  });
  if (rows.some(([name]) => parents.has(name))) throw new TypeError(`Invalid staged artifact: ${group}`);
  // The digest keeps the original relative spelling and stable localeCompare order from v0.3.0.
  const digest = sha256(JSON.stringify([store.renderer, selected.map(({ rel, newHash, mode }) => [
    rel.slice(group.length + 1), newHash, mode ?? 0,
  ])]));
  return { identity: Object.freeze({ digest, target: path.join(store.artifacts, digest) }), entries: selected, rows, parents };
}

function storePath(store: LayoutArtifactStore): StorePath {
  const location = path.resolve(store.artifacts);
  const root = path.resolve(store.root);
  // The legacy checkout store and artifact store can be siblings. Resolve aliases above
  // their shared boundary, then require physical directories for the artifact store path.
  let boundary = path.dirname(location);
  while (path.relative(boundary, root) !== '' && !inside(boundary, root)) {
    const parent = path.dirname(boundary);
    if (parent === boundary) break;
    boundary = parent;
  }
  return { location, boundary };
}

function locateStore({ location, boundary }: StorePath, aboveBoundary = false): StoreDirectory | VerificationConflict {
  const parentPath = path.dirname(location);
  const atBoundary = location === boundary;
  const parent = atBoundary ? undefined : locateStore({ location: parentPath, boundary });
  if (parent && 'status' in parent) return parent;
  const candidate = parent ? path.join(parent.location, path.basename(location)) : location;
  if (parent && !parent.exists) return { ...parent, location: candidate };
  const entry = lstatSync(candidate, stats);
  if (!entry) {
    if (parent) return { ...parent, location: candidate, exists: false };
    if (parentPath === location) return conflict('unreadable');
    const above = locateStore({ location: parentPath, boundary: parentPath }, true);
    if ('status' in above) return above;
    return { ...above, location: path.join(above.location, path.basename(location)), exists: false };
  }
  const physical = entry.isSymbolicLink() ? linkTarget(candidate) : realpathSync(candidate);
  if (typeof physical !== 'string') return physical;
  if ((!aboveBoundary && entry.isSymbolicLink()) || (parent && path.relative(candidate, physical) !== ''))
    return conflict('outside-store');
  const directory = lstatSync(physical, stats);
  if (!directory?.isDirectory()) return conflict('not-directory');
  if (!entry.isSymbolicLink() && entryId(entry) !== entryId(directory)) return conflict('unverifiable-identity');
  return { location: physical, ancestry: [...(parent?.ancestry ?? []), entryId(directory)], exists: true };
}

function inside(directory: string, file: string) {
  const relative = path.relative(directory, file);
  return relative !== '' && !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`);
}

function linkTarget(file: string): string | VerificationConflict {
  try { return realpathSync(file); }
  catch (error) {
    if (['ELOOP', 'ENOENT', 'ENOTDIR'].includes(errno(error) ?? '')) return conflict('broken-link');
    throw error;
  }
}

function linkConflict(file: string, scope: StoreDirectory): ConflictCode {
  const target = linkTarget(file);
  if (typeof target !== 'string') return target.code;
  return inside(scope.location, target) ? 'modified-artifact' : 'outside-store';
}

function matchesFile(file: string, before: BigIntStats, [rel, hash, mode]: Row) {
  if (!before.isFile() || before.nlink !== 1n) return false;
  if (path.relative(file, realpathSync(file)) !== '') return false;
  if (process.platform !== 'win32') {
    // sealSnapshot preserves the mode of .git entries and seals everything else.
    const expected = rel.split('/').includes('.git') ? mode & execBits : (mode & execBits) ? execBits : 0;
    if ((Number(before.mode) & execBits) !== expected) return false;
  }
  const flags = process.platform === 'win32' ? constants.O_RDONLY : constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
  const fd = openSync(file, flags);
  try {
    return preimage(fstatSync(fd, { bigint: true })) === preimage(before)
      && sha256(readFileSync(fd)) === hash
      && preimage(fstatSync(fd, { bigint: true })) === preimage(before)
      && preimage(lstatSync(file, { bigint: true })) === preimage(before);
  } finally { closeSync(fd); }
}

function inspectContents(plan: PlannedArtifact, physical: string, entry: BigIntStats, scope: StoreDirectory): Inspection {
  if (entry.isSymbolicLink()) return conflict(linkConflict(physical, scope));
  if (!entry.isDirectory()) return conflict('not-directory');
  const pending = new Map(plan.rows.map(row => [row[0], row]));
  const preimages = new Map<string, string>();
  const visit = (dir: string, parent: string, before: BigIntStats): ConflictCode | undefined => {
    if (path.relative(dir, realpathSync(dir)) !== '') return 'outside-store';
    preimages.set(parent, preimage(before));
    for (const name of readdirSync(dir).sort()) {
      const rel = parent ? `${parent}/${name}` : name;
      const file = path.join(dir, name);
      const current = lstatSync(file, { bigint: true });
      const row = pending.get(rel);
      if (!row && !plan.parents.has(rel)) return 'foreign-artifact-files';
      if (current.isSymbolicLink()) return linkConflict(file, scope);
      if (row) {
        if (!matchesFile(file, current, row)) return 'modified-artifact';
        preimages.set(rel, preimage(current));
        pending.delete(rel);
      } else {
        if (!current.isDirectory()) return 'modified-artifact';
        const issue = visit(file, rel, current);
        if (issue) return issue;
      }
    }
    if (preimage(lstatSync(dir, { bigint: true })) !== preimage(before)) return 'unverifiable-identity';
  };
  const issue = visit(physical, '', entry);
  if (issue) return conflict(issue);
  const missing = [...pending.keys()];
  return { status: missing.length ? 'incomplete' : 'verified', scope, preimages, missing };
}

function inspect(plan: PlannedArtifact, target: string, store: StorePath): Inspection {
  try {
    const scope = locateStore(store);
    if ('status' in scope) return scope;
    const physical = path.join(scope.location, plan.identity.digest);
    const expected = path.join(store.location, plan.identity.digest);
    if (target !== expected && target !== physical)
      return conflict(inside(store.location, target) || inside(scope.location, target) ? 'address-mismatch' : 'outside-store');
    const entry = scope.exists ? lstatSync(physical, stats) : undefined;
    const result: Inspection = entry ? inspectContents(plan, physical, entry, scope) : { status: 'missing', scope };
    if (!isDeepStrictEqual(locateStore(store), scope)) return conflict('unverifiable-identity');
    return result;
  } catch (error) {
    if (errno(error) === 'ELOOP') return conflict('broken-link');
    if (errno(error) === 'ENOTDIR') return conflict('not-directory');
    return conflict('unreadable');
  }
}

function checkPublication(plan: PlannedArtifact, store: Store, paths: StorePath) {
  const result = inspect(plan, path.join(paths.location, plan.identity.digest), paths);
  const target = plan.identity.target;
  if (result.status === 'conflict') {
    switch (result.code) {
      case 'broken-link': case 'outside-store': case 'not-directory': case 'foreign-artifact-files':
        return store.reject(result.code, target);
      default: return store.reject('modified-artifact', target);
    }
  }
  if (result.status === 'incomplete') return store.reject('modified-artifact', target);
  return result;
}

function publish(plan: PlannedArtifact, store: Store, paths: StorePath): PublishedArtifact {
  const target = plan.identity.target;
  const published = (before: Inspection): PublishedArtifact => ({
    target, absoluteTarget: path.join(paths.location, plan.identity.digest),
    assertCurrent() {
      if (!isDeepStrictEqual(checkPublication(plan, store, paths), before))
        store.reject('modified-artifact', target);
    },
  });
  let current = checkPublication(plan, store, paths);
  if (!current.scope.exists) {
    mkdirSync(current.scope.location, { recursive: true });
    current = checkPublication(plan, store, paths);
  }
  const dir = path.join(current.scope.location, plan.identity.digest);
  if (current.status === 'verified') return published(current);
  const temporary = mkdtempSync(path.join(current.scope.location, '.artifact-'));
  try {
    for (const [index, [rel, , mode]] of plan.rows.entries()) {
      const file = path.join(temporary, rel);
      mkdirSync(path.dirname(file), { recursive: true });
      writeFileSync(file, plan.entries[index].buf, { flag: 'wx' });
      if (mode && process.platform !== 'win32') chmodSync(file, lstatSync(file).mode | (mode & 0o7777));
    }
    sealSnapshot(temporary);
    if (inspectContents(plan, temporary, lstatSync(temporary, { bigint: true }), current.scope).status !== 'verified')
      store.reject('modified-artifact', target);
    const latest = checkPublication(plan, store, paths);
    if (!isDeepStrictEqual(latest.scope, current.scope)) store.reject('modified-artifact', target);
    if (latest.status === 'verified') return published(latest);
    try { renameSync(temporary, dir); }
    catch (error) {
      const occupied = checkPublication(plan, store, paths);
      if (!isDeepStrictEqual(occupied.scope, current.scope)) store.reject('modified-artifact', target);
      if (occupied.status !== 'verified') throw error;
      return published(occupied);
    }
    const actual = checkPublication(plan, store, paths);
    if (actual.status !== 'verified' || !isDeepStrictEqual(actual.scope, current.scope))
      return store.reject('modified-artifact', target);
    return published(actual);
  } finally { removeTemporarySnapshot(temporary); }
}

export function artifactLayout(groups: readonly string[], store: LayoutArtifactStore): ArtifactLayout {
  if (groups.some(group => !isInnerRelPath(group))) throw new TypeError('Expected relative artifact groups');
  const group = (rel: string) => artifactGroup(groups, rel);
  const reject = store.reject ?? ((reason, location, files) => {
    throw new Error(`${location}: ${reason}${files?.length ? ` (${files.join(', ')})` : ''}`);
  });
  const options = { ...store, reject };
  const plan = (name: string, entries: readonly LayoutArtifactEntry[]) => {
    if (!groups.includes(name)) throw new TypeError(`Unknown artifact group: ${name}`);
    return planArtifact(name, entries, group, options);
  };
  return {
    group,
    identify: (name, entries) => plan(name, entries)?.identity ?? null,
    verifyPublished(name, entries, target) {
      let artifact;
      try { artifact = plan(name, entries); }
      catch (error) {
        if (error instanceof TypeError) return conflict('unverifiable-identity');
        throw error;
      }
      if (!artifact) return conflict('unverifiable-identity');
      if (typeof target !== 'string' || !target || target.includes('\0')
        || (target !== artifact.identity.target && target.split(/[\\/]/).includes('..')))
        return conflict('address-mismatch');
      const absolute = path.resolve(target);
      const paths = storePath(options);
      const before = inspect(artifact, absolute, paths);
      if (before.status === 'conflict') return before;
      const identity = artifact.identity;
      const assertCurrent = () => {
        if (!isDeepStrictEqual(inspect(artifact, absolute, paths), before))
          throw new Error(`${identity.target}: published artifact changed`);
      };
      return before.status === 'incomplete'
        ? { status: before.status, identity, missing: Object.freeze([...before.missing]), assertCurrent }
        : { status: before.status, identity, assertCurrent };
    },
    prepare(name, entries) {
      const artifact = plan(name, entries);
      return artifact ? publish(artifact, options, storePath(options)).target : null;
    },
    commit: (root, staged, old, mutations) => commitLayout(root, staged, old, groups, group, options, mutations),
  };
}

export const artifactGroup = (groups: readonly string[], rel: string) => groups.find((prefix) => rel.startsWith(`${prefix}/`)) ?? null;

function commitLayout(root: string, staged: Staged[], old: Ownership, candidates: readonly string[], sharedGroup: Artifacts['group'], store: Store, mutations?: OutputMutations) {
  const checkout = path.resolve(root);
  const groups = candidates.filter((group) => staged.some((entry) => sharedGroup(entry.rel) === group)
    || Object.keys(old.files).some((rel) => sharedGroup(rel) === group));
  const plan = groups.map((group) => ({
    group, old: validateOld(checkout, group, old, store),
    artifact: planArtifact(group, staged, sharedGroup, store),
    published: null as PublishedArtifact | null,
  }));
  const paths = storePath(store);
  for (const { artifact } of plan) if (artifact) checkPublication(artifact, store, paths);
  for (const item of plan) if (item.artifact) item.published = publish(item.artifact, store, paths);
  const switched: { destination: string; binding: ReturnType<typeof switchDirectoryBinding> }[] = [];
  try {
    for (const item of plan) {
      const destination = path.join(checkout, item.group);
      const target = item.published?.absoluteTarget ?? null;
      const unchanged = target && item.old && lstatSync(destination).isSymbolicLink()
        && realpathSync(destination) === realpathSync(target);
      item.published?.assertCurrent();
      if (unchanged) continue;
      if (mutations) mutations.bind(destination, target);
      else switched.push({ destination, binding: switchDirectoryBinding(destination, target, { hadOld: item.old }) });
    }
  } catch (error) {
    for (const { binding } of switched.reverse()) binding.rollback();
    throw error;
  }
  return {
    links: plan.map((item) => ({ rel: toPosix(item.group), target: item.published?.target ?? null })),
    finalize() {
      for (const { binding } of switched) binding.finalize();
      for (const item of switched) {
        let dir = path.dirname(item.destination);
        while (dir !== checkout && path.relative(checkout, dir) && existsSync(dir) && !readdirSync(dir).length) {
          rmdirSync(dir);
          dir = path.dirname(dir);
        }
      }
    },
    rollback() {
      for (const { binding } of [...switched].reverse()) binding.rollback();
    },
  };
}
