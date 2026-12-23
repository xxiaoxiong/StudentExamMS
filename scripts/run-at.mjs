import path from 'node:path';
import { spawn } from 'node:child_process';
import { preflightWorkerTests } from './lib/test-preflight.mjs';

// Runs programmatic acceptance suites in real Electron Node (ABI 136) so better-sqlite3,
// parser-worker threads and service-worker bundles match the production packaged app.
const root = process.cwd();
preflightWorkerTests(root);

const electronExe = path.join(root, 'node_modules/electron/dist/electron.exe');
const vitestEntry = path.join(root, 'node_modules/vitest/vitest.mjs');
const extra = process.argv.slice(2);

const child = spawn(electronExe, [vitestEntry, 'run', '--config', 'config/vitest/vitest.acceptance.config.ts', ...extra], {
  cwd: root,
  stdio: 'inherit',
  env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', STUDYTRACK_ACCEPTANCE: '1' }
});
child.on('exit', (code, signal) => {
  if (signal) { console.error(`Acceptance suite terminated by signal ${signal}`); process.exit(1); }
  process.exit(code ?? 1);
});
