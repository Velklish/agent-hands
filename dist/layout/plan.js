import { prepare } from './engine.js';
import { layoutAdapterRegistry } from './registry.js';
export { applyLayout, readLayoutState, LayoutConflictError } from './engine.js';
export { LayoutMcpError } from './mcp-policy.js';
export function parseLayout(value, registry = layoutAdapterRegistry) {
    return prepare(value, registry);
}
export function planLayout(input, registry = layoutAdapterRegistry) {
    return parseLayout(input, registry);
}
