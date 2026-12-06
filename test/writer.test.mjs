import assert from 'node:assert/strict';
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { removeTemporarySnapshot, sha256, switchDirectoryBinding, writeAtomic } from '../dist/layout/fs.js';
import { Writer } from '../dist/layout/writer.js';
import { scratch, put } from './fixtures.mjs';
import { artifactLayout, createOutputWriter } from 'agent-hands';

const nativePublication = process.platform === 'darwin' && process.arch === 'arm64' && !!process.getBuiltinModule('node:ffi');
const testPublication = (name, callback) => test(name, { skip: !nativePublication && 'requires macOS arm64 with node:ffi' }, callback);

function confirmedStore(options) {
  fs.mkdirSync(options.artifacts, { recursive: true });
  const physical = fs.realpathSync(options.artifacts);
  const { dev, ino } = fs.lstatSync(physical, { bigint: true });
  return { ...options, trustedArtifacts: { path: physical, dev: String(dev), ino: String(ino) } };
}

const fixtureArtifactLayout = (groups, options) => artifactLayout(groups, confirmedStore(options));

test('copied files keep executable bits and exclude only incidental entries', async t => {
  const dir = scratch(t), root = path.join(dir, 'out'), source = path.join(dir, 'source');
  for (const name of ['script.py', 'run', '.DS_Store', '.git/config', 'cache/__pycache__/stale.pyc', 'kept.pyc', '__pycache__']) put(source, name, name);
  const copy = (files = {}) => {
    const writer = new Writer(root, { files });
    writer.copyDir(source, 'skills');
    writer.apply();
    return writer;
  };
  const initial = copy();
  assert.deepEqual(Object.keys(initial.files).sort(), ['skills/__pycache__', 'skills/kept.pyc', 'skills/run', 'skills/script.py']);
  if (process.platform !== 'win32') {
    fs.chmodSync(path.join(source, 'run'), 0o755);
    const executable = copy(initial.files);
    assert.equal(fs.statSync(path.join(root, 'skills/run')).mode & 0o111, 0o111);
    assert.equal(executable.files['skills/run'],initial.files['skills/run']);
  }
  put(root, 'skills/foreign.pyc', 'foreign');
  fs.unlinkSync(path.join(source, 'kept.pyc'));
  const next = copy(initial.files);
  assert.equal(fs.existsSync(path.join(root, 'skills/kept.pyc')), false);
  assert.equal(fs.readFileSync(path.join(root, 'skills/foreign.pyc'), 'utf8'), 'foreign');
  assert.deepEqual(copy(next.files).files, next.files);
});

test('copy reports a skipped source link with origin instead of following it', t => {
  const root = scratch(t), source = path.join(root,'source');
  const regular = put(source,'regular','bytes'), link = path.join(source,'link');
  fs.symlinkSync(regular,link);
  const writer = new Writer(root,{files:{}}), diagnostics=[];
  writer.copyDir(source,'output',{origin:'catalog',skipped:entry=>diagnostics.push(entry)});
  writer.apply();
  assert.deepEqual(diagnostics,[{src:link,rel:'output/link',origin:'catalog',symbolic:true}]);
  assert.equal(fs.existsSync(path.join(root,'output/link')),false);
  assert.equal(fs.readFileSync(path.join(root,'output/regular'),'utf8'),'bytes');
});

test('duplicate bytes coalesce; divergent or escaping staging refuses before any write', t => {
  const root = scratch(t);
  const writer = new Writer(root, { files: {} });
  writer.stage('again', 'bytes', { origin: 'first' });
  writer.stage('again', 'bytes', { origin: 'second' });
  writer.apply();
  assert.deepEqual(writer.written, ['again']);
  for (const bad of ['divergent', 'escape']) {
    const pending = new Writer(root, { files: writer.files });
    pending.stage('new', 'some bytes');
    if (bad === 'divergent') pending.stage('new', 'different', { origin: 'another source' });
    else pending.stage('../outside', 'outside', { origin: 'other source' });
    assert.throws(() => pending.apply(), bad === 'divergent' ? /collision.*new.*another source/ : /escapes.*outside/);
    assert.equal(fs.existsSync(path.join(root, 'new')), false);
  }
});

test('copy refuses an escaping tree and prune ignores an escaping legacy ownership path', t => {
  const dir=scratch(t), root=path.join(dir,'workspace'), source=path.join(dir,'source');
  fs.mkdirSync(root); put(source,'SKILL.md','source');
  const outside = put(dir,'untouched.md','foreign');
  const writer = new Writer(root,{files:{}});
  writer.copyDir(source,'../escaped',{origin:'catalog'});
  assert.throws(()=>writer.apply(),/Output escapes the root: .*escaped\/SKILL.md/);
  assert.equal(fs.existsSync(path.join(dir,'escaped')),false);
  assert.deepEqual(fs.readdirSync(root),[]);
  const legacy = new Writer(root,{files:{'../untouched.md':sha256('foreign')}});
  assert.deepEqual(legacy.apply(),[]);
  assert.equal(fs.readFileSync(outside,'utf8'),'foreign');
});

test('state writes replace the inode, keep the old bytes on refusal, and leave no temporary file', t => {
  const root = scratch(t), file = path.join(root, 'nested/state.json'), old = path.join(root, 'old');
  writeAtomic(file, 'first', { mode: 0o600 });
  fs.linkSync(file, old);
  writeAtomic(file, 'second', { mode: 0o600 });
  assert.equal(fs.readFileSync(old, 'utf8'), 'first');
  assert.throws(() => writeAtomic(file, 'failed', { stagingDir: old }));
  assert.equal(fs.readFileSync(file, 'utf8'), 'second');
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ['state.json']);
  const occupied = path.join(root,'occupied');
  put(occupied,'foreign','keep');
  assert.throws(()=>writeAtomic(occupied,'third'));
  assert.deepEqual(fs.readdirSync(root).sort(),['nested','occupied','old']);
  assert.equal(fs.readFileSync(path.join(occupied,'foreign'),'utf8'),'keep');
});

test('late failure restores secure MCP contents and the requested rollback mode', async t => {
  if (process.platform === 'win32') return;
  const root = scratch(t), rel = 'mcp.json', file = put(root,rel,'previous');
  for (const restoreOriginalMode of [false,true]) {
    fs.chmodSync(file,0o640);
    const writer = new Writer(root,{files:{}},{adopt:true});
    writer.stage(rel,'next');
    const atomic = {paths:new Set([rel]),restoreOriginalMode};
    await assert.rejects(writer.transaction([],async()=>{
      writer.commit(undefined,atomic);
      assert.equal(fs.statSync(file).mode & 0o777,0o600);
      throw new Error('late failure');
    },{atomic}),/late failure/);
    assert.equal(fs.readFileSync(file,'utf8'),'previous');
    assert.equal(fs.statSync(file).mode & 0o777,restoreOriginalMode ? 0o640 : 0o600);
  }
});

test('late failure restores executable permissions on changed and unchanged file bytes', async t => {
  if (process.platform === 'win32') return;
  const root=scratch(t), file=put(root,'script','old');
  fs.chmodSync(file,0o640);
  for (const bytes of ['new','old']) {
    const writer=new Writer(root,{files:{}},{adopt:true});
    writer.stage('script',bytes,{mode:0o111});
    await assert.rejects(writer.transaction([],async()=>{
      writer.commit();
      assert.equal(fs.statSync(file).mode & 0o111,0o111);
      throw new Error('late failure');
    }),/late failure/);
    assert.equal(fs.readFileSync(file,'utf8'),'old');
    assert.equal(fs.statSync(file).mode & 0o777,0o640);
  }
});

testPublication('root writer journals secure writes, owned pruning and shared alias changes through the caller', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'output-writer-'));
  t.after(() => removeTemporarySnapshot(dir));
  const root = path.join(dir,'workspace');
  fs.mkdirSync(root);
  const old = put(root,'retired','owned'), settings = put(root,'settings.json','previous');
  const link = path.join(root,'generated');
  const files = {retired:sha256('owned'),'settings.json':sha256('previous')};
  const artifacts = fixtureArtifactLayout(['generated'], {root:dir,artifacts:path.join(dir,'store'),renderer:1});
  const prepare = () => {
    const writer = createOutputWriter(root,{files},{artifacts});
    writer.stage('generated/one','artifact');
    writer.stage('settings.json','next');
    writer.preflight();
    return writer;
  };
  const writer = prepare();
  const target = artifacts.prepare('generated',writer.staged);
  assert.equal(fs.existsSync(link),false);
  const undo = [], events = [];
  const mutations = {
    bind(file, dest) {
      assert.equal(file,link);
      assert.equal(dest,target);
      fs.symlinkSync(dest,file,process.platform === 'win32' ? 'junction' : 'dir');
      events.push('bind');
      undo.push(() => fs.unlinkSync(file));
    },
    write(file, bytes, mode) {
      assert.equal(file,settings);
      assert.equal(mode,0o600);
      const prior = fs.readFileSync(file);
      writeAtomic(file,bytes,{mode});
      events.push('write');
      undo.push(() => fs.writeFileSync(file,prior));
    },
    remove(file) {
      assert.equal(file,old);
      const prior = fs.readFileSync(file);
      fs.unlinkSync(file);
      events.push('remove');
      undo.push(() => fs.writeFileSync(file,prior));
    },
  };
  assert.deepEqual(writer.apply(undefined,{paths:new Set(['settings.json'])},mutations),['retired']);
  assert.deepEqual(events,['bind','write','remove']);
  assert.equal(fs.readFileSync(path.join(link,'one'),'utf8'),'artifact');
  for (const rollback of undo.reverse()) rollback();
  assert.equal(fs.existsSync(link),false);
  assert.equal(fs.readFileSync(settings,'utf8'),'previous');
  assert.equal(fs.readFileSync(old,'utf8'),'owned');
  const stale = prepare();
  fs.writeFileSync(settings,'edited');
  assert.throws(() => stale.apply(undefined,undefined,mutations),/Staged output changed: settings.json/);
  assert.deepEqual(events,['bind','write','remove']);
  assert.equal(fs.readFileSync(settings,'utf8'),'edited');
});

testPublication('shared artifacts are immutable, isolated per consumer, and bindings roll back on a late refusal', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'resource-artifacts-'));
  t.after(() => removeTemporarySnapshot(dir));
  const store = path.join(dir, 'store'), a = path.join(dir, 'one'), b = path.join(dir, 'two');
  fs.mkdirSync(a); fs.mkdirSync(b);
  const artifacts = fixtureArtifactLayout(['native/skills'], { root: dir, artifacts: store, renderer: 1 });
  const rel = 'native/skills/check/SKILL.md', config = 'settings.json';
  const prepare = (root, files, body) => {
    const writer = new Writer(root, { files }, { artifacts });
    writer.stage(rel, body);
    writer.stage(config, body);
    return writer;
  };
  const first = prepare(a, {}, 'old'); first.apply();
  const peer = prepare(b, {}, 'old'); peer.apply();
  const binding = path.join(a, 'native/skills');
  const initialTarget = fs.realpathSync(binding);
  assert.equal(fs.realpathSync(path.join(b, 'native/skills')), initialTarget);
  if (process.platform !== 'win32') assert.equal(fs.statSync(path.join(a, rel)).mode & 0o222, 0);
  const pending = prepare(a, first.files, 'new');
  const oldSource=path.join(dir,'source-old'), newSource=path.join(dir,'source-new');
  put(oldSource,'file','before'); put(newSource,'file','after');
  const sourceBinding=path.join(a,'selected-source');
  switchDirectoryBinding(sourceBinding,oldSource,{hadOld:false}).finalize();
  await assert.rejects(pending.transaction([], async () => {
    pending.apply();
    assert.notEqual(fs.realpathSync(binding), initialTarget);
    assert.equal(fs.readFileSync(path.join(a, config), 'utf8'), 'new');
    assert.equal(fs.readFileSync(path.join(sourceBinding,'file'),'utf8'),'after');
    throw new Error('late refusal');
  },{commitBindings:()=>switchDirectoryBinding(sourceBinding,newSource,{hadOld:true})}), /late refusal/);
  assert.equal(fs.realpathSync(binding), initialTarget);
  assert.equal(fs.readFileSync(path.join(a, config), 'utf8'), 'old');
  assert.equal(fs.readFileSync(path.join(sourceBinding,'file'),'utf8'),'before');
  assert.equal(first.files[rel], sha256('old'));
  prepare(a, first.files, 'new').apply();
  assert.equal(fs.readFileSync(path.join(a, rel), 'utf8'), 'new');
  assert.equal(fs.readFileSync(path.join(b, rel), 'utf8'), 'old');
});

testPublication('a shared artifact refuses manual edits, ignored foreign files and links outside its configured store', t => {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'resource-migration-'));
  t.after(()=>removeTemporarySnapshot(dir));
  const store=path.join(dir,'store'); fs.mkdirSync(store);
  const artifacts=fixtureArtifactLayout(['native/skills'],{root:store,artifacts:path.join(store,'artifacts'),renderer:1});
  const group='native/skills', rel=`${group}/example/SKILL.md`;
  const previous={files:{[rel]:sha256('previous')}};
  const migrate=root=>{
    const writer=new Writer(root,previous,{artifacts});
    writer.stage(rel,'new');
    writer.apply();
  };
  const edited=path.join(dir,'edited'), file=put(edited,rel,'manual');
  assert.throws(()=>migrate(edited),/edited output/);
  assert.equal(fs.readFileSync(file,'utf8'),'manual');
  const ignored=path.join(dir,'ignored');
  put(ignored,rel,'previous'); put(ignored,'.gitignore','personal.env\n');
  const personal=put(ignored,`${group}/personal.env`,'keep this');
  assert.throws(()=>migrate(ignored),/foreign-files.*personal.env/);
  assert.equal(fs.readFileSync(personal,'utf8'),'keep this');
  const linked=path.join(dir,'linked'), external=path.join(dir,'external');
  put(external,'example/SKILL.md','previous'); fs.mkdirSync(path.join(linked,'native'),{recursive:true});
  fs.symlinkSync(external,path.join(linked,group),process.platform === 'win32' ? 'junction' : 'dir');
  assert.throws(()=>migrate(linked),/outside-store/);
  assert.equal(fs.readFileSync(path.join(external,'example/SKILL.md'),'utf8'),'previous');
  assert.deepEqual(fs.readdirSync(path.join(store, 'artifacts')), []);
});

testPublication('artifact identity reproduces v0.3.0 addresses, including localeCompare ties', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'artifact-identity-'));
  t.after(() => removeTemporarySnapshot(dir));
  const groups = ['.codex/skills', '.agents/rules'];
  const artifacts = path.join(dir, 'bundles');
  const options = confirmedStore({ root: dir, artifacts, renderer: '0.114.0' });
  const layout = artifactLayout(groups, options);
  const entry = (group, rel, buf, mode = 0) => ({ rel: group + '/' + rel, buf, newHash: sha256(buf), mode });
  const rows = [
    entry(groups[0], 'check/run', '#!/bin/sh\n', 0o111),
    entry(groups[0], 'check/SKILL.md', Buffer.from('skill')),
    entry(groups[1], 'base.md', 'base'),
    entry(groups[1], 'extra.md', 'extra'),
  ];
  const legacyDigests = [
    '6e9ebc0aad30d3b93abbd292efe6f15c0736a3fd5c369c8e637156cb173cad93',
    '6800cc6bccab29c6d47ed75cf3f346534803584d21811bc4e111d55745e4857e',
  ];
  assert.equal(layout.identify(groups[0], []), null);
  assert.throws(() => layout.identify('unknown', rows), TypeError);
  assert.throws(() => layout.identify(groups[0], [{ ...rows[0], newHash: 'wrong' }]), TypeError);
  assert.throws(() => layout.identify(groups[0], [rows[0], rows[0]]), TypeError);
  assert.throws(() => layout.identify(groups[0], [{ ...rows[0], rel: groups[0] + '/../escape' }]), TypeError);
  assert.throws(() => layout.identify(groups[0], [rows[0], { ...rows[1], rel: rows[0].rel + '/child' }]), TypeError);
  const identify = () => layout.identify(groups[0], rows);
  assert.notDeepEqual(identify(), layout.identify(groups[0], [{ ...rows[0], mode: 0 }, ...rows.slice(1)]));
  assert.notDeepEqual(identify(), layout.identify(groups[0], [entry(groups[0], 'check/run', 'different', 0o111), ...rows.slice(1)]));
  assert.notDeepEqual(identify(), layout.identify(groups[0], rows.slice(1)));
  assert.deepEqual(fs.readdirSync(artifacts), []);

  const legacy = process.env.AGENT_HANDS_TEST_LEGACY_PACKAGE;
  const publish = legacy ? (await import(pathToFileURL(legacy).href)).artifactLayout : artifactLayout;
  const published = publish(groups, options);
  for (const [index, group] of groups.entries()) {
    const identity = layout.identify(group, rows);
    assert.deepEqual(identity, { digest: legacyDigests[index], target: path.join(artifacts, legacyDigests[index]) });
    assert.deepEqual(layout.identify(group, [...rows].reverse()), identity);
    assert.equal(published.prepare(group, rows), identity.target);
    const result = layout.verifyPublished(group, rows, identity.target);
    assert.equal(result.status, 'verified');
    result.assertCurrent();
    assert.equal(layout.prepare(group, rows), identity.target);
  }
  const ties = [entry(groups[0], 'ab', 'first'), entry(groups[0], 'a\u200Db', 'second')];
  assert.equal(ties[0].rel.localeCompare(ties[1].rel), 0);
  const forward = published.prepare(groups[0], ties);
  const reverse = published.prepare(groups[0], [...ties].reverse());
  assert.notEqual(forward, reverse);
  assert.equal(layout.identify(groups[0], ties).target, forward);
  assert.equal(layout.identify(groups[0], [...ties].reverse()).target, reverse);
  assert.equal(layout.verifyPublished(groups[0], ties, forward).status, 'verified');
  assert.equal(layout.verifyPublished(groups[0], [...ties].reverse(), reverse).status, 'verified');
  assert.deepEqual(layout.verifyPublished(groups[0], ties, reverse), { status: 'conflict', code: 'address-mismatch' });
  const legacySpelling = [entry(groups[0], 'check//./another', 'bytes', 0o100644)];
  const spelledTarget = published.prepare(groups[0], legacySpelling);
  assert.equal(layout.identify(groups[0], legacySpelling).target, spelledTarget);
  assert.equal(layout.verifyPublished(groups[0], legacySpelling, spelledTarget).status, 'verified');
});

testPublication('published verification detects missing preimages, changed bytes and modes, and foreign entries without writes', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'artifact-verify-'));
  t.after(() => removeTemporarySnapshot(dir));
  const group = '.codex/skills', artifacts = path.join(dir, 'bundles');
  const layout = fixtureArtifactLayout([group], { root: dir, artifacts, renderer: 1 });
  const entries = [
    { rel: group + '/check/SKILL.md', buf: 'skill', newHash: sha256('skill') },
    { rel: group + '/check/run', buf: 'script', newHash: sha256('script'), mode: 0o100 },
  ];
  const { target } = layout.identify(group, entries);
  const verify = () => layout.verifyPublished(group, entries, target);
  const refuses = code => {
    assert.deepEqual(verify(), { status: 'conflict', code });
    assert.throws(() => layout.prepare(group, entries), /modified-artifact|foreign-artifact-files/);
  };
  const missing = verify();
  assert.equal(missing.status, 'missing');
  missing.assertCurrent();
  assert.deepEqual(fs.readdirSync(artifacts), []);
  assert.equal(layout.prepare(group, entries), target);
  assert.throws(() => missing.assertCurrent(), /changed/);
  const verified = verify();
  assert.equal(verified.status, 'verified');
  verified.assertCurrent();
  const skill = path.join(target, 'check/SKILL.md'), run = path.join(target, 'check/run');
  const dirMode = fs.statSync(path.dirname(skill)).mode & 0o777;
  assert.equal(verify().status, 'verified');
  if (process.getuid && process.getuid() !== 0) {
    fs.chmodSync(skill, 0);
    refuses('unreadable');
    assert.equal(fs.lstatSync(skill).mode & 0o777, 0);
    fs.chmodSync(skill, 0o444);
  }
  if (process.platform !== 'win32') {
    fs.chmodSync(run, 0o700);
    refuses('modified-artifact');
    assert.equal(fs.lstatSync(run).mode & 0o777, 0o700);
    assert.equal(fs.readFileSync(run, 'utf8'), 'script');
    fs.chmodSync(run, 0o555);
  }
  fs.chmodSync(skill, 0o644);
  fs.writeFileSync(skill, 'changed');
  refuses('modified-artifact');
  assert.throws(() => verified.assertCurrent(), /changed/);
  assert.equal(fs.readFileSync(skill, 'utf8'), 'changed');
  fs.writeFileSync(skill, 'skill');
  fs.chmodSync(path.dirname(skill), 0o755);
  fs.unlinkSync(run);
  const incomplete = verify();
  assert.equal(incomplete.status, 'incomplete');
  assert.deepEqual(incomplete.missing, ['check/run']);
  incomplete.assertCurrent();
  assert.throws(() => layout.prepare(group, entries), /modified-artifact/);
  assert.equal(fs.existsSync(run), false);
  assert.equal(fs.readFileSync(skill, 'utf8'), 'skill');
  if (process.platform !== 'win32') assert.equal(fs.statSync(path.dirname(skill)).mode & 0o777, 0o755);
  const extra = put(target, 'check/extra', 'foreign');
  refuses('foreign-artifact-files');
  assert.equal(fs.readFileSync(extra, 'utf8'), 'foreign');
  assert.throws(() => incomplete.assertCurrent(), /changed/);
  fs.unlinkSync(extra);
  const empty = path.join(target, 'check/foreign-directory');
  fs.mkdirSync(empty);
  refuses('foreign-artifact-files');
  assert.deepEqual(fs.readdirSync(empty), []);
  fs.rmdirSync(empty);
  fs.chmodSync(path.dirname(skill), dirMode);
});

testPublication('published verification rejects substituted addresses and store links and detects replacement with identical bytes', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'artifact-store-'));
  t.after(() => removeTemporarySnapshot(dir));
  const group = '.codex/skills', artifacts = path.join(dir, 'bundles');
  const layout = fixtureArtifactLayout([group], { root: dir, artifacts, renderer: 1 });
  const rows = [{ rel: group + '/check/file', buf: 'content', newHash: sha256('content') }];
  const target = layout.prepare(group, rows);
  const digest = path.basename(target);
  const verify = (location = target) => layout.verifyPublished(group, rows, location);
  const original = verify();
  assert.equal(original.status, 'verified');
  assert.equal(verify(fs.realpathSync(target)).status, 'verified');
  assert.deepEqual(layout.verifyPublished(group, [], target), { status: 'conflict', code: 'unverifiable-identity' });
  assert.deepEqual(verify(path.join(artifacts, 'foreign')), { status: 'conflict', code: 'address-mismatch' });
  const external = path.join(dir, 'external');
  const untouched = put(external, 'check/file', 'content');
  assert.deepEqual(verify(external), { status: 'conflict', code: 'outside-store' });
  const saved = path.join(artifacts, 'saved');
  fs.renameSync(target, saved);
  const linkType = process.platform === 'win32' ? 'junction' : 'dir';
  fs.symlinkSync(external, target, linkType);
  assert.deepEqual(verify(), { status: 'conflict', code: 'outside-store' });
  assert.equal(fs.realpathSync(target), fs.realpathSync(external));
  fs.unlinkSync(target);
  fs.symlinkSync(path.join(dir, 'absent'), target, linkType);
  assert.deepEqual(verify(), { status: 'conflict', code: 'broken-link' });
  fs.unlinkSync(target);
  fs.writeFileSync(target, 'unrelated');
  assert.deepEqual(verify(), { status: 'conflict', code: 'not-directory' });
  assert.equal(fs.readFileSync(target, 'utf8'), 'unrelated');
  fs.unlinkSync(target);
  fs.mkdirSync(path.join(target, 'check'), { recursive: true });
  fs.linkSync(untouched, path.join(target, 'check/file'));
  assert.deepEqual(verify(), { status: 'conflict', code: 'modified-artifact' });
  assert.equal(fs.lstatSync(untouched).nlink, 2);
  fs.unlinkSync(path.join(target, 'check/file'));
  put(target, 'check/file', 'content');
  assert.equal(verify().status, 'verified');
  assert.throws(() => original.assertCurrent(), /changed/);
  const current = verify();
  fs.renameSync(path.join(target, 'check'), path.join(target, 'previous'));
  fs.symlinkSync(path.join(external, 'check'), path.join(target, 'check'), linkType);
  fs.rmSync(path.join(target, 'previous'), { recursive: true });
  assert.deepEqual(verify(), { status: 'conflict', code: 'outside-store' });
  assert.equal(fs.realpathSync(path.join(target, 'check')), fs.realpathSync(path.join(external, 'check')));
  assert.throws(() => current.assertCurrent(), /changed/);
  fs.unlinkSync(path.join(target, 'check'));
  put(target, 'check/file', 'content');
  const beforeStoreMove = verify();
  assert.equal(beforeStoreMove.status, 'verified');
  const oldStore = path.join(dir, 'saved-store');
  fs.renameSync(artifacts, oldStore);
  put(external, digest + '/check/file', 'content');
  fs.symlinkSync(external, artifacts, linkType);
  assert.deepEqual(verify(), { status: 'conflict', code: 'outside-store' });
  assert.throws(() => beforeStoreMove.assertCurrent(), /changed/);
  assert.equal(fs.realpathSync(artifacts), fs.realpathSync(external));
  assert.equal(fs.readFileSync(untouched, 'utf8'), 'content');
  assert.equal(fs.readFileSync(path.join(oldStore, 'saved/check/file'), 'utf8'), 'content');
});

testPublication('artifact commit restores the first binding when the second binding refuses', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'artifact-bindings-'));
  t.after(() => removeTemporarySnapshot(dir));
  const groups = ['.codex/skills', 'generated'];
  const root = path.join(dir, 'checkout');
  const layout = fixtureArtifactLayout(groups, { root: dir, artifacts: path.join(dir, 'bundles'), renderer: 1 });
  const writer = (files, bytes) => {
    const output = createOutputWriter(root, { files }, { artifacts: layout });
    for (const group of groups) output.stage(group + '/file', bytes);
    output.preflight();
    return output;
  };
  const before = writer({}, 'before');
  before.apply();
  const previous = groups.map(group => fs.readlinkSync(path.join(root, group)));
  const pending = writer(before.files, 'after');
  const reused = path.join(layout.prepare(groups[0], pending.staged), 'file');
  if (process.platform !== 'win32') fs.chmodSync(reused, 0o644);
  const blocker = put(root, 'generated.next-' + process.pid, 'user file');
  assert.throws(() => pending.apply(), { code: 'EEXIST' });
  for (const [index, group] of groups.entries()) {
    assert.equal(fs.readlinkSync(path.join(root, group)), previous[index]);
    assert.equal(fs.readFileSync(path.join(root, group, 'file'), 'utf8'), 'before');
  }
  assert.equal(fs.readFileSync(blocker, 'utf8'), 'user file');
  assert.equal(fs.readFileSync(reused, 'utf8'), 'after');
  if (process.platform !== 'win32') assert.equal(fs.lstatSync(reused).mode & 0o777, 0o644);
});

testPublication('commit checks every candidate before publication and still accepts owned legacy nested checkout links', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'artifact-nested-'));
  t.after(() => removeTemporarySnapshot(dir));
  const root = path.join(dir, 'checkout'), store = path.join(dir, 'store'), artifacts = path.join(store, 'bundles');
  const groups = ['plugin', 'generated'];
  const nested = path.join(root, 'plugin/workspace');
  const original = put(store, 'previous/file', 'owned');
  fs.mkdirSync(path.dirname(nested), { recursive: true });
  fs.symlinkSync(path.dirname(original), nested, process.platform === 'win32' ? 'junction' : 'dir');
  const previous = fs.readlinkSync(nested);
  const reject = (reason, location) => { throw Object.assign(new Error(reason), { location }); };
  const layout = fixtureArtifactLayout(groups, { root: store, artifacts, renderer: 1, nestedLinks: new Set(['plugin/workspace']), reject });
  const writer = () => {
    const output = createOutputWriter(root, { files: { 'plugin/workspace/file': sha256('owned') } }, { artifacts: layout });
    output.stage('plugin/workspace/file', 'replacement');
    output.stage('generated/file', 'generated');
    output.preflight();
    return output;
  };
  const initial = writer();
  const first = layout.identify(groups[0], initial.staged);
  const second = layout.identify(groups[1], initial.staged);
  const foreign = put(second.target, 'file', 'foreign');
  assert.throws(() => initial.apply(), { message: 'modified-artifact', location: second.target });
  assert.equal(fs.existsSync(first.target), false);
  assert.equal(fs.existsSync(path.join(root, 'generated')), false);
  assert.equal(fs.readlinkSync(nested), previous);
  assert.equal(fs.realpathSync(nested), fs.realpathSync(path.dirname(original)));
  assert.equal(fs.readFileSync(original, 'utf8'), 'owned');
  assert.equal(fs.readFileSync(foreign, 'utf8'), 'foreign');
  fs.unlinkSync(foreign);
  fs.rmdirSync(second.target);
  writer().apply();
  assert.equal(fs.realpathSync(path.join(root, groups[0])), fs.realpathSync(first.target));
  assert.equal(fs.realpathSync(path.join(root, groups[1])), fs.realpathSync(second.target));
  assert.equal(fs.readFileSync(original, 'utf8'), 'owned');
});

test('a new layout refuses a substituted store parent before inspecting snapshot contents', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'artifact-ancestor-'));
  t.after(() => removeTemporarySnapshot(dir));
  const group = 'generated';
  const storeParent = path.join(dir, 'assets'), artifacts = path.join(storeParent, 'common/bundles');
  const external = path.join(dir, 'other'), otherBundles = path.join(external, 'common/bundles');
  const root = path.join(storeParent, 'common/legacy-store');
  const options = confirmedStore({ root, artifacts, renderer: 1 });
  const alias = path.join(dir, 'original-alias');
  const linkType = process.platform === 'win32' ? 'junction' : 'dir';
  fs.symlinkSync(storeParent, alias, linkType);
  const aliased = { ...options, root: path.join(alias, 'common/legacy-store'), artifacts: path.join(alias, 'common/bundles') };
  const layout = artifactLayout([group], aliased);
  const entries = [{ rel: group + '/file', buf: 'bytes', newHash: sha256('bytes') }];
  const { target, digest } = layout.identify(group, entries);
  put(artifacts, digest + '/file', 'bytes');
  const foreignFile = put(otherBundles, digest + '/file', 'bytes');
  const checked = layout.verifyPublished(group, entries, target);
  assert.equal(checked.status, 'verified');
  checked.assertCurrent();
  const moved = path.join(dir, 'previous');
  fs.renameSync(storeParent, moved);
  fs.symlinkSync(external, storeParent, linkType);
  const fresh = artifactLayout([group], aliased);
  const open = fs.openSync, list = fs.readdirSync, stage = fs.mkdtempSync;
  const accesses = [];
  const guard = run => (file, ...args) => {
    if (typeof file === 'string' && (file.startsWith(dir + path.sep) || file.startsWith(fs.realpathSync(dir) + path.sep))) {
      accesses.push(file);
      throw new Error('test stopped content access');
    }
    return run(file, ...args);
  };
  Object.assign(fs, { openSync: guard(open), readdirSync: guard(list), mkdtempSync: guard(stage) });
  syncBuiltinESMExports();
  try {
    assert.deepEqual(fresh.verifyPublished(group, entries, target), { status: 'conflict', code: 'outside-store' });
    assert.throws(() => fresh.prepare(group, entries), /outside-store/);
    assert.throws(() => checked.assertCurrent(), /changed/);
    const staged = [{ ...entries[0], mode: null }];
    assert.throws(() => fresh.commit(path.join(dir, 'checkout'), staged, { files: {} }), /outside-store/);
    assert.deepEqual(accesses, []);
  } finally {
    Object.assign(fs, { openSync: open, readdirSync: list, mkdtempSync: stage });
    syncBuiltinESMExports();
  }
  assert.equal(fs.readFileSync(foreignFile, 'utf8'), 'bytes');
  assert.equal(fs.readFileSync(path.join(moved, 'common/bundles', digest, 'file'), 'utf8'), 'bytes');
  fs.unlinkSync(storeParent);
  put(artifacts, digest + '/file', 'bytes');
  assert.deepEqual(fresh.verifyPublished(group, entries, target), { status: 'conflict', code: 'outside-store' });
});

testPublication('published verification accepts the relative address returned by the layout', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'artifact-relative-'));
  t.after(() => removeTemporarySnapshot(dir));
  const checkout = path.join(dir, 'checkout');
  fs.mkdirSync(checkout);
  const previous = process.cwd();
  process.chdir(checkout);
  try {
    const layout = fixtureArtifactLayout(['generated'], { root: dir, artifacts: '../bundles', renderer: 1 });
    const entries = [{ rel: 'generated/file', buf: 'test', newHash: sha256('test') }];
    const identity = layout.identify('generated', entries);
    assert.equal(identity.target, path.join('..', 'bundles', identity.digest));
    assert.equal(layout.prepare('generated', entries), identity.target);
    const verified = layout.verifyPublished('generated', entries, identity.target);
    assert.equal(verified.status, 'verified');
    verified.assertCurrent();
    assert.equal(layout.verifyPublished('generated', entries, path.resolve(identity.target)).status, 'verified');
    const writer = createOutputWriter(path.resolve('consumer'), { files: {} }, { artifacts: layout });
    writer.stage('generated/file', 'test');
    writer.preflight();
    writer.apply();
    assert.equal(fs.realpathSync('consumer/generated'), fs.realpathSync(identity.target));
  } finally { process.chdir(previous); }
});

testPublication('commit rechecks each snapshot after an earlier caller binding', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'artifact-bind-preimage-'));
  t.after(() => removeTemporarySnapshot(dir));
  const groups = ['first', 'second'];
  const root = path.join(dir, 'checkout');
  const layout = fixtureArtifactLayout(groups, { root: dir, artifacts: path.join(dir, 'store'), renderer: 1 });
  const output = (bytes, files = {}) => {
    const writer = createOutputWriter(root, { files }, { artifacts: layout });
    for (const group of groups) writer.stage(group + '/file', bytes);
    writer.preflight();
    return writer;
  };
  const previous = output('before');
  previous.apply();
  const pending = output('after', previous.files);
  const secondFile = path.join(layout.prepare('second', pending.staged), 'file');
  const bindings = groups.map(group => path.join(root, group));
  const links = bindings.map(binding => fs.readlinkSync(binding));
  const changes = [];
  const seen = [];
  try {
    assert.throws(() => pending.apply(undefined, undefined, {
      write() { assert.fail('unexpected output write'); },
      remove() { assert.fail('unexpected output removal'); },
      bind(destination, target) {
        seen.push(destination);
        changes.push(switchDirectoryBinding(destination, target, { hadOld: true }));
        if (destination === bindings[0]) {
          fs.chmodSync(secondFile, 0o644);
          fs.writeFileSync(secondFile, 'caller changed the snapshot');
        }
      },
    }), /modified-artifact|published artifact changed/);
    assert.deepEqual(seen, [bindings[0]]);
  } finally {
    for (const change of changes.reverse()) change.rollback();
  }
  assert.deepEqual(bindings.map(binding => fs.readlinkSync(binding)), links);
  assert.equal(fs.readFileSync(path.join(bindings[0], 'file'), 'utf8'), 'before');
  assert.equal(fs.readFileSync(path.join(bindings[1], 'file'), 'utf8'), 'before');
  assert.equal(fs.readFileSync(secondFile, 'utf8'), 'caller changed the snapshot');
});

testPublication('publication preserves an incomplete snapshot observed after staging starts', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'artifact-incomplete-'));
  t.after(() => removeTemporarySnapshot(dir));
  const layout = fixtureArtifactLayout(['generated'], { root: dir, artifacts: path.join(dir, 'store'), renderer: 1 });
  const entries = [{ rel: 'generated/file', buf: 'test', newHash: sha256('test') }];
  const { target } = layout.identify('generated', entries);
  const ffi = process.getBuiltinModule('node:ffi');
  const dlopen = ffi.dlopen;
  let inode;
  let created = false;
  ffi.dlopen = (...args) => {
    const handle = dlopen(...args);
    return {
      lib: handle.lib,
      functions: {
        ...handle.functions,
        mkdirat(...mkdirArgs) {
          const result = handle.functions.mkdirat(...mkdirArgs);
          if (result === 0 && !created) {
            created = true;
            fs.mkdirSync(target);
            inode = fs.lstatSync(target, { bigint: true }).ino;
          }
          return result;
        },
      },
    };
  };
  try {
    assert.throws(() => layout.prepare('generated', entries), /modified-artifact/);
  } finally {
    ffi.dlopen = dlopen;
  }
  assert.equal(fs.lstatSync(target, { bigint: true }).ino, inode);
  assert.deepEqual(fs.readdirSync(target), []);
  assert.equal(layout.verifyPublished('generated', entries, target).status, 'incomplete');
});

testPublication('exclusive publication preserves an address occupied immediately before the native rename', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'artifact-exclusive-'));
  t.after(() => removeTemporarySnapshot(dir));
  const group = 'generated';
  const entries = [{ rel: group + '/file', buf: 'test', newHash: sha256('test') }];
  const ffi = process.getBuiltinModule('node:ffi');
  const dlopen = ffi.dlopen;
  for (const complete of [false, true]) {
    const artifacts = path.join(dir, String(complete));
    const layout = fixtureArtifactLayout([group], { root: dir, artifacts, renderer: 1 });
    const { target } = layout.identify(group, entries);
    let occupied;
    let nativeResult;
    ffi.dlopen = (...args) => {
      const handle = dlopen(...args);
      return {
        lib: handle.lib,
        functions: {
          ...handle.functions,
          renameatx_np(...renameArgs) {
            assert.equal(fs.existsSync(target), false);
            fs.mkdirSync(target);
            if (complete) put(target, 'file', 'test');
            occupied = fs.lstatSync(target, { bigint: true });
            nativeResult = handle.functions.renameatx_np(...renameArgs);
            return nativeResult;
          },
        },
      };
    };
    try {
      if (complete) assert.equal(layout.prepare(group, entries), target);
      else assert.throws(() => layout.prepare(group, entries), /modified-artifact/);
    } finally { ffi.dlopen = dlopen; }
    assert.equal(nativeResult, -1);
    const after = fs.lstatSync(target, { bigint: true });
    assert.deepEqual([after.dev, after.ino, after.mode], [occupied.dev, occupied.ino, occupied.mode]);
    assert.deepEqual(fs.readdirSync(artifacts), [path.basename(target)]);
    assert.deepEqual(fs.readdirSync(target), complete ? ['file'] : []);
    assert.equal(layout.verifyPublished(group, entries, target).status, complete ? 'verified' : 'incomplete');
  }
});

test('unsupported publication refuses before staging and still verifies and reuses an existing snapshot', t => {
  const dir = scratch(t);
  const options = confirmedStore({ root: dir, artifacts: path.join(dir, 'bundles'), renderer: 1 });
  const flags = process.allowedNodeEnvironmentFlags.has('--no-experimental-ffi') ? ['--no-experimental-ffi'] : [];
  execFileSync(process.execPath, [...flags, '--input-type=module', '-e', `
    import assert from 'node:assert/strict';
    import fs from 'node:fs';
    import { createHash } from 'node:crypto';
    import path from 'node:path';
    import { artifactLayout } from 'agent-hands';
    const options = JSON.parse(process.argv[1]);
    const group = 'generated';
    const entries = [{ rel: group + '/file', buf: 'test', newHash: createHash('sha256').update('test').digest('hex') }];
    assert.throws(() => artifactLayout([group], { ...options, trustedArtifacts: undefined }), TypeError);
    const layout = artifactLayout([group], options);
    const { target } = layout.identify(group, entries);
    let stages = 0;
    const mkdtemp = fs.mkdtempSync;
    fs.mkdtempSync = () => { stages++; throw new Error('unexpected staging'); };
    const { syncBuiltinESMExports } = await import('node:module');
    syncBuiltinESMExports();
    try {
      assert.throws(() => layout.prepare(group, entries), /atomic artifact publication is unavailable/);
      assert.deepEqual(fs.readdirSync(options.artifacts), []);
      assert.equal(stages, 0);
    } finally {
      fs.mkdtempSync = mkdtemp;
      syncBuiltinESMExports();
    }
    fs.mkdirSync(target);
    fs.writeFileSync(path.join(target, 'file'), 'test');
    assert.equal(layout.verifyPublished(group, entries, target).status, 'verified');
    assert.equal(layout.prepare(group, entries), target);
  `, JSON.stringify(options)], { stdio: 'pipe' });
});

testPublication('separate root and artifacts validate published bindings across applies and reuse without FFI', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'artifact-separate-'));
  t.after(() => removeTemporarySnapshot(dir));
  const storeRoot = path.join(dir, 'legacy-root');
  const artifacts = path.join(dir, 'separate-artifacts');
  const checkout = path.join(dir, 'checkout');
  fs.mkdirSync(storeRoot);
  fs.mkdirSync(checkout);
  const group = 'native/skills';
  const rel = `${group}/check/SKILL.md`;
  const options = confirmedStore({ root: storeRoot, artifacts, renderer: 1 });
  const layout = artifactLayout([group], options);

  const first = new Writer(checkout, { files: {} }, { artifacts: layout });
  first.stage(rel, 'v1');
  first.apply();
  const firstTarget = fs.realpathSync(path.join(checkout, group));
  assert.equal(path.dirname(firstTarget), options.trustedArtifacts.path);

  const second = new Writer(checkout, { files: first.files }, { artifacts: layout });
  second.stage(rel, 'v2');
  second.apply();
  const secondTarget = fs.realpathSync(path.join(checkout, group));
  assert.notEqual(secondTarget, firstTarget);
  assert.equal(fs.readFileSync(path.join(checkout, rel), 'utf8'), 'v2');
  assert.equal(fs.readdirSync(artifacts).some(name => name.startsWith('.artifact-')), false);

  const flags = process.allowedNodeEnvironmentFlags.has('--no-experimental-ffi') ? ['--no-experimental-ffi'] : [];
  execFileSync(process.execPath, [...flags, '--input-type=module', '-e', `
    import assert from 'node:assert/strict';
    import fs from 'node:fs';
    import path from 'node:path';
    import { artifactLayout, createOutputWriter } from 'agent-hands';
    const [checkout, rel, group, files, options] = JSON.parse(process.argv[1]);
    const layout = artifactLayout([group], options);
    const revert = createOutputWriter(checkout, { files }, { artifacts: layout });
    revert.stage(rel, 'v1');
    revert.apply();
    assert.equal(fs.readFileSync(path.join(checkout, rel), 'utf8'), 'v1');
  `, JSON.stringify([checkout, rel, group, second.files, options])], { stdio: 'pipe' });

  const rogue = path.join(dir, 'outside', path.basename(firstTarget));
  put(rogue, 'check/SKILL.md', 'v1');
  fs.unlinkSync(path.join(checkout, group));
  fs.symlinkSync(rogue, path.join(checkout, group), process.platform === 'win32' ? 'junction' : 'dir');
  const rejected = new Writer(checkout, { files: first.files }, { artifacts: layout });
  rejected.stage(rel, 'v2');
  assert.throws(() => rejected.apply(), /outside-store/);
});

test('portable artifact publication publishes, seals, and reuses snapshots without FFI', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'artifact-portable-'));
  t.after(() => removeTemporarySnapshot(dir));
  const options = confirmedStore({ root: dir, artifacts: path.join(dir, 'bundles'), renderer: 1 });
  const flags = process.allowedNodeEnvironmentFlags.has('--no-experimental-ffi') ? ['--no-experimental-ffi'] : [];
  execFileSync(process.execPath, [...flags, '--input-type=module', '-e', `
    import assert from 'node:assert/strict';
    import fs from 'node:fs';
    import { createHash } from 'node:crypto';
    import path from 'node:path';
    Object.defineProperty(process, 'arch', { value: 'x64' });
    const { artifactLayout } = await import('agent-hands');
    const options = JSON.parse(process.argv[1]);
    const group = 'generated';
    const entries = [{ rel: group + '/file', buf: 'portable-ok', newHash: createHash('sha256').update('portable-ok').digest('hex') }];
    const layout = artifactLayout([group], options);
    const target = layout.prepare(group, entries);
    assert.equal(fs.readFileSync(path.join(target, 'file'), 'utf8'), 'portable-ok');
    assert.equal(layout.verifyPublished(group, entries, target).status, 'verified');
    assert.equal(layout.prepare(group, entries), target);
    assert.equal(fs.readdirSync(options.artifacts).some(name => name.startsWith('.artifact-')), false);
  `, JSON.stringify(options)], { stdio: 'pipe' });
});

test('linux artifact publication uses renameat2 exclusive move and refuses missing FFI', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'artifact-linux-'));
  t.after(() => removeTemporarySnapshot(dir));
  const options = confirmedStore({ root: dir, artifacts: path.join(dir, 'bundles'), renderer: 1 });
  execFileSync(process.execPath, ['--input-type=module', '-e', `
    import assert from 'node:assert/strict';
    import fs from 'node:fs';
    import { createHash } from 'node:crypto';
    import path from 'node:path';
    import { syncBuiltinESMExports } from 'node:module';

    Object.defineProperty(process, 'platform', { value: 'linux' });
    const directories = new Map();
    const open = fs.openSync;
    fs.openSync = (file, flags, ...rest) => {
      const fd = open(file, flags, ...rest);
      if (typeof flags === 'number' && (flags & fs.constants.O_DIRECTORY)) directories.set(fd, String(file));
      return fd;
    };
    syncBuiltinESMExports();

    const getBuiltin = process.getBuiltinModule;
    let calls = 0;
    const realFfi = getBuiltin('node:ffi');
    process.getBuiltinModule = name => {
      const mod = getBuiltin(name);
      if (name !== 'node:ffi' || !mod) return mod;
      return {
        ...mod,
        dlopen(lib, spec) {
          if (spec.renameat2) {
            return {
              lib: { close() {} },
              functions: {
                renameat2(fromFd, fromPtr, toFd, toPtr, flags) {
                  calls++;
                  assert.equal(flags, 1);
                  const src = path.join(directories.get(fromFd), fromPtr.toString('utf8', 0, fromPtr.length - 1));
                  const dst = path.join(directories.get(toFd), toPtr.toString('utf8', 0, toPtr.length - 1));
                  if (fs.lstatSync(dst, { throwIfNoEntry: false })) return -1;
                  fs.renameSync(src, dst);
                  return 0;
                },
              },
            };
          }
          return realFfi.dlopen(lib, spec);
        },
      };
    };

    const { artifactLayout } = await import('agent-hands');
    const options = JSON.parse(process.argv[1]);
    const group = 'generated';
    const entries = [{ rel: group + '/file', buf: 'linux-ok', newHash: createHash('sha256').update('linux-ok').digest('hex') }];
    const layout = artifactLayout([group], options);
    const target = layout.prepare(group, entries);
    assert.equal(calls, 1);
    assert.equal(fs.readFileSync(path.join(target, 'file'), 'utf8'), 'linux-ok');
    assert.equal(layout.verifyPublished(group, entries, target).status, 'verified');
  `, JSON.stringify(options)], { stdio: 'pipe' });
});

test('portable validatePublishedBinding rejects concurrent snapshot removal as modified-artifact', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'artifact-portable-enoent-'));
  t.after(() => removeTemporarySnapshot(dir));
  const checkout = path.join(dir, 'checkout');
  fs.mkdirSync(checkout);
  const options = confirmedStore({ root: dir, artifacts: path.join(dir, 'bundles'), renderer: 1 });
  const flags = process.allowedNodeEnvironmentFlags.has('--no-experimental-ffi') ? ['--no-experimental-ffi'] : [];
  execFileSync(process.execPath, [...flags, '--input-type=module', '-e', `
    import assert from 'node:assert/strict';
    import fs from 'node:fs';
    import path from 'node:path';
    import { syncBuiltinESMExports } from 'node:module';
    Object.defineProperty(process, 'arch', { value: 'x64' });
    const { artifactLayout, createOutputWriter } = await import('agent-hands');
    const [checkout, options] = JSON.parse(process.argv[1]);
    const group = 'generated';
    const layout = artifactLayout([group], options);
    const first = createOutputWriter(checkout, { files: {} }, { artifacts: layout });
    first.stage(group + '/file', 'v1');
    first.apply();
    const published = fs.realpathSync(path.join(checkout, group));
    const entryFile = path.join(published, 'file');
    const detached = published + '-detached';

    const inspect = fs.lstatSync;
    let moved = false;
    fs.lstatSync = (target, ...args) => {
      if (!moved && target === entryFile) {
        moved = true;
        fs.chmodSync(published, 0o755);
        fs.renameSync(published, detached);
      }
      return inspect(target, ...args);
    };
    syncBuiltinESMExports();
    try {
      const second = createOutputWriter(checkout, { files: first.files }, { artifacts: layout });
      second.stage(group + '/file', 'v2');
      assert.throws(() => second.apply(), /modified-artifact/);
      assert.equal(moved, true);
    } finally {
      fs.lstatSync = inspect;
      syncBuiltinESMExports();
      if (fs.existsSync(detached)) fs.renameSync(detached, published);
    }
  `, JSON.stringify([checkout, options])], { stdio: 'pipe' });
});
