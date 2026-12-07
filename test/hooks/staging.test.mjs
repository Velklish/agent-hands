import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { scratch } from '../fixtures.mjs';

const darwin = process.platform === 'darwin' && process.arch === 'arm64';
const run = (program, args, flags = []) => spawnSync(process.execPath,
  [...flags, '--input-type=module', '-e', program, ...args],
  { encoding:'utf8', env:{...process.env,NODE_OPTIONS:'--experimental-ffi'} });

const countSpawns = `
  import assert from 'node:assert/strict';
  import fs from 'node:fs';
  import path from 'node:path';
  import childProcess from 'node:child_process';
  import {syncBuiltinESMExports} from 'node:module';
  const spawn = childProcess.spawnSync;
  const counts = {batch:0, probe:0};
  const jobs = [];
  childProcess.spawnSync = (command,args,options) => {
    if (path.basename(args[0]) === 'stage-image.js') {
      if (args[1] === '--probe') counts.probe++;
      else {
        counts.batch++;
        const size = options.input.readUInt32LE(0);
        jobs.push(JSON.parse(options.input.toString('utf8',4,4+size)));
      }
    }
    return spawn(command,args,options);
  };
  syncBuiltinESMExports();
`;

const exercise = `
  const {applyWorkspaceHooks,prepareWorkspaceHooks,applyPreparedWorkspaceHooks} = await import('agent-hands');
  const {observePublication} = await import('./test/hooks/observe-publication.mjs');
  const [base,variant] = process.argv.slice(1);
  const native = variant === 'Darwin arm64';
  const root = path.join(base,'workspace'), accountHome = path.join(base,'account');
  fs.mkdirSync(root);
  fs.mkdirSync(accountHome);
  const selection = target => ({target,enabled:true,hooks:[{owner:'fixture',event:'Stop',command:'first'}]});
  const input = {root,accountHome,selections:['codex','cursor'].map(selection)};
  const update = command => ({...input,selections:input.selections.map(s=>({...s,hooks:[{...s.hooks[0],command}]}))});
  const document = path.join(root,'.codex/hooks.json');
  const pointer = path.join(root,'.agent-hands/hooks/pending');
  let published = 0, checkingCreate = true;
  observePublication({before(from,to) {
    if (!checkingCreate) return;
    const file = path.basename(to) === 'image' ? from : to;
    const {journal} = JSON.parse(fs.readFileSync(pointer,'utf8'));
    const {targets} = JSON.parse(fs.readFileSync(journal,'utf8')).journal;
    assert.equal(targets.find(row=>row.file === file).physical.forward.directory,
      path.basename(path.dirname(file === to ? from : to)));
    assert.equal(targets.filter(row=>row.physical.forward).length,++published);
  }});
  function calls(batches, sizes = []) {
    assert.equal(counts.batch,native ? 0 : batches);
    assert.equal(counts.probe,native ? 0 : 1);
    assert.deepEqual(jobs.map(batch=>batch.length),native ? [] : sizes);
    const result = {...counts,jobs:jobs.map(batch=>batch.length)};
    counts.batch = 0;
    jobs.length = 0;
    return result;
  }

  applyWorkspaceHooks(input);
  checkingCreate = false;
  assert.match(fs.readFileSync(document,'utf8'),/first/);
  const create = calls(1,[4]);
  // The checkpoint observer above checks one row at a time in the first
  // phase, even when the helper has already staged all four destinations.
  assert.equal(published,4);
  const peer = {id:'batch',async stage(){},async finish(){}};
  await applyPreparedWorkspaceHooks(prepareWorkspaceHooks(update('second')),peer);
  assert.match(fs.readFileSync(document,'utf8'),/second/);
  const updateResult = calls(1,[4]);
  assert.equal(applyWorkspaceHooks(update('second')).changed,false);
  const noop = calls(0);
  await assert.rejects(applyPreparedWorkspaceHooks(prepareWorkspaceHooks(update('third')),{
    ...peer,async beforeCommit(){throw Error('abort batch');},
    async finish(id,decision){assert.equal(decision,'rollback');}
  }),/abort batch/);
  assert.match(fs.readFileSync(document,'utf8'),/second/);
  const rollback = calls(2,[4,4]);

  // A new helper environment must be probed even after a successful transaction.
  process.env.NODE_OPTIONS = '--no-experimental-ffi';
  if (!native) {
    for (let i=0;i<2;i++) assert.throws(()=>applyWorkspaceHooks(update('invalid')),/Protected hook publication unavailable/);
    assert.deepEqual(counts,{batch:0,probe:2});
    assert.match(fs.readFileSync(document,'utf8'),/second/);
  }
  process.env.NODE_OPTIONS = '--experimental-ffi';
  const cachedProbe = counts.probe;
  applyWorkspaceHooks({...input,selections:input.selections.map(s=>({...s,enabled:false}))});
  assert.equal(fs.existsSync(document),false);
  assert.equal(counts.batch,native ? 0 : 1);
  assert.equal(counts.probe,cachedProbe);
  assert.deepEqual(jobs.map(batch=>batch.length),native ? [] : [4]);
  console.log(JSON.stringify({variant,create,update:updateResult,noop,rollback,delete:{...counts},failedProbe:native ? 0 : 1}));
`;

for (const missing of [undefined, '__openat', 'mkdirat', '__error']) {
  const variant = missing ? 'Darwin fallback without '+missing : 'Darwin arm64';
  test(variant+' stages an entire phase with the expected number of helper calls', {skip:!darwin}, t => {
    const result = run(countSpawns+`
      const missing = process.argv[3];
      const get = process.getBuiltinModule;
      process.getBuiltinModule = name => {
        const mod = get(name);
        if (name !== 'node:ffi') return mod;
        return {...mod,dlopen(lib,spec) {
          assert.ok(!spec.fchdir,'Darwin parent must not resolve the helper symbol');
          if (Object.hasOwn(spec,missing)) throw Error('missing '+missing);
          return mod.dlopen(lib,spec);
        }};
      };
    `+exercise,[fs.realpathSync(scratch(t)),variant,missing ?? '']);
    assert.equal(result.status,0,result.stderr);
    t.diagnostic(result.stdout.trim());
  });
}

test('Linux batches stages across inherited anchors and caches probe by environment', {skip:!darwin && process.platform !== 'linux'}, t => {
  const result = run(countSpawns+`
    Object.defineProperty(process,'platform',{value:'linux'});
    const get = process.getBuiltinModule;
    if (process.arch === 'arm64' && process.argv[3] === 'darwin') {
      process.getBuiltinModule = name => {
        const mod = get(name);
        if (name !== 'node:ffi') return mod;
        return {...mod,dlopen(lib,spec) {
          if (!spec.renameat2) return mod.dlopen(lib,spec);
          const {renameat2,...rest} = spec;
          const native = mod.dlopen(lib,{...rest,renameatx_np:renameat2});
          return {...native,functions:{...native.functions,renameat2(a,b,c,d,flags) {
            return native.functions.renameatx_np(a,b,c,d,16|(flags === 1 ? 4 : 2));
          }}};
        }};
      };
    }
  `+exercise+`
    const {stageImages} = await import('./dist/hooks/protected-rename.js');
    const {fileIdentity} = await import('./dist/hooks/hook-journal.js');
    const payload = 'µ☃\\0end';
    counts.batch = 0;
    jobs.length = 0;
    const roots = [root,accountHome];
    const proofs = stageImages(roots.map((directory,i)=>({
      parent:directory,ancestor:{directory,id:fileIdentity(directory)},value:i === 0 ? payload : null,mode:0o640,
    })));
    assert.deepEqual(counts,{batch:1,probe:2});
    assert.deepEqual(jobs[0].map(job=>job.fd),[3,4]);
    const image = i=>path.join(roots[i],proofs[i].directory,'image');
    assert.equal(fs.readFileSync(image(0),'utf8'),payload);
    assert.equal(proofs[0].imageId,fileIdentity(image(0)));
    assert.equal(proofs[0].imageSize,Buffer.byteLength(payload));
    assert.equal(proofs[0].imageMode,0o640);
    assert.equal(fs.existsSync(image(1)),false);
    assert.equal(proofs[1].imageId,null);
    console.log(JSON.stringify({multiAnchorBatch:counts.batch,inherited:jobs[0].map(job=>job.fd)}));
  `,[fs.realpathSync(scratch(t)),'Linux',process.platform]);
  assert.equal(result.status,0,result.stderr);
  t.diagnostic(result.stdout.trim());
});

test('Darwin opens staging images privately, handles short writes and cleans up on failure', {skip:!darwin}, t => {
  const result = run(`
    import assert from 'node:assert/strict';
    import fs from 'node:fs';
    import path from 'node:path';
    import {syncBuiltinESMExports} from 'node:module';
    const root = process.argv[1];
    const chmod = fs.fchmodSync, write = fs.writeSync;
    let fail = false, writes = 0, modes = [];
    fs.fchmodSync = (fd,mode) => {
      modes.push(fs.fstatSync(fd).mode & 0o777);
      if (fail) throw Error('fixture chmod failure');
      return chmod(fd,mode);
    };
    fs.writeSync = (fd,bytes,offset,length,...rest) => {
      writes++;
      return write(fd,bytes,offset,Math.min(length,2),...rest);
    };
    syncBuiltinESMExports();
    const {stageImage} = await import('./dist/hooks/protected-rename.js');
    const {fileIdentity} = await import('./dist/hooks/hook-journal.js');
    const anchor = {directory:root,id:fileIdentity(root)};
    process.umask(0o000);
    const payload = 'µ☃\\0end';
    const proof = stageImage(root,anchor,undefined,payload,0o644);
    const image = path.join(root,proof.directory,'image');
    assert.equal(fs.statSync(path.dirname(image)).mode & 0o777,0o700);
    assert.equal(fs.statSync(image).mode & 0o777,0o644);
    assert.equal(fs.readFileSync(image,'utf8'),payload);
    assert.equal(proof.imageId,fileIdentity(image));
    assert.equal(proof.imageSize,Buffer.byteLength(payload));
    assert.equal(proof.imageMode,0o644);
    assert.ok(writes>1);
    fail = true;
    assert.throws(()=>stageImage(root,anchor,undefined,'bad',0o644),/fixture chmod failure/);
    assert.deepEqual(modes,[0o600,0o600]);
    assert.deepEqual(fs.readdirSync(root),[proof.directory]);
    const ancestor = path.join(root,'ancestor');
    fs.mkdirSync(ancestor);
    const expected = {directory:ancestor,id:fileIdentity(ancestor)};
    fs.renameSync(ancestor,path.join(root,'previous'));
    fs.mkdirSync(ancestor);
    const workspace = {...anchor,helper:undefined};
    const parent = path.join(ancestor,'missing');
    assert.throws(()=>stageImage(parent,expected,workspace,'x',0o600),/Protected directory changed/);
    assert.deepEqual(fs.readdirSync(ancestor),[]);
    assert.throws(()=>stageImage(path.join(root,'bad\\0name'),anchor,undefined,'x',0o600),/Protected hook publication unavailable/);
    fs.rmdirSync(ancestor);
    fs.symlinkSync('previous',ancestor);
    assert.throws(()=>stageImage(parent,expected,workspace,'x',0o600),/Protected staging failed/);
    assert.deepEqual(fs.readdirSync(path.join(root,'previous')),[]);
  `,[fs.realpathSync(scratch(t))]);
  assert.equal(result.status,0,result.stderr);
});

test('process.permission blocks staging before FFI loads', t => {
  const root = fs.realpathSync(scratch(t));
  const result = run(`
    import assert from 'node:assert/strict';
    import {stageImage} from './dist/hooks/protected-rename.js';
    assert.ok(process.permission);
    const get = process.getBuiltinModule;
    process.getBuiltinModule = name => {
      assert.notEqual(name,'node:ffi');
      return get(name);
    };
    const directory = process.argv[1];
    assert.throws(()=>stageImage(directory,{directory,id:'0:0:0'},undefined,'image',0o600),
      {message:'Protected hook publication unavailable'});
  `,[root],['--permission','--allow-fs-read=*','--allow-ffi']);
  assert.equal(result.status,0,result.stderr);
  assert.deepEqual(fs.readdirSync(root),[]);
});
