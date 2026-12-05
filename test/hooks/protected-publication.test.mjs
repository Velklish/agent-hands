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
