# AH-11 · Verify production hook delivery and retire the test-only path

- **Order:** 40
- **Scope:** [Workspace hooks](../../reference/hooks.md)
- **Created:** 2026-11-24
- **Dependencies:** none
- **Cost:** —

## Context

The 2026-11-24 quality audit at `08ad98cdf5b151e0ece9132667b83ce72fcbf9e8` found that `deliverHooks` (`src/hooks/hook-delivery.ts:156–161`) is called only by tests. The public path in `src/hooks/workspace.ts:98–120,259–272` separately handles source checks, account locking and registration. Python registration probes also assert refusal through local closures that never call the product.

## Work to do

- Move unique delivery assertions to `applyWorkspaceHooks` or named planner/journal units before retiring the test-only orchestration path. Preserve release/restore, ambiguous entry refusal, duplicate JSON handling, rollback and foreign entries (PQA-101, PQA-402).
- Replace generic `AssertionError` matching for the pending-operation mutation with an assertion tied to that refusal. Keep the unmutated control and all seven hook guard probes (PQA-404).
- Remove or relabel registration-probe assertions that only check their own fixture. Retain product-side refusal checks and the actual native observations. Merge repeated nonzero exit cases and correct the comment about the timeout control's sandbox boundary (PQA-500, PQA-504, PQA-508).
- Check that both opt-in probe scripts agree with the supported Claude binary version and platform hashes without running a native binary. Keep an independent oracle for the accepted pin (PQA-503).

## Out of scope

- Changing native registration behavior, supported platforms or public hook APIs. Do not remove the Linux probe because it has no automated caller.

## Verification

- Run `npm run test:hooks`. All seven guard mutations must still be detected; a synthetic unrelated assertion must not satisfy the focused pending-operation mutation check.
- Exercise the production hook flow with a foreign callback during both apply and rollback. Confirm foreign bytes survive and other targets keep their ownership.
- In a temporary copy, change only one probe's pin; the offline consistency check must fail and name that probe. Actual native registration remains opt-in.
