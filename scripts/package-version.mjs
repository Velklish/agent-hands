import { readFileSync } from 'node:fs';
import path from 'node:path';

const release = /^(\d+\.\d+\.\d+(?:-[\w.-]+)?)(?:\+[\w.-]+)?$/;

export function packageVersion(root) {
  const read = file => readFileSync(path.join(root,file),'utf8');
  const version = JSON.parse(read('package.json')).version;
  if (typeof version !== 'string' || !release.test(version)) {
    throw Error(`package.json version: expected a release version, found ${JSON.stringify(version)}`);
  }
  const lock = JSON.parse(read('package-lock.json'));
  const readme = read('README.md').split(/^## Install\s*$/m)[1]?.split(/^## /m)[0] ?? '';
  const tags = [...readme.matchAll(/^npm install --save-exact git\+\S+agent-hands\.git#v(\S+)$/gm)].map(match => match[1]);
  const headings = [...read('CHANGELOG.md').matchAll(/^##(?:[ \t]+([^\r\n]*)|(?=\r?$))/gm)]
    .map(match => (match[1] ?? '').trim());
  const heading = headings[headings[0] === 'Unreleased' ? 1 : 0];
  const fields = [
    ['package-lock.json version',lock.version],
    ['package-lock.json packages[""] version',lock.packages?.['']?.version],
    ['README.md install tag',tags.length === 1 ? tags[0] : tags.length ? tags : undefined],
    ['CHANGELOG.md current release heading',heading],
  ];
  const mismatches = fields.filter(([, value]) => value !== version);
  if (mismatches.length) throw Error(`Expected package.json version ${version}:\n${mismatches.map(([file, value]) =>
    `${file}: found ${value === undefined ? '(missing)' : JSON.stringify(value)}`).join('\n')}`);
  return version;
}
