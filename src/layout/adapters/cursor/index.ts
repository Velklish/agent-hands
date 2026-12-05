import { descriptor } from './descriptor.js';
import { type AgentDefinition, readOnlyAgent, yamlValue } from '../../subagents.js';
import { type LayoutAdapterRenderer } from '../../adapter.js';
import { renderMcpJson } from '../../mcp.js';

function transpileCursor(a: AgentDefinition) {
  const fm = ['---', `name: ${yamlValue(a.name)}`, `description: ${yamlValue(a.description)}`];
  if (a.model) fm.push(`model: ${yamlValue(a.model)}`);
  if (readOnlyAgent(a)) fm.push('readonly: true');
  fm.push('---', '', String(a.prompt ?? ''));
  return fm.join('\n');
}


const {configPath: path} = descriptor;
export const adapter: LayoutAdapterRenderer = {
  renderAgent: transpileCursor,
  renderMcp(servers) {
    return { file: { path, content: renderMcpJson(servers) }, document: { path, key: 'mcpServers', servers }, empty: !Object.keys(servers).length };
  },
};
