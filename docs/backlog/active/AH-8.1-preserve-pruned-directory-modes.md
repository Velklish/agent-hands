# AH-8.1 · Preserve directory permissions when layout publication rolls back

- **Scope:** [Workspace resources](../../reference/layout.md)
- **Created:** 2026-12-01
- **Dependencies:** none
- **Cost:** major
- **Taken:** 2026-12-01

## Context

Quality audit, 2026-12-01, `2148e8e91e00d2371ac989a8d2ad5270663218c0`. PQA-810.

Evidence: The POSIX rollback snapshots file modes and explicitly replaced directories. Ordinary prune also removes empty parents. Restoring a file under one of those parents recreates the directory with permissions derived from the current umask (`src/layout/writer.ts:190,255,421,431`). This finding is based on the control flow.

## Work to do

Preserve the permissions of pre-existing directories when publication of layout ownership fails after pruning their last managed file. Keep concurrent-edit checks and successful pruning intact.

## Out of scope

Process interruption and recovery of unrelated manual edits.

## Verification

Add a POSIX regression that checks bytes, file mode and parent directory mode after a failed publication, then checks successful pruning on retry. Run `node --test test/ownership.test.mjs`.
