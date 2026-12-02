"""Find profile instructions and source ranges with the bundled Markdown parser."""

from bisect import bisect_right
from html.parser import HTMLParser
import json
import os
from pathlib import Path
import re
import subprocess
import sys


VENDOR = Path(__file__).resolve().with_name('vendor')
WHEELS = [VENDOR / name for name in ('markdown_it_py-4.0.0-py3-none-any.whl', 'mdurl-0.1.2-py3-none-any.whl')]
if not all(wheel.is_file() for wheel in WHEELS):
    raise ImportError('Missing Markdown parser wheels; use the complete my-voice-calibrate skill directory')
sys.path[:0] = [str(wheel) for wheel in WHEELS]
from markdown_it import MarkdownIt
from markdown_it.rules_block import heading, html_block
from markdown_it.rules_inline import backtick, html_inline
from markdown_it.token import Token


AUTHOR_NAME = 'AUTHOR-VOICE.md'
AUTHOR_RULE = f"For drafts or revisions in the user's voice only, load `{AUTHOR_NAME}` beside this file. Do not load it for ordinary replies."
CHAINED_COMMENT = re.compile(r'-->[ \t]*<!--')
LINE_ENDING = re.compile(r'[^\r\n]*(?:\r\n?|\n)|[^\r\n]+$')
METADATA_SCRIPT = Path(__file__).resolve().with_name('profile-metadata.mjs')
INERT_TAGS = frozenset(('code', 'pre', 'script', 'style', 'template'))
VOID_TAGS = frozenset(('area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input',
                       'link', 'meta', 'param', 'source', 'track', 'wbr'))
PARAGRAPH_FOLLOWERS = frozenset(
    'address article aside blockquote details dialog div dl fieldset figcaption figure footer form '
    'h1 h2 h3 h4 h5 h6 header hgroup hr main menu nav ol p pre search section table ul'.split()
)
# Incoming elements, optional ancestors they close, and enclosing scope boundaries.
OPTIONAL_ENDS = (
    (('li',), ('li',), ('ol', 'ul', 'menu')),
    (('dt', 'dd'), ('dt', 'dd'), ('dl',)),
    (('rt', 'rp'), ('rt', 'rp'), ('ruby',)),
    (('option', 'optgroup', 'hr'), ('option',), ('select', 'datalist', 'optgroup')),
    (('optgroup', 'hr'), ('optgroup',), ('select', 'datalist')),
    (('colgroup', 'thead', 'tbody', 'tfoot', 'tr'), ('caption', 'colgroup'), ('table',)),
    (('tbody', 'tfoot'), ('thead', 'tbody'), ('table',)),
    (('tr',), ('tr',), ('table', 'thead', 'tbody', 'tfoot')),
    (('td', 'th'), ('td', 'th'), ('table', 'tr')),
)


def source_lines(text):
    return LINE_ENDING.findall(text)


def is_profile_metadata(source):
    # Give both parsers the same line endings. Migration ranges use the original lines.
    source = source.replace('\r\n', '\n').replace('\r', '\n')
    executable = os.environ.get('AGENT_HANDS_NODE', 'node')
    if 'AGENT_HANDS_NODE' in os.environ and not Path(executable).is_absolute():
        raise ValueError('AGENT_HANDS_NODE must be the absolute path to Node.js 26 or newer')
    env = {key: value for key, value in os.environ.items() if key not in ('NODE_OPTIONS', 'NODE_PATH')}
    command = [executable, '--permission', '--allow-fs-read=*', str(METADATA_SCRIPT)]
    try:
        result = subprocess.run(command, input=source.encode('utf-8'), capture_output=True, env=env)
    except OSError:
        raise ValueError('Cannot start Node.js 26 or newer for profile metadata; check PATH or AGENT_HANDS_NODE') from None
    if result.returncode:
        errors = {
            2: 'The profile editor needs Node.js 26 or newer; check PATH or AGENT_HANDS_NODE',
            3: 'Cannot find installed agent-hands; run from its npm project or set AGENT_HANDS_ROOT',
            4: 'Cannot load the installed agent-hands yaml dependency; check the npm installation',
        }
        raise ValueError(errors.get(result.returncode, 'Could not parse profile metadata; check Node.js 26+ and agent-hands'))
    try:
        comments = json.loads(result.stdout)
    except (UnicodeError, json.JSONDecodeError):
        raise ValueError('Invalid response from the YAML helper; check Node.js 26+ and agent-hands') from None
    if comments is None:
        return False
    if not isinstance(comments, list) or not all(type(offset) is int for offset in comments):
        raise ValueError('Invalid response from the YAML helper; check Node.js 26+ and agent-hands')
    if not comments:
        return True
    # Node reports UTF-16 offsets. Match the exact opening marker, including inside list items.
    offsets = set(comments)
    return not any(len(source[:token.meta['source_start']].encode('utf-16-le')) // 2 in offsets
                   for token in COMMONMARK.parse(source) if 'source_start' in token.meta)


def ignore_front_matter(state):
    if not state.src.removeprefix('\ufeff').startswith(('---\n', '---\r')):
        return
    lines = source_lines(state.src)
    for index, line in enumerate(lines[1:], 1):
        if line.rstrip('\r\n') == '---':
            if is_profile_metadata(''.join(lines[1:index])):
                # Keep source positions and line endings for byte-exact migration.
                end = sum(map(len, lines[:index + 1]))
                state.src = re.sub(r'[^\r\n]', ' ', state.src[:end]) + state.src[end:]
            return


def unused_marker(text, prefix):
    while prefix in text:
        prefix += '-'
    return prefix


def record_position(rule):
    def positioned_rule(state, silent):
        start, count = state.pos, len(state.tokens)
        if not rule(state, silent):
            return False
        if not silent and len(state.tokens) > count:
            state.tokens[-1].meta['source_range'] = (start, state.pos)
        return True
    return positioned_rule


def heading_with_source_offset(state, start_line, end_line, silent):
    first = len(state.tokens)
    if not heading(state, start_line, end_line, silent):
        return False
    if not silent:
        state.tokens[first].meta['source_start'] = state.bMarks[start_line] + state.tShift[start_line]
    return True


def continues_code_span(state, line, end_line):
    start = state.bMarks[line] + state.tShift[line]
    opener_line = state.src[start:state.eMarks[line]].rstrip(' \t')
    if state.parentType != 'paragraph' or state.level or opener_line != '<!--':
        return False
    paragraph_start = state.bMarks[state.line]
    prefix = state.src[paragraph_start:start]
    if '`' not in prefix:
        return False
    stop = line + 1
    while stop < end_line and not state.isEmpty(stop):
        stop += 1
    # Replay accepted openers in the same paragraph without changing source offsets.
    accepted = vars(state).setdefault('profile_code_openers', {}).setdefault(paragraph_start, set())
    neutral_prefix = list(prefix)
    for offset in accepted:
        if offset < start:
            neutral_prefix[offset - paragraph_start] = 'x'
    # Let the standard block parser decide whether the code span stays in the paragraph.
    probe = ''.join(neutral_prefix) + 'x' + state.src[start + 1:state.bMarks[stop]]
    tokens = COMMONMARK.parse(probe)
    if not tokens or tokens[0].type != 'paragraph_open':
        return False
    inline = tokens[1]
    opener = len(prefix.lstrip())
    for token in inline.children:
        if token.type == 'code_inline':
            first, last = token.meta['source_range']
            if first < opener < last:
                # The legacy example ends with its delimiter on its own line.
                line_start = inline.content.rfind('\n', 0, last) + 1
                closing_line = inline.content[line_start:].partition('\n')[0].strip(' \t')
                if closing_line == token.markup:
                    accepted.add(start)
                    return True
    return False


def html_block_with_chained_comments(state, start_line, end_line, silent):
    if not html_block(state, start_line, end_line, silent):
        return False
    if silent:
        # A comment opener can be literal inside a multiline code span in an existing profile.
        return not continues_code_span(state, start_line, end_line)
    block = state.tokens[-1]
    if block.level != 0:
        return True

    if block.content.lstrip(' \t').startswith('<!--'):
        start = state.bMarks[start_line] + state.tShift[start_line] + 4
    elif '<!--' in block.content:
        # A blank line can end a Markdown HTML block while its HTML comment is still open.
        suffix = unused_marker(block.content, 'agenthands-comment-marker-')
        comments = []
        parser = HTMLParser(convert_charrefs=False)
        parser.handle_comment = comments.append
        parser.feed(block.content + suffix + '-->')
        if not comments or not comments[-1].endswith(suffix):
            return True
        start = state.bMarks[state.line]
    else:
        return True

    limit = state.bMarks[end_line]
    close = state.src.find('-->', start, limit)
    # Keep a comment opened on the preceding comment's closing line hidden.
    while close >= 0 and (opener := CHAINED_COMMENT.match(state.src, close, limit)):
        close = state.src.find('-->', opener.end(), limit)
    last_line = end_line if close < 0 else bisect_right(state.eMarks, close, lo=state.line - 1, hi=end_line) + 1
    if last_line > state.line:
        state.line = last_line
        block.map[1] = last_line
        block.content = state.getLines(start_line, last_line, state.blkIndent, True)
    return True


def author_instruction(state, silent):
    # Record the exact source line only when the inline tokenizer reaches it.
    start = state.pos
    if silent or (start and state.src[start - 1] != '\n'):
        return False
    end = start + len(AUTHOR_RULE)
    if end > state.posMax or not state.src.startswith(AUTHOR_RULE, start):
        return False
    if state.src[end:state.posMax].partition('\n')[0].strip(' \t'):
        return False
    token = state.push('author_instruction', '', 0)
    token.content = AUTHOR_RULE
    token.meta['line'] = state.src.count('\n', 0, start)
    state.pos = end
    return True


MARKDOWN = MarkdownIt('commonmark', {'store_labels': True})
# Link destinations are data. The visibility check only parses markup in memory.
MARKDOWN.validateLink = lambda url: True
MARKDOWN.core.ruler.before('normalize', 'profile_front_matter', ignore_front_matter)
MARKDOWN.block.ruler.at('html_block', html_block_with_chained_comments,
                       {'alt': ['paragraph', 'reference', 'blockquote']})
MARKDOWN.inline.ruler.before('text', 'author_instruction', author_instruction)
MARKDOWN.inline.ruler.at('html_inline', record_position(html_inline))
MARKDOWN.renderer.rules['author_instruction'] = MARKDOWN.renderer.text
COMMONMARK = MarkdownIt('commonmark')
COMMONMARK.block.ruler.at('heading', heading_with_source_offset,
                         {'alt': ['paragraph', 'reference', 'blockquote']})
COMMONMARK.inline.ruler.at('backticks', record_position(backtick))


def heading_title(token):
    title = token.content
    comments = [child.meta['source_range'] for child in token.children
                if child.type == 'html_inline' and child.content.startswith('<!--')]
    for start, end in reversed(comments):
        title = title[:start] + ' ' * (end - start) + title[end:]
    if comments:
        title = re.sub(r'[ \t]+#+[ \t]*$', '', title)
    return title.strip(' \t')


class VisibleMarkers(HTMLParser):
    def __init__(self, prefix):
        super().__init__(convert_charrefs=False)
        self.marker = re.compile(re.escape(prefix) + r'([0-9]+)-end')
        self.found = set()
        self.ancestors = []

    def handle_starttag(self, tag, attrs):
        if tag in PARAGRAPH_FOLLOWERS:
            self.close_ancestor(('p',), ('button', 'table', 'td', 'th', 'template'))
        for incoming, closes, scope in OPTIONAL_ENDS:
            if tag in incoming:
                self.close_ancestor(closes, scope + ('template',))
        if tag in VOID_TAGS:
            return
        inherited = bool(self.ancestors and self.ancestors[-1][1])
        hidden = inherited or tag in INERT_TAGS or any(name == 'hidden' for name, _ in attrs)
        self.ancestors.append((tag, hidden))

    def handle_endtag(self, tag):
        self.close_ancestor((tag,))

    def close_ancestor(self, tags, scope=()):
        for index in range(len(self.ancestors) - 1, -1, -1):
            tag = self.ancestors[index][0]
            if tag in scope:
                return
            if tag in tags:
                del self.ancestors[index:]
                return

    def handle_data(self, data):
        if not self.ancestors or not self.ancestors[-1][1]:
            self.found.update(int(index) for index in self.marker.findall(data))


def visible_markers(tokens, probes):
    if not probes:
        return set()
    # The marker must be absent even from text decoded by the Markdown renderer.
    original = MARKDOWN.renderer.render(tokens, MARKDOWN.options, {})
    prefix = unused_marker(original, 'agenthands-profile-marker-')
    for index, probe in enumerate(probes):
        probe.content = f'{prefix}{index}-end'
    parser = VisibleMarkers(prefix)
    parser.feed(MARKDOWN.renderer.render(tokens, MARKDOWN.options, {}))
    return parser.found


def visible_block_indexes(tokens, kind, level):
    indexes, marked, probes = [], [], []
    for index, token in enumerate(tokens):
        marked.append(token)
        if token.type == kind and token.level == level:
            indexes.append(index)
            probe = Token('text', '', 0)
            marked.append(probe)
            probes.append(probe)
    visible = visible_markers(marked, probes)
    return [index for ordinal, index in enumerate(indexes) if ordinal in visible]


def has_author_instruction(text):
    candidates = {number for number, line in enumerate(source_lines(text))
                  if line.rstrip('\r\n \t') == AUTHOR_RULE}
    if not candidates:
        return False
    tokens = MARKDOWN.parse(text)
    instructions = [child for token in tokens if token.type == 'inline'
                    for child in token.children if child.type == 'author_instruction'
                    and token.map[0] + child.meta['line'] in candidates]
    return bool(visible_markers(tokens, instructions))
