import type { HookFormat } from '../hooks/format.js';
import type { LayoutAdapterDescriptor, LayoutAdapterRegistration, LayoutAdapterRegistry, LayoutAdapterRenderer, LayoutTarget } from './adapter.js';
export declare function isLayoutPath(value: unknown): value is string;
export declare function createLayoutAdapterRegistry<T extends string = never>(adapters?: readonly LayoutAdapterRegistration<T>[]): LayoutAdapterRegistry<LayoutTarget | T>;
export declare const layoutAdapterRegistry: LayoutAdapterRegistry;
export declare function loadRenderer(registry: LayoutAdapterRegistry<string>, descriptor: LayoutAdapterDescriptor<string>): LayoutAdapterRenderer;
export declare function loadHookFormat(target: LayoutTarget): HookFormat;
