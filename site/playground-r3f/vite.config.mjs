import { fileURLToPath } from 'node:url';
import { normalizePath } from 'vite';

const editorPath = '/site/playground-r3f/';
const editorFile = normalizePath(fileURLToPath(new URL('./index.html', import.meta.url)));

export function withStandaloneHead(html) {
  return html.replace('<!-- site:head -->', `
    <meta name="triode-hosted-site" content="https://triode.live/">
    <link rel="stylesheet" href="../assets/standalone.css" />
  `);
}

export default {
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
        // The build copies site/static into the sibling assets directory.
        request.url = request.url.replace(/^\/site\/assets\//, '/site/static/');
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
    target: 'esnext',
    emptyOutDir: true,
    rollupOptions: { input: fileURLToPath(new URL('./preview.html', import.meta.url)) },
  },
};
