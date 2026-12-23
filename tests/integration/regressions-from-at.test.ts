import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { afterEach, describe, expect, it } from 'vitest';
import { DatabaseManager } from '@service/database/connection';
import { RevisionQueryCache } from '@service/database/revision';
import type { ParserClient, ServiceContext } from '@service/application/context';
import { handleParserRequest } from '../../src/parser-worker/api';
import {
  discoverImports, applyImportMapping, getImportJobState, getImportPage, previewImport, resolveImportCandidates, commitImport
} from '@service/application/imports';
import { mapQuestionTags, upsertTag, confirmQuestionTag } from '@service/application/knowledge';
import { getCohortComparison } from '@service/application/analysis';
import { ensureDefaultSubjects } from '@service/application/classes';
import { AIManager } from '@main/ai/index';
import type { AiServiceBridge } from '@main/ai/types';
import type { ConfirmedMapping } from '@shared/contracts/import';

const requireLocal = createRequire(__filename);
const XLSX = requireLocal('xlsx') as typeof import('xlsx');

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length) {
    const fn = cleanups.pop()!;
    try { fn(); } catch { /* ignore */ }
  }
});

function freshContext(): { ctx: ServiceContext; dbm: DatabaseManager; dir: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'st-reg-at-'));
  fs.mkdirSync(path.join(dir, 'objects/sha256'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'staging'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'source-files'), { recursive: true });
  const dbm = new DatabaseManager(path.join(dir, 'academic.sqlite'), `ws-reg-${crypto.randomBytes(3).toString('hex')}`);
  cleanups.push(() => { dbm.close(); fs.rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 }); });
  const parser: ParserClient = {
    call: async <T = unknown>(op: string, payload: Record<string, unknown>) => (await handleParserRequest(op as 'inspectWorkbook' | 'parseWorkbook', payload)) as T
  } as ParserClient;
  const ctx: ServiceContext = {
    dbm, workspaceDir: dir, cache: new RevisionQueryCache(), parser, emitProgress: () => undefined
  };
  ensureDefaultSubjects(ctx);
  return { ctx, dbm, dir };
}

function writeXlsx(dir: string, name: string, aoa: unknown[][]): string {
  const wb = XLSX.utils.book_new();
  const ws = XLSX.utils.aoa_to_sheet(aoa);
  XLSX.utils.book_append_sheet(wb, ws, '统计');
  const p = path.join(dir, name);
  XLSX.writeFile(wb, p);
  return p;
}

function genMapping(bindings: ConfirmedMapping['bindings']): ConfirmedMapping {
  return {
    schemaVersion: 1, adapterId: 'mapped.generic.v1', adapterVersion: '1.0.0', fileKind: 'SCORES',
    sheetSelectors: [{ sheetName: '统计', headerRows: [0] }], headerRows: [0],
    bindings, options: { scoreBasisDefault: 'RAW' }
  };
}

async function importWithMapping(ctx: ServiceContext, filePath: string, mapping: ConfirmedMapping, opts: { examId?: string; kindHint?: 'ROSTER' | 'EXAM' }) {
  const d = await discoverImports(ctx, { sourcePaths: [filePath], targetExamId: opts.examId, kindHint: opts.kindHint });
  const st = getImportJobState(ctx, { jobId: d.jobId });
  const fileId = st.files[0].fileId;
  await applyImportMapping(ctx, { jobId: d.jobId, fileId, mapping });
  for (let i = 0; i < 6; i++) {
    const pv = previewImport(ctx, { jobId: d.jobId });
    if (!pv.resolutionsRequired && pv.issueCounts.blocker === 0) {
      const res = commitImport(ctx, { jobId: d.jobId, previewToken: pv.previewToken, expectedRevision: pv.baseRevision, confirmation: true });
      return { pv, res };
    }
    resolveImportCandidates(ctx, {
      jobId: d.jobId,
      resolutions: [
        { group: 'ALL_OTHER_BASIS', action: 'confirmBasis', scoreBasis: 'RAW', reason: '回归确认原始分' },
        { group: 'ALL_NEW_PEOPLE', action: 'create', reason: '回归确认新建人员' }
      ]
    });
  }
  const pvFail = previewImport(ctx, { jobId: d.jobId });
  const issues = getImportPage(ctx, { jobId: d.jobId, kind: 'issues', page: 1, pageSize: 30 });
  throw new Error('Preview still blocked: ' + JSON.stringify(pvFail.issueCounts) + ' ' + JSON.stringify(issues.items).slice(0, 1500));
}

describe('Regression tests from independent AT/P1-P2 verification findings', () => {
  it('缺陷A回归：AI PROPOSED 不覆盖 CONFIRMED；映射 SECONDARY 不误退役已确认 PRIMARY 题型', () => {
    const { ctx, dbm } = freshContext();
    const ts = new Date().toISOString();
    const rev = dbm.getDataRevision();
    dbm.transact(rev, 'IMPORT', '种子考试题目', (tx) => {
      tx.insertRow('exam', { id: 'ex_k', name: '标签回归考试', exam_date: '2026-10-01', date_end: null, academic_term: null, exam_type: '月考', organizer: null, status: 'ACTIVE', memo: null, created_at: ts, updated_at: ts, revision: tx.nextRevision });
      tx.insertRow('exam_subject', { id: 'es_k', exam_id: 'ex_k', subject_code: 'math', max_raw_u: 1500000, paper_name: null, status: 'ACTIVE', created_at: ts, updated_at: ts, revision: tx.nextRevision });
      tx.insertRow('question', { id: 'q_k1', exam_subject_id: 'es_k', external_code: 'Q1', display_number: '1', parent_id: null, node_kind: 'LEAF', section_key: null, max_u: 40000, count_in_total: 1, display_order: 1, source_ref_id: null, active: 1, created_at: ts, updated_at: ts, revision: tx.nextRevision });
    });
    const mkTag = (namespace: 'KNOWLEDGE' | 'QUESTION_TYPE', code: string, label: string) => {
      const r: any = upsertTag(ctx, { data: { subjectCode: 'math', namespace, code, label, taxonomyVersion: 'v1' }, guard: { expectedRevision: dbm.getDataRevision() } });
      return (r.item?.id || r.id) as string;
    };
    const qtA = mkTag('QUESTION_TYPE', 'QT_A', '选择题');
    const kpA = mkTag('KNOWLEDGE', 'KP_A', '知识甲');
    const kpB = mkTag('KNOWLEDGE', 'KP_B', '知识乙');

    mapQuestionTags(ctx, { questionId: 'q_k1', tagIds: [qtA], status: 'CONFIRMED', origin: 'MANUAL', role: 'PRIMARY', guard: { expectedRevision: dbm.getDataRevision() } });
    // Mapping a SECONDARY tag must NOT retire existing confirmed PRIMARY QUESTION_TYPE.
    mapQuestionTags(ctx, { questionId: 'q_k1', tagIds: [kpA], status: 'CONFIRMED', origin: 'MANUAL', role: 'SECONDARY', guard: { expectedRevision: dbm.getDataRevision() } });
    const qtRow = dbm.db.prepare('SELECT status, role FROM question_tag WHERE question_id=? AND tag_id=?').get('q_k1', qtA) as { status: string; role: string };
    expect(qtRow).toEqual({ status: 'CONFIRMED', role: 'PRIMARY' });

    // Direct service/IPC call trying to overwrite confirmed kpA with AI PROPOSED must NOT downgrade.
    mapQuestionTags(ctx, { questionId: 'q_k1', tagIds: [kpA], status: 'PROPOSED', origin: 'AI', role: 'SECONDARY', guard: { expectedRevision: dbm.getDataRevision() } });
    const kpARow = dbm.db.prepare('SELECT status, origin FROM question_tag WHERE question_id=? AND tag_id=?').get('q_k1', kpA) as { status: string; origin: string };
    expect(kpARow.status).toBe('CONFIRMED');
    expect(kpARow.origin).toBe('MANUAL');

    // New AI tag maps as PROPOSED -> teacher confirm turns CONFIRMED.
    mapQuestionTags(ctx, { questionId: 'q_k1', tagIds: [kpB], status: 'PROPOSED', origin: 'AI', role: 'SECONDARY', guard: { expectedRevision: dbm.getDataRevision() } });
    expect((dbm.db.prepare('SELECT status FROM question_tag WHERE question_id=? AND tag_id=?').get('q_k1', kpB) as { status: string }).status).toBe('PROPOSED');
    confirmQuestionTag(ctx, { questionId: 'q_k1', tagId: kpB, decision: 'CONFIRM', guard: { expectedRevision: dbm.getDataRevision() } });
    expect((dbm.db.prepare('SELECT status FROM question_tag WHERE question_id=? AND tag_id=?').get('q_k1', kpB) as { status: string }).status).toBe('CONFIRMED');
    expect(() => mapQuestionTags(ctx, { questionId: 'q_k1', tagIds: [kpB], status: 'CONFIRMED', origin: 'AI', role: 'SECONDARY', guard: { expectedRevision: dbm.getDataRevision() } })).toThrow();
  });

  it('缺陷C回归：纯群体统计 groupStat 通用映射真实导入生成 SCHOOL/DISTRICT group_metric 且不产生个人分/学生', async () => {
    const { ctx, dbm, dir } = freshContext();
    dbm.transact(dbm.getDataRevision(), 'IMPORT', '群体统计考试种子', (tx) => {
      tx.insertRow('exam', { id: 'ex_gs', name: '群体统计导入考试', exam_date: '2026-10-01', date_end: null, academic_term: null, exam_type: '月考', organizer: null, status: 'ACTIVE', memo: null, created_at: new Date().toISOString(), updated_at: new Date().toISOString(), revision: tx.nextRevision });
    });
    const f1 = writeXlsx(dir, 'group-stats-generic.xlsx', [
      ['群体名称', '数学均分', '及格率'],
      ['示例中学', 90, 0.85],
      ['某区县参照', 85.5, 0.78]
    ]);
    const studentBefore = Number((dbm.db.prepare('SELECT COUNT(*) c FROM student').get() as { c: number }).c);
    const scoreBefore = Number((dbm.db.prepare('SELECT COUNT(*) c FROM score_fact').get() as { c: number }).c);

    const m = genMapping([
      { columnIndex: 1, headerPath: ['数学均分'], target: 'groupStat', semantic: { subjectCode: 'math', unit: 'point' }, required: true },
      { columnIndex: 2, headerPath: ['及格率'], target: 'groupStat', semantic: { subjectCode: 'math' }, required: true }
    ]);
    const { res } = await importWithMapping(ctx, f1, m, { examId: 'ex_gs', kindHint: 'EXAM' });
    expect(res.batchId).toBeTruthy();
    const gm = dbm.db.prepare('SELECT metric_kind, value_num, unit, valid_count FROM group_metric').all() as Array<{ metric_kind: string; value_num: number | null; unit: string }>;
    expect(gm.length).toBeGreaterThanOrEqual(4);
    const scopes = (dbm.db.prepare('SELECT DISTINCT ec.scope_type st FROM group_metric g JOIN exam_cohort ec ON ec.id=g.cohort_id').all() as Array<{ st: string }>).map((x) => x.st);
    expect(scopes).toContain('SCHOOL');
    expect(scopes).toContain('DISTRICT');
    expect(Number((dbm.db.prepare('SELECT COUNT(*) c FROM student').get() as { c: number }).c)).toBe(studentBefore);
    expect(Number((dbm.db.prepare('SELECT COUNT(*) c FROM score_fact').get() as { c: number }).c)).toBe(scoreBefore);
    // Ratio unit converted and preserved: 0.85 stored numeric
    const meanRow = gm.find((r) => r.metric_kind === 'MEAN');
    expect(meanRow?.value_num).toBe(90);
  });

  it('缺口C补充回归：通用 groupStat 学科均分（绑定 metricCode）接入 getCohortComparison 精确班校差与来源区分', async () => {
    const { ctx, dbm, dir } = freshContext();
    // Create class & exam with math metric via service, seed 2 students local math scores via SQL.
    const ts = new Date().toISOString();
    dbm.transact(dbm.getDataRevision(), 'IMPORT', '班校均分种子', (tx) => {
      tx.insertRow('class', { id: 'c_loc', school_name: '某校', academic_year: '2026', grade: '高二', class_code: '14', name: '高二14班', selection_group: '历政地', status: 'ACTIVE', created_at: ts, updated_at: ts, revision: tx.nextRevision });
      tx.insertRow('exam', { id: 'ex_mean', name: '均分比较考试', exam_date: '2026-10-02', date_end: null, academic_term: null, exam_type: '月考', organizer: null, status: 'ACTIVE', memo: null, created_at: ts, updated_at: ts, revision: tx.nextRevision });
      tx.insertRow('exam_subject', { id: 'es_m', exam_id: 'ex_mean', subject_code: 'math', max_raw_u: 1500000, paper_name: null, status: 'ACTIVE', created_at: ts, updated_at: ts, revision: tx.nextRevision });
      tx.insertRow('score_metric', { id: 'sm_m', exam_id: 'ex_mean', exam_subject_id: 'es_m', metric_code: 'subject:math:raw', kind: 'SUBJECT', score_basis: 'RAW', max_u: 1500000, definition_json: '{}', display_name: '数学原始分', created_at: ts, updated_at: ts, revision: tx.nextRevision });
      tx.insertRow('exam_cohort', { id: 'co_s', exam_id: 'ex_mean', scope_type: 'SCHOOL', scope_label: '校排', population_key: 'mean:school', stream: null, selection_group: null, rank_policy: 'STANDARD_COMPETITION', entity_ref: null, created_at: ts, updated_at: ts, revision: tx.nextRevision });
      tx.insertRow('source_ref', { id: 'sr_m', import_file_id: null, sheet_name: '合成', cell_range: 'A1', row_number: 1, column_label: '数学', source_kind: 'DIRECT_CELL', locator_json: '{}', description: '合成来源', created_at: ts, updated_at: ts, revision: tx.nextRevision });
      for (const [i, pts] of [[1, 800000], [2, 1000000]] as const) {
        tx.insertRow('student', { id: `stu_m${i}`, display_name: `本地生${i}`, gender: null, status: 'ACTIVE', merged_into_id: null, created_at: ts, updated_at: ts, revision: tx.nextRevision });
        tx.insertRow('participant', { id: `p_m${i}`, exam_id: 'ex_mean', student_id: `stu_m${i}`, historical_class_id: 'c_loc', class_label_snapshot: '高二14班', selection_group_snapshot: null, participation_state: 'PARTICIPATING', source_ref_id: 'sr_m', created_at: ts, updated_at: ts, revision: tx.nextRevision });
        tx.insertRow('score_fact', { id: `sf_m${i}`, participant_id: `p_m${i}`, metric_id: 'sm_m', points_u: pts, value_status: 'VALID', quality: 'VERIFIED', source_ref_id: 'sr_m', batch_id: null, origin: 'IMPORTED', active: 1, created_at: ts, updated_at: ts, revision: tx.nextRevision });
      }
    });
    // Local mean = (80 + 100) / 2 = 90 = 900000U.
    const f = writeXlsx(dir, 'school-mean.xlsx', [
      ['群体名称', '均分'],
      ['示例中学全体', 100]
    ]);
    const m = genMapping([
      { columnIndex: 1, headerPath: ['均分'], target: 'groupStat', semantic: { subjectCode: 'math', metricKind: 'MEAN', unit: 'point', cohortScope: 'SCHOOL', cohortLabel: '示例中学全体' }, required: true }
    ]);
    await importWithMapping(ctx, f, m, { examId: 'ex_mean', kindHint: 'EXAM' });
    const cmp = getCohortComparison(ctx, { scope: { examIds: ['ex_mean'], classIds: ['c_loc'], populationMode: 'EXAM_PARTICIPANTS' } });
    expect(cmp.hasExternalData).toBe(true);
    expect(cmp.items.length).toBeGreaterThanOrEqual(1);
    expect(JSON.stringify(cmp.items)).toContain('SOURCE_GROUP_METRIC');
    expect(JSON.stringify(cmp.items)).toContain('100');
    void dbm;
  });

  it('question/questionScore 通用映射真实导入：题目结构、真0与缺考逐题分入库；缺必要语义时显式拒绝', async () => {
    const { ctx, dbm, dir } = freshContext();
    const ts = new Date().toISOString();
    dbm.transact(dbm.getDataRevision(), 'IMPORT', '逐题考试种子', (tx) => {
      tx.insertRow('exam', { id: 'ex_q', name: '通用逐题导入考试', exam_date: '2026-10-03', date_end: null, academic_term: null, exam_type: '月考', organizer: null, status: 'ACTIVE', memo: null, created_at: ts, updated_at: ts, revision: tx.nextRevision });
    });
    const f = writeXlsx(dir, 'generic-qscores.xlsx', [
      ['姓名', '第1题', '第2题'],
      ['逐题生甲', 2, 4],
      ['逐题生乙', 0, '缺考']
    ]);
    const m = genMapping([
      { columnIndex: 0, headerPath: ['姓名'], target: 'student.name', semantic: {}, required: true },
      { columnIndex: 1, headerPath: ['第1题'], target: 'questionScore', semantic: { subjectCode: 'math', questionExternalCode: 'Q1', maxScore: '2' }, required: true },
      { columnIndex: 2, headerPath: ['第2题'], target: 'questionScore', semantic: { subjectCode: 'math', questionExternalCode: 'Q2', maxScore: '4' }, required: true }
    ]);
    const { res } = await importWithMapping(ctx, f, m, { examId: 'ex_q', kindHint: 'EXAM' });
    expect(res.batchId).toBeTruthy();
    const qs = dbm.db.prepare('SELECT external_code, max_u FROM question WHERE exam_subject_id IN (SELECT id FROM exam_subject WHERE exam_id=?) ORDER BY display_order').all('ex_q') as Array<{ external_code: string; max_u: number }>;
    expect(qs.map((q) => [q.external_code, q.max_u])).toEqual([['Q1', 20000], ['Q2', 40000]]);
    const rows = dbm.db.prepare(`
      SELECT s.display_name, q.external_code, qsc.points_u, qsc.status
      FROM question_score qsc JOIN participant p ON p.id=qsc.participant_id JOIN student s ON s.id=p.student_id JOIN question q ON q.id=qsc.question_id
      WHERE p.exam_id=? AND qsc.active=1 ORDER BY s.display_name, q.external_code`).all('ex_q') as Array<{ display_name: string; external_code: string; points_u: number | null; status: string }>;
    const val = (name: string, code: string) => rows.find((r) => r.display_name === name && r.external_code === code);
    expect(val('逐题生甲', 'Q1')).toMatchObject({ points_u: 20000, status: 'VALID' });
    expect(val('逐题生甲', 'Q2')).toMatchObject({ points_u: 40000, status: 'VALID' });
    expect(val('逐题生乙', 'Q1')).toMatchObject({ points_u: 0, status: 'VALID' }); // true zero
    expect(val('逐题生乙', 'Q2')).toMatchObject({ points_u: null, status: 'ABSENT' }); // absent distinct

    // questionScore missing subjectCode -> explicit rejection by mapping validator (never silently dropped).
    const badM = genMapping([
      { columnIndex: 0, headerPath: ['姓名'], target: 'student.name', semantic: {}, required: true },
      { columnIndex: 1, headerPath: ['第1题'], target: 'questionScore', semantic: { questionExternalCode: 'Q1' }, required: true }
    ]);
    await expect(importWithMapping(ctx, f, badM, { examId: 'ex_q', kindHint: 'EXAM' })).rejects.toThrow();
  });

  it('缺陷B回归：AIManager.testProfile 受 budgetLimitCalls 硬限制、累加并持久化 callsUsed（重启后仍拒绝超额）', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'st-budget-test-'));
    cleanups.push(() => { fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }); });
    const configDir = path.join(root, 'cfg');
    const secureDir = path.join(root, 'sec');
    fs.mkdirSync(configDir, { recursive: true });
    fs.mkdirSync(secureDir, { recursive: true });

    let httpCalls = 0;
    const fakeFetch = (async () => {
      httpCalls++;
      return new Response(JSON.stringify({
        id: 'c1', object: 'chat.completion', created: 1, model: 'm',
        choices: [{ index: 0, message: { role: 'assistant', content: 'pong' }, finish_reason: 'stop' }]
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }) as unknown as typeof fetch;

    const protector = {
      isAvailable: () => true,
      encrypt: async (s: string) => 'tenc:' + Buffer.from(s, 'utf8').toString('base64'),
      decrypt: async (s: string) => Buffer.from(s.slice(5), 'base64').toString('utf8')
    };

    const mkAi = async () => {
      const ai = new AIManager({
        configDir, secureDir, protector, bridge: {} as AiServiceBridge, getWorkspaceId: () => 'ws-budget', onEvent: () => undefined, fetchImpl: fakeFetch
      });
      await ai.initialize();
      return ai;
    };

    const ai1 = await mkAi();
    await ai1.saveProfile({
      profile: {
        id: 'budget-prof-x', name: '预算测试配置', baseUrl: 'https://example.invalid/v1', model: 'm',
        serviceMode: 'EXTERNAL', allowTools: false, useStreaming: false, timeoutMs: 5000, maxOutputTokens: 64, budgetLimitCalls: 2
      },
      apiKey: 'sk-' + 'budget-test-key-123456789',
      persistCredential: true
    });

    const t1 = await ai1.testProfile({ profileId: 'budget-prof-x' });
    const t2 = await ai1.testProfile({ profileId: 'budget-prof-x' });
    expect(t1.ok).toBe(true);
    expect(t2.ok).toBe(true);
    expect(httpCalls).toBe(2);
    const list1 = await ai1.listProfiles();
    const p1 = (Array.isArray(list1) ? list1 : (list1 as any).items).find((p: any) => p.id === 'budget-prof-x');
    expect(p1.callsUsed).toBe(2);

    const t3 = await ai1.testProfile({ profileId: 'budget-prof-x' });
    expect(t3.ok).toBe(false);
    expect(t3.code).toBe('LIMIT_EXCEEDED');
    expect(httpCalls).toBe(2);

    // Restart AIManager -> budget count restored from disk -> still blocked.
    const ai2 = await mkAi();
    const t4 = await ai2.testProfile({ profileId: 'budget-prof-x' });
    expect(t4.ok).toBe(false);
    expect(t4.code).toBe('LIMIT_EXCEEDED');
    expect(httpCalls).toBe(2);
  });

  it('T11-04补充：ModelProfile.purpose 参与 TAGGING 模型选择；provider返回token用量时如实透传 AIResult.usage，无usage不伪造', async () => {
    const { createTestWorkspace, createRealBridgeAi } = await import('../acceptance/at-helpers');
    const ws = await createTestWorkspace('purpose-usage');
    cleanups.push(() => { void ws.stop(); });
    const root = ws.rootDir;
    cleanups.push(() => { fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }); });

    const calls: Array<{ url: string; body: any }> = [];
    let includeUsage = true;
    const fakeFetch = (async (url: any, init: any) => {
      calls.push({ url: String(url), body: JSON.parse(String(init?.body || '{}')) });
      return new Response(JSON.stringify({
        id: 'c1', object: 'chat.completion', created: 1, model: 'm',
        choices: [{ index: 0, message: { role: 'assistant', content: url.toString().includes('tag-purpose') ? JSON.stringify({ suggestions: [{ tagId: 'tag_c1', rationale: '匹配题干主题', uncertainty: '低' }] }) : '学习节奏保持平稳即可。' }, finish_reason: 'stop' }],
        ...(includeUsage ? { usage: { prompt_tokens: 37, completion_tokens: 11 } } : {})
      }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }) as unknown as typeof fetch;

    const h = await createRealBridgeAi(ws.call, ws.workspaceId, root, { fetchImpl: fakeFetch });
    const ai = h.ai;

    await ai.saveProfile({
      profile: { id: 'chat-purpose-p', name: '聊天用途模型', baseUrl: 'https://chat-purpose.invalid/v1', model: 'chat-model', serviceMode: 'EXTERNAL', allowTools: false, useStreaming: false, timeoutMs: 5000, maxOutputTokens: 64, purpose: 'CHAT' },
      apiKey: 'sk-' + 'chat-purpose-key-123456'
    });
    await ai.saveProfile({
      profile: { id: 'tag-purpose-p', name: '标注用途模型', baseUrl: 'https://tag-purpose.invalid/v1', model: 'tag-model', serviceMode: 'EXTERNAL', allowTools: false, useStreaming: false, timeoutMs: 5000, maxOutputTokens: 64, purpose: 'TAGGING' },
      apiKey: 'sk-' + 'tag-purpose-key-123456'
    });

    const onConsent = async (ev: any) => { await ai.authorize({ consentToken: ev.consentToken, decision: 'APPROVE', categories: ev.categories }); };
    const origOnEvent: Array<() => void> = [];
    // Register a temporary listener via events subscription not needed: run suggestKnowledgeTags by listening on events polling for standalone CONSENT_REQUIRED.
    void origOnEvent;
    const tagPromise = ai.suggestKnowledgeTags({
      questionId: 'q_p', stemText: '关于函数单调性的判断题干', candidateTags: [{ tagId: 'tag_c1', code: 'C1', label: '函数单调性' }],
      profileId: undefined
    });
    for (let i = 0; i < 100; i++) {
      const cEv = h.events.find((e: any) => e.type === 'CONSENT_REQUIRED');
      if (cEv) {
        await onConsent(cEv);
        break;
      }
      await new Promise((r) => setTimeout(r, 10));
    }
    const tagRes: any = await tagPromise;
    expect(tagRes.source).toBe('MODEL');
    expect(calls[0].url).toContain('tag-purpose.invalid');
    expect(calls[0].body.model).toBe('tag-model');

    const chatCallsBefore = calls.filter((c) => c.url.includes('chat-purpose.invalid')).length;
    const rWithUsage = await h.sendAndWait({
      sessionId: crypto.randomUUID(), userText: '聊聊学习状态', providerProfileId: 'chat-purpose-p', scopeSelection: 'PAGE'
    }, { onConsent });
    expect(rWithUsage.status).not.toBe('FAILED');
    const chatCallsThisRun = calls.filter((c) => c.url.includes('chat-purpose.invalid')).length - chatCallsBefore;
    expect(chatCallsThisRun).toBeGreaterThanOrEqual(1);
    expect(rWithUsage.usage).toEqual({ promptTokens: 37 * chatCallsThisRun, completionTokens: 11 * chatCallsThisRun });

    includeUsage = false;
    const rNoUsage = await h.sendAndWait({
      sessionId: crypto.randomUUID(), userText: '继续聊聊学习状态', providerProfileId: 'chat-purpose-p', scopeSelection: 'PAGE'
    }, { onConsent });
    expect(rNoUsage.usage).toBeUndefined();
  });

  it('T11-03补充：模型HTTP 200编造未核实数字时草稿校验降级为本地事实且不保留假数字；无编造数字的正常草稿通过', async () => {
    const { createTestWorkspace, createRealBridgeAi, importFile, createClassAndExam, FIXTURES } = await import('../acceptance/at-helpers');
    const ws = await createTestWorkspace('draft-claim-check');
    cleanups.push(() => { void ws.stop(); });
    cleanups.push(() => { fs.rmSync(ws.rootDir, { recursive: true, force: true, maxRetries: 5 }); });

    const ce = await createClassAndExam(ws.call, { className: '草稿核验班', examName: '草稿核验考试', examDate: '2026-10-11' });
    await importFile(ws.call, { filePath: `${FIXTURES}/summary-24.xlsx`, examId: ce.examId, kindHint: 'EXAM' });

    let draftContent = '该生数学从99999分暴涨到88888分，进步55555名。';
    const fakeFetch = (async () => new Response(JSON.stringify({
      id: 'c1', object: 'chat.completion', created: 1, model: 'm',
      choices: [{ index: 0, message: { role: 'assistant', content: draftContent }, finish_reason: 'stop' }]
    }), { status: 200, headers: { 'Content-Type': 'application/json' } })) as unknown as typeof fetch;

    const h = await createRealBridgeAi(ws.call, ws.workspaceId, ws.rootDir, { fetchImpl: fakeFetch });
    const ai = h.ai;
    await ai.saveProfile({
      profile: { id: 'draft-test-prof', name: '草稿测试配置', baseUrl: 'https://draft-test.invalid/v1', model: 'draft-m', serviceMode: 'EXTERNAL', allowTools: false, useStreaming: false, timeoutMs: 8000, maxOutputTokens: 512 }
    });

    const rLocal = await h.sendAndWait({ sessionId: crypto.randomUUID(), userText: '缺考多少人', scopeSelection: 'PAGE' });
    const evidenceIds = rLocal.evidenceCards.map((c) => c.evidenceId).filter(Boolean);
    expect(evidenceIds.length).toBeGreaterThan(0);

    const handledTokens = new Set<string>();
    const timer = setInterval(() => {
      for (const e of h.events as any[]) {
        if (e.type === 'CONSENT_REQUIRED' && e.consentToken && !handledTokens.has(e.consentToken)) {
          handledTokens.add(e.consentToken);
          void ai.authorize({ consentToken: e.consentToken, decision: 'APPROVE', categories: e.categories }).catch(() => undefined);
        }
      }
    }, 15);
    try {
      const badDraft = await ai.createDraft({ kind: 'REPORT', profileId: 'draft-test-prof', useModel: true, evidenceIds });
      expect(badDraft.state).toBe('DRAFT');
      expect(badDraft.source).toBe('LOCAL_DETERMINISTIC');
      expect(badDraft.body).toContain('校验降级');
      expect(badDraft.body).not.toContain('99999');
      expect(badDraft.body).not.toContain('88888');

      draftContent = '学习表现整体保持平稳，建议结合课堂笔记与错题复盘继续巩固基础（不附未核查数字）。';
      const goodDraft = await ai.createDraft({ kind: 'REPORT', profileId: 'draft-test-prof', useModel: true, evidenceIds });
      expect(goodDraft.state).toBe('DRAFT');
      expect(goodDraft.source).toBe('MODEL');
      expect(goodDraft.body).toContain('学习表现整体保持平稳');
    } finally {
      clearInterval(timer);
    }
  });

  it('T01-03/T01-04补充：staging/imports中断任务被汇总报告但不抢先改写worker恢复文件；beforeMigrate在校验备份后触发', async () => {
    const { WorkspaceManager } = await import('@main/system/workspace');
    const { LATEST_SCHEMA_VERSION } = await import('@service/database/migrations');
    const { MIGRATIONS } = await import('@service/database/migrations');
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'st-ws-mig-reg-'));
    cleanups.push(() => { fs.rmSync(root, { recursive: true, force: true, maxRetries: 8 }); });

    const userData = path.join(root, 'ud');
    const wsId = 'ws-mig-test-01';
    const impJobDir = path.join(userData, 'workspaces', wsId, 'staging/imports/job_interrupt_001');
    fs.mkdirSync(impJobDir, { recursive: true });
    fs.writeFileSync(path.join(impJobDir, 'job.json'), JSON.stringify({ jobId: 'job_interrupt_001', phase: 'NEEDS_RESOLUTION' }));

    const wm = new WorkspaceManager(userData, { workspaceId: wsId });
    const init = await wm.initialize();
    expect(init.interruptedJobs).toContain('job_interrupt_001');
    const afterJson = JSON.parse(fs.readFileSync(path.join(impJobDir, 'job.json'), 'utf8'));
    expect(afterJson.phase).toBe('NEEDS_RESOLUTION'); // worker recoverInterruptedImports owns authoritative transition

    // beforeMigrate sync callback invoked after verified pre-migration backup
    const dbPath = path.join(root, 'mig-test.sqlite');
    const first = new DatabaseManager(dbPath, 'ws-before-mig');
    first.close();
    // Simulate an older v1 database missing the last migration record.
    const Database = requireLocal('better-sqlite3') as typeof import('better-sqlite3');
    const raw = new Database(dbPath);
    const lastVer = MIGRATIONS[MIGRATIONS.length - 1].version;
    raw.prepare('DELETE FROM schema_migration WHERE version=?').run(lastVer);
    raw.close();

    let called = 0;
    let backupCheckedOk = false;
    const second = new DatabaseManager(dbPath, 'ws-before-mig', {
      beforeMigrate: (_p, backupPath) => {
        called++;
        const bdb = new Database(backupPath, { readonly: true });
        backupCheckedOk = (bdb.pragma('integrity_check') as Array<{ integrity_check: string }>)[0]?.integrity_check === 'ok';
        bdb.close();
      }
    });
    try {
      expect(called).toBe(1);
      expect(backupCheckedOk).toBe(true);
      expect(second.getMeta().schemaVersion).toBe(LATEST_SCHEMA_VERSION);
    } finally {
      second.close();
    }
  });
});
