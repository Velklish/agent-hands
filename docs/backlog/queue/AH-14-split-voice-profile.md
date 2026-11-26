# AH-14 · Load author voice rules only for writing requests

- **Order:** 70
- **Scope:** [Personal voice profile](../../reference/README.md)
- **Created:** 2026-11-26
- **Dependencies:** none
- **Cost:** —

## Context

The host loads the private `my-voice/SKILL.md` for ordinary replies. The [current template](../../../profiles/my-voice/skills/my-voice-calibrate/assets/my-voice-template.md) puts authoring rules in that same file even though they apply only when the user asks for a draft in their voice. Keep these rules out of the default context without changing when they apply.

## Work to do

- Keep `my-voice/SKILL.md` short: everyday communication rules and a pointer to a separate author-voice skill. Load the author-voice skill only for drafting or revising text in the user's voice, such as posts, letters and announcements.
- Update the standalone calibration instructions, templates and profile save flow to create both files and migrate existing one-file profiles. Preserve confirmed preferences, references and manual edits. Show all proposed changes before approval and refuse stale edits.
- Document how the host loads the default profile and finds the author-voice skill without adding its body to the default context.

## Out of scope

- Changing the separate ATI Workspace `my-voice` module, editing real private profiles or changing history collection. The Workspace module needs its own follow-up.

## Verification

- With synthetic profiles, check fresh calibration and migration. An ordinary reply loads the short profile without the authoring rules; a request to draft a post in the user's voice loads those rules. Record how much smaller the default profile is for the same synthetic preferences.
- Verify that migration preserves existing preferences and references, and that editing a target after approval prevents the stale proposal from overwriting it.
