# AH-13 · Trim internal helpers and redundant layout checks without changing the API

- **Order:** 60
- **Scope:** [Workspace resources](../../reference/layout.md)
- **Created:** 2026-11-24
- **Dependencies:** none
- **Cost:** —

## Context

The 2026-11-24 quality audit at `08ad98cdf5b151e0ece9132667b83ce72fcbf9e8` found internal exports with no external module callers, a Markdown link checker shipped only for tests, and redundant layout assertions. A consumer check at `ati-agents` commit `65d238cbb7200b48c5e523603b9fbbe693cbad66` confirmed that seemingly unused options and root exports are in use. This cleanup is intentionally limited to internal code and redundant checks.

## Work to do

- Retire `isEnclosingRepo` after checking that no caller has appeared. Remove unnecessary internal exports identified in `src/git`, `src/hooks`, `src/layout` and the test helpers only after rechecking callers, dynamic loads and the root façade. Do not change refusal behavior while removing a symbol (PQA-100, PQA-103, PQA-204, PQA-407).
- Keep the archive link check but move its implementation out of production output. Check `renderSkillsIndex` and `readCodexServerTransports` for production reachability before retiring their test-only paths. Preserve coverage of live transport behavior and the intentional `registrationPostcondition` test seam (PQA-200, PQA-201).
- Keep full parser coverage and one plan-level check for diagnostic context and no writes. Reduce the repeated target-independent invalid-document matrix. Remove the duplicated new-Cursor-MCP 0600 assertion only; keep the distinct replacement and permission-change cases (PQA-400, layout part of PQA-405).

## Out of scope

- Removing or narrowing any root export or public writer option. In particular, preserve `zoneRootAt`, `planLayout`, `parseAgentYaml`, `nestedLinks`, `immediate` and the writer options used by `ati-agents`. Do not merge harness-specific implementations or remove platform-specific tests for superficial similarity. The test-only hook delivery flow and its registration exit assertions belong to AH-11.

## Verification

- Run build, typecheck, `npm run test:layout:types`, targeted Git/layout/hooks and asset tests, and `npm run check:dist`. Confirm the package façade and its public type signatures are unchanged after regeneration.
- Verify that an invalid frontmatter regression still fails the parser suite and a mislabeled source still fails the plan-level diagnostic check. The remaining mode checks must distinguish new-file mode from permission changes and replacement.
