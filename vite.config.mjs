import { fileURLToPath } from 'node:url';
import { normalizePath } from 'vite';
import { readSourceAttribution, stampSourceAttribution } from './scripts/source-attribution.mjs';

const project = fileURLToPath(new URL('./', import.meta.url));
const standaloneDocument = normalizePath(fileURLToPath(new URL('./src/index.html', import.meta.url)));
const oldSharePaths = new Set(['/playground', '/playground/', '/playground/index.html']);

function replayOldSharePath(server) {
  server.middlewares.use((request, response, next) => {
    const [pathname] = request.url.split('?', 1);
    if ((request.method === 'GET' || request.method === 'HEAD') && oldSharePaths.has(pathname)) {
      response.writeHead(308, { Location: '/' + request.url.slice(pathname.length) });
      response.end();
      return;
    }
    next();
  });
}

export default {
  root: fileURLToPath(new URL('./src/', import.meta.url)),
  publicDir: fileURLToPath(new URL('./public/', import.meta.url)),
  server: { open: '/' },
  preview: { open: false },
  plugins: [{
    name: 'standalone-playground',
    configureServer: replayOldSharePath,
    configurePreviewServer: replayOldSharePath,
    transformIndexHtml(html, { filename }) {
      if (normalizePath(filename) === standaloneDocument) {
        return stampSourceAttribution(html, readSourceAttribution(project));
      }
    },
  }],
  define: { global: 'globalThis' },
  resolve: { dedupe: ['three', 'react', 'react-dom', 'gl-mat4', 'meyda'] },
  base: './',
  build: {
    outDir: fileURLToPath(new URL('./dist/', import.meta.url)),
    emptyOutDir: true,
    target: 'esnext',
  },
};
