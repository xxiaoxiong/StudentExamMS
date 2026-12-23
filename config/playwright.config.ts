import path from 'node:path';
import { defineConfig } from '@playwright/test';

const rootDir = path.resolve(__dirname, '..');

export default defineConfig({
  testDir: path.join(rootDir, 'tests/e2e'),
  timeout: 180_000,
  expect: { timeout: 30_000 },
  fullyParallel: false,
  workers: 1,
  retries: 0,
  reporter: [['list']],
  outputDir: path.join(rootDir, 'out/test-results')
});
