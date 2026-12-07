# Changelog

## 0.4.3

- Stage protected hook images in-process on macOS arm64. Batch staging on Linux and on macOS arm64 when the in-process staging symbols are unavailable. Reuse helper qualification across nested locks and transactions with the same runtime environment.

## 0.4.2

- Reject concurrent removal or replacement (`ENOENT` / `ENOTDIR`) during portable `validatePublishedBinding` checks as `modified-artifact` instead of throwing raw filesystem errors, and guard portable `matchesFileByPath` and `inspectContentsByPath` `lstatSync` checks against vanished entries.

## 0.4.1

- Add Linux `renameat2` (`RENAME_NOREPLACE` / `RENAME_EXCHANGE`) support via `node:ffi` and verified portable fallback (Windows and macOS x64) for protected hook transactions and artifact snapshot publication, preserving `Protected hook publication unavailable` and `atomic artifact publication is unavailable` refusals under `process.permission` or missing FFI on macOS arm64 and Linux.

## 0.4.0

- Refuse an OpenCode project `oauth` setting before a broken transport is skipped, including a report-mode plan that also contains a valid server. The rule lives on the OpenCode adapter. A strict timeout is refused; report mode still omits an inexact timeout and continues. A millisecond count above 9007199254740991 is not written.

- Stage root `.mcp.json` changes independently of a harness and migrate verified Claude server keys into a separate ownership receipt.
- Discover layout and command hook capabilities through one adapter registry. Register local renderers for the layout API and read existing receipts through metadata alone.
- Refuse overlapping adapter outputs and incompatible retained ownership before writing. Keep each plan's rendered output independent and verify complete command hook capabilities.
- Bind local agent reset ownership to the declared path, section and key across registry recreation. Continue reading and emitting historical OpenCode reset receipts.
- Fingerprint written local reset values so renderer updates preserve user edits. Reject linked reset outputs before reading their bytes.
- Calculate MCP fingerprints from the JSON values used for per-key writes.
- Bind local per-key MCP receipts to their section and map key before allowing updates or cleanup.
- Preserve renderer `toJSON()` output in per-key layout writes and receipts, and reject changes to the entry names during serialization.
- Added `verifyWorkspaceHookOwnership` to verify command-hook receipts and compare desired callbacks. An equivalent Codex plan preserves native JSON escapes, callback order and receipt bytes.
- Prepared hook transactions detect same-path replacements of a document or receipt. New v2 journals and pointers pin the workspace root. Registration checkpoints use digests, and recovery can complete a full-size released v1 journal. Recovery preserves the exact participant ID across v1 upgrades. The writer checks FFI in the staging helper before locking and stages files through a verified directory descriptor. On a qualified macOS arm64 volume, protected rename preserves the displaced inode on replacement or deletion. A publication conflict retains both versions. Other platforms refuse hook transactions before writing. Historical v1 journals remain readable. Finish open v2 operations before downgrading to v0.3.0.
- Compute shared snapshot addresses and verify published contents through the package root, preserving v0.3.0 addresses.
- Require the caller's confirmed physical artifact store and publish new snapshots by exclusive rename on supported runtimes.

## 0.3.0

- Report interrupted GitLab response body reads as network failures.
- Inspect the Claude Code registry snapshot once during registration planning and cover the apply-time version check with an offline executable.
- Verify callback shifts and unchanged retries through the public hook batch API, including batches with an unchanged target.
- Launch the selected Node file from stdin, eval, print, URL, or preload drivers. Preserve runtime option values such as `--conditions` and `--require` and pass the selected path as a literal filename.
- Check packaged Markdown for missing reference targets and fragments, including continued and quoted definitions. Recognize actual HTML anchors and skip link examples in code.
- Resolve percent-encoded paths in packaged Markdown links using Node's file URL rules.
- Report Git process launch failures separately from missing checkouts and origins in repository navigation, freshness and local status.
- Make Git helpers and adapter renderers module-local while keeping the package root API stable.
- Stage empty layout directories on POSIX before publishing ownership and restore their original permissions on rollback.
- Run SHA clones with the destination's native Git configuration and permissions. Roll back failed clones under exclusive caller access, preserving pre-existing empty destinations and restoring their timestamps to the available precision.
- Require the visible author-loading instruction in split voice profiles and preserve literal trailing hashes in migration heading titles.
- Bundle the Markdown parser with the voice calibration skill for offline profile editing without a separate Python package installation.
- Parse leading voice profile metadata with the installed YAML dependency, preserving lists and original line endings during migration. Profile editing uses Node.js 26 or newer. Evidence collection still runs with Python alone.
- Preserve fractional seconds with a decimal point or comma in voice evidence timestamps and UTC period bounds on Python 3.10.

## 0.2.0

- Roll back CLI layout changes when ownership publication fails.
- Separate local Git and fetch timeouts, distinguish GitLab body timeouts from malformed JSON, and document the installed `path` command without network flags.
- Document the voice collector worker limit and check request provenance, non-ready payloads and worker configuration with synthetic fixtures.
- Check hook delivery through the workspace API, distinguish the pending-operation mutation from unrelated failures, and verify opt-in native probe pins offline.
- Check release metadata offline before package installation and document the shipped runtime entry points.
- Retire unused internal layout helpers and keep the archive link checker in the test suite.
- Split the private voice profile into default communication and on-request drafting files. Review both files together and refuse a proposal if either changed since review.

## 0.1.2

- Allow native Claude Code plugin registration across versions on Linux arm64 and macOS arm64. Verify the executable stays unchanged during registration and validate settings and registry updates as before.

## 0.1.1

- Select where workspace hook receipts and journals live and explicitly migrate existing state between the two supported locations.

## 0.1.0

- Plan and apply command hooks across selected harnesses with explicit enablement, callback ownership, native registration checks and recoverable batch transactions. Require a new plugin version when the payload changes.
- Run hook planning, application, inspection and recovery from the installed CLI with an explicit configuration and redacted diagnostics.
- Expose source collection, prepared file delivery and shared artifact snapshots from the package root for callers with their own catalog and transaction.
- Allow an explicit account lock for hook batches and report native registration action and version in prepared transactions.
- Release or restore individual hook owners while keeping other managed and foreign callbacks.
- Inspect the verified project registration, including retained and stale installations.
- Reconcile orphaned hook operations with explicit evidence for each protected target and any external participant.

- Set up package metadata and the MIT license.
- Add a pinned English Backslop workflow and the first development milestones.
- Add a local voice profile with separate reply and drafting preferences, opt-in evidence collection, and review before profile updates.
- Keep proposal output separate from the profile, retain adapter coverage notes, and restrict default Codex filtering to session metadata.
- Load only the selected local history readers through the shared calibration command.
- Add read-only repository lookup and zone inspection, explicit clone and fast-forward operations, and an optional GitLab transport client.
- Expose group routing, checkout preflight, targeted inspection, typed diagnostics and explicit Git ref operations from the root API.
- Accept valid relative checkout paths from nested working directories even when the same argument is not a valid namespace.
- Plan and apply selected workspace resources with per-target ownership and independent harness adapters.
- Report logical owners and relative paths in prepared layout plans for host-managed delivery.
- Add scoped MCP planning, compatibility diagnostics and preflight staging for caller transactions.
- Select optional rules without reading their contents or changing installed rules.
- Include portable English rules, a workspace template and an optional question-writing skill.
- Package the CLI, root JavaScript API, declarations, runtime entrypoint helpers and public assets for installation from an exact Git tag.
