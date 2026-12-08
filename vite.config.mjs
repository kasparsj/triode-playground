import { fileURLToPath } from 'node:url';
import { normalizePath } from 'vite';

const editorPath = '/playground/';
const editorFile = normalizePath(fileURLToPath(new URL('./src/playground/index.html', import.meta.url)));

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
  plugins: [{
    name: 'standalone-playground',
    apply: 'serve',
    configureServer(server) {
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
      if (normalizePath(filename) === editorFile) return withStandaloneHead(html);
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
