import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { packageVersion } from './package-version.mjs';
import { inspectPackedVoice } from '../test/voice-package-fixture.mjs';

const source = process.cwd();
const version = packageVersion(source);
if (process.argv.includes('--version-only')) {
  console.log(`Package version ${version} matches the lockfile, install tag and changelog`);
  process.exit(0);
}
const temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(),'agent-hands-install-')));
const env = { ...process.env, npm_config_registry:'https://registry.npmjs.org', npm_config_cache:path.join(temp,'cache'), NODE_PATH:'', GIT_CONFIG_NOSYSTEM:'1', GIT_CONFIG_GLOBAL:os.devNull };
function run(cmd,args,cwd=source) { return execFileSync(cmd,args,{cwd,env,encoding:'utf8',stdio:['ignore','pipe','pipe']}).trim(); }
const read = file => fs.readFileSync(file,'utf8');
const write = (file, text) => fs.writeFileSync(file,text);
const sha = run('git',['rev-parse','HEAD']);
const packed = process.env.PACK_DESTINATION || temp;
function smoke(spec,label) {
  const project = path.join(temp,label);
  fs.mkdirSync(project); write(path.join(project,'package.json'),'{"private":true,"type":"module"}');
  run('npm',['install','--omit=dev','--ignore-scripts','--no-audit','--no-fund',spec],project);
  const pkg = path.join(project,'node_modules','agent-hands');
  assert.equal(fs.lstatSync(pkg).isSymbolicLink(),false);
  const {packages} = JSON.parse(read(path.join(project,'package-lock.json')));
  for (const name of Object.keys(JSON.parse(read(path.join(pkg,'package.json'))).devDependencies))
    assert.ok(!packages['node_modules/' + name], `Unexpected development dependency: ${name}`);
  if(label==='git') assert.ok(packages['node_modules/agent-hands'].resolved.endsWith('#'+sha));
  const node=(...args)=>run(process.execPath,args,project);
  const cli=(...args)=>run(path.join(project,'node_modules/.bin/agent-hands'),args,project);
  const block=(file)=>read(path.join(pkg,file)).match(/```js\n([\s\S]+?)\n```/)[1];
  write(path.join(project,'example.mjs'),block('README.md')); node('example.mjs');
  let publication = true;
  for(const command of read(path.join(pkg,'README.md')).matchAll(/^(node node_modules\/agent-hands\/.+|npx --no-install agent-hands .+)$/gm)) {
    const args = command[1].split(' ');
    if (args[0] === 'node') node(...args.slice(1));
    else if (args[3] === 'hooks-apply') {
      try { cli(...args.slice(3)); } catch (error) {
        assert.equal(error.status,1);
        assert.equal(error.stderr.trim(),'hooks-apply failed. Check the configuration and workspace state. Use hooks-inspect to check for a pending operation.');
        node('--input-type=module','-e',`import assert from 'node:assert/strict'; import fs from 'node:fs';
          import {applyWorkspaceHooks,planWorkspaceHooks,inspectWorkspaceHookOwnership,verifyWorkspaceHookOwnership} from 'agent-hands';
          const data=JSON.parse(fs.readFileSync('hooks.json'));
          assert.deepEqual(fs.readdirSync(data.root),[]);
          assert.throws(()=>applyWorkspaceHooks(data),{message:'Protected hook publication unavailable'});
          assert.deepEqual(planWorkspaceHooks(data),{changed:true,shifted:false});
          for(const wanted of data.selections){
            const scope={root:data.root,target:wanted.target};
            assert.equal(inspectWorkspaceHookOwnership(scope),null);
            assert.deepEqual(verifyWorkspaceHookOwnership({...scope,wanted}),{status:'missing-receipt'});
          }
          assert.deepEqual(fs.readdirSync(data.root),[]);`);
        publication = false;
      }
    } else cli(...args.slice(3));
  }
  const config=['--config','layout.json','--state','cursor-state.json'];
  assert.equal(JSON.parse(cli('apply',...config)).updated.length,0);
  const rule = path.join(project,'example-work/.agents/rules/cursor/0001.md');
  checkLayoutRollback(project, node);
  write(rule,'manual edit'); assert.throws(()=>cli('apply',...config)); assert.equal(read(rule),'manual edit');
  const root = path.join(project,'workspace'); fs.mkdirSync(root); write(path.join(project,'asset-example.mjs'),block('assets/README.md'));
  assert.equal(JSON.parse(node('asset-example.mjs',root)).target,'cursor');
  const repo = path.join(root,'repos/group/example'); run('git',['init','-q',repo]);write(path.join(project,'repos.json'),JSON.stringify({root}));
  assert.equal(cli('path','--config','repos.json','example'),repo);
  const help = cli('--help');
  assert.match(help,/^agent-hands path --config FILE TARGET$/m);
  assert.doesNotMatch(help,/--clone|--fresh/);
  assert.ok(Array.isArray(JSON.parse(cli('zone','--config','repos.json'))));
  assert.equal(cli('clone','--config','repos.json','example'),repo);
  assert.deepEqual(JSON.parse(cli('fresh','--config','repos.json','example')).state.warnings,[{code:'no-origin'}]);
  for (const flag of ['--clone','--fresh']) assert.throws(()=>cli('path','--config','repos.json','example',flag),{status:1});
  assert.equal(node('--input-type=module','-e',`import {createNavigation} from 'agent-hands';console.log((await createNavigation({root:${JSON.stringify(root)},routeHost:()=>undefined}).repoPath('example')).abs)`),repo);
  const hookConfig = path.join(project,'hooks.json');
  const batch = JSON.parse(read(hookConfig));
  const hook = (cmd, file = 'hooks.json') => JSON.parse(cli('hooks-' + cmd,'--config',file));
  if (publication) checkPublication();
  else {
    assert.deepEqual(hook('plan'),{changed:true,shifted:false});
    assert.deepEqual(hook('inspect'),{pending:false,registration:false,ownership:batch.selections.map(({target})=>({target,ownership:null}))});
    assert.deepEqual(fs.readdirSync(batch.root),[]);
  }
  function checkPublication() {
    assert.deepEqual(hook('plan'),{changed:false,shifted:false});
    assert.deepEqual(hook('inspect'),{pending:false,registration:false,ownership:['codex','cursor'].map(target=>({target,ownership:{owners:1,released:0}}))});
    node('--input-type=module','-e',`import assert from 'node:assert/strict';import {readFileSync} from 'node:fs';import {inspectWorkspaceHookOwnership, verifyWorkspaceHookOwnership, planWorkspaceHooks} from 'agent-hands';
const data=JSON.parse(readFileSync('hooks.json','utf8')); assert.deepEqual(planWorkspaceHooks(data),{changed:false,shifted:false});
for(const selection of data.selections) {
    const scope={root:data.root,target:selection.target};
    assert.deepEqual(inspectWorkspaceHookOwnership(scope),{owners:['node-version'],released:[]});
    const result=verifyWorkspaceHookOwnership({...scope,wanted:selection});
    assert.equal(result.status,'equivalent');
    result.assertCurrent();
}
`);
    const previous = read(path.join(batch.root,'.codex/hooks.json'));
    batch.stateLocation = 'agents';
    write(hookConfig,JSON.stringify(batch));
    assert.throws(()=>hook('plan'),{status:1});
    assert.deepEqual(hook('migrate'),{changed:true});
    assert.deepEqual(hook('migrate'),{changed:false});
    assert.equal(fs.existsSync(path.join(batch.root,'.agent-hands')),false);
    assert.equal(read(path.join(batch.root,'.codex/hooks.json')),previous);
    assert.deepEqual(hook('plan'),{changed:false,shifted:false});
    batch.selections[0].hooks[0].command = 'echo example-private-value';
    write(hookConfig,JSON.stringify(batch));
    write(path.join(project,'single.json'),JSON.stringify({root:batch.root,stateLocation:batch.stateLocation,...batch.selections[0]}));
    fs.copyFileSync(path.join(source,'test/hooks/observe-publication.mjs'),path.join(project,'observe-publication.mjs'));
    write(path.join(project,'interrupt.mjs'),`import path from 'node:path';import {observePublication} from './observe-publication.mjs';
observePublication({after(from,to){if(to===path.resolve('hooks-workspace/.codex/hooks.json'))process.exit(73);}});`);
    assert.throws(()=>node('--import','./interrupt.mjs','node_modules/agent-hands/bin/agent-hands.js','hooks-apply','--config','hooks.json'),{status:73});
    assert.match(read(path.join(batch.root,'.codex/hooks.json')),/example-private-value/);
    assert.deepEqual(hook('inspect'),{pending:true,registration:false,targets:['codex','cursor']});
    assert.throws(()=>hook('recover','single.json'),error=>error.status===1 && /original hook targets/.test(error.stderr));
    assert.deepEqual(hook('recover'),{recovered:true});
    assert.equal(read(path.join(batch.root,'.codex/hooks.json')),previous);
    assert.deepEqual(hook('recover'),{recovered:false});
    assert.deepEqual(hook('apply','single.json'),{changed:true,shifted:false});
    assert.deepEqual(hook('inspect','single.json'),{pending:false,registration:false,ownership:[{target:'codex',ownership:{owners:1,released:0}}]});
    batch.selections[0].hooks[0].command = 'echo verified-orphan';
    write(hookConfig,JSON.stringify(batch));
    assert.throws(()=>node('--import','./interrupt.mjs','node_modules/agent-hands/bin/agent-hands.js','hooks-apply','--config','hooks.json'),{status:73});
    const hookState = path.join(batch.root,'.agents/agent-hands/hooks');
    const pointer = read(path.join(hookState,'pending'));
    fs.unlinkSync(path.join(hookState,'transaction/pending.json'));
    assert.throws(()=>hook('recover'),{status:1});
    assert.equal(hook('inspect').reconciliation,undefined);
    const {reconciliation:{operationId,evidence,participantRequired,supported}} = JSON.parse(cli('hooks-inspect','--config','hooks.json','--evidence'));
    assert.equal(participantRequired,false);
    assert.equal(supported,true);
    assert.equal(evidence.length,4);
    const reconcile = proof => {
      write(path.join(project,'proof.json'),JSON.stringify(proof));
      return JSON.parse(cli('hooks-recover','--config','hooks.json','--reconcile','proof.json'));
    };
    const documents = [{target:'codex',action:'release',owners:['node-version']},{target:'cursor',action:'accept'}];
    assert.throws(()=>reconcile({operationId,evidence:evidence.slice(1),documents}),{status:1});
    assert.equal(read(path.join(hookState,'pending')),pointer);
    assert.throws(()=>reconcile({operationId,evidence,documents:documents.map(({target})=>({target,action:'accept'}))}),{status:1});
    assert.equal(read(path.join(hookState,'pending')),pointer);
    assert.deepEqual(reconcile({operationId,evidence,documents}),{recovered:true});
    assert.match(read(path.join(batch.root,'.codex/hooks.json')),/verified-orphan/);
    assert.deepEqual(hook('inspect','single.json'),{pending:false,registration:false,ownership:[{target:'codex',ownership:{owners:0,released:1}}]});
    write(hookConfig,JSON.stringify({...batch,stateLocation:'default'}));
    assert.deepEqual(hook('migrate'),{changed:true});
    assert.equal(fs.existsSync(hookState),false);
    write(path.join(project,'single.json'),JSON.stringify({root:batch.root,...batch.selections[0]}));
    write(path.join(batch.root,'.codex/hooks.json'),'invalid-private-setting');
    assert.throws(()=>hook('apply','single.json'),error=>error.status===1 && !error.stdout &&
      !/invalid-private-setting|example-private-value|hooks-workspace/.test(error.stderr));
  }
  node('--input-type=module','-e',`import assert from 'node:assert/strict';import {readFileSync} from 'node:fs';import {createOutputWriter,artifactGroup,collectSkills} from 'agent-hands';
const data=JSON.parse(readFileSync('hooks.json')); const writer=createOutputWriter(data.root,{files:{}});writer.stage('sample','rendered');writer.preflight();writer.apply();
assert.equal(readFileSync(data.root+'/sample','utf8'),'rendered');assert.ok(writer.files.sample);
assert.equal(artifactGroup(['sample'],'sample/one'),'sample');assert.deepEqual(collectSkills([]).skills,[]);
for(const suffix of ['dist/index.js','dist/layout/adapters/cursor/index.js','dist/hooks/workspace.js','src/index.ts','package.json'])
  await assert.rejects(import('agent-hands/'+suffix),{code:'ERR_PACKAGE_PATH_NOT_EXPORTED'});`);
  const invalid = path.join(project,'malformed-config-value.json');
  write(invalid,'{"example-private-value": unsupported}');
  assert.throws(()=>hook('plan',invalid),error=>error.status===1 &&
    error.stderr.trim()==='Cannot read hook configuration as JSON' && !error.stdout);
  write(invalid,JSON.stringify({root:batch.root,target:'opencode',enabled:true,hooks:[]}));
  assert.throws(()=>hook('plan',invalid),error=>error.status===1 && /OpenCode uses plugins/.test(error.stderr));
  const outsideVoice = path.join(temp, label + '-voice');
  fs.mkdirSync(outsideVoice);
  inspectPackedVoice(project, outsideVoice);
  write(path.join(project,'consumer.mts'),`import {planLayout,applyLayout,createNavigation,createOutputWriter,artifactLayout,collectSubagents,prepareWorkspaceHooks,planWorkspaceHooks,inspectWorkspaceRegistration,migrateWorkspaceHookState,recoverWorkspaceHooks,type OutputMutations,type LayoutInput,type LayoutResult,type RepositoryResolution,type WorkspaceHookBatch,type WorkspaceHookResult,type WorkspaceHookReconciliation} from 'agent-hands';
const input: LayoutInput = {root:'/work',target:'cursor',rules:[],servers:[],subagents:[],skills:[]};
for(const target of ['cursor','codex'] as const){const result:Promise<LayoutResult>=applyLayout(planLayout({...input,target}));void result;}
const nav=createNavigation({root:input.root,routeHost:()=>({zone:'repos',gitlab:true})});
const repository:Promise<RepositoryResolution>=nav.resolve('example',{allowGroup:true});void repository;
const hooks:WorkspaceHookBatch={root:input.root,accountHome:'/home',stateLocation:'agents',selections:[{target:'codex',enabled:true,hooks:[]},{target:'cursor',enabled:true,hooks:[]}]};
const preview:WorkspaceHookResult=planWorkspaceHooks(hooks);void preview;
const registrations = prepareWorkspaceHooks(hooks).registrations.map(row => row.action);void registrations;
const artifacts=artifactLayout(['output'],{root:'/store',artifacts:'/store/bundles',renderer:1, trustedArtifacts:{path:'/store/bundles',dev:'1',ino:'2'}});
const writer=createOutputWriter(input.root,{files:{}},{artifacts});
const mutations:OutputMutations={write(){},remove(){},bind(){}};
writer.apply(undefined,undefined,mutations);collectSubagents([]);
const inspection=inspectWorkspaceRegistration({root:input.root,accountHome:'/home',marketplace:'example',plugin:'example'});
if(inspection.status==='current'){const fingerprint:string=inspection.fingerprint;void fingerprint;}
const reconcile:WorkspaceHookReconciliation={operationId:'fixture',evidence:[],documents:[{target:'codex',action:'accept'}]};
recoverWorkspaceHooks({root:input.root,targets:['codex'],stateLocation:'agents',reconcile});
migrateWorkspaceHookState({root:input.root,stateLocation:'default'});
// @ts-expect-error Only the two supported locations may be selected.
migrateWorkspaceHookState({root:input.root,stateLocation:'/tmp'});
// @ts-expect-error Commands are strings.
planWorkspaceHooks({root:input.root,target:'codex',enabled:true,hooks:[{owner:'test',event:'SessionStart',command:1}]});
// @ts-expect-error A targeted scan accepts namespace strings only.
nav.scan([4]);
// @ts-expect-error Unknown target must be rejected.
planLayout({...input,target:'unknown'});`);
  // Use an external compiler, resolving declarations only from the installed project.
  run(process.execPath,[path.join(source,'node_modules/typescript/bin/tsc'),'--ignoreConfig','--strict','--noEmit','--module','NodeNext','consumer.mts'],project);
  console.log(`${label}: CLI, root JavaScript, strict TypeScript and installed examples passed. Hooks: ${publication ? 'published, migrated, recovered and reconciled' : 'read-only API and refusal before writing'}`);
}
function checkLayoutRollback(project, node) {
  write(path.join(project,'fail-layout-state.mjs'), `import fs from 'node:fs';import path from 'node:path';import {syncBuiltinESMExports} from 'node:module';
const state=path.resolve(process.argv.at(-1));
const {openSync,writeFileSync,renameSync,linkSync,unlinkSync}=fs;
let lock;
fs.openSync=(file,...args)=>{const fd=openSync(file,...args);if(file===state+'.lock')lock=fd;return fd;};
fs.writeFileSync=(file,...args)=>{
  if(file===lock){
    if(process.env.AH_FAIL==='state')writeFileSync(state,'concurrent ownership');
    if(process.env.AH_CHANGE==='bytes')writeFileSync(process.env.AH_OUTPUT,'manual output');
    if(process.env.AH_CHANGE==='mode')fs.chmodSync(process.env.AH_OUTPUT,0o600);
    if(process.env.AH_CHANGE==='directory'){
      fs.rmSync(process.env.AH_OUTPUT,{recursive:true});
      writeFileSync(process.env.AH_OUTPUT,'replacement directory entry');
    }
    if(process.env.AH_FAIL==='write')throw Error('ownership write failed');
  }
  return writeFileSync(file,...args);
};
fs.renameSync=(from,to)=>{if(from===state+'.lock' && to===state && process.env.AH_FAIL==='publish')throw Error('ownership publish failed');return renameSync(from,to);};
fs.linkSync=(from,to)=>{
  if(from===state+'.lock' && to===state){
    if(process.env.AH_FAIL==='publish')throw Error('ownership publish failed');
    if(process.env.AH_FAIL==='race')writeFileSync(state,'concurrent ownership');
  }
  return linkSync(from,to);
};
fs.unlinkSync=(file)=>{
  if(file===state+'.lock' && process.env.AH_FAIL==='cleanup'){
    throw Object.assign(Error('synthetic cleanup failure'),{code:'EPERM'});
  }
  return unlinkSync(file);
};
syncBuiltinESMExports();`);
  for (const failure of ['write','publish']) {
    const root=path.join(project,`rollback-${failure}`);
    const config=path.join(project,`rollback-${failure}.json`);
    const state=path.join(project,`rollback-${failure}.state`);
    const source=path.join(project,`source-${failure}.md`);
    const retired=path.join(project,`retired-${failure}.md`);
    const skill=path.join(project,`rollback-${failure}-sources`,'sample');
    const extra=path.join(path.dirname(skill),'extra');
    const extraOutput=path.join(root,'.cursor/skills/extra');
    const helper=path.join(skill,'support.sh');
    const output=path.join(root,'.agents/rules/cursor/0001.md');
    const removed=path.join(root,'.agents/rules/cursor/0002.md');
    const copied=path.join(root,'.cursor/skills/sample/support.sh');
    fs.mkdirSync(root);
    fs.mkdirSync(skill,{recursive:true});
    fs.mkdirSync(extra);
    write(path.join(extra,'SKILL.md'),'---\nname: extra\ndescription: Synthetic directory witness.\n---\n');
    write(path.join(skill,'SKILL.md'),'---\nname: sample\ndescription: Synthetic rollback fixture.\n---\n');
    write(helper,'mode witness');
    write(source,'first');
    write(retired,'retire on update');
    const select=(rules,withExtra=false)=>write(config,JSON.stringify({root,target:'cursor',rules,
      skills:[{name:'sample',dirAbs:skill},...(withExtra ? [{name:'extra',dirAbs:extra}] : [])],servers:[],subagents:[]}));
    select([source,retired]);
    const args=['node_modules/agent-hands/bin/agent-hands.js','apply','--config',config,'--state',state];
    const inject=(kind, diagnostic, change, changedPath=output)=>assert.throws(()=>execFileSync(process.execPath,['--import','./fail-layout-state.mjs',...args],
      {cwd:project,env:{...env,AH_FAIL:kind,...(change && {AH_CHANGE:change,AH_OUTPUT:changedPath})},stdio:['ignore','pipe','pipe']}),
      error=>error.status===1 && error.stderr.toString().includes(diagnostic));
    const fail=()=>inject(failure,`ownership ${failure} failed`);
    if (failure==='write') {
      inject('write','.agents/rules/cursor/0001.md','bytes');
      assert.equal(read(output),'manual output');
      assert.equal(fs.existsSync(removed),false);
      assert.equal(fs.existsSync(state),false);
      fs.unlinkSync(output);
      for (const conflict of ['state','race']) {
        inject(conflict,'Ownership file changed during layout apply');
        assert.equal(read(state),'concurrent ownership');
        assert.equal(fs.existsSync(output),false);
        assert.equal(fs.existsSync(state+'.lock'),false);
        fs.unlinkSync(state);
      }
    }
    fail();
    for (const file of [state,state+'.lock',output,removed,copied]) assert.equal(fs.existsSync(file),false,file);
    fs.mkdirSync(path.dirname(output),{recursive:true});
    write(output,'first');
    assert.throws(()=>node(...args),{status:1});
    assert.equal(read(output),'first');
    assert.equal(fs.existsSync(state),false);
    fs.unlinkSync(output);
    if (failure==='publish') {
      inject('cleanup','Layout and ownership were published, but the ownership lock could not be removed');
      assert.equal(read(output),'first');
      const locked=fs.statSync(state+'.lock',{bigint:true});
      const published=fs.statSync(state,{bigint:true});
      assert.equal(locked.dev,published.dev);
      assert.equal(locked.ino,published.ino);
      assert.throws(()=>node(...args),{status:1});
      fs.unlinkSync(state+'.lock');
      assert.equal(fs.existsSync(state),true);
    }
    node(...args);
    const before=read(state), stateMode=fs.statSync(state).mode;
    if (process.platform!=='win32') { fs.chmodSync(output,0o640); fs.chmodSync(copied,0o640); fs.chmodSync(helper,0o755); }
    const mode=fs.statSync(output).mode;
    const removedMode=fs.statSync(removed).mode;
    const copiedMode=fs.statSync(copied).mode;
    write(source,'second');
    select([source]);
    fail();
    assert.equal(read(output),'first');
    assert.equal(fs.statSync(output).mode,mode);
    assert.equal(read(state),before);
    assert.equal(fs.statSync(state).mode,stateMode);
    assert.equal(read(removed),'retire on update');
    assert.equal(fs.statSync(removed).mode,removedMode);
    assert.equal(read(copied),'mode witness');
    assert.equal(fs.statSync(copied).mode,copiedMode);
    assert.equal(fs.existsSync(state+'.lock'),false);
    if (failure==='write') {
      inject('state','Ownership file changed during layout apply');
      assert.equal(read(state),'concurrent ownership');
      assert.equal(read(output),'first');
      assert.equal(read(removed),'retire on update');
      write(state,before);
      select([source],true);
      inject('write','Manual recovery required','directory',extraOutput);
      assert.equal(read(extraOutput),'replacement directory entry');
      assert.equal(read(output),'first');
      assert.equal(read(removed),'retire on update');
      assert.equal(read(state),before);
      fs.unlinkSync(extraOutput);
      select([source]);
      if (process.platform!=='win32') {
        inject('write','.agents/rules/cursor/0001.md','mode');
        assert.equal(read(output),'second');
        assert.equal(fs.statSync(output).mode & 0o777,0o600);
        assert.equal(read(state),before);
        write(output,'first');
        fs.chmodSync(output,mode);
      }
    }
    node(...args);
    assert.equal(read(output),'second');
    assert.equal(fs.existsSync(removed),false);
    if (process.platform!=='win32') assert.equal(fs.statSync(copied).mode & 0o111,0o111);
  }
}
try {
  const [pack]=JSON.parse(run('npm',['pack','--ignore-scripts','--json','--pack-destination',packed]));
  const files=pack.files.map(f=>f.path).sort();
  const expected=run('git',['ls-files','dist','bin','assets','profiles/my-voice/skills','profiles/my-voice/README.md','README.md','LICENSE','package.json','docs/reference/*.md','examples/hooks.mjs']).split('\n').sort();
  assert.deepEqual(files,expected);
  const archive=path.join(packed,pack.filename); smoke(archive,'tarball');
  const mirror=path.join(temp,'mirror.git');run('git',['init','--bare','-q',mirror]);
  run('git',['--git-dir',mirror,'fetch','--no-tags',source,sha]);
  run('git',['--git-dir',mirror,'update-ref','refs/heads/main',sha]);
  run('git',['--git-dir',mirror,'symbolic-ref','HEAD','refs/heads/main']);
  const tag='v'+version;run('git',['--git-dir',mirror,'update-ref','refs/tags/'+tag,sha]);
  assert.equal(run('git',['--git-dir',mirror,'rev-parse','refs/tags/'+tag]),sha);
  smoke('git+'+pathToFileURL(mirror).href+'#'+tag,'git');
  console.log(`Local mirror only: refs/tags/${tag} = ${sha}`);
  console.log(`Archive: ${files.length} files, SHA256 ${createHash('sha256').update(fs.readFileSync(archive)).digest('hex')}, npm integrity ${pack.integrity}`);
  if(packed!==temp) console.log(archive);
} finally { fs.rmSync(temp,{recursive:true,force:true}); }
