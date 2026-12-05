import type { LayoutAdapterRegistry, LayoutTarget } from './adapter.js';
import { prepare, type LayoutInput, type LayoutPlan } from './engine.js';
import { layoutAdapterRegistry } from './registry.js';
export { applyLayout, readLayoutState, LayoutConflictError } from './engine.js';
export type { LayoutFile, LayoutInput, LayoutPlan, LayoutResult, LayoutState, LayoutMcpKeyAddress, LayoutResource, LayoutNotice, LayoutApplyOptions, LayoutChangeSet } from './engine.js';
export { LayoutMcpError } from './mcp-policy.js';
export type { LayoutMcpPolicy, LayoutDiagnostic } from './mcp-policy.js';
export type { LayoutRule } from './rule-files.js';

export function parseLayout(value: unknown): LayoutPlan;
export function parseLayout<T extends string>(value: unknown, registry: LayoutAdapterRegistry<T>): LayoutPlan<T>;
export function parseLayout(value: unknown, registry: LayoutAdapterRegistry<string> = layoutAdapterRegistry): LayoutPlan<string> {
  return prepare(value, registry);
}

export function planLayout(input: LayoutInput): LayoutPlan;
export function planLayout<T extends string>(input: LayoutInput<NoInfer<T>>, registry: LayoutAdapterRegistry<T>): LayoutPlan<T>;
export function planLayout(input: LayoutInput<string>, registry: LayoutAdapterRegistry<string> = layoutAdapterRegistry): LayoutPlan<string> {
  return parseLayout(input, registry);
}
