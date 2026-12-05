import type { LayoutAdapterDescriptor } from '../../adapter.js';

export const projectSettingsPath = '.claude/settings.local.json';

export const descriptor = {
  target: 'claude', skillsDir: '.claude/skills', agentsDir: '.claude/agents', ext: 'md',
  configPath: '.mcp.json', mcpMerge: true, preservesServerSettings: true,
  reportsInvalidTimeout: false, acceptsMcpReference: false, agentResets: false,
  hooks: {path: '.claude/settings.json', preferences: true, registration: true},
} satisfies LayoutAdapterDescriptor<'claude'>;
