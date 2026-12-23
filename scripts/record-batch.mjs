import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

// Usage: node scripts/record-batch.mjs <batch.json>
// batch.json: [{ "id": "T01-01", "status": "DONE", "checks": [...], "evidence": "docs/execution/evidence/T01-01.md", "blocker": null, "next": "...", "files": [...], "waive": { "T06-10": "..." } }]
const file = process.argv[2];
if (!file) { console.error('Usage: node scripts/record-batch.mjs <batch.json>'); process.exit(1); }
const items = JSON.parse(fs.readFileSync(path.resolve(file), 'utf8'));
const ledgerPath = path.join(process.cwd(), 'docs/execution/ledger.json');
const ledger = JSON.parse(fs.readFileSync(ledgerPath, 'utf8'));

for (const it of items) {
  const t = ledger.tasks.find((x) => x.id === it.id);
  if (!t) throw new Error(`Unknown task ${it.id}`);
  if (it.status === 'DONE') {
    const ev = it.evidence || `docs/execution/evidence/${it.id}.md`;
    if (!fs.existsSync(path.join(process.cwd(), ev))) throw new Error(`Missing evidence file ${ev} for ${it.id}`);
    t.evidencePaths = [ev];
    t.blocker = null;
  } else if (it.evidence) {
    t.evidencePaths = Array.isArray(it.evidence) ? it.evidence : [it.evidence];
  }
  t.status = it.status;
  if (it.checks) t.checks = [...new Set([...(t.checks || []), ...it.checks])];
  if (it.files) t.changedFiles = [...new Set([...(t.changedFiles || []), ...it.files])];
  if ('blocker' in it) t.blocker = it.blocker;
  if ('next' in it) t.nextAction = it.next;
  if (it.waive) t.dependencyWaivers = { ...(t.dependencyWaivers || {}), ...it.waive };
  if ((it.status || '').startsWith('BLOCKED') && !t.blocker) throw new Error(`${it.id} blocked status requires blocker text`);
  t.updatedAt = new Date().toISOString();
}
ledger.updatedAt = new Date().toISOString();
const prevLedgerText = JSON.stringify(JSON.parse(fs.readFileSync(ledgerPath, 'utf8')), null, 2) + '\n';
fs.writeFileSync(ledgerPath, JSON.stringify(ledger, null, 2) + '\n');
try {
  execFileSync(process.execPath, ['scripts/sync-ledger.mjs'], { cwd: process.cwd(), stdio: 'inherit' });
} catch (err) {
  // Revert ledger on failed validation so ledger never drifts from TASKS.md.
  fs.writeFileSync(ledgerPath, prevLedgerText);
  throw err;
}
