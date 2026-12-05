import path from 'node:path';
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, realpathSync } from 'node:fs';
import { destination, prepareJsonServer, prepareServers, readHashes, readLayoutState } from './engine.js';
import { mergeMcpServers, object, sameServerConfig, serverHash } from './mcp.js';
import { readMcpPolicy } from './mcp-policy.js';
import { fields, stringList } from './stdio.js';
const output = '.mcp.json';
const target = 'shared-mcp';
const sharedMcpPlanBrand = Symbol('shared MCP plan');
export class SharedMcpLayoutError extends TypeError {
    diagnostic;
    constructor(diagnostic) {
        super(`${output}: ${diagnostic.reason ?? diagnostic.code}`);
        this.diagnostic = diagnostic;
    }
}
function fail(code, reason, server) {
    throw new SharedMcpLayoutError({ target, path: output, code, reason, ...(server !== undefined && { server }) });
}
export function readSharedMcpState(value) {
    try {
        const raw = fields(value, 'shared MCP state', ['version', 'target', 'created', 'serverKeys']);
        if (raw.version === 1 && raw.target === target && typeof raw.created === 'boolean') {
            return { version: 1, target, serverKeys: readHashes(raw.serverKeys), created: raw.created };
        }
    }
    catch { /* Ownership diagnostics never contain source values. */ }
    return fail('invalid-ownership', 'invalid shared MCP receipt');
}
function snapshot(root) {
    const dir = lstatSync(root, { bigint: true });
    if (!dir.isDirectory())
        throw new TypeError('Expected a regular workspace root');
    const file = path.join(root, output);
    const stat = lstatSync(file, { bigint: true, throwIfNoEntry: false });
    if (stat && !stat.isFile())
        throw new TypeError('Expected a regular MCP document');
    const directory = [dir.dev, dir.ino].join(':');
    if (!stat)
        return { identity: directory, bytes: undefined };
    const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
        const opened = fstatSync(fd, { bigint: true });
        if (opened.dev !== stat.dev || opened.ino !== stat.ino || !opened.isFile())
            throw new TypeError('MCP document changed');
        return { identity: [directory, opened.dev, opened.ino, opened.mode, opened.nlink].join(':'), bytes: readFileSync(fd) };
    }
    finally {
        closeSync(fd);
    }
}
const plans = new WeakMap();
function physicalRoot(inputRoot) {
    if (!lstatSync(inputRoot).isDirectory())
        throw new TypeError('Expected a regular workspace root');
    return realpathSync.native(inputRoot);
}
export function planSharedMcpLayout(input) {
    try {
        const raw = fields(input, 'shared MCP layout', ['root', 'servers', 'env', 'mcp']);
        if (typeof raw.root !== 'string' || !path.isAbsolute(raw.root))
            throw new TypeError();
        // A parent component may resolve differently on disk and in a caller's path.join().
        if (raw.root.split(process.platform === 'win32' ? /[\\/]/ : '/').includes('..'))
            throw new TypeError();
        const inputRoot = path.resolve(raw.root);
        const root = physicalRoot(inputRoot);
        const policy = readMcpPolicy(raw.mcp === undefined ? undefined : fields(raw.mcp, 'shared MCP policy', ['placeholders', 'compatibility', 'unowned', 'removeEmpty', 'emitEmpty']));
        if (policy.unowned === 'adopt-identical')
            throw new TypeError();
        const { resolved } = prepareServers(raw, policy, prepareJsonServer);
        const plan = Object.freeze({ [sharedMcpPlanBrand]: true, root });
        plans.set(plan, { inputRoot, servers: resolved, policy, before: snapshot(root) });
        return plan;
    }
    catch {
        return fail('invalid-document', 'invalid shared MCP input or output path');
    }
}
function ownership(root, previous) {
    try {
        const raw = fields(previous, 'previous ownership', ['kind', 'state', 'unprovenNames']);
        if (raw.kind === 'empty' && Object.keys(raw).length === 1)
            return { keys: {}, created: false, unproven: [] };
        if (raw.kind === 'current' && !Object.hasOwn(raw, 'unprovenNames')) {
            const state = readSharedMcpState(raw.state);
            return { keys: state.serverKeys, created: state.created, unproven: [] };
        }
        if (raw.kind === 'legacy-claude') {
            const state = readLayoutState(raw.state);
            if (state.target !== undefined && state.target !== 'claude')
                return fail('ownership-conflict', 'receipt belongs to another harness');
            if (state.target === undefined)
                readLayoutState({ ...state, target: 'claude' });
            if (Object.keys(state.files).some(file => path.resolve(root, file.replaceAll('\\', '/')).toLowerCase() === path.resolve(root, output).toLowerCase())) {
                return fail('ownership-conflict', 'legacy receipt claims the whole MCP document');
            }
            const keys = state.serverKeys?.[output] ?? {};
            const created = state.createdMcp?.includes(output) ?? false;
            const unproven = raw.unprovenNames === undefined ? [] : stringList(raw.unprovenNames, 'invalid unproven names');
            delete state.serverKeys?.[output];
            if (state.createdMcp)
                state.createdMcp = state.createdMcp.filter(rel => rel !== output);
            if (object(raw.state) && !Object.hasOwn(raw.state, 'serverKeys'))
                delete state.serverKeys;
            if (object(raw.state) && !Object.hasOwn(raw.state, 'createdMcp'))
                delete state.createdMcp;
            return { keys, created, unproven, remainingClaudeState: state };
        }
    }
    catch (error) {
        if (error instanceof SharedMcpLayoutError)
            throw error;
    }
    return fail('invalid-ownership', 'invalid previous ownership');
}
// JSON.parse rounds numbers and silently drops duplicate members. Neither can
// be used as evidence for ownership or rewritten into a foreign field.
function decimal(token) {
    const [mantissa, exponent = '0'] = token.toLowerCase().split('e');
    const [whole, fraction = ''] = mantissa.replace('-', '').split('.');
    const digits = (whole + fraction).replace(/^0+/, '');
    if (!digits)
        return '0';
    const significant = digits.replace(/0+$/, '');
    return [mantissa.startsWith('-'), significant, Number(exponent) - fraction.length + digits.length - significant.length].join(':');
}
function document(bytes) {
    if (!bytes)
        return {};
    try {
        const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
        let members = 0;
        const value = JSON.parse(text, (_key, entry, context) => {
            if (object(entry))
                members += Object.keys(entry).length;
            if (typeof entry === 'number' && (!Number.isFinite(entry) || Object.is(entry, -0) || (context?.source !== undefined &&
                decimal(context.source) !== decimal(String(entry)))))
                throw new TypeError();
            return entry;
        });
        let encodedMembers = 0;
        for (const token of text.matchAll(/"(?:\\.|[^"\\])*"|:/g))
            if (token[0] === ':')
                encodedMembers++;
        if (members !== encodedMembers)
            throw new TypeError();
        if (object(value) && (value.mcpServers === undefined || object(value.mcpServers)))
            return value;
    }
    catch { /* JSON errors may include document bytes. */ }
    return fail('invalid-document', 'expected a JSON object with an optional server map');
}
export async function stageSharedMcpLayout(plan, previous) {
    const application = plans.get(plan);
    if (!application)
        return fail('invalid-document', 'expected a shared MCP plan');
    const { inputRoot, servers, policy, before } = application;
    const assertDocumentCurrent = () => {
        try {
            if (physicalRoot(inputRoot) !== plan.root)
                throw new TypeError();
            const now = snapshot(plan.root);
            if (now.identity === before.identity && (before.bytes ? now.bytes?.equals(before.bytes) : !now.bytes))
                return;
        }
        catch { /* A missing root or a changed file type invalidates the plan. */ }
        fail('stale-output', 'MCP document changed since planning');
    };
    assertDocumentCurrent();
    const prior = ownership(plan.root, previous);
    const legacyPaths = Object.keys(prior.remainingClaudeState?.files ?? {});
    const assertLegacyPaths = (code) => {
        try {
            for (const rel of legacyPaths)
                destination(plan.root, rel);
        }
        catch {
            fail(code, 'unsafe legacy ownership path');
        }
    };
    assertLegacyPaths('invalid-ownership');
    const doc = document(before.bytes);
    const old = (doc.mcpServers ?? {});
    for (const name of prior.unproven) {
        if (Object.hasOwn(old, name))
            fail('ownership-conflict', 'legacy server ownership is unproven', name);
    }
    const verified = Object.keys(prior.keys).filter(name => Object.hasOwn(old, name));
    for (const name of verified) {
        if (serverHash(old[name]) !== prior.keys[name])
            fail('edited-server', 'owned MCP server has changed', name);
    }
    const merged = mergeMcpServers(doc, servers, verified);
    const diagnostics = [];
    for (const server of merged.kept) {
        if (policy.unowned !== 'preserve')
            fail('foreign-server', 'MCP server already exists', server);
        diagnostics.push({ code: 'foreign-server', target, path: output, server });
    }
    const empty = !Object.keys(merged.servers).length && Object.keys(doc).every(key => key === 'mcpServers');
    const remove = !!before.bytes && empty && !policy.emitEmpty && policy.removeEmpty !== 'keep' &&
        (prior.created || (policy.removeEmpty === 'owned-keys' && verified.length > 0));
    const write = !remove && (merged.owned.length > 0 || verified.length > 0 || (!before.bytes && policy.emitEmpty)) &&
        !sameServerConfig(doc, merged.document);
    const state = { version: 1, target,
        serverKeys: Object.fromEntries(merged.owned.map(name => [name, serverHash(servers[name])])),
        created: !remove && (before.bytes ? prior.created : !!write) };
    return {
        writes: write ? [{ path: output, content: JSON.stringify(merged.document, null, 2) + '\n', secure: true }] : [],
        removes: remove ? [output] : [], state, diagnostics,
        assertCurrent() {
            assertDocumentCurrent();
            assertLegacyPaths('stale-output');
        },
        ...(prior.remainingClaudeState && { remainingClaudeState: prior.remainingClaudeState }),
    };
}
