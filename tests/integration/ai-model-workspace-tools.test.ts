import path from 'node:path';
import crypto from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createTestWorkspace, importFile, createClassAndExam, sqlGet, cleanupDir, FIXTURES,
  createRealBridgeAi, makePageContext
} from '../acceptance/at-helpers';

type WsType = Awaited<ReturnType<typeof createTestWorkspace>>;

let ws: WsType;
let classId = '';
let examId = '';
let focusStudent: { id: string; name: string } = { id: '', name: '' };
const STUDENT_NAMES: string[] = [];
const UUIDS: string[] = [];

async function rev(): Promise<number> {
  return Number(await ws.call('ai.getDataRevision'));
}

async function directQuery(canonicalTool: string, resolvedArgs: Record<string, unknown>): Promise<any> {
  return ws.call('ai.toolQuery', {
    canonicalTool,
    resolvedArgs,
    injected: {
      workspaceId: ws.workspaceId,
      allowCrossClass: true,
      dataRevision: await rev(),
      maxRows: Number(resolvedArgs.limit || 50)
    }
  });
}

function openAiToolCall(name: string, args: Record<string, unknown>, id = 'call_tool'): Response {
  return new Response(JSON.stringify({
    choices: [{
      message: {
        role: 'assistant',
        content: null,
        tool_calls: [{ id, type: 'function', function: { name, arguments: JSON.stringify(args) } }]
      },
      finish_reason: 'tool_calls'
    }]
  }), { status: 200 });
}

function openAiText(text: string): Response {
  return new Response(JSON.stringify({
    choices: [{ message: { role: 'assistant', content: text }, finish_reason: 'stop' }]
  }), { status: 200 });
}

function makeTransport(handler: (body: any, callIdx: number) => Response) {
  const rawBodies: string[] = [];
  const fetchImpl = (async (_url: any, init?: any) => {
    const raw = String(init?.body || '');
    rawBodies.push(raw);
    return handler(JSON.parse(raw), rawBodies.length - 1);
  }) as typeof fetch;
  return { fetchImpl, rawBodies };
}

async function askModel(handler: (body: any, callIdx: number) => Response, question: string, ctxOverrides: Record<string, unknown> = {}) {
  const transport = makeTransport(handler);
  const harness = await createRealBridgeAi(ws.call, ws.workspaceId, path.join(ws.rootDir, 'ai-runs-' + Math.random().toString(36).slice(2)), { fetchImpl: transport.fetchImpl });
  const prof = await harness.ai.saveProfile({
    profile: {
      id: 'int-model-' + Math.random().toString(36).slice(2, 8),
      name: '集成合成模型', baseUrl: 'https://model.invalid/v1', model: 'synthetic-model',
      serviceMode: 'EXTERNAL', enabled: true, allowTools: true, useStreaming: false,
      timeoutMs: 15000, maxOutputTokens: 1024, autoEgressConsent: true
    },
    apiKey: 'sk-synthetic-test-key'
  });
  const ctx = makePageContext(ws.workspaceId, await rev(), {
    pageId: 'student-detail', classId, examId, studentId: focusStudent.id, subjectCode: 'history',
    ...ctxOverrides
  } as any);
  const res = await harness.sendAndWait({
    sessionId: crypto.randomUUID(),
    userText: question,
    contextSnapshot: ctx as never,
    scopeSelection: 'PAGE',
    providerProfileId: prof.id
  });
  return { res, rawBodies: transport.rawBodies, ai: harness.ai };
}

beforeAll(async () => {
  ws = await createTestWorkspace('ai-model-workspace-tools');
  const ce = await createClassAndExam(ws.call, { className: '高二15班', examName: '合成历史九月月考', examDate: '2026-09-25' });
  classId = ce.classId;
  examId = ce.examId;
  UUIDS.push(classId, examId);

  await importFile(ws.call, { filePath: path.join(FIXTURES, 'roster-42.xlsx'), rosterClassId: classId, kindHint: 'ROSTER' });
  await importFile(ws.call, { filePath: path.join(FIXTURES, 'summary-24.xlsx'), examId, kindHint: 'EXAM' });
  await importFile(ws.call, { filePath: path.join(FIXTURES, 'history-analysis.xlsx'), examId, kindHint: 'EXAM' });

  for (const t of [
    { namespace: 'KNOWLEDGE', code: 'material_analysis', label: '材料分析' },
    { namespace: 'QUESTION_TYPE', code: 'choice', label: '选择题' }
  ]) {
    await ws.call('knowledge.upsertTag', {
      data: { subjectCode: 'history', namespace: t.namespace, code: t.code, label: t.label, taxonomyVersion: 'v1' },
      guard: { expectedRevision: await rev(), reason: '合成集成测试标签' }
    });
  }
  const qa = await ws.call<any>('questions.historyAnalysis', { examId, classId, page: 1, pageSize: 10 });
  const items = qa.items || [];
  if (items[0]) {
    const tagRows = await directQuery('local_get_knowledge_catalog', { subjectCode: 'history', namespace: 'KNOWLEDGE', limit: 5 });
    const tagId = tagRows.rows[0].tagId;
    await ws.call('knowledge.map', {
      questionId: items[0].id, tagIds: [tagId], status: 'CONFIRMED', origin: 'MANUAL', role: 'PRIMARY',
      guard: { expectedRevision: await rev(), reason: '合成集成测试映射' }
    });
  }

  const stuRows = sqlGet<{ id: string; display_name: string }>(
    ws.dbPath,
    `SELECT s.id, s.display_name FROM student s JOIN participant p ON p.student_id=s.id
     JOIN score_fact sf ON sf.participant_id=p.id JOIN score_metric sm ON sm.id=sf.metric_id
     WHERE p.exam_id=? AND sm.metric_code='subject:history:raw' AND sf.value_status='VALID' ORDER BY sf.points_u DESC LIMIT 1`,
    examId
  );
  focusStudent = { id: stuRows.id, name: stuRows.display_name };
  UUIDS.push(stuRows.id);

  await ws.call('followups.create', {
    data: {
      studentId: focusStudent.id, classId, examId, metricRef: 'subject:history:raw',
      reason: '合成跟进标记词：开展史料阅读专项练习，注意区分原始分与得分率。',
      target: { kind: 'SCORE_RATE', subjectCode: 'history', metricCode: 'subject:history:raw', baselineExamId: examId, targetValue: 80 },
      source: 'MANUAL'
    },
    guard: { expectedRevision: await rev(), reason: '合成集成测试跟进' }
  });

  const names = (await ws.call<any[]>('ai.entityDirectory', {
    query: { workspaceId: ws.workspaceId, kinds: ['student'], limit: 5000 }
  })).map((x: any) => String(x.label)).filter((s) => s.length >= 2);
  STUDENT_NAMES.push(...names);
}, 300_000);

afterAll(async () => {
  if (ws) await ws.stop();
  if (ws) cleanupDir(ws.rootDir);
});

describe('真实 service-worker 模型检索工具 SQL 与出站分级', () => {
  it('9 个模型检索工具在真实数据库执行成功且返回正确的 egressClass（非 LOCAL_ONLY）', async () => {
    const overview = await directQuery('get_workspace_overview', {});
    expect(overview.rows.length).toBeGreaterThan(3);
    expect(overview.egressClass).toBe('AGGREGATE');

    const classesDir = await directQuery('list_directory', { directoryKind: 'class', limit: 10 });
    expect(classesDir.rows.some((r: any) => r.classId === classId)).toBe(true);
    expect(classesDir.egressClass).toBe('AGGREGATE');

    const studentsDir = await directQuery('list_directory', { directoryKind: 'student', classId, limit: 10 });
    expect(studentsDir.rows.length).toBeGreaterThan(0);
    expect(studentsDir.egressClass).toBe('INDIVIDUAL_DETAIL');

    const tagsDir = await directQuery('list_directory', { directoryKind: 'tag', namespace: 'KNOWLEDGE' });
    expect(tagsDir.rows.some((r: any) => r.label === '材料分析')).toBe(true);
    expect(tagsDir.egressClass).toBe('AGGREGATE');

    const examOv = await directQuery('get_exam_overview', { examId, classId });
    expect(examOv.rows.some((r: any) => r.subjectCode === 'history')).toBe(true);
    expect(examOv.egressClass).toBe('AGGREGATE');

    // metricCode 传 SCORE_RATE 自然语言/指标别名不应返回 NO_DATA
    const rank = await directQuery('get_class_ranking', { examId, classId, subjectCode: 'history', metricCode: 'SCORE_RATE', order: 'TOP', limit: 5 });
    expect(rank.state).toBe('OK');
    expect(rank.rows.length).toBe(5);
    expect(rank.egressClass).toBe('INDIVIDUAL_DETAIL');

    const qc = await directQuery('get_question_catalog', { examId, subjectCode: 'history', sort: 'HARDEST', limit: 10 });
    expect(qc.rows.length).toBeGreaterThan(0);
    expect(qc.egressClass).toBe('AGGREGATE');
    const qcStu = await directQuery('get_question_catalog', { examId, subjectCode: 'history', studentId: focusStudent.id, limit: 5 });
    expect(qcStu.egressClass).toBe('INDIVIDUAL_DETAIL');

    const absent = await directQuery('list_absentees', { examId, classId, subjectCode: 'history' });
    expect(absent.egressClass).toBe('INDIVIDUAL_DETAIL');

    const follow = await directQuery('get_followup_records', { studentId: focusStudent.id, limit: 5 });
    expect(follow.rows.some((r: any) => String(r.reason).includes('合成跟进标记词'))).toBe(true);
    expect(follow.egressClass).toBe('INDIVIDUAL_DETAIL');

    const search = await directQuery('search_workspace', { query: '材料分析', kinds: ['question'], limit: 10 });
    expect(search.rows.every((r: any) => r.kind === 'question')).toBe(true);

    const imp = await directQuery('get_operation_history', { recordKind: 'IMPORT', examId, limit: 10 });
    expect(imp.rows.length).toBeGreaterThan(0);
    expect(imp.egressClass).toBe('AGGREGATE');
    const rep = await directQuery('get_operation_history', { recordKind: 'REPORT', limit: 5 });
    expect(rep.egressClass).toBe('AGGREGATE');
  });
});

describe('真实数据库 + AIManager 模型编排端到端（合成模型桩，零真实外网）', () => {
  it('复现截图提问“原始分 得分率 有什么区别”：模型直答原样返回，source=MODEL、COMPLETE，不落入全文关键词检索', async () => {
    const answer = '原始分是试卷上的实际得分，会受试卷难度影响；得分率是得分占满分的比例，计算方式为 `得分率 = 得分 ÷ 满分 × 100%`。不同考试满分或难度不同时，得分率更适合比较相对水平。';
    const { res, rawBodies } = await askModel(() => openAiText(answer), '原始分 得分率 有什么区别');
    expect(res.source).toBe('MODEL');
    expect(res.status).toBe('COMPLETE');
    const text = res.answerBlocks.map((b: any) => b.content || '').join('\n');
    expect(text).toContain('得分率是得分占满分的比例');
    expect(text).not.toContain('全量数据检索命中');
    expect(text).not.toContain('未把这个问题归入固定查询模板');
    for (const name of STUDENT_NAMES) expect(rawBodies.join('\n')).not.toContain(name);
    for (const id of UUIDS) expect(rawBodies.join('\n')).not.toContain(id);
  });

  it('模型自主调用 get_class_ranking 查真实 SQLite 前 3 名：出站匿名化、本地回显真实姓名与已核查表格', async () => {
    const expectedTop = sqlGet<{ display_name: string }>(
      ws.dbPath,
      `SELECT s.display_name FROM score_fact sf JOIN participant p ON p.id=sf.participant_id
       JOIN student s ON s.id=p.student_id JOIN score_metric sm ON sm.id=sf.metric_id
       WHERE p.exam_id=? AND sm.metric_code='subject:history:raw' AND sf.value_status='VALID'
       ORDER BY sf.points_u DESC, s.display_name ASC LIMIT 1`,
      examId
    ).display_name;

    const { res, rawBodies } = await askModel((body) => {
      const toolMsgs = (body.messages || []).filter((m: any) => m.role === 'tool');
      if (!toolMsgs.length) {
        const ctxText = String(body.messages[1].content);
        const classRef = ctxText.match(/"currentClassRef":"(cls_\d+)"/)?.[1];
        const curExamRef = ctxText.match(/"currentExamRef":"(exam_\d+)"/)?.[1];
        expect(classRef).toBeTruthy();
        expect(curExamRef).toBeTruthy();
        return openAiToolCall('get_class_ranking', { classRef, examRef: curExamRef, limit: 3, order: 'TOP', metricCode: 'SCORE_RATE' });
      }
      const payload = JSON.parse(toolMsgs[0].content);
      expect(payload.state).toBe('OK');
      expect(payload.rows.length).toBe(3);
      expect(typeof payload.rows[0].studentRef).toBe('string');
      expect(payload.rows[0].pointsU).toBeUndefined();
      const topRef = payload.rows[0].studentRef;
      const topRate = payload.rows[0].scoreRate;
      return openAiText(`${topRef} 在本次历史考试中排名第一，得分率为 ${topRate}%。原始分受试卷难度影响，得分率更适合跨卷比较。`);
    }, '这次历史前三名是谁？');

    expect(res.status).toBe('COMPLETE');
    expect(res.source).toBe('MODEL');
    const text = res.answerBlocks.map((b: any) => b.content || '').join('\n');
    expect(text).toContain(expectedTop); // 模型侧 stu_x 在本地替换为真实姓名
    expect(text).toContain('排名第一');
    expect(res.evidenceCards.length).toBeGreaterThan(0);
    expect(res.limitationCodes).not.toContain('MODEL_NO_TOOL_FALLBACK');
    const joined = rawBodies.join('\n');
    expect(joined).not.toContain(expectedTop);
    for (const name of STUDENT_NAMES) expect(joined).not.toContain(name);
    for (const id of UUIDS) expect(joined).not.toContain(id);
    // 证据持久化到数据库且可读取完整记录
    const persisted = await ws.call<any>('ai.getEvidenceRecord', { id: res.evidenceCards[0].evidenceId });
    expect(persisted).toBeTruthy();
    expect(String(persisted.queryResultJson || persisted.query_result_json || '')).toContain('rows');
  });

  it('模型调用 get_followup_records 与 search_workspace 检索跟进内容：自由文本脱敏且不泄露学生姓名', async () => {
    const { res, rawBodies } = await askModel((body) => {
      const toolMsgs = (body.messages || []).filter((m: any) => m.role === 'tool');
      if (!toolMsgs.length) {
        const stuRef = String(body.messages[1].content).match(/"currentStudentRef":"(stu_\d+)"/)?.[1];
        expect(stuRef).toBeTruthy();
        return openAiToolCall('get_followup_records', { studentRef: stuRef, limit: 5 });
      }
      const payload = JSON.parse(toolMsgs[0].content);
      expect(payload.state).toBe('OK');
      expect(payload.rows.length).toBeGreaterThan(0);
      expect(typeof payload.rows[0].studentRef).toBe('string');
      expect(JSON.stringify(payload.rows[0])).not.toHaveProperty('reason');
      expect(JSON.stringify(payload.rows[0])).not.toHaveProperty('entriesText');
      expect(JSON.stringify(payload)).toContain('史料阅读专项');
      return openAiText('该生当前有一条开放中的教学跟进，重点是开展史料阅读专项练习并区分原始分与得分率口径，建议按记录中的目标复查。');
    }, '他的教学跟进主要在关注什么？');

    expect(res.status).toBe('COMPLETE');
    expect(res.source).toBe('MODEL');
    const text = res.answerBlocks.map((b: any) => b.content || '').join('\n');
    expect(text).toContain('史料阅读专项');
    const joined = rawBodies.join('\n');
    expect(joined).not.toContain(focusStudent.name);
    expect(joined).not.toContain(focusStudent.id);
    for (const name of STUDENT_NAMES) expect(joined).not.toContain(name);
  });
});
