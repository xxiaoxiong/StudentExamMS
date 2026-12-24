import { test, expect, type Page } from '@playwright/test';
import path from 'node:path';
import { launchApp, queueOpenDialog, type LaunchedApp } from './helpers';
import { FIXTURES_DIR } from './e2e-helpers';

const FIX = (name: string) => path.join(FIXTURES_DIR, name);

async function clickIfVisible(page: Page, name: string): Promise<boolean> {
  const b = page.getByRole('button', { name });
  const n = await b.count();
  for (let i = 0; i < n; i++) {
    if (await b.nth(i).isVisible().catch(() => false) && await b.nth(i).isEnabled().catch(() => false)) {
      await b.nth(i).click().catch(() => undefined);
      return true;
    }
  }
  return false;
}

async function resolveSimpleUi(page: Page): Promise<void> {
  for (let round = 0; round < 8; round++) {
    let clicked = false;
    for (const label of ['全部关联唯一同名候选', '全部新建新学生档案', '全部确认历史口径为原始分']) {
      if (await clickIfVisible(page, label)) { clicked = true; await page.waitForTimeout(700); }
    }
    const links = page.getByRole('button', { name: /^关联 (?!所选)/ });
    for (let i = 0; i < await links.count(); i++) {
      if (await links.nth(i).isVisible().catch(() => false)) { await links.nth(i).click().catch(() => undefined); clicked = true; await page.waitForTimeout(600); break; }
    }
    if (!clicked) {
      for (const label of ['新建档案', '确认实考集合', '确认口径为原始分']) {
        if (await clickIfVisible(page, label)) { clicked = true; await page.waitForTimeout(600); break; }
      }
    }
    await page.getByTestId('import-to-preview-btn').click();
    await page.waitForTimeout(1100);
    if (await page.getByTestId('import-stage-confirm').count()) return;
    if (!clicked && round > 1) break;
  }
  throw new Error('Could not clear exceptions in simple flow');
}

test.describe.serial('V2 导入边界与幂等（粘贴快速通道、满分待确认、取消清理、重复导入）', () => {
  let launched: LaunchedApp;
  test.beforeAll(async () => { launched = await launchApp(); });
  test.afterAll(async () => { await launched?.close(); });

  test('粘贴导入（满分待确认）→ 首页不伪造得分率/趋势 → 取消不残留考试 → 重复导入幂等不重复学生', async () => {
    const { app, page } = launched;
    await page.waitForSelector('[data-testid="dashboard-page"]', { timeout: 30_000 });
    await page.getByRole('button', { name: '导入历史成绩' }).click();
    await page.getByTestId('import-stage-select').waitFor({ timeout: 20_000 });

    // Fill inline new class + new exam without max (unknown), then paste table with other-subject column auto-ignored.
    await page.getByTestId('new-class-school').fill('示例实验中学');
    await page.getByTestId('new-class-year').fill('2025-2026');
    await page.getByTestId('new-class-grade').fill('高二');
    await page.getByTestId('new-class-code').fill('02');
    await page.getByTestId('new-exam-name').fill('历史粘贴月考');
    await page.getByTestId('new-exam-date').fill('2027-03-10');
    const paste = '姓名\t考号\t历史\t数学\t备注\n合成生A\t7700000001\t85\t90\t忽略\n合成生B\t7700000002\t缺考\t77\t缺考\n合成生C\t7700000003\t0\t66\t真0分';
    await page.getByText(/没有文件？粘贴表格文本/).click();
    await page.getByTestId('import-paste-text').fill(paste);
    await page.getByTestId('import-paste-btn').click();
    await page.getByTestId('import-stage-review').waitFor({ timeout: 60_000 });
    await resolveSimpleUi(page);
    await page.getByTestId('import-stage-confirm').waitFor({ timeout: 30_000 });
    await page.getByTestId('import-confirm-checkbox').click();
    await page.getByTestId('import-confirm-commit').click();
    await page.getByTestId('import-success').waitFor({ timeout: 60_000 });
    await page.getByTestId('import-success-primary').click();
    await page.getByTestId('exam-workspace-page').waitFor({ timeout: 30_000 });

    // Unknown max: raw score preserved, score-rate/comparison explicitly unavailable.
    await expect(page.getByTestId('exam-workspace-header')).toContainText('满分待确认');
    await expect(page.getByTestId('exam-tab-overview')).toContainText('满分待确认');
    await expect(page.getByTestId('exam-tab-overview')).not.toContainText(/平均得分率 \d/);

    await page.getByRole('menuitem', { name: '今日工作台' }).click();
    await page.getByTestId('dashboard-page').waitFor();
    await expect(page.getByTestId('card-mean-score')).toContainText('42.5');
    await expect(page.getByTestId('card-mean-score')).toContainText('满分待确认');
    await expect(page.getByTestId('card-delta')).toContainText('—');
    await expect(page.getByTestId('dashboard-trend')).toContainText('仅一场历史考试');

    // Cancel flow: choose existing class + new exam name, choose a real file then cancel at review step.
    await page.getByRole('menuitem', { name: '历史考试' }).click();
    await page.getByTestId('exams-page').waitFor();
    const before = await page.evaluate(async () => {
      const r = await window.studyAPI.analysis.historyExamList({});
      if (!r.ok) throw new Error(r.error.message);
      return (r.data.items || []).map((e: any) => e.id);
    });
    await page.getByTestId('exams-import-btn').click();
    await page.getByTestId('import-stage-select').waitFor({ timeout: 20_000 });
    // Ensure class selected (default first), new exam form open
    const nameInput = page.getByTestId('new-exam-name');
    if (!(await nameInput.count()) || !(await nameInput.isVisible())) await page.getByTestId('import-toggle-new-exam').click();
    await page.getByTestId('new-exam-name').fill('待取消历史考试');
    await page.getByTestId('new-exam-date').fill('2027-04-01');
    await queueOpenDialog(app, { filePaths: [FIX('summary-24.xlsx')] });
    await page.getByTestId('import-select-files').click();
    await expect(page.getByTestId('import-sources')).toBeVisible({ timeout: 10_000 });
    await page.getByTestId('import-start-btn').click();
    await page.getByTestId('import-stage-review').waitFor({ timeout: 60_000 });
    await page.getByTestId('import-review-cancel').click();
    await page.getByTestId('import-stage-select').waitFor({ timeout: 20_000 });
    await expect(page.getByText('已取消本次导入')).toBeVisible();
    const afterCancel = await page.evaluate(async () => {
      const r = await window.studyAPI.analysis.historyExamList({});
      if (!r.ok) throw new Error(r.error.message);
      return (r.data.items || []).map((e: any) => ({ id: e.id, name: e.name }));
    });
    expect(afterCancel.map((e: any) => e.id)).toEqual(before);
    expect(afterCancel.some((e: any) => e.name === '待取消历史考试')).toBe(false);

    // Repeated paste into same existing exam: idempotent, no duplicate students.
    await page.getByTestId('import-exam-select').click();
    await page.locator('.ant-select-dropdown:not(.ant-select-dropdown-hidden) .ant-select-item-option', { hasText: '历史粘贴月考' }).first().click();
    await page.waitForTimeout(400);
    await page.getByText(/没有文件？粘贴表格文本/).click();
    await page.getByTestId('import-paste-text').fill(paste);
    await page.getByTestId('import-paste-btn').click();
    await page.getByTestId('import-stage-review').waitFor({ timeout: 60_000 });
    await resolveSimpleUi(page);
    await page.getByTestId('import-stage-confirm').waitFor({ timeout: 30_000 });
    const impactText = await page.getByTestId('import-impact-summary').innerText();
    expect(impactText).toContain('保持不变（幂等）');
    await page.getByTestId('import-confirm-checkbox').click();
    await page.getByTestId('import-confirm-commit').click();
    await page.getByTestId('import-success').waitFor({ timeout: 60_000 });

    const verify = await page.evaluate(async () => {
      const exams = await window.studyAPI.analysis.historyExamList({});
      if (!exams.ok) throw new Error(exams.error.message);
      const target = (exams.data.items || []).find((e: any) => e.name === '历史粘贴月考');
      if (!target) throw new Error('exam missing');
      const ov = await window.studyAPI.analysis.historyExamOverview({ examId: target.id });
      if (!ov.ok) throw new Error(ov.error.message);
      // Use historyStudents (workspace-wide) to verify no duplicate synthetic students were created.
      const hs = await window.studyAPI.analysis.historyStudents({ page: 1, pageSize: 100 });
      if (!hs.ok) throw new Error(hs.error.message);
      return {
        examCount: (exams.data.items || []).filter((e: any) => e.name === '历史粘贴月考').length,
        valid: ov.data.metric.validCount,
        absent: ov.data.metric.absentCount,
        maxConfirmed: ov.data.metric.maxConfirmed,
        studentNames: (hs.data.items || []).map((s: any) => s.displayName)
      };
    });
    expect(verify.examCount).toBe(1);
    expect(verify.valid).toBe(2);
    expect(verify.absent).toBe(1);
    expect(verify.maxConfirmed).toBe(false);
    expect(new Set(verify.studentNames).size).toBe(verify.studentNames.length);
    expect(verify.studentNames.filter((n: string) => n.startsWith('合成生')).length).toBe(3);
  });
});
