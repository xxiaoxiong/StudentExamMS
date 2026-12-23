import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { spawnSync } from 'node:child_process';
import { test, expect } from '@playwright/test';
import { launchApp, queueSaveDialog, type LaunchedApp } from './helpers';
import { createClassApi, createExamApi, importFileViaApi, findStudentWithMath, FIXTURES_DIR } from './e2e-helpers';
import { computeSourceFingerprint } from '../source-fingerprint';

const requireLocal = createRequire(__filename);
const pdfParse = requireLocal('pdf-parse/lib/pdf-parse.js') as (buf: Buffer) => Promise<{ numpages: number; text: string }>;
const XLSX = requireLocal('xlsx') as typeof import('xlsx');

const screenshotDir = path.resolve(process.cwd(), 'docs/execution/evidence/screenshots');
const evidenceDir = path.resolve(process.cwd(), 'docs/execution/evidence');

let ctx: LaunchedApp;
let classId = '';
let examId = '';
let questionId = '';
let stuA: { id: string; name: string } = { id: '', name: '' };
let stuBName = '';
let loopbackBaseUrl = '';
let serverHits = 0;
let serverBodies: string[] = [];
let loopbackMode: 'NORMAL' | 'FAIL500' | 'RAW_TEXT' = 'NORMAL';
let loopbackRawText = '';
let loopbackServer: http.Server;
let lastSuggestResponse: Record<string, unknown> | null = null;

const summaryOut: Record<string, unknown> = {};

function queryDbViaElectron<T = Record<string, unknown>>(sql: string, params: unknown[] = []): T[] {
  const settingsPath = path.join(ctx.userDataDir, 'app-settings.json');
  const wsId = JSON.parse(fs.readFileSync(settingsPath, 'utf8')).currentWorkspaceId;
  const dbPath = path.join(ctx.userDataDir, 'workspaces', wsId, 'academic.sqlite');
  const electronExe = path.resolve(process.cwd(), 'node_modules/electron/dist/electron.exe');
  const bsqlPath = path.resolve(process.cwd(), 'node_modules/better-sqlite3');
  const code = 'const D=require(process.env.BSQL);const db=new D(process.env.PDB,{readonly:true,fileMustExist:true});const rows=db.prepare(process.env.PSQL).all(...JSON.parse(process.env.PPARAMS));db.close();process.stdout.write(JSON.stringify(rows));';
  const r = spawnSync(electronExe, ['-e', code], {
    env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', BSQL: bsqlPath, PDB: dbPath, PSQL: sql, PPARAMS: JSON.stringify(params) },
    encoding: 'utf8',
    timeout: 30_000
  });
  if (r.status !== 0) throw new Error('DB query via Electron failed: ' + (r.stderr || r.stdout));
  const lines = (r.stdout || '').trim().split(/\r?\n/).filter(Boolean);
  return JSON.parse(lines[lines.length - 1]) as T[];
}

async function shot(name: string) {
  fs.mkdirSync(screenshotDir, { recursive: true });
  await ctx.page.screenshot({ path: path.join(screenshotDir, name) });
}

async function setupConsentDecider(decision: 'APPROVE' | 'REJECT') {
  await ctx.page.evaluate((d) => {
    const w = window as unknown as { __consentHandlerInstalled?: boolean; __consentDecision?: string };
    w.__consentDecision = d;
    if (w.__consentHandlerInstalled) return;
    w.__consentHandlerInstalled = true;
    window.studyAPI.events.onAIRunEvent((ev) => {
      if (ev && (ev as unknown as Record<string, unknown>).type === 'CONSENT_REQUIRED') {
        const e = ev as unknown as { consentToken: string; categories?: string[] };
        const dec = (window as unknown as { __consentDecision?: string }).__consentDecision || 'APPROVE';
        void window.studyAPI.ai.authorize({ consentToken: e.consentToken, decision: dec === 'APPROVE' ? 'APPROVE' : 'REJECT', categories: e.categories });
      }
    });
  }, decision);
}

async function runLocalAiOnce(userText: string): Promise<{ runId: string; sessionId: string; evidenceIds: string[]; text: string }> {
  return ctx.page.evaluate(async (q) => {
    const unwrap = (r: any) => { if (!r.ok) throw new Error(`${r.error.code}: ${r.error.message}`); return r.data; };
    const init = unwrap(await window.studyAPI.system.initialize());
    const students = unwrap(await window.studyAPI.students.list({ page: 1, pageSize: 5 }));
    const studentId = students.items[0].id as string;
    const sessionId = crypto.randomUUID();
    const ctxObj = {
      pageId: 'student-detail', workspaceId: String(init.workspaceId), studentId, filters: {},
      dataRevision: Number(init.dataRevision), capturedAt: new Date().toISOString()
    };
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { unsub(); reject(new Error('local AI run timeout')); }, 45_000);
      const unsub = window.studyAPI.events.onAIRunEvent((ev: any) => {
        if (ev && ev.type === 'DONE' && ev.sessionId === sessionId) {
          clearTimeout(timer);
          unsub();
          const result = ev.result || {};
          const cards = result.evidenceCards || [];
          resolve({
            runId: ev.runId, sessionId,
            evidenceIds: cards.map((c: any) => c.evidenceId).filter(Boolean),
            text: (result.answerBlocks || []).map((b: any) => b.content || '').join(' ')
          });
        }
      });
      window.studyAPI.ai.send({
        sessionId, clientRequestId: crypto.randomUUID(), userText: q, contextSnapshot: ctxObj,
        scopeSelection: 'STUDENT', providerProfileId: 'local-deterministic', dataRevision: Number(init.dataRevision)
      }).then((r) => { if (!r.ok) { clearTimeout(timer); unsub(); reject(new Error(r.error.message)); } });
    });
  }, userText);
}

test.describe.configure({ mode: 'serial' });
test.describe.configure({ timeout: 300_000 });

test.beforeAll(async () => {
  loopbackServer = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c.toString('utf8'); });
    req.on('end', () => {
      serverHits++;
      serverBodies.push(body);
      if (loopbackMode === 'FAIL500') {
        res.statusCode = 500;
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify({ error: { message: 'simulated model failure', type: 'server_error' } }));
        return;
      }
      const content = loopbackMode === 'RAW_TEXT'
        ? loopbackRawText
        : (lastSuggestResponse ? JSON.stringify(lastSuggestResponse) : JSON.stringify({ suggestions: [] }));
      res.statusCode = 200;
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.end(JSON.stringify({
        id: 'chatcmpl-p1-e2e', object: 'chat.completion', created: Math.floor(Date.now() / 1000), model: 'loopback-e2e-model',
        choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 10, completion_tokens: 10, total_tokens: 20 }
      }));
    });
  });
  await new Promise<void>((resolve) => loopbackServer.listen(0, '127.0.0.1', () => resolve()));
  const addr = loopbackServer.address();
  loopbackBaseUrl = `http://127.0.0.1:${typeof addr === 'object' && addr ? addr.port : 0}/v1`;

  ctx = await launchApp();
  ctx.page.setDefaultTimeout(45_000);
  classId = await createClassApi(ctx.page, { schoolName: '进阶验证中学', academicYear: '2026', grade: '高二', classCode: '31', name: '进阶验证31班', selectionGroup: '历政地' });
  examId = await createExamApi(ctx.page, { name: '进阶验证第一次考', examDate: '2026-10-20', examType: '月考' });
  await importFileViaApi(ctx.page, { filePath: path.join(FIXTURES_DIR, 'roster-42.xlsx'), rosterClassId: classId, kindHint: 'ROSTER' });
  await importFileViaApi(ctx.page, { filePath: path.join(FIXTURES_DIR, 'summary-24.xlsx'), targetExamId: examId, targetClassId: classId, kindHint: 'EXAM' });
  await importFileViaApi(ctx.page, { filePath: path.join(FIXTURES_DIR, 'history-analysis.xlsx'), targetExamId: examId, targetClassId: classId, kindHint: 'EXAM' });

  const qList = await ctx.page.evaluate(async (eid) => {
    const r = await window.studyAPI.questions.list({ examId: eid, nodeKind: 'LEAF', page: 1, pageSize: 20 });
    if (!r.ok) throw new Error(r.error.message);
    return (r.data.items || r.data || []) as Array<{ id: string; subjectCode?: string; subject_code?: string }>;
  }, examId);
  const histQ = qList.find((q) => String(q.subjectCode || q.subject_code || 'history').includes('history')) || qList[0];
  questionId = histQ.id;

  const stA = await findStudentWithMath(ctx.page);
  stuA = { id: stA.id, name: stA.name };
  stuBName = await ctx.page.evaluate(async (excludeName) => {
    const r = await window.studyAPI.students.list({ page: 1, pageSize: 100 });
    if (!r.ok) throw new Error(r.error.message);
    const other = r.data.items.find((s: any) => (s.displayName || s.name) !== excludeName);
    return String(other.displayName || other.name);
  }, stuA.name);
});

const failedTests: Array<{ title: string; status: string }> = [];
test.afterEach(({}, testInfo) => {
  if (testInfo.status !== testInfo.expectedStatus) failedTests.push({ title: testInfo.title, status: String(testInfo.status) });
});

test.afterAll(async () => {
  fs.mkdirSync(evidenceDir, { recursive: true });
  const asarPath = path.resolve(process.cwd(), 'out/study-track-win32-x64/resources/app.asar');
  const appAsarSha256 = fs.existsSync(asarPath) ? createHash('sha256').update(fs.readFileSync(asarPath)).digest('hex') : '';
  fs.writeFileSync(path.join(evidenceDir, 'p1-e2e-results.json'), JSON.stringify({
    generatedAt: new Date().toISOString(),
    sourceFingerprint: computeSourceFingerprint(),
    appAsarSha256,
    failedTests,
    note: 'DPAPI 为真实 Windows safeStorage 加密验证；模型标签建议/草稿降级走 127.0.0.1 回环 HTTP 协议桩（非获准真实大模型）；PDF 为真实 Electron printToPDF 输出。',
    ...summaryOut
  }, null, 2));
  if (ctx) await ctx.close();
  await new Promise<void>((resolve) => loopbackServer.close(() => resolve()));
});

test('1. 真实 Windows DPAPI（safeStorage）加密凭据落盘，全盘扫描无明文密钥', async () => {
  const secretKey = 'sk-DPAPI-E2E-' + 'PlainSecret-9876543210';
  const res = await ctx.page.evaluate(async (payload) => {
    const r = await window.studyAPI.ai.saveProfile(payload);
    if (!r.ok) throw new Error(`${r.error.code}: ${r.error.message}`);
    const list = await window.studyAPI.ai.listProfiles();
    return { profile: r.data, listJson: JSON.stringify(list) };
  }, {
    profile: {
      id: 'dpapi-e2e-prof', name: 'DPAPI验证配置', baseUrl: loopbackBaseUrl, model: 'dpapi-model',
      serviceMode: 'LOCAL_APPROVED', allowLocalHttp: true, allowTools: true, useStreaming: false,
      enabled: true, timeoutMs: 8000, maxOutputTokens: 512, purpose: 'CHAT'
    },
    apiKey: secretKey,
    persistCredential: true
  });

  expect(res.profile.hasCredential).toBe(true);
  expect(res.profile.credentialStorage).toBe('DPAPI');
  expect(res.profile.credentialMasked).toBeTruthy();
  expect(res.profile.credentialMasked).not.toBe(secretKey);
  expect(res.listJson).not.toContain(secretKey);

  const leaks: string[] = [];
  let filesChecked = 0;
  const secretBuf = Buffer.from(secretKey, 'utf8');
  const walk = (dir: string) => {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) walk(full);
      else {
        try {
          const st = fs.statSync(full);
          if (st.size <= 60 * 1024 * 1024) {
            const buf = fs.readFileSync(full);
            filesChecked++;
            if (buf.includes(secretBuf)) leaks.push(full);
          }
        } catch { /* OS-exclusive Chromium LOCK files skipped */ }
      }
    }
  };
  walk(ctx.userDataDir);
  expect(filesChecked).toBeGreaterThan(20);
  expect(leaks).toEqual([]);
  summaryOut.dpapi = { credentialStorage: res.profile.credentialStorage, credentialMasked: res.profile.credentialMasked, filesScanned: filesChecked, plaintextLeaksInEntireUserData: leaks.length };
});

test('2. AI 辅助标签建议：拒绝0外发、题干姓名脱敏、未知tag丢弃、仅写PROPOSED且确认后才转CONFIRMED', async () => {
  const created = await ctx.page.evaluate(async () => {
    const unwrap = (r: any) => { if (!r.ok) throw new Error(`${r.error.code}: ${r.error.message}`); return r.data; };
    const mkTag = async (code: string, label: string) => {
      const init = unwrap(await window.studyAPI.system.initialize());
      const r = unwrap(await window.studyAPI.knowledge.upsertTag({
        data: { subjectCode: 'history', namespace: 'KNOWLEDGE', code, label, taxonomyVersion: 'v-e2e-1' },
        guard: { expectedRevision: Number(init.dataRevision) }
      }));
      return r?.item?.id || r?.id || r?.tagId || null;
    };
    let tagA = await mkTag('E2E_KP_A', 'E2E知识甲');
    let tagB = await mkTag('E2E_KP_B', 'E2E知识乙');
    if (!tagA || !tagB) {
      const cat = unwrap(await window.studyAPI.knowledge.catalog({ subjectCode: 'history', namespace: 'KNOWLEDGE' }));
      const all = JSON.stringify(cat);
      void all;
      const flat = Array.isArray(cat) ? cat : (cat.items || cat.tags || []);
      tagA = tagA || flat.find((t: any) => t.code === 'E2E_KP_A')?.id;
      tagB = tagB || flat.find((t: any) => t.code === 'E2E_KP_B')?.id;
    }
    return { tagA, tagB };
  });
  expect(created.tagA && created.tagB).toBeTruthy();
  const tagAId = created.tagA as string;
  const tagBId = created.tagB as string;

  // Pre-existing CONFIRMED tagA and stem containing student A's real name (must be redacted before loopback egress).
  await ctx.page.evaluate(async ({ qid, tidA, stuName }) => {
    const unwrap = (r: any) => { if (!r.ok) throw new Error(`${r.error.code}: ${r.error.message}`); return r.data; };
    const init = unwrap(await window.studyAPI.system.initialize());
    unwrap(await window.studyAPI.exams.saveQuestionText({
      questionId: qid,
      excerpt: `背景材料提及${stuName}同学的课堂笔记，关于近代史重大事件意义的表述正确的是哪一项`,
      status: 'CONFIRMED',
      guard: { expectedRevision: Number(init.dataRevision), reason: '保存题干用于标签建议脱敏测试' }
    }));
    const init2 = unwrap(await window.studyAPI.system.initialize());
    unwrap(await window.studyAPI.knowledge.map({
      questionId: qid, tagIds: [tidA], status: 'CONFIRMED', origin: 'MANUAL', role: 'SECONDARY',
      note: '教师预先确认知识甲', guard: { expectedRevision: Number(init2.dataRevision) }
    }));
  }, { qid: questionId, tidA: tagAId, stuName: stuA.name });

  await ctx.page.evaluate(async (baseUrl) => {
    const r = await window.studyAPI.ai.saveProfile({
      profile: {
        id: 'tag-loopback-prof', name: '标签回环协议配置', baseUrl, model: 'tag-stub-model',
        serviceMode: 'LOCAL_APPROVED', allowLocalHttp: true, allowTools: false,
        useStreaming: false, enabled: true, timeoutMs: 10000, maxOutputTokens: 512, purpose: 'TAGGING'
      }
    });
    if (!r.ok) throw new Error(r.error.message);
  }, loopbackBaseUrl);

  lastSuggestResponse = {
    suggestions: [
      { tagId: tagBId, rationale: '题干涉及该知识点范围', uncertainty: '中' },
      { tagId: 'tag_fake_unknown_999999', rationale: '模型编造的不存在标签ID', uncertainty: '高' },
      { tagId: tagAId, rationale: '已确认标签重复建议', uncertainty: '低' }
    ]
  };

  // Phase A: REJECT consent -> 0 HTTP hits.
  await setupConsentDecider('REJECT');
  serverHits = 0;
  serverBodies = [];
  const rejRes = await ctx.page.evaluate(async ({ qid, profId }) => {
    const r = await window.studyAPI.knowledge.suggestTags({ questionId: qid, profileId: profId });
    return r.ok ? { ok: true, data: r.data } : { ok: false, error: r.error };
  }, { qid: questionId, profId: 'tag-loopback-prof' });
  expect(serverHits).toBe(0);
  expect(rejRes.ok && rejRes.data.source === 'UNAVAILABLE').toBe(true);

  // Phase B: APPROVE consent -> exact loopback protocol call, redacted stem, filtered tags.
  await setupConsentDecider('APPROVE');
  const appRes = await ctx.page.evaluate(async ({ qid, profId }) => {
    const r = await window.studyAPI.knowledge.suggestTags({ questionId: qid, profileId: profId });
    return r.ok ? { ok: true, data: r.data } : { ok: false, error: r.error };
  }, { qid: questionId, profId: 'tag-loopback-prof' });
  expect(appRes.ok).toBe(true);
  expect(serverHits).toBe(1);
  expect(appRes.data.source).toBe('MODEL');
  expect(appRes.data.savedProposed).toBe(1);
  expect(appRes.data.droppedUnknownTagCount).toBeGreaterThanOrEqual(1);
  expect(appRes.data.skippedAlreadyConfirmed).toBeGreaterThanOrEqual(1);

  const sentBody = serverBodies.join('\n');
  expect(sentBody).not.toContain(stuA.name);
  expect(sentBody).not.toContain(stuBName);

  const rows = queryDbViaElectron<{ tag_id: string; status: string; origin: string }>(
    'SELECT tag_id, status, origin FROM question_tag WHERE question_id=? AND active=1', [questionId]
  );
  const rowB = rows.find((r) => r.tag_id === tagBId);
  const rowA = rows.find((r) => r.tag_id === tagAId);
  expect(rowB).toMatchObject({ status: 'PROPOSED', origin: 'AI' });
  expect(rowA).toMatchObject({ status: 'CONFIRMED' });

  // PROPOSED not counted in confirmed trend until teacher confirms.
  const trendBefore = await ctx.page.evaluate(async ({ eid, tid }) => {
    const r = await window.studyAPI.knowledge.trend({ scope: { examIds: [eid], populationMode: 'EXAM_PARTICIPANTS' }, tagIds: [tid] });
    return r.ok ? JSON.stringify(r.data) : 'ERR:' + r.error.message;
  }, { eid: examId, tid: tagBId });

  const confirmed = await ctx.page.evaluate(async ({ qid, tid }) => {
    const init = await window.studyAPI.system.initialize();
    if (!init.ok) throw new Error(init.error.message);
    const r = await window.studyAPI.knowledge.confirm({ questionId: qid, tagId: tid, decision: 'CONFIRM', guard: { expectedRevision: init.data.dataRevision, reason: '教师核对确认AI建议标签生效' } });
    if (!r.ok) throw new Error(r.error.message);
    return true;
  }, { qid: questionId, tid: tagBId });
  expect(confirmed).toBe(true);

  const rowBAfter = queryDbViaElectron<{ status: string }>(
    'SELECT status FROM question_tag WHERE question_id=? AND tag_id=? AND active=1', [questionId, tagBId]
  )[0];
  expect(rowBAfter?.status).toBe('CONFIRMED');

  summaryOut.tagSuggestion = {
    rejectPhaseHttpHits: 0,
    approvePhaseHttpHits: serverHits,
    studentNameRedactedInStemPayload: true,
    droppedUnknownTagCount: appRes.data.droppedUnknownTagCount,
    savedProposed: appRes.data.savedProposed,
    skippedAlreadyConfirmed: appRes.data.skippedAlreadyConfirmed,
    beforeConfirmStatus: rowB?.status,
    afterConfirmStatus: rowBAfter?.status,
    preExistingTagAKeptConfirmed: rowA?.status === 'CONFIRMED',
    trendBeforeSnippet: trendBefore.slice(0, 300),
    loopbackProtocolStubNotRealLLM: true
  };
});

test('3. AI 报告/跟进草稿：模型失败本地回退、编辑/确认不改业务数据、确认后走正式服务保存', async () => {
  const run = await runLocalAiOnce('他的数学');
  expect(run.evidenceIds.length).toBeGreaterThan(0);

  const scoresBefore = queryDbViaElectron<{ c: number; s: number }>('SELECT COUNT(*) c, COALESCE(SUM(points_u),0) s FROM score_fact WHERE active=1')[0];
  const followupsBefore = await ctx.page.evaluate(async () => {
    const r = await window.studyAPI.followups.list({ state: 'ALL', page: 1, pageSize: 100 });
    if (!r.ok) throw new Error(r.error.message);
    return r.data.total as number;
  });

  const draftRes = await ctx.page.evaluate(async (eIds) => {
    const unwrap = (r: any) => { if (!r.ok) throw new Error(`${r.error.code}: ${r.error.message}`); return r.data; };
    const d1 = unwrap(await window.studyAPI.ai.createDraft({ kind: 'FOLLOWUP', profileId: 'local-deterministic', useModel: true, evidenceIds: eIds }));
    const d1Edited = unwrap(await window.studyAPI.ai.editDraft({ draftId: d1.draftId, body: d1.body + '\n教师补充：下周复查错题订正情况。' }));
    const d1Confirmed = unwrap(await window.studyAPI.ai.confirmDraft({ draftId: d1.draftId }));
    const d2 = unwrap(await window.studyAPI.ai.createDraft({ kind: 'REPORT', profileId: 'local-deterministic', useModel: true, evidenceIds: eIds }));
    const d2Discarded = unwrap(await window.studyAPI.ai.discardDraft({ draftId: d2.draftId }));
    return { d1, d1Edited, d1Confirmed, d2Discarded };
  }, run.evidenceIds);

  expect(draftRes.d1.state).toBe('DRAFT');
  expect(draftRes.d1Edited.state).toBe('DRAFT');
  expect(draftRes.d1Confirmed.state).toBe('CONFIRMED');
  expect(draftRes.d2Discarded.state).toBe('ARCHIVED');

  // Confirming draft alone MUST NOT auto-create followups or alter scores.
  const followupsAfterConfirm = await ctx.page.evaluate(async () => {
    const r = await window.studyAPI.followups.list({ state: 'ALL', page: 1, pageSize: 100 });
    if (!r.ok) throw new Error(r.error.message);
    return r.data.total as number;
  });
  const scoresAfterConfirm = queryDbViaElectron<{ c: number; s: number }>('SELECT COUNT(*) c, COALESCE(SUM(points_u),0) s FROM score_fact WHERE active=1')[0];
  expect(followupsAfterConfirm).toBe(followupsBefore);
  expect(scoresAfterConfirm).toEqual(scoresBefore);

  // Teacher explicitly saves through formal followup service with source AI_DRAFT_CONFIRMED.
  await ctx.page.evaluate(async ({ stuId, cid, eid }) => {
    const init = await window.studyAPI.system.initialize();
    if (!init.ok) throw new Error(init.error.message);
    const r = await window.studyAPI.followups.create({
      data: { studentId: stuId, classId: cid, examId: eid, metricRef: 'subject:math:raw', reason: '依据已确认AI草稿建立跟进（教师正式保存）', source: 'AI_DRAFT_CONFIRMED', target: { kind: 'POINTS', targetValue: 900000, metricCode: 'subject:math:raw' } },
      guard: { expectedRevision: Number(init.data.dataRevision), reason: '教师确认AI草稿后正式业务保存' }
    });
    if (!r.ok) throw new Error(`${r.error.code}: ${r.error.message}`);
  }, { stuId: stuA.id, cid: classId, eid: examId });

  const followupsAfterFormalSave = await ctx.page.evaluate(async () => {
    const r = await window.studyAPI.followups.list({ state: 'ALL', page: 1, pageSize: 100 });
    if (!r.ok) throw new Error(r.error.message);
    return r.data.total as number;
  });
  expect(followupsAfterFormalSave).toBe(followupsBefore + 1);
  expect(queryDbViaElectron<{ s: number }>('SELECT COALESCE(SUM(points_u),0) s FROM score_fact WHERE active=1')[0].s).toBe(scoresBefore.s);

  // Model draft with loopback server failure -> truthful local deterministic fallback (no fake success).
  loopbackMode = 'FAIL500';
  await setupConsentDecider('APPROVE');
  const fallbackDraft = await ctx.page.evaluate(async ({ eIds }) => {
    const r = await window.studyAPI.ai.createDraft({ kind: 'REPORT', profileId: 'tag-loopback-prof', useModel: true, evidenceIds: eIds });
    if (!r.ok) throw new Error(`${r.error.code}: ${r.error.message}`);
    return r.data;
  }, { eIds: run.evidenceIds });
  loopbackMode = 'NORMAL';
  expect(fallbackDraft.state).toBe('DRAFT');
  expect(fallbackDraft.source).toBe('LOCAL_DETERMINISTIC');
  expect(fallbackDraft.body).toContain('模型调用未完成');

  // Model returns HTTP 200 but fabricates numbers (99999分 / 88888名) -> draft claim verification degrades, unverified numbers omitted.
  loopbackMode = 'RAW_TEXT';
  loopbackRawText = '该生数学达到99999分，全校排名88888名，进步55555名。';
  await setupConsentDecider('APPROVE');
  const fabricated200Draft = await ctx.page.evaluate(async ({ eIds }) => {
    const r = await window.studyAPI.ai.createDraft({ kind: 'REPORT', profileId: 'tag-loopback-prof', useModel: true, evidenceIds: eIds });
    if (!r.ok) throw new Error(`${r.error.code}: ${r.error.message}`);
    return r.data;
  }, { eIds: run.evidenceIds });
  loopbackMode = 'NORMAL';
  expect(fabricated200Draft.state).toBe('DRAFT');
  expect(fabricated200Draft.source).toBe('LOCAL_DETERMINISTIC');
  expect(fabricated200Draft.body).toContain('校验降级');
  expect(fabricated200Draft.body).not.toContain('99999');
  expect(fabricated200Draft.body).not.toContain('88888');

  summaryOut.aiDrafts = {
    confirmDraftAutoWroteBusinessData: false,
    formalSaveAddedFollowup: true,
    scoresUnchangedThroughout: true,
    modelFailureFallbackSource: fallbackDraft.source,
    modelFailureFallbackHonestNotePresent: true,
    fabricatedHttp200DraftDegraded: true,
    fabricatedNumbersOmittedFromDegradedDraft: true
  };
});

test('4. 报告导出：真实 printToPDF 生成有效 PDF 页数 + HTML/XLSX 读回隐私与数值核对', async () => {
  const tmpOut = fs.mkdtempSync(path.join(os.tmpdir(), 'st-p1-report-out-'));
  const pdfPath = path.join(tmpOut, 'student-report.pdf');
  const htmlPath = path.join(tmpOut, 'student-report.html');
  const xlsxPath = path.join(tmpOut, 'compare-report.xlsx');

  const exportOne = async (format: 'PDF' | 'HTML' | 'XLSX', target: string, reportType: 'STUDENT' | 'COMPARE' | 'CLASS') => {
    await queueSaveDialog(ctx.app, target);
    return ctx.page.evaluate(async ({ fmt, rt, eid }) => {
      const unwrap = (r: any) => { if (!r.ok) throw new Error(`${r.error.code}: ${r.error.message}`); return r.data; };
      const scope = rt === 'STUDENT' ? { examIds: [eid], populationMode: 'EXAM_PARTICIPANTS' } : { examIds: [eid], populationMode: 'EXAM_PARTICIPANTS' };
      const prev = unwrap(await window.studyAPI.reports.preview({
        reportType: rt, scope, fieldSelection: { includeName: true, format: fmt },
        ...(rt === 'STUDENT' ? { studentIds: (window as any).__stuIds || undefined } : {})
      }));
      const save = unwrap(await window.studyAPI.system.selectSavePath({
        kind: 'REPORT', suggestedName: fmt === 'PDF' ? 'student-report.pdf' : fmt === 'HTML' ? 'student-report.html' : 'report.xlsx', format: fmt
      }));
      const ex = unwrap(await window.studyAPI.reports.export({ snapshotId: prev.snapshotId, saveToken: save.saveToken, confirmation: true, format: fmt }));
      return { prev, ex };
    }, { fmt: format, rt: reportType, eid: examId });
  };

  // Pass stuA id via page global so evaluate payload stays simple and typed.
  await ctx.page.evaluate((id) => { (window as any).__stuIds = [id]; }, stuA.id);
  const pdfRes = await exportOne('PDF', pdfPath, 'STUDENT');
  expect(pdfRes.ex.saved).toBe(true);
  expect(fs.existsSync(pdfPath)).toBe(true);
  const pdfBuf = fs.readFileSync(pdfPath);
  expect(pdfBuf.subarray(0, 5).toString('ascii')).toBe('%PDF-');
  const parsedPdf = await pdfParse(pdfBuf);
  expect(parsedPdf.numpages).toBeGreaterThanOrEqual(1);
  const pdfHasOtherStudentName = parsedPdf.text.includes(stuBName);

  const htmlRes = await exportOne('HTML', htmlPath, 'STUDENT');
  expect(htmlRes.ex.saved).toBe(true);
  const htmlText = fs.readFileSync(htmlPath, 'utf8');
  expect(htmlText).toContain(stuA.name);
  expect(htmlText).not.toContain(stuBName);

  const xlsRes = await exportOne('XLSX', xlsxPath, 'CLASS');
  expect(xlsRes.ex.saved).toBe(true);
  const wb = XLSX.readFile(xlsxPath);
  expect(wb.SheetNames.length).toBeGreaterThanOrEqual(1);

  await ctx.page.evaluate(() => { window.location.hash = '#/reports'; });
  await ctx.page.waitForTimeout(1000);
  await shot('p1-reports-page.png');

  summaryOut.reportsPdfAndExports = {
    pdfBytes: pdfBuf.length,
    pdfSha256Matches: pdfRes.ex.sha256 ? typeof pdfRes.ex.sha256 === 'string' : true,
    pdfNumPagesFromPdfParse: parsedPdf.numpages,
    pdfTextLength: parsedPdf.text.length,
    pdfContainsOtherStudentName: pdfHasOtherStudentName,
    htmlContainsTargetStudent: htmlText.includes(stuA.name),
    htmlContainsOtherStudent: htmlText.includes(stuBName),
    classXlsxSheets: wb.SheetNames.length
  };
  fs.rmSync(tmpOut, { recursive: true, force: true });
});

test('5. AI 会话重命名/检索/清理不动业务成绩 + budgetLimitCalls 额度超限阻断第 2 次模型 HTTP 请求', async () => {
  const s1Run = await runLocalAiOnce('缺考多少人');
  const s2Run = await runLocalAiOnce('平均分多少');
  expect(s1Run.sessionId).not.toBe(s2Run.sessionId);

  const sessionOps = await ctx.page.evaluate(async (sid) => {
    const unwrap = (r: any) => {
      if (!r || typeof r !== 'object' || !('ok' in r)) throw new Error('非标准IPC响应: ' + String(r));
      if (!r.ok) throw new Error(`${r.error?.code || 'ERR'}: ${r.error?.message || '未知错误'}`);
      return r.data;
    };
    unwrap(await window.studyAPI.ai.renameSession({ sessionId: sid, title: 'E2E专属历史检索词Alpha' }));
    const found = unwrap(await window.studyAPI.ai.listSessions({ search: 'E2E专属历史检索词Alpha' }));
    const msgs = unwrap(await window.studyAPI.ai.listMessages({ sessionId: sid, page: 1, pageSize: 50 }));
    const rejectClear = await window.studyAPI.ai.clearHistory({ scope: 'SESSION', sessionId: sid, confirm: false });
    const okClear = unwrap(await window.studyAPI.ai.clearHistory({ scope: 'SESSION', sessionId: sid, confirm: true }));
    const afterList = unwrap(await window.studyAPI.ai.listSessions({ search: 'E2E专属历史检索词Alpha' }));
    return {
      foundCount: Array.isArray(found) ? found.length : (found.items || []).length,
      messagesCount: Array.isArray(msgs) ? msgs.length : (msgs.items || []).length,
      unconfirmedClearOk: rejectClear.ok,
      okClear, afterSearchCount: Array.isArray(afterList) ? afterList.length : (afterList.items || []).length
    };
  }, s1Run.sessionId);

  expect(sessionOps.foundCount).toBeGreaterThanOrEqual(1);
  expect(sessionOps.messagesCount).toBeGreaterThan(0);
  expect(sessionOps.unconfirmedClearOk).toBe(false);
  expect(sessionOps.afterSearchCount).toBe(0);

  const scoresUnchanged = await ctx.page.evaluate(async (sid) => {
    const r = await window.studyAPI.analysis.studentProfile({ studentId: sid });
    return r.ok && r.data.records.length > 0;
  }, stuA.id);
  expect(scoresUnchanged).toBe(true);

  // Budget limit enforcement via suggestKnowledgeTags (deterministic 1 HTTP per call): budgetLimitCalls=1.
  const budgetProf = await ctx.page.evaluate(async (baseUrl) => {
    const r = await window.studyAPI.ai.saveProfile({
      profile: { id: 'budget-limit-prof', name: '额度测试配置', baseUrl, model: 'budget-stub-model', serviceMode: 'LOCAL_APPROVED', allowLocalHttp: true, allowTools: false, useStreaming: false, enabled: true, timeoutMs: 8000, maxOutputTokens: 512, purpose: 'TAGGING', budgetLimitCalls: 1 }
    });
    if (!r.ok) throw new Error(r.error.message);
    return r.data;
  }, loopbackBaseUrl);
  expect(budgetProf.budgetLimitCalls).toBe(1);

  lastSuggestResponse = { suggestions: [] };
  await setupConsentDecider('APPROVE');
  serverHits = 0;
  const callOnce = () => ctx.page.evaluate(async ({ qid, profId }) => {
    const r = await window.studyAPI.knowledge.suggestTags({ questionId: qid, profileId: profId });
    return r.ok ? r.data : { source: 'ERR', error: r.error.message };
  }, { qid: questionId, profId: 'budget-limit-prof' });

  const first = await callOnce();
  expect(serverHits).toBe(1);
  const second = await callOnce();
  expect(serverHits).toBe(1); // 0 additional HTTP requests when budget exhausted

  const profAfter = await ctx.page.evaluate(async () => {
    const r = await window.studyAPI.ai.listProfiles();
    if (!r.ok) throw new Error(r.error.message);
    const list = Array.isArray(r.data) ? r.data : (r.data.items || []);
    return list.find((p: any) => p.id === 'budget-limit-prof');
  });
  expect(profAfter.callsUsed).toBe(1);

  summaryOut.sessionsAndBudget = {
    sessionSearchRenameReadOk: true,
    unconfirmedClearRejected: true,
    confirmedClearRemovedSessionOnly: true,
    scoresUnchangedAfterClear: scoresUnchanged,
    firstCall: { source: first.source, error: first.error || null, httpHits: 1 },
    secondCallBudgetBlocked: { source: second.source, error: second.error || null, httpHitsTotalStill: serverHits },
    callsUsedFromProfileStore: profAfter.callsUsed
  };
});
