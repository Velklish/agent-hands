# AH-8 · Recover CLI layout writes when ownership cannot be saved

- **Scope:** [Workspace resources](../../reference/layout.md)
- **Created:** 2026-11-24
- **Dependencies:** none
- **Cost:** —
- **Previous order:** 10
- **Taken:** 2026-11-26

## Context

The 2026-11-24 quality audit at `08ad98cdf5b151e0ece9132667b83ce72fcbf9e8` found that CLI `apply` can leave output without an ownership record (PQA-002). In `src/cli.ts:40–60`, the CLI completes `applyLayout` before it writes and renames the state file. An isolated probe made only the state-file rename fail. The rendered rule remained, the state file was absent, and an ordinary retry refused the rule as an `Output conflict`.

## Work to do

- Make CLI `apply` treat layout output and the ownership record as one recoverable operation. Use the existing layout staging interface where suitable; retain its source and destination checks.
- Define process-interruption behavior explicitly. A handled I/O failure must restore the prior files, modes and ownership state, or leave enough verified state for documented recovery. If recovery across process interruption is supported, define its retry procedure and do not rely on a rename across filesystems.
- Document the selected behavior in the CLI guide. Preserve the trusted external state location and the refusal to claim unrelated files, even when their bytes match.

## Out of scope

- Hook transaction changes, new layout formats and adoption of unmanaged files.

## Verification

- In a temporary workspace, inject failures writing and renaming the ownership record, both on first apply and on an update. Check output bytes and modes, the prior record or recovery evidence, and a successful retry after the failure is removed.
- Keep negative controls for unknown files and edited owned files. If process-interruption recovery is supported, interrupt the CLI between output and state publication and verify recovery with a fresh process.
- Run the focused CLI regression and `npm run test:package` in the package-test environment.
