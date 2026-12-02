# Calibration inputs and commands

Run the scripts under this skill's `scripts/` with Python 3.10 or later. The evidence collector uses the standard library and runs without Node.js. The profile editor also requires Node.js and the installed `agent-hands` package for YAML metadata. Pass explicit paths to samples, profiles and proposals. The host selects the resulting `SKILL.md` as local content and reads its `AUTHOR-VOICE.md` companion on request. The scripts do not configure the host.

## Collect evidence

```sh
python3 scripts/collect.py --samples "$private/samples.json" \
  --all-available --language en --language pt-BR --output "$private/corpus.json"
```

- `--samples PATH` reads a JSON array. Each object has a unique string `id` and `text`, with optional `timestamp` (ISO 8601 with timezone), `language`, `genre`, `purpose`, `conversation_id`, and `origin` (object). `purpose` is `authored` (the default for provided samples) or `agent-interaction`. These labels are claims to check, not proof of authorship.
- Repeat `--local` for the local sources the user chose: `claude`, `codex`, `bb`, `cursor`, `opencode`. Without `--local`, the tool does not call any history reader. The local [coverage notes](local-sources.md) describe storage, authorship and format limits.
- `--exclude-codex-originator MARKER` excludes a known automated originator by case-insensitive substring. Repeat it as needed with `--local codex`.
- `--workers N` limits concurrent local sources to 1–5 (default: 3). It does not select any sources.
- Repeat `--report NAME=PATH` for selected reports supplied by a host adapter. Use an unused lowercase name with letters, digits or hyphens. A report has `schema_version: 1`, `source: NAME`, `status`, optional `reason`, and `messages`. Each message needs `id`, `text`, `conversation_id`, and a nonempty `origin` object. It may also include the sample metadata above. The collector retains the adapter's original reason in the private output, not in the console summary.
- Choose `--all-available` or a `--since`/`--until` pair. The collector converts timestamps to UTC before applying the inclusive start and exclusive end. Timestamps and period bounds accept a decimal point or comma for fractional seconds, including on Python 3.10. For example, `2026-01-01T03:00:00,5+03:00` becomes `2026-01-01T00:00:00.500000Z`. Digits beyond microsecond precision are dropped. An undated message cannot qualify for a bounded period and is reported, not given a guessed date.
- Repeat `--language` for the languages in scope. Tags compare case-insensitively by exact match. Known out-of-scope tags are excluded. Untagged messages remain unknown for human review, not detected or counted as evidence in a chosen language. Genres are supplied or reviewed separately, not inferred by the collector.
- `--output PATH` must name a new private file. Run `--help` for standalone usage.

Output is a new JSON file with source reports, per-message provenance and language/genre counts. On POSIX it is created with mode `0600`. Keep the output and adapter files outside tracked and shared directories; use a private directory on every platform. Progress goes to stderr, and the stdout summary has source labels, statuses and counts, not text or adapter reasons.

| Status | Meaning |
|---|---|
| `ready` | The selected input was read within the documented coverage. It can contain zero matching messages. |
| `absent` | No selected local history was found. |
| `partial` | The report has a known coverage gap and may still contain usable messages. |
| `unavailable` | Read failed and the report has no readable messages. |
| `unsupported` | The input or format could not be interpreted and the report has no readable messages. |

Exit `0` means all selected sources were ready and at least one message matched. Exit `3` writes a corpus but flags restrictions or no matching evidence. Exit `2` rejects arguments or an output that cannot be created. None of these codes verifies authorship. A source that was not selected does not get a report.

## Profile editor setup

Install `agent-hands` and its npm dependencies in a local npm project with Node.js 26 or newer. To install from an `npm pack` archive, set `archive` to its absolute path and run these commands from that project. Add `--offline` to `npm install` when the dependency metadata and archives are already in the npm cache.

```sh
npm install --omit=dev --ignore-scripts --no-audit --no-fund "$archive"
skill=$(node --input-type=module -e 'import {bundledAssets} from "agent-hands"; console.log(bundledAssets.voiceCalibration)')
```

Use the installed skill directory directly or copy it in full, including the [bundled Markdown parser](../scripts/vendor/README.md). If you run a copied editor from the npm project, it finds `agent-hands` there. To run it from another directory, point to the copied skill and the npm installation before running `review` or `apply`.

```sh
skill=/path/to/copied/my-voice-calibrate
export AGENT_HANDS_ROOT=/path/to/project/node_modules/agent-hands
```

Keep that installation and its dependencies available. The editor uses `node` on `PATH` by default. Set `AGENT_HANDS_NODE` to an absolute Node.js executable path if needed. The installed editor works offline and needs no npm or `pip` command during use.

## Review and save a profile

Pass the exact path to the private default profile as `--profile`, usually `SKILL.md`. You can keep a custom filename. Its parent directory must exist. Review and apply cover that file and the `AUTHOR-VOICE.md` beside it. The default path cannot name or alias the companion. For a new profile, prepare edits against the two templates. For a split profile, use the exact current text. The edits file is a JSON object with `communication` and/or `author` arrays. Each entry has `{"before":"exact current span","after":"proposed replacement"}`. Each `before` must match exactly once when the edit is applied. Omit a key to leave that file's draft unchanged. Do not use a corpus as the edits file or copy source excerpts wholesale.

Keep the [communication template's](../assets/my-voice-template.md) author-loading instruction on its own unindented line in the default profile. Review and apply require that instruction in a split profile. The check ignores filename mentions and instructions inside code, link reference definitions, HTML comments, inert HTML templates and elements with the `hidden` attribute. An escaped comment opener is literal text. An initial block between `---` lines stays in the default file as metadata when the whole block parses as a YAML mapping with nonblank string values for `name` and `description`. The editor preserves additional fields, multiline values and original line endings byte for byte. If the same `#` marker opens a YAML comment and a Markdown heading, the editor treats the block as Markdown so the section stays visible. Thematic breaks in the profile body stay in the Markdown.

To migrate a one-file profile, start with `{}` for the edits file. Review moves the existing author section, including its subsections and manual edits, and inserts the instruction in the default file. It moves the entire genre evidence item, including nested items, and keeps the shared language preference in the default file. Use `review --legacy-heading 'Exact section title'` if the author section was renamed. For headings such as `## C#` and `## C# ##`, pass `C#`. A space before a final run of hashes marks it as closing Markdown syntax. The title must match exactly one heading. Keep the files together so relative paths to examples still resolve. The proposal copies needed Markdown reference definitions outside fenced examples without rewriting their text. Check both drafts for custom author preferences outside the moved section and references to headings that moved; prepare another proposal with exact edits if needed. An ambiguous heading or an incomplete pair is a refusal, not permission to overwrite a file.

```sh
python3 "$skill/scripts/voice_profile.py" review --profile "$profile" \
  --edits "$private/edits.json" --output "$private/proposal.json"
python3 "$skill/scripts/voice_profile.py" apply --profile "$profile" \
  --proposal "$private/proposal.json" --approved "$approved_revision"
```

Review requires a separate proposal output path and writes neither target file. Show both `files[].diff` entries and the SHA-256 `proposal_revision` for approval. The proposal also contains both complete results in `files[].result`. Keep it private. Apply checks that revision, both target paths and both original byte hashes (or confirmed absence), even if only one file is being edited. An edit to either target after review invalidates the whole proposal. Create a new proposal and have it approved again. Proposals produced by the old one-file tool must be reviewed again with the new tool.

Concurrent applies use the exclusive `.AUTHOR-VOICE.md.edit-lock` beside the files, regardless of the default filename. Avoid editing either file while apply runs. Apply publishes the companion before the default file, and rolls it back if default publication fails and the companion still matches the attempted write. It never writes supporting references. There is no crash journal: if interrupted, verify that no apply is running and compare both files against your backup and the approved proposal before restoring or completing the pair. Do not remove an abandoned lock or delete a companion you cannot account for.
