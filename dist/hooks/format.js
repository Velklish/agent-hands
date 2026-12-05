import { layoutAdapterRegistry, loadHookFormat } from '../layout/registry.js';
export function isHookTarget(value) {
    return typeof value === 'string' && layoutAdapterRegistry.get(value)?.hooks !== undefined;
}
export function format(target) {
    return loadHookFormat(target);
}
