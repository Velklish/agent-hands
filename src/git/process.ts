import { spawnSync } from 'node:child_process';
import { lstatSync, mkdirSync, readdirSync, realpathSync, rmSync, rmdirSync, utimesSync,
  type BigIntStats } from 'node:fs';
import path from 'node:path';

export const GIT_NET_TIMEOUT_MS = 30_000;
export const GIT_LOCAL_TIMEOUT_MS = 5_000;
export const GIT_CLONE_TIMEOUT_MS = 300_000;
export const GIT_MAX_OUTPUT = 32 * 1024 * 1024;

export interface GitAuth { args: string[]; env: NodeJS.ProcessEnv; secret?: string | null }
type ProcessResult = { error?: NodeJS.ErrnoException; signal?: NodeJS.Signals | null; status?: number | null; stderr?: string | Buffer | null };
type GitResult = { ok: true } | { ok: false; err: string; reason: 'timeout' | 'occupied' | 'git'; previous?: string };
type GitFailure = Exclude<GitResult, { ok: true }>;
interface Options { auth?: GitAuth; timeoutMs?: number }

export function gitRun(args: string[], { auth, timeoutMs = GIT_NET_TIMEOUT_MS, inherit = false }: Options & { inherit?: boolean } = {}) {
  return spawnSync('git', [...(auth?.args ?? []), ...args], {
    encoding: 'utf8', timeout: timeoutMs, maxBuffer: GIT_MAX_OUTPUT, killSignal: 'SIGKILL',
    stdio: ['ignore', inherit ? 'inherit' : 'pipe', 'pipe'],
    env: { ...process.env, ...auth?.env, GIT_TERMINAL_PROMPT: '0' },
  });
}

export const gitOutput = (r: { status: number | null; stdout?: string | null }) => r.status === 0 ? (r.stdout ?? '').trim() : null;
export const timedOut = (r: ProcessResult | null | undefined) => r?.error?.code === 'ETIMEDOUT';

export function gitError(r: ProcessResult, auth?: GitAuth, full = true) {
  const stderr = String(r.stderr ?? '').trim();
  const text = (full ? stderr : stderr.split(/\r?\n/).map((line) => line.trim()).filter(Boolean).at(-1))
    || r.error?.message || `git exited ${r.status}`;
  return auth?.secret ? text.replaceAll(auth.secret, '***') : text;
}

export function gitToplevel(dir: string) {
  const top = gitOutput(gitRun(['-C', dir, 'rev-parse', '--show-toplevel']));
  return top ? path.resolve(top) : null;
}

export function repoHead(dir: string) {
  const top = gitToplevel(dir);
  if (!top || realpathSync(top) !== realpathSync(dir)) return null;
  return gitOutput(gitRun(['-C', dir, 'rev-parse', 'HEAD'])) || null;
}

export function fetchTarget(dir: string) {
  return gitOutput(gitRun(['-C', dir, 'remote', 'get-url', 'origin'])) || 'origin';
}

export function gitLsRemoteTags(url: string, options: Options = {}) {
  const out = gitOutput(gitRun(['ls-remote', '--tags', '--refs', '--', url], { timeoutMs: 20_000, ...options }));
  return out === null ? null : out.split('\n').map((line) => /^\S+\trefs\/tags\/(.+)$/.exec(line)?.[1]).filter((tag) => tag !== undefined);
}

function cloneError(r: ProcessResult, auth: GitAuth | undefined, timeoutMs: number): GitFailure {
  return timedOut(r)
    ? { ok: false, reason: 'timeout', err: `Git clone timed out after ${timeoutMs / 1000} s` }
    : { ok: false, reason: 'git', err: gitError(r, auth) };
}

export function gitClone(url: string, dest: string, { auth, branch, depth, timeoutMs = GIT_CLONE_TIMEOUT_MS }: Options & { branch?: string; depth?: number } = {}): GitResult {
  const args = ['clone', '--quiet'];
  if (depth) args.push('--depth', String(depth));
  if (branch) args.push('--branch', branch);
  const r = gitRun([...args, '--', url, dest], { auth, timeoutMs, inherit: true });
  return r.status === 0 ? { ok: true } : cloneError(r, auth, timeoutMs);
}

function readEntry(file: string) {
  try {
    return lstatSync(file, { bigint: true, throwIfNoEntry: false });
  }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOTDIR') return undefined;
    throw error;
  }
}

function sameEntry(file: string, expected: BigIntStats) {
  const current = readEntry(file);
  return current?.dev === expected.dev && current.ino === expected.ino;
}

class DestinationChanged extends Error {}

function clearCheckout(dir: string) {
  // Keep raw filenames intact when removing the contents of the caller's directory.
  const native = path.toNamespacedPath(dir);
  const prefix = Buffer.from(native.endsWith(path.sep) ? native : native + path.sep);
  for (const name of readdirSync(dir, { encoding: 'buffer' })) {
    rmSync(Buffer.concat([prefix, name]), { recursive: true, force: true });
  }
}

function nativePath(file: string) {
  try { return realpathSync.native(file); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

function ensureCloneParent(dir: string, create: (dir: string, parent: string) => string): string {
  const resolved = nativePath(dir);
  if (resolved) return resolved;
  const parent = path.dirname(dir);
  if (parent === dir) throw new Error(`Cannot resolve clone parent ${dir}`);
  const physicalParent = ensureCloneParent(parent, create);
  // Resolving the preceding components can make this spelling reachable.
  return nativePath(dir) ?? create(dir, physicalParent);
}

type CloneDirectory = { dir: string; stat: BigIntStats };
const directoryIdentity = ({ dev, ino }: BigIntStats) => `${dev}:${ino}`;

function findUnexpectedEntry(dir: string, created: Map<string, CloneDirectory>, repository?: BigIntStats): string | undefined {
  for (const raw of readdirSync(dir, { encoding: 'buffer' })) {
    const name = raw.toString();
    if (!raw.equals(Buffer.from(name))) return path.join(dir, `<non-UTF-8 name: ${raw.toString('hex')}>`);
    const child = path.join(dir, name);
    const stat = lstatSync(child, { bigint: true, throwIfNoEntry: false });
    if (!stat?.isDirectory()) return child;
    const key = directoryIdentity(stat);
    if (repository && key === directoryIdentity(repository)) continue;
    if (!created.has(key)) return child;
    const unexpected = findUnexpectedEntry(child, created);
    if (unexpected) return unexpected;
  }
}

function timestampSeconds(nanoseconds: bigint) {
  const second = 1_000_000_000n;
  // Node also accepts negative timestamps when supplied as numeric strings.
  return String(Number(nanoseconds / second) + Number(nanoseconds % second) / Number(second));
}

export function gitCloneSha(url: string, dest: string, sha: string, { auth, timeoutMs = GIT_CLONE_TIMEOUT_MS }: Options = {}): GitResult {
  if (!/^[a-f0-9]{40}$/i.test(sha)) return { ok: false, reason: 'git', err: 'Expected a full Git SHA' };
  const occupied = () => ({ ok: false, reason: 'occupied', err: `${dest} is not empty or is not a directory` } as const);
  const created = new Map<string, CloneDirectory>();
  const snapshots = new Map<string, CloneDirectory>();
  let checkout: CloneDirectory | undefined;
  let repository: BigIntStats | undefined;
  let checkoutStarted = false;
  let pendingFailure: GitFailure | undefined;
  const rememberTimes = (dir: string, stat: BigIntStats) => {
    const key = directoryIdentity(stat);
    if (!created.has(key) && !snapshots.has(key)) snapshots.set(key, { dir, stat });
  };
  const create = (dir: string, parent: string) => {
    rememberTimes(parent, lstatSync(parent, { bigint: true }));
    try { mkdirSync(dir); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'EEXIST') throw new DestinationChanged();
      throw error;
    }
    const physical = realpathSync.native(dir);
    const stat = lstatSync(physical, { bigint: true });
    created.set(directoryIdentity(stat), { dir: physical, stat });
    return physical;
  };
  const errorText = (error: unknown) => {
    const detail = error instanceof Error ? error.message : String(error);
    return auth?.secret ? detail.replaceAll(auth.secret, '***') : detail;
  };
  const rollback = (failure: GitFailure, destinationChanged = false): GitResult => {
    let restoreTimes = !destinationChanged;
    const reported = new Set<string>();
    const reportCleanupFailure = (detail: string) => {
      restoreTimes = false;
      failure = { ...failure, err: `${failure.err}\n${detail}` };
    };
    const inspectEntry = (dir: string, expected: BigIntStats) => {
      const current = readEntry(dir);
      if (!current) return;
      const key = directoryIdentity(expected);
      if (directoryIdentity(current) === key) return current;
      if (!reported.has(key)) {
        reported.add(key);
        reportCleanupFailure(`Retained changed SHA clone directory: ${errorText(dir)}`);
      }
    };
    try {
      if (checkout) {
        if (!inspectEntry(checkout.dir, checkout.stat)) restoreTimes = false;
        // An empty directory we created can be removed with rmdir even when
        // its permissions prevent inspecting its contents.
        else if (checkoutStarted || repository || !created.has(directoryIdentity(checkout.stat))) {
          const gitDir = path.join(checkout.dir, '.git');
          const ownedRepository = repository && inspectEntry(gitDir, repository);
          if ((checkoutStarted || repository) && !ownedRepository) restoreTimes = false;
          if (checkoutStarted) {
            if (restoreTimes) clearCheckout(checkout.dir);
          } else {
            if (ownedRepository) rmSync(gitDir, { recursive: true, force: true });
            if (restoreTimes) {
              const unexpected = findUnexpectedEntry(checkout.dir, created);
              if (unexpected) reportCleanupFailure(`Unexpected entry found during SHA clone rollback: ${errorText(unexpected)}`);
            }
          }
        }
      }
    } catch (error) {
      reportCleanupFailure(`Could not finish SHA clone rollback: ${errorText(error)}`);
    }
    for (const { dir, stat } of [...created.values()].reverse()) {
      try {
        if (inspectEntry(dir, stat)) rmdirSync(dir);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === 'ENOTEMPTY' || code === 'EEXIST') {
          reportCleanupFailure(`Retained nonempty SHA clone directory: ${errorText(dir)}`);
        } else if (code !== 'ENOENT') {
          reportCleanupFailure(`Could not finish SHA clone rollback: ${errorText(error)}`);
        }
      }
    }
    if (restoreTimes) {
      for (const { dir, stat } of snapshots.values()) {
        try {
          const current = inspectEntry(dir, stat);
          if (restoreTimes && current
            && (current.mtimeNs !== stat.mtimeNs || current.atimeNs !== stat.atimeNs)) {
            utimesSync(dir, timestampSeconds(stat.atimeNs), timestampSeconds(stat.mtimeNs));
          }
        } catch (error) {
          failure = { ...failure, err: `${failure.err}\nCould not restore SHA clone destination timestamps: ${errorText(error)}` };
        }
      }
    }
    return failure;
  };
  try {
    const parent = ensureCloneParent(path.dirname(dest), create);
    const existing = lstatSync(dest, { bigint: true, throwIfNoEntry: false });
    if (existing && !existing.isDirectory()) return rollback(occupied());
    const target = existing ? realpathSync.native(dest) : create(dest, parent);
    const identity = existing ?? lstatSync(target, { bigint: true });
    if (!sameEntry(target, identity)) throw new DestinationChanged();
    if (findUnexpectedEntry(target, created)) {
      if (!created.has(directoryIdentity(identity))) return rollback(occupied());
      throw new DestinationChanged();
    }
    rememberTimes(target, identity);
    checkout = { dir: target, stat: identity };
    const gitDir = path.join(target, '.git');
    const checkRepository = () => {
      if (repository && !sameEntry(gitDir, repository)) throw new DestinationChanged();
    };
    const checkBeforeCheckout = () => {
      checkRepository();
      if (findUnexpectedEntry(target, created, repository)) throw new DestinationChanged();
    };
    const run = (args: string[], inspect: (status: number | null) => void, previous?: string) => {
      const result = gitRun(args, { auth, timeoutMs, inherit: true });
      if (result.status !== 0) {
        pendingFailure = cloneError(result, auth, timeoutMs);
        if (previous !== undefined) pendingFailure.previous = previous;
      }
      if (!sameEntry(target, identity)) throw new DestinationChanged();
      inspect(result.status);
      const failure = pendingFailure;
      pendingFailure = undefined;
      return failure;
    };
    const inCheckout = (args: string[], inspect: (status: number | null) => void) => run(['-C', target, ...args], inspect);
    const recordRepository = (status: number | null) => {
      const current = lstatSync(gitDir, { bigint: true, throwIfNoEntry: false });
      if (current ? !current.isDirectory() : status === 0) throw new DestinationChanged();
      repository = current;
      checkBeforeCheckout();
    };

    const initFailure = inCheckout(['init', '--quiet'], recordRepository);
    if (initFailure) return rollback(initFailure);
    const remoteFailure = inCheckout(['remote', 'add', '--', 'origin', url], checkBeforeCheckout);
    if (remoteFailure) return rollback(remoteFailure);
    const fetchFailure = inCheckout(['fetch', '--quiet', '--depth', '1', 'origin', sha], checkBeforeCheckout);
    if (fetchFailure) {
      const repositoryComponent = repository && created.get(directoryIdentity(repository));
      try { rmSync(gitDir, { recursive: true, force: true }); }
      catch (error) {
        return rollback({ ...fetchFailure, err: `${fetchFailure.err}\nCould not remove SHA clone repository before fallback: ${errorText(error)}` });
      }
      repository = undefined;
      // The native clone needs an empty directory, including when a path component
      // created above is a child of the physical destination.
      const prefix = target.endsWith(path.sep) ? target : target + path.sep;
      const children = [...created].filter(([, { dir }]) => dir !== target && dir.startsWith(prefix));
      const inRepository = (dir: string) => repositoryComponent
        && (dir === repositoryComponent.dir || dir.startsWith(repositoryComponent.dir + path.sep));
      for (const [key, { dir, stat }] of [...children].reverse()) {
        if (!inRepository(dir)) {
          if (!sameEntry(dir, stat)) throw new DestinationChanged();
          rmdirSync(dir);
        }
        created.delete(key);
      }
      const fullFailure = run(['clone', '--quiet', '--no-checkout', '--', url, target], recordRepository, fetchFailure.err);
      if (fullFailure) return rollback(fullFailure);
      for (const [, { dir }] of children) {
        if (inRepository(dir) && lstatSync(dir, { throwIfNoEntry: false })?.isDirectory()) continue;
        create(dir, path.dirname(dir));
      }
    }
    checkoutStarted = true;
    const checkoutFailure = inCheckout(['checkout', '--detach', '--quiet', fetchFailure ? sha : 'FETCH_HEAD'], checkRepository);
    return checkoutFailure ? rollback(checkoutFailure) : { ok: true };
  } catch (error) {
    if (error instanceof DestinationChanged) {
      return rollback({ ok: false, reason: 'occupied', err: `SHA clone destination changed during the operation: ${dest}. Existing entries were preserved.` }, true);
    }
    if (pendingFailure) {
      return rollback({ ...pendingFailure, err: `${pendingFailure.err}\nCould not inspect SHA clone destination: ${errorText(error)}` });
    }
    return rollback({ ok: false, reason: 'git', err: `SHA clone for ${dest} failed: ${errorText(error)}` });
  }
}

export function gitFetch(dir: string, target: string, refs: string[], options: Options & { flags?: string[] } = {}) {
  return gitRun(['-C', dir, 'fetch', '--quiet', ...(options.flags ?? []), '--', target, ...refs], options);
}

export type RefFetchResult = { ok: true } | { ok: false; status: number | null; timedOut: boolean; detail: string };

export function fetchRepositoryRef(dir: string, ref: string, { depth = 1, ...options }: Options & { depth?: number } = {}): RefFetchResult {
  const flags = depth ? ['--depth', String(depth)] : [];
  const r = gitFetch(dir, fetchTarget(dir), [ref], { ...options, flags });
  return r.status === 0 ? { ok: true } : { ok: false, status: r.status, timedOut: timedOut(r), detail: gitError(r, options.auth) };
}
