import { createRequire } from 'node:module';
import type { HookFormat } from '../hooks/format.js';
import { hookStateDirectories } from '../hooks/state-location.js';
import type { LayoutAdapterDescriptor, LayoutAdapterRegistration, LayoutAdapterRegistry, LayoutAdapterRenderer,
  LayoutAgentResetAddress, LayoutTarget } from './adapter.js';
import { fields } from './stdio.js';
import { descriptor as claude, projectSettingsPath } from './adapters/claude/descriptor.js';
import { descriptor as codex } from './adapters/codex/descriptor.js';
import { descriptor as cursor } from './adapters/cursor/descriptor.js';
import { descriptor as opencode } from './adapters/opencode/descriptor.js';
export { legacyAgentResetEntry } from './adapters/opencode/descriptor.js';

interface Registration<T extends string> {
  readonly descriptor: LayoutAdapterDescriptor<T>;
  load(): LayoutAdapterRenderer;
  loadHooks?(): HookFormat;
}
const load = createRequire(import.meta.url);
const builtins = [
  { descriptor: claude,
    load: () => (load('./adapters/claude/index.js') as typeof import('./adapters/claude/index.js')).adapter,
    loadHooks: () => (load('./adapters/claude/hooks.js') as typeof import('./adapters/claude/hooks.js')).hooks },
  { descriptor: codex,
    load: () => (load('./adapters/codex/index.js') as typeof import('./adapters/codex/index.js')).adapter,
    loadHooks: () => (load('./adapters/codex/hooks.js') as typeof import('./adapters/codex/hooks.js')).hooks },
  { descriptor: cursor,
    load: () => (load('./adapters/cursor/index.js') as typeof import('./adapters/cursor/index.js')).adapter,
    loadHooks: () => (load('./adapters/cursor/hooks.js') as typeof import('./adapters/cursor/hooks.js')).hooks },
  { descriptor: opencode,
    load: () => (load('./adapters/opencode/index.js') as typeof import('./adapters/opencode/index.js')).adapter },
] satisfies readonly Registration<LayoutTarget>[];

const registrations = new WeakMap<LayoutAdapterRegistry<string>, ReadonlyMap<string, Registration<string>>>();
const flags = ['mcpMerge', 'preservesServerSettings', 'reportsInvalidTimeout', 'acceptsMcpReference', 'agentResets'] as const;
const safeSegment = /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/;
const reservedOutputs = [projectSettingsPath, ...hookStateDirectories];
export const legacyAgentResetTarget = opencode.target;

export function isBuiltInLayoutTarget(target: string) {
  return builtins.some(({descriptor}) => descriptor.target === target);
}

export const rulesDir = (target: string) => `.agents/rules/${target}`;

export function pathsOverlap(left: string, right: string) {
  const leftPath = left.normalize('NFC').toLowerCase(), rightPath = right.normalize('NFC').toLowerCase();
  return leftPath === rightPath || leftPath.startsWith(rightPath + '/') || rightPath.startsWith(leftPath + '/');
}

function outputs(adapter: LayoutAdapterDescriptor<string>) {
  return [adapter.skillsDir, adapter.agentsDir, adapter.configPath, rulesDir(adapter.target),
    ...(adapter.hooks ? [adapter.hooks.path] : [])];
}

function assertUnclaimedOutput(rel: string, claimed: readonly string[]) {
  const conflict = claimed.find(other => pathsOverlap(rel, other));
  if (conflict) throw new TypeError(`Overlapping layout output: ${rel} conflicts with ${conflict}`);
}

function isLayoutPath(value: unknown): value is string {
  return typeof value === 'string' && !/[:\\\x00-\x1f]/.test(value)
    && value.split('/').every(part => part && !part.endsWith('.') && !part.endsWith(' '));
}

export function isDocumentProperty(value: unknown): value is string {
  return typeof value === 'string' && !!value.trim() && !Object.hasOwn(Object.prototype,value);
}

export function readAgentResetAddress(value: unknown): LayoutAgentResetAddress {
  const {path, section, key} = fields(value,'agent reset address',['path','section','key']);
  if (!isLayoutPath(path) || !isDocumentProperty(key) || (section !== undefined && !isDocumentProperty(section))) {
    throw new TypeError('Invalid agent reset address');
  }
  return {path, ...(section !== undefined && {section}), key};
}

export function sameAgentResetAddress(left: LayoutAgentResetAddress, right: LayoutAgentResetAddress) {
  return left.path === right.path && left.section === right.section && left.key === right.key;
}

export function createLayoutAdapterRegistry<T extends string = never>(
  adapters: readonly LayoutAdapterRegistration<T>[] = [],
): LayoutAdapterRegistry<LayoutTarget | T> {
  const entries = new Map<string, Registration<LayoutTarget | T>>();
  const ids = new Set(['shared-mcp']);
  const claimed = [...reservedOutputs];
  const add = (registration: Registration<LayoutTarget | T>, builtin: boolean) => {
    const { descriptor, load, loadHooks } = registration;
    const target = descriptor?.target;
    if (typeof target !== 'string' || !safeSegment.test(target) || target.endsWith('.')) throw new TypeError('Invalid layout adapter target');
    const id = target.toLowerCase();
    if (ids.has(id)) throw new TypeError(`Duplicate or reserved layout adapter target: ${target}`);
    const {skillsDir, agentsDir, configPath, ext, mcpMerge, preservesServerSettings, reportsInvalidTimeout,
      acceptsMcpReference, agentResets, agentResetAddress: rawResetAddress, hooks: rawHooks} = descriptor;
    const hooks = rawHooks && Object.freeze({path:rawHooks.path, preferences:rawHooks.preferences, registration:rawHooks.registration});
    const agentResetAddress = rawResetAddress === undefined ? undefined : Object.freeze(readAgentResetAddress(rawResetAddress));
    const snapshot = Object.freeze({target, skillsDir, agentsDir, configPath, ext, mcpMerge, preservesServerSettings,
      reportsInvalidTimeout, acceptsMcpReference, agentResets, ...(agentResetAddress && {agentResetAddress}), ...(hooks && {hooks})});
    if (typeof load !== 'function' || ![skillsDir, agentsDir, configPath].every(isLayoutPath)
        || typeof ext !== 'string' || !safeSegment.test(ext) || ext.endsWith('.')
        || flags.some(flag => typeof snapshot[flag] !== 'boolean')
        || agentResets !== (agentResetAddress !== undefined)
        || (!builtin && rawHooks !== undefined) || Boolean(hooks) !== (typeof loadHooks === 'function')
        || (hooks && (!isLayoutPath(hooks.path) || typeof hooks.preferences !== 'boolean' || typeof hooks.registration !== 'boolean'))) {
      throw new TypeError(`Invalid layout adapter descriptor: ${target}`);
    }
    const paths = outputs(snapshot);
    if (agentResetAddress) {
      assertUnclaimedOutput(agentResetAddress.path, paths);
      paths.push(agentResetAddress.path);
    }
    for (const rel of paths) assertUnclaimedOutput(rel, claimed);
    entries.set(target, { descriptor: snapshot, load: load.bind(registration), loadHooks });
    claimed.push(...paths);
    ids.add(id);
  };
  for (const builtin of builtins) add(builtin, true);
  for (const adapter of adapters) add(adapter, false);

  const descriptors = Object.freeze([...entries.values()].map(entry => entry.descriptor));
  const registry = Object.freeze({ list: () => descriptors, get: (target: string) => entries.get(target)?.descriptor });
  registrations.set(registry, entries);
  return registry;
}

export const layoutAdapterRegistry: LayoutAdapterRegistry = createLayoutAdapterRegistry();

export function loadRenderer(registry: LayoutAdapterRegistry<string>, descriptor: LayoutAdapterDescriptor<string>): LayoutAdapterRenderer {
  const registration = registrations.get(registry)?.get(descriptor.target);
  if (!registration) throw new TypeError(`Unregistered layout adapter: ${descriptor.target}`);
  const renderer = registration.load();
  if (typeof renderer?.renderAgent !== 'function' || typeof renderer.renderMcp !== 'function'
      || (renderer.agentResets !== undefined && typeof renderer.agentResets !== 'function')
      || descriptor.agentResets !== (typeof renderer.agentResets === 'function')) {
    throw new TypeError(`Layout renderer does not match descriptor: ${descriptor.target}`);
  }
  return renderer;
}

export function loadHookFormat(target: LayoutTarget): HookFormat {
  const registration = registrations.get(layoutAdapterRegistry)?.get(target);
  const hooks = registration?.descriptor.hooks;
  if (!hooks || !registration.loadHooks) throw new TypeError('Unsupported workspace command hook target');
  const native = registration.loadHooks();
  const matches = (declared: boolean, methods: readonly unknown[]) =>
    methods.every(method => declared ? typeof method === 'function' : method === undefined);
  if (native.path !== hooks.path
      || !matches(hooks.preferences, [native.preferences, native.preferencePath])
      || !matches(hooks.registration, [native.plugin, native.registrationPath, native.registrationFiles,
        native.inspectProjectRegistration, native.verifyRegistrationReceipt]))
    throw new TypeError(`Hook format does not match descriptor: ${target}`);
  return native;
}
