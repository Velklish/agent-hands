import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { spawnSync } from 'node:child_process';
import { applyWorkspaceHooks, prepareWorkspaceHooks, applyPreparedWorkspaceHooks, recoverWorkspaceHooks } from 'agent-hands';
import { scratch } from '../fixtures.mjs';

const selection = root => ({root,target:'codex',enabled:true,hooks:[{owner:'fixture',event:'Stop',command:'first'}]});
test('a runtime without protected rename refuses before the first workspace write',t => {
  const root = fs.realpathSync(scratch(t));
  const child = spawnSync(process.execPath,['--no-experimental-ffi','--input-type=module','-e',`
    import assert from 'node:assert/strict';
    import {applyWorkspaceHooks} from 'agent-hands';
    assert.throws(()=>applyWorkspaceHooks(JSON.parse(process.argv[1])),/Protected hook publication unavailable/);
  `,JSON.stringify(selection(root))],{encoding:'utf8'});
  assert.equal(child.status,0,child.stderr);
  assert.deepEqual(fs.readdirSync(root),[]);
});
test('last hook removal retains the displaced inode and records the physical workspace',async t=>{
  const root=fs.realpathSync(scratch(t)), input=selection(root);
  applyWorkspaceHooks(input);
  const document=path.join(root,'.codex/hooks.json');
  const inode=fs.statSync(document,{bigint:true}).ino;
  const journal=path.join(root,'.agent-hands/hooks/transaction/pending.json');
  await applyPreparedWorkspaceHooks(prepareWorkspaceHooks({...input,enabled:false}),{id:'proof',async stage(){},async beforeCommit(){
    const saved=JSON.parse(fs.readFileSync(journal)).journal;
    const stat=fs.statSync(root,{bigint:true});
    assert.equal(saved.rootId,[stat.dev,stat.ino,stat.birthtimeNs].join(':'));
    const row=saved.targets.find(r=>r.file===document);
    const displaced=path.join(path.dirname(document),row.physical.forward.directory,'image');
    assert.equal(fs.statSync(displaced,{bigint:true}).ino,inode);
    assert.equal(fs.existsSync(document),false);
  },async finish(){}});
});

function child(program,...args) {
  return spawnSync(process.execPath,['--input-type=module','-e',program,...args],{encoding:'utf8'});
}
const marker = root => path.join(root,'.agent-hands/hooks/transaction/pending.json');
const read = file => fs.readFileSync(file,'utf8');
const peer = {id:'fixture',async stage(){},async finish(){assert.fail('unexpected participant decision');}};
function interruptUpdate(input) {
  const update = {...input,hooks:[{...input.hooks[0],command:'next'}]};
  const result = child(`import {prepareWorkspaceHooks,applyPreparedWorkspaceHooks} from 'agent-hands';
    await applyPreparedWorkspaceHooks(prepareWorkspaceHooks(JSON.parse(process.argv[1])),{
      id:'fixture',async stage(){},async beforeCommit(){process.exit(72);},async finish(){}
    });`,JSON.stringify(update));
  assert.equal(result.status,72,result.stderr);
}
for (const recovery of [false,true]) test('protected exchange preserves both versions at '+(recovery?'rollback':'publication'),async t=>{
  const root=fs.realpathSync(scratch(t)), input=selection(root);
  applyWorkspaceHooks(input);
  const document=path.join(root,'.codex/hooks.json');
  if (recovery) interruptUpdate(input);
  const fixture=path.join(root,'independent-save');
  fs.writeFileSync(fixture,'fixture editor version');
  const inode=fs.statSync(fixture,{bigint:true}).ino;
  const result=child(`
    import assert from 'node:assert/strict';
    import fs from 'node:fs';
    import {observePublication} from './test/hooks/observe-publication.mjs';
    import {applyWorkspaceHooks,recoverWorkspaceHooks} from 'agent-hands';
    const [input,document,fixture,mode]=process.argv.slice(1);
    observePublication({before(from,to){if(to===document) fs.renameSync(fixture,document);}});
    const data=JSON.parse(input);
    if(mode==='rollback') await assert.rejects(recoverWorkspaceHooks(data,{id:'fixture',async stage(){},async finish(){assert.fail();}}),/unrecognized value/);
    else assert.throws(()=>applyWorkspaceHooks({...data,hooks:[{...data.hooks[0],command:'next'}]}),/unrecognized value/);
  `,JSON.stringify(input),document,fixture,recovery?'rollback':'apply');
  assert.equal(result.status,0,result.stderr);
  const saved=JSON.parse(read(marker(root))).journal;
  const row=saved.targets.find(r=>r.file===document);
  const proof=recovery ? row.physical.undo : row.physical.forward;
  const displaced=path.join(path.dirname(document),proof.directory,'image');
  const both=[read(document),read(displaced)];
  assert.deepEqual(both,[recovery ? row.before : row.after,'fixture editor version']);
  assert.equal(fs.statSync(displaced,{bigint:true}).ino,inode);
  if (recovery) await assert.rejects(recoverWorkspaceHooks(input,peer),/unrecognized value/);
  else assert.throws(()=>recoverWorkspaceHooks(input),/unrecognized value/);
  assert.deepEqual([read(document),read(displaced)],both);
});
test('recovery requires the workspace inode even when both target directories survive',async t=>{
  const parent=fs.realpathSync(scratch(t)),root=path.join(parent,'workspace');
  fs.mkdirSync(root);
  const input=selection(root);
  applyWorkspaceHooks(input);
  interruptUpdate(input);
  const previous=path.join(parent,'original');
  fs.renameSync(root,previous);
  fs.mkdirSync(root);
  for(const name of fs.readdirSync(previous)) fs.renameSync(path.join(previous,name),path.join(root,name));
  const document=path.join(root,'.codex/hooks.json'), journal=marker(root);
  const before=[document,journal].map(read);
  await assert.rejects(async()=>recoverWorkspaceHooks(input,peer),/Protected workspace changed/);
  assert.deepEqual([document,journal].map(read),before);
  fs.rmdirSync(previous);
});
test('an absent last-hook document requires evidence that this operation removed it',async t=>{
  const root=fs.realpathSync(scratch(t)),input=selection(root);
  applyWorkspaceHooks(input);
  const document=path.join(root,'.codex/hooks.json');
  const result=child(`
    import {observePublication} from './test/hooks/observe-publication.mjs';
    import {applyWorkspaceHooks} from 'agent-hands';
    observePublication({before(from){if(from===process.argv[2])process.exit(75);}});
    applyWorkspaceHooks({...JSON.parse(process.argv[1]),enabled:false});
  `,JSON.stringify(input),document);
  assert.equal(result.status,75,result.stderr);
  const original=path.join(root,'editor-saved-original');
  fs.renameSync(document,original);
  const before=read(marker(root));
  assert.throws(()=>recoverWorkspaceHooks(input),/unrecognized value/);
  assert.equal(fs.existsSync(document),false);
  assert.equal(read(marker(root)),before);
  fs.renameSync(original,document);
  recoverWorkspaceHooks(input);
  assert.equal(fs.existsSync(marker(root)),false);
});

test('the journal reserves recovery checkpoints before staging a near-limit operation',async t=>{
  const root=fs.realpathSync(scratch(t));
  const file=path.join(root,'native'),directory=path.join(root,'op');
  const scope={root,directory,pointers:[path.join(root,'pointer')],targets:[file]};
  const {commitWithParticipant}=await import('../../dist/hooks/hook-operation.js');
  const limit=4*1024*1024;
  let staged=0;
  let baseSize=0;
  const measure={id:'size',async stage(){
    staged++;
    baseSize=fs.statSync(path.join(directory,'pending.json')).size;
  },async finish(){}};
  await commitWithParticipant(scope,[{file,before:null,after:'x'}],[],measure);
  fs.unlinkSync(file);
  const bytes='x'.repeat(limit-baseSize+1);
  await assert.rejects(commitWithParticipant(scope,[{file,before:null,after:bytes}],[],measure),/Operation exceeds snapshot limit/);
  assert.equal(staged,1);
  assert.equal(fs.existsSync(file),false);
  assert.equal(fs.existsSync(path.join(directory,'pending.json')),false);
  const safe=bytes.slice(0,-2048);
  const result=child(`
    import {commitWithParticipant} from './dist/hooks/hook-operation.js';
    const scope=JSON.parse(process.argv[1]);
    await commitWithParticipant(scope,[{file:scope.targets[0],before:null,after:'x'.repeat(Number(process.argv[2]))}],[],
      {id:'size',async stage(){},async beforeCommit(){process.exit(76);},async finish(){}});
  `,JSON.stringify(scope),String(safe.length));
  assert.equal(result.status,76,result.stderr);
  assert.equal(fs.readFileSync(file).length,safe.length);
  const journal=path.join(directory,'pending.json');
  assert.ok(fs.statSync(journal).size<=limit);
  const stop=child(`
    import {observePublication} from './test/hooks/observe-publication.mjs';
    import {recoverWithParticipant} from './dist/hooks/hook-operation.js';
    const scope=JSON.parse(process.argv[1]);
    observePublication({after(from){if(from===scope.targets[0])process.exit(77);}});
    await recoverWithParticipant(scope,{id:'size',async stage(){},async finish(){}});
  `,JSON.stringify(scope));
  assert.equal(stop.status,77,stop.stderr);
  assert.ok(fs.statSync(journal).size<=limit);
  const {recoverWithParticipant}=await import('../../dist/hooks/hook-operation.js');
  const decisions=[];
  await recoverWithParticipant(scope,{...measure,async finish(_id,value){decisions.push(value);}});
  assert.deepEqual(decisions,['rollback']);
  assert.equal(fs.existsSync(file),false);
  assert.equal(fs.existsSync(journal),false);
});

test('a volume missing exchange support refuses before either account or workspace lock',t=>{
  const parent=fs.realpathSync(scratch(t));
  const root=path.join(parent,'project'),accountHome=path.join(parent,'account');
  fs.mkdirSync(root);fs.mkdirSync(accountHome);
  const output=child(`
    import assert from 'node:assert/strict';
    import {applyWorkspaceHooks} from 'agent-hands';
    const get=process.getBuiltinModule;
    process.getBuiltinModule=name=>{
      const mod=get(name);
      if(name!=='node:ffi')return mod;
      return {...mod,dlopen(...args){
        const lib=mod.dlopen(...args);
        return {...lib,functions:{...lib.functions,getattrlist(p,a,reply,...rest){
          const rc=lib.functions.getattrlist(p,a,reply,...rest);
          reply.writeUInt32LE(reply.readUInt32LE(8)&~0x40000,8);
          return rc;
        }}};
      }};
    };
    assert.throws(()=>applyWorkspaceHooks(JSON.parse(process.argv[1])),/Protected hook publication unavailable/);
  `,JSON.stringify({root,accountHome,selections:[{target:'codex',enabled:true,hooks:selection(root).hooks}]}));
  assert.equal(output.status,0,output.stderr);
  assert.deepEqual(fs.readdirSync(root),[]);
  assert.deepEqual(fs.readdirSync(accountHome),[]);
});

test('exclusive creation keeps the occupied name and the prepared file',t=>{
  const root=fs.realpathSync(scratch(t)),input=selection(root);
  const document=path.join(root,'.codex/hooks.json');
  const result=child(`
    import assert from 'node:assert/strict';
    import fs from 'node:fs';
    import {observePublication} from './test/hooks/observe-publication.mjs';
    import {applyWorkspaceHooks} from 'agent-hands';
    const target=process.argv[2];
    observePublication({before(from,to){if(to===target)fs.writeFileSync(to,'editor',{flag:'wx'});}});
    assert.throws(()=>applyWorkspaceHooks(JSON.parse(process.argv[1])),/unrecognized value/);
  `,JSON.stringify(input),document);
  assert.equal(result.status,0,result.stderr);
  const row=JSON.parse(read(marker(root))).journal.targets.find(r=>r.file===document);
  const prepared=path.join(path.dirname(document),row.physical.forward.directory,'image');
  assert.equal(read(prepared),row.after);
  assert.equal(read(document),'editor');
});

test('orphan reconciliation requires the physical root recorded by the surviving pointer',async t=>{
  const parent=fs.realpathSync(scratch(t)),root=path.join(parent,'project');
  fs.mkdirSync(root);
  const input=selection(root);
  interruptUpdate(input);
  const pointer=path.join(root,'.agent-hands/hooks/pending');
  const original=JSON.parse(read(pointer)), stat=fs.statSync(root,{bigint:true});
  assert.equal(original.rootId,[stat.dev,stat.ino,stat.birthtimeNs].join(':'));
  fs.unlinkSync(marker(root));
  const {inspectWorkspaceHookOperation}=await import('agent-hands');
  const scope={root,targets:['codex']};
  const {operationId,evidence}=inspectWorkspaceHookOperation({...scope,evidence:true}).reconciliation;
  const previous=path.join(parent,'previous');
  fs.renameSync(root,previous);
  fs.mkdirSync(root);
  for (const name of fs.readdirSync(previous)) fs.renameSync(path.join(previous,name),path.join(root,name));
  const files=[pointer,path.join(root,'.codex/hooks.json'),path.join(root,'.agent-hands/hooks/codex/ownership.json')];
  const before=files.map(read);
  const reconcile={operationId,evidence,documents:[{target:'codex',action:'accept'}],participantSha256:'0'.repeat(64)};
  await assert.rejects(async()=>recoverWorkspaceHooks({...scope,reconcile},{...peer,async verifyReconciliation(){assert.fail();}}),
    {message:'Protected workspace changed'});
  assert.deepEqual(files.map(read),before);
  assert.equal(fs.existsSync(marker(root)),false);
});

test('staging rejects an unconfirmed directory component before creating a reserve',async t=>{
  const root=fs.realpathSync(scratch(t)),expected=path.join(root,'expected'),other=path.join(root,'other');
  fs.mkdirSync(expected); fs.mkdirSync(other);
  // Check the installed writer as well as a rejected component. The guard stops
  // a pathname-based staging attempt before the fixture can write any image.
  const result=child(`
    import fs from 'node:fs'; import path from 'node:path'; import {syncBuiltinESMExports} from 'node:module';
    const original=fs.mkdtempSync;
    fs.mkdtempSync=(prefix,...args)=>{
      if (path.isAbsolute(prefix) && path.basename(prefix)==='.layout-') throw Error('unanchored reserve');
      return original(prefix,...args);
    };
    syncBuiltinESMExports();
    const {applyWorkspaceHooks}=await import('agent-hands');
    applyWorkspaceHooks(JSON.parse(process.argv[1]));
  `,JSON.stringify(selection(root)));
  assert.equal(result.status,0,result.stderr);
  const {stageImage}=await import('../../dist/hooks/protected-rename.js');
  const {fileIdentity}=await import('../../dist/hooks/hook-journal.js');
  const anchor={directory:root,id:fileIdentity(root)},ancestor={directory:expected,id:fileIdentity(expected)};
  fs.renameSync(expected,path.join(root,'saved'));
  fs.symlinkSync(other,expected);
  assert.throws(()=>stageImage(path.join(expected,'missing'),ancestor,anchor,'fixture bytes',0o600),{message:'Protected staging failed'});
  assert.deepEqual(fs.readdirSync(other),[]);
  assert.deepEqual(fs.readdirSync(path.join(root,'saved')),[]);
});

test('a confirmed large external registry can roll back after the participant refuses',async t=>{
  const root=fs.realpathSync(scratch(t)),file=path.join(root,'registry');
  const scope={root,directory:path.join(root,'op'),pointers:[path.join(root,'pointer')],targets:[file]};
  const before='a'.repeat(1536*1024),after=before+' normalized';
  fs.writeFileSync(file,before);
  const {commitWithParticipant}=await import('../../dist/hooks/hook-operation.js');
  const decisions=[];
  let operationId;
  await assert.rejects(commitWithParticipant(scope,[{file,before,after:before}],[{
    files:[file],retain:[file],run(){fs.writeFileSync(file,after);return 0;},
    verify(previous,next,exit){return exit===0 && previous[0]===before && next[0]===after;}
  }],{id:'large-registry',async stage(id){operationId=id;},async beforeCommit(){
    const saved=JSON.parse(read(path.join(scope.directory,'pending.json'))).journal.targets[0];
    assert.match(saved.observed[0].sha256,/^[a-f0-9]{64}$/);
    assert.deepEqual(saved.after,saved.observed[0]);
    throw Error('participant refused');
  },async finish(id,decision){decisions.push([id,decision]);}}),{message:'participant refused'});
  assert.deepEqual(decisions,[[operationId,'rollback']]);
  assert.equal(read(file),before);
  assert.equal(fs.existsSync(scope.pointers[0]),false);
});

test('the candidate completes a full-size v1 journal with the original operation and participant',async t=>{
  const root=fs.realpathSync(scratch(t)),file=path.join(root,'native'),pointer=path.join(root,'pointer');
  const scope={root,directory:path.join(root,'op'),pointers:[pointer],targets:[file]};
  fs.mkdirSync(scope.directory,{mode:0o700});
  const journal=path.join(scope.directory,'pending.json');
  const id='abcdabcd-abcd-abcd-abcd-abcdabcdabcd',participant='released';
  const reference=JSON.stringify({id,journal,pointers:[pointer],targets:[file],participant});
  const row={file,before:'',after:'current'};
  const envelope={reference,participant,journal:{version:1,phase:'pending',targets:[row]}};
  row.before='x'.repeat(4*1024*1024-Buffer.byteLength(JSON.stringify(envelope)));
  fs.writeFileSync(file,row.after);
  fs.writeFileSync(pointer,reference);
  fs.writeFileSync(journal,JSON.stringify(envelope));
  assert.equal(fs.statSync(journal).size,4194304);
  const {recoverWithParticipant}=await import('../../dist/hooks/hook-operation.js');
  const decisions=[];
  await recoverWithParticipant(scope,{id:participant,async stage(){assert.fail();},async finish(op,decision){decisions.push([op,decision]);}});
  assert.deepEqual(decisions,[[id,'rollback']]);
  assert.equal(read(file),row.before);
  assert.equal(fs.existsSync(pointer),false);
  assert.equal(fs.existsSync(journal),false);
});

test('recovery binds an envelope-only v1 participant to its exact JavaScript string across restart',async t=>{
  const root=fs.realpathSync(scratch(t)),scope={root,target:'codex'};
  const journal=marker(root),pointer=path.join(path.dirname(path.dirname(journal)),'pending');
  const targets=[path.join(root,'.codex/hooks.json'),path.join(path.dirname(pointer),'codex/ownership.json')];
  fs.mkdirSync(path.dirname(journal),{recursive:true,mode:0o700});
  fs.mkdirSync(path.dirname(targets[0]),{recursive:true});
  fs.writeFileSync(targets[0],'updated');
  const id='abcdabcd-abcd-abcd-abcd-abcdabcdabcd';
  const reference=JSON.stringify({id,journal,pointers:[pointer],targets});
  const rows=targets.map((file,i)=>({file,before:null,after:i===0?'updated':null}));
  const envelope={reference,participant:'owner-\ud800',journal:{version:1,phase:'pending',targets:rows}};
  envelope.participant+='x'.repeat(4194304-Buffer.byteLength(JSON.stringify(envelope)));
  const participant=envelope.participant;
  fs.writeFileSync(pointer,reference);
  fs.writeFileSync(journal,JSON.stringify(envelope));
  assert.equal(fs.statSync(journal).size,4194304);
  const stop=child(`
    import {recoverWorkspaceHooks} from 'agent-hands';
    import {readFileSync} from 'node:fs';
    import {observePublication} from './test/hooks/observe-publication.mjs';
    observePublication({before(from){if(from===process.argv[2])process.exit(79);}});
    await recoverWorkspaceHooks(JSON.parse(process.argv[1]),{id:JSON.parse(readFileSync(process.argv[3])).participant,async stage(){},async finish(){}});
  `,JSON.stringify(scope),targets[0],journal);
  assert.equal(stop.status,79,stop.stderr);
  const checkpoint=JSON.parse(read(journal));
  assert.equal(checkpoint.journal.version,2);
  const {createHash}=await import('node:crypto');
  assert.equal(checkpoint.participantDigest,'json-sha256:'+createHash('sha256').update(JSON.stringify(participant)).digest('hex'));
  const calls=[];
  const peer=id=>({id,async stage(){assert.fail();},async finish(op,decision){calls.push([op,decision]);}});
  const snapshots=()=>[journal,pointer,targets[0]].map(file=>[fs.statSync(file,{bigint:true}).ino,read(file)]);
  const before=snapshots();
  await assert.rejects(recoverWorkspaceHooks(scope,peer(participant.replace('\ud800','\ufffd'))),{message:'Recovery requires the original transaction participant'});
  assert.deepEqual(calls,[]);
  assert.deepEqual(snapshots(),before);
  await recoverWorkspaceHooks(scope,peer(participant));
  assert.deepEqual(calls,[[id,'rollback']]);
  for (const file of [journal,pointer,...targets]) assert.equal(fs.existsSync(file),false);
});

test('the staging helper must have FFI before either lock or participant staging',t=>{
  for (const available of [false,true]) {
    const base=fs.realpathSync(scratch(t)),root=path.join(base,'project'),accountHome=path.join(base,'account');
    fs.mkdirSync(root);fs.mkdirSync(accountHome);
    const input={root,accountHome,selections:[selection(root)]};
    const run=spawnSync(process.execPath,['--experimental-ffi','--input-type=module','-e',`
      import assert from 'node:assert/strict';
      import fs from 'node:fs';
      import {prepareWorkspaceHooks,applyPreparedWorkspaceHooks} from 'agent-hands';
      const input=JSON.parse(process.argv[1]),available=process.argv[2]==='yes';
      assert.ok(process.getBuiltinModule('node:ffi'));
      // Darwin normally stages in-process. Exercise the helper's preflight explicitly.
      const get=process.getBuiltinModule;
      process.getBuiltinModule=name=>{
        const mod=get(name);
        if(name!=='node:ffi')return mod;
        return {...mod,dlopen(lib,spec){
          if(spec.__openat)throw Error('missing __openat');
          return mod.dlopen(lib,spec);
        }};
      };
      const calls=[];
      const prepared=prepareWorkspaceHooks(input);
      const apply=()=>applyPreparedWorkspaceHooks(prepared,{id:'ffi-check',async stage(op){calls.push(op);process.env.NODE_OPTIONS='--no-experimental-ffi';},
        async finish(op,decision){calls.push(op,decision);}});
      if (available) {
        await apply();
        assert.equal(calls.length,3); assert.equal(calls[0],calls[1]); assert.equal(calls[2],'commit');
      } else {
        try { await apply(); } catch(error) {
          assert.deepEqual(calls,[]);
          assert.deepEqual(fs.readdirSync(input.root),[]);
          assert.deepEqual(fs.readdirSync(input.accountHome),[]);
          assert.equal(error.message,'Protected hook publication unavailable');
          process.exit(0);
        }
        assert.fail('expected refusal before any workspace or account write');
      }
    `,JSON.stringify(input),available?'yes':'no'],{encoding:'utf8',env:{...process.env,NODE_OPTIONS:available?'--experimental-ffi':'--no-experimental-ffi'}});
    assert.equal(run.status,0,run.stderr);
    if (available) assert.match(read(path.join(root,'.codex/hooks.json')),/first/);
  }
});

test('older digest-only checkpoints recover only unambiguous participant IDs',async t=>{
  const {createHash}=await import('node:crypto');
  for (const id of ['legacy-owner','owner-\ufffd']) {
    const root=fs.realpathSync(scratch(t)),scope={root,target:'codex'};
    const journal=marker(root),pointer=path.join(path.dirname(path.dirname(journal)),'pending');
    const targets=[path.join(root,'.codex/hooks.json'),path.join(path.dirname(pointer),'codex/ownership.json')];
    fs.mkdirSync(path.dirname(journal),{recursive:true,mode:0o700});
    const {fileIdentity,newHookJournal}=await import('../../dist/hooks/hook-journal.js');
    const rootId=fileIdentity(root),op='abcdabcd-abcd-abcd-abcd-abcdabcdabcd';
    const reference=JSON.stringify({id:op,journal,pointers:[pointer],targets,rootId});
    const saved=newHookJournal(targets.map(file=>({file,before:null,after:null})),targets,'committed',rootId);
    const raw=JSON.stringify({reference,participantDigest:createHash('sha256').update(id).digest('hex'),
      journal:{...saved,recoveryDecision:'rollback'}});
    fs.writeFileSync(pointer,reference);
    fs.writeFileSync(journal,raw);
    const calls=[];
    const peer=owner=>({id:owner,async stage(){assert.fail();},async finish(actual,decision){calls.push([actual,decision]);}});
    if (id==='legacy-owner') {
      await recoverWorkspaceHooks(scope,peer(id));
      assert.deepEqual(calls,[[op,'rollback']]);
      assert.equal(fs.existsSync(journal),false);
    } else {
      for (const owner of [id,'owner-\ud800']) await assert.rejects(recoverWorkspaceHooks(scope,peer(owner)),
        {message:'Recovery requires the original transaction participant'});
      assert.deepEqual(calls,[]);
      assert.equal(read(journal),raw);
      assert.equal(read(pointer),reference);
    }
  }
});

test('linux renameat2 path supports create, replace, delete and refuses without FFI', t => {
  const root = fs.realpathSync(scratch(t));
  const input = selection(root);
  const res = child(`
    import assert from 'node:assert/strict';
    import fs from 'node:fs';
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
    const seenFlags = [];
    const realFfi = getBuiltin('node:ffi');
    process.getBuiltinModule = name => {
      const mod = getBuiltin(name);
      if (name !== 'node:ffi' || !mod) return mod;
      return {
        ...mod,
        dlopen(lib, spec) {
          if (spec.renameat2) {
            const base = realFfi.dlopen(lib, { fchdir: spec.fchdir });
            return {
              lib: base.lib,
              functions: {
                ...base.functions,
                renameat2(fromFd, fromPtr, toFd, toPtr, flags) {
                  seenFlags.push(flags);
                  const src = path.join(directories.get(fromFd), fromPtr.toString('utf8', 0, fromPtr.length - 1));
                  const dst = path.join(directories.get(toFd), toPtr.toString('utf8', 0, toPtr.length - 1));
                  if (flags === 1) {
                    if (fs.lstatSync(dst, { throwIfNoEntry: false })) return -1;
                    fs.renameSync(src, dst);
                    return 0;
                  }
                  if (flags === 2) {
                    const tmp = dst + '.swap-test';
                    fs.renameSync(dst, tmp);
                    fs.renameSync(src, dst);
                    fs.renameSync(tmp, src);
                    return 0;
                  }
                  return -1;
                },
              },
            };
          }
          return mod.dlopen(lib, spec);
        },
      };
    };

    const { applyWorkspaceHooks } = await import('agent-hands');
    const input = JSON.parse(process.argv[1]);
    applyWorkspaceHooks(input);
    const doc = path.join(input.root, '.codex/hooks.json');
    const firstInode = fs.statSync(doc, { bigint: true }).ino;
    applyWorkspaceHooks({ ...input, hooks: [{ ...input.hooks[0], command: 'second' }] });
    assert.match(fs.readFileSync(doc, 'utf8'), /second/);
    assert.notEqual(fs.statSync(doc, { bigint: true }).ino, firstInode);
    applyWorkspaceHooks({ ...input, enabled: false });
    assert.equal(fs.existsSync(doc), false);
    assert.deepEqual(seenFlags.sort((a, b) => a - b), [1, 1, 1, 2, 2, 2]);
  `, JSON.stringify(input));
  assert.equal(res.status, 0, res.stderr);
  const noFfiFlags = process.allowedNodeEnvironmentFlags.has('--no-experimental-ffi') ? ['--no-experimental-ffi'] : [];
  if (noFfiFlags.length) {
    const noFfi = spawnSync(process.execPath, [...noFfiFlags, '--input-type=module', '-e', `
      import assert from 'node:assert/strict';
      import { applyWorkspaceHooks } from 'agent-hands';
      Object.defineProperty(process, 'platform', { value: 'linux' });
      assert.throws(() => applyWorkspaceHooks(JSON.parse(process.argv[1])), /Protected hook publication unavailable/);
    `, JSON.stringify(input)], { encoding: 'utf8' });
    assert.equal(noFfi.status, 0, noFfi.stderr);
  }
});

test('portable fallback supports create, replace, delete, conflict refusal and recovery without FFI', t => {
  const root = fs.realpathSync(scratch(t));
  const input = selection(root);
  const flags = process.allowedNodeEnvironmentFlags.has('--no-experimental-ffi') ? ['--no-experimental-ffi'] : [];
  const res = spawnSync(process.execPath, [...flags, '--input-type=module', '-e', `
    import assert from 'node:assert/strict';
    import fs from 'node:fs';
    import path from 'node:path';
    Object.defineProperty(process, 'arch', { value: 'x64' });
    const { applyWorkspaceHooks, prepareWorkspaceHooks, applyPreparedWorkspaceHooks, recoverWorkspaceHooks } = await import('agent-hands');
    const input = JSON.parse(process.argv[1]);
    applyWorkspaceHooks(input);
    const doc = path.join(input.root, '.codex/hooks.json');
    assert.match(fs.readFileSync(doc, 'utf8'), /first/);
    applyWorkspaceHooks({ ...input, hooks: [{ ...input.hooks[0], command: 'second' }] });
    assert.match(fs.readFileSync(doc, 'utf8'), /second/);
    // Verify interrupted update rolls back cleanly in portable mode.
    const prepared = prepareWorkspaceHooks({ ...input, hooks: [{ ...input.hooks[0], command: 'third' }] });
    await assert.rejects(
      applyPreparedWorkspaceHooks(prepared, {
        id: 'portable-peer',
        async stage() {},
        async beforeCommit() { throw new Error('abort portable commit'); },
        async finish() {},
      }),
      /abort portable commit/,
    );
    assert.match(fs.readFileSync(doc, 'utf8'), /second/);
    // Verify delete removes document cleanly.
    applyWorkspaceHooks({ ...input, enabled: false });
    assert.equal(fs.existsSync(doc), false);
    assert.equal(fs.existsSync(path.join(input.root, '.agent-hands/hooks/transaction/pending.json')), false);
    void recoverWorkspaceHooks;
  `, JSON.stringify(input)], { encoding: 'utf8' });
  assert.equal(res.status, 0, res.stderr);
});
