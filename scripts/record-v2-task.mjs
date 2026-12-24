import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { V2_STATUSES } from './lib/v2-ledger.mjs';

// Usage: node scripts/record-v2-task.mjs V2-101 --status DONE --checks "cmd=>pass;..." [--files a,b] [--blocker "..."] [--next "..."] [--limitations "..."] [--rollback "..."] [--waive V2-405=reason]
const args = process.argv.slice(2);
const ids = [];
let i = 0;
while (i < args.length && !args[i].startsWith('--')) { ids.push(args[i]); i++; }
const opts = { checks: [], files: [], waive: {} };
for (; i < args.length; i++) {
  const a = args[i];
  const val = () => args[++i];
  if (a === '--status') opts.status = val();
  else if (a === '--checks') opts.checks.push(...val().split(';').map((s) => s.trim()).filter(Boolean));
  else if (a === '--files') opts.files.push(...val().split(',').map((s) => s.trim()).filter(Boolean));
  else if (a === '--blocker') opts.blocker = val();
  else if (a === '--next') opts.next = val();
  else if (a === '--limitations') opts.knownLimitations = val();
  else if (a === '--rollback') opts.rollbackOrRecovery = val();
  else if (a === '--waive') { const v = val(); const eq = v.indexOf('='); opts.waive[v.slice(0, eq)] = v.slice(eq + 1); }
}
const ledgerPath = path.join(process.cwd(), 'docs/v2/ledger.json');
const ledger = JSON.parse(fs.readFileSync(ledgerPath, 'utf8'));
for (const id of ids) {
  const t = ledger.tasks.find((x) => x.id === id);
  if (!t) throw new Error(`Unknown V2 task ${id}`);
  if (opts.status) {
    if (!V2_STATUSES.includes(opts.status)) throw new Error(`Invalid status ${opts.status}`);
    t.status = opts.status;
  }
  if (t.status === 'DONE') t.blocker = null;
  if (opts.checks.length) t.checks = [...new Set([...(t.checks || []), ...opts.checks])];
  if (opts.files.length) t.changedFiles = [...new Set([...(t.changedFiles || []), ...opts.files])];
  if ('blocker' in opts) t.blocker = opts.blocker;
  if ('next' in opts) t.nextAction = opts.next;
  if ('knownLimitations' in opts) t.knownLimitations = opts.knownLimitations;
  if ('rollbackOrRecovery' in opts) t.rollbackOrRecovery = opts.rollbackOrRecovery;
  if (Object.keys(opts.waive).length) t.dependencyWaivers = { ...(t.dependencyWaivers || {}), ...opts.waive };
  if (t.status.startsWith('BLOCKED') && (!opts.blocker && !t.blocker)) throw new Error(`Blocked status for ${id} requires --blocker`);
  t.updatedAt = new Date().toISOString();
}
ledger.updatedAt = new Date().toISOString();
fs.writeFileSync(ledgerPath, JSON.stringify(ledger, null, 2) + '\n');
execFileSync(process.execPath, ['scripts/sync-v2-ledger.mjs', '--write-evidence'], { cwd: process.cwd(), stdio: 'inherit' });
