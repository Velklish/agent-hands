import type { LayoutAdapterDescriptor } from '../../adapter.js';

export const legacyAgentResetEntry = Object.freeze({disabled:true});

export const descriptor = {
  target: 'opencode', skillsDir: '.opencode/skills', agentsDir: '.opencode/agents', ext: 'md',
  configPath: 'opencode.json', mcpMerge: true, preservesServerSettings: false,
  reportsInvalidTimeout: true, acceptsMcpReference: false, agentResets: true,
  agentResetAddress: {path:'.opencode/opencode.json',key:'agents'},
} satisfies LayoutAdapterDescriptor<'opencode'>;
