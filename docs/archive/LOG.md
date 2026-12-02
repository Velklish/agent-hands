# Closed task journal

One line per task: number with slug, closing date, outcome, body revision, and title. The revision names the commit `show N` reads the body from, which may include edits made after closure. The body is not in the tree — the definition and the result live in git, and `npx --no-install backslop show N` retrieves them. Lines are appended at the end: a single fold adds the task and its batch entries, a bulk fold orders top-level tasks by closing date, equal dates by number. Each batch's minor entries follow its line in numeric order.

An `—` outcome means that `result.md` did not name one. An `—` commit means that the body is in no revision the line could name. After `npx --no-install backslop fold N` it is only in the message of the fold commit, so commit the draft, and `show` finds it by the task section in a commit message, then by the `AH-N:` subject. After a bulk fold the body was not in history: it is in the draft if `--embed-missing` was given, and otherwise it is lost.

- <a id="ah-1"></a>`AH-1-project-foundation` · 2026-11-20 · completed · — · Establish the project foundation
- <a id="ah-2"></a>`AH-2-repository-navigation` · 2026-11-21 · completed · — · Locate and inspect workspace repositories
- <a id="ah-3"></a>`AH-3-workspace-resources` · 2026-11-21 · completed · — · Apply workspace resources with explicit ownership
- <a id="ah-4"></a>`AH-4-runtime-hooks` · 2026-11-21 · completed · — · Run workspace hooks under explicit controls
- <a id="ah-5"></a>`AH-5-rules-and-voice` · 2026-11-21 · completed · — · Provide English rules and configurable voice
- <a id="ah-7"></a>`AH-7-independent-harness-adapters` · 2026-11-21 · completed · — · Keep each harness adapter independent
- <a id="ah-6"></a>`AH-6-cli-and-api-package` · 2026-11-21 · completed · — · Package the CLI and JavaScript API for clean installs
- <a id="ah-8"></a>`AH-8-recover-layout-cli-ownership` · 2026-11-28 · completed · — · Recover CLI layout writes when ownership cannot be saved
- <a id="ah-9"></a>`AH-9-clarify-git-failures` · 2026-11-28 · completed · — · Distinguish local Git, fetch and GitLab response failures
- <a id="ah-10"></a>`AH-10-strengthen-voice-collector-tests` · 2026-11-28 · completed · — · Make voice collector tests catch worker-limit and payload regressions
- <a id="ah-11"></a>`AH-11-verify-production-hook-path` · 2026-11-28 · completed · — · Verify production hook delivery and retire the test-only path
- <a id="ah-12"></a>`AH-12-sync-package-reference` · 2026-11-28 · completed · — · Keep the package reference and release version in sync
- <a id="ah-13"></a>`AH-13-trim-internal-layout-test-debt` · 2026-11-28 · completed · — · Trim internal helpers and redundant layout checks without changing the API
- <a id="ah-14"></a>`AH-14-split-voice-profile` · 2026-11-28 · completed · — · Load author voice rules only for writing requests
- <a id="ah-9.2"></a>`AH-9.2-classify-gitlab-body-read-errors` · 2026-12-02 · completed · — · Distinguish GitLab response read failures from malformed JSON
- <a id="ah-11.1"></a>`AH-11.1-verify-registration-version-on-apply` · 2026-12-02 · completed · — · Verify the supported Claude version during hook application
- <a id="ah-15"></a>`AH-15-hook-batch-regression` · 2026-12-02 · completed · — · Verify callback shifts through the public hook batch
- <a id="ah-11.2"></a>`AH-11.2-assert-public-hook-batch-shifts` · 2026-12-02 · batch AH-15 · — · Assert callback shifts through the public batch API
- <a id="ah-6.1"></a>`AH-6.1-launch-entrypoint-from-stdin` · 2026-12-02 · completed · — · Run the selected Node entrypoint from a module on stdin
- <a id="ah-16"></a>`AH-16-shipped-markdown-targets` · 2026-12-02 · completed · — · Verify shipped Markdown reference and fragment targets
- <a id="ah-13.1"></a>`AH-13.1-check-packaged-markdown-targets` · 2026-12-02 · batch AH-16 · — · Catch missing reference targets and fragments in packaged Markdown
- <a id="ah-9.1"></a>`AH-9.1-distinguish-git-launch-errors` · 2026-12-02 · completed · — · Distinguish Git launch errors from missing checkouts and remotes
- <a id="ah-17"></a>`AH-17-internal-export-cleanup` · 2026-12-02 · completed · — · Keep internal adapter and Git helpers module-local
- <a id="ah-13.2"></a>`AH-13.2-trim-private-module-exports` · 2026-12-02 · batch AH-17 · — · Remove unused module exports while keeping the package API stable
- <a id="ah-8.1"></a>`AH-8.1-preserve-pruned-directory-modes` · 2026-12-02 · completed · — · Preserve directory permissions when layout publication rolls back
- <a id="ah-2.1"></a>`AH-2.1-preserve-existing-clone-destination` · 2026-12-02 · completed · — · Keep a pre-existing empty directory after a failed SHA clone
- <a id="ah-14.1"></a>`AH-14.1-recognize-voice-profile-markdown` · 2026-12-02 · completed · — · Recognize the author-profile instruction and exact migration heading
- <a id="ah-14.2"></a>`AH-14.2-preserve-fractional-collector-timestamps` · 2026-12-02 · completed · — · Keep fractional-second collector timestamps on Python 3.10
