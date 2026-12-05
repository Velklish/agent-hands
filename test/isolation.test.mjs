import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import path from 'node:path';
import {execFileSync, spawnSync} from 'node:child_process';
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
    import {layoutAdapterRegistry, planLayout, applyLayout, readLayoutState} from 'agent-hands';
    import assert from 'node:assert/strict';
    import {readFileSync,writeFileSync} from 'node:fs';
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
    const badResets = createLayoutAdapterRegistry([{...registration,descriptor:{...descriptor,agentResets:true}}]);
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
  const descriptor = {...localDescriptor,agentResets:true};
  const resetPath = '.fixture/reset.json';
  const reset = {path:resetPath,key:'agents',entry:{disabled:true},servers:{}};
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
    assert.throws(() => planLayout(selection(second,'fixture'),registry), /Overlapping layout output|Output collision/);
  }
  assert.deepEqual(snapshot(first),{});
  assert.deepEqual(snapshot(second),{});
  const applied = [];
  for (const [root,plan,name] of [[second,right,'two'],[first,left,'one']]) {
    const result = await applyLayout(plan);
    applied.push(result.state);
    assert.deepEqual(result.state.agentResets,[name]);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(root,resetPath),'utf8')),{agents:{[name]:{disabled:true}}});
  }

  reset.path = '.opencode/opencode.json';
  const prune = planLayout(input(first,'fixture'),registry);
  const before = snapshot(first);
  await assert.rejects(applyLayout(prune,applied[1]), /Overlapping layout output/);
  assert.deepEqual(snapshot(first),before);
});
