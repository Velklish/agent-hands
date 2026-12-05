import assert from 'node:assert/strict';
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import test from 'node:test';
import { applyWorkspaceHooks, applyPreparedWorkspaceHooks, prepareWorkspaceHooks, inspectWorkspaceHookOperation, recoverWorkspaceHooks, verifyWorkspaceHookOwnership, WorkspaceHookVerificationError } from 'agent-hands';
import { scratch } from '../fixtures.mjs';

const first = {owner:'first',event:'Stop',command:'first command'};
const second = {owner:'second',event:'Stop',command:'second command'};
const wanted = {enabled:true,hooks:[first,second]};
const peer = {id:'verify',async stage(){},async finish(){}};
const stale = e => e instanceof WorkspaceHookVerificationError && e.code === 'stale-snapshot';
const read = file => fs.readFileSync(file,'utf8');
const escapeKey = raw => raw.replace('"hooks"','"\\u0068ooks"');
for (const target of ['claude','codex','cursor']) test(target+' verifies the exact wanted and released owners',async t => {
  const scope = {root:scratch(t),target};
  assert.deepEqual(verifyWorkspaceHookOwnership(scope),{status:'missing-receipt'});
  applyWorkspaceHooks({...scope,...wanted});
  const verify = hooks => verifyWorkspaceHookOwnership({...scope,wanted:{enabled:true,hooks}});
  assert.equal(verifyWorkspaceHookOwnership(scope).status,'verified');
  assert.equal(verify(wanted.hooks).status,'equivalent');
  assert.equal(verify([second,first]).status,'mismatch');
  assert.equal(verify([first]).status,'mismatch');
  const before = verify(wanted.hooks);
  applyWorkspaceHooks({...scope,enabled:true,mode:'ownership',hooks:[],release:['first']});
  assert.throws(before.assertCurrent,stale);
  const released = verify(wanted.hooks);
  assert.equal(released.status,'released');
  assert.equal(released.encoding,'canonical');
  assert.deepEqual(released.owners,['second']);
  assert.deepEqual(released.released,['first']);
  assert.equal(verify([second]).status,'equivalent');
  assert.equal(verify([]).status,'mismatch');
  assert.equal(applyWorkspaceHooks({...scope,...wanted}).changed,false);
  released.assertCurrent();
});

function codex(t) {
  const root = fs.realpathSync(scratch(t));
  const scope = {root,target:'codex',stateLocation:'agents'};
  const input = {...scope,...wanted};
  applyWorkspaceHooks(input);
  const document = path.join(root,'.codex/hooks.json');
  const receipt = path.join(root,'.agents/agent-hands/hooks/codex/ownership.json');
  const verify = () => verifyWorkspaceHookOwnership({...scope,wanted});
  return {scope,input,document,receipt,verify};
}
test('legacy Codex preserves group and callback order, receipt bytes and released ownership',async t => {
  const {scope,input,document,receipt,verify} = codex(t);
  applyWorkspaceHooks({...scope,enabled:true,mode:'ownership',release:['first'],hooks:[]});
  const native = JSON.parse(read(document));
  native.hooks.Stop.reverse();
  native.hooks.Stop[0].hooks.unshift({type:'command',command:'second command (neighbor)'});
  fs.writeFileSync(document,escapeKey(JSON.stringify(native,null,2)));
  const before = [document,receipt].map(read);
  const result = verify();
  assert.equal(result.status,'released');
  assert.equal(result.encoding,'legacy');
  assert.deepEqual(result.owners,['second']);
  assert.deepEqual(result.released,['first']);
  const plan = prepareWorkspaceHooks(input);
  assert.equal(plan.changed,false);
  assert.equal((await applyPreparedWorkspaceHooks(plan,peer)).changed,false);
  assert.deepEqual([document,receipt].map(read),before);
  result.assertCurrent();
  const changed = {...wanted,hooks:[{...second,command:'replacement'}]};
  assert.equal(verifyWorkspaceHookOwnership({...scope,wanted:changed}).status,'mismatch');
  assert.throws(()=>prepareWorkspaceHooks({...scope,...changed}),e => e instanceof WorkspaceHookVerificationError && e.code === 'unsupported-encoding');
  assert.deepEqual([document,receipt].map(read),before);
});
test('Codex rejects ambiguous and unprovable evidence',t => {
  const {document,receipt,verify} = codex(t);
  const native = read(document), state = read(receipt);
  const doubled = JSON.parse(native);
  doubled.hooks.Stop.push(doubled.hooks.Stop[0]);
  for (const [file,text,code] of [
    [document,native.replace('first command','a different command'),'missing-callback'],
    [document,JSON.stringify(doubled),'ambiguous-callback'],
    [document,'{"hooks":{},'+escapeKey(native).slice(1),'unsupported-encoding'],
    [document,'{"number":9007199254740993,'+native.slice(1),'unsupported-encoding'],
    [document,'{"number":0.10000000000000001,'+native.slice(1),'unsupported-encoding'],
    [document,'{','invalid-document'],
    [receipt,'{','invalid-receipt'],
    [receipt,'{"released":["other"],'+state.slice(1),'invalid-receipt'],
  ]) {
    fs.writeFileSync(file,text);
    assert.deepEqual(verify(),{status:'conflict',code});
    assert.equal(read(file),text);
    fs.writeFileSync(file,file === receipt ? state : native);
  }
  fs.unlinkSync(receipt);
  assert.deepEqual(verify(),{status:'missing-receipt'});
});
for (const part of ['document','receipt']) test('no-op apply rejects replaced '+part+' under the lock before staging',async t => {
  const fixture = codex(t);
  const result = fixture.verify();
  const plan = prepareWorkspaceHooks(fixture.input);
  const file = fixture[part];
  fs.copyFileSync(file,file+'.new');
  fs.renameSync(file+'.new',file);
  assert.throws(result.assertCurrent,stale);
  await assert.rejects(applyPreparedWorkspaceHooks(plan,{...peer,async stage(){assert.fail('staged a stale plan');}}),stale);
});
test('conflicts distinguish a pending operation, unsafe paths, unreadable bytes and a foreign collision',async t => {
  const {scope,input,document,receipt,verify} = codex(t);
  assert.deepEqual(verifyWorkspaceHookOwnership({...scope,target:'opencode'}),{status:'conflict',code:'unsupported-target'});
  const old = verify();
  await applyPreparedWorkspaceHooks(prepareWorkspaceHooks(input),{...peer,async stage() {
    assert.deepEqual(verify(),{status:'conflict',code:'pending-operation'});
    assert.throws(old.assertCurrent,stale);
  }});
  const native = JSON.parse(read(document));
  native.hooks.Stop.push({hooks:[{type:'command',command:'neighbor'}]});
  fs.writeFileSync(document,JSON.stringify(native));
  const hooks = [...wanted.hooks,{owner:'new',event:'Stop',command:'neighbor'}];
  assert.deepEqual(verifyWorkspaceHookOwnership({...scope,wanted:{enabled:true,hooks}}),{status:'conflict',code:'callback-collision'});
  fs.renameSync(receipt,receipt+'.saved');
  fs.symlinkSync(receipt+'.saved',receipt);
  assert.deepEqual(verify(),{status:'conflict',code:'unsafe-state-location'});
  fs.unlinkSync(receipt);
  fs.writeFileSync(receipt,Buffer.of(0xff));
  assert.deepEqual(verify(),{status:'conflict',code:'unreadable-state'});
});
for (const phase of ['document','beforeCommit','committed']) test('Codex recovery reopens the '+phase+' checkpoint',async t => {
  const {scope,input,document,receipt,verify} = codex(t);
  const before = [document,receipt].map(read);
  const updated = {...input,hooks:[{...first,command:'updated'}]};
  const checkpoint = path.join(scope.root,'participant-id');
  const child = spawnSync(process.execPath,['--input-type=module','-e',`
    import fs from 'node:fs';
    import {syncBuiltinESMExports} from 'node:module';
    import {prepareWorkspaceHooks,applyPreparedWorkspaceHooks} from 'agent-hands';
    const [input,phase,document,checkpoint] = process.argv.slice(1);
    const rename = fs.renameSync;
    fs.renameSync = (from,to) => {
      rename(from,to);
      if (phase === 'document' && to === document) process.exit(71);
    };
    syncBuiltinESMExports();
    await applyPreparedWorkspaceHooks(prepareWorkspaceHooks(JSON.parse(input)),{
      id:'verify', async stage(id){ fs.writeFileSync(checkpoint,id); },
      async beforeCommit(){ if (phase === 'beforeCommit') process.exit(72); },
      async finish(){ process.exit(73); }
    });`,JSON.stringify(updated),phase,document,checkpoint],{encoding:'utf8'});
  assert.equal(child.status,{document:71,beforeCommit:72,committed:73}[phase],child.stderr);
  assert.deepEqual(inspectWorkspaceHookOperation(scope),{pending:true,registration:false,targets:['codex']});
  assert.deepEqual(verify(),{status:'conflict',code:'pending-operation'});
  const after = [document,receipt].map(read);
  assert.notEqual(after[0],before[0]);
  assert.equal(after[1] === before[1],phase === 'document');
  const decisions = [];
  const original = {...peer,async finish(id,decision){ assert.equal(id,read(checkpoint)); decisions.push(decision); }};
  await assert.rejects(recoverWorkspaceHooks(scope,{...original,id:'another'}),/original transaction participant/);
  fs.writeFileSync(document,'concurrent edit');
  await assert.rejects(recoverWorkspaceHooks(scope,original),/unrecognized value|Protected target changed/);
  assert.equal(read(document),'concurrent edit');
  assert.equal(read(receipt),after[1]);
  assert.deepEqual(decisions,[]);
  fs.writeFileSync(document,after[0]);
  await recoverWorkspaceHooks(scope,original);
  assert.deepEqual(decisions,[phase === 'committed' ? 'commit' : 'rollback']);
  assert.deepEqual([document,receipt].map(read),phase === 'committed' ? after : before);
  assert.equal(inspectWorkspaceHookOperation(scope).pending,false);
});
