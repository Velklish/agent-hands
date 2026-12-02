#!/usr/bin/env python3
"""Review exact profile edits and apply only an approved, current revision."""

import argparse
from contextlib import ExitStack, contextmanager
from difflib import unified_diff
from hashlib import sha256
from itertools import accumulate
import json
import os
from pathlib import Path
import stat
import sys
from tempfile import NamedTemporaryFile
from unicodedata import normalize

# Python's isolated mode leaves the script directory off sys.path.
if sys.flags.isolated:
    sys.path.insert(0, str(Path(__file__).resolve().parent))
from collect import write_output
from profile_markdown import (AUTHOR_NAME, AUTHOR_RULE, MARKDOWN, has_author_instruction,
                              heading_title, source_lines, visible_block_indexes)


TEMPLATE = Path(__file__).resolve().parent.parent / 'assets' / 'my-voice-template.md'
AUTHOR_TEMPLATE = TEMPLATE.with_name('author-voice-template.md')
LEGACY_HEADING = "Writing in the user's voice (only on request)"
SECTIONS = ('communication', 'author')


def digest(data):
    return sha256(data).hexdigest()


def read_profile(path):
    try:
        metadata = path.lstat()
    except FileNotFoundError:
        return None
    if not stat.S_ISREG(metadata.st_mode):
        raise ValueError('The profile must be a regular file, not a directory or link')
    return path.read_bytes()


def edit_profile(text, edits):
    if not isinstance(edits, list) or not edits:
        raise ValueError('Provide a nonempty array of exact edits')
    for edit in edits:
        if (not isinstance(edit, dict) or set(edit) != {'before', 'after'}
                or not isinstance(edit['before'], str) or not edit['before']
                or not isinstance(edit['after'], str) or edit['before'] == edit['after']):
            raise ValueError('Each edit needs distinct before and after strings')
        if text.count(edit['before']) != 1:
            raise ValueError('An edit does not identify exactly one match; review the current profile')
        text = text.replace(edit['before'], edit['after'], 1)
    if not text.strip():
        raise ValueError('The edited profile cannot be empty')
    return text


def path_key(path):
    # A missing leaf has no inode to compare on case-insensitive filesystems.
    return normalize('NFC', str(path.resolve())).casefold()


def paths_for(path):
    author = path.with_name(AUTHOR_NAME)
    collision = path_key(path) == path_key(author)
    if not collision:
        try:
            collision = path.samefile(author)
        except FileNotFoundError:
            pass
    if collision:
        raise ValueError(f'The profile path must not collide with its {AUTHOR_NAME} companion')
    return path, author


def split_legacy(text, title):
    lines = source_lines(text)
    offsets = list(accumulate(map(len, lines), initial=0))
    tokens = MARKDOWN.parse(text)
    headings = [(offsets[tokens[i].map[0]], len(tokens[i].markup), heading_title(tokens[i + 1]))
                for i in visible_block_indexes(tokens, 'heading_open', 0) if tokens[i].markup.startswith('#')]
    matches = [i for i, (_, _, name) in enumerate(headings) if name == title]
    if len(matches) != 1:
        raise ValueError('Cannot identify one legacy author section; select its exact title with --legacy-heading')
    index, = matches
    start, depth, _ = headings[index]
    end = next((offset for offset, level, _ in headings[index + 1:] if level <= depth), len(text))
    newline = '\r\n' if '\r\n' in text else '\n'
    if '\n' not in text and '\r' in text:
        newline = '\r'
    author_intro = AUTHOR_TEMPLATE.read_text(encoding='utf-8').split('## ', 1)[0].replace('\n', newline)
    suffix = text[end:]
    evidence = next((i for i, (_, _, name) in enumerate(headings) if name == 'Language and evidence'
                     and headings[i][0] >= end), None)
    author = author_intro + text[start:end]
    if evidence is not None:
        evidence_start, level, _ = headings[evidence]
        evidence_end = next((offset for offset, depth, _ in headings[evidence + 1:] if depth <= level), len(text))
        shared = text[evidence_start:evidence_end]
        shared_lines = source_lines(shared)
        shared_offsets = list(accumulate(map(len, shared_lines), initial=0))
        shared_tokens = MARKDOWN.parse(shared)
        fields = (shared_tokens[i].map for i in visible_block_indexes(shared_tokens, 'list_item_open', 1))
        moved = []
        genre = '- Genre-specific evidence and limits:'
        warning = '- Do not extrapolate a style to a language or genre that lacks evidence. Follow the current request and ordinary audience conventions there.'
        genre_found = warning_found = False
        for first, last in fields:
            field_start = shared_offsets[first]
            if not genre_found and shared_lines[first].startswith(genre):
                while not shared_lines[last - 1].strip(' \t\r\n'):
                    last -= 1
                moved.append((field_start, shared_offsets[last], ''))
                genre_found = True
            if not warning_found and shared_lines[first].rstrip('\r\n') == warning:
                field_end = shared_offsets[first + 1]
                replacement = '- Do not extrapolate preferences to a language that lacks evidence.'
                moved.append((field_start, field_end, replacement + shared[field_start + len(warning):field_end]))
                warning_found = True
        if moved:
            moved.sort()
            author += newline + '## Language and evidence' + newline * 2
            author += ''.join(shared[start:stop] for start, stop, _ in moved)
            for field_start, field_end, replacement in reversed(moved):
                shared = shared[:field_start] + replacement + shared[field_end:]
        suffix = text[end:evidence_start] + shared + text[evidence_end:]
    default = text[:start] + AUTHOR_RULE + newline * 2 + suffix
    return copy_references(default, author, newline)


def copy_references(default, author, newline):
    # Both files retain the same directory. Copy only reference definitions used across the split.
    def references(text):
        env = {}
        MARKDOWN.parse(text, env)
        return env.get('references', {})

    def with_references(body, own, other, available):
        tokens = MARKDOWN.parse(body, {'references': available | own})
        uses = {child.meta['label'] for token in tokens if token.type == 'inline'
                for child in token.children if 'label' in child.meta}
        needed = uses - own.keys()
        other_lines = source_lines(other)
        copied = [''.join(other_lines[row['map'][0]:row['map'][1]])
                  for name, row in available.items() if name in needed]
        return body + (newline * 2 + ''.join(copied) if copied else '')

    default_refs, author_refs = references(default), references(author)
    return (with_references(default, default_refs, author, author_refs),
            with_references(author, author_refs, default, default_refs))


def draft_bases(existing, legacy_heading):
    default, author = existing
    if default is None and author is None and legacy_heading is None:
        return [template.read_bytes().decode('utf-8') for template in (TEMPLATE, AUTHOR_TEMPLATE)]
    if default is not None and author is not None and legacy_heading is None:
        current = default.decode('utf-8')
        if not has_author_instruction(current):
            raise ValueError('Both profile files exist without a default pointer; verify them before preparing a new proposal')
        return current, author.decode('utf-8')
    if default is not None and author is None:
        current = default.decode('utf-8')
        if not has_author_instruction(current):
            return split_legacy(current, legacy_heading or LEGACY_HEADING)
    raise ValueError('Incomplete or conflicting profile pair; verify both paths before preparing a proposal')


def profile_diff(target, before, result):
    old = '' if before is None else before.decode('utf-8')
    lines = unified_diff(old.splitlines(keepends=True), result.splitlines(keepends=True),
                         fromfile='/dev/null' if before is None else target.name, tofile=target.name)
    return ''.join(line if line.endswith('\n') else line + '\n\\ No newline at end of file\n' for line in lines)


def review(path, edits, output, legacy_heading=None):
    targets = paths_for(path)
    if any(path_key(target) == path_key(output) for target in targets):
        raise ValueError('The proposal output must be separate from the profile files')
    if not isinstance(edits, dict) or set(edits) - set(SECTIONS) or any(not isinstance(value, list) for value in edits.values()):
        raise ValueError('Provide exact edits in communication and/or author arrays')
    existing = [read_profile(target) for target in targets]
    bases = draft_bases(existing, legacy_heading)
    results = [edit_profile(base, edits[section]) if edits.get(section) else base
               for section, base in zip(SECTIONS, bases)]
    if not has_author_instruction(results[0]):
        raise ValueError('Keep the author-voice pointer in the default profile')
    files = []
    for target, before, result in zip(targets, existing, results):
        files.append({'path': str(target), 'base_sha256': None if before is None else digest(before),
                      'result': result, 'diff': profile_diff(target, before, result)})
    if all(before == result.encode() for before, result in zip(existing, results)):
        raise ValueError('The proposal has no net changes')
    write_output(output, {'schema_version': 2, 'files': files})
    return digest(output.read_bytes())


@contextmanager
def profile_lock(path):
    lock = path.with_name(f'.{path.name}.edit-lock')
    try:
        descriptor = os.open(lock, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600)
    except FileExistsError:
        raise ValueError('A profile edit is already in progress') from None
    try:
        os.close(descriptor)
        yield
    finally:
        lock.unlink()


@contextmanager
def staged(target, bytes_):
    with NamedTemporaryFile(dir=target.parent, delete=False) as output:
        temporary = Path(output.name)
        try:
            output.write(bytes_)
            output.close()
            yield temporary
        finally:
            output.close()
            temporary.unlink(missing_ok=True)


def apply(path, proposal_path, approved):
    payload = proposal_path.read_bytes()
    if digest(payload) != approved:
        raise ValueError('The proposal does not match the approved revision')
    proposal = json.loads(payload)
    targets = paths_for(path)
    if (not isinstance(proposal, dict) or proposal.get('schema_version') != 2
            or not isinstance(proposal.get('files'), list) or len(proposal['files']) != len(targets)
            or any(not isinstance(row, dict) or row.get('path') != str(target)
                   or 'base_sha256' not in row or not isinstance(row.get('result'), str)
                   for row, target in zip(proposal['files'], targets))):
        raise ValueError('The proposal is not for this profile')
    rows = proposal['files']
    with profile_lock(targets[1]), ExitStack() as stack:
        before = [read_profile(target) for target in targets]
        for target, base, row in zip(targets, before, rows):
            if row['base_sha256'] != (None if base is None else digest(base)):
                raise ValueError(f'{target.name} changed since review; prepare a new proposal')
            if row.get('diff') != profile_diff(target, base, row['result']):
                raise ValueError(f'{target.name} does not match its reviewed diff')
        after = [row['result'].encode() for row in rows]
        if not has_author_instruction(rows[0]['result']) or any(not value.strip() for value in after):
            raise ValueError('The proposal does not contain a complete profile pair')
        pending = [stack.enter_context(staged(target, result)) if base != result else None
                   for target, base, result in zip(targets, before, after)]
        backup = (stack.enter_context(staged(targets[1], before[1]))
                  if pending[1] is not None and before[1] is not None else None)

        def check_current(index, expected):
            if read_profile(targets[index]) != expected:
                raise ValueError(f'{targets[index].name} was edited during apply; prepare a new proposal')

        published_author = False
        try:
            # Publish the companion first; never write a pointer to a missing file.
            for index in (1, 0):
                check_current(0, before[0])
                check_current(1, after[1] if published_author else before[1])
                if pending[index] is not None:
                    if before[index] is None:
                        os.link(pending[index], targets[index])
                    else:
                        os.replace(pending[index], targets[index])
                    published_author = index == 1
        except (OSError, ValueError):
            if published_author and read_profile(targets[1]) == after[1]:
                if backup is None:
                    targets[1].unlink()
                else:
                    os.replace(backup, targets[1])
            raise


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__)
    subcommands = parser.add_subparsers(dest='command', required=True)
    draft = subcommands.add_parser('review', help='Prepare a private revision for review without changing the profile')
    draft.add_argument('--edits', type=Path, required=True, help='JSON object of communication and author edit arrays')
    draft.add_argument('--legacy-heading', help='Exact title of a renamed legacy author section')
    draft.add_argument('--output', type=Path, required=True, help='New private proposal file')
    save = subcommands.add_parser('apply', help='Write a reviewed profile after explicit approval')
    save.add_argument('--proposal', type=Path, required=True, help='Private proposal created by review')
    save.add_argument('--approved', required=True, help='SHA-256 of the exact proposal the user approved')
    for subcommand in (draft, save):
        subcommand.add_argument('--profile', type=Path, required=True, help='Explicit local default profile next to AUTHOR-VOICE.md')
    args = parser.parse_args(argv)
    path = args.profile.parent.resolve() / args.profile.name
    try:
        if args.command == 'review':
            revision = review(path, json.loads(args.edits.read_bytes()), args.output, args.legacy_heading)
            print(json.dumps({'proposal_revision': revision}))
        else:
            apply(path, args.proposal, args.approved)
            print(json.dumps({'status': 'applied'}))
    except (OSError, UnicodeError, json.JSONDecodeError, RecursionError):
        parser.error('could not read or write the profile inputs')
    except ValueError as error:
        parser.error(str(error))


if __name__ == '__main__':
    main()
