import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { enterEntrypoint, entrypointArgv, parseRuntimeTarget, supportsNode } from 'agent-hands';
const packageEntry = import.meta.resolve('agent-hands');
const target = { node: process.execPath, entrypoint: process.execPath };
test('validates own data fields and preserves argument boundaries', async () => {
    assert.deepEqual(entrypointArgv(target, ['', 'two words']), [target.entrypoint, '', 'two words']);
    for (const bad of [null, {}, { ...target, extra: true }, { ...target, entrypoint: 'relative' }, Object.create(target), { ...target, get node() { throw Error('getter invoked'); } }])
        assert.throws(() => parseRuntimeTarget(bad), TypeError);
    assert.throws(() => entrypointArgv(target, ['\0']), TypeError);
    assert.equal(await enterEntrypoint(target, []), true);
    assert.equal(supportsNode('20.0.1', 21), false);
    assert.equal(supportsNode('21.0.0', 21), true);
});
test('win32 path grammar requires a drive root or a server and share in both fields', () => {
    const probe = `import assert from 'node:assert/strict';
    import {parseRuntimeTarget} from ${JSON.stringify(packageEntry)};
    Object.defineProperty(process, 'platform', { value: 'win32' });
    const [valid, invalid] = JSON.parse(process.argv[1]);
    for (const field of ['node', 'entrypoint']) {
      const target = {node: valid[0], entrypoint: valid[0]};
      for (const value of valid) assert.equal(parseRuntimeTarget({...target, [field]: value})[field], value);
      for (const value of invalid) assert.throws(() => parseRuntimeTarget({...target, [field]: value}), TypeError, value);
    }`;
    const valid = [String.raw `D:\tools\node.exe`, 'D:/tools/node.exe', String.raw `\\server\share\bin\main.js`];
    const invalid = [String.raw `\tools\node.exe`, '/tools/node.exe', String.raw `D:tools\main.js`, 'D:', String.raw `\\server`];
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', probe, JSON.stringify([valid, invalid])], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
});
test('standalone runtime executes the supplied entrypoint and propagates exit code', async t => {
    const root = mkdtempSync(path.join(tmpdir(), 'entrypoint-'));
    try {
        const node = path.join(root, path.basename(process.execPath));
        if (process.platform === 'win32')
            copyFileSync(process.execPath, node);
        else
            writeFileSync(node, `#!/bin/sh\nexec "$TEST_NODE" "$@"\n`, { mode: 0o755 });
        const entrypoint = path.join(root, 'selected main.mjs#literal.mjs');
        writeFileSync(entrypoint, `console.log(JSON.stringify({ args: process.argv.slice(2), flags: process.execArgv, preloaded: globalThis.runtimePreloaded }));
            process.exitCode = 37;`);
        writeFileSync(path.join(root, 'selected main.mjs'), 'process.exitCode = 42;');
        writeFileSync(path.join(root, 'preload.cjs'), 'globalThis.runtimePreloaded = true;');
        const preloadPackage = path.join(root, 'node_modules', '_i');
        mkdirSync(preloadPackage, { recursive: true });
        writeFileSync(path.join(preloadPackage, 'index.js'), 'globalThis.runtimePreloaded = true;');
        const args = ['two words', '', '--input-type=module', '-e'];
        const flags = ['--conditions', 'fixture', '--require', './preload.cjs'];
        const underscoreFlags = ['--conditions', '_i', '--require', '_i'];
        const launch = `import { enterEntrypoint } from ${JSON.stringify(packageEntry)};
            if (process.env.ENTRYPOINT_TEST_ACTIVE) throw new Error('Parent driver was run again');
            process.env.ENTRYPOINT_TEST_ACTIVE = '1';
            const replaceProcess = process.env.ENTRYPOINT_TEST_REPLACE === '1';
            await enterEntrypoint(${JSON.stringify({ node, entrypoint })}, ${JSON.stringify(args)}, { replaceProcess });
            if (replaceProcess) throw new Error('Expected process replacement');`;
        writeFileSync(path.join(root, 'launch.mjs'), launch);
        writeFileSync(path.join(root, 'launch-preload.cjs'), `
            if (!process.env.ENTRYPOINT_TEST_ACTIVE) import('./launch.mjs');`);
        writeFileSync(path.join(root, 'profile.log'), '');
        const preloadFlags = [...flags, '--require', './launch-preload.cjs'];
        const profile = ['--prof-process', 'profile.log'];
        const launchUrl = pathToFileURL(path.join(root, 'launch.mjs')).href;
        const evaluate = "import('./launch.mjs')";
        for (const [name, source, input, replaceProcess = false, runtimeFlags = flags] of [
            ['file', ['launch.mjs']],
            ['stdin with inline input type', ['--input-type=module'], launch],
            ['explicit stdin with separate input type', ['--input_type', 'module', '--', '-'], launch],
            ['eval with a separate operand', ['-e', evaluate]],
            ['eval with an inline operand', [`--eval=${evaluate}`]],
            ['print with a separate operand', ['--print', evaluate]],
            ['print and eval alias', ['-pe', evaluate]],
            ['print followed by eval', ['-p', '-e', evaluate]],
            ['negated print with a separate operand', ['--no-print', evaluate]],
            ['file with an interactive flag', ['--interactive', 'launch.mjs']],
            ['file with process replacement', ['launch.mjs'], undefined, true],
            ['stdin with process replacement', ['--input-type=module'], launch, true],
            ['underscore option values with spawn', ['launch.mjs'], undefined, false, underscoreFlags],
            ['underscore option values with process replacement', ['launch.mjs'], undefined, true, underscoreFlags],
            ['URL driver with spawn', ['--entry-url', launchUrl]],
            ['URL driver with process replacement', ['--entry_url', launchUrl], undefined, true],
            ['test runner without process isolation', ['--test', 'launch.mjs'], undefined, false, [...flags, '--test-isolation=none']],
            ['help preload with spawn', ['--help'], undefined, false, preloadFlags],
            ['help preload with process replacement', ['--help'], undefined, true, preloadFlags],
            ['short help preload with spawn', ['-h'], undefined, false, preloadFlags],
            ['short help preload with process replacement', ['-h'], undefined, true, preloadFlags],
            ['profiler preload with spawn', profile, undefined, false, preloadFlags],
            ['profiler preload with process replacement', profile, undefined, true, preloadFlags],
        ]) {
            await t.test(name, { skip: replaceProcess && !process.execve }, () => {
                const result = spawnSync(process.execPath, [...runtimeFlags, ...source], {
                    cwd: root,
                    env: { TEST_NODE: process.execPath, HOME: root, USERPROFILE: root, SystemRoot: process.env.SystemRoot,
                        ENTRYPOINT_TEST_REPLACE: replaceProcess ? '1' : '0' },
                    input,
                    encoding: 'utf8',
                    timeout: 10_000,
                });
                assert.ifError(result.error);
                assert.equal(result.status, 37, result.stderr);
                // The driver can also write help or the import promise to stdout.
                const output = result.stdout.split('\n').filter(line => line.startsWith('{'));
                assert.deepEqual(output.map(line => JSON.parse(line)), [{ args, flags: runtimeFlags, preloaded: true }]);
            });
        }
    }
    finally {
        rmSync(root, { recursive: true, force: true });
    }
});
