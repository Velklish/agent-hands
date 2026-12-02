import assert from 'node:assert/strict';
import childProcess from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { checkout, command, commit, fixture, git, posix, routeHost, seed, stubGit } from './fixture.mjs';

const availableParallelism = os.availableParallelism;
os.availableParallelism = () => 2;
syncBuiltinESMExports();
const { aheadUnknown, countZone, createNavigation, defaultUnknown, localStatus, offDefault, runRepositoryCommand } = await import('agent-hands');
const { scanZone } = await import('../../dist/git/state.js');
os.availableParallelism = availableParallelism;
syncBuiltinESMExports();

const day = 86_400_000;

test('zone scan reports actual state, contact, missing refs and explicit counters without changing clones', async (t) => {
  const base = fixture(t);
  const root = path.join(base, 'workspace');
  const source = seed(path.join(base, 'source'), 'master');
  for (const branch of ['trackless', 'upstream-gone', 'unrelated']) git(source, 'branch', branch);
  const checked = (ns) => checkout(source, path.join(root, ns.startsWith('external/') ? ns : `repos/${ns}`));
  const clean = checked('team/clean');
  const dirty = checked('team/dirty');
  const ahead = checked('team/deep/nested/ahead');
  const detached = checked('external/detached');
  const missing = checked('team/local-only');
  const noUpstream = checked('team/no-upstream');
  const brokenUpstream = checked('team/upstream-gone');
  const unknownAhead = checked('team/default-no-ref');
  const fallback = checked('team/fallback');
  const dirtyTopic = checked('team/dirty-topic');
  const badConfig = checked('team/bad-config');
  const unknownDefault = seed(path.join(root, 'repos/team/unknown-default'), 'topic');
  const broken = path.join(root, 'repos/team/broken');
  mkdirSync(broken);
  writeFileSync(path.join(broken, '.git'), 'gitdir: missing\n');
  mkdirSync(path.join(root, 'repos/team/node_modules/hidden/.git'), { recursive: true });
  mkdirSync(path.join(root, 'repos/.hidden/repo/.git'), { recursive: true });
  writeFileSync(path.join(badConfig, '.git/config'), '[core\n');
  writeFileSync(path.join(dirty, 'first'), 'edited');
  git(dirtyTopic, 'checkout', '-qb', 'off-default');
  writeFileSync(path.join(dirtyTopic, 'untracked'), 'new');
  git(detached, 'checkout', '-q', '--detach');
  git(missing, 'checkout', '-qb', 'local-only');
  git(noUpstream, 'checkout', '-q', '--no-track', '-b', 'trackless', 'origin/trackless');
  git(brokenUpstream, 'checkout', '-q', '--no-track', '-b', 'unrelated', 'origin/unrelated');
  git(brokenUpstream, 'branch', '--set-upstream-to=origin/upstream-gone');
  git(brokenUpstream, 'update-ref', '-d', 'refs/remotes/origin/upstream-gone');
  git(unknownAhead, 'branch', '--unset-upstream');
  git(unknownAhead, 'update-ref', '-d', 'refs/remotes/origin/master');
  for (const dir of [ahead, missing, noUpstream, brokenUpstream, unknownAhead]) commit(dir, 'local change');
  assert.equal(git(brokenUpstream, 'rev-list', '--count', 'origin/unrelated..HEAD'), '1');
  git(fallback, 'fetch', '-q', 'origin');
  git(fallback, 'remote', 'set-head', 'origin', '--delete');
  const worktree = path.join(root, 'repos/team/worktree');
  git(clean, 'worktree', 'add', '-qb', 'linked', worktree);
  assert.ok(statSync(path.join(worktree, '.git')).isFile());
  assert.equal(existsSync(path.join(clean, '.git/FETCH_HEAD')), false);

  const now = Date.now();
  const setAge = (dir, filename, days) => utimesSync(path.join(dir, '.git', filename), (now - day * days) / 1000, (now - day * days) / 1000);
  const originHeadLog = 'logs/refs/remotes/origin/HEAD';
  setAge(fallback, 'FETCH_HEAD', 45);
  setAge(dirty, originHeadLog, 1);
  setAge(detached, originHeadLog, 2);
  setAge(dirtyTopic, originHeadLog, -3);
  setAge(badConfig, originHeadLog, 200);
  const indexPath = path.join(dirty, '.git/index');
  const index = readFileSync(indexPath);
  const indexMtime = statSync(indexPath).mtimeMs;
  const before = git(clean, 'show-ref');
  commit(source, 'new remote commit');

  const rows = await scanZone(root);
  const by = Object.fromEntries(rows.map((entry) => [entry.repo.split('/').at(-1), entry]));
  assert.equal(rows.length, 14);
  assert.deepEqual(rows.map(({ repo }) => repo), rows.map(({ repo }) => repo).sort((a, b) => a.localeCompare(b)));
  assert.ok(!rows.some(({ repo }) => /hidden|node_modules/.test(repo)));
  assert.deepEqual([by.clean.branch, by.clean.default, by.clean.ahead, by.clean.dirty, by.clean.contact.via], ['master', 'master', 0, false, 'clone']);
  assert.deepEqual([by.detached.detached, by.detached.branch, offDefault(by.detached)], [true, null, true]);
  assert.equal(by.dirty.dirty, true);
  assert.deepEqual([by['dirty-topic'].branch, by['dirty-topic'].dirty, offDefault(by['dirty-topic'])], ['off-default', true, true]);
  assert.equal(by.ahead.ahead, 1);
  assert.deepEqual([by['no-upstream'].upstream, by['no-upstream'].ahead], [null, 1]);
  assert.match(by['local-only'].aheadWhy, /^Ref not present locally: origin\/local-only/);
  assert.deepEqual([by['upstream-gone'].upstream, by['upstream-gone'].ahead], ['origin/upstream-gone', null]);
  assert.match(by['upstream-gone'].aheadWhy, /origin\/upstream-gone/);
  assert.deepEqual([offDefault(by['default-no-ref']), defaultUnknown(by['default-no-ref']), aheadUnknown(by['default-no-ref'])], [false, false, true]);
  assert.deepEqual([by.fallback.default, by.fallback.contact.via], ['master', 'fetch']);
  assert.equal(by.broken.readable, false);
  assert.ok(by.broken.why);
  assert.deepEqual(by.broken.contact, { at: null, via: null });
  assert.deepEqual([by['bad-config'].readable, by['bad-config'].contact.via], [false, 'clone']);
  assert.ok(now - by['bad-config'].contact.at > 190 * day);
  assert.deepEqual([by['unknown-default'].default, defaultUnknown(by['unknown-default']), offDefault(by['unknown-default'])], [null, true, false]);
  assert.deepEqual([by.worktree.readable, by.worktree.branch, by.worktree.contact.via], [true, 'linked', 'clone']);
  assert.deepEqual(countZone(rows, now), {
    total: 14, offDefault: 6, defaultUnknown: 1, dirty: 2, ahead: 2, aheadUnknown: 6, stale: 1, contactUnknown: 1, unreadable: 2, clean: 2,
  });
  assert.equal(git(clean, 'show-ref'), before);
  assert.equal(git(dirtyTopic, 'symbolic-ref', '--short', 'HEAD'), 'off-default');
  assert.equal(readFileSync(path.join(dirty, 'first'), 'utf8'), 'edited');
  assert.deepEqual(readFileSync(indexPath), index);
  assert.equal(statSync(indexPath).mtimeMs, indexMtime);
  assert.equal((await localStatus(ahead)).subject, 'local change');
  assert.equal((await localStatus(clean)).subject, null);
  assert.equal((await localStatus(path.join(dirtyTopic, '.git'))).readable, false);
  assert.equal(existsSync(path.join(unknownDefault, '.git/FETCH_HEAD')), false);
});

test('zone scan leaves stale index stat data untouched even when ordinary status rewrites it', async (t) => {
  const root = fixture(t);
  const dir = seed(path.join(root, 'repos/team/project'));
  const tracked = path.join(dir, 'first');
  const index = path.join(dir, '.git/index');
  const contents = readFileSync(tracked);
  const time = new Date(statSync(tracked).mtimeMs - 60_000);
  utimesSync(tracked, time, time);
  const before = readFileSync(index);
  const mtime = statSync(index).mtimeMs;
  assert.equal((await scanZone(root))[0].dirty, false);
  assert.deepEqual(readFileSync(tracked), contents);
  assert.equal(statSync(index).mtimeMs, mtime);
  assert.deepEqual(readFileSync(index), before);
  assert.equal(git(dir, 'status', '--porcelain'), '');
  assert.notDeepEqual(readFileSync(index), before, 'the same fixture makes ordinary Git status refresh the index');
});

test('zone scan can distinguish missing comparison refs, count failures and failed diagnosis', async (t) => {
  const root = fixture(t);
  const source = seed(path.join(root, 'source'));
  git(source, 'branch', 'topic');
  const names = ['missing', 'exists', 'diagnosis', 'silent'];
  for (const name of names) {
    const dir = checkout(source, path.join(root, 'repos/team', name));
    git(dir, 'checkout', '-q', '--no-track', '-b', name === 'exists' ? 'topic' : 'local');
    git(dir, 'remote', 'set-head', 'origin', '--delete');
  }
  const stub = stubGit(t, root, `
    if (cmd === 'rev-list') { console.error('simulated count failure'); process.exit(128); }
    if (cmd === 'rev-parse' && args.at(-1).endsWith('^{commit}')) {
      if (cwdEndsWith('diagnosis')) { console.error('simulated ref inspection failure'); process.exit(128); }
      if (cwdEndsWith('silent')) process.exit(128);
    }
  `);
  const rows = await scanZone(root);
  assert.deepEqual(rows.map(({ repo }) => repo), ['team/diagnosis', 'team/exists', 'team/missing', 'team/silent']);
  assert.equal(rows[0].ahead, null);
  assert.match(rows[0].aheadWhy, /simulated count failure.*could not inspect.*simulated ref inspection failure/);
  assert.equal(rows[1].aheadWhy, 'Could not count commits ahead: simulated count failure');
  assert.equal(rows[2].aheadWhy, 'Ref not present locally: origin/local');
  assert.match(rows[3].aheadWhy, /simulated count failure.*could not inspect.*origin\/local/);
  assert.doesNotMatch(rows[3].aheadWhy, /Ref not present locally/);
  for (const name of names) assert.equal(stub.calls().filter(({ cmd, args, cwd }) => path.basename(cwd) === name && cmd === 'symbolic-ref'
    && args.includes('refs/remotes/origin/HEAD')).length, 1);
  assert.ok(rows.every(({ default: branch }) => branch === 'main'));
});

test('zone scan bounds parallel repositories and isolates a hung status and default discovery', posix, async (t) => {
  const root = fixture(t);
  const source = seed(path.join(root, 'source'));
  const names = ['hang-status', 'hang-default', 'neighbor', 'later'];
  for (const name of names) checkout(source, path.join(root, 'repos/team', name));
  writeFileSync(path.join(root, 'repos/team/neighbor/new'), 'dirty');
  commit(path.join(root, 'repos/team/later'), 'local');
  const stub = stubGit(t, root, `
    if (cmd === 'status' && cwd.endsWith('/hang-status') || cmd === 'symbolic-ref' && cwd.endsWith('/hang-default')) {
      process.on('SIGTERM', () => {});
      await new Promise((resolve) => setTimeout(resolve, 60_000));
    }
  `);
  const start = Date.now();
  const rows = await scanZone(root, names.map((name) => `team/${name}`));
  assert.ok(Date.now() - start < 25_000);
  const by = Object.fromEntries(rows.map((row) => [row.repo, row]));
  assert.equal(by['team/hang-status'].readable, false);
  assert.match(by['team/hang-status'].why, /Git timed out after 5 s/);
  assert.equal(by['team/hang-default'].readable, true);
  assert.equal(by['team/hang-default'].branch, 'main');
  assert.equal(by['team/hang-default'].default, 'main');
  assert.equal(by['team/neighbor'].dirty, true);
  assert.equal(by['team/later'].ahead, 1);
  const starts = stub.calls().filter(({ cmd }) => cmd === 'symbolic-ref').map(({ cwd }) => path.basename(cwd));
  assert.deepEqual(starts.slice(0, 2).sort(), ['hang-default', 'hang-status']);
  assert.deepEqual(starts.slice(2).sort(), ['later', 'neighbor']);
});

test('an empty workspace returns an empty structured zone report', async (t) => {
  const root = fixture(t);
  assert.deepEqual(await scanZone(root), []);
  assert.deepEqual(await command(runRepositoryCommand, { root, routeHost })('zone'), { exit: 0, out: ['[]'], err: [] });
});

test('a local status root probe reports timeout rather than a missing checkout', posix, async t => {
  const root = fixture(t);
  const repo = seed(path.join(root,'repo'));
  const stub = stubGit(t,root,`if (args.includes('--show-toplevel')) {
    await new Promise(resolve => setTimeout(resolve,60_000));
  }`);
  const result = await localStatus(repo);
  assert.equal(result.readable,false);
  assert.deepEqual(result.issue,{code:'timeout',seconds:5});
  assert.deepEqual(stub.calls().map(call => call.cmd),['rev-parse']);
});

test('local and zone status distinguish Git launch failure from a missing checkout or ref', async t => {
  const root = fixture(t);
  const dir = seed(path.join(root, 'repos/team/project'));
  const nav = createNavigation({ root, routeHost });
  assert.deepEqual((await localStatus(root)).issue, { code: 'not-root', dir: root });
  assert.deepEqual((await nav.scan())[0].aheadIssue, { code: 'missing-ref', ref: 'origin/main' });

  const missingGit = path.join(root, 'unavailable', 'git');
  const execFile = childProcess.execFile;
  let fail = args => args.includes('--show-toplevel');
  t.mock.method(childProcess, 'execFile', (exe, args, ...rest) => execFile(fail(args) ? missingGit : exe, args, ...rest));
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });

  const issue = { code: 'git-launch', detail: `spawn ${missingGit} ENOENT` };
  assert.deepEqual((await localStatus(dir)).issue, issue);
  assert.deepEqual((await nav.scan())[0].issue, issue);
  fail = args => args.includes('status');
  assert.deepEqual((await localStatus(dir)).issue, issue);
  assert.deepEqual((await nav.scan())[0].issue, issue);
  fail = args => args.includes('rev-list');
  assert.deepEqual((await nav.scan())[0].aheadIssue, { code: 'count', cause: issue });
});

test('synchronous Git launch errors are reported by local status and do not abort zone scan', async t => {
  const root = fixture(t);
  const dir = seed(path.join(root, 'repos/team/project'));
  seed(path.join(root, 'repos/team/neighbor'));
  const nav = createNavigation({ root, routeHost });
  const execFile = childProcess.execFile;
  let failure = Object.assign(new Error('spawn E2BIG'), { code: 'E2BIG', syscall: 'spawn' });
  t.mock.method(childProcess, 'execFile', (exe, args, ...rest) => {
    if (args[1] === dir && args.includes('--show-toplevel')) throw failure;
    return execFile(exe, args, ...rest);
  });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });

  const issue = { code: 'git-launch', detail: 'spawn E2BIG' };
  const [local, zone] = await Promise.allSettled([localStatus(dir), nav.scan()]);
  assert.deepEqual([local.status, zone.status], ['fulfilled', 'fulfilled']);
  assert.equal(local.value.readable, false);
  assert.deepEqual(local.value.issue, issue);
  assert.deepEqual(zone.value.map(row => [row.repo, row.readable, row.issue]), [
    ['team/neighbor', true, null], ['team/project', false, issue],
  ]);

  failure = Object.assign(new TypeError('Invalid argument'), { code: 'ERR_INVALID_ARG_VALUE' });
  await assert.rejects(localStatus(dir), error => error === failure);
  await assert.rejects(nav.scan(), error => error === failure);
});

test('default lookup launch errors cannot make a zone row clean', async t => {
  const root = fixture(t);
  const source = seed(path.join(root, 'source'));
  const dir = checkout(source, path.join(root, 'repos/team/project'));
  const nav = createNavigation({ root, routeHost });
  const missingGit = path.join(root, 'unavailable', 'git');
  const execFile = childProcess.execFile;
  const calls = [];
  let failedRef = 'HEAD';
  t.mock.method(childProcess, 'execFile', (exe, args, ...rest) => {
    const ref = args.at(-1);
    if (ref.startsWith('refs/remotes/origin/')) calls.push(ref);
    return execFile(ref === `refs/remotes/origin/${failedRef}` ? missingGit : exe, args, ...rest);
  });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });

  async function checkUnknownDefault() {
    const [row] = await nav.scan(['team/project']);
    assert.equal(row.default, null);
    assert.deepEqual(row.issue, { code: 'git-launch', detail: `spawn ${missingGit} ENOENT` });
    assert.deepEqual([row.readable, row.branch, row.ahead], [true, 'main', 0]);
    const counts = countZone([row]);
    assert.deepEqual([counts.defaultUnknown, counts.clean], [1, 0]);
  }
  await checkUnknownDefault();
  assert.deepEqual(calls.splice(0), ['refs/remotes/origin/HEAD']);

  git(dir, 'remote', 'set-head', 'origin', '--delete');
  git(dir, 'update-ref', 'refs/remotes/origin/master', 'HEAD');
  failedRef = 'main';
  const [master] = await nav.scan(['team/project']);
  const masterCalls = calls.splice(0);

  failedRef = 'master';
  await checkUnknownDefault();
  assert.deepEqual({ branch: master.default, issue: master.issue, masterCalls, failedMasterCalls: calls }, {
    branch: 'master', issue: null,
    masterCalls: ['refs/remotes/origin/HEAD', 'refs/remotes/origin/master'],
    failedMasterCalls: ['refs/remotes/origin/HEAD', 'refs/remotes/origin/master'],
  });

  git(dir, 'update-ref', '-d', 'refs/remotes/origin/master');
  failedRef = 'main';
  await checkUnknownDefault();

  failedRef = undefined;
  const [fallback] = await nav.scan(['team/project']);
  assert.equal(fallback.default, 'main');
  assert.equal(fallback.issue, null);
  assert.equal(countZone([fallback]).clean, 1);
});

test('optional status probe launch errors retain a diagnostic for missing subject and contact', async t => {
  const root = fixture(t);
  const dir = checkout(seed(path.join(root, 'source')), path.join(root, 'repos/team/project'));
  commit(dir, 'local');
  const linked = path.join(root, 'repos/team/linked');
  git(dir, 'worktree', 'add', '-qb', 'linked', linked);
  const missingGit = path.join(root, 'unavailable', 'git');
  const execFile = childProcess.execFile;
  t.mock.method(childProcess, 'execFile', (exe, args, ...rest) =>
    execFile(args[2] === 'log' || args.includes('--git-common-dir') ? missingGit : exe, args, ...rest));
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });

  const issue = { code: 'git-launch', detail: `spawn ${missingGit} ENOENT` };
  const status = await localStatus(dir);
  const nav = createNavigation({ root, routeHost });
  const [row] = await nav.scan(['team/linked']);
  assert.deepEqual([status.issue, row.issue], [issue, issue]);
  assert.deepEqual([status.readable, status.ahead, status.subject], [true, 1, null]);
  assert.equal(row.readable, true);
  assert.deepEqual(row.contact, { at: null, via: null });
});
