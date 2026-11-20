import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { applyWorkspaceHooks, applyPreparedWorkspaceHooks, prepareWorkspaceHooks, recoverWorkspaceHooks, inspectWorkspaceHookOperation } from 'agent-hands';

const file = fileURLToPath(import.meta.url);
function participant(root,crash) {
  const manifest = path.join(root,'manifest'), alias = path.join(root,'alias'), journal = path.join(root,'peer.json');
  return {id:'fixture-layout',async stage(id) {
    fs.writeFileSync(journal,JSON.stringify({id,manifest:fs.readFileSync(manifest,'utf8'),link:fs.readlinkSync(alias)}),{flag:'wx'});
    fs.writeFileSync(manifest,'second'); fs.unlinkSync(alias); fs.symlinkSync('second',alias);
    if (crash === 'stage') process.exit(71);
  },async finish(id,decision) {
    if (!fs.existsSync(journal)) return;
    const before = JSON.parse(fs.readFileSync(journal,'utf8'));
    assert.equal(id,before.id);
    if (crash === 'finish') process.exit(72);
    if (decision === 'rollback') {
      fs.writeFileSync(manifest,before.manifest); fs.unlinkSync(alias); fs.symlinkSync(before.link,alias);
    }
    fs.unlinkSync(journal);
  }};
}
if (process.argv[2] === 'late-child') {
  const [, , ,root] = process.argv;
  await applyPreparedWorkspaceHooks(prepareWorkspaceHooks(lateInput(root)),lateParticipant(root,'kill'));
} else if (process.argv[2] === 'child') {
  const [, , ,root,phase] = process.argv;
  const scope = {root,target:'claude'}, peer = participant(root,phase);
  if (phase === 'recover') await recoverWorkspaceHooks(scope,peer);
  else await applyPreparedWorkspaceHooks(prepareWorkspaceHooks({...scope,enabled:true,hooks:[{owner:'fixture',command:'sample',event:'SessionStart'}]}),peer);
} else for (const phase of ['stage','finish']) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'peer-restart-')));
  try {
    for (const name of ['first','second']) fs.mkdirSync(path.join(root,name));
    fs.writeFileSync(path.join(root,'manifest'),'first'); fs.symlinkSync('first',path.join(root,'alias'));
    const run = phase => spawnSync(process.execPath,[file,'child',root,phase],{encoding:'utf8'});
    assert.equal(run(phase).status,phase === 'stage' ? 71 : 72);
    assert.deepEqual(inspectWorkspaceHookOperation({root}),{pending:true,registration:false,targets:['claude']});
    assert.throws(() => recoverWorkspaceHooks({root,target:'claude'}),/original transaction participant/);
    const retry = run('recover'); assert.equal(retry.status,0,retry.stderr);
    const expected = phase === 'stage' ? 'first' : 'second';
    assert.equal(fs.readFileSync(path.join(root,'manifest'),'utf8'),expected);
    assert.equal(fs.readlinkSync(path.join(root,'alias')),expected);
    assert.equal(fs.existsSync(path.join(root,'.claude/settings.json')),phase === 'finish');
    assert.equal(fs.existsSync(path.join(root,'peer.json')),false);
    assert.deepEqual(inspectWorkspaceHookOperation({root}),{pending:false,registration:false});
  } finally { fs.rmSync(root,{recursive:true,force:true}); }
}


function lateInput(root, command = 'updated') {
  return {root,selections:['claude','cursor'].map(target => ({
    target,enabled:true,hooks:[{owner:'fixture',event:'SessionStart',command}],
    ...(target === 'claude' ? {preferences:{disabledSkills:[command]}} : {}),
  }))};
}

function images(root) {
  return [
    '.claude/settings.json','.cursor/hooks.json',
    '.agent-hands/hooks/claude/ownership.json','.agent-hands/hooks/cursor/ownership.json',
    '.agent-hands/hooks/claude/preferences.json',
  ].map(file => fs.readFileSync(path.join(root,file)));
}
function lateParticipant(root, phase, decisions = []) {
  const peer = participant(root);
  const manifest = path.join(root,'manifest');
  return {...peer,async beforeCommit() {
    for (const bytes of images(root)) assert.match(bytes.toString(),/updated/);
    fs.writeFileSync(manifest,'late');
    if (phase === 'reject') throw new Error('Late fixture failure');
    if (phase === 'kill') process.kill(process.pid,'SIGKILL');
  },async finish(id,decision) {
    assert.equal(fs.readFileSync(manifest,'utf8'),'late');
    decisions.push(decision);
    await peer.finish(id,decision);
  }};
}

if (!process.argv[2]) for (const phase of ['reject','kill']) {
  if (phase === 'kill' && process.platform === 'win32') continue;
  test(`late participant ${phase} restores exact files and can retry`,async t => {
    const root=fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'peer-late-')));
    t.after(()=>fs.rmSync(root,{recursive:true,force:true}));
    for (const name of ['first','second']) fs.mkdirSync(path.join(root,name));
    const manifest=path.join(root,'manifest'), alias=path.join(root,'alias'), journal=path.join(root,'peer.json');
    fs.writeFileSync(manifest,'first');
    fs.symlinkSync('first',alias);
    applyWorkspaceHooks(lateInput(root,'original'));
    const before=images(root), decisions=[];
    if (phase === 'reject') {
      await assert.rejects(applyPreparedWorkspaceHooks(prepareWorkspaceHooks(lateInput(root)),lateParticipant(root,phase,decisions)),/Late fixture failure/);
    } else {
      const child=spawnSync(process.execPath,[file,'late-child',root],{encoding:'utf8',timeout:10_000,killSignal:'SIGKILL'});
      assert.equal(child.error,undefined);
      assert.equal(child.signal,'SIGKILL',child.stderr);
      const interrupted=images(root);
      for (const bytes of interrupted) assert.match(bytes.toString(),/updated/);
      assert.equal(fs.readFileSync(manifest,'utf8'),'late');
      assert.equal(fs.readlinkSync(alias),'second');
      assert.deepEqual(inspectWorkspaceHookOperation({root}),{pending:true,registration:false,targets:['claude','cursor']});
      const scope={root,targets:['claude','cursor']}, peer=lateParticipant(root,'recover',decisions);
      await assert.rejects(recoverWorkspaceHooks(scope,{...peer,id:'unrelated'}),/original transaction participant/);
      assert.deepEqual(images(root),interrupted);
      assert.ok(fs.existsSync(journal));
      await recoverWorkspaceHooks(scope,peer);
    }
    assert.deepEqual(decisions,['rollback']);
    assert.deepEqual(images(root),before);
    assert.equal(fs.readFileSync(manifest,'utf8'),'first');
    assert.equal(fs.readlinkSync(alias),'first');
    assert.equal(fs.existsSync(journal),false);
    assert.equal(inspectWorkspaceHookOperation({root}).pending,false);

    await applyPreparedWorkspaceHooks(prepareWorkspaceHooks(lateInput(root)),lateParticipant(root,'retry',decisions));
    assert.deepEqual(decisions,['rollback','commit']);
    for (const bytes of images(root)) assert.match(bytes.toString(),/updated/);
    assert.equal(fs.readFileSync(manifest,'utf8'),'late');
    assert.equal(fs.readlinkSync(alias),'second');
    assert.equal(fs.existsSync(journal),false);
    assert.equal(inspectWorkspaceHookOperation({root}).pending,false);
  });
}
