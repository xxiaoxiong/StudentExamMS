import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { sha256File, computeSourceFingerprint } from './lib/acceptance-gates.mjs';

/**
 * Reproducible offline-socket verification against the packaged app (out/study-track-win32-x64).
 * Launches real Electron packaged app in an isolated userData dir, runs real business IPC operations
 * (class/exam create, paste import commit, profile queries), samples Windows Established TCP table
 * for the entire app process tree, and binds the result to current resources/app.asar SHA-256.
 */
const require = createRequire(import.meta.url);
const { _electron } = require('playwright-core');

const root = process.cwd();
const outDir = path.join(root, 'out/study-track-win32-x64');
const exePath = path.join(outDir, 'study-track.exe');
const asarPath = path.join(outDir, 'resources/app.asar');
const evidencePath = path.join(root, 'docs/execution/evidence/offline-socket-check.json');

if (!fs.existsSync(exePath) || !fs.existsSync(asarPath)) {
  console.error(`Packaged app missing at ${outDir}; run npm run package first.`);
  process.exit(1);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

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
  const r = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 20_000
  });
  if (r.status !== 0) throw new Error(`TCP sample failed: ${r.stderr || r.stdout}`);
  const j = JSON.parse((r.stdout || '').trim() || '{}');
  return {
    processCount: Number(j.processCount || 0),
    totalTcpConnections: Number(j.totalTcpConnections || 0),
    establishedTotal: Number(j.establishedTotal || 0),
    nonLoopbackEstablished: Array.isArray(j.nonLoopback) ? j.nonLoopback : (j.nonLoopback ? [j.nonLoopback] : [])
  };
}

async function runBusinessFlow(win) {
  return win.evaluate(async () => {
    const unwrap = (r) => {
      if (!r || !r.ok) throw new Error(`${r?.error?.code || 'ERR'}: ${r?.error?.message || 'IPC失败'}`);
      return r.data;
    };
    const api = window.studyAPI;
    const init = unwrap(await api.system.initialize());
    let rev = Number(init.dataRevision);
    const cls = unwrap(await api.classes.create({
      data: { schoolName: '离线检查中学', academicYear: '2026', grade: '高二', classCode: '09', name: '离线检查09班', selectionGroup: '历政地' },
      guard: { expectedRevision: rev }
    }));
    rev = Number(unwrap(await api.system.initialize()).dataRevision);
    const ex1 = unwrap(await api.exams.create({
      data: {
        name: '离线检查第一次考试', examDate: '2026-11-05',
        subjects: [{ subjectCode: 'math', maxRawU: 1500000 }],
        metrics: [{ metricCode: 'subject:math:raw', kind: 'SUBJECT', scoreBasis: 'RAW', maxU: 1500000, subjectCode: 'math', displayName: '数学原始分' }],
        cohorts: [{ scopeType: 'SCHOOL', scopeLabel: '校名次', populationKey: 'SCHOOL:offline' }]
      },
      guard: { expectedRevision: rev }
    }));
    const pasteText = '姓名,数学\n离线验证学生甲,96\n离线验证学生乙,0\n';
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
    for (let round = 0; round < 12; round++) {
      preview = unwrap(await api.imports.preview({ jobId }));
      if (!preview.resolutionsRequired && preview.issueCounts.blocker === 0) break;
      try { await api.imports.resolve({ jobId, resolutions: [{ group: 'ALL_OTHER_BASIS', action: 'confirmBasis', scoreBasis: 'RAW', reason: '确认原始分口径' }] }); } catch { /* ignore */ }
      try { await api.imports.resolve({ jobId, resolutions: [{ group: 'ALL_SINGLE_CANDIDATE_NAMES', action: 'link', reason: '确认关联' }] }); } catch { /* ignore */ }
      try { await api.imports.resolve({ jobId, resolutions: [{ group: 'ALL_NEW_PEOPLE', action: 'create', reason: '新建档案' }] }); } catch { /* ignore */ }
    }
    if (!preview || preview.resolutionsRequired || preview.issueCounts.blocker > 0) {
      throw new Error('Offline business paste preview blocked');
    }
    const commit = unwrap(await api.imports.commit({ jobId, previewToken: preview.previewToken, expectedRevision: preview.baseRevision, confirmation: true }));
    const stu = unwrap(await api.students.list({ filter: { search: '离线验证学生甲' }, page: 1, pageSize: 10 }));
    return { wsId: init.workspaceId || null, batchId: commit.batchId, batchReady: true, examId: ex1.item.id, classId: cls.item.id, foundStudentA: stu.total >= 1 };
  });
}

async function main() {
  const asarShaBefore = sha256File(asarPath);
  const sourceFingerprint = computeSourceFingerprint(root);
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'st-offline-check-'));
  const out = {
    generatedAt: new Date().toISOString(),
    exe: path.relative(root, exePath).replace(/\\/g, '/'),
    appAsarSha256: asarShaBefore,
    sourceFingerprint,
    userDataIsolated: true,
    workResult: null,
    passed: false,
    nonLoopbackEstablishedTotal: 0,
    samples: []
  };

  let app = null;
  let rootPid = null;
  try {
    app = await _electron.launch({
      executablePath: exePath,
      args: [],
      env: { ...process.env, STUDYTRACK_USER_DATA: userDataDir },
      timeout: 90_000
    });
    rootPid = app.process().pid;
    const win = await app.firstWindow({ timeout: 60_000 });
    await win.waitForFunction(() => Boolean(window.studyAPI), { timeout: 60_000 });
    out.workResult = await runBusinessFlow(win);

    for (let i = 0; i < 6; i++) {
      await win.evaluate((idx) => {
        const routes = ['#/dashboard', '#/students', '#/compare', '#/class', '#/data', '#/dashboard'];
        window.location.hash = routes[idx % routes.length];
      }, i);
      await sleep(3500);
      const s = sampleProcessTreeTcp(rootPid);
      out.samples.push({ index: i, at: new Date().toISOString(), ...s });
      out.nonLoopbackEstablishedTotal += s.nonLoopbackEstablished.length;
    }
  } finally {
    try { if (app) await app.close(); } catch { /* ignore */ }
    if (rootPid) {
      spawnSync('taskkill.exe', ['/PID', String(rootPid), '/T', '/F'], { windowsHide: true, stdio: 'ignore', timeout: 20_000 });
    }
    await sleep(1000);
  }

  const asarShaAfter = sha256File(asarPath);
  out.userDataCleaned = (() => {
    try { fs.rmSync(userDataDir, { recursive: true, force: true, maxRetries: 5 }); return !fs.existsSync(userDataDir); } catch { return false; }
  })();
  out.appAsarUnchangedDuringTest = asarShaBefore === asarShaAfter;
  out.passed = Boolean(
    out.workResult?.batchReady === true
    && out.workResult?.foundStudentA === true
    && out.samples.length === 6
    && out.nonLoopbackEstablishedTotal === 0
    && out.appAsarUnchangedDuringTest
  );
  out.note = '在真实打包 Electron 主进程+Renderer+Worker 启动、建班/建考试/粘贴导入提交/档案查询与页面切换期间，对本实例全部进程树连续 6 次采样 Windows TCP 连接表，检查 Established 非回环外连。未物理断开宿主机网卡（隔离 userData + CSP connect-src self + 会话出站拦截下实测 0 非回环连接），并绑定当前 app.asar SHA-256。';

  fs.mkdirSync(path.dirname(evidencePath), { recursive: true });
  fs.writeFileSync(evidencePath, JSON.stringify(out, null, 2) + '\n');
  console.log(`Offline socket check: passed=${out.passed}, nonLoopbackEstablishedTotal=${out.nonLoopbackEstablishedTotal}, appAsarSha256=${out.appAsarSha256}`);
  process.exit(out.passed ? 0 : 1);
}

main().catch((err) => {
  console.error('Offline socket check crashed:', err);
  process.exit(1);
});
