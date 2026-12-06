# Workspace resources

Import `planLayout`, `parseLayout`, `applyLayout` and `readLayoutState` from `agent-hands`.
`planLayout` accepts typed input. `parseLayout` validates the same shape from an unknown value
and produces an applicable plan; it does not deserialize a plan. Both take an absolute workspace
root, one selected harness and explicit lists of skills, agents, servers and rule files. They do not
discover a repository, read a workspace manifest, resolve versions or run a harness.

Planning reads selected sources and does not write the workspace. `files` previews generated
resources; for a shared JSON document it shows only the generated fragment, before merging.
The plan is an in-memory value; pass the exact returned object to `applyLayout`. Replan after a source change.
`requiredVars` names unresolved references from values, and may not be present. Supply environment
values only when they may be written into the resulting configuration. Do not log plans that contain secrets.

`resources` describes each prepared skill file, shared supporting file and subagent by logical owner.
Match a record's `path` to `files`, and use `relativePath` within that resource rather than parsing a
harness path. Shared files point to the corresponding `sharedDirs` input by zero-based `sourceIndex`.
If several sources supply the same shared file with identical bytes and mode, the first source owns
the preview record. Rules and MCP previews are not selected content resources.

By default a linked or special file in a source tree is an error. An integrating caller that already
warns and skips such supporting files can opt in with `supportingFiles: 'skip-nonregular'`. `notices`
names each skipped resource without opening it. A selected skill still needs a regular `SKILL.md`.

| Target | Skill and agent directories | Tool server document |
|---|---|---|
| Claude Code | `.claude/skills/`, `.claude/agents/` | `.mcp.json`, owned server keys |
| Cursor | `.cursor/skills/`, `.cursor/agents/` | `.cursor/mcp.json`, owned server keys |
| Codex | `.codex/skills/`, `.codex/agents/` | `.codex/config.toml`, whole file; refuses a foreign file |
| OpenCode | `.opencode/skills/`, `.opencode/agents/` | `opencode.json`, owned server keys |

### Adapter registry

`layoutAdapterRegistry.list()` returns the built-in descriptors. `get(target)` returns one descriptor
or `undefined`. Both calls read immutable metadata without loading renderers or starting clients.
Each descriptor declares the resource paths, agent extension, MCP capabilities and optional
command hook capabilities. The standard CLI uses this registry.

Use `createLayoutAdapterRegistry([{ descriptor, load }])` to add targets in a JavaScript or TypeScript
caller. Supply the returned registry to `planLayout(input, registry)`, `parseLayout(value, registry)`
and `readLayoutState(value, registry)`. The plan retains its registry for `applyLayout`. The built-in
targets remain available in the extended registry. Local registrations cover layout only.

`load()` supplies the agent and MCP renderers and, when declared, the inherited agent reset renderer.
`renderMcp` returns the advertised config path and supplies a per-key document for key merging.
The plan keeps its own copy of the renderer's output and ownership data. A renderer may reuse
its working objects for another plan.
Duplicate and reserved IDs, including `shared-mcp`, are refused with `TypeError`. Planning also refuses
unknown targets, unsupported requested capabilities or a renderer that disagrees with its descriptor.
Local output paths must be disjoint from other targets' claimed paths, including native workspace
hook files and state. The registry checks equal, ancestor and descendant paths without regard
to case. It also checks declared reset paths before loading renderers. Planning refuses resource
files that collide with the selected MCP document.
If the selected implementation is missing, planning reports the module loading error. The caller can
still list descriptors and decode receipts without that implementation.

### Rules

Rules are copied in order to
`.agents/rules/<target>/0001.md`, `.agents/rules/<target>/0002.md`, and so on. Select these files
explicitly in the session; applying a layout does not instruct a running agent to read them.

### Scoped planning and MCP policies

Set `scope: 'mcp'` to manage only the selected target's connection documents, leaving previously
owned resource files in place. The Claude adapter continues to manage `.mcp.json` for callers
with a Claude layout receipt. For a root shared by several readers, use [shared MCP ownership](#shared-mcp-ownership).
Set `scope: 'resources'` to leave MCP documents and ownership alone. `rulesMode: 'select'`
returns the ordered `plan.rules` without reading or copying rule bodies. Use `{ path, optional: true }`
to omit a missing optional rule. Both optional and required rules must be regular files when present.
Selection leaves previously copied rules on disk and retains them in the layout's ownership state.
The default copies the selected files and reconciles that ownership.

Standalone defaults remain strict. Set `mcp.compatibility: 'report'` only when the caller can
report incomplete native rendering. `plan.diagnostics` and `LayoutResult.diagnostics` name
the target, path, issue and relevant server or field without its value. Malformed documents and
edited owned entries still refuse the operation. `LayoutMcpError.diagnostic` carries details
for refusals that can be presented by the caller. JSON targets retain JSON-compatible source
settings in report mode. Native adapters report fields they cannot represent. Codex refuses an
invalid timeout. OpenCode report mode reports and omits a timeout that cannot be expressed exactly.
A strict plan rejects a non-positive timeout while reading the definition, and the adapter refuses
a positive timeout that is not a whole number of milliseconds or whose millisecond count exceeds
9007199254740991.

Use `mcp.placeholders: 'literal'` for definitions that are already prepared; specify
`placeholders` on an individual server entry to override the selection default. Literal definitions
are never substituted or converted to native environment references. Report mode can preserve
unresolved text while naming the affected field. Codex accepts single-line `comments` and can
check transport conflicts against an explicit absolute `transportReference` without writing it.

Use `mcp.mode: 'replace'` for a generated, whole-file-owned config and `mcp.emitEmpty` to create
it even when the selection is empty. The default reconciles individual keys where supported.
In key mode, `unowned: 'adopt-identical'` adopts equal entries and reports differing entries
without replacing them. `unowned: 'preserve'` never adopts existing entries. By default, only a
created, empty document may be removed. `removeEmpty: 'owned-keys'` also permits retiring a
flat document when removing verified keys is what empties it; `removeEmpty: 'keep'` retains it.
OpenCode's `resetInheritedAgents` is an explicit option for project agent resets in its nested
document; foreign resets are not adopted. Root MCP keys and inherited resets have separate ownership.

### Local agent reset addresses

A local registration with `agentResets: true` must specify `agentResetAddress`. A registration
with `agentResets: false` omits it. The same address shape is exported for the descriptor
and ownership state.

```ts
interface LayoutAgentResetAddress {
  readonly path: string;
  readonly section?: string;
  readonly key: string;
}
```

The path is relative to the workspace root with slash separators. It must be disjoint from
resource directories, MCP files and other claimed outputs. The section, when present, selects
an object within the document. The key selects the agent map within that object, or at the
document root if the section is omitted. Reset writes require a regular file when the
destination exists, with no symbolic links along the path or hard links to the file.

The renderer must return the declared address. A plan for a reset-capable target captures the
rendered document during planning, including the empty selection used for cleanup. The planned
server map is converted to the JSON values that will be written. Before changing an owned name,
apply verifies any existing value against the fingerprint in the previous receipt. A recipe
update can replace an unchanged owned value. An edited value causes a refusal even if it matches
the new recipe. Sibling sections and unowned entries are preserved.

A local receipt includes the address and `agentResetHashes`, a map from each owned name to the
SHA-256 of its written value serialized as JSON with sorted object keys.

```json
{
  "target": "example",
  "files": {},
  "serverKeys": {},
  "createdMcp": [],
  "agentResets": ["probe"],
  "agentResetAddress": {
    "path": ".example/reset.json",
    "section": "settings",
    "key": "agents"
  },
  "agentResetHashes": {
    "probe": "66908b57b5b353bacc1d5eb1716bcc4c9c5bfb141c622180bbfc51d2fec68f35"
  }
}
```

The reader checks the saved address against the selected descriptor, including after registry
recreation. A local receipt with owned names and missing proof of the address or values can be
decoded, and applying it fails before staging. OpenCode continues to use its original receipt
shape. A historical receipt can omit `target` and authorize removal only at the top-level
`agents` key of `.opencode/opencode.json`, with the historical value `{"disabled":true}`.

```json
{
  "target": "opencode",
  "files": {},
  "serverKeys": {},
  "createdMcp": [],
  "agentResets": ["probe"]
}
```

The OpenCode project file is `opencode.json`. Owned servers live under `mcp.servers`, not directly
under `mcp`. A local server is `type: "local"` with a command array and an optional `environment`
map. A remote server is `type: "remote"` with a URL and optional string headers. `type: "sse"` is
not a project transport. A positive `tool_timeout_sec` with at most three decimal places becomes
`timeout.execution` in whole milliseconds when that count is a safe integer, at most
9007199254740991. `9007199254741` seconds is 9007199254741000 milliseconds and is not converted.
A missing timeout is omitted in both modes and is not an error. With `mcp.compatibility: 'report'`,
a timeout that is not a positive finite number, that cannot be represented as whole milliseconds,
or whose millisecond count exceeds 9007199254740991, is omitted and reported, and the rest of the
plan continues. A strict plan rejects `tool_timeout_sec: 0` and any other non-positive timeout
while reading the definition. A strict plan also refuses a positive timeout that is not a whole
number of milliseconds, such as `0.0005`, or whose millisecond count exceeds 9007199254740991,
before a file is written. The same receipt still matches a
previously stored server that had no timeout. Merging a project file keeps unrelated keys,
including a foreign server, a foreign `mcp.timeout`, and other
top-level fields. A document that is not JSON, or whose server map is not an object, is refused
and left unchanged.

The pinned OpenCode schema names `mcp.servers`, a positive `timeout.execution`, and `oauth: false`
on a remote server. The project definition has no `oauth` field. Passing one is refused before a
file is written, including when compatibility is `report` and the same plan contains a valid
server. The check runs before a server with no command or URL is skipped. Omitting the field is
not a request to disable OAuth. This package does not write the process entries `OPENCODE_CONFIG`
and `OPENCODE_CONFIG_CONTENT`. Those are separate from `opencode.json`. A launcher that shares one
local server across the project file and those process entries keeps the same command and
distinguishes the three inputs by where the document was read. `OPENCODE_CONFIG` is a filesystem
path. `OPENCODE_CONFIG_CONTENT` is a JSON string of `{ "mcp": { "servers": { ... } } }`, not a path.
The shared executable server is `test/adapters/opencode/fixtures/ah-pb-fixture.mjs`, blob
`89844a2590585d9401f682b846222c6e0e14ec16` from `0c6d71a204876a67b1ff24e7f0613c6bc9d15f24`. It
answers `ping` with `pong`.
The tagged source archive does not include a client binary, so this package does not demonstrate
loading, discovery, a tool call, timeout enforcement, or OAuth by that client.

For ownership migration, `plan.mcpFingerprints` exposes native key hashes, not native records.
The engine serializes the renderer's original map under its document key and uses an independent
JSON copy for the merge and fingerprints. Prototype `toJSON()` methods apply, and a date contributes
its serialized ISO string. Planning rejects serialization that changes the set of entry names.
Compute legacy fingerprints from the previous source definitions, never by modifying the
current on-disk entry. Report mode allows a key that already exactly matches the newly planned
value to reconcile idempotently.

### Shared MCP ownership

`planSharedMcpLayout({root, servers, env, mcp})` prepares the root `.mcp.json` without selecting
a harness. The caller selects the servers allowed for its readers and supplies one combined list.
`stageSharedMcpLayout(plan, previous)` returns secure writes, removes, diagnostics and the next
receipt. It merges individual `mcpServers` keys. Other servers and document fields stay in place.
Use an absolute directory without `..` components. Stage every relative write and removal under
the physical directory in `plan.root`. The guard also checks that the supplied directory still
resolves there. A document containing a value that would change on serialization, including
negative zero, refuses staging with `invalid-document`.
`placeholders`, `compatibility`, `emitEmpty` and `removeEmpty` apply to this document.
A foreign name refuses the operation by default. Set `unowned: 'preserve'` to leave the existing
entry under its original ownership and receive a `foreign-server` diagnostic.

Choose one previous owner under the caller's transaction lock:

- Pass `{kind:'empty'}` for a workspace with no previous claim.
- Pass `{kind:'current', state:readSharedMcpState(value)}` for a shared receipt. Its four fields
  are `version: 1`, `target: 'shared-mcp'`, `serverKeys` (canonical SHA-256 per name), and
  `created` (the writer created the file). Identical contents alone confer no ownership.
- To switch from v0.3.0, disable its Claude MCP writer first. Pass `{kind:'legacy-claude', state}`.
  For a receipt without a target, confirm its Claude provenance first. The same Claude validation
  applies to its MCP paths and reset fields, and the remaining receipt keeps its original shape. Supply any names known
  only from legacy inventory in `unprovenNames`. A present name on that list, an edited owned
  key, or a whole-file claim aborts migration. Missing keys can be forgotten. The returned
  `remainingClaudeState` retains resource ownership. Each retained path must be relative to the
  root and free of symbolic links in every component. Staging refuses an unsafe path with
  `invalid-ownership`. If a path becomes unsafe before publication, `assertCurrent()` reports
  `stale-output`. Refuse concurrent claims in the caller's store.

Call `assertCurrent()` and verify the preimages of both receipts immediately before writing.
Publish the document changes, the shared receipt and the remaining Claude receipt in one
caller transaction. A refusal throws `SharedMcpLayoutError` with `diagnostic.code` and
`diagnostic.path`. Roll back all three together after interruption. To downgrade, stop the
shared writer and restore the compatible v0.3.0 document and receipt snapshot before re-enabling
the old writer. The two writers must never run together.

### Local MCP key addresses

The local per-key receipt binds the owned keys to the document path, optional section and map
key used to write them. `LayoutState.mcpKeyAddresses` maps each path in `serverKeys` to a
`LayoutMcpKeyAddress` with `section?: string` and `key: string`. Omit `section` for a map at the
document root.

```json
{
  "target": "example",
  "files": {},
  "serverKeys": {
    ".example/mcp.json": {
      "tool": "2d886e80f6d0255b2f68a839f93135df807a950e5f9cd7a764bed6c10008881d"
    }
  },
  "createdMcp": [],
  "mcpKeyAddresses": {
    ".example/mcp.json": {"section": "settings", "key": "servers"}
  }
}
```

Apply checks the complete address against the plan before modifying owned keys, including
after a registry is recreated. An older local receipt can be read without addresses. A request
to manage its per-key entries requires address proof. Resource-only apply preserves the MCP
ownership it receives. The built-in targets and the shared MCP output keep their existing
receipt formats.

### Stage inside a caller transaction

`applyLayout(plan, previous, { stage })` performs preflight but does not write. The callback
receives `writes`, `removes`, next `state`, diagnostics and `assertCurrent()`. Call the guard
immediately before committing changes. Stage the returned paths once in the same transaction as
your other outputs and ownership records. Honor `secure` on writes and update the executable
mode when specified. The caller owns rollback and final commit in this mode. Omit the callback
to use the standalone transaction. Staged data and rendered previews can contain configuration
values; don't send them as diagnostics.

Use `applyLayout(plan, previous, { publishOwnership })` to publish a caller-owned
record after applying file changes. The callback must report any publication failure
before replacing the prior record. On POSIX, layout moves empty parents to private staging
on the same filesystem before invoking the callback. It verifies that each moved entry
is the original empty directory with unchanged permissions. If verification fails,
layout rejects publication and attempts to return the entry to its original path.
On rollback, layout restores staged parents with their original permissions before
recreating explicitly replaced directories and restoring files. If rollback detects a
changed destination, layout preserves the change and reports the path. For a blocked
staged entry, it retains the entry and reports the staging path. Rollback skips descendants
of blocked entries and of entries that failed staging verification. Layout continues
restoring independent outputs. Checks and subsequent filesystem
operations are separate system calls, so concurrent changes between them can escape
detection. Successful publication leaves only staging cleanup. When private staging
or a same-filesystem move is unavailable on POSIX, empty parents can remain in the
workspace.
On Windows, pruning removes empty parents directly and rollback recreates the directories
needed to restore files.

### Deliver caller-rendered output

Use `createOutputWriter(root, {files}, options)` when the consumer renders its own files. Stage
relative paths and bytes with `stage` or copy supporting files with `copyEntries` and `copyFile`.
Call `preflight()` to check collisions and ownership before writing. `apply()` returns removed
paths and records hashes in `writer.files`. Save these hashes in your own trusted inventory
after the caller commits. `adopt` permits taking over an unmanaged destination and
`writer.released` identifies owned paths to leave in place and exclude from the new inventory.
Keep the root, inventory and replacement sets under the caller's control.

For a caller-owned transaction, pass an `OutputMutations` sink as the third argument to `apply`.
Its `write`, `remove` and `bind` methods receive absolute paths. Each method must record a
reversible change and make it visible before returning. The sink owns commit and rollback.
Pass secure output paths in the second argument's `paths` set. `artifactLayout` groups prepared
files into immutable snapshots in a caller-owned store.

The package root also exposes the source collectors `collectSkills`, `collectSharedDirs`,
`collectSubagents` and `collectServers`, along with their source parsers and value helpers.
Use them with a caller-owned catalog for inventory and validation before planning a layout.

Save the returned `state` in trusted caller-controlled storage, separately for each root and target.
Decode it with `readLayoutState` and pass it back when updating or retiring a delivery. The library
does not read or write a state file. Matching output bytes do not prove ownership. If an unmanaged
file or key conflicts, or if an owned output changed since the previous application, the library
refuses the conflicting change. Apply an empty selection with its previous state to retire that
delivery. Files and ownership records from other targets are not part of that operation.
`readLayoutState` uses descriptors to reject unknown target IDs, unknown per-key MCP paths and
per-key paths belonging to another target. The Claude descriptor accepts the historical `.mcp.json`
path. Codex owns its whole configuration file. A receipt with a target can contain `agentResets`
only if its descriptor declares that capability. For an older receipt without a target, the
reader still accepts known per-key paths. Applying a receipt checks
its file and per-key paths against the selected adapter before staging or publishing ownership,
including paths that the selected scope would retain.

On POSIX systems copied resources mirror the source's executable status. A change of executable
status counts as an update even when the bytes are unchanged. If a permission change fails,
application fails and rolls back instead of reporting success with the wrong permissions.

See [bundled instructions and example](../../assets/README.md) for a nonempty rule and skill selection.
Run `npm run test:layout` for the strict build, declaration consumer, native format fixtures and
adapter isolation checks. These tests do not launch agents or verify a harness's discovery on startup.
The shared parser suite covers invalid skill frontmatter. The layout suite checks that a mislabeled skill reports its source and leaves existing output unchanged. The asset suite checks Markdown links in the package archive; that checker is not part of the published API.

### Shared artifact snapshots

Create a layout with `artifactLayout(groups, { root, artifacts, renderer, trustedArtifacts })`.
The caller provisions or confirms the artifact store before calling the layout and supplies
its previously established `LayoutArtifactStoreIdentity` as `trustedArtifacts`. Its
`path` is the canonical absolute path of the physical directory. Its `dev` and `ino`
are the exact decimal strings from that directory's bigint stat. Keep the proof in
caller-controlled state and pass it back on later operations, including after a restart.
Establish it from a trusted checkout or store setup. Resolving the current configured
path during verification cannot establish its provenance. An alias is accepted when
it still resolves to the same confirmed path and directory identity. A mismatch refuses
the operation before inspecting snapshot contents or staging output. `root` supplies
the legacy checkout store and can be separate from `artifacts`.

Each call selects the entries for its group. Pass `writer.staged` or entries with a checkout-relative
`rel`, a `buf` (Buffer or string), its SHA-256 `newHash`, and an optional `mode`.
`identify(group, entries)` checks the selected entries and returns their `digest` and
`target` without creating directories. An empty selection returns `null`. An unknown group
or invalid input throws `TypeError`.

The digest is the SHA-256 of `JSON.stringify([renderer, rows])`. Each row contains the
original group-relative path spelling, content hash, and `mode ?? 0`. The layout sorts
the entries by `rel.localeCompare` and retains input order for ties. To reproduce a
`v0.3.0` address, use the same collation and supply the original renderer and staged
values. Preserve the relative order of any entries whose names compare equal.
Permutations of names that compare unequal give the same digest. The target is the
digest directory under `artifacts`. If `artifacts` is relative, pass the returned
target back from the same working directory or resolve it to an absolute path there.

`verifyPublished(group, entries, target)` checks the supplied address, physical store,
file names, hashes, POSIX execute bits and extra entries without writing. Publication
seals copied files with all execute bits set when the staging mode included an execute
bit. `verified` means the complete snapshot matches. `missing` means its address is
absent. `incomplete` means only expected files are absent and returns their group-relative
paths in `missing`. All three statuses carry an identity and an `assertCurrent()`
guard. The guard checks the same address and filesystem preimages again and throws
if they have changed. The caller chooses which previously confirmed snapshots to reuse.

A `conflict` carries a stable code. Use `address-mismatch` for another address in the
store, `outside-store` for an external address or store substitution, `broken-link` for
a dangling snapshot link, and `not-directory` when a snapshot is another type.
`modified-artifact` covers changed bytes, execute bits, or replaced entries.
`foreign-artifact-files` covers additional files or directories. `unreadable` reports
a failed filesystem read and `unverifiable-identity` reports an uncomputable or unstable
identity. Pass `nestedLinks` for the supported links in the previous checkout layout.
The published snapshot verifier requires a physical snapshot directory and regular,
singly linked files at the expected address.

`prepare(group, entries)` publishes or reuses the same address and returns its path.
Publication seals the new snapshot and installs it atomically without replacing an
occupied address. If another publisher occupies it, the layout verifies that snapshot
and reuses it if complete. It preserves any incomplete or conflicting snapshot.
Reuse preserves the existing files and modes.
New publication supports macOS arm64 (`renameatx_np` with `RENAME_EXCL` via `node:ffi`), Linux (`renameat2` with `RENAME_NOREPLACE` via `node:ffi`), and portable fallback on Windows and macOS x64 without `process.permission`. A runtime without the required primitive or with `process.permission` refuses before staging. A filesystem that refuses the exclusive operation leaves the address untouched. Existing snapshots remain readable and reusable on runtimes without exclusive publication support.
The workspace alias switches during `apply`, through the layout's `commit`, which
checks each target again immediately before its binding changes. An incomplete
snapshot is preserved. The optional
`reject(reason, location, files)` receives publication
and checkout ownership refusals so callers can supply their own messages. Incomplete,
unreadable, or unverifiable candidates refuse publication with `modified-artifact`.

### Recover an interrupted CLI apply

For a handled ownership write or rename failure, the CLI restores the prior layout files and modes and leaves the prior ownership file in place. After correcting the I/O failure, retry with the same `--state` path. The temporary record is beside the ownership file. The CLI creates a missing record without replacing an occupied name. To update an existing record, it checks the original bytes and mode immediately before renaming. Any other writer updating that file must also respect `<state>.lock` to serialize the replacement. If a concurrent change blocks publication or rollback, it preserves the changed file and reports the failure. Inspect the indicated paths before retrying.

If the CLI reports publication succeeded but lock cleanup failed, leave the layout and ownership record in place. Once the process has exited, verify `<state>` and `<state>.lock` are regular files that refer to the same device and inode. Remove only `<state>.lock` after that verification, then retry with the original state path. A lock that points to a different file needs the manual recovery below.

The CLI does not journal layout changes for process interruption. If the process dies before publication, it can leave partial output and a `<state>.lock` file. Do not promote that file or use a different state path to adopt output. Confirm the original process is gone, then restore affected files, modes and the ownership record to the pre-apply state from a trusted backup (or remove only outputs independently verified as created by this attempt). If you cannot verify the prior state, stop rather than deleting unknown files. Remove the abandoned lock only after restoring the prior state, and retry with the original state path. The same backup procedure applies if a separate I/O failure prevents rollback.
