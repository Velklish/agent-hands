import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import {execFileSync, spawnSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {syncBuiltinESMExports} from 'node:module';
import {parse} from 'acorn';
import {scratch,put,input} from './fixtures.mjs';
import {applyLayout,createLayoutAdapterRegistry,planLayout,readLayoutState} from 'agent-hands';

const targets = ['claude','cursor','codex','opencode'];
const nativeOutput = {
  claude: { agent: '.md', mcp: '.mcp.json', perKey: true },
  cursor: { agent: '.md', mcp: '.cursor/mcp.json', perKey: true },
  codex: { agent: '.toml', mcp: '.codex/config.toml', perKey: false },
  opencode: { agent: '.md', mcp: 'opencode.json', perKey: true },
};
function graph(root, entry, target) {
  const seen = new Set();
  const adapters = path.join(root,'layout/adapters') + path.sep;
  function visit(file) {
    if (seen.has(file)) return;
    seen.add(file);
    const tree = parse(fs.readFileSync(file,'utf8'), {ecmaVersion:'latest',sourceType:'module'});
    function walk(node) {
      if (!node || typeof node !== 'object') return;
      const edge = ['ImportExpression','ImportDeclaration','ExportAllDeclaration','ExportNamedDeclaration'].includes(node.type) ? node.source
        : node.type === 'CallExpression' && ['load','require'].includes(node.callee?.name) ? node.arguments[0] : null;
      if (edge) {
        const spec = edge.value;
        assert.equal(typeof spec,'string','computed import');
        if (spec.startsWith('node:') || spec === 'yaml' || spec === 'smol-toml') return;
        const dep = path.resolve(path.dirname(file),spec);
        assert.ok(spec.startsWith('.') && dep.startsWith(root + path.sep),'outside runtime');
        if (target && dep.startsWith(adapters)) assert.ok(dep.startsWith(path.join(adapters,target) + path.sep),'sibling import');
        visit(dep);
      }
      Object.values(node).forEach(walk);
    }
    walk(tree);
  }
  visit(path.join(root,entry));
}

test('emitted facade graph stays within runtime', () => {
  const root = path.resolve('dist');
  graph(root,'index.js');
  graph(root,'layout/artifacts.js');
  graph(root,'layout/adapters/codex/transports.js','codex');
});

test('emitted Git and adapter helpers remain module-local', async () => {
  const exported = [];
  for (const [file,names] of [
    ['git/address',['barePath']],
    ['git/layout',['SKIP_DIRS','nsSegments']],
    ['git/fresh',['defaultBranch']],
    ['layout/adapters/claude/index',['transpileClaude']],
    ['layout/adapters/cursor/index',['transpileCursor']],
    ['layout/adapters/codex/index',['transpileCodex']],
    ['layout/adapters/opencode/index',['transpileOpencode']],
  ]) {
    const module = await import(`../dist/${file}.js`);
    exported.push(...names.filter(name => Object.hasOwn(module,name)));
  }
  assert.deepEqual(exported,[]);
});

test('emitted import guard rejects computed imports, side-effect imports and re-exports', t => {
  const root = scratch(t);
  for (const [source,reason] of [
    ['import(name);', /computed import/],
    ["import '../outside.js';", /outside runtime/],
    ["export * from '../outside.js';", /outside runtime/],
  ]) {
    put(root,'index.js',source);
    assert.throws(() => graph(root,'index.js'),reason);
  }
});

function snapshot(root) {
  return Object.fromEntries(fs.readdirSync(root,{recursive:true}).sort().map(rel => {
    const file = path.join(root,rel);
    const stat = fs.lstatSync(file);
    return [rel, {mode:stat.mode, bytes:stat.isDirectory() ? null : stat.isSymbolicLink() ? fs.readlinkSync(file) : fs.readFileSync(file).toString('base64')}];
  }));
}

function isolatedPackage(dir, target) {
  const distribution = path.join(dir,'node_modules','agent-hands');
  const lib = path.join(distribution,'dist'), sourceDist = path.resolve('dist');
  fs.mkdirSync(distribution,{recursive:true});
  fs.copyFileSync('package.json',path.join(distribution,'package.json'));
  fs.cpSync(sourceDist,lib,{recursive:true,filter:file => {
    const [layout, adapters, name, entry] = path.relative(sourceDist,file).split(path.sep);
    return layout !== 'layout' || adapters !== 'adapters' || !entry || name === target || entry === 'descriptor.js';
  }});
  for (const dependency of ['yaml','smol-toml']) fs.symlinkSync(path.resolve('node_modules',dependency),path.join(dir,'node_modules',dependency),process.platform === 'win32' ? 'junction' : 'dir');
  return lib;
}

for (const target of targets) test(`${target}: package root applies with all sibling modules absent and preserves all three neighbors`, async t => {
  const dir = scratch(t), root = path.join(dir,'workspace'), lib = isolatedPackage(dir,target);
  fs.mkdirSync(root);
  const siblings = targets.filter(other => other !== target);
  for (const other of siblings) assert.deepEqual(fs.readdirSync(path.join(lib,'layout','adapters',other)),['descriptor.js']);
  graph(lib,`layout/adapters/${target}/index.js`,target);

  const selection = harness => {
    const name = `verify-${harness}`, source = path.join(dir,'inputs',name);
    put(source,'SKILL.md',`---\nname: ${name}\ndescription: Check the layout\n---\nCheck it.\n`);
    put(source,'refs/guide.md',`Supporting bytes for ${harness}\n`);
    const rule = put(dir,`inputs/${name}.md`,`Rule for ${harness}\n`);
    return input(root,harness,{skills:[{name,dirAbs:source}],rules:[rule],
      subagents:[{name,description:'Checks changes',prompt:'Read the diff.',tools:['read']}],
      servers:[{name:'tool',definition:{command:'node',args:['serve.mjs']}}]});
  };
  const foreign = [];
  for (const other of siblings) {
    const {state} = await applyLayout(planLayout(selection(other)));
    const file = put(dir,`ownership/${other}.json`,JSON.stringify(state));
    foreign.push({state,file,before:fs.readFileSync(file,'utf8')});
  }
  const ownership = path.join(dir,'ownership');
  const foreignOwnership = snapshot(ownership);
  const before = snapshot(root);
  const plan = selection(target);
  const {agent,mcp,perKey} = nativeOutput[target];
  const name = `verify-${target}`;
  const resources = [`.${target}/skills/${name}/SKILL.md`, `.${target}/skills/${name}/refs/guide.md`,
    `.${target}/agents/${name}${agent}`, `.agents/rules/${target}/0001.md`];
  const expectedOwnFiles = [...resources,mcp].sort();
  const ownPaths = new Set(expectedOwnFiles.map(file => path.normalize(file)));
  for (const own of [...ownPaths]) {
    for (let parent = path.dirname(own); parent !== '.'; parent = path.dirname(parent)) {
      if (!Object.hasOwn(before,parent)) ownPaths.add(parent);
    }
  }
  const witness = path.join(dir,'selected-state.json');
  const script = put(dir,'apply.mjs',`
    import {layoutAdapterRegistry, planLayout, applyLayout, readLayoutState, planSharedMcpLayout, stageSharedMcpLayout} from 'agent-hands';
    import assert from 'node:assert/strict';
    import {readFileSync,writeFileSync} from 'node:fs';
    const shared = planSharedMcpLayout({root:${JSON.stringify(root)},servers:[]});
    const staged = await stageSharedMcpLayout(shared,{kind:'empty'});
    assert.deepEqual([staged.writes,staged.removes,staged.state.target],[[],[],'shared-mcp']);
    const prune = process.argv[2] === 'prune';
    const plan = planLayout(prune ? ${JSON.stringify(input(root,target))} : ${JSON.stringify(plan)});
    assert.deepEqual(plan.files.map(file => file.path).sort(), prune ? [] : ${JSON.stringify(expectedOwnFiles)}, 'unexpected planned paths');
    assert.deepEqual(layoutAdapterRegistry.list().map(row => row.target).sort(), ${JSON.stringify([...targets].sort())});
    assert.equal(layoutAdapterRegistry.get(${JSON.stringify(target)}).configPath, ${JSON.stringify(mcp)});
    const receipt = prune ? JSON.parse(readFileSync(${JSON.stringify(witness)},'utf8')) : undefined;
    if (receipt) delete receipt.target;
    const previous = receipt ? readLayoutState(receipt) : undefined;
    const result = await applyLayout(plan,previous);
    writeFileSync(${JSON.stringify(witness)},JSON.stringify(result.state));
  `);
  const checkForeign = () => {
    const after = snapshot(root);
    assert.deepEqual(Object.fromEntries(Object.entries(after).filter(([rel]) => !ownPaths.has(rel))),before,'foreign output changed');
    assert.deepEqual(snapshot(ownership),foreignOwnership,'foreign ownership changed');
  };
  execFileSync(process.execPath,[script,'apply'],{cwd:dir});
  checkForeign();
  for (const file of expectedOwnFiles) assert.ok(fs.lstatSync(path.join(root,file)).isFile(),file);
  const state = JSON.parse(fs.readFileSync(witness,'utf8'));
  assert.equal(state.target,target);
  assert.deepEqual(Object.keys(state.files).sort(), (perKey ? resources : expectedOwnFiles).slice().sort());
  assert.deepEqual(Object.keys(state.serverKeys), perKey ? [mcp] : []);
  assert.equal(Object.hasOwn(state,'mcpKeyAddresses'),false);
  if (perKey) assert.deepEqual(Object.keys(state.serverKeys[mcp]), ['tool']);
  assert.deepEqual(state.createdMcp, perKey ? [mcp] : []);

  execFileSync(process.execPath,[script,'prune'],{cwd:dir});
  checkForeign();
  for (const file of expectedOwnFiles) assert.equal(fs.existsSync(path.join(root,file)),false,file);
  assert.deepEqual(JSON.parse(fs.readFileSync(witness,'utf8')),{target,files:{},serverKeys:{},createdMcp:[]});

  for (const {state,file,before: bytes} of foreign) {
    await assert.rejects(applyLayout(planLayout(input(root,target)),state),/Ownership belongs/);
    for (const [rel,hash] of Object.entries(state.files)) await assert.rejects(applyLayout(planLayout(input(root,target)),{files:{[rel]:hash}}),/Invalid ownership path/);
    assert.equal(fs.readFileSync(file,'utf8'),bytes);
  }
  checkForeign();

  const engine = path.join(lib,'layout','engine.js');
  const original = fs.readFileSync(engine,'utf8');
  const extraPath = `.agents/rules/${siblings[0]}/unexpected-planned.md`;
  const stageAnchor = 'stageContent({ stage:';
  assert.ok(original.includes(stageAnchor));
  fs.writeFileSync(engine,original.replace(stageAnchor,`stage(${JSON.stringify(extraPath)}, 'foreign planned output');\n    ${stageAnchor}`));
  try {
    const wrongPlan = spawnSync(process.execPath,[script,'apply'],{cwd:dir,encoding:'utf8'});
    assert.equal(wrongPlan.status,1);
    assert.match(wrongPlan.stderr,/unexpected planned paths/);
    assert.ok(wrongPlan.stderr.includes(extraPath),wrongPlan.stderr);
    checkForeign();
    t.diagnostic(`Planned foreign path ${extraPath} rejected before apply (child exit ${wrongPlan.status})`);
  } finally {
    fs.writeFileSync(engine,original);
  }

  const adapter = path.join(lib,'layout','adapters',target,'index.js');
  fs.appendFileSync(adapter,`\nimport '../${siblings[0]}/index.js';\n`);
  assert.throws(() => graph(lib,`layout/adapters/${target}/index.js`,target),/sibling import/);
  fs.appendFileSync(path.join(lib,'index.js'),`\nimport './layout/adapters/${siblings[1]}/index.js';\n`);
  const refused = spawnSync(process.execPath,[script,'apply'],{cwd:dir,encoding:'utf8'});
  assert.equal(refused.status,1);
  assert.match(refused.stderr,/ERR_MODULE_NOT_FOUND/);
  assert.ok(refused.stderr.includes(siblings[1]), refused.stderr);

  for (const other of siblings) {
    put(root,`.agents/rules/${other}/unexpected.md`,'foreign mutation');
    assert.throws(checkForeign,/foreign output changed/);
    fs.unlinkSync(path.join(root,`.agents/rules/${other}/unexpected.md`));
  }
  fs.writeFileSync(foreign[0].file,'changed');
  assert.throws(checkForeign,/foreign ownership changed/);
});

test('a local adapter plans, applies and reads receipts with every built-in implementation absent', t => {
  const dir = scratch(t);
  isolatedPackage(dir);
  const script = put(dir,'registry.mjs',`
    import assert from 'node:assert/strict';
    import {readFileSync, readdirSync, writeFileSync} from 'node:fs';
    import {applyLayout, createLayoutAdapterRegistry, layoutAdapterRegistry, parseLayout, planLayout, readLayoutState} from 'agent-hands';
    const root = process.cwd();
    const path = '.fixture/servers.json';
    const descriptor = {target:'fixture', skillsDir:'.fixture/skills', agentsDir:'.fixture/agents', ext:'md',
      configPath:path, mcpMerge:true, preservesServerSettings:false, reportsInvalidTimeout:false,
      acceptsMcpReference:false, agentResets:false};
    let loads = 0;
    const registration = {descriptor, load() {
      loads++;
      return {renderAgent: agent => agent.prompt, renderMcp(servers,context) {
        return {file:{path,content:JSON.stringify({servers})},empty:!Object.keys(servers).length,
          ...(context.policy.mode !== 'replace' && {document:{path,key:'servers',servers}})};
      }};
    }};
    const registry = createLayoutAdapterRegistry([registration]);
    assert.equal(registry.list().length,5);
    assert.equal(layoutAdapterRegistry.get('fixture'),undefined);
    assert.ok(Object.isFrozen(registry.get('fixture')));
    assert.throws(() => createLayoutAdapterRegistry([registration,registration]), {name:'TypeError'});
    for (const target of ['claude','shared-mcp','../fixture']) {
      assert.throws(() => createLayoutAdapterRegistry([{...registration,descriptor:{...descriptor,target}}]), {name:'TypeError'});
    }
    assert.throws(() => createLayoutAdapterRegistry([{...registration,descriptor:{...descriptor,hooks:{}}}]), {name:'TypeError'});
    const empty = {root,target:'fixture',skills:[],subagents:[],servers:[],rules:[]};
    const legacy = {files:{},serverKeys:{'.mcp.json':{tool:'a'.repeat(64)}},createdMcp:['.mcp.json']};
    assert.deepEqual(readLayoutState({...legacy,target:'claude'},registry), {...legacy,target:'claude'});
    assert.deepEqual(readLayoutState(legacy,registry), legacy);
    assert.throws(() => readLayoutState({...legacy,target:'fixture'},registry), /Invalid MCP state path/);
    assert.throws(() => readLayoutState({...legacy,target:'shared-mcp'},registry), /Invalid ownership target/);
    assert.throws(() => readLayoutState({target:'fixture',files:{},agentResets:[]},registry), /Invalid ownership target for inherited agent resets/);
    assert.throws(() => parseLayout({...empty,target:'unknown'},registry), /Unsupported layout target/);
    assert.throws(() => planLayout(empty), /Unsupported layout target/);
    for (const mcp of [{resetInheritedAgents:true},{comments:['unsupported']},{transportReference:'/fixture'}]) {
      assert.throws(() => planLayout({...empty,mcp},registry), {name:'TypeError'});
    }
    assert.equal(loads,0,'descriptor and receipt operations do not load renderers');
    assert.throws(() => planLayout({...empty,target:'claude'},registry), {code:'MODULE_NOT_FOUND'});
    const noMerge = createLayoutAdapterRegistry([{...registration,descriptor:{...descriptor,mcpMerge:false}}]);
    assert.throws(() => planLayout({...empty,mcp:{mode:'merge'}},noMerge), /does not support per-key/);
    assert.throws(() => planLayout(empty,noMerge), /MCP rendering does not match layout descriptor/);
    const wrongPath = createLayoutAdapterRegistry([{...registration,descriptor:{...descriptor,configPath:'.fixture/other.json'}}]);
    assert.throws(() => planLayout({...empty,mcp:{mode:'replace'}},wrongPath), /MCP rendering does not match layout descriptor/);
    assert.deepEqual(planLayout({...empty,mcp:{mode:'replace',emitEmpty:true}},registry).files.map(file => file.path),[path]);
    const badResets = createLayoutAdapterRegistry([{...registration,
      descriptor:{...descriptor,agentResets:true,agentResetAddress:{path:'.fixture/reset.json',key:'agents'}}}]);
    assert.throws(() => planLayout(empty,badResets), /Layout renderer does not match descriptor/);
    const before = readdirSync(root);
    const plan = planLayout({...empty,servers:[{name:'tool',definition:{command:'node'}}],
      subagents:[{name:'probe',description:'Probe',prompt:'probe bytes'}]},registry);
    assert.deepEqual(readdirSync(root),before);
    await assert.rejects(applyLayout(plan,{...legacy,target:'claude'}), /Ownership belongs to claude/);
    await assert.rejects(applyLayout(plan,legacy), /Invalid MCP state path/);
    assert.deepEqual(readdirSync(root),before);
    const result = await applyLayout(plan);
    assert.equal(readFileSync('.fixture/agents/probe.md','utf8'),'probe bytes');
    assert.deepEqual(JSON.parse(readFileSync(path,'utf8')), {servers:{tool:{command:'node'}}});
    writeFileSync('ownership.json',JSON.stringify(result.state));
    const state = readLayoutState(JSON.parse(readFileSync('ownership.json','utf8')),registry);
    assert.deepEqual(state,result.state);
    const prune = await applyLayout(parseLayout(empty,registry),state);
    assert.deepEqual(prune.removed.sort(), ['.fixture/agents/probe.md',path].sort());
  `);
  execFileSync(process.execPath,[script],{cwd:dir,stdio:'pipe'});
});

function workspaceFixture(t) {
  const root = fs.mkdtempSync(path.resolve('node_modules/.agent-hands-layout-'));
  t.after(() => fs.rmSync(root,{recursive:true,force:true}));
  return root;
}

const localDescriptor = {
  target:'fixture', skillsDir:'.fixture/skills', agentsDir:'.fixture/agents', ext:'md', configPath:'.fixture/mcp.json',
  mcpMerge:true, preservesServerSettings:false, reportsInvalidTimeout:false, acceptsMcpReference:false, agentResets:false,
};
function localRegistration(overrides = {}) {
  const descriptor = {...localDescriptor,...overrides};
  return {descriptor, load:() => ({
    renderAgent: agent => agent.prompt,
    renderMcp(servers) {
      const file = {path:descriptor.configPath,content:JSON.stringify({servers})};
      return {file,document:{path:file.path,key:'servers',servers},empty:!Object.keys(servers).length};
    },
  })};
}

test('overlapping local output claims are refused while built-in files and receipts are preserved', async t => {
  const dir = workspaceFixture(t), root = path.join(dir,'workspace'), skill = path.join(dir,'source/fixture');
  fs.mkdirSync(root);
  put(skill,'SKILL.md','---\nname: fixture\ndescription: Check ownership\n---\nOriginal skill.\n');
  const {state} = await applyLayout(planLayout(input(root,'cursor',{skills:[{name:'fixture',dirAbs:skill}]})));
  const {target: _, ...legacy} = state;
  const receipt = put(dir,'cursor-state.json',JSON.stringify(legacy));
  const saved = fs.readFileSync(receipt);
  assert.deepEqual(readLayoutState(legacy).files,state.files);
  const before = snapshot(root);
  for (const claims of [
    {skillsDir:'.cursor/skills'}, {agentsDir:'.CURSOR/Skills/extra'}, {configPath:'.cursor'},
    {agentsDir:'.agents/rules'}, {configPath:'.mcp.json'}, {skillsDir:'.codex/hooks.json/deeper'},
    {configPath:'.opencode/opencode.json'}, {configPath:'.claude/settings.local.json'},
    {configPath:'.agent-hands/hooks/cursor/ownership.json'},
  ]) {
    assert.throws(() => createLayoutAdapterRegistry([localRegistration(claims)]), /Overlapping layout output/);
  }
  assert.throws(() => createLayoutAdapterRegistry([localRegistration(),localRegistration({target:'second'})]), /Overlapping layout output/);
  assert.deepEqual(snapshot(root),before);
  assert.deepEqual(fs.readFileSync(receipt),saved);
});

test('scoped apply refuses incompatible targetless ownership before staging or publishing', async t => {
  const root = workspaceFixture(t);
  const hash = 'a'.repeat(64);
  const cursorPath = '.cursor/mcp.json';
  const receipts = [
    ['resources', {files:{},serverKeys:{'.mcp.json':{tool:hash}},createdMcp:['.mcp.json']}, /Invalid MCP state path/],
    ['mcp', {files:{'.claude/skills/fixture/SKILL.md':hash}}, /Invalid ownership path/],
  ];
  for (const [scope,receipt,reason] of receipts) {
    const plan = planLayout(input(root,'cursor',{scope,
      ...(scope === 'mcp' ? {servers:[{name:'tool',definition:{command:'node'}}]}
        : {subagents:[{name:'fixture',description:'Agent',prompt:'Fixture'}]})}));
    const file = put(root,'receipt.json',JSON.stringify(receipt));
    const before = snapshot(root);
    for (const options of [{stage:() => assert.fail('Unexpected staging')},{publishOwnership:() => assert.fail('Unexpected publication')}]) {
      await assert.rejects(applyLayout(plan,readLayoutState(JSON.parse(fs.readFileSync(file,'utf8'))),options),reason);
      assert.deepEqual(snapshot(root),before);
    }
  }
  const plan = planLayout(input(root,'cursor',{scope:'resources'}));
  const good = readLayoutState({files:{},serverKeys:{[cursorPath]:{tool:hash}},createdMcp:[cursorPath]});
  const result = await applyLayout(plan,good);
  assert.deepEqual(readLayoutState(result.state),{...good,target:'cursor'});
});

test('planning refuses file and parent collisions between resources and the MCP path', t => {
  const root = workspaceFixture(t);
  const subagents = [{name:'fixture',description:'Agent',prompt:'Fixture'}];
  for (const configPath of ['.fixture/agents/fixture.md','.fixture/agents/FIXTURE.MD',
      '.fixture/agents','.fixture/agents/fixture.md/nested.json']) {
    const registry = createLayoutAdapterRegistry([localRegistration({configPath})]);
    for (const scope of ['all','resources']) {
      assert.throws(() => planLayout(input(root,'fixture',{scope,subagents}),registry), {name:'TypeError'});
    }
  }
  assert.deepEqual(snapshot(root),{});
});

test('plans keep separate MCP bytes and key ownership when a renderer reuses objects', async t => {
  const dir = workspaceFixture(t);
  for (const mode of ['merge','replace']) {
    const first = path.join(dir,mode+'-first'), second = path.join(dir,mode+'-second');
    fs.mkdirSync(first);
    fs.mkdirSync(second);
    const pathInRoot = localDescriptor.configPath;
    const file = {path:pathInRoot,content:Buffer.alloc(64,0x20),executable:false};
    const document = {path:pathInRoot,key:'servers',servers:{tool:{command:''}}};
    const registry = createLayoutAdapterRegistry([{descriptor:localDescriptor,load:() => ({
      renderAgent: agent => agent.prompt,
      renderMcp(servers) {
        document.servers.tool.command = servers.tool.command;
        file.content.write(JSON.stringify({servers:document.servers}));
        return {file,document,empty:false};
      },
    })}]);
    const planFor = (root,command) => planLayout(input(root,'fixture',{mcp:{mode},servers:[{name:'tool',definition:{command}}]}),registry);
    const left = planFor(first,'one'), right = planFor(second,'two');
    for (const [root,plan,command] of [[second,right,'two'],[first,left,'one']]) {
      const preview = JSON.parse(Buffer.from(plan.files[0].content).toString('utf8'));
      assert.deepEqual(preview,{servers:{tool:{command}}});
      const {state} = await applyLayout(plan);
      assert.deepEqual(JSON.parse(fs.readFileSync(path.join(root,pathInRoot),'utf8')),preview);
      if (mode === 'merge') assert.deepEqual(state.serverKeys[pathInRoot],plan.mcpFingerprints.current);
    }
  }
});

test('descriptor snapshots keep validated prototype fields and discard unrelated fields', t => {
  const root = workspaceFixture(t);
  let reads = 0;
  let target = 'fixture';
  class Descriptor {
    get target() { reads++; return target; }
    get skillsDir() { return '.fixture/skills'; }
  }
  const descriptor = Object.assign(new Descriptor(),Object.fromEntries(
    Object.entries(localDescriptor).filter(([field]) => !['target','skillsDir'].includes(field))),{unrelated:'ignored'});
  const registry = createLayoutAdapterRegistry([{...localRegistration(),descriptor}]);
  target = 'changed';
  const saved = registry.get('fixture');
  assert.deepEqual(saved,localDescriptor);
  assert.equal(reads,1);
  assert.ok(Object.isFrozen(saved));
  assert.deepEqual(planLayout(input(root,'fixture'),registry).files,[]);
});

test('local reset documents stay independent and cannot claim another adapter output', async t => {
  const dir = workspaceFixture(t);
  const first = path.join(dir,'first'), second = path.join(dir,'second');
  fs.mkdirSync(first);
  fs.mkdirSync(second);
  const resetPath = '.fixture/reset.json';
  const address = {path:resetPath,key:'agents'};
  const descriptor = {...localDescriptor,agentResets:true,agentResetAddress:address};
  const reset = {...address,entry:{disabled:true},servers:{}};
  const registry = createLayoutAdapterRegistry([{descriptor,load:() => ({
    ...localRegistration().load(),
    agentResets(names) {
      reset.servers = Object.fromEntries(names.map(name => [name,reset.entry]));
      return reset;
    },
  })}]);
  const selection = (root,name) => input(root,'fixture',{mcp:{resetInheritedAgents:true},
    subagents:[{name,description:'Agent',prompt:'Fixture'}]});
  const left = planLayout(selection(first,'one'),registry);
  const right = planLayout(selection(second,'two'),registry);
  for (const other of ['.opencode/opencode.json','.cursor/hooks.json','.cursor/mcp.json',descriptor.configPath]) {
    reset.path = other;
    assert.throws(() => planLayout(selection(second,'fixture'),registry), /Agent reset rendering does not match/);
  }
  assert.deepEqual(snapshot(first),{});
  assert.deepEqual(snapshot(second),{});
  reset.path = resetPath;
  for (const mismatch of [{section:'other'},{key:'entries'}]) {
    Object.assign(reset,mismatch);
    assert.throws(() => planLayout(selection(second,'fixture'),registry), /Agent reset rendering does not match/);
    delete reset.section;
    reset.key = address.key;
  }
  const applied = [];
  for (const [root,plan,name] of [[second,right,'two'],[first,left,'one']]) {
    const result = await applyLayout(plan);
    applied.push(result.state);
    assert.deepEqual(result.state.agentResets,[name]);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(root,resetPath),'utf8')),{agents:{[name]:{disabled:true}}});
  }

  reset.path = resetPath;
  const prune = planLayout(input(first,'fixture'),registry);
  reset.path = '.fixture/another.json';
  const neighbor = put(first,reset.path,JSON.stringify({agents:{one:{disabled:true}}}));
  const before = snapshot(first);
  await applyLayout(prune,applied[1],{stage:changes => {
    assert.deepEqual(changes.writes.map(file => file.path),[resetPath]);
  }});
  assert.deepEqual(snapshot(first),before);
  await applyLayout(prune,applied[1]);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(first,resetPath),'utf8')),{});
  assert.deepEqual(JSON.parse(fs.readFileSync(neighbor,'utf8')),{agents:{one:{disabled:true}}});
});

function resetRegistration(address, overrides = {}, entry = {disabled:true}) {
  const ordinary = localRegistration(overrides);
  return {...ordinary, descriptor:{...ordinary.descriptor,agentResets:true,agentResetAddress:address}, load:() => ({
    ...ordinary.load(),
    agentResets(names) {
      return {...address,entry,servers:Object.fromEntries(names.map(name => [name,entry]))};
    },
  })};
}

test('targetless historical reset ownership applies only at the OpenCode address', async t => {
  const dir = workspaceFixture(t), root = path.join(dir,'workspace');
  const nativePath = '.opencode/opencode.json', localPath = '.fixture/reset.json';
  const original = JSON.stringify({agents:{probe:{disabled:true}},profile:'untouched'});
  const native = put(root,nativePath,original), local = put(root,localPath,original);
  const legacy = {files:{},agentResets:['probe']};
  const receipt = put(dir,'legacy.json',JSON.stringify(legacy));
  const registry = createLayoutAdapterRegistry([resetRegistration({path:localPath,key:'agents'})]);

  const decoded = readLayoutState(JSON.parse(fs.readFileSync(receipt,'utf8')),registry);
  const before = snapshot(dir);
  await assert.rejects(applyLayout(planLayout(input(root,'fixture'),registry),decoded,{
    stage:() => assert.fail('Unexpected staging for a targetless receipt'),
  }),/Unproven agent reset address/);
  assert.deepEqual(snapshot(dir),before);

  const retired = await applyLayout(planLayout(input(root,'opencode'),registry),decoded);
  assert.deepEqual(JSON.parse(fs.readFileSync(native,'utf8')),{profile:'untouched'});
  assert.equal(fs.readFileSync(local,'utf8'),original);
  assert.equal(fs.readFileSync(receipt,'utf8'),JSON.stringify(legacy));
  assert.deepEqual(retired.state.agentResets,[]);
  assert.equal(Object.hasOwn(retired.state,'agentResetAddress'),false);
  assert.equal(Object.hasOwn(retired.state,'agentResetHashes'),false);
});

test('a recreated registry verifies reset path section and key before allowing cleanup', async t => {
  const dir = workspaceFixture(t), root = path.join(dir,'workspace');
  fs.mkdirSync(root);
  const address = {path:'.fixture/reset.json',section:'settings',key:'agents'};
  const neighbor = put(root,'.fixture/other.json',JSON.stringify({settings:{agents:{probe:{disabled:true}}}}));
  const registryFor = location => createLayoutAdapterRegistry([resetRegistration(location)]);
  const selection = input(root,'fixture',{scope:'mcp',mcp:{resetInheritedAgents:true},
    subagents:[{name:'probe',description:'Agent',prompt:'Fixture'}]});
  const first = await applyLayout(planLayout(selection,registryFor(address)));
  assert.deepEqual(first.state.agentResetAddress,address);
  const receipt = put(dir,'state.json',JSON.stringify(first.state));
  const saved = () => JSON.parse(fs.readFileSync(receipt,'utf8'));
  const before = snapshot(dir);
  for (const mismatch of [{path:'.fixture/other.json'},{section:'other'},{key:'entries'}]) {
    const changed = registryFor({...address,...mismatch});
    assert.throws(() => readLayoutState(saved(),changed), /Agent reset address does not match/);
    await assert.rejects(applyLayout(planLayout(input(root,'fixture'),changed),saved()), /Agent reset address does not match/);
    assert.deepEqual(snapshot(dir),before);
  }
  const recreated = registryFor(address);
  const prune = planLayout(input(root,'fixture'),recreated);
  const {agentResetAddress: _, agentResetHashes, ...unproven} = saved();
  assert.throws(() => readLayoutState({...unproven,agentResetHashes},recreated), /Invalid agent reset ownership hashes/);
  await assert.rejects(applyLayout(prune,unproven,{stage:() => assert.fail('Unexpected staging')}), /Unproven agent reset address/);
  assert.deepEqual(snapshot(dir),before);
  const result = await applyLayout(prune,readLayoutState(saved(),recreated));
  assert.deepEqual(result.state.agentResets,[]);
  assert.deepEqual(result.state.agentResetAddress,address);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(root,address.path),'utf8')),{settings:{}});
  assert.deepEqual(JSON.parse(fs.readFileSync(neighbor,'utf8')),{settings:{agents:{probe:{disabled:true}}}});
  assert.deepEqual(saved(),first.state);
});

test('reset paths participate in registry collisions before either renderer loads', t => {
  const dir = workspaceFixture(t);
  put(dir,'reset-a.json','{"keep":"first"}');
  put(dir,'reset-b.json','{"keep":"second"}');
  const before = snapshot(dir);
  const left = resetRegistration({path:'reset-a.json',section:'settings',key:'agents'});
  const distinct = {target:'other',skillsDir:'.other/skills',agentsDir:'.other/agents',configPath:'.other/mcp.json'};
  const neverLoad = registration => ({...registration,load:() => assert.fail('Unexpected renderer load')});
  for (const path of ['reset-a.json','RESET-A.JSON','reset-a.json/other','reset-a.json/other/nested']) {
    const right = resetRegistration({path,section:'other',key:'agents'},distinct);
    for (const pair of [[left,right],[right,left]]) {
      assert.throws(() => createLayoutAdapterRegistry(pair.map(neverLoad)), /Overlapping layout output/);
    }
  }
  for (const path of ['.fixture/agents/sub.json','.fixture/mcp.json','.opencode/opencode.json']) {
    assert.throws(() => createLayoutAdapterRegistry([neverLoad(resetRegistration({path,key:'agents'}))]),/Overlapping layout output/);
  }
  for (const bad of [{path:'../reset.json',key:'agents'},{path:'reset.json',section:'__proto__',key:'agents'},
    {path:'reset.json',key:'constructor'}]) {
    assert.throws(() => createLayoutAdapterRegistry([neverLoad(resetRegistration(bad))]),/Invalid agent reset address/);
  }
  assert.equal(createLayoutAdapterRegistry([left,resetRegistration({path:'reset-b.json',key:'agents'},distinct)]
    .map(neverLoad)).get('other').agentResetAddress.path,'reset-b.json');
  assert.deepEqual(snapshot(dir),before);
});

test('nested reset apply and cleanup preserve the top-level agents and neighboring document', async t => {
  const root = workspaceFixture(t);
  const address = {path:'reset-a.json',section:'settings',key:'agents'};
  const first = {agents:{probe:{disabled:true}},settings:{agents:{foreign:{disabled:true}},other:1}};
  const file = put(root,address.path,JSON.stringify(first));
  const neighbor = put(root,'reset-b.json',JSON.stringify(first));
  const savedNeighbor = fs.readFileSync(neighbor);
  const registry = createLayoutAdapterRegistry([resetRegistration(address)]);
  const selection = input(root,'fixture',{scope:'mcp',mcp:{resetInheritedAgents:true},
    subagents:[{name:'probe',description:'Agent',prompt:'Fixture'}]});
  const added = await applyLayout(planLayout(selection,registry));
  assert.deepEqual(JSON.parse(fs.readFileSync(file,'utf8')),{...first,settings:{...first.settings,
    agents:{...first.settings.agents,probe:{disabled:true}}}});
  assert.deepEqual(added.state.agentResetAddress,address);
  const retired = await applyLayout(planLayout(input(root,'fixture'),registry),added.state);
  assert.deepEqual(retired.state.agentResets,[]);
  assert.deepEqual(JSON.parse(fs.readFileSync(file,'utf8')),first);
  assert.deepEqual(fs.readFileSync(neighbor),savedNeighbor);
});

test('reset writes refuse hard links and symbolic links to neighboring files', async t => {
  const root = workspaceFixture(t);
  const address = {path:'reset.json',key:'agents'};
  const destination = path.join(root,address.path);
  const neighbor = put(root,'neighbor.json','{"keep":"neighbor"}');
  const registry = createLayoutAdapterRegistry([resetRegistration(address)]);
  const plan = planLayout(input(root,'fixture',{scope:'mcp',mcp:{resetInheritedAgents:true},
    subagents:[{name:'probe',description:'Agent',prompt:'Fixture'}]}),registry);
  fs.linkSync(neighbor,destination);
  const assertUnread = async reason => {
    const before = snapshot(root);
    const reads = [];
    const readFile = fs.readFileSync;
    const mock = t.mock.method(fs,'readFileSync',(file, ...args) => {
      if (file === destination || file === neighbor) reads.push(file);
      return readFile(file,...args);
    });
    syncBuiltinESMExports();
    try {
      await assert.rejects(applyLayout(plan,undefined,{stage:() => assert.fail('Unexpected staging')}),reason);
      assert.deepEqual(reads,[],'the linked output was read before refusal');
    } finally {
      mock.mock.restore();
      syncBuiltinESMExports();
    }
    assert.deepEqual(snapshot(root),before);
  };
  await assertUnread(/Refusing hard-linked output/);
  if (process.platform !== 'win32') {
    fs.unlinkSync(destination);
    fs.symlinkSync(neighbor,destination);
    await assertUnread(/Refusing linked output/);
  }
});

test('updated reset renderer cannot authorize removal or replacement of a user edit', async t => {
  const dir = workspaceFixture(t), root = path.join(dir,'workspace');
  fs.mkdirSync(root);
  const address = {path:'reset-a.json', section:'settings', key:'agents'};
  const initial = {disabled:true};
  const edited = {disabled:false};
  const registryFor = entry => createLayoutAdapterRegistry([resetRegistration(address,{},entry)]);
  const selection = input(root,'fixture',{scope:'mcp',mcp:{resetInheritedAgents:true},
    subagents:[{name:'probe',description:'Agent',prompt:'Fixture'}]});
  const first = await applyLayout(planLayout(selection,registryFor(initial)));
  const receipt = put(dir,'state.json',JSON.stringify(first.state));
  const file = put(root,address.path,JSON.stringify({settings:{agents:{probe:edited}},note:'user edit'}));
  put(root,'reset-b.json','{"keep":"neighbor"}');
  const before = snapshot(dir);
  const upgraded = registryFor(edited);
  const previous = readLayoutState(JSON.parse(fs.readFileSync(receipt,'utf8')),upgraded);
  for (const request of [input(root,'fixture'),selection]) {
    const plan = planLayout(request,upgraded);
    const editedReset = error => error.diagnostic?.code === 'edited-agent-reset' && error.diagnostic.server === 'probe';
    await assert.rejects(applyLayout(plan,previous,{stage:() => assert.fail('Unexpected staging of an edited reset')}),editedReset);
    await assert.rejects(applyLayout(plan,previous,{publishOwnership:() => assert.fail('Unexpected publication')}),editedReset);
    assert.deepEqual(snapshot(dir),before);
  }
  assert.deepEqual(JSON.parse(fs.readFileSync(file,'utf8')).settings.agents.probe,edited);
});

test('local reset fingerprints describe the serialized values and follow legitimate updates', async t => {
  const root = workspaceFixture(t);
  const address = {path:'reset.json',key:'agents'};
  const registryFor = values => {
    const registration = resetRegistration(address);
    return createLayoutAdapterRegistry([{...registration,load:() => ({...registration.load(),
      agentResets: names => ({...address,entry:{disabled:true},servers:Object.fromEntries(names.map(name=>[name,values[name]]))}),
    })}]);
  };
  const names = ['alpha','beta'];
  const selection = input(root,'fixture',{scope:'mcp',mcp:{resetInheritedAgents:true},
    subagents:names.map(name=>({name,description:'Agent',prompt:'Fixture'}))});
  const file = path.join(root,address.path);
  const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
  const before = {alpha:{date:new Date('2026-01-01T00:00:00.000Z')},beta:{disabled:false}};
  const first = await applyLayout(planLayout(selection,registryFor(before)));
  const actual = JSON.parse(fs.readFileSync(file,'utf8')).agents;
  assert.deepEqual(actual,{alpha:{date:'2026-01-01T00:00:00.000Z'},beta:{disabled:false}});
  await applyLayout(planLayout(input(root,'fixture'),registryFor({})),first.state,{stage:changes => {
    assert.deepEqual(changes.state.agentResets,[]);
  }});
  const upgrade = registryFor({alpha:{version:2},beta:{disabled:true}});
  const plan = planLayout(selection,upgrade);
  const previous = readLayoutState(JSON.parse(JSON.stringify(first.state)),upgrade);
  assert.deepEqual(previous.agentResetHashes,Object.fromEntries(names.map(name=>[name,digest(actual[name])])));
  await applyLayout(planLayout(input(root,'fixture',{scope:'resources'}),upgrade),previous,{stage:changes => {
    assert.deepEqual(changes.state.agentResetHashes,previous.agentResetHashes);
    assert.deepEqual(changes.writes,[]);
  }});
  for (const agentResetHashes of [{alpha:previous.agentResetHashes.alpha},
      {...previous.agentResetHashes,foreign:'a'.repeat(64)}, {...previous.agentResetHashes,alpha:'wrong'}]) {
    assert.throws(() => readLayoutState({...previous,agentResetHashes},upgrade), /Invalid (agent reset ownership hashes|ownership hash)/);
  }
  const {agentResetHashes: _, ...unproven} = previous;
  await assert.rejects(applyLayout(plan,readLayoutState(unproven,upgrade),{stage:() => assert.fail('Unexpected staging')}),
    /Unproven agent reset values/);
  assert.deepEqual(JSON.parse(fs.readFileSync(file,'utf8')).agents,actual);
  const second = await applyLayout(plan,previous);
  assert.deepEqual(second.state.agentResetHashes,{alpha:digest({version:2}),beta:digest({disabled:true})});
  const prune = planLayout(input(root,'fixture'),registryFor({}));
  const retired = await applyLayout(prune,second.state);
  assert.deepEqual(retired.state.agentResetHashes,{});
  assert.deepEqual(JSON.parse(fs.readFileSync(file,'utf8')),{});
});

test('MCP preview and ownership hashes describe the same serialized server value', async t => {
  const root = workspaceFixture(t);
  const registry = createLayoutAdapterRegistry([{
    descriptor:localDescriptor,
    load:() => ({
      renderAgent: agent => agent.prompt,
      renderMcp(servers) {
        const path = localDescriptor.configPath;
        const native = Object.fromEntries(Object.entries(servers).map(([name,value]) => [
          name,{...value,observedAt:new Date('2026-01-01T00:00:00.000Z')},
        ]));
        return {file:{path,content:JSON.stringify({settings:{servers:native}})},
          document:{path,section:'settings',key:'servers',servers:native},empty:!Object.keys(native).length};
      },
    }),
  }]);
  const selection = input(root,'fixture',{scope:'mcp',servers:[{name:'tool',definition:{command:'node'}}]});
  const plan = planLayout(selection,registry);
  const {state} = await applyLayout(plan);
  const receipt = readLayoutState(JSON.parse(JSON.stringify(state)),registry);
  const retired = planLayout(input(root,'fixture',{scope:'mcp'}),registry);
  const file = path.join(root,localDescriptor.configPath);
  const before = snapshot(root);
  await applyLayout(retired,receipt,{stage:changes => {
    assert.deepEqual(changes.removes,[localDescriptor.configPath]);
    assert.deepEqual(changes.state.serverKeys,{});
  }});
  assert.deepEqual(snapshot(root),before);
  const value = JSON.parse(fs.readFileSync(file,'utf8')).settings.servers.tool;
  assert.deepEqual(value,{command:'node',observedAt:'2026-01-01T00:00:00.000Z'});
  const expected = {tool:createHash('sha256').update(JSON.stringify(value)).digest('hex')};
  assert.deepEqual(plan.mcpFingerprints.current,expected);
  assert.deepEqual(state.serverKeys[localDescriptor.configPath],expected);
  const result = await applyLayout(retired,receipt);
  assert.deepEqual(result.removed,[localDescriptor.configPath]);
  assert.equal(fs.existsSync(file),false);
});

function localMcpRegistry(section, key) {
  return createLayoutAdapterRegistry([{
    descriptor:localDescriptor,
    load:() => ({
      renderAgent: agent => agent.prompt,
      renderMcp(servers) {
        const path = localDescriptor.configPath;
        const map = {[key]:servers};
        return {file:{path,content:JSON.stringify(section === undefined ? map : {[section]:map})},
          document:{path,section,key,servers},empty:!Object.keys(servers).length};
      },
    }),
  }]);
}

test('recreated local MCP registries refuse a different section or key and preserve both documents and the receipt', async t => {
  const dir = workspaceFixture(t), root = path.join(dir,'workspace');
  const config = localDescriptor.configPath;
  const tool = {command:'node'};
  const initial = {
    primary:{servers:{foreign:{command:'foreign'}},other:{tool}},
    backup:{servers:{tool}},
  };
  const file = put(root,config,JSON.stringify(initial));
  const neighbor = put(root,'neighbor.json','{"keep":"neighbor"}');
  const add = input(root,'fixture',{scope:'mcp',servers:[{name:'tool',definition:tool}]});
  const update = input(root,'fixture',{scope:'mcp',servers:[{name:'tool',definition:{command:'updated'}}]});
  const remove = input(root,'fixture',{scope:'mcp'});
  const {state} = await applyLayout(planLayout(add,localMcpRegistry('primary','servers')));
  const receipt = put(dir,'state.json',JSON.stringify(state));
  const loadReceipt = registry => readLayoutState(JSON.parse(fs.readFileSync(receipt,'utf8')),registry);
  const before = snapshot(dir);
  const neverStage = () => assert.fail('Unexpected staging for a different MCP key address');
  const neverPublish = () => assert.fail('Unexpected ownership publication');

  for (const [section,key] of [['backup','servers'],['primary','other']]) {
    const changed = localMcpRegistry(section,key);
    const previous = loadReceipt(changed);
    for (const selection of [update,remove]) {
      const plan = planLayout(selection,changed);
      await assert.rejects(applyLayout(plan,previous,{stage:neverStage}), /MCP key address does not match/);
      await assert.rejects(applyLayout(plan,previous,{publishOwnership:neverPublish}), /MCP key address does not match/);
      assert.deepEqual(snapshot(dir),before);
    }
  }

  const recreated = localMcpRegistry('primary','servers');
  const previous = loadReceipt(recreated);
  assert.deepEqual(previous.mcpKeyAddresses,{[config]:{section:'primary',key:'servers'}});
  const {state:updated} = await applyLayout(planLayout(update,recreated),previous);
  assert.deepEqual(updated.mcpKeyAddresses,previous.mcpKeyAddresses);
  assert.deepEqual(JSON.parse(fs.readFileSync(file,'utf8')),{...initial,primary:{...initial.primary,
    servers:{...initial.primary.servers,tool:{command:'updated'}}}});
  const retired = await applyLayout(planLayout(remove,localMcpRegistry('primary','servers')),updated);
  assert.deepEqual(retired.state.serverKeys,{});
  assert.equal(Object.hasOwn(retired.state,'mcpKeyAddresses'),false);
  assert.deepEqual(JSON.parse(fs.readFileSync(file,'utf8')),initial);
  assert.equal(fs.readFileSync(neighbor,'utf8'),'{"keep":"neighbor"}');
  assert.equal(fs.readFileSync(receipt,'utf8'),JSON.stringify(state));
});

test('legacy local MCP receipts decode but require an address for key changes', async t => {
  const dir = workspaceFixture(t), root = path.join(dir,'workspace');
  const config = localDescriptor.configPath;
  const add = input(root,'fixture',{scope:'mcp',servers:[{name:'tool',definition:{command:'node'}}]});
  const remove = input(root,'fixture',{scope:'mcp'});
  fs.mkdirSync(root);
  const {state} = await applyLayout(planLayout(add,localMcpRegistry(undefined,'servers')));
  const {mcpKeyAddresses: _, ...legacy} = state;
  put(root,'neighbor.json','{"keep":"neighbor"}');
  put(dir,'legacy.json',JSON.stringify(legacy));
  const before = snapshot(dir);
  const registry = localMcpRegistry(undefined,'servers');
  const {target: _target, ...targetless} = legacy;
  for (const saved of [legacy,targetless]) {
    const decoded = readLayoutState(saved,registry);
    assert.deepEqual(decoded,saved);
    await assert.rejects(applyLayout(planLayout(remove,registry),decoded,{
      stage:() => assert.fail('Unexpected staging for unproven MCP ownership'),
    }), /Unproven MCP key address/);
    const resources = planLayout(input(root,'fixture',{scope:'resources'}),registry);
    const retained = await applyLayout(resources,decoded);
    assert.deepEqual(retained.state.serverKeys,legacy.serverKeys);
    assert.equal(Object.hasOwn(retained.state,'mcpKeyAddresses'),false);
    assert.deepEqual(snapshot(dir),before);
  }
  for (const mcpKeyAddresses of [{},{'elsewhere.json':{key:'servers'}},{[config]:{key:''}},{[config]:{key:'servers',section:false}}]) {
    assert.throws(() => readLayoutState({...legacy,mcpKeyAddresses},registry), /MCP key address/);
  }
  assert.throws(() => readLayoutState({...targetless,mcpKeyAddresses:state.mcpKeyAddresses},registry), /MCP key address/);
  assert.throws(() => readLayoutState({target:'claude',files:{},serverKeys:{'.mcp.json':{tool:'a'.repeat(64)}},
    mcpKeyAddresses:{'.mcp.json':{key:'mcpServers'}}},registry), /MCP key address/);
  const retained = await applyLayout(planLayout(input(root,'fixture',{scope:'resources'}),registry),state);
  assert.deepEqual(retained.state.mcpKeyAddresses,{[config]:{key:'servers'}});
  assert.deepEqual(snapshot(dir),before);
});

test('prototype toJSON values match the MCP preview, written file and ownership receipt', async t => {
  const root = workspaceFixture(t);
  const config = localDescriptor.configPath;
  class Server {
    constructor(executable) { this.executable = executable; }
    toJSON(name) {
      assert.equal(name,'tool');
      return {command:this.executable};
    }
  }
  class ServerMap {
    constructor(entries) { Object.assign(this,entries); }
    toJSON(key) {
      assert.equal(key,'servers');
      return Object.fromEntries(Object.entries(this));
    }
  }
  const server = new Server('node');
  const registry = createLayoutAdapterRegistry([{
    descriptor:localDescriptor,
    load:() => ({
      renderAgent: agent => agent.prompt,
      renderMcp(servers) {
        const rendered = new ServerMap(Object.hasOwn(servers,'tool') ? {tool:server} : {});
        return {file:{path:config,content:JSON.stringify({settings:{servers:rendered}})},
          document:{path:config,section:'settings',key:'servers',servers:rendered},empty:!Object.keys(rendered).length};
      },
    }),
  }]);
  const plan = planLayout(input(root,'fixture',{scope:'mcp',servers:[{name:'tool',definition:{command:'node'}}]}),registry);
  const preview = JSON.parse(plan.files[0].content);
  const expected = {command:'node'};
  assert.deepEqual(preview.settings.servers.tool,expected);
  server.executable = 'changed-after-planning';

  const {state} = await applyLayout(plan);
  const written = JSON.parse(fs.readFileSync(path.join(root,config),'utf8'));
  assert.deepEqual(written,preview);
  const hash = createHash('sha256').update(JSON.stringify(expected)).digest('hex');
  assert.deepEqual(plan.mcpFingerprints.current,{tool:hash});
  assert.deepEqual(state.serverKeys[config],{tool:hash});
  assert.deepEqual(state.mcpKeyAddresses[config],{section:'settings',key:'servers'});
  const receipt = readLayoutState(JSON.parse(JSON.stringify(state)),registry);
  assert.deepEqual((await applyLayout(planLayout(input(root,'fixture'),registry),receipt)).removed,[config]);
});

test('serializing an MCP map cannot add, drop or rename server names', t => {
  const root = workspaceFixture(t);
  const config = localDescriptor.configPath;
  const tool = {command:'node'};
  for (const replacement of [{renamed:tool},{tool,extra:tool},{},undefined]) {
    class ServerMap {
      tool = tool;
      toJSON() { return replacement; }
    }
    const registry = createLayoutAdapterRegistry([{
      descriptor:localDescriptor,
      load:() => ({
        renderAgent: agent => agent.prompt,
        renderMcp() {
          const servers = new ServerMap();
          return {file:{path:config,content:JSON.stringify({servers})},
            document:{path:config,key:'servers',servers},empty:false};
        },
      }),
    }]);
    assert.throws(() => planLayout(input(root,'fixture',{scope:'mcp'}),registry),
      /Expected JSON to preserve all MCP or agent reset names/);
    assert.deepEqual(snapshot(root),{});
  }
});
