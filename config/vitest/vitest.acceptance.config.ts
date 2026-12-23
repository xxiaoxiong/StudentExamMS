import { defineConfig } from 'vitest/config';
import { aliases, rootDir } from '../vite/vite.shared';

export default defineConfig({
  root: rootDir,
  resolve: { alias: aliases },
  test: {
    environment: 'node',
    include: ['tests/acceptance/**/*.test.ts'],
    testTimeout: 900_000,
    hookTimeout: 300_000,
    pool: 'forks',
    poolOptions: { forks: { singleFork: true } },
    fileParallelism: false,
    reporters: ['verbose']
  }
});
