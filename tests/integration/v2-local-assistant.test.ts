import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  createTestWorkspace, importFile, createClassAndExam, sqlGet, cleanupDir, XLSX, FIXTURES
} from '../acceptance/at-helpers';
import { createRealBridgeAi, makePageContext, type AiHarness } from '../acceptance/at-helpers';

type WsType = Awaited<ReturnType<typeof createTestWorkspace>>;

let ws: WsType;
let h: AiHarness;
let classId = '';
let e1 = '';
let e2 = '';
let e3MathOnly = '';
let focusStudent = { id: '', name: '' };

async function rev(): Promise<number> {
  return Number(await ws.call('ai.getDataRevision'));
}

async function ask(userText: string, extra?: { studentId?: string; examId?: string }): Promise<any> {
  const ctx = makePageContext(ws.workspaceId, await rev(), {
    pageId: extra?.studentId ? 'student-detail' : 'dashboard',
    classId,
    ...(extra?.examId ? { examId: extra.examId } : extra?.studentId ? { examId: e2 } : {}),
    subjectCode: 'history',
    ...(extra?.studentId ? { studentId: extra.studentId } : {})
  });
  return h.sendAndWait({
    sessionId: crypto.randomUUID(),
    userText,
    contextSnapshot: ctx as never,
    scopeSelection: 'PAGE'
  });
}

function blockText(r: any): string {
  return (r.answerBlocks || []).map((b: any) => `${b.title || ''} ${b.content || ''}`).join('\n');
}
function firstFactTable(r: any): any {
  return (r.answerBlocks || []).find((b: any) => b.type === 'fact-table');
}

beforeAll(async () => {
  ws = await createTestWorkspace('v2-local-assistant');
  const ce = await createClassAndExam(ws.call, { className: '高二14班', examName: '合成历史基线考', examDate: '2026-07-08' });
  classId = ce.classId;
  e1 = ce.examId;
  await importFile(ws.call, { filePath: path.join(FIXTURES, 'roster-42.xlsx'), rosterClassId: classId, kindHint: 'ROSTER' });
  await importFile(ws.call, { filePath: path.join(FIXTURES, 'summary-24.xlsx'), examId: e1, kindHint: 'EXAM' });
  await importFile(ws.call, { filePath: path.join(FIXTURES, 'ranked-summary-99.xlsx'), examId: e1, kindHint: 'EXAM' });

  // E2 derived from summary-24 with deterministic math changes so common students form a comparable baseline.
  const tmpWb = path.join(ws.rootDir, 'summary-derived-e2.xlsx');
  fs.copyFileSync(path.join(FIXTURES, 'summary-24.xlsx'), tmpWb);
  const wb = XLSX.read(fs.readFileSync(tmpWb), { type: 'buffer' });
  const wsName = wb.SheetNames[0];
  const sheet = wb.Sheets[wsName];
  const aoa = XLSX.utils.sheet_to_json<Array<unknown>>(sheet, { header: 1, raw: true });
  const hIdx = aoa.findIndex((r) => Array.isArray(r) && r.includes('数学'));
  const mCol = (aoa[hIdx] as unknown[]).indexOf('数学');
  for (let r = hIdx + 1; r < aoa.length; r++) {
    const rowArr = aoa[r] as unknown[];
    if (!Array.isArray(rowArr) || typeof rowArr[3] !== 'string' || rowArr[3].startsWith('说明')) break;
    const addr = XLSX.utils.encode_cell({ r, c: mCol });
    const c = sheet[addr];
    if (c && typeof c.v === 'number') sheet[addr] = { t: 'n', v: Math.max(0, Math.min(150, c.v + ((r % 5) - 1) * 8)) };
  }
  XLSX.writeFile(wb, tmpWb);
  const e2Create = await ws.call<{ item: { id: string } }>('exams.create', {
    data: {
      name: '合成历史第二次考', examDate: '2026-09-15', examType: '月考', academicTerm: '高二上',
      subjects: [
        { subjectCode: 'chinese', maxRawU: 1500000 }, { subjectCode: 'math', maxRawU: 1500000 }, { subjectCode: 'english', maxRawU: 1500000 },
        { subjectCode: 'politics', maxRawU: 1000000 }, { subjectCode: 'history', maxRawU: 1000000 }, { subjectCode: 'geography', maxRawU: 1000000 }
      ]
    },
    guard: { expectedRevision: await rev() }
  });
  e2 = e2Create.item.id;
  await importFile(ws.call, { filePath: tmpWb, examId: e2, kindHint: 'EXAM' });

  // E3：日期更新但只配置了数学学科的周测（无历史学科/无历史成绩），验证“最近一次考试”在历史语境下不会被它顶替。
  const e3Create = await ws.call<{ item: { id: string } }>('exams.create', {
    data: {
      name: '合成数学周测（仅数学）', examDate: '2026-10-20', examType: '周测', academicTerm: '高二上',
      subjects: [{ subjectCode: 'math', maxRawU: 1500000 }]
    },
    guard: { expectedRevision: await rev() }
  });
  e3MathOnly = e3Create.item.id;

  // History per-question analysis + tags mapped on a few questions.
  await importFile(ws.call, { filePath: path.join(FIXTURES, 'history-analysis.xlsx'), examId: e1, kindHint: 'EXAM' });
  await ws.call('knowledge.upsertTag', {
    data: { subjectCode: 'history', namespace: 'KNOWLEDGE', code: 'material_analysis', label: '材料分析', taxonomyVersion: 'v1' },
    guard: { expectedRevision: await rev(), reason: '测试：创建知识点标签' }
  });
  await ws.call('knowledge.upsertTag', {
    data: { subjectCode: 'history', namespace: 'QUESTION_TYPE', code: 'choice', label: '选择题', taxonomyVersion: 'v1' },
    guard: { expectedRevision: await rev(), reason: '测试：创建题型标签' }
  });
  const catalogRaw = await ws.call<any>('knowledge.catalog', { subjectCode: 'history' });
  const catalog: any[] = Array.isArray(catalogRaw) ? catalogRaw : (catalogRaw?.items || []);
  const knowledgeTag = catalog.find((t) => t.namespace === 'KNOWLEDGE' && t.code === 'material_analysis');
  expect(knowledgeTag).toBeTruthy();
  const qa = await ws.call<any>('questions.historyAnalysis', { examId: e1, classId, page: 1, pageSize: 50 });
  const qItems: any[] = qa.items || [];
  for (const q of qItems.slice(0, Math.min(4, qItems.length))) {
    await ws.call('knowledge.map', {
      questionId: q.id,
      tagIds: [knowledgeTag.id],
      status: 'CONFIRMED',
      origin: 'MANUAL',
      role: 'SECONDARY',
      guard: { expectedRevision: await rev(), reason: '测试：确认知识点映射' }
    });
  }

  // Pick a student with valid history score in E1 and E2 for followup + personal queries.
  const cand = sqlGet<{ id: string; display_name: string }>(
    ws.dbPath,
    `SELECT s.id, s.display_name FROM student s
     JOIN participant p ON p.student_id=s.id JOIN score_fact sf ON sf.participant_id=p.id
     JOIN score_metric sm ON sm.id=sf.metric_id
     WHERE p.exam_id=? AND sm.metric_code='subject:history:raw' AND sf.value_status='VALID' LIMIT 1`,
    e1
  );
  focusStudent = { id: cand?.id || '', name: cand?.display_name || '' };
  expect(focusStudent.id).not.toBe('');
  await ws.call('followups.create', {
    data: {
      studentId: focusStudent.id, classId, examId: e1, metricRef: 'subject:history:raw',
      reason: '合成测试跟进：历史材料题失分，计划开展史料阅读专项练习。',
      target: { kind: 'SCORE_RATE', subjectCode: 'history', metricCode: 'subject:history:raw', baselineExamId: e1, targetValue: 75 },
      source: 'MANUAL'
    },
    guard: { expectedRevision: await rev(), reason: '测试：建立教学跟进' }
  });

  h = await createRealBridgeAi(ws.call, ws.workspaceId, ws.rootDir);
}, 300_000);

afterAll(async () => {
  if (ws) await ws.stop();
  if (ws) cleanupDir(ws.rootDir);
});

describe('V2 本地检索助手：全量数据问答与操作指南（离线、真实只读查询）', () => {
  it('操作指南问题不再被拒绝；如何修改成绩正常回答，真实改分请求仍被只读边界拦截', async () => {
    const rHelp = await ask('如何导入一份历史成绩单？');
    expect(rHelp.status).toBe('COMPLETE');
    expect(rHelp.source).toBe('LOCAL_DETERMINISTIC');
    expect(blockText(rHelp)).toContain('导入新考试');
    expect(blockText(rHelp)).toContain('下载历史成绩单模板');
    expect(blockText(rHelp)).toContain('确认并开始分析');
    expect(blockText(rHelp)).not.toContain('暂未识别');

    const rEditHowTo = await ask('怎么修改成绩');
    expect(rEditHowTo.status).toBe('COMPLETE');
    expect(blockText(rEditHowTo)).toContain('安全撤回');
    expect(blockText(rEditHowTo)).toContain('只读');

    const rWrite = await ask(`把${focusStudent.name}的成绩改成90分`);
    expect(rWrite.status).toBe('PARTIAL');
    expect(rWrite.limitationCodes).toContain('READ_ONLY_WRITE_BLOCKED');
    expect(blockText(rWrite)).toContain('不能直接修改成绩');
  });

  it('工作区总览与考试列表来自真实数据库统计', async () => {
    const r = await ask('工作区数据总览');
    expect(r.status).toBe('COMPLETE');
    const text = blockText(r);
    expect(text).toContain('个班级');
    expect(text).toContain('名学生');
    expect(text).toContain('场考试');
    expect(text).toContain('条教学跟进');
    const table = firstFactTable(r);
    expect(table?.rows?.length).toBeGreaterThan(3);
    expect(table.rows.some((x: any) => x['模块'] === '考试')).toBe(true);

    const rExams = await ask('有哪些考试');
    expect(rExams.status).toBe('COMPLETE');
    const t2 = firstFactTable(rExams);
    expect(t2?.rows?.some((x: any) => x['考试名称'] === '合成历史基线考')).toBe(true);
    expect(t2?.rows?.some((x: any) => x['考试名称'] === '合成历史第二次考')).toBe(true);
    expect(e3MathOnly).toBeTruthy();
    expect(t2?.rows?.some((x: any) => x['考试名称'] === '合成数学周测（仅数学）')).toBe(true);
  });

  it('考试整体情况、缺考名单与班级均分/参考人数可查询', async () => {
    const rOverview = await ask('最近一次考试整体情况');
    expect(rOverview.status).toBe('COMPLETE');
    expect(blockText(rOverview)).toContain('合成历史第二次考');
    expect(blockText(rOverview)).not.toContain('合成数学周测');
    expect(blockText(rOverview)).toContain('参考');
    const t = firstFactTable(rOverview);
    expect(t?.rows?.some((x: any) => x['学科'] === '历史')).toBe(true);

    const rQuality = await ask('缺考多少人');
    expect(['COMPLETE', 'PARTIAL']).toContain(rQuality.status);
    expect(blockText(rQuality)).toMatch(/缺考|数据质量/);

    const rAvg = await ask('这次历史均分是多少，实际参加多少人？');
    expect(rAvg.status).toBe('COMPLETE');
    expect(blockText(rAvg)).toContain('实际参考');
    expect(blockText(rAvg)).toContain('历史');
  });

  it('班级排名与逐题分析（最难/失分最多）基于真实成绩与逐题数据', async () => {
    const rRank = await ask('这次历史前5名是谁');
    expect(rRank.status).toBe('COMPLETE');
    const table = firstFactTable(rRank);
    expect(table?.title).toContain('前5名');
    expect(table?.rows?.length).toBe(5);
    const expectedTop = sqlGet<{ display_name: string; points_u: number }>(
      ws.dbPath,
      `SELECT s.display_name, sf.points_u FROM score_fact sf
       JOIN participant p ON p.id=sf.participant_id JOIN student s ON s.id=p.student_id
       JOIN score_metric sm ON sm.id=sf.metric_id
       WHERE p.exam_id=? AND sm.metric_code='subject:history:raw' AND sf.active=1 AND sf.value_status='VALID'
       ORDER BY sf.points_u DESC, s.display_name ASC LIMIT 1`,
      e2
    );
    expect(table.rows[0]['姓名']).toBe(expectedTop.display_name);
    expect(Number(table.rows[0]['分数'])).toBe(Number((expectedTop.points_u / 10000).toFixed(4)));

    const rHard = await ask('合成历史基线考最难的题是哪几道');
    expect(rHard.status).toBe('COMPLETE');
    const qTable = firstFactTable(rHard);
    expect(qTable?.title).toMatch(/最难|得分率/);
    expect(qTable?.rows?.length).toBeGreaterThan(0);
    expect(blockText(rHard)).toContain('得分率');

    const rLoss = await ask('这次历史哪道题失分最多', { examId: e1 });
    expect(rLoss.status).toBe('COMPLETE');
    expect(blockText(rLoss)).toMatch(/失分|得分率/);
    const lossTable = firstFactTable(rLoss);
    expect(lossTable?.rows?.length).toBeGreaterThan(0);
  });

  it('学生成绩/错题/档案/跟进可查询，且不丢失学生与考试名称', async () => {
    const rScore = await ask(`${focusStudent.name}的历史成绩`);
    expect(rScore.status).toBe('COMPLETE');
    const table = firstFactTable(rScore);
    expect(table?.rows?.length).toBeGreaterThan(0);
    expect(table?.rows?.[0]['学生']).toBe(focusStudent.name);
    expect(table?.rows?.[0]['考试名称']).toBeTruthy();
    const expected = sqlGet<{ points_u: number }>(
      ws.dbPath,
      `SELECT sf.points_u FROM score_fact sf JOIN participant p ON p.id=sf.participant_id JOIN score_metric sm ON sm.id=sf.metric_id
       WHERE p.exam_id=? AND p.student_id=? AND sm.metric_code='subject:history:raw' AND sf.active=1 LIMIT 1`,
      e2, focusStudent.id
    );
    expect(Number(table.rows[0]['分数'])).toBe(Number((expected.points_u / 10000).toFixed(4)));

    const rDossier = await ask(`${focusStudent.name}怎么样`, { studentId: focusStudent.id });
    expect(rDossier.status).toBe('COMPLETE');
    expect(blockText(rDossier)).toContain('成绩概览');
    expect(blockText(rDossier)).toContain('教学跟进');
    expect(blockText(rDossier)).toContain(focusStudent.name);

    const rFollow = await ask(`${focusStudent.name}的跟进记录`);
    expect(rFollow.status).toBe('COMPLETE');
    expect(blockText(rFollow)).toContain('合成测试跟进');
    expect(blockText(rFollow)).toContain('开放跟进中');
  });

  it('知识点标签目录、指定知识点、教学跟进、导入记录与全文检索可用', async () => {
    const rTags = await ask('有哪些知识点标签');
    expect(rTags.status).toBe('COMPLETE');
    const tagTable = firstFactTable(rTags);
    expect(tagTable?.rows?.some((x: any) => x['标签'] === '材料分析')).toBe(true);

    const rTagPerf = await ask('材料分析知识点掌握如何');
    expect(['COMPLETE', 'PARTIAL']).toContain(rTagPerf.status);
    expect(blockText(rTagPerf)).toContain('材料分析');
    expect(blockText(rTagPerf)).not.toContain('操作指南');

    const rFollowups = await ask('有哪些教学跟进');
    expect(rFollowups.status).toBe('COMPLETE');
    const fTable = firstFactTable(rFollowups);
    expect(fTable?.rows?.some((x: any) => x['学生'] === focusStudent.name)).toBe(true);

    const rImports = await ask('最近有哪些导入记录');
    expect(rImports.status).toBe('COMPLETE');
    const iTable = firstFactTable(rImports);
    expect(iTable?.rows?.length).toBeGreaterThan(0);
    expect(iTable.rows[0]['状态']).toBeTruthy();

    const rSearch = await ask('搜索 材料分析');
    expect(rSearch.status).toBe('COMPLETE');
    expect(blockText(rSearch)).toContain('全文检索');
    const sTable = firstFactTable(rSearch);
    expect(sTable?.rows?.length).toBeGreaterThan(0);
  });

  it('比较题与无明确意图问题不再落入“未识别”死胡同', async () => {
    const rCmp = await ask('比较最近两次历史考试成绩，列出退步最大的3人，并说明谁不可比');
    expect(['COMPLETE', 'PARTIAL']).toContain(rCmp.status);
    expect(blockText(rCmp)).toMatch(/退步|不可比|同口径/);

    const rChat = await ask('今天天气怎么样');
    expect(['COMPLETE', 'PARTIAL']).toContain(rChat.status);
    expect(blockText(rChat)).not.toContain('未识别');
    expect(blockText(rChat)).toMatch(/本地检索助手|数据概览|可以这样问/);
  });

  it('当前页面问答：说明所在页面与当前对象，并给出真实考试/学生数据', async () => {
    const r = await ask('当前界面内容有什么');
    expect(r.status).toBe('COMPLETE');
    expect(blockText(r)).toContain('当前页面与范围');
    expect(blockText(r)).toContain('今日工作台');
    expect(blockText(r)).toContain('合成历史第二次考');

    const rStu = await ask('这个页面有什么内容', { studentId: focusStudent.id });
    expect(rStu.status).toBe('COMPLETE');
    expect(blockText(rStu)).toContain('学生详情');
    expect(blockText(rStu)).toContain(focusStudent.name);
  });

  it('多轮追问：同一会话中“总结下/详细说说/我刚才问了什么”可基于上一条回答继续', async () => {
    const sid = crypto.randomUUID();
    const ctx = makePageContext(ws.workspaceId, await rev(), {
      pageId: 'dashboard', classId, examId: e2, subjectCode: 'history'
    });
    const first = await h.sendAndWait({
      sessionId: sid, userText: '最近一次考试整体情况', contextSnapshot: ctx as never, scopeSelection: 'PAGE'
    });
    expect(first.status).toBe('COMPLETE');

    const summary = await h.sendAndWait({
      sessionId: sid, userText: '总结下', contextSnapshot: ctx as never, scopeSelection: 'PAGE'
    });
    expect(summary.status).toBe('COMPLETE');
    expect(blockText(summary)).toContain('上一条回答要点总结');
    expect(blockText(summary)).toContain('合成历史第二次考');

    const detail = await h.sendAndWait({
      sessionId: sid, userText: '详细说说', contextSnapshot: ctx as never, scopeSelection: 'PAGE'
    });
    expect(detail.status).toBe('COMPLETE');
    expect(blockText(detail)).toContain('上一条回答详情');
    expect(blockText(detail)).toContain('合成历史第二次考');

    const asked = await h.sendAndWait({
      sessionId: sid, userText: '我刚才问了什么', contextSnapshot: ctx as never, scopeSelection: 'PAGE'
    });
    expect(asked.status).toBe('COMPLETE');
    expect(blockText(asked)).toContain('最近一次考试整体情况');
  });

  it('批量随机提问压测：常见/模糊/无关问题均返回本地真实结果或检索概览，无 FAILED、无未识别死胡同', async () => {
    const questions = [
      '有哪些班级',
      '有哪些学生',
      '合成历史基线考的情况',
      '合成历史第二次考的历史平均分',
      '最高分是谁',
      '最后一名是谁',
      '高二14班有哪些学生',
      '合成历史第二次考的历史均分',
      '这份数据质量怎么样',
      '导入记录有哪些',
      '有哪些报告记录',
      '知识点标签有哪些',
      `${focusStudent.name}怎么样`,
      '班主任会议什么时候开',
      '帮我写一首关于历史的诗',
      '这个软件怎么使用',
      '查看所有 AI 会话',
      '他的成绩'
    ];
    const failures: Array<{ q: string; status: string; codes: string[]; text: string }> = [];
    for (const q of questions) {
      const r = await ask(q);
      const text = blockText(r);
      if (r.status === 'FAILED' || !text.trim() || text.includes('未识别到明确的数据查询意图')) {
        failures.push({ q, status: r.status, codes: r.limitationCodes || [], text: text.slice(0, 200) });
      }
      expect((r.answerBlocks || []).length, `问题“${q}”应返回至少一个回答块`).toBeGreaterThan(0);
      expect((r.limitationCodes || []).includes('INTERNAL_ERROR'), `问题“${q}”不应出现内部错误`).toBe(false);
    }
    expect(failures).toEqual([]);
  });

  it('证据卡核查详情：从持久化库返回完整中文表格行与来源定位，历史会话无 runId 也可读取', async () => {
    const rRank = await ask('这次历史前5名是谁', { examId: e1 });
    const rankCard = (rRank.evidenceCards || []).find((c: any) => String(c.querySummary || '').includes('local_get_class_ranking'));
    expect(rankCard, '排名提问应产生 local_get_class_ranking 证据卡').toBeTruthy();
    expect(rankCard.previewRows?.length).toBeGreaterThan(0);
    expect(rankCard.previewColumns).toEqual(expect.arrayContaining(['名次', '学生']));

    // Reopened historical session may only know evidenceId (no runId in legacy snapshot).
    const det = await h.ai.getEvidence({ evidenceId: rankCard.evidenceId });
    expect(det.rowCount).toBeGreaterThan(0);
    expect(det.factTable?.columns || []).toEqual(expect.arrayContaining(['名次', '学生', '分数']));
    expect((det.factTable as any)?.rows?.length).toBeGreaterThan(0);
    expect((det.factTable as any).rows[0]['学生']).toBeTruthy();
    expect(det.sourceRefCount).toBeGreaterThan(0);
    expect(det.sourceDetails.length).toBeGreaterThan(0);
    expect(det.sourceDetails[0].fileDisplayName).toBeTruthy();

    await expect(h.ai.getEvidence({ runId: 'other-run-not-matching', evidenceId: rankCard.evidenceId })).rejects.toThrow();

    const rCatalog = await ask('有哪些考试');
    const catCard = (rCatalog.evidenceCards || []).find((c: any) => String(c.querySummary || '').includes('get_exam_catalog'));
    expect(catCard, '考试目录提问应产生 get_exam_catalog 证据卡').toBeTruthy();
    // Catalog rows are structural (not score metrics), so values may be [] — detail must still return full rows.
    const cDet = await h.ai.getEvidence({ runId: rCatalog.runId, evidenceId: catCard!.evidenceId });
    expect(cDet.values.length).toBe(0);
    expect(cDet.factTable?.columns || []).toEqual(expect.arrayContaining(['考试名称', '考试日期', '状态']));
    const catRows = (cDet.factTable as any)?.rows || [];
    expect(catRows.length).toBeGreaterThan(0);
    expect(String(catRows[0]['考试名称'] || '')).not.toBe('');
    expect(catCard!.previewRows?.length).toBeGreaterThan(0);

    // Legacy persisted record (like user's existing DB rows: values=[] and no preview/totalCount fields in card).
    const legacyId = crypto.randomUUID();
    const legacyRunId = crypto.randomUUID();
    await ws.call('ai.persistEvidence', {
      record: {
        id: legacyId, runId: legacyRunId, sessionId: rCatalog.sessionId, dataRevision: rCatalog.dataRevision,
        metricVersion: '1.0.0', toolName: 'get_exam_catalog',
        scopeJson: JSON.stringify({ examIds: [], populationMode: 'EXAM_PARTICIPANTS' }),
        queryResultJson: JSON.stringify({
          tool: 'get_exam_catalog',
          card: { evidenceId: legacyId, label: '考试目录与覆盖概况', querySummary: '工具：get_exam_catalog；本地记录 2 条（总计 2 条），数据版本 1', values: [] },
          rows: [
            { examId: 'x1', name: '旧记录考试A', examDate: '2026-10-01', examType: '月考', status: 'ACTIVE', participantCount: 20 },
            { examId: 'x2', name: '旧记录考试B', examDate: '2026-11-01', examType: '期中', status: 'ACTIVE', participantCount: 21 }
          ]
        }),
        sourceRefIdsJson: '[]', createdAt: new Date().toISOString()
      }
    });
    const legacyDet = await h.ai.getEvidence({ evidenceId: legacyId });
    expect(legacyDet.values).toEqual([]);
    expect(legacyDet.totalCount).toBe(2);
    expect((legacyDet.factTable as any).rows).toHaveLength(2);
    expect((legacyDet.factTable as any).rows[0]['考试名称']).toBe('旧记录考试A');
    expect(legacyDet.previewRows?.length).toBe(2);
  });
});

function jsonResponse(obj: unknown, status = 200): Response {
  return new Response(JSON.stringify(obj), { status, headers: { 'content-type': 'application/json' } });
}

describe('V2 模型型对话：配置级预授权免审批、学科感知考试范围、失败降级给出本地真实结果', () => {
  async function dashboardCtx(extra?: { studentId?: string }) {
    return makePageContext(ws.workspaceId, await rev(), {
      pageId: 'dashboard', classId, subjectCode: 'history', ...(extra?.studentId ? { studentId: extra.studentId } : {})
    });
  }

  it('自动授权下无需 CONSENT_REQUIRED：模型拿到历史学科当前考试 ref，不误查数学周测', async () => {
    const bodies: any[] = [];
    let lastToolPayload: any = null;
    const fakeFetch = (async (_url: any, init: any) => {
      const body = JSON.parse(String(init?.body || '{}'));
      bodies.push(body);
      const toolMsgs = (body.messages || []).filter((m: any) => m.role === 'tool');
      if (toolMsgs.length === 0) {
        const ctxText = String(body.messages?.[1]?.content || '');
        const examRef = ctxText.match(/"currentExamRef":"(exam_\d+)"/)?.[1];
        expect(examRef).toBeTruthy();
        return jsonResponse({
          choices: [{
            message: {
              role: 'assistant', content: null,
              tool_calls: [{ id: 'mt1', type: 'function', function: { name: 'get_data_quality', arguments: JSON.stringify({ examRef, subjectCode: 'history' }) } }]
            },
            finish_reason: 'tool_calls'
          }]
        });
      }
      lastToolPayload = JSON.parse(String(toolMsgs[0].content || '{}'));
      const factRef = Array.isArray(lastToolPayload.factRefs) ? lastToolPayload.factRefs[0] : undefined;
      const claims = factRef
        ? [{ kind: 'FACT', factRef }]
        : [{ kind: 'INTERPRETATION', evidenceIds: [lastToolPayload.evidenceId || 'ev_1'], text: '考试数据质量已查询。' }];
      return jsonResponse({
        choices: [{
          message: { role: 'assistant', content: JSON.stringify({ claims }) },
          finish_reason: 'stop'
        }]
      });
    }) as unknown as typeof fetch;

    const hm = await createRealBridgeAi(ws.call, ws.workspaceId, ws.rootDir, { fetchImpl: fakeFetch });
    const profile = await hm.ai.saveProfile({
      profile: {
        id: 'v2-auto-prof', name: '自动授权测试模型', baseUrl: 'https://model.example.test/v1', model: 'demo-chat',
        serviceMode: 'EXTERNAL', enabled: true, allowTools: true, useStreaming: false, timeoutMs: 8000, maxOutputTokens: 512,
        autoEgressConsent: true
      },
      apiKey: 'sk-demo-auto-' + '1234567890'
    });
    expect(profile.autoEgressConsent).toBe(true);

    const sessionId = crypto.randomUUID();
    const r = await hm.sendAndWait({
      sessionId, userText: '最近一次考试整体情况', contextSnapshot: await dashboardCtx() as never,
      scopeSelection: 'PAGE', providerProfileId: profile.id
    }, { timeoutMs: 60_000 });

    expect(hm.events.some((e: any) => e.type === 'CONSENT_REQUIRED' && e.sessionId === sessionId)).toBe(false);
    expect(bodies.length).toBeGreaterThanOrEqual(2);
    const ctxText = String(bodies[0].messages?.[1]?.content || '');
    expect(ctxText).toContain('"subjectCode":"history"');
    expect(ctxText).toContain('currentExamRef');

    const expectedEff = sqlGet<{ c: number }>(
      ws.dbPath,
      `SELECT COUNT(*) c FROM score_fact sf JOIN participant p ON p.id=sf.participant_id JOIN score_metric sm ON sm.id=sf.metric_id
       WHERE p.exam_id=? AND sm.metric_code='subject:history:raw' AND sf.active=1 AND sf.value_status='VALID'`,
      e2
    ).c;
    expect(Number(lastToolPayload?.rows?.[0]?.effectiveScoreCount)).toBe(Number(expectedEff));
    expect(lastToolPayload?.rows?.[0]?.subjectCode).toBe('history');
    expect(['COMPLETE', 'PARTIAL']).toContain(r.status);
    expect(r.source).toBe('MODEL');
    expect(blockText(r)).not.toContain('合成数学周测');
  });

  it('模型返回纯文本直答时：保留模型直答（source=MODEL），不再因未调工具被本地正则/关键词结果替换', async () => {
    const fakeFetch = (async () => jsonResponse({
      choices: [{ message: { role: 'assistant', content: '原始分是卷面得分，得分率是满分占比；模型选择直接解释概念而不调用数据工具。' }, finish_reason: 'stop' }]
    })) as unknown as typeof fetch;
    const hm = await createRealBridgeAi(ws.call, ws.workspaceId, ws.rootDir, { fetchImpl: fakeFetch });
    const profile = await hm.ai.saveProfile({
      profile: {
        id: 'v2-plain-prof', name: '纯文本模型', baseUrl: 'https://model.example.test/v1', model: 'demo-chat',
        serviceMode: 'EXTERNAL', enabled: true, allowTools: true, useStreaming: false, timeoutMs: 8000, maxOutputTokens: 512,
        autoEgressConsent: true
      }
    });
    const r = await hm.sendAndWait({
      sessionId: crypto.randomUUID(), userText: '原始分和得分率的区别是什么？', contextSnapshot: await dashboardCtx() as never,
      scopeSelection: 'PAGE', providerProfileId: profile.id
    }, { timeoutMs: 60_000 });
    expect(r.status).toBe('COMPLETE');
    expect(r.source).toBe('MODEL');
    const text = blockText(r);
    expect(text).toContain('原始分是卷面得分');
    expect(text).not.toContain('全量数据检索命中');
    expect(text).not.toContain('外部模型未按要求调用数据工具作答');
  });

  it('模型服务不可用（网络失败）时：仍保留真实错误码，同时给出本地检索助手已核查结果', async () => {
    const fakeFetch = (async () => { throw new Error('ECONNREFUSED'); }) as unknown as typeof fetch;
    const hm = await createRealBridgeAi(ws.call, ws.workspaceId, ws.rootDir, { fetchImpl: fakeFetch });
    const profile = await hm.ai.saveProfile({
      profile: {
        id: 'v2-dead-prof', name: '不可达模型', baseUrl: 'https://model.example.test/v1', model: 'demo-chat',
        serviceMode: 'EXTERNAL', enabled: true, allowTools: true, useStreaming: false, timeoutMs: 1500, maxOutputTokens: 512,
        autoEgressConsent: true
      }
    });
    const r = await hm.sendAndWait({
      sessionId: crypto.randomUUID(), userText: '最近一次考试整体情况', contextSnapshot: await dashboardCtx() as never,
      scopeSelection: 'PAGE', providerProfileId: profile.id
    }, { timeoutMs: 60_000 });
    expect(r.status).toBe('FAILED');
    expect(r.errorCode).toBe('IO_ERROR');
    const text = blockText(r);
    expect(text).toContain('合成历史第二次考');
    expect(text).toContain('本地检索助手');
  });
});
