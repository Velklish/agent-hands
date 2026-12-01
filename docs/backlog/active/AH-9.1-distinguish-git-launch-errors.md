# AH-9.1 · Distinguish Git launch errors from missing checkouts and remotes

- **Scope:** [Repository navigation](../../reference/repository-navigation.md)
- **Created:** 2026-12-01
- **Dependencies:** none
- **Cost:** major
- **Taken:** 2026-12-01

## Context

Quality audit, 2026-12-01, `2148e8e91e00d2371ac989a8d2ad5270663218c0`. PQA-862.

Evidence: A local Git process that cannot start can surface as `not-repo`, `not-checkout`, `not-root` or `no-origin` (`src/git/fresh.ts:64–86`, `src/git/navigation.ts:26–37`, `src/git/state.ts:138–142`). Source inspection found that timeout and signal already have separate treatment.

## Work to do

Preserve a distinguishable launch failure across the applicable navigation APIs. Document the warning shape before extending a public union. PQA-860 is a downstream upgrade condition: consumers with an exhaustive `FreshWarning` formatter need cases for `local-timeout` and `local-terminated` from v0.2.0, plus any new warning introduced here.

## Out of scope

Changing a downstream repository or choosing new timeout defaults for unrelated Git APIs.

## Verification

Cover a local launch error, a real negative checkout/origin response, timeout and signal. Confirm that a typed consumer can handle every public warning and render both existing local warning variants. Run `npm run typecheck` and `node --test test/git/fresh.test.mjs test/git/navigation.test.mjs test/git/state.test.mjs`.
