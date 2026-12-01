# AH-6.1 · Run the selected Node entrypoint from a module on stdin

- **Scope:** [Runtime entry points](../../reference/README.md#runtime-entry-points)
- **Created:** 2026-12-01
- **Dependencies:** none
- **Cost:** major
- **Taken:** 2026-12-01

## Context

Quality audit, 2026-12-01, `2148e8e91e00d2371ac989a8d2ad5270663218c0`. PQA-880.

Evidence: `enterEntrypoint` prepends the entire parent `process.execArgv` to the file launch (`src/runtime.ts:63–77`). On Node 26.13.0 a file-based driver reached the selected target and exited 0. The equivalent stdin driver invoked with `--input-type=module` exited 1 with `ERR_INPUT_TYPE_NOT_ALLOWED` before reaching it. The same pair of outcomes was observed in three runs and on the earlier release baseline.

## Work to do

Build arguments for the selected file entrypoint independently of the parent's input mode. Specify which runtime options are inherited. Keep both spawn and process replacement on the same argument policy.

## Out of scope

Changes to caller arguments, exit-code propagation, signal handling or same-executable behavior.

## Verification

Add file and stdin drivers to `test/runtime/common.test.mjs`. Each must run the same target with the same user arguments and preserve its exit code. Keep the existing spaced and empty argument cases. Run `node --test test/runtime/common.test.mjs`.
