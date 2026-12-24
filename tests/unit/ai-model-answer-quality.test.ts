import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AIManager } from '@main/ai/index';
import {
  getModelOpenAiToolSpecs,
  normalizeToolName,
  isKnownReadTool,
  validateToolArgs
} from '@main/ai/tools';
import { resolveModelArgsForBridge } from '@main/ai/orchestrator';
import { RunEvidenceStore, validateModelAnswer } from '@main/ai/evidence';
import { RunAliasRegistry } from '@main/ai/context';
import type { AIRequest, PageContext } from '@shared/contracts/ai';
import { RETRIEVAL_READ_TOOL_NAMES } from '@main/ai/tools';

const WS = 'ws-q';
const C1 = '30000000-0000-4000-8000-000000000001';
const E1 = '20000000-0000-4000-8000-000000000001';
const E2 = '20000000-0000-4000-8000-000000000002';
const S1 = '10000000-0000-4000-8000-000000000001';
const S2 = '10000000-0000-4000-8000-000000000002';

const students = [
  { id: S1, name: '合成生甲', classId: C1, points: 73 },
  { id: S2, name: '合成生乙', classId: C1, points: 85 }
];
const classes = [{ id: C1, name: '高二1班' }];
const exams = [
  { id: E1, name: '历史9月月考', examDate: '2026-09-25' },
  { id: E2, name: '历史11月期中', examDate: '2026-11-27' }
];

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length) {
    try { fs.rmSync(tempDirs.pop()!, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

class ModelQualityBridge {
  toolCalls: Array<{ tool: string; args: Record<string, unknown> }> = [];
  messages: Array<Record<string, unknown>> = [];
  evidence = new Map<string, Record<string, unknown>>();
  private rev = 5;

  async getDataRevision() { return this.rev; }

  async toolQuery(tool: string, args: Record<string, unknown>) {
    this.toolCalls.push({ tool, args: JSON.parse(JSON.stringify(args)) });
    const wrap = (rows: Record<string, unknown>[], egressClass = 'AGGREGATE', extra: Record<string, unknown> = {}) => ({
      rows,
      totalCount: rows.length,
      warnings: [],
      sourceRefIds: [],
      egressClass,
      state: rows.length ? 'OK' : 'NO_DATA',
      ...extra
    });

    if (tool === 'get_exam_catalog') {
      return wrap([...exams].reverse().map((e) => ({
        examId: e.id, name: e.name, examDate: e.examDate, examType: '月考', status: 'ACTIVE',
        subjectCodes: ['history'], subjectCount: 1, participantCount: 2
      })));
    }
    if (tool === 'get_student_profile') {
      const stu = students.find((s) => s.id === args.studentId);
      if (!stu) return wrap([], 'INDIVIDUAL_DETAIL');
      const targetExams = args.examId ? exams.filter((e) => e.id === args.examId) : exams;
      return wrap(targetExams.map((e) => ({
        studentId: stu.id, studentName: stu.name, examId: e.id, examDate: e.examDate, examName: e.name,
        metricCode: 'subject:history:raw', metricLabel: '历史', subjectCode: 'history', scoreBasis: 'RAW',
        maxU: 1000000, pointsU: stu.points * 10000, valueStatus: 'VALID', scoreRate: stu.points,
        historicalClassId: stu.classId
      })), 'INDIVIDUAL_DETAIL');
    }
    if (tool === 'get_class_ranking') {
      return wrap(students.map((s, i) => ({
        rank: i + 1, studentId: s.id, studentName: s.name, className: '高二1班', examName: '历史11月期中',
        metricName: '历史', points: s.points, pointsU: s.points * 10000, maxPoints: 100, scoreRate: s.points
      })), 'INDIVIDUAL_DETAIL');
    }
    if (tool === 'get_class_statistics') {
      return wrap([{ metricCode: 'subject:history:raw', metricName: '历史', meanPoints: 79, meanScoreRate: 79, validCount: 6, maxPoints: 85, minPoints: 73 }], 'AGGREGATE');
    }
    if (tool === 'resolve_entities') {
      const q = String(args.queryAlias || '');
      const found = students.filter((s) => s.name.includes(q) || q.includes(s.name));
      return wrap(found.map((s) => ({ entityKind: 'student', entityId: s.id, label: s.name, status: 'ACTIVE' })), 'LOCAL_ONLY');
    }
    if (tool === 'search_workspace') {
      return wrap([{ kind: 'question', questionId: 'q-1', title: '历史11月期中 第3题', snippet: '材料分析题：原始分与得分率示例', hint: '可在逐题分析查看' }], 'AGGREGATE');
    }
    return wrap([], 'AGGREGATE');
  }

  async entityDirectory(query: { kinds: string[]; text?: string; limit?: number }) {
    const kinds = new Set(query.kinds);
    const text = query.text || '';
    const out: Array<{ kind: string; id: string; label: string; extra?: Record<string, unknown> }> = [];
    const ok = (s: string) => !text || text.includes(s);
    if (kinds.has('student')) for (const s of students) if (ok(s.name)) out.push({ kind: 'student', id: s.id, label: s.name, extra: { classId: C1, classNames: ['高二1班'] } });
    if (kinds.has('exam')) for (const e of exams) if (ok(e.name)) out.push({ kind: 'exam', id: e.id, label: e.name, extra: { examDate: e.examDate } });
    if (kinds.has('class')) for (const c of classes) if (ok(c.name)) out.push({ kind: 'class', id: c.id, label: c.name, extra: {} });
    return out.slice(0, query.limit || 50);
  }

  async persistEvidence(record: Record<string, unknown>) { this.evidence.set(String(record.id), record); }
  async getEvidenceRecord(id: string) { return this.evidence.get(id) || null; }
  async listEvidenceByRun(runId: string) { return [...this.evidence.values()].filter((r) => r.runId === runId); }
  async upsertSession() { /* memory only */ }
  async getSession() { return null; }
  async appendMessage(rec: Record<string, unknown>) { this.messages.push({ ...rec }); }
  async listMessages(sessionId: string) {
    const items = this.messages.filter((m) => m.sessionId === sessionId);
    return { items, total: items.length };
  }
  async listSessions() { return []; }
  async renameSession() { /* noop */ }
  async deleteSessionData() { return { deletedSessions: 0, deletedMessages: 0, deletedEvidence: 0 }; }
  async saveDraft() { /* noop */ }
  async updateDraft() { /* noop */ }
  async listDrafts() { return []; }
}

function makeFetch(handler: (body: any, callIdx: number) => Response) {
  const bodies: any[] = [];
  const rawBodies: string[] = [];
  const fn = vi.fn(async (_url: any, init?: any) => {
    const raw = String(init?.body || '');
    rawBodies.push(raw);
    const body = JSON.parse(raw);
    bodies.push(body);
    return handler(body, bodies.length - 1);
  });
  return { fn: fn as unknown as typeof fetch, bodies, rawBodies, spy: fn };
}

function textResponse(content: string): Response {
  return new Response(JSON.stringify({ choices: [{ message: { role: 'assistant', content }, finish_reason: 'stop' }] }), { status: 200 });
}

function toolCallResponse(name: string, args: Record<string, unknown>, id = 'call-1'): Response {
  return new Response(JSON.stringify({
    choices: [{ message: { role: 'assistant', content: null, tool_calls: [{ id, type: 'function', function: { name, arguments: JSON.stringify(args) } }] }, finish_reason: 'tool_calls' }]
  }), { status: 200 });
}

function makeCtx(overrides: Partial<PageContext> = {}): PageContext {
  return {
    pageId: 'student-detail', workspaceId: WS, studentId: S1, classId: C1, examId: E2,
    subjectCode: 'history', filters: {}, dataRevision: 5, capturedAt: new Date().toISOString(), ...overrides
  };
}

async function setupManager(opts: {
  fetchImpl: typeof fetch;
  engine?: 'langchain' | 'legacy';
  allowTools?: boolean;
}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-q-'));
  tempDirs.push(root);
  const bridge = new ModelQualityBridge();
  const ai = new AIManager({
    configDir: path.join(root, 'config'),
    secureDir: path.join(root, 'secure'),
    protector: {
      isAvailable: () => true,
      encrypt: async (s) => 'ENC:' + Buffer.from(s).toString('base64'),
      decrypt: async (s) => Buffer.from(s.slice(4), 'base64').toString('utf8')
    },
    bridge: bridge as any,
    getWorkspaceId: () => WS,
    onEvent: () => undefined,
    fetchImpl: opts.fetchImpl
  });
  await ai.initialize();
  if (opts.engine) await ai.setRuntimeEngine(opts.engine);
  const profile = await ai.saveProfile({
    profile: {
      name: '测试模型', baseUrl: 'https://api.example.com/v1', model: 'test-model',
      serviceMode: 'EXTERNAL', enabled: true, allowTools: opts.allowTools !== false,
      useStreaming: false, timeoutMs: 5000, maxOutputTokens: 1200, autoEgressConsent: true
    } as any,
    apiKey: 'sk-test-key-123456'
  });
  return { ai, bridge, profile };
}

async function ask(ai: AIManager, profileId: string, userText: string, ctxOverrides: Partial<PageContext> = {}, sessionId = 's-q'): Promise<any> {
  const ctx = makeCtx(ctxOverrides);
  const req: AIRequest = {
    sessionId, clientRequestId: 'req-' + Math.random().toString(36).slice(2),
    userText, contextSnapshot: ctx, scopeSelection: 'PAGE', scopeMode: 'FOLLOW_PAGE',
    dataRevision: 5, providerProfileId: profileId
  };
  const { runId } = await ai.send(req);
  return ai.waitForRun(runId, 15000);
}

function allText(blocks: any[]): string {
  return (blocks || []).map((b) => `${b.title || ''}\n${b.content || ''}`).join('\n');
}

describe('模型问答去硬编码路由与全链路答案质量', () => {
  it('原始分/得分率概念区别：模型直接作答（0 工具调用）原样保留，不再替换为本地关键词检索', async () => {
    const modelAnswer = '原始分是卷面得分，受试卷难度影响；得分率是得分占满分的比例，公式为 `得分率 = 得分 ÷ 满分 × 100%`。跨难度不同的考试比较时，得分率通常更可比。';
    for (const engine of ['langchain', 'legacy'] as const) {
      const f = makeFetch(() => textResponse(modelAnswer));
      const { ai, bridge, profile } = await setupManager({ fetchImpl: f.fn, engine });
      const r = await ask(ai, profile.id, '原始分 得分率 有什么区别');
      expect(r.source).toBe('MODEL');
      expect(r.status).toBe('COMPLETE');
      expect(allText(r.answerBlocks)).toContain('原始分是卷面得分');
      expect(allText(r.answerBlocks)).toContain('跨难度不同的考试比较时');
      expect(allText(r.answerBlocks)).not.toContain('全量数据检索命中');
      expect(allText(r.answerBlocks)).not.toContain('本地确定性');
      expect(r.limitationCodes).not.toContain('MODEL_NO_TOOL_FALLBACK');
      expect(bridge.toolCalls.some((c) => c.tool === 'local_search')).toBe(false);
      expect(f.spy).toHaveBeenCalledTimes(1);
    }
  });

  it('带前提数字的教师算术问题（未调用工具）允许使用教师给定数字与反引号公式', async () => {
    const answer = '按你给出的满分 100 分、实得 73 分计算：`得分率 = 73 ÷ 100 × 100%`。本次原始分 73 分对应得分率 73%。';
    const f = makeFetch(() => textResponse(answer));
    const { ai, profile } = await setupManager({ fetchImpl: f.fn });
    const r = await ask(ai, profile.id, '满分100分考了73分，原始分和得分率各是多少？');
    expect(r.status).toBe('COMPLETE');
    expect(allText(r.answerBlocks)).toContain('对应得分率 73%');
  });

  it('核验失败不再丢弃已通过核验的回答段落，且降级事实来自真实上下文查询而非关键词检索', async () => {
    const bad = JSON.stringify({
      claims: [
        { kind: 'ANSWER', text: '原始分反映卷面得分，得分率反映满分占比，两者口径不同。', evidenceIds: [] },
        { kind: 'ANSWER', text: '该生这次考了999分。', evidenceIds: [] }
      ]
    });
    const f = makeFetch(() => textResponse(bad));
    const { ai, bridge, profile } = await setupManager({ fetchImpl: f.fn });
    const r = await ask(ai, profile.id, '他的历史成绩怎么样');
    expect(r.status).toBe('PARTIAL');
    expect(r.source).toBe('MODEL');
    expect(allText(r.answerBlocks)).toContain('两者口径不同');
    expect(JSON.stringify(r.answerBlocks.filter((b: any) => b.verification === 'VERIFIED' && b.type === 'narrative'))).not.toContain('999');
    expect(allText(r.answerBlocks)).not.toContain('全量数据检索命中');
    expect(r.answerBlocks.some((b: any) => b.type === 'fact-table' && b.verification === 'VERIFIED')).toBe(true);
    expect(bridge.toolCalls.some((c) => c.tool === 'get_student_profile')).toBe(true);
    expect(f.spy).toHaveBeenCalledTimes(2); // 仅 1 次纠正机会
  });

  it('模型可自主调用新增检索工具 get_class_ranking：出站为匿名 studentRef 且无 pointsU/姓名，回答回显本地姓名', async () => {
    const f = makeFetch((body) => {
      const toolMsgs = (body.messages || []).filter((m: any) => m.role === 'tool');
      if (!toolMsgs.length) {
        return toolCallResponse('get_class_ranking', { limit: 2, order: 'TOP' });
      }
      const payload = JSON.parse(toolMsgs[0].content);
      expect(payload.state).toBe('OK');
      expect(payload.rows.length).toBeGreaterThanOrEqual(1);
      expect(typeof payload.rows[0].studentRef).toBe('string');
      expect(JSON.stringify(payload)).not.toContain('pointsU');
      const ref = payload.rows.find((r: any) => r.points === 73)?.studentRef || payload.rows[0].studentRef;
      return textResponse(`${ref} 的得分率为 73%，可以结合逐题错题继续巩固基础知识点。`);
    });
    const { ai, profile } = await setupManager({ fetchImpl: f.fn });
    const r = await ask(ai, profile.id, '看一下历史成绩排名情况');
    expect(r.source).toBe('MODEL');
    expect(r.status).toBe('COMPLETE');
    expect(allText(r.answerBlocks)).toContain('合成生甲'); // stu ref 在本地替换为真实姓名
    expect(allText(r.answerBlocks)).not.toMatch(/\bstu_\d+\b/);
    const outboundJoined = f.rawBodies.join('\n');
    expect(outboundJoined).not.toContain('合成生甲');
    expect(outboundJoined).not.toContain('合成生乙');
    expect(outboundJoined).not.toContain(S1);
    expect(outboundJoined).not.toContain(S2);
  });

  it('同一句问题显式点名两名学生时，两人的匿名个人明细均在本次授权范围内可查询', async () => {
    const f = makeFetch((body) => {
      const toolMsgs = (body.messages || []).filter((m: any) => m.role === 'tool');
      if (toolMsgs.length === 0) {
        return toolCallResponse('resolve_entities', { entityKind: 'student', queryAlias: '合成生乙' }, 'r-resolve');
      }
      const allTools = toolMsgs.map((m: any) => JSON.parse(m.content));
      const resolved = allTools.find((p: any) => Array.isArray(p.resolvedRefs) && p.resolvedRefs[0]?.kind === 'student');
      if (resolved && !toolMsgs.some((m: any) => m.name === 'get_student_profile')) {
        const stuRef = resolved.resolvedRefs[0].ref;
        return new Response(JSON.stringify({
          choices: [{ message: { role: 'assistant', content: null, tool_calls: [
            { id: 'p1', type: 'function', function: { name: 'get_student_profile', arguments: JSON.stringify({ studentRef: 'stu_1', examRef: 'exam_1' }) } },
            { id: 'p2', type: 'function', function: { name: 'get_student_profile', arguments: JSON.stringify({ studentRef: stuRef, examRef: 'exam_1' }) } }
          ] }, finish_reason: 'tool_calls' }]
        }), { status: 200 });
      }
      return textResponse('stu_1 与 stu_2 的历史原始分口径已分别核对。');
    });
    const { ai, profile } = await setupManager({ fetchImpl: f.fn });
    const r = await ask(ai, profile.id, '合成生甲和合成生乙这次历史原始分有什么特点');
    const toolPayloadsSentToModel = f.bodies
      .flatMap((b) => b.messages.filter((m: any) => m.role === 'tool').map((m: any) => String(m.content)))
      .join('\n');
    expect(toolPayloadsSentToModel).not.toContain('超出当前已授权的数据范围');
    expect(r.limitationCodes).not.toContain('EGRESS_SCOPE_RESTRICTED');
    expect(allText(r.answerBlocks)).toContain('合成生甲');
    expect(allText(r.answerBlocks)).toContain('合成生乙');
    expect(f.rawBodies.join('\n')).not.toContain('合成生乙');
  });

  it('模型服务不可用时降级为当前页面范围的真实已核查数据，不冒充模型成功也不发关键词搜索', async () => {
    const f = makeFetch(() => { throw new Error('network down'); });
    const { ai, bridge, profile } = await setupManager({ fetchImpl: f.fn });
    const r = await ask(ai, profile.id, '原始分和得分率有什么区别');
    expect(r.status).toBe('FAILED');
    expect(r.source).toBe('MODEL');
    expect(r.errorCode).toBe('IO_ERROR');
    expect(r.answerBlocks.some((b: any) => b.type === 'fact-table' && b.verification === 'VERIFIED')).toBe(true);
    expect(bridge.toolCalls.some((c) => c.tool === 'local_search')).toBe(false);
  });
});

describe('validateModelAnswer 与模型检索工具安全契约', () => {
  function makeStore() {
    const reg = new RunAliasRegistry();
    reg.register('student', S1);
    const store = new RunEvidenceStore({
      runId: 'r1', sessionId: 's1', dataRevision: 1, workspaceId: WS,
      bridge: { persistEvidence: vi.fn(async () => {}) } as any,
      aliasRegistry: reg,
      getLocalEntityLabel: (id: string) => (id === S1 ? '合成生甲' : undefined)
    });
    return { store, reg };
  }

  it('自然语言/answer/claims 三种格式统一核验；公式常量不误杀；伪造引用/无据分数/确定因果仍拦截', async () => {
    const { store } = makeStore();
    const rec = await store.recordToolResult({
      toolName: 'get_student_profile',
      rows: [{ studentId: S1, studentName: '合成生甲', examId: E2, examName: '历史11月期中', scoreRate: 73, points: 73, valueStatus: 'VALID' }],
      sourceRefIds: [], args: {}, egressClass: 'INDIVIDUAL_DETAIL'
    });

    const prose = validateModelAnswer('原始分是卷面得分，得分率是 `得分率 = 得分 ÷ 满分 × 100%`。不能由分数推断智商或天赋。', { runId: 'r1', dataRevision: 1, store });
    expect(prose.rejected).toEqual([]);
    expect(prose.blocks[0].type).toBe('narrative');

    const viaAnswerObj = validateModelAnswer({ answer: 'stu_1 的得分率为 73%。', evidenceIds: [rec.modelEvId] }, { runId: 'r1', dataRevision: 1, store });
    expect(viaAnswerObj.rejected).toEqual([]);
    expect(viaAnswerObj.blocks[0].content).toContain('合成生甲');

    const fakeFact = validateModelAnswer({ answer: '某成绩', factRefs: ['ev_99.r0'] }, { runId: 'r1', dataRevision: 1, store });
    expect(fakeFact.hadFabrication).toBe(true);

    const fakeEvText = validateModelAnswer('详见 ev_88 的记录。', { runId: 'r1', dataRevision: 1, store });
    expect(fakeEvText.hadFabrication).toBe(true);

    const badNum = validateModelAnswer('他考了 999 分，全校第 1 名。', { runId: 'r1', dataRevision: 1, store });
    expect(badNum.blocks).toHaveLength(0);
    expect(badNum.rejected.length).toBeGreaterThan(0);

    const causal = validateModelAnswer('他一定是粗心导致失分，智商低所以退步。', { runId: 'r1', dataRevision: 1, store });
    expect(causal.blocks).toHaveLength(0);

    const unexecutedPlan = validateModelAnswer('{"intent":"QUERY","calls":[{"tool":"get_student_profile"}]}', { runId: 'r1', dataRevision: 1, store });
    expect(unexecutedPlan.blocks).toHaveLength(0);
  });

  it('9 个新增检索工具严格 Schema 拒绝 SQL/路径/真实ID直传字段，模型工具表共 23 个只读工具', () => {
    const specs = getModelOpenAiToolSpecs();
    expect(specs).toHaveLength(23);
    for (const name of RETRIEVAL_READ_TOOL_NAMES) {
      expect(specs.some((s) => s.function.name === name)).toBe(true);
      expect(normalizeToolName(name)).toBe(name);
      expect(isKnownReadTool(name, true)).toBe(true);
      expect(TOOL_JSON_ADD_PROPS(name)).toBe(false);
      for (const badKey of ['sql', 'filePath', 'workspaceId', 'studentId', 'classId', 'examId']) {
        const base = validMinimalArgs(name);
        expect(validateToolArgs(name, { ...base, [badKey]: 'evil' }).ok).toBe(false);
      }
    }
  });

  it('resolveModelArgsForBridge 只接受已签发 ref 并注入上下文范围，拒绝伪造 stu_999 与原始 UUID', () => {
    const reg = new RunAliasRegistry();
    reg.register('student', S1);
    const run: any = {
      aliases: reg, targetStudentId: S1, targetExamId: E2, targetClassId: C1, subjectCode: 'history',
      frozenContext: makeCtx()
    };
    const okRank = resolveModelArgsForBridge(run, 'get_class_ranking', { limit: 5 });
    expect(okRank.ok).toBe(true);
    if (okRank.ok) {
      expect(okRank.args.examId).toBe(E2);
      expect(okRank.args.subjectCode).toBe('history');
      expect(okRank.args.limit).toBe(5);
    }
    expect(resolveModelArgsForBridge(run, 'get_student_profile', { studentRef: 'stu_999' }).ok).toBe(false);
    expect(resolveModelArgsForBridge(run, 'get_followup_records', { studentRef: S2 }).ok).toBe(false);
    const okFollow = resolveModelArgsForBridge(run, 'get_followup_records', {});
    expect(okFollow.ok && okFollow.args.studentId).toBe(S1);
  });

});

function TOOL_JSON_ADD_PROPS(name: string): boolean {
  const spec = getModelOpenAiToolSpecs().find((s) => s.function.name === name)!;
  return spec.function.parameters.additionalProperties as boolean;
}

function validMinimalArgs(name: string): Record<string, unknown> {
  switch (name) {
    case 'list_directory': return { directoryKind: 'class' };
    case 'search_workspace': return { query: '材料分析' };
    case 'get_operation_history': return { recordKind: 'REPORT' };
    default: return {};
  }
}
