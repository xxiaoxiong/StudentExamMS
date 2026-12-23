import { describe, expect, it } from 'vitest';
import config from '../../forge.config';

describe('forge packager ignore hygiene (no test/build cache or sources in app.asar)', () => {
  const ignore = (config.packagerConfig?.ignore as unknown as (f: string) => boolean);

  it('ignores node_modules test/bundler cache directories and source/test/docs folders', () => {
    expect(ignore).toBeTypeOf('function');
    expect(ignore('/node_modules/.vite')).toBe(true);
    expect(ignore('/node_modules/.vite/vitest/da39a3ee/results.json')).toBe(true);
    expect(ignore('/node_modules/.cache/some-cache.bin')).toBe(true);
    expect(ignore('/tests/unit/ai-tools.test.ts')).toBe(true);
    expect(ignore('/docs/execution/ledger.json')).toBe(true);
    expect(ignore('/src/main/index.ts')).toBe(true);
    expect(ignore('/node_modules/some-pkg/index.js.map')).toBe(true);
  });

  it('allows production bundles, package.json and production runtime node_modules', () => {
    expect(ignore('')).toBe(false);
    expect(ignore('/')).toBe(false);
    expect(ignore('/.vite')).toBe(false);
    expect(ignore('/.vite/build/main.js')).toBe(false);
    expect(ignore('/package.json')).toBe(false);
    expect(ignore('/node_modules')).toBe(false);
    expect(ignore('/node_modules/xlsx/package.json')).toBe(false);
    expect(ignore('/node_modules/better-sqlite3/build/Release/better_sqlite3.node')).toBe(false);
  });

  it('makers exist and package.json verify contract includes required verification stages without double-packaging', async () => {
    expect((config.makers || []).length).toBeGreaterThanOrEqual(2);
    const fs = await import('node:fs');
    const pkg = JSON.parse(fs.readFileSync('package.json', 'utf8'));
    const verify: string = pkg.scripts.verify;
    for (const required of ['verify:tasks', 'typecheck', 'lint', 'npm run test', 'test:integration', 'package', 'test:e2e', 'test:offline', 'verify:reports', 'privacy:scan']) {
      expect(verify).toContain(required);
    }
    expect(verify).toContain('STUDYTRACK_SKIP_PACKAGE=1 npm run test:e2e');
    expect(pkg.scripts['test:e2e']).toBe('node scripts/run-e2e.mjs');
  });
});
