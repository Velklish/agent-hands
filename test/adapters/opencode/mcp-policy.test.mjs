import assert from 'node:assert/strict';
import {execFileSync, spawn} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import {fileURLToPath} from 'node:url';
import {applyLayout,LayoutMcpError,planLayout} from 'agent-hands';
import {input,put,scratch} from '../../fixtures.mjs';
const fixture = fileURLToPath(new URL('./fixtures/ah-pb-fixture.mjs', import.meta.url));
const marker = JSON.parse(fs.readFileSync(new URL('./fixtures/ah-pb-fixture.json', import.meta.url), 'utf8'));

test('OpenCode compatibility plans preserve literals, convert native placeholders, and omit invalid timeout without rounding',t=>{
  const root=scratch(t);
  const plan=planLayout(input(root,'opencode',{mcp:{compatibility:'report'},servers:[
    {name:'ready',placeholders:'literal',definition:{command:'node',args:['${LITERAL}']}},
    {name:'native',definition:{command:'${BIN}',args:['${ARG}','${X:-fallback}'],headers:{ignored:'opposite transport'},env:{TOKEN:'${TOKEN}'},tool_timeout_sec:0.007}},
    {name:'remote',definition:{url:'https://example.test/${SITE}',env:{IGNORED:'opposite transport'},headers:{auth:'Bearer ${TOKEN}'},tool_timeout_sec:0.0005,required:true}},
    {name:'bad',definition:{command:'node',tool_timeout_sec:'180',access:'secret data'}},
  ]}));
  const entries=JSON.parse(plan.files[0].content).mcp.servers;
  assert.deepEqual(entries.ready,{type:'local',command:['node','${LITERAL}']});
  assert.deepEqual(entries.native,{type:'local',command:['{env:BIN}','{env:ARG}','${X:-fallback}'],environment:{TOKEN:'{env:TOKEN}'},timeout:{execution:7}});
  assert.deepEqual(entries.remote,{type:'remote',url:'https://example.test/{env:SITE}',headers:{auth:'Bearer {env:TOKEN}'}});
  assert.deepEqual(entries.bad,{type:'local',command:['node']});
  assert.deepEqual(plan.diagnostics.find(issue=>issue.server==='remote' && issue.code==='unsupported-fields').keys,['required']);
  assert.deepEqual(plan.diagnostics.map(({code,server,field})=>[code,server,field]),[
    ['invalid-timeout','bad','tool_timeout_sec'],['unsupported-fields','bad',undefined],['invalid-timeout','remote','tool_timeout_sec'],
    ['unsupported-fields','remote',undefined],['unresolved-placeholder','native','args[1]'],
  ]);
  assert.doesNotMatch(JSON.stringify(plan.diagnostics),/secret data|fallback/);
  const sse=[{name:'alternate',definition:{type:'sse',url:'https://example.test'}}];
  assert.equal(JSON.parse(planLayout(input(root,'opencode',{mcp:{compatibility:'report'},servers:sse})).files[0].content).mcp.servers.alternate.type,'remote');
  assert.throws(()=>planLayout(input(root,'opencode',{servers:sse})),/unsupported transport/);
});

test('OpenCode compares the entire current key to the old fingerprint and supports idempotent repair',async t=>{
  const root=scratch(t), rel='opencode.json';
  const policy={compatibility:'report',removeEmpty:'keep'};
  const opts=input(root,'opencode',{scope:'mcp',mcp:policy,servers:[{name:'tool',definition:{command:'node',tool_timeout_sec:1}}]});
  const plan=planLayout(opts);
  assert.notEqual(plan.mcpFingerprints.current.tool,plan.mcpFingerprints.legacy.tool);
  const previous={target:'opencode',files:{},serverKeys:{[rel]:plan.mcpFingerprints.legacy}};
  const base={mcp:{servers:{tool:{type:'local',command:['node']}}},$schema:'foreign schema'};
  const file=put(root,rel,JSON.stringify(base));
  const migrated=await applyLayout(plan,previous);
  assert.deepEqual(migrated.state.serverKeys[rel],plan.mcpFingerprints.current);
  assert.deepEqual((await applyLayout(plan,previous)).updated,[]);
  const damaged=JSON.stringify({...base,mcp:{servers:{tool:{...base.mcp.servers.tool,timeout:{execution:44}}}}});
  fs.writeFileSync(file,damaged);
  await assert.rejects(applyLayout(plan,previous,{stage:()=>assert.fail()}),e=>e instanceof LayoutMcpError && e.diagnostic.code==='edited-server');
  assert.equal(fs.readFileSync(file,'utf8'),damaged);
  fs.writeFileSync(file,JSON.stringify(base));
  await applyLayout(planLayout({...opts,servers:[]}),previous);
  assert.deepEqual(JSON.parse(fs.readFileSync(file,'utf8')),{mcp:{servers:{}},$schema:'foreign schema'});
});

test('OpenCode stages root MCP and nested inherited resets together without adopting foreign resets',async t=>{
  const root=scratch(t), rel='.opencode/opencode.json';
  const existing={agents:{foreign:{disabled:true},other:{model:'custom'}},profile:'preserve'};
  const file=put(root,rel,JSON.stringify(existing));
  const options=input(root,'opencode',{scope:'mcp',mcp:{resetInheritedAgents:true,removeEmpty:'keep'},
    servers:[{name:'tool',definition:{command:'node'}}],
    subagents:['owned','foreign'].map(name=>({name,description:'Example',prompt:'Check it'}))});
  const plan=planLayout(options);
  await applyLayout(plan,undefined,{stage:changes=>{
    assert.deepEqual(changes.writes.map(file=>file.path),['opencode.json',rel]);
    assert.deepEqual(changes.state.agentResets,['owned']);
  }});
  assert.deepEqual(JSON.parse(fs.readFileSync(file,'utf8')),existing);
  const {state}=await applyLayout(plan);
  const retired=await applyLayout(planLayout({...options,subagents:[],servers:[]}),state);
  assert.deepEqual(retired.state.agentResets,[]);
  assert.deepEqual(JSON.parse(fs.readFileSync(file,'utf8')),existing);
  fs.writeFileSync(file,JSON.stringify({...existing,agents:{...existing.agents,foreign:{model:'edited'}}}));
  await assert.rejects(applyLayout(plan,undefined,{stage:()=>assert.fail()}),e=>e instanceof LayoutMcpError && e.diagnostic.code==='edited-agent-reset');
});

test('OpenCode project file uses nested servers and keeps an old receipt beside foreign keys',async t=>{
  const root=scratch(t), rel='opencode.json';
  const servers=[{name:'ah-pb-fixture',definition:{command:process.execPath,args:[fixture],tool_timeout_sec:1.5}}];
  const plan=planLayout(input(root,'opencode',{scope:'mcp',mcp:{compatibility:'report',removeEmpty:'keep'},servers}));
  const preview=JSON.parse(plan.files[0].content);
  assert.deepEqual(preview.mcp.servers['ah-pb-fixture'],{type:'local',command:[process.execPath,fixture],timeout:{execution:1500}});
  assert.equal('oauth' in preview.mcp.servers['ah-pb-fixture'],false);
  const missing=JSON.parse(planLayout(input(root,'opencode',{servers:[{name:'ah-pb-fixture',definition:{command:'node'}}]})).files[0].content);
  assert.equal('timeout' in missing.mcp.servers['ah-pb-fixture'],false);
  const previous={target:'opencode',files:{},serverKeys:{[rel]:plan.mcpFingerprints.legacy}};
  const existing={
    $schema:'https://opencode.ai/config.json',model:'kept',
    mcp:{timeout:{execution:999},servers:{foreign:{type:'local',command:['keep']},'ah-pb-fixture':{type:'local',command:[process.execPath,fixture]}}},
  };
  const file=put(root,rel,JSON.stringify(existing)+'\n');
  await applyLayout(plan,previous);
  const doc=JSON.parse(fs.readFileSync(file,'utf8'));
  assert.equal(doc.model,'kept');
  assert.equal(doc.$schema,existing.$schema);
  assert.deepEqual(doc.mcp.timeout,{execution:999});
  assert.deepEqual(doc.mcp.servers.foreign,existing.mcp.servers.foreign);
  assert.deepEqual(doc.mcp.servers['ah-pb-fixture'],preview.mcp.servers['ah-pb-fixture']);
});

test('OpenCode refuses oauth, a bad transport, and a damaged document before changing bytes',async t=>{
  const root=scratch(t), rel='opencode.json';
  const remote={name:'remote',definition:{url:'https://example.test/mcp',oauth:false}};
  assert.throws(()=>planLayout(input(root,'opencode',{servers:[remote]})),/Unknown definition field: oauth/);
  assert.throws(()=>planLayout(input(root,'opencode',{mcp:{compatibility:'report'},servers:[remote]})),e=>e instanceof LayoutMcpError && e.diagnostic.code==='unsupported-fields' && e.diagnostic.keys.includes('oauth') && e.diagnostic.reason==='no project field');
  assert.throws(()=>planLayout(input(root,'opencode',{servers:[{name:'alternate',definition:{type:'sse',url:'https://example.test/mcp'}}]})),/unsupported transport/);
  const damaged='{"mcp":';
  const file=put(root,rel,damaged);
  const plan=planLayout(input(root,'opencode',{mcp:{compatibility:'report'},servers:[{name:'ah-pb-fixture',definition:{command:'node',tool_timeout_sec:1}}]}));
  await assert.rejects(applyLayout(plan,undefined,{stage:()=>assert.fail()}),e=>e instanceof LayoutMcpError && e.diagnostic.code==='invalid-document');
  assert.equal(fs.readFileSync(file,'utf8'),damaged);
  const listed=JSON.stringify({mcp:{servers:[]},keep:true});
  fs.writeFileSync(file,listed);
  await assert.rejects(applyLayout(planLayout(input(root,'opencode',{servers:[{name:'ah-pb-fixture',definition:{command:'node'}}]})),undefined,{stage:()=>assert.fail()}),e=>e instanceof LayoutMcpError && e.diagnostic.code==='invalid-document');
  assert.equal(fs.readFileSync(file,'utf8'),listed);
});

test('OpenCode checks oauth before skipping a server that has no transport', t => {
  const root = scratch(t);
  const servers = [
    {name:'ah-pb-fixture', definition:{command:'node', args:['kept.mjs']}},
    {name:'oauth-only', definition:{oauth:false}},
  ];
  const refuse = (error) => error instanceof LayoutMcpError && error.diagnostic.code === 'unsupported-fields' && error.diagnostic.server === 'oauth-only' && error.diagnostic.reason === 'no project field';
  assert.throws(() => planLayout(input(root,'opencode',{mcp:{compatibility:'report'}, servers})), refuse);
  assert.equal(fs.existsSync(path.join(root,'opencode.json')), false);
  assert.throws(() => planLayout(input(root,'opencode',{servers})), /Unknown definition field: oauth/);
  assert.equal(fs.existsSync(path.join(root,'opencode.json')), false);
});

test('OpenCode strict timeout is a refusal and report mode omits it', t => {
  const root = scratch(t);
  assert.throws(() => planLayout(input(root,'opencode',{servers:[{name:'tool',definition:{command:'node',tool_timeout_sec:0}}]})), /Invalid tool_timeout_sec for tool/);
  assert.throws(() => planLayout(input(root,'opencode',{servers:[{name:'tool',definition:{command:'node',tool_timeout_sec:0.0005}}]})), error => error instanceof LayoutMcpError && error.diagnostic.code === 'invalid-timeout' && error.diagnostic.server === 'tool');
  const plan = planLayout(input(root,'opencode',{mcp:{compatibility:'report'}, servers:[
    {name:'zero', definition:{command:'node', tool_timeout_sec:0}},
    {name:'fine', definition:{command:'node', tool_timeout_sec:1}},
  ]}));
  const servers = JSON.parse(plan.files[0].content).mcp.servers;
  assert.equal('timeout' in servers.zero, false);
  assert.equal(servers.fine.timeout.execution, 1000);
  assert.equal(plan.diagnostics.some(issue => issue.code === 'invalid-timeout' && issue.server === 'zero'), true);
  const missing = planLayout(input(root,'opencode',{servers:[{name:'tool',definition:{command:'node'}}]}));
  assert.equal(missing.diagnostics.length, 0);
  assert.equal('timeout' in JSON.parse(missing.files[0].content).mcp.servers.tool, false);
});

test('the shared MCP fixture answers ping and is named by three separate inputs', async t => {
  const lines = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [fixture], {stdio:['pipe','pipe','pipe']});
    const messages = [];
    let buffer = '';
    const timer = setTimeout(() => { child.kill(); reject(new Error('fixture timed out')); }, 3000);
    child.stdout.on('data', (chunk) => {
      buffer += chunk;
      let newline;
      while ((newline = buffer.indexOf('\n')) >= 0) {
        messages.push(JSON.parse(buffer.slice(0, newline)));
        buffer = buffer.slice(newline + 1);
      }
    });
    child.on('error', reject);
    const send = (message) => child.stdin.write(`${JSON.stringify(message)}\n`);
    send({jsonrpc:'2.0', id:1, method:'initialize', params:{protocolVersion:marker.protocolVersion, capabilities:{}, clientInfo:{name:'ah-105', version:'0'}}});
    send({jsonrpc:'2.0', method:'notifications/initialized'});
    send({jsonrpc:'2.0', id:2, method:'tools/list', params:{}});
    send({jsonrpc:'2.0', id:3, method:'tools/call', params:{name:marker.tool, arguments:{}}});
    child.stdin.end();
    child.on('close', () => { clearTimeout(timer); resolve(messages); });
  });
  assert.equal(lines.find(message => message.id === 1).result.protocolVersion, marker.protocolVersion);
  assert.equal(lines.find(message => message.id === 2).result.tools[0].name, marker.tool);
  assert.equal(lines.find(message => message.id === 3).result.content[0].text, marker.result);
  assert.equal(marker.path, 'test/adapters/opencode/fixtures/ah-pb-fixture.mjs');
  assert.equal(marker.revision, '0c6d71a204876a67b1ff24e7f0613c6bc9d15f24');
  assert.equal(execFileSync('git', ['hash-object', fixture], {encoding:'utf8'}).trim(), marker.blob);
  const root = scratch(t);
  const plan = planLayout(input(root,'opencode',{servers:[{name:marker.name, definition:{command:process.execPath, args:[fixture], tool_timeout_sec:1.5}}]}));
  await applyLayout(plan);
  const projectPath = path.join(root, marker.entries.project);
  const project = JSON.parse(fs.readFileSync(projectPath, 'utf8'));
  const native = project.mcp.servers[marker.name];
  assert.deepEqual(native.command, [process.execPath, fixture]);
  const runtimePath = path.join(root, 'runtime.json');
  fs.writeFileSync(runtimePath, `${JSON.stringify({$schema:project.$schema, mcp:{servers:{[marker.name]:native}}})}\n`);
  const env = {
    OPENCODE_CONFIG: runtimePath,
    OPENCODE_CONFIG_CONTENT: JSON.stringify({mcp:{servers:{[marker.name]:native}}}),
  };
  assert.equal(marker.entries.OPENCODE_CONFIG, 'path');
  assert.equal(marker.entries.OPENCODE_CONFIG_CONTENT, 'json');
  assert.equal(path.isAbsolute(env.OPENCODE_CONFIG), true);
  assert.equal(fs.existsSync(env.OPENCODE_CONFIG), true);
  assert.notEqual(projectPath, env.OPENCODE_CONFIG);
  assert.equal(path.basename(projectPath), 'opencode.json');
  assert.deepEqual(JSON.parse(fs.readFileSync(env.OPENCODE_CONFIG, 'utf8')).mcp.servers[marker.name].command, native.command);
  assert.equal(env.OPENCODE_CONFIG_CONTENT.startsWith('{'), true);
  assert.equal(fs.existsSync(env.OPENCODE_CONFIG_CONTENT), false);
  assert.deepEqual(JSON.parse(env.OPENCODE_CONFIG_CONTENT).mcp.servers[marker.name], native);
});
