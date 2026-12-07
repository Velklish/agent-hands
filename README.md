# agent-hands

Use one CLI or JavaScript import to find repositories and deliver selected rules, skills, agents and tool servers to Claude Code, Codex, Cursor or OpenCode. Change `target` to switch harnesses. Planning and repository lookup are read-only.

## Install

Requires Node.js 26 or newer and Git. Install from the exact `v0.4.3` release tag:

```sh
npm install --save-exact git+https://github.com/Velklish/agent-hands.git#v0.4.3
```

The tag includes compiled ESM and TypeScript declarations. No build step, global CLI, Git hook or npm release is required. The consuming project's lockfile records the resolved commit.

Import the public API from the package root, `agent-hands`.

## Try a layout

In an installed project, save this as `example.mjs` and run `node example.mjs`. It creates a workspace directory and an explicit configuration for the CLI.

```js
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { bundledAssets, planLayout } from 'agent-hands';
const root = path.resolve('example-work');
mkdirSync(root, { recursive: true });
const input = { root, target: 'cursor', rules: bundledAssets.workspaceRules,
  skills: [{ name: 'asking-questions', dirAbs: bundledAssets.askingQuestions }],
  servers: [], subagents: [] };
console.log(planLayout(input).files.map(file => file.path));
writeFileSync('layout.json', JSON.stringify(input));
```

```sh
npx --no-install agent-hands plan --config layout.json
npx --no-install agent-hands apply --config layout.json --state cursor-state.json
```

Keep the state file in a trusted directory outside the workspace. Use one file per workspace and target. Reuse it to update owned files; apply empty lists with the same state to retire them. An existing unmanaged file or an edited owned file causes a refusal. Preview prints paths rather than configuration contents. See the [layout API](docs/reference/layout.md) and [bundled assets](assets/README.md).

Use `layoutAdapterRegistry` to discover the installed package's layout and command hook capabilities. JavaScript and TypeScript callers can add local layout targets with `createLayoutAdapterRegistry`.
For per-key MCP output, supply a server map whose JSON representation preserves the same server names.

If writing or renaming the ownership record fails, `apply` rolls back file changes before returning the error. On POSIX, where private staging is available on the same filesystem, it moves empty parents back with their original permissions. For process interruptions, see [manual recovery](docs/reference/layout.md#recover-an-interrupted-cli-apply) before retrying.

A caller that selects servers for several harnesses can manage the root `.mcp.json` through
`planSharedMcpLayout` and `stageSharedMcpLayout`. Keep its receipt alongside the caller's layout
state. See [shared MCP ownership](docs/reference/layout.md#shared-mcp-ownership) for migration from v0.3.0.

Callers that publish shared snapshots can use `artifactLayout().identify` to compute an address and `verifyPublished` to inspect a snapshot before reuse. See [shared artifact snapshots](docs/reference/layout.md#shared-artifact-snapshots) for the address format and verification results.

## Manage workspace hooks

Hook transactions use Darwin atomic exchange and exclusive rename (`renameatx_np`) with in-process staging on macOS arm64. Linux uses `renameat2` and a batched staging helper. The helper also handles macOS arm64 when the in-process staging symbols are unavailable. Windows and macOS x64 use verified portable fallback. Under missing FFI on macOS arm64 or Linux, an unsupported Darwin volume, or `process.permission`, the hook writer refuses before creating workspace state while read-only planning, inspection and receipt verification remain available. From a fresh consuming project, run the [bundled example](examples/hooks.mjs). It creates a sample workspace and a single configuration for Codex and Cursor.

```sh
node node_modules/agent-hands/examples/hooks.mjs
npx --no-install agent-hands hooks-plan --config hooks.json
npx --no-install agent-hands hooks-apply --config hooks.json
npx --no-install agent-hands hooks-inspect --config hooks.json
```

Use `verifyWorkspaceHookOwnership` from the package root to check a receipt and compare a desired hook selection without writing.

If an apply is interrupted, run `npx --no-install agent-hands hooks-recover --config hooks.json` with the original configuration. See [workspace hooks](docs/reference/hooks.md) for the single-target form and the JavaScript API.

A batch reports `shifted: true` when any selection removes a callback. An unchanged retry reports `shifted: false`.

For Claude Code plugin registration, planning reads the project and account state. Apply checks the selected executable's `--version` output before running a native registration command.

## Find a repository

With `{"root":"/absolute/workspace"}` in `repos.json`, run `npx --no-install agent-hands path --config repos.json example`. The matching checkout must exist in `repos/` or `external/`. `zone` inspects local checkouts. `clone` and `fresh` explicitly contact remotes. For URL routing add `"hosts":{"github.com":"external"}`; no host is enabled by default. For JavaScript use `createNavigation` from `agent-hands`. See [repository navigation](docs/reference/repository-navigation.md).

For GitLab API requests, import `gitLabClient` from `agent-hands`. Interrupted response bodies report `network` errors. Complete bodies that fail JSON parsing report `json` errors.

The JavaScript API reports a Git process launch failure with a `git-launch` diagnostic in checkout lookup, freshness results and local status. See [the diagnostic shapes](docs/reference/repository-navigation.md#command-and-transport-interfaces).

For a pinned checkout, use `gitCloneSha` from `agent-hands` with exclusive access to the destination until the call returns. A failed clone leaves a pre-existing empty destination in place.

The standalone [voice calibration tool](profiles/my-voice/README.md) requires Python 3.10 or newer. The profile editor also uses Node.js 26 or newer and the YAML parser from an installed `agent-hands` package. `bundledAssets.voiceCalibration` locates the complete skill directory, including its templates, references, scripts and bundled Markdown parser. You can collect supplied samples with Python alone, without local history access.

## Run a selected Node entrypoint

Import `enterEntrypoint` from `agent-hands` to run a file with an explicitly chosen Node executable. A caller running from a file, stdin, or an eval expression can use the same target and arguments. See [runtime entry points](docs/reference/README.md#runtime-entry-points) for the inherited options and process behavior.

## Development

`npm ci --registry=https://registry.npmjs.org` installs locked dependencies. `npm run test:all -- --require-clean` runs the full Backslop gates once on a committed checkout. They check documentation, strict types, tracked distribution files against a fresh build, the Node and Python suites, Git and hook mutation probes, and clean installations. After source changes, run `npm run build` and commit the regenerated `dist/` files. `npm run test:package` checks the candidate tarball and simulates an exact-tag Git install in a temporary mirror. The release tag in the project stays separate from this mirror.

`npm run test:package -- --version-only` compares the manifest, lockfile, install tag and current changelog heading without building or installing anything.

Run `node --test test/assets.test.mjs` to check local Markdown links and heading fragments in the package archive.

[MIT](LICENSE), copyright Velklish.
