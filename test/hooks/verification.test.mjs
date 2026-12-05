import assert from 'node:assert/strict';
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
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
    const {observePublication} = await import('./test/hooks/observe-publication.mjs');
    observePublication({after(from,to) { if (phase === 'document' && to === document) process.exit(71); }});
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
  const savedDocument = document+'.original';
  fs.renameSync(document,savedDocument);
  fs.copyFileSync(savedDocument,document);
  const replacement = fs.statSync(document).ino;
  await assert.rejects(recoverWorkspaceHooks(scope,original),/unrecognized value|Protected target changed/);
  assert.equal(fs.statSync(document).ino,replacement);
  assert.equal(read(receipt),after[1]);
  fs.renameSync(savedDocument,document);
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

test('participant staging refusal preserves a concurrent planned value before native publication',async t => {
  const {input,document,receipt} = codex(t);
  const old = read(document), state = read(receipt), decisions = [];
  const updated = {...input,hooks:[{...first,command:'updated'},second]};
  const plan = prepareWorkspaceHooks(updated);
  await assert.rejects(applyPreparedWorkspaceHooks(plan,{...peer,async stage() {
    fs.writeFileSync(document,old.replace(first.command,'updated'));
  },async finish(_id,decision){decisions.push(decision);}}),stale);
  assert.equal(read(document),old.replace(first.command,'updated'));
  assert.equal(read(receipt),state);
  assert.deepEqual(decisions,['rollback']);
  assert.equal(inspectWorkspaceHookOperation(input).pending,false);
});

test('a no-op beforeCommit checks the physical receipt and rolls back only the participant',async t => {
  const {input,receipt} = codex(t), decisions = [];
  const plan = prepareWorkspaceHooks(input);
  let replacement;
  await assert.rejects(applyPreparedWorkspaceHooks(plan,{...peer,async beforeCommit() {
    fs.copyFileSync(receipt,receipt+'.new');
    fs.renameSync(receipt+'.new',receipt);
    replacement = fs.statSync(receipt).ino;
  },async finish(_id,decision){decisions.push(decision);}}),stale);
  assert.deepEqual(decisions,['rollback']);
  assert.equal(fs.statSync(receipt).ino,replacement);
  assert.equal(inspectWorkspaceHookOperation(input).pending,false);
});

test('legacy Codex accepts equivalent decimal and exponent spellings without rounding',t => {
  const {scope,document,receipt} = codex(t);
  const input = {...scope,enabled:true,hooks:[{...first,timeout:1},second]};
  applyWorkspaceHooks(input);
  const original = read(document), before = read(receipt);
  for (const number of ['1.0','1e0','10e-1','100.000e-2']) {
    const encoded = original.replace(/"timeout":\s*1/,'"timeout":'+number);
    fs.writeFileSync(document,encoded);
    const result = verifyWorkspaceHookOwnership({...scope,wanted:input});
    assert.equal(result.status,'equivalent',number);
    assert.equal(result.encoding,'legacy');
    assert.equal(prepareWorkspaceHooks(input).changed,false);
    assert.equal(read(document),encoded);
    assert.equal(read(receipt),before);
  }
});

test('a filesystem read failure in state discovery has code unreadable-state',t => {
  const scope = {root:path.join(scratch(t),'missing'),target:'codex'};
  assert.deepEqual(verifyWorkspaceHookOwnership(scope),{status:'conflict',code:'unreadable-state'});
  const fixture = codex(t);
  const dir = path.join(fixture.scope.root,'.agents');
  const original = fs.lstatSync;
  const mock = t.mock.method(fs,'lstatSync',(file,...args) => {
    if (file === dir) throw Object.assign(new Error('fixture read denied'),{code:'EACCES'});
    return original(file,...args);
  });
  syncBuiltinESMExports();
  try { assert.deepEqual(fixture.verify(),{status:'conflict',code:'unreadable-state'}); }
  finally { mock.mock.restore(); syncBuiltinESMExports(); }
});

test('v2 recovery resumes after publishing a restored receipt and before restoring the document',async t => {
  const {scope,input,document,receipt} = codex(t), before = [document,receipt].map(read);
  const updated = {...input,hooks:[{...first,command:'updated'}]};
  const checkpoint = path.join(scope.root,'participant-id');
  const launch = (program,...args) => spawnSync(process.execPath,['--input-type=module','-e',program,...args],{encoding:'utf8'});
  const crash = launch(`
    import fs from 'node:fs';
    import {prepareWorkspaceHooks,applyPreparedWorkspaceHooks} from 'agent-hands';
    await applyPreparedWorkspaceHooks(prepareWorkspaceHooks(JSON.parse(process.argv[1])),{
      id:'verify',async stage(id){fs.writeFileSync(process.argv[2],id);},async beforeCommit(){process.exit(72);},async finish(){}
    });`,JSON.stringify(updated),checkpoint);
  assert.equal(crash.status,72,crash.stderr);
  const rollback = launch(`
    import fs from 'node:fs';
    import {syncBuiltinESMExports} from 'node:module';
    import {recoverWorkspaceHooks} from 'agent-hands';
    const {observePublication} = await import('./test/hooks/observe-publication.mjs');
    observePublication({after(from,to) { if(to === process.argv[2]) process.exit(74); }});
    await recoverWorkspaceHooks(JSON.parse(process.argv[1]),{id:'verify',async stage(){},async finish(){}});
  `,JSON.stringify(scope),receipt);
  assert.equal(rollback.status,74,rollback.stderr);
  assert.equal(read(receipt),before[1]);
  assert.notEqual(read(document),before[0]);
  fs.renameSync(receipt,receipt+'.restored');
  fs.copyFileSync(receipt+'.restored',receipt);
  const stillPending = read(document);
  await assert.rejects(recoverWorkspaceHooks(scope,peer),/unrecognized value/);
  assert.equal(read(document),stillPending);
  fs.renameSync(receipt+'.restored',receipt);
  const decisions = [];
  await recoverWorkspaceHooks(scope,{...peer,async finish(id,decision){
    assert.equal(id,read(checkpoint)); decisions.push(decision);
  }});
  assert.deepEqual(decisions,['rollback']);
  assert.deepEqual([document,receipt].map(read),before);
  assert.equal(inspectWorkspaceHookOperation(scope).pending,false);
});
