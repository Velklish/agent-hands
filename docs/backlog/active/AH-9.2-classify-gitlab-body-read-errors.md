# AH-9.2 · Distinguish GitLab response read failures from malformed JSON

- **Scope:** [Repository navigation](../../reference/repository-navigation.md)
- **Created:** 2026-12-01
- **Dependencies:** none
- **Cost:** major
- **Taken:** 2026-12-01

## Context

Quality audit, 2026-12-01, `2148e8e91e00d2371ac989a8d2ad5270663218c0`. PQA-861.

Evidence: `gitLabClient.api` handles errors from `response.json()` in one catch (`src/git/gitlab.ts:57–63`). A synthetic response whose stream failed before the timeout returned `{"code":"json"}`. The existing timeout and malformed-JSON fixtures cover adjacent outcomes (`test/git/gitlab.test.mjs:104–147`).

## Work to do

Distinguish interrupted body reads from parsing a complete malformed body. Keep one timeout across the request and response and report a safe network diagnostic for a read failure.

## Out of scope

Changing pagination policy or exposing raw transport errors.

## Verification

Use offline responses to check interrupted read, body timeout, malformed JSON and soft-mode failure on a later page. The latter must return `null` with no partial result. Run `node --test test/git/gitlab.test.mjs`.
