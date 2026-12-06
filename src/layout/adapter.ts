import type { AgentDefinition } from './subagents.js';
import type { LayoutFile } from './engine.js';
import { LayoutMcpError, type LayoutDiagnostic, type LayoutMcpPolicy } from './mcp-policy.js';
export type LayoutTarget = 'claude' | 'codex' | 'cursor' | 'opencode';
export interface LayoutAgentResetAddress {
  readonly path: string;
  readonly section?: string;
  readonly key: string;
}
export interface LayoutAdapterDescriptor<T extends string = LayoutTarget> {
  readonly target: T;
  readonly skillsDir: string;
  readonly agentsDir: string;
  readonly ext: string;
  readonly configPath: string;
  readonly mcpMerge: boolean;
  readonly preservesServerSettings: boolean;
  readonly reportsInvalidTimeout: boolean;
  readonly acceptsMcpReference: boolean;
  readonly agentResets: boolean;
  readonly agentResetAddress?: LayoutAgentResetAddress;
  readonly hooks?: {
    readonly path: string;
    readonly preferences: boolean;
    readonly registration: boolean;
  };
}
export interface LayoutAdapterRegistration<T extends string> {
  readonly descriptor: Omit<LayoutAdapterDescriptor<T>, 'hooks' | 'agentResets' | 'agentResetAddress'> & {
    readonly hooks?: never;
  } & (
    { readonly agentResets: false; readonly agentResetAddress?: never } |
    { readonly agentResets: true; readonly agentResetAddress: LayoutAgentResetAddress }
  );
  load(): LayoutAdapterRenderer;
}
export interface LayoutAdapterRegistry<T extends string = LayoutTarget> {
  list(): readonly LayoutAdapterDescriptor<T>[];
  get(target: string): LayoutAdapterDescriptor<T> | undefined;
}

export interface McpDocument { path: string; schema?: string; section?: string; key: string; servers: Record<string, unknown> }
export interface McpRendering {file: LayoutFile; document?: McpDocument; legacyHashes?: Record<string,string>; empty: boolean}
export interface McpContext {
  policy: LayoutMcpPolicy;
  literal: ReadonlySet<string>;
  watchSource(check: () => void): void;
  report(diagnostic: Omit<LayoutDiagnostic,'path'|'target'> & {path?: string}, summary: string, fatal?: boolean): void;
}
export interface LayoutAdapterRenderer {
  reviewServer?(name: string, definition: Record<string, unknown>, report: McpContext['report']): void;
  renderAgent(agent: AgentDefinition): string;
  renderMcp(servers: Record<string, unknown>, context: McpContext): McpRendering;
  agentResets?(names: readonly string[]): McpDocument & {entry:unknown};
}

export function reportMcpIssues(context: McpContext, issues: {
  dropped: { name: string; keys: string[] }[]; skipped: string[]; unresolved: { name: string; where: string; why?: string }[];
}) {
  for (const {name, keys} of issues.dropped) context.report({code:'unsupported-fields',server:name,keys}, `${name}: unsupported fields ${keys.join(', ')}`);
  for (const name of issues.skipped) context.report({code:'unsupported-transport',server:name}, `${name}: unsupported transport`);
  for (const {name,where,why} of issues.unresolved) context.report({code:'unresolved-placeholder',server:name,field:where,reason:why}, `${name}: unresolved placeholder in ${where}`);
}

export function mcpReporter<T extends string>(adapter: LayoutAdapterDescriptor<T>, policy: LayoutMcpPolicy, diagnostics: LayoutDiagnostic<T>[]): McpContext['report'] {
  return (issue, summary, fatal = false) => {
    const diagnostic = {path:adapter.configPath,target:adapter.target,...issue};
    if (fatal || policy.compatibility !== 'report') throw new LayoutMcpError(`Unsupported ${adapter.target} MCP configuration: ${summary}`, diagnostic);
    diagnostics.push(diagnostic);
  };
}
