# AH-12 · Keep the package reference and release version in sync

- **Order:** 50
- **Scope:** [Foundation](../../reference/README.md#foundation)
- **Created:** 2026-11-24
- **Dependencies:** none
- **Cost:** —

## Context

The 2026-11-24 quality audit at `08ad98cdf5b151e0ece9132667b83ce72fcbf9e8` found that the glossary denies the existence of the product entry points (`docs/GLOSSARY.md:5,12`). The reference labels implemented runtime helpers as future work and omits `replaceProcess` (`docs/reference/README.md:11,16–29`, `src/runtime.ts:74–77`). Package, lockfile, README install tag and CHANGELOG agree on 0.1.1 today, but `scripts/test-package.mjs:14,29–35,158` does not compare them.

## Work to do

- Update the glossary and reference to describe the shipped CLI, root JavaScript API and current subsystems. Name the actual runtime entry points and document the `execve` and child-process cases of `replaceProcess`. Preserve live links to the reference sections (PQA-001, PQA-700, PQA-701, PQA-113, PQA-703).
- Before the package test accesses the network, compare the version in `package.json`, both root version fields in `package-lock.json`, the README install tag and the current CHANGELOG release heading. Report the mismatched file and value (PQA-706).

## Out of scope

- Releasing a new version, publishing or retagging, and changes to runtime behavior. Repository-navigation usage belongs to AH-9.

## Verification

- Run `npx --no-install backslop lint` and check that the reference anchors resolve. Add a text or contract check that rejects the old glossary and the future-work description rather than relying on link lint alone.
- Change only the package version in a temporary copy: the offline check rejects the mismatch before installation. Matching metadata passes and the clean installation smoke remains part of `npm run test:package`.
