import type { SpawnSyncReturns } from 'node:child_process';
import { gitOutput, gitError, timedOut, GIT_NET_TIMEOUT_MS, GIT_LOCAL_TIMEOUT_MS, type GitAuth } from './process.js';
import { runGitProbe as gitRun } from './launch.js';

type LaunchIssue = { code: 'git-launch'; detail: string };
type Issue = { timeoutMs: number } | { code?: never; detail: string } | LaunchIssue;
export type FreshWarning = { code: 'not-repo'; repoAbs: string }
  | { code: 'no-origin' | 'unknown-default' }
  | { code: 'local-timeout'; command: string; timeoutMs: number }
  | { code: 'local-terminated'; command: string; signal: NodeJS.Signals }
  | (LaunchIssue & { command: string })
  | { code: 'fetch'; issue: Issue }
  | { code: 'missing-local'; branch: string; fetchOk: boolean }
  | { code: 'unknown-divergence'; branch: string }
  | { code: 'blocked'; branch: string; behind: number; ahead: number; tree: 'clean' | 'dirty' | 'unknown' }
  | { code: 'update'; branch: string; behind: number; issue: Issue };

export function gitLaunchFailed(run: SpawnSyncReturns<string>) {
  return run.status === null && !run.signal && !!run.error && 'code' in run.error
    && !timedOut(run) && run.error.code !== 'ENOBUFS';
}

function issue(run: SpawnSyncReturns<string>, auth: GitAuth | undefined, timeoutMs: number): Issue {
  if (timedOut(run)) return { timeoutMs };
  const detail = gitError(run, auth, false);
  return gitLaunchFailed(run) ? { code: 'git-launch', detail } : { detail };
}

export interface FreshResult<W = FreshWarning> {
  branch: string | null; checkout: string | null; behind: number | null; ahead: number | null;
  headBehindDefault: number | null; checkoutBehind: number | null; checkoutAhead: number | null;
  dirty: boolean | null; updated: boolean; fetchOk: boolean; warnings: W[];
}

export const DEFAULT_BRANCH_FALLBACK = ['master', 'main'];

export function branchOfOriginRef(ref: string) {
  return ref.replace(/^refs\/remotes\/origin\//, '');
}

export function defaultBranch(repoAbs: string, run = (...args: string[]) => gitRun(['-C', repoAbs, ...args])) {
  const lookup = run('symbolic-ref', '--quiet', 'refs/remotes/origin/HEAD');
  if (gitLaunchFailed(lookup)) return null;
  const head = gitOutput(lookup);
  if (head) return branchOfOriginRef(head);
  for (const br of DEFAULT_BRANCH_FALLBACK) {
    const result = run('rev-parse', '--verify', '--quiet', `refs/remotes/origin/${br}`);
    if (gitLaunchFailed(result)) return null;
    if (result.status === 0) return br;
  }
  return null;
}

function count(run: (...args: string[]) => SpawnSyncReturns<string>, range: string) {
  const n = gitOutput(run('rev-list', '--count', range));
  return n !== null && /^\d+$/.test(n) && Number.isSafeInteger(Number(n)) ? Number(n) : null;
}

export function readDefaultBranch(repoAbs: string) { return defaultBranch(repoAbs); }

export interface FreshOptions {
  timeoutMs?: number; localTimeoutMs?: number; observeOnly?: boolean; deadline?: number; auth?: GitAuth | (() => GitAuth);
}

export function freshenRepo(repoAbs: string, { timeoutMs = GIT_NET_TIMEOUT_MS, localTimeoutMs = GIT_LOCAL_TIMEOUT_MS,
  observeOnly = false, deadline, auth }: FreshOptions = {}) {
  const budget = (limit: number) => deadline === undefined ? limit : Math.max(0, Math.min(limit, deadline - Date.now()));
  const run = (args: string[], remaining: number, credentials?: GitAuth) => {
    if (remaining <= 0) return { status: null, stdout: '', stderr: '', pid: 0, output: ['', '', ''], signal: null,
      error: Object.assign(new Error('overall deadline exceeded'), { code: 'ETIMEDOUT' }) } satisfies SpawnSyncReturns<string>;
    return gitRun(['-C', repoAbs, ...args], { auth: credentials, timeoutMs: remaining });
  };
  const res: FreshResult = {
    branch: null, checkout: null, behind: null, ahead: null,
    headBehindDefault: null, checkoutBehind: null, checkoutAhead: null,
    dirty: null, updated: false, fetchOk: false, warnings: [],
  };
  let localFailed = false;
  const local = (...args: string[]) => {
    const remaining = budget(localTimeoutMs);
    const result = run(args, remaining);
    if (!localFailed) {
      const command = args[0] === '--no-optional-locks' ? args[1] : args[0];
      if (timedOut(result)) {
        res.warnings.push({ code: 'local-timeout', command, timeoutMs: remaining });
        localFailed = true;
      } else if (result.signal) {
        res.warnings.push({ code: 'local-terminated', command, signal: result.signal });
        localFailed = true;
      } else if (gitLaunchFailed(result)) {
        res.warnings.push({ code: 'git-launch', command, detail: gitError(result, undefined, false) });
        localFailed = true;
      }
    }
    return result;
  };

  if (local('rev-parse', '--git-dir').status !== 0) {
    if (!localFailed) res.warnings.push({ code: 'not-repo', repoAbs });
    return res;
  }
  if (local('remote', 'get-url', 'origin').status !== 0) {
    if (!localFailed) res.warnings.push({ code: 'no-origin' });
    return res;
  }

  const credentials = typeof auth === 'function' ? auth() : auth;
  const fetchBudget = budget(timeoutMs);
  const fetched = run(observeOnly ? ['fetch', '--quiet', '--no-tags', '--no-prune', '--no-write-fetch-head',
    '--recurse-submodules=no', '--refmap=', 'origin', '+refs/heads/*:refs/remotes/origin/*']
    : ['fetch', '--quiet', 'origin'], fetchBudget, credentials);
  const fetchOk = fetched.status === 0;
  res.fetchOk = fetchOk;
  if (!fetchOk) {
    res.warnings.push({ code: 'fetch', issue: issue(fetched, credentials, fetchBudget) });
  }

  res.branch = defaultBranch(repoAbs, local);
  const current = gitOutput(local('symbolic-ref', '--quiet', '--short', 'HEAD'));
  res.checkout = current;
  const status = gitOutput(local('--no-optional-locks', 'status', '--porcelain'));
  res.dirty = status === null ? null : status !== '';

  if (!res.branch) {
    if (!localFailed) res.warnings.push({ code: 'unknown-default' });
    return res;
  }
  const br = res.branch;
  if (current !== br) {
    res.headBehindDefault = count(local, `HEAD..origin/${br}`);
    if (current && local('rev-parse', '--verify', '--quiet', `refs/remotes/origin/${current}`).status === 0) {
      res.checkoutBehind = count(local, `HEAD..origin/${current}`);
      res.checkoutAhead = count(local, `origin/${current}..HEAD`);
    }
  }
  if (local('rev-parse', '--verify', '--quiet', `refs/heads/${br}`).status !== 0) {
    if (!localFailed) res.warnings.push({ code: 'missing-local', branch: br, fetchOk });
    return res;
  }

  res.behind = count(local, `${br}..origin/${br}`);
  res.ahead = count(local, `origin/${br}..${br}`);
  if (res.behind === null || res.ahead === null) {
    res.warnings.push({ code: 'unknown-divergence', branch: br });
    return res;
  }
  if (observeOnly || !fetchOk || !res.behind || localFailed) return res;

  const tree = current !== br || status === '' ? 'clean' : status === null ? 'unknown' : 'dirty';
  if (res.ahead || tree !== 'clean') {
    res.warnings.push({ code: 'blocked', branch: br, behind: res.behind, ahead: res.ahead, tree });
    return res;
  }

  const updateBudget = budget(current === br ? localTimeoutMs : timeoutMs);
  const upd = current === br
    ? run(['merge', '--ff-only', `origin/${br}`], updateBudget)
    : run(['fetch', '--quiet', 'origin', `${br}:${br}`], updateBudget, credentials);
  if (upd.status !== 0) {
    res.warnings.push({ code: 'update', branch: br, behind: res.behind, issue: issue(upd, credentials, updateBudget) });
    return res;
  }
  res.updated = true;
  return res;
}
