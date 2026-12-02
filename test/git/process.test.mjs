import assert from 'node:assert/strict';
import fs, { existsSync, mkdirSync, readdirSync, readFileSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import path from 'node:path';
import { test } from 'node:test';
import { gitCloneSha } from 'agent-hands';
import { fetchTarget, GIT_CLONE_TIMEOUT_MS, GIT_NET_TIMEOUT_MS, gitClone, gitError, gitFetch, gitLsRemoteTags,
  repoHead, timedOut } from '../../dist/git/process.js';
import { checkout, commit, config, fixture, git, posix, seed, stubGit } from './fixture.mjs';

test('temporary repositories set a local test identity without global Git configuration', (t) => {
  const root = fixture(t);
  const dir = seed(path.join(root, 'source'));
  assert.equal(git(dir, 'show', '-s', '--format=%an <%ae>'), 'Test Fixture <fixture@example.test>');
});

test('SHA clone pins an older commit using shallow fetch or full-clone fallback', (t) => {
  const root = fixture(t);
  const source = seed(path.join(root, 'source'));
  const pinned = repoHead(source);
  commit(source, 'second');
  const url = 'https://git.one.test/team/source.git';
  const secret = 'sample-private-value';
  const auth = { args: [], env: { GIT_TEST_SECRET: secret }, secret };
  for (const mode of ['normal', 'shallow', 'fallback', 'shallow-existing', 'fallback-existing']) {
    const dest = path.join(root, mode);
    const existing = mode.endsWith('-existing');
    if (existing) mkdirSync(dest, { mode: 0o750 });
    const before = existing ? statSync(dest) : null;
    const entries = [[`url.${source}.insteadOf`, url]];
    if (mode.startsWith('fallback')) entries.push(['remote.origin.uploadpack', path.join(root, 'missing-upload-pack')]);
    config(entries);
    const result = mode === 'normal' ? gitClone(url, dest, { auth }) : gitCloneSha(url, dest, pinned, { auth });
    assert.deepEqual(result, { ok: true });
    if (before) assert.partialDeepStrictEqual(statSync(dest), { ino: before.ino, mode: before.mode });
    assert.equal(repoHead(dest), mode === 'normal' ? repoHead(source) : pinned);
    assert.equal(readFileSync(path.join(dest, 'first'), 'utf8'), 'first\n');
    assert.deepEqual(readdirSync(dest).sort(), mode === 'normal' ? ['.git', 'first', 'second'] : ['.git', 'first']);
    assert.equal(git(dest, 'status', '--porcelain', '--untracked-files=all'), '');
    assert.equal(existsSync(path.join(dest, '.git/shallow')), mode.startsWith('shallow'));
    assert.equal(git(dest, 'config', '--get', 'remote.origin.url'), url);
    assert.equal(readFileSync(path.join(dest, '.git/config'), 'utf8').includes(secret), false);
    if (mode !== 'normal') assert.equal(git(dest, 'rev-parse', '--abbrev-ref', 'HEAD'), 'HEAD');
    if (mode.startsWith('fallback')) assert.equal(git(dest, 'symbolic-ref', 'refs/remotes/origin/HEAD'), 'refs/remotes/origin/main');
  }
});

test('SHA clone fallback checks out only the requested commit', (t) => {
  const root = fixture(t);
  const source = seed(path.join(root, 'source'));
  const pinned = repoHead(source);
  writeFileSync(path.join(source, '.gitattributes'), 'second filter=fixture\n');
  git(source, 'add', '.gitattributes');
  commit(source, 'second');
  config([
    ['remote.origin.uploadpack', path.join(root, 'missing-upload-pack')],
    ['filter.fixture.smudge', 'false'],
    ['filter.fixture.required', 'true'],
  ]);
  const dest = path.join(root, 'dest');
  assert.deepEqual(gitCloneSha(source, dest, pinned), { ok: true });
  assert.equal(repoHead(dest), pinned);
  assert.deepEqual(readdirSync(dest).sort(), ['.git', 'first']);
  assert.equal(existsSync(path.join(dest, '.git/shallow')), false);
});

test('SHA clone resolves a relative origin from its destination during shallow fetch', (t) => {
  const root = fixture(t);
  const source = seed(path.join(root, 'source'));
  const pinned = repoHead(source);
  for (const name of ['missing', 'existing']) {
    const dest = path.join(root, name);
    if (name === 'existing') mkdirSync(dest);
    assert.deepEqual(gitCloneSha('../source', dest, pinned), { ok: true });
    assert.equal(repoHead(dest), pinned);
    assert.equal(existsSync(path.join(dest, '.git/shallow')), true);
    assert.equal(git(dest, 'config', '--get', 'remote.origin.url'), '../source');
  }
});

test('SHA clone follows the filesystem when resolving the parent of a missing destination', posix, (t) => {
  const root = fixture(t);
  const source = seed(path.join(root, 'source'));
  const release = path.join(root, 'releases', 'v3');
  mkdirSync(release, { recursive: true });
  const current = path.join(root, 'current');
  fs.symlinkSync(release, current);
  const dest = `${current}/../checkout`;
  const pinned = repoHead(source);
  assert.deepEqual(gitCloneSha(source, dest, pinned), { ok: true });
  assert.equal(repoHead(path.join(root, 'releases', 'checkout')), pinned, 'Git must use the parent resolved by the filesystem');
  assert.equal(existsSync(path.join(root, 'checkout')), false);

  const physical = path.join(root, 'releases', 'existing');
  const decoy = path.join(root, 'existing');
  mkdirSync(physical);
  mkdirSync(decoy);
  writeFileSync(path.join(decoy, 'keep'), 'lexical path marker');
  const throughMissing = `${root}/new/../current/../existing`;
  assert.deepEqual(gitCloneSha(source, throughMissing, pinned), { ok: true });
  assert.equal(repoHead(physical), pinned);
  assert.deepEqual(readdirSync(decoy), ['keep']);
  assert.equal(readFileSync(path.join(decoy, 'keep'), 'utf8'), 'lexical path marker');
});

test('SHA clone lets Git inherit setgid from the existing destination', { skip: process.platform !== 'linux' }, (t) => {
  const root = fixture(t);
  const source = seed(path.join(root, 'source'));
  mkdirSync(path.join(source, 'nested'));
  const pinned = commit(source, 'nested/second');
  const dest = path.join(root, 'checkout');
  mkdirSync(dest);
  const { uid, gid } = statSync(dest);
  const projectGroup = process.getgroups().find((group) => group !== gid);
  if (projectGroup !== undefined) fs.chownSync(dest, uid, projectGroup);
  fs.chmodSync(dest, 0o2750);
  assert.equal(statSync(dest).mode & 0o2000, 0o2000);
  assert.deepEqual(gitCloneSha(source, dest, pinned), { ok: true });
  for (const dir of ['.git', 'nested']) {
    const stat = statSync(path.join(dest, dir));
    assert.equal(stat.mode & 0o2000, 0o2000, `${dir} must inherit setgid from the destination`);
    assert.equal(stat.gid, projectGroup ?? gid);
  }
  assert.equal(statSync(path.join(dest, 'first')).gid, projectGroup ?? gid);
});

test('SHA clone evaluates the final gitdir conditional include during checkout', (t) => {
  const root = fixture(t);
  const source = seed(path.join(root, 'source'));
  writeFileSync(path.join(source, '.gitattributes'), 'second filter=fixture\n');
  git(source, 'add', '.gitattributes');
  const pinned = commit(source, 'second');
  const includes = path.join(root, 'checkout-config');
  for (const name of ['shallow', 'full']) {
    const dest = path.join(root, name);
    mkdirSync(dest);
    const gitdir = `${dest.split(path.sep).join('/')}/.git`;
    const entries = [[`includeIf.gitdir:${gitdir}.path`, includes]];
    if (name === 'full') entries.push(['remote.origin.uploadpack', path.join(root, 'no-upload-pack')]);
    config(entries);
    writeFileSync(includes, '[filter "fixture"]\n\tsmudge = false\n\trequired = true\n');
    const result = gitCloneSha(source, dest, pinned);
    assert.equal(result.reason, 'git', 'checkout must apply the required filter for the final gitdir');
    assert.match(result.err, /smudge filter fixture failed/);
    assert.deepEqual(readdirSync(dest), []);
    writeFileSync(includes, '');
    assert.deepEqual(gitCloneSha(source, dest, pinned), { ok: true });
    assert.equal(repoHead(dest), pinned);
    assert.equal(existsSync(path.join(dest, '.git/shallow')), name === 'shallow');
  }
});

test('SHA clone uses the final gitdir URL rewrite for shallow fetch and fallback', (t) => {
  const root = fixture(t);
  const source = seed(path.join(root, 'source'));
  const pinned = repoHead(source);
  commit(source, 'later');
  const address = 'https://clone.fixture.test/source.git';
  const includes = path.join(root, 'rewrite-config');
  writeFileSync(includes, `[url "${source.split(path.sep).join('/')}"]\n\tinsteadOf = ${address}\n`);
  for (const name of ['shallow', 'fallback']) {
    const dest = path.join(root, name);
    mkdirSync(dest);
    const gitdir = `${dest.split(path.sep).join('/')}/.git`;
    const entries = [[`includeIf.gitdir:${gitdir}.path`, includes]];
    if (name === 'fallback') entries.push(['remote.origin.uploadpack', path.join(root, 'no-upload-pack')]);
    config(entries);
    assert.deepEqual(gitCloneSha(address, dest, pinned), { ok: true }, 'network commands must use the final gitdir rewrite');
    assert.equal(repoHead(dest), pinned);
    assert.equal(git(dest, 'config', '--get', 'remote.origin.url'), address);
    assert.equal(existsSync(path.join(dest, '.git/shallow')), name === 'shallow');
  }
});

test('SHA clone keeps symlink capability from a fresh init in the destination', posix, (t) => {
  const root = fixture(t);
  const source = seed(path.join(root, 'source'));
  fs.symlinkSync('first', path.join(source, 'reference'));
  git(source, 'add', 'reference');
  git(source, 'commit', '-qm', 'reference');
  const sha = repoHead(source);
  const dest = path.join(root, 'dest');
  mkdirSync(dest);
  const realEnv = { PATH: process.env.PATH };
  const stub = stubGit(t, root, `
    if (cmd === 'init' && cwd === ${JSON.stringify(dest)} && !args.includes('--template')) {
      const env = { ...process.env, ...${JSON.stringify(realEnv)} };
      const init = spawnSync('git', argv, { env, stdio: 'inherit' });
      if (init.status !== 0) process.exit(init.status ?? 128);
      // Model Git's fresh-init probe on a filesystem without symlink support.
      const capability = spawnSync('git', ['-C', cwd, 'config', 'core.symlinks', 'false'], { env, stdio: 'inherit' });
      process.exit(capability.status ?? 128);
    }
  `);
  assert.deepEqual(gitCloneSha(source, dest, sha), { ok: true });
  const link = path.join(dest, 'reference');
  assert.equal(fs.lstatSync(link).isFile(), true, 'checkout must use the symlink capability of the final filesystem');
  assert.equal(readFileSync(link, 'utf8'), 'first');
  assert.ok(stub.calls().some(({ cmd, cwd }) => cmd === 'init' && cwd === dest));
});

test('SHA clone keeps loose Git objects read-only', posix, (t) => {
  const root = fixture(t);
  const previous = process.umask(0o022);
  t.after(() => process.umask(previous));
  const source = seed(path.join(root, 'source'));
  const pinned = repoHead(source);
  const dest = path.join(root, 'dest');
  config([['fetch.unpackLimit', '100']]);
  assert.deepEqual(gitCloneSha(source, dest, pinned), { ok: true });
  const object = path.join(dest, '.git', 'objects', pinned.slice(0, 2), pinned.slice(2));
  assert.equal(statSync(object).mode & 0o777, 0o444, 'Git objects must keep their native read-only mode');
});

test('SHA clone accepts a missing destination ending in dot', (t) => {
  const root = fixture(t);
  const source = seed(path.join(root, 'source'));
  const pinned = repoHead(source);
  const dest = path.join(root, 'new');
  const input = `${dest}${path.sep}.`;
  assert.deepEqual(gitCloneSha(source, input, pinned), { ok: true });
  assert.equal(repoHead(dest), pinned);
});

test('SHA clone follows a parent link that becomes reachable after creating a component', posix, (t) => {
  const root = fixture(t);
  const source = seed(path.join(root, 'source'));
  const pinned = repoHead(source);
  const alias = path.join(root, 'alias');
  fs.symlinkSync('new', alias);
  const dest = `${root}/new/../alias/dest`;

  assert.deepEqual(gitCloneSha(source, dest, pinned), { ok: true });
  assert.equal(git(dest, 'rev-parse', 'HEAD'), pinned);
  assert.equal(repoHead(path.join(root, 'new', 'dest')), pinned);
  assert.equal(fs.readlinkSync(alias), 'new');
});

test('SHA clone reuses a component reached with different case on a case-insensitive filesystem', posix, (t) => {
  const root = fixture(t);
  mkdirSync(path.join(root, 'CaseProbe'));
  if (!existsSync(path.join(root, 'caseprobe'))) return t.skip('requires a case-insensitive filesystem');
  const source = seed(path.join(root, 'source'));
  const pinned = repoHead(source);
  const dest = path.join(root, 'empty');
  mkdirSync(dest);
  const ino = statSync(dest).ino;
  const input = `${dest}/new/../NEW/..`;

  assert.deepEqual(gitCloneSha(source, input, pinned), { ok: true });
  assert.equal(git(input, 'rev-parse', 'HEAD'), pinned);
  assert.equal(statSync(dest).ino, ino);
  assert.deepEqual(readdirSync(dest).sort(), ['.git', 'first', 'new']);
});

test('SHA clone recognizes the repository identity under a case-insensitive spelling', posix, (t) => {
  const root = fixture(t);
  mkdirSync(path.join(root, 'CaseProbe'));
  if (!existsSync(path.join(root, 'caseprobe'))) return t.skip('requires a case-insensitive filesystem');
  const source = seed(path.join(root, 'source'));
  const pinned = repoHead(source);
  for (const mode of ['shallow', 'fallback']) {
    const dest = path.join(root, mode);
    mkdirSync(dest);
    const input = `${dest}/.GIT/..`;
    config(mode === 'shallow' ? [] : [['remote.origin.uploadpack', path.join(root, 'no-upload-pack')]]);

    assert.deepEqual(gitCloneSha(source, input, pinned), { ok: true });
    assert.equal(git(input, 'rev-parse', 'HEAD'), pinned);
    assert.equal(existsSync(path.join(dest, '.git', 'shallow')), mode === 'shallow');
    assert.equal(readdirSync(dest).length, 2);
  }
});

test('SHA clone restores the parent timestamp when a later mkdir fails before Git starts', posix, (t) => {
  const root = fixture(t);
  const source = seed(path.join(root, 'source'));
  const pinned = repoHead(source);
  const dest = path.join(root, 'empty');
  const locked = path.join(root, 'locked');
  mkdirSync(dest);
  mkdirSync(locked);
  const time = new Date('2001-02-03T04:05:06.125Z');
  utimesSync(dest, time, time);
  const before = statSync(dest, { bigint: true });
  const stub = stubGit(t, root, '');
  const mkdir = fs.mkdirSync;
  let denied = 0;
  fs.mkdirSync = (dir, options) => {
    if (typeof dir === 'string' && path.basename(dir) === 'missing'
      && fs.realpathSync.native(path.dirname(dir)) === locked) {
      assert.equal(existsSync(path.join(dest, 'new')), true);
      denied++;
      throw Object.assign(new Error('EACCES: fixture mkdir denied'), { code: 'EACCES' });
    }
    return mkdir(dir, options);
  };
  syncBuiltinESMExports();
  t.after(() => {
    fs.mkdirSync = mkdir;
    syncBuiltinESMExports();
  });

  const failure = gitCloneSha(source, `${dest}/new/../../locked/missing/../../empty`, pinned);
  assert.equal(failure.reason, 'git');
  assert.match(failure.err, /EACCES: fixture mkdir denied/);
  assert.equal(denied, 1);
  assert.deepEqual(stub.calls(), []);
  assert.deepEqual(readdirSync(dest), []);
  const after = statSync(dest, { bigint: true });
  assert.equal(after.ino, before.ino);
  assert.equal(after.mtimeNs, before.mtimeNs, 'mtime changed after a partial mkdir rollback');
});

test('SHA clone reuses an existing empty destination reached through a missing path component', posix, (t) => {
  const root = fixture(t);
  const source = seed(path.join(root, 'source'));
  const pinned = repoHead(source);
  const time = new Date('2001-02-03T04:05:06.125Z');
  for (const name of ['sibling-shallow', 'child-shallow', 'child-fallback', 'git-directory-fallback']) {
    const dir = path.join(root, name);
    const dest = path.join(dir, 'empty');
    const sibling = name.startsWith('sibling');
    const component = name.startsWith('git-directory') ? '.git' : 'new';
    const parent = path.join(sibling ? dir : dest, component);
    const input = sibling ? `${parent}/../empty` : `${parent}/..`;
    mkdirSync(dest, { recursive: true, mode: 0o750 });
    const { ino, mode } = statSync(dest);
    utimesSync(dest, time, time);
    config([]);

    const fail = gitCloneSha(path.join(root, 'missing-origin'), input, pinned);
    assert.equal(fail.reason, 'git', 'the resolved empty directory must reach Git');
    assert.match(fail.err, /missing-origin/);
    assert.equal(existsSync(parent), false);
    assert.deepEqual(readdirSync(dest), []);
    assert.partialDeepStrictEqual(statSync(dest), { ino, mode, mtimeMs: time.getTime() });

    const fallback = name.endsWith('fallback');
    if (fallback) config([['remote.origin.uploadpack', path.join(root, 'no-upload-pack')]]);
    assert.deepEqual(gitCloneSha(source, input, pinned), { ok: true });
    assert.equal(repoHead(input), pinned);
    assert.equal(existsSync(path.join(dest, '.git', 'shallow')), !fallback);
    assert.partialDeepStrictEqual(statSync(dest), { ino, mode });
  }
});

test('SHA clone refuses an empty destination observed to appear after the initial snapshot', (t) => {
  const root = fixture(t);
  const source = seed(path.join(root, 'source'));
  const pinned = repoHead(source);
  const dest = path.join(root, 'dest');
  const stub = stubGit(t, root, '');
  const lstat = fs.lstatSync;
  let observed;
  fs.lstatSync = (file, options) => {
    const result = lstat(file, options);
    if (file === dest && !result && !observed) {
      mkdirSync(dest);
      observed = lstat(dest, { bigint: true });
    }
    return result;
  };
  syncBuiltinESMExports();
  t.after(() => {
    fs.lstatSync = lstat;
    syncBuiltinESMExports();
  });

  const result = gitCloneSha(source, dest, pinned);
  assert.ok(observed);
  assert.equal(result.reason, 'occupied', 'an initially missing destination must remain operation-owned');
  assert.match(result.err, /SHA clone destination changed/);
  assert.equal(lstat(dest, { bigint: true }).ino, observed.ino);
  assert.deepEqual(readdirSync(dest), []);
  assert.deepEqual(stub.calls(), []);
});

test('SHA clone refuses an occupied destination reached through a missing path component', posix, (t) => {
  const root = fixture(t);
  const source = seed(path.join(root, 'source'));
  const pinned = repoHead(source);
  const dest = path.join(root, 'occupied');
  const parent = path.join(root, 'new');
  mkdirSync(dest);
  writeFileSync(path.join(dest, 'keep'), 'existing entry');

  const result = gitCloneSha(source, `${parent}/../occupied`, pinned);
  assert.equal(result.reason, 'occupied');
  assert.match(result.err, /is not empty/);
  assert.equal(existsSync(parent), false);
  assert.deepEqual(readdirSync(dest), ['keep']);
  assert.equal(readFileSync(path.join(dest, 'keep'), 'utf8'), 'existing entry');

  const empty = path.join(root, 'empty');
  mkdirSync(empty);
  fs.symlinkSync(empty, path.join(root, 'link'));
  assert.equal(gitCloneSha(source, `${parent}/../link`, pinned).reason, 'occupied');
  assert.equal(existsSync(parent), false);
  assert.deepEqual(readdirSync(empty), []);
});

test('SHA clone reports denied timestamp restoration after rolling back the checkout and path components', posix, (t) => {
  const root = fixture(t);
  const source = seed(path.join(root, 'source'));
  const pinned = repoHead(source);
  const dest = path.join(root, 'empty');
  const parent = path.join(root, 'new');
  mkdirSync(dest);
  const time = new Date('2001-02-03T04:05:06.125Z');
  utimesSync(dest, time, time);
  const { ino, mode } = statSync(dest);

  const utimes = fs.utimesSync;
  let attempts = 0;
  fs.utimesSync = (file, atime, mtime) => {
    if (file !== dest) return utimes(file, atime, mtime);
    attempts++;
    throw Object.assign(new Error('EPERM: fixture timestamp restoration denied'), { code: 'EPERM' });
  };
  syncBuiltinESMExports();
  t.after(() => {
    fs.utimesSync = utimes;
    syncBuiltinESMExports();
  });

  const failure = gitCloneSha(path.join(root, 'missing-origin'), `${parent}/../empty`, pinned);
  assert.equal(failure.reason, 'git');
  assert.match(failure.err, /^fatal:.*missing-origin/m);
  assert.match(failure.err, /Could not restore SHA clone destination timestamps: EPERM/);
  assert.ok(failure.previous?.includes('missing-origin'));
  assert.equal(attempts, 1);
  assert.equal(existsSync(parent), false);
  assert.deepEqual(readdirSync(dest), []);
  assert.partialDeepStrictEqual(statSync(dest), { ino, mode });
});

test('SHA clone keeps the destination when birthtime reports the mutable ctime', (t) => {
  const root = fixture(t);
  const source = seed(path.join(root, 'source'));
  const dest = path.join(root, 'dest');
  const sha = repoHead(source);
  mkdirSync(dest);
  const { lstatSync: lstat } = fs;
  let samples = 0;
  fs.lstatSync = (file, options) => {
    const stat = lstat(file, options);
    if (stat && options?.bigint && file === dest) stat.ctimeNs = stat.birthtimeNs = BigInt(++samples);
    return stat;
  };
  syncBuiltinESMExports();
  t.after(() => {
    fs.lstatSync = lstat;
    syncBuiltinESMExports();
  });

  assert.equal(gitCloneSha(source, dest, '0'.repeat(39) + '1').reason, 'git');
  assert.deepEqual(readdirSync(dest), [], 'mutable timestamps must not prevent rollback');
  assert.deepEqual(gitCloneSha(source, dest, sha), { ok: true });
  assert.equal(repoHead(dest), sha);
  assert.ok(samples > 1);
});

test('SHA clone preserves a checked-out symbolic link', posix, (t) => {
  const root = fixture(t);
  const source = seed(path.join(root, 'source'));
  fs.symlinkSync('first', path.join(source, 'reference'));
  git(source, 'add', 'reference');
  git(source, 'commit', '-qm', 'reference');
  const dest = path.join(root, 'dest');
  assert.deepEqual(gitCloneSha(source, dest, repoHead(source)), { ok: true });
  assert.equal(fs.readlinkSync(path.join(dest, 'reference')), 'first');
});

test('invalid and missing SHA refuse without leaving a clone or touching an occupied directory', (t) => {
  const root = fixture(t);
  const source = seed(path.join(root, 'source'));
  const pinned = repoHead(source);
  const dest = path.join(root, 'dest');
  assert.deepEqual(gitCloneSha(source, dest, 'abc123'), { ok: false, reason: 'git', err: 'Expected a full Git SHA' });
  assert.equal(existsSync(dest), false);
  const missing = gitCloneSha(source, dest, '0'.repeat(39) + '1');
  assert.equal(missing.ok, false);
  assert.equal(missing.reason, 'git');
  assert.ok(missing.err);
  assert.equal(existsSync(dest), false);
  const noSource = gitCloneSha(path.join(root, 'missing-origin'), dest, pinned);
  assert.equal(noSource.ok, false);
  assert.ok(noSource.previous);
  assert.equal(existsSync(dest), false);
  const nested = path.join(root, 'absent-parent', 'nested', 'dest');
  assert.equal(gitCloneSha(source, nested, '0'.repeat(39) + '1').reason, 'git');
  assert.equal(existsSync(path.join(root, 'absent-parent')), false);
  mkdirSync(dest);
  writeFileSync(path.join(dest, 'keep'), 'unrelated content');
  const occupied = gitCloneSha(source, dest, pinned);
  assert.equal(occupied.reason, 'occupied');
  assert.match(occupied.err, /is not empty/);
  assert.equal(readFileSync(path.join(dest, 'keep'), 'utf8'), 'unrelated content');
  assert.equal(existsSync(path.join(dest, '.git')), false);
  const file = path.join(dest, 'keep');
  assert.equal(gitCloneSha(source, file, pinned).reason, 'occupied');
  assert.equal(readFileSync(file, 'utf8'), 'unrelated content');
});

test('a failed SHA clone preserves the existing empty directory', (t) => {
  const root = fixture(t);
  const source = seed(path.join(root, 'source'));
  const dest = path.join(root, 'dest');
  mkdirSync(dest, { mode: 0o750 });
  utimesSync(dest, 1_600_000_000, 1_600_000_000);
  const { dev, ino, mode, uid, gid, mtimeNs } = statSync(dest, { bigint: true });

  const missingSource = gitCloneSha(path.join(root, 'missing-origin'), dest, repoHead(source));
  assert.equal(missingSource.reason, 'git');
  assert.ok(missingSource.previous);
  assert.equal(existsSync(dest), true, 'the directory must survive a failed full clone');
  assert.partialDeepStrictEqual(statSync(dest, { bigint: true }), { dev, ino, mode, uid, gid, mtimeNs });
  assert.deepEqual(readdirSync(dest), []);

  const missingCommit = gitCloneSha(source, dest, '0'.repeat(39) + '1');
  assert.equal(missingCommit.reason, 'git');
  assert.equal(missingCommit.previous, undefined);
  assert.equal(existsSync(dest), true, 'the directory must survive a failed checkout');
  assert.partialDeepStrictEqual(statSync(dest, { bigint: true }), { dev, ino, mode, uid, gid, mtimeNs });
  assert.deepEqual(readdirSync(dest), []);
});

test('SHA clone can retry after Git cannot finish the checkout', (t) => {
  const root = fixture(t);
  const source = seed(path.join(root, 'source'));
  writeFileSync(path.join(source, '.gitattributes'), 'second filter=fixture\n');
  git(source, 'add', '.gitattributes');
  const pinned = commit(source, 'second');
  const existing = path.join(root, 'existing');
  const missing = path.join(root, 'missing');
  mkdirSync(existing, { mode: 0o750 });
  const mtime = new Date('2001-02-03T04:05:06.125Z');
  utimesSync(existing, mtime, mtime);
  const { ino, mode } = statSync(existing, { bigint: true });
  const expectedMtime = BigInt(mtime.getTime()) * 1_000_000n;
  assert.equal(statSync(existing, { bigint: true }).mtimeNs, expectedMtime);
  config([['filter.fixture.smudge', 'false'], ['filter.fixture.required', 'true']]);
  for (const dest of [existing, missing]) {
    const result = gitCloneSha(source, dest, pinned);
    assert.equal(result.reason, 'git');
    assert.match(result.err, /smudge filter fixture failed/);
  }
  assert.partialDeepStrictEqual(statSync(existing, { bigint: true }), { ino, mode });
  assert.equal(statSync(existing, { bigint: true }).mtimeNs, expectedMtime, 'a failed checkout must restore the exact set mtime');
  assert.deepEqual(readdirSync(existing), []);
  assert.equal(existsSync(missing), false);

  config([]);
  for (const dest of [existing, missing]) {
    assert.deepEqual(gitCloneSha(source, dest, pinned), { ok: true });
    assert.equal(repoHead(dest), pinned);
  }
});

test('SHA clone removes its partial installation and can retry', (t) => {
  const root = fixture(t);
  const source = seed(path.join(root, 'source'));
  const pinned = repoHead(source);
  stubGit(t, root, `
    if (cmd === 'init' && process.env.GIT_FIXTURE_FAIL_INSTALL) {
      const { mkdirSync, writeFileSync } = await import('node:fs');
      const path = await import('node:path');
      mkdirSync(path.join(cwd, '.git', 'objects'), { recursive: true });
      writeFileSync(path.join(cwd, '.git', 'config'), 'fixture partial install');
      console.error('fixture installation failure');
      process.exit(1);
    }
  `);

  for (const existing of [true, false]) {
    const parent = existing ? root : path.join(root, 'new-parent', 'nested');
    const dest = path.join(parent, 'dest');
    if (existing) mkdirSync(dest, { mode: 0o750 });
    const before = existing ? statSync(dest) : null;
    const auth = { args: [], env: { GIT_FIXTURE_FAIL_INSTALL: '1' } };
    const result = gitCloneSha(source, dest, pinned, { auth });
    assert.equal(result.ok, false, 'an installation error must fail the clone');
    if (before) {
      assert.deepEqual(readdirSync(dest), [], 'an ordinary installation failure must leave no checkout entries');
      assert.partialDeepStrictEqual(statSync(dest), { ino: before.ino, mode: before.mode });
    } else assert.equal(existsSync(path.join(root, 'new-parent')), false);
    assert.equal(result.reason, 'git');
    assert.match(result.err, /fixture installation failure/);
    assert.equal(readdirSync(root).some((entry) => entry.startsWith('.agent-hands-clone-')), false);

    assert.deepEqual(gitCloneSha(source, dest, pinned), { ok: true });
    assert.equal(repoHead(dest), pinned);
    assert.deepEqual(readdirSync(dest).sort(), ['.git', 'first']);
  }
});

test('SHA clone keeps the Git error and removes an empty destination it cannot traverse', posix, (t) => {
  if (process.getuid() === 0) return t.skip('requires an unprivileged user');
  const root = fixture(t);
  const source = seed(path.join(root, 'source'));
  const pinned = repoHead(source);
  const dest = path.join(root, 'dest');
  const stub = stubGit(t, root, '');
  const mask = process.umask(0o111);
  let result;
  try { result = gitCloneSha(source, dest, pinned); }
  finally { process.umask(mask); }

  assert.equal(result.reason, 'git');
  assert.match(result.err, /^fatal:.*Permission denied/m);
  assert.match(result.err, /Could not inspect SHA clone destination: EACCES/);
  assert.deepEqual(stub.calls().map(({ cmd }) => cmd), ['init']);
  assert.equal(existsSync(dest), false, 'failed clone left its destination');
});

test('SHA clone reports a created parent retained because it contains a foreign file', (t) => {
  const root = fixture(t);
  const source = seed(path.join(root, 'source'));
  const pinned = repoHead(source);
  const parent = path.join(root, 'new-parent');
  const dest = path.join(parent, 'dest');
  const marker = path.join(parent, 'keep');
  stubGit(t, root, `
    if (cmd === 'init') {
      (await import('node:fs')).writeFileSync(${JSON.stringify(marker)}, 'keep', { flag: 'wx' });
      console.error('fixture init failure');
      process.exit(1);
    }
  `);

  const result = gitCloneSha(source, dest, pinned);
  assert.equal(result.reason, 'git');
  assert.equal(existsSync(dest), false);
  assert.equal(readFileSync(marker, 'utf8'), 'keep');
  assert.deepEqual(readdirSync(parent), ['keep']);
  assert.equal(result.err, `fixture init failure\nRetained nonempty SHA clone directory: ${parent}`);
});

test('SHA clone reports a created parent retained after its identity changes', posix, (t) => {
  const root = fixture(t);
  const source = seed(path.join(root, 'source'));
  const pinned = repoHead(source);
  const parent = path.join(root, 'new');
  const dest = path.join(root, 'empty');
  mkdirSync(dest);
  stubGit(t, root, `
    if (cmd === 'init') {
      console.error('fixture init failure');
      process.exit(1);
    }
  `);

  const lstat = fs.lstatSync;
  let observed = 0;
  fs.lstatSync = (file, options) => {
    const stat = lstat(file, options);
    if (stat && file === parent && options?.bigint && options.throwIfNoEntry === false) {
      stat.ino += 1n;
      observed++;
    }
    return stat;
  };
  syncBuiltinESMExports();
  t.after(() => {
    fs.lstatSync = lstat;
    syncBuiltinESMExports();
  });

  const result = gitCloneSha(source, `${parent}/../empty`, pinned);
  assert.equal(observed, 1);
  assert.equal(result.reason, 'git');
  assert.deepEqual(readdirSync(parent), []);
  assert.deepEqual(readdirSync(dest), []);
  assert.equal(result.err, `fixture init failure\nRetained changed SHA clone directory: ${parent}`);
});

test('SHA clone preserves the fetch failure when fallback cleanup fails', (t) => {
  const root = fixture(t);
  const source = seed(path.join(root, 'source'));
  const pinned = repoHead(source);
  const dest = path.join(root, 'dest');
  const gitDir = path.join(dest, '.git');
  mkdirSync(dest);
  const time = new Date('2001-02-03T04:05:06.125Z');
  utimesSync(dest, time, time);
  const before = statSync(dest);
  const stub = stubGit(t, root, `
    if (cmd === 'fetch' && process.env.GIT_FIXTURE_FAIL_FETCH) {
      console.error('fixture fetch failure');
      process.exit(1);
    }
  `);

  const rm = fs.rmSync;
  let attempts = 0;
  fs.rmSync = (file, options) => {
    if (file === gitDir && ++attempts === 1) {
      throw Object.assign(new Error('EACCES: fixture cleanup denied'), { code: 'EACCES' });
    }
    return rm(file, options);
  };
  syncBuiltinESMExports();
  t.after(() => {
    fs.rmSync = rm;
    syncBuiltinESMExports();
  });

  const result = gitCloneSha(source, dest, pinned, { auth: { args: [], env: { GIT_FIXTURE_FAIL_FETCH: '1' } } });
  assert.equal(result.reason, 'git');
  assert.equal(result.err, 'fixture fetch failure\nCould not remove SHA clone repository before fallback: EACCES: fixture cleanup denied');
  assert.equal(attempts, 2, 'rollback must retry removal of its repository');
  assert.deepEqual(stub.calls().map(({ cmd }) => cmd), ['init', 'remote', 'fetch']);
  assert.deepEqual(readdirSync(dest), []);
  assert.partialDeepStrictEqual(statSync(dest), { ino: before.ino, mode: before.mode, mtimeMs: before.mtimeMs });

  assert.deepEqual(gitCloneSha(source, dest, pinned), { ok: true });
  assert.equal(repoHead(dest), pinned);
});

for (const change of ['repository replaced', 'destination replaced', 'repository missing']) {
  test(`SHA clone diagnoses paths during fallback rollback: ${change}`, (t) => {
    const root = fixture(t);
    const source = seed(path.join(root, 'source'));
    const pinned = repoHead(source);
    const dest = path.join(root, 'dest');
    const gitDir = path.join(dest, '.git');
    const affected = change === 'destination replaced' ? dest : gitDir;
    const missing = change === 'repository missing';
    const marker = path.join(affected, 'keep');
    mkdirSync(dest);
    const stub = stubGit(t, root, `
      if (cmd === 'fetch') {
        console.error('fixture fetch failure');
        process.exit(1);
      }
    `);

    const { lstatSync: lstat, rmSync: rm } = fs;
    let attempts = 0;
    let observed = 0;
    fs.rmSync = (file, options) => {
      if (file !== gitDir || ++attempts !== 1) return rm(file, options);
      if (missing) rm(file, options);
      else writeFileSync(marker, 'keep', { flag: 'wx' });
      throw Object.assign(new Error('EACCES: fixture cleanup denied'), { code: 'EACCES' });
    };
    fs.lstatSync = (file, options) => {
      const stat = lstat(file, options);
      if (attempts && file === affected && options?.bigint) {
        observed++;
        if (stat && !missing) stat.ino += 1n;
      }
      return stat;
    };
    syncBuiltinESMExports();
    t.after(() => {
      fs.lstatSync = lstat;
      fs.rmSync = rm;
      syncBuiltinESMExports();
    });

    const result = gitCloneSha(source, dest, pinned);
    assert.equal(result.reason, 'git');
    assert.equal(attempts, 1, 'rollback must not delete an unowned repository');
    assert.equal(observed, 1, 'rollback must inspect the affected path');
    assert.deepEqual(stub.calls().map(({ cmd }) => cmd), ['init', 'remote', 'fetch']);
    if (missing) assert.equal(existsSync(gitDir), false);
    else assert.equal(readFileSync(marker, 'utf8'), 'keep');
    const details = [
      'fixture fetch failure',
      'Could not remove SHA clone repository before fallback: EACCES: fixture cleanup denied',
    ];
    if (!missing) details.push(`Retained changed SHA clone directory: ${affected}`);
    assert.equal(result.err, details.join('\n'));
  });
}

test('SHA clone reports an unexpected entry found only during rollback', (t) => {
  const root = fixture(t);
  const source = seed(path.join(root, 'source'));
  const pinned = repoHead(source);
  const dest = path.join(root, 'dest');
  const gitDir = path.join(dest, '.git');
  const marker = path.join(dest, 'keep');
  mkdirSync(dest);
  const { ino, mode } = statSync(dest);
  const before = new Date('2001-02-03T04:05:06.125Z');
  const changed = new Date('2002-03-04T05:06:07.250Z');
  utimesSync(dest, before, before);
  const stub = stubGit(t, root, `
    if (cmd === 'remote') {
      console.error('fixture remote add failure');
      process.exit(1);
    }
  `);

  const rm = fs.rmSync;
  fs.rmSync = (file, options) => {
    rm(file, options);
    if (file === gitDir) {
      writeFileSync(marker, 'keep', { flag: 'wx' });
      utimesSync(dest, changed, changed);
    }
  };
  syncBuiltinESMExports();
  t.after(() => {
    fs.rmSync = rm;
    syncBuiltinESMExports();
  });

  const result = gitCloneSha(source, dest, pinned);
  assert.equal(result.reason, 'git');
  assert.deepEqual(stub.calls().map(({ cmd }) => cmd), ['init', 'remote']);
  assert.deepEqual(readdirSync(dest), ['keep']);
  assert.equal(readFileSync(marker, 'utf8'), 'keep');
  assert.partialDeepStrictEqual(statSync(dest), { ino, mode, mtimeMs: changed.getTime() });
  assert.equal(result.err, `fixture remote add failure\nUnexpected entry found during SHA clone rollback: ${marker}`);
});

test('SHA clone preserves foreign entries found after fetching and skips fallback', (t) => {
  const root = fixture(t);
  const source = seed(path.join(root, 'source'));
  const pinned = repoHead(source);
  const saved = path.join(root, 'saved-git-directory');
  const stub = stubGit(t, root, `
    if (cmd === 'fetch') {
      const { mkdirSync, renameSync, writeFileSync } = await import('node:fs');
      const path = await import('node:path');
      if (process.env.GIT_FIXTURE_REPLACE_REPOSITORY) {
        const gitDir = path.join(cwd, '.git');
        renameSync(gitDir, ${JSON.stringify(saved)});
        mkdirSync(gitDir);
        writeFileSync(path.join(gitDir, 'marker'), 'replacement repository');
      } else {
        const marker = process.env.GIT_FIXTURE_NESTED_MARKER ? path.join('new', 'marker') : 'first';
        writeFileSync(path.join(cwd, marker), 'foreign marker', { flag: 'wx' });
      }
      console.error('fixture fetch failure');
      process.exit(1);
    }
  `);

  for (const name of ['existing', 'missing', 'replacement', 'scaffold']) {
    const dest = path.join(root, name);
    if (name !== 'missing') mkdirSync(dest);
    const replaced = name === 'replacement';
    const scaffold = name === 'scaffold';
    const env = { GIT_FIXTURE_REPLACE_REPOSITORY: replaced ? '1' : '', GIT_FIXTURE_NESTED_MARKER: scaffold ? '1' : '' };
    const input = scaffold ? `${dest}${path.sep}new${path.sep}..` : dest;
    stub.reset();
    const result = gitCloneSha(source, input, pinned, { auth: { args: [], env } });
    assert.equal(result.reason, 'occupied', 'an observed foreign entry must stop the clone');
    assert.match(result.err, /SHA clone destination changed during the operation/);
    assert.deepEqual(readdirSync(dest), [replaced ? '.git' : scaffold ? 'new' : 'first']);
    const marker = path.join(dest, replaced ? '.git/marker' : scaffold ? 'new/marker' : 'first');
    assert.equal(readFileSync(marker, 'utf8'), replaced ? 'replacement repository' : 'foreign marker');
    assert.deepEqual(stub.calls().map(({ cmd }) => cmd), ['init', 'remote', 'fetch']);
  }
});

test('SHA clone fills an existing writable directory under a read-only parent', posix, (t) => {
  const root = fixture(t);
  const source = seed(path.join(root, 'source'));
  const parent = path.join(root, 'parent');
  mkdirSync(parent);
  const dest = fs.mkdtempSync(path.join(parent, '.source-'));
  const { ino, mode } = statSync(dest);
  fs.chmodSync(parent, 0o555);
  try {
    const pinned = repoHead(source);
    assert.deepEqual(gitCloneSha(source, dest, pinned), { ok: true });
    assert.equal(repoHead(dest), pinned);
    assert.partialDeepStrictEqual(statSync(dest), { ino, mode });
    assert.deepEqual(readdirSync(parent), [path.basename(dest)]);
  } finally { fs.chmodSync(parent, 0o755); }
});

test('fetch uses an explicit origin address, updates FETCH_HEAD and refuses a missing ref', (t) => {
  const root = fixture(t);
  const source = seed(path.join(root, 'source'));
  const work = checkout(source, path.join(root, 'work'));
  const original = repoHead(work);
  assert.equal(fetchTarget(source), 'origin');
  assert.equal(fetchTarget(work), source);
  const next = commit(source, 'second');
  assert.equal(gitFetch(work, fetchTarget(work), ['main']).status, 0);
  assert.equal(git(work, 'rev-parse', 'FETCH_HEAD'), next);
  assert.equal(repoHead(work), original);
  git(work, 'merge', '--ff-only', 'FETCH_HEAD');
  assert.equal(repoHead(work), next);
  assert.equal(readFileSync(path.join(work, 'second'), 'utf8'), 'second\n');
  const missing = gitFetch(work, fetchTarget(work), ['no-such-branch']);
  assert.notEqual(missing.status, 0);
  assert.match(gitError(missing), /couldn't find remote ref no-such-branch/);
  assert.equal(repoHead(work), next);
});

test('ls-remote returns tag refs only and distinguishes an unreachable source', (t) => {
  const root = fixture(t);
  const source = seed(path.join(root, 'source'));
  git(source, 'tag', 'v1.0.0');
  git(source, 'tag', '-am', 'release', 'v2.0.0');
  assert.deepEqual(gitLsRemoteTags(source), ['v1.0.0', 'v2.0.0']);
  assert.equal(gitLsRemoteTags(path.join(root, 'missing')), null);
  assert.deepEqual(gitLsRemoteTags(seed(path.join(root, 'untagged'))), []);
});

test('clone retains the address passed by the caller and redacts authentication errors', (t) => {
  const root = fixture(t);
  const source = seed(path.join(root, 'source'));
  const url = 'https://code.one.test/group/repo.git';
  config([[`url.${source}.insteadOf`, url]]);
  const dir = path.join(root, 'clone');
  assert.deepEqual(gitClone(url, dir), { ok: true });
  assert.equal(git(dir, 'config', '--get', 'remote.origin.url'), url);
  const secret = 'sample-private-value';
  config([[`url.${root}/${secret}.insteadOf`, url]]);
  const refused = gitClone(url, path.join(root, 'failure'), { auth: { args: [], env: {}, secret } });
  assert.equal(refused.ok, false);
  assert.match(refused.err, /\*\*\*/);
  assert.equal(refused.err.includes(secret), false);
  assert.equal(gitError({ status: 128, stderr: 'fatal: ordinary failure\n' }), 'fatal: ordinary failure');
});

test('ordinary and pinned clone report a timeout and clean up after an unfinished Git process', (t) => {
  const root = fixture(t);
  assert.ok(GIT_CLONE_TIMEOUT_MS > GIT_NET_TIMEOUT_MS);
  const stub = stubGit(t, root, `await new Promise((resolve) => setTimeout(resolve, 60_000));`);
  const dest = path.join(root, 'clone');
  const start = Date.now();
  const timeoutMs = 1500;
  for (const result of [gitClone('source', dest, { timeoutMs }), gitCloneSha('source', dest, '1'.repeat(40), { timeoutMs })]) {
    assert.deepEqual(result, { ok: false, reason: 'timeout', err: 'Git clone timed out after 1.5 s' });
  }
  assert.deepEqual(stub.calls().map(({ cmd }) => cmd), ['clone', 'init']);
  assert.equal(existsSync(dest), false);
  assert.ok(Date.now() - start < 10_000);
  assert.equal(timedOut({ status: null, error: { code: 'ETIMEDOUT' } }), true);
  assert.equal(timedOut({ status: 128 }), false);
});

test('the requested Git launcher is witnessed inside the actual child', (t) => {
  const root = fixture(t);
  const expected = process.platform === 'win32' || process.env.FIXTURE_NODE_GIT_LAUNCHER === '1' ? 'node' : 'path';
  const stub = stubGit(t, root, `if (cmd === '--version') { console.log('fixture'); process.exit(0); }`);
  assert.equal(git(root, '--version'), 'fixture');
  assert.deepEqual(stub.calls().map(({ launcher }) => launcher), [expected]);
});

test('clone kills a Git process that ignores SIGTERM', posix, (t) => {
  const root = fixture(t);
  const handlerReady = path.join(root, 'handler-ready');
  stubGit(t, root, `
    const { writeFileSync } = await import('node:fs');
    process.on('SIGTERM', () => {});
    writeFileSync(${JSON.stringify(handlerReady)}, 'ready');
    await new Promise((resolve) => setTimeout(resolve, 60_000));
  `);
  assert.equal(gitClone('source', path.join(root, 'clone'), { timeoutMs: 1500 }).reason, 'timeout');
  assert.equal(existsSync(handlerReady), true);
});
