import type { LayoutAdapterDescriptor } from '../../adapter.js';

export const agentResetPath = '.opencode/opencode.json';

export const descriptor = {
  target: 'opencode', skillsDir: '.opencode/skills', agentsDir: '.opencode/agents', ext: 'md',
  configPath: 'opencode.json', mcpMerge: true, preservesServerSettings: false,
  reportsInvalidTimeout: true, acceptsMcpReference: false, agentResets: true,
} satisfies LayoutAdapterDescriptor<'opencode'>;
