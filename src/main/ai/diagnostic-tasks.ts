import path from 'node:path';
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import Database from 'better-sqlite3';
import { Annotation, Command, END, START, StateGraph, interrupt } from '@langchain/langgraph';
import { SqliteSaver } from '@langchain/langgraph-checkpoint-sqlite';
import { AppError } from '../../shared/contracts/common';
import type { AiServiceBridge } from './types';

export type DiagnosticKind = 'EXAM_ANALYSIS' | 'FOLLOWUP_REVIEW';
export type DiagnosticStatus = 'RUNNING' | 'AWAITING_REVIEW' | 'APPROVED' | 'REJECTED' | 'STALE' | 'FAILED' | 'CANCELLED';

export interface DiagnosticStep { key: string; label: string; status: 'DONE' | 'SKIPPED' | 'FAILED'; detail?: string }
export interface DiagnosticFact { key: string; label: string; value: string }

export interface DiagnosticTaskDTO {
  id: string;
  kind: DiagnosticKind;
  title: string;
  status: DiagnosticStatus;
  createdAt: string;
  updatedAt: string;
  dataRevision: number;
  context: Record<string, unknown>;
  steps: DiagnosticStep[];
  facts: DiagnosticFact[];
  limitations: string[];
  draftBody: string;
  reviewDecision: 'APPROVED' | 'REJECTED' | null;
  reviewNote: string;
  followupId: string | null;
  error: string | null;
  draftId?: string;
}

interface ToolInjected { workspaceId: string; allowedClassIds?: string[]; allowCrossClass: boolean; dataRevision: number; maxRows: number }
interface ToolOutcome { rows: Record<string, unknown>[]; summary?: Record<string, unknown>; warnings: string[]; totalCount: number; sourceRefIds: string[]; state: string }

const examState = Annotation.Root({
  examId: Annotation<string>({ reducer: (_a, b) => b ?? _a, default: () => '' }),
  baselineExamId: Annotation<string | null>({ reducer: (_a, b) => b ?? _a, default: () => null }),
  classId: Annotation<string | null>({ reducer: (_a, b) => b ?? _a, default: () => null }),
  dataRevision: Annotation<number>({ reducer: (_a, b) => b ?? _a, default: () => 0 }),
  steps: Annotation<DiagnosticStep[]>({ reducer: (_a, b) => b ?? _a, default: () => [] }),
  facts: Annotation<DiagnosticFact[]>({ reducer: (_a, b) => b ?? _a, default: () => [] }),
  limitations: Annotation<string[]>({ reducer: (_a, b) => b ?? _a, default: () => [] }),
  draftBody: Annotation<string>({ reducer: (_a, b) => b ?? _a, default: () => '' }),
  reviewDecision: Annotation<'APPROVED' | 'REJECTED' | null>({ reducer: (_a, b) => b ?? _a, default: () => null }),
  reviewNote: Annotation<string>({ reducer: (_a, b) => b ?? _a, default: () => '' })
});

const followupState = Annotation.Root({
  studentId: Annotation<string | null>({ reducer: (_a, b) => b ?? _a, default: () => null }),
  classId: Annotation<string | null>({ reducer: (_a, b) => b ?? _a, default: () => null }),
  examId: Annotation<string | null>({ reducer: (_a, b) => b ?? _a, default: () => null }),
  dataRevision: Annotation<number>({ reducer: (_a, b) => b ?? _a, default: () => 0 }),
  steps: Annotation<DiagnosticStep[]>({ reducer: (_a, b) => b ?? _a, default: () => [] }),
  facts: Annotation<DiagnosticFact[]>({ reducer: (_a, b) => b ?? _a, default: () => [] }),
  limitations: Annotation<string[]>({ reducer: (_a, b) => b ?? _a, default: () => [] }),
  draftBody: Annotation<string>({ reducer: (_a, b) => b ?? _a, default: () => '' }),
  reviewDecision: Annotation<'APPROVED' | 'REJECTED' | null>({ reducer: (_a, b) => b ?? _a, default: () => null }),
  reviewNote: Annotation<string>({ reducer: (_a, b) => b ?? _a, default: () => '' })
});

function fmt(v: unknown, digits = 1): string {
  if (v === null || v === undefined || v === '') return '—';
  const n = Number(v);
  if (!Number.isFinite(n)) return String(v);
  return n.toFixed(digits).replace(/\.0+$/, '');
}

function makeDraft(title: string, facts: DiagnosticFact[], limitations: string[], kind: DiagnosticKind): string {
  const lines: string[] = [];
  lines.push(`# ${title}`);
  lines.push('');
  lines.push('> 本稿由“本地确定性教学诊断 Graph”基于已核查工具事实与 LangGraph 状态生成，仅作为教师草稿；数字均来自本地证据，教师确认前不会写入正式记录，也不会自动关闭任何跟进。');
  lines.push('');
  lines.push('## 已核查事实');
  if (facts.length === 0) lines.push('- 暂无可用的已核查事实（数据不足或未执行到对应步骤）。');
  for (const f of facts) lines.push(`- **${f.label}**：${f.value}`);
  lines.push('');
  lines.push('## 教学建议（待教师判断，非事实结论）');
  if (kind === 'EXAM_ANALYSIS') {
    lines.push('- 优先讲评失分贡献最高且证据完整的题目；讲评前核对满分、口径与样本人数。');
    lines.push('- 对得分率偏低的已确认题型/知识维度安排针对性练习；未确认标签不计入正式统计。');
    lines.push('- 结合学生表现在共同口径下复核进退步；缺考与不可比学生单独沟通，不作能力或态度归因。');
  } else {
    lines.push('- 对照原跟进目标与当前同口径历史证据，判断学生是否改善；由教师决定“继续关注”或“确认完成”。');
    lines.push('- 若无新的可比证据或满分未确认，保持待复查并补充数据，不自动得出结论。');
  }
  if (limitations.length) {
    lines.push('');
    lines.push('## 数据限制与缺口');
    for (const l of limitations) lines.push(`- ${l}`);
  }
  lines.push('');
  lines.push('## 教师审阅记录');
  lines.push('- 确认意见：');
  lines.push('- 后续行动与复查时间：');
  return lines.join('\n');
}

export class DiagnosticTaskService {
  private readonly db: Database.Database;
  private readonly saver: SqliteSaver;
  private readonly examGraph: any;
  private readonly followupGraph: any;
  private readonly bridge: AiServiceBridge;
  private readonly workspaceId: string;

  constructor(opts: { dbPath: string; bridge: AiServiceBridge; workspaceId: string }) {
    fs.mkdirSync(path.dirname(opts.dbPath), { recursive: true });
    this.db = new Database(opts.dbPath);
    this.db.pragma('journal_mode = WAL');
    this.db.exec(`CREATE TABLE IF NOT EXISTS ai_diagnostic_task (
      id TEXT PRIMARY KEY, thread_id TEXT UNIQUE NOT NULL, kind TEXT NOT NULL, title TEXT NOT NULL, status TEXT NOT NULL,
      context_json TEXT NOT NULL DEFAULT '{}', draft_body TEXT NOT NULL DEFAULT '', facts_json TEXT NOT NULL DEFAULT '[]',
      steps_json TEXT NOT NULL DEFAULT '[]', limitations_json TEXT NOT NULL DEFAULT '[]', review_decision TEXT,
      review_note TEXT NOT NULL DEFAULT '', followup_id TEXT, draft_id TEXT, error TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
    )`);
    this.saver = new SqliteSaver(this.db);
    this.bridge = opts.bridge;
    this.workspaceId = opts.workspaceId;
    this.examGraph = this.buildExamGraph();
    this.followupGraph = this.buildFollowupGraph();
  }

  close(): void {
    try { this.db.close(); } catch { /* ignore */ }
  }

  private injected(classId: string | null | undefined, dataRevision: number): ToolInjected {
    return {
      workspaceId: this.workspaceId,
      ...(classId ? { allowedClassIds: [classId] } : {}),
      allowCrossClass: !classId,
      dataRevision,
      maxRows: 100
    };
  }

  private async callTool(tool: string, args: Record<string, unknown>, classId: string | null | undefined, expectedRevision: number): Promise<ToolOutcome> {
    const current = await this.bridge.getDataRevision();
    if (Number(current) !== Number(expectedRevision)) {
      throw new AppError('STALE_REVISION', '数据版本已更新，请重新开始诊断任务以基于最新数据生成事实。');
    }
    const res = await this.bridge.toolQuery(tool, args, this.injected(classId, expectedRevision));
    return {
      rows: Array.isArray((res as any)?.rows) ? (res as any).rows : [],
      summary: (res as any)?.summary || {},
      warnings: Array.isArray((res as any)?.warnings) ? (res as any).warnings : [],
      totalCount: Number((res as any)?.totalCount ?? 0),
      sourceRefIds: Array.isArray((res as any)?.sourceRefIds) ? (res as any).sourceRefIds : [],
      state: String((res as any)?.state || 'NO_DATA')
    };
  }

  private buildExamGraph(): any {
    const dataCheck = async (state: any) => {
      const steps: DiagnosticStep[] = [...state.steps];
      const facts: DiagnosticFact[] = [...state.facts];
      const limitations: string[] = [...state.limitations];
      try {
        const q = await this.callTool('get_data_quality', { examId: state.examId, subjectCode: 'history' }, state.classId, state.dataRevision);
        const row = q.rows[0] || {};
        facts.push({ key: 'data_quality', label: '历史数据质量', value: `参评记录 ${row.participantCount ?? '—'} 人，有效成绩 ${row.effectiveScoreCount ?? '—'} 条，缺考 ${row.absentCount ?? '—'}，未选考 ${row.notSelectedCount ?? '—'}，真 0 分 ${row.zeroScoreCount ?? '—'}，冲突 ${row.conflictCount ?? '—'}，未核对 ${row.unverifiedCount ?? '—'}` });
        if (Number(row.conflictCount || 0) > 0 || Number(row.unverifiedCount || 0) > 0) limitations.push('存在冲突或未核对的历史成绩，需先在考试数据详情核对后再形成结论。');
        if (Number(row.basisUnconfirmedCount || 0) > 0) limitations.push('部分成绩口径未确认，相关统计需谨慎。');
        steps.push({ key: 'dataCheck', label: '检查历史数据质量与缺口', status: 'DONE' });
      } catch (err) {
        if (err instanceof AppError && err.code === 'STALE_REVISION') throw err;
        limitations.push(`数据质量检查失败：${err instanceof Error ? err.message : String(err)}`);
        steps.push({ key: 'dataCheck', label: '检查历史数据质量与缺口', status: 'FAILED' });
      }
      return { steps, facts, limitations };
    };

    const classCompare = async (state: any) => {
      const steps: DiagnosticStep[] = [...state.steps];
      const facts: DiagnosticFact[] = [...state.facts];
      const limitations: string[] = [...state.limitations];
      if (!state.classId) {
        limitations.push('未指定班级范围，跳过班级统计与同口径比较。');
        steps.push({ key: 'classCompare', label: '汇总班级成绩与同口径对比', status: 'SKIPPED' });
        return { steps, facts, limitations };
      }
      try {
        const st = await this.callTool('get_class_statistics', { classId: state.classId, examId: state.examId, metricKeys: ['subject:history:raw', 'SCORE_RATE'] }, state.classId, state.dataRevision);
        for (const r of st.rows) {
          facts.push({ key: `stats:${String(r.metricCode || '')}`, label: `历史班级统计（${String(r.metricName || r.metricCode || '')}）`, value: `均分 ${fmt(r.meanPoints, 2)}，平均得分率 ${fmt(r.meanScoreRate, 1)}%，有效 ${r.validCount ?? '—'} 人，缺考 ${r.knownAbsentCount ?? '—'} 人${r.maxU ? `，满分 ${fmt(Number(r.maxU) / 10000, 0)} 分` : '（满分可能未确认）'}` });
        }
        if (!st.rows.length) limitations.push('班级统计未返回有效历史指标（可能缺历史成绩或满分未确认）。');
        if (state.baselineExamId) {
          try {
            const cmp = await this.callTool('compare_exams', {
              baselineId: state.baselineExamId, currentId: state.examId, classId: state.classId,
              metricKey: 'subject:history:raw:SCORE_RATE', populationMode: 'COMMON_STUDENTS', sortDirection: 'DECLINE', limit: 20
            }, state.classId, state.dataRevision);
            const improve = cmp.rows.filter((r) => r.direction === 'IMPROVE').length;
            const decline = cmp.rows.filter((r) => r.direction === 'DECLINE').length;
            const flat = cmp.rows.filter((r) => r.direction === 'FLAT').length;
            const notComparable = cmp.rows.filter((r) => r.comparability === 'NOT_COMPARABLE' || r.direction === 'UNKNOWN').length;
            facts.push({ key: 'compare', label: '与上次历史考试对比（共同学生口径）', value: `工具返回 ${cmp.totalCount} 条可比记录（本次列出前 ${cmp.rows.length} 条：进步 ${improve}、退步 ${decline}、持平 ${flat}、不可比 ${notComparable}）；缺考不算退步，完整名单见考试“学生表现”` });
            if (cmp.warnings.length) limitations.push(...cmp.warnings.slice(0, 2));
          } catch (err) {
            limitations.push(`两次考试对比未完成（可能满分未确认或缺少基线）：${err instanceof Error ? err.message : String(err)}`);
          }
        } else {
          limitations.push('未指定更早的可比历史基线考试，本稿不做进退步判断。');
        }
        steps.push({ key: 'classCompare', label: '汇总班级成绩与同口径对比', status: 'DONE' });
      } catch (err) {
        if (err instanceof AppError && err.code === 'STALE_REVISION') throw err;
        limitations.push(`班级统计失败：${err instanceof Error ? err.message : String(err)}`);
        steps.push({ key: 'classCompare', label: '汇总班级成绩与同口径对比', status: 'FAILED' });
      }
      return { steps, facts, limitations };
    };

    const questions = async (state: any) => {
      const steps: DiagnosticStep[] = [...state.steps];
      const facts: DiagnosticFact[] = [...state.facts];
      const limitations: string[] = [...state.limitations];
      try {
        const qa = await this.callTool('get_question_analysis', { examId: state.examId, subjectCode: 'history', ...(state.classId ? { classId: state.classId } : {}) }, state.classId, state.dataRevision);
        if (!qa.rows.length) {
          limitations.push('本场暂无可用的历史逐题数据；无法给出题目级讲评优先级，建议先补充历史逐题分析表。');
          steps.push({ key: 'questions', label: '汇总历史失分题与题型证据', status: 'SKIPPED' });
        } else {
          const sorted = qa.rows.slice().sort((a, b) => Number(b.lossU || 0) - Number(a.lossU || 0)).slice(0, 3);
          for (const q of sorted) {
            facts.push({ key: `question:${String(q.displayNumber || q.questionId)}`, label: `失分题 ${String(q.displayNumber || q.externalCode || '')}`, value: `满分 ${q.maxU ? fmt(Number(q.maxU) / 10000, 1) : '待确认'}，有效 ${q.validCount ?? '—'} 人，平均得分率 ${q.scoreRate !== null && q.scoreRate !== undefined ? `${fmt(q.scoreRate, 1)}%` : '—'}，班级失分合计 ${q.lossPoints !== null && q.lossPoints !== undefined ? fmt(q.lossPoints, 1) : '—'}` });
          }
          facts.push({ key: 'question_count', label: '历史逐题范围', value: `共 ${qa.totalCount} 个计分题（按失分合计降序列出前 ${sorted.length} 题）；父子/汇总不重复计分` });
          steps.push({ key: 'questions', label: '汇总历史失分题与题型证据', status: 'DONE' });
        }
      } catch (err) {
        if (err instanceof AppError && err.code === 'STALE_REVISION') throw err;
        limitations.push(`逐题分析失败：${err instanceof Error ? err.message : String(err)}`);
        steps.push({ key: 'questions', label: '汇总历史失分题与题型证据', status: 'FAILED' });
      }
      try {
        if (state.classId) {
          const att = await this.callTool('get_attention_signals', { classId: state.classId, examId: state.examId }, state.classId, state.dataRevision);
          if (att.rows.length > 0) {
            facts.push({ key: 'attention', label: '待教师复核的自动提示', value: `历史关注规则返回 ${att.totalCount} 条复核线索（仅为线索，非结论；不展示学生姓名，需教师在学生页逐项核查）` });
          } else {
            facts.push({ key: 'attention', label: '待教师复核的自动提示', value: '当前未触发历史关注规则（未触发不代表不存在值得关注的学生）' });
          }
        }
      } catch (err) {
        limitations.push(`关注线索检查未完成：${err instanceof Error ? err.message : String(err)}`);
      }
      return { steps, facts, limitations };
    };

    const composeDraft = async (state: any) => {
      const draftBody = makeDraft('历史考试讲评草稿（待教师审核）', state.facts, state.limitations, 'EXAM_ANALYSIS');
      return { draftBody, steps: [...state.steps, { key: 'composeDraft', label: '基于已核查事实生成讲评草稿', status: 'DONE' as const }] };
    };

    const teacherReview = async (state: any) => {
      const resumeValue: any = interrupt({
        kind: 'EXAM_ANALYSIS',
        draftBody: state.draftBody,
        facts: state.facts,
        limitations: state.limitations,
        ask: '请审阅并编辑讲评草稿。确认后生成已确认草稿；不会自动修改成绩、发布报告或写入正式业务记录。'
      });
      const decision: 'APPROVED' | 'REJECTED' = resumeValue?.decision === 'APPROVED' ? 'APPROVED' : 'REJECTED';
      const editedBody = typeof resumeValue?.editedBody === 'string' && resumeValue.editedBody.trim() ? resumeValue.editedBody : state.draftBody;
      return {
        reviewDecision: decision,
        reviewNote: typeof resumeValue?.note === 'string' ? resumeValue.note.slice(0, 500) : '',
        draftBody: editedBody,
        steps: [...state.steps, { key: 'teacherReview', label: decision === 'APPROVED' ? '教师已确认草稿' : '教师已拒绝草稿', status: 'DONE' as const, detail: typeof resumeValue?.note === 'string' ? resumeValue.note.slice(0, 120) : '' }]
      };
    };

    return new StateGraph(examState)
      .addNode('dataCheck', dataCheck)
      .addNode('classCompare', classCompare)
      .addNode('questions', questions)
      .addNode('composeDraft', composeDraft)
      .addNode('teacherReview', teacherReview)
      .addEdge(START, 'dataCheck')
      .addEdge('dataCheck', 'classCompare')
      .addEdge('classCompare', 'questions')
      .addEdge('questions', 'composeDraft')
      .addEdge('composeDraft', 'teacherReview')
      .addEdge('teacherReview', END)
      .compile({ checkpointer: this.saver });
  }

  private buildFollowupGraph(): any {
    const collect = async (state: any) => {
      const steps: DiagnosticStep[] = [...state.steps];
      const facts: DiagnosticFact[] = [...state.facts];
      const limitations: string[] = [...state.limitations];
      try {
        const fu = await this.callTool('get_followup_summary', {
          ...(state.studentId ? { studentId: state.studentId } : {}),
          ...(state.classId ? { classId: state.classId } : {}),
          ...(state.examId ? { examId: state.examId } : {})
        }, state.classId, state.dataRevision);
        const active = fu.rows.filter((r) => ['OPEN', 'REVIEW'].includes(String(r.state || '')));
        facts.push({ key: 'followups', label: '教学跟进概况', value: `返回 ${fu.totalCount} 条跟进记录，其中进行中/待复查 ${active.length} 条（不展示个人原因文本）` });
        if (!fu.rows.length) limitations.push('当前范围内没有教师正式跟进记录；可先建立或选择跟进。');
        steps.push({ key: 'followups', label: '读取历史教学跟进与状态', status: 'DONE' });
      } catch (err) {
        if (err instanceof AppError && err.code === 'STALE_REVISION') throw err;
        limitations.push(`跟进读取失败：${err instanceof Error ? err.message : String(err)}`);
        steps.push({ key: 'followups', label: '读取历史教学跟进与状态', status: 'FAILED' });
      }
      if (state.studentId) {
        try {
          const tr = await this.callTool('get_student_trend', { studentId: state.studentId, metricKey: 'subject:history:raw', ...(state.examId ? { examIds: [state.examId] } : {}) }, state.classId, state.dataRevision);
          const last = tr.rows[tr.rows.length - 1];
          if (last) {
            facts.push({ key: 'trend_latest', label: '学生最近历史成绩（同口径）', value: `${String(last.examName || last.examId || '最近考试')}：原始分 ${fmt(last.pointsU !== null && last.pointsU !== undefined ? Number(last.pointsU) / 10000 : null, 2)}，得分率 ${last.scoreRate !== null && last.scoreRate !== undefined ? `${fmt(last.scoreRate, 1)}%` : '满分待确认'}，状态 ${String(last.valueStatus || '—')}` });
          } else {
            limitations.push('该学生暂无有效历史成绩趋势记录（缺考/未扫描不补 0）。');
          }
          steps.push({ key: 'studentTrend', label: '读取学生历史趋势与复查基线', status: 'DONE' });
        } catch (err) {
          if (err instanceof AppError && err.code === 'STALE_REVISION') throw err;
          limitations.push(`学生历史趋势读取失败：${err instanceof Error ? err.message : String(err)}`);
          steps.push({ key: 'studentTrend', label: '读取学生历史趋势与复查基线', status: 'FAILED' });
        }
      } else {
        limitations.push('未指定学生，本稿仅做班级层面复查建议；个体复查请在学生档案中发起。');
      }
      return { steps, facts, limitations };
    };
    const composeDraft = async (state: any) => ({
      draftBody: makeDraft('上次教学行动复查建议草稿（待教师审核）', state.facts, state.limitations, 'FOLLOWUP_REVIEW'),
      steps: [...state.steps, { key: 'composeDraft', label: '生成跟进复查建议草稿', status: 'DONE' as const }]
    });
    const teacherReview = async (state: any) => {
      const resumeValue: any = interrupt({
        kind: 'FOLLOWUP_REVIEW',
        draftBody: state.draftBody,
        facts: state.facts,
        limitations: state.limitations,
        ask: '请审阅复查建议。确认后可选择生成正式教学跟进/复查记录；系统不会自动关闭原跟进或修改成绩。'
      });
      const decision: 'APPROVED' | 'REJECTED' = resumeValue?.decision === 'APPROVED' ? 'APPROVED' : 'REJECTED';
      const editedBody = typeof resumeValue?.editedBody === 'string' && resumeValue.editedBody.trim() ? resumeValue.editedBody : state.draftBody;
      return {
        reviewDecision: decision,
        reviewNote: typeof resumeValue?.note === 'string' ? resumeValue.note.slice(0, 500) : '',
        draftBody: editedBody,
        steps: [...state.steps, { key: 'teacherReview', label: decision === 'APPROVED' ? '教师已确认复查建议' : '教师已拒绝复查建议', status: 'DONE' as const, detail: typeof resumeValue?.note === 'string' ? resumeValue.note.slice(0, 120) : '' }]
      };
    };
    return new StateGraph(followupState)
      .addNode('collect', collect)
      .addNode('composeDraft', composeDraft)
      .addNode('teacherReview', teacherReview)
      .addEdge(START, 'collect')
      .addEdge('collect', 'composeDraft')
      .addEdge('composeDraft', 'teacherReview')
      .addEdge('teacherReview', END)
      .compile({ checkpointer: this.saver });
  }

  private rowToDto(row: any): DiagnosticTaskDTO {
    const parse = (t: unknown, fb: any) => { try { return JSON.parse(String(t || '')); } catch { return fb; } };
    const ctx = parse(row.context_json, {});
    return {
      id: row.id, kind: row.kind, title: row.title, status: row.status,
      createdAt: row.created_at, updatedAt: row.updated_at,
      dataRevision: Number(ctx.dataRevision ?? 0),
      context: ctx,
      steps: parse(row.steps_json, []),
      facts: parse(row.facts_json, []),
      limitations: parse(row.limitations_json, []),
      draftBody: String(row.draft_body || ''),
      reviewDecision: row.review_decision || null,
      reviewNote: String(row.review_note || ''),
      followupId: row.followup_id || null,
      error: row.error || null,
      ...(row.draft_id ? { draftId: String(row.draft_id) } : {})
    };
  }

  private persist(taskId: string, patch: { status?: string; values?: any; error?: string | null; followupId?: string | null; draftId?: string | null }): void {
    const now = new Date().toISOString();
    const sets: string[] = ['updated_at=?'];
    const params: unknown[] = [now];
    if (patch.status) { sets.push('status=?'); params.push(patch.status); }
    if (patch.error !== undefined) { sets.push('error=?'); params.push(patch.error); }
    if (patch.followupId !== undefined) { sets.push('followup_id=?'); params.push(patch.followupId); }
    if (patch.draftId !== undefined) { sets.push('draft_id=?'); params.push(patch.draftId); }
    const v = patch.values;
    if (v) {
      if (Array.isArray(v.steps)) { sets.push('steps_json=?'); params.push(JSON.stringify(v.steps)); }
      if (Array.isArray(v.facts)) { sets.push('facts_json=?'); params.push(JSON.stringify(v.facts)); }
      if (Array.isArray(v.limitations)) { sets.push('limitations_json=?'); params.push(JSON.stringify(v.limitations)); }
      if (typeof v.draftBody === 'string') { sets.push('draft_body=?'); params.push(v.draftBody); }
      if (v.reviewDecision !== undefined && v.reviewDecision !== null) { sets.push('review_decision=?'); params.push(v.reviewDecision); }
      if (typeof v.reviewNote === 'string') { sets.push('review_note=?'); params.push(v.reviewNote); }
    }
    params.push(taskId);
    this.db.prepare(`UPDATE ai_diagnostic_task SET ${sets.join(', ')} WHERE id=?`).run(...params);
  }

  private getRow(taskId: string): any {
    const row = this.db.prepare('SELECT * FROM ai_diagnostic_task WHERE id=?').get(taskId);
    if (!row) throw new AppError('NOT_FOUND', '诊断任务不存在或已清理');
    return row;
  }

  getTask(taskId: string): DiagnosticTaskDTO {
    return this.rowToDto(this.getRow(taskId));
  }

  listTasks(options?: { limit?: number }): DiagnosticTaskDTO[] {
    const limit = Math.min(Math.max(Number(options?.limit) || 20, 1), 100);
    const rows = this.db.prepare('SELECT * FROM ai_diagnostic_task ORDER BY created_at DESC, id DESC LIMIT ?').all(limit) as any[];
    return rows.map((r) => this.rowToDto(r));
  }

  private async startWithGraph(kind: DiagnosticKind, title: string, context: Record<string, unknown>, graph: any, initialState: Record<string, unknown>): Promise<DiagnosticTaskDTO> {
    const id = `diag_${createHash('sha256').update(`${kind}|${Date.now()}|${Math.random()}`).digest('hex').slice(0, 16)}`;
    const threadId = `thread_${id}`;
    const now = new Date().toISOString();
    const dataRevision = Number(context.dataRevision);
    this.db.prepare(`INSERT INTO ai_diagnostic_task(id, thread_id, kind, title, status, context_json, created_at, updated_at) VALUES(?,?,?,?,?,?,?,?)`)
      .run(id, threadId, kind, title, 'RUNNING', JSON.stringify(context), now, now);
    try {
      const result: any = await graph.invoke({ ...initialState, dataRevision }, { configurable: { thread_id: threadId } });
      const interrupted = Array.isArray(result?.__interrupt__) && result.__interrupt__.length > 0;
      const values = result || {};
      const status: DiagnosticStatus = interrupted ? 'AWAITING_REVIEW' : (values.reviewDecision === 'APPROVED' ? 'APPROVED' : values.reviewDecision === 'REJECTED' ? 'REJECTED' : 'FAILED');
      this.persist(id, { status, values });
      return this.getTask(id);
    } catch (err) {
      const code = err instanceof AppError ? err.code : 'IO_ERROR';
      const message = err instanceof Error ? err.message : String(err);
      this.persist(id, { status: code === 'STALE_REVISION' ? 'STALE' : 'FAILED', error: message.slice(0, 500) });
      throw err;
    }
  }

  async startExamAnalysis(input: { examId: string; baselineExamId?: string | null; classId?: string | null; title?: string; dataRevision?: number }): Promise<DiagnosticTaskDTO> {
    if (!input?.examId) throw new AppError('INVALID_ARGUMENT', '缺少 examId');
    const freshRevision = Number(await this.bridge.getDataRevision());
    if (input.dataRevision !== undefined && Number(input.dataRevision) !== freshRevision) {
      throw new AppError('STALE_REVISION', '数据版本已更新，请重新开始诊断任务');
    }
    const context = { kind: 'EXAM_ANALYSIS', examId: input.examId, baselineExamId: input.baselineExamId || null, classId: input.classId || null, dataRevision: freshRevision };
    return this.startWithGraph('EXAM_ANALYSIS', input.title || '本次历史考试讲评草稿', context, this.examGraph, {
      examId: input.examId, baselineExamId: input.baselineExamId || null, classId: input.classId || null
    });
  }

  async startFollowupReview(input: { studentId?: string | null; classId?: string | null; examId?: string | null; title?: string; dataRevision?: number }): Promise<DiagnosticTaskDTO> {
    const freshRevision = Number(await this.bridge.getDataRevision());
    if (input.dataRevision !== undefined && Number(input.dataRevision) !== freshRevision) {
      throw new AppError('STALE_REVISION', '数据版本已更新，请重新开始诊断任务');
    }
    const context = { kind: 'FOLLOWUP_REVIEW', studentId: input.studentId || null, classId: input.classId || null, examId: input.examId || null, dataRevision: freshRevision };
    return this.startWithGraph('FOLLOWUP_REVIEW', input.title || '上次教学行动复查建议草稿', context, this.followupGraph, {
      studentId: input.studentId || null, classId: input.classId || null, examId: input.examId || null
    });
  }

  async resumeTask(input: { taskId: string; decision: 'APPROVED' | 'REJECTED'; note?: string; editedBody?: string; createFollowup?: boolean }): Promise<DiagnosticTaskDTO> {
    if (!input?.taskId) throw new AppError('INVALID_ARGUMENT', '缺少 taskId');
    if (!['APPROVED', 'REJECTED'].includes(input.decision)) throw new AppError('INVALID_ARGUMENT', 'decision 仅支持 APPROVED 或 REJECTED');
    const row = this.getRow(input.taskId);
    const dto = this.rowToDto(row);
    if (dto.status === 'APPROVED' && input.decision === 'APPROVED') return dto; // idempotent repeated confirm
    if (dto.status !== 'AWAITING_REVIEW') throw new AppError('CONFLICT', `任务当前状态 ${dto.status} 不可审核（仅等待审核的任务可确认或拒绝）`);
    const currentRevision = Number(await this.bridge.getDataRevision());
    if (currentRevision !== dto.dataRevision) {
      this.persist(input.taskId, { status: 'STALE', error: '数据版本已更新，任务暂停；请重新开始任务以基于最新数据查询与授权。' });
      throw new AppError('STALE_REVISION', '数据版本已更新，任务暂停，请重新开始任务');
    }
    const graph = dto.kind === 'EXAM_ANALYSIS' ? this.examGraph : this.followupGraph;
    const config = { configurable: { thread_id: row.thread_id } };
    try {
      const result: any = await graph.invoke(new Command({ resume: { decision: input.decision, note: input.note || '', editedBody: input.editedBody } }), config);
      const values = result || {};
      if (input.decision === 'REJECTED') {
        this.persist(input.taskId, { status: 'REJECTED', values });
        return this.getTask(input.taskId);
      }
      // APPROVED: save an idempotent CONFIRMED local draft (never edits grades or formal followups implicitly).
      const draftId = `diag_draft_${input.taskId}`;
      const draftBody = String(values.draftBody || dto.draftBody || '');
      const existing = await this.bridge.listDrafts({}).catch(() => []);
      const already = Array.isArray(existing) && existing.some((d: any) => String(d.id || d.draftId || '') === draftId);
      if (!already) {
        await this.bridge.saveDraft({
          id: draftId, sessionId: null, draftKind: dto.kind === 'FOLLOWUP_REVIEW' ? 'FOLLOWUP' : 'REPORT',
          body: draftBody, evidenceIdsJson: JSON.stringify(dto.facts.map((f) => f.key)), state: 'CONFIRMED'
        });
      } else {
        await this.bridge.updateDraft(draftId, { body: draftBody, state: 'CONFIRMED' });
      }
      let followupId: string | null = dto.followupId || null;
      if (dto.kind === 'FOLLOWUP_REVIEW' && input.createFollowup && !followupId && this.bridge.createConfirmedFollowup) {
        const ctx = dto.context as Record<string, any>;
        const created = await this.bridge.createConfirmedFollowup({
          studentId: String(ctx.studentId || ''),
          classId: ctx.classId || null,
          examId: ctx.examId || null,
          baselineExamId: ctx.examId || null,
          metricRef: 'subject:history:raw',
          reason: draftBody.slice(0, 900),
          source: 'AI_DRAFT_CONFIRMED',
          idempotencyKey: `diag_${input.taskId}`
        });
        followupId = created?.id || null;
      }
      this.persist(input.taskId, { status: 'APPROVED', values: { ...values, draftBody }, followupId, draftId });
      return this.getTask(input.taskId);
    } catch (err) {
      if (err instanceof AppError && err.code === 'STALE_REVISION') {
        this.persist(input.taskId, { status: 'STALE', error: err.message });
        throw err;
      }
      const msg = err instanceof Error ? err.message : String(err);
      this.persist(input.taskId, { error: msg.slice(0, 500) });
      throw err;
    }
  }

  cancelTask(taskId: string): DiagnosticTaskDTO {
    const dto = this.getTask(taskId);
    if (dto.status === 'APPROVED') throw new AppError('CONFLICT', '已确认的任务不能取消');
    this.persist(taskId, { status: 'CANCELLED', error: '教师取消任务' });
    return this.getTask(taskId);
  }

  async clearTasks(): Promise<{ deleted: number }> {
    const rows = this.db.prepare('SELECT thread_id FROM ai_diagnostic_task').all() as Array<{ thread_id: string }>;
    for (const r of rows) {
      try { await (this.saver as any).deleteThread(r.thread_id); } catch { /* best-effort checkpoint cleanup */ }
    }
    const res = this.db.prepare('DELETE FROM ai_diagnostic_task').run();
    return { deleted: Number(res.changes || 0) };
  }
}
