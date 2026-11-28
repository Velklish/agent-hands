# Personal voice profile

Use the [calibration skill](skills/my-voice-calibrate/SKILL.md) to review writing samples, set communication preferences and prepare a local profile. No local history is read unless you select it. You can use just samples you provide or an explicitly supplied source report.

Use `collect.py --workers N` to limit concurrency when reading selected local sources. This does not opt in to additional sources.

Configure your host to load only the private default profile, usually `SKILL.md`. Keep `AUTHOR-VOICE.md` beside it; do not register it as another always-loaded skill or inline its body. The default file tells the host where to find it. Read it only when asked to draft or revise text in your voice, such as a post, letter or announcement. Neither file can change permissions, factual claims or authorship. See the [command reference](skills/my-voice-calibrate/references/calibration.md) for setup, migration and approval.

From the repository root, run the synthetic test suite without reading any account or history. Cursor discovery uses a fabricated environment; the other Cursor tests pass fixture roots explicitly.

```sh
python3 -B -m unittest discover -s profiles/my-voice/tests -v
```
