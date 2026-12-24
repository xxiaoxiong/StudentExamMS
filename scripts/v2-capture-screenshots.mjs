import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { computeSourceFingerprint, sha256File } from './lib/acceptance-gates.mjs';

const require = createRequire(import.meta.url);
const { _electron } = require('playwright-core');
const root = process.cwd();
const exePath = path.join(root, 'out/study-track-win32-x64/study-track.exe');
const evidenceDir = path.join(root, 'docs/v2/evidence');
const shotsDir = path.join(evidenceDir, 'screenshots');
fs.mkdirSync(shotsDir, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function seed(win) {
  return win.evaluate(async () => {
    const unwrap = (r) => { if (!r || !r.ok) throw new Error(`${r?.error?.code || 'ERR'}: ${r?.error?.message || 'IPC失败'}`); return r.data; };
    const api = window.studyAPI;
    const init = unwrap(await api.system.initialize());
    let rev = Number(init.dataRevision);
    const cls = unwrap(await api.classes.create({ data: { schoolName: '示例实验中学', academicYear: '2025-2026', grade: '高二', classCode: '01', name: '高二1班', selectionGroup: 'history' }, guard: { expectedRevision: rev } }));
    const mkExam = async (name, date, seedN) => {
      rev = Number(unwrap(await api.system.initialize()).dataRevision);
      const ex = unwrap(await api.exams.create({ data: { name, examDate: date, examType: '历史考试', status: 'ACTIVE', subjects: [{ subjectCode: 'history', maxRawU: 1000000 }], metrics: [{ metricCode: 'subject:history:raw', kind: 'SUBJECT', scoreBasis: 'RAW', maxU: 1000000, subjectCode: 'history', displayName: '历史原始分' }] }, guard: { expectedRevision: rev } }));
      const lines = ['姓名,考号,历史,数学'];
      for (let i = 0; i < 20; i++) {
        const absent = (seedN === 2 && i === 5);
        const score = absent ? '缺考' : Math.max(0, Math.min(100, 58 + ((i * 7 + seedN * 9) % 36)));
        lines.push(`演示学生${String(i + 1).padStart(2, '0')},99${seedN}00000${String(i + 1).padStart(2, '0')},${score},${70 + ((i * 3) % 25)}`);
      }
      const mapping = { schemaVersion: 1, adapterId: 'mapped.generic.v1', adapterVersion: '1.0.0', fileKind: 'SCORES', sheetSelectors: [{ sheetName: '批量粘贴', headerRows: [0] }], headerRows: [0],
        bindings: [
          { columnIndex: 0, headerPath: ['姓名'], target: 'student.name', semantic: {}, required: true },
          { columnIndex: 1, headerPath: ['考号'], target: 'student.identifier', semantic: { kind: 'CANDIDATE_NO' }, required: false },
          { columnIndex: 2, headerPath: ['历史'], target: 'score', semantic: { subjectCode: 'history', scoreBasis: 'RAW', kind: 'SUBJECT', maxScore: '100' }, required: true }
        ], options: { scoreBasisDefault: 'RAW' } };
      const paste = unwrap(await api.imports.paste({ target: { kind: 'EXAM', examId: ex.item.id, classId: cls.item.id }, mapping, text: lines.join('\n') }));
      let preview = null;
      for (let round = 0; round < 12; round++) {
        preview = unwrap(await api.imports.preview({ jobId: paste.jobId }));
        if (!preview.resolutionsRequired && preview.issueCounts.blocker === 0) break;
        for (const res of [
          [{ group: 'ALL_OTHER_BASIS', action: 'confirmBasis', scoreBasis: 'RAW', reason: '确认历史原始分口径' }],
          [{ group: 'ALL_SINGLE_CANDIDATE_NAMES', action: 'link', reason: '确认身份关联' }],
          [{ group: 'ALL_NEW_PEOPLE', action: 'create', reason: '新建学生档案' }]
        ]) { try { await api.imports.resolve({ jobId: paste.jobId, resolutions: res }); } catch { /* ignore */ } }
      }
      if (!preview || preview.resolutionsRequired || preview.issueCounts.blocker > 0) throw new Error('seed preview blocked');
      unwrap(await api.imports.commit({ jobId: paste.jobId, previewToken: preview.previewToken, expectedRevision: preview.baseRevision, confirmation: true }));
      return ex.item.id;
    };
    const e1 = await mkExam('历史12月月考', '2026-12-10', 1);
    const e2 = await mkExam('历史1月月考', '2027-01-15', 2);
    rev = Number(unwrap(await api.system.initialize()).dataRevision);
    const st = unwrap(await api.students.list({ filter: { status: 'ACTIVE' }, page: 1, pageSize: 30 }));
    if (!st || !Array.isArray(st.items) || !st.items.length) throw new Error('seed: no student created');
    const sid = st.items[0].id;
    try {
      unwrap(await api.followups.create({ data: { studentId: sid, classId: cls.item.id, examId: e1, metricRef: 'subject:history:raw', reason: '历史材料题失分较多，计划课堂讲评后安排一次史料分析练习，下次月考复查。', target: { kind: 'SCORE_RATE', subjectCode: 'history', metricCode: 'subject:history:raw', baselineExamId: e1, targetValue: 75 }, source: 'MANUAL' }, guard: { expectedRevision: rev, reason: '演示截图数据：教师创建跟进' } }));
    } catch { /* followup might already exist is impossible in fresh dir */ }
    return { classId: cls.item.id, e1, e2, sid };
  });
}

async function setSize(app, width, height) {
  await app.evaluate(({ BrowserWindow }, size) => {
    const w = BrowserWindow.getAllWindows()[0];
    if (w) w.setContentSize(size.width, size.height);
  }, { width, height });
  await sleep(500);
}
async function setZoom(app, factor) {
  await app.evaluate(({ BrowserWindow }, f) => { const w = BrowserWindow.getAllWindows()[0]; if (w) w.webContents.setZoomFactor(f); }, factor);
  await sleep(500);
}

async function go(win, hash, selector, waitMs = 1800) {
  await win.evaluate((h) => { window.location.hash = h; }, hash);
  if (selector) await win.waitForSelector(selector, { timeout: 25_000 });
  await sleep(waitMs);
}
async function layoutOf(win) {
  return win.evaluate(() => {
    const root = document.documentElement;
    const scroller = document.querySelector('.app-content-scroll');
    const main = document.querySelector('main');
    return {
      innerWidth: window.innerWidth, innerHeight: window.innerHeight,
      docScrollWidth: root.scrollWidth, docClientWidth: root.clientWidth,
      contentScrollWidth: scroller ? scroller.scrollWidth : null, contentClientWidth: scroller ? scroller.clientWidth : null,
      horizontalOverflow: root.scrollWidth > root.clientWidth + 1 || Boolean(scroller && scroller.scrollWidth > scroller.clientWidth + 1),
      hasMain: Boolean(main)
    };
  });
}

async function main() {
  const asarPath = path.join(root, 'out/study-track-win32-x64/resources/app.asar');
  if (!fs.existsSync(exePath)) throw new Error('packaged app missing; run npm run package first');
  const userDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'st-v2-shots-'));
  const report = {
    generatedAt: new Date().toISOString(), appAsarSha256: sha256File(asarPath), sourceFingerprint: computeSourceFingerprint(root),
    userDataIsolated: true, viewports: [], pages: [], zoomChecks: [], passed: false
  };
  let app = null;
  try {
    app = await _electron.launch({ executablePath: exePath, args: [], env: { ...process.env, STUDYTRACK_USER_DATA: userDataDir }, timeout: 90_000 });
    const win = await app.firstWindow({ timeout: 60_000 });
    await win.waitForFunction(() => Boolean(window.studyAPI), { timeout: 60_000 });
    await win.waitForSelector('[data-testid="dashboard-page"]', { timeout: 30_000 });
    await sleep(1200);

    for (const [vw, vh] of [[1366, 768], [1920, 1080]]) {
      await setSize(app, vw, vh);
      await setZoom(app, 1);
      await go(win, '#/dashboard', '[data-testid="dashboard-empty-guide"]');
      const layout = await layoutOf(win);
      report.pages.push({ viewport: `${vw}x${vh}`, page: 'empty-dashboard', file: `screenshots/${vw}x${vh}-empty-dashboard.png`, layout });
      await win.screenshot({ path: path.join(shotsDir, `${vw}x${vh}-empty-dashboard.png`) });
    }

    const ids = await seed(win);
    report.seed = { classId: ids.classId, e1: ids.e1, e2: ids.e2 };
    await sleep(1500);
    for (const [vw, vh] of [[1366, 768], [1920, 1080]]) {
      await setSize(app, vw, vh);
      await setZoom(app, 1);
      report.viewports.push(`${vw}x${vh}`);
      const pages = [
        { name: 'dashboard', hash: `#/dashboard?classId=${ids.classId}&examId=${ids.e2}`, sel: '[data-testid="card-mean-score"]' },
        { name: 'exams', hash: `#/exams?classId=${ids.classId}`, sel: '[data-testid="exams-page"]' },
        { name: 'exam-overview', hash: `#/exams/${ids.e2}?classId=${ids.classId}&examId=${ids.e2}`, sel: '[data-testid="exam-tab-overview"]' },
        { name: 'exam-students', hash: `#/exams/${ids.e2}?classId=${ids.classId}&examId=${ids.e2}&tab=students`, sel: '[data-testid="exam-tab-students"]' },
        { name: 'exam-data', hash: `#/exams/${ids.e2}?classId=${ids.classId}&examId=${ids.e2}&tab=data`, sel: '[data-testid="exam-tab-data"]' },
        { name: 'students', hash: `#/students?classId=${ids.classId}&examId=${ids.e2}`, sel: '[data-testid="students-page"]' },
        { name: 'student-detail', hash: `#/students/${ids.sid}?classId=${ids.classId}&examId=${ids.e2}`, sel: '[data-testid="student-detail-page"]' },
        { name: 'followups', hash: `#/followups?classId=${ids.classId}`, sel: '[data-testid="followups-page"]' },
        { name: 'assistant', hash: `#/assistant?classId=${ids.classId}&examId=${ids.e2}`, sel: '[data-testid="assistant-page"]' },
        { name: 'settings-resources', hash: '#/settings?tab=resources', sel: '[data-testid="settings-page"]' },
        { name: 'settings-rules', hash: '#/settings?tab=rules', sel: '[data-testid="settings-page"]' }
      ];
      for (const p of pages) {
        await go(win, p.hash, p.sel);
        if (p.name === 'assistant') {
          const box = win.getByTestId('assistant-page').getByTestId('ai-input');
          if (await box.count()) {
            await box.fill('这次历史均分是多少，实际参加多少人？');
            await win.getByTestId('assistant-page').getByTestId('ai-send-btn').click();
            await sleep(3200);
          }
        }
        const layout = await layoutOf(win);
        const file = `screenshots/${vw}x${vh}-${p.name}.png`;
        await win.screenshot({ path: path.join(shotsDir, `${vw}x${vh}-${p.name}.png`) });
        report.pages.push({ viewport: `${vw}x${vh}`, page: p.name, file, layout });
      }
    }

    // 125% zoom core paths at 1366x768
    await setSize(app, 1366, 768);
    await setZoom(app, 1.25);
    for (const p of [
      { name: 'dashboard', hash: `#/dashboard?classId=${ids.classId}&examId=${ids.e2}`, sel: '[data-testid="card-mean-score"]' },
      { name: 'exam-overview', hash: `#/exams/${ids.e2}?classId=${ids.classId}&examId=${ids.e2}`, sel: '[data-testid="exam-tab-overview"]' },
      { name: 'assistant', hash: `#/assistant?classId=${ids.classId}&examId=${ids.e2}`, sel: '[data-testid="assistant-page"]' }
    ]) {
      await go(win, p.hash, p.sel);
      const layout = await layoutOf(win);
      const file = `screenshots/1366x768-zoom125-${p.name}.png`;
      await win.screenshot({ path: path.join(shotsDir, `1366x768-zoom125-${p.name}.png`) });
      report.zoomChecks.push({ name: p.name, zoom: 1.25, file, layout });
    }
    await setZoom(app, 1);
  } finally {
    try { if (app) await app.close(); } catch { /* ignore */ }
    try { fs.rmSync(userDataDir, { recursive: true, force: true, maxRetries: 5 }); } catch { /* ignore */ }
  }
  const all = [...report.pages, ...report.zoomChecks];
  report.passed = all.length >= 20 && all.every((x) => x.layout && x.layout.horizontalOverflow === false && x.layout.hasMain);
  fs.writeFileSync(path.join(evidenceDir, 'layout-check.json'), JSON.stringify(report, null, 2) + '\n');
  console.log(`[V2 layout] passed=${report.passed} pages=${report.pages.length} zoom=${report.zoomChecks.length} overflow=${all.filter((x) => x.layout?.horizontalOverflow).length}`);
  if (!report.passed) process.exitCode = 1;
}

main().catch((err) => { console.error('[V2 layout] crashed', err); process.exit(1); });
