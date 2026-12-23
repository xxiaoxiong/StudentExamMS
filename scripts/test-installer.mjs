import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';

/**
 * Reproducible Windows Squirrel installer verification on this Windows machine.
 * Single invocation independently produces two non-overwriting reports:
 * 1. installer-report.json: clean install of target version, real paste commit (96 and true 0),
 *    process restart persistence, root stub double-click window, in-app backup + restore to new
 *    workspace on the INSTALLED binary, uninstall with data preservation.
 * 2. installer-upgrade-report.json (when a baseline version Setup is found in tmp/installers/ or --from given):
 *    clean install of baseline version, real paste commit, in-place Squirrel upgrade to target version,
 *    post-upgrade data persistence, uninstall with data preservation.
 *
 * Usage: node scripts/test-installer.mjs [--from <ver> --to <ver>] [--setup1 <path>] [--skip-upgrade]
 */
const require = createRequire(import.meta.url);
const { _electron } = require('playwright-core');

const root = process.cwd();
const args = process.argv.slice(2);
const val = (flag, def) => { const i = args.indexOf(flag); return i >= 0 ? args[i + 1] : def; };
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const toVersion = val('--to', pkg.version);
const setup1Explicit = val('--setup1', null);
const skipUpgrade = args.includes('--skip-upgrade');

const evidenceDir = path.join(root, 'docs/execution/evidence/installer');
fs.mkdirSync(evidenceDir, { recursive: true });
const freshReportPath = val('--out', path.join(evidenceDir, 'installer-report.json'));
const upgradeReportPath = val('--upgrade-out', path.join(evidenceDir, 'installer-upgrade-report.json'));

function sha256File(p) { return crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex'); }
function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

function runPs(command) {
  const wrapped = `[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; ${command}`;
  const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', wrapped], { encoding: 'utf8', windowsHide: true, timeout: 30_000 });
  return { status: r.status, stdout: (r.stdout || '').trim(), stderr: (r.stderr || '').trim() };
}

function runProcess(exe, argsArr, envExtra = {}, timeoutMs = 120_000) {
  return new Promise((resolve) => {
    const child = spawn(exe, argsArr, { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, ...envExtra } });
    let out = '', err = '';
    child.stdout.on('data', (d) => { out += d.toString(); if (out.length > 20000) out = out.slice(-20000); });
    child.stderr.on('data', (d) => { err += d.toString(); if (err.length > 20000) err = err.slice(-20000); });
    const timer = setTimeout(() => { try { child.kill(); } catch { /* ignore */ } }, timeoutMs);
    child.on('exit', (code) => { clearTimeout(timer); resolve({ code, out, err }); });
    child.on('error', (e) => { clearTimeout(timer); resolve({ code: -1, out, err: e.message }); });
  });
}

async function killInstalledAppProcesses(installDir) {
  const safePrefix = path.resolve(installDir).replace(/'/g, "''");
  runPs(`Get-CimInstance Win32_Process -Filter "Name='study-track.exe'" | Where-Object { $_.ExecutablePath -and $_.ExecutablePath.StartsWith('${safePrefix}', [System.StringComparison]::OrdinalIgnoreCase) } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }`);
  await sleep(1000);
}

async function launchInstalled(exePath, userDataDir) {
  const app = await _electron.launch({
    executablePath: exePath,
    args: [],
    env: { ...process.env, STUDYTRACK_USER_DATA: userDataDir },
    timeout: 90_000
  });
  // Intercept native file dialogs ONLY inside this test process so real saveToken/fileToken IPC flows run.
  await app.evaluate(({ dialog }) => {
    const g = globalThis;
    if (!g.__installerTestDialogQueue) {
      g.__installerTestDialogQueue = [];
      dialog.showOpenDialog = (async () => {
        const q = globalThis.__installerTestDialogQueue;
        const idx = q.findIndex((x) => x.kind === 'open');
        if (idx >= 0) return q.splice(idx, 1)[0].value;
        return { canceled: true, filePaths: [] };
      });
      dialog.showSaveDialog = (async () => {
        const q = globalThis.__installerTestDialogQueue;
        const idx = q.findIndex((x) => x.kind === 'save');
        if (idx >= 0) return q.splice(idx, 1)[0].value;
        return { canceled: true };
      });
    }
  });
  const win = await app.firstWindow({ timeout: 60_000 });
  await win.waitForFunction(() => Boolean(window.studyAPI), { timeout: 60_000 });
  return { app, win };
}

async function pushDialog(app, kind, value) {
  await app.evaluate(({ dialog: _dialog }, payload) => {
    const g = globalThis;
    const q = g.__installerTestDialogQueue || [];
    q.push(payload);
    g.__installerTestDialogQueue = q;
    void _dialog;
  }, { kind, value });
}

async function seedAndCommitPaste(win) {
  return win.evaluate(async () => {
    const unwrap = (r) => {
      if (!r || !r.ok) throw new Error(`${r?.error?.code || 'ERR'}: ${r?.error?.message || 'IPC失败'}`);
      return r.data;
    };
    const api = window.studyAPI;
    const init = unwrap(await api.system.initialize());
    let rev = Number(init.dataRevision);

    const cls = unwrap(await api.classes.create({ data: { schoolName: '安装验证中学', academicYear: '2026', grade: '高二', classCode: '03', name: '安装验证三班', selectionGroup: '历政地' }, guard: { expectedRevision: rev } }));
    const init2 = unwrap(await api.system.initialize());
    rev = Number(init2.dataRevision);
    const ex1 = unwrap(await api.exams.create({
      data: {
        name: '安装验证第一次考试', examDate: '2026-10-10',
        subjects: [{ subjectCode: 'math', maxRawU: 1500000 }],
        metrics: [{ metricCode: 'subject:math:raw', kind: 'SUBJECT', scoreBasis: 'RAW', maxU: 1500000, subjectCode: 'math', displayName: '数学原始分' }],
        cohorts: [{ scopeType: 'SCHOOL', scopeLabel: '校名次', populationKey: 'SCHOOL:verify' }]
      },
      guard: { expectedRevision: rev }
    }));

    const pasteText = '姓名,数学\n安装验证学生甲,96\n安装验证学生乙,0\n';
    const mapping = {
      schemaVersion: 1, adapterId: 'mapped.generic.v1', adapterVersion: '1.0.0', fileKind: 'SCORES',
      sheetSelectors: [{ sheetName: '批量粘贴', headerRows: [0] }], headerRows: [0],
      bindings: [
        { columnIndex: 0, headerPath: ['姓名'], target: 'student.name', semantic: {}, required: true },
        { columnIndex: 1, headerPath: ['数学'], target: 'score', semantic: { subjectCode: 'math', scoreBasis: 'RAW', kind: 'SUBJECT', maxScore: '150' }, required: true }
      ],
      options: { scoreBasisDefault: 'RAW' }
    };
    const paste = unwrap(await api.imports.paste({ target: { kind: 'EXAM', examId: ex1.item.id }, mapping, text: pasteText }));
    const jobId = paste.jobId;

    let preview = null;
    const tryResolve = async (resolutions) => {
      try { await api.imports.resolve({ jobId, resolutions }); } catch { /* group not applicable */ }
    };
    for (let round = 0; round < 12; round++) {
      preview = unwrap(await api.imports.preview({ jobId }));
      if (!preview.resolutionsRequired && preview.issueCounts.blocker === 0) break;
      await tryResolve([{ group: 'ALL_OTHER_BASIS', action: 'confirmBasis', scoreBasis: 'RAW', reason: '确认原始分口径' }]);
      await tryResolve([{ group: 'ALL_SINGLE_CANDIDATE_NAMES', action: 'link', reason: '确认唯一身份关联' }]);
      await tryResolve([{ group: 'ALL_NEW_PEOPLE', action: 'create', reason: '确认新建安装验证档案' }]);
      const unresolved = unwrap(await api.imports.getPage({ jobId, kind: 'unresolved', page: 1, pageSize: 100 }));
      for (const u of unresolved.items || []) {
        const cid = u.candidateId || u.repCandidateId || (u.candidateIds && u.candidateIds[0]);
        const sids = u.suggestedStudentIds || u.studentIds || [];
        if (!cid) continue;
        if (!u.ambiguous && !u.hasBlockingConflict && sids.length === 1) await tryResolve([{ candidateId: cid, action: 'link', studentId: sids[0], reason: '核对后关联' }]);
        else if (!u.hasBlockingConflict) await tryResolve([{ candidateId: cid, action: 'create', reason: '核对后新建独立档案' }]);
      }
    }
    if (!preview || preview.resolutionsRequired || preview.issueCounts.blocker > 0) {
      throw new Error('Installed paste preview still blocked: ' + JSON.stringify(preview && preview.issueCounts));
    }
    const commit = unwrap(await api.imports.commit({ jobId, previewToken: preview.previewToken, expectedRevision: preview.baseRevision, confirmation: true }));
    return { batchId: commit.batchId, examId: ex1.item.id, classId: cls.item.id, pasteJobId: jobId };
  });
}

async function readVerificationFacts(win) {
  return win.evaluate(async () => {
    const unwrap = (r) => { if (!r || !r.ok) throw new Error(`${r?.error?.code}: ${r?.error?.message}`); return r.data; };
    const api = window.studyAPI;
    unwrap(await api.system.initialize());
    const stuA = unwrap(await api.students.list({ filter: { search: '安装验证学生甲' }, page: 1, pageSize: 10 }));
    const stuB = unwrap(await api.students.list({ filter: { search: '安装验证学生乙' }, page: 1, pageSize: 10 }));
    const mathOf = async (id) => {
      const prof = unwrap(await api.analysis.studentProfile({ studentId: id }));
      const out = [];
      for (const rec of prof.records || []) {
        for (const s of rec.scores || []) {
          if (String(s.metricCode || '').includes('math')) out.push({ examId: rec.examId, pointsU: s.pointsU, valueStatus: s.valueStatus });
        }
      }
      return out;
    };
    return {
      foundA: stuA.total, foundB: stuB.total,
      mathA: stuA.items.length ? await mathOf(stuA.items[0].id) : [],
      mathB: stuB.items.length ? await mathOf(stuB.items[0].id) : []
    };
  });
}

function assertFactsPreserved(facts, stage) {
  const okA = facts.foundA >= 1 && facts.mathA.some((s) => s.pointsU === 960000 && s.valueStatus === 'VALID');
  const okB = facts.foundB >= 1 && facts.mathB.some((s) => s.pointsU === 0 && s.valueStatus === 'VALID');
  if (!okA || !okB) throw new Error(`Fact persistence failed at ${stage}: ${JSON.stringify(facts)}`);
}

function findVersionedExe(installDir, version) {
  const p = path.join(installDir, `app-${version}`, 'study-track.exe');
  if (!fs.existsSync(p)) throw new Error(`Versioned installed executable missing: ${p} (Squirrel version folder mismatch)`);
  return p;
}

async function verifyStubDoubleClickLaunch(installDir, userDataDir) {
  const rootStub = path.join(installDir, 'study-track.exe');
  await killInstalledAppProcesses(installDir);
  const child = spawn(rootStub, [], { env: { ...process.env, STUDYTRACK_USER_DATA: userDataDir }, windowsHide: false, stdio: 'ignore' });
  child.on('error', () => undefined);
  let foundWindow = false;
  const t0 = Date.now();
  try {
    for (let i = 0; i < 30 && Date.now() - t0 < 30_000; i++) {
      await sleep(1000);
      const r = runPs(`Get-Process study-track -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne 0 -and $_.MainWindowTitle -match '学业|study' } | Measure-Object | Select-Object -ExpandProperty Count`);
      if (Number(r.stdout) >= 1) { foundWindow = true; break; }
    }
  } finally {
    await killInstalledAppProcesses(installDir);
    try { child.kill(); } catch { /* already exited */ }
    await sleep(800);
  }
  if (!foundWindow) throw new Error('Squirrel root stub double-click launch did not open a visible main window within 30s');
  return { stubExe: rootStub, doubleClickVisibleWindow: foundWindow, launchMs: Date.now() - t0 };
}

async function driveInstalledApp(installDir, version, userDataDir, label, evidence, seedFirst) {
  const exePath = findVersionedExe(installDir, version);
  const report = { label, expectedVersion: version, exePath: path.resolve(exePath), coldStartMs: 0 };
  let app = null;
  try {
    const started = Date.now();
    const launched = await launchInstalled(exePath, userDataDir);
    app = launched.app;
    const win = launched.win;
    report.coldStartMs = Date.now() - started;
    report.appVersionFromElectron = await app.evaluate(({ app: ea }) => ea.getVersion());
    if (report.appVersionFromElectron !== version) throw new Error(`Installed exe version mismatch: expected ${version}, got ${report.appVersionFromElectron}`);

    report.security = await win.evaluate(() => ({
      hasStudyApi: Boolean(window.studyAPI),
      nodeRequire: typeof window.require,
      nodeProcess: typeof window.process
    }));
    if (report.security.nodeRequire !== 'undefined' || report.security.nodeProcess !== 'undefined') throw new Error('Renderer has Node access!');

    if (seedFirst) report.seeded = await seedAndCommitPaste(win);
    report.facts = await readVerificationFacts(win);
    assertFactsPreserved(report.facts, label);

    await win.evaluate(() => { window.location.hash = '#/dashboard'; });
    await win.waitForTimeout(1200);
    const bodyText = await win.locator('body').innerText();
    report.uiRendered = bodyText.includes('学业') || bodyText.includes('工作台');
    if (!report.uiRendered) throw new Error('Installed app UI did not render expected shell text');
    const shot = path.join(evidenceDir, `installed-${label}.png`);
    await win.screenshot({ path: shot, timeout: 20_000 });
    report.screenshot = path.relative(root, shot).replace(/\\/g, '/');
    report.screenshotBytes = fs.statSync(shot).size;
    evidence.push(report);
    return report;
  } finally {
    try { if (app) await app.close(); } catch { /* ignore */ }
    await killInstalledAppProcesses(installDir);
  }
}

async function verifyBackupRestoreOnInstalled(installDir, version, userDataDir) {
  const exePath = findVersionedExe(installDir, version);
  const backupFile = path.join(userDataDir, 'installer-verify-backup.studybackup');
  let app = null;
  try {
    const launched = await launchInstalled(exePath, userDataDir);
    app = launched.app;
    const win = launched.win;
    const settingsFile = path.join(userDataDir, 'app-settings.json');
    const prevWorkspaceId = JSON.parse(fs.readFileSync(settingsFile, 'utf8')).currentWorkspaceId;

    await pushDialog(app, 'save', { canceled: false, filePath: backupFile });
    await pushDialog(app, 'open', { canceled: false, filePaths: [backupFile] });
    const restored = await win.evaluate(async () => {
      const unwrap = (r) => { if (!r || !r.ok) throw new Error(`${r?.error?.code}: ${r?.error?.message}`); return r.data; };
      const api = window.studyAPI;
      const s = unwrap(await api.system.selectSavePath({ kind: 'BACKUP', suggestedName: 'installer-verify-backup.studybackup' }));
      const init = unwrap(await api.system.initialize());
      const b = unwrap(await api.system.backupCreate({
        saveToken: s.saveToken,
        options: { includeConversations: false, includeReports: false },
        confirmUnencrypted: true,
        guard: { expectedRevision: init.dataRevision, reason: '安装包实测备份' }
      }));
      const sel = unwrap(await api.system.selectBackupFile({}));
      const prev = unwrap(await api.system.restorePreview({ fileToken: sel.fileToken }));
      const init2 = unwrap(await api.system.initialize());
      const r = unwrap(await api.system.restore({
        previewToken: prev.previewToken,
        mode: 'NEW_WORKSPACE',
        confirmText: '确认恢复',
        guard: { expectedRevision: init2.dataRevision, reason: '安装包实测恢复到独立工作区' }
      }));
      return { backupData: b, switched: r.switched, restoredWorkspaceId: r.workspaceId || null };
    });
    await win.reload();
    await win.waitForFunction(() => Boolean(window.studyAPI), { timeout: 60_000 });
    const factsAfterRestore = await readVerificationFacts(win);
    assertFactsPreserved(factsAfterRestore, 'after-restore-new-workspace');

    const newWorkspaceId = JSON.parse(fs.readFileSync(settingsFile, 'utf8')).currentWorkspaceId;
    const originalWorkspacePreservedOnDisk = fs.existsSync(path.join(userDataDir, 'workspaces', prevWorkspaceId, 'academic.sqlite'));
    const backupBytes = fs.existsSync(backupFile) ? fs.statSync(backupFile).size : 0;
    const passed = Boolean(
      restored.switched === true
      && newWorkspaceId !== prevWorkspaceId
      && originalWorkspacePreservedOnDisk
      && backupBytes > 1000
    );
    if (!passed) throw new Error('Installed backup/restore verification failed: ' + JSON.stringify({ restored, newWorkspaceId, prevWorkspaceId, backupBytes }));
    return {
      passed,
      backupFileBytes: backupBytes,
      backupFileSha256: sha256File(backupFile),
      previousWorkspaceId: prevWorkspaceId,
      restoredWorkspaceId: newWorkspaceId,
      switched: restored.switched,
      originalWorkspacePreservedOnDisk,
      factsAfterRestore
    };
  } finally {
    try { if (app) await app.close(); } catch { /* ignore */ }
    await killInstalledAppProcesses(installDir);
  }
}

function verifySqliteViaElectronAbi(dbFile) {
  const electronExe = path.join(root, 'node_modules/electron/dist/electron.exe');
  const probeJs = `
    const Database = require(${JSON.stringify(path.join(root, 'node_modules/better-sqlite3'))});
    const db = new Database(process.argv[1], { readonly: true, fileMustExist: true });
    const students = db.prepare("SELECT COUNT(*) c FROM student").get().c;
    const valid96 = db.prepare("SELECT COUNT(*) c FROM score_fact WHERE points_u=960000 AND value_status='VALID' AND active=1").get().c;
    const validZero = db.prepare("SELECT COUNT(*) c FROM score_fact WHERE points_u=0 AND value_status='VALID' AND active=1").get().c;
    db.close();
    process.stdout.write(JSON.stringify({ students, valid96, validZero }));
  `;
  const r = spawnSync(electronExe, ['-e', probeJs, dbFile], { env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }, encoding: 'utf8', timeout: 60_000 });
  if (r.status !== 0) throw new Error('Electron ABI SQLite verification failed: ' + (r.stderr || r.stdout));
  return JSON.parse((r.stdout || '').trim().split(/\r?\n/).pop());
}

function newBaseReport(mode, installDir) {
  return {
    mode,
    startedAt: new Date().toISOString(),
    os: runPs('(Get-CimInstance Win32_OperatingSystem).Caption + " " + (Get-CimInstance Win32_OperatingSystem).Version').stdout,
    arch: process.arch,
    installDir,
    note: '在真实 Windows 11 x64 设备上以隔离 userData 执行真实 Squirrel Setup 安装、粘贴成绩提交、重启持久化与卸载数据保留测试；非全新干净 OS 虚拟机。',
    runs: [],
    artifacts: [],
    success: false
  };
}

async function cleanInstallEnvironment(installDir) {
  const updateExe = path.join(installDir, 'Update.exe');
  if (fs.existsSync(updateExe)) {
    await runProcess(updateExe, ['--uninstall'], {}, 60_000);
    await killInstalledAppProcesses(installDir);
    await sleep(2500);
  }
  try { fs.rmSync(installDir, { recursive: true, force: true, maxRetries: 5 }); } catch { /* Squirrel temp cleanup */ }
  await sleep(500);
}

function runSetup(setupPath) {
  return runProcess(setupPath, ['--silent'], {}, 180_000);
}

async function uninstallAndCheck(report, installDir, userDataDir, pkgName) {
  const settingsPath = path.join(userDataDir, 'app-settings.json');
  const currentWorkspaceId = JSON.parse(fs.readFileSync(settingsPath, 'utf8')).currentWorkspaceId;
  const dbFile = path.join(userDataDir, 'workspaces', currentWorkspaceId, 'academic.sqlite');
  const rootStub = path.join(installDir, `${pkgName}.exe`);
  const updateExe = path.join(installDir, 'Update.exe');

  const u = await runProcess(updateExe, ['--uninstall'], { STUDYTRACK_USER_DATA: userDataDir }, 90_000);
  await killInstalledAppProcesses(installDir);
  await sleep(4000);

  const preservedFacts = fs.existsSync(dbFile) ? verifySqliteViaElectronAbi(dbFile) : null;
  report.uninstall = {
    exitCode: u.code,
    rootStubStillPresent: fs.existsSync(rootStub),
    updateExeStillPresent: fs.existsSync(updateExe),
    userDataDirectoryPreserved: fs.existsSync(userDataDir),
    databaseFilePreserved: fs.existsSync(dbFile),
    preservedFacts
  };
  try {
    fs.rmSync(userDataDir, { recursive: true, force: true, maxRetries: 5 });
  } catch { /* ignore cleanup */ }
  report.userDataDirRemovedAfterTestByScript = !fs.existsSync(userDataDir);
  report.uninstall.preservedFactsBeforeCleanup = preservedFacts;
}

async function runFreshPhase(version, setupPath, installDir) {
  await cleanInstallEnvironment(installDir);
  const report = newBaseReport('fresh-install', installDir);
  report.testedFinalVersion = version;
  report.artifacts.push({ version, path: path.relative(root, setupPath).replace(/\\/g, '/'), sha256: sha256File(setupPath), sizeBytes: fs.statSync(setupPath).size });
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'st-install-fresh-ud-'));

  try {
    const s1 = await runSetup(setupPath);
    await killInstalledAppProcesses(installDir);
    await sleep(2000);
    const rootStub = path.join(installDir, `${pkg.name}.exe`);
    if (!fs.existsSync(rootStub) || !fs.existsSync(path.join(installDir, 'Update.exe'))) {
      throw new Error(`Squirrel install failed under ${installDir}; exit=${s1.code} err=${s1.err.slice(0, 300)}`);
    }
    await driveInstalledApp(installDir, version, userDataDir, 'install-initial-and-restart', report.runs, true);
    report.stubDoubleClick = await verifyStubDoubleClickLaunch(installDir, userDataDir);
    await driveInstalledApp(installDir, version, userDataDir, 'restart-persistence', report.runs, false);
    report.backupRestore = await verifyBackupRestoreOnInstalled(installDir, version, userDataDir);
    await uninstallAndCheck(report, installDir, userDataDir, pkg.name);

    report.success = Boolean(
      report.stubDoubleClick?.doubleClickVisibleWindow === true
      && report.runs.length === 2
      && report.runs.every((r) => r.uiRendered === true && r.screenshotBytes > 0 && r.appVersionFromElectron === version && r.security?.nodeRequire === 'undefined')
      && report.backupRestore?.passed === true
      && report.uninstall.userDataDirectoryPreserved
      && report.uninstall.databaseFilePreserved
      && report.uninstall.rootStubStillPresent === false
      && report.uninstall.preservedFactsBeforeCleanup
      && report.uninstall.preservedFactsBeforeCleanup.valid96 >= 1
      && report.uninstall.preservedFactsBeforeCleanup.validZero >= 1
    );
  } catch (err) {
    report.error = err instanceof Error ? err.message : String(err);
    report.success = false;
  }
  report.finishedAt = new Date().toISOString();
  fs.writeFileSync(freshReportPath, JSON.stringify(report, null, 2) + '\n');
  console.log(`Fresh install phase (v${version}): success=${report.success}, error=${report.error || 'none'}`);
  return report;
}

async function runUpgradePhase(fromVersion, toVersion, setup1, setup2, installDir) {
  await cleanInstallEnvironment(installDir);
  const report = newBaseReport('upgrade', installDir);
  report.fromVersion = fromVersion;
  report.toVersion = toVersion;
  report.testedFinalVersion = toVersion;
  report.artifacts.push({ version: fromVersion, path: path.relative(root, setup1).replace(/\\/g, '/'), sha256: sha256File(setup1), sizeBytes: fs.statSync(setup1).size });
  report.artifacts.push({ version: toVersion, path: path.relative(root, setup2).replace(/\\/g, '/'), sha256: sha256File(setup2), sizeBytes: fs.statSync(setup2).size });
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'st-install-upg-ud-'));

  try {
    await runSetup(setup1);
    await killInstalledAppProcesses(installDir);
    await sleep(2000);
    const rootStub = path.join(installDir, `${pkg.name}.exe`);
    await driveInstalledApp(installDir, fromVersion, userDataDir, 'install-initial-and-restart', report.runs, true);
    await driveInstalledApp(installDir, fromVersion, userDataDir, 'restart-persistence', report.runs, false);

    const s2 = await runSetup(setup2);
    await killInstalledAppProcesses(installDir);
    await sleep(2500);
    if (!fs.existsSync(rootStub)) throw new Error('Upgrade removed root stub unexpectedly: ' + s2.err);
    await driveInstalledApp(installDir, toVersion, userDataDir, `after-upgrade-${toVersion}`, report.runs, false);
    const versionDirs = fs.readdirSync(installDir).filter((d) => d.startsWith('app-')).sort();
    report.upgrade = { fromVersion, toVersion, versionDirs, setupExitCode: s2.code, dataPreserved: true };
    report.stubDoubleClick = await verifyStubDoubleClickLaunch(installDir, userDataDir);
    await uninstallAndCheck(report, installDir, userDataDir, pkg.name);

    report.success = Boolean(
      report.upgrade.setupExitCode === 0
      && report.stubDoubleClick?.doubleClickVisibleWindow === true
      && report.runs.length === 3
      && report.runs.every((r) => r.uiRendered === true && r.screenshotBytes > 0)
      && report.uninstall.userDataDirectoryPreserved
      && report.uninstall.databaseFilePreserved
      && report.uninstall.preservedFactsBeforeCleanup?.valid96 >= 1
      && report.uninstall.preservedFactsBeforeCleanup?.validZero >= 1
    );
  } catch (err) {
    report.error = err instanceof Error ? err.message : String(err);
    report.success = false;
  }
  report.finishedAt = new Date().toISOString();
  fs.writeFileSync(upgradeReportPath, JSON.stringify(report, null, 2) + '\n');
  console.log(`Upgrade phase (${fromVersion} -> ${toVersion}): success=${report.success}, error=${report.error || 'none'}`);
  return report;
}

function findBaselineSetup(fromVersion) {
  const dirs = [path.join(root, 'tmp/installers'), path.join(root, 'out/tmp/installers')];
  for (const dir of dirs) {
    const p = path.join(dir, `StudyTrack-${fromVersion}-Setup.exe`);
    if (fs.existsSync(p)) return p;
  }
  return null;
}

function discoverBaselineFromVersion() {
  const explicitFrom = val('--from', null);
  if (explicitFrom) return explicitFrom;
  const found = [];
  for (const sub of ['tmp/installers', 'out/tmp/installers']) {
    const dir = path.join(root, sub);
    if (!fs.existsSync(dir)) continue;
    for (const f of fs.readdirSync(dir)) {
      const m = f.match(/^StudyTrack-(\d+\.\d+\.\d+)-Setup\.exe$/);
      if (m && m[1] !== toVersion) found.push(m[1]);
    }
  }
  const candidates = [...new Set(found)].sort((a, b) => {
    const pa = a.split('.').map(Number), pb = b.split('.').map(Number);
    return (pb[0] - pa[0]) || (pb[1] - pa[1]) || (pb[2] - pa[2]);
  });
  return candidates[0] || null;
}

async function main() {
  if (process.platform !== 'win32') throw new Error('Installer verification requires real Windows');
  const installDir = path.join(process.env.LOCALAPPDATA || path.join(process.env.USERPROFILE, 'AppData/Local'), pkg.name);
  const setupDir = path.join(root, 'out/make/squirrel.windows/x64');
  const setupTarget = path.join(setupDir, `StudyTrack-${toVersion}-Setup.exe`);
  if (!fs.existsSync(setupTarget)) throw new Error(`Target Setup.exe not found: ${setupTarget} (run npm run make first)`);

  const fresh = await runFreshPhase(toVersion, setupTarget, installDir);

  let upgrade = null;
  const fromVersion = discoverBaselineFromVersion();
  if (!skipUpgrade) {
    const setup1 = setup1Explicit && fs.existsSync(setup1Explicit)
      ? path.resolve(setup1Explicit)
      : (fromVersion ? findBaselineSetup(fromVersion) : null);
    if (fromVersion && fromVersion !== toVersion && setup1) {
      upgrade = await runUpgradePhase(fromVersion, toVersion, setup1, setupTarget, installDir);
    } else {
      const reason = !fromVersion
        ? '未找到基线版本 Setup（检查 tmp/installers 或 out/tmp/installers，或用 --from/--setup1 指定）'
        : `基线 Setup 不存在或版本与目标相同（from=${fromVersion}, to=${toVersion}）`;
      fs.writeFileSync(upgradeReportPath, JSON.stringify({ success: false, skipped: true, reason, fromVersion, toVersion, generatedAt: new Date().toISOString() }, null, 2) + '\n', 'utf8');
      console.error(`Upgrade phase not executed: ${reason}（如需显式跳过请传 --skip-upgrade；绝不保留旧升级报告冒充通过）`);
    }
  }

  await cleanInstallEnvironment(installDir);
  const summary = { freshSuccess: fresh.success, upgradeSuccess: upgrade ? upgrade.success : null, allPassed: fresh.success && (skipUpgrade || (upgrade && upgrade.success === true)) };
  console.log(JSON.stringify(summary, null, 2));
  if (!summary.allPassed) process.exit(1);
}

main().catch((err) => { console.error('Installer test failed:', err.message); process.exit(1); });
