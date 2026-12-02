import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {syncBuiltinESMExports} from 'node:module';
import test from 'node:test';
import { applyLayout, createOutputWriter, planLayout, readLayoutState } from 'agent-hands';
import { input, put, scratch } from './fixtures.mjs';

test('supporting-file collisions name both sources and leave the workspace untouched', t => {
  const dir = scratch(t), root = path.join(dir, 'empty'); fs.mkdirSync(root);
  const first = put(dir, 'first/docs/guide.md', 'first'), second = put(dir, 'second/docs/guide.md', 'second');
  const options = input(root, 'cursor', { sharedDirs: ['first','second'].map(source => ({source,srcAbs:path.join(dir,source)})) });
  assert.throws(() => planLayout(options), /Output collision: .cursor\/skills\/_shared\/docs\/guide.md \(first \/ second\)/);
  assert.deepEqual(fs.readdirSync(root), []);
  fs.copyFileSync(first, second);
  assert.equal(planLayout(options).files.length, 1);
});

test('distinct supporting source trees merge into one native directory', async t => {
  const dir = scratch(t), root = path.join(dir,'workspace'); fs.mkdirSync(root);
  put(dir,'first/reference/a.md','first'); put(dir,'second/reference/b.md','second');
  const sharedDirs = ['first','second'].map(source => ({source,srcAbs:path.join(dir,source)}));
  const plan = planLayout(input(root,'cursor',{sharedDirs}));
  const {state,written} = await applyLayout(plan);
  const files = ['a.md','b.md'].map(name => `.cursor/skills/_shared/reference/${name}`);
  assert.deepEqual(written,files);
  assert.deepEqual(Object.keys(state.files),files);
  assert.deepEqual(files.map(file => fs.readFileSync(path.join(root,file),'utf8')),['first','second']);
});

test('readLayoutState rejects unknown and cross-target per-key MCP paths without applying', () => {
  const nativePaths = {claude:'.mcp.json',cursor:'.cursor/mcp.json',opencode:'opencode.json'};
  const state = (rel,target) => ({target,files:{},serverKeys:{[rel]:{tool:'a'.repeat(64)}},createdMcp:[rel]});
  for (const target of [undefined,...Object.keys(nativePaths),'codex']) {
    for (const rel of ['other.json','../opencode.json','.codex/config.toml']) {
      assert.throws(() => readLayoutState(state(rel,target)),/Invalid MCP state path/);
    }
    for (const [owner,rel] of Object.entries(nativePaths)) {
      if (target === undefined || target === owner) assert.deepEqual(readLayoutState(state(rel,target)).createdMcp,[rel]);
      else assert.throws(() => readLayoutState(state(rel,target)),/Invalid MCP state path/);
    }
  }
  assert.throws(() => readLayoutState({target:'cursor',files:{},createdMcp:['.cursor/mcp.json']}),/Untracked created MCP path/);
});

test('root API mirrors executable status in both directions and reports mode-only updates', {skip:process.platform === 'win32'}, async t => {
  const dir = scratch(t), root = path.join(dir,'workspace'); fs.mkdirSync(root);
  const source = path.join(dir,'support'), script = put(source,'task.sh','stable bytes');
  const rel = '.cursor/skills/_shared/task.sh', file = path.join(root,rel);
  const plan = () => planLayout(input(root,'cursor',{sharedDirs:[{srcAbs:source}]}));
  let {state} = await applyLayout(plan());
  for (const mode of [0o755,0o644]) {
    fs.chmodSync(script,mode);
    const result = await applyLayout(plan(),state);
    assert.deepEqual(result.updated,[rel]);
    assert.deepEqual(result.state,state);
    assert.equal(fs.statSync(file).mode & 0o111,mode & 0o111);
    assert.equal(fs.readFileSync(file,'utf8'),'stable bytes');
    state=result.state;
    assert.deepEqual((await applyLayout(plan(),state)).updated,[]);
  }
});

test('root API propagates chmod failure and rolls back permissions already changed', {skip:process.platform === 'win32'}, async t => {
  const dir = scratch(t), root = path.join(dir,'workspace'); fs.mkdirSync(root);
  const srcAbs = path.join(dir,'support');
  const sources = ['a.sh','b.sh'].map(name=>put(srcAbs,name,'stable bytes'));
  const outputs = ['a.sh','b.sh'].map(name=>path.join(root,'.cursor/skills/_shared',name));
  const plan = () => planLayout(input(root,'cursor',{sharedDirs:[{srcAbs}]}));
  const {state} = await applyLayout(plan());
  for (const source of sources) fs.chmodSync(source,0o755);
  const chmod = fs.chmodSync;
  const injected = t.mock.method(fs,'chmodSync',(file,mode) => {
    if (file === outputs[1]) {
      assert.equal(fs.statSync(outputs[0]).mode & 0o111,0o111);
      throw Object.assign(new Error('injected chmod refusal'),{code:'EPERM'});
    }
    return chmod(file,mode);
  });
  syncBuiltinESMExports();
  try { await assert.rejects(applyLayout(plan(),state),{code:'EPERM',message:'injected chmod refusal'}); }
  finally { injected.mock.restore(); syncBuiltinESMExports(); }
  assert.deepEqual(outputs.map(file=>fs.statSync(file).mode & 0o111),[0,0]);
  assert.deepEqual(outputs.map(file=>fs.readFileSync(file,'utf8')),['stable bytes','stable bytes']);
  assert.deepEqual((await applyLayout(plan(),state)).updated,['a.sh','b.sh'].map(name=>`.cursor/skills/_shared/${name}`));
});

test('ordinary parents are staged before publication and restored with their original modes', {skip:process.platform === 'win32'}, async t => {
  const dir = scratch(t), root = path.join(dir,'workspace'); fs.mkdirSync(root);
  const srcAbs = path.join(dir,'support');
  const content = Buffer.from([0, 1, 255]);
  put(srcAbs,'nested/data.bin',content);
  const {state} = await applyLayout(planLayout(input(root,'cursor',{sharedDirs:[{srcAbs}]})));
  const rel = '.cursor/skills/_shared/nested/data.bin';
  const file = path.join(root,rel), parent = path.dirname(file), shared = path.dirname(parent);
  const entries = [[file,0o640],[parent,0o700],[shared,0o710]];
  for (const [entry,mode] of entries) fs.chmodSync(entry,mode);
  const identity = dir => {
    const {dev,ino} = fs.statSync(dir,{bigint:true});
    return {dev,ino};
  };
  const original = [parent,shared].map(identity);

  const retire = planLayout(input(root,'cursor'));
  const refusal = new Error('injected ownership publication failure');
  const checkStaged = () => {
    assert.equal(fs.existsSync(file),false);
    assert.equal(fs.existsSync(shared),false,'parent moved before publication');
    const [stage] = fs.readdirSync(root);
    assert.match(stage,/^\.layout-prune-/);
    const stagePath = path.join(root,stage);
    assert.equal(fs.statSync(stagePath).mode & 0o777,0o700);
    const staged = fs.readdirSync(stagePath).map(name => identity(path.join(stagePath,name)));
    for (const {dev,ino} of original) assert.ok(staged.some(entry => entry.dev === dev && entry.ino === ino));
  };
  await assert.rejects(applyLayout(retire,state,{publishOwnership() {
    checkStaged();
    throw refusal;
  }}), error => error === refusal);
  assert.deepEqual(fs.readFileSync(file),content);
  for (const [entry,mode] of entries) {
    assert.equal(fs.statSync(entry).mode & 0o7777,mode,path.relative(root,entry));
  }
  assert.deepEqual([parent,shared].map(identity),original);
  assert.deepEqual(fs.readdirSync(root),['.cursor']);

  const result = await applyLayout(retire,state,{publishOwnership(next) {
    assert.deepEqual(next.files,{});
    checkStaged();
  }});
  assert.deepEqual(result.removed,[rel]);
  assert.deepEqual(fs.readdirSync(root),[]);
});

test('ownership rollback preserves a concurrently recreated output and its parent mode', {skip:process.platform === 'win32'}, async t => {
  const dir = scratch(t), root = path.join(dir,'workspace'); fs.mkdirSync(root);
  const srcAbs = path.join(dir,'support');
  put(srcAbs,'data.bin','original');
  put(srcAbs,'other.bin','restore');
  const {state} = await applyLayout(planLayout(input(root,'cursor',{sharedDirs:[{srcAbs}]})));
  const rel = '.cursor/skills/_shared/data.bin', file = path.join(root,rel), parent = path.dirname(file);
  fs.chmodSync(parent,0o700);
  put(parent,'foreign.bin','keep');

  await assert.rejects(applyLayout(planLayout(input(root,'cursor')),state,{publishOwnership() {
    assert.equal(fs.existsSync(file),false);
    assert.equal(fs.existsSync(parent),true,'parent remains during publication');
    put(root,rel,'concurrent edit');
    fs.chmodSync(parent,0o750);
    throw new Error('injected ownership publication failure');
  }}), {message:`injected ownership publication failure. Manual recovery required for layout outputs changed during rollback: ${rel}`});
  assert.equal(fs.readFileSync(file,'utf8'),'concurrent edit');
  assert.equal(fs.readFileSync(path.join(parent,'other.bin'),'utf8'),'restore');
  assert.equal(fs.statSync(parent).mode & 0o7777,0o750);
});

for (const windows of [false,true]) {
  const name = windows ? 'Windows rollback recreates the path of a concurrently moved parent'
    : 'POSIX rollback leaves a concurrently moved parent in its new location';
  test(name, {skip:!windows && process.platform === 'win32'}, async t => {
    const dir = scratch(t), root = path.join(dir,'workspace'); fs.mkdirSync(root);
    const srcAbs = path.join(dir,'support');
    put(srcAbs,'nested/data.bin','original');
    put(srcAbs,'other.bin','restore');
    const {state} = await applyLayout(planLayout(input(root,'cursor',{sharedDirs:[{srcAbs}]})));
    const rel = '.cursor/skills/_shared/nested/data.bin', file = path.join(root,rel);
    const parent = path.dirname(file), displaced = path.join(dir,'displaced');
    put(parent,'foreign.bin','keep');

    const platform = Object.getOwnPropertyDescriptor(process,'platform');
    const refusal = new Error('injected ownership publication failure');
    if (windows) Object.defineProperty(process,'platform',{...platform,value:'win32'});
    try {
      const retire = applyLayout(planLayout(input(root,'cursor')),state,{publishOwnership() {
        fs.renameSync(parent,displaced);
        throw refusal;
      }});
      if (windows) {
        await assert.rejects(retire,error => error === refusal);
        assert.equal(fs.readFileSync(file,'utf8'),'original');
      } else {
        await assert.rejects(retire,{message:`${refusal.message}. Manual recovery required for layout outputs changed during rollback: ${rel}`});
        assert.equal(fs.existsSync(parent),false,'moved parent remains absent');
      }
    } finally { if (windows) Object.defineProperty(process,'platform',platform); }
    assert.deepEqual(fs.readdirSync(displaced),['foreign.bin']);
    assert.equal(fs.readFileSync(path.join(path.dirname(parent),'other.bin'),'utf8'),'restore');
  });
}

for (const sharedDirectory of [true,false]) {
  test(`ownership rollback restores directory modes with case-${sharedDirectory ? 'insensitive' : 'sensitive'} lookup`, {skip:process.platform === 'win32'}, async t => {
    const dir = scratch(t), root = path.join(dir,'workspace'); fs.mkdirSync(root);
    const srcAbs = path.join(dir,'support'), secondDirectory = sharedDirectory ? 'Nested' : 'Separate';
    const prefix = '.cursor/skills/_shared', first = `${prefix}/Nested/a.bin`;
    const second = `${prefix}/${secondDirectory}/b.bin`, alias = `${prefix}/nested/b.bin`;
    put(srcAbs,'Nested/a.bin','first'); put(srcAbs,`${secondDirectory}/b.bin`,'second');
    const {state} = await applyLayout(planLayout(input(root,'cursor',{sharedDirs:[{srcAbs}]})));
    const firstParent = path.dirname(path.join(root,first)), secondParent = path.dirname(path.join(root,second));
    fs.chmodSync(firstParent,0o700);
    if (!sharedDirectory) fs.chmodSync(secondParent,0o710);
    state.files = {[first]:state.files[first], [alias]:state.files[second]};

    // Keep both fixture variants independent of the host filesystem's case rules.
    const aliasParent = path.dirname(path.join(root,alias));
    const within = (file,parent) => file === parent || file.startsWith(parent + path.sep);
    const translate = file => within(file,aliasParent) ? secondParent + file.slice(aliasParent.length) : file;
    const mocks = ['chmodSync','existsSync','lstatSync','readFileSync','readdirSync','rmSync','writeFileSync'].map(name => {
      const original = fs[name];
      return t.mock.method(fs,name,(file,...args) => original(translate(file),...args));
    });
    const mkdir = fs.mkdirSync, rename = fs.renameSync;
    mocks.push(t.mock.method(fs,'mkdirSync',(file,options) => {
      const created = mkdir(translate(file),options);
      return created && within(file,aliasParent) && within(created,secondParent)
        ? aliasParent + created.slice(secondParent.length) : created;
    }));
    mocks.push(t.mock.method(fs,'renameSync',(from,to) => rename(translate(from),translate(to))));
    syncBuiltinESMExports();
    const refusal = new Error('injected ownership publication failure');
    try {
      const retire = planLayout(input(root,'cursor'));
      await assert.rejects(applyLayout(retire,state,{publishOwnership() { throw refusal; }}), error => error === refusal);
      assert.equal(fs.readFileSync(path.join(root,first),'utf8'),'first');
      assert.equal(fs.readFileSync(path.join(root,second),'utf8'),'second');
      assert.equal(fs.statSync(firstParent).mode & 0o7777,0o700,'first parent mode');
      assert.equal(fs.statSync(secondParent).mode & 0o7777,sharedDirectory ? 0o700 : 0o710,'second parent mode');
      await applyLayout(retire,state,{publishOwnership() {}});
      assert.equal(fs.existsSync(firstParent),false);
      assert.equal(fs.existsSync(secondParent),false);
      assert.equal(fs.existsSync(path.join(root,'.cursor')),false);
    } finally { for (const mock of mocks) mock.mock.restore(); syncBuiltinESMExports(); }
  });
}

test('ordinary parents keep their modes when restoring a file fails', {skip:process.platform === 'win32'}, async t => {
  const dir = scratch(t), root = path.join(dir,'workspace'); fs.mkdirSync(root);
  const srcAbs = path.join(dir,'support');
  put(srcAbs,'nested/data.bin','original');
  const {state} = await applyLayout(planLayout(input(root,'cursor',{sharedDirs:[{srcAbs}]})));
  const parent = path.join(root,'.cursor/skills/_shared/nested'), file = path.join(parent,'data.bin');
  fs.chmodSync(parent,0o700);
  const restoreFailure = new Error('injected file restoration failure');
  const rename = fs.renameSync;
  const injected = t.mock.method(fs,'renameSync',(from,to) => {
    if (to === file) throw restoreFailure;
    rename(from,to);
  });
  syncBuiltinESMExports();
  try {
    await assert.rejects(applyLayout(planLayout(input(root,'cursor')),state,{publishOwnership() {
      throw new Error('injected ownership publication failure');
    }}), error => error === restoreFailure);
  } finally { injected.mock.restore(); syncBuiltinESMExports(); }
  assert.deepEqual(fs.readdirSync(parent),[]);
  assert.equal(fs.statSync(parent).mode & 0o7777,0o700,'parent mode after failed file restoration');
});

test('staged prune leaves publication changes alone and opens no directory descriptors', {skip:process.platform === 'win32'}, async t => {
  const dir = scratch(t), root = path.join(dir,'workspace'); fs.mkdirSync(root);
  const srcAbs = path.join(dir,'support'), shared = path.join(root,'.cursor/skills/_shared');
  for (const rel of ['before/nested/data.bin','after/nested/data.bin','empty/left/a.bin','empty/left/b.bin','empty/right/a.bin']) {
    put(srcAbs,rel,'managed');
  }
  const {state} = await applyLayout(planLayout(input(root,'cursor',{sharedDirs:[{srcAbs}]})));
  const oldForeign = put(shared,'before/nested/foreign.bin','remove during publication');
  const newForeign = path.join(shared,'after/nested/foreign.bin');

  const nativeOpen = fs.openSync, openedDirectories = [];
  const open = t.mock.method(fs,'openSync',(target,...args) => {
    if (typeof target === 'string' && fs.lstatSync(target,{throwIfNoEntry:false})?.isDirectory()) openedDirectories.push(target);
    return nativeOpen(target,...args);
  });
  const remove = t.mock.method(fs,'rmdirSync');
  syncBuiltinESMExports();
  let stage;
  try {
    const result = await applyLayout(planLayout(input(root,'cursor')),state,{publishOwnership() {
      assert.deepEqual(fs.readdirSync(path.dirname(oldForeign)),['foreign.bin']);
      assert.equal(fs.existsSync(path.dirname(newForeign)),false);
      assert.equal(fs.existsSync(path.join(shared,'empty')),false);
      assert.equal(remove.mock.callCount(),0);
      assert.deepEqual(openedDirectories,[]);
      stage = path.join(root,fs.readdirSync(root).find(name => name.startsWith('.layout-prune-')));
      fs.rmSync(oldForeign);
      put(shared,'after/nested/foreign.bin','keep');
    }});
    assert.deepEqual(result.removed.toSorted(),Object.keys(state.files).toSorted());
    assert.deepEqual(openedDirectories,[]);
    assert.ok(remove.mock.callCount() > 0);
    assert.ok(remove.mock.calls.every(({arguments:[target]}) => target === stage || path.dirname(target) === stage));
    assert.deepEqual(fs.readdirSync(path.dirname(oldForeign)),[]);
    assert.equal(fs.readFileSync(newForeign,'utf8'),'keep');
    assert.equal(fs.existsSync(stage),false);
  } finally { open.mock.restore(); remove.mock.restore(); syncBuiltinESMExports(); }
});

test('POSIX prune removes a child by its known name under a mode 0300 parent', {skip:process.platform === 'win32'}, async t => {
  const dir = scratch(t), root = path.join(dir,'workspace'); fs.mkdirSync(root);
  const srcAbs = path.join(dir,'support'), shared = path.join(root,'.cursor/skills/_shared');
  const file = 'nested/data.bin', nested = path.join(shared,'nested');
  put(srcAbs,file,'managed');
  const {state} = await applyLayout(planLayout(input(root,'cursor',{sharedDirs:[{srcAbs}]})));
  fs.chmodSync(shared,0o300);
  const readdir = fs.readdirSync;
  const deny = t.mock.method(fs,'readdirSync',(target,...args) => {
    if (target === shared) throw Object.assign(new Error('injected read refusal'),{code:'EACCES'});
    return readdir(target,...args);
  });
  syncBuiltinESMExports();
  try {
    const result = await applyLayout(planLayout(input(root,'cursor')),state,{publishOwnership(next) {
      assert.deepEqual(next.files,{});
      assert.equal(fs.existsSync(nested),false,'known-name child pruned');
    }});
    assert.deepEqual(result.removed,[`.cursor/skills/_shared/${file}`]);
    assert.equal(fs.statSync(shared).mode & 0o777,0o300);
    assert.equal(fs.existsSync(nested),false);
  } finally {
    fs.chmodSync(shared,0o700);
    deny.mock.restore(); syncBuiltinESMExports();
  }
});

test('returned non-directory replacement blocks nested restoration and preserves the pruning error', {skip:process.platform === 'win32'}, async t => {
  const dir = scratch(t), root = path.join(dir,'workspace'); fs.mkdirSync(root);
  const parent = path.join(root,'parent'), slot = path.join(parent,'slot'), parked = path.join(dir,'parked');
  const initial = createOutputWriter(root,{files:{}});
  initial.stage('parent/data.bin','managed');
  initial.stage('independent/data.bin','restore');
  initial.apply();
  fs.mkdirSync(slot);
  const writer = createOutputWriter(root,{files:initial.files});
  writer.replacedDirs.add('parent/slot');

  const rename = fs.renameSync;
  const inject = t.mock.method(fs,'renameSync',(from,to) => {
    if (from !== parent) return rename(from,to);
    rename(from,parked);
    put(path.dirname(to),path.basename(to),'replacement');
  });
  const mkdir = t.mock.method(fs,'mkdirSync'), chmod = t.mock.method(fs,'chmodSync');
  syncBuiltinESMExports();
  try {
    await assert.rejects(writer.transaction([],async () => {
      writer.apply();
      assert.fail('publication must not run after a changed move');
    },{checkRollbackPath() {}}), error => {
      assert.match(error.message,/^Layout directory changed during pruning: parent\b/);
      assert.equal(fs.existsSync(parent),true,'replacement returned to its path');
      return true;
    });
    for (const mock of [mkdir,chmod]) {
      assert.ok(mock.mock.calls.every(({arguments:[target]}) => target !== parent && !target.startsWith(parent + path.sep)));
    }
    assert.equal(fs.readFileSync(parent,'utf8'),'replacement');
    assert.equal(fs.readFileSync(path.join(root,'independent/data.bin'),'utf8'),'restore');
    assert.deepEqual(fs.readdirSync(parked),[]);
    assert.deepEqual(fs.readdirSync(root).sort(),['independent','parent']);
  } finally {
    inject.mock.restore(); mkdir.mock.restore(); chmod.mock.restore(); syncBuiltinESMExports();
  }
});

for (const [kind,issue] of [
  ['file','nonempty'], ['directory','nonempty'], ['file','mode changed'], ['directory','mode changed'],
  ['file','stat failed'], ['directory','read failed'],
]) {
  test(`rollback preserves a ${kind} under an unverified staged parent (${issue})`, {skip:process.platform === 'win32'}, async t => {
    const root = scratch(t), parent = path.join(root,'parent'), slot = path.join(parent,'slot');
    const initial = createOutputWriter(root,{files:{}});
    initial.stage('parent/data.bin','managed');
    initial.stage('independent/data.bin','restore');
    initial.apply();
    fs.mkdirSync(slot); fs.chmodSync(slot,0o750); fs.chmodSync(parent,0o700);
    const inode = fs.statSync(parent,{bigint:true}).ino;
    const writer = createOutputWriter(root,{files:initial.files});
    writer.replacedDirs.add('parent/slot');

    const mode = kind === 'file' ? 0o640 : 0o700, parentMode = issue === 'mode changed' ? 0o710 : 0o700;
    const operation = issue === 'stat failed' ? 'lstatSync' : issue === 'read failed' ? 'readdirSync' : undefined;
    const refusal = operation && Object.assign(new Error(`injected ${operation} refusal`),{code:'EIO'});
    let backup, failed = false;
    const nativeInspect = operation && fs[operation];
    const inspect = operation && t.mock.method(fs,operation,(target,...args) => {
      if (target === backup && !failed) {
        failed = true;
        throw refusal;
      }
      return nativeInspect(target,...args);
    });
    const rename = fs.renameSync;
    const inject = t.mock.method(fs,'renameSync',(from,to) => {
      rename(from,to);
      if (from !== parent) return;
      const stagedSlot = path.join(to,'slot');
      if (kind === 'file') put(to,'slot','keep');
      else put(stagedSlot,'foreign.bin','keep');
      fs.chmodSync(stagedSlot,mode);
      fs.chmodSync(to,parentMode);
      backup = to;
    });
    syncBuiltinESMExports();
    try {
      await assert.rejects(writer.transaction([],async () => {
        writer.apply();
        assert.fail('publication must not run after a changed move');
      },{checkRollbackPath() {}}),error => {
        const message = refusal?.message ?? 'Layout directory changed during pruning: parent';
        assert.ok(error.message.startsWith(message),error.message);
        assert.equal((error.cause ?? error).message,message);
        return true;
      });
      const current = fs.statSync(slot);
      assert.equal(current.isDirectory(),kind === 'directory');
      assert.equal(current.isFile(),kind === 'file');
      assert.equal(current.mode & 0o777,mode);
      assert.equal(fs.readFileSync(kind === 'file' ? slot : path.join(slot,'foreign.bin'),'utf8'),'keep');
      assert.equal(fs.statSync(parent,{bigint:true}).ino,inode);
      assert.equal(fs.statSync(parent).mode & 0o777,parentMode);
      assert.deepEqual(fs.readdirSync(parent),['slot']);
      assert.equal(fs.readFileSync(path.join(root,'independent/data.bin'),'utf8'),'restore');
    } finally { inject.mock.restore(); inspect?.mock.restore(); syncBuiltinESMExports(); }
  });
}

test('rollback preserves an occupied destination and reports its staged directory', {skip:process.platform === 'win32'}, async t => {
  const dir = scratch(t), root = path.join(dir,'workspace'); fs.mkdirSync(root);
  const srcAbs = path.join(dir,'support'), shared = path.join(root,'.cursor/skills/_shared');
  put(srcAbs,'blocked/data.bin','blocked'); put(srcAbs,'safe/data.bin','restore');
  const {state} = await applyLayout(planLayout(input(root,'cursor',{sharedDirs:[{srcAbs}]})));
  put(shared,'foreign.bin','keep');
  const blocked = path.join(shared,'blocked');
  fs.chmodSync(blocked,0o710);
  const original = fs.statSync(blocked,{bigint:true}).ino;
  let backup, newDirectory;

  await assert.rejects(applyLayout(planLayout(input(root,'cursor')),state,{publishOwnership() {
    assert.equal(fs.existsSync(blocked),false);
    fs.mkdirSync(blocked);
    newDirectory = fs.statSync(blocked,{bigint:true}).ino;
    const stage = path.join(root,fs.readdirSync(root).find(name => name.startsWith('.layout-prune-')));
    backup = fs.readdirSync(stage).map(name => path.join(stage,name))
      .find(entry => fs.statSync(entry,{bigint:true}).ino === original);
    throw new Error('injected ownership publication failure');
  }}), error => {
    assert.match(error.message,/Manual recovery required for layout outputs changed during rollback/);
    assert.ok(error.message.includes('.cursor/skills/_shared/blocked'));
    assert.ok(error.message.includes(backup));
    return true;
  });
  assert.equal(fs.statSync(blocked,{bigint:true}).ino,newDirectory);
  assert.deepEqual(fs.readdirSync(blocked),[]);
  assert.equal(fs.statSync(backup,{bigint:true}).ino,original);
  assert.equal(fs.statSync(backup).mode & 0o777,0o710);
  assert.equal(fs.readFileSync(path.join(shared,'safe/data.bin'),'utf8'),'restore');
});

for (const failure of ['allocation','EXDEV']) {
  test(`staged prune leaves empty parents on ${failure}`, {skip:process.platform === 'win32'}, async t => {
    const dir = scratch(t), root = path.join(dir,'workspace'); fs.mkdirSync(root);
    const srcAbs = path.join(dir,'support'), rel = '.cursor/skills/_shared/nested/data.bin';
    const parent = path.dirname(path.join(root,rel));
    put(srcAbs,'nested/data.bin','managed');
    const {state} = await applyLayout(planLayout(input(root,'cursor',{sharedDirs:[{srcAbs}]})));
    const inode = fs.statSync(parent,{bigint:true}).ino;
    const allocate = fs.mkdtempSync, rename = fs.renameSync;
    const stagingPrefix = path.join(root,'.layout-prune-');
    const allocation = t.mock.method(fs,'mkdtempSync',(prefix,...args) => {
      if (prefix === stagingPrefix && failure === 'allocation') throw Object.assign(new Error('injected refusal'),{code:'EACCES'});
      return allocate(prefix,...args);
    });
    const move = t.mock.method(fs,'renameSync',(from,to) => {
      if (failure === 'EXDEV' && path.dirname(to).startsWith(stagingPrefix)) {
        throw Object.assign(new Error('injected cross-device move'),{code:'EXDEV'});
      }
      return rename(from,to);
    });
    syncBuiltinESMExports();
    try {
      const result = await applyLayout(planLayout(input(root,'cursor')),state,{publishOwnership(next) {
        assert.deepEqual(next.files,{});
        assert.deepEqual(fs.readdirSync(parent),[]);
      }});
      assert.deepEqual(result.removed,[rel]);
      assert.equal(fs.statSync(parent,{bigint:true}).ino,inode);
      assert.deepEqual(fs.readdirSync(root),['.cursor']);
      assert.equal(allocation.mock.callCount(),1);
      assert.equal(move.mock.callCount(),failure === 'EXDEV' ? 1 : 0);
    } finally {
      allocation.mock.restore(); move.mock.restore(); syncBuiltinESMExports();
    }
  });
}

test('Windows prunes empty parents without staging and restores files on publication failure', async t => {
  const dir = scratch(t), root = path.join(dir,'workspace'); fs.mkdirSync(root);
  const srcAbs = path.join(dir,'support'), rel = '.cursor/skills/_shared/nested/data.bin';
  const file = path.join(root,rel), cursor = path.join(root,'.cursor');
  const content = Buffer.from([0,1,255]);
  put(srcAbs,'nested/data.bin',content);
  const {state} = await applyLayout(planLayout(input(root,'cursor',{sharedDirs:[{srcAbs}]})));
  const retire = planLayout(input(root,'cursor'));
  const platform = Object.getOwnPropertyDescriptor(process,'platform');
  const allocate = t.mock.method(fs,'mkdtempSync');
  Object.defineProperty(process,'platform',{...platform,value:'win32'});
  syncBuiltinESMExports();
  const checkPruned = next => {
    assert.deepEqual(next.files,{});
    assert.equal(fs.existsSync(cursor),false,'Windows pruned parents before publication');
    assert.equal(allocate.mock.callCount(),0);
  };
  const refusal = new Error('injected ownership publication failure');
  try {
    await assert.rejects(applyLayout(retire,state,{publishOwnership(next) {
      checkPruned(next);
      throw refusal;
    }}),error => error === refusal);
    assert.deepEqual(fs.readFileSync(file),content);

    const result = await applyLayout(retire,state,{publishOwnership:checkPruned});
    assert.deepEqual(result.removed,[rel]);
    assert.deepEqual(fs.readdirSync(root),[]);
    assert.equal(allocate.mock.callCount(),0);
  } finally {
    Object.defineProperty(process,'platform',platform);
    allocate.mock.restore(); syncBuiltinESMExports();
  }
});

test('explicit directory replacements still run before publication and roll back on failure', {skip:process.platform === 'win32'}, async t => {
  const root = scratch(t), slot = path.join(root,'slot'), retired = path.join(root,'retired');
  const stagingDir = path.join(root,'private'); fs.mkdirSync(stagingDir,{mode:0o700});
  fs.mkdirSync(slot); fs.chmodSync(slot,0o710);
  const initial = createOutputWriter(root,{files:{}});
  initial.stage('retired/data.bin','original');
  initial.apply();
  const replace = publish => {
    const writer = createOutputWriter(root,{files:initial.files});
    writer.replacedDirs.add('slot');
    writer.stage('slot','replacement');
    return writer.transaction([],async () => {
      assert.deepEqual(writer.apply(),['retired/data.bin']);
      assert.equal(fs.readFileSync(slot,'utf8'),'replacement');
      assert.equal(fs.existsSync(retired),false,'ordinary parent staged during explicit replacement');
      assert.equal(fs.readdirSync(stagingDir).length,1);
      return publish();
    },{atomic:{paths:new Set(),stagingDir},checkRollbackPath() {}});
  };
  const refusal = new Error('injected ownership publication failure');
  await assert.rejects(replace(() => { throw refusal; }),error => error === refusal);
  assert.deepEqual(fs.readdirSync(slot),[]);
  assert.equal(fs.statSync(slot).mode & 0o7777,0o710);
  assert.equal(fs.readFileSync(path.join(retired,'data.bin'),'utf8'),'original');
  assert.deepEqual(fs.readdirSync(stagingDir),[]);
  await replace(() => {});
  assert.equal(fs.readFileSync(slot,'utf8'),'replacement');
  assert.equal(fs.existsSync(retired),false);
  assert.deepEqual(fs.readdirSync(stagingDir),[]);
});

for (const kind of ['file','directory']) {
  test(`rollback preserves a conflicting ${kind} at an explicitly replaced directory path`, {skip:process.platform === 'win32'}, async t => {
    const root = scratch(t), slot = path.join(root,'slot'), retired = path.join(root,'retired/data.bin');
    fs.mkdirSync(slot); fs.chmodSync(slot,0o710);
    const initial = createOutputWriter(root,{files:{}});
    initial.stage('retired/data.bin','original');
    initial.apply();
    const writer = createOutputWriter(root,{files:initial.files});
    writer.replacedDirs.add('slot');
    writer.stage('slot','replacement');
    const refusal = new Error('injected ownership publication failure');
    const mode = kind === 'directory' ? 0o700 : 0o640;

    await assert.rejects(writer.transaction([],async () => {
      assert.deepEqual(writer.apply(),['retired/data.bin']);
      assert.equal(fs.readFileSync(slot,'utf8'),'replacement');
      if (kind === 'directory') {
        fs.rmSync(slot);
        put(slot,'foreign.bin','keep');
      } else {
        fs.writeFileSync(slot,'keep');
      }
      fs.chmodSync(slot,mode);
      throw refusal;
    },{checkRollbackPath() {}}), {
      message:`${refusal.message}. Manual recovery required for layout outputs changed during rollback: slot`,
      cause:refusal,
    });

    const kept = fs.statSync(slot);
    assert.equal(kept.isDirectory(),kind === 'directory');
    assert.equal(kept.isFile(),kind === 'file');
    assert.equal(kept.mode & 0o777,mode);
    assert.equal(fs.readFileSync(kind === 'directory' ? path.join(slot,'foreign.bin') : slot,'utf8'),'keep');
    assert.equal(fs.readFileSync(retired,'utf8'),'original');
    assert.deepEqual(fs.readdirSync(root).sort(),['retired','slot']);
  });
}

for (const replacedWithFile of [true,false]) {
  for (const conflict of ['file','directory',null,...(replacedWithFile ? ['missing'] : [])]) {
    const outcome = conflict === 'missing' ? 'preserves a missing slot' :
      conflict ? `preserves a conflicting ${conflict}` : 'restores the original tree';
    const operation = replacedWithFile ? 'with a file replacement' : 'after removal only';
    test(`nested explicit directory rollback ${outcome} ${operation}`, {skip:process.platform === 'win32'}, async t => {
      const root = scratch(t), slot = path.join(root,'slot'), alias = path.join(root,'SLOT');
      const inner = path.join(slot,'inner'), missing = path.join(slot,'missing');
      const retired = path.join(root,'retired/data.bin');
      fs.mkdirSync(slot); fs.chmodSync(slot,0o710);
      fs.mkdirSync(inner); fs.chmodSync(inner,0o750);
      fs.mkdirSync(missing); fs.chmodSync(missing,0o740);
      const initial = createOutputWriter(root,{files:{}});
      initial.stage('retired/data.bin','original');
      initial.apply();

      // Model alternate lookup spelling independently of the host filesystem.
      const translate = file => file === alias || file.startsWith(alias + path.sep)
        ? slot + file.slice(alias.length) : file;
      const mocks = ['chmodSync','existsSync','lstatSync','mkdirSync','rmdirSync'].map(method => {
        const original = fs[method];
        return t.mock.method(fs,method,(file,...args) => original(translate(file),...args));
      });
      syncBuiltinESMExports();
      const refusal = new Error('injected ownership publication failure');
      try {
        const writer = createOutputWriter(root,{files:initial.files});
        writer.replacedDirs.add('SLOT/inner');
        writer.replacedDirs.add('SLOT/missing');
        writer.replacedDirs.add('slot');
        if (replacedWithFile) writer.stage('slot','replacement');
        const run = writer.transaction([],async () => {
          assert.deepEqual(writer.apply(),['retired/data.bin']);
          if (replacedWithFile) assert.equal(fs.readFileSync(slot,'utf8'),'replacement');
          else assert.equal(fs.existsSync(slot),false);
          if (conflict === 'directory') {
            if (replacedWithFile) fs.rmSync(slot);
            put(inner,'foreign.bin','keep');
            fs.chmodSync(slot,0o755); fs.chmodSync(inner,0o751);
          } else if (conflict === 'file') {
            fs.writeFileSync(slot,'keep');
            fs.chmodSync(slot,0o640);
          } else if (conflict === 'missing') {
            fs.rmSync(slot);
          }
          throw refusal;
        },{checkRollbackPath() {}});

        if (conflict) {
          await assert.rejects(run, {
            message:`${refusal.message}. Manual recovery required for layout outputs changed during rollback: slot`,
            cause:refusal,
          });
        } else {
          await assert.rejects(run,error => error === refusal);
        }
        assert.equal(fs.readFileSync(retired,'utf8'),'original');
        if (conflict === 'file') {
          assert.equal(fs.readFileSync(slot,'utf8'),'keep');
          assert.equal(fs.statSync(slot).mode & 0o777,0o640);
        } else if (conflict === 'directory') {
          assert.equal(fs.readFileSync(path.join(inner,'foreign.bin'),'utf8'),'keep');
          assert.equal(fs.statSync(slot).mode & 0o777,0o755);
          assert.equal(fs.statSync(inner).mode & 0o777,0o751);
          assert.deepEqual(fs.readdirSync(slot),['inner']);
        } else if (conflict === 'missing') {
          assert.equal(fs.existsSync(slot),false);
        } else {
          assert.deepEqual(fs.readdirSync(slot).sort(),['inner','missing']);
          assert.equal(fs.statSync(slot).mode & 0o777,0o710);
          assert.equal(fs.statSync(inner).mode & 0o777,0o750);
          assert.equal(fs.statSync(missing).mode & 0o777,0o740);
        }
      } finally { for (const mock of mocks) mock.mock.restore(); syncBuiltinESMExports(); }
    });
  }
}

test('nested explicit directory rollback restores files and modes under umask 0200', {skip:process.platform === 'win32'}, async t => {
  const root = scratch(t), slot = path.join(root,'slot'), inner = path.join(slot,'inner');
  const file = path.join(inner,'data.bin');
  const initial = createOutputWriter(root,{files:{}});
  initial.stage('slot/inner/data.bin','original');
  initial.apply();
  fs.chmodSync(slot,0o750);
  fs.chmodSync(inner,0o751);
  fs.chmodSync(file,0o640);
  const writer = createOutputWriter(root,{files:initial.files});
  writer.replacedFiles.add('slot/inner/data.bin');
  writer.replacedDirs.add('slot/inner');
  writer.replacedDirs.add('slot');

  const mkdir = fs.mkdirSync;
  const mock = t.mock.method(fs,'mkdirSync',(target,...args) => {
    if (target === inner) {
      assert.equal(fs.statSync(slot).mode & 0o700,0o700,'rollback makes the parent writable before restoring its child');
    }
    return mkdir(target,...args);
  });
  const previous = process.umask(0o200);
  const refusal = new Error('injected ownership publication failure');
  syncBuiltinESMExports();
  try {
    await assert.rejects(writer.transaction([],async () => {
      writer.apply();
      assert.equal(fs.existsSync(slot),false);
      throw refusal;
    },{checkRollbackPath() {}}),{message:refusal.message});
  } finally { process.umask(previous); mock.mock.restore(); syncBuiltinESMExports(); }

  assert.equal(fs.readFileSync(file,'utf8'),'original');
  assert.equal(fs.statSync(slot).mode & 0o777,0o750);
  assert.equal(fs.statSync(inner).mode & 0o777,0o751);
  assert.equal(fs.statSync(file).mode & 0o777,0o640);
});

for (const [state,alias] of [
  ['unchanged',false], ['replaced ancestor',false], ['removed tree',false],
  ['unchanged',true], ['removed tree',true],
]) {
  test(`rollback checks the expected created tree: ${state}${alias ? ' via a case alias' : ''}`, {skip:process.platform === 'win32'}, async t => {
    const root = scratch(t), slot = path.join(root,'slot'), retired = path.join(root,'retired/data.bin');
    const rel = 'slot/inner/new.bin', file = path.join(root,rel);
    if (state !== 'replaced ancestor') {
      fs.mkdirSync(slot);
      fs.chmodSync(slot,0o710);
    }
    const initial = createOutputWriter(root,{files:{}});
    initial.stage('retired/data.bin','original');
    initial.apply();
    const alternate = path.join(root,'SLOT');
    const mocks = alias ? ['chmodSync','lstatSync','mkdirSync','rmdirSync'].map(method => {
      const original = fs[method];
      return t.mock.method(fs,method,(target,...args) => original(target === alternate ? slot : target,...args));
    }) : [];
    if (alias) {
      syncBuiltinESMExports();
      t.after(() => { for (const mock of mocks) mock.mock.restore(); syncBuiltinESMExports(); });
    }
    const writer = createOutputWriter(root,{files:initial.files});
    if (state !== 'replaced ancestor') writer.replacedDirs.add(alias ? 'SLOT' : 'slot');
    writer.stage(rel,'equal bytes');
    const refusal = new Error('injected ownership publication failure');
    let foreignInode;
    const run = writer.transaction([],async () => {
      assert.deepEqual(writer.apply(),['retired/data.bin']);
      assert.equal(fs.readFileSync(file,'utf8'),'equal bytes');
      if (state === 'removed tree') fs.rmSync(slot,{recursive:true});
      if (state === 'replaced ancestor') {
        const mode = fs.statSync(file).mode & 0o777;
        fs.renameSync(slot,path.join(root,'displaced'));
        put(root,rel,'equal bytes');
        fs.chmodSync(file,mode);
        fs.chmodSync(slot,0o751);
        foreignInode = fs.statSync(slot,{bigint:true}).ino;
      }
      throw refusal;
    },{checkRollbackPath() {}});

    if (state === 'unchanged') {
      await assert.rejects(run,error => error === refusal);
      assert.deepEqual(fs.readdirSync(slot),[]);
      assert.equal(fs.statSync(slot).mode & 0o777,0o710);
    } else {
      const error = await run.catch(error => error);
      if (state === 'removed tree') {
        assert.equal(fs.existsSync(slot),false,'rollback preserves the removal of the created tree');
      } else {
        assert.equal(fs.readFileSync(file,'utf8'),'equal bytes');
        assert.equal(fs.statSync(slot,{bigint:true}).ino,foreignInode);
        assert.equal(fs.statSync(slot).mode & 0o777,0o751);
      }
      assert.equal(error.message,`${refusal.message}. Manual recovery required for layout outputs changed during rollback: slot`);
      assert.equal(error.cause,refusal);
    }
    assert.equal(fs.readFileSync(retired,'utf8'),'original');
  });
}

for (const outcome of ['unchanged','edited','identical metadata','replaced inode','rename refused']) {
  test(`rollback checks the expected write-only file: ${outcome}`, {skip:process.platform === 'win32'}, async t => {
    const root = scratch(t), slot = path.join(root,'slot'), retired = path.join(root,'retired/data.bin');
    fs.mkdirSync(slot);
    fs.chmodSync(slot,0o710);
    const initial = createOutputWriter(root,{files:{}});
    initial.stage('retired/data.bin','original');
    initial.apply();
    const replace = () => {
      const writer = createOutputWriter(root,{files:initial.files});
      writer.replacedDirs.add('slot');
      writer.stage('slot','written');
      return writer;
    };
    const refusal = new Error('injected ownership publication failure');
    const renameFailure = Object.assign(new Error('injected output rename failure'),{code:'EIO'});
    const conflict = ['edited','identical metadata','replaced inode'].includes(outcome);
    const read = fs.readFileSync;
    const mocks = [t.mock.method(fs,'readFileSync',(file,...args) => {
      if (file === slot && (fs.statSync(file).mode & 0o400) === 0)
        throw Object.assign(new Error('no owner read permission'),{code:'EACCES'});
      return read(file,...args);
    })];
    let unchangedStat;
    if (outcome === 'identical metadata') {
      const lstat = fs.lstatSync, fstat = fs.fstatSync;
      mocks.push(t.mock.method(fs,'lstatSync',(file,options) => {
        const actual = lstat(file,options);
        return file === slot && options?.bigint && unchangedStat && actual?.dev === unchangedStat.dev && actual.ino === unchangedStat.ino
          ? unchangedStat : actual;
      }));
      mocks.push(t.mock.method(fs,'fstatSync',(fd,options) => {
        const actual = fstat(fd,options);
        return options?.bigint && unchangedStat && actual.dev === unchangedStat.dev && actual.ino === unchangedStat.ino
          ? unchangedStat : actual;
      }));
    }
    if (outcome === 'rename refused') {
      const rename = fs.renameSync;
      mocks.push(t.mock.method(fs,'renameSync',(from,to) => {
        if (to === slot) throw renameFailure;
        return rename(from,to);
      }));
    }
    const opened = new Set(), open = fs.openSync, close = fs.closeSync;
    mocks.push(t.mock.method(fs,'openSync',(file,flags,...args) => {
      const fd = open(file,flags,...args);
      if (flags === 'wx+' && path.dirname(file) === root) opened.add(fd);
      return fd;
    }));
    mocks.push(t.mock.method(fs,'closeSync',fd => {
      close(fd);
      opened.delete(fd);
    }));
    syncBuiltinESMExports();
    const previous = process.umask(0o400);
    try {
      const writer = replace();
      const run = writer.transaction([],async () => {
        assert.deepEqual(writer.apply(),['retired/data.bin']);
        assert.equal(fs.statSync(slot).mode & 0o777,0o266);
        if (outcome === 'identical metadata') unchangedStat = fs.lstatSync(slot,{bigint:true});
        if (outcome === 'replaced inode') {
          fs.renameSync(slot,path.join(root,'displaced'));
          fs.writeFileSync(slot,'written');
          fs.chmodSync(slot,0o266);
        } else if (conflict) fs.writeFileSync(slot,'foreign');
        throw refusal;
      },{checkRollbackPath() {}});
      if (conflict) {
        await assert.rejects(run,{
          message:`${refusal.message}. Manual recovery required for layout outputs changed during rollback: slot`,
          cause:refusal,
        });
      } else {
        await assert.rejects(run,error => error === (outcome === 'rename refused' ? renameFailure : refusal));
      }
      assert.equal(opened.size,0,'rollback closes its write-only file descriptors');
      unchangedStat = undefined;

      assert.equal(fs.readFileSync(retired,'utf8'),'original');
      if (conflict) {
        assert.equal(fs.statSync(slot).mode & 0o777,0o266);
        fs.chmodSync(slot,0o600);
        assert.equal(fs.readFileSync(slot,'utf8'),outcome === 'replaced inode' ? 'written' : 'foreign');
      } else {
        assert.deepEqual(fs.readdirSync(slot),[]);
        assert.equal(fs.statSync(slot).mode & 0o777,0o710);
        assert.deepEqual(fs.readdirSync(root).sort(),['retired','slot']);
        if (outcome === 'unchanged') {
          const retry = replace();
          await retry.transaction([],async () => {
            assert.deepEqual(retry.apply(),['retired/data.bin']);
            assert.equal(fs.statSync(slot).mode & 0o777,0o266);
          },{checkRollbackPath() {}});
          assert.equal(opened.size,0,'successful publication closes its write-only file descriptors');
          assert.deepEqual(fs.readdirSync(root),['slot']);
        }
      }
    } finally { process.umask(previous); for (const mock of mocks) mock.mock.restore(); syncBuiltinESMExports(); }
  });
}

for (const changed of ['none','parent','higher ancestor','root','file']) {
  test(`rollback checks existing output identity: ${changed}`, {skip:process.platform === 'win32'}, async t => {
    const dir = scratch(t), root = path.join(dir,'workspace'), parked = path.join(dir,'parked');
    const rel = changed === 'root' ? 'data.bin' : 'outer/inner/data.bin';
    const file = path.join(root,rel), parent = path.dirname(file);
    fs.mkdirSync(parent,{recursive:true});
    const initial = createOutputWriter(root,{files:{}});
    const retired = path.join(root,'retired/data.bin');
    if (changed !== 'root') initial.stage('retired/data.bin','restore');
    initial.apply();
    const writer = createOutputWriter(root,{files:initial.files});
    writer.stage(rel,'equal bytes');
    const refusal = new Error('injected ownership publication failure');
    let replaced, keptInode;
    const run = writer.transaction([],async () => {
      writer.apply();
      const {mode} = fs.statSync(file);
      if (changed === 'parent') {
        replaced = parent;
        fs.renameSync(parent,parked);
        fs.chmodSync(put(root,rel,'equal bytes'),mode & 0o777);
      } else if (changed === 'higher ancestor') {
        replaced = path.dirname(parent);
        fs.renameSync(replaced,parked);
        fs.mkdirSync(replaced);
        fs.renameSync(path.join(parked,'inner'),parent);
      } else if (changed === 'root') {
        replaced = root;
        fs.renameSync(root,parked);
        fs.mkdirSync(root);
        fs.renameSync(path.join(parked,rel),file);
      } else if (changed === 'file') {
        replaced = file;
        fs.renameSync(file,parked);
        fs.chmodSync(put(root,rel,'equal bytes'),mode & 0o777);
      }
      if (replaced) keptInode = fs.statSync(replaced,{bigint:true}).ino;
      throw refusal;
    },{checkRollbackPath() {}});

    if (changed === 'none') {
      await assert.rejects(run,error => error === refusal);
      assert.equal(fs.existsSync(file),false);
    } else {
      const error = await run.catch(error => error);
      assert.equal(fs.existsSync(file),true,'rollback keeps the output in the replacement');
      assert.equal(fs.readFileSync(file,'utf8'),'equal bytes');
      assert.equal(fs.statSync(replaced,{bigint:true}).ino,keptInode);
      assert.equal(error.message,`${refusal.message}. Manual recovery required for layout outputs changed during rollback: ${path.relative(root,replaced) || '.'}`);
      assert.equal(error.cause,refusal);
    }
    if (changed !== 'root') assert.equal(fs.readFileSync(retired,'utf8'),'restore');
  });
}

for (const state of ['directory replaced by link','link replaced','link target replaced','stable link']) {
  test(`rollback checks the root entry and target: ${state}`, {skip:process.platform === 'win32'}, async t => {
    const dir = scratch(t), root = path.join(dir,'workspace'), parked = path.join(dir,'parked');
    const target = state === 'directory replaced by link' ? root : path.join(dir,'target');
    const file = path.join(root,'data.bin');
    fs.mkdirSync(target);
    if (target !== root) fs.symlinkSync(target,root,'dir');
    const writer = createOutputWriter(root,{files:{}});
    writer.stage('data.bin','generated');
    const refusal = new Error('injected ownership publication failure');
    let rootInode, targetInode;
    const error = await writer.transaction([],async () => {
      writer.apply();
      if (state === 'directory replaced by link') {
        fs.renameSync(root,parked);
        fs.symlinkSync(parked,root,'dir');
      } else if (state === 'link replaced') {
        fs.renameSync(root,parked);
        fs.symlinkSync(target,root,'dir');
      } else if (state === 'link target replaced') {
        fs.renameSync(target,parked);
        fs.mkdirSync(target);
        fs.renameSync(path.join(parked,'data.bin'),file);
      }
      rootInode = fs.lstatSync(root,{bigint:true}).ino;
      targetInode = fs.statSync(root,{bigint:true}).ino;
      throw refusal;
    },{checkRollbackPath() {}}).catch(error => error);

    const entry = fs.lstatSync(root,{bigint:true});
    assert.ok(entry.isSymbolicLink());
    assert.equal(entry.ino,rootInode);
    assert.equal(fs.statSync(root,{bigint:true}).ino,targetInode);
    if (state === 'stable link') {
      assert.equal(error,refusal);
      assert.equal(fs.existsSync(file),false);
    } else {
      assert.equal(fs.existsSync(file),true,'rollback preserves the output behind a changed root');
      assert.equal(fs.readFileSync(file,'utf8'),'generated');
      assert.equal(error.message,`${refusal.message}. Manual recovery required for layout outputs changed during rollback: .`);
      assert.equal(error.cause,refusal);
    }
  });
}

test('rollback restores a staged parent before recreating its explicit replacement directory', {skip:process.platform === 'win32'}, async t => {
  const root = scratch(t), parent = path.join(root,'parent'), slot = path.join(parent,'slot');
  const initial = createOutputWriter(root,{files:{}});
  initial.stage('parent/data.bin','original');
  initial.apply();
  fs.mkdirSync(slot); fs.chmodSync(slot,0o750); fs.chmodSync(parent,0o710);
  const inode = fs.statSync(parent,{bigint:true}).ino;
  const replace = publish => {
    const writer = createOutputWriter(root,{files:initial.files});
    writer.replacedDirs.add('parent/slot');
    return writer.transaction([],async () => {
      assert.deepEqual(writer.apply(),['parent/data.bin']);
      assert.equal(fs.existsSync(parent),false);
      return publish();
    },{checkRollbackPath() {}});
  };
  const refusal = new Error('injected ownership publication failure');

  await assert.rejects(replace(() => { throw refusal; }),error => error === refusal);

  assert.equal(fs.statSync(parent,{bigint:true}).ino,inode);
  assert.equal(fs.statSync(parent).mode & 0o777,0o710);
  assert.equal(fs.statSync(slot).mode & 0o777,0o750);
  assert.equal(fs.readFileSync(path.join(parent,'data.bin'),'utf8'),'original');
  assert.deepEqual(fs.readdirSync(root),['parent']);

  await assert.rejects(replace(() => {
    put(parent,'foreign.bin','keep');
    throw refusal;
  }),/Manual recovery required for layout outputs changed during rollback: parent/);
  assert.deepEqual(fs.readdirSync(parent),['foreign.bin']);
});

test('rollback preserves a replaced ancestor of a staged child and restores independent files', {skip:process.platform === 'win32'}, async t => {
  const dir = scratch(t), root = path.join(dir,'workspace'); fs.mkdirSync(root);
  const parent = path.join(root,'parent'), displaced = path.join(dir,'displaced');
  const kept = path.join(parent,'kept'), slot = path.join(parent,'retained-slot');
  const initial = createOutputWriter(root,{files:{}});
  initial.stage('parent/child/data.bin','managed');
  initial.stage('parent/kept/data.bin','managed');
  initial.stage('independent/data.bin','restore');
  initial.apply();
  put(kept,'foreign.bin','keep');
  fs.mkdirSync(path.join(parent,'missing-slot')); fs.mkdirSync(slot); fs.chmodSync(slot,0o750);
  const keptInode = fs.statSync(kept,{bigint:true}).ino;

  const writer = createOutputWriter(root,{files:initial.files});
  writer.replacedDirs.add('parent/missing-slot');
  writer.replacedDirs.add('parent/retained-slot');
  await assert.rejects(writer.transaction([],async () => {
    assert.equal(writer.apply().length,3);
    assert.equal(fs.existsSync(path.join(parent,'child')),false);
    fs.renameSync(parent,displaced);
    put(parent,'foreign.bin','replacement');
    fs.renameSync(path.join(displaced,'kept'),kept);
    fs.mkdirSync(slot); fs.chmodSync(slot,0o700);
    throw new Error('injected ownership publication failure');
  },{checkRollbackPath() {}}),/Manual recovery required for layout outputs changed during rollback: parent\/child/);

  assert.deepEqual(fs.readdirSync(parent).sort(),['foreign.bin','kept','retained-slot']);
  assert.equal(fs.statSync(slot).mode & 0o777,0o700);
  assert.equal(fs.statSync(kept,{bigint:true}).ino,keptInode);
  assert.deepEqual(fs.readdirSync(kept),['foreign.bin']);
  assert.equal(fs.readFileSync(path.join(root,'independent/data.bin'),'utf8'),'restore');
});

for (const sharedDirectory of [true,false]) {
  const name = sharedDirectory ? 'rollback skips replaced directories under a case alias of a blocked parent'
    : 'rollback restores replaced directories under a differently identified parent';
  test(name, {skip:process.platform === 'win32'}, async t => {
    const root = scratch(t), blocked = path.join(root,'Parent'), alias = path.join(root,'parent');
    const slotParent = sharedDirectory ? blocked : path.join(root,'Separate');
    const slot = path.join(slotParent,'slot');
    const initial = createOutputWriter(root,{files:{}});
    initial.stage('Parent/data.bin','managed');
    initial.apply();
    fs.mkdirSync(slot,{recursive:true}); fs.chmodSync(slot,0o750);

    // Model both lookup rules on any host filesystem with two real directory identities.
    const translate = file => file === alias || file.startsWith(alias + path.sep)
      ? slotParent + file.slice(alias.length) : file;
    const mocks = ['chmodSync','existsSync','lstatSync','statSync','mkdirSync','readdirSync','rmdirSync'].map(method => {
      const original = fs[method];
      return t.mock.method(fs,method,(file,...args) => original(translate(file),...args));
    });
    syncBuiltinESMExports();
    try {
      const writer = createOutputWriter(root,{files:initial.files});
      writer.replacedDirs.add('parent/slot');
      await assert.rejects(writer.transaction([],async () => {
        assert.deepEqual(writer.apply(),['Parent/data.bin']);
        assert.equal(fs.existsSync(blocked),false);
        put(blocked,'foreign.bin','keep');
        throw new Error('injected ownership publication failure');
      },{checkRollbackPath() {}}),/Manual recovery required for layout outputs changed during rollback: Parent/);
      assert.deepEqual(fs.readdirSync(blocked),['foreign.bin']);
      assert.equal(fs.existsSync(slot),!sharedDirectory);
      if (!sharedDirectory) assert.equal(fs.statSync(slot).mode & 0o777,0o750);
    } finally { for (const mock of mocks) mock.mock.restore(); syncBuiltinESMExports(); }
  });
}

test('malformed JSON and edited owned MCP keys cannot be reconciled by changing selection', async t => {
  const root = scratch(t), rel = 'opencode.json';
  const plan = () => planLayout(input(root,'opencode',{servers:[{name:'demo',definition:{command:'node'}}]}));
  const file = put(root,rel,'{ bad');
  await assert.rejects(applyLayout(plan()), SyntaxError);
  assert.equal(fs.readFileSync(file,'utf8'),'{ bad');
  put(root,rel,'{"model":"manual","mcp":{"unrelated":true,"servers":{"other":{"type":"local","command":["keep"]}}}}');
  const state = (await applyLayout(plan())).state;
  const data = JSON.parse(fs.readFileSync(file,'utf8'));
  data.mcp.servers.demo.command = ['edited'];
  const edited = JSON.stringify(data);
  put(root,rel,edited);
  await assert.rejects(applyLayout(planLayout(input(root,'opencode')),state),/Edited MCP server: demo/);
  assert.equal(fs.readFileSync(file,'utf8'),edited);
  data.mcp.servers.demo.command = ['node'];
  put(root,rel,JSON.stringify(data));
  const retired = await applyLayout(planLayout(input(root,'opencode')),state);
  assert.deepEqual(JSON.parse(fs.readFileSync(file,'utf8')), { model:'manual', mcp:{ unrelated:true, servers:{other:{type:'local',command:['keep']}}} });
  assert.deepEqual(retired.state.serverKeys,{});
});

test('OpenCode reconciles owned additions and updates without adopting or rewriting foreign entries on a no-op', async t => {
  const root=scratch(t), file=put(root,'opencode.json','{ "model": "manual", "mcp": { "extra": 1, "servers": { "foreign": { "command": ["manual"] } } } }\n');
  const before=fs.readFileSync(file,'utf8');
  const run=(servers,previous)=>applyLayout(planLayout(input(root,'opencode',{servers})),previous);
  const server=(name,command)=>({name,definition:{command}});
  await run([]);
  assert.equal(fs.readFileSync(file,'utf8'),before);
  const first=await run([server('owned','original')]);
  const edit=JSON.parse(fs.readFileSync(file,'utf8')); edit.model='changed';
  fs.writeFileSync(file,JSON.stringify(edit));
  const second=await run([server('owned','updated'),server('added','node')],first.state);
  assert.deepEqual(Object.keys(second.state.serverKeys['opencode.json']).sort(),['added','owned']);
  const changed=JSON.parse(fs.readFileSync(file,'utf8'));
  assert.deepEqual(changed,{model:'changed',mcp:{extra:1,servers:{foreign:{command:['manual']},owned:{type:'local',command:['updated']},added:{type:'local',command:['node']}}}});
  const current=fs.readFileSync(file,'utf8');
  const repeat=await run([server('owned','updated'),server('added','node')],second.state);
  assert.deepEqual(repeat.updated,[]);
  assert.equal(fs.readFileSync(file,'utf8'),current);
});

test('display data cannot substitute for or mutate the applicable plan', async t => {
  const dir = scratch(t), root = path.join(dir,'workspace'); fs.mkdirSync(root);
  const rule = put(dir,'rule.md','Original rule');
  const plan = planLayout(input(root,'cursor',{rules:[rule]}));
  await assert.rejects(applyLayout({...plan}),/Expected a plan returned/);
  plan.files[0].content = 'changed';
  plan.files[0].path = 'would-escape';
  plan.root = dir;
  const result = await applyLayout(plan);
  assert.equal(fs.readFileSync(path.join(root,'.agents/rules/cursor/0001.md'),'utf8'),'Original rule');
  assert.deepEqual(readLayoutState(JSON.parse(JSON.stringify(result.state))),result.state);
  assert.throws(()=>readLayoutState({...result.state,target:'other'}),/Invalid ownership target/);
});

test('an owned resource update refuses to edit a foreign hard-link alias', async t => {
  const dir = scratch(t), root = path.join(dir,'workspace'); fs.mkdirSync(root);
  const rule = put(dir,'rule.md','Original');
  const plan = () => planLayout(input(root,'cursor',{rules:[rule]}));
  const { state } = await applyLayout(plan());
  const file = path.join(root,'.agents/rules/cursor/0001.md'), alias = path.join(dir,'unmanaged.md');
  fs.linkSync(file,alias);
  put(dir,'rule.md','New text');
  await assert.rejects(applyLayout(plan(),state),/Refusing hard-linked output/);
  assert.equal(fs.readFileSync(alias,'utf8'),'Original');
});
