import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

// V2 installer verification wrapper:
// - snapshots docs/execution (V1 evidence read-only), runs fresh install + 1.0.1->2.0.0 upgrade tests,
// - copies screenshots into docs/v2/evidence/installer-screenshots and rewrites report paths,
// - restores V1 artifacts byte-identically so old V1 evidence is never rewritten.
const root = process.cwd();
const v1Dir = path.join(root, 'docs/execution');
const v1Snap = fs.mkdtempSync(path.join(os.tmpdir(), 'st-v2-installer-v1snap-'));
fs.cpSync(v1Dir, v1Snap, { recursive: true });
const args = process.argv.slice(2);
const skipUpgrade = args.includes('--skip-upgrade');
const v1Setup = path.join(root, 'tmp/v1-setup/StudyTrack-1.0.1-Setup.exe');
const reportOut = path.join(root, 'docs/v2/evidence/installer-report.json');
const upgradeOut = path.join(root, 'docs/v2/evidence/installer-upgrade-report.json');
const runArgs = ['scripts/test-installer.mjs', '--out', 'docs/v2/evidence/installer-report.json', '--upgrade-out', 'docs/v2/evidence/installer-upgrade-report.json'];
if (skipUpgrade || !fs.existsSync(v1Setup)) runArgs.push('--skip-upgrade');
else runArgs.push('--from', '1.0.1', '--to', '2.0.0', '--setup1', 'tmp/v1-setup/StudyTrack-1.0.1-Setup.exe');
let exitCode = 1;
try {
  const r = spawnSync(process.execPath, runArgs, { cwd: root, stdio: 'inherit' });
  exitCode = typeof r.status === 'number' ? r.status : 1;
  const shotsSrc = path.join(root, 'docs/execution/evidence/installer');
  const shotsDst = path.join(root, 'docs/v2/evidence/installer-screenshots');
  if (fs.existsSync(shotsDst)) fs.rmSync(shotsDst, { recursive: true, force: true });
  fs.mkdirSync(shotsDst, { recursive: true });
  if (fs.existsSync(shotsSrc)) {
    for (const f of fs.readdirSync(shotsSrc)) if (f.endsWith('.png')) fs.copyFileSync(path.join(shotsSrc, f), path.join(shotsDst, f));
  }
  for (const p of [reportOut, upgradeOut]) {
    if (!fs.existsSync(p)) continue;
    const j = JSON.parse(fs.readFileSync(p, 'utf8'));
    const patch = (obj) => {
      if (Array.isArray(obj)) return obj.map(patch);
      if (obj && typeof obj === 'object') {
        for (const k of Object.keys(obj)) {
          if (typeof obj[k] === 'string' && obj[k].includes('docs/execution/evidence/installer/')) {
            obj[k] = obj[k].replace('docs/execution/evidence/installer/', 'docs/v2/evidence/installer-screenshots/');
          } else if (obj[k] && typeof obj[k] === 'object') obj[k] = patch(obj[k]);
        }
      }
      return obj;
    };
    fs.writeFileSync(p, JSON.stringify(patch(j), null, 2) + '\n');
  }
  // Refresh V1 vs V2 package footprint evidence after the final Setup.exe has been built and verified.
  if (exitCode === 0) {
    const sizeRes = spawnSync(process.execPath, ['scripts/v2-package-size.mjs'], { cwd: root, stdio: 'inherit' });
    if (sizeRes.status !== 0) exitCode = typeof sizeRes.status === 'number' ? sizeRes.status : 1;
  }
} finally {
  fs.rmSync(v1Dir, { recursive: true, force: true });
  fs.cpSync(v1Snap, v1Dir, { recursive: true });
  fs.rmSync(v1Snap, { recursive: true, force: true });
}
process.exit(exitCode);
