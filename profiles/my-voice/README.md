# Personal voice profile

Use the [calibration skill](skills/my-voice-calibrate/SKILL.md) to review writing samples, set communication preferences and prepare a local profile. No local history is read unless you select it. You can use just samples you provide or an explicitly supplied source report.

Copy the whole skill directory when installing it locally. Evidence collection needs only Python 3.10 or newer. The profile editor also needs Node.js 26 or newer and an installed `agent-hands` npm package with its dependencies. The editor imports its bundled Markdown parser without `pip`. See [editor setup](skills/my-voice-calibrate/references/calibration.md#profile-editor-setup) for offline operation and finding the package from a copied skill.

Use `collect.py --workers N` to limit concurrency when reading selected local sources. This does not opt in to additional sources.

For a bounded collection, `--since` includes the start and `--until` excludes the end. The collector compares UTC timestamps to microsecond precision, including on Python 3.10.

Configure your host to load only the private default profile, usually `SKILL.md`. Keep `AUTHOR-VOICE.md` beside it; do not register it as another always-loaded skill or inline its body. Keep the [communication template's](skills/my-voice-calibrate/assets/my-voice-template.md) author-loading instruction in the default file. Read the companion only when asked to draft or revise text in your voice, such as a post, letter or announcement. Neither file can change permissions, factual claims or authorship. See the [command reference](skills/my-voice-calibrate/references/calibration.md) for setup, migration and approval.

From the repository root, run the synthetic test suite without reading any account or history. Cursor discovery uses a fabricated environment; the other Cursor tests pass fixture roots explicitly.

```sh
python3 -B -m unittest discover -s profiles/my-voice/tests -v
```
