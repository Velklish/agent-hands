import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { fixture, seed } from './fixture.mjs';

test('public Git probes report Node child-process permission denial as a launch failure', t => {
  const root = fixture(t);
  const workspace = path.join(root, 'workspace');
  const checkout = seed(path.join(workspace, 'repos/team/project'));
  const deniedFile = path.join(root, 'denied');
  writeFileSync(deniedFile, 'fixture');
  const cwd = fileURLToPath(new URL('../../', import.meta.url));

  const result = spawnSync(process.execPath, [
    '--permission', `--allow-fs-read=${cwd}`, `--allow-fs-read=${workspace}`,
    '--input-type=module', '--eval', `
      import assert from 'node:assert/strict';
      import childProcess from 'node:child_process';
      import { readFileSync } from 'node:fs';
      import { syncBuiltinESMExports } from 'node:module';
      import { createNavigation, freshenRepo, localStatus, readDefaultBranch } from 'agent-hands';

      const [root, checkout, deniedFile] = process.argv.slice(1);
      const nav = createNavigation({ root, routeHost: () => ({ zone: 'repos', gitlab: true }) });
      assert.equal(process.permission.has('child'), false);

      const isProbeError = (error, command) => error.problem?.code === 'git-launch' && error.problem.command === command;
      assert.throws(() => nav.verifyCheckoutRoot(checkout), error => isProbeError(error, 'rev-parse'));
      assert.throws(() => nav.verifyOrigin(checkout, 'https://code.test/team/project.git', { allowMissing: true }),
        error => error.reason === 'unreadable' && isProbeError(error, 'config'));
      const fresh = freshenRepo(checkout);
      assert.deepEqual(fresh.warnings.map(({ code, command }) => [code, command]), [['git-launch', 'rev-parse']]);
      assert.equal(readDefaultBranch(checkout), null);
      assert.equal((await localStatus(checkout)).issue.code, 'git-launch');
      assert.equal((await nav.scan())[0].issue.code, 'git-launch');

      assert.throws(() => freshenRepo(checkout + '\\0'), { code: 'ERR_INVALID_ARG_VALUE' });
      await assert.rejects(localStatus(checkout + '\\0'), { code: 'ERR_INVALID_ARG_VALUE' });

      let fsError;
      assert.throws(() => readFileSync(deniedFile), error => {
        fsError = error;
        return error.code === 'ERR_ACCESS_DENIED' && error.permission === 'FileSystemRead';
      });
      childProcess.spawnSync = childProcess.execFile = () => { throw fsError; };
      syncBuiltinESMExports();
      assert.throws(() => freshenRepo(checkout), error => error === fsError);
      await assert.rejects(localStatus(checkout), error => error === fsError);
    `, workspace, checkout, deniedFile,
  ], { cwd, encoding: 'utf8', env: { ...process.env, NODE_OPTIONS: '' }, timeout: 10_000, killSignal: 'SIGKILL' });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
});
