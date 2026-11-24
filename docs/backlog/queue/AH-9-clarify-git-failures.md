# AH-9 · Distinguish local Git, fetch and GitLab response failures

- **Order:** 20
- **Scope:** [Repository navigation](../../reference/repository-navigation.md)
- **Created:** 2026-11-24
- **Dependencies:** none
- **Cost:** —

## Context

The 2026-11-24 quality audit at `08ad98cdf5b151e0ece9132667b83ce72fcbf9e8` found two incorrect failure classifications and one CLI/help mismatch. The `hanging fetch` test failed in the full Node run (320 passed, 1 failed) and in two isolated reruns with exit 1. `src/git/fresh.ts:48–68` applied a 400 ms per-command timeout to both local setup and `fetch`, so a valid checkout returned `not-repo`. A synthetic GitLab response timed out after headers, but `src/git/gitlab.ts:36–54` returned `problem.code: 'json'`. Separately, `agent-hands path` advertised `--clone` and `--fresh`; both options returned exit 1 with `Unknown option`.

## Work to do

- Distinguish a timed-out local Git probe from a missing repository or origin. Separate local and transport budgets while keeping the overall `deadline` and documenting the compatibility of `FreshOptions.timeoutMs` (PQA-110, PQA-300). Keep the test that demonstrates the runner terminates an unresponsive child.
- Make `test/git/state.test.mjs:169–172` hang only on `symbolic-ref` for the default-discovery fixture. Assert the repository remains recognized. Keep the AST inventory of bounded Git subprocesses and replace its incidental source-text assertions with behavior checks where needed (PQA-302, PQA-111, PQA-305, PQA-112).
- Return a timeout diagnostic for a timeout while reading a GitLab response body. Keep malformed JSON distinct, preserve `soft` returning `null`, and do not expose a partial paginated result (PQA-003).
- Align the bundled CLI's `path` usage with the options it parses. Document the JavaScript `{ target, clone, fresh }` options separately; keep the existing API options and separate `clone`/`fresh` commands (PQA-108, PQA-702).

## Out of scope

- New CLI network flags, removal of existing JavaScript options and resource-heavy stress tests. Do not treat a larger test timeout alone as a fix.

## Verification

- Add deterministic tests for local timeouts, a hanging fetch and the shared deadline. A timed-out setup probe does not report an absent repository or origin. A timeout during `symbolic-ref` does not erase the checkout row.
- Test the GitLab client with synthetic responses: timeout before headers, timeout during body read, malformed JSON, soft mode and a failed later page. No remote is required.
- Test the installed CLI help and documented invocations with a valid local configuration. `path` stays local. Run `node --test test/git/fresh.test.mjs test/git/process.test.mjs test/git/state.test.mjs test/git/gitlab.test.mjs test/git/navigation.test.mjs test/git/timeout-inventory.test.mjs` and `npx --no-install backslop lint`.
