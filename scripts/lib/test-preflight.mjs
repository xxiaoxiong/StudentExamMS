import path from 'node:path';
import { spawnSync } from 'node:child_process';

function runNodeScript(root, scriptRel) {
  const res = spawnSync(process.execPath, [path.join(root, scriptRel)], {
    cwd: root,
    stdio: 'inherit',
    env: process.env
  });
  if (res.status !== 0) {
    process.exit(res.status || 1);
  }
}

/**
 * Tests load worker_threads entrypoints from .vite/build rather than TS sources.
 * Always verify Electron ABI native modules and rebuild fresh worker bundles before
 * integration/AT/golden runs so clean checkouts work and stale bundles are never tested.
 */
export function preflightWorkerTests(root) {
  runNodeScript(root, 'scripts/ensure-electron-native.mjs');
  runNodeScript(root, 'scripts/build-worker-bundles.mjs');
}
