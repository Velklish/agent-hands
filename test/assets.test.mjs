import assert from 'node:assert/strict';
import test from 'node:test';
import path from 'node:path';
import fs from 'node:fs';
import {execFileSync} from 'node:child_process';
import {brokenLinks,relativeLinks} from './markdown-links.mjs';
import {parseFrontmatter} from 'agent-hands';
import {scratch,put} from './fixtures.mjs';
import {inspectPackedVoice} from './voice-package-fixture.mjs';
const files = dir=>fs.readdirSync(dir,{recursive:true}).map(f=>path.join(dir,f)).filter(f=>fs.statSync(f).isFile());
function inspect(root){const shipped=new Set(files(root));for(const f of shipped){const bytes=fs.readFileSync(f,'utf8');assert.doesNotMatch(bytes,/\p{Script=Cyrillic}/u);assert.deepEqual(brokenLinks(f,shipped),[],f);if(path.basename(f)==='SKILL.md') parseFrontmatter(bytes,{dirName:path.basename(path.dirname(f))})}}
test('portable English instructions: all links remain in the copied distribution',t=>{const dir=scratch(t),root=path.join(dir,'assets');fs.cpSync('assets',root,{recursive:true});inspect(root);put(dir,'outside.md','Exists');put(root,'rules/escape.md','[outside](../../outside.md)');assert.throws(()=>inspect(root),/escape.md/);fs.unlinkSync(path.join(root,'rules/escape.md'));put(root,'bad.md','\u0422\u0435\u0441\u0442');assert.throws(()=>inspect(root),/Cyrillic/)});
test('links: nested paths, titles, references, anchors, lists, fences, inline code',t=>{
 const dir=scratch(t),f=put(dir,'nested/doc.md', [
 '# Title', '',
 '[plain](../ok.md) [title](missing.md "title") [angle](<../has space.md>) [bad](<not here.md> "title")',
 '[external](https://example.test) [anchor](#title) [mail](mailto:a@example.test)', '',
 '  ````js','[x](ignored)','```','[x](still-ignored)','  ````','[after](resumed)',
 '    ```','[four](visible)','', '`[code](ignored)` [live](adjacent) `unmatched [live](unmatched)',
 'paragraph','[not]: ignored','## References','[yes]: ../ok.md','[no]: missing.md',
 ].join('\n'));const ok=put(dir,'ok.md','ok'),space=put(dir,'has space.md','ok');assert.deepEqual(relativeLinks(f),['../ok.md','missing.md','../has space.md','not here.md','#title','resumed','visible','adjacent','unmatched','../ok.md','missing.md']);assert.deepEqual(brokenLinks(f,new Set([ok,space,f])),['missing.md','not here.md','resumed','visible','adjacent','unmatched','missing.md']);
});
test('archive contains working README example, ordered rules and standalone voice calibration',async t=>{
 const dir=scratch(t);const [{filename}]=JSON.parse(execFileSync('npm',['pack','--ignore-scripts','--json','--pack-destination',dir,'--cache',path.join(dir,'cache')],{encoding:'utf8'}));execFileSync('tar',['-xzf',path.join(dir,filename),'-C',dir]);const pkg=path.join(dir,'package');inspect(path.join(pkg,'assets'));
 const readme=path.join(pkg,'README.md');
 const originalReadme=fs.readFileSync(readme,'utf8');
 const shipped=new Set(files(pkg));
 for (const file of shipped) if (file.endsWith('.md')) assert.deepEqual(brokenLinks(file,shipped),[],file);
 fs.appendFileSync(readme,[
   '', '## Archive link fixture',
   '[valid]: docs/reference/README.md#foundation', '',
   '[Valid reference][valid] and [local heading](#archive-link-fixture).',
   '[External](https://example.test/missing.md#missing)',
   ' `[Inline code](missing-inline-code.md#missing)`', '',
   '```md', '## Code example', '[ignored]: missing-fenced-code.md',
   '[Fenced example](missing-fenced-code.md#missing)', '```', '',
 ].join('\n'));
 assert.deepEqual(brokenLinks(readme,shipped),[],'valid archive links and code examples');
 fs.appendFileSync(readme,[
   '', '## Missing targets',
   '[missing]: missing-reference-file.md', '',
   '[Missing inline target](missing-archive-file.md)',
   '[Missing heading](docs/reference/README.md#missing-archive-heading)',
   '[Heading inside code](#code-example)', '',
 ].join('\n'));
 assert.deepEqual(brokenLinks(readme,shipped).sort(),[
   '#code-example',
   'docs/reference/README.md#missing-archive-heading',
   'missing-archive-file.md',
   'missing-reference-file.md',
 ],'broken archive README links');
 for (const [name,lines,expected] of [
   ['reference destinations on the following line',[
     '## Continued references',
     '[continued-valid]:', '  docs/reference/README.md#foundation',
     '[continued-missing]:', '  missing-continued-reference.md',
   ],['missing-continued-reference.md']],
   ['references in blockquotes',[
     '> ## Quoted references',
     '> [quoted-valid]: docs/reference/README.md#foundation',
     '> [quoted-missing]: missing-quoted-reference.md',
   ],['missing-quoted-reference.md']],
   ['link examples in quoted fences',[
     '> ```md',
     '> [Ignored](docs/reference/README.md#missing-quoted-example)',
     '> ```',
   ],[]],
   ['HTML anchor attributes and literal prose',[
     '<a name="legacy-anchor"></a>', '',
     'An <em id="real-anchor">inline anchor</em> and literal id="ghost" in prose.', '',
     '[Legacy](#legacy-anchor) [Real](#real-anchor) [Ghost](#ghost)',
   ],['#ghost']],
   ['footnotes after a heading',[
     '## Notes', '[^note]: note-text',
     '[^more]: A note with a [broken link](missing-footnote-link.md).', '',
     'Notes are used here.[^note][^more]',
   ],['missing-footnote-link.md']],
 ]) {
   await t.test(name,()=>{
     fs.writeFileSync(readme,`${originalReadme}\n\n${lines.join('\n')}\n`);
     assert.deepEqual(brokenLinks(readme,shipped),expected);
   });
 }
 await t.test('percent-encoded archive paths',()=>{
   put(pkg,'has space.md','## Foundation\n');
   put(pkg,'with#hash.md','## Foundation\n');
   put(pkg,'bad%ZZ.md','## Foundation\n');
   put(dir,'outside archive.md','## Foundation\n');
   fs.writeFileSync(readme,[
     originalReadme, '',
     '[File](has%20space.md)',
     '[Heading](has%20space.md#foundation)',
     '[Query and heading](has%20space.md?value=%ZZ#foundation)',
     '[Encoded hash in pathname](with%23hash.md#foundation)',
     '[Existing archive target](docs/reference/README.md#foundation)',
     '[Encoded slash](docs%2Freference/README.md#foundation)',
     '[Encoded backslash](docs%5Creference/README.md#foundation)',
     '[Missing heading](has%20space.md#missing)',
     '[Malformed pathname](bad%ZZ.md)',
     '[Outside the archive](../outside%20archive.md)',
   ].join('\n'));
   assert.deepEqual(brokenLinks(readme,new Set(files(pkg))),[
     'docs%2Freference/README.md#foundation',
     'docs%5Creference/README.md#foundation',
     'has%20space.md#missing',
     'bad%ZZ.md',
     '../outside%20archive.md',
   ]);
 });
 fs.mkdirSync(path.join(dir,'node_modules'));fs.symlinkSync(pkg,path.join(dir,'node_modules/agent-hands'),'dir');fs.symlinkSync(path.resolve('node_modules/yaml'),path.join(dir,'node_modules/yaml'),'dir');const read=f=>fs.readFileSync(f,'utf8');const example=read(path.join(pkg,'assets/README.md')).match(/```js\n([\s\S]*?)\n```/)[1];const script=put(dir,'example.mjs',example);const root=path.join(dir,'work');fs.mkdirSync(root);const state=JSON.parse(execFileSync(process.execPath,[script,root],{cwd:pkg}));assert.equal(state.target,'cursor');for(const [i,name] of ['AGENTS.md','workspace.md'].entries())assert.equal(read(path.join(root,`.agents/rules/cursor/000${i+1}.md`)),read(path.join(pkg,'assets/rules',name)));assert.equal(parseFrontmatter(read(path.join(root,'.cursor/skills/asking-questions/SKILL.md'))).name,'asking-questions');
 fs.symlinkSync(path.resolve('node_modules/smol-toml'),path.join(dir,'node_modules/smol-toml'),'dir');
 inspectPackedVoice(dir,scratch(t));
});

test('the manual Git check exists; instructions cannot advertise unverified shell commands', t => {
 const root=scratch(t), commands=text=>[...text.matchAll(/`((?:git|npm|npx|agent-hands) [^`\r\n]+)`/g)].map(match=>match[1]);
 const verify=text=>assert.deepEqual(commands(text),['git -C /path/to/checkout status --short --branch']);
 const rules=fs.readFileSync('assets/rules/workspace.md','utf8');verify(rules);
 assert.throws(()=>verify(rules+'\nRun `agent-hands refresh --all`.'));
 for(const file of files('assets').filter(file=>!file.endsWith('rules/workspace.md'))) assert.deepEqual(commands(fs.readFileSync(file,'utf8')),[],file);
 execFileSync('git',['init','-q',root]);
 assert.match(execFileSync('git',['-C',root,'status','--short','--branch'],{encoding:'utf8'}),/^## /);
});
