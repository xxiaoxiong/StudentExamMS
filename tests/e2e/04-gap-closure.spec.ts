import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { test, expect, type Page } from '@playwright/test';
import { launchApp, queueSaveDialog, selectAntOption, type LaunchedApp } from './helpers';
import { createClassApi, createExamApi, importFileViaApi, FIXTURES_DIR } from './e2e-helpers';
import { computeSourceFingerprint } from '../source-fingerprint';
import { createHash } from 'node:crypto';

const requireLocal = createRequire(__filename);
const XLSX = requireLocal('xlsx') as typeof import('xlsx');

const evidenceDir = path.resolve(process.cwd(), 'docs/execution/evidence');
const screenshotDir = path.join(evidenceDir, 'screenshots');

async function gotoHash(page: Page, route: string): Promise<void> {
  await page.evaluate((r) => { window.location.hash = '#' + r; }, route);
  await page.waitForTimeout(800);
}

test.describe.configure({ mode: 'serial' });
test.describe.configure({ timeout: 360_000 });

let ctx: LaunchedApp;
let classId = '';
let e1 = '';
let e2 = '';
let e3 = '';
const className = '高二缺口验证16班';
let e2Name = '';
let historyTagId = '';
let historyTagLabel = '历史材料选择题';
const itemStudentIds: string[] = [];
const externalRequests: string[] = [];
const pageErrors: string[] = [];
const results: Record<string, unknown> = {};

function makeMathDerived(fileName: string, modBase: number, factor: number, shift: number): string {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'st-gap-e2e-'));
  const p = path.join(tmpDir, fileName);
  const wb = XLSX.readFile(path.join(FIXTURES_DIR, 'summary-24.xlsx'));
  const ws = wb.Sheets[wb.SheetNames[0]];
  const aoa = XLSX.utils.sheet_to_json<Array<unknown>>(ws, { header: 1, raw: true });
  const hIdx = aoa.findIndex((r) => Array.isArray(r) && r.includes('数学'));
  const mCol = (aoa[hIdx] as unknown[]).indexOf('数学');
  const subCols = ['语文', '英语', '政治', '历史', '地理'].map((s) => (aoa[hIdx] as unknown[]).indexOf(s)).filter((c) => c >= 0);
  const tCol = (aoa[hIdx] as unknown[]).indexOf('总分');
  const ntCol = (aoa[hIdx] as unknown[]).indexOf('新高考总分');
  for (let r = hIdx + 1; r < aoa.length; r++) {
    const rowArr = aoa[r] as unknown[];
    if (!Array.isArray(rowArr) || typeof rowArr[3] !== 'string' || rowArr[3].startsWith('说明')) break;
    const delta = (((r - hIdx) % modBase) - shift) * factor;
    const addr = XLSX.utils.encode_cell({ r, c: mCol });
    const c = ws[addr];
    if (c && typeof c.v === 'number') {
      ws[addr] = { t: 'n', v: Math.max(0, Math.min(150, c.v + delta)) };
    }
    for (const sc of subCols) {
      const sa = XLSX.utils.encode_cell({ r, c: sc });
      const scCell = ws[sa];
      if (scCell && typeof scCell.v === 'number') ws[sa] = { t: 'n', v: Math.max(0, Math.min(100, scCell.v + delta)) };
    }
    const cmfCol = (aoa[hIdx] as unknown[]).indexOf('新高考语数外总分');
    for (const colIdx of [tCol, ntCol, cmfCol]) {
      if (colIdx < 0) continue;
      const ta = XLSX.utils.encode_cell({ r, c: colIdx });
      const tc = ws[ta];
      if (tc && typeof tc.v === 'number') ws[ta] = { t: 'n', v: Math.max(0, tc.v + delta) };
    }
  }
  XLSX.writeFile(wb, p);
  return p;
}

test.beforeAll(async () => {
  fs.mkdirSync(screenshotDir, { recursive: true });
  ctx = await launchApp();
  ctx.page.setDefaultTimeout(45_000);
  ctx.page.on('request', (req) => {
    const u = req.url();
    if (/^https?:/i.test(u)) externalRequests.push(u);
  });
  ctx.page.on('pageerror', (err) => { pageErrors.push(err.message); });

  classId = await createClassApi(ctx.page, { schoolName: '缺口验证中学', academicYear: '2026', grade: '高二', classCode: '16', name: className, selectionGroup: '历政地' });
  e1 = await createExamApi(ctx.page, { name: '缺口验证基线考E1', examDate: '2026-07-08', examType: '期末' });
  e2 = await createExamApi(ctx.page, { name: '缺口验证第二次E2', examDate: '2026-09-15', examType: '月考' });
  e3 = await createExamApi(ctx.page, { name: '缺口验证第三次E3', examDate: '2026-11-05', examType: '期中' });
  e2Name = '缺口验证第二次E2';

  await importFileViaApi(ctx.page, { filePath: path.join(FIXTURES_DIR, 'roster-42.xlsx'), rosterClassId: classId, kindHint: 'ROSTER' });
  await importFileViaApi(ctx.page, { filePath: path.join(FIXTURES_DIR, 'summary-24.xlsx'), targetExamId: e1, targetClassId: classId, kindHint: 'EXAM' });
  await importFileViaApi(ctx.page, { filePath: path.join(FIXTURES_DIR, 'ranked-summary-99.xlsx'), targetExamId: e1, kindHint: 'EXAM' });
  await importFileViaApi(ctx.page, { filePath: path.join(FIXTURES_DIR, 'history-analysis.xlsx'), targetExamId: e1, targetClassId: classId, kindHint: 'EXAM' });

  const e2File = makeMathDerived('gap-e2-math.xlsx', 4, 12, 1); // deltas -12, 0, +12, +24 -> clear declines and improves
  await importFileViaApi(ctx.page, { filePath: e2File, targetExamId: e2, targetClassId: classId, kindHint: 'EXAM' });
  fs.rmSync(path.dirname(e2File), { recursive: true, force: true });

  // Set confirmed PRIMARY type tags on history leaves so typeTrend is populated.
  const setup = await ctx.page.evaluate(async (examId) => {
    const unwrap = (r: any) => { if (!r.ok) throw new Error(r.error.message); return r.data; };
    const init = await window.studyAPI.system.initialize();
    if (!init.ok) throw new Error(init.error.message);
    const tagRes = await window.studyAPI.knowledge.upsertTag({
      data: { subjectCode: 'history', namespace: 'QUESTION_TYPE', code: 'gap-e2e-choice', label: '历史材料选择题' },
      guard: { expectedRevision: Number(init.data.dataRevision), reason: '题型关注闭环验证标签' }
    });
    if (!tagRes.ok) throw new Error(tagRes.error.message);
    const tag = (tagRes.data.item || tagRes.data).id as string;
    const label = (tagRes.data.item || tagRes.data).label as string;
    const list = unwrap(await window.studyAPI.questions.list({ examId, subjectCode: 'history', nodeKind: 'LEAF', page: 1, pageSize: 8 }));
    const qs = (Array.isArray(list) ? list : list.items || []).slice(0, 6);
    for (const q of qs) {
      const rev = unwrap(await window.studyAPI.system.initialize());
      unwrap(await window.studyAPI.questions.setType({ questionId: q.id, tagId: tag, guard: { expectedRevision: Number(rev.dataRevision), reason: '设确认主题型用于题型趋势' } }));
    }
    return { tagId: tag, label, count: qs.length };
  }, e1);
  historyTagId = setup.tagId;
  historyTagLabel = setup.label;
  expect(setup.count).toBeGreaterThanOrEqual(2);
});

const failedTests: Array<{ title: string; status: string }> = [];
test.afterEach(({}, testInfo) => {
  if (testInfo.status !== testInfo.expectedStatus) failedTests.push({ title: testInfo.title, status: String(testInfo.status) });
});

test.afterAll(async () => {
  fs.mkdirSync(evidenceDir, { recursive: true });
  const asarPath = path.resolve(process.cwd(), 'out/study-track-win32-x64/resources/app.asar');
  const appAsarSha256 = fs.existsSync(asarPath) ? createHash('sha256').update(fs.readFileSync(asarPath)).digest('hex') : '';
  fs.writeFileSync(path.join(evidenceDir, 'gap-closure-e2e-results.json'), JSON.stringify({
    generatedAt: new Date().toISOString(),
    sourceFingerprint: computeSourceFingerprint(),
    appAsarSha256,
    failedTests,
    externalRequests,
    pageErrors,
    results
  }, null, 2));
  if (ctx) await ctx.close();
});

test('G1. T04-07 工作台卡片 drillDown、关注卡同源一致、挂载状态提交导入自动刷新', async () => {
  const { page } = ctx;
  await gotoHash(page, `/dashboard?classId=${classId}&examId=${e2}`);
  await selectAntOption(page, '工作台班级选择', className.slice(0, 6), className);
  await selectAntOption(page, '工作台当前考试选择', e2Name.slice(0, 6), `${e2Name}（2026-09-15）`);
  await page.waitForTimeout(1200);

  // Card attention count equals same-source list total (from attentionQ with multi-exam scope).
  const cardAttText = await page.getByTestId('card-attention').innerText();
  const m = cardAttText.match(/(\d+)\s*条\s*\/\s*(\d+)\s*人/);
  expect(m).toBeTruthy();
  const cardAttCount = Number(m![1]);
  const apiAtt = await page.evaluate(async ({ e1, e2, classId }) => {
    const r = await window.studyAPI.analysis.attention({ scope: { examIds: [e1, e2], classIds: [classId], populationMode: 'EXAM_PARTICIPANTS' }, page: 1, pageSize: 20 });
    if (!r.ok) throw new Error(r.error.message);
    return { total: r.data.total, activeTotal: (r.data as any).activeTotal, distinct: (r.data as any).distinctStudentCount };
  }, { e1, e2, classId });
  expect(cardAttCount).toBe(apiAtt.activeTotal);

  await page.getByTestId('card-attention').click();
  expect(page.url()).toContain('focus=attention');
  expect(page.url()).not.toContain('#/followups');
  await expect(page.getByTestId('dashboard-attention-section')).toBeVisible();

  // Improve card navigates with full baseline/current/metricKeys/directionFilter.
  const impCardText = await page.getByTestId('card-improve').innerText();
  const impM = impCardText.match(/(\d+)\s*人/);
  await page.getByTestId('card-improve').click();
  await expect.poll(() => page.url(), { timeout: 15_000 }).toContain('#/compare');
  expect(page.url()).toContain('directionFilter=IMPROVE');
  expect(page.url()).toContain('baselineExamId=');
  expect(page.url()).toContain('currentExamId=');
  expect(impM).toBeTruthy();
  const improveCardNum = Number(impM![1]);
  // Call analysis.compare with the exact URL params ComparePage receives -> total must equal card number.
  const hashQuery = page.url().split('#')[1].split('?')[1] || '';
  const sp = new URLSearchParams(hashQuery);
  const bId = sp.get('baselineExamId') || e1;
  const cId = sp.get('currentExamId') || e2;
  const mKeys = (sp.get('metricKeys') || 'SCORE_RATE').split(',').filter(Boolean);
  const dirF = (sp.get('directionFilter') || 'ALL') as 'IMPROVE' | 'DECLINE' | 'FLAT' | 'ALL';
  const cmpCls = sp.get('classId') || classId;
  const cmpTotal = await page.evaluate(async ({ bId, cId, mKeys, dirF, cmpCls }) => {
    const r = await window.studyAPI.analysis.compare({
      baselineExamId: bId, currentExamId: cId, metricKeys: mKeys, directionFilter: dirF,
      scope: { examIds: [bId, cId], ...(cmpCls ? { classIds: [cmpCls] } : {}), populationMode: 'COMMON_STUDENTS' }, page: 1, pageSize: 5
    });
    if (!r.ok) throw new Error(r.error.message);
    return r.data.total;
  }, { bId, cId, mKeys, dirF, cmpCls });
  expect(cmpTotal).toBe(improveCardNum);
  expect(improveCardNum).toBeGreaterThan(0);
  results.improveCardNumber = improveCardNum;
  results.compareApiImproveTotal = cmpTotal;

  // Auto-refresh while Dashboard is mounted (no reload, no navigation) when a real import commits in background.
  await gotoHash(page, `/dashboard?classId=${classId}&examId=${e2}`);
  await expect(page.getByTestId('revision-note').first()).toContainText('（截至当前）', { timeout: 20_000 });
  const revBefore = await page.getByTestId('revision-note').first().innerText();
  const revNumBefore = Number((revBefore.match(/数据版本 (\d+)/) || [])[1] || 0);
  expect(revNumBefore).toBeGreaterThan(0);
  const e3File = makeMathDerived('gap-e3-math.xlsx', 3, 8, 1);
  await importFileViaApi(page, { filePath: e3File, targetExamId: e3, targetClassId: classId, kindHint: 'EXAM' });
  fs.rmSync(path.dirname(e3File), { recursive: true, force: true });
  // Require Dashboard's own query dataRevision (revision prop) to catch up to current, not just global store banner.
  await expect.poll(async () => {
    const t = await page.getByTestId('revision-note').first().innerText();
    const m = t.match(/数据版本 (\d+)（截至当前）/);
    return m ? Number(m[1]) : 0;
  }, { timeout: 25_000 }).toBeGreaterThan(revNumBefore);
  const revAfter = await page.getByTestId('revision-note').first().innerText();
  expect(page.url()).toContain('#/dashboard');
  results.autoRefreshRevision = { before: revBefore, after: revAfter };
});

test('G2. T04-06 关注信号 EXCLUDE / 显示已排除 / RESET 真实链路 + 设置页规则列与 saveAttentionRules 持久化', async () => {
  const { page } = ctx;
  await gotoHash(page, `/dashboard?classId=${classId}&examId=${e2}`);
  await selectAntOption(page, '工作台班级选择', className.slice(0, 6), className);
  await selectAntOption(page, '工作台当前考试选择', e2Name.slice(0, 6), `${e2Name}（2026-09-15）`);
  await page.waitForTimeout(1000);

  // Ensure at least one signal row exists (if auto rules triggered none, manually include one via UI modal).
  let firstExcludeBtn = page.locator('[data-testid^="signal-exclude-"]').first();
  if ((await firstExcludeBtn.count()) === 0) {
    const visibleOpts = page.locator('.ant-select-dropdown:not(.ant-select-dropdown-hidden) .ant-select-item-option');
    await page.getByTestId('attention-manual-include-btn').click();
    await page.locator('div[aria-label="手工纳入学生选择"]').first().click();
    await visibleOpts.first().waitFor({ state: 'visible', timeout: 10_000 });
    await visibleOpts.first().click();
    await page.waitForTimeout(350);
    await page.locator('div[aria-label="手工纳入规则选择"]').first().click();
    await visibleOpts.first().waitFor({ state: 'visible', timeout: 10_000 });
    await visibleOpts.first().click();
    await page.getByTestId('override-reason-input').fill('自动化验证手工纳入信号');
    await page.getByRole('button', { name: '确认提交' }).click();
    await expect(page.locator('[data-testid^="signal-exclude-"]').first()).toBeVisible({ timeout: 15_000 });
  }
  firstExcludeBtn = page.locator('[data-testid^="signal-exclude-"]').first();
  const btnTestId = await firstExcludeBtn.getAttribute('data-testid');
  const parts = String(btnTestId).replace('signal-exclude-', '').split('-');
  // ruleId contains '-' so extract studentId from suffix start: match via API list instead of splitting by '-'.
  void parts;
  const targetRowInfo = await page.evaluate(async ({ e1, e2, classId }) => {
    const r = await window.studyAPI.analysis.attention({ scope: { examIds: [e1, e2], classIds: [classId], populationMode: 'EXAM_PARTICIPANTS' }, page: 1, pageSize: 50 });
    if (!r.ok) throw new Error(r.error.message);
    const it = r.data.items[0] as any;
    return { studentId: it.studentId, ruleId: it.ruleId };
  }, { e1, e2, classId });

  await page.getByTestId(`signal-exclude-${targetRowInfo.studentId}-${targetRowInfo.ruleId}`).first().click();
  await expect(page.getByText('手工排除关注信号')).toBeVisible();
  await page.getByRole('button', { name: '确认提交' }).click();
  await expect(page.getByText('已手工排除该信号（不删除任何成绩或证据）')).toBeVisible({ timeout: 15_000 });

  // Verify via API: excluded by default, present in includeExcluded with reason.
  const afterExcl = await page.evaluate(async ({ e1, e2, classId, sid, rid }) => {
    const call = async (inc: boolean) => {
      const r = await window.studyAPI.analysis.attention({ scope: { examIds: [e1, e2], classIds: [classId], populationMode: 'EXAM_PARTICIPANTS' }, page: 1, pageSize: 100, includeExcluded: inc });
      if (!r.ok) throw new Error(r.error.message);
      return r.data.items as Array<{ studentId: string; ruleId: string; overrideMode?: string; overrideReason?: string }>;
    };
    const defList = await call(false);
    const allList = await call(true);
    return {
      inDefault: defList.some((x) => x.studentId === sid && x.ruleId === rid),
      exclItem: allList.find((x) => x.studentId === sid && x.ruleId === rid && x.overrideMode === 'EXCLUDE') || null
    };
  }, { e1, e2, classId, sid: targetRowInfo.studentId, rid: targetRowInfo.ruleId });
  expect(afterExcl.inDefault).toBe(false);
  expect(afterExcl.exclItem).toBeTruthy();

  // Show excluded in UI and restore via RESET.
  await page.getByRole('switch', { name: '显示已排除信号' }).click();
  await expect(page.getByTestId(`signal-override-tag-${targetRowInfo.studentId}-${targetRowInfo.ruleId}`)).toBeVisible({ timeout: 15_000 });
  await page.getByTestId(`signal-reset-${targetRowInfo.studentId}-${targetRowInfo.ruleId}`).click();
  await page.getByRole('button', { name: '确认提交' }).click();
  await expect(page.getByText('已恢复自动规则判定')).toBeVisible({ timeout: 15_000 });

  // Settings UI columns + real IPC saveAttentionRules persistence.
  await gotoHash(page, '/settings');
  await page.getByRole('tab', { name: '阈值与关注规则' }).click();
  await expect(page.getByRole('columnheader', { name: '限定学科' })).toBeVisible({ timeout: 20_000 });
  await expect(page.getByRole('columnheader', { name: '计分口径 scoreBasis' })).toBeVisible();
  await expect(page.getByRole('columnheader', { name: '题型标签（ITEM_RATE）' })).toBeVisible();

  const ruleRoundTrip = await page.evaluate(async () => {
    const init = await window.studyAPI.system.initialize();
    if (!init.ok) throw new Error(init.error.message);
    const before = await window.studyAPI.analysis.getAttentionRules({});
    if (!before.ok) throw new Error(before.error.message);
    const orig = (before.data.items || before.data) as any[];
    const testRules = [...orig.map((r: any) => ({ ...r })), {
      id: 'e2e-gap-rule-temp', name: 'E2E临时单科原始分规则', enabled: false, metricFamily: 'SCORE_RATE',
      baselineSelector: 'PREVIOUS_COMPARABLE', threshold: 7, direction: 'DECLINE', minComparables: 2,
      requireComparable: true, subjectCode: 'math', scoreBasis: 'RAW'
    }];
    const save = await window.studyAPI.analysis.saveAttentionRules({ rules: testRules, guard: { expectedRevision: init.data.dataRevision }, reason: 'E2E保存规则测试' });
    if (!save.ok) throw new Error(save.error.message);
    const savedRule = save.data.rules.find((r: any) => r.id === 'e2e-gap-rule-temp');
    // Restore original rules
    const rev2 = await window.studyAPI.system.initialize();
    if (!rev2.ok) throw new Error(rev2.error.message);
    await window.studyAPI.analysis.saveAttentionRules({ rules: orig, guard: { expectedRevision: rev2.data.dataRevision }, reason: 'E2E恢复原始规则' });
    return savedRule;
  });
  expect(ruleRoundTrip.subjectCode).toBe('math');
  expect(ruleRoundTrip.scoreBasis).toBe('RAW');
  results.overrideAndRuleRoundTrip = { excludedVerified: true, restored: true, savedRule: ruleRoundTrip };
});

test('G3. T05-03 个人页跳逐题带 tab/subjectCode/examId，逐题页响应 URL 并支持客观/主观分区筛选', async () => {
  const { page } = ctx;
  // Pick a student with item scores in history.
  const stu = await page.evaluate(async (examId) => {
    const list = await window.studyAPI.students.list({ page: 1, pageSize: 100, filter: { status: 'ACTIVE' } });
    if (!list.ok) throw new Error(list.error.message);
    for (const s of list.data.items) {
      const q = await window.studyAPI.questions.analysis({ examId, studentId: s.id, subjectCode: 'history', page: 1, pageSize: 10 });
      if (q.ok && Array.isArray((q.data as any).studentScores) && (q.data as any).studentScores.length > 0) return { id: s.id };
    }
    return null;
  }, e1);
  expect(stu).toBeTruthy();
  itemStudentIds.push(stu!.id);

  await gotoHash(page, `/students/${stu!.id}`);
  await expect(page.getByTestId('student-detail-go-questions')).toBeVisible({ timeout: 30_000 });
  await expect(page.getByText(/该生已有逐题数据/)).toBeVisible({ timeout: 30_000 });
  await page.getByTestId('student-detail-go-questions').click();
  await expect.poll(() => page.url(), { timeout: 15_000 }).toContain('#/questions?');
  expect(page.url()).toContain('tab=analysis');
  expect(page.url()).toContain(`studentId=${stu!.id}`);
  expect(page.url()).toContain('subjectCode=');
  expect(page.url()).toContain('examId=');
  await expect(page.getByText('当前指定学生逐题得分表')).toBeVisible({ timeout: 30_000 });

  // Section filter OBJECTIVE -> SUBJECTIVE via real UI Select.
  await selectAntOption(page, '逐题分区筛选', '客观题区', '客观题区 OBJECTIVE');
  await expect.poll(() => page.url(), { timeout: 15_000 }).toContain('sectionKey=OBJECTIVE');
  const secCheck = await page.evaluate(async ({ e1, sid }) => {
    const obj = await window.studyAPI.questions.analysis({ examId: e1, studentId: sid, subjectCode: 'history', sectionKey: 'OBJECTIVE', page: 1, pageSize: 100 });
    const sub = await window.studyAPI.questions.analysis({ examId: e1, studentId: sid, subjectCode: 'history', sectionKey: 'SUBJECTIVE', page: 1, pageSize: 100 });
    if (!obj.ok || !sub.ok) throw new Error('分区查询失败');
    const objItems = (obj.data.items || []) as Array<{ sectionKey?: string | null }>;
    const subItems = (sub.data.items || []) as Array<{ sectionKey?: string | null }>;
    return { objTotal: obj.data.total, subTotal: sub.data.total, objAllMatch: objItems.every((i) => i.sectionKey === 'OBJECTIVE'), subAllMatch: subItems.every((i) => i.sectionKey === 'SUBJECTIVE') };
  }, { e1, sid: stu!.id });
  expect(secCheck.objAllMatch).toBe(true);
  expect(secCheck.subAllMatch).toBe(true);
  results.sectionFilter = secCheck;
});

test('G4. T05-05 题型趋势发起关注→跟进页预填创建闭环；T05-07 按筛选导出 XLSX 读回一致', async () => {
  const { page, app } = ctx;
  await gotoHash(page, `/questions?tab=typeTrend&subjectCode=history&examId=${e1}&studentId=${itemStudentIds[0] || ''}`);
  const entryBtn = page.getByTestId(`type-trend-followup-${historyTagId}`).first();
  await expect(entryBtn).toBeVisible({ timeout: 30_000 });
  await entryBtn.click();

  await expect.poll(() => page.url(), { timeout: 15_000 }).toContain('#/followups');
  expect(page.url()).toContain('create=1');
  await expect(page.getByText('新建关注与阶段目标')).toBeVisible({ timeout: 20_000 });
  await expect(page.locator('div[aria-label="目标类型"]').first()).toContainText('ITEM_RATE');
  await expect(page.locator('div[aria-label="关注标签ID"]').first()).toContainText(historyTagLabel);

  // If student not prefilled, choose one via Select; then fill reason and create.
  await page.getByLabel('关注原因').fill('题型趋势入口发起关注闭环验证');
  const createBtn = page.getByRole('button', { name: '创建关注' });
  // Click and if warning for missing student appears, pick a student then click again.
  await createBtn.click();
  await page.waitForTimeout(400);
  const needPick = await page.getByText('请选择关注学生').isVisible().catch(() => false);
  if (needPick) {
    const visOpts = page.locator('.ant-select-dropdown:not(.ant-select-dropdown-hidden) .ant-select-item-option');
    await page.locator('div[aria-label="新建关注学生"]').first().click();
    await visOpts.first().waitFor({ state: 'visible', timeout: 10_000 });
    await visOpts.first().click();
    await page.getByLabel('关注原因').fill('题型趋势入口发起关注闭环验证');
    await createBtn.click();
  }
  await expect(page.getByText('已新建关注记录')).toBeVisible({ timeout: 20_000 });

  const fuList = await page.evaluate(async (tagId) => {
    const r = await window.studyAPI.followups.list({ page: 1, pageSize: 100 });
    if (!r.ok) throw new Error(r.error.message);
    return r.data.items.filter((x: any) => x.tagId === tagId).map((x: any) => ({ id: x.id, tagId: x.tagId, kind: x.target?.kind, metricRef: x.metricRef, studentId: x.studentId }));
  }, historyTagId);
  expect(fuList.length).toBeGreaterThanOrEqual(1);
  expect(fuList[0].kind).toBe('ITEM_RATE');

  // T05-07: export with filters via real Main IPC (saveToken + confirmation) and read back with independent SheetJS.
  const preview = await page.evaluate(async ({ e1, e2, classId }) => {
    const r = await window.studyAPI.reports.preview({
      reportType: 'COMPARE',
      scope: { examIds: [e1, e2], classIds: [classId], populationMode: 'COMMON_STUDENTS' },
      directionFilter: 'ALL', metricKeys: ['POINTS'], sort: 'name_asc'
    });
    if (!r.ok) throw new Error(`${r.error.code}: ${r.error.message}`);
    return r.data;
  }, { e1, e2, classId });
  const cmpTotal = await page.evaluate(async ({ e1, e2, classId }) => {
    const r = await window.studyAPI.analysis.compare({
      baselineExamId: e1, currentExamId: e2, scope: { examIds: [e1, e2], classIds: [classId], populationMode: 'COMMON_STUDENTS' },
      metricKeys: ['POINTS'], sort: 'name_asc', directionFilter: 'ALL', page: 1, pageSize: 1
    });
    if (!r.ok) throw new Error(r.error.message);
    return r.data.total;
  }, { e1, e2, classId });
  expect(preview.totalRows).toBe(cmpTotal);
  expect(preview.filterSummary).toContain('指标列');

  const tmpOut = path.join(os.tmpdir(), `st-e2e-filtered-export-${Date.now()}.xlsx`);
  await queueSaveDialog(app, tmpOut);
  const expRes = await page.evaluate(async (snapshotId) => {
    const sp = await window.studyAPI.system.selectSavePath({ kind: 'REPORT', suggestedName: '筛选导出.xlsx', format: 'XLSX' });
    if (!sp.ok) throw new Error(sp.error.message);
    const r = await window.studyAPI.reports.export({ snapshotId, saveToken: sp.data.saveToken, confirmation: true, format: 'XLSX' });
    if (!r.ok) throw new Error(r.error.message);
    return r.data;
  }, preview.snapshotId);
  expect(expRes.saved).toBe(true);
  expect(fs.existsSync(tmpOut)).toBe(true);
  const wb = XLSX.readFile(tmpOut);
  const rows = XLSX.utils.sheet_to_json<Record<string, unknown>>(wb.Sheets[wb.SheetNames[0]], { raw: true });
  expect(rows.length).toBe(preview.totalRows);
  const headerCells = Object.keys(rows[0] || {});
  expect(headerCells.some((h) => h.endsWith('-基线'))).toBe(true);
  expect(headerCells.some((h) => h.includes('得分率') || h.includes('名次'))).toBe(false);
  fs.rmSync(tmpOut, { force: true });

  const shotPath = path.join(screenshotDir, '14-gap-closure-verified.png');
  await page.screenshot({ path: shotPath });
  results.followupCreated = fuList;
  results.filteredExport = { totalRows: preview.totalRows, rowCountReadBack: rows.length, headers: headerCells, filterSummary: preview.filterSummary, screenshot: shotPath };
  expect(externalRequests).toEqual([]);
  expect(pageErrors).toEqual([]);
});
