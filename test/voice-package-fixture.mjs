import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {put} from './fixtures.mjs';

export function inspectPackedVoice(project, outside) {
  const node = (mode, script) => execFileSync(process.execPath, [
    '--input-type=' + mode, '-e', script,
  ], {cwd:project, encoding:'utf8'}).trim();
  const skill = node('module',
    "import {bundledAssets} from 'agent-hands'; console.log(bundledAssets.voiceCalibration);");
  const yamlManifest = node('commonjs',
    "const load = require('node:module').createRequire(require.resolve('agent-hands')); console.log(load.resolve('yaml/package.json'));");
  assert.equal(JSON.parse(fs.readFileSync(yamlManifest, 'utf8')).license, 'ISC');
  assert.match(fs.readFileSync(path.join(path.dirname(yamlManifest), 'LICENSE'), 'utf8'), /Copyright Eemeli Aro/);

  const delivered = path.join(outside, 'delivered catalog', 'my-voice-calibrate');
  fs.cpSync(skill, delivered, {recursive:true});
  const vendor = path.join(delivered, 'scripts', 'vendor');
  const originalVendor = new URL('../profiles/my-voice/skills/my-voice-calibrate/scripts/vendor/', import.meta.url);
  for (const file of [
    'markdown_it_py-4.0.0-py3-none-any.whl', 'mdurl-0.1.2-py3-none-any.whl',
    'markdown-it-py-LICENSE.txt', 'markdown-it-py-LICENSE.markdown-it.txt', 'mdurl-LICENSE.txt',
  ]) {
    assert.deepEqual(fs.readFileSync(path.join(vendor, file)), fs.readFileSync(new URL(file, originalVendor)), file);
  }

  const python = execFileSync('python3', ['-I', '-S', '-B', '-c', 'import sys; print(sys.executable)'],
    {encoding:'utf8'}).trim();
  const env = Object.fromEntries(['PATH', 'SYSTEMROOT', 'WINDIR']
    .filter(key => process.env[key] !== undefined).map(key => [key, process.env[key]]));
  env.PATH = [path.dirname(process.execPath), env.PATH].filter(Boolean).join(path.delimiter);
  const root = path.join(project, 'node_modules', 'agent-hands');
  const header = '---\n  name: my-voice\n  description: "Explain <style> examples."\n---\n\n';
  const ordinary = '# Personal voice\n\n- ```md\n  sample\n  ```\n\n';
  const draft = '## C# ##\n\nWrite short letters.\n';
  const original = header + ordinary + draft;
  for (const [label, catalog, cwd, runEnv] of [
    ['installed', skill, outside, env],
    ['copied from project cwd', delivered, project, env],
    ['copied with explicit root', delivered, outside,
      {...env, PATH:path.join(outside, 'empty-bin'), AGENT_HANDS_NODE:process.execPath, AGENT_HANDS_ROOT:root}],
  ]) {
    const profile = put(outside, `${label}/SKILL.md`, original);
    const edits = put(outside, `${label}/edits.json`, '{}');
    const proposal = path.join(outside, label, 'proposal.json');
    const edit = (command, ...args) => execFileSync(python, [
      '-I', '-S', '-B', path.join(catalog, 'scripts', 'voice_profile.py'), command, '--profile', profile, ...args,
    ], {cwd, env:runEnv, encoding:'utf8'});
    const review = JSON.parse(edit('review', '--edits', edits, '--output', proposal, '--legacy-heading', 'C#'));
    assert.equal(fs.readFileSync(profile, 'utf8'), original, label);
    edit('apply', '--proposal', proposal, '--approved', review.proposal_revision);
    const saved = fs.readFileSync(profile, 'utf8');
    assert.ok(saved.startsWith(header + ordinary), label);
    assert.match(saved, /load `AUTHOR-VOICE\.md`/, label);
    assert.ok(fs.readFileSync(path.join(outside, label, 'AUTHOR-VOICE.md'), 'utf8').endsWith(draft), label);
  }

  fs.rmSync(vendor, {recursive:true});
  const samples = put(outside, 'samples.json', JSON.stringify([{id:'one', text:'Synthetic sample.'}]));
  const corpus = path.join(outside, 'corpus.json');
  execFileSync(python, ['-S', '-B', path.join(delivered, 'scripts', 'collect.py'),
    '--samples', samples, '--all-available', '--language', 'en', '--output', corpus],
  {cwd:outside, env:{...env, PATH:path.join(outside, 'empty-bin')}, encoding:'utf8'});
  const {sources} = JSON.parse(fs.readFileSync(corpus, 'utf8'));
  assert.deepEqual(sources.map(source => [source.source, source.messages.length]), [['samples', 1]]);
}
