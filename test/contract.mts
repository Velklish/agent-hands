import { applyLayout, parseLayout, planLayout, readLayoutState, type LayoutChangeSet, type LayoutInput, type LayoutPlan, type LayoutResult } from 'agent-hands';
import { planWorkspaceHooks, applyWorkspaceHooks, recoverWorkspaceHooks, type WorkspaceHookDiagnostic, type WorkspaceHookInput, type WorkspaceHookResult } from 'agent-hands';
import { freshenRepo, type FreshWarning } from 'agent-hands';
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
