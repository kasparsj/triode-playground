import { cp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'vite';
import config, { withStandaloneHead } from '../vite.config.mjs';
import { readSourceAttribution, stampSourceAttribution } from './source-attribution.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const editor = path.join(root, 'src/playground');
const args = process.argv.slice(2);
const hosted = args[0] === '--hosted' && args.length === 2;
if (args.length && !hosted) throw new Error('Usage: node scripts/build.mjs [--hosted output-directory]');

const output = hosted ? path.resolve(args[1]) : path.join(root, 'dist/playground');
const attribution = readSourceAttribution(root);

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
let html = stampSourceAttribution(await readFile(index, 'utf8'), attribution);

if (!hosted) {
  const assets = path.join(root, 'dist/assets');
  await rm(assets, { recursive: true, force: true });
  await cp(path.join(root, 'public/assets'), assets, { recursive: true });
  html = withStandaloneHead(html);
  await writeFile(path.join(root, 'dist/index.html'), '<!doctype html><meta charset="utf-8"><meta http-equiv="refresh" content="0; url=./playground/"><title>Triode Playground</title><a href="./playground/">Open Triode Playground</a>\n');
}
await writeFile(index, html);
