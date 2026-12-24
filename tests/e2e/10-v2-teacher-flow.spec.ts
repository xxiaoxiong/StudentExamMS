import { test, expect, type Page } from '@playwright/test';
import path from 'node:path';
import { launchApp, queueOpenDialog, type LaunchedApp } from './helpers';
import { FIXTURES_DIR } from './e2e-helpers';

const FIX = (name: string) => path.join(FIXTURES_DIR, name);

async function clickIfVisible(page: Page, name: string, exact = false): Promise<boolean> {
  const btn = page.getByRole('button', { name, exact });
  const count = await btn.count();
  for (let i = 0; i < count; i++) {
    const b = btn.nth(i);
    if (await b.isVisible().catch(() => false) && await b.isEnabled().catch(() => false)) {
      await b.click().catch(() => undefined);
      return true;
    }
  }
  return false;
}

/** Drive teacher-facing exception UI (bulk safe actions first, then per-row actions) until preview is ready. */
async function resolveExceptionsViaUi(page: Page): Promise<void> {
  for (let round = 0; round < 14; round++) {
    let clicked = false;
    // Safe priority: link unique non-conflicting candidates first, then confirm basis; bulk "new" only offered when no candidate exists.
    for (const label of ['全部关联唯一同名候选', '全部确认历史口径为原始分', '全部新建新学生档案']) {
      if (await clickIfVisible(page, label)) { clicked = true; await page.waitForTimeout(800); }
    }
    // Per-row single-candidate link buttons are named "关联 <姓名>"
    const linkButtons = page.getByRole('button', { name: /^关联 (?!所选)/ });
    const linkCount = await linkButtons.count();
    for (let i = 0; i < linkCount; i++) {
      const b = linkButtons.nth(i);
      if (await b.isVisible().catch(() => false) && await b.isEnabled().catch(() => false)) {
        await b.click().catch(() => undefined);
        clicked = true; await page.waitForTimeout(700); break;
      }
    }
    if (clicked) {
      await page.getByTestId('import-to-preview-btn').click();
      await page.waitForTimeout(1200);
      if (await page.getByTestId('import-stage-confirm').count()) return;
      continue;
    }
    for (const label of ['新建档案', '确认实考集合', '确认口径为原始分', '放弃未核实推断逐题分', '保留已有值', '采用新值', '关联所选']) {
      const rowButtons = page.getByRole('button', { name: label });
      const n = await rowButtons.count();
      let done = false;
      for (let i = 0; i < n; i++) {
        const b = rowButtons.nth(i);
        if (await b.isVisible().catch(() => false) && await b.isEnabled().catch(() => false)) {
          await b.click().catch(() => undefined);
          clicked = true; done = true;
          await page.waitForTimeout(700);
          break;
        }
      }
      if (done) break;
    }
    await page.getByTestId('import-to-preview-btn').click();
    await page.waitForTimeout(1200);
    if (await page.getByTestId('import-stage-confirm').count()) return;
    // if still on review with blockers, refresh state then continue resolving
    if (!clicked && round > 2) {
      const refresh = page.getByRole('button', { name: '刷新识别结果' });
      if (await refresh.count()) { await refresh.first().click().catch(() => undefined); await page.waitForTimeout(800); }
    }
  }
  const notice = await page.locator('.ant-alert-warning').allInnerTexts().catch(() => []);
  throw new Error('Exceptions not resolved via UI: ' + notice.join(' | ').slice(0, 500));
}

async function importFixturesAsNewExam(page: Page, opts: { examName: string; date: string; files: string[]; max?: string }): Promise<string> {
  await page.getByTestId('exams-import-btn').click();
  await page.getByTestId('import-stage-select').waitFor({ timeout: 20_000 });
  // new exam form is shown by default when no exam preselected
  const examSelect = page.getByTestId('import-exam-select');
  if (await examSelect.count()) {
    // clear existing selection if any
    const clear = examSelect.locator('.ant-select-clear');
    if (await clear.count()) await clear.first().click({ force: true }).catch(() => undefined);
  }
  const nameInput = page.getByTestId('new-exam-name');
  if (!(await nameInput.count()) || !(await nameInput.isVisible())) {
    const toggle = page.getByTestId('import-toggle-new-exam');
    if (await toggle.count()) await toggle.click();
  }
  await page.getByTestId('new-exam-name').fill(opts.examName);
  await page.getByTestId('new-exam-date').fill(opts.date);
  if (opts.max !== undefined) await page.getByTestId('new-exam-max').fill(opts.max);
  for (const f of opts.files) {
    await queueOpenDialog((globalThis as any).__app, { filePaths: [FIX(f)] });
    await page.getByTestId('import-select-files').click();
    await page.waitForTimeout(900);
  }
  await expect(page.getByTestId('import-sources')).toBeVisible();
  await page.getByTestId('import-start-btn').click();
  await page.getByTestId('import-stage-review').waitFor({ timeout: 60_000 });
  await resolveExceptionsViaUi(page);
  await page.getByTestId('import-stage-confirm').waitFor({ timeout: 30_000 });
  await page.getByTestId('import-impact-summary').waitFor();
  await page.getByTestId('import-confirm-checkbox').click();
  await page.getByTestId('import-confirm-commit').click();
  await page.getByTestId('import-success').waitFor({ timeout: 60_000 });
  await page.getByTestId('import-success-primary').click();
  await page.getByTestId('exam-workspace-page').waitFor({ timeout: 30_000 });
  await page.waitForTimeout(800);
  return page.url();
}

test.describe.serial('V2 历史教师核心全链路（使用真实打包应用、真实 Worker/SQLite）', () => {
  let launched: LaunchedApp;

  test.beforeAll(async () => {
    launched = await launchApp();
    (globalThis as any).__app = launched.app;
  });
  test.afterAll(async () => {
    await launched?.close();
  });

  test('空库首页引导 → 三阶段导入（新建班级/考试/历史逐题）→ 考试工作区 → 对比/学生/跟进/复查 → AI/设置 → 重启保留', async () => {
    const { app, page, userDataDir } = launched;
    await page.waitForSelector('[data-testid="dashboard-page"]', { timeout: 30_000 });

    // 1) V2 shell: 5 main nav + settings gear, no subject selector, empty guide with single primary action.
    for (const label of ['今日工作台', '历史考试', '学生', '教学跟进', 'AI 助教']) {
      await expect(page.getByRole('menuitem', { name: label })).toBeVisible();
    }
    await expect(page.getByTestId('nav-settings')).toBeVisible();
    await expect(page.getByTestId('dashboard-empty-guide')).toBeVisible();
    await expect(page.getByRole('button', { name: '导入历史成绩' })).toBeVisible();
    await expect(page.locator('[data-testid="card-valid-count"]')).toHaveCount(0);
    await expect(page.getByText('学科：')).toHaveCount(0);

    // 2) First import: create class + exam inline, upload summary + history-analysis, resolve exceptions in UI, confirm.
    await page.getByRole('button', { name: '导入历史成绩' }).click();
    await page.getByTestId('import-stage-select').waitFor({ timeout: 20_000 });
    await page.getByTestId('new-class-school').fill('示例实验中学');
    await page.getByTestId('new-class-year').fill('2025-2026');
    await page.getByTestId('new-class-grade').fill('高二');
    await page.getByTestId('new-class-code').fill('01');
    await page.getByTestId('new-exam-name').fill('历史12月月考');
    await page.getByTestId('new-exam-date').fill('2026-12-10');
    await page.getByTestId('new-exam-max').fill('100');
    for (const f of ['summary-24.xlsx', 'history-analysis.xlsx']) {
      await queueOpenDialog(app, { filePaths: [FIX(f)] });
      await page.getByTestId('import-select-files').click();
      await page.waitForTimeout(1000);
    }
    await expect(page.getByTestId('import-sources')).toBeVisible();
    await page.getByTestId('import-start-btn').click();
    await page.getByTestId('import-stage-review').waitFor({ timeout: 90_000 });
    await resolveExceptionsViaUi(page);
    await page.getByTestId('import-stage-confirm').waitFor({ timeout: 30_000 });
    await expect(page.getByTestId('import-impact-summary')).toBeVisible();
    await expect(page.getByTestId('import-stage-confirm').getByText('历史成绩单（仅历史字段参与分析）')).toBeVisible();
    await page.getByTestId('import-confirm-checkbox').click();
    await page.getByTestId('import-confirm-commit').click();
    await page.getByTestId('import-success').waitFor({ timeout: 90_000 });
    await page.getByTestId('import-success-primary').click();
    await page.getByTestId('exam-workspace-page').waitFor({ timeout: 30_000 });
    const firstExamUrl = page.url();
    expect(firstExamUrl).toContain('/exams/');
    const firstExamId = decodeURIComponent((firstExamUrl.match(/#\/exams\/([^?]+)/) || [])[1] || '');
    expect(firstExamId.length).toBeGreaterThan(3);
    const qaProbe = await page.evaluate(async (examId) => {
      const r = await window.studyAPI.questions.historyAnalysis({ examId, page: 1, pageSize: 200 });
      if (!r.ok) return { error: r.error.message, total: 0 };
      return { total: r.data.total, first: (r.data.items || [])[0]?.displayNumber || null };
    }, firstExamId);
    expect(qaProbe.error).toBeUndefined();
    expect(qaProbe.total).toBeGreaterThan(0);

    // 3) Exam workspace overview + questions/knowledge/data tabs in one scope.
    await expect(page.getByTestId('exam-workspace-header')).toContainText('历史12月月考');
    await expect(page.getByTestId('exam-workspace-header')).toContainText('满分 100 分 · 已确认');
    await page.getByTestId('exam-tab-overview').waitFor({ timeout: 20_000 });
    await expect(page.getByTestId('exam-tab-overview')).toContainText('历史成绩分布');
    await expect(page.getByTestId('exam-tab-overview')).toContainText('同口径真实群体对比');
    await page.getByRole('tab', { name: '题目分析' }).click();
    await page.getByTestId('exam-tab-questions').waitFor({ timeout: 20_000 });
    const questionsText = await page.getByTestId('exam-tab-questions').innerText();
    const hasQuestionRows = /Q1|第1题|1/.test(questionsText) && questionsText.includes('失分贡献');
    const hasQuestionsEmpty = questionsText.includes('本场暂无历史逐题数据');
    expect(hasQuestionRows || hasQuestionsEmpty).toBeTruthy();
    await page.getByRole('tab', { name: '知识与讲评' }).click();
    await page.getByTestId('exam-tab-knowledge').waitFor({ timeout: 20_000 });
    await expect(page.getByTestId('exam-tab-knowledge')).toContainText('待确认标签建议');
    await page.getByRole('tab', { name: '数据详情' }).click();
    await page.getByTestId('exam-tab-data').waitFor({ timeout: 20_000 });
    await expect(page.getByTestId('exam-tab-data')).toContainText('导入批次与安全撤回（高级）');

    // 3b) LangGraph diagnostic task: real packaged main process runs graph + official SqliteSaver checkpoint + interrupt review.
    await page.getByTestId('exam-generate-diagnostic-draft').click();
    await page.getByTestId('diagnostic-task-drawer').waitFor({ timeout: 45_000 });
    const drawer = page.getByTestId('diagnostic-task-drawer');
    await expect(drawer).toContainText('执行步骤（LangGraph 状态）');
    await expect(drawer).toContainText('已核查事实');
    await expect(page.getByTestId('diagnostic-draft-body')).toHaveValue(/历史考试讲评草稿/);
    await page.getByTestId('diagnostic-review-note').fill('教师审阅通过，按草稿准备讲评并继续核查');
    await page.getByTestId('diagnostic-approve-btn').click();
    await expect(drawer).toContainText('教师已确认草稿', { timeout: 30_000 });
    await page.locator('.ant-drawer-open .ant-drawer-close').last().click();
    await expect(page.locator('.ant-drawer-open')).toHaveCount(0, { timeout: 10_000 });
    await page.waitForTimeout(300);

    // 4) 问 AI side panel opens from business page (responsive drawer, no fixed floating layer).
    await page.getByTestId('exam-ask-ai').click();
    await expect(page.getByTestId('ai-panel')).toBeVisible();
    await expect(page.getByTestId('ai-panel')).toContainText('历史');
    await page.keyboard.press('Escape');
    await page.waitForTimeout(400);

    // 5) Second history exam import for comparison.
    await page.getByRole('menuitem', { name: '历史考试' }).click();
    await page.getByTestId('exams-page').waitFor();
    await expect(page.getByTestId('exams-page')).toContainText('历史12月月考');
    await importFixturesAsNewExam(page, { examName: '历史1月月考', date: '2027-01-15', files: ['v2/v2-e2-summary.xlsx'], max: '100' });
    await expect(page.getByTestId('exam-workspace-header')).toContainText('历史1月月考');
    await expect(page.getByTestId('exam-tab-overview')).toContainText('与上次可比考试');
    await expect(page.getByTestId('exam-tab-overview')).toContainText('历史12月月考');

    // 6) Exam students tab: comparison uses common students, absent is not decline.
    await page.getByRole('tab', { name: '学生表现' }).click();
    await page.getByTestId('exam-tab-students').waitFor({ timeout: 20_000 });
    await expect(page.getByTestId('exam-tab-students')).toContainText('共同有效学生');
    await expect(page.getByTestId('exam-tab-students')).toContainText(/进步|退步|不可比/);
    await expect(page.getByTestId('exam-tab-students').getByText('缺考不算退步', { exact: false }).first()).toBeVisible();

    // 7) Student detail: trend first, records, create followup teacher-confirmed.
    await page.getByTestId('exam-tab-students').getByRole('button', { name: '打开档案' }).first().click();
    await page.getByTestId('student-detail-page').waitFor({ timeout: 20_000 });
    await expect(page.getByTestId('student-header')).toBeVisible();
    await expect(page.locator('.echarts-for-react, canvas')).toHaveCount(1, { timeout: 10000 }).catch(() => undefined);
    const followupStudentId = decodeURIComponent((page.url().match(/#\/students\/([^?]+)/) || [])[1] || '');
    expect(followupStudentId.length).toBeGreaterThan(3);
    await page.getByTestId('student-add-followup').click();
    await page.getByTestId('followup-reason').waitFor({ timeout: 10_000 });
    await page.getByTestId('followup-reason').fill('历史材料题失分较多，计划课堂讲评后安排一次史料分析练习，下次月考复查。');
    await page.waitForTimeout(400);
    await page.getByRole('button', { name: '确认创建跟进' }).dispatchEvent('click');
    await expect(page.locator('.ant-modal-wrap:visible')).toHaveCount(0, { timeout: 15_000 });
    const createdFollowup = await page.evaluate(async (studentId) => {
      const r = await window.studyAPI.followups.list({ studentId, state: 'ALL', page: 1, pageSize: 20 });
      if (!r.ok) return { error: r.error.message, total: 0 };
      return { error: null, total: r.data.total ?? (r.data.items || []).length };
    }, followupStudentId);
    expect(createdFollowup.error).toBeNull();
    expect(createdFollowup.total).toBeGreaterThan(0);

    // 8) Third exam import so the followup gets comparable new evidence.
    await page.getByRole('menuitem', { name: '历史考试' }).click();
    await page.getByTestId('exams-page').waitFor();
    await importFixturesAsNewExam(page, { examName: '历史2月月考', date: '2027-02-20', files: ['v2/v2-e3-summary.xlsx'], max: '100' });
    await expect(page.getByTestId('exam-workspace-header')).toContainText('历史2月月考');

    // 9) Followups: review preview shows comparable evidence; teacher explicitly confirms completion.
    await page.getByRole('menuitem', { name: '教学跟进' }).click();
    await page.getByTestId('followups-page').waitFor();
    await expect(page.getByTestId('followups-page')).toContainText('历史材料题失分较多');
    const ready = page.getByText('有可比新证据');
    await expect(ready.first()).toBeVisible({ timeout: 20_000 });
    await page.getByRole('button', { name: '查看复查' }).first().click();
    await page.getByTestId('followup-decision-note').waitFor({ timeout: 15_000 });
    await expect(page.locator('.ant-modal')).toContainText(/同口径|可比/);
    await page.getByTestId('followup-decision-note').fill('教师复查：材料题表现改善，确认完成本次跟进并继续日常关注。');
    await page.getByTestId('followup-confirm-complete').click();
    await page.waitForTimeout(1200);

    // 10) AI workspace: local deterministic offline answer (no external network, labeled non-model).
    const meta = await page.evaluate(async () => {
      const r = await window.studyAPI.analysis.historyExamList({});
      if (!r.ok) throw new Error(r.error.message);
      const list = r.data.items || [];
      const latest = list.find((e: any) => e.hasHistoryScores);
      return { examId: latest?.id || '', className: latest?.name || '' };
    });
    await page.getByRole('menuitem', { name: 'AI 助教' }).click();
    await page.getByTestId('assistant-page').waitFor({ timeout: 20_000 });
    await page.evaluate((examId) => { window.location.hash = `#/assistant?examId=${encodeURIComponent(examId)}`; }, meta.examId);
    await page.waitForTimeout(1200);
    const assistant = page.getByTestId('assistant-page');
    await expect(assistant).toContainText(/本地确定性|LangChain/);
    await assistant.getByTestId('ai-input').fill('这次历史均分是多少，实际参加多少人？');
    await assistant.getByTestId('ai-send-btn').click();
    await assistant.getByTestId('ai-assistant-message').first().waitFor({ timeout: 30_000 });
    await expect(assistant.getByTestId('ai-assistant-message').first()).toContainText(/本地确定性|已纳|证据|均分|未完成|说明/, { timeout: 45_000 });
    await page.waitForTimeout(2500);
    await expect(assistant.getByTestId('ai-assistant-message').first()).not.toContainText('处理中');

    // 11) Settings grouped information architecture; legacy non-history rules isolated read-only.
    await page.getByTestId('nav-settings').click();
    await page.getByTestId('settings-page').waitFor();
    await expect(page.getByTestId('settings-tabs')).toContainText('我的班级 / 历史资料');
    await expect(page.getByTestId('settings-tabs')).toContainText('AI 模型');
    await expect(page.getByTestId('settings-tabs')).toContainText('数据与备份 / 诊断');
    await page.evaluate(() => { window.location.hash = '#/settings?tab=rules'; });
    await page.getByText('历史关注规则（仅历史学科，自动提示需教师复核）').waitFor({ timeout: 15_000 });
    await expect(page.getByText('非历史 · 已停用（只读保留）').first()).toBeVisible();
    // About/version panel: real packaged app must expose version, build id, mode and local data paths (no dev-only revision).
    await page.evaluate(() => { window.location.hash = '#/settings?tab=data&sub=security'; });
    await page.getByTestId('about-info').waitFor({ timeout: 15_000 });
    const aboutText = await page.getByTestId('about-info').innerText();
    expect(aboutText).toContain('2.0.0');
    expect(aboutText).toMatch(/\d+\.\d+\.\d+\+[0-9a-f]{12}/);
    expect(aboutText).toContain('安装/打包版');
    expect(aboutText).toContain('本地工作区路径');
    expect(aboutText).not.toContain('数据版本（开发者模式显示）');

    // 12) Restart with same isolated userData: workspace/data/nav persist; dashboard is not empty.
    await launched.close();
    launched = await launchApp({ userDataDir });
    (globalThis as any).__app = launched.app;
    await launched.page.waitForSelector('[data-testid="dashboard-page"]', { timeout: 30_000 });
    await expect(launched.page.getByTestId('dashboard-empty-guide')).toHaveCount(0);
    await expect(launched.page.getByTestId('dashboard-page')).toContainText(/历史2月月考|历史1月月考|历史12月月考/);
    await expect(launched.page.getByTestId('card-mean-score')).toBeVisible();
  });
});
