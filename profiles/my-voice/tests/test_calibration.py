from contextlib import ExitStack
from hashlib import sha256
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
SKILL = ROOT / 'skills' / 'my-voice-calibrate'
SCRIPTS = SKILL / 'scripts'
sys.path.insert(0, str(SCRIPTS))
from collect import collect
from profile_markdown import is_profile_metadata
from voice_profile import AUTHOR_RULE, AUTHOR_TEMPLATE, LEGACY_HEADING, TEMPLATE, apply, profile_diff, review


class CalibrationTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.profile = self.root / 'SKILL.md'
        self.author = self.root / 'AUTHOR-VOICE.md'
        self.proposal = self.root / 'proposal.json'

    def input(self, name, data):
        path = self.root / name
        path.write_text(json.dumps(data), encoding='utf-8')
        return path

    def cli(self, script, *args, extra_env=None):
        env = {key: os.environ[key] for key in ('SYSTEMROOT', 'WINDIR') if key in os.environ}
        for key in ('HOME', 'USERPROFILE', 'PATH', 'CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'XDG_DATA_HOME',
                    'XDG_CONFIG_HOME', 'APPDATA', 'VSCODE_PORTABLE', 'VSCODE_APPDATA'):
            env[key] = str(self.root / key.lower())
        env['PYTHONUTF8'] = '1'
        flags = ('-I', '-S', '-B') if script == 'voice_profile.py' else ('-B',)
        if script == 'voice_profile.py' and (node := shutil.which('node')):
            env['AGENT_HANDS_NODE'] = str(Path(node).resolve())
        env.update(extra_env or {})
        return subprocess.run([sys.executable, *flags, str(SCRIPTS / script), *map(str, args)],
                              cwd=self.root, encoding='utf-8', capture_output=True, env=env)

    def test_samples_only_cli_works_outside_a_project_and_keeps_language_and_genre(self):
        samples = self.input('samples.json', [
            {'id': 'one', 'text': 'O céu está limpo.', 'language': 'pt-BR', 'genre': 'note'},
            {'id': 'two', 'text': 'Clear skies.', 'language': 'en', 'genre': 'letter'},
            {'id': 'three', 'text': 'Cielo despejado.', 'language': 'es'},
            {'id': 'four', 'text': 'SOURCE ONLY MARKER', 'purpose': 'agent-interaction'},
        ])
        output = self.root / 'corpus.json'
        result = self.cli('collect.py', '--samples', samples, '--all-available', '--language', 'en',
                          '--language', 'pt-br', '--output', output)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertNotIn('SOURCE ONLY MARKER', result.stdout + result.stderr)
        self.assertEqual(result.stderr, '')
        source, = json.loads(output.read_text(encoding='utf-8'))['sources']
        self.assertEqual(source['language_counts'], {'en': 1, 'pt-br': 1, 'unknown': 1})
        self.assertEqual(source['genre_counts'], {'note': 1, 'letter': 1, 'unknown': 1})
        self.assertEqual(source['stats']['outside_languages'], 1)
        rows = {row['id']: row for row in source['messages']}
        self.assertEqual(rows['one']['text'], 'O céu está limpo.')
        self.assertEqual(rows['one']['origin']['input_kind'], 'provided-sample')
        self.assertEqual(rows['four']['purpose'], 'agent-interaction')

    def test_local_selection_reads_only_selected_reader_and_filters_period(self):
        record = {'type': 'user', 'userType': 'external', 'sessionId': 'sample',
                  'message': {'role': 'user', 'content': 'Write a short note'}}
        history = self.root / 'projects' / 'sample' / 'session.jsonl'
        history.parent.mkdir(parents=True)
        dates = ['2026-01-01T00:00:00Z', '2026-01-02T00:00:00Z', None]
        history.write_text('\n'.join(json.dumps(dict(record, uuid=str(i), timestamp=date))
                                     for i, date in enumerate(dates)), encoding='utf-8')
        with ExitStack() as stack:
            stack.enter_context(patch.dict(os.environ, {'CLAUDE_CONFIG_DIR': str(self.root)}, clear=True))
            excluded = [stack.enter_context(patch(f'voice_sources.{name}.collect_{name}'))
                        for name in ('bb', 'codex', 'cursor', 'opencode')]
            value, code = collect(selected=['claude'], since=dates[0], until=dates[1], languages=['en'])
        for reader in excluded:
            reader.assert_not_called()
        source, = value['sources']
        message, = source['messages']
        self.assertEqual((code, source['status'], message['id']), (3, 'partial', '0'))
        self.assertEqual(source['issues'], {'undated_message_outside_filter': 1})
        self.assertEqual(message['purpose'], 'agent-interaction')
        self.assertIsNone(message['language'])
        self.assertEqual(message['origin']['line'], 1)

    def test_import_retains_partial_provenance_and_unavailable_selection(self):
        report = self.input('external.json', {'schema_version': 1, 'source': 'journal', 'status': 'partial',
                            'reason': 'SOURCE ONLY MARKER', 'messages': [
                                {'id': 'one', 'text': 'Synthetic note.', 'language': 'en', 'purpose': 'authored',
                                 'conversation_id': 'notebook', 'origin': {'line': 4}},
                            ]})
        output = self.root / 'corpus.json'
        result = self.cli('collect.py', '--report', f'journal={report}', '--report', 'missing=missing.json',
                          '--all-available', '--language', 'en', '--output', output)
        self.assertEqual(result.returncode, 3, result.stderr)
        self.assertNotIn('SOURCE ONLY MARKER', result.stdout + result.stderr)
        partial, failed = json.loads(output.read_text())['sources']
        self.assertEqual(partial['status'], 'partial')
        self.assertEqual(partial['upstream_reason'], 'SOURCE ONLY MARKER')
        self.assertEqual(partial['messages'][0]['origin'], {'line': 4, 'input_kind': 'imported-report'})
        self.assertEqual((failed['status'], failed['messages']), ('unavailable', []))

    def test_import_retains_ready_reason_only_in_private_output(self):
        marker = 'FICTIONAL COVERAGE NOTE'
        report = self.input('external.json', {'schema_version': 1, 'source': 'journal', 'status': 'ready',
                            'reason': marker, 'messages': [
                                {'id': 'one', 'text': 'Synthetic note.', 'language': 'en',
                                 'conversation_id': 'notebook', 'origin': {'line': 1}},
                            ]})
        output = self.root / 'corpus.json'
        result = self.cli('collect.py', '--report', f'journal={report}', '--all-available', '--language', 'en',
                          '--output', output)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertNotIn(marker, result.stdout + result.stderr)
        source, = json.loads(output.read_text())['sources']
        self.assertEqual((source['status'], source.get('upstream_reason')), ('ready', marker))

    def test_empty_sample_selection_is_not_ready_evidence(self):
        value, code = collect(selected=[], samples=self.input('empty.json', []), languages=['en'])
        self.assertEqual(code, 3)
        self.assertEqual(value['sources'][0]['messages'], [])

    def test_invalid_request_does_not_start_readers_or_create_a_corpus(self):
        output = self.root / 'corpus.json'
        result = self.cli('collect.py', '--all-available', '--language', 'en', '--output', output)
        self.assertEqual(result.returncode, 2)
        self.assertIn('select at least one source', result.stderr)
        result = self.cli('collect.py', '--local', 'bb', '--language', 'en', '--output', output,
                          '--since', '2026-01-01T00:00:00Z', '--until', '2026-01-01T00:00:00Z')
        self.assertEqual(result.returncode, 2)
        self.assertNotIn('bb started', result.stderr)
        self.assertFalse(output.exists())

    def test_bad_source_rows_do_not_discard_good_evidence(self):
        path = self.input('samples.json', [None, {'id': 'bad', 'text': 'sample', 'language': {}},
                                          {'id': 'good', 'text': 'sample', 'language': 'en'}])
        value, code = collect(selected=[], samples=path, languages=['en'])
        self.assertEqual(code, 3)
        source, = value['sources']
        self.assertEqual(source['status'], 'partial')
        self.assertEqual(source['issues'], {'invalid_input_message': 2})
        self.assertEqual([row['id'] for row in source['messages']], ['good'])

    def test_first_profile_cli_saves_reviewed_preferences_in_two_files(self):
        raw = self.input('samples.json', [{'id': 'note', 'text': 'SOURCE ONLY MARKER'}])
        edits = self.input('edits.json', {'communication': [
            {'before': 'Form of address: not specified.', 'after': 'Tratamento: use você.'},
            {'before': 'Question grouping: not specified.', 'after': 'Agrupe perguntas sobre a mesma decisão.'},
            {'before': 'Profile languages: not specified.', 'after': 'Idiomas: português.'},
        ], 'author': [
            {'before': 'Draft tone and vocabulary: not specified.', 'after': 'Prefira palavras simples no rascunho.'},
        ]})
        result = self.cli('voice_profile.py', 'review', '--profile', self.profile, '--edits', edits, '--output', self.proposal)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertFalse(self.profile.exists() or self.author.exists())
        files = json.loads(self.proposal.read_bytes())['files']
        self.assertIn('+---', files[0]['diff'])
        self.assertIn('use você', files[0]['diff'])
        self.assertIn('palavras simples', files[1]['diff'])
        result = self.cli('voice_profile.py', 'apply', '--profile', self.profile, '--proposal', self.proposal,
                          '--approved', json.loads(result.stdout)['proposal_revision'])
        self.assertEqual(result.returncode, 0, result.stderr)
        text = self.profile.read_text(encoding='utf-8')
        for expected in ('Assistant communication (default)', 'use você', 'Agrupe perguntas', 'Idiomas: português', 'permissions'):
            self.assertIn(expected, text)
        draft = self.author.read_text(encoding='utf-8')
        self.assertIn('palavras simples', draft)
        self.assertNotIn('palavras simples', text)
        self.assertNotIn('use você', draft)
        self.assertEqual([entry['result'].encode() for entry in files],
                         [self.profile.read_bytes(), self.author.read_bytes()])
        self.assertNotIn('SOURCE ONLY MARKER', text)
        self.assertIn('SOURCE ONLY MARKER', raw.read_text())

    def test_manual_edits_during_review_refuse_write_until_reapproved(self):
        original = TEMPLATE.read_bytes() + b'Original preference.\n\nManual note.\n'
        self.profile.write_bytes(original)
        self.author.write_bytes(AUTHOR_TEMPLATE.read_bytes())
        edits = {'communication': [{'before': 'Original preference.', 'after': 'New preference.'}]}
        approved = review(self.profile, edits, self.proposal)
        user_content = original.replace(b'Manual note.', b'Updated manual note.')
        self.profile.write_bytes(user_content)
        with self.assertRaisesRegex(ValueError, 'changed since review'):
            apply(self.profile, self.proposal, approved)
        self.assertEqual(self.profile.read_bytes(), user_content)
        current_proposal = self.root / 'new-proposal.json'
        apply(self.profile, current_proposal, review(self.profile, edits, current_proposal))
        self.assertEqual(self.profile.read_bytes(), user_content.replace(b'Original preference.', b'New preference.'))

    def legacy_profile(self):
        examples = self.root / 'references' / 'drafts.md'
        examples.parent.mkdir()
        examples.write_bytes(b'Approved synthetic examples.\n')
        draft = (f"## {LEGACY_HEADING}\n\n"
                 "- Keep the speaker's point of view and uncertainty.\n"
                 "- Use short sentences in letters, even if the sample is longer.\n"
                 "- Address the audience directly in announcements.\n"
                 "- Use the opening from the [approved examples](references/drafts.md) only in letters.\n"
                 "- See [shared example] for tone and keep the manual exception below.\n\n"
                 "### Manual exception\n\nNever use an exclamation mark in a formal letter.\n\n")
        legacy = ('---\nname: my-voice\ndescription: Synthetic profile.\n---\n\n# Personal voice\n\n'
                  '## Assistant communication (default)\n\n- Use short status replies.\n\n'
                  + draft + '## Shared evidence\n\n- Use English.\n\n[shared example]: references/drafts.md\n')
        self.profile.write_bytes(legacy.encode())
        return legacy, draft, examples

    def test_migration_retains_preferences_references_and_loads_author_rules_only_for_drafting(self):
        legacy, draft, examples = self.legacy_profile()
        revision = review(self.profile, {}, self.proposal)
        self.assertEqual(self.profile.read_bytes(), legacy.encode())
        self.assertFalse(self.author.exists())
        default_change, author_change = json.loads(self.proposal.read_bytes())['files']
        self.assertIn('-Never use an exclamation mark', default_change['diff'])
        self.assertIn('+Never use an exclamation mark', author_change['diff'])
        apply(self.profile, self.proposal, revision)

        def host_context(*, drafting):
            default = self.profile.read_text(encoding='utf-8')
            if drafting:
                pointer = re.search(r'load `([^`]+)` beside this file', default)[1]
                return default + (self.profile.parent / pointer).read_text(encoding='utf-8')
            return default

        ordinary = host_context(drafting=False)
        self.assertIn('Use short status replies.', ordinary)
        self.assertIn('Use English.', ordinary)
        self.assertNotIn('formal letter', ordinary)
        drafting = host_context(drafting=True)
        self.assertIn(draft, drafting)
        self.assertIn('[shared example]: references/drafts.md', self.author.read_text())
        self.assertEqual(examples.read_bytes(), b'Approved synthetic examples.\n')
        saved = len(legacy.encode()) - len(ordinary.encode())
        self.assertGreater(saved, 0)
        self.assertEqual(saved, len(draft.encode()) - len(
            "For drafts or revisions in the user's voice only, load `AUTHOR-VOICE.md` beside this file. Do not load it for ordinary replies.\n\n".encode()))
        print(f'Synthetic default profile: {len(legacy.encode())} -> {len(ordinary.encode())} bytes ({saved} fewer)')

    def test_fenced_filename_allows_legacy_migration(self):
        legacy, draft, _ = self.legacy_profile()
        example = '```markdown\nKeep `AUTHOR-VOICE.md` beside the profile.\n```\n\n'
        self.profile.write_text(legacy.replace(draft, example + draft), encoding='utf-8')
        apply(self.profile, self.proposal, review(self.profile, {}, self.proposal))
        default = self.profile.read_text(encoding='utf-8')
        self.assertIn(example + AUTHOR_RULE, default)
        self.assertIn(draft, self.author.read_text(encoding='utf-8'))

    def test_split_profile_requires_a_visible_author_instruction(self):
        self.author.write_bytes(AUTHOR_TEMPLATE.read_bytes())
        edits = {'author': [{'before': 'Draft tone and vocabulary: not specified.',
                             'after': 'Write short letters.'}]}
        hidden_html = f'<div>\n<!-- <p>\n\n{AUTHOR_RULE}\n\n</p> -->\n</div>'
        examples = ('See `AUTHOR-VOICE.md` for an example.', f'```markdown\n{AUTHOR_RULE}\n```',
                    f'<!--\n{AUTHOR_RULE}\n-->', f'Note <!--\n{AUTHOR_RULE}\n-->',
                    f'<!-- First comment\n--> <!-- Second comment\n{AUTHOR_RULE}\n-->',
                    f'``Example\n{AUTHOR_RULE}\n``',
                    f'A literal backtick: `.\n<!--\n- Another literal: `.\n\n{AUTHOR_RULE}\n-->',
                    f'A literal backtick: `.\n<!--\nA literal backtick in the comment: `.\n\n{AUTHOR_RULE}\n-->',
                    f'Intro\n    <!--\n{AUTHOR_RULE}\n-->',
                    f'[guide]: ./guide.md "Example:\n{AUTHOR_RULE}\n"',
                    f'```markdown\r{AUTHOR_RULE}\r```\r',
                    f'<!--\n{AUTHOR_RULE}\n-->\n\n&#70;{AUTHOR_RULE[1:]}',
                    hidden_html, hidden_html + '\n\nagenthands-profile-marker-0-end',
                    hidden_html + '\n\n&#97;genthands-profile-marker-0-end',
                    f'<div>\n<script>\n\n{AUTHOR_RULE}\n\n</script>\n</div>',
                    f'<div>\n<style>\n\n{AUTHOR_RULE}\n\n</style>\n</div>',
                    f'<code>\n\n{AUTHOR_RULE}\n\n</code>',
                    f'<div>\n<pre><code>Example</code>\n\n{AUTHOR_RULE}\n\n</pre>\n</div>',
                    f'<template>\n\n{AUTHOR_RULE}\n\n</template>',
                    f'<div hidden>\n\n{AUTHOR_RULE}\n\n</div>',
                    f'<div HIDDEN="false"><div>Example</div>\n\n{AUTHOR_RULE}\n\n</div>',
                    f'<ul><li hidden>Archived example<ul><li>Nested example\n\n{AUTHOR_RULE}\n\n</ul></ul>',
                    f'    {AUTHOR_RULE}', f'> {AUTHOR_RULE}')
        for index, example in enumerate(examples):
            with self.subTest(example=example):
                proposal = self.root / f'proposal-{index}.json'
                self.profile.write_bytes(f'# Personal voice\n\n{example}\n'.encode())
                with self.assertRaisesRegex(ValueError, 'without a default pointer'):
                    review(self.profile, edits, proposal)
                self.assertFalse(proposal.exists())

    def test_instruction_after_literal_markdown_remains_visible(self):
        self.author.write_bytes(AUTHOR_TEMPLATE.read_bytes())
        edits = {'author': [{'before': 'Draft tone and vocabulary: not specified.',
                             'after': 'Write short letters.'}]}
        span = '``Example\n<!--\n``'
        examples = ('```sample```', '```<!--```', 'Note: `<!--`', '    <!--',
                    r'Note \<!--', span, '\n'.join((span, span)), '\n\n'.join((span, span)),
                    '``Unclosed example',
                    '- ```md\n  sample\n  ```', '<!-- First\n--> <!-- Second\n-->',
                    f'<div>\n<!-- <p>\n\n{AUTHOR_RULE}\n\n</p> -->\n</div>',
                    '<template><pre><code>Example</code></pre></template>',
                    '<div hidden><img alt="Example"><div>Example</div></div>',
                    '<img hidden alt="Example">', '<p hidden>Example<hr>')
        for index, example in enumerate(examples):
            with self.subTest(example=example):
                proposal = self.root / f'proposal-{index}.json'
                default = f'# Personal voice\n\n{example}\n\n{AUTHOR_RULE}\n\nAnother paragraph with a literal ``.\n'
                self.profile.write_text(default, encoding='utf-8')
                review(self.profile, edits, proposal)
                files = json.loads(proposal.read_bytes())['files']
                self.assertEqual(files[0]['result'], default)
                self.assertIn('Write short letters.', files[1]['result'])

    def test_instruction_in_sibling_list_item_is_visible_after_optional_close(self):
        self.author.write_bytes(AUTHOR_TEMPLATE.read_bytes())
        default = f'<ul><li hidden>Archived example<li>Current example\n\n{AUTHOR_RULE}\n\n</ul>\n'
        self.profile.write_text(default, encoding='utf-8')
        edits = {'author': [{'before': 'Draft tone and vocabulary: not specified.',
                             'after': 'Write short letters.'}]}
        apply(self.profile, self.proposal, review(self.profile, edits, self.proposal))
        self.assertEqual(self.profile.read_bytes(), default.encode())
        self.assertIn('Write short letters.', self.author.read_text(encoding='utf-8'))

    def test_instruction_on_its_own_line_within_a_paragraph(self):
        self.author.write_bytes(AUTHOR_TEMPLATE.read_bytes())
        self.profile.write_text(f'Prior prose.\n{AUTHOR_RULE}\nFollowing prose.\n', encoding='utf-8')
        edits = {'communication': [{'before': 'Prior prose.', 'after': 'Edited prose.'}]}
        review(self.profile, edits, self.proposal)

    def test_review_requires_the_author_instruction_in_the_result(self):
        example = f'```markdown\n{AUTHOR_RULE}\n```'
        edits = {'communication': [{'before': AUTHOR_RULE, 'after': example}]}
        with self.assertRaisesRegex(ValueError, 'Keep the author-voice pointer'):
            review(self.profile, edits, self.proposal)
        self.assertFalse(self.proposal.exists())

    def test_apply_requires_the_author_instruction_in_the_result(self):
        examples = (f'```markdown\n{AUTHOR_RULE}\n```', f'<template>\n\n{AUTHOR_RULE}\n\n</template>',
                    f'<div hidden>\n\n{AUTHOR_RULE}\n\n</div>')
        for index, example in enumerate(examples):
            with self.subTest(example=example):
                proposal_path = self.root / f'proposal-{index}.json'
                review(self.profile, {}, proposal_path)
                proposal = json.loads(proposal_path.read_bytes())
                default = proposal['files'][0]
                default['result'] = default['result'].replace(AUTHOR_RULE, example)
                # The diff and approval still match the proposal.
                default['diff'] = profile_diff(self.profile, None, default['result'])
                payload = json.dumps(proposal).encode()
                proposal_path.write_bytes(payload)
                with self.assertRaisesRegex(ValueError, 'does not contain a complete profile pair'):
                    apply(self.profile, proposal_path, sha256(payload).hexdigest())
                self.assertFalse(self.profile.exists() or self.author.exists())

    def test_hidden_headings_do_not_end_the_migrated_author_section(self):
        prefix = b'# Personal voice\r\n\r\nReply briefly.\r\n\r\n'
        draft = (b'## Letters\r\n\r\n<div>\r\n<!--\r\n\r\n## Example\r\n\r\n-->\r\n</div>\r\n\r\n'
                 b'<template>\r\n\r\n## Letters\r\n\r\n</template>\r\n\r\n'
                 b'<div hidden><div>Example</div>\r\n\r\n## Hidden example\r\n\r\n</div>\r\n\r\n'
                 b'Letters only.\r\n\r\n')
        shared = b'## Shared\r\n\r\nKeep this note.\r\n'
        self.profile.write_bytes(prefix + draft + shared)
        edits = self.input('edits.json', {})
        reviewed = self.cli('voice_profile.py', 'review', '--profile', self.profile, '--edits', edits,
                            '--output', self.proposal, '--legacy-heading', 'Letters')
        self.assertEqual(reviewed.returncode, 0, reviewed.stderr)
        revision = json.loads(reviewed.stdout)['proposal_revision']
        applied = self.cli('voice_profile.py', 'apply', '--profile', self.profile, '--proposal', self.proposal,
                           '--approved', revision)
        self.assertEqual(applied.returncode, 0, applied.stderr)
        intro = AUTHOR_TEMPLATE.read_text(encoding='utf-8').split('## ', 1)[0].replace('\n', '\r\n').encode()
        self.assertEqual(self.profile.read_bytes(), prefix + AUTHOR_RULE.encode() + b'\r\n\r\n' + shared)
        self.assertEqual(self.author.read_bytes(), intro + draft)

    def test_front_matter_description_is_preserved_and_excluded_from_markdown(self):
        prefix = (b'---\r\nname: my-voice\r\ndescription: "Explain <code> examples in reviews."\r\n---\r\n\r\n'
                  b'# Personal voice\r\n\r\nReply briefly.\r\n\r\n')
        draft = b'## Letters\r\n\r\nLetters only.\r\n\r\n'
        shared = b'## Shared\r\n\r\nKeep this note.\r\n'
        self.profile.write_bytes(prefix + draft + shared)
        edits = self.input('edits.json', {})
        reviewed = self.cli('voice_profile.py', 'review', '--profile', self.profile, '--edits', edits,
                            '--output', self.proposal, '--legacy-heading', 'Letters')
        self.assertEqual(reviewed.returncode, 0, reviewed.stderr)
        revision = json.loads(reviewed.stdout)['proposal_revision']
        applied = self.cli('voice_profile.py', 'apply', '--profile', self.profile, '--proposal', self.proposal,
                           '--approved', revision)
        self.assertEqual(applied.returncode, 0, applied.stderr)
        intro = AUTHOR_TEMPLATE.read_text(encoding='utf-8').split('## ', 1)[0].replace('\n', '\r\n').encode()
        self.assertEqual(self.profile.read_bytes(), prefix + AUTHOR_RULE.encode() + b'\r\n\r\n' + shared)
        self.assertEqual(self.author.read_bytes(), intro + draft)

    def test_closing_list_ancestor_keeps_shared_content_in_default_profile(self):
        draft = b'## Letters\n\nLetters only.\n\n<ul><li hidden>Archived example</ul>\n\n'
        shared = b'## Shared\n\nReply briefly.\n'
        self.profile.write_bytes(draft + shared)
        apply(self.profile, self.proposal, review(self.profile, {}, self.proposal, legacy_heading='Letters'))
        intro = AUTHOR_TEMPLATE.read_text(encoding='utf-8').split('## ', 1)[0].encode()
        self.assertEqual(self.profile.read_bytes(), AUTHOR_RULE.encode() + b'\n\n' + shared)
        self.assertEqual(self.author.read_bytes(), intro + draft)

    def test_thematic_breaks_are_preserved_around_migrated_markdown_sections(self):
        prefix = b'---\r\n\r\n'
        draft = b'## Letters\r\n\r\nLetters only.\r\n\r\n'
        shared = b'## Shared\r\n\r\nReply briefly.\r\n\r\n---\r\n'
        self.profile.write_bytes(prefix + draft + shared)
        apply(self.profile, self.proposal, review(self.profile, {}, self.proposal, legacy_heading='Letters'))
        intro = AUTHOR_TEMPLATE.read_text(encoding='utf-8').split('## ', 1)[0].replace('\n', '\r\n').encode()
        self.assertEqual(self.profile.read_bytes(), prefix + AUTHOR_RULE.encode() + b'\r\n\r\n' + shared)
        self.assertEqual(self.author.read_bytes(), intro + draft)

    def test_fenced_yaml_example_between_thematic_breaks_is_not_metadata(self):
        prefix = b'---\n\n```yaml\nname: sample\ndescription: Example.\n```\n\n'
        draft = b'## Letters\n\nLetters only.\n\n'
        shared = b'## Shared\n\nReply briefly.\n\n---\n'
        self.profile.write_bytes(prefix + draft + shared)
        apply(self.profile, self.proposal, review(self.profile, {}, self.proposal, legacy_heading='Letters'))
        intro = AUTHOR_TEMPLATE.read_text(encoding='utf-8').split('## ', 1)[0].encode()
        self.assertEqual(self.profile.read_bytes(), prefix + AUTHOR_RULE.encode() + b'\n\n' + shared)
        self.assertEqual(self.author.read_bytes(), intro + draft)

    def test_indented_metadata_with_multiline_values_is_preserved(self):
        prefix = (b'---\r\n  name: my-voice\r\n  "x extra field": &notes |-\r\n'
                  b'    Explain <style> tags.\r\n    ## Letters\r\n  description: *notes\r\n'
                  b'  preferences: {languages: [English, Portuguese]}\r\n---\r\n\r\n')
        draft = b'## Letters\r\n\r\nLetters only.\r\n\r\n'
        shared = b'## Shared\r\n\r\nReply briefly.\r\n'
        self.profile.write_bytes(prefix + draft + shared)
        apply(self.profile, self.proposal, review(self.profile, {}, self.proposal, legacy_heading='Letters'))
        intro = AUTHOR_TEMPLATE.read_text(encoding='utf-8').split('## ', 1)[0].replace('\n', '\r\n').encode()
        self.assertEqual(self.profile.read_bytes(), prefix + AUTHOR_RULE.encode() + b'\r\n\r\n' + shared)
        self.assertEqual(self.author.read_bytes(), intro + draft)

    def test_metadata_with_block_sequence_is_preserved(self):
        prefix = (b'---\nname: my-voice\ndescription: "Explain <style> tags in reviews."\n'
                  b'tag:\n- writing\n- style\n---\n\n')
        draft = b'## Letters\n\nLetters only.\n\n'
        shared = b'## Shared\n\nReply briefly.\n'
        self.profile.write_bytes(prefix + draft + shared)
        apply(self.profile, self.proposal, review(self.profile, {}, self.proposal, legacy_heading='Letters'))
        intro = AUTHOR_TEMPLATE.read_text(encoding='utf-8').split('## ', 1)[0].encode()
        self.assertEqual(self.profile.read_bytes(), prefix + AUTHOR_RULE.encode() + b'\n\n' + shared)
        self.assertEqual(self.author.read_bytes(), intro + draft)

    def test_metadata_with_cr_line_endings_is_preserved(self):
        prefix = b'---\rname: my-voice\rdescription: "Explain <style> tags in reviews."\r---\r\r'
        draft = b'## Letters\r\rLetters only.\r\r'
        shared = b'## Shared\r\rReply briefly.\r'
        self.profile.write_bytes(prefix + draft + shared)
        apply(self.profile, self.proposal, review(self.profile, {}, self.proposal, legacy_heading='Letters'))
        intro = AUTHOR_TEMPLATE.read_text(encoding='utf-8').split('## ', 1)[0].replace('\n', '\r').encode()
        self.assertEqual(self.profile.read_bytes(), prefix + AUTHOR_RULE.encode() + b'\r\r' + shared)
        self.assertEqual(self.author.read_bytes(), intro + draft)

    def test_yaml_shaped_opening_with_visible_headings_is_left_as_markdown(self):
        prefix = b'---\nname: my-voice\ndescription: Plain.\n\n'
        draft = b'## Letters\n\n'
        shared = b'## Shared\n\n---\n'
        self.profile.write_bytes(prefix + draft + shared)
        apply(self.profile, self.proposal, review(self.profile, {}, self.proposal, legacy_heading='Letters'))
        intro = AUTHOR_TEMPLATE.read_text(encoding='utf-8').split('## ', 1)[0].encode()
        self.assertEqual(self.profile.read_bytes(), prefix + AUTHOR_RULE.encode() + b'\n\n' + shared)
        self.assertEqual(self.author.read_bytes(), intro + draft)

    def test_metadata_disambiguation_uses_exact_comment_offsets(self):
        fields = 'name: my-voice\r\ndescription: "Explain 📘 examples."\r\n'
        self.assertTrue(is_profile_metadata(fields + 'note: "Example\r  ## Letters" # comment\n'))
        self.assertFalse(is_profile_metadata(fields + '\r## Letters\n'))

    def test_review_reports_missing_node_package_and_yaml_without_writing(self):
        edits = self.input('edits.json', {})
        install = self.root / 'incomplete install'
        install.mkdir()
        (install / 'package.json').write_text('{"name":"agent-hands"}', encoding='utf-8')
        cases = (
            ({'AGENT_HANDS_NODE': str(self.root / 'missing-node')}, 'Cannot start Node.js 26 or newer'),
            ({'AGENT_HANDS_ROOT': str(self.root / 'missing-install')}, 'Cannot find installed agent-hands'),
            ({'AGENT_HANDS_ROOT': str(install)}, 'Cannot load the installed agent-hands yaml dependency'),
        )
        for env, diagnostic in cases:
            with self.subTest(diagnostic=diagnostic):
                refused = self.cli('voice_profile.py', 'review', '--profile', self.profile, '--edits', edits,
                                   '--output', self.proposal, extra_env=env)
                self.assertEqual(refused.returncode, 2, refused.stderr)
                self.assertIn(diagnostic, refused.stderr)
                self.assertFalse(self.profile.exists() or self.author.exists() or self.proposal.exists())

    def test_new_or_edited_author_file_blocks_the_entire_stale_proposal(self):
        legacy, _, _ = self.legacy_profile()
        approved = review(self.profile, {}, self.proposal)
        self.author.write_bytes(b'Manual author file created after review.\n')
        with self.assertRaisesRegex(ValueError, 'AUTHOR-VOICE.md changed since review'):
            apply(self.profile, self.proposal, approved)
        self.assertEqual(self.profile.read_bytes(), legacy.encode())
        self.assertEqual(self.author.read_bytes(), b'Manual author file created after review.\n')
        self.author.unlink()
        apply(self.profile, self.proposal, approved)
        default = self.profile.read_bytes()
        update = self.root / 'update.json'
        approved = review(self.profile, {'communication': [
            {'before': 'Use short status replies.', 'after': 'Use detailed status replies.'},
        ]}, update)
        self.author.write_bytes(self.author.read_bytes() + b'\nManual author note.\n')
        with self.assertRaisesRegex(ValueError, 'AUTHOR-VOICE.md changed since review'):
            apply(self.profile, update, approved)
        self.assertEqual(self.profile.read_bytes(), default)
        self.assertTrue(self.author.read_bytes().endswith(b'Manual author note.\n'))

    def test_fenced_definitions_do_not_shadow_real_definition_bytes_during_migration(self):
        legacy, _, _ = self.legacy_profile()
        real = b'  [ShArEd Example]: <references/drafts.md>  \r\n    "Confirmed title"  \r\n'
        fake_source = b'````markdown\r\n```\r\n[shared example]: wrong-source.md\r\n````\r\n'
        fake_author = b'~~~markdown\r\n[shared example]: wrong-author.md\r\n~~~\r\n'
        text = legacy.replace('\n', '\r\n').encode().replace(
            b'### Manual exception', fake_author + b'\r\n### Manual exception').replace(
            b'[shared example]: references/drafts.md\r\n', fake_source + b'\r\n' + real)
        self.profile.write_bytes(text)
        revision = review(self.profile, {}, self.proposal)
        apply(self.profile, self.proposal, revision)
        self.assertIn(fake_source + b'\r\n' + real, self.profile.read_bytes())
        author = self.author.read_bytes()
        self.assertIn(fake_author, author)
        self.assertNotIn(b'wrong-source.md', author)
        self.assertTrue(author.endswith(real))

    def test_adjacent_indented_definitions_are_copied_individually_with_their_titles(self):
        default = b'# Personal voice\r\n\r\nReply briefly.\r\n\r\n'
        draft = (f'## {LEGACY_HEADING}\r\n\r\n'
                 'Read [needed] and [also needed].\r\n\r\n').encode()
        first = b'   [needed]: <references/a.md>  \r\n    "Exact title"  \r\n'
        second = b' [also needed]: references/b.md\r\n'
        evidence = (b'## Shared evidence\r\n\r\n'
                    b'```markdown\r\n[needed]: wrong-fenced-target.md\r\n```\r\n\r\n'
                    b'[unneeded one]: references/private-a.md\r\n' + first +
                    b'  [unneeded two]: references/private-b.md\r\n' + second)
        self.profile.write_bytes(default + draft + evidence)
        apply(self.profile, self.proposal, review(self.profile, {}, self.proposal))

        pointer = (b"For drafts or revisions in the user's voice only, load `AUTHOR-VOICE.md` beside this file. "
                   b'Do not load it for ordinary replies.\r\n\r\n')
        author_intro = AUTHOR_TEMPLATE.read_text(encoding='utf-8').split('## ', 1)[0].replace('\n', '\r\n').encode()
        self.assertEqual(self.profile.read_bytes(), default + pointer + evidence)
        self.assertEqual(self.author.read_bytes(), author_intro + draft + b'\r\n\r\n' + first + second)

    def test_unindented_reference_destinations_keep_exact_bytes_without_consuming_neighbors(self):
        default = b'# Personal voice\r\n\r\nReply briefly.\r\n\r\n'
        draft = (f'## {LEGACY_HEADING}\r\n\r\n'
                 'Read [guide] and [ordinary]. Do not copy [missing] or [blocked].\r\n\r\n').encode()
        angle = b'[guide]:  \r\n<references/author guide.md>  \r\n"Exact title"  \r\n'
        ordinary = b'[ordinary]:\r\nreferences/drafts(v2).md\t\'Other title\' \r\n'
        evidence = (b'## Shared evidence\r\n\r\n'
                    b'~~~markdown\r\n[guide]:\r\nwrong-fenced-target.md\r\n~~~\r\n\r\n'
                    + angle + b'   [private]: references/private.md\r\n' + ordinary
                    + b'> "Keep this block in the default profile."\r\n\r\n'
                    b'[missing]:\r\n [next]: references/next.md\r\n\r\n'
                    b'[blocked]:\r\n> "This block is not a destination."\r\n')
        self.profile.write_bytes(default + draft + evidence)
        apply(self.profile, self.proposal, review(self.profile, {}, self.proposal))

        pointer = (b"For drafts or revisions in the user's voice only, load `AUTHOR-VOICE.md` beside this file. "
                   b'Do not load it for ordinary replies.\r\n\r\n')
        author_intro = AUTHOR_TEMPLATE.read_text(encoding='utf-8').split('## ', 1)[0].replace('\n', '\r\n').encode()
        self.assertEqual(self.profile.read_bytes(), default + pointer + evidence)
        self.assertEqual(self.author.read_bytes(), author_intro + draft + b'\r\n\r\n' + angle + ordinary)

    def test_reference_inside_paragraph_does_not_shadow_active_definition(self):
        default = b'# Personal voice\r\n\r\nReply briefly.\r\n\r\n'
        draft = f'## {LEGACY_HEADING}\r\n\r\nRead [guide].\r\n\r\n'.encode()
        sample = (b'## Shared evidence\r\n\r\nPrevious spelling in a draft:\r\n'
                  b'[guide]:\r\nreferences/obsolete.md\r\n\r\n')
        heading = b'## Approved evidence\r\n'
        live = b'[guide]:\r\nreferences/approved.md\r\n'
        self.profile.write_bytes(default + draft + sample + heading + live)
        apply(self.profile, self.proposal, review(self.profile, {}, self.proposal))

        pointer = (b"For drafts or revisions in the user's voice only, load `AUTHOR-VOICE.md` beside this file. "
                   b'Do not load it for ordinary replies.\r\n\r\n')
        intro = AUTHOR_TEMPLATE.read_text(encoding='utf-8').split('## ', 1)[0].replace('\n', '\r\n').encode()
        self.assertEqual(self.profile.read_bytes(), default + pointer + sample + heading + live)
        self.assertEqual(self.author.read_bytes(), intro + draft + b'\r\n\r\n' + live)

    def test_reference_after_closed_html_comment_keeps_its_destination(self):
        default = b'# Personal voice\r\n\r\nReply briefly.\r\n\r\n'
        draft = f'## {LEGACY_HEADING}\r\n\r\nRead [guide] and [other].\r\n\r\n'.encode()
        prefix = b'## Shared evidence\r\n\r\n<!-- Approved references -->\r\n'
        guide = b'[guide]: references/approved.md\r\n'
        comment = b'<!-- A note\r\n[other]: references/obsolete.md\r\n-->\r\n'
        other = b'[other]: references/other-approved.md\r\n'
        self.profile.write_bytes(default + draft + prefix + guide + comment + other)
        apply(self.profile, self.proposal, review(self.profile, {}, self.proposal))

        pointer = (b"For drafts or revisions in the user's voice only, load `AUTHOR-VOICE.md` beside this file. "
                   b'Do not load it for ordinary replies.\r\n\r\n')
        intro = AUTHOR_TEMPLATE.read_text(encoding='utf-8').split('## ', 1)[0].replace('\n', '\r\n').encode()
        self.assertEqual(self.profile.read_bytes(), default + pointer + prefix + guide + comment + other)
        self.assertEqual(self.author.read_bytes(), intro + draft + b'\r\n\r\n' + guide + other)

    def test_migration_keeps_file_uri_reference_without_reading_its_destination(self):
        draft = f'## {LEGACY_HEADING}\n\nRead [examples].\n\n'
        reference = f'[examples]: {(self.root / "missing examples.md").as_uri()}\n'
        self.profile.write_text(draft + '## Shared evidence\n\n' + reference, encoding='utf-8')
        apply(self.profile, self.proposal, review(self.profile, {}, self.proposal))
        self.assertTrue(self.profile.read_text(encoding='utf-8').endswith(reference))
        self.assertTrue(self.author.read_text(encoding='utf-8').endswith(reference))

    def test_genre_and_warning_migration_leaves_fenced_examples_byte_for_byte(self):
        default = b'# Personal voice\r\n\r\nReply briefly.\r\n\r\n'
        draft = f'## {LEGACY_HEADING}\r\n\r\nWrite short letters.\r\n\r\n'.encode()
        heading = b'## Language and evidence\r\n\r\n'
        warning = (b'- Do not extrapolate a style to a language or genre that lacks evidence. '
                   b'Follow the current request and ordinary audience conventions there.')
        example = (b'~~~markdown\r\n- Genre-specific evidence and limits: fictitious.\r\n'
                   b'  Fictitious continuation.\r\n' + warning + b'\r\n~~~\r\n\r\n')
        genre = b'- Genre-specific evidence and limits: letters only.  \r\n  Keep this exact continuation.  \r\n'
        language = b'- Profile languages: English.\r\n'
        suffix = b'\r\n## Other preferences\r\n\r\nKeep this note.\r\n'
        self.profile.write_bytes(default + draft + heading + example + genre + language + warning + b'\n' + suffix)
        apply(self.profile, self.proposal, review(self.profile, {}, self.proposal))

        pointer = (b"For drafts or revisions in the user's voice only, load `AUTHOR-VOICE.md` beside this file. "
                   b'Do not load it for ordinary replies.\r\n\r\n')
        shortened = b'- Do not extrapolate preferences to a language that lacks evidence.\n'
        author_intro = AUTHOR_TEMPLATE.read_text(encoding='utf-8').split('## ', 1)[0].replace('\n', '\r\n').encode()
        self.assertEqual(self.profile.read_bytes(), default + pointer + heading + example + language + shortened + suffix)
        self.assertEqual(self.author.read_bytes(), author_intro + draft + b'\r\n' + heading + genre + warning + b'\n')

    def test_genre_migration_transfers_the_entire_nested_list_item(self):
        draft = f'## {LEGACY_HEADING}\r\n\r\nWrite short letters.\r\n\r\n'.encode()
        evidence = b'## Language and evidence\r\n\r\n'
        example = (b'<div>\r\n<!--\r\n\r\n- Genre-specific evidence and limits: example.\r\n\r\n'
                   b'-->\r\n</div>\r\n\r\n')
        genre = (b'- Genre-specific evidence and limits:\r\n'
                 b'  - Letters only.\r\n'
                 b'    - Preserve the salutation.\r\n')
        language = b'- Profile languages: English.\r\n'
        self.profile.write_bytes(draft + evidence + example + genre + b'\r\n' + language)
        apply(self.profile, self.proposal, review(self.profile, {}, self.proposal))
        pointer = AUTHOR_RULE.encode() + b'\r\n\r\n'
        intro = AUTHOR_TEMPLATE.read_text(encoding='utf-8').split('## ', 1)[0].replace('\n', '\r\n').encode()
        self.assertEqual(self.profile.read_bytes(), pointer + evidence + example + b'\r\n' + language)
        self.assertEqual(self.author.read_bytes(), intro + draft + b'\r\n' + evidence + genre)

    def test_custom_profile_cli_preserves_filename_and_checks_both_reviewed_targets(self):
        legacy, _, _ = self.legacy_profile()
        custom = self.profile.with_name('Personal Voice.md')
        self.profile.rename(custom)
        edits = self.input('edits.json', {})
        drafted = self.cli('voice_profile.py', 'review', '--profile', custom, '--edits', edits, '--output', self.proposal)
        self.assertEqual(drafted.returncode, 0, drafted.stderr)
        proposal = json.loads(self.proposal.read_bytes())
        self.assertEqual([row['path'] for row in proposal['files']],
                         [str(custom.parent.resolve() / custom.name), str(self.author.parent.resolve() / self.author.name)])
        self.assertEqual([row['base_sha256'] for row in proposal['files']], [sha256(legacy.encode()).hexdigest(), None])
        approved = json.loads(drafted.stdout)['proposal_revision']
        args = ('apply', '--profile', custom, '--proposal', self.proposal, '--approved', approved)

        other = custom.with_name('Other Voice.md')
        other.write_bytes(custom.read_bytes())
        refused = self.cli('voice_profile.py', 'apply', '--profile', other, '--proposal', self.proposal, '--approved', approved)
        self.assertEqual(refused.returncode, 2, refused.stderr)
        self.assertIn('not for this profile', refused.stderr)
        proposal['files'][1]['path'] = str(self.author.with_name('Unreviewed.md'))
        altered = self.input('altered.json', proposal)
        refused = self.cli('voice_profile.py', 'apply', '--profile', custom, '--proposal', altered,
                           '--approved', sha256(altered.read_bytes()).hexdigest())
        self.assertEqual(refused.returncode, 2, refused.stderr)
        self.assertIn('not for this profile', refused.stderr)

        for target, edited in [(custom, legacy.encode() + b'Manual edit.\n'), (self.author, b'Manual companion.\n')]:
            target.write_bytes(edited)
            refused = self.cli('voice_profile.py', *args)
            self.assertEqual(refused.returncode, 2, refused.stderr)
            self.assertIn(f'{target.name} changed since review', refused.stderr)
            self.assertEqual(target.read_bytes(), edited)
            if target == custom:
                self.assertFalse(self.author.exists())
                custom.write_bytes(legacy.encode())
            else:
                self.assertEqual(custom.read_bytes(), legacy.encode())
                self.author.unlink()

        applied = self.cli('voice_profile.py', *args)
        self.assertEqual(applied.returncode, 0, applied.stderr)
        self.assertEqual(custom.read_bytes(), proposal['files'][0]['result'].encode())
        self.assertEqual(self.author.read_bytes(), proposal['files'][1]['result'].encode())
        self.assertFalse(self.profile.exists())

    def test_profile_path_cannot_collide_with_its_companion(self):
        for target in (self.author, self.author.with_name('author-voice.md')):
            with self.subTest(target=target.name), self.assertRaisesRegex(ValueError, 'must not collide'):
                review(target, {}, self.proposal)
        approved = review(self.profile, {}, self.proposal)
        with self.assertRaisesRegex(ValueError, 'must not collide'):
            apply(self.author, self.proposal, approved)
        self.assertFalse(self.profile.exists() or self.author.exists())

    def test_existing_hardlink_to_companion_is_rejected(self):
        before = b'Existing companion.\n'
        self.author.write_bytes(before)
        other = self.profile.with_name('Custom Voice.md')
        os.link(self.author, other)
        with self.assertRaisesRegex(ValueError, 'must not collide'):
            review(other, {}, self.proposal)
        self.assertEqual(other.read_bytes(), before)
        self.assertEqual(self.author.read_bytes(), before)
        self.assertFalse(self.proposal.exists())

    def test_renamed_section_requires_review_and_standard_genre_evidence_moves_with_it(self):
        legacy, _, _ = self.legacy_profile()
        renamed = legacy.replace(LEGACY_HEADING, 'My writing preferences').replace('## Shared evidence',
            '## Language and evidence\n\n- Genre-specific evidence and limits: no sales examples.\n'
            '  Letters only so far.\n- Profile languages: English.')
        self.profile.write_text(renamed, encoding='utf-8')
        with self.assertRaisesRegex(ValueError, 'select its exact title'):
            review(self.profile, {}, self.proposal)
        self.assertFalse(self.proposal.exists() or self.author.exists())
        approved = review(self.profile, {}, self.proposal, legacy_heading='My writing preferences')
        apply(self.profile, self.proposal, approved)
        self.assertIn('Profile languages: English.', self.profile.read_text())
        self.assertNotIn('Genre-specific evidence', self.profile.read_text())
        self.assertIn('no sales examples.\n  Letters only so far.', self.author.read_text())

    def test_exact_legacy_heading_preserves_trailing_hash(self):
        edits = self.input('edits.json', {})
        for index, heading in enumerate(('## C#', '## C# ##', '## C# ## <!-- keep this note -->')):
            with self.subTest(heading=heading):
                proposal = self.root / f'proposal-{index}.json'
                draft = f'{heading}\n\nWrite short letters.\n'
                self.profile.write_text(f'# Personal voice\n\n{draft}', encoding='utf-8')
                result = self.cli('voice_profile.py', 'review', '--profile', self.profile, '--edits', edits,
                                  '--output', proposal, '--legacy-heading', 'C#')
                self.assertEqual(result.returncode, 0, result.stderr)
                communication, author = json.loads(proposal.read_bytes())['files']
                self.assertIn(AUTHOR_RULE, communication['result'])
                self.assertNotIn(heading, communication['result'])
                self.assertTrue(author['result'].endswith(draft))

    def test_duplicate_exact_headings_refuse_migration(self):
        draft = '## C#\n\nWrite short letters.\n'
        self.profile.write_text(f'# Personal voice\n\n{draft}\n{draft}', encoding='utf-8')
        with self.assertRaisesRegex(ValueError, 'Cannot identify one legacy author section'):
            review(self.profile, {}, self.proposal, legacy_heading='C#')
        self.assertFalse(self.proposal.exists() or self.author.exists())

    def test_failed_default_publication_removes_the_new_author_file(self):
        legacy, _, _ = self.legacy_profile()
        approved = review(self.profile, {}, self.proposal)
        with patch('voice_profile.os.replace', side_effect=OSError('fixture replace failure')):
            with self.assertRaisesRegex(OSError, 'fixture replace failure'):
                apply(self.profile, self.proposal, approved)
        self.assertEqual(self.profile.read_bytes(), legacy.encode())
        self.assertFalse(self.author.exists())
        apply(self.profile, self.proposal, approved)
        self.assertTrue(self.author.exists())

    def test_apply_refuses_tampering_and_profile_switch(self):
        approved = review(self.profile, {'communication': [{'before': 'Form of address: not specified.', 'after': 'Use first names.'}]},
                          self.proposal)
        other = self.root / 'other' / 'SKILL.md'
        other.parent.mkdir()
        with self.assertRaisesRegex(ValueError, 'not for this profile'):
            apply(other, self.proposal, approved)
        self.proposal.write_bytes(self.proposal.read_bytes() + b' ')
        with self.assertRaisesRegex(ValueError, 'does not match'):
            apply(self.profile, self.proposal, approved)
        self.assertFalse(self.profile.exists() or other.exists())

    def test_an_approved_digest_cannot_apply_a_result_inconsistent_with_its_displayed_diff(self):
        review(self.profile, {}, self.proposal)
        proposal = json.loads(self.proposal.read_bytes())
        proposal['files'][1]['result'] += '\nThis line was not in the displayed proposal.\n'
        tampered = json.dumps(proposal).encode()
        self.proposal.write_bytes(tampered)
        with self.assertRaisesRegex(ValueError, 'AUTHOR-VOICE.md does not match its reviewed diff'):
            apply(self.profile, self.proposal, sha256(tampered).hexdigest())
        self.assertFalse(self.profile.exists() or self.author.exists())

    def test_review_rejects_profile_path_as_output_even_through_an_alias(self):
        edits = self.input('edits.json', {'communication': [
            {'before': 'Form of address: not specified.', 'after': 'Use first names.'},
        ]})
        for label, relative in (('direct', 'SKILL.md'), ('relative', 'nested/../SKILL.md'), ('case', 'skill.md'),
                                ('author', 'AUTHOR-VOICE.md')):
            with self.subTest(spelling=label):
                parent = self.root / label
                (parent / 'nested').mkdir(parents=True)
                profile = parent / 'SKILL.md'
                output = parent / relative
                result = self.cli('voice_profile.py', 'review', '--profile', profile, '--edits', edits,
                                  '--output', output)
                self.assertEqual(result.returncode, 2, result.stderr)
                self.assertIn('proposal output must be separate', result.stderr)
                self.assertFalse(profile.exists() or output.exists())

    def test_review_rejects_a_raw_corpus_as_edits(self):
        samples = self.input('samples.json', [{'id': 'only', 'text': 'SOURCE ONLY MARKER'}])
        corpus, code = collect(selected=[], samples=samples, languages=['en'])
        self.assertEqual(code, 0)
        raw = self.input('corpus.json', corpus)
        result = self.cli('voice_profile.py', 'review', '--profile', self.profile, '--edits', raw,
                          '--output', self.proposal)
        self.assertEqual(result.returncode, 2)
        self.assertNotIn('SOURCE ONLY MARKER', result.stdout + result.stderr)
        self.assertFalse(self.profile.exists() or self.proposal.exists())

    def test_documented_entry_points_and_neutral_template(self):
        readme = (ROOT.parents[1] / 'README.md').read_text()
        self.assertIn('(profiles/my-voice/README.md)', readme)
        self.assertIn('Python 3.10 or newer', readme)
        docs = (SKILL / 'references' / 'calibration.md').read_text()
        commands = (
            (('collect.py',), ('--samples', '--local', '--report', '--language', '--all-available')),
            (('voice_profile.py', 'review'), ('--profile', '--edits', '--output', '--legacy-heading')),
            (('voice_profile.py', 'apply'), ('--profile', '--proposal', '--approved')),
        )
        for command, flags in commands:
            help_text = self.cli(*command, '--help')
            self.assertEqual(help_text.returncode, 0, help_text.stderr)
            for flag in flags:
                with self.subTest(command=command, flag=flag):
                    self.assertIn(flag, help_text.stdout)
                    self.assertIn(flag, docs)
        template = TEMPLATE.read_text()
        self.assertTrue(template.isascii())
        for field in ('Form of address', 'Reply tone', 'Level of detail', 'Reply structure',
                      'Question grouping', 'Question phrasing', 'Options', 'Language and evidence'):
            self.assertIn(field, template)
