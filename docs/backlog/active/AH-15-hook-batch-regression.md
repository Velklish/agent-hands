# AH-15 · Verify callback shifts through the public hook batch

- **Scope:** [Workspace hooks](../../reference/hooks.md)
- **Created:** 2026-12-01
- **Dependencies:** none
- **Cost:** —
- **Previous order:** 10
- **Taken:** 2026-12-01

## Context

The December quality audit recorded AH-11.2 in this scope.

## Work to do

AH-11.2. Check public plan/apply with one shifted selection and one unchanged selection (PQA-812). Combine only the overlapping journal assertions (PQA-402). Enumerate the three exercised targets without unused values (PQA-407).

## Out of scope

Changing the hook API or its registration policy.

## Verification

Assert `shifted: true` for the mixed batch and `false` on its idempotent retry. Keep the foreign second value, journal parse assertion, both rollback orders and pending-before-pointer case. Run `node --test test/hooks/workspace.test.mjs test/hooks/hook-delivery.test.mjs test/hooks/hook-journal.test.mjs test/hooks/refusals.test.mjs`.
