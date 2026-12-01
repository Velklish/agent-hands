# AH-17 · Keep internal adapter and Git helpers module-local

- **Scope:** [Workspace resources](../../reference/layout.md)
- **Created:** 2026-12-01
- **Dependencies:** none
- **Cost:** —
- **Previous order:** 30
- **Taken:** 2026-12-01

## Context

The December quality audit recorded AH-13.2 in this scope.

## Work to do

AH-13.2. Remove only the eight unnecessary internal export modifiers after rechecking callers. Keep the functions, root exports, public declarations and independent adapter loading.

## Out of scope

Changes to the public package API or adapter loading policy.

## Verification

Check the package root consumer and each adapter's isolated runtime. After rebuilding the tracked distribution, run `npm run typecheck`, `npm run test:layout:types`, `npm run check:dist` and `node --test test/isolation.test.mjs`.
