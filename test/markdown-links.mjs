import {readFileSync} from 'node:fs';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {EXTERNAL, hasAnchor, slugOf, uniqueSlugs} from 'backslop/lib/links.js';
import {fromMarkdown} from 'mdast-util-from-markdown';
import {gfmFootnoteFromMarkdown} from 'mdast-util-gfm-footnote';
import {gfmFootnote} from 'micromark-extension-gfm-footnote';
import {parseFragment} from 'parse5';

const markdownOptions = {
  extensions:[gfmFootnote()],
  mdastExtensions:[gfmFootnoteFromMarkdown()],
};

function* walkMarkdown(node) {
  yield node;
  for (const child of node.children ?? []) yield* walkMarkdown(child);
}

function markdownNodes(file) {
  return walkMarkdown(fromMarkdown(readFileSync(file,'utf8'),markdownOptions));
}

export function relativeLinks(file) {
  const hrefs = [];
  for (const {type,url} of markdownNodes(file)) {
    if (['link','image','definition'].includes(type) && url && (!EXTERNAL.test(url) || url.startsWith('#'))) {
      hrefs.push(url);
    }
  }
  return hrefs;
}

function headingSlug(heading) {
  const text = [...walkMarkdown(heading)].map(node => {
    if (node.type === 'text' || node.type === 'inlineCode') return node.value;
    if (node.type === 'break') return ' ';
    return node.alt ?? '';
  }).join('');
  return slugOf(text.replace(/\r?\n/g,' '));
}

function anchorsIn(file) {
  const nodes = [...markdownNodes(file)];
  const headings = nodes.filter(node => node.type === 'heading').map(headingSlug);
  const anchors = new Set(uniqueSlugs(headings));
  for (const {type,value} of nodes) {
    if (type !== 'html') continue;
    const fragment = parseFragment(value);
    const elements = [...fragment.childNodes];
    for (const element of elements) {
      for (const {name,value} of element.attrs ?? []) {
        if (value && (name === 'id' || (element.tagName === 'a' && name === 'name'))) anchors.add(value);
      }
      if (element.childNodes) elements.push(...element.childNodes);
    }
  }
  return anchors;
}

export function brokenLinks(file, shipped) {
  const base = pathToFileURL(file);
  return relativeLinks(file).filter(href => {
    let url, destination;
    try {
      url = new URL(href,base);
      destination = fileURLToPath(url);
    } catch {
      return true;
    }
    if (!shipped.has(destination)) return true;
    const fragment = url.hash.slice(1);
    if (!fragment || !/\.md$/i.test(destination)) return false;
    return !hasAnchor(anchorsIn(destination),fragment);
  });
}
