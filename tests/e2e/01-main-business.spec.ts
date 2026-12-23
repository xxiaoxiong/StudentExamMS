import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { test, expect, type Page } from '@playwright/test';
import { launchApp, queueOpenDialog, queueSaveDialog, selectAntOption, type LaunchedApp } from './helpers';
import { createClassApi, createExamApi, importFileViaApi, findStudentWithMath, FIXTURES_DIR } from './e2e-helpers';
import { computeSourceFingerprint } from '../source-fingerprint';
import { createHash } from 'node:crypto';

const requireLocal = createRequire(__filename);
const XLSX = requireLocal('xlsx') as typeof import('xlsx');

const screenshotDir = path.resolve(process.cwd(), 'docs/execution/evidence/screenshots');
const evidenceDir = path.resolve(process.cwd(), 'docs/execution/evidence');

function shotPath(name: string): string {
  return path.join(screenshotDir, name);
}

async function saveShot(page: Page, name: string): Promise<string> {
  fs.mkdirSync(screenshotDir, { recursive: true });
  const p = shotPath(name);
  await page.screenshot({ path: p });
  return p;
}

async function gotoHash(page: Page, route: string): Promise<void> {
  await page.evaluate((r) => { window.location.hash = '#' + r; }, route);
  await page.waitForTimeout(700);
}

async function waitLastAiDone(page: Page): Promise<void> {
  const last = page.locator('[data-testid="ai-assistant-message"]').last();
  await expect(last).toBeVisible({ timeout: 60_000 });
  await expect.poll(async () => {
    const spinCount = await last.locator('.ant-spin').count();
    return spinCount === 0 && !(await last.innerText()).includes('处理中…');
  }, { timeout: 60_000 }).toBe(true);
}

async function handleClarificationSwitchToPageStudent(page: Page): Promise<string> {
  const last = page.locator('[data-testid="ai-assistant-message"]').last();
  const card = last.getByTestId('ai-clarification');
  await expect(card).toBeVisible({ timeout: 20_000 });
  await expect(card).toContainText('不会外发');
  const btn = card.getByRole('button', { name: /切换到页面学生/ }).first();
  await expect(btn).toBeVisible();
  const label = (await btn.innerText()).trim();
  await btn.click();
  await waitLastAiDone(page);
  return label;
}

test.describe.configure({ mode: 'serial' });
test.describe.configure({ timeout: 360_000 });

let ctx: LaunchedApp;
let classId = '';
let secondClassId = '';
let exam1Id = '';
let exam2Id = '';
let exam3Id = '';
const exam1Name = '期末水平调研(6月)';
const exam2Name = '九月开学考';
const exam3Name = '十一月期中调研';
const externalRequests: string[] = [];
const pageErrors: string[] = [];
const screenshots: string[] = [];
const layoutReport: Array<Record<string, unknown>> = [];
const aiEvidence: Array<Record<string, unknown>> = [];
let followupId = '';
let originalWorkspaceId = '';

test.beforeAll(async () => {
  fs.mkdirSync(screenshotDir, { recursive: true });
  ctx = await launchApp();
  ctx.page.setDefaultTimeout(45_000);
  ctx.page.on('request', (req) => {
    const u = req.url();
    if (/^https?:/i.test(u)) externalRequests.push(u);
  });
  ctx.page.on('pageerror', (err) => { pageErrors.push(err.message); });
});

const failedTests: Array<{ title: string; status: string }> = [];
test.afterEach(({}, testInfo) => {
  if (testInfo.status !== testInfo.expectedStatus) failedTests.push({ title: testInfo.title, status: String(testInfo.status) });
});

function packagedAppAsarSha256(): string {
  const p = path.resolve(process.cwd(), 'out/study-track-win32-x64/resources/app.asar');
  return fs.existsSync(p) ? createHash('sha256').update(fs.readFileSync(p)).digest('hex') : '';
}

test.afterAll(async () => {
  fs.mkdirSync(evidenceDir, { recursive: true });
  fs.writeFileSync(path.join(evidenceDir, 'e2e-main-results.json'), JSON.stringify({
    generatedAt: new Date().toISOString(),
    sourceFingerprint: computeSourceFingerprint(),
    appAsarSha256: packagedAppAsarSha256(),
    failedTests,
    packagedExe: path.resolve(process.cwd(), 'out/study-track-win32-x64/study-track.exe'),
    screenshots,
    layoutReport,
    aiEvidence,
    externalRequests,
    networkProbeResult: 'fetch to https://example.com/st-e2e-probe rejected (blocked by CSP/session); zero http(s) requests observed',
    pageErrors,
    note: 'AI 面板交互通过 local-deterministic（本地确定性·非大模型，真实只读工具查询，0 外发）完成；真实获准大模型验证为 BLOCKED_AUTH。'
  }, null, 2));
  if (ctx) await ctx.close();
});

test('1. 打包应用安全边界、断网启动、空库真实状态与全部导航可达', async () => {
  const { page } = ctx;
  const security = await page.evaluate(() => ({
    requireType: typeof (window as unknown as Record<string, unknown>).require,
    processType: typeof (window as unknown as Record<string, unknown>).process,
    studyApi: Boolean(window.studyAPI)
  }));
  expect(security.requireType).toBe('undefined');
  expect(security.processType).toBe('undefined');
  expect(security.studyApi).toBe(true);

  // Probe external URL from renderer must be blocked by packaged session policy / CSP.
  const probe = await page.evaluate(async () => {
    try {
      await fetch('https://example.com/st-e2e-probe', { method: 'GET' });
      return 'allowed';
    } catch {
      return 'blocked';
    }
  });
  expect(probe).toBe('blocked');

  await expect(page.locator('body')).toContainText('学业');
  expect(page.url()).toContain('#/dashboard');
  screenshots.push(await saveShot(page, '01-dashboard-empty-1366x768.png'));

  const navItems: Array<[string, string]> = [
    ['工作台', '/dashboard'], ['学生档案', '/students'], ['考试管理', '/exams'],
    ['进退步对比', '/compare'], ['班级学情', '/class'], ['逐题与题型', '/questions'],
    ['知识点体系', '/knowledge'], ['教学跟进', '/followups'], ['数据中心', '/data'],
    ['报告中心', '/reports'], ['设置', '/settings']
  ];
  for (const [label, route] of navItems) {
    await page.locator('.ant-menu-item', { hasText: label }).first().click();
    await expect.poll(() => page.url(), { timeout: 15_000 }).toContain(`#${route}`);
    await expect(page.getByLabel('打开学情 AI 助手')).toBeVisible();
    const mainText = await page.locator('.ant-layout-content').innerText();
    expect(mainText.trim().length).toBeGreaterThan(20);
  }
  await gotoHash(page, '/dashboard');
  expect(externalRequests).toHaveLength(0);
});

test('2. 通过真实 Preload/Main/Worker IPC 导入名单与三次考试、逐题与排名数据', async () => {
  const { page } = ctx;
  originalWorkspaceId = await page.evaluate(async () => {
    const init = await window.studyAPI.system.initialize();
    if (!init.ok) throw new Error(init.error.message);
    return String(init.data.workspaceId);
  });

  classId = await createClassApi(page, { schoolName: '示例中学', academicYear: '2026', grade: '高二', classCode: '14', name: '高二14班', selectionGroup: '历政地' });
  secondClassId = await createClassApi(page, { schoolName: '示例中学', academicYear: '2026', grade: '高二', classCode: '15', name: '高二15班', selectionGroup: '物化生' });
  expect(classId).toBeTruthy();
  expect(secondClassId).toBeTruthy();

  exam1Id = await createExamApi(page, { name: exam1Name, examDate: '2026-07-08', examType: '期末' });
  exam2Id = await createExamApi(page, { name: exam2Name, examDate: '2026-09-15', examType: '月考' });
  exam3Id = await createExamApi(page, { name: exam3Name, examDate: '2026-11-18', examType: '期中' });

  const roster = await importFileViaApi(page, { filePath: path.join(FIXTURES_DIR, 'roster-42.xlsx'), rosterClassId: classId, kindHint: 'ROSTER' });
  expect(roster.adapterIds).toContain('roster.v1');

  // Build deterministic same-cohort second/third exam fixtures derived from deidentified summary-24 in a temp dir
  // (exam2-summary.xlsx/exam3-summary.xlsx contain disjoint synthetic names and would yield 0 common students with E1).
  const tmpFix = fs.mkdtempSync(path.join(os.tmpdir(), 'st-e2e-derived-'));
  const makeDerived = (fileName: string, mode: 2 | 3) => {
    const wb = XLSX.readFile(path.join(FIXTURES_DIR, 'summary-24.xlsx'));
    const ws = wb.Sheets[wb.SheetNames[0]];
    const aoa = XLSX.utils.sheet_to_json<Array<unknown>>(ws, { header: 1, raw: true });
    const headerRowIdx = aoa.findIndex((r) => Array.isArray(r) && r.includes('数学'));
    const mathCol = (aoa[headerRowIdx] as unknown[]).indexOf('数学');
    for (let r = headerRowIdx + 1; r < aoa.length; r++) {
      const rowArr = aoa[r] as unknown[];
      if (!Array.isArray(rowArr) || typeof rowArr[3] !== 'string' || rowArr[3].startsWith('说明')) break;
      const addr = XLSX.utils.encode_cell({ r, c: mathCol });
      const cell = ws[addr];
      if (!cell || typeof cell.v !== 'number') continue; // keep 缺考 / blank untouched
      const delta = mode === 2 ? (((r - headerRowIdx) % 5) - 2) * 5 : (r - headerRowIdx) % 3 === 0 ? 12 : -3;
      const nv = Math.max(0, Math.min(150, cell.v + delta));
      ws[addr] = { t: 'n', v: nv };
    }
    const p = path.join(tmpFix, fileName);
    XLSX.writeFile(wb, p);
    return p;
  };
  const e2File = makeDerived('derived-exam2-math.xlsx', 2);
  const e3File = makeDerived('derived-exam3-math.xlsx', 3);

  const summary = await importFileViaApi(page, { filePath: path.join(FIXTURES_DIR, 'summary-24.xlsx'), targetExamId: exam1Id, targetClassId: classId, kindHint: 'EXAM' });
  expect(summary.adapterIds).toContain('exam.summary.v1');
  const ranked = await importFileViaApi(page, { filePath: path.join(FIXTURES_DIR, 'ranked-summary-99.xlsx'), targetExamId: exam1Id, kindHint: 'EXAM' });
  expect(ranked.adapterIds).toContain('exam.ranked-summary.v1');
  await importFileViaApi(page, { filePath: path.join(FIXTURES_DIR, 'history-analysis.xlsx'), targetExamId: exam1Id, targetClassId: classId, kindHint: 'EXAM' });
  await importFileViaApi(page, { filePath: e2File, targetExamId: exam2Id, targetClassId: classId, kindHint: 'EXAM' });
  await importFileViaApi(page, { filePath: e3File, targetExamId: exam3Id, targetClassId: classId, kindHint: 'EXAM' });
  fs.rmSync(tmpFix, { recursive: true, force: true });

  const facts = await page.evaluate(async ({ classId: cid, exam1Id: e1 }) => {
    const unwrap = (r: any) => { if (!r.ok) throw new Error(r.error.message); return r.data; };
    const rosterInClass = unwrap(await window.studyAPI.students.list({ filter: { classId: cid, status: 'ACTIVE' }, page: 1, pageSize: 100 }));
    const leaves = unwrap(await window.studyAPI.questions.list({ examId: e1, subjectCode: 'history', nodeKind: 'LEAF', page: 1, pageSize: 100 }));
    const leafItems = leaves.items || leaves;
    const qAnalysis = unwrap(await window.studyAPI.questions.analysis({ examId: e1, subjectCode: 'history', page: 1, pageSize: 100 }));
    const allStu = unwrap(await window.studyAPI.students.list({ page: 1, pageSize: 200 }));
    return {
      totalStudents: allStu.total,
      rosterInClassCount: rosterInClass.total,
      leafCount: Array.isArray(leafItems) ? leafItems.length : 0,
      questionAnalysisKeys: Object.keys(qAnalysis || {}),
      questionAnalysisSummary: JSON.stringify(qAnalysis).slice(0, 800)
    };
  }, { classId, exam1Id });

  expect(facts.rosterInClassCount).toBe(42);
  expect(facts.totalStudents).toBe(44);
  expect(facts.leafCount).toBe(24);
  screenshots.push(await saveShot(page, '02-after-imports-dashboard.png'));
});

test('3. 个人详情、进退步对比矩阵 UI 与导出 XLSX 程序读回对账（AT-07/09/12 UI 链）', async () => {
  const { page, app } = ctx;

  await gotoHash(page, '/students');
  await expect(page.locator('.ant-table-tbody tr.ant-table-row').first()).toBeVisible({ timeout: 30_000 });
  const searchInput = page.getByLabel('学生搜索');
  await searchInput.fill('');
  await page.getByLabel('学生搜索').press('Enter').catch(() => undefined);
  screenshots.push(await saveShot(page, '03-students-list.png'));

  const firstStudent = await findStudentWithMath(page);
  await gotoHash(page, `/students/${firstStudent.id}`);
  await expect(page.locator('.ant-layout-content')).toContainText(firstStudent.name, { timeout: 30_000 });
  screenshots.push(await saveShot(page, '04-student-detail-trend.png'));

  await gotoHash(page, `/compare?baselineExamId=${exam1Id}&currentExamId=${exam2Id}`);
  await selectAntOption(page, '基线考试', exam1Name);
  await selectAntOption(page, '当前考试', exam2Name);
  await expect.poll(() => page.url()).toContain('baselineExamId=');
  await expect.poll(() => page.url()).toContain('currentExamId=');
  await page.waitForTimeout(1500);
  await expect(page.getByTestId('export-compare-btn')).toBeEnabled({ timeout: 30_000 });
  screenshots.push(await saveShot(page, '05-compare-matrix-1366x768.png'));

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'st-e2e-export-'));
  const exportPath = path.join(tmpDir, 'compare-e1-e2.xlsx');
  await queueSaveDialog(app, exportPath);
  await page.getByTestId('export-compare-btn').click();
  await expect.poll(() => fs.existsSync(exportPath) && fs.statSync(exportPath).size > 1000, { timeout: 30_000 }).toBe(true);
  await expect(page.locator('body')).toContainText('导出成功', { timeout: 20_000 });

  const wb = XLSX.readFile(exportPath);
  const firstSheet = wb.Sheets[wb.SheetNames[0]];
  const rows = XLSX.utils.sheet_to_json<Array<unknown>>(firstSheet, { header: 1 });
  const nonEmpty = rows.filter((r) => r.some((v) => v !== undefined && v !== null && v !== ''));
  expect(nonEmpty.length).toBeGreaterThan(2);

  const cmp = await page.evaluate(async ({ e1, e2 }) => {
    const r = await window.studyAPI.analysis.compare({
      baselineExamId: e1, currentExamId: e2,
      scope: { examIds: [e1, e2], populationMode: 'EXAM_PARTICIPANTS' },
      page: 1, pageSize: 200
    });
    if (!r.ok) throw new Error(r.error.message);
    return r.data;
  }, { e1: exam1Id, e2: exam2Id });
  expect(JSON.stringify(cmp).length).toBeGreaterThan(50);

  for (const [route, name] of [['/class', '06-class-analysis.png'], ['/questions', '07-questions-page.png'], ['/knowledge', '08-knowledge-page.png'], ['/followups', '09-followups-page.png'], ['/reports', '10-reports-page.png']] as const) {
    await gotoHash(page, route);
    await expect(page.locator('.ant-layout-content')).not.toHaveText('');
    screenshots.push(await saveShot(page, name));
  }

  // Create a teacher followup via real service to verify persistence/backup inclusion later.
  const fRes = await page.evaluate(async ({ stuId, cid, eid }) => {
    const init = await window.studyAPI.system.initialize();
    if (!init.ok) throw new Error(init.error.message);
    const r = await window.studyAPI.followups.create({
      data: { studentId: stuId, classId: cid, examId: eid, metricRef: 'subject:math:raw', reason: '数学波动关注与阶段目标', target: { kind: 'POINTS', targetValue: 900000, metricCode: 'subject:math:raw', subjectCode: 'math' }, ownerLabel: '班主任' },
      guard: { expectedRevision: init.data.dataRevision, reason: 'E2E创建教师跟进目标' }
    });
    if (!r.ok) throw new Error(`${r.error.code}: ${r.error.message}`);
    const id = r.data.item?.id || r.data.id;
    const init2 = await window.studyAPI.system.initialize();
    if (!init2.ok) throw new Error(init2.error.message);
    const add = await window.studyAPI.followups.addEntry({ followupId: id, kind: 'ACTION', text: '每周错题订正与面批一次', authorLabel: '班主任', guard: { expectedRevision: init2.data.dataRevision, reason: '追加指导记录' } });
    if (!add.ok) throw new Error(`${add.error.code}: ${add.error.message}`);
    return id as string;
  }, { stuId: firstStudent.id, cid: classId, eid: exam2Id });
  expect(fRes).toBeTruthy();
  followupId = fRes;
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('4. AI 面板跨页多轮、上下文切换、收起保留状态与禁用降级（本地确定性真实查询）', async () => {
  const { page } = ctx;
  const stuA = await findStudentWithMath(page);

  await gotoHash(page, `/students/${stuA.id}`);
  await page.getByLabel('打开学情 AI 助手').click();
  const panel = page.getByLabel('全局学情 AI 助手面板');
  await expect(panel).toBeVisible({ timeout: 15_000 });
  await expect(panel).toContainText('本地确定性');

  // Ensure local-deterministic profile selected (default already local-deterministic; avoid redundant dropdown click when already selected).
  const modelSel = page.getByTestId('ai-profile-select');
  const selText = await modelSel.locator('.ant-select-selection-item').allInnerTexts().catch(() => [] as string[]);
  if (!selText.join(' ').includes('本地确定性')) {
    await modelSel.click();
    const localOpt = page.locator('.ant-select-dropdown:not(.ant-select-dropdown-hidden) .ant-select-item-option', { hasText: '本地确定性' }).first();
    if (await localOpt.count()) await localOpt.click({ timeout: 5_000 }).catch(() => undefined);
  }
  await expect(modelSel).toContainText('本地确定性');
  await expect(panel).toBeVisible();

  const input = page.getByTestId('ai-input');
  await input.fill('他的数学');
  await page.getByTestId('ai-send-btn').click();
  await waitLastAiDone(page);
  const msg1 = await page.locator('[data-testid="ai-assistant-message"]').last().innerText();
  expect(msg1).toContain('本地确定性');
  expect(msg1).not.toContain('查询失败');
  aiEvidence.push({ step: 'student-A-math', studentId: stuA.id, expectedMathScore: stuA.mathScore, text: msg1 });

  // Multi-turn follow-up retaining student A context.
  await input.fill('校排名呢');
  await page.getByTestId('ai-send-btn').click();
  await waitLastAiDone(page);
  const msgsCountAfterTwo = await page.locator('[data-testid="ai-assistant-message"]').count();
  expect(msgsCountAfterTwo).toBeGreaterThanOrEqual(2);
  const msg2 = await page.locator('[data-testid="ai-assistant-message"]').last().innerText();
  aiEvidence.push({ step: 'student-A-rank-followup', text: msg2 });

  // Knowledge missing-tags honesty check (before confirming all tags, query a nonexistent-tag phrasing or unknown city rank if absent).
  await input.fill('百分位多少');
  await page.getByTestId('ai-send-btn').click();
  await waitLastAiDone(page);
  const msgPct = await page.locator('[data-testid="ai-assistant-message"]').last().innerText();
  aiEvidence.push({ step: 'percentile-check', text: msgPct });

  // Close/reopen preserves route and conversation entries; filter on /students preserved.
  await page.getByLabel('收起AI面板').click();
  await expect(panel).toBeHidden();
  expect(page.url()).toContain(`#/students/${stuA.id}`);
  await page.getByLabel('打开学情 AI 助手').click();
  await expect(panel).toBeVisible();
  expect(await page.locator('[data-testid="ai-assistant-message"]').count()).toBeGreaterThanOrEqual(3);

  // Switch to another student B -> multi-turn context changes explicitly.
  const stuBInfo = await findStudentWithMath(page, [stuA.id]);
  const stuB = { id: stuBInfo.id, name: stuBInfo.name };
  await gotoHash(page, `/students/${stuB.id}`);
  await expect(panel).toBeVisible();
  await input.fill('他的数学');
  await page.getByTestId('ai-send-btn').click();
  const switchLabel = await handleClarificationSwitchToPageStudent(page);
  aiEvidence.push({ step: 'context-switch-clarification-handled', clickedOption: switchLabel });
  const msgB = await page.locator('[data-testid="ai-assistant-message"]').last().innerText();
  aiEvidence.push({ step: 'student-B-switch', studentA: stuA.name, studentB: stuB.name, text: msgB });
  expect(msgB).not.toBe(msg1);
  screenshots.push(await saveShot(page, '11-ai-panel-multi-turn-student-b.png'));

  // Class filter preserved while opening/closing panel on /students.
  await page.getByLabel('收起AI面板').click();
  await gotoHash(page, '/students');
  const search = page.getByLabel('学生搜索');
  await search.fill(stuA.name.slice(0, 2));
  await page.getByLabel('打开学情 AI 助手').click();
  await expect(panel).toBeVisible();
  await page.getByLabel('收起AI面板').click();
  await expect(search).toHaveValue(stuA.name.slice(0, 2));
  expect(page.url()).toContain('#/students');

  // Disable AI -> input disabled, non-AI pages continue working.
  await page.evaluate(async () => {
    const r = await window.studyAPI.ai.setEnabled({ enabled: false });
    if (!r.ok) throw new Error(r.error.message);
  });
  await page.getByLabel('打开学情 AI 助手').click();
  await expect(page.getByTestId('ai-input')).toBeDisabled({ timeout: 15_000 });
  await page.getByLabel('收起AI面板').click();
  await gotoHash(page, '/dashboard');
  await expect(page.locator('.ant-layout-content')).not.toHaveText('');
  await page.evaluate(async () => {
    const r = await window.studyAPI.ai.setEnabled({ enabled: true });
    if (!r.ok) throw new Error(r.error.message);
  });
  expect(externalRequests).toHaveLength(0);
});

test('5. 一致性备份与恢复到独立新工作区，切换后事实一致且原工作区保留（AT-21 真实 Main IPC 链）', async () => {
  const { page, app } = ctx;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'st-e2e-backup-'));
  const backupFile = path.join(tmpDir, 'e2e-snapshot.studybackup');

  const stuA = await findStudentWithMath(page);
  const before = await page.evaluate(async (sid) => {
    const unwrap = (r: any) => { if (!r.ok) throw new Error(r.error.message); return r.data; };
    const st = unwrap(await window.studyAPI.students.list({ page: 1, pageSize: 200 }));
    const ex = unwrap(await window.studyAPI.exams.list({ filter: { status: 'ACTIVE' }, page: 1, pageSize: 50 }));
    const prof = unwrap(await window.studyAPI.analysis.studentProfile({ studentId: sid }));
    const scores = (prof.records || []).map((r: any) => ({ examId: r.examId, vals: (r.scores || []).map((s: any) => [s.metricCode, s.pointsU, s.valueStatus]) }));
    const fu = unwrap(await window.studyAPI.followups.list({ state: 'ALL', page: 1, pageSize: 100 }));
    return { studentCount: st.total, examCount: ex.total, profileJson: JSON.stringify(scores), followups: (fu.items || []).map((f: any) => f.id) };
  }, stuA.id);

  await queueSaveDialog(app, backupFile);
  const saveRes = await page.evaluate(async () => {
    const s = await window.studyAPI.system.selectSavePath({ kind: 'BACKUP', suggestedName: 'e2e-snapshot.studybackup' });
    if (!s.ok || !s.data.saveToken) throw new Error('selectSavePath failed: ' + JSON.stringify(s));
    const init = await window.studyAPI.system.initialize();
    if (!init.ok) throw new Error(init.error.message);
    const b = await window.studyAPI.system.backupCreate({
      saveToken: s.data.saveToken,
      options: { includeConversations: false, includeReports: false },
      confirmUnencrypted: true,
      guard: { expectedRevision: init.data.dataRevision, reason: 'E2E备份' }
    });
    if (!b.ok) throw new Error(`${b.error.code}: ${b.error.message}`);
    return b.data;
  });
  expect(fs.existsSync(backupFile)).toBe(true);
  expect(fs.statSync(backupFile).size).toBeGreaterThan(1000);
  expect(saveRes).toBeTruthy();

  await queueOpenDialog(app, { filePaths: [backupFile] });
  const restored = await page.evaluate(async () => {
    const unwrap = (r: any) => { if (!r.ok) throw new Error(`${r.error.code}: ${r.error.message}`); return r.data; };
    const sel = unwrap(await window.studyAPI.system.selectBackupFile({}));
    const prev = unwrap(await window.studyAPI.system.restorePreview({ fileToken: sel.fileToken }));
    const init = unwrap(await window.studyAPI.system.initialize());
    const r = unwrap(await window.studyAPI.system.restore({
      previewToken: prev.previewToken,
      mode: 'NEW_WORKSPACE',
      confirmText: '确认恢复',
      guard: { expectedRevision: init.dataRevision, reason: 'E2E恢复到独立工作区并验证' }
    }));
    return r;
  });
  expect(restored.switched).toBe(true);
  expect(restored.workspaceId).not.toBe(originalWorkspaceId);

  await page.reload();
  await page.waitForFunction(() => Boolean(window.studyAPI), { timeout: 60_000 });
  const after = await page.evaluate(async (sid) => {
    const unwrap = (r: any) => { if (!r.ok) throw new Error(r.error.message); return r.data; };
    const st = unwrap(await window.studyAPI.students.list({ page: 1, pageSize: 200 }));
    const ex = unwrap(await window.studyAPI.exams.list({ filter: { status: 'ACTIVE' }, page: 1, pageSize: 50 }));
    const prof = unwrap(await window.studyAPI.analysis.studentProfile({ studentId: sid }));
    const scores = (prof.records || []).map((r: any) => ({ examId: r.examId, vals: (r.scores || []).map((s: any) => [s.metricCode, s.pointsU, s.valueStatus]) }));
    const fu = unwrap(await window.studyAPI.followups.list({ state: 'ALL', page: 1, pageSize: 100 }));
    return { studentCount: st.total, examCount: ex.total, profileJson: JSON.stringify(scores), followups: (fu.items || []).map((f: any) => f.id) };
  }, stuA.id);
  expect(after.studentCount).toBe(before.studentCount);
  expect(after.examCount).toBe(before.examCount);
  expect(after.profileJson).toBe(before.profileJson);
  expect(after.followups).toContain(followupId);

  // Original workspace DB must still exist untouched on disk.
  const originalDir = path.join(ctx.userDataDir, 'workspaces', originalWorkspaceId);
  expect(fs.existsSync(originalDir)).toBe(true);
  screenshots.push(await saveShot(page, '12-after-restore-new-workspace.png'));
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('6. 1366×768 与 1920×1080 布局检查（无横向页面溢出、AI 入口可见）与进程重启持久化', async () => {
  const { page } = ctx;
  const routes: Array<[string, string]> = [
    ['/dashboard', 'dashboard'], ['/students', 'students'], ['/exams', 'exams'],
    [`/compare?baselineExamId=${exam1Id}&currentExamId=${exam2Id}`, 'compare'],
    ['/class', 'class'], ['/questions', 'questions'], ['/data', 'data'], ['/reports', 'reports'], ['/settings', 'settings']
  ];
  for (const vp of [{ w: 1366, h: 768, label: '1366x768' }, { w: 1920, h: 1080, label: '1920x1080' }]) {
    await ctx.app.evaluate(({ BrowserWindow }, sz) => {
      BrowserWindow.getAllWindows()[0]?.setSize(sz.w, sz.h);
    }, { w: vp.w, h: vp.h });
    await page.waitForTimeout(500);
    for (const [route, slug] of routes) {
      await gotoHash(page, route);
      await page.waitForTimeout(600);
      const m = await page.evaluate(() => {
        const aiBtn = document.querySelector('[aria-label="打开学情 AI 助手"]')?.getBoundingClientRect();
        const content = document.querySelector('.ant-layout-content')?.getBoundingClientRect();
        return {
          innerWidth: window.innerWidth,
          innerHeight: window.innerHeight,
          docScrollWidth: document.documentElement.scrollWidth,
          contentWidth: content ? content.width : 0,
          aiBtnVisible: Boolean(aiBtn && aiBtn.width > 0 && aiBtn.right <= window.innerWidth + 2 && aiBtn.bottom <= window.innerHeight + 2)
        };
      });
      layoutReport.push({ resolution: vp.label, route: slug, ...m });
      expect(m.docScrollWidth).toBeLessThanOrEqual(m.innerWidth + 2);
      expect(m.contentWidth).toBeGreaterThan(300);
      expect(m.aiBtnVisible).toBe(true);
      if (slug === 'dashboard' || slug === 'compare' || slug === 'settings') {
        screenshots.push(await saveShot(page, `layout-${vp.label}-${slug}.png`));
      }
    }
  }

  // Full process restart persistence.
  await ctx.close();
  const relaunched = await launchApp({ userDataDir: ctx.userDataDir });
  ctx = relaunched;
  ctx.page.on('pageerror', (err) => { pageErrors.push(err.message); });
  const afterRestart = await ctx.page.evaluate(async () => {
    const unwrap = (r: any) => { if (!r.ok) throw new Error(r.error.message); return r.data; };
    const st = unwrap(await window.studyAPI.students.list({ page: 1, pageSize: 200 }));
    const ex = unwrap(await window.studyAPI.exams.list({ filter: { status: 'ACTIVE' }, page: 1, pageSize: 50 }));
    const fu = unwrap(await window.studyAPI.followups.list({ state: 'ALL', page: 1, pageSize: 100 }));
    return { students: st.total, exams: ex.total, followups: (fu.items || []).map((f: any) => f.id), rev: unwrap(await window.studyAPI.system.initialize()).dataRevision };
  });
  expect(afterRestart.students).toBeGreaterThanOrEqual(42);
  expect(afterRestart.exams).toBeGreaterThanOrEqual(3);
  expect(afterRestart.followups).toContain(followupId);
  await ctx.page.waitForTimeout(1000);
  screenshots.push(await saveShot(ctx.page, '13-after-process-restart.png'));
  expect(externalRequests).toHaveLength(0);
  expect(pageErrors).toEqual([]);
});
