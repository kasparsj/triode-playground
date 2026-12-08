import { fileURLToPath } from 'node:url';
import { normalizePath } from 'vite';
import { readSourceAttribution, stampSourceAttribution } from './scripts/source-attribution.mjs';

const editorPath = '/playground/';
const editorFile = normalizePath(fileURLToPath(new URL('./src/playground/index.html', import.meta.url)));
let devAttribution;

export function withStandaloneHead(html) {
  return html.replace('<!-- site:head -->', `
    <meta name="triode-hosted-site" content="https://triode.live/">
    <link rel="stylesheet" href="../assets/standalone.css" />
  `);
}

export default {
  root: fileURLToPath(new URL('./src/', import.meta.url)),
  publicDir: fileURLToPath(new URL('./public/', import.meta.url)),
  server: { open: editorPath },
  preview: { open: false },
  plugins: [{
    name: 'standalone-playground',
    apply: 'serve',
    configureServer(server) {
      devAttribution = readSourceAttribution(fileURLToPath(new URL('./', import.meta.url)));
      server.middlewares.use((request, response, next) => {
        const [pathname] = request.url.split('?', 1);
        if (pathname === '/') {
          response.writeHead(302, { Location: editorPath + request.url.slice(1) });
          response.end();
          return;
        }
        next();
      });
    },
    transformIndexHtml(html, { filename }) {
      if (normalizePath(filename) === editorFile)
        return withStandaloneHead(stampSourceAttribution(html, devAttribution));
    },
  }],
  define: { global: 'globalThis' },
  resolve: { dedupe: ['three', 'react', 'react-dom', 'gl-mat4', 'meyda'] },
  base: './',
  build: {
    outDir: fileURLToPath(new URL('./dist/', import.meta.url)),
    target: 'esnext',
  },
};
