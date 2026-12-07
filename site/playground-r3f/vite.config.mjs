import { fileURLToPath } from 'node:url';

export default {
  define: { global: 'globalThis' },
  resolve: { dedupe: ['three', 'react', 'react-dom', 'gl-mat4', 'meyda'] },
  base: './',
  build: {
    target: 'esnext',
    emptyOutDir: true,
    rollupOptions: { input: fileURLToPath(new URL('./preview.html', import.meta.url)) },
  },
};
