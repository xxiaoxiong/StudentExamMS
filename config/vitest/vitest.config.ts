import { defineConfig } from 'vitest/config';
import { aliases, rootDir } from '../vite/vite.shared';

export default defineConfig({
  root: rootDir,
  resolve: { alias: aliases },
  test: {
    environment: 'node',
    include: ['tests/unit/**/*.test.{ts,tsx}'],
    setupFiles: ['tests/unit/setup.ts'],
    testTimeout: 30000,
    hookTimeout: 30000,
    pool: 'forks'
  }
});
