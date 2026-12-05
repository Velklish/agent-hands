import { LayoutMcpError } from './mcp-policy.js';
export function reportMcpIssues(context, issues) {
    for (const { name, keys } of issues.dropped)
        context.report({ code: 'unsupported-fields', server: name, keys }, `${name}: unsupported fields ${keys.join(', ')}`);
    for (const name of issues.skipped)
        context.report({ code: 'unsupported-transport', server: name }, `${name}: unsupported transport`);
    for (const { name, where, why } of issues.unresolved)
        context.report({ code: 'unresolved-placeholder', server: name, field: where, reason: why }, `${name}: unresolved placeholder in ${where}`);
}
export function mcpReporter(adapter, policy, diagnostics) {
    return (issue, summary, fatal = false) => {
        const diagnostic = { path: adapter.configPath, target: adapter.target, ...issue };
        if (fatal || policy.compatibility !== 'report')
            throw new LayoutMcpError(`Unsupported ${adapter.target} MCP configuration: ${summary}`, diagnostic);
        diagnostics.push(diagnostic);
    };
}
