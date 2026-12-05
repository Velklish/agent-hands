import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const pendingRefusal = 'Pending operation unexpectedly returned successfully';
const detects = (result, expected) => result.status === 1 && result.stderr.includes(expected);

const root = fs.mkdtempSync(path.join(os.tmpdir(),'planner-mutations-'));
try {
  fs.cpSync('dist',path.join(root,'dist'),{recursive:true});
  fs.mkdirSync(path.join(root,'test','hooks'),{recursive:true});
  fs.copyFileSync('test/hooks/planner.test.mjs',path.join(root,'test','hooks','planner.test.mjs'));
  fs.copyFileSync('package.json',path.join(root,'package.json'));
  const file = path.join(root,'dist/hooks/hook-plan.js');
  const baseline = fs.readFileSync(file,'utf8');
  const run = () => spawnSync(process.execPath,['test/hooks/planner.test.mjs'],{cwd:root,encoding:'utf8'});
  assert.equal(run().status,0);
  for (const [from,to,expected] of [
    ['matches.length !== 1','matches.length < 1','duplicate physical callback is ambiguous'],
    ['s.list.splice(s.location.callbackIndex, 1)','s.list.splice(s.location.callbackIndex, 2)','flat removal preserves user fields and siblings'],
  ]) {
    assert.equal(baseline.split(from).length,2);
    fs.writeFileSync(file,baseline.replace(from,to));
    const result = run();
    assert.equal(result.status,1); assert.ok(result.stderr.includes(expected),result.stderr);
    console.log('Killed:',expected);
  }
  fs.writeFileSync(file,baseline);
  const registration = 'test/adapters/claude/registration.test.mjs';
  fs.mkdirSync(path.join(root,path.dirname(registration)),{recursive:true});
  fs.copyFileSync(registration,path.join(root,registration));
  fs.copyFileSync('test/fixtures.mjs',path.join(root,'test/fixtures.mjs'));
  for (const dependency of ['yaml','smol-toml']) {
    const directory = path.join('node_modules',dependency);
    fs.cpSync(directory,path.join(root,directory),{recursive:true});
  }
  const operation = 'test/hooks/hook-operation.test.mjs';
  fs.copyFileSync(operation,path.join(root,operation));
  fs.copyFileSync('test/hooks/observe-publication.mjs',path.join(root,'test/hooks/observe-publication.mjs'));
  const native = 'dist/layout/adapters/claude/registration.js';
  for (const [module,suite,from,to,reason,expected] of [
    [native,registration,'exit !== 0 || !project','!project','native failure','native failure cannot confirm'],
    [native,registration,"if (!registrationPostcondition(request, before.settings ?? '{}')(after.settings))",'if (false)','unverified settings','neighbor mutation cannot confirm'],
    [native,registration,"if (!record(entry) || entry.installLocation !== request.directory || !isDeepStrictEqual(entry.source, { source: 'directory', path: request.directory }))",'if (false)','missing marketplace','installation alone is not a marketplace'],
    [native,registration,'const rows = installed[subject];','if (after.installations === null) return true; const rows = installed[subject];','missing installation','marketplace alone is not an installation'],
    ['dist/hooks/hook-operation.js',operation,'    assertHookOperationIdle(scope);','    /* omitted */','re-entry into pending transaction',pendingRefusal],
  ]) {
    const target = path.join(root,module), original = fs.readFileSync(target,'utf8');
    const invoke = () => spawnSync(process.execPath,[suite],{cwd:root,encoding:'utf8'});
    assert.equal(original.split(from).length,2); assert.equal(invoke().status,0);
    if (expected === pendingRefusal) {
      const unrelated = 'unrelated fixture failure inside commitHookOperation';
      fs.writeFileSync(target,original.replace(from,
        `    if (snapshot(path.join(scope.directory,'pending.json')) !== null) process.getBuiltinModule('node:assert/strict').fail(${JSON.stringify(unrelated)});\n${from}`));
      const control = invoke();
      assert.equal(control.status,1,control.stderr);
      assert.ok(control.stderr.includes(`AssertionError [ERR_ASSERTION]: ${unrelated}`),control.stderr);
      assert.equal(detects(control,pendingRefusal),false,control.stderr);
    }
    fs.writeFileSync(target,original.replace(from,to));
    const result = invoke(); assert.ok(detects(result,expected),`${reason}: ${result.stderr}`);
    fs.writeFileSync(target,original); console.log('Killed:',reason);
  }
} finally { fs.rmSync(root,{recursive:true,force:true}); }
