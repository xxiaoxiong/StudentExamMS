import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AppError } from '@shared/contracts/common';
import type { AIRequest, AIRunEvent, PageContext } from '@shared/contracts/ai';
import { AIManager } from '@main/ai/index';
import { checkToolEgressPermission } from '@main/ai/egress';
import type { AiServiceBridge, CredentialProtector } from '@main/ai/types';

const WS = 'ws-main';
const S1_ID = '10000000-0000-4000-8000-000000000001';
const S2_ID = '10000000-0000-4000-8000-000000000002';
const E1_ID = '20000000-0000-4000-8000-000000000001';
const E2_ID = '20000000-0000-4000-8000-000000000002';
const C1_ID = '30000000-0000-4000-8000-000000000001';

const tempDirs: string[] = [];
function makeTempDir(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-orch-test-'));
  tempDirs.push(d);
  return d;
}

afterEach(() => {
  while (tempDirs.length) {
    try {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
});

function fakeProtector(): CredentialProtector {
  return {
    isAvailable: () => true,
    encrypt: async (s) => 'ENC:' + Buffer.from(s, 'utf8').toString('base64'),
    decrypt: async (s) => Buffer.from(s.slice(4), 'base64').toString('utf8')
  };
}

interface StudentSeed {
  id: string;
  name: string;
  no?: string;
  classId: string;
  mathE1: number;
  mathE2: number;
  rankE1: number;
  rankE2: number;
  histObjective: number | null;
}

function defaultStudents(): StudentSeed[] {
  return [
    { id: S1_ID, name: '机密张三', no: '1101234567', classId: C1_ID, mathE1: 70, mathE2: 88, rankE1: 8, rankE2: 3, histObjective: 1.5 },
    { id: S2_ID, name: '小芳B', classId: C1_ID, mathE1: 60, mathE2: 41, rankE1: 5, rankE2: 1, histObjective: 2.0 },
    { id: '10000000-0000-4000-8000-000000000003', name: '王五', classId: C1_ID, mathE1: 95, mathE2: 110, rankE1: 7, rankE2: 4, histObjective: 2.5 },
    { id: '10000000-0000-4000-8000-000000000004', name: '赵六', classId: C1_ID, mathE1: 100, mathE2: 105, rankE1: 4, rankE2: 2, histObjective: 2.9 },
    { id: '10000000-0000-4000-8000-000000000005', name: '孙七', classId: C1_ID, mathE1: 90, mathE2: 120, rankE1: 6, rankE2: 5, histObjective: 3.0 },
    { id: '10000000-0000-4000-8000-000000000006', name: '周八', classId: C1_ID, mathE1: 110, mathE2: 98, rankE1: 1, rankE2: 8, histObjective: 4.0 },
    { id: '10000000-0000-4000-8000-000000000007', name: '吴九', classId: C1_ID, mathE1: 108, mathE2: 100, rankE1: 2, rankE2: 7, histObjective: 5.0 },
    { id: '10000000-0000-4000-8000-000000000008', name: '郑十', classId: C1_ID, mathE1: 105, mathE2: 99, rankE1: 3, rankE2: 6, histObjective: null }
  ];
}

class FakeBridge implements AiServiceBridge {
  revision = 10;
  workspaceId = WS;
  students = defaultStudents();
  exams = [
    { id: E1_ID, name: '第一次月考', examDate: '2025-03-01', examType: 'MONTHLY' },
    { id: E2_ID, name: '第二次月考', examDate: '2025-05-01', examType: 'MONTHLY' }
  ];
  classes = [{ id: C1_ID, name: '高三1班' }];

  sessions = new Map<string, Record<string, unknown>>();
  messages: Array<Record<string, unknown>> = [];
  evidence = new Map<string, Record<string, unknown>>();
  drafts = new Map<string, Record<string, unknown>>();
  toolQueryCalls: Array<{ tool: string; args: Record<string, unknown>; injected: any }> = [];
  appendMessageCalls: Array<Record<string, unknown>> = [];

  profilePointsUOverride = new Map<string, number>();
  smallGroupValidCount: number | null = null;
  bumpRevisionAfterFirstTool = false;
  private businessToolCount = 0;

  async getDataRevision() {
    return this.revision;
  }

  async toolQuery(canonicalToolName: string, resolvedArgs: Record<string, unknown>, injected: any) {
    this.toolQueryCalls.push({ tool: canonicalToolName, args: JSON.parse(JSON.stringify(resolvedArgs)), injected });
    if (injected.workspaceId !== this.workspaceId) throw new AppError('NOT_AUTHORIZED', 'workspace mismatch');
    if (injected.dataRevision !== this.revision) {
      throw new AppError('STALE_REVISION', `revision changed from ${injected.dataRevision} to ${this.revision}`);
    }
    if (!injected.allowCrossClass && injected.allowedClassIds?.length && resolvedArgs.classId && !injected.allowedClassIds.includes(resolvedArgs.classId)) {
      throw new AppError('NOT_AUTHORIZED', 'class out of allowed range');
    }

    const tool = canonicalToolName;
    const srcIds = ['src-secret-xyz'];
    const makeRes = (rows: Record<string, unknown>[], extra: Partial<any> = {}) => ({
      rows,
      ...(extra.summary ? { summary: extra.summary } : {}),
      warnings: extra.warnings || [],
      totalCount: extra.totalCount !== undefined ? extra.totalCount : rows.length,
      sourceRefIds: extra.sourceRefIds || srcIds,
      egressClass: extra.egressClass || 'AGGREGATE',
      state: extra.state || (rows.length ? 'OK' : 'NO_DATA'),
      dataRevision: this.revision,
      metricVersion: '1.0.0',
      truncated: Boolean(extra.totalCount !== undefined && rows.length < extra.totalCount)
    });

    let result: any;
    switch (tool) {
      case 'get_exam_catalog': {
        const rows = [...this.exams]
          .sort((a, b) => b.examDate.localeCompare(a.examDate))
          .map((e) => ({ examId: e.id, name: e.name, examDate: e.examDate, examType: e.examType, status: 'ACTIVE', participantCount: 8, subjectCount: 2 }));
        result = makeRes(rows, { egressClass: 'AGGREGATE' });
        break;
      }
      case 'get_student_profile': {
        const stu = this.students.find((s) => s.id === resolvedArgs.studentId);
        if (!stu) throw new AppError('NOT_FOUND', '学生不存在');
        const examIds = resolvedArgs.examId ? [String(resolvedArgs.examId)] : [E1_ID, E2_ID];
        const rows: Record<string, unknown>[] = [];
        for (const exId of examIds) {
          const ex = this.exams.find((e) => e.id === exId);
          if (!ex) continue;
          const isCur = exId === E2_ID;
          let pointsU = (isCur ? stu.mathE2 : stu.mathE1) * 10000;
          if (isCur && this.profilePointsUOverride.has(stu.id)) pointsU = this.profilePointsUOverride.get(stu.id)!;
          const rankVal = isCur ? stu.rankE2 : stu.rankE1;
          rows.push({
            studentId: stu.id,
            examId: ex.id,
            examDate: ex.examDate,
            examName: ex.name,
            metricCode: 'subject:math:raw',
            metricLabel: '数学',
            kind: 'SUBJECT',
            subjectCode: 'math',
            scoreBasis: 'RAW',
            maxU: 1500000,
            pointsU,
            valueStatus: 'VALID',
            scoreRate: Number(((pointsU / 1500000) * 100).toFixed(2)),
            ranks: [{ scopeType: 'SCHOOL', rankValue: rankVal, status: 'VALID', validCount: 8 }],
            historicalClassId: stu.classId,
            sourceRefIds: srcIds
          });
          rows.push({
            studentId: stu.id,
            examId: ex.id,
            examDate: ex.examDate,
            examName: ex.name,
            metricCode: 'subject:history:raw',
            metricLabel: '历史',
            kind: 'SUBJECT',
            subjectCode: 'history',
            scoreBasis: 'RAW',
            maxU: 1000000,
            pointsU: 650000,
            valueStatus: 'VALID',
            scoreRate: 65,
            ranks: [{ scopeType: 'SCHOOL', rankValue: rankVal, status: 'VALID', validCount: 8 }],
            historicalClassId: stu.classId,
            sourceRefIds: srcIds
          });
        }
        result = makeRes(rows, { egressClass: 'INDIVIDUAL_DETAIL' });
        break;
      }
      case 'get_student_trend': {
        const stu = this.students.find((s) => s.id === resolvedArgs.studentId)!;
        const rows = [
          { examId: E1_ID, examName: '第一次月考', examDate: '2025-03-01', pointsU: stu.mathE1 * 10000, scoreRate: 50, rank: stu.rankE1, rankScope: resolvedArgs.rankScope || 'SCHOOL', valueStatus: 'VALID', metricKey: resolvedArgs.metricKey },
          { examId: E2_ID, examName: '第二次月考', examDate: '2025-05-01', pointsU: stu.mathE2 * 10000, scoreRate: 55, rank: stu.rankE2, rankScope: resolvedArgs.rankScope || 'SCHOOL', valueStatus: 'VALID', metricKey: resolvedArgs.metricKey }
        ];
        result = makeRes(rows, { egressClass: 'INDIVIDUAL_DETAIL' });
        break;
      }
      case 'compare_exams': {
        const baselineId = String(resolvedArgs.baselineId);
        const currentId = String(resolvedArgs.currentId);
        const mk = String(resolvedArgs.metricKey || 'RANK');
        const isPoints = mk === 'POINTS' || mk.endsWith(':POINTS');
        const classFilter = (resolvedArgs.classId as string) || (resolvedArgs.scopeId as string) || undefined;
        const pool = this.students
          .filter((s) => !classFilter || s.classId === classFilter)
          .map((s) => {
            const baseValue = isPoints ? s.mathE1 : s.rankE1;
            const currentValue = isPoints ? s.mathE2 : s.rankE2;
            const delta = isPoints ? currentValue - baseValue : baseValue - currentValue;
            return { student: s, baseValue, currentValue, delta };
          });
        const dir = resolvedArgs.sortDirection === 'DECLINE' ? -1 : 1;
        pool.sort((a, b) => (dir === 1 ? b.delta - a.delta : a.delta - b.delta) || a.student.id.localeCompare(b.student.id));
        const limit = Math.min(100, Math.max(1, Number(resolvedArgs.limit) || 5));
        const selected = pool.slice(0, limit);
        const rows = selected.map(({ student: s, baseValue, currentValue, delta }) => ({
          studentId: s.id,
          studentName: s.name,
          delta,
          unit: isPoints ? 'point' : 'rank',
          direction: delta > 0 ? 'IMPROVE' : delta < 0 ? 'DECLINE' : 'FLAT',
          baseValue,
          currentValue,
          baselineExamId: baselineId,
          currentExamId: currentId,
          comparability: 'COMPARABLE',
          rankScope: resolvedArgs.rankingScope || 'SCHOOL'
        }));
        result = makeRes(rows, {
          egressClass: 'INDIVIDUAL_DETAIL',
          totalCount: pool.length,
          summary: {
            totalComparableCount: pool.length,
            candidatePoolCount: pool.length,
            boundaryTie: false,
            limit,
            metricKey: mk,
            populationMode: resolvedArgs.populationMode,
            sortDirection: resolvedArgs.sortDirection,
            baselineExamId: baselineId,
            currentExamId: currentId
          }
        });
        break;
      }
      case 'get_class_statistics': {
        const vc = this.smallGroupValidCount ?? 6;
        const rows = [
          { metricCode: 'subject:math:raw', metricName: '数学均分指标', meanPoints: 100.5, meanScoreRate: 67.0, validCount: vc, maxPoints: 120, minPoints: 41 }
        ];
        result = makeRes(rows, {
          egressClass: 'AGGREGATE',
          summary: { validParticipantCount: vc, classId: resolvedArgs.classId, examId: resolvedArgs.examId, populationMode: resolvedArgs.populationMode }
        });
        break;
      }
      case 'get_question_analysis': {
        if (typeof resolvedArgs.threshold === 'number') {
          const th = resolvedArgs.threshold;
          const all = this.students.map((s) => s.histObjective);
          const valid = all.filter((v): v is number => typeof v === 'number');
          const below = valid.filter((v) => v < th);
          const rows = this.students
            .filter((s) => typeof s.histObjective === 'number')
            .slice(0, Math.min(100, Number(resolvedArgs.limit) || 50))
            .map((s) => ({
              studentId: s.id,
              sumPointsU: Math.round(s.histObjective! * 10000),
              sumMaxU: 300000,
              scoreU: s.histObjective,
              maxScore: 30,
              belowThreshold: s.histObjective! < th,
              validQuestionCount: 10
            }));
          result = makeRes(rows, {
            egressClass: 'INDIVIDUAL_DETAIL',
            summary: {
              belowCount: below.length,
              validStudentCount: valid.length,
              atOrAboveCount: valid.length - below.length,
              excludedNoDataCount: all.length - valid.length,
              thresholdPoints: th,
              thresholdU: th * 10000,
              totalStudentRows: all.length
            }
          });
        } else {
          result = makeRes([{ questionId: 'q-1', externalCode: '1', meanPoints: 2, scoreRate: 66.7, validCount: 7 }], { egressClass: 'AGGREGATE' });
        }
        break;
      }
      case 'get_data_quality': {
        result = makeRes(
          [
            {
              examId: resolvedArgs.examId,
              subjectCode: resolvedArgs.subjectCode || null,
              participantCount: 8,
              effectiveScoreCount: 7,
              absentCount: 2,
              notSelectedCount: 0,
              zeroScoreCount: 1,
              conflictCount: 0
            }
          ],
          { egressClass: 'AGGREGATE', summary: { unitNote: 'points_u' } }
        );
        break;
      }
      case 'get_knowledge_trend': {
        result = makeRes([], {
          egressClass: 'AGGREGATE',
          state: 'NO_DATA',
          warnings: ['暂无已确认知识点标签，无法给出掌握诊断']
        });
        break;
      }
      case 'resolve_entities': {
        const q = String(resolvedArgs.queryAlias || '');
        const found = this.students.filter((s) => s.name.includes(q));
        result = makeRes(
          found.map((s) => ({ entityKind: 'student', entityId: s.id, label: s.name, status: 'ACTIVE' })),
          { egressClass: 'LOCAL_ONLY' }
        );
        break;
      }
      case 'get_followup_summary': {
        result = makeRes([{ studentId: resolvedArgs.studentId || S1_ID, state: 'OPEN', metricRef: 'subject:math:raw', examId: E2_ID, updatedAt: '2025-05-02' }], {
          egressClass: 'INDIVIDUAL_DETAIL'
        });
        break;
      }
      default:
        result = makeRes([], { egressClass: 'AGGREGATE', state: 'NO_DATA' });
    }

    this.businessToolCount += 1;
    if (this.bumpRevisionAfterFirstTool && this.businessToolCount === 1) {
      this.revision += 1;
    }
    return result;
  }

  async entityDirectory(query: any) {
    const kinds = new Set<string>(query.kinds || []);
    const text = String(query.text || '');
    const limit = query.limit || 50;
    const out: Array<{ kind: string; id: string; label: string; extra?: Record<string, unknown> }> = [];
    const matches = (label: string) => {
      if (!text) return true;
      return text.includes(label) || (text.length <= 30 && label.includes(text));
    };
    if (kinds.has('student')) {
      for (const s of this.students) {
        if (!matches(s.name)) continue;
        out.push({
          kind: 'student',
          id: s.id,
          label: s.name,
          extra: {
            classId: s.classId,
            classNames: [this.classes.find((c) => c.id === s.classId)?.name || ''],
            verified_no: s.no,
            hint: s.no ? `编号尾号：${s.no.slice(-3)}` : '同年级',
            localDistinguishLabel: `${s.name}（${s.no ? `考号尾号 ${s.no.slice(-3)}` : '候选 ' + s.id.slice(-4)}）`
          }
        });
      }
    }
    if (kinds.has('exam')) {
      for (const e of this.exams) {
        if (!matches(e.name)) continue;
        out.push({ kind: 'exam', id: e.id, label: e.name, extra: { examDate: e.examDate, localDistinguishLabel: `${e.name}（${e.examDate}）` } });
      }
    }
    if (kinds.has('class')) {
      for (const c of this.classes) {
        if (!matches(c.name)) continue;
        out.push({ kind: 'class', id: c.id, label: c.name, extra: {} });
      }
    }
    return out.slice(0, limit);
  }

  async persistEvidence(record: any) {
    this.evidence.set(record.id, { ...record });
  }
  async getEvidenceRecord(id: string) {
    return this.evidence.get(id) ? { ...this.evidence.get(id)! } : null;
  }
  async listEvidenceByRun(runId: string) {
    return [...this.evidence.values()].filter((e) => e.runId === runId).map((e) => ({ ...e }));
  }
  async upsertSession(record: any) {
    const prev = this.sessions.get(record.id);
    this.sessions.set(record.id, {
      ...record,
      createdAt: prev?.createdAt || record.updatedAt,
      context: JSON.parse(record.contextJson || '{}')
    });
  }
  async getSession(id: string) {
    return this.sessions.get(id) || null;
  }
  async appendMessage(record: any) {
    this.appendMessageCalls.push({ ...record });
    if (!this.messages.some((m) => m.id === record.id)) {
      this.messages.push({ ...record });
    }
  }
  async listMessages(sessionId: string, page = 1, pageSize = 50) {
    const all = this.messages.filter((m) => m.sessionId === sessionId);
    return { items: all.slice((page - 1) * pageSize, page * pageSize).map((m) => ({ ...m })), total: all.length };
  }
  async listSessions(options?: { search?: string; limit?: number }) {
    let list = [...this.sessions.values()];
    if (options?.search) list = list.filter((s) => String(s.title).includes(options.search!));
    return list.slice(0, options?.limit || 100).map((s) => ({ ...s }));
  }
  async renameSession(sessionId: string, title: string) {
    const s = this.sessions.get(sessionId);
    if (s) s.title = title;
  }
  async deleteSessionData(sessionIds: string[]) {
    const set = new Set(sessionIds);
    let deletedSessions = 0;
    let deletedMessages = 0;
    let deletedEvidence = 0;
    for (const id of [...this.sessions.keys()]) {
      if (set.has(id)) {
        this.sessions.delete(id);
        deletedSessions++;
      }
    }
    const beforeM = this.messages.length;
    this.messages = this.messages.filter((m) => !set.has(String(m.sessionId)));
    deletedMessages = beforeM - this.messages.length;
    for (const [id, ev] of [...this.evidence.entries()]) {
      if (set.has(String(ev.sessionId))) {
        this.evidence.delete(id);
        deletedEvidence++;
      }
    }
    return { deletedSessions, deletedMessages, deletedEvidence };
  }
  async saveDraft(record: any) {
    this.drafts.set(record.id, { ...record });
  }
  async updateDraft(id: string, patch: any) {
    const d = this.drafts.get(id);
    if (!d) throw new AppError('NOT_FOUND', 'draft not found');
    this.drafts.set(id, { ...d, ...patch });
  }
  async listDrafts(options?: { sessionId?: string; state?: string }) {
    return [...this.drafts.values()]
      .filter((d) => (!options?.sessionId || d.sessionId === options.sessionId) && (!options?.state || d.state === options.state))
      .map((d) => ({ ...d }));
  }
}

function makeContext(overrides: Partial<PageContext> = {}): PageContext {
  return {
    pageId: 'compare',
    workspaceId: WS,
    classId: C1_ID,
    examId: E2_ID,
    baselineExamId: E1_ID,
    filters: {},
    dataRevision: 10,
    capturedAt: new Date().toISOString(),
    ...overrides
  };
}

function makeRequest(overrides: Partial<AIRequest> = {}): AIRequest {
  return {
    sessionId: 'sess-1',
    clientRequestId: 'req-' + Math.random().toString(36).slice(2, 10),
    userText: '请分析最近学情',
    contextSnapshot: makeContext(),
    scopeSelection: 'PAGE',
    dataRevision: 10,
    providerProfileId: 'local-deterministic',
    ...overrides
  };
}

function jsonResponse(obj: unknown, status = 200): Response {
  return new Response(JSON.stringify(obj), { status, headers: { 'content-type': 'application/json' } });
}

let toolCallSeq = 1;
function toolCallRes(calls: Array<{ name: string; args: unknown; id?: string }>): Response {
  toolCallSeq += 1;
  return jsonResponse({
    choices: [
      {
        message: {
          role: 'assistant',
          content: null,
          tool_calls: calls.map((c, i) => ({
            id: c.id || `call_${toolCallSeq}_${i}`,
            type: 'function',
            function: { name: c.name, arguments: typeof c.args === 'string' ? c.args : JSON.stringify(c.args) }
          }))
        },
        finish_reason: 'tool_calls'
      }
    ]
  });
}

function textRes(text: string): Response {
  return jsonResponse({ choices: [{ message: { role: 'assistant', content: text }, finish_reason: 'stop' }] });
}

function createFetchSpy(handler: (url: string, init: any, callIndex: number) => Promise<Response> | Response) {
  const calls: Array<{ url: string; init: any; body: string; headers: Record<string, string> }> = [];
  const spy = vi.fn(async (input: any, init?: any) => {
    const url = typeof input === 'string' ? input : input.url;
    const headers: Record<string, string> = {};
    if (init?.headers) {
      for (const [k, v] of Object.entries(init.headers as Record<string, string>)) headers[k.toLowerCase()] = String(v);
    }
    const rec = { url, init, body: String(init?.body || ''), headers };
    calls.push(rec);
    return handler(url, init, calls.length - 1);
  });
  return { spy, calls };
}

function setup(opts: { fetchImpl?: any; bridge?: FakeBridge; now?: () => number } = {}) {
  const root = makeTempDir();
  const configDir = path.join(root, 'config');
  const secureDir = path.join(root, 'secure');
  const bridge = opts.bridge || new FakeBridge();
  const events: AIRunEvent[] = [];
  const listeners: Array<(e: AIRunEvent) => void> = [];
  const ai = new AIManager({
    configDir,
    secureDir,
    protector: fakeProtector(),
    bridge,
    getWorkspaceId: () => WS,
    onEvent: (e) => {
      events.push(e);
      if (e.type === 'CONSENT_REQUIRED') {
        const list = emittedConsentTokensByRun.get(e.runId) || [];
        list.push(e.consentToken);
        emittedConsentTokensByRun.set(e.runId, list);
      }
      for (const l of [...listeners]) l(e);
    },
    ...(opts.fetchImpl ? { fetchImpl: opts.fetchImpl } : {}),
    ...(opts.now ? { now: opts.now } : {})
  });
  const waitForEvent = (pred: (e: AIRunEvent) => boolean, timeoutMs = 5000): Promise<AIRunEvent> =>
    new Promise((resolve, reject) => {
      const found = events.find(pred);
      if (found) return resolve(found);
      const timer = setTimeout(() => reject(new Error('waitForEvent timed out')), timeoutMs);
      listeners.push((e) => {
        if (pred(e)) {
          clearTimeout(timer);
          resolve(e);
        }
      });
    });
  return { ai, bridge, events, waitForEvent, configDir, secureDir };
}

async function saveModel(ai: AIManager, overrides: Record<string, unknown> = {}) {
  return ai.saveProfile({
    profile: {
      name: '测试外部模型',
      model: 'gpt-test',
      baseUrl: 'https://api.example.com/v1',
      serviceMode: 'EXTERNAL',
      enabled: true,
      allowTools: true,
      useStreaming: false,
      timeoutMs: 2000,
      maxOutputTokens: 1024,
      ...overrides
    },
    apiKey: 'sk-model-' + 'secret-key-1234567890'
  });
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const VALID_EVENT_TYPES = new Set([
  'STATE',
  'CLARIFICATION',
  'CONSENT_REQUIRED',
  'TOOL_PROGRESS',
  'EVIDENCE',
  'ANSWER_BLOCK',
  'WARNING',
  'ERROR',
  'DONE'
]);

describe('Consent gating, G-21/G-22 egress and G-22 data minimization', () => {
  it('default no-egress: CONSENT_REQUIRED emitted with 0 fetch; REJECT finishes FAILED/PARTIAL with 0 fetch and single-use token', async () => {
    const fetchSpy = vi.fn(async () => textRes('should never happen'));
    const { ai, bridge, events, waitForEvent } = setup({ fetchImpl: fetchSpy });
    await ai.initialize();
    const profile = await saveModel(ai);

    const { runId } = await ai.send(
      makeRequest({ userText: '他的数学怎么样', contextSnapshot: makeContext({ studentId: S1_ID }), providerProfileId: profile.id })
    );
    const ce = (await waitForEvent((e) => e.type === 'CONSENT_REQUIRED' && e.runId === runId)) as Extract<
      AIRunEvent,
      { type: 'CONSENT_REQUIRED' }
    >;
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(bridge.toolQueryCalls).toHaveLength(0);
    expect(ce.targetHost).toBe('api.example.com');
    expect(ce.categories).toContain('QUESTION_TEXT');
    expect(ce.categories).toContain('INDIVIDUAL_DETAIL');
    expect(ce.scopeSummary).toContain('api.example.com');
    expect(ai.getRunState(runId).state).toBe('NEEDS_CONSENT');

    await ai.authorize({ consentToken: ce.consentToken, decision: 'REJECT' });
    const result = await ai.waitForRun(runId);
    expect(['FAILED', 'PARTIAL']).toContain(result.status);
    expect(result.limitationCodes).toContain('EXTERNAL_DATA_BLOCKED');
    expect(fetchSpy).toHaveBeenCalledTimes(0);

    // Replay same consentToken rejected
    await expect(ai.authorize({ consentToken: ce.consentToken, decision: 'APPROVE' })).rejects.toMatchObject({
      code: 'INVALID_ARGUMENT'
    });
    const runEvents = events.filter((e) => e.runId === runId);
    expect(runEvents.filter((e) => e.type === 'DONE')).toHaveLength(1);
    expect(runEvents[runEvents.length - 1].type).toBe('DONE');
  });

  it('APPROVE -> native two-hop tool_calls with round-tripped anonymous refs -> COMPLETE, seq 1..N, 0 PII in fetch bodies', async () => {
    const fs = createFetchSpy((_url, init) => {
      const body = JSON.parse(init.body);
      const messages = body.messages as Array<any>;
      if (!body.tools || body.tools.length < 13) throw new Error('expected tools spec on request');
      // Check tool results already present
      const toolMsgs = messages.filter((m) => m.role === 'tool');
      if (toolMsgs.length === 0) {
        return toolCallRes([{ id: 'call_catalog', name: 'get_exam_catalog', args: {} }]);
      }
      const hasCatalog = toolMsgs.some((m) => JSON.parse(m.content).tool === 'get_exam_catalog');
      const hasCompare = toolMsgs.some((m) => JSON.parse(m.content).tool === 'compare_exams');
      if (hasCatalog && !hasCompare) {
        const catMsg = toolMsgs.find((m) => JSON.parse(m.content).tool === 'get_exam_catalog')!;
        const catData = JSON.parse(catMsg.content);
        const examRefs = catData.rows.map((r: any) => r.examRef);
        expect(examRefs.every((r: string) => typeof r === 'string' && r.startsWith('exam_'))).toBe(true);
        const contextMatch = String(messages[1].content).match(/"currentClassRef":"(cls_\d+)"/);
        const scopeRef = contextMatch ? contextMatch[1] : examRefs[0];
        return toolCallRes([
          {
            id: 'call_compare',
            name: 'compare_exams',
            args: {
              baselineRef: examRefs[1],
              currentRef: examRefs[0],
              scopeRef,
              metricKey: 'RANK',
              populationMode: 'COMMON_STUDENTS',
              rankingScope: 'SCHOOL',
              sortDirection: 'IMPROVEMENT',
              limit: 5
            }
          }
        ]);
      }
      if (hasCompare) {
        const cmpMsg = toolMsgs.find((m) => JSON.parse(m.content).tool === 'compare_exams')!;
        const cmp = JSON.parse(cmpMsg.content);
        expect(cmp.factRefs.length).toBeGreaterThan(0);
        expect(cmp.evidenceId).toMatch(/^ev_\d+$/);
        return textRes(
          JSON.stringify({
            claims: [
              { kind: 'FACT', factRef: cmp.factRefs[0] },
              { kind: 'FACT', factRef: cmp.factRefs[1] },
              { kind: 'INTERPRETATION', evidenceIds: [cmp.evidenceId], text: '建议结合试卷难度与题型得分结构进一步核查失分原因。' }
            ]
          })
        );
      }
      return textRes('{"claims":[]}');
    });

    const { ai, bridge, events } = setup({ fetchImpl: fs.spy });
    await ai.initialize();
    const profile = await saveModel(ai);

    const req = makeRequest({
      userText: '最近进步前五名有哪些同学',
      contextSnapshot: makeContext({ studentId: undefined, classId: C1_ID }),
      providerProfileId: profile.id
    });
    const { runId } = await ai.send(req);
    const ce = (await new Promise<Extract<AIRunEvent, { type: 'CONSENT_REQUIRED' }>>((resolve) => {
      const t = setInterval(() => {
        const ev = events.find((e) => e.type === 'CONSENT_REQUIRED' && e.runId === runId);
        if (ev) {
          clearInterval(t);
          resolve(ev as any);
        }
      }, 5);
    })) as any;
    expect(fs.spy).toHaveBeenCalledTimes(0);
    await ai.authorize({ consentToken: ce.consentToken, decision: 'APPROVE', rememberForSession: false });

    const result = await ai.waitForRun(runId, 10000);
    expect(result.status).toBe('COMPLETE');
    expect(result.source).toBe('MODEL');

    const ft = result.answerBlocks.find((b) => b.type === 'fact-table' && b.verification === 'VERIFIED');
    expect(ft).toBeTruthy();
    expect(ft?.type).toBe('fact-table');
    if (ft && ft.type === 'fact-table') {
      const deltas = (ft.rows || []).map((r) => r['变化量']);
      expect(deltas).toEqual([5, 4, 3, 2, 1]);
      expect(ft.rows!.length).toBe(5);
    }

    // Event invariants: 9 legal types, seq strictly 1..N, exactly 1 DONE at end, matching run/session.
    const runEvents = events.filter((e) => e.runId === runId);
    expect(runEvents.map((e) => e.seq)).toEqual(Array.from({ length: runEvents.length }, (_, i) => i + 1));
    for (const e of runEvents) {
      expect(e.sessionId).toBe(req.sessionId);
      expect(VALID_EVENT_TYPES.has(e.type)).toBe(true);
      expect(typeof e.at).toBe('string');
    }
    expect(runEvents.filter((e) => e.type === 'DONE')).toHaveLength(1);
    expect(runEvents[runEvents.length - 1].type).toBe('DONE');
    for (const t of ['TOOL_PROGRESS', 'EVIDENCE', 'ANSWER_BLOCK', 'STATE']) {
      expect(runEvents.some((e) => e.type === t)).toBe(true);
    }
    const stateOrder = runEvents.filter((e) => e.type === 'STATE').map((e: any) => e.state);
    expect(stateOrder.indexOf('VALIDATING_SCOPE')).toBeLessThan(stateOrder.indexOf('PLANNING'));
    expect(stateOrder.indexOf('QUERYING')).toBeLessThan(stateOrder.indexOf('INTERPRETING'));
    expect(stateOrder.indexOf('VALIDATING_ANSWER')).toBeLessThan(stateOrder[stateOrder.length - 1] ? stateOrder.length - 1 : 0);

    // Messages persisted exactly once each (USER + ASSISTANT)
    const msgs = await bridge.listMessages(req.sessionId);
    expect(msgs.total).toBe(2);
    expect(msgs.items.filter((m) => m.role === 'USER')).toHaveLength(1);
    expect(msgs.items.filter((m) => m.role === 'ASSISTANT')).toHaveLength(1);
    expect(msgs.items[1].dataRevision).toBe(10);

    // Outbound fetch assertions: URL host, redirect:'error', no PII / UUID / sourceRef / key in bodies, anonymous refs present.
    expect(fs.calls).toHaveLength(3);
    const allBodies = fs.calls.map((c) => c.body).join('\n');
    for (const c of fs.calls) {
      expect(new URL(c.url).origin).toBe('https://api.example.com');
      expect(c.init.redirect).toBe('error');
      expect(c.headers.authorization).toBe('Bearer sk-model-' + 'secret-key-1234567890');
    }
    for (const forbidden of ['机密张三', '1101234567', '小芳B', S1_ID, E1_ID, E2_ID, C1_ID, 'src-secret-xyz', 'sk-model-' + 'secret-key-1234567890']) {
      expect(allBodies).not.toContain(forbidden);
    }
    expect(allBodies).toContain('stu_');
    expect(allBodies).toContain('exam_');
  });

  it('G-22: aggregate-only authorization never sends individual score 88.125 to model, keeps local facts and PARTIAL', async () => {
    const bridge = new FakeBridge();
    bridge.profilePointsUOverride.set(S1_ID, 881250); // 88.125 points

    const fs = createFetchSpy((_url, init) => {
      const body = JSON.parse(init.body);
      const toolMsgs = (body.messages as any[]).filter((m) => m.role === 'tool');
      const contextText = String(body.messages[1].content);
      const clsRef = contextText.match(/"currentClassRef":"(cls_\d+)"/)?.[1] || 'cls_1';
      const examRef = contextText.match(/"currentExamRef":"(exam_\d+)"/)?.[1] || 'exam_1';
      const stuRef = contextText.match(/"currentStudentRef":"(stu_\d+)"/)?.[1] || 'stu_1';

      if (toolMsgs.length === 0) {
        return toolCallRes([{ id: 'c1', name: 'get_class_statistics', args: { classRef: clsRef, examRef, metricKeys: ['SCORE_RATE'] } }]);
      }
      if (toolMsgs.length === 1) {
        return toolCallRes([{ id: 'c2', name: 'get_student_profile', args: { studentRef: stuRef } }]);
      }
      // Final model response uses only aggregate evidence refs
      const classTool = toolMsgs.map((m) => JSON.parse(m.content)).find((p) => p.tool === 'get_class_statistics');
      expect(classTool).toBeTruthy();
      return textRes(JSON.stringify({ claims: [{ kind: 'INTERPRETATION', evidenceIds: [classTool.evidenceId], text: '班级均分表现平稳，建议继续关注个体差异。' }] }));
    });

    const { ai, waitForEvent } = setup({ bridge, fetchImpl: fs.spy });
    await ai.initialize();
    const profile = await saveModel(ai);

    const { runId } = await ai.send(
      makeRequest({
        userText: '先看全班数学统计，再看他的个人数学成绩',
        contextSnapshot: makeContext({ studentId: S1_ID, classId: C1_ID }),
        providerProfileId: profile.id
      })
    );
    const ce = (await waitForEvent((e) => e.type === 'CONSENT_REQUIRED' && e.runId === runId)) as Extract<
      AIRunEvent,
      { type: 'CONSENT_REQUIRED' }
    >;

    // Narrow categories to ONLY AGGREGATE via authorize intersection (also tests intersection!).
    await ai.authorize({ consentToken: ce.consentToken, decision: 'APPROVE', categories: ['AGGREGATE', 'QUESTION_TEXT'] });
    const result = await ai.waitForRun(runId, 10000);

    expect(result.status).toBe('PARTIAL');
    expect(result.limitationCodes).toContain('EGRESS_SCOPE_RESTRICTED');

    const allBodies = fs.calls.map((c) => c.body).join('\n');
    expect(allBodies).not.toContain('88.125');
    expect(allBodies).not.toContain('881250');
    // Aggregate stats WERE sent to model
    expect(allBodies).toContain('100.5');

    // Local teacher still gets verified individual facts (88.125 locally) and evidence card
    expect(result.evidenceCards.length).toBeGreaterThanOrEqual(2);
    const localFtText = JSON.stringify(result.answerBlocks);
    expect(localFtText).toContain('88.125');
    expect(localFtText).toContain('未发送给外部模型');

    // Direct checkToolEgressPermission assertion
    const direct = checkToolEgressPermission(
      'INDIVIDUAL_DETAIL',
      [{ studentId: S1_ID, pointsU: 881250 }],
      undefined,
      {
        id: 'c',
        profileId: profile.id,
        targetOrigin: 'https://api.example.com',
        scopeKey: { workspaceId: WS, studentIds: [S1_ID], classIds: [], examIds: [], resolvedStudentIds: [S1_ID] },
        categories: ['AGGREGATE'],
        createdAt: Date.now(),
        expiresAt: Date.now() + 60000,
        perRunId: runId
      }
    );
    expect(direct.ok).toBe(false);
  });

  it('Cross-student detail outside consent scope is blocked; resolve_entities returns only anonymous refs', async () => {
    const bridge = new FakeBridge();
    bridge.profilePointsUOverride.set(S2_ID, 412345); // 41.2345 unique sentinel for S2

    const fs = createFetchSpy((_url, init) => {
      const body = JSON.parse(init.body);
      const toolMsgs = (body.messages as any[]).filter((m) => m.role === 'tool');
      if (toolMsgs.length === 0) {
        return toolCallRes([{ id: 'r1', name: 'resolve_entities', args: { entityKind: 'student', queryAlias: '小芳B' } }]);
      }
      if (toolMsgs.length === 1) {
        const p = JSON.parse(toolMsgs[0].content);
        const ref = p.resolvedRefs?.[0]?.ref;
        expect(typeof ref).toBe('string');
        expect(JSON.stringify(p)).not.toContain('小芳B');
        expect(JSON.stringify(p)).not.toContain(S2_ID);
        return toolCallRes([{ id: 'r2', name: 'get_student_profile', args: { studentRef: ref } }]);
      }
      return textRes('{"claims":[{"kind":"INTERPRETATION","evidenceIds":["ev_1"],"text":"暂无法解读未授权对象。"}]}');
    });

    const { ai } = setup({ bridge, fetchImpl: fs.spy });
    await ai.initialize();
    const profile = await saveModel(ai);
    const { runId } = await ai.send(
      makeRequest({
        // Pronoun keeps target/consent scope on page student S1 (explicitly typing 小芳B in userText
        // would legitimately switch targetStudentId & consent scope to S2 per FR-AI-11).
        userText: '他的成绩怎样',
        contextSnapshot: makeContext({ studentId: S1_ID }),
        providerProfileId: profile.id
      })
    );
    const { consentToken: token } = await pollConsentToken(runId);
    await ai.authorize({ consentToken: token, decision: 'APPROVE', categories: ['QUESTION_TEXT', 'AGGREGATE', 'INDIVIDUAL_DETAIL'] });
    const result = await ai.waitForRun(runId, 10000);

    expect(result.status).toBe('PARTIAL');
    const allBodies = fs.calls.map((c) => c.body).join('\n');
    expect(allBodies).not.toContain('41.2345');
    expect(allBodies).not.toContain('412345');
    expect(allBodies).not.toContain('小芳B');
    expect(allBodies).not.toContain(S2_ID);
    expect(result.limitationCodes).toContain('EGRESS_SCOPE_RESTRICTED');
  });

  it('regression: outbound model history redacts PII echoed in assistant tool_call args and rejected content', async () => {
    let round = 0;
    const fs = createFetchSpy((_url, init) => {
      round++;
      const body = JSON.parse(init.body);
      const serialized = JSON.stringify(body);
      expect(serialized).not.toContain('小芳B');
      expect(serialized).not.toContain(S2_ID);
      expect(serialized).not.toContain('机密张三');

      if (round === 1) {
        // Model echoes a student name it was not given in round 1 prompt inside tool args & content.
        return toolCallRes([{ id: 'r1', name: 'resolve_entities', args: { entityKind: 'student', queryAlias: '小芳B' } }]);
      }
      if (round === 2) {
        const asst = (body.messages as any[]).find((m) => m.role === 'assistant' && Array.isArray(m.tool_calls));
        expect(asst).toBeTruthy();
        for (const tc of asst.tool_calls) {
          expect(() => JSON.parse(tc.function.arguments)).not.toThrow();
        }
        return textRes('小芳B（10000000-0000-4000-8000-000000000002）排名提升 888 名，机密张三紧随其后');
      }
      return textRes('{"claims":[{"kind":"INTERPRETATION","evidenceIds":["ev_1"],"text":"请本地查看已核实证据卡。"}]}');
    });

    const { ai } = setup({ fetchImpl: fs.spy });
    await ai.initialize();
    const profile = await saveModel(ai);
    const { runId } = await ai.send(
      makeRequest({
        userText: '他的成绩怎样',
        contextSnapshot: makeContext({ studentId: S1_ID }),
        providerProfileId: profile.id
      })
    );
    const { consentToken: token } = await pollConsentToken(runId);
    await ai.authorize({ consentToken: token, decision: 'APPROVE' });
    const result = await ai.waitForRun(runId, 10000);

    expect(fs.spy.mock.calls.length).toBeGreaterThanOrEqual(3);
    expect(['COMPLETE', 'PARTIAL']).toContain(result.status);
    expect(JSON.stringify(result.answerBlocks)).not.toContain('888');
  });

  it('egressConsentId reuse rules: perRunId mismatch, wrong host/profile re-asks; rememberForSession consent reuses', async () => {
    const fs = createFetchSpy((_url, init) => {
      const body = JSON.parse(init.body);
      const toolMsgs = (body.messages as any[]).filter((m) => m.role === 'tool');
      if (toolMsgs.length === 0) {
        // allowTools true -> native tool call
        return toolCallRes([{ id: 'cat_' + Math.random(), name: 'get_exam_catalog', args: {} }]);
      }
      const first = JSON.parse(toolMsgs[0].content);
      const evId = first.evidenceId || 'ev_1';
      return textRes(JSON.stringify({ claims: [{ kind: 'INTERPRETATION', evidenceIds: [evId], text: '考试目录已查询。' }] }));
    });

    const { ai } = setup({ fetchImpl: fs.spy });
    await ai.initialize();
    const p1 = await saveModel(ai);
    const p2 = await saveModel(ai, { name: '另一个模型', baseUrl: 'https://other-host.example.com/v1' });

    const req1 = makeRequest({ providerProfileId: p1.id, contextSnapshot: makeContext({ classId: C1_ID, studentId: undefined }) });
    const { runId: r1 } = await ai.send(req1);
    const t1 = await pollConsentToken(r1);
    const auth1 = await ai.authorize({ consentToken: t1.consentToken, decision: 'APPROVE', rememberForSession: false });
    await ai.waitForRun(r1);
    expect(auth1.ok).toBe(true);

    // Same profile + same host + scope subset BUT perRunId bound to r1 -> not valid for r2 (must re-consent)
    const { runId: r2 } = await ai.send(makeRequest({ providerProfileId: p1.id, egressConsentId: auth1.consentId }));
    await waitForRunState(ai, r2, 'NEEDS_CONSENT');
    const t2 = await pollConsentToken(r2);
    await ai.authorize({ consentToken: t2.consentToken, decision: 'APPROVE' });
    await ai.waitForRun(r2);
    expect(fs.spy.mock.calls.length).toBeGreaterThan(2); // ran model after second consent

    // Session-wide remembered consent on p1 -> reused across runs on p1 without CONSENT_REQUIRED
    const { runId: r3 } = await ai.send(makeRequest({ providerProfileId: p1.id }));
    const t3 = await pollConsentToken(r3);
    const auth3 = await ai.authorize({ consentToken: t3.consentToken, decision: 'APPROVE', rememberForSession: true });
    await ai.waitForRun(r3);

    const fetchBeforeR4 = fs.spy.mock.calls.length;
    const { runId: r4 } = await ai.send(makeRequest({ providerProfileId: p1.id, egressConsentId: auth3.consentId }));
    const res4 = await ai.waitForRun(r4, 5000);
    expect(res4.status).toBe('COMPLETE');
    expect(ai.getRunState(r4).state).toBe('COMPLETE');
    expect(fs.spy.mock.calls.length).toBeGreaterThan(fetchBeforeR4);
    void r4;

    // Same remembered consent passed to DIFFERENT profile/host p2 -> invalid, asks consent and 0 fetch for p2 before authorize
    const callsBeforeP2 = fs.spy.mock.calls.length;
    const { runId: r5 } = await ai.send(
      makeRequest({ providerProfileId: p2.id, egressConsentId: auth3.consentId, sessionId: 'sess-other' })
    );
    await waitForRunState(ai, r5, 'NEEDS_CONSENT');
    expect(fs.spy.mock.calls.length).toBe(callsBeforeP2);
  });
});

describe('Orchestration, tool loop limits, timeout, cancel, stale revision and budget (T06-06)', () => {
  it('allowTools:false JSON plan fallback in markdown fences with taskbook short name student_profile works', async () => {
    const fs = createFetchSpy((_url, init) => {
      const body = JSON.parse(init.body);
      expect(body.tools).toBeUndefined();
      const userMsgs = (body.messages as any[]).filter((m) => m.role === 'user');
      const lastUser = String(userMsgs[userMsgs.length - 1].content);
      if (!lastUser.includes('工具执行')) {
        return textRes('```json\n' + JSON.stringify({ intent: 'QUERY', calls: [{ tool: 'student_profile', args: { studentRef: 'stu_1' } }] }) + '\n```');
      }
      const evMatch = lastUser.match(/"evidenceId":"(ev_\d+)"/);
      const frMatch = lastUser.match(/"factRefs":\["([^"]+)"/);
      return textRes(
        JSON.stringify({
          claims: [
            { kind: 'FACT', factRef: frMatch ? frMatch[1] : 'ev_1.r0' },
            { kind: 'INTERPRETATION', evidenceIds: [evMatch ? evMatch[1] : 'ev_1'], text: '建议保持现有节奏并关注错题复盘。' }
          ]
        })
      );
    });
    const { ai, bridge } = setup({ fetchImpl: fs.spy });
    await ai.initialize();
    const profile = await saveModel(ai, { allowTools: false });
    const { runId } = await ai.send(
      makeRequest({
        userText: '他的数学多少分',
        contextSnapshot: makeContext({ studentId: S1_ID, classId: undefined, baselineExamId: undefined }),
        providerProfileId: profile.id
      })
    );
    const { consentToken: token } = await pollConsentToken(runId);
    await ai.authorize({ consentToken: token, decision: 'APPROVE' });
    const result = await ai.waitForRun(runId, 10000);

    expect(result.status).toBe('COMPLETE');
    expect(bridge.toolQueryCalls.some((c) => c.tool === 'get_student_profile')).toBe(true);
    expect(fs.spy).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(result.answerBlocks)).toContain('88');
  });

  it('Illegal tools execute_sql/delete_exam blocked with TOOL_NOT_ALLOWED and 0 bridge calls', async () => {
    let n = 0;
    const fs = createFetchSpy(() => {
      n += 1;
      return toolCallRes([{ id: 'bad_' + n, name: n === 1 ? 'execute_sql' : 'delete_exam', args: { sql: 'DROP TABLE score' } }]);
    });
    const { ai, bridge } = setup({ fetchImpl: fs.spy });
    await ai.initialize();
    const profile = await saveModel(ai);
    const { runId } = await ai.send(makeRequest({ providerProfileId: profile.id }));
    const { consentToken: token } = await pollConsentToken(runId);
    await ai.authorize({ consentToken: token, decision: 'APPROVE' });
    const result = await ai.waitForRun(runId, 10000);

    expect(bridge.toolQueryCalls).toHaveLength(0);
    expect(fs.spy.mock.calls.length).toBeLessThanOrEqual(4);
    expect(['PARTIAL', 'FAILED']).toContain(result.status);
    expect(result.limitationCodes).toContain('TOOL_NOT_ALLOWED');
    const allBodies = fs.calls.map((c) => c.body).join('\n');
    expect(allBodies).toContain('TOOL_NOT_ALLOWED');
  });

  it('Repeated bad alias args or garbage text never loop infinitely (fetch < 10) and finish PARTIAL/FAILED', async () => {
    const fs1 = createFetchSpy(() => textRes('I refuse to output JSON and just invent numbers: 999 points'));
    const { ai: ai1 } = setup({ fetchImpl: fs1.spy });
    await ai1.initialize();
    const p1 = await saveModel(ai1);
    const r1 = await ai1.send(
      makeRequest({ userText: '他的数学成绩是多少', contextSnapshot: makeContext({ studentId: S1_ID }), providerProfileId: p1.id, sessionId: 's-garbage' })
    );
    const t1 = await pollConsentToken(r1.runId);
    await ai1.authorize({ consentToken: t1.consentToken, decision: 'APPROVE' });
    const res1 = await ai1.waitForRun(r1.runId, 10000);
    expect(fs1.spy.mock.calls.length).toBeLessThan(10);
    expect(['PARTIAL', 'FAILED']).toContain(res1.status);
    expect(JSON.stringify(res1.answerBlocks)).not.toContain('999 points');

    const fs2 = createFetchSpy(() => toolCallRes([{ id: 'badalias', name: 'get_student_profile', args: { studentRef: 'stu_999' } }]));
    const { ai: ai2, bridge: b2 } = setup({ fetchImpl: fs2.spy });
    await ai2.initialize();
    const p2 = await saveModel(ai2);
    const r2 = await ai2.send(makeRequest({ providerProfileId: p2.id, sessionId: 's-badalias' }));
    const t2 = await pollConsentToken(r2.runId);
    await ai2.authorize({ consentToken: t2.consentToken, decision: 'APPROVE' });
    const res2 = await ai2.waitForRun(r2.runId, 10000);
    expect(fs2.spy.mock.calls.length).toBeLessThan(10);
    expect(b2.toolQueryCalls.filter((c) => c.tool === 'get_student_profile')).toHaveLength(0);
    expect(['PARTIAL', 'FAILED']).toContain(res2.status);
    expect(res2.limitationCodes).toContain('MODEL_PROTOCOL_ERROR');
  });

  it('Same tool+args repeated 8 times breaks on 3rd identical call (bridge executions <= 2, calls <= 12, rounds <= 8)', async () => {
    let round = 0;
    let capturedCls = '';
    let capturedExam = '';
    const fs = createFetchSpy((_url, init) => {
      round++;
      const body = JSON.parse(init.body);
      if (!capturedCls) {
        const c = String(body.messages[1].content);
        capturedCls = c.match(/"currentClassRef":"(cls_\d+)"/)?.[1] || 'cls_1';
        capturedExam = c.match(/"currentExamRef":"(exam_\d+)"/)?.[1] || 'exam_1';
      }
      return toolCallRes([
        {
          id: `loop_${round}`,
          name: 'get_class_statistics',
          args: { classRef: capturedCls, examRef: capturedExam, metricKeys: ['SCORE_RATE'] }
        }
      ]);
    });
    const { ai, bridge } = setup({ fetchImpl: fs.spy });
    await ai.initialize();
    const profile = await saveModel(ai);
    const { runId } = await ai.send(makeRequest({ providerProfileId: profile.id }));
    const { consentToken: token } = await pollConsentToken(runId);
    await ai.authorize({ consentToken: token, decision: 'APPROVE' });
    const result = await ai.waitForRun(runId, 10000);

    expect(bridge.toolQueryCalls.filter((c) => c.tool === 'get_class_statistics')).toHaveLength(1);
    expect(bridge.toolQueryCalls.length).toBeLessThanOrEqual(12);
    expect(round).toBeLessThanOrEqual(8);
    expect(round).toBeLessThanOrEqual(3);
    expect(result.status).toBe('PARTIAL');
    expect(result.limitationCodes).toContain('TOOL_LOOP_LIMIT');
  });

  it('timeoutMs:200 hanging fetch aborts -> FAILED with MODEL_TIMEOUT in error/limitation', async () => {
    const fs = createFetchSpy((_url, init) => {
      return new Promise<Response>((_resolve, reject) => {
        init.signal?.addEventListener('abort', () => {
          reject(new DOMException('aborted', 'AbortError'));
        });
      });
    });
    const { ai, events } = setup({ fetchImpl: fs.spy });
    await ai.initialize();
    const profile = await saveModel(ai, { timeoutMs: 200 });
    const { runId } = await ai.send(makeRequest({ providerProfileId: profile.id }));
    const { consentToken: token } = await pollConsentToken(runId);
    await ai.authorize({ consentToken: token, decision: 'APPROVE' });
    const result = await ai.waitForRun(runId, 5000);

    expect(result.status).toBe('FAILED');
    expect(result.errorCode).toBe('MODEL_TIMEOUT');
    expect(result.limitationCodes).toContain('MODEL_TIMEOUT');
    expect(events.some((e) => e.type === 'ERROR' && e.code === 'MODEL_TIMEOUT' && e.retryable === true)).toBe(true);
  });

  it('cancel: late model response after 300ms never emits ANSWER_BLOCK, never overrides CANCELLED, never writes assistant msg', async () => {
    const fs = createFetchSpy(() => {
      return new Promise<Response>((resolve) => {
        setTimeout(() => {
          resolve(textRes(JSON.stringify({ claims: [{ kind: 'INTERPRETATION', evidenceIds: ['ev_1'], text: '迟到回答' }] })));
        }, 300);
      });
    });
    const { ai, bridge, events } = setup({ fetchImpl: fs.spy });
    await ai.initialize();
    const profile = await saveModel(ai);
    const sessionId = 'sess-cancel';
    const { runId } = await ai.send(makeRequest({ sessionId, providerProfileId: profile.id }));
    const { consentToken: token } = await pollConsentToken(runId);
    await ai.authorize({ consentToken: token, decision: 'APPROVE' });
    // Wait until model fetch actually started
    for (let i = 0; i < 200 && fs.spy.mock.calls.length === 0; i++) await sleep(2);
    expect(fs.spy.mock.calls.length).toBe(1);

    await sleep(30);
    const c = await ai.cancel(runId);
    expect(c.cancelled).toBe(true);
    expect(c.state).toBe('CANCELLED');

    const r = await ai.waitForRun(runId, 1000);
    expect(r.state).toBe('CANCELLED');
    expect(r.status).not.toBe('COMPLETE');
    expect(r.limitationCodes).toContain('CANCELLED');

    const runEventsAfterCancel = events.filter((e) => e.runId === runId);
    const snapshotCount = runEventsAfterCancel.length;
    const snapshotBlocks = runEventsAfterCancel.filter((e) => e.type === 'ANSWER_BLOCK').length;

    await sleep(400);

    const afterEvents = events.filter((e) => e.runId === runId);
    expect(afterEvents.length).toBe(snapshotCount);
    expect(afterEvents.filter((e) => e.type === 'ANSWER_BLOCK').length).toBe(snapshotBlocks);
    expect(afterEvents.filter((e) => e.type === 'DONE')).toHaveLength(1);
    const doneEvt = afterEvents.find((e) => e.type === 'DONE') as any;
    expect(doneEvt.result.state).toBe('CANCELLED');
    expect(doneEvt.result.status).not.toBe('COMPLETE');
    const msgs = await bridge.listMessages(sessionId);
    expect(msgs.items.filter((m) => m.role === 'ASSISTANT')).toHaveLength(0);
    expect((await ai.cancel(runId)).cancelled).toBe(false);
  });

  it('STALE_REVISION on 2nd tool stops tools & model immediately -> PARTIAL with STALE_REVISION and local cards', async () => {
    const bridge = new FakeBridge();
    bridge.bumpRevisionAfterFirstTool = true;
    const fs = createFetchSpy((_url, init) => {
      const body = JSON.parse(init.body);
      const toolMsgs = (body.messages as any[]).filter((m) => m.role === 'tool');
      if (toolMsgs.length === 0) {
        return toolCallRes([{ id: 'st1', name: 'get_exam_catalog', args: {} }]);
      }
      if (toolMsgs.length === 1) {
        const cat = JSON.parse(toolMsgs[0].content);
        const examRef = cat.rows[0].examRef;
        return toolCallRes([{ id: 'st2', name: 'get_data_quality', args: { examRef } }]);
      }
      throw new Error('model must NOT be called after STALE_REVISION');
    });
    const { ai } = setup({ bridge, fetchImpl: fs.spy });
    await ai.initialize();
    const profile = await saveModel(ai);
    const { runId } = await ai.send(makeRequest({ providerProfileId: profile.id }));
    const { consentToken: token } = await pollConsentToken(runId);
    await ai.authorize({ consentToken: token, decision: 'APPROVE' });
    const result = await ai.waitForRun(runId, 10000);

    expect(result.status).toBe('PARTIAL');
    expect(result.limitationCodes).toContain('STALE_REVISION');
    expect(JSON.stringify(result.answerBlocks)).toContain('请重新提问');
    expect(bridge.toolQueryCalls).toHaveLength(2);
    expect(fs.spy).toHaveBeenCalledTimes(2);
    expect(result.evidenceCards.length).toBe(1);
  });

  it('budgetLimitCalls:1 blocks 2nd model request before fetch and persists callsUsed across instances', async () => {
    const fetchMock = createFetchSpy((_url, init) => {
      const body = JSON.parse(init.body);
      const toolMsgs = (body.messages as any[]).filter((m) => m.role === 'tool');
      if (toolMsgs.length === 0) return toolCallRes([{ id: 'b1', name: 'get_exam_catalog', args: {} }]);
      return textRes('{"claims":[]}');
    });
    const { ai, configDir, secureDir } = setup({ fetchImpl: fetchMock.spy });
    await ai.initialize();
    const profile = await saveModel(ai, { budgetLimitCalls: 1 });
    const { runId } = await ai.send(makeRequest({ providerProfileId: profile.id }));
    const { consentToken: token } = await pollConsentToken(runId);
    await ai.authorize({ consentToken: token, decision: 'APPROVE' });
    const result = await ai.waitForRun(runId, 10000);

    expect(result.status).toBe('PARTIAL');
    expect(result.limitationCodes).toContain('LIMIT_EXCEEDED');
    expect(fetchMock.spy).toHaveBeenCalledTimes(1); // 2nd model fetch never happened
    expect(ai.listProfiles().find((p) => p.id === profile.id)?.callsUsed).toBe(1);

    const stateRaw = fs.readFileSync(`${configDir}/ai-state.json`.replace(/\//g, path.sep), 'utf8');
    expect(JSON.parse(stateRaw).callsUsed[profile.id]).toBe(1);

    const ai2 = new AIManager({
      configDir,
      secureDir,
      protector: fakeProtector(),
      bridge: new FakeBridge(),
      getWorkspaceId: () => WS,
      onEvent: () => {},
      fetchImpl: fetchMock.spy
    });
    await ai2.initialize();
    expect(ai2.listProfiles().find((p) => p.id === profile.id)?.callsUsed).toBe(1);
  });

  it('scopeSnapshot STALE_REVISION also honored via fake bridge check on injected.dataRevision', async () => {
    // Sanity test of fake bridge STALE_REVISION error path itself
    const b = new FakeBridge();
    b.revision = 20;
    await expect(b.toolQuery('get_exam_catalog', {}, { workspaceId: WS, allowCrossClass: true, dataRevision: 10, maxRows: 100 })).rejects.toMatchObject({
      code: 'STALE_REVISION'
    });
  });
});

describe('V2 配置级出站预授权：对话直接回答、不再逐次审批（仍受脱敏/范围/预算/证据核验约束）', () => {
  it('autoEgressConsent:true 不发出 CONSENT_REQUIRED，直接发起受控模型请求并完成核验', async () => {
    const fetchSpy = createFetchSpy((_url, init) => {
      const body = JSON.parse(init.body);
      const toolMsgs = (body.messages as any[]).filter((m) => m.role === 'tool');
      if (toolMsgs.length === 0) return toolCallRes([{ id: 'auto-c1', name: 'get_exam_catalog', args: {} }]);
      const cat = JSON.parse(toolMsgs[0].content);
      const evId = cat.evidenceId || 'ev_1';
      return textRes(JSON.stringify({ claims: [{ kind: 'INTERPRETATION', evidenceIds: [evId], text: '考试目录已查询。' }] }));
    });
    const { ai, events, configDir } = setup({ fetchImpl: fetchSpy.spy });
    await ai.initialize();
    const profile = await saveModel(ai, { autoEgressConsent: true });
    expect(profile.autoEgressConsent).toBe(true);

    const { runId } = await ai.send(makeRequest({ providerProfileId: profile.id, userText: '有哪些考试' }));
    const result = await ai.waitForRun(runId, 10000);

    expect(events.some((e) => e.type === 'CONSENT_REQUIRED' && e.runId === runId)).toBe(false);
    expect(result.status).toBe('COMPLETE');
    expect(result.source).toBe('MODEL');
    expect(fetchSpy.spy.mock.calls.length).toBeGreaterThanOrEqual(2);
    const allBodies = fetchSpy.calls.map((c) => c.body).join('\n');
    expect(allBodies).not.toContain('机密张三');
    expect(allBodies).not.toContain(S1_ID);
    expect(allBodies).not.toContain('sk-model-' + 'secret-key-1234567890');
    // 配置级预授权仍应持久化为显式字段，供设置页展示与关闭。
    const persisted = JSON.parse(fs.readFileSync(path.join(configDir, 'ai-profiles.json'), 'utf8'));
    expect(persisted.profiles.find((p: any) => p.id === profile.id)?.autoEgressConsent).toBe(true);
  });

  it('未显式开启 autoEgressConsent 时保存为 false，仍保留逐次出站确认', async () => {
    const fetchSpy = createFetchSpy(() => textRes('{"claims":[]}'));
    const { ai } = setup({ fetchImpl: fetchSpy.spy });
    await ai.initialize();
    const profile = await saveModel(ai);
    expect(profile.autoEgressConsent).toBe(false);
    const { runId } = await ai.send(makeRequest({ providerProfileId: profile.id }));
    await waitForRunState(ai, runId, 'NEEDS_CONSENT');
    await pollConsentToken(runId);
    expect(fetchSpy.spy).not.toHaveBeenCalled();
    await ai.cancel(runId);
  });

  it('旧版配置文件缺少 autoEgressConsent 字段时加载后默认预授权（升级后直接回答）', async () => {
    const root = makeTempDir();
    const configDir = path.join(root, 'config');
    const secureDir = path.join(root, 'secure');
    fs.mkdirSync(configDir, { recursive: true });
    fs.writeFileSync(
      path.join(configDir, 'ai-profiles.json'),
      JSON.stringify({
        version: 1,
        profiles: [{
          id: 'legacy-prof', name: '旧版外部模型', baseUrl: 'https://api.example.com/v1', model: 'm',
          serviceMode: 'EXTERNAL', enabled: true, allowTools: true, useStreaming: false, timeoutMs: 2000, maxOutputTokens: 512
        }]
      })
    );
    const ai = new AIManager({
      configDir, secureDir, protector: fakeProtector(), bridge: new FakeBridge(),
      getWorkspaceId: () => WS, onEvent: () => {}, fetchImpl: vi.fn(async () => textRes('{"claims":[]}')) as any
    });
    await ai.initialize();
    expect(ai.listProfiles().find((x) => x.id === 'legacy-prof')?.autoEgressConsent).toBe(true);
  });

  it('autoEgressConsent 非布尔值时保存被拒绝（INVALID_ARGUMENT）', async () => {
    const { ai } = setup({ fetchImpl: createFetchSpy(() => textRes('{}')).spy });
    await ai.initialize();
    await expect(saveModel(ai, { autoEgressConsent: 'yes' })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
  });
});

// Helpers for polling run-level state and consent tokens via public API + events
async function waitUntil(fn: () => boolean, timeoutMs = 5000): Promise<void> {
  const start = Date.now();
  while (!fn()) {
    if (Date.now() - start > timeoutMs) throw new Error('waitUntil timeout');
    await sleep(5);
  }
}

async function waitForRunState(ai: AIManager, runId: string, state: string): Promise<void> {
  await waitUntil(() => {
    try {
      return ai.getRunState(runId).state === state;
    } catch {
      return false;
    }
  });
}

const emittedConsentTokensByRun = new Map<string, string[]>();

async function pollConsentToken(runId: string): Promise<{ consentToken: string }> {
  await waitUntil(() => (emittedConsentTokensByRun.get(runId) || []).length > 0, 5000);
  const list = emittedConsentTokensByRun.get(runId)!;
  return { consentToken: list[list.length - 1] };
}
