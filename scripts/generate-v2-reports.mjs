import fs from 'node:fs';
import path from 'node:path';
import {
  buildV2AcceptanceMarkdown,
  computeV2Gates,
  computeV2ReleaseStatus,
  validateV2Ledger
} from './lib/v2-ledger.mjs';

const root = process.cwd();
const checkMode = process.argv.includes('--check');
const ledgerPath = path.join(root, 'docs/v2/ledger.json');
const evidencePath = path.join(root, 'docs/v2/evidence/v2-test-evidence.json');
const packagePath = path.join(root, 'docs/v2/evidence/package-binding.json');
const outPath = path.join(root, 'docs/v2/ACCEPTANCE.md');
const gateJsonPath = path.join(root, 'docs/v2/release-gate.json');

const ledger = JSON.parse(fs.readFileSync(ledgerPath, 'utf8'));
const v = validateV2Ledger(ledger, { root });
if (!v.ok) {
  console.error('V2 ledger validation failed:');
  for (const e of v.errors) console.error(' - ' + e);
  process.exit(1);
}
if (!fs.existsSync(evidencePath)) {
  console.error(`Missing ${path.relative(root, evidencePath)} (run node scripts/v2-collect-evidence.mjs after tests)`);
  process.exit(1);
}
if (!fs.existsSync(packagePath)) {
  console.error(`Missing ${path.relative(root, packagePath)} (run V2 packaging verification)`);
  process.exit(1);
}
const evidence = JSON.parse(fs.readFileSync(evidencePath, 'utf8'));
const pkg = JSON.parse(fs.readFileSync(packagePath, 'utf8'));
const combined = { ...evidence, package: pkg };
const gates = computeV2Gates(ledger);
const release = computeV2ReleaseStatus(ledger, combined);
const acceptanceMd = buildV2AcceptanceMarkdown(ledger, gates, release, combined);
const gateJson = {
  schemaVersion: 2,
  generatedAt: ledger.updatedAt,
  status: release.status,
  levels: release.levels,
  checks: release.checks,
  blockers: release.blockers,
  sourceFingerprint: release.sourceFingerprint,
  packageSha256: release.packageSha256,
  gates: gates.map((g) => ({ id: g.id, title: g.title, ownStatus: g.ownStatus, chainStatus: g.chainStatus, notDone: g.notDone }))
};
const gateJsonText = JSON.stringify(gateJson, null, 2) + '\n';

if (checkMode) {
  const errors = [];
  if (!fs.existsSync(outPath)) errors.push('docs/v2/ACCEPTANCE.md missing');
  else if (fs.readFileSync(outPath, 'utf8') !== acceptanceMd) errors.push('docs/v2/ACCEPTANCE.md out of sync');
  if (!fs.existsSync(gateJsonPath)) errors.push('docs/v2/release-gate.json missing');
  else if (fs.readFileSync(gateJsonPath, 'utf8') !== gateJsonText) errors.push('docs/v2/release-gate.json out of sync');
  if (errors.length) {
    for (const e of errors) console.error(`[v2-reports] ${e}`);
    process.exit(1);
  }
  console.log(`V2 reports verified: status=${release.status}`);
} else {
  fs.writeFileSync(outPath, acceptanceMd);
  fs.writeFileSync(gateJsonPath, gateJsonText);
  console.log(`Generated docs/v2/ACCEPTANCE.md & release-gate.json: status=${release.status}`);
}
