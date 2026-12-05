import { createRequire } from 'node:module';
import type { HookFormat } from '../hooks/format.js';
import type { LayoutAdapterDescriptor, LayoutAdapterRegistration, LayoutAdapterRegistry, LayoutAdapterRenderer, LayoutTarget } from './adapter.js';
import { descriptor as claude } from './adapters/claude/descriptor.js';
import { descriptor as codex } from './adapters/codex/descriptor.js';
import { descriptor as cursor } from './adapters/cursor/descriptor.js';
import { descriptor as opencode } from './adapters/opencode/descriptor.js';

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

export function isLayoutPath(value: unknown): value is string {
  return typeof value === 'string' && !/[:\\\x00-\x1f]/.test(value)
    && value.split('/').every(part => part && !part.endsWith('.') && !part.endsWith(' '));
}

export function createLayoutAdapterRegistry<T extends string = never>(
  adapters: readonly LayoutAdapterRegistration<T>[] = [],
): LayoutAdapterRegistry<LayoutTarget | T> {
  const entries = new Map<string, Registration<LayoutTarget | T>>();
  const ids = new Set(['shared-mcp']);
  const add = (registration: Registration<LayoutTarget | T>, builtin: boolean) => {
    const { descriptor, load, loadHooks } = registration;
    const target = descriptor?.target;
    if (typeof target !== 'string' || !safeSegment.test(target) || target.endsWith('.')) throw new TypeError('Invalid layout adapter target');
    const id = target.toLowerCase();
    if (ids.has(id)) throw new TypeError(`Duplicate or reserved layout adapter target: ${target}`);
    if (typeof load !== 'function' || ![descriptor.skillsDir, descriptor.agentsDir, descriptor.configPath].every(isLayoutPath)
        || typeof descriptor.ext !== 'string' || !safeSegment.test(descriptor.ext) || descriptor.ext.endsWith('.')
        || flags.some(flag => typeof descriptor[flag] !== 'boolean')
        || (!builtin && descriptor.hooks !== undefined) || Boolean(descriptor.hooks) !== (typeof loadHooks === 'function')) {
      throw new TypeError(`Invalid layout adapter descriptor: ${target}`);
    }
    const snapshot = Object.freeze({ ...descriptor, ...(descriptor.hooks && { hooks: Object.freeze({ ...descriptor.hooks }) }) });
    entries.set(target, { descriptor: snapshot, load: load.bind(registration), loadHooks });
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
  if (native.path !== hooks.path || Boolean(native.preferences) !== hooks.preferences || Boolean(native.plugin) !== hooks.registration)
    throw new TypeError(`Hook format does not match descriptor: ${target}`);
  return native;
}
