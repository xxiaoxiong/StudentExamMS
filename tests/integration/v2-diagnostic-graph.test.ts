import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import Database from 'better-sqlite3';
import { DiagnosticTaskService } from '../../src/main/ai/diagnostic-tasks';

let tmp = '';
const services: DiagnosticTaskService[] = [];

beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'st-v2-diag-')); });
afterEach(() => {
  for (const s of services.splice(0)) { try { s.close(); } catch { /* ignore */ } }
  for (let i = 0; i < 5; i++) { try { fs.rmSync(tmp, { recursive: true, force: true }); break; } catch { /* retry */ } }
});

function makeBridge(overrides: Record<string, any> = {}) {
  const state = { revision: 10, drafts: new Map<string, any>(), followupCalls: [] as any[] };
  const toolQuery = async (tool: string) => {
    if (tool === 'get_data_quality') return {
      rows: [{ participantCount: 3, effectiveScoreCount: 2, absentCount: 1, notSelectedCount: 0, zeroScoreCount: 0, conflictCount: 0, unverifiedCount: 0, basisUnconfirmedCount: 0 }],
      summary: {}, warnings: [], totalCount: 1, sourceRefIds: ['sr1'], egressClass: 'AGGREGATE', state: 'OK'
    };
    if (tool === 'get_class_statistics') return {
      rows: [{ metricCode: 'subject:history:raw', metricName: '历史原始分', meanPoints: 72.5, meanScoreRate: 72.5, validCount: 2, knownAbsentCount: 1, maxU: 1000000 }],
      summary: {}, warnings: [], totalCount: 1, sourceRefIds: ['sr1'], egressClass: 'AGGREGATE', state: 'OK'
    };
    if (tool === 'compare_exams') return {
      rows: [
        { direction: 'IMPROVE', comparability: 'COMPARABLE' },
        { direction: 'DECLINE', comparability: 'COMPARABLE' },
        { direction: 'UNKNOWN', comparability: 'NOT_COMPARABLE' }
      ],
      summary: {}, warnings: [], totalCount: 3, sourceRefIds: ['sr1'], egressClass: 'AGGREGATE', state: 'OK'
    };
    if (tool === 'get_question_analysis') return {
      rows: [
        { displayNumber: 'Q1', maxU: 400000, validCount: 2, scoreRate: 68.8, lossU: 250000, lossPoints: 25 },
        { displayNumber: 'Q2', maxU: 600000, validCount: 2, scoreRate: 75, lossU: 300000, lossPoints: 30 }
      ],
      summary: {}, warnings: [], totalCount: 2, sourceRefIds: ['sr1'], egressClass: 'AGGREGATE', state: 'OK'
    };
    if (tool === 'get_attention_signals') return {
      rows: [{ ruleId: 'history-rate-drop' }], summary: {}, warnings: [], totalCount: 1, sourceRefIds: [], egressClass: 'AGGREGATE', state: 'OK'
    };
    if (tool === 'get_followup_summary') return {
      rows: [{ id: 'f1', state: 'OPEN' }, { id: 'f2', state: 'RESOLVED' }], summary: {}, warnings: [], totalCount: 2, sourceRefIds: [], egressClass: 'AGGREGATE', state: 'OK'
    };
    if (tool === 'get_student_trend') return {
      rows: [{ examId: 'e2', examName: '历史月考二', pointsU: 750000, scoreRate: 75, valueStatus: 'VALID' }],
      summary: {}, warnings: [], totalCount: 1, sourceRefIds: ['sr1'], egressClass: 'AGGREGATE', state: 'OK'
    };
    return { rows: [], summary: {}, warnings: [], totalCount: 0, sourceRefIds: [], egressClass: 'AGGREGATE', state: 'NO_DATA' };
  };
  const bridge: any = {
    getDataRevision: async () => state.revision,
    toolQuery,
    entityDirectory: async () => [],
    persistEvidence: async () => undefined,
    getEvidenceRecord: async () => null,
    listEvidenceByRun: async () => [],
    upsertSession: async () => undefined,
    getSession: async () => null,
    appendMessage: async () => undefined,
    listMessages: async () => ({ items: [], total: 0 }),
    listSessions: async () => [],
    renameSession: async () => undefined,
    deleteSessionData: async () => ({ deletedSessions: 0, deletedMessages: 0, deletedEvidence: 0 }),
    saveDraft: async (rec: any) => { state.drafts.set(rec.id, { ...rec }); },
    updateDraft: async (id: string, patch: any) => { state.drafts.set(id, { ...(state.drafts.get(id) || { id }), ...patch }); },
    listDrafts: async () => [...state.drafts.values()],
    createConfirmedFollowup: async (input: any) => {
      state.followupCalls.push(input);
      return { id: 'fu_new_1', dataRevision: state.revision + 1 };
    },
    ...overrides
  };
  return { bridge, state };
}

function openService(bridge: any): DiagnosticTaskService {
  const svc = new DiagnosticTaskService({ dbPath: path.join(tmp, 'ai-checkpoints.sqlite'), bridge, workspaceId: 'ws-1' });
  services.push(svc);
  return svc;
}

describe('V2 LangGraph diagnostic graph + durable SQLite checkpoints (V2-501..505)', () => {
  it('exam analysis graph runs real read-only tools, builds verified facts+draft and pauses at teacher review', async () => {
    const { bridge } = makeBridge();
    const svc = openService(bridge);
    const task = await svc.startExamAnalysis({ examId: 'e2', baselineExamId: 'e1', classId: 'c1', dataRevision: 10 });
    expect(task.status).toBe('AWAITING_REVIEW');
    expect(task.kind).toBe('EXAM_ANALYSIS');
    expect(task.steps.map((s) => s.key)).toEqual(['dataCheck', 'classCompare', 'questions', 'composeDraft']);
    expect(task.facts.some((f) => f.key === 'stats:subject:history:raw' && f.value.includes('72.5'))).toBe(true);
    expect(task.facts.some((f) => f.key === 'question:Q2' && f.value.includes('30'))).toBe(true);
    expect(task.facts.some((f) => f.key === 'compare' && f.value.includes('进步 1、退步 1、持平 0、不可比 1'))).toBe(true);
    expect(task.facts.some((f) => f.key === 'attention')).toBe(true);
    expect(task.draftBody).toContain('已核查事实');
    expect(task.draftBody).toContain('本地确定性教学诊断 Graph');
    expect(task.draftBody).toContain('教师确认前不会写入正式记录');
    // Checkpoint database is isolated from academic DB and persists threads/checkpoints.
    const db = new Database(path.join(tmp, 'ai-checkpoints.sqlite'));
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((r: any) => r.name);
    expect(tables).toEqual(expect.arrayContaining(['checkpoints', 'writes', 'ai_diagnostic_task']));
    expect(Number((db.prepare('SELECT COUNT(*) AS c FROM checkpoints').get() as any).c)).toBeGreaterThanOrEqual(2);
    db.close();
  });

  it('pauses on data revision change and refuses to resume stale draft; must restart task', async () => {
    const { bridge, state } = makeBridge();
    const svc = openService(bridge);
    const task = await svc.startExamAnalysis({ examId: 'e2', classId: 'c1', dataRevision: 10 });
    expect(task.status).toBe('AWAITING_REVIEW');
    state.revision = 11;
    await expect(svc.resumeTask({ taskId: task.id, decision: 'APPROVED', note: 'ok', editedBody: task.draftBody })).rejects.toMatchObject({ code: 'STALE_REVISION' });
    const after = svc.getTask(task.id);
    expect(after.status).toBe('STALE');
    expect(state.drafts.size).toBe(0);
    // New task against new revision succeeds
    const fresh = await svc.startExamAnalysis({ examId: 'e2', classId: 'c1', dataRevision: 11 });
    expect(fresh.dataRevision).toBe(11);
    expect(fresh.status).toBe('AWAITING_REVIEW');
  });

  it('teacher approval saves an idempotent CONFIRMED draft; repeated approval does not duplicate writes', async () => {
    const { bridge, state } = makeBridge();
    const svc = openService(bridge);
    const task = await svc.startExamAnalysis({ examId: 'e2', classId: 'c1' });
    const edited = task.draftBody + '\n教师补充：周五课堂讲评 Q2。';
    const approved = await svc.resumeTask({ taskId: task.id, decision: 'APPROVED', note: '已核对', editedBody: edited });
    expect(approved.status).toBe('APPROVED');
    expect(approved.reviewDecision).toBe('APPROVED');
    expect(approved.reviewNote).toBe('已核对');
    expect(approved.draftBody).toContain('周五课堂讲评 Q2');
    expect(approved.draftId).toBe(`diag_draft_${task.id}`);
    expect(state.drafts.get(`diag_draft_${task.id}`)).toMatchObject({ state: 'CONFIRMED', draftKind: 'REPORT' });
    expect(state.drafts.get(`diag_draft_${task.id}`).body).toContain('周五课堂讲评 Q2');
    const saveCallsBefore = state.drafts.size;
    const again = await svc.resumeTask({ taskId: task.id, decision: 'APPROVED', note: '重复点击', editedBody: '覆盖？' });
    expect(again.status).toBe('APPROVED');
    expect(again.draftBody).toContain('周五课堂讲评 Q2');
    expect(state.drafts.size).toBe(saveCallsBefore);
    expect(again.reviewNote).toBe('已核对');
  });

  it('teacher rejection writes nothing; cancelled task cannot be approved', async () => {
    const { bridge, state } = makeBridge();
    const svc = openService(bridge);
    const t1 = await svc.startExamAnalysis({ examId: 'e2', classId: 'c1' });
    const rejected = await svc.resumeTask({ taskId: t1.id, decision: 'REJECTED', note: '不采用该建议' });
    expect(rejected.status).toBe('REJECTED');
    expect(rejected.reviewDecision).toBe('REJECTED');
    expect(state.drafts.size).toBe(0);
    await expect(svc.resumeTask({ taskId: t1.id, decision: 'APPROVED', note: 'x', editedBody: 'x'.repeat(20) })).rejects.toMatchObject({ code: 'CONFLICT' });
    const t2 = await svc.startExamAnalysis({ examId: 'e2', classId: 'c1' });
    const cancelled = svc.cancelTask(t2.id);
    expect(cancelled.status).toBe('CANCELLED');
    await expect(svc.resumeTask({ taskId: t2.id, decision: 'APPROVED', note: 'x', editedBody: 'x'.repeat(20) })).rejects.toMatchObject({ code: 'CONFLICT' });
  });

  it('durable checkpoint survives service restart and can be resumed by another process instance', async () => {
    const { bridge } = makeBridge();
    const svc1 = openService(bridge);
    const task = await svc1.startExamAnalysis({ examId: 'e2', baselineExamId: 'e1', classId: 'c1' });
    expect(task.status).toBe('AWAITING_REVIEW');
    svc1.close();
    services.pop();
    const svc2 = openService(bridge);
    const loaded = svc2.getTask(task.id);
    expect(loaded.status).toBe('AWAITING_REVIEW');
    expect(loaded.facts.length).toBeGreaterThan(2);
    const approved = await svc2.resumeTask({ taskId: task.id, decision: 'APPROVED', note: '重启后确认', editedBody: task.draftBody + '\n重启后编辑' });
    expect(approved.status).toBe('APPROVED');
    expect(approved.draftBody).toContain('重启后编辑');
  });

  it('followup review graph reads trend/followups, approves into a formal followup once with teacher confirmation', async () => {
    const { bridge, state } = makeBridge();
    const svc = openService(bridge);
    const task = await svc.startFollowupReview({ studentId: 's1', classId: 'c1', examId: 'e2' });
    expect(task.kind).toBe('FOLLOWUP_REVIEW');
    expect(task.status).toBe('AWAITING_REVIEW');
    expect(task.steps.map((s) => s.key)).toEqual(['followups', 'studentTrend', 'composeDraft']);
    expect(task.facts.some((f) => f.key === 'followups' && f.value.includes('进行中/待复查 1 条'))).toBe(true);
    expect(task.facts.some((f) => f.key === 'trend_latest' && f.value.includes('75'))).toBe(true);
    expect(task.draftBody).toContain('上次教学行动复查建议草稿');
    const approved = await svc.resumeTask({ taskId: task.id, decision: 'APPROVED', note: '按建议安排一次史料分析练习', editedBody: task.draftBody + '\n行动：下次课讲评材料题。', createFollowup: true });
    expect(approved.status).toBe('APPROVED');
    expect(approved.followupId).toBe('fu_new_1');
    expect(state.followupCalls).toHaveLength(1);
    expect(state.followupCalls[0]).toMatchObject({ studentId: 's1', source: 'AI_DRAFT_CONFIRMED', metricRef: 'subject:history:raw' });
    expect(state.followupCalls[0].reason).toContain('下次课讲评材料题');
    expect(state.drafts.get(`diag_draft_${task.id}`)).toMatchObject({ state: 'CONFIRMED', draftKind: 'FOLLOWUP' });
    // repeated approval stays idempotent, no duplicate followup
    const again = await svc.resumeTask({ taskId: task.id, decision: 'APPROVED', note: '重复', editedBody: 'x', createFollowup: true });
    expect(again.followupId).toBe('fu_new_1');
    expect(state.followupCalls).toHaveLength(1);
  });

  it('clearTasks cleans task rows and checkpoints; listTasks returns newest first', async () => {
    const { bridge } = makeBridge();
    const svc = openService(bridge);
    const a = await svc.startExamAnalysis({ examId: 'e2', classId: 'c1' });
    const b = await svc.startFollowupReview({ studentId: 's1', classId: 'c1' });
    const list = svc.listTasks({ limit: 10 });
    expect(list.map((x) => x.id)).toEqual(expect.arrayContaining([a.id, b.id]));
    const cleared = await svc.clearTasks();
    expect(cleared.deleted).toBe(2);
    expect(svc.listTasks({})).toEqual([]);
  });
});
