import assert from 'node:assert/strict';
import { copyFileSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { packageVersion } from '../scripts/package-version.mjs';
import { scratch } from './fixtures.mjs';

const root = fileURLToPath(new URL('../',import.meta.url));
const read = file => readFileSync(path.join(root,file),'utf8');

test('package metadata agrees offline and reports each file if only the manifest version changes', t => {
  const version = packageVersion(root);
  const fixture = scratch(t);
  for (const file of ['package.json','package-lock.json','README.md','CHANGELOG.md']) {
    copyFileSync(path.join(root,file),path.join(fixture,file));
  }
  const changed = version === '99.99.99' ? '98.98.98' : '99.99.99';
  writeFileSync(path.join(fixture,'package.json'),JSON.stringify({...JSON.parse(read('package.json')),version:changed}));
  assert.throws(()=>packageVersion(fixture),error=> {
    assert.ok(error.message.includes(`package.json version ${changed}`));
    for (const field of ['package-lock.json version','package-lock.json packages[""] version','README.md install tag',
      'CHANGELOG.md current release heading']) assert.ok(error.message.includes(`${field}: found ${JSON.stringify(version)}`));
    return true;
  });
});

test('the current release heading cannot be skipped because its version is malformed', t => {
  const fixture = scratch(t);
  for (const file of ['package.json','package-lock.json','README.md']) {
    copyFileSync(path.join(root,file),path.join(fixture,file));
  }
  const version = packageVersion(root);
  const changelog = path.join(fixture,'CHANGELOG.md');
  for (const prefix of ['', '## Unreleased\n\n- Draft notes.\n\n']) {
    writeFileSync(changelog,`# Changelog\n\n${prefix}## ${version}\n`);
    assert.equal(packageVersion(fixture),version);
    for (const heading of ['v0.1.3','Invalid release heading']) {
      writeFileSync(changelog,`# Changelog\n\n${prefix}## ${heading}\n\n## ${version}\n`);
      assert.throws(()=>packageVersion(fixture),error=>
        error.message.includes(`CHANGELOG.md current release heading: found ${JSON.stringify(heading)}`));
    }
  }
});

test('the glossary and reference describe the shipped entry points', () => {
  assert.match(read('docs/GLOSSARY.md'),/installed `agent-hands` CLI and root JavaScript API/);
  const reference = read('docs/reference/README.md');
  assert.match(reference,/\[Runtime entry points\]\(#runtime-entry-points\)/);
  assert.match(reference,/^## Runtime entry points$/m);
  for (const name of ['parseRuntimeTarget','entrypointArgv','supportsNode','enterEntrypoint','replaceProcess','process.execve']) {
    assert.ok(reference.includes(name),name);
  }
  assert.match(reference,/starts a child with inherited standard streams/);
});
