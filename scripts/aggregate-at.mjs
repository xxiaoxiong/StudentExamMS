import fs from 'node:fs';
import path from 'node:path';
import {
  computeSourceFingerprint,
  sha256File,
  computeInstallerChecks,
  buildAt01Card,
  verifyCrossEvidence,
  buildS7ExtraItems,
  isApprovedAiReportFresh
} from './lib/acceptance-gates.mjs';

/**
 * Rebuilds AT-01 card deterministically from current installer/offline reports, then aggregates
 * at-parts/AT-01..AT-23 into:
 * - docs/execution/evidence/at-results.json (23 items)
 * - docs/execution/evidence/p1p2-extra.json (S7-10/11/14/15 derived from fresh E2E/installer/trace evidence)
 * - docs/execution/evidence/p1p2-acceptance.json (§7 15 items merged)
 * Refuses to write outputs on missing/malformed IDs, stale src/app.asar evidence, failed tests or failed cross-evidence.
 */
const root = process.cwd();
const evDir = path.join(root, 'docs/execution/evidence');
const partsDir = path.join(evDir, 'at-parts');
const readJson = (p, fallback = null) => (fs.existsSync(p) ? JSON.parse(fs.readFileSync(p, 'utf8')) : fallback);

const pkg = readJson(path.join(root, 'package.json'), { version: '0.0.0' });
const ledger = readJson(path.join(root, 'docs/execution/ledger.json'), { tasks: [] });
const setupPath = path.join(root, 'out/make/squirrel.windows/x64', `StudyTrack-${pkg.version}-Setup.exe`);
const setupSha256 = sha256File(setupPath);
const appAsarSha256 = sha256File(path.join(root, 'out/study-track-win32-x64/resources/app.asar'));
const sourceFingerprint = computeSourceFingerprint(root);

const e2eMain = readJson(path.join(evDir, 'e2e-main-results.json'));
const e2eImportSecurity = readJson(path.join(evDir, 'e2e-import-security-results.json'));
const p1E2e = readJson(path.join(evDir, 'p1-e2e-results.json'));
const gapClosureE2e = readJson(path.join(evDir, 'gap-closure-e2e-results.json'));
const installerReport = readJson(path.join(evDir, 'installer/installer-report.json'));
const installerUpgradeReport = readJson(path.join(evDir, 'installer/installer-upgrade-report.json'));
const offlineReport = readJson(path.join(evDir, 'offline-socket-check.json'));
const cleanVmReport = readJson(path.join(evDir, 'installer/clean-vm-report.json'));

const installerChecks = computeInstallerChecks({
  version: pkg.version,
  setupSha256,
  appAsarSha256,
  installerReport,
  installerUpgradeReport,
  offlineReport,
  cleanVmReport
});

// AT-01 is generated from installer/offline evidence (never hand-maintained JSON).
const at01Card = buildAt01Card({
  version: pkg.version,
  setupSha256,
  appAsarSha256,
  sourceFingerprint,
  installerReport,
  installerUpgradeReport,
  offlineReport,
  cleanVmReport
});
fs.mkdirSync(partsDir, { recursive: true });
const at01Path = path.join(partsDir, 'AT-01.json');
fs.writeFileSync(`${at01Path}.${process.pid}.tmp`, JSON.stringify(at01Card, null, 2) + '\n');
fs.renameSync(`${at01Path}.${process.pid}.tmp`, at01Path);

const ALLOWED_STATUS = new Set(['PASS', 'FAIL', 'BLOCKED_AUTH', 'BLOCKED_DATA', 'BLOCKED_ENV']);
const expectedIds = Array.from({ length: 23 }, (_, i) => `AT-${String(i + 1).padStart(2, '0')}`);

const byId = new Map();
const rawPartsById = {};
for (const f of fs.readdirSync(partsDir).filter((n) => /^AT-\d{2}\.json$/.test(n))) {
  const j = JSON.parse(fs.readFileSync(path.join(partsDir, f), 'utf8'));
  const id = j.id;
  if (byId.has(id)) throw new Error(`Duplicate AT id: ${id}`);
  if (!expectedIds.includes(id)) throw new Error(`Unexpected AT id in at-parts: ${id}`);
  if (!ALLOWED_STATUS.has(j.status)) throw new Error(`Invalid status ${j.status} for ${id}`);
  if (!j.input || !String(j.input).trim() || !j.observed || !String(j.observed).trim()) {
    throw new Error(`AT ${id} missing non-empty input/observed`);
  }
  rawPartsById[id] = j;
  byId.set(id, {
    id,
    status: j.status,
    input: String(j.input),
    observed: String(j.observed),
    evidence: j.evidence || `docs/execution/evidence/at-parts/${id}.json`
  });
}

const missing = expectedIds.filter((id) => !byId.has(id));
if (missing.length) throw new Error(`AT aggregation incomplete — missing AT ids: ${missing.join(', ')}`);

const items = expectedIds.map((id) => byId.get(id));
const approvedAiReport = readJson(path.join(evDir, 'approved-ai-verification.json'), null);
const cross = verifyCrossEvidence({
  atItems: items,
  rawPartsById,
  sourceFingerprint,
  appAsarSha256,
  e2eMain,
  e2eImportSecurity,
  p1E2e,
  gapClosureE2e,
  installerChecks,
  approvedAiReport,
  checkAllE2e: true
});

const failedAt = items.filter((a) => a.status === 'FAIL');
if (failedAt.length) cross.problems.push(`存在状态为 FAIL 的 AT：${failedAt.map((a) => a.id).join(', ')}`);

// Parse requirement matrix from requirements-trace.md for dynamic S7-15.
const traceText = fs.existsSync(path.join(root, 'docs/execution/requirements-trace.md'))
  ? fs.readFileSync(path.join(root, 'docs/execution/requirements-trace.md'), 'utf8')
  : '';
const reqRows = [];
for (const line of traceText.split(/\r?\n/)) {
  const m = line.match(/^\| ((?:FR|NFR)-[A-Z0-9-]+) \| (P\d) \| ([^|]+) \| ([A-Z_]+) \|/);
  if (m) reqRows.push({ id: m[1], priority: m[2], tasks: m[3].split(/,\s*/).filter(Boolean), status: m[4] });
}
if (reqRows.length !== 147) cross.problems.push(`requirements-trace.md 需求行数=${reqRows.length}，预期 147（请先 npm run sync:tasks）`);

const approvedRealProviderTested = isApprovedAiReportFresh(approvedAiReport, { sourceFingerprint, appAsarSha256, setupSha256 });

const base = readJson(path.join(evDir, 'p1p2-results.json'));
if (!base || !Array.isArray(base.items)) {
  cross.problems.push('p1p2-results.json 缺失或未含 items（请先运行 npm run test:at）');
}
const baseFailItems = (base?.items || []).filter((i) => i.status === 'FAIL');

const extraItems = buildS7ExtraItems({
  taskChecks: base?.taskChecks || {},
  p1E2e,
  e2eMain,
  installerChecks,
  approvedRealProviderTested,
  reqRows,
  tasks: ledger.tasks || []
});
const extraFailItems = extraItems.filter((i) => i.status === 'FAIL');

if (cross.problems.length || baseFailItems.length || extraFailItems.length) {
  for (const p of cross.problems) console.error('Cross-evidence check failed:', p);
  for (const i of [...baseFailItems, ...extraFailItems]) console.error(`S7 item FAILED: ${i.key} ${i.title}`);
  process.exit(1);
}

const summary = {
  total: items.length,
  pass: items.filter((i) => i.status === 'PASS').length,
  fail: items.filter((i) => i.status === 'FAIL').length,
  blocked: items.filter((i) => i.status.startsWith('BLOCKED')).length
};
const out = { generatedAt: new Date().toISOString(), sourceFingerprint, summary, items };
fs.writeFileSync(path.join(evDir, 'at-results.json'), JSON.stringify(out, null, 2) + '\n');
console.log(`AT aggregated: ${summary.pass} PASS, ${summary.fail} FAIL, ${summary.blocked} BLOCKED (total ${summary.total})`);

const extraPayload = {
  generatedAt: new Date().toISOString(),
  sourceFingerprint,
  items: extraItems,
  taskChecks: {}
};
fs.writeFileSync(path.join(evDir, 'p1p2-extra.json'), JSON.stringify(extraPayload, null, 2) + '\n');

const map = new Map();
for (const it of [...base.items, ...extraItems]) {
  if (map.has(it.key)) throw new Error(`Duplicate S7 key: ${it.key}`);
  map.set(it.key, it);
}
const expectedKeys = Array.from({ length: 15 }, (_, i) => `S7-${String(i + 1).padStart(2, '0')}`);
const missKeys = expectedKeys.filter((k) => !map.has(k));
if (missKeys.length) throw new Error(`§7 merge incomplete — missing keys: ${missKeys.join(', ')}`);

const mergedItems = expectedKeys.map((k) => map.get(k));
const s7 = {
  generatedAt: new Date().toISOString(),
  summary: mergedItems.reduce((acc, i) => { acc[i.status] = (acc[i.status] || 0) + 1; return acc; }, {}),
  items: mergedItems,
  taskChecks: { ...(base.taskChecks || {}), ...(extraPayload.taskChecks || {}) },
  notes: Array.isArray(base.notes) ? base.notes : []
};
fs.writeFileSync(path.join(evDir, 'p1p2-acceptance.json'), JSON.stringify(s7, null, 2) + '\n');
console.log(`S7 aggregated (15 items): ${JSON.stringify(s7.summary)}`);
