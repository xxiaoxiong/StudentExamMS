import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { computeSourceFingerprint, sha256File } from './lib/acceptance-gates.mjs';

const root = process.cwd();
const asarPath = path.join(root, 'out/study-track-win32-x64/resources/app.asar');
const setupCandidates = [
  path.join(root, 'out/make/squirrel.windows/x64', `StudyTrack-${JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version}-Setup.exe`)
];
const evidenceDir = path.join(root, 'docs/v2/evidence');
fs.mkdirSync(evidenceDir, { recursive: true });
const sourceFingerprintBefore = computeSourceFingerprint(root);
const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm';
const recordOnly = process.argv.includes('--record-only');
const previousEvidence = recordOnly && fs.existsSync(path.join(evidenceDir, 'v2-test-evidence.json'))
  ? JSON.parse(fs.readFileSync(path.join(evidenceDir, 'v2-test-evidence.json'), 'utf8')) : null;
const steps = recordOnly ? [] : [
  { name: 'typecheck', cmd: npmCmd, args: ['run', 'typecheck'] },
  { name: 'lint', cmd: npmCmd, args: ['run', 'lint'] },
  { name: 'unit', cmd: npmCmd, args: ['run', 'test'] },
  { name: 'integration', cmd: npmCmd, args: ['run', 'test:integration'] },
  { name: 'golden', cmd: npmCmd, args: ['run', 'test:golden'] },
  { name: 'package', cmd: npmCmd, args: ['run', 'package'] },
  { name: 'e2e', cmd: process.execPath, args: ['scripts/run-e2e.mjs'], env: { STUDYTRACK_SKIP_PACKAGE: '1' } },
  { name: 'layout', cmd: process.execPath, args: ['scripts/v2-capture-screenshots.mjs'] },
  { name: 'offline', cmd: process.execPath, args: ['scripts/v2-offline-sockets.mjs'] },
  { name: 'hygiene', cmd: process.execPath, args: ['scripts/v2-audit-package.mjs'] },
  { name: 'privacy', cmd: npmCmd, args: ['run', 'privacy:scan'] }
];
// V1 evidence is historical and read-only for V2: snapshot docs/execution before running legacy suites
// (golden/integration write V1 evidence files) and restore it afterwards so V1 artifacts stay byte-identical.
const v1Dir = path.join(root, 'docs/execution');
const v1Snap = fs.existsSync(v1Dir) ? fs.mkdtempSync(path.join(os.tmpdir(), 'st-v1-evidence-snap-')) : null;
if (v1Snap) fs.cpSync(v1Dir, v1Snap, { recursive: true });
const restoreV1 = () => {
  if (!v1Snap) return;
  try {
    fs.rmSync(v1Dir, { recursive: true, force: true });
    fs.cpSync(v1Snap, v1Dir, { recursive: true });
    fs.rmSync(v1Snap, { recursive: true, force: true });
  } catch { /* best-effort restore */ }
};
const results = [];
let failed = false;
for (const step of steps) {
  const t0 = Date.now();
  console.log(`\n=== [V2 verify] ${step.name}: ${step.cmd} ${step.args.join(' ')} ===`);
  const r = spawnSync(step.cmd, step.args, { cwd: root, stdio: 'inherit', env: { ...process.env, ...(step.env || {}) }, shell: process.platform === 'win32' && step.cmd.endsWith('.cmd') });
  const durationMs = Date.now() - t0;
  const exitCode = typeof r.status === 'number' ? r.status : 1;
  results.push({ name: step.name, command: `${step.cmd} ${step.args.join(' ')}`, exitCode, durationMs, status: exitCode === 0 ? 'PASS' : 'FAIL' });
  if (exitCode !== 0) { failed = true; console.error(`[V2 verify] step ${step.name} failed with exit ${exitCode}`); break; }
}
restoreV1();

const sourceFingerprint = computeSourceFingerprint(root);
const sourceStable = sourceFingerprint === sourceFingerprintBefore;
const previousFingerprint = previousEvidence?.sourceFingerprint || null;
const sameSourceAsPrevious = Boolean(previousEvidence && previousFingerprint === sourceFingerprint);
// Record-only mode reuses previously executed test results, but only if they were produced for the
// current source fingerprint; otherwise freshness must stay false so the release gate blocks.
const freshForCurrentSource = recordOnly
  ? Boolean(sameSourceAsPrevious && previousEvidence?.tests?.freshForCurrentSource)
  : sourceStable;
const getStep = (name) => {
  const fromRun = results.find((r) => r.name === name)?.status;
  if (fromRun) return fromRun;
  const fromPreviousCommands = previousEvidence?.commands?.find((c) => c.name === name)?.status;
  if (fromPreviousCommands) return fromPreviousCommands;
  return previousEvidence?.tests?.[name] || 'NOT_RUN';
};
const readJson = (p) => { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return null; } };
const offline = readJson(path.join(evidenceDir, 'offline-socket-check.json'));
const performance = readJson(path.join(evidenceDir, 'performance.json'));
const installer = readJson(path.join(evidenceDir, 'installer-report.json'));
const upgrade = readJson(path.join(evidenceDir, 'installer-upgrade-report.json'));
const layout = readJson(path.join(evidenceDir, 'layout-check.json'));
const asarSha = fs.existsSync(asarPath) ? sha256File(asarPath) : null;
const setupPath = setupCandidates.find((p) => fs.existsSync(p)) || null;
const setupSha = setupPath ? sha256File(setupPath) : null;

const evidence = {
  schemaVersion: 2,
  generatedAt: new Date().toISOString(),
  sourceFingerprint,
  sourceStableDuringVerification: recordOnly ? Boolean(sameSourceAsPrevious && previousEvidence?.sourceStableDuringVerification) : sourceStable,
  tests: {
    freshForCurrentSource,
    unit: getStep('unit'),
    integration: getStep('integration'),
    golden: getStep('golden'),
    e2e: getStep('e2e'),
    offline: getStep('offline') === 'PASS' && offline?.passed === true ? 'PASS' : (getStep('offline') === 'NOT_RUN' ? 'NOT_RUN' : 'FAIL'),
    privacy: getStep('privacy'),
    typecheck: getStep('typecheck'),
    lint: getStep('lint'),
    hygiene: getStep('hygiene'),
    layout: getStep('layout'),
    installedUpgrade: upgrade?.success === true && upgrade?.fromVersion === '1.0.1' && upgrade?.toVersion === '2.0.0' ? 'PASS' : 'NOT_RUN',
    offlineInstall: installer?.success === true ? 'PASS' : 'NOT_RUN',
    cleanVm: 'NOT_RUN'
  },
  cleanVmTested: false,
  commands: recordOnly ? (previousEvidence?.commands || []) : results,
  artifacts: {
    performanceBound: Boolean(performance?.operations?.length),
    layoutCheckBound: Boolean(layout?.passed),
    offlineAsarSha256: offline?.appAsarSha256 || null,
    installerReportSuccess: installer?.success === true,
    installerUpgradeSuccess: upgrade?.success === true
  },
  notes: [
    '所有测试结果由 scripts/v2-run-verification.mjs 在单一源码状态下按顺序真实执行并记录退出码。',
    'HISTORY_RELEASE_READY 还要求干净 Windows 目标机实测；本机有开发工具，cleanVm 保持 NOT_RUN / false，不冒充通过。',
    '真实批准模型验收未在本次无凭据环境执行；AI 运行时使用 fake-provider/fixture 安全回放与本地确定性验收，真实模型保持待补测。'
  ]
};

const packageBinding = {
  schemaVersion: 2,
  generatedAt: new Date().toISOString(),
  version: JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version,
  sourceFingerprint,
  built: fs.existsSync(asarPath),
  appAsarPath: 'out/study-track-win32-x64/resources/app.asar',
  appAsarSha256: asarSha,
  appAsarSizeBytes: fs.existsSync(asarPath) ? fs.statSync(asarPath).size : null,
  builtAt: fs.existsSync(asarPath) ? fs.statSync(asarPath).mtime.toISOString() : null,
  setupPath: setupPath ? path.relative(root, setupPath).replace(/\\/g, '/') : null,
  setupSha256: setupSha,
  boundToOfflineEvidence: Boolean(offline?.passed === true && asarSha && offline?.appAsarSha256 === asarSha && offline?.sourceFingerprint === sourceFingerprint),
  boundToCurrentSourceFingerprint: offline?.sourceFingerprint === sourceFingerprint,
  packageStep: getStep('package'),
  offlineStep: getStep('offline')
};
fs.writeFileSync(path.join(evidenceDir, 'v2-test-evidence.json'), JSON.stringify(evidence, null, 2) + '\n');
fs.writeFileSync(path.join(evidenceDir, 'package-binding.json'), JSON.stringify(packageBinding, null, 2) + '\n');
console.log('\n[V2 verify] wrote v2-test-evidence.json & package-binding.json');
console.log(JSON.stringify({ failed, tests: evidence.tests, asarSha: asarSha?.slice(0, 16), bound: packageBinding.boundToOfflineEvidence }, null, 2));

// Sync task markdown/evidence (only if ledger is final) and generate release acceptance reports.
const reports = spawnSync(process.execPath, ['scripts/generate-v2-reports.mjs'], { cwd: root, stdio: 'inherit' });
process.exit(failed || reports.status !== 0 ? 1 : 0);
