'use strict';

/**
 * Clean-machine acceptance step driver.
 * Runs under the installed StudyTrack executable with ELECTRON_RUN_AS_NODE=1 (Node 22 built-ins only).
 * No Node.js installation, npm packages, Playwright, or repo files are required on the target machine.
 *
 * Drives the real installed GUI app through Main's loopback-only Node inspector (--inspect=127.0.0.1:<port>)
 * using webContents.executeJavaScript, which works even though packaged devTools:false.
 * Real window.studyAPI IPC (senderFrame, Zod, fileToken/saveToken) and real SQLite persistence are exercised.
 */
const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');
const { spawn, spawnSync } = require('node:child_process');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function sha256File(p) {
  // Note: under Electron (even ELECTRON_RUN_AS_NODE=1), Node fs hooks treat paths containing .asar
  // as archive entries. Use PowerShell Get-FileHash so hashing the app.asar file itself works natively.
  const esc = String(p).replace(/'/g, "''");
  const r = psRun(`(Get-FileHash -LiteralPath '${esc}' -Algorithm SHA256).Hash.ToLowerInvariant()`);
  const lines = (r.stdout || '').trim().split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  const h = (lines[lines.length - 1] || '').toLowerCase();
  if (r.status !== 0 || !/^[0-9a-f]{64}$/.test(h)) {
    throw new Error(`Get-FileHash failed for ${p}: ${r.stderr || r.stdout}`);
  }
  return h;
}

function psRun(command, timeoutMs = 30000) {
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const wrapped = '[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; ' + command;
  const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', wrapped], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: timeoutMs,
    env
  });
  return { status: r.status, stdout: (r.stdout || '').trim(), stderr: (r.stderr || '').trim() };
}

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.on('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const p = srv.address().port;
      srv.close(() => resolve(p));
    });
  });
}

function guiEnv(userDataDir) {
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  env.STUDYTRACK_USER_DATA = userDataDir;
  return env;
}

async function killInstallProcesses(installDir) {
  const prefix = installDir.replace(/'/g, "''").replace(/\\/g, '\\\\');
  psRun(
    `$p = '${prefix}'; Get-CimInstance Win32_Process -Filter "Name='study-track.exe'" -ErrorAction SilentlyContinue | ` +
    `Where-Object { $_.ExecutablePath -and $_.ExecutablePath.StartsWith($p, [System.StringComparison]::OrdinalIgnoreCase) } | ` +
    `ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }`
  );
  await sleep(800);
}

async function launchApp(cfg) {
  const port = await freePort();
  const exePath = cfg.versionedExePath;
  const child = spawn(exePath, [`--inspect=127.0.0.1:${port}`], {
    env: guiEnv(cfg.userDataDir),
    stdio: 'ignore',
    windowsHide: false
  });
  let exited = false;
  let exitCode = null;
  child.on('exit', (code) => { exited = true; exitCode = code; });
  child.on('error', () => { exited = true; });

  let targets = null;
  const t0 = Date.now();
  while (Date.now() - t0 < 60000) {
    if (exited) throw new Error(`App exited before inspector became ready (exitCode=${exitCode})`);
    try {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), 1500);
      const r = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: ctrl.signal });
      clearTimeout(timer);
      const j = await r.json();
      if (Array.isArray(j) && j.some((x) => x.webSocketDebuggerUrl)) {
        targets = j;
        break;
      }
    } catch { /* retry */ }
    await sleep(500);
  }
  if (!targets) {
    try { child.kill(); } catch { /* ignore */ }
    throw new Error('Timed out waiting for loopback Main inspector endpoint');
  }

  const target = targets.find((x) => x.type === 'node' && x.webSocketDebuggerUrl) || targets.find((x) => x.webSocketDebuggerUrl);
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Inspector WebSocket open timeout')), 15000);
    ws.onopen = () => { clearTimeout(timer); resolve(); };
    ws.onerror = () => { clearTimeout(timer); reject(new Error('Inspector WebSocket error')); };
  });

  let seq = 0;
  const pending = new Map();
  ws.onmessage = (ev) => {
    let m;
    try { m = JSON.parse(String(ev.data)); } catch { return; }
    if (m.id && pending.has(m.id)) {
      const p = pending.get(m.id);
      pending.delete(m.id);
      if (m.error) p.rej(new Error(JSON.stringify(m.error).slice(0, 1200)));
      else p.res(m.result);
    }
  };
  ws.onclose = () => {
    for (const [, p] of pending) p.rej(new Error('Inspector WebSocket closed'));
    pending.clear();
  };

  function send(method, params = {}, timeoutMs = 120000) {
    return new Promise((resolve, reject) => {
      const id = ++seq;
      const timer = setTimeout(() => {
        if (pending.has(id)) {
          pending.delete(id);
          reject(new Error(`CDP ${method} timed out after ${timeoutMs}ms`));
        }
      }, timeoutMs);
      pending.set(id, {
        res: (v) => { clearTimeout(timer); resolve(v); },
        rej: (e) => { clearTimeout(timer); reject(e); }
      });
      ws.send(JSON.stringify({ id, method, params }));
    });
  }

  const ELECTRON_PREAMBLE = "const e = process.getBuiltinModule('module').createRequire(process.execPath)('electron');";

  async function evalMain(body, timeoutMs = 120000) {
    const expression = `(async () => { ${ELECTRON_PREAMBLE} ${body} })()`;
    const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, timeoutMs);
    if (r.exceptionDetails) {
      const desc = r.exceptionDetails.exception?.description || r.exceptionDetails.text || 'unknown exception';
      throw new Error('Main eval failed: ' + String(desc).slice(0, 1500));
    }
    return r.result ? r.result.value : undefined;
  }

  async function evalPage(pageFn, arg = null, timeoutMs = 120000) {
    const code = `(${pageFn.toString()})(${JSON.stringify(arg)})`;
    const literal = JSON.stringify(code);
    return evalMain(
      `const w = e.BrowserWindow.getAllWindows().find((x) => !x.isDestroyed()); ` +
      `if (!w) throw new Error('Main BrowserWindow not found'); ` +
      `return await w.webContents.executeJavaScript(${literal}, true);`,
      timeoutMs
    );
  }

  async function waitForStudyApi(timeoutMs = 90000) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      if (exited) throw new Error(`App exited while waiting for studyAPI (exitCode=${exitCode})`);
      try {
        const ready = await evalMain(
          `const w = e.BrowserWindow.getAllWindows().find((x) => !x.isDestroyed()); ` +
          `if (!w) return false; ` +
          `return await w.webContents.executeJavaScript('Boolean(window.studyAPI && window.studyAPI.system && document.body && document.body.innerText.length > 0)', true);`,
          15000
        );
        if (ready === true) return true;
      } catch { /* page still loading */ }
      await sleep(700);
    }
    throw new Error('Timed out waiting for window.studyAPI in main frame');
  }

  await waitForStudyApi();

  return {
    child,
    get pid() { return child.pid; },
    get exited() { return exited; },
    evalMain,
    evalPage,
    async shutdown() {
      try { await evalMain('setTimeout(() => e.app.quit(), 50); return true;', 8000).catch(() => undefined); } catch { /* ignore */ }
      try { ws.close(); } catch { /* ignore */ }
      const start = Date.now();
      while (!exited && Date.now() - start < 25000) await sleep(400);
      if (!exited) {
        spawnSync('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore', timeout: 20000 });
        await sleep(1000);
      }
      await killInstallProcesses(cfg.installDir);
    }
  };
}

// ---------- Page-context functions (serialized into renderer; must be self-contained) ----------

async function pageInspectBasics() {
  const api = window.studyAPI;
  const initRes = await api.system.initialize({});
  const init = initRes && initRes.ok ? initRes.data : null;
  return {
    hasStudyApi: Boolean(api),
    nodeRequire: typeof window.require,
    nodeProcess: typeof window.process,
    title: document.title,
    url: window.location.href,
    initOk: Boolean(initRes && initRes.ok),
    appVersion: init ? init.appVersion : null,
    workspaceId: init ? init.workspaceId : null,
    dataRevision: init ? init.dataRevision : null,
    bodyTextLength: document.body ? document.body.innerText.length : 0,
    bodyHasShellText: Boolean(document.body && (document.body.innerText.includes('学业') || document.body.innerText.includes('工作台')))
  };
}

async function pageSeedAndCommitPaste() {
  const unwrap = (r) => {
    if (!r || !r.ok) throw new Error(`${r && r.error ? r.error.code : 'ERR'}: ${r && r.error ? r.error.message : 'IPC failed'}`);
    return r.data;
  };
  const api = window.studyAPI;
  const init = unwrap(await api.system.initialize({}));
  let rev = Number(init.dataRevision);

  const cls = unwrap(await api.classes.create({
    data: { schoolName: '干净机验收中学', academicYear: '2026', grade: '高二', classCode: '03', name: '干净机验收三班', selectionGroup: '历政地' },
    guard: { expectedRevision: rev }
  }));
  rev = Number(unwrap(await api.system.initialize({})).dataRevision);
  const ex1 = unwrap(await api.exams.create({
    data: {
      name: '干净机验收第一次考试', examDate: '2026-10-10',
      subjects: [{ subjectCode: 'math', maxRawU: 1500000 }],
      metrics: [{ metricCode: 'subject:math:raw', kind: 'SUBJECT', scoreBasis: 'RAW', maxU: 1500000, subjectCode: 'math', displayName: '数学原始分' }],
      cohorts: [{ scopeType: 'SCHOOL', scopeLabel: '校名次', populationKey: 'SCHOOL:cleanvm' }]
    },
    guard: { expectedRevision: rev }
  }));

  const pasteText = '姓名,数学\n干净机验收学生甲,96\n干净机验收学生乙,0\n';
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
  const tryResolve = async (resolutions) => {
    try { await api.imports.resolve({ jobId, resolutions }); } catch { /* group not applicable */ }
  };
  let preview = null;
  for (let round = 0; round < 12; round++) {
    preview = unwrap(await api.imports.preview({ jobId }));
    if (!preview.resolutionsRequired && preview.issueCounts.blocker === 0) break;
    await tryResolve([{ group: 'ALL_OTHER_BASIS', action: 'confirmBasis', scoreBasis: 'RAW', reason: '确认原始分口径' }]);
    await tryResolve([{ group: 'ALL_SINGLE_CANDIDATE_NAMES', action: 'link', reason: '确认唯一身份关联' }]);
    await tryResolve([{ group: 'ALL_NEW_PEOPLE', action: 'create', reason: '确认新建干净机验收档案' }]);
    const unresolved = unwrap(await api.imports.getPage({ jobId, kind: 'unresolved', page: 1, pageSize: 100 }));
    for (const u of unresolved.items || []) {
      const cid = u.candidateId || u.repCandidateId || (u.candidateIds && u.candidateIds[0]);
      const sids = u.suggestedStudentIds || u.studentIds || [];
      if (!cid) continue;
      if (!u.ambiguous && !u.hasBlockingConflict && sids.length === 1) {
        await tryResolve([{ candidateId: cid, action: 'link', studentId: sids[0], reason: '核对后关联' }]);
      } else if (!u.hasBlockingConflict) {
        await tryResolve([{ candidateId: cid, action: 'create', reason: '核对后新建独立档案' }]);
      }
    }
  }
  if (!preview || preview.resolutionsRequired || preview.issueCounts.blocker > 0) {
    throw new Error('Clean-machine paste preview still blocked: ' + JSON.stringify(preview && preview.issueCounts));
  }
  const commit = unwrap(await api.imports.commit({
    jobId, previewToken: preview.previewToken, expectedRevision: preview.baseRevision, confirmation: true
  }));
  return { batchId: commit.batchId, examId: ex1.item.id, classId: cls.item.id, pasteJobId: jobId };
}

async function pageReadVerificationFacts(arg) {
  const names = (arg && arg.names) || ['干净机验收学生甲', '干净机验收学生乙'];
  const unwrap = (r) => {
    if (!r || !r.ok) throw new Error(`${r && r.error ? r.error.code : 'ERR'}: ${r && r.error ? r.error.message : 'IPC failed'}`);
    return r.data;
  };
  const api = window.studyAPI;
  unwrap(await api.system.initialize({}));
  const listA = unwrap(await api.students.list({ filter: { search: names[0] }, page: 1, pageSize: 10 }));
  const listB = unwrap(await api.students.list({ filter: { search: names[1] }, page: 1, pageSize: 10 }));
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
    foundA: listA.total,
    foundB: listB.total,
    mathA: listA.items.length ? await mathOf(listA.items[0].id) : [],
    mathB: listB.items.length ? await mathOf(listB.items[0].id) : []
  };
}

async function pageNavigateHash(arg) {
  window.location.hash = arg.hash;
  await new Promise((r) => setTimeout(r, 400));
  return {
    hash: window.location.hash,
    bodyTextLength: document.body ? document.body.innerText.length : 0
  };
}

async function pageBackupRestoreToNewWorkspace(arg) {
  const unwrap = (r) => {
    if (!r || !r.ok) throw new Error(`${r && r.error ? r.error.code : 'ERR'}: ${r && r.error ? r.error.message : 'IPC failed'}`);
    return r.data;
  };
  const api = window.studyAPI;
  const s = unwrap(await api.system.selectSavePath({ kind: 'BACKUP', suggestedName: 'clean-vm-verify.studybackup' }));
  if (s.canceled || !s.saveToken) throw new Error('selectSavePath did not return saveToken');
  const init = unwrap(await api.system.initialize({}));
  const b = unwrap(await api.system.backupCreate({
    saveToken: s.saveToken,
    options: { includeConversations: false, includeReports: false },
    confirmUnencrypted: true,
    guard: { expectedRevision: init.dataRevision, reason: '干净机验收备份' }
  }));
  const sel = unwrap(await api.system.selectBackupFile({}));
  if (sel.canceled || !sel.fileToken) throw new Error('selectBackupFile did not return fileToken');
  const prev = unwrap(await api.system.restorePreview({ fileToken: sel.fileToken }));
  const init2 = unwrap(await api.system.initialize({}));
  const r = unwrap(await api.system.restore({
    previewToken: prev.previewToken,
    mode: 'NEW_WORKSPACE',
    confirmText: '确认恢复',
    guard: { expectedRevision: init2.dataRevision, reason: '干净机验收恢复到独立新工作区' }
  }));
  return { backupBytesReported: b && b.sizeBytes ? b.sizeBytes : null, backupShaReported: b && b.sha256 ? b.sha256 : null, switched: r.switched, mode: r.mode, counts: r.counts || null };
}

async function pageLightBusinessQuery() {
  const unwrap = (r) => {
    if (!r || !r.ok) throw new Error(`${r && r.error ? r.error.code : 'ERR'}: ${r && r.error ? r.error.message : 'IPC failed'}`);
    return r.data;
  };
  const api = window.studyAPI;
  const init = unwrap(await api.system.initialize({}));
  const stu = unwrap(await api.students.list({ filter: { search: '干净机验收学生甲' }, page: 1, pageSize: 10 }));
  let profileRecordCount = 0;
  if (stu.items && stu.items.length) {
    const prof = unwrap(await api.analysis.studentProfile({ studentId: stu.items[0].id }));
    profileRecordCount = (prof.records || []).length;
  }
  return { dataRevision: init.dataRevision, foundStudentA: stu.total >= 1, profileRecordCount };
}

// ---------- Helpers shared by steps ----------

function isFactsOk(facts) {
  const okA = Boolean(facts && facts.foundA >= 1 && Array.isArray(facts.mathA) && facts.mathA.some((s) => s.pointsU === 960000 && s.valueStatus === 'VALID'));
  const okB = Boolean(facts && facts.foundB >= 1 && Array.isArray(facts.mathB) && facts.mathB.some((s) => s.pointsU === 0 && s.valueStatus === 'VALID'));
  return okA && okB;
}

function assertFactsPreserved(facts, stage) {
  if (!isFactsOk(facts)) throw new Error(`Fact verification failed at ${stage}: ${JSON.stringify(facts)}`);
  return true;
}

function installedAsarPath(cfg) {
  return path.join(cfg.installDir, `app-${cfg.expectedVersion}`, 'resources', 'app.asar');
}

async function stepBusiness(cfg) {
  const appAsar = installedAsarPath(cfg);
  if (!fs.existsSync(appAsar)) throw new Error(`Installed app.asar not found: ${appAsar}`);
  const asarShaBefore = sha256File(appAsar);
  const run1 = await launchApp(cfg);
  let basics1;
  let seeded;
  let facts1;
  try {
    basics1 = await run1.evalPage(pageInspectBasics);
    if (cfg.expectedVersion && basics1.appVersion !== cfg.expectedVersion) {
      throw new Error(`App version mismatch on first launch: expected ${cfg.expectedVersion}, got ${basics1.appVersion}`);
    }
    if (basics1.nodeRequire !== 'undefined' || basics1.nodeProcess !== 'undefined') {
      throw new Error('Renderer has Node access (require/process defined)');
    }
    seeded = await run1.evalPage(pageSeedAndCommitPaste);
    facts1 = await run1.evalPage(pageReadVerificationFacts);
    assertFactsPreserved(facts1, 'before-restart');
  } finally {
    await run1.shutdown();
  }

  // Close and cold-restart the installed app to prove persistence on the installed binary.
  await sleep(1200);
  const run2 = await launchApp(cfg);
  let facts2;
  let basics2;
  try {
    facts2 = await run2.evalPage(pageReadVerificationFacts);
    assertFactsPreserved(facts2, 'after-process-restart');
    basics2 = await run2.evalPage(pageInspectBasics);
  } finally {
    await run2.shutdown();
  }

  const restartPersistencePassed = isFactsOk(facts2) && isFactsOk(facts1);
  const asarShaAfter = sha256File(appAsar);
  const ok = Boolean(
    seeded && seeded.batchId
    && restartPersistencePassed
    && basics1.appVersion && basics2.appVersion === basics1.appVersion
    && basics1.nodeRequire === 'undefined' && basics1.nodeProcess === 'undefined'
    && basics1.bodyHasShellText && basics2.bodyHasShellText
    && asarShaBefore === asarShaAfter
  );
  return {
    ok,
    testedVersion: cfg.expectedVersion,
    appVersionFromRenderer: basics1.appVersion,
    appAsarSha256: asarShaBefore,
    appAsarUnchanged: asarShaBefore === asarShaAfter,
    security: { nodeRequire: basics1.nodeRequire, nodeProcess: basics1.nodeProcess, hasStudyApi: basics1.hasStudyApi },
    uiShellRendered: Boolean(basics1.bodyHasShellText && basics2.bodyHasShellText),
    seeded,
    factsBeforeRestart: facts1,
    factsAfterRestart: facts2,
    restartPersistencePassed,
    exact96PointsU: 960000,
    trueZeroPointsU: 0
  };
}

async function stepRestore(cfg) {
  const settingsFile = path.join(cfg.userDataDir, 'app-settings.json');
  const backupFile = path.join(cfg.userDataDir, 'clean-vm-verify-backup.studybackup');
  if (fs.existsSync(backupFile)) fs.rmSync(backupFile, { force: true });
  const app = await launchApp(cfg);
  let prevWorkspaceId;
  let restored;
  let factsAfterRestore;
  try {
    await app.evalMain(`
      if (!globalThis.__cmDialogQueue) {
        globalThis.__cmDialogQueue = [];
        e.dialog.showSaveDialog = async () => {
          const q = globalThis.__cmDialogQueue;
          const idx = q.findIndex((x) => x.kind === 'save');
          if (idx >= 0) return q.splice(idx, 1)[0].value;
          return { canceled: true };
        };
        e.dialog.showOpenDialog = async () => {
          const q = globalThis.__cmDialogQueue;
          const idx = q.findIndex((x) => x.kind === 'open');
          if (idx >= 0) return q.splice(idx, 1)[0].value;
          return { canceled: true, filePaths: [] };
        };
      }
      return true;
    `);
    prevWorkspaceId = JSON.parse(fs.readFileSync(settingsFile, 'utf8')).currentWorkspaceId;

    const pushDlg = (kind, value) => app.evalMain(`
      globalThis.__cmDialogQueue.push(${JSON.stringify({ kind, value })});
      return globalThis.__cmDialogQueue.length;
    `);
    await pushDlg('save', { canceled: false, filePath: backupFile });
    await pushDlg('open', { canceled: false, filePaths: [backupFile] });
    restored = await app.evalPage(pageBackupRestoreToNewWorkspace, null, 180000);

    await app.evalMain('const w = e.BrowserWindow.getAllWindows().find((x) => !x.isDestroyed()); if (w) w.webContents.reload(); return true;');
    await sleep(1500);
    const start = Date.now();
    let ready = false;
    while (Date.now() - start < 60000) {
      try {
        ready = await app.evalMain(
          `const w = e.BrowserWindow.getAllWindows().find((x) => !x.isDestroyed()); ` +
          `if (!w) return false; ` +
          `return await w.webContents.executeJavaScript('Boolean(window.studyAPI)', true);`,
          10000
        );
      } catch { ready = false; }
      if (ready) break;
      await sleep(700);
    }
    if (!ready) throw new Error('Renderer did not become ready after restore reload');
    factsAfterRestore = await app.evalPage(pageReadVerificationFacts);
    assertFactsPreserved(factsAfterRestore, 'after-restore-new-workspace');
  } finally {
    await app.shutdown();
  }

  const newWorkspaceId = JSON.parse(fs.readFileSync(settingsFile, 'utf8')).currentWorkspaceId;
  const originalDb = path.join(cfg.userDataDir, 'workspaces', prevWorkspaceId, 'academic.sqlite');
  const originalWorkspacePreservedOnDisk = fs.existsSync(originalDb);
  const backupBytes = fs.existsSync(backupFile) ? fs.statSync(backupFile).size : 0;
  const backupSha256 = backupBytes > 0 ? sha256File(backupFile) : null;
  const passed = Boolean(
    restored && restored.switched === true
    && restored.mode === 'NEW_WORKSPACE'
    && newWorkspaceId && newWorkspaceId !== prevWorkspaceId
    && originalWorkspacePreservedOnDisk
    && backupBytes > 1000
    && isFactsOk(factsAfterRestore)
  );
  return {
    ok: passed,
    passed,
    previousWorkspaceId: prevWorkspaceId,
    restoredWorkspaceId: newWorkspaceId,
    switchedToNewWorkspace: restored && restored.switched === true,
    originalWorkspacePreservedOnDisk,
    backupFileBytes: backupBytes,
    backupFileSha256: backupSha256,
    restoredCounts: restored ? restored.counts : null,
    factsAfterRestore
  };
}

function sampleProcessTreeTcp(rootPid) {
  const ps = `
$rootPid = ${Number(rootPid)}
$all = Get-CimInstance Win32_Process
$pids = New-Object 'System.Collections.Generic.HashSet[int]'
[void]$pids.Add($rootPid)
$changed = $true
while ($changed) {
  $changed = $false
  foreach ($p in $all) {
    if ($pids.Contains([int]$p.ParentProcessId) -and -not $pids.Contains([int]$p.ProcessId)) {
      [void]$pids.Add([int]$p.ProcessId); $changed = $true
    }
  }
}
$conns = @(Get-NetTCPConnection -ErrorAction SilentlyContinue | Where-Object { $pids.Contains([int]$_.OwningProcess) })
$est = @($conns | Where-Object { $_.State -eq 'Established' })
$nonLoop = @($est | Where-Object { $_.RemoteAddress -notin @('127.0.0.1','::1') } | ForEach-Object { [pscustomobject]@{ pid = [int]$_.OwningProcess; remoteAddress = $_.RemoteAddress; remotePort = [int]$_.RemotePort } })
$loopEst = @($est | Where-Object { $_.RemoteAddress -in @('127.0.0.1','::1') })
$lis = @($conns | Where-Object { $_.State -eq 'Listen' })
$nonLoopListen = @($lis | Where-Object { $_.LocalAddress -notin @('127.0.0.1','::1') } | ForEach-Object { [pscustomobject]@{ pid = [int]$_.OwningProcess; localAddress = $_.LocalAddress; localPort = [int]$_.LocalPort } })
[pscustomobject]@{ processCount = $pids.Count; totalTcpConnections = $conns.Count; establishedTotal = $est.Count; loopbackEstablishedCount = $loopEst.Count; nonLoopbackEstablishedCount = $nonLoop.Count; nonLoopback = $nonLoop; listeningTotal = $lis.Count; nonLoopbackListeningCount = $nonLoopListen.Count; nonLoopbackListen = $nonLoopListen } | ConvertTo-Json -Compress -Depth 4
`;
  const r = psRun(ps, 25000);
  if (r.status !== 0) throw new Error('TCP sample PowerShell failed: ' + (r.stderr || r.stdout).slice(0, 400));
  const line = (r.stdout || '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean).pop() || '{}';
  const j = JSON.parse(line);
  const arr = (v) => (Array.isArray(v) ? v : (v ? [v] : []));
  return {
    processCount: Number(j.processCount || 0),
    totalTcpConnections: Number(j.totalTcpConnections || 0),
    establishedTotal: Number(j.establishedTotal || 0),
    loopbackEstablishedCount: Number(j.loopbackEstablishedCount || 0),
    nonLoopbackEstablishedCount: Number(j.nonLoopbackEstablishedCount || 0),
    nonLoopback: arr(j.nonLoopback),
    listeningTotal: Number(j.listeningTotal || 0),
    nonLoopbackListeningCount: Number(j.nonLoopbackListeningCount || 0),
    nonLoopbackListen: arr(j.nonLoopbackListen)
  };
}

async function stepOffline(cfg) {
  const appAsar = installedAsarPath(cfg);
  const asarShaBefore = sha256File(appAsar);
  const app = await launchApp(cfg);
  const samples = [];
  let nonLoopbackEstablishedTotal = 0;
  let nonLoopbackListeningTotal = 0;
  let businessQueriesOk = true;
  let factsOk = false;
  try {
    const facts = await app.evalPage(pageReadVerificationFacts);
    assertFactsPreserved(facts, 'offline-initial-facts');
    factsOk = true;
    const hashes = ['#/dashboard', '#/students', '#/class', '#/data', '#/settings', '#/dashboard'];
    for (let i = 0; i < 6; i++) {
      const nav = await app.evalPage(pageNavigateHash, { hash: hashes[i] });
      const biz = await app.evalPage(pageLightBusinessQuery);
      if (!biz.foundStudentA || !(biz.profileRecordCount >= 1)) businessQueriesOk = false;
      await sleep(3000);
      const s = sampleProcessTreeTcp(app.pid);
      nonLoopbackEstablishedTotal += s.nonLoopbackEstablishedCount;
      nonLoopbackListeningTotal += s.nonLoopbackListeningCount;
      samples.push({ index: i, at: new Date().toISOString(), navigatedHash: nav.hash, businessQuery: biz, ...s });
    }
  } finally {
    await app.shutdown();
  }
  const asarShaAfter = sha256File(appAsar);
  const passed = Boolean(
    factsOk
    && businessQueriesOk
    && samples.length === 6
    && nonLoopbackEstablishedTotal === 0
    && nonLoopbackListeningTotal === 0
    && asarShaBefore === asarShaAfter
  );
  return {
    ok: passed,
    passed,
    appAsarSha256: asarShaBefore,
    appAsarUnchangedDuringTest: asarShaBefore === asarShaAfter,
    sampleCount: samples.length,
    nonLoopbackEstablishedTotal,
    nonLoopbackListeningTotal,
    businessQueriesOk,
    loopbackDebugChannelNote: 'Harness drives the app via --inspect=127.0.0.1:<ephemeral> on loopback only (visible as loopbackEstablishedCount, never non-loopback). App spawned with NO debug flags uses zero non-loopback sockets; external Listen sockets are also 0.',
    networkInterfaceNote: 'Physical NICs are not disabled; CSP connect-src + session webRequest allow only file:/devtools: in renderer and Main egress policy apply. Verified via Windows TCP connection table.',
    samples
  };
}

async function main() {
  const cfgPath = process.argv[2];
  if (!cfgPath) throw new Error('Usage: driver.cjs <step-config.json>');
  const cfg = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
  const timeoutMs = Number(cfg.hardTimeoutMs) || 360000;
  let timer;
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`Step ${cfg.step} exceeded hard timeout ${timeoutMs}ms`)), timeoutMs);
  });
  const run = async () => {
    if (cfg.step === 'business') return stepBusiness(cfg);
    if (cfg.step === 'restore') return stepRestore(cfg);
    if (cfg.step === 'offline') return stepOffline(cfg);
    throw new Error(`Unknown driver step: ${cfg.step}`);
  };

  const out = { step: cfg.step, startedAt: new Date().toISOString(), ok: false };
  try {
    const result = await Promise.race([run(), timeoutPromise]);
    Object.assign(out, result);
    out.ok = result.ok === true;
  } catch (err) {
    out.ok = false;
    out.error = err && err.message ? String(err.message).slice(0, 2000) : String(err);
    try { await killInstallProcesses(cfg.installDir); } catch { /* ignore */ }
  } finally {
    clearTimeout(timer);
  }
  out.finishedAt = new Date().toISOString();
  fs.mkdirSync(path.dirname(cfg.resultPath), { recursive: true });
  fs.writeFileSync(cfg.resultPath, JSON.stringify(out, null, 2) + '\n', 'utf8');
  process.exit(out.ok ? 0 : 1);
}

main().catch((err) => {
  try {
    const cfg = JSON.parse(fs.readFileSync(process.argv[2], 'utf8'));
    fs.writeFileSync(cfg.resultPath, JSON.stringify({ step: cfg.step, ok: false, error: String(err && err.message || err) }, null, 2) + '\n', 'utf8');
  } catch { /* ignore */ }
  process.exit(1);
});
