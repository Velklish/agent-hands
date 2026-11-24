# AH-10 · Make voice collector tests catch worker-limit and payload regressions

- **Order:** 30
- **Scope:** [Personal voice profile](../../reference/README.md)
- **Created:** 2026-11-24
- **Dependencies:** none
- **Cost:** —

## Context

The 2026-11-24 quality audit at `08ad98cdf5b151e0ece9132667b83ce72fcbf9e8` found that a worker-limit mutation could pass the concurrency test. `profiles/my-voice/tests/test_parallel.py:37–47` checks an empty queue before it knows whether the extra threads were scheduled. In `test_collect.py:29–41`, the preservation test compares the result with the same report object the collector changes. The BB child-thread test in `test_sources.py:509–526` repeats origin filtering without testing a behavior that depends on parent identity.

## Work to do

- Use a deterministic executor check or controlled scheduling to catch an ignored `workers` limit. Keep a separate assertion for result ordering (PQA-603).
- Assert reason and message preservation against independent expected values. Consolidate equivalent non-ready exit-code cases without dropping the covered statuses (PQA-601).
- Remove the redundant BB case only after confirming origin, sender and acceptance checks still fail when their corresponding guards are removed (PQA-602).
- Document `--workers` and check public flags against the standalone help output rather than a hand-maintained subset. Keep the existing evidence-source selection and approval rules (PQA-605).

## Out of scope

- Changing the minimum Python version without a run on the claimed version, Windows behavior changes without a target repro, or accessing real chat histories. Related audit hypotheses PQA-600 and PQA-604 need separate evidence.

## Verification

- Run `npm run test:voice` using synthetic inputs. In a temporary copy, each of two mutations fails its focused test without CPU stress: ignore the requested worker bound; drop a non-ready report's reason.
- Remove the `--workers` documentation entry in a temporary copy and verify that the command/reference check fails. Keep the bounded-worker success case and final result order.
