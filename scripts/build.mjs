import { execFileSync } from 'node:child_process';
import { cp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';
import config from '../site/playground-r3f/vite.config.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const editor = path.join(root, 'site/playground-r3f');
const engine = path.join(root, 'engine');
const args = process.argv.slice(2);
const hosted = args[0] === '--hosted' && args.length === 2;
if (args.length && !hosted) throw new Error('Usage: node scripts/build.mjs [--hosted output-directory]');

function git(cwd, ...arguments_) {
  return execFileSync('git', arguments_, { cwd, encoding: 'utf8' }).trim();
}

const output = hosted ? path.resolve(args[1]) : path.join(root, 'dist/playground');
const revision = git(root, 'rev-parse', 'HEAD');
const enginePin = git(root, 'ls-files', '-s', '--', 'engine').match(/^160000 ([a-f0-9]{40}) 0\tengine$/)?.[1];
if (!enginePin || git(engine, 'rev-parse', 'HEAD') !== enginePin)
  throw new Error('Initialize the pinned engine with git submodule update --init.');
const { version } = JSON.parse(await readFile(path.join(engine, 'package.json'), 'utf8'));

if (hosted) {
  await mkdir(output, { recursive: true });
  if ((await readdir(output)).length > 0) {
    throw new Error(`Hosted output directory must be empty: ${output}`);
  }
}

await build({
  ...config,
  configFile: false,
  root: editor,
  publicDir: false,
  build: {
    ...config.build,
    emptyOutDir: !hosted,
    outDir: output,
    rollupOptions: { input: path.join(editor, 'index.html') },
  },
});

const index = path.join(output, 'index.html');
let html = (await readFile(index, 'utf8'))
  .replace(/(id="source-code-link"\s+href=")[^"]+/, '$1https://github.com/kasparsj/triode-playground/tree/' + revision)
  .replace(/(id="engine-source-link"\s+href=")[^"]+/, '$1https://github.com/kasparsj/triode/tree/' + enginePin)
  .replace(/(<span id="source-code-version">)[^<]*/, '$1(AGPL-3.0-only, v' + version + ' · ' + revision.slice(0, 12) + ')');

if (!hosted) {
  const assets = path.join(root, 'dist/assets');
  await rm(assets, { recursive: true, force: true });
  await mkdir(path.join(assets, 'licenses'), { recursive: true });
  await cp(path.join(root, 'site/static/licenses/threejs-r157.txt'), path.join(assets, 'licenses/threejs-r157.txt'));
  await cp(path.join(root, 'site/static/standalone.css'), path.join(assets, 'standalone.css'));
  await cp(path.join(root, 'site/static/fonts'), path.join(assets, 'fonts'), { recursive: true });
  await cp(path.join(root, 'site/static/examples'), path.join(assets, 'examples'), { recursive: true });
  html = html.replace('<!-- site:head -->', `
    <meta name="triode-hosted-site" content="https://triode.live/">
    <link rel="stylesheet" href="../assets/standalone.css" />
  `);
  await writeFile(path.join(root, 'dist/index.html'), '<!doctype html><meta charset="utf-8"><meta http-equiv="refresh" content="0; url=./playground/"><title>Triode Playground</title><a href="./playground/">Open Triode Playground</a>\n');
}
await writeFile(index, html);
