# AH-2.1 · Keep a pre-existing empty directory after a failed SHA clone

- **Scope:** [Repository navigation](../../reference/repository-navigation.md)
- **Created:** 2026-12-01
- **Dependencies:** none
- **Cost:** major
- **Taken:** 2026-12-01

## Context

Quality audit, 2026-12-01, `2148e8e91e00d2371ac989a8d2ad5270663218c0`. PQA-863.

Evidence: `gitCloneSha` accepts an existing empty destination. Its failure cleanup removes the destination itself (`src/git/process.ts:67–89`). The tests in `test/git/process.test.mjs:40–65` cover an absent path and occupied paths. This finding is based on source inspection.

## Work to do

Track which paths the operation owns. Preserve the existing empty directory and its attributes on failure, and retain cleanup for paths created by this invocation.

## Out of scope

Changing the accepted destination types or retrying remote operations.

## Verification

In a local Git fixture, force a clone failure with both kinds of initial destination. The pre-existing directory retains its attributes and the initially absent destination has no partial clone. Retain the occupied-directory control. Run `node --test test/git/process.test.mjs`.
