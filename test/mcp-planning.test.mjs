import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {applyLayout, LayoutMcpError, parseLayout, planLayout, readLayoutState,
  planSharedMcpLayout, stageSharedMcpLayout, readSharedMcpState, SharedMcpLayoutError} from 'agent-hands';
import {input,put,scratch} from './fixtures.mjs';
import {Writer} from '../dist/layout/writer.js';

const paths = {claude:'.mcp.json',cursor:'.cursor/mcp.json',codex:'.codex/config.toml',opencode:'opencode.json'};
const server = (name,command='node') => ({name,definition:{command}});
const bytes = file => fs.readFileSync(file,'utf8');
const state = changes => readLayoutState(JSON.parse(JSON.stringify(changes.state)));

for (const [target,rel] of Object.entries(paths)) test(`${target}: scoped MCP staging reconciles once without pruning installed resources`,async t=>{
  const dir=scratch(t), root=path.join(dir,'project'); fs.mkdirSync(root);
  const rule=put(dir,'rule.md','Selected rule');
  const installed=await applyLayout(planLayout(input(root,target,{scope:'resources',rules:[rule]})));
  const rulesPath=`.agents/rules/${target}/0001.md`;
  const plan=planLayout(input(root,target,{scope:'mcp',servers:[server('tool')]}));
  assert.deepEqual(plan.files.map(file=>file.path),[rel]);
  let staged;
  const first=await applyLayout(plan,installed.state,{stage(changes){
    staged=changes; changes.assertCurrent();
    assert.deepEqual(changes.writes.map(file=>[file.path,file.secure]),[[rel,true]]);
    assert.deepEqual(changes.removes,[]);
    assert.equal(fs.existsSync(path.join(root,rel)),false);
    assert.ok(state(changes).files[rulesPath]);
  }});
  assert.equal(fs.existsSync(path.join(root,rel)),false);
  assert.deepEqual(first.state,staged.state);
  const actual=await applyLayout(plan,installed.state);
  assert.deepEqual(actual.state,first.state);
  assert.deepEqual(await applyLayout(plan,actual.state), {state:actual.state,written:[],updated:[],removed:[],diagnostics:[]});
  const retirement=planLayout(input(root,target,{scope:'mcp'}));
  await applyLayout(retirement,actual.state,{stage:changes=>assert.deepEqual(changes.removes,[rel])});
  await applyLayout(retirement,actual.state);
  assert.equal(bytes(path.join(root,rulesPath)),'Selected rule');
  assert.equal(fs.existsSync(path.join(root,rel)),false);
});

for (const [target,rel] of Object.entries(paths)) test(`${target}: replace emits an empty config and refuses an unowned document before staging`,async t=>{
  const root=scratch(t), file=put(root,rel,'manual');
  const plan=planLayout(input(root,target,{scope:'mcp',mcp:{mode:'replace',emitEmpty:true}}));
  assert.deepEqual(plan.files.map(entry=>entry.path),[rel]);
  await assert.rejects(applyLayout(plan,undefined,{stage:()=>assert.fail('called before preflight')}),/Output conflict/);
  assert.equal(bytes(file),'manual');
  fs.unlinkSync(file);
  const result=await applyLayout(plan);
  assert.deepEqual(Object.keys(result.state.files),[rel]);
  assert.deepEqual(result.state.serverKeys,{});
});

for (const target of ['claude','cursor','opencode']) test(`${target}: adopt-identical preserves differing foreign entries with structured diagnostics`,async t=>{
  const root=scratch(t), rel=paths[target];
  const join=servers=>target==='opencode'?{mcp:{servers,option:true},$schema:'custom'}:{mcpServers:servers,option:true};
  const native=command=>target==='opencode'?{type:'local',command:[command]}:{command};
  const file=put(root,rel,JSON.stringify(join({same:native('node'),foreign:native('manual')})));
  const plan=planLayout(input(root,target,{scope:'mcp',mcp:{unowned:'adopt-identical',compatibility:'report'},servers:[server('same'),server('foreign'),server('new')]}));
  const result=await applyLayout(plan);
  assert.deepEqual(Object.keys(result.state.serverKeys[rel]).sort(),['new','same']);
  assert.deepEqual(result.diagnostics,[{code:'foreign-server',server:'foreign',path:rel,target}]);
  assert.deepEqual(JSON.parse(bytes(file)),join({same:native('node'),foreign:native('manual'),new:native('node')}));
  const current=bytes(file);
  await applyLayout(plan,result.state,{stage:changes=>assert.deepEqual(changes.writes,[])});
  assert.equal(bytes(file),current);
});

for (const target of ['claude','cursor']) test(`${target}: report mode preserves canonical JSON without guessing a transport`,t=>{
  const root=scratch(t), servers=[
    {name:'metadata-only',definition:{type:'elsewhere',access:{groups:['demo']}}},
    {name:'canonical',definition:{command:'node',headers:{mixed:'literal'},args:['${ARG}']}},
  ];
  const plan=planLayout(input(root,target,{scope:'mcp',mcp:{compatibility:'report'},servers}));
  assert.deepEqual(JSON.parse(plan.files[0].content).mcpServers,Object.fromEntries(servers.map(server=>[server.name,server.definition])));
  assert.deepEqual(plan.diagnostics,[]);
  assert.throws(()=>planLayout(input(root,target,{servers})),TypeError);
  const unsafe={name:'unknown',definition:{setting:{toJSON(){throw new Error('invoked')}}}};
  assert.throws(()=>planLayout(input(root,target,{mcp:{compatibility:'report'},servers:[unsafe]})),/Expected an object/);
});

test('staged preflight resists destination drift, and a receiver failure causes no second write',async t=>{
  const root=scratch(t), file=put(root,'.mcp.json','{"mcpServers":{"manual":{"command":"keep"}}}\n');
  const before=bytes(file), plan=planLayout(input(root,'claude',{scope:'mcp',servers:[server('tool')]}));
  let invalidate;
  await assert.rejects(applyLayout(plan,undefined,{stage:changes=>{
    assert.equal(changes.writes.length,1); invalidate=changes.assertCurrent;
    throw new Error('receiver transaction refused');
  }}),/receiver transaction refused/);
  assert.equal(bytes(file),before);
  fs.appendFileSync(file,'\n');
  assert.throws(invalidate,/Stale output: .mcp.json/);
});

test('a receiver can roll back staged MCP bytes and its own state in a single transaction',async t=>{
  const root=scratch(t), rel='.mcp.json', file=put(root,rel,'{"other":true}\n');
  const marker=put(root,'ownership.json','previous');
  const plan=planLayout(input(root,'claude',{scope:'mcp',servers:[server('tool')]}));
  await assert.rejects(applyLayout(plan,undefined,{stage:async changes=>{
    assert.equal(changes.writes.length,1);
    const writer=new Writer(root,{files:{}});
    const atomic={paths:new Set(changes.writes.filter(file=>file.secure).map(file=>file.path)),restoreOriginalMode:true};
    for(const patch of changes.writes) writer.stage(patch.path,patch.content,{adopt:true});
    writer.stage('ownership.json',JSON.stringify(changes.state),{adopt:true});
    await writer.transaction([],async()=>{
      writer.apply(changes.assertCurrent,atomic);
      assert.deepEqual(JSON.parse(bytes(file)),{other:true,mcpServers:{tool:{command:'node'}}});
      assert.ok(JSON.parse(bytes(marker)).serverKeys[rel].tool);
      throw new Error('late receiver failure');
    },{atomic});
  }}),/late receiver failure/);
  assert.equal(bytes(file),'{"other":true}\n');
  assert.equal(bytes(marker),'previous');
});

test('flat legacy key ownership retires only documents emptied by verified keys',async t=>{
  const root=scratch(t), rel='.mcp.json';
  const selected=planLayout(input(root,'claude',{scope:'mcp',servers:[server('old')]}));
  const previous={files:{},serverKeys:{[rel]:selected.mcpFingerprints.current}};
  const prune=planLayout(input(root,'claude',{scope:'mcp',mcp:{compatibility:'report',removeEmpty:'owned-keys'}}));
  for (const [document,removed] of [
    [{mcpServers:{old:{command:'node'}}},true],
    [{mcpServers:{}},false],
    [{mcpServers:{old:{command:'node'}},manual:true},false],
    [{mcpServers:{old:{command:'node'},manual:{command:'keep'}}},false],
  ]) {
    const file=put(root,rel,JSON.stringify(document));
    assert.deepEqual((await applyLayout(prune,previous)).removed,removed?[rel]:[]);
    if (!removed) assert.equal(fs.existsSync(file),true);
  }
  const file=put(root,rel,'{broken');
  await assert.rejects(applyLayout(prune,undefined,{stage:()=>assert.fail()}),e=>e instanceof LayoutMcpError && e.diagnostic.code==='invalid-document');
  assert.equal(bytes(file),'{broken');
});

test('rejects invalid JavaScript policy, path, callbacks, and prepared data rather than coercing them',async t=>{
  const root=scratch(t), base=input(root,'cursor');
  for (const options of [{scope:null},{rulesMode:[]},{mcp:{emitEmpty:'yes'}},{mcp:{unknown:0}},{mcp:{comments:['line']}},{mcp:{resetInheritedAgents:true}},{mcp:{unowned:'overwrite'}},{servers:[{...server('tool'),placeholders:null}]}]) {
    assert.throws(()=>parseLayout({...base,...options}),TypeError);
  }
  await assert.rejects(applyLayout(planLayout(base),undefined,{stage:'not callable'}),TypeError);
});

test('rule selection preserves candidate order without reading or replacing installed rule bytes',async t=>{
  const root=scratch(t), a=put(root,'a.md','First'), b=put(root,'b.md','Last');
  const rules=[{path:b,optional:true},{path:path.join(root,'missing.md'),optional:true},a];
  const base=input(root,'cursor',{scope:'resources',rules});
  const copy=planLayout(base);
  const initial=await applyLayout(copy);
  assert.deepEqual(copy.rules,[b,a]);
  assert.deepEqual(copy.files.map(file=>file.path),['.agents/rules/cursor/0001.md','.agents/rules/cursor/0002.md']);
  const pick=planLayout({...base,rulesMode:'select'});
  assert.deepEqual(pick.rules,[b,a]);
  assert.deepEqual(pick.files,[]);
  fs.writeFileSync(b,'Changed source after selection');
  const after=await applyLayout(pick,initial.state);
  assert.deepEqual(after.state,initial.state);
  assert.equal(bytes(path.join(root,'.agents/rules/cursor/0001.md')),'Last');
  assert.throws(()=>planLayout({...base,rules:[{path:'relative',optional:true}]}),/absolute rule/);
  assert.throws(()=>planLayout({...base,rules:[{path:a,optional:1}]}),/optional rule flag/);
  assert.throws(()=>planLayout({...base,rules:[path.join(root,'missing.md')]}),/regular rule/);
});

test('select and copy reject existing nonregular rules even when optional',t=>{
  const root=scratch(t), file=put(root,'rule.md','Rule');
  const symlink=path.join(root,'linked.md'), dangling=path.join(root,'dangling.md');
  fs.symlinkSync(file,symlink,'file');
  fs.symlinkSync(path.join(root,'missing.md'),dangling,'file');
  for (const rulesMode of ['select','copy']) {
    for (const rule of [root,symlink,dangling]) {
      for (const optional of [false,true]) {
        assert.throws(()=>planLayout(input(root,'cursor',{rulesMode,rules:[{path:rule,optional}]})),/regular rule/);
      }
    }
  }
});

test('shared MCP transfers only proven Claude keys and can retire them without a harness',async t=>{
  const root=scratch(t), rel='.mcp.json', file=put(root,rel,'{"option":true,"mcpServers":{"mine":{"command":"manual"}}}');
  const rule=put(root,'input.md','Selected rule');
  const resource=await applyLayout(planLayout(input(root,'claude',{scope:'resources',rules:[rule]})));
  const servers=[server('one'),server('two')];
  const legacy=await applyLayout(planLayout(input(root,'claude',{scope:'mcp',servers})),resource.state);
  const old=structuredClone(legacy.state), before=bytes(file);
  const stage=(servers,previous)=>stageSharedMcpLayout(planSharedMcpLayout({root,servers}),previous);
  const migration=await stage(servers,{kind:'legacy-claude',state:legacy.state});
  assert.deepEqual(migration.state,{version:1,target:'shared-mcp',created:false,serverKeys:old.serverKeys[rel]});
  assert.deepEqual(migration.remainingClaudeState,resource.state);
  assert.deepEqual(legacy.state,old);
  assert.deepEqual(migration.writes,[]);
  assert.equal(bytes(file),before);
  const previous={kind:'current',state:readSharedMcpState(JSON.parse(JSON.stringify(migration.state)))};
  assert.deepEqual((await stage(servers,previous)).writes,[]);
  const subset=await stage([server('two','updated')],previous);
  subset.assertCurrent();
  assert.equal(subset.writes[0].secure,true);
  fs.writeFileSync(file,subset.writes[0].content);
  const empty=await stage([],{kind:'current',state:subset.state});
  assert.deepEqual(JSON.parse(empty.writes[0].content),{option:true,mcpServers:{mine:{command:'manual'}}});
  assert.deepEqual(empty.state.serverKeys,{});
});

test('shared MCP refuses disputed receipts and edited keys even when report mode requests the disk value',async t=>{
  const root=scratch(t), rel='.mcp.json', file=put(root,rel,'{"mcpServers":{"tool":{"command":"private-value"}}}');
  const before=bytes(file), mode=fs.statSync(file).mode, servers=[server('tool','private-value')];
  const plan=planSharedMcpLayout({root,servers,mcp:{compatibility:'report'}});
  const hash='0'.repeat(64), stale={files:{},serverKeys:{[rel]:{tool:hash}}};
  const current={version:1,target:'shared-mcp',created:true,serverKeys:{tool:hash}};
  const cases=[
    [{kind:'current',state:current},'edited-server'],
    [{kind:'legacy-claude',state:stale},'edited-server'],
    [{kind:'legacy-claude',state:{files:{}},unprovenNames:['tool']},'ownership-conflict'],
    [{kind:'legacy-claude',state:{files:{[rel]:hash}}},'ownership-conflict'],
    [{kind:'legacy-claude',state:{files:{['./'+rel]:hash}}},'ownership-conflict'],
    [{kind:'legacy-claude',state:{files:{},target:'cursor'}},'ownership-conflict'],
    [{kind:'legacy-claude',state:{files:{},target:'claude',serverKeys:{'opencode.json':{}}}},'invalid-ownership'],
    [{kind:'empty',state:current},'invalid-ownership'],
    [{kind:'current',state:current,legacy:stale},'invalid-ownership'],
    [{kind:'empty'},'foreign-server'],
  ];
  for (const [previous,code] of cases) {
    const receipt=structuredClone(previous);
    await assert.rejects(stageSharedMcpLayout(plan,previous),sharedFailure(code));
    assert.deepEqual(previous,receipt);
    assert.equal(bytes(file),before);
    assert.equal(fs.statSync(file).mode,mode);
  }
  const changes=await stageSharedMcpLayout(planSharedMcpLayout({root,servers,mcp:{unowned:'preserve'}}),{kind:'empty'});
  assert.deepEqual(changes.writes,[]);
  assert.deepEqual(changes.state,{version:1,target:'shared-mcp',created:false,serverKeys:{}});
  assert.deepEqual(changes.diagnostics,[{code:'foreign-server',target:'shared-mcp',path:rel,server:'tool'}]);
  const missing=await stageSharedMcpLayout(planSharedMcpLayout({root,servers:[]}),
    {kind:'legacy-claude',state:{files:{},serverKeys:{[rel]:{gone:hash}}},unprovenNames:['also-gone']});
  assert.deepEqual(missing.state,changes.state);
  assert.deepEqual(missing.writes,[]);
});

function sharedFailure(code) {
  return error=>error instanceof SharedMcpLayoutError && error.diagnostic.code===code &&
    error.diagnostic.path==='.mcp.json' && error.diagnostic.target==='shared-mcp' &&
    ![error.message,JSON.stringify(error.diagnostic)].some(text=>text.includes('private-value'));
}

test('shared MCP rejects malformed documents and detects path, bytes and mode drift before publication',async t=>{
  const root=scratch(t), rel='.mcp.json', previous={kind:'empty'};
  const plan=()=>planSharedMcpLayout({root,servers:[]});
  const absent=plan(), file=put(root,rel,'{}');
  await assert.rejects(stageSharedMcpLayout(absent,previous),sharedFailure('stale-output'));
  for (const invalid of ['{"private-value":','null','[]','{"mcpServers":false}',
    '{"x":0,"x":1}', '{"x":9007199254740993}', '{"x":1e400}']) {
    fs.writeFileSync(file,invalid);
    await assert.rejects(stageSharedMcpLayout(plan(),previous),sharedFailure('invalid-document'));
    assert.equal(bytes(file),invalid);
  }
  fs.writeFileSync(file,'{}');
  const changes=await stageSharedMcpLayout(plan(),previous);
  fs.appendFileSync(file,' ');
  assert.throws(changes.assertCurrent,sharedFailure('stale-output'));
  if (process.platform!=='win32') {
    const next=await stageSharedMcpLayout(plan(),previous);
    fs.chmodSync(file,fs.statSync(file).mode ^ 0o100);
    assert.throws(next.assertCurrent,sharedFailure('stale-output'));
  }
  const next=await stageSharedMcpLayout(plan(),previous);
  fs.unlinkSync(file);
  fs.symlinkSync(put(root,'foreign','private-value'),file,'file');
  assert.throws(next.assertCurrent,sharedFailure('stale-output'));
  assert.throws(plan,sharedFailure('invalid-document'));
});

test('shared MCP creation, empty emission and verified removal carry their own receipt',async t=>{
  const root=scratch(t), file=path.join(root,'.mcp.json');
  const stage=(servers,mcp,previous)=>stageSharedMcpLayout(planSharedMcpLayout({root,servers,mcp}),previous);
  const first=await stage([],{emitEmpty:true},{kind:'empty'});
  assert.equal(first.state.created,true);
  fs.writeFileSync(file,first.writes[0].content);
  const current={kind:'current',state:first.state};
  const repeat=await stage([],{emitEmpty:true},current);
  assert.deepEqual([repeat.state,repeat.writes,repeat.removes],[first.state,[],[]]);
  assert.deepEqual((await stage([],{},current)).removes,['.mcp.json']);
  assert.deepEqual((await stage([],{removeEmpty:'keep'},current)).removes,[]);
  const add=await stage([server('tool')],{},{kind:'empty'});
  assert.equal(add.state.created,false);
  fs.writeFileSync(file,add.writes[0].content);
  assert.deepEqual((await stage([],{removeEmpty:'owned-keys'},{kind:'current',state:add.state})).removes,['.mcp.json']);
  fs.unlinkSync(file);
  const absent=await stage([],{},current);
  assert.deepEqual([absent.state.created,absent.writes,absent.removes],[false,[],[]]);
});

test('caller rolls back the first shared MCP write before publishing either receipt',async t=>{
  const root=scratch(t), rel='.mcp.json';
  const legacy=await applyLayout(planLayout(input(root,'claude',{servers:[server('one')]})));
  const file=path.join(root,rel), old=put(root,'legacy.json',JSON.stringify(legacy.state)), shared=path.join(root,'shared.json');
  const original=bytes(file), mode=fs.statSync(file).mode;
  const changes=await stageSharedMcpLayout(planSharedMcpLayout({root,servers:[server('two')]}),{kind:'legacy-claude',state:legacy.state});
  assert.equal(changes.state.created,true);
  const writer=new Writer(root,{files:{}});
  writer.stage(rel,changes.writes[0].content,{adopt:true});
  const atomic={paths:new Set([rel]),restoreOriginalMode:true};
  await assert.rejects(writer.transaction([],async()=>{
    writer.apply(changes.assertCurrent,atomic);
    assert.deepEqual(JSON.parse(bytes(file)),{mcpServers:{two:{command:'node'}}});
    throw new Error('interrupted after document write');
  },{atomic}),/interrupted after document write/);
  assert.equal(bytes(file),original);
  assert.equal(fs.statSync(file).mode,mode);
  assert.equal(bytes(old),JSON.stringify(legacy.state));
  assert.equal(fs.existsSync(shared),false);
});

test('shared MCP rejects parent segments before staging',t=>{
  const root=scratch(t), child=path.join(root,'child');
  fs.mkdirSync(child);
  const original='{"option":true}';
  const file=put(root,'.mcp.json',original);
  for (const suffix of ['..', '../.', '../child']) {
    assert.throws(()=>planSharedMcpLayout({root:child+path.sep+suffix,servers:[]}),sharedFailure('invalid-document'));
  }
  const dotted=path.join(root,'child..example');
  fs.mkdirSync(dotted);
  assert.equal(planSharedMcpLayout({root:dotted,servers:[]}).root,fs.realpathSync.native(dotted));
  assert.equal(bytes(file),original);
});

test('shared MCP publishes relative to the physical root and rechecks the supplied directory',async t=>{
  const dir=scratch(t), alias=path.join(dir,'alias'), parent=path.join(dir,'parent');
  const workspace=path.join(parent,'project');
  fs.mkdirSync(workspace,{recursive:true});
  fs.symlinkSync(parent,alias,'junction');
  const plan=planSharedMcpLayout({root:path.join(alias,'project'),servers:[server('one')]});
  assert.equal(plan.root,fs.realpathSync.native(workspace));
  const changes=await stageSharedMcpLayout(plan,{kind:'empty'});
  assert.deepEqual(changes.writes.map(write=>write.path),['.mcp.json']);
  changes.assertCurrent();
  fs.writeFileSync(path.join(plan.root,changes.writes[0].path),changes.writes[0].content,{mode:0o600});
  assert.deepEqual(JSON.parse(bytes(path.join(workspace,'.mcp.json'))),{mcpServers:{one:{command:'node'}}});
  const repeat=await stageSharedMcpLayout(planSharedMcpLayout({root:path.join(alias,'project'),servers:[server('one')]}),
    {kind:'current',state:changes.state});
  assert.deepEqual(repeat.writes,[]);
  fs.renameSync(alias,path.join(dir,'old-alias'));
  assert.throws(repeat.assertCurrent,sharedFailure('stale-output'));
});

test('shared MCP validates targetless receipts as Claude and preserves their original shape',async t=>{
  const root=scratch(t), rel='.mcp.json', file=put(root,rel,'{"mcpServers":{"one":{"command":"node"}}}');
  const servers=[server('one')], native=planLayout(input(root,'claude',{scope:'mcp',servers}));
  const keys={[rel]:native.mcpFingerprints.current};
  const files={'.claude/skills/sample/SKILL.md':'0'.repeat(64)};
  const plan=planSharedMcpLayout({root,servers});
  for (const foreign of [{serverKeys:{...keys,'opencode.json':{}}},{serverKeys:{...keys,'.cursor/mcp.json':{}}},
    {serverKeys:keys,agentResets:['demo']},{serverKeys:keys,files:{[path.join(root,'sample')]:keys[rel].one}}]) {
    const state={files,...foreign}, original=structuredClone(state), before=bytes(file);
    await assert.rejects(stageSharedMcpLayout(plan,{kind:'legacy-claude',state}),sharedFailure('invalid-ownership'));
    assert.equal(bytes(file),before);
    assert.deepEqual(state,original);
  }
  const state={files,serverKeys:keys};
  const migrated=await stageSharedMcpLayout(plan,{kind:'legacy-claude',state});
  assert.deepEqual(migrated.writes,[]);
  assert.deepEqual(migrated.state.serverKeys,keys[rel]);
  assert.deepEqual(migrated.remainingClaudeState,{files,serverKeys:{}});
  await applyLayout(planLayout(input(root,'claude',{scope:'mcp'})),migrated.remainingClaudeState,{stage:changes=>{
    assert.deepEqual([changes.writes,changes.removes],[[],[]]);
    assert.deepEqual(changes.state.files,files);
  }});
});

test('shared MCP preserves signed zero in foreign JSON by refusing a lossy merge',async t=>{
  const root=scratch(t), servers=[server('one')], previous={kind:'empty'};
  for (const token of ['-0','-0.00','-0e5']) {
    const before='{"foreign":{"values":['+token+']}}', file=put(root,'.mcp.json',before);
    assert.ok(Object.is(JSON.parse(before).foreign.values[0],-0));
    await assert.rejects(stageSharedMcpLayout(planSharedMcpLayout({root,servers}),previous),sharedFailure('invalid-document'));
    assert.equal(bytes(file),before);
  }
  put(root,'.mcp.json','{"foreign":{"values":[0,-0.5]}}');
  const changes=await stageSharedMcpLayout(planSharedMcpLayout({root,servers}),previous);
  assert.deepEqual(JSON.parse(changes.writes[0].content).foreign,{values:[0,-0.5]});
});

test('shared MCP refuses a linked legacy resource before migration and rechecks it before publication',async t=>{
  const root=scratch(t), rule=put(root,'input.md','Selected rule');
  const native=planLayout(input(root,'claude',{rules:[rule],servers:[server('one')]}));
  const {state}=await applyLayout(native);
  const document=path.join(root,'.mcp.json'), before=fs.readFileSync(document);
  const old=JSON.stringify(state), receipt=put(root,'legacy.json',old);
  const previous={kind:'legacy-claude',state};
  const plan=planSharedMcpLayout({root,servers:[server('two')]});
  const changes=await stageSharedMcpLayout(plan,previous);
  assert.deepEqual(changes.writes.map(write=>write.path),['.mcp.json']);
  changes.assertCurrent();

  const resource=path.join(root,'.agents/rules/claude');
  const saved=path.join(root,'saved-rules');
  fs.renameSync(resource,saved);
  fs.symlinkSync(saved,resource,'junction');
  await assert.rejects(stageSharedMcpLayout(plan,previous),sharedFailure('invalid-ownership'));
  assert.throws(changes.assertCurrent,sharedFailure('stale-output'));
  assert.deepEqual(fs.readFileSync(document),before);
  assert.equal(bytes(receipt),old);
  assert.deepEqual(state,JSON.parse(old));
  assert.equal(bytes(path.join(resource,'0001.md')),'Selected rule');
});
