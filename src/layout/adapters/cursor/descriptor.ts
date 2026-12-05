import type { LayoutAdapterDescriptor } from '../../adapter.js';

export const descriptor = {
  target: 'cursor', skillsDir: '.cursor/skills', agentsDir: '.cursor/agents', ext: 'md',
  configPath: '.cursor/mcp.json', mcpMerge: true, preservesServerSettings: true,
  reportsInvalidTimeout: false, acceptsMcpReference: false, agentResets: false,
  hooks: {path: '.cursor/hooks.json', preferences: false, registration: false},
} satisfies LayoutAdapterDescriptor<'cursor'>;
