#!/usr/bin/env python3
"""Review exact profile edits and apply only an approved, current revision."""

import argparse
from contextlib import ExitStack, contextmanager
from difflib import unified_diff
from hashlib import sha256
import json
import os
from pathlib import Path
import re
import stat
from tempfile import NamedTemporaryFile
from unicodedata import normalize

from collect import write_output


TEMPLATE = Path(__file__).resolve().parent.parent / 'assets' / 'my-voice-template.md'
AUTHOR_TEMPLATE = TEMPLATE.with_name('author-voice-template.md')
AUTHOR_NAME = 'AUTHOR-VOICE.md'
AUTHOR_LINK = f'`{AUTHOR_NAME}`'
AUTHOR_RULE = f"For drafts or revisions in the user's voice only, load {AUTHOR_LINK} beside this file. Do not load it for ordinary replies."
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


def visible_markdown(text):
    # Mask fenced code and comments without shifting offsets into the source.
    visible, fence, comment = [], None, False
    for line in text.splitlines(keepends=True):
        marker = re.match(r'^ {0,3}(`{3,}|~{3,})(.*)$', line.rstrip('\r\n'))
        hidden = marker is not None or fence is not None
        if comment or (fence is None and re.match(r'^ {0,3}<!--', line)):
            hidden = True
            comment = '-->' not in line
        elif marker:
            marks, rest = marker.groups()
            if fence is None:
                fence = marks
            elif marks.startswith(fence) and not rest.strip():
                fence = None
        visible.append(re.sub(r'[^\r\n]', ' ', line) if hidden else line)
    return ''.join(visible)


def split_legacy(text, title):
    headings, offset = [], 0
    for line in visible_markdown(text).splitlines(keepends=True):
        heading = re.match(r'^ {0,3}(#{1,6})[ \t]+(.+?)\s*#*\s*$', line.rstrip('\r\n'))
        if heading:
            headings.append((offset, len(heading[1]), heading[2]))
        offset += len(line)
    matches = [i for i, (_, _, name) in enumerate(headings) if name == title]
    if len(matches) != 1:
        raise ValueError('Cannot identify one legacy author section; select its exact title with --legacy-heading')
    index, = matches
    start, depth, _ = headings[index]
    end = next((offset for offset, level, _ in headings[index + 1:] if level <= depth), len(text))
    newline = '\r\n' if '\r\n' in text else '\n'
    author_intro = AUTHOR_TEMPLATE.read_text(encoding='utf-8').split('## ', 1)[0].replace('\n', newline)
    suffix = text[end:]
    evidence = next((i for i, (_, _, name) in enumerate(headings) if name == 'Language and evidence'
                     and headings[i][0] >= end), None)
    author = author_intro + text[start:end]
    if evidence is not None:
        evidence_start, level, _ = headings[evidence]
        evidence_end = next((offset for offset, depth, _ in headings[evidence + 1:] if depth <= level), len(text))
        shared = text[evidence_start:evidence_end]
        visible = visible_markdown(shared)
        moved = []
        genre = re.search(r'^- Genre-specific evidence and limits:[^\r\n]*'
                          r'(?:\r?\n[ \t]+[^ \t\r\n][^\r\n]*)*(?:\r?\n|$)', visible, re.M)
        if genre:
            moved.append((genre.start(), genre.end(), ''))
        default_warning = '- Do not extrapolate a style to a language or genre that lacks evidence. Follow the current request and ordinary audience conventions there.'
        warning = re.search(r'^' + re.escape(default_warning) + r'(\r?\n|$)', visible, re.M)
        if warning:
            moved.append((warning.start(), warning.end(),
                          '- Do not extrapolate preferences to a language that lacks evidence.' + warning[1]))
        if moved:
            moved.sort()
            author += newline + '## Language and evidence' + newline * 2
            author += ''.join(shared[start:stop] for start, stop, _ in moved)
            for field_start, field_end, replacement in reversed(moved):
                shared = shared[:field_start] + replacement + shared[field_end:]
        suffix = text[end:evidence_start] + shared + text[evidence_end:]
    default = text[:start] + AUTHOR_RULE + newline * 2 + suffix
    # Both files retain the same directory. Copy only reference definitions used across the split.
    title_break = r'\r?\n(?![ \t]*(?:\r?\n|$))'
    title = (rf'(?:"(?:\\[^\r\n]|[^"\\\r\n]|{title_break})*"'
             rf"|'(?:\\[^\r\n]|[^'\\\r\n]|{title_break})*'"
             rf'|\((?:\\[^\r\n]|[^()\\\r\n]|{title_break})*\))')
    next_line = (r'\r?\n(?! {0,3}(?:\[[^\]\r\n]+\]:|(?:#{1,6}|[-+*>]|\d{1,9}[.)])(?=[ \t\r\n]|$)'
                 r'|(?:-{3,}|_{3,}|\*{3,})[ \t]*(?:\r?\n|$)))[ \t]*')
    definition = re.compile(r'^ {0,3}\[([^\]\r\n]+)\]:[ \t]*' + rf'(?:{next_line})?'
                            r'(?:<(?:\\[^\r\n]|[^<>\\\r\n])*>|(?P<bare>(?:\\[<>]|[^\x00-\x20\x7f<>])+))'
                            rf'(?:[ \t]+{title}|[ \t]*\r?\n[ \t]*{title})?[ \t]*(?:\r?\n|$)', re.M)

    block_boundary = re.compile(r'^ {0,3}(?:#{1,6}(?:[ \t].*)?|=+|-+|(?:\*[ \t]*){3,}'
                                r'|(?:_[ \t]*){3,}|(?:-[ \t]*){3,})[ \t]*$')

    def definitions(visible):
        offset, consumed, can_start = 0, 0, True
        for line in visible.splitlines(keepends=True):
            if offset >= consumed:
                match = definition.match(visible, offset) if can_start else None
                can_start = not line.strip() or bool(block_boundary.match(line.rstrip('\r\n')))
                if match:
                    depth = 0
                    for token in re.findall(r'\\[\\()]|[()]', match['bare'] or ''):
                        depth += int(token == '(') - int(token == ')')
                        if depth < 0:
                            break
                    if depth == 0:
                        yield match
                        consumed, can_start = match.end(), True
            offset += len(line)

    def label(value):
        return ' '.join(value.casefold().split())
    def with_references(body, other):
        visible = visible_markdown(body)
        own = {label(match[1]) for match in definitions(visible)}
        uses = {label(value) for value in re.findall(r'\[([^\]\r\n]+)\](?![(:])', visible)}
        needed = []
        for match in definitions(visible_markdown(other)):
            name = label(match[1])
            if name in uses - own:
                needed.append(other[match.start():match.end()])
                own.add(name)
        return body + (newline * 2 + ''.join(needed) if needed else '')
    return with_references(default, author), with_references(author, default)


def draft_bases(existing, legacy_heading):
    default, author = existing
    if default is None and author is None and legacy_heading is None:
        return [template.read_bytes().decode('utf-8') for template in (TEMPLATE, AUTHOR_TEMPLATE)]
    if default is not None and author is not None and legacy_heading is None:
        current = default.decode('utf-8')
        if AUTHOR_LINK not in current:
            raise ValueError('Both profile files exist without a default pointer; verify them before preparing a new proposal')
        return current, author.decode('utf-8')
    if default is not None and author is None:
        current = default.decode('utf-8')
        if AUTHOR_LINK not in current:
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
    if AUTHOR_LINK not in results[0]:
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
        if AUTHOR_LINK.encode() not in after[0] or any(not value.strip() for value in after):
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
