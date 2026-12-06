import { applyLayout, parseLayout, planLayout, readLayoutState, type LayoutChangeSet, type LayoutInput, type LayoutPlan, type LayoutResult } from 'agent-hands';
import { verifyWorkspaceHookOwnership, WorkspaceHookVerificationError, type WorkspaceHookVerificationInput, type WorkspaceHookVerification, type WorkspaceHookConflictCode, planWorkspaceHooks, applyWorkspaceHooks, recoverWorkspaceHooks, type WorkspaceHookDiagnostic, type WorkspaceHookInput, type WorkspaceHookResult } from 'agent-hands';
import { freshenRepo, type FreshWarning } from 'agent-hands';
import { createLayoutAdapterRegistry, layoutAdapterRegistry, type LayoutAgentResetAddress, type LayoutMcpKeyAddress, type LayoutAdapterDescriptor, type LayoutAdapterRegistration,
  type LayoutAdapterRegistry, type LayoutAdapterRenderer, type LayoutApplyOptions, type LayoutDiagnostic,
  type LayoutState, type LayoutTarget, type McpContext, type McpDocument, type McpRendering } from 'agent-hands';
import { artifactLayout, type ArtifactLayout, type LayoutArtifactEntry, type LayoutArtifactIdentity,
  type LayoutArtifactRejection, type LayoutArtifactStore, type LayoutArtifactVerification, type OutputArtifacts,
  type StagedOutput } from 'agent-hands';

const artifactStore: LayoutArtifactStore = {
  root: '/example', artifacts: '/example/artifacts', renderer: '1',
  trustedArtifacts: { path: '/example/artifacts', dev: '1', ino: '2' },
  reject(reason: LayoutArtifactRejection) { throw new Error(reason); },
};
const artifacts: ArtifactLayout = artifactLayout(['example'], artifactStore);
// @ts-expect-error The consumer must pass its previously confirmed physical artifact directory.
artifactLayout(['example'], { root: '/example', artifacts: '/example/artifacts', renderer: '1' });
const writerArtifacts: OutputArtifacts = artifacts;
void writerArtifacts;
const plannedEntries = (staged: readonly StagedOutput[]) => {
  const entries: readonly LayoutArtifactEntry[] = [...staged, { rel: 'example/file', newHash: 'expected', buf: 'bytes' }];
  const identity: LayoutArtifactIdentity | null = artifacts.identify('example', entries);
  if (!identity) return;
  const verified: LayoutArtifactVerification = artifacts.verifyPublished('example', entries, identity.target);
  switch (verified.status) {
    case 'incomplete': {
      const missing: readonly string[] = verified.missing;
      void missing;
      verified.assertCurrent();
      break;
    }
    case 'missing':
    case 'verified':
      verified.assertCurrent();
      break;
    case 'conflict':
      void verified.code;
      // @ts-expect-error Conflicts carry no verification guard.
      verified.assertCurrent();
      break;
    default: {
      const exhaustive: never = verified;
      return exhaustive;
    }
  }
};
void plannedEntries;

function renderFreshWarning(warning: FreshWarning): string {
  switch (warning.code) {
    case 'not-repo': return `Not a repository: ${warning.repoAbs}`;
    case 'no-origin': return 'No origin';
    case 'unknown-default': return 'Unknown default branch';
    case 'local-timeout': return `${warning.command} timed out after ${warning.timeoutMs} ms`;
    case 'local-terminated': return `${warning.command} terminated with ${warning.signal}`;
    case 'git-launch': return `Could not start Git ${warning.command}: ${warning.detail}`;
    case 'fetch': return 'Fetch failed';
    case 'missing-local': return `Missing local branch ${warning.branch}`;
    case 'unknown-divergence': return `Unknown divergence for ${warning.branch}`;
    case 'blocked': return `Update blocked for ${warning.branch}`;
    case 'update': return `Update failed for ${warning.branch}`;
  }
  const exhaustive: never = warning;
  return exhaustive;
}
void freshenRepo('/project').warnings.map(renderFreshWarning);

const hookInput: WorkspaceHookInput = { root:'/example',target:'claude',enabled:true,hooks:[{ owner:'example',event:'SessionStart',command:'example',timeout:4 }] };
const verificationInput: WorkspaceHookVerificationInput = {...hookInput,wanted:hookInput};
const verification: WorkspaceHookVerification = verifyWorkspaceHookOwnership(verificationInput);
if (verification.status === 'conflict') {
  const code: WorkspaceHookConflictCode = verification.code;
  void code;
} else if (verification.status !== 'missing-receipt') {
  const encoding: 'canonical' | 'legacy' = verification.encoding;
  const owners: readonly string[] = verification.owners;
  void [encoding,owners,verification.released];
  try { verification.assertCurrent(); }
  catch (error) { if (!(error instanceof WorkspaceHookVerificationError && error.code === 'stale-snapshot')) throw error; }
}
const hookResult: WorkspaceHookResult = planWorkspaceHooks(hookInput);
const hookDiagnostics: readonly WorkspaceHookDiagnostic[] | undefined = hookResult.diagnostics;
void hookDiagnostics;
applyWorkspaceHooks({root:hookInput.root,selections:[hookInput]});
recoverWorkspaceHooks({root:hookInput.root,targets:['cursor','codex']});
// @ts-expect-error Ownership paths are internal.
applyWorkspaceHooks({...hookInput,state:'/override'});

const input: LayoutInput = { root: '/project', target: 'cursor', skills: [], servers: [], subagents: [], rules: [] };
const plan: LayoutPlan = planLayout(input);
const raw: unknown = JSON.parse('{}');
const applied: Promise<LayoutResult> = applyLayout(plan, readLayoutState(raw));
void applied;
void applyLayout(parseLayout(raw));

// @ts-expect-error Invalid tool identifiers are not accepted by typed callers.
planLayout({ ...input, target: 'crusor' });
// @ts-expect-error Required content is not optional.
planLayout({ root: input.root, target: input.target, skills: [], servers: [], subagents: [] });
// @ts-expect-error Display data is not an applicable plan.
void applyLayout({ root: '/project', files: [] });

for (const target of ['cursor', 'codex'] as const) {
  const selected: LayoutInput = { ...input, target };
  const result: Promise<LayoutResult> = applyLayout(planLayout(selected));
  void result;
}

const staged = (changes: LayoutChangeSet) => {
  changes.assertCurrent();
  const ownership = readLayoutState(JSON.parse(JSON.stringify(changes.state)));
  for (const write of changes.writes) void (write.secure && write.path);
  void ownership;
};
void applyLayout(planLayout({...input,scope:'mcp',mcp:{compatibility:'report',unowned:'adopt-identical'},
  rules:[{path:'/project/rules.md',optional:true}],servers:[{name:'example',placeholders:'literal',definition:{command:'node'}}]}),undefined,{stage:staged});
// @ts-expect-error A caller cannot name an output path in the MCP policy.
planLayout({...input,mcp:{path:'.custom'}});

import { planSharedMcpLayout, stageSharedMcpLayout, readSharedMcpState, SharedMcpLayoutError,
  type SharedMcpLayoutInput, type SharedMcpLayoutPlan, type SharedMcpPrevious, type SharedMcpChangeSet,
  type SharedMcpDiagnostic, type SharedMcpState } from 'agent-hands';

const sharedInput: SharedMcpLayoutInput = {root:input.root,servers:[],mcp:{unowned:'preserve'}};
const sharedPlan: SharedMcpLayoutPlan = planSharedMcpLayout(sharedInput);
const previous: SharedMcpPrevious = {kind:'current',state:readSharedMcpState(raw)};
const shared: SharedMcpChangeSet = await stageSharedMcpLayout(sharedPlan,previous);
const receipt: SharedMcpState = shared.state;
const remaining: LayoutState | undefined = shared.remainingClaudeState;
const diagnostics: readonly SharedMcpDiagnostic[] = shared.diagnostics;
if (raw instanceof SharedMcpLayoutError) { const target: 'shared-mcp' = raw.diagnostic.target; void target; }
void [receipt,remaining,diagnostics,shared.assertCurrent];
// @ts-expect-error A shared destination cannot take a harness.
planSharedMcpLayout({...sharedInput,target:'claude'});
// @ts-expect-error Shared ownership cannot adopt foreign entries.
planSharedMcpLayout({...sharedInput,mcp:{unowned:'adopt-identical'}});
// @ts-expect-error A serialized preview is not an applicable plan.
void stageSharedMcpLayout({root:input.root},previous);
// @ts-expect-error Choose a single previous owner.
void stageSharedMcpLayout(sharedPlan,{kind:'empty',state:receipt});

const descriptor = {
  target: 'fixture', skillsDir: '.fixture/skills', agentsDir: '.fixture/agents', ext: 'md',
  configPath: '.fixture/mcp.json', mcpMerge: true, preservesServerSettings: false,
  reportsInvalidTimeout: false, acceptsMcpReference: false, agentResets: false,
} satisfies LayoutAdapterDescriptor<'fixture'>;
const registration: LayoutAdapterRegistration<'fixture'> = {
  descriptor,
  load(): LayoutAdapterRenderer {
    return {
      renderAgent: agent => String(agent.prompt ?? ''),
      renderMcp(servers: Record<string, unknown>, _context: McpContext): McpRendering {
        const document: McpDocument = {path: descriptor.configPath, key: 'servers', servers};
        return {file: {path: document.path, content: JSON.stringify({servers})}, document, empty: !Object.keys(servers).length};
      },
    };
  },
};
type ExtendedTarget = LayoutTarget | 'fixture';
const builtins: LayoutAdapterRegistry = layoutAdapterRegistry;
const registry: LayoutAdapterRegistry<ExtendedTarget> = createLayoutAdapterRegistry([registration]);
const listed: readonly LayoutAdapterDescriptor<ExtendedTarget>[] = registry.list();
void listed;
void builtins.get('unknown');
const extendedInput: LayoutInput<ExtendedTarget> = {...input, target:'fixture'};
const extendedPlan: LayoutPlan<ExtendedTarget> = planLayout(extendedInput, registry);
const extendedState: LayoutState<ExtendedTarget> = readLayoutState(raw, registry);
const extendedOptions: LayoutApplyOptions<ExtendedTarget> = {
  stage(changes: LayoutChangeSet<ExtendedTarget>) {
    const diagnostics: readonly LayoutDiagnostic<ExtendedTarget>[] = changes.diagnostics;
    void diagnostics;
  },
};
const extendedResult: Promise<LayoutResult<ExtendedTarget>> = applyLayout(extendedPlan, extendedState, extendedOptions);
void extendedResult;
void applyLayout(parseLayout(raw, registry), extendedState);
const mcpAddress: LayoutMcpKeyAddress = {section:'settings',key:'servers'};
const mcpReceipt: LayoutState<ExtendedTarget> = {target:'fixture',files:{},
  serverKeys:{[descriptor.configPath]:{tool:'a'.repeat(64)}},
  mcpKeyAddresses:{[descriptor.configPath]:mcpAddress}};
void applyLayout(extendedPlan,readLayoutState(mcpReceipt,registry));
// @ts-expect-error The selected registry determines available targets.
planLayout({...input, target:'unregistered'}, registry);
// @ts-expect-error Default operations cannot use a local target.
planLayout(extendedInput);
// @ts-expect-error An ownership receipt cannot widen the target type of a plan.
void applyLayout(extendedPlan, {target:'unregistered', files:{}});
// @ts-expect-error An apply callback cannot widen the target type of a plan.
void applyLayout(extendedPlan, undefined, {stage: (_: LayoutChangeSet<'unregistered'>) => {}});
// @ts-expect-error Local adapters cannot register command hook formats.
const withHooks: LayoutAdapterRegistration<'fixture'> = {...registration, descriptor: {...descriptor, hooks:{path:'hooks.json', preferences:false, registration:false}}};
void withHooks;

const resetAddress: LayoutAgentResetAddress = {path:'.fixture/reset.json',section:'settings',key:'agents'};
const resetRegistration: LayoutAdapterRegistration<'fixture'> = {
  descriptor: {...descriptor,agentResets:true,agentResetAddress:resetAddress},
  load: () => ({...registration.load(),agentResets: names => ({
    ...resetAddress,entry:{disabled:true},servers:Object.fromEntries(names.map(name => [name,{disabled:true}])),
  })}),
};
const resetRegistry = createLayoutAdapterRegistry([resetRegistration]);
const resetState: LayoutState<ExtendedTarget> = {target:'fixture',files:{},agentResets:['probe'],agentResetAddress:resetAddress,
  agentResetHashes:{probe:'66908b57b5b353bacc1d5eb1716bcc4c9c5bfb141c622180bbfc51d2fec68f35'}};
void applyLayout(planLayout(extendedInput,resetRegistry),readLayoutState(resetState,resetRegistry));

// @ts-expect-error Local reset support requires a declared address.
const unspecifiedAddress: LayoutAdapterRegistration<'fixture'> = {...registration,descriptor:{...descriptor,agentResets:true}};
// @ts-expect-error An adapter without reset support cannot claim an address.
const unsupportedAddress: LayoutAdapterRegistration<'fixture'> = {...registration,descriptor:{...descriptor,agentResetAddress:resetAddress}};
void unspecifiedAddress;
void unsupportedAddress;
