import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

// Usage: node scripts/record-task.mjs T00-01 --status DONE --checks "cmd=>pass;..." --evidence docs/execution/evidence/T00-01.md [--blocker "..."] [--next "..."] [--files a,b] [--waive T06-10=reason]
const args = process.argv.slice(2);
const ids = [];
let i = 0;
while (i < args.length && !args[i].startsWith('--')) { ids.push(args[i]); i++; }
const opts = { checks: [], files: [], waive: {}, evidence: [] };
for (; i < args.length; i++) {
  const a = args[i];
  const val = () => args[++i];
  if (a === '--status') opts.status = val();
  else if (a === '--checks') opts.checks.push(...val().split(';').map((s) => s.trim()).filter(Boolean));
  else if (a === '--files') opts.files.push(...val().split(',').map((s) => s.trim()).filter(Boolean));
  else if (a === '--evidence') opts.evidence.push(...val().split(',').map((s) => s.trim()).filter(Boolean));
  else if (a === '--blocker') opts.blocker = val();
  else if (a === '--next') opts.next = val();
  else if (a === '--waive') { const v = val(); const eq = v.indexOf('='); opts.waive[v.slice(0, eq)] = v.slice(eq + 1); }
}
const ledgerPath = path.join(process.cwd(), 'docs/execution/ledger.json');
const ledger = JSON.parse(fs.readFileSync(ledgerPath, 'utf8'));
for (const id of ids) {
  const t = ledger.tasks.find((x) => x.id === id);
  if (!t) throw new Error(`Unknown task ${id}`);
  if (opts.status) t.status = opts.status;
  if (opts.status === 'DONE') t.blocker = null;
  if (opts.checks.length) t.checks = [...new Set([...(t.checks || []), ...opts.checks])];
  if (opts.files.length) t.changedFiles = [...new Set([...(t.changedFiles || []), ...opts.files])];
  if (opts.evidence.length) t.evidencePaths = [...new Set(opts.evidence)];
  if ('blocker' in opts) t.blocker = opts.blocker;
  if ('next' in opts) t.nextAction = opts.next;
  if (Object.keys(opts.waive).length) t.dependencyWaivers = { ...(t.dependencyWaivers || {}), ...opts.waive };
  if (opts.status === 'BLOCKED_AUTH' || opts.status === 'BLOCKED_DATA' || opts.status === 'BLOCKED_ENV') {
    if (!opts.blocker) throw new Error(`Blocked status for ${id} requires --blocker`);
  }
  t.updatedAt = new Date().toISOString();
}
ledger.updatedAt = new Date().toISOString();
fs.writeFileSync(ledgerPath, JSON.stringify(ledger, null, 2) + '\n');
execFileSync('node', ['scripts/sync-ledger.mjs'], { cwd: process.cwd(), stdio: 'inherit' });
