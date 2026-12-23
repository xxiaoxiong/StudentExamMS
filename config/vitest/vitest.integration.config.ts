import { defineConfig } from 'vitest/config';
import { aliases, rootDir } from '../vite/vite.shared';

export default defineConfig({
  root: rootDir,
  resolve: { alias: aliases },
  test: {
    environment: 'node',
    include: ['tests/integration/**/*.test.ts', 'tests/golden/**/*.test.ts'],
    testTimeout: 120000,
    hookTimeout: 120000,
    pool: 'forks',
    poolOptions: { forks: { singleFork: true } },
    fileParallelism: false
  }
});
