import path from 'node:path';
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';

const root = process.cwd();

// 1. Ensure native module matches Electron ABI.
const nativeRes = spawnSync(process.execPath, [path.join(root, 'scripts/ensure-electron-native.mjs')], { stdio: 'inherit', env: process.env });
if (nativeRes.status !== 0) process.exit(nativeRes.status || 1);

// 2. Package Electron app so E2E runs against packaged binaries and bundled workers/native ABI.
if (!process.env.STUDYTRACK_SKIP_PACKAGE) {
  const forgeCli = path.join(root, 'node_modules/@electron-forge/cli/dist/electron-forge.js');
  const entry = fs.existsSync(forgeCli) ? forgeCli : path.join(root, 'node_modules/@electron-forge/cli/dist/bin/electron-forge.js');
  const res = spawnSync(process.execPath, [entry, 'package'], {
    cwd: root,
    stdio: 'inherit',
    env: { ...process.env, NODE_ENV: 'production' }
  });
  if (res.status !== 0) {
    // Fallback via npm exec if bin path differs.
    const res2 = spawnSync('npx.cmd', ['electron-forge', 'package'], { cwd: root, stdio: 'inherit', shell: false, env: process.env });
    if (res2.status !== 0) process.exit(res2.status || 1);
  }
}

// 3. Run Playwright Electron tests against packaged executable.
const extra = process.argv.slice(2);
const pwRes = spawnSync(process.execPath, [path.join(root, 'node_modules/@playwright/test/cli.js'), 'test', '--config', 'config/playwright.config.ts', ...extra], {
  cwd: root,
  stdio: 'inherit',
  env: { ...process.env, STUDYTRACK_E2E_PACKAGED: '1' }
});
process.exit(pwRes.status ?? 1);
