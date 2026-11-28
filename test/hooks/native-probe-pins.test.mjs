import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

// Independent observations for the opt-in arm64 probes, not runtime allowlists.
const version = '2.1.311';
const hashes = {
  darwin: '85d8c08707fcfd1e78ffa0204eefbc6ec9e4fe22f375fb2767ef85d957ed3161',
  linux: '2e2496c9a8065df93acb0fca2d341f59a6b8777649b2e025ab8c9bcd5eef61f3',
};
for (const [platform, hash] of Object.entries(hashes)) {
  const file = `registration-${platform}.py`;
  test(`${file} uses the observed fixture version and platform digest`, () => {
    const source = readFileSync(new URL(`../adapters/claude/probes/${file}`,import.meta.url),'utf8');
    for (const [name, expected] of [['VERSION',version],['PIN',hash]]) {
      const assignments = [...source.matchAll(new RegExp(`^${name} = ['"]([^'"\\r\\n]+)['"]$`,'gm'))];
      assert.deepEqual(assignments.map(match => match[1]),[expected],`${file}: ${name}`);
    }
  });
}
