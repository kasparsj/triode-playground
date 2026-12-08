import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';

function git(cwd, ...arguments_) {
  return execFileSync('git', arguments_, { cwd, encoding: 'utf8' }).trim();
}

export function readSourceAttribution(root) {
  const engine = path.join(root, 'engine');
  const revision = git(root, 'rev-parse', 'HEAD');
  const enginePin = git(root, 'ls-files', '-s', '--', 'engine').match(/^160000 ([a-f0-9]{40}) 0\tengine$/)?.[1];
  if (!enginePin || git(engine, 'rev-parse', 'HEAD') !== enginePin)
    throw new Error('Initialize the pinned engine with git submodule update --init.');
  const { version } = JSON.parse(readFileSync(path.join(engine, 'package.json'), 'utf8'));
  return { revision, enginePin, version };
}

export function stampSourceAttribution(html, { revision, enginePin, version }) {
  return html
    .replace(/(id="source-code-link"\s+href=")[^"]+/, '$1https://github.com/kasparsj/triode-playground/tree/' + revision)
    .replace(/(id="engine-source-link"\s+href=")[^"]+/, '$1https://github.com/kasparsj/triode/tree/' + enginePin)
    .replace(/(<span id="source-code-version">)[^<]*/, '$1(AGPL-3.0-only, v' + version + ' · ' + revision.slice(0, 12) + ')');
}
