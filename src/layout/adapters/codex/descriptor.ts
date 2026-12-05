import type { LayoutAdapterDescriptor } from '../../adapter.js';

export const descriptor = {
  target: 'codex', skillsDir: '.codex/skills', agentsDir: '.codex/agents', ext: 'toml',
  configPath: '.codex/config.toml', mcpMerge: false, preservesServerSettings: false,
  reportsInvalidTimeout: false, acceptsMcpReference: true, agentResets: false,
  hooks: {path: '.codex/hooks.json', preferences: false, registration: false},
} satisfies LayoutAdapterDescriptor<'codex'>;
