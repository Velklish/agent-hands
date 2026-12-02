# Reference

This reference describes the running version by subsystem. Start with the [package guide](../../README.md) for installation and examples.

| Section | About |
|---|---|
| [Foundation](#foundation) | Current repository contents and verification |
| [Repository navigation](repository-navigation.md) | Lookup, clone, explicit updates and inspection |
| [Workspace resources](layout.md) | Prepared input, native layouts and ownership |
| [Workspace hooks](hooks.md) | Controlled callback registration, batches and transaction recovery |
| [Runtime entry points](#runtime-entry-points) | Explicit Node selection and process behavior |
| [Personal voice profile](../../profiles/my-voice/README.md) | Standalone calibration, everyday communication, on-request author voice and [migration](../../profiles/my-voice/skills/my-voice-calibrate/references/calibration.md#review-and-save-a-profile) |

## Foundation

The package ships the `agent-hands` CLI and the root JavaScript API with TypeScript declarations. The package covers repository navigation, workspace resources, workspace hooks and explicit Node entry points. It also ships workspace assets and the standalone Python voice calibration tool. `npm ci --registry=https://registry.npmjs.org`
installs the development tools. `npm run typecheck` checks the TypeScript source;
`npm test` compiles it and runs the offline suite. `npx --no-install backslop lint`
checks the documentation and tracker; `npx --no-install backslop status` shows planned work.
Voice calibration uses Python 3.10 or newer. The evidence collector uses the Python standard library. The profile editor ships its Markdown parser and uses Node.js 26 or newer to load `yaml` from the installed `agent-hands` package. See [editor setup](../../profiles/my-voice/skills/my-voice-calibrate/references/calibration.md#profile-editor-setup) for copied skill directories and offline use.

The [evidence collector](../../profiles/my-voice/skills/my-voice-calibrate/references/calibration.md#collect-evidence) preserves fractional seconds to microsecond precision when filtering by a UTC period.

Run `node --test test/assets.test.mjs` to check the packaged Markdown in an
extracted archive. Local links and reference definitions must point to a shipped
file, including definitions with a destination on the next line or in a
blockquote. Fragments in Markdown must match a heading or an HTML anchor in
that file. Local paths follow Node's `file:` URL rules. If the pathname has a
malformed escape or an encoded path separator that Node rejects, the check
reports the original link as broken. The check skips external URLs, link
examples in code and footnote prose. It still checks links inside footnotes.

Backslop `v1.0.0` resolves to commit `202c91f2639ba28a7a02996eaf1cd82a357705d0`
in its public GitHub repository. The dependency uses the tag's public HTTPS archive;
the lockfile records its integrity. Updating it is an explicit project decision.

## Runtime entry points

The consumer chooses Node and installs any workspace modules. `parseRuntimeTarget` validates fully qualified `node` and `entrypoint` paths. `entrypointArgv` returns the entrypoint followed by the supplied arguments. `supportsNode` checks the Node major version against the consumer's minimum. `enterEntrypoint` returns `true` if the selected executable resolves to the current Node binary; the caller can continue in the same process.

For a different Node binary, `enterEntrypoint(target, args, { replaceProcess: true })` replaces the process using `process.execve` where Node exposes it. Without `replaceProcess`, or where `process.execve` is unavailable, it starts a child with inherited standard streams, relays interrupt and termination signals, sets the parent's exit code from the child and returns `false`.

Both launch paths forward compatible options from the parent's `process.execArgv` in order, including the original values of `--conditions` and `--require`. Omitted options include `--input-type`, eval, print, and REPL modes, `--entry-url` and `--vfs-load`, `--check`, `--test`, `--bench`, `--watch`, `--watch-path`, `--run`, and the startup snapshot and single-executable build options. CLI output and profile-processing modes are also omitted, including `--help` (`-h`), `--version` (`-v`), `--v8-options`, `--completion-bash`, and `--prof-process`. Their operands are omitted with them. Node receives the selected path as a literal file argument followed by the caller's arguments. Node still applies the inherited environment, including `NODE_OPTIONS`, and any forwarded configuration or preload options.
