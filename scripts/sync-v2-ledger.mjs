import fs from 'node:fs';
import path from 'node:path';
import {
  buildV2EvidenceMarkdown,
  buildV2TasksMarkdown,
  computeV2Gates,
  computeV2ReleaseStatus,
  validateV2Ledger
} from './lib/v2-ledger.mjs';

const root = process.cwd();
const ledgerPath = path.join(root, 'docs/v2/ledger.json');
const tasksPath = path.join(root, 'docs/v2/TASKS.md');
const evidenceDir = path.join(root, 'docs/v2/evidence');
const evidencePath = path.join(evidenceDir, 'v2-test-evidence.json');
const packagePath = path.join(evidenceDir, 'package-binding.json');
const checkMode = process.argv.includes('--check');
const writeEvidence = process.argv.includes('--write-evidence');

const ledger = JSON.parse(fs.readFileSync(ledgerPath, 'utf8'));
const evidence = fs.existsSync(evidencePath) ? JSON.parse(fs.readFileSync(evidencePath, 'utf8')) : {};
const pkg = fs.existsSync(packagePath) ? JSON.parse(fs.readFileSync(packagePath, 'utf8')) : {};
const combinedEvidence = { ...evidence, package: pkg };

const gates = computeV2Gates(ledger);
const release = computeV2ReleaseStatus(ledger, combinedEvidence);
const tasksMd = buildV2TasksMarkdown(ledger, gates, release);

if (writeEvidence) {
  fs.mkdirSync(evidenceDir, { recursive: true });
  for (const task of ledger.tasks) {
    const p = path.join(evidenceDir, `${task.id}.md`);
    fs.writeFileSync(p, buildV2EvidenceMarkdown(task, ledger));
  }
  console.log(`Wrote ${ledger.tasks.length} V2 evidence files`);
}

if (checkMode) {
  const errors = [];
  if (!fs.existsSync(tasksPath)) errors.push('docs/v2/TASKS.md missing');
  else if (fs.readFileSync(tasksPath, 'utf8') !== tasksMd) errors.push('docs/v2/TASKS.md out of sync; run node scripts/sync-v2-ledger.mjs');
  const v = validateV2Ledger(ledger, { root });
  errors.push(...v.errors);
  if (errors.length) {
    for (const e of errors) console.error(`[v2-ledger] ${e}`);
    process.exit(1);
  }
  console.log(`V2 ledger verified: ${ledger.tasks.length} tasks; release=${release.status}`);
} else {
  fs.writeFileSync(tasksPath, tasksMd);
  const v = validateV2Ledger(ledger, { root });
  for (const e of v.errors) console.error(`[v2-ledger] ${e}`);
  console.log(`Synced docs/v2/TASKS.md (${ledger.tasks.length} tasks, release=${release.status})`);
  if (!v.ok && process.argv.includes('--strict')) process.exit(1);
}
