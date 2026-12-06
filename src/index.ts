/// <reference types="node" preserve="true" />
export { applyLayout, parseLayout, planLayout, readLayoutState, LayoutConflictError, LayoutMcpError } from './layout/plan.js';
export type { LayoutFile, LayoutInput, LayoutPlan, LayoutResult, LayoutState, LayoutMcpKeyAddress, LayoutResource, LayoutNotice, LayoutApplyOptions, LayoutChangeSet, LayoutMcpPolicy, LayoutDiagnostic, LayoutRule } from './layout/plan.js';
export { layoutAdapterRegistry, createLayoutAdapterRegistry } from './layout/registry.js';
export type { LayoutTarget, LayoutAgentResetAddress, LayoutAdapterDescriptor, LayoutAdapterRegistration, LayoutAdapterRenderer, LayoutAdapterRegistry,
  McpContext, McpDocument, McpRendering } from './layout/adapter.js';
export { planSharedMcpLayout, stageSharedMcpLayout, readSharedMcpState, SharedMcpLayoutError } from './layout/shared-mcp.js';
export type { SharedMcpLayoutInput, SharedMcpLayoutPlan, SharedMcpState, SharedMcpPrevious, SharedMcpDiagnostic, SharedMcpChangeSet } from './layout/shared-mcp.js';
export { createOutputWriter, copyEntries } from './layout/writer.js';
export type { OutputWriter, OutputWriterOptions, OutputMutations, CopyEntry, Staged as StagedOutput, Ownership as OutputOwnership,
  Artifacts as OutputArtifacts, ArtifactChange as ArtifactOutput, Change as OutputChange, WriterMessages } from './layout/writer.js';
export { artifactGroup, artifactLayout } from './layout/artifacts.js';
export type { ArtifactLayout, LayoutArtifactEntry, LayoutArtifactIdentity, LayoutArtifactRejection,
  LayoutArtifactStore, LayoutArtifactStoreIdentity, LayoutArtifactVerification } from './layout/artifacts.js';
export { collectSkills, collectSharedDirs, parseFrontmatter, SHARED_DIR } from './layout/skills.js';
export type { Skill, SkillConflict, SkillSource } from './layout/skills.js';
export { collectSubagents, parseAgentYaml } from './layout/subagents.js';
export type { AgentDefinition, AgentSource } from './layout/subagents.js';
export { collectServers, readServerMap, substituteValues, sameServerConfig, writeToolKey, writeToolRecord } from './layout/mcp.js';
export type { ServerSource } from './layout/mcp.js';
export { directoryLink, isInside, removeEntry, removeTemporarySnapshot, sealSnapshot, switchDirectoryBinding } from './layout/fs.js';
export { createNavigation, ensureWorkspaceDirs, runRepositoryCommand, NavigationError, OriginError } from './git/navigation.js';
export type { NavigationOptions, RepositoryResolution, CheckoutLocation, NavigationProblem } from './git/navigation.js';
export { isUrl, isDiskPath, urlHost, parseUrl, httpsRepoUrl, RouteError } from './git/address.js';
export type { RouteHost } from './git/address.js';
export { WORKSPACE_DIRS, ZONES, REPOS_ZONE, EXTERNAL_ZONE, SANDBOX_ZONE, zoneRoots, zoneRootAt,
  zoneOfNs, nsUnderZone, repoAbsPath, cloneOf, isCloneDir, listClonedRepos } from './git/layout.js';
export { pickProjects } from './git/fuzzy.js';
export type { Candidate } from './git/fuzzy.js';
export { freshenRepo, readDefaultBranch } from './git/fresh.js';
export type { FreshOptions, FreshResult, FreshWarning } from './git/fresh.js';
export { gitClone, gitCloneSha, repoHead, gitToplevel, gitLsRemoteTags, fetchRepositoryRef } from './git/process.js';
export type { GitAuth, RefFetchResult } from './git/process.js';
export { gitLabClient, GitLabError, projectNamespace } from './git/gitlab.js';
export { localStatus, countZone, offDefault, defaultUnknown, aheadUnknown } from './git/state.js';
export type { Contact, ZoneState, StatusIssue } from './git/state.js';
export { enterEntrypoint, entrypointArgv, parseRuntimeTarget, supportsNode } from './runtime.js';
export type { RuntimeTarget, EntrypointOptions } from './runtime.js';
export { bundledAssets } from './resources.js';
export { applyWorkspaceHooks, applyPreparedWorkspaceHooks, inspectWorkspaceHookOperation, inspectWorkspaceHookOwnership, planWorkspaceHooks, prepareWorkspaceHooks, recoverWorkspaceHooks } from './hooks/workspace.js';
export { verifyWorkspaceHookOwnership, type WorkspaceHookVerificationInput } from './hooks/workspace.js';
export { WorkspaceHookVerificationError, type WorkspaceHookVerification, type WorkspaceHookConflictCode } from './hooks/verification.js';
export { inspectWorkspaceRegistration, migrateWorkspaceHookState } from './hooks/workspace.js';
export type { PendingWorkspaceHooks, PreparedWorkspaceHooks, PreparedWorkspaceHookResult } from './hooks/workspace.js';
export type { WorkspaceHookDiagnostic, WorkspacePreferences, WorkspaceRegistration, WorkspaceRegistrationPlan, WorkspaceRegistrationOutcome } from './hooks/options.js';
export type { WorkspaceRegistrationInspection, WorkspaceRegistrationStatus, WorkspaceHookStateLocation, WorkspaceHookStateScope } from './hooks/options.js';
export type { WorkspaceParticipant } from './hooks/hook-operation.js';
export { workspaceHookOutcome, type HookOutcome } from './hooks/outcome.js';
export type { WorkspaceHook, WorkspaceHookBatch, WorkspaceHookBatchScope, WorkspaceHookInput, WorkspaceHookResult, WorkspaceHookScope } from './hooks/workspace.js';
export type { WorkspaceHookEvidence, WorkspaceHookResolution, WorkspaceHookReconciliation, WorkspaceHookReconciliationEvidence } from './hooks/workspace.js';
export type { WorkspaceHookStateMigration } from './hooks/workspace.js';
