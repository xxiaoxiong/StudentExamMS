import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const root = process.cwd();
const electronExe = path.join(root, 'node_modules/electron/dist/electron.exe');

function verify() {
  const res = spawnSync(electronExe, [path.join(root, 'scripts/verify-native.cjs')], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    encoding: 'utf8',
    timeout: 60000
  });
  return { ok: res.status === 0, out: (res.stdout || '') + (res.stderr || '') };
}

let check = verify();
if (!check.ok) {
  console.log('Rebuilding better-sqlite3 for Electron ABI...');
  const { rebuild } = require('@electron/rebuild');
  await rebuild({
    buildPath: root,
    electronVersion: require('electron/package.json').version,
    force: true,
    onlyModules: ['better-sqlite3']
  });
  check = verify();
}
if (!check.ok) {
  console.error('Native module verification failed after rebuild:\n' + check.out);
  process.exit(1);
}
const info = JSON.parse(check.out);
console.log(`Electron native SQLite verified: ABI=${info.abi}, Electron=${info.electron}, worker=${info.worker.ok}, restart=${info.restartValue}`);
