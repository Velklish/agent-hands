import path from 'node:path';
import { lstatSync, readFileSync } from 'node:fs';
import { fields, preparedServer, serverFields, stringList, type ServerEntry } from './stdio.js';
import { copyEntries, Writer } from './writer.js';
import { sha256, toPosix } from './fs.js';
import { SHARED_DIR, validateSkill } from './skills.js';
import { stageContent, type ResourceOwner } from './content.js';
import { readRule, selectRuleEntries, type LayoutRule } from './rule-files.js';
import { mergeMcpServers, object, renderMcpJson, resolveEnvironment, sameServerConfig, serverHash, valueEnvironmentNames, writeToolRecord } from './mcp.js';
import { mcpReporter, type LayoutAdapterDescriptor, type LayoutAdapterRegistry, type LayoutAdapterRenderer,
  type LayoutAgentResetAddress, type LayoutTarget, type McpContext, type McpDocument, type McpRendering } from './adapter.js';
import { isBuiltInLayoutTarget, isDocumentProperty, layoutAdapterRegistry, legacyAgentResetEntry, legacyAgentResetTarget, loadRenderer, pathsOverlap,
  readAgentResetAddress, rulesDir, sameAgentResetAddress } from './registry.js';
import { LayoutMcpError, readMcpPolicy, type LayoutMcpPolicy, type LayoutDiagnostic } from './mcp-policy.js';

export interface LayoutFile { path: string; content: string | Uint8Array; executable?: boolean }
export type LayoutResource = { path: string; relativePath: string; owner: ResourceOwner };
export type LayoutNotice = { code: 'skipped-supporting-file'; resource: LayoutResource; symbolic: boolean };
export class LayoutConflictError extends Error {
  constructor(readonly output: string, readonly first: string | undefined, readonly second: string) {
    super(`Output collision: ${output} (${first ?? '?'} / ${second})`);
  }
}
export interface LayoutInput<T extends string = LayoutTarget> {
  root: string;
  target: T;
  skills: readonly { name: string; dirAbs: string; source?: string }[];
  sharedDirs?: readonly { srcAbs: string; source?: string }[];
  subagents: readonly { name: string; description: string; prompt: string; model?: string; tools?: readonly string[]; source?: string; file?: string }[];
  servers: readonly ServerEntry[];
  rules: readonly LayoutRule[];
  rulesMode?: 'copy' | 'select';
  env?: Readonly<Record<string, string>>;
  scope?: 'all' | 'resources' | 'mcp';
  mcp?: LayoutMcpPolicy;
  supportingFiles?: 'strict' | 'skip-nonregular';
  writeTools?: Readonly<Record<string, { source: string; write: readonly string[] }>>;
}
const planBrand: unique symbol = Symbol('layout plan');
export interface LayoutPlan<T extends string = LayoutTarget> { readonly [planBrand]: true; root: string; files: readonly LayoutFile[]; rules?: readonly string[];
  resources: readonly LayoutResource[]; notices: readonly LayoutNotice[];
  diagnostics: readonly LayoutDiagnostic<T>[];
  mcpFingerprints?: {path: string; current: Readonly<Record<string,string>>; legacy?: Readonly<Record<string,string>>};
  requiredVars?: readonly string[]; writeTools?: readonly { server: string; tool: string }[] }
export interface LayoutMcpKeyAddress {
  readonly section?: string;
  readonly key: string;
}
export interface LayoutState<T extends string = LayoutTarget> { target?: T; files: Record<string, string>; serverKeys?: Record<string, Record<string, string>>;
  createdMcp?: string[]; mcpKeyAddresses?: Record<string, LayoutMcpKeyAddress>;
  agentResets?: string[]; agentResetAddress?: LayoutAgentResetAddress; agentResetHashes?: Record<string,string> }
export interface LayoutResult<T extends string = LayoutTarget> { state: LayoutState<T>; written: string[]; updated: string[]; removed: string[]; diagnostics: readonly LayoutDiagnostic<T>[] }
export interface LayoutChangeSet<T extends string = LayoutTarget> {
  readonly writes: readonly (LayoutFile & {secure: boolean})[];
  readonly removes: readonly string[];
  readonly state: LayoutState<T>;
  readonly diagnostics: readonly LayoutDiagnostic<T>[];
  assertCurrent(): void;
}
export interface LayoutApplyOptions<T extends string = LayoutTarget> {
  stage?: (changes: LayoutChangeSet<T>) => void | Promise<void>;
  publishOwnership?: (state: LayoutState<T>) => void | Promise<void>;
}
interface Application<T extends string> {
  registry: LayoutAdapterRegistry<T>; adapter: LayoutAdapterDescriptor<T>; root: string; entries: LayoutFile[]; checkSources: () => void;
  mcp?: McpDocument; mcpKeyAddress?: LayoutMcpKeyAddress; resets?: McpDocument;
  policy: LayoutMcpPolicy; scope: NonNullable<LayoutInput['scope']>; diagnostics: LayoutDiagnostic<T>[];
  rulesMode: NonNullable<LayoutInput['rulesMode']>;
}
const applications = new WeakMap<LayoutPlan<string>, Application<string>>();

function list(input: Record<string, unknown>, key: string) {
  const value = input[key];
  if (!Array.isArray(value)) throw new TypeError(`Expected an array: ${key}`);
  return Array.from({ length: value.length }, (_, i) => Object.getOwnPropertyDescriptor(value, i)?.value as unknown);
}

function segment(value: unknown, label: string) {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_][A-Za-z0-9_.-]*$/.test(value) || value.endsWith('.')) {
    throw new TypeError(`Expected a safe ${label} name: ${String(value)}`);
  }
  return value;
}

function unique(seen: Set<string>, name: string, label: string) {
  const key = name.toLowerCase();
  if (seen.has(key)) throw new TypeError(`Duplicate ${label}: ${name}`);
  seen.add(key);
}

function directory(value: unknown) {
  if (typeof value !== 'string' || !path.isAbsolute(value) || !lstatSync(value, { throwIfNoEntry: false })?.isDirectory()) {
    throw new TypeError(`Expected an absolute regular source directory: ${String(value)}`);
  }
  return value;
}

function sourceLabel(value: unknown) {
  if (value !== undefined && typeof value !== 'string') throw new TypeError('Expected a source label');
  return value;
}

export function prepare<T extends string>(value: unknown, registry: LayoutAdapterRegistry<T>): LayoutPlan<T> {
  const input = fields(value, 'layout', ['root', 'target', 'skills', 'sharedDirs', 'servers', 'subagents', 'rules', 'rulesMode','env', 'writeTools', 'supportingFiles','scope','mcp']);
  const { root } = input;
  if (typeof root !== 'string' || !path.isAbsolute(root)) throw new TypeError('Expected an absolute workspace root');
  const adapter = typeof input.target === 'string' ? registry.get(input.target) : undefined;
  if (!adapter) throw new TypeError('Unsupported layout target');
  const scope = input.scope === undefined ? 'all' : input.scope;
  if (scope !== 'all' && scope !== 'resources' && scope !== 'mcp') throw new TypeError('Invalid layout scope');
  const rulesMode = input.rulesMode === undefined ? 'copy' : input.rulesMode;
  if (rulesMode !== 'copy' && rulesMode !== 'select') throw new TypeError('Invalid layout rule mode');
  const policy = readMcpPolicy(input.mcp);
  if (policy.mode === 'merge' && !adapter.mcpMerge) throw new TypeError('Target does not support per-key MCP ownership');
  if (policy.resetInheritedAgents && !adapter.agentResets) throw new TypeError('Target does not support inherited agent resets');
  if ((policy.comments !== undefined || policy.transportReference !== undefined) && !adapter.acceptsMcpReference) throw new TypeError('Target does not support MCP comments or a transport reference');
  const renderer = loadRenderer(registry, adapter);
  const diagnostics: LayoutDiagnostic<T>[] = [];
  const report = mcpReporter(adapter,policy,diagnostics);
  const supportingFiles = input.supportingFiles ?? 'strict';
  if (supportingFiles !== 'strict' && supportingFiles !== 'skip-nonregular') throw new TypeError('Unknown supporting file policy');
  const skillNames = new Set([SHARED_DIR]);
  const skills = list(input, 'skills').map(entry => {
    const raw = fields(entry, 'skill', ['name', 'dirAbs', 'source']);
    const name = segment(raw.name, 'skill');
    unique(skillNames, name, 'skill');
    const dirAbs = directory(raw.dirAbs);
    const source = sourceLabel(raw.source);
    validateSkill(path.join(dirAbs, 'SKILL.md'), name, source);
    return { name, dirAbs, source };
  });
  const sharedDirs = input.sharedDirs === undefined ? [] : list(input, 'sharedDirs').map(entry => {
    const raw = fields(entry, 'supporting directory', ['srcAbs', 'source']);
    return { srcAbs: directory(raw.srcAbs), source: sourceLabel(raw.source) };
  });
  const agentNames = new Set<string>();
  const subagents = list(input, 'subagents').map(entry => {
    const raw = fields(entry, 'subagent', ['name', 'description', 'prompt', 'model', 'tools', 'source', 'file']);
    const name = segment(raw.name, 'subagent');
    unique(agentNames, name, 'subagent');
    if (typeof raw.description !== 'string' || !raw.description.trim() || typeof raw.prompt !== 'string' || !raw.prompt.trim()) {
      throw new TypeError(`Expected non-empty description and prompt for ${name}`);
    }
    if (raw.model !== undefined && (typeof raw.model !== 'string' || !raw.model.trim() || /[\r\n]/.test(raw.model))) {
      throw new TypeError(`Invalid model for ${name}`);
    }
    const tools = raw.tools === undefined ? undefined : stringList(raw.tools, `Expected tool names for ${name}`);
    if (tools?.some(tool => !/^[\w.:-]+$/.test(tool))) throw new TypeError(`Invalid tool name for ${name}`);
    return { name, description: raw.description, prompt: raw.prompt, model: raw.model, tools };
  });
  const ruleEntries = list(input,'rules');
  const rules = scope === 'mcp' ? [] : selectRuleEntries(ruleEntries);
  const { definitions, resolved, literal } = prepareServers(input, policy, raw => prepareCompatibleServer(raw,adapter,renderer,report), scope === 'resources');
  const requiredVars = valueEnvironmentNames(Object.fromEntries(Object.entries(resolved).filter(([name])=>!literal.has(name))));
  const writeTools = input.writeTools === undefined ? undefined : collectWriteTools(input.writeTools, definitions);

  const entries = new Map<string, LayoutFile>();
  const hashes = new Map<string, string>();
  const origins = new Map<string, string>();
  const sources: (() => void)[] = [];
  const resources = new Map<string, LayoutResource>();
  const notices: LayoutNotice[] = [];
  const remember = (rel: string, relativePath: string, owner: ResourceOwner) => {
    const output = toPosix(rel);
    if (!resources.has(output)) resources.set(output, { path: output, relativePath: toPosix(relativePath), owner });
  };
  const stage = (rel: string, content: string | Uint8Array, executable?: boolean, origin = rel) => {
    const key = toPosix(rel).toLowerCase();
    const digest = sha256(content);
    const previous = entries.get(key);
    if (previous && (previous.path !== toPosix(rel) || hashes.get(key) !== digest || previous.executable !== executable)) {
      throw new LayoutConflictError(toPosix(rel), origins.get(key), origin);
    }
    entries.set(key, { path: toPosix(rel), content, ...(executable === undefined ? {} : { executable }) });
    hashes.set(key, digest);
    origins.set(key, origin);
  };
  if (scope !== 'mcp') stageContent({ stage: (rel, content, owner) => { stage(rel, content); remember(rel, path.basename(rel), owner); }, copyDir(src, dest, owner, origin) {
    const scan = (initial = false) => [...copyEntries(directory(src), dest, { regularOnly: supportingFiles === 'strict', skipped: entry => {
      if (initial) notices.push({ code: 'skipped-supporting-file', symbolic: entry.symbolic,
        resource: { path: toPosix(entry.rel), relativePath: toPosix(path.relative(dest, entry.rel)), owner } });
    } })].sort((a, b) => a.rel.localeCompare(b.rel))
      .map(({ src: file, rel }) => ({ rel, content: readFileSync(file), executable: (lstatSync(file).mode & 0o111) !== 0 }));
    const fingerprint = (files: ReturnType<typeof scan>) => JSON.stringify(files.map(({ rel, content, executable }) => [rel, sha256(content), executable]));
    const files = scan(true);
    const hash = fingerprint(files);
    sources.push(() => { if (fingerprint(scan()) !== hash) throw new Error(`Stale source: ${src}`); });
    for (const file of files) {
      stage(file.rel, file.content, file.executable, origin ?? src);
      remember(file.rel, path.relative(dest, file.rel), owner);
    }
  } }, adapter, renderer, { skills, sharedDirs, subagents });
  if (rulesMode === 'copy') for (const [index, rule] of rules.entries()) {
    const bytes = readRule(rule.file);
    const digest = sha256(bytes);
    const name = `${String(index + 1).padStart(4, '0')}.md`;
    const rel = `${rulesDir(adapter.target)}/${name}`;
    const text = bytes.toString('utf8');
    stage(rel, Buffer.from(text).equals(bytes) ? text : bytes);
    sources.push(() => { if (!lstatSync(rule.file, { throwIfNoEntry: false })?.isFile() || sha256(readFileSync(rule.file)) !== digest) throw new Error(`Stale source: ${rule.file}`); });
  }
  for (const { path: rel } of entries.values()) {
    for (let dir = path.posix.dirname(rel); dir !== '.'; dir = path.posix.dirname(dir)) {
      if (entries.has(dir.toLowerCase())) throw new Error(`Output collision: ${dir} is a parent of ${rel}`);
    }
  }
  assertNoOutputCollision(adapter.configPath, entries.values());
  const rendering = scope === 'resources' ? undefined : renderer.renderMcp(resolved,{policy,literal,report,watchSource:check=>sources.push(check)});
  const mcp = rendering && snapshotMcpRendering(rendering);
  if (scope !== 'resources' && (mcp?.file?.path !== adapter.configPath
      || (mcp.document && (!adapter.mcpMerge || mcp.document.path !== adapter.configPath))
      || (!mcp.document && adapter.mcpMerge && policy.mode !== 'replace'))) {
    throw new TypeError(`MCP rendering does not match layout descriptor: ${adapter.target}`);
  }
  const files = [...entries.values(), ...(mcp && (!mcp.empty || policy.emitEmpty) ? [mcp.file] : [])];
  const mcpFingerprints = mcp?.document && {path:mcp.document.path, current:hashEntries(mcp.document.servers), ...(mcp.legacyHashes && {legacy:mcp.legacyHashes})};
  const result: LayoutPlan<T> = { [planBrand]: true, root, files: files.map(f => ({ ...f, content: typeof f.content === 'string' ? f.content : Buffer.from(f.content) })),
    resources: [...resources.values()], notices, diagnostics: structuredClone(diagnostics), ...(mcpFingerprints && {mcpFingerprints}),
    ...(rules.length ? { rules: rules.map(row => row.file) } : {}), ...(requiredVars.length ? { requiredVars } : {}), ...(writeTools ? { writeTools } : {}) };
  const resetAddress = adapter.agentResetAddress;
  const resets = scope !== 'resources' && resetAddress
    ? renderAgentResets(renderer, policy.resetInheritedAgents ? subagents.map(agent=>agent.name) : [], resetAddress) : undefined;
  if (resets && adapter.target === legacyAgentResetTarget &&
      Object.values(resets.servers).some(value => !sameServerConfig(value,legacyAgentResetEntry))) {
    throw new TypeError('OpenCode reset rendering must match its historical reset value');
  }
  const document = policy.mode === 'replace' ? undefined : mcp?.document;
  const mcpKeyAddress = document && !isBuiltInLayoutTarget(adapter.target)
    ? readMcpKeyAddress({section:document.section,key:document.key}) : undefined;
  applications.set(result, { registry, adapter, root, entries: files, mcp: document, mcpKeyAddress, resets, policy, scope, rulesMode, diagnostics,
    checkSources: () => { for (const check of sources) check(); } });
  return result;
}

function assertNoOutputCollision(rel: string, entries: Iterable<LayoutFile>) {
  for (const file of entries) {
    if (pathsOverlap(rel,file.path)) throw new TypeError(`Output collision: ${rel} overlaps ${file.path}`);
  }
}

function snapshotMcpDocument({path, schema, section, key, servers}: McpDocument): McpDocument {
  if (!object(servers)) throw new TypeError('Expected a map of MCP or agent reset values');
  const names = Object.keys(servers);
  // Serialize under the document key so toJSON receives the same key as in the preview.
  const serialized = JSON.parse(JSON.stringify({[key]:servers})) as Record<string,unknown>;
  const materialized = Object.hasOwn(serialized,key) ? serialized[key] : undefined;
  if (!object(materialized) || Object.keys(materialized).length !== names.length ||
      names.some(name => !Object.hasOwn(materialized,name))) {
    throw new TypeError('Expected JSON to preserve all MCP or agent reset names');
  }
  return {path,schema,section,key,servers:materialized};
}

function snapshotMcpRendering({file, document, empty, legacyHashes}: McpRendering): McpRendering {
  const {path, content, executable} = file;
  return {file:{path,content:typeof content === 'string' ? content : Buffer.from(content),
    ...(executable !== undefined && {executable})}, document:document && snapshotMcpDocument(document),
    empty, legacyHashes:legacyHashes && {...legacyHashes}};
}

function hashEntries(entries: Record<string,unknown>) {
  return Object.fromEntries(Object.entries(entries).map(([name,entry])=>[name,serverHash(entry)]));
}

export function prepareServers(input: Record<string,unknown>, policy: LayoutMcpPolicy,
  compatible: (raw: Record<string,unknown>) => Record<string,unknown> | undefined, skip = false) {
  const serverEntries = list(input,'servers');
  const serverNames = new Set<string>();
  const literal = new Set<string>();
  const definitions = Object.fromEntries((skip ? [] : serverEntries).flatMap(entry => {
    const raw = fields(entry,'server',['name','definition','source','placeholders']);
    if (typeof raw.name !== 'string' || !raw.name.trim()) throw new TypeError('Expected a server name');
    const name = raw.name;
    unique(serverNames,name,'server');
    if (raw.placeholders !== undefined && raw.placeholders !== 'native' && raw.placeholders !== 'literal') throw new TypeError('Invalid server placeholder policy');
    if ((raw.placeholders ?? policy.placeholders) === 'literal') literal.add(name);
    if (policy.compatibility !== 'report') return [preparedServer(entry)];
    const definition = compatible(raw);
    return definition ? [[name,definition] as const] : [];
  }));
  const env = input.env === undefined ? undefined : environment(input.env);
  const resolved = env ? Object.fromEntries(Object.entries(definitions).flatMap(([name, definition]) => {
    if (literal.has(name)) return [[name,definition] as const];
    const raw = {name,definition:resolveEnvironment(definition,env)};
    if (policy.compatibility !== 'report') return [preparedServer(raw)];
    const next = compatible(raw);
    return next ? [[name,next] as const] : [];
  })) : definitions;
  return {definitions,resolved,literal};
}

export function prepareJsonServer(raw: Record<string,unknown>) {
  sourceLabel(raw.source);
  const value = raw.definition;
  const doc = fields(value,'definition',object(value) ? Object.keys(value) : []);
  return Object.fromEntries(Object.entries(doc).filter(([,value])=>value !== undefined).map(([key,value])=>[key,jsonData(value)]));
}

function prepareCompatibleServer(raw: Record<string,unknown>, adapter: LayoutAdapterDescriptor<string>, renderer: LayoutAdapterRenderer, report: McpContext['report']) {
  if (adapter.preservesServerSettings) return prepareJsonServer(raw);
  const name = String(raw.name);
  sourceLabel(raw.source);
  const value = raw.definition;
  const doc = fields(value,'definition',object(value) ? Object.keys(value) : []);
  renderer.reviewServer?.(name, doc, report);
  const command = typeof doc.command === 'string' && !!doc.command.trim();
  const url = typeof doc.url === 'string' && !!doc.url.trim();
  if ((doc.command === undefined || typeof doc.command === 'string') && (doc.url === undefined || typeof doc.url === 'string') && !command && !url) {
    report({code:'unsupported-transport',server:name}, `${name}: missing command or url`);
    return undefined;
  }
  const known: Record<string,unknown> = {};
  const dropped: string[] = [];
  for (const [key,value] of Object.entries(doc)) {
    if (value === undefined) continue;
    if (key === 'tool_timeout_sec' && (typeof value !== 'number' || !Number.isFinite(value) || value <= 0)) {
      report({code:'invalid-timeout',server:name,field:key}, `${name}: invalid ${key}`, !adapter.reportsInvalidTimeout);
    } else if ((command && ['headers','http_headers_helper'].includes(key)) || (url && ['args','env'].includes(key))) continue;
    else if (serverFields.includes(key)) known[key] = value;
    else dropped.push(key);
  }
  if (dropped.length) report({code:'unsupported-fields',server:name,keys:dropped}, `${name}: unsupported fields ${dropped.join(', ')}`);
  const [,definition] = preparedServer({name,definition:known});
  return definition;
}

function jsonData(value: unknown, ancestors = new Set<unknown>()): unknown {
  if (value === null || typeof value === 'string' || typeof value === 'boolean' || (typeof value === 'number' && Number.isFinite(value))) return value;
  if (ancestors.has(value)) throw new TypeError('Expected acyclic JSON server settings');
  ancestors.add(value);
  try {
    if (Array.isArray(value)) return Array.from({length:value.length},(_,i)=>jsonData(Object.getOwnPropertyDescriptor(value,i)?.value,ancestors));
    const data = fields(value,'server settings',object(value) ? Object.keys(value) : []);
    return Object.fromEntries(Object.entries(data).map(([key,item])=>[key,jsonData(item,ancestors)]));
  } finally { ancestors.delete(value); }
}

function environment(value: unknown) {
  const raw = fields(value, 'env', object(value) ? Object.keys(value) : []);
  return Object.fromEntries(Object.entries(raw).map(([name, entry]) => {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) || typeof entry !== 'string') throw new TypeError('Expected named string environment values');
    return [name, entry];
  }));
}

function collectWriteTools(value: unknown, servers: Record<string, unknown>) {
  const names = Object.keys(servers);
  const records = fields(value, 'write tools', names);
  return names.flatMap(server => {
    const entry = fields(records[server], `write tools for ${server}`, ['source', 'write']);
    if (!writeToolRecord(entry)) throw new TypeError(`Invalid write tools for ${server}`);
    return [...new Set(stringList(entry.write, `Expected write tool names for ${server}`))].map(tool => ({ server, tool }));
  });
}

function assertRelativeOutput(rel: string) {
  if (path.posix.isAbsolute(rel) || path.win32.isAbsolute(rel) || rel.split('/').some(s => !s || s === '.' || s === '..' || s.includes('\\'))) {
    throw new Error(`Output escapes the root: ${rel}`);
  }
}

export function destination(root: string, rel: string) {
  assertRelativeOutput(rel);
  let file = root;
  for (const part of rel.split('/')) {
    file = path.join(file, part);
    if (lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error(`Refusing linked output: ${rel}`);
  }
  return file;
}

export function readHashes(value: unknown) {
  const record = fields(value, 'ownership hashes', object(value) ? Object.keys(value) : []);
  return Object.fromEntries(Object.entries(record).map(([name, hash]) => {
    if (typeof hash !== 'string' || !/^[0-9a-f]{64}$/.test(hash)) throw new TypeError(`Invalid ownership hash: ${name}`);
    return [name, hash];
  }));
}

function readMcpKeyAddress(value: unknown): LayoutMcpKeyAddress {
  const {section,key} = fields(value,'MCP key address',['section','key']);
  if (!isDocumentProperty(key) || (section !== undefined && !isDocumentProperty(section))) {
    throw new TypeError('Invalid MCP key address');
  }
  return {...(section !== undefined && {section}),key};
}

export function readLayoutState(value: unknown): LayoutState;
export function readLayoutState<T extends string>(value: unknown, registry: LayoutAdapterRegistry<T>): LayoutState<T>;
export function readLayoutState(value: unknown, registry: LayoutAdapterRegistry<string> = layoutAdapterRegistry): LayoutState<string> {
  const { target, files, serverKeys, createdMcp, mcpKeyAddresses, agentResets, agentResetAddress, agentResetHashes } =
    fields(value, 'ownership state', ['target','files', 'serverKeys', 'createdMcp','mcpKeyAddresses','agentResets','agentResetAddress','agentResetHashes']);
  const adapter = typeof target === 'string' ? registry.get(target) : undefined;
  if (target !== undefined && !adapter) throw new TypeError('Invalid ownership target');
  const adapters = adapter ? [adapter] : registry.list();
  const ownedFiles = readHashes(files);
  const keyMap = serverKeys === undefined ? {} : fields(serverKeys, 'MCP ownership', object(serverKeys) ? Object.keys(serverKeys) : []);
  const ownedKeys = Object.fromEntries(Object.entries(keyMap).map(([rel, hashes]) => {
    if (!adapters.some(candidate => ownsMcpKeys(candidate,rel))) throw new TypeError(`Invalid MCP state path: ${rel}`);
    return [rel, readHashes(hashes)];
  }));
  const created = createdMcp === undefined ? [] : stringList(createdMcp, 'Expected an array of created MCP paths');
  for (const rel of created) {
    if (!Object.hasOwn(ownedKeys, rel)) throw new TypeError(`Untracked created MCP path: ${rel}`);
  }
  const ownedPaths = Object.keys(ownedKeys);
  const addresses = mcpKeyAddresses === undefined ? undefined : fields(mcpKeyAddresses,'MCP key addresses',ownedPaths);
  if (addresses && (!adapter?.mcpMerge || isBuiltInLayoutTarget(adapter.target) || Object.keys(addresses).length !== ownedPaths.length)) {
    throw new TypeError('MCP key addresses require a local target and exactly its owned paths');
  }
  const ownedAddresses = addresses && Object.fromEntries(Object.entries(addresses).map(([rel,address]) => [rel,readMcpKeyAddress(address)]));
  const resets = agentResets === undefined ? undefined : stringList(agentResets,'Expected an array of agent reset names');
  if (resets) {
    if (adapter && !adapter.agentResets) throw new TypeError('Invalid ownership target for inherited agent resets');
    const seen = new Set<string>();
    for (const name of resets) unique(seen,segment(name,'agent reset'),'agent reset');
  }
  const resetAddress = agentResetAddress === undefined ? undefined : readAgentResetAddress(agentResetAddress);
  if (resetAddress && (!resets || !adapter?.agentResetAddress || !sameAgentResetAddress(resetAddress,adapter.agentResetAddress))) {
    throw new TypeError('Agent reset address does not match the ownership target');
  }
  const resetHashes = agentResetHashes === undefined ? undefined : readHashes(agentResetHashes);
  if (resetHashes && (!resetAddress || !resets || adapter?.target === legacyAgentResetTarget ||
      Object.keys(resetHashes).length !== resets.length || resets.some(name => !Object.hasOwn(resetHashes,name)))) {
    throw new TypeError('Invalid agent reset ownership hashes');
  }
  return { ...(adapter && { target: adapter.target }), files: ownedFiles, serverKeys: ownedKeys, createdMcp: created,
    ...(ownedAddresses && {mcpKeyAddresses:ownedAddresses}),
    ...(resets && {agentResets:resets}), ...(resetAddress && {agentResetAddress:resetAddress}),
    ...(resetHashes && {agentResetHashes:resetHashes}) };
}

function ownsMcpKeys(adapter: LayoutAdapterDescriptor<string>, rel: string) {
  return adapter.mcpMerge && adapter.configPath === rel;
}

export async function applyLayout<T extends string = LayoutTarget>(
  plan: LayoutPlan<T>, previous: LayoutState<NoInfer<T>> = { files: {} }, options?: LayoutApplyOptions<NoInfer<T>>,
): Promise<LayoutResult<T>> {
  // The private entry was stored with this plan and the same target type.
  const application = applications.get(plan) as Application<T> | undefined;
  if (!application) throw new Error('Expected a plan returned by planLayout');
  const settings = options === undefined ? {} : fields(options, 'layout apply options', ['stage', 'publishOwnership']);
  const { stage: requestedStage, publishOwnership } = settings;
  if (requestedStage !== undefined && typeof requestedStage !== 'function') throw new TypeError('Expected a layout stage callback');
  if (publishOwnership !== undefined && typeof publishOwnership !== 'function') throw new TypeError('Expected an ownership publisher');
  if (requestedStage && publishOwnership) throw new TypeError('Choose layout staging or ownership publication');
  const { registry, root, entries, mcp, mcpKeyAddress, adapter, scope, rulesMode, policy, resets } = application;
  if (!lstatSync(root, { throwIfNoEntry: false })?.isDirectory()) throw new Error(`Expected a regular workspace root: ${root}`);
  application.checkSources();
  const state = readLayoutState(previous, registry);
  if (state.target !== undefined && state.target !== adapter.target) throw new Error(`Ownership belongs to ${state.target}`);
  if (state.agentResets && !adapter.agentResets) throw new Error('Invalid target for inherited agent reset state');
  const legacyResets = adapter.target === legacyAgentResetTarget;
  if (state.agentResets?.length && !legacyResets) {
    if (!state.agentResetAddress) throw new TypeError('Unproven agent reset address in ownership state');
    if (!state.agentResetHashes) throw new TypeError('Unproven agent reset values in ownership state');
  }
  const checkMcpAddress = scope !== 'resources' && !isBuiltInLayoutTarget(adapter.target);
  for (const rel of Object.keys(state.serverKeys ?? {})) {
    if (!ownsMcpKeys(adapter,rel)) throw new TypeError(`Invalid MCP state path: ${rel}`);
    if (!checkMcpAddress) continue;
    if (!mcpKeyAddress) throw new TypeError(`Invalid MCP state path: ${rel}`);
    const saved = state.mcpKeyAddresses?.[rel];
    if (!saved) throw new TypeError(`Unproven MCP key address in ownership state: ${rel}`);
    if (saved.section !== mcpKeyAddress.section || saved.key !== mcpKeyAddress.key)
      throw new TypeError(`MCP key address does not match the layout plan: ${rel}`);
  }
  const ownDirectories = [adapter.skillsDir, adapter.agentsDir, rulesDir(adapter.target)];
  for (const rel of Object.keys(state.files)) {
    if (rel !== adapter.configPath && !ownDirectories.some(dir => rel.startsWith(dir + '/')))
      throw new Error(`Invalid ownership path: ${rel}`);
    assertRelativeOutput(rel);
  }
  const touchedFiles = Object.fromEntries(Object.entries(state.files).filter(([rel]) => {
    if (scope === 'mcp') return rel === adapter.configPath;
    if (scope === 'resources' && rel === adapter.configPath) return false;
    return rulesMode !== 'select' || !rel.startsWith(`${rulesDir(adapter.target)}/`);
  }));
  const retainedFiles = Object.fromEntries(Object.entries(state.files).filter(([rel])=> !Object.hasOwn(touchedFiles,rel)));
  if (mcp) delete touchedFiles[mcp.path];
  const diagnostics = structuredClone(application.diagnostics);
  const writer = new Writer(root, { files: touchedFiles });
  const watched = new Map<string,string|null>();
  const snapshot = (rel: string) => {
    const file = destination(root,rel);
    const stat = lstatSync(file,{throwIfNoEntry:false});
    if (!stat) return null;
    if (!stat.isFile()) throw new Error(`Output conflict: ${rel}`);
    if (rel === resets?.path && stat.nlink !== 1) throw new Error(`Refusing hard-linked output: ${rel}`);
    const bytes = readFileSync(file);
    return {bytes,fingerprint:`${stat.mode}:${stat.nlink}:${sha256(bytes)}`};
  };
  const watch = (rel: string) => { if (!watched.has(rel)) watched.set(rel,snapshot(rel)?.fingerprint ?? null); };
  const assertCurrent = () => {
    if (!lstatSync(root,{throwIfNoEntry:false})?.isDirectory()) throw new Error(`Expected a regular workspace root: ${root}`);
    application.checkSources();
    for (const [rel,before] of watched) if ((snapshot(rel)?.fingerprint ?? null) !== before) throw new Error(`Stale output: ${rel}`);
  };
  for (const rel of Object.keys(touchedFiles)) watch(rel);
  for (const file of entries) {
    const abs = destination(root, file.path);
    if (file.path === mcp?.path) continue;
    watch(file.path);
    const stat = lstatSync(abs, { throwIfNoEntry: false });
    if (stat && (!stat.isFile() || !Object.hasOwn(state.files, file.path))) throw new Error(`Output conflict: ${file.path}`);
    if (stat && stat.nlink > 1 && file.path !== adapter.configPath) throw new Error(`Refusing hard-linked output: ${file.path}`);
    writer.stage(file.path, file.content, { mode: file.executable === undefined ? null : file.executable ? 0o111 : 0 });
  }
  let serverKeys = { ...state.serverKeys };
  const extra: string[] = [];
  const erased: string[] = [];
  const created = new Set(state.createdMcp);
  const securePaths = new Set([adapter.configPath]);
  for (const rel of scope === 'resources' ? [] : new Set([...Object.keys(serverKeys), ...(mcp ? [mcp.path] : [])])) {
    if (!mcp || mcp.path !== rel) throw new Error(`Invalid MCP state path: ${rel}`);
    watch(rel);
    const commit = planMcp(root,mcp,serverKeys[rel] ?? {},created.has(rel),policy,adapter.target,diagnostics);
    if (!commit) { delete serverKeys[rel]; created.delete(rel); continue; }
    if (commit.created) created.add(rel);
    if (Object.keys(commit.hashes).length) serverKeys = { ...serverKeys, [rel]: commit.hashes };
    else { delete serverKeys[rel]; created.delete(rel); }
    extra.push(rel);
    if (commit.remove) erased.push(rel);
    else if (commit.changed) {
      writer.stage(rel, commit.content, { adopt: true });
      writer.released.add(rel);
    }
  }
  let nextResets = state.agentResets;
  let nextResetHashes = state.agentResetHashes;
  if (resets && (policy.resetInheritedAgents || state.agentResets?.length)) {
    const before = snapshot(resets.path);
    watched.set(resets.path,before?.fingerprint ?? null);
    const previousHashes = legacyResets
      ? Object.fromEntries((state.agentResets ?? []).map(name => [name,serverHash(legacyAgentResetEntry)]))
      : state.agentResetHashes ?? {};
    const reset = planAgentResets(before?.bytes.toString('utf8') ?? null,resets,previousHashes,adapter.target);
    nextResets = Object.keys(reset.hashes);
    nextResetHashes = reset.hashes;
    if (reset.content !== undefined) {
      writer.stage(resets.path,reset.content,{adopt:true});
      writer.released.add(resets.path);
      extra.push(resets.path);
    }
  }
  const resetAddress = legacyResets ? undefined : adapter.agentResetAddress;
  const nextMcpAddresses = scope === 'resources' ? state.mcpKeyAddresses
    : mcp && mcpKeyAddress && Object.hasOwn(serverKeys,mcp.path) ? {[mcp.path]:{...mcpKeyAddress}} : undefined;
  const nextState = (files: Record<string,string>): LayoutState<T> => ({target:adapter.target, files:{...retainedFiles,...files},
    serverKeys, createdMcp:[...created], ...(nextMcpAddresses && {mcpKeyAddresses:structuredClone(nextMcpAddresses)}),
    ...(nextResets && {agentResets:nextResets,
      ...(resetAddress && {agentResetAddress:{...resetAddress},agentResetHashes:{...nextResetHashes}})})});
  if (requestedStage) {
    writer.preflight();
    const finalFiles = Object.fromEntries(writer.staged.filter(file=>!writer.released.has(file.rel)).map(file=>[file.rel,file.newHash]));
    const changed = writer.staged.filter(file=> file.diskHash !== file.newHash || (process.platform !== 'win32' && file.mode !== null && (lstatSync(file.abs).mode & 0o111) !== file.mode));
    const removes = [...Object.keys(touchedFiles).filter(rel=>!Object.hasOwn(finalFiles,rel) && !writer.released.has(rel) && watched.get(rel) !== null),...erased];
    const writes = changed.map(file=>({path:file.rel, content:Buffer.from(file.buf), secure:securePaths.has(file.rel), ...(file.mode !== null && {executable:!!file.mode})}));
    const stagedState = nextState(finalFiles);
    await requestedStage({writes,removes:[...removes],state:structuredClone(stagedState),diagnostics:structuredClone(diagnostics),assertCurrent} satisfies LayoutChangeSet<T>);
    return {state:stagedState,written:changed.filter(file=>file.diskHash === null).map(file=>file.rel),updated:changed.filter(file=>file.diskHash !== null).map(file=>file.rel),removed:removes,diagnostics};
  }
  const atomic = { paths: securePaths, restoreOriginalMode: true };
  const removed = await writer.transaction(extra, async () => {
    const removed = writer.apply(assertCurrent, atomic);
    for (const rel of erased) writer.removeOutput(path.join(root, rel));
    if (publishOwnership) await publishOwnership(nextState(writer.files));
    return [...removed, ...erased];
  }, { atomic, checkRollbackPath: publishOwnership ? rel => { destination(root, rel); } : undefined });
  return { state: nextState(writer.files), written: writer.written, updated: writer.updated, removed, diagnostics };
}

function planMcp<T extends string>(root: string, mcp: McpDocument, previous: Record<string, string>, created: boolean, policy: LayoutMcpPolicy, target: T, diagnostics: LayoutDiagnostic<T>[]) {
  const file = destination(root, mcp.path);
  const stat = lstatSync(file, { throwIfNoEntry: false });
  const previousNames = Object.keys(previous);
  const noWork = !Object.keys(mcp.servers).length && (!stat || !previousNames.length) && (stat || !policy.emitEmpty);
  if (noWork && (!stat || policy.compatibility !== 'report')) return null;
  const before = stat ? readFileSync(file, 'utf8') : null;
  const invalid = (reason: string) => new LayoutMcpError(`${mcp.path}: ${reason}`,{code:'invalid-document',target,path:mcp.path,reason});
  let doc: unknown;
  try { doc = before === null ? mcp.schema ? { $schema: mcp.schema } : {} : JSON.parse(before); }
  catch { throw policy.compatibility === 'report' ? invalid('invalid JSON') : new SyntaxError(`${mcp.path}: invalid JSON`); }
  if (!object(doc) || (mcp.section && doc[mcp.section] !== undefined && !object(doc[mcp.section]))) throw invalid('expected an MCP document');
  const scope = mcp.section ? (doc[mcp.section] as Record<string, unknown> | undefined) ?? {} : doc;
  const key = mcp.key;
  const old = scope[key];
  if (old !== undefined && !object(old)) throw invalid('expected a server map');
  if (noWork) return null;
  for (const name of previousNames) {
    if (old && Object.hasOwn(old, name) && serverHash(old[name]) !== previous[name]
      && !(policy.compatibility === 'report' && Object.hasOwn(mcp.servers,name) && sameServerConfig(old[name],mcp.servers[name]))) {
      throw new LayoutMcpError(`Edited MCP server: ${name}`,{code:'edited-server',server:name,target,path:mcp.path});
    }
  }
  const merged = mergeMcpServers(scope, mcp.servers, previousNames, { key, adoptIdentical:policy.unowned === 'adopt-identical' });
  for (const server of merged.kept) {
    const diagnostic = {code:'foreign-server',target,path:mcp.path,server} as const;
    if (!policy.unowned || policy.unowned === 'refuse') throw new LayoutMcpError(`MCP server conflict: ${server}`,diagnostic);
    diagnostics.push(diagnostic);
  }
  const next = mcp.section ? { ...doc, [mcp.section]: merged.document } : merged.document;
  const content = `${JSON.stringify(next, null, 2)}\n`;
  const emptyScope = Object.keys(merged.document).every(k => k === key) && !Object.keys(merged.servers).length;
  const ownedRemoval = policy.removeEmpty === 'owned-keys' && !mcp.section && previousNames.some(name=>old && Object.hasOwn(old,name));
  const remove = !!stat && policy.removeEmpty !== 'keep' && (created || ownedRemoval) && emptyScope && (!mcp.section
    || Object.keys(doc).every(k => k === mcp.section || (k === '$schema' && doc[k] === mcp.schema)));
  return { hashes: Object.fromEntries(merged.owned.map(name => [name, serverHash(merged.servers[name])])), changed: !sameServerConfig(next, doc), content,
    created: !stat, remove };
}

function renderAgentResets(renderer: LayoutAdapterRenderer, names: readonly string[], address: LayoutAgentResetAddress) {
  const document = renderer.agentResets?.(names);
  if (!document) throw new TypeError('Invalid inherited agent reset rendering');
  const snapshot = snapshotMcpDocument(document);
  if (!sameAgentResetAddress(snapshot,address) || Object.keys(snapshot.servers).some(name => !names.includes(name))) {
    throw new TypeError('Agent reset rendering does not match the declared address or selected agents');
  }
  return snapshot;
}

function planAgentResets<T extends string>(before: string | null, document: McpDocument, previousHashes: Record<string,string>, target: T) {
  const previous = Object.keys(previousHashes);
  const desired = Object.keys(document.servers);
  if (!desired.length && (before === null || !previous.length)) return {hashes:{}};
  const invalid = (reason: string) => new LayoutMcpError(`${document.path}: ${reason}`,{code:'invalid-document',target,path:document.path,reason});
  let input: unknown;
  try { input = before === null ? {} : JSON.parse(before); }
  catch { throw invalid('invalid JSON'); }
  if (!object(input)) throw invalid('expected a configuration object');
  const {section,key} = document;
  const existing = section === undefined ? input : input[section];
  if (existing !== undefined && !object(existing)) throw invalid('expected a reset section');
  const scope = existing ?? {};
  const old = scope[key];
  if (old !== undefined && !object(old)) throw invalid('expected an agent map');
  for (const name of new Set([...previous,...desired])) {
    const expected = Object.hasOwn(previousHashes,name) ? previousHashes[name] : serverHash(document.servers[name]);
    if (old && Object.hasOwn(old,name) && serverHash(old[name]) !== expected) {
      throw new LayoutMcpError(`${document.path}: edited agent reset: ${name}`,{code:'edited-agent-reset',target,path:document.path,server:name});
    }
  }
  const merged = mergeMcpServers(scope,document.servers,previous,{key});
  if (!Object.keys(merged.servers).length) delete merged.document[key];
  const next = section === undefined ? merged.document
    : existing !== undefined || Object.keys(merged.document).length ? {...input,[section]:merged.document} : input;
  const content = sameServerConfig(input,next) ? undefined : `${JSON.stringify(next,null,2)}\n`;
  const hashes = Object.fromEntries(merged.owned.map(name => [name,serverHash(merged.servers[name])]));
  return {hashes,content};
}
