import { readdirSync, statSync, realpathSync } from 'node:fs';
import { execFile } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { GIT_LOCAL_TIMEOUT_MS, GIT_MAX_OUTPUT } from './process.js';
import { childProcessDenied } from './launch.js';
import { isCloneDir, listClonedRepos, repoAbsPath } from './layout.js';
import { DEFAULT_BRANCH_FALLBACK, branchOfOriginRef } from './fresh.js';

const english = {
  timeout: (seconds: number) => `Git timed out after ${seconds} s`,
  notRoot: (dir: string) => `Not a Git repository root: ${dir}`,
  count: (why: string | null) => `Could not count commits ahead: ${why}`,
  missing: (ref: string) => `Ref not present locally: ${ref}`,
  unknown: (why: string | null, ref: string, other: string | null) => `Could not count commits ahead: ${why}; could not inspect ${ref}: ${other}`,
};

type CommandIssue = { code: 'timeout'; seconds: number } | { code: 'git'; detail: string } | { code: 'git-launch'; detail: string };
export type StatusIssue = CommandIssue | { code: 'not-root'; dir: string }
  | { code: 'count'; cause: CommandIssue }
  | { code: 'missing-ref'; ref: string }
  | { code: 'unknown-ref'; ref: string; count: CommandIssue; lookup: CommandIssue };

function describe(issue: StatusIssue): string {
  switch (issue.code) {
    case 'timeout': return english.timeout(issue.seconds);
    case 'git': case 'git-launch': return issue.detail;
    case 'not-root': return english.notRoot(issue.dir);
    case 'count': return english.count(describe(issue.cause));
    case 'missing-ref': return english.missing(issue.ref);
    case 'unknown-ref': return english.unknown(describe(issue.count), issue.ref, describe(issue.lookup));
  }
}

type GitResult = { ok: true; out: string } | { ok: false; code: number | null; stderr: string; issue: CommandIssue };

function launchIssue(result: GitResult) {
  return !result.ok && result.issue.code === 'git-launch' ? result.issue : null;
}

interface Status { readable: boolean; why: string | null; issue: StatusIssue | null; branch: string | null; detached: boolean;
  upstream: string | null; ahead: number | null; aheadWhy: string | null; aheadIssue: StatusIssue | null; dirty: boolean }
export interface Contact { at: number | null; via: string | null }
export interface ZoneState extends Status { repo: string; default: string | null; contact: Contact }


const CONCURRENCY = os.availableParallelism();

const MONTH_MS = 30 * 24 * 60 * 60 * 1000;

function parseCount(value: string) {
  const count = Number(value);
  return /^\d+$/.test(value) && Number.isSafeInteger(count) ? count : null;
}

function git(repoAbs: string, ...args: string[]): Promise<GitResult> {
  return new Promise((resolve) => {
    try {
      execFile('git', ['-C', repoAbs, ...args], {
        encoding: 'utf8',
        maxBuffer: GIT_MAX_OUTPUT,
        timeout: GIT_LOCAL_TIMEOUT_MS,
        killSignal: 'SIGKILL',
      }, (err, stdout, stderr) => {
        const text = (stderr ?? '').trim();
        if (!err) return resolve({ ok: true, out: stdout.trim() });
        const failure = err.syscall?.startsWith('spawn ') ? 'git-launch' : 'git';
        const issue: CommandIssue = err.killed
          ? { code: 'timeout', seconds: Math.round(GIT_LOCAL_TIMEOUT_MS / 1000) }
          : { code: failure, detail: text.split('\n').filter(Boolean).pop() || err.message };
        const code = !err.killed && typeof err.code === 'number' ? err.code : null;
        resolve({ ok: false, code, stderr: text, issue });
      });
    } catch (error) {
      const spawnFailed = error instanceof Error && 'syscall' in error && error.syscall === 'spawn'
        && 'code' in error && typeof error.code === 'string';
      if (!spawnFailed && !childProcessDenied(error)) throw error;
      resolve({ ok: false, code: null, stderr: '', issue: { code: 'git-launch', detail: error.message } });
    }
  });
}

function mtimeMs(file: string) {
  try {
    return statSync(file).mtimeMs;
  } catch {
    return 0;
  }
}

function newestMtime(dir: string): number {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return 0;
  }
  let best = 0;
  for (const e of entries) {
    const p = path.join(dir, e.name);
    best = Math.max(best, e.isDirectory() ? newestMtime(p) : mtimeMs(p));
  }
  return best;
}

function lastContact(gitDir: string): Contact {
  const fetched = mtimeMs(path.join(gitDir, 'FETCH_HEAD'));
  if (fetched) return { at: fetched, via: 'fetch' };
  const cloned = newestMtime(path.join(gitDir, 'logs', 'refs', 'remotes'));
  return cloned ? { at: cloned, via: 'clone' } : { at: null, via: null };
}

function parseStatus(status: { ok: true; out: string } | { ok: false; issue: StatusIssue }): Status {
  const res: Status = {
    readable: status.ok,
    why: status.ok ? null : describe(status.issue),
    issue: status.ok ? null : status.issue,
    branch: null,
    detached: false,
    upstream: null,
    ahead: null,
    aheadWhy: null,
    aheadIssue: null,
    dirty: false,
  };
  if (!status.ok) return res;
  for (const line of status.out.split('\n')) {
    if (line.startsWith('# branch.head ')) {
      const head = line.slice('# branch.head '.length).trim();
      res.detached = head === '(detached)';
      res.branch = res.detached ? null : head;
    } else if (line.startsWith('# branch.upstream ')) {
      res.upstream = line.slice('# branch.upstream '.length).trim() || null;
    } else if (line.startsWith('# branch.ab ')) {
      const ahead = /^# branch\.ab \+(\d+) /.exec(line)?.[1];
      res.ahead = ahead === undefined ? null : parseCount(ahead);
    } else if (line && !line.startsWith('#')) {
      res.dirty = true;
    }
  }
  return res;
}

function samePath(a: string, b: string) {
  try {
    return realpathSync(a) === realpathSync(b);
  } catch {
    return false;
  }
}

export async function localStatus(dirAbs: string) {
  const top = await git(dirAbs, 'rev-parse', '--path-format=absolute', '--show-toplevel');
  if (!top.ok || !samePath(top.out, dirAbs)) {
    const issue: StatusIssue = !top.ok && top.issue.code !== 'git' ? top.issue : { code: 'not-root', dir: dirAbs };
    return { ...parseStatus({ ok: false, issue }), subject: null };
  }
  const s = parseStatus(await git(dirAbs, '--no-optional-locks', 'status', '--porcelain=v2', '--branch'));
  if (!s.readable || !s.ahead) return { ...s, subject: null };
  const head = await git(dirAbs, 'log', '-1', '--format=%s');
  const issue = launchIssue(head);
  if (issue) {
    s.issue = issue;
    s.why = describe(issue);
  }
  return { ...s, subject: head.ok ? head.out : null };
}

function commonGitDir(repoAbs: string): Promise<GitResult> {
  const dotGit = path.join(repoAbs, '.git');
  try {
    if (statSync(dotGit).isDirectory()) return Promise.resolve({ ok: true, out: dotGit });
  } catch { /* Worktrees store a pointer here, not a directory. */ }
  return git(repoAbs, 'rev-parse', '--path-format=absolute', '--git-common-dir');
}

async function whyNotCounted(repoAbs: string, ref: string, count: CommandIssue): Promise<StatusIssue> {
  if (count.code === 'git-launch') return { code: 'count', cause: count };
  const exists = await git(repoAbs, 'rev-parse', '--verify', '--quiet', `${ref}^{commit}`);
  if (exists.ok) return { code: 'count', cause: count };
  if (exists.code === 1 && !exists.stderr) return { code: 'missing-ref', ref };
  return { code: 'unknown-ref', ref, count, lookup: exists.issue };
}

async function defaultOf(repoAbs: string, originHead: GitResult) {
  if (originHead.ok) return { branch: branchOfOriginRef(originHead.out), issue: null };
  const headIssue = launchIssue(originHead);
  if (headIssue) return { branch: null, issue: headIssue };
  for (const branch of DEFAULT_BRANCH_FALLBACK) {
    const result = await git(repoAbs, 'rev-parse', '--verify', '--quiet', `refs/remotes/origin/${branch}`);
    if (result.ok) return { branch, issue: null };
    const issue = launchIssue(result);
    if (issue) return { branch: null, issue };
  }
  return { branch: null, issue: null };
}

async function inspect(root: string, repo: string): Promise<ZoneState> {
  const abs = repoAbsPath(root, repo);
  const unreadable = (issue: StatusIssue): ZoneState => ({ repo, default: null, ...parseStatus({ ok: false, issue }), contact: lastContact(path.join(abs, '.git')) });
  if (!isCloneDir(abs)) return unreadable({ code: 'not-root', dir: abs });
  const [top, originHead, status, gitDir] = await Promise.all([
    git(abs, 'rev-parse', '--path-format=absolute', '--show-toplevel'),
    git(abs, 'symbolic-ref', '--quiet', 'refs/remotes/origin/HEAD'),
    git(abs, '--no-optional-locks', 'status', '--porcelain=v2', '--branch'),
    commonGitDir(abs),
  ]);
  if (!top.ok) return unreadable(top.issue);
  if (!samePath(top.out, abs)) return unreadable({ code: 'not-root', dir: abs });
  const def = await defaultOf(abs, originHead);
  const st = parseStatus(status);
  if (st.ahead === null && st.branch !== null) {
    const ref = st.upstream ?? `origin/${st.branch}`;
    const counted = await git(abs, 'rev-list', '--count', `${ref}..${st.branch}`);
    if (counted.ok) {
      st.ahead = parseCount(counted.out);
      if (st.ahead === null) st.aheadIssue = { code: 'count', cause: { code: 'git', detail: 'Git returned an invalid commit count' } };
    }
    else st.aheadIssue = await whyNotCounted(abs, ref, counted.issue);
    if (st.aheadIssue) st.aheadWhy = describe(st.aheadIssue);
  }
  const contactIssue = launchIssue(gitDir);
  const issue = st.issue ?? def.issue ?? contactIssue;
  return {
    repo,
    default: def.branch,
    ...st,
    issue,
    why: issue && describe(issue),
    contact: contactIssue ? { at: null, via: null } : lastContact(gitDir.ok ? gitDir.out : path.join(abs, '.git')),
  };
}

export async function scanZone(root: string, repos: readonly string[] = listClonedRepos(root).map((r) => r.nsPath)) {
  const states: ZoneState[] = new Array(repos.length);
  let next = 0;
  const worker = async () => {
    for (;;) {
      const i = next;
      next += 1;
      if (i >= repos.length) return;
      states[i] = await inspect(root, repos[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(CONCURRENCY, repos.length) }, worker));
  return states.sort((a, b) => a.repo.localeCompare(b.repo));
}

export function offDefault(s: ZoneState) {
  return s.readable && (s.detached || (s.default !== null && s.branch !== s.default));
}

export function defaultUnknown(s: ZoneState) {
  return s.readable && !s.detached && s.default === null;
}

export function aheadUnknown(s: ZoneState) {
  return s.readable && s.branch !== null && s.ahead === null;
}

export function countZone(states: ZoneState[], now = Date.now()) {
  const c = {
    total: states.length,
    offDefault: 0,
    defaultUnknown: 0,
    dirty: 0,
    ahead: 0,
    aheadUnknown: 0,
    stale: 0,
    contactUnknown: 0,
    unreadable: 0,
    clean: 0,
  };
  for (const s of states) {
    if (!s.readable) { c.unreadable += 1; continue; }
    if (offDefault(s)) c.offDefault += 1;
    if (defaultUnknown(s)) c.defaultUnknown += 1;
    if (s.dirty) c.dirty += 1;
    if (s.ahead) c.ahead += 1;
    if (aheadUnknown(s)) c.aheadUnknown += 1;
    if (s.contact.at === null) c.contactUnknown += 1;
    else if (now - s.contact.at > MONTH_MS) c.stale += 1;
    if (!offDefault(s) && !defaultUnknown(s) && !s.dirty && s.ahead === 0) c.clean += 1;
  }
  return c;
}
