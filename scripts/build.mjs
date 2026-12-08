import { fileURLToPath } from 'node:url';
import { build } from 'vite';

if (process.argv.length > 2) throw new Error('Usage: node scripts/build.mjs');

await build({ configFile: fileURLToPath(new URL('../vite.config.mjs', import.meta.url)) });
