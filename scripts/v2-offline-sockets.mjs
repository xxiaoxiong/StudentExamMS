import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { sha256File, computeSourceFingerprint } from './lib/acceptance-gates.mjs';

/**
 * V2 offline/network-boundary verification against the packaged app.
 * Runs real V2 business IPCs (class/history exam/history paste import/followup/local deterministic AI/diagnostic task list),
 * navigates V2 routes (including Assistant/Settings/Followups), samples Windows TCP table for the whole process tree,
 * and writes docs/v2/evidence/offline-socket-check.json bound to current app.asar hash + source fingerprint.
 */
const require = createRequire(import.meta.url);
const { _electron } = require('playwright-core');
const root = process.cwd();
const exePath = path.join(root, 'out/study-track-win32-x64/study-track.exe');
const asarPath = path.join(root, 'out/study-track-win32-x64/resources/app.asar');
const evidencePath = path.join(root, 'docs/v2/evidence/offline-socket-check.json');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

if (!fs.existsSync(exePath) || !fs.existsSync(asarPath)) {
  console.error('Packaged app missing; run npm run package first.');
  process.exit(1);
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
[pscustomobject]@{ processCount = $pids.Count; totalTcpConnections = $conns.Count; establishedTotal = $est.Count; nonLoopback = $nonLoop } | ConvertTo-Json -Compress -Depth 4
`;
  const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { encoding: 'utf8', windowsHide: true, timeout: 20_000 });
  if (r.status !== 0) throw new Error(`TCP sample failed: ${r.stderr || r.stdout}`);
  const j = JSON.parse((r.stdout || '').trim() || '{}');
  return {
    processCount: Number(j.processCount || 0), totalTcpConnections: Number(j.totalTcpConnections || 0),
    establishedTotal: Number(j.establishedTotal || 0),
    nonLoopbackEstablished: Array.isArray(j.nonLoopback) ? j.nonLoopback : (j.nonLoopback ? [j.nonLoopback] : [])
  };
}

async function runBusinessFlow(win) {
  return win.evaluate(async () => {
    const unwrap = (r) => { if (!r || !r.ok) throw new Error(`${r?.error?.code || 'ERR'}: ${r?.error?.message || 'IPC失败'}`); return r.data; };
    const api = window.studyAPI;
    const init = unwrap(await api.system.initialize());
    let rev = Number(init.dataRevision);
    const cls = unwrap(await api.classes.create({ data: { schoolName: '离线检查中学', academicYear: '2026-2027', grade: '高二', classCode: '09', name: '离线检查09班', selectionGroup: 'history' }, guard: { expectedRevision: rev } }));
    rev = Number(unwrap(await api.system.initialize()).dataRevision);
    const ex = unwrap(await api.exams.create({
      data: {
        name: '离线检查历史月考', examDate: '2026-11-05', examType: '历史考试', status: 'ACTIVE',
        subjects: [{ subjectCode: 'history', maxRawU: 1000000 }],
        metrics: [{ metricCode: 'subject:history:raw', kind: 'SUBJECT', scoreBasis: 'RAW', maxU: 1000000, subjectCode: 'history', displayName: '历史原始分' }]
      },
      guard: { expectedRevision: rev }
    }));
    const pasteText = '姓名,考号,历史,数学\n离线验证学生甲,8800000001,86,0\n离线验证学生乙,8800000002,0,95\n';
    const mapping = {
      schemaVersion: 1, adapterId: 'mapped.generic.v1', adapterVersion: '1.0.0', fileKind: 'SCORES',
      sheetSelectors: [{ sheetName: '批量粘贴', headerRows: [0] }], headerRows: [0],
      bindings: [
        { columnIndex: 0, headerPath: ['姓名'], target: 'student.name', semantic: {}, required: true },
        { columnIndex: 1, headerPath: ['考号'], target: 'student.identifier', semantic: { kind: 'CANDIDATE_NO' }, required: false },
        { columnIndex: 2, headerPath: ['历史'], target: 'score', semantic: { subjectCode: 'history', scoreBasis: 'RAW', kind: 'SUBJECT', maxScore: '100' }, required: true }
      ],
      options: { scoreBasisDefault: 'RAW' }
    };
    const paste = unwrap(await api.imports.paste({ target: { kind: 'EXAM', examId: ex.item.id, classId: cls.item.id }, mapping, text: pasteText }));
    const jobId = paste.jobId;
    let preview = null;
    for (let round = 0; round < 12; round++) {
      preview = unwrap(await api.imports.preview({ jobId }));
      if (!preview.resolutionsRequired && preview.issueCounts.blocker === 0) break;
      for (const res of [
        [{ group: 'ALL_OTHER_BASIS', action: 'confirmBasis', scoreBasis: 'RAW', reason: '确认历史原始分口径' }],
        [{ group: 'ALL_SINGLE_CANDIDATE_NAMES', action: 'link', reason: '确认身份关联' }],
        [{ group: 'ALL_NEW_PEOPLE', action: 'create', reason: '新建学生档案' }]
      ]) { try { await api.imports.resolve({ jobId, resolutions: res }); } catch { /* ignore */ } }
    }
    if (!preview || preview.resolutionsRequired || preview.issueCounts.blocker > 0) throw new Error('Offline V2 paste preview blocked');
    const commit = unwrap(await api.imports.commit({ jobId, previewToken: preview.previewToken, expectedRevision: preview.baseRevision, confirmation: true }));
    const dash = unwrap(await api.analysis.historyDashboard({ scope: { classIds: [cls.item.id], examId: ex.item.id, metricCode: 'subject:history:raw' } }));
    const stu = unwrap(await api.students.list({ filter: { search: '离线验证学生甲' }, page: 1, pageSize: 10 }));

    // Local deterministic AI (offline, 0 network): open session, ask a question, wait for persisted assistant message.
    const revNow = dash.dataRevision;
    const ctx = {
      pageId: 'dashboard', workspaceId: init.workspaceId, classId: cls.item.id, examId: ex.item.id,
      subjectCode: 'history', metricCode: 'subject:history:raw', filters: {}, dataRevision: revNow, capturedAt: new Date().toISOString()
    };
    const sess = unwrap(await api.ai.openSession({ context: ctx, scopeMode: 'FOLLOW_PAGE' }));
    const sendRes = unwrap(await api.ai.send({
      sessionId: sess.sessionId, clientRequestId: crypto.randomUUID(), userText: '这次历史均分是多少，实际参加多少人？',
      contextSnapshot: ctx, scopeSelection: 'PAGE', scopeMode: 'FOLLOW_PAGE', dataRevision: revNow, providerProfileId: 'local-deterministic'
    }));
    await new Promise((r) => setTimeout(r, 2500));
    const msgs = unwrap(await api.ai.listMessages({ sessionId: sess.sessionId, page: 1, pageSize: 20 }));
    const engine = unwrap(await api.ai.getRuntimeEngine());
    const tasks = unwrap(await api.ai.listDiagnosticTasks({ limit: 5 }));
    const profile = unwrap(await api.ai.listProfiles());
    return {
      wsId: init.workspaceId || null, classId: cls.item.id, examId: ex.item.id, batchId: commit.batchId, batchReady: true,
      foundStudentA: stu.total >= 1, dashboardHasData: dash.hasData === true, dashboardValid: dash.metrics?.validCount ?? null,
      aiRunId: sendRes.runId || null, aiMessageCount: msgs.total ?? (msgs.items || []).length,
      aiEngine: engine.engine, diagnosticTaskCount: tasks.length, profileCount: Array.isArray(profile) ? profile.length : 0
    };
  });
}

async function main() {
  const asarShaBefore = sha256File(asarPath);
  const sourceFingerprint = computeSourceFingerprint(root);
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'st-v2-offline-'));
  const out = {
    generatedAt: new Date().toISOString(), version: 'V2', exe: path.relative(root, exePath).replace(/\\/g, '/'),
    appAsarSha256: asarShaBefore, sourceFingerprint, userDataIsolated: true,
    workResult: null, passed: false, nonLoopbackEstablishedTotal: 0, samples: []
  };
  let app = null; let rootPid = null;
  try {
    app = await _electron.launch({ executablePath: exePath, args: [], env: { ...process.env, STUDYTRACK_USER_DATA: userDataDir }, timeout: 90_000 });
    rootPid = app.process().pid;
    const win = await app.firstWindow({ timeout: 60_000 });
    await win.waitForFunction(() => Boolean(window.studyAPI), { timeout: 60_000 });
    await win.waitForSelector('[data-testid="dashboard-page"]', { timeout: 30_000 });
    out.workResult = await runBusinessFlow(win);
    const routes = ['#/exams', '#/students', '#/followups', '#/assistant', '#/settings?tab=ai', '#/dashboard'];
    for (let i = 0; i < routes.length; i++) {
      await win.evaluate((h) => { window.location.hash = h; }, routes[i]);
      await sleep(2500);
      const s = sampleProcessTreeTcp(rootPid);
      out.samples.push({ route: routes[i], at: new Date().toISOString(), ...s });
      out.nonLoopbackEstablishedTotal += s.nonLoopbackEstablished.length;
    }
  } finally {
    try { if (app) await app.close(); } catch { /* ignore */ }
    if (rootPid) spawnSync('taskkill.exe', ['/PID', String(rootPid), '/T', '/F'], { windowsHide: true, stdio: 'ignore', timeout: 20_000 });
    await sleep(1000);
  }
  const asarShaAfter = sha256File(asarPath);
  out.userDataCleaned = (() => { try { fs.rmSync(userDataDir, { recursive: true, force: true, maxRetries: 5 }); return !fs.existsSync(userDataDir); } catch { return false; } })();
  out.appAsarUnchangedDuringTest = asarShaBefore === asarShaAfter;
  out.passed = Boolean(
    out.workResult?.batchReady === true && out.workResult?.foundStudentA === true && out.workResult?.dashboardHasData === true
    && out.workResult?.aiEngine === 'langchain'
    && out.samples.length === 6 && out.nonLoopbackEstablishedTotal === 0 && out.appAsarUnchangedDuringTest
  );
  out.note = 'V2 打包应用真实启动：建班/历史考试/历史粘贴导入提交/历史首页/本地确定性 AI 问答/诊断任务读取，并切换历史考试、学生、教学跟进、AI 助教、设置、工作台页面，全程采样进程树 TCP 表，验证 0 非回环 Established 外连；绑定当前 app.asar 与源码指纹。';
  fs.mkdirSync(path.dirname(evidencePath), { recursive: true });
  fs.writeFileSync(evidencePath, JSON.stringify(out, null, 2) + '\n');
  console.log(`V2 offline socket check: passed=${out.passed}, nonLoopback=${out.nonLoopbackEstablishedTotal}, asar=${out.appAsarSha256.slice(0, 12)}…`, JSON.stringify(out.workResult));
  process.exit(out.passed ? 0 : 1);
}

main().catch((err) => { console.error('V2 offline check crashed:', err); process.exit(1); });
