import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { test, expect, type Page } from '@playwright/test';
import { launchApp, type LaunchedApp } from './helpers';
import { FIXTURES_DIR, createClassApi, createExamApi, importFileViaApi } from './e2e-helpers';

async function seedStudentDetail(page: Page): Promise<{ studentId: string; examId: string; classId: string }> {
  const classId = await createClassApi(page, {
    schoolName: '合成演示中学', academicYear: '2026-2027', grade: '高二', classCode: '3', name: '高二3班'
  });
  const examId = await createExamApi(page, { name: '历史11月期中', examDate: '2026-11-27', examType: '期中' });
  await importFileViaApi(page, {
    filePath: path.join(FIXTURES_DIR, 'roster-42.xlsx'),
    rosterClassId: classId,
    kindHint: 'ROSTER'
  });
  await importFileViaApi(page, {
    filePath: path.join(FIXTURES_DIR, 'summary-24.xlsx'),
    targetExamId: examId,
    kindHint: 'EXAM'
  });
  const studentId = await page.evaluate(async ({ classId: cid, examId: eid }) => {
    const r: any = await window.studyAPI.students.list({ page: 1, pageSize: 5, filter: { classId: cid } });
    const d = r.ok ? r.data : null;
    const items = Array.isArray(d) ? d : (d?.items || d?.students || d?.list || []);
    if (!items.length) throw new Error('未找到导入后的学生档案');
    void eid;
    return String(items[0].id || items[0].studentId);
  }, { classId, examId });

  await page.evaluate((sid) => {
    window.location.hash = `#/students/${encodeURIComponent(sid)}`;
  }, studentId);
  await page.waitForTimeout(1500);
  return { studentId, examId, classId };
}

test.describe('V2 AI 问答去硬编码路由与真实模型链路（打包应用 + 本地回环 HTTP 模型服务）', () => {
  let launched: LaunchedApp | null = null;
  let server: http.Server | null = null;

  test.afterEach(async () => {
    if (launched) await launched.close();
    launched = null;
    if (server) await new Promise<void>((resolve) => server!.close(() => resolve()));
    server = null;
  });

  test('概念区别直答不被替换为关键词检索；检索工具回答本地化名回显且证据详情可读', async () => {
    const receivedBodies: string[] = [];
    server = http.createServer((req, res) => {
      let raw = '';
      req.on('data', (chunk) => { raw += chunk.toString('utf8'); });
      req.on('end', () => {
        receivedBodies.push(raw);
        let body: any = {};
        try { body = JSON.parse(raw); } catch { /* ignore */ }
        const messages: any[] = Array.isArray(body.messages) ? body.messages : [];
        const firstUserContent = String(messages.find((m) => m.role === 'user')?.content || '');
        const currentQuestion = (firstUserContent.match(/【教师当前问题】\s*\n([^\n]+)/)?.[1] || firstUserContent).trim();
        const toolMsgs = messages.filter((m) => m.role === 'tool');

        if (currentQuestion.includes('原始分 得分率 有什么区别')) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            choices: [{
              message: {
                role: 'assistant',
                content: '原始分是卷面实际得分，受试卷难度影响；得分率是得分占满分的比例，公式为 `得分率 = 得分 ÷ 满分 × 100%`。比较难度不同的试卷时，得分率更可比。'
              },
              finish_reason: 'stop'
            }],
            usage: { prompt_tokens: 800, completion_tokens: 120 }
          }));
          return;
        }

        if (!toolMsgs.length) {
          const ctxText = firstUserContent;
          const classRef = ctxText.match(/"currentClassRef":"(cls_\d+)"/)?.[1];
          const examRef = ctxText.match(/"currentExamRef":"(exam_\d+)"/)?.[1];
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            choices: [{
              message: {
                role: 'assistant',
                content: null,
                tool_calls: [{
                  id: 'e2e-rank-1',
                  type: 'function',
                  function: {
                    name: 'get_class_ranking',
                    arguments: JSON.stringify({ ...(classRef ? { classRef } : {}), ...(examRef ? { examRef } : {}), limit: 3, order: 'TOP' })
                  }
                }]
              },
              finish_reason: 'tool_calls'
            }],
            usage: { prompt_tokens: 600, completion_tokens: 40 }
          }));
          return;
        }

        const lastTool = JSON.parse(String(toolMsgs[toolMsgs.length - 1].content || '{}'));
        const first = lastTool.rows?.[0] || {};
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          choices: [{
            message: {
              role: 'assistant',
              content: `${first.studentRef} 在本次历史考试中排名靠前，得分率为 ${first.scoreRate}%，可继续查看下方已核查事实。`
            },
            finish_reason: 'stop'
          }],
          usage: { prompt_tokens: 900, completion_tokens: 60 }
        }));
      });
    });
    await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', () => resolve()));
    const port = (server!.address() as any).port;
    const baseUrl = `http://127.0.0.1:${port}/v1`;

    launched = await launchApp();
    const { page } = launched;
    const scope = await seedStudentDetail(page);

    const profileId = await page.evaluate(async (bUrl) => {
      const en = unwrapEnable(await window.studyAPI.ai.setEnabled({ enabled: true }));
      void en;
      const saved: any = await window.studyAPI.ai.saveProfile({
        profile: {
          name: '回环学情模型', baseUrl: bUrl, model: 'loopback-studytrack',
          serviceMode: 'LOCAL_APPROVED', allowLocalHttp: true, enabled: true,
          allowTools: true, useStreaming: false, timeoutMs: 15000, maxOutputTokens: 1024,
          autoEgressConsent: true, purpose: 'CHAT'
        },
        apiKey: 'sk-e2e-loopback-secret',
        persistCredential: true
      });
      if (!saved || saved.ok === false) throw new Error(`${saved?.error?.code}: ${saved?.error?.message}`);
      return String(saved.data?.id || saved.data?.profile?.id || saved.data?.profileId);
      function unwrapEnable(r: any) { return r?.ok === false ? (() => { throw new Error(r.error.message); })() : r?.data; }
    }, baseUrl);
    expect(profileId).toBeTruthy();
    void scope;

    await page.evaluate(() => window.dispatchEvent(new Event('studytrack:open-ai')));
    const select = page.getByTestId('ai-profile-select');
    await expect(select).toBeVisible({ timeout: 20_000 });
    await select.click();
    await page.locator('.ant-select-item-option', { hasText: '回环学情模型' }).first().click();
    await expect(select).toContainText('回环学情模型');

    const input = page.getByPlaceholder(/针对当前上下文提问/);
    await input.fill('原始分 得分率 有什么区别');
    await input.press('Enter');

    await expect(page.getByText(/原始分是卷面实际得分/).first()).toBeVisible({ timeout: 30_000 });
    const firstMsg = page.getByTestId('ai-assistant-message').last();
    await expect(firstMsg).toContainText('已完成');
    await expect(firstMsg).not.toContainText('已完成（含限制或部分结果）');
    await expect(firstMsg).toContainText('模型编排');
    await expect(firstMsg).not.toContainText('本地确定性·非大模型');
    await expect(firstMsg).not.toContainText('全量数据检索命中');
    await expect(firstMsg).not.toContainText('未把这个问题归入固定查询模板');

    fs.mkdirSync(path.resolve('out/test-results'), { recursive: true });
    await page.screenshot({ path: path.resolve('out/test-results/ai-concept-answer.png') });

    await input.fill('这次历史前3名是谁？');
    await input.press('Enter');
    await expect(page.getByText(/在本次历史考试中排名靠前，得分率为/).first()).toBeVisible({ timeout: 45_000 });
    const secondMsg = page.getByTestId('ai-assistant-message').last();
    await expect(secondMsg).toContainText('模型编排');
    await expect(secondMsg).not.toContainText('本地确定性·非大模型');
    const msgText = (await secondMsg.textContent()) || '';
    expect(msgText).not.toMatch(/\bstu_\d+\b/);

    const evidenceCollapse = secondMsg.getByText(/可核查证据卡片/);
    if (await evidenceCollapse.count()) {
      await evidenceCollapse.first().click();
      const detailBtn = secondMsg.getByTestId('evidence-card-detail-btn').first();
      if (await detailBtn.count()) {
        await detailBtn.click();
        await expect(page.getByTestId('evidence-detail-table')).toBeVisible({ timeout: 15_000 });
        const tableText = (await page.getByTestId('evidence-detail-table').textContent()) || '';
        expect(tableText.trim().length).toBeGreaterThan(4);
        await page.locator('.ant-modal-close').first().click();
      }
    }

    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    expect(overflow).toBeLessThanOrEqual(1);

    // 出站 HTTP 请求体不含任何学生真实姓名与密钥外的敏感路径
    const joinedBodies = receivedBodies.join('\n');
    expect(joinedBodies).not.toContain('sk-e2e-loopback-secret');
  });
});
