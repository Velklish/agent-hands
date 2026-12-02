import contextlib
import io
import json
import os
import re
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'skills/my-voice-calibrate/scripts'))
from collect import collect, main, write_output


class CollectTests(unittest.TestCase):
    def args(self, output):
        return ['--local', 'claude', '--all-available', '--language', 'en', '--output', str(output)]

    def test_corpus_file_is_private_and_never_overwrites(self):
        with tempfile.TemporaryDirectory() as temporary:
            path = Path(temporary) / 'sessions.json'
            write_output(path, {'text': 'author text'})
            if os.name == 'posix':
                self.assertEqual(path.stat().st_mode & 0o777, 0o600)
            with self.assertRaises(FileExistsError):
                write_output(path, {'text': 'replacement'})
            self.assertEqual(json.loads(path.read_text()), {'text': 'author text'})

    def test_non_ready_sessions_preserve_payload_and_return_nonzero(self):
        for status in ('partial', 'absent', 'unavailable', 'unsupported'):
            with self.subTest(status=status):
                report = {'source': 'cursor', 'status': status, 'reason': 'example_gap',
                          'messages': [{'text': 'own'}] if status == 'partial' else []}
                with patch('collect.collect_sources', return_value=[report]):
                    corpus, code = collect(selected=['cursor'], languages=['en'])
                saved, = corpus['sources']
                self.assertEqual(code, 3)
                self.assertEqual(saved['status'], status)
                self.assertEqual(saved['reason'], 'example_gap')
                self.assertEqual(saved['messages'], [{'text': 'own', 'language': None, 'genre': None,
                                                     'purpose': 'agent-interaction'}] if status == 'partial' else [])
                self.assertEqual(corpus['period'], {'since': None, 'until': None})

    def test_standalone_collect_help_options_are_documented(self):
        stdout = io.StringIO()
        with contextlib.redirect_stdout(stdout), self.assertRaises(SystemExit) as exit_:
            main(['--help'])
        self.assertEqual(exit_.exception.code, 0)
        reference = Path(__file__).resolve().parents[1] / 'skills/my-voice-calibrate/references/calibration.md'
        collect_docs = reference.read_text(encoding='utf-8').split('## Collect evidence', 1)[1].split('\n## ', 1)[0]
        options = set(re.findall(r'--[a-z][a-z-]*', stdout.getvalue()))
        self.assertIn('--output', options)
        self.assertEqual(options - set(re.findall(r'--[a-z][a-z-]*', collect_docs)), set())

    def test_cli_reports_counts_without_printing_private_text(self):
        with tempfile.TemporaryDirectory() as temporary:
            output = Path(temporary) / 'sessions.json'
            report = {'source': 'claude', 'status': 'ready', 'messages': [{'text': 'PRIVATE TEXT'}]}
            stdout = io.StringIO()
            with patch('collect.collect_sources', return_value=[report]), contextlib.redirect_stdout(stdout):
                self.assertEqual(main(self.args(output)), 0)
            self.assertNotIn('PRIVATE TEXT', stdout.getvalue())
            self.assertEqual(json.loads(stdout.getvalue())['sources'][0]['messages'], 1)
            self.assertEqual(json.loads(output.read_text())['sources'][0]['messages'][0]['text'], 'PRIVATE TEXT')

    def test_cli_filters_samples_at_fractional_utc_boundaries(self):
        for sample_separator, bound_separator in (('.', '.'), (',', '.'), ('.', ',')):
            with self.subTest(samples=sample_separator, bounds=bound_separator), tempfile.TemporaryDirectory() as temporary:
                samples = Path(temporary) / 'samples.json'
                output = Path(temporary) / 'corpus.json'
                samples.write_text(json.dumps([
                    {'id': 'before', 'text': 'Before start', 'timestamp': f'2026-01-01T00:00:00{sample_separator}119999Z'},
                    {'id': 'start', 'text': 'At start', 'timestamp': f'2026-01-01T03:00:00{sample_separator}1200+03:00'},
                    {'id': 'inside', 'text': 'Inside period', 'timestamp': f'2026-01-01T00:00:00{sample_separator}1201299Z'},
                    {'id': 'end', 'text': 'At end', 'timestamp': f'2025-12-31T21:00:00{sample_separator}120130-03:00'},
                ]), encoding='utf-8')
                with contextlib.redirect_stdout(io.StringIO()):
                    self.assertEqual(main(['--samples', str(samples), '--language', 'en', '--output', str(output),
                                           '--since', f'2026-01-01T00:00:00{bound_separator}12Z',
                                           '--until', f'2026-01-01T00:00:00{bound_separator}12013Z']), 0)
                corpus = json.loads(output.read_text(encoding='utf-8'))
                self.assertEqual({'since': '2026-01-01T00:00:00.120000Z', 'until': '2026-01-01T00:00:00.120130Z'},
                                 corpus['period'])
                source, = corpus['sources']
                self.assertEqual([('start', '2026-01-01T00:00:00.120000Z'), ('inside', '2026-01-01T00:00:00.120129Z')],
                                 [(message['id'], message['timestamp']) for message in source['messages']])
                self.assertEqual(2, source['stats']['outside_period'])

    def test_cli_rejects_existing_output_before_collecting(self):
        with tempfile.TemporaryDirectory() as temporary:
            output = Path(temporary) / 'sessions.json'
            output.write_text('existing')
            with patch('collect.collect_sources') as collector, contextlib.redirect_stderr(io.StringIO()):
                with self.assertRaises(SystemExit) as error:
                    main(self.args(output))
            self.assertEqual(error.exception.code, 2)
            collector.assert_not_called()
            self.assertEqual(output.read_text(), 'existing')

    def test_cli_worker_limit_and_progress_use_stderr_without_breaking_json(self):
        with tempfile.TemporaryDirectory() as temporary:
            output = Path(temporary) / 'sessions.json'
            stdout, stderr = io.StringIO(), io.StringIO()

            def sessions(selected, *, since, until, workers, progress, excluded_codex_originators):
                self.assertEqual(['claude'], selected)
                self.assertEqual(2, workers)
                progress('claude started')
                progress('claude finished status=ready messages=1')
                return [{'source': 'claude', 'status': 'ready', 'messages': [{'text': 'PRIVATE TEXT'}]}]

            with patch('collect.collect_sources', side_effect=sessions):
                with contextlib.redirect_stdout(stdout), contextlib.redirect_stderr(stderr):
                    self.assertEqual(main(self.args(output) + ['--workers', '2']), 0)
            self.assertEqual(1, json.loads(stdout.getvalue())['sources'][0]['messages'])
            self.assertEqual('claude started\nclaude finished status=ready messages=1\n', stderr.getvalue())
            self.assertNotIn('PRIVATE TEXT', stdout.getvalue() + stderr.getvalue())

    def test_cli_normalizes_explicit_codex_originators(self):
        with tempfile.TemporaryDirectory() as temporary:
            output = Path(temporary) / 'sessions.json'
            report = {'source': 'codex', 'status': 'absent', 'messages': []}
            with patch('collect.collect_sources', return_value=[report]) as reader, contextlib.redirect_stdout(io.StringIO()):
                result = main(['--local', 'codex', '--all-available', '--language', 'en', '--output', str(output),
                               '--exclude-codex-originator', ' ExampleDriver '])
            self.assertEqual(result, 3)
            self.assertEqual(reader.call_args.kwargs['excluded_codex_originators'], ('exampledriver',))
