import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

function packageRequire() {
  const root = process.env.AGENT_HANDS_ROOT;
  if (root !== undefined) {
    if (!path.isAbsolute(root)) return;
    const manifest = path.join(root, 'package.json');
    try {
      if (JSON.parse(readFileSync(manifest, 'utf8')).name === 'agent-hands')
        return createRequire(manifest);
    } catch {
      return;
    }
    return;
  }
  for (const anchor of [import.meta.url, path.resolve('package.json')]) {
    try {
      return createRequire(createRequire(anchor).resolve('agent-hands'));
    } catch {
      // Try the installation visible from the caller's working directory.
    }
  }
}

function metadataCommentOffsets(source, yaml) {
  const doc = yaml.parseDocument(source, { strict: true, uniqueKeys: true, prettyErrors: false });
  if (doc.errors.length || doc.warnings.length || !yaml.isMap(doc.contents)) return null;
  for (const key of ['name', 'description']) {
    const value = doc.get(key, true);
    const scalar = yaml.isAlias(value) ? value.resolve(doc) : value;
    if (!yaml.isScalar(scalar) || typeof scalar.value !== 'string' || !scalar.value.trim()) return null;
  }

  // Only actual YAML comments can double as Markdown ATX headings.
  const comments = [];
  const lexemes = new yaml.Lexer().lex(source);
  let offset = 0;
  for (let lexeme of lexemes) {
    if (lexeme === yaml.CST.DOCUMENT || lexeme === yaml.CST.FLOW_END) continue;
    if (lexeme === yaml.CST.SCALAR) {
      lexeme = lexemes.next().value;
    } else if (yaml.CST.tokenType(lexeme) === 'comment') {
      comments.push(offset);
    }
    offset += lexeme.length;
  }
  return comments;
}

function main() {
  if (Number(process.versions.node.split('.')[0]) < 26) return 2;
  const load = packageRequire();
  if (!load) return 3;
  let yaml;
  try {
    yaml = load('yaml');
  } catch {
    return 4;
  }
  const source = readFileSync(0, 'utf8');
  process.stdout.write(JSON.stringify(metadataCommentOffsets(source, yaml)));
  return 0;
}

process.exitCode = main();
