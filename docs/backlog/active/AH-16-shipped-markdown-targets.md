# AH-16 · Verify shipped Markdown reference and fragment targets

- **Scope:** [Package verification](../../reference/README.md#foundation)
- **Created:** 2026-12-01
- **Dependencies:** none
- **Cost:** —
- **Previous order:** 20
- **Taken:** 2026-12-01

## Context

The December quality audit recorded AH-13.1 in this scope.

## Work to do

AH-13.1. Extend the archive documentation check to cover valid reference definitions after ATX headings and fragment targets in shipped Markdown. Keep example code and external links outside the existing local-file check.

## Out of scope

External URLs and links in code examples.

## Verification

The archive test must fail on a missing referenced file after a heading and on a missing heading in an existing target. It must accept valid targets and continue ignoring links inside code. Run `node --test test/assets.test.mjs`.
