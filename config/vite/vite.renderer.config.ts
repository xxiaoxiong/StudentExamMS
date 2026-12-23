import path from 'node:path';
import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import { aliases, rootDir } from './vite.shared';

export default defineConfig({
  plugins: [react()],
  build: {
    target: 'chrome138',
    sourcemap: false,
    rollupOptions: {
      input: path.resolve(rootDir, 'index.html'),
      output: {
        manualChunks: {
          react: ['react', 'react-dom', 'react-router-dom'],
          antd: ['antd'],
          echarts: ['echarts', 'echarts-for-react']
        }
      }
    }
  },
  resolve: { alias: aliases }
});
