import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { artifactLayout, removeTemporarySnapshot } from 'agent-hands';

const sha256 = value => createHash('sha256').update(value).digest('hex');

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'artifact-publication-'));
  t.after(() => removeTemporarySnapshot(root));
  const store = path.join(root, 'store');
  const artifacts = artifactLayout(['skills'], { root, artifacts: store, renderer: 1 });
  const entries = [['skills/nested/SKILL.md', 'skill', undefined], ['skills/run', 'script', 0o111]]
    .map(([rel, body, mode]) => ({ rel, buf: Buffer.from(body), newHash: sha256(body), mode }));
  return { root, store, publish: () => artifacts.prepare('skills', entries) };
}

function withFs(overrides, action) {
  const original = Object.fromEntries(Object.keys(overrides).map(name => [name, fs[name]]));
  Object.assign(fs, overrides);
  syncBuiltinESMExports();
  try { return action(); }
  finally { Object.assign(fs, original); syncBuiltinESMExports(); }
}

test('publication keeps only the temporary root writable, then seals the returned artifact', t => {
  const { root, store, publish } = fixture(t);
  const rename = fs.renameSync;
  let renames = 0;
  const target = withFs({ renameSync(from, to) {
    renames++;
    if (process.platform !== 'win32') {
      // Model the directory permission requirement even on Linux, which permits this rename.
      if (!(fs.statSync(from).mode & 0o200)) throw Object.assign(new Error('read-only source'), { code: 'EACCES' });
      assert.equal(fs.statSync(path.join(from, 'nested')).mode & 0o777, 0o555);
      assert.equal(fs.statSync(path.join(from, 'nested/SKILL.md')).mode & 0o777, 0o444);
      assert.equal(fs.statSync(path.join(from, 'run')).mode & 0o777, 0o555);
    }
    return rename(from, to);
  } }, publish);
  assert.equal(renames, 1);
  assert.equal(fs.existsSync(path.join(root, 'skills')), false);
  assert.deepEqual(fs.readdirSync(store), [path.basename(target)]);
  if (process.platform !== 'win32') assert.equal(fs.statSync(target).mode & 0o777, 0o555);
  assert.equal(publish(), target);
  assert.equal(fs.readFileSync(path.join(target, 'nested/SKILL.md'), 'utf8'), 'skill');
});

test('a failed rename removes its temporary artifact and leaves the workspace unbound', t => {
  const { root, store, publish } = fixture(t);
  const failure = Object.assign(new Error('rename refused'), { code: 'EACCES' });
  assert.throws(() => withFs({ renameSync() { throw failure; } }, publish), error => error === failure);
  assert.deepEqual(fs.readdirSync(store), []);
  assert.equal(fs.existsSync(path.join(root, 'skills')), false);
});

test('failure to seal the published root refuses success and a retry repairs its permissions', t => {
  const { root, store, publish } = fixture(t);
  const chmod = fs.chmodSync;
  const failure = new Error('final seal refused');
  assert.throws(() => withFs({ chmodSync(file, mode) {
    if (path.dirname(file) === store && !path.basename(file).startsWith('.artifact-') && mode === 0o555) throw failure;
    return chmod(file, mode);
  } }, publish), error => error === failure);
  assert.equal(fs.existsSync(path.join(root, 'skills')), false);
  assert.equal(fs.readdirSync(store).length, 1);
  const target = publish();
  if (process.platform !== 'win32') assert.equal(fs.statSync(target).mode & 0o777, 0o555);
});

for (const changed of [false, true]) {
  test(`a competing publication is validated before reuse (changed=${changed})`, t => {
    const { store, publish } = fixture(t);
    const race = () => withFs({ renameSync(from, to) {
      fs.cpSync(from, to, { recursive: true });
      if (changed) {
        const file = path.join(to, 'nested/SKILL.md');
        fs.chmodSync(file, 0o644);
        fs.writeFileSync(file, 'changed');
      }
      throw Object.assign(new Error('target exists'), { code: 'EEXIST' });
    } }, publish);
    if (changed) assert.throws(race, /modified-artifact/);
    else {
      const target = race();
      if (process.platform !== 'win32') assert.equal(fs.statSync(target).mode & 0o777, 0o555);
    }
    assert.equal(fs.readdirSync(store).length, 1);
    assert.equal(fs.readdirSync(store).some(name => name.startsWith('.artifact-')), false);
  });
}
