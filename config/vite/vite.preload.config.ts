import path from 'node:path';
import { defineConfig } from 'vite';
import { aliases, nodeExternals, rootDir } from './vite.shared';

export default defineConfig({
  build: {
    target: 'node22',
    lib: {
      entry: path.resolve(rootDir, 'src/preload/index.ts'),
      formats: ['cjs'],
      fileName: () => 'preload.js'
    },
    rollupOptions: {
      external: nodeExternals,
      output: {
        format: 'cjs',
        inlineDynamicImports: true,
        entryFileNames: 'preload.js'
      }
    },
    minify: true,
    sourcemap: false,
    emptyOutDir: false
  },
  resolve: { alias: aliases }
});
