import { AppError, METRIC_VERSION, POINTS_UNIT, nowIso, type WriteGuard } from '../../shared/contracts/common';
import type { AnalysisScope, AttentionRule } from '../../shared/contracts/analysis';
import {
  HISTORY_RAW_METRIC, HISTORY_SUBJECT, HISTORY_SUBJECT_NAME, isHistoryMetricCode, historyMetricBase, historyMetricKey,
  validateHistoryScope,
  type HistoryCompareResult, type HistoryDashboardDTO, type HistoryDashboardTodo, type HistoryExamOverviewDTO,
  type HistoryExamSummary, type HistoryScope, type HistoryStudentTimelineDTO, type HistoryTimelineRecord
} from '../../shared/history-domain';
import type { ServiceContext } from './context';
import { getAttentionList, getClassStats, getCohortComparison, getStudentProfile, compareExams } from './analysis';
import { getQuestionAnalysis } from './questions';
import { listStudents } from './students';

type Row = Record<string, any>;

function qall(ctx: ServiceContext, sql: string, ...params: unknown[]): Row[] {
  return ctx.dbm.db.prepare(sql).all(...params) as Row[];
}
function qget(ctx: ServiceContext, sql: string, ...params: unknown[]): Row | undefined {
  return ctx.dbm.db.prepare(sql).get(...params) as Row | undefined;
}
function round(v: number | null | undefined, digits = 1): number | null {
  if (v === null || v === undefined || !Number.isFinite(v)) return null;
  const f = 10 ** digits;
  return Math.round(v * f) / f;
}

export const HISTORY_DEFAULT_ATTENTION_RULES: AttentionRule[] = [
  {
    id: 'history-rate-drop', name: '历史得分率明显下降（同口径）', enabled: true, metricFamily: 'SCORE_RATE',
    baselineSelector: 'PREVIOUS_COMPARABLE', threshold: 5, direction: 'DECLINE', minComparables: 2, requireComparable: true, subjectCode: HISTORY_SUBJECT
  },
  {
    id: 'history-rank-drop', name: '历史校排名明显下降（同口径）', enabled: true, metricFamily: 'RANK',
    baselineSelector: 'PREVIOUS_COMPARABLE', threshold: 15, direction: 'DECLINE', minComparables: 2, requireComparable: true, rankScope: 'SCHOOL', subjectCode: HISTORY_SUBJECT
  },
  {
    id: 'history-type-low', name: '历史已确认题型持续低得分', enabled: true, metricFamily: 'ITEM_RATE',
    baselineSelector: 'PREVIOUS_COMPARABLE', threshold: 60, direction: 'BELOW', minComparables: 2, requireComparable: true, subjectCode: HISTORY_SUBJECT
  }
];

function normalizeHistoryRule(raw: Row): AttentionRule | null {
  if (!raw || typeof raw !== 'object' || typeof raw.id !== 'string' || !raw.id.trim()) return null;
  const family = ['RANK', 'SCORE_RATE', 'POINTS', 'ITEM_RATE'].includes(raw.metricFamily) ? raw.metricFamily : 'SCORE_RATE';
  const selector = ['PREVIOUS_COMPARABLE', 'ALL_PREVIOUS', 'FIRST_BASELINE'].includes(raw.baselineSelector) ? raw.baselineSelector : 'PREVIOUS_COMPARABLE';
  const direction = ['DECLINE', 'BELOW'].includes(raw.direction) ? raw.direction : 'DECLINE';
  return {
    id: raw.id.trim(),
    name: typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim() : raw.id,
    enabled: raw.enabled !== false,
    metricFamily: family,
    baselineSelector: selector,
    threshold: typeof raw.threshold === 'number' && Number.isFinite(raw.threshold) ? raw.threshold : 5,
    direction,
    minComparables: Number.isInteger(raw.minComparables) && raw.minComparables >= 2 ? raw.minComparables : 2,
    requireComparable: raw.requireComparable !== undefined ? Boolean(raw.requireComparable) : true,
    ...(raw.rankScope ? { rankScope: raw.rankScope } : {}),
    ...(raw.scoreBasis ? { scoreBasis: raw.scoreBasis } : {}),
    subjectCode: HISTORY_SUBJECT,
    ...(typeof raw.tagId === 'string' && raw.tagId ? { tagId: raw.tagId } : {})
  };
}

export function getHistoryAttentionRules(ctx: ServiceContext): AttentionRule[] {
  const row = qget(ctx, "SELECT value_json FROM app_setting WHERE key='history.attention.rules'");
  if (!row) return HISTORY_DEFAULT_ATTENTION_RULES.slice();
  try {
    const parsed = JSON.parse(String(row.value_json));
    if (!Array.isArray(parsed)) return HISTORY_DEFAULT_ATTENTION_RULES.slice();
    const rules = parsed.map((r) => normalizeHistoryRule(r as Row)).filter(Boolean) as AttentionRule[];
    return rules.length ? rules : HISTORY_DEFAULT_ATTENTION_RULES.slice();
  } catch {
    return HISTORY_DEFAULT_ATTENTION_RULES.slice();
  }
}

export function getHistoryAttentionRulesPayload(ctx: ServiceContext): { items: AttentionRule[]; dataRevision: number; legacyRules: AttentionRule[] } {
  const legacy = qget(ctx, "SELECT value_json FROM app_setting WHERE key='attention.rules'");
  let legacyRules: AttentionRule[] = [];
  if (legacy) {
    try {
      const parsed = JSON.parse(String(legacy.value_json));
      legacyRules = Array.isArray(parsed) ? parsed.map((r) => r as AttentionRule) : [];
    } catch { legacyRules = []; }
  } else {
    legacyRules = [
      { id: 'rank-drop-15', name: '校排名明显下降（同口径）', enabled: true, metricFamily: 'RANK', baselineSelector: 'PREVIOUS_COMPARABLE', threshold: 15, direction: 'DECLINE', minComparables: 2, requireComparable: true, rankScope: 'SCHOOL' },
      { id: 'rate-drop', name: '得分率明显下降（同口径）', enabled: true, metricFamily: 'SCORE_RATE', baselineSelector: 'PREVIOUS_COMPARABLE', threshold: 5, direction: 'DECLINE', minComparables: 2, requireComparable: true },
      { id: 'type-low', name: '已确认基础题型持续低得分', enabled: true, metricFamily: 'ITEM_RATE', baselineSelector: 'PREVIOUS_COMPARABLE', threshold: 60, direction: 'BELOW', minComparables: 2, requireComparable: true }
    ];
  }
  return { items: getHistoryAttentionRules(ctx), dataRevision: ctx.dbm.getDataRevision(), legacyRules };
}

export function setHistoryAttentionRules(ctx: ServiceContext, input: { rules: AttentionRule[]; guard: WriteGuard }): { rules: AttentionRule[]; dataRevision: number } {
  if (!Array.isArray(input?.rules)) throw new AppError('INVALID_ARGUMENT', 'rules 必须是数组');
  const normalized = input.rules.map((r) => normalizeHistoryRule(r as unknown as Row));
  if (normalized.some((r) => !r)) throw new AppError('INVALID_ARGUMENT', '历史关注规则格式不合法');
  const ids = new Set<string>();
  for (const r of normalized) {
    if (ids.has(r!.id)) throw new AppError('INVALID_ARGUMENT', `规则 ID 重复：${r!.id}`);
    ids.add(r!.id);
  }
  if (!input.guard || !Number.isInteger(input.guard.expectedRevision)) throw new AppError('INVALID_ARGUMENT', '缺少 expectedRevision');
  const res = ctx.dbm.transact(input.guard.expectedRevision, 'MANUAL', input.guard.reason || '更新历史关注规则', (tx) => {
    const existing = tx.db.prepare('SELECT * FROM app_setting WHERE key=?').get('history.attention.rules') as Row | undefined;
    const ts = nowIso();
    const value = JSON.stringify(normalized);
    if (existing) {
      tx.updateRow('app_setting', 'history.attention.rules', { value_json: value, revision: tx.nextRevision, updated_at: ts });
      const after = tx.db.prepare('SELECT * FROM app_setting WHERE key=?').get('history.attention.rules');
      tx.record({ entityType: 'app_setting', entityId: 'history.attention.rules', operation: 'UPDATE', before: existing, after, beforeRevision: existing.revision });
    } else {
      const row = { key: 'history.attention.rules', value_json: value, revision: tx.nextRevision, created_at: ts, updated_at: ts };
      tx.insertRow('app_setting', row);
      tx.record({ entityType: 'app_setting', entityId: 'history.attention.rules', operation: 'INSERT', before: null, after: row });
    }
    return true;
  });
  if (res.changed && typeof ctx.emitProgress === 'function') {
    // mutation notice is handled by IPC revision broadcast through worker host
    try { (ctx as unknown as { onMutated?: (rev: number, reason: string) => void }).onMutated?.(res.dataRevision, '历史关注规则已更新'); } catch { /* non-fatal */ }
  }
  return { rules: normalized as AttentionRule[], dataRevision: res.dataRevision };
}

function resolveScope(ctx: ServiceContext, rawScope: unknown): HistoryScope {
  const exists = {
    classExists: (id: string) => Boolean(qget(ctx, 'SELECT 1 AS x FROM class WHERE id=?', id)),
    examExists: (id: string) => Boolean(qget(ctx, 'SELECT 1 AS x FROM exam WHERE id=?', id)),
    studentExists: (id: string) => Boolean(qget(ctx, 'SELECT 1 AS x FROM student WHERE id=?', id))
  };
  const v = validateHistoryScope(rawScope, { workspaceId: ctx.dbm.workspaceId, ...exists });
  if (!v.ok || !v.scope) {
    const first = v.issues[0];
    if (first?.code === 'WORKSPACE_MISMATCH') throw new AppError('NOT_AUTHORIZED', first.message);
    if (first?.code === 'MISSING_CLASS' || first?.code === 'MISSING_EXAM' || first?.code === 'MISSING_STUDENT') throw new AppError('NOT_FOUND', first.message);
    throw new AppError('INVALID_ARGUMENT', first?.message || '历史范围参数不合法');
  }
  if (!isHistoryMetricCode(v.scope.metricCode)) throw new AppError('INVALID_ARGUMENT', '仅接受历史学科指标');
  return v.scope;
}

function loadHistoryMetrics(ctx: ServiceContext, examId: string): Row[] {
  return qall(ctx, `
    SELECT sm.*, es.subject_code, es.max_raw_u AS subject_max_raw_u
    FROM score_metric sm LEFT JOIN exam_subject es ON es.id=sm.exam_subject_id AND es.exam_id=sm.exam_id
    WHERE sm.exam_id=? AND (es.subject_code=? OR sm.metric_code LIKE 'subject:history:%')
    ORDER BY CASE WHEN sm.metric_code=? THEN 0 WHEN sm.score_basis='RAW' THEN 1 ELSE 2 END, sm.metric_code ASC`,
    examId, HISTORY_SUBJECT, HISTORY_RAW_METRIC);
}

function examHasHistorySubject(ctx: ServiceContext, examId: string): boolean {
  return Boolean(
    qget(ctx, 'SELECT 1 AS x FROM exam_subject WHERE exam_id=? AND subject_code=? LIMIT 1', examId, HISTORY_SUBJECT)
    || qget(ctx, "SELECT 1 AS x FROM score_metric WHERE exam_id=? AND metric_code LIKE 'subject:history:%' LIMIT 1", examId)
  );
}

function metricMaxU(m: Row | null | undefined): number | null {
  if (!m) return null;
  const v = m.max_u ?? m.subject_max_raw_u ?? null;
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : null;
}

function metricValidCount(ctx: ServiceContext, metricId: string, classId?: string | null): number {
  const cls = classId ? ' AND p.historical_class_id=?' : '';
  const params: unknown[] = classId ? [metricId, classId] : [metricId];
  const r = qget(ctx, `SELECT COUNT(*) AS c FROM score_fact sf JOIN participant p ON p.id=sf.participant_id
    WHERE sf.metric_id=? AND sf.active=1 AND sf.value_status='VALID' AND sf.quality<>'CONFLICT'${cls}`, ...params);
  return Number(r?.c || 0);
}

function pickPrimaryMetric(ctx: ServiceContext, metrics: Row[], classId?: string | null): Row | undefined {
  if (!metrics.length) return undefined;
  const raw = metrics.filter((m) => m.metric_code === HISTORY_RAW_METRIC);
  for (const m of raw) if (metricValidCount(ctx, m.id, classId) > 0) return m;
  for (const m of metrics) if (metricValidCount(ctx, m.id, classId) > 0) return m;
  return raw[0] || metrics[0];
}

interface Attendance { valid: number; absent: number; notSelected: number; unknown: number; expected: number; conflict: number; unverified: number }

function attendanceFor(ctx: ServiceContext, examId: string, metricId: string | null, classId?: string | null): Attendance {
  if (!metricId) {
    const cls = classId ? ' AND historical_class_id=?' : '';
    const params: unknown[] = classId ? [examId, classId] : [examId];
    const rows = qall(ctx, `SELECT participation_state FROM participant WHERE exam_id=?${cls}`, ...params);
    let absent = 0; let notSelected = 0;
    for (const r of rows) {
      if (r.participation_state === 'ABSENT') absent++;
      else if (r.participation_state === 'NOT_SELECTED') notSelected++;
    }
    return { valid: 0, absent, notSelected, unknown: Math.max(0, rows.length - absent - notSelected), expected: rows.length, conflict: 0, unverified: 0 };
  }
  const cls = classId ? ' AND p.historical_class_id=?' : '';
  const params: unknown[] = classId ? [metricId, examId, classId] : [metricId, examId];
  const rows = qall(ctx, `
    SELECT p.participation_state, sf.value_status, sf.quality, sf.points_u
    FROM participant p LEFT JOIN score_fact sf ON sf.participant_id=p.id AND sf.metric_id=? AND sf.active=1
    WHERE p.exam_id=?${cls}`, ...params);
  let valid = 0; let absent = 0; let notSelected = 0; let conflict = 0; let unverified = 0; let unknown = 0;
  for (const r of rows) {
    const state = r.participation_state;
    const vs = r.value_status;
    const conflictFact = vs && r.quality === 'CONFLICT';
    if (conflictFact) { conflict++; unknown++; continue; }
    const isValid = vs === 'VALID' && r.points_u !== null && r.points_u !== undefined && r.quality !== 'CONFLICT';
    if (isValid) {
      valid++;
      if (r.quality === 'UNVERIFIED') unverified++;
    } else if (vs === 'ABSENT' || state === 'ABSENT') absent++;
    else if (vs === 'NOT_SELECTED' || state === 'NOT_SELECTED') notSelected++;
    else unknown++;
  }
  return { valid, absent, notSelected, unknown, expected: rows.length, conflict, unverified };
}

function questionStatsFor(ctx: ServiceContext, examId: string, classId?: string | null): { questionCount: number; status: 'NONE' | 'PARTIAL' | 'COMPLETE'; validQuestionScoreParticipants: number } {
  const es = qget(ctx, 'SELECT id FROM exam_subject WHERE exam_id=? AND subject_code=?', examId, HISTORY_SUBJECT);
  if (!es) return { questionCount: 0, status: 'NONE', validQuestionScoreParticipants: 0 };
  const countRow = qget(ctx, `SELECT COUNT(*) AS c FROM question q
    WHERE q.exam_subject_id=? AND q.active=1 AND q.node_kind='LEAF' AND q.count_in_total=1`, es.id);
  const questionCount = Number(countRow?.c || 0);
  if (questionCount === 0) return { questionCount: 0, status: 'NONE', validQuestionScoreParticipants: 0 };
  const cls = classId ? ' AND p.historical_class_id=?' : '';
  const params: unknown[] = classId ? [es.id, classId] : [es.id];
  const row = qget(ctx, `SELECT COUNT(DISTINCT qs.participant_id) AS c FROM question_score qs
    JOIN question q ON q.id=qs.question_id JOIN participant p ON p.id=qs.participant_id
    WHERE q.exam_subject_id=? AND q.active=1 AND q.node_kind='LEAF' AND q.count_in_total=1
      AND qs.active=1 AND qs.status='VALID' AND qs.quality<>'CONFLICT'${cls}`, ...params);
  const n = Number(row?.c || 0);
  return { questionCount, status: n > 0 ? 'COMPLETE' : 'PARTIAL', validQuestionScoreParticipants: n };
}

function tagStatsFor(ctx: ServiceContext, examId: string): { confirmedType: number; confirmedKnowledge: number; proposed: number } {
  const row = qget(ctx, `SELECT
      SUM(CASE WHEN t.namespace='QUESTION_TYPE' AND qt.status='CONFIRMED' THEN 1 ELSE 0 END) AS type_confirmed,
      SUM(CASE WHEN t.namespace='KNOWLEDGE' AND qt.status='CONFIRMED' THEN 1 ELSE 0 END) AS knowledge_confirmed,
      SUM(CASE WHEN qt.status='PROPOSED' THEN 1 ELSE 0 END) AS proposed
    FROM question_tag qt JOIN question q ON q.id=qt.question_id JOIN exam_subject es ON es.id=q.exam_subject_id
    JOIN tag t ON t.id=qt.tag_id
    WHERE es.exam_id=? AND es.subject_code=? AND q.active=1 AND qt.active=1`, examId, HISTORY_SUBJECT);
  return {
    confirmedType: Number(row?.type_confirmed || 0),
    confirmedKnowledge: Number(row?.knowledge_confirmed || 0),
    proposed: Number(row?.proposed || 0)
  };
}

function rankAvailableFor(ctx: ServiceContext, metricId: string | null): boolean {
  if (!metricId) return false;
  return Boolean(qget(ctx, `SELECT 1 AS x FROM rank_fact rf JOIN score_fact sf ON sf.id=rf.score_fact_id
    WHERE sf.metric_id=? AND sf.active=1 AND rf.active=1 AND rf.status='VALID' LIMIT 1`, metricId));
}

function practiceFor(ctx: ServiceContext, examId: string, metricId: string | null, classId?: string | null, _validCount = 0): HistoryDashboardDTO['practice'] {
  const q = questionStatsFor(ctx, examId, classId);
  const t = tagStatsFor(ctx, examId);
  const att = attendanceFor(ctx, examId, metricId, classId);
  const expected = Math.max(att.expected, 0);
  return {
    questionCount: q.questionCount,
    questionStatus: q.status,
    confirmedTypeTags: t.confirmedType,
    confirmedKnowledgeTags: t.confirmedKnowledge,
    rankAvailable: rankAvailableFor(ctx, metricId),
    coverage: {
      score: { available: att.valid, expected, complete: expected > 0 && att.valid >= expected },
      rank: { available: 0, expected, status: 'NONE' },
      questions: { status: q.status },
      tags: { confirmedType: t.confirmedType, confirmedKnowledge: t.confirmedKnowledge, proposed: t.proposed }
    }
  };
}

function historyExamRows(ctx: ServiceContext, opts: { classId?: string | null; includeArchived?: boolean; search?: string } = {}): Row[] {
  // V2 active 历史考试只显示 ACTIVE；导入流程中自动创建的草稿考试（DRAFT）在提交前不可见。
  const where: string[] = ["e.status = 'ACTIVE'"];
  const params: unknown[] = [];
  if (opts.includeArchived) where[0] = '1=1';
  if (opts.search && opts.search.trim()) {
    where.push("instr(lower(e.name), lower(?)) > 0");
    params.push(opts.search.trim());
  }
  return qall(ctx, `SELECT e.* FROM exam e WHERE ${where.join(' AND ')} ORDER BY e.exam_date DESC, e.id DESC`, ...params);
}

function summarizeExam(ctx: ServiceContext, exam: Row, classId?: string | null): HistoryExamSummary {
  const hasSubject = examHasHistorySubject(ctx, exam.id);
  const metrics = loadHistoryMetrics(ctx, exam.id);
  const primary = pickPrimaryMetric(ctx, metrics, classId);
  const att = attendanceFor(ctx, exam.id, primary?.id || null, classId);
  const q = questionStatsFor(ctx, exam.id, classId);
  const maxU = metricMaxU(primary);
  return {
    id: exam.id,
    name: exam.name,
    examDate: exam.exam_date,
    examType: exam.exam_type,
    status: exam.status,
    hasHistorySubject: hasSubject,
    hasHistoryScores: att.valid > 0,
    metricCode: primary?.metric_code || null,
    metricBasis: primary?.score_basis || null,
    maxU,
    maxPoints: maxU ? maxU / POINTS_UNIT : null,
    maxConfirmed: Boolean(maxU),
    validCount: att.valid,
    absentCount: att.absent,
    participantCount: att.expected,
    expectedCount: att.expected,
    unknownCount: att.unknown,
    questionStatus: q.status,
    questionCount: q.questionCount,
    rankAvailable: rankAvailableFor(ctx, primary?.id || null),
    revision: Number(exam.revision || 0)
  };
}

export function historyExamList(ctx: ServiceContext, input?: { classId?: string; includeArchived?: boolean; search?: string }): { items: HistoryExamSummary[]; total: number; dataRevision: number; latestHistoryExamId: string | null } {
  if (input?.classId && !qget(ctx, 'SELECT 1 AS x FROM class WHERE id=?', input.classId)) throw new AppError('NOT_FOUND', '班级不存在');
  const rows = historyExamRows(ctx, input || {});
  const items = rows.slice(0, 200).map((e) => summarizeExam(ctx, e, input?.classId || null));
  return {
    items,
    total: items.length,
    dataRevision: ctx.dbm.getDataRevision(),
    latestHistoryExamId: items.find((i) => i.hasHistoryScores)?.id || null
  };
}

function findBaselineExam(ctx: ServiceContext, currentExam: Row, metricBase: string, classId: string | null, explicitBaselineId?: string | null): Row | null {
  if (explicitBaselineId) {
    const b = qget(ctx, 'SELECT * FROM exam WHERE id=?', explicitBaselineId);
    if (!b) throw new AppError('NOT_FOUND', '基线考试不存在');
    if (b.id === currentExam.id) throw new AppError('INVALID_ARGUMENT', '基线与当前考试不能相同');
    if (!loadHistoryMetrics(ctx, b.id).length) throw new AppError('INVALID_ARGUMENT', '基线考试没有历史学科数据');
    return b;
  }
  const rows = historyExamRows(ctx, {});
  for (const e of rows) {
    if (e.id === currentExam.id) continue;
    const earlier = e.exam_date < currentExam.exam_date || (e.exam_date === currentExam.exam_date && e.id < currentExam.id);
    if (!earlier) continue;
    const ms = loadHistoryMetrics(ctx, e.id);
    const m = ms.find((x) => historyMetricBase(String(x.metric_code)) === metricBase) || ms[0];
    if (!m) continue;
    if (metricValidCount(ctx, m.id, classId) > 0) return e;
  }
  return null;
}

interface HistoryComparisonComputation {
  available: boolean;
  reason: string | null;
  baselineExamId: string | null;
  baselineExamName: string | null;
  baselineExamDate: string | null;
  metricKey: string | null;
  commonStudentCount: number;
  baseOnlyCount: number;
  currentOnlyCount: number;
  improveCount: number;
  declineCount: number;
  flatCount: number;
  comparableCount: number;
  notComparableCount: number;
  deltaRate: number | null;
  deltaPoints: number | null;
  rows: Row[];
}

function computeHistoryComparison(
  ctx: ServiceContext,
  opts: { currentExam: Row; metric: Row | undefined; classId: string | null; explicitBaselineId?: string | null; includeRows?: boolean }
): HistoryComparisonComputation {
  const empty: HistoryComparisonComputation = {
    available: false, reason: null, baselineExamId: null, baselineExamName: null, baselineExamDate: null, metricKey: null,
    commonStudentCount: 0, baseOnlyCount: 0, currentOnlyCount: 0, improveCount: 0, declineCount: 0, flatCount: 0,
    comparableCount: 0, notComparableCount: 0, deltaRate: null, deltaPoints: null, rows: []
  };
  if (!opts.metric) return { ...empty, reason: '当前考试没有历史学科成绩' };
  const currentMax = metricMaxU(opts.metric);
  if (!currentMax) return { ...empty, reason: '当前考试历史满分待确认，暂不计算得分率与进退步' };
  const base = opts.explicitBaselineId ? findBaselineExam(ctx, opts.currentExam, historyMetricBase(String(opts.metric.metric_code)), opts.classId, opts.explicitBaselineId) : findBaselineExam(ctx, opts.currentExam, historyMetricBase(String(opts.metric.metric_code)), opts.classId);
  if (!base) return { ...empty, reason: '仅有一场历史考试，导入下一次考试后可对比' };
  const baseMetrics = loadHistoryMetrics(ctx, base.id);
  const baseMetric = baseMetrics.find((m) => historyMetricBase(String(m.metric_code)) === historyMetricBase(String(opts.metric!.metric_code))) || baseMetrics[0];
  if (!baseMetric) return { ...empty, reason: '基线考试没有同口径历史指标' };
  const baseMax = metricMaxU(baseMetric);
  if (!baseMax) {
    return {
      ...empty, reason: '基线考试历史满分待确认，无法按同口径得分率比较',
      baselineExamId: base.id, baselineExamName: base.name, baselineExamDate: base.exam_date
    };
  }
  if (historyMetricBase(String(baseMetric.metric_code)) !== historyMetricBase(String(opts.metric.metric_code))) {
    return { ...empty, reason: '基线与当前历史指标口径不同，不混比', baselineExamId: base.id, baselineExamName: base.name, baselineExamDate: base.exam_date };
  }
  if (String(baseMetric.score_basis) !== String(opts.metric.score_basis) && baseMetric.score_basis && opts.metric.score_basis) {
    return { ...empty, reason: '基线与当前历史分数口径（原始分/赋分）不同，不混比', baselineExamId: base.id, baselineExamName: base.name, baselineExamDate: base.exam_date };
  }
  const metricKey = historyMetricKey(String(opts.metric.metric_code), 'SCORE_RATE');
  const comparisonScope: AnalysisScope = {
    examIds: [base.id, opts.currentExam.id],
    ...(opts.classId ? { classIds: [opts.classId] } : {}),
    subjectCodes: [HISTORY_SUBJECT],
    metricCodes: [String(opts.metric.metric_code)],
    populationMode: 'COMMON_STUDENTS'
  };
  const pageSize = 200;
  let page = 1;
  const rows: Row[] = [];
  let first: Row | undefined;
  for (let i = 0; i < 10; i++) {
    const res = compareExams(ctx, {
      baselineExamId: base.id, currentExamId: opts.currentExam.id, scope: { ...comparisonScope, examIds: [base.id, opts.currentExam.id] },
      metricKeys: [metricKey], page, pageSize, directionFilter: 'ALL'
    }) as Row;
    if (!first) first = res;
    const items = (res.items || []) as Row[];
    rows.push(...items);
    if (rows.length >= Number(res.total || 0) || items.length === 0) break;
    page++;
  }
  const dc = (first?.directionCounts || {}) as Row;
  const improve = Number(dc.IMPROVE || 0);
  const decline = Number(dc.DECLINE || 0);
  const flat = Number(dc.FLAT || 0);
  const comparable = improve + decline + flat;
  const notComparable = Number(first?.notComparableCount || 0);
  let deltaSum = 0; let deltaN = 0; let pointSum = 0; let pointN = 0;
  for (const r of rows) {
    const cell = r.metrics?.[metricKey];
    if (!cell) continue;
    if (cell.comparability === 'COMPARABLE' && typeof cell.delta === 'number') { deltaSum += cell.delta; deltaN++; }
  }
  for (const r of rows) {
    const cell = r.metrics?.[metricKey];
    if (!cell || cell.comparability !== 'COMPARABLE') continue;
    if (typeof cell.baseValue === 'number' && typeof cell.currentValue === 'number') { pointSum += cell.currentValue - cell.baseValue; pointN++; }
  }
  return {
    available: true,
    reason: null,
    baselineExamId: base.id,
    baselineExamName: base.name,
    baselineExamDate: base.exam_date,
    metricKey,
    commonStudentCount: Number(first?.commonStudentCount || 0),
    baseOnlyCount: Number(first?.baseOnlyCount || 0),
    currentOnlyCount: Number(first?.currentOnlyCount || 0),
    improveCount: improve,
    declineCount: decline,
    flatCount: flat,
    comparableCount: comparable,
    notComparableCount: notComparable,
    deltaRate: deltaN > 0 ? round(deltaSum / deltaN, 2) : null,
    deltaPoints: pointN > 0 ? round(pointSum / pointN, 2) : null,
    rows: opts.includeRows ? rows : []
  };
}

function latestHistoryExamWithScores(ctx: ServiceContext, classId: string | null): Row | null {
  const rows = historyExamRows(ctx, {});
  for (const e of rows) {
    const ms = loadHistoryMetrics(ctx, e.id);
    const primary = pickPrimaryMetric(ctx, ms, classId);
    if (primary && metricValidCount(ctx, primary.id, classId) > 0) return e;
  }
  return null;
}

export function historyDashboard(ctx: ServiceContext, input: { scope?: unknown }): HistoryDashboardDTO & Row {
  const scope = resolveScope(ctx, input?.scope || {});
  const dataRevision = ctx.dbm.getDataRevision();
  const generatedAt = nowIso();
  const workspaceId = scope.workspaceId || ctx.dbm.workspaceId;
  const classId = scope.classIds?.[0] || null;
  let className = '全部班级';
  if (classId) {
    const cls = qget(ctx, 'SELECT name FROM class WHERE id=?', classId);
    if (!cls) throw new AppError('NOT_FOUND', '班级不存在');
    className = String(cls.name);
  }
  const baseScope = {
    subject: HISTORY_SUBJECT as 'history',
    subjectName: HISTORY_SUBJECT_NAME,
    classId,
    className,
    classIds: scope.classIds || [],
    examId: null as string | null,
    examName: null as string | null,
    examDate: null as string | null,
    metricCode: null as string | null,
    metricBasis: null as string | null,
    maxU: null as number | null,
    maxPoints: null as number | null,
    maxConfirmed: false,
    populationMode: scope.populationMode
  };
  const emptyResult = (reason: HistoryDashboardDTO['reason'], exam?: Row | null, metric?: Row | null): HistoryDashboardDTO & Row => ({
    workspaceId, dataRevision, generatedAt, hasData: false, reason,
    scope: { ...baseScope, examId: exam?.id || null, examName: exam?.name || null, examDate: exam?.exam_date || null, metricCode: metric?.metric_code || null, metricBasis: metric?.score_basis || null, maxU: metricMaxU(metric), maxPoints: metricMaxU(metric) ? metricMaxU(metric)! / POINTS_UNIT : null, maxConfirmed: Boolean(metricMaxU(metric)) },
    metrics: {
      validCount: 0, expectedCount: 0, absentCount: 0, unknownCount: 0, notSelectedCount: 0, meanPoints: null, meanScoreRate: null, maxPoints: metricMaxU(metric) ? metricMaxU(metric)! / POINTS_UNIT : null, maxStatus: metricMaxU(metric) ? 'CONFIRMED' : 'UNKNOWN',
      baselineExamId: null, baselineExamName: null, deltaRate: null, deltaUnit: 'pp', comparisonAvailable: false, comparisonReason: null, improveCount: null, declineCount: null, flatCount: null, comparableCount: null, notComparableCount: null, reviewCount: 0
    },
    attendee: { validCount: 0, expectedCount: 0 },
    trend: [], practice: practiceFor(ctx, exam?.id || '', null, classId, 0),
    attention: { activeTotal: 0, distinctStudentCount: 0, items: [] },
    todos: [], recentExams: historyExamList(ctx, { classId: classId || undefined }).items
  });

  const allHistoryExams = historyExamRows(ctx, {});
  const summaries = historyExamList(ctx, { classId: classId || undefined });

  let latestExam: Row | null = null;
  if (scope.examId) {
    const e = qget(ctx, 'SELECT * FROM exam WHERE id=?', scope.examId);
    if (!e) throw new AppError('NOT_FOUND', '考试不存在');
    if (!examHasHistorySubject(ctx, e.id)) {
      return emptyResult('EXAM_NO_HISTORY', e, null);
    }
    latestExam = e;
  } else {
    latestExam = latestHistoryExamWithScores(ctx, classId);
    if (!latestExam) {
      const firstHistoryExam = allHistoryExams.find((e) => examHasHistorySubject(ctx, e.id));
      if (firstHistoryExam) {
        const ms = loadHistoryMetrics(ctx, firstHistoryExam.id);
        return emptyResult('NO_HISTORY_SCORES', firstHistoryExam, pickPrimaryMetric(ctx, ms, classId));
      }
      return emptyResult('NO_HISTORY_DATA');
    }
  }

  const metrics = loadHistoryMetrics(ctx, latestExam.id);
  if (!metrics.length) return emptyResult('NO_HISTORY_DATA', latestExam, null);
  const primary = pickPrimaryMetric(ctx, metrics, classId);
  if (!primary) return emptyResult('NO_HISTORY_SCORES', latestExam, null);
  const maxU = metricMaxU(primary);
  const att = attendanceFor(ctx, latestExam.id, primary.id, classId);
  if (att.valid === 0) {
    const res = emptyResult('NO_HISTORY_SCORES', latestExam, primary);
    res.metrics.expectedCount = att.expected;
    res.metrics.absentCount = att.absent;
    res.metrics.unknownCount = att.unknown;
    res.metrics.notSelectedCount = att.notSelected;
    res.attendee = { validCount: 0, expectedCount: att.expected };
    res.scope.maxU = maxU;
    res.scope.maxPoints = maxU ? maxU / POINTS_UNIT : null;
    res.scope.maxConfirmed = Boolean(maxU);
    return res;
  }

  const statsScope: AnalysisScope = {
    examIds: [latestExam.id],
    ...(classId ? { classIds: [classId] } : {}),
    subjectCodes: [HISTORY_SUBJECT],
    metricCodes: [String(primary.metric_code)],
    populationMode: 'EXAM_PARTICIPANTS'
  };
  const stats = getClassStats(ctx, { scope: statsScope }) as Row;
  const item = (stats.items || []).find((i: Row) => i.metricCode === primary.metric_code) || (stats.items || [])[0] || null;
  const meanPoints = item && item.meanU !== null && item.meanU !== undefined ? round(Number(item.meanU) / POINTS_UNIT, 2) : null;
  const meanScoreRate = item && item.meanScoreRate !== null && item.meanScoreRate !== undefined ? round(Number(item.meanScoreRate), 2) : null;

  const comparison = computeHistoryComparison(ctx, { currentExam: latestExam, metric: primary, classId, explicitBaselineId: scope.baselineExamId || undefined });

  const historyRuleList = getHistoryAttentionRules(ctx).filter((r) => r.enabled && r.subjectCode === HISTORY_SUBJECT);
  const recentHistoryExams = allHistoryExams
    .filter((e) => e.exam_date <= latestExam!.exam_date && (e.exam_date < latestExam!.exam_date || e.id <= latestExam!.id))
    .filter((e) => examHasHistorySubject(ctx, e.id))
    .slice(0, 5)
    .reverse();
  let attention: Row & { activeTotal: number; distinctStudentCount: number; items: Row[] } = { activeTotal: 0, distinctStudentCount: 0, items: [], excludedTotal: 0 };
  if (historyRuleList.length && recentHistoryExams.length) {
    attention = getAttentionList(ctx, {
      scope: {
        examIds: recentHistoryExams.map((e) => e.id),
        ...(classId ? { classIds: [classId] } : {}),
        populationMode: 'EXAM_PARTICIPANTS'
      },
      rules: historyRuleList,
      page: 1,
      pageSize: 50
    }) as Row & { activeTotal: number; distinctStudentCount: number; items: Row[] };
  }

  // Trend across history exams that have the same metric base (up to latest, max 8), one exam = single point, never fabricated.
  const trendExams = historyExamRows(ctx, {})
    .filter((e) => e.exam_date <= latestExam!.exam_date && (e.exam_date < latestExam!.exam_date || e.id <= latestExam!.id))
    .filter((e) => loadHistoryMetrics(ctx, e.id).some((m) => historyMetricBase(String(m.metric_code)) === historyMetricBase(String(primary.metric_code))))
    .slice(0, 8)
    .reverse();
  const trend: HistoryDashboardDTO['trend'] = [];
  for (const e of trendExams) {
    const em = loadHistoryMetrics(ctx, e.id).find((m) => historyMetricBase(String(m.metric_code)) === historyMetricBase(String(primary.metric_code)));
    if (!em) continue;
    const emMax = metricMaxU(em);
    const eScope: AnalysisScope = {
      examIds: [e.id], ...(classId ? { classIds: [classId] } : {}), subjectCodes: [HISTORY_SUBJECT], metricCodes: [String(em.metric_code)], populationMode: 'EXAM_PARTICIPANTS'
    };
    const eStats = getClassStats(ctx, { scope: eScope }) as Row;
    const eItem = (eStats.items || []).find((i: Row) => i.metricCode === em.metric_code) || (eStats.items || [])[0];
    trend.push({
      examId: e.id, examName: e.name, examDate: e.exam_date,
      meanRate: eItem && eItem.meanScoreRate !== null && eItem.meanScoreRate !== undefined ? round(Number(eItem.meanScoreRate), 2) : null,
      meanPoints: eItem && eItem.meanU !== null && eItem.meanU !== undefined ? round(Number(eItem.meanU) / POINTS_UNIT, 2) : null,
      validCount: Number(eItem?.validCount || 0),
      maxPoints: emMax ? emMax / POINTS_UNIT : null,
      maxConfirmed: Boolean(emMax)
    });
  }

  const practice = practiceFor(ctx, latestExam.id, primary.id, classId, att.valid);
  const qStats = questionStatsFor(ctx, latestExam.id, classId);
  if (qStats.questionCount > 0) {
    practice.coverage.questions = { status: qStats.validQuestionScoreParticipants > 0 ? 'COMPLETE' : 'PARTIAL' };
  }
  practice.coverage.rank = { available: practice.rankAvailable ? att.valid : 0, expected: att.expected, status: practice.rankAvailable ? 'COMPLETE' : 'NONE' };

  const todos: HistoryDashboardTodo[] = [];
  for (const s of (attention.items || []).slice(0, 6)) {
    todos.push({
      kind: 'REVIEW_SIGNAL',
      title: `复核 ${s.studentName || '学生'}`,
      detail: `${s.ruleName || s.ruleId}：${s.explanation || '自动规则提示'}（需教师确认，非结论）`,
      targetStudentId: s.studentId,
      targetExamId: latestExam.id,
      targetRoute: `/students/${encodeURIComponent(s.studentId)}?examId=${encodeURIComponent(latestExam.id)}${classId ? `&classId=${encodeURIComponent(classId)}` : ''}`,
      severity: 'WARN'
    });
  }
  if (!maxU) {
    todos.push({ kind: 'MAX_UNCONFIRMED', title: '历史满分待确认', detail: '当前考试历史满分未确认，已保留原始分但暂不计算得分率；请到考试数据详情确认满分。', targetExamId: latestExam.id, targetRoute: `/exams/${encodeURIComponent(latestExam.id)}?tab=data`, severity: 'WARN' });
  }
  if (qStats.questionCount === 0) {
    todos.push({ kind: 'MISSING_QUESTIONS', title: '补充历史逐题数据', detail: '本场尚未导入逐题分析，无法定位主要失分题与题型；可在考试工作区补充逐题数据。', targetExamId: latestExam.id, targetRoute: `/exams/${encodeURIComponent(latestExam.id)}?tab=questions`, severity: 'INFO' });
  }
  if (att.conflict > 0 || att.unverified > 0) {
    todos.push({ kind: 'CONFIRM_DATA', title: '待确认数据', detail: `${att.conflict ? `${att.conflict} 条冲突分数，` : ''}${att.unverified ? `${att.unverified} 条未核对分数` : ''}，请在考试数据详情核对。`, count: att.conflict + att.unverified, targetExamId: latestExam.id, targetRoute: `/exams/${encodeURIComponent(latestExam.id)}?tab=data`, severity: 'WARN' });
  }
  if (!comparison.available) {
    todos.push({ kind: 'NO_COMPARISON_BASELINE', title: '导入下一次历史考试后可对比', detail: comparison.reason || '缺少可比的历史基线考试', targetExamId: latestExam.id, targetRoute: '/dashboard', severity: 'INFO' });
  }

  const scoped = {
    ...baseScope,
    examId: latestExam.id,
    examName: latestExam.name,
    examDate: latestExam.exam_date,
    metricCode: primary.metric_code,
    metricBasis: primary.score_basis,
    maxU,
    maxPoints: maxU ? maxU / POINTS_UNIT : null,
    maxConfirmed: Boolean(maxU)
  };

  return {
    workspaceId, dataRevision, generatedAt, hasData: true,
    scope: scoped,
    metrics: {
      validCount: att.valid,
      expectedCount: att.expected,
      absentCount: att.absent,
      unknownCount: att.unknown,
      notSelectedCount: att.notSelected,
      meanPoints,
      meanScoreRate,
      maxPoints: maxU ? maxU / POINTS_UNIT : null,
      maxStatus: maxU ? 'CONFIRMED' : 'UNKNOWN',
      baselineExamId: comparison.baselineExamId,
      baselineExamName: comparison.baselineExamName,
      deltaRate: comparison.deltaRate,
      deltaUnit: 'pp',
      comparisonAvailable: comparison.available,
      comparisonReason: comparison.reason,
      improveCount: comparison.available ? comparison.improveCount : null,
      declineCount: comparison.available ? comparison.declineCount : null,
      flatCount: comparison.available ? comparison.flatCount : null,
      comparableCount: comparison.available ? comparison.comparableCount : null,
      notComparableCount: comparison.available ? comparison.notComparableCount : null,
      reviewCount: Number(attention.distinctStudentCount || 0)
    },
    attendee: { validCount: att.valid, expectedCount: att.expected },
    trend,
    practice,
    attention: { activeTotal: Number(attention.activeTotal || 0), distinctStudentCount: Number(attention.distinctStudentCount || 0), items: (attention.items || []).slice(0, 20) },
    todos,
    recentExams: summaries.items.slice(0, 8)
  };
}

export function historyExamOverview(ctx: ServiceContext, input: { examId: string; classId?: string; baselineExamId?: string | null }): HistoryExamOverviewDTO & Row {
  if (!input?.examId) throw new AppError('INVALID_ARGUMENT', 'examId 必填');
  const exam = qget(ctx, 'SELECT * FROM exam WHERE id=?', input.examId);
  if (!exam) throw new AppError('NOT_FOUND', '考试不存在');
  const dataRevision = ctx.dbm.getDataRevision();
  const classId = input.classId || null;
  let className = '全部班级';
  if (classId) {
    const cls = qget(ctx, 'SELECT name FROM class WHERE id=?', classId);
    if (!cls) throw new AppError('NOT_FOUND', '班级不存在');
    className = String(cls.name);
  }
  const hasSubject = examHasHistorySubject(ctx, exam.id);
  const metrics = loadHistoryMetrics(ctx, exam.id);
  const primary = pickPrimaryMetric(ctx, metrics, classId);
  const emptyComparison = {
    available: false, reason: hasSubject ? '当前考试没有历史学科成绩' : '本场考试没有历史学科数据（仅其他科目或未导入历史）', baselineExamId: null, baselineExamName: null, baselineExamDate: null,
    metricKey: null, populationMode: 'COMMON_STUDENTS' as const, commonStudentCount: 0, baseOnlyCount: 0, currentOnlyCount: 0,
    improveCount: 0, declineCount: 0, flatCount: 0, comparableCount: 0, notComparableCount: 0, deltaRate: null, deltaPoints: null
  };
  if (!primary) {
    return {
      examId: exam.id, examName: exam.name, examDate: exam.exam_date, classId, className,
      hasHistory: false, reason: hasSubject ? 'NO_HISTORY_SCORES' : 'NO_HISTORY_SUBJECT', dataRevision,
      metric: {
        metricCode: null, displayName: null, scoreBasis: null, maxU: null, maxPoints: null, maxConfirmed: false,
        meanPoints: null, meanScoreRate: null, validCount: 0, absentCount: 0, notSelectedCount: 0, unknownCount: 0, expectedCount: 0,
        histogram: [], thresholds: {}
      },
      comparison: emptyComparison, cohorts: [],
      practice: practiceFor(ctx, exam.id, null, classId, 0), todos: []
    };
  }
  const maxU = metricMaxU(primary);
  const att = attendanceFor(ctx, exam.id, primary.id, classId);
  const statsScope: AnalysisScope = {
    examIds: [exam.id], ...(classId ? { classIds: [classId] } : {}), subjectCodes: [HISTORY_SUBJECT], metricCodes: [String(primary.metric_code)], populationMode: 'EXAM_PARTICIPANTS'
  };
  const stats = getClassStats(ctx, { scope: statsScope }) as Row;
  const item = (stats.items || []).find((i: Row) => i.metricCode === primary.metric_code) || (stats.items || [])[0] || null;
  const comparison = computeHistoryComparison(ctx, { currentExam: exam, metric: primary, classId, explicitBaselineId: input.baselineExamId || undefined });
  let cohorts: Row[] = [];
  try {
    const cp = getCohortComparison(ctx, { scope: { ...statsScope }, metrics: [String(primary.metric_code)] }) as Row;
    cohorts = (cp.items || []).filter((x: Row) => {
      const mc = String(x.metricCode || '');
      return !mc || mc.startsWith('subject:history:');
    }).slice(0, 10);
  } catch { cohorts = []; }
  const practice = practiceFor(ctx, exam.id, primary.id, classId, att.valid);
  const qStats = questionStatsFor(ctx, exam.id, classId);
  practice.coverage.rank = { available: practice.rankAvailable ? att.valid : 0, expected: att.expected, status: practice.rankAvailable ? 'COMPLETE' : 'NONE' };
  if (qStats.questionCount > 0) practice.coverage.questions = { status: qStats.validQuestionScoreParticipants > 0 ? 'COMPLETE' : 'PARTIAL' };
  const todos: HistoryDashboardTodo[] = [];
  if (!maxU) todos.push({ kind: 'MAX_UNCONFIRMED', title: '历史满分待确认', detail: '已保留原始分，暂不计算得分率与进退步。', targetExamId: exam.id, targetRoute: `/exams/${encodeURIComponent(exam.id)}?tab=data`, severity: 'WARN' });
  if (qStats.questionCount === 0) todos.push({ kind: 'MISSING_QUESTIONS', title: '补充历史逐题数据', detail: '尚未导入逐题分析，暂无法定位主要失分题。', targetExamId: exam.id, targetRoute: `/exams/${encodeURIComponent(exam.id)}?tab=questions`, severity: 'INFO' });
  if (!comparison.available && comparison.reason) todos.push({ kind: 'NO_COMPARISON_BASELINE', title: '本次无法计算进退步', detail: comparison.reason, targetExamId: exam.id, severity: 'INFO' });
  if (att.conflict > 0 || att.unverified > 0) todos.push({ kind: 'CONFIRM_DATA', title: '待确认数据', detail: '存在冲突或未核对分数，请核对来源。', count: att.conflict + att.unverified, targetExamId: exam.id, targetRoute: `/exams/${encodeURIComponent(exam.id)}?tab=data`, severity: 'WARN' });
  return {
    examId: exam.id, examName: exam.name, examDate: exam.exam_date, classId, className,
    hasHistory: true, dataRevision,
    metric: {
      metricCode: primary.metric_code, displayName: primary.display_name, scoreBasis: primary.score_basis,
      maxU, maxPoints: maxU ? maxU / POINTS_UNIT : null, maxConfirmed: Boolean(maxU),
      meanPoints: item && item.meanU !== null && item.meanU !== undefined ? round(Number(item.meanU) / POINTS_UNIT, 2) : null,
      meanScoreRate: item && item.meanScoreRate !== null && item.meanScoreRate !== undefined ? round(Number(item.meanScoreRate), 2) : null,
      validCount: att.valid, absentCount: att.absent, notSelectedCount: att.notSelected, unknownCount: att.unknown, expectedCount: att.expected,
      histogram: (item?.histogram || []).map((h: Row) => ({ label: h.label, count: Number(h.count || 0), minU: Number(h.minU || 0), maxU: Number(h.maxU || 0) })),
      thresholds: (stats.thresholds || {}) as Record<string, unknown>
    },
    comparison: (() => {
      const { rows: _rows, ...rest } = comparison;
      return { ...rest, populationMode: 'COMMON_STUDENTS' as const };
    })(),
    cohorts,
    practice, todos
  };
}

export function historyStudentTimeline(ctx: ServiceContext, input: { studentId: string; classId?: string; examId?: string }): HistoryStudentTimelineDTO & Row {
  if (!input?.studentId) throw new AppError('INVALID_ARGUMENT', 'studentId 必填');
  const student = qget(ctx, 'SELECT id, display_name, status FROM student WHERE id=?', input.studentId);
  if (!student) throw new AppError('NOT_FOUND', '学生不存在');
  const dataRevision = ctx.dbm.getDataRevision();
  const profile = getStudentProfile(ctx, { studentId: input.studentId }) as Row;
  const warnings: string[] = [];
  const memberships: Row[] = (profile.memberships || []) as Row[];
  const currentMembership = memberships.find((m) => !m.toDate) || memberships[0];
  const currentClassId: string | null = input.classId || currentMembership?.classId || null;
  let currentClassName: string | null = currentMembership?.className || null;
  if (currentClassId) {
    const cls = qget(ctx, 'SELECT name FROM class WHERE id=?', currentClassId);
    if (!cls) throw new AppError('NOT_FOUND', '班级不存在');
    currentClassName = String(cls.name);
  }
  const recordsRaw = ((profile.records || []) as Row[]).slice().sort((a, b) => String(a.examDate || '').localeCompare(String(b.examDate || '')) || String(a.examId).localeCompare(String(b.examId)));
  const records: HistoryTimelineRecord[] = [];
  for (const rec of recordsRaw) {
    if (input.classId && rec.historicalClassId && rec.historicalClassId !== input.classId) continue;
    const scores = (rec.scores || []) as Row[];
    const historyScores = scores.filter((s) => isHistoryMetricCode(s.metricCode) || s.subjectCode === HISTORY_SUBJECT);
    if (!historyScores.length) continue;
    const s = historyScores.find((x) => x.metricCode === HISTORY_RAW_METRIC) || historyScores[0];
    const ranks = (s.ranks || []) as Row[];
    const rank = ranks.find((r) => r.rankValue !== null && r.rankValue !== undefined && r.status === 'VALID');
    const rankScope = rank?.scopeType || null;
    const maxU = s.maxU ?? null;
    const pointsU = s.pointsU ?? null;
    records.push({
      examId: rec.examId, examName: rec.examName, examDate: rec.examDate,
      historicalClassId: rec.historicalClassId ?? null, participationState: rec.participationState || 'UNKNOWN',
      metricCode: s.metricCode || null, metricBasis: s.scoreBasis || null,
      pointsU: pointsU !== null && pointsU !== undefined ? Number(pointsU) : null,
      points: pointsU !== null && pointsU !== undefined ? round(Number(pointsU) / POINTS_UNIT, 2) : null,
      maxU: maxU !== null && maxU !== undefined ? Number(maxU) : null,
      maxPoints: maxU ? round(Number(maxU) / POINTS_UNIT, 2) : null,
      maxConfirmed: Boolean(maxU),
      valueStatus: s.valueStatus || 'MISSING',
      scoreRate: s.scoreRate !== null && s.scoreRate !== undefined ? round(Number(s.scoreRate), 2) : (pointsU !== null && maxU ? round(Number(pointsU) / Number(maxU) * 100, 2) : null),
      rank: rank?.rankValue ?? null,
      rankScope,
      rankCohortLabel: rank?.scopeLabel || null,
      rankPopulationN: rank?.validCount ?? null,
      sourceRefId: s.sourceRefId || null,
      quality: s.quality || null
    });
  }
  if (input.examId) {
    const idx = records.findIndex((r) => r.examId === input.examId);
    if (idx >= 0) records.forEach((r, i) => { if (i !== idx) r.participationState = r.participationState; });
  }
  const validRecords = records.filter((r) => r.valueStatus === 'VALID' && r.pointsU !== null && r.quality !== 'CONFLICT');
  const latest = records[records.length - 1] || null;
  let previousComparable: HistoryTimelineRecord | null = null;
  let deltaRate: number | null = null;
  let deltaPoints: number | null = null;
  let comparisonReason: string | null = null;
  if (validRecords.length >= 2) {
    const cur = validRecords[validRecords.length - 1];
    for (let i = validRecords.length - 2; i >= 0; i--) {
      const prev = validRecords[i];
      if (historyMetricBase(String(prev.metricCode)) !== historyMetricBase(String(cur.metricCode))) continue;
      if (!prev.maxConfirmed || !cur.maxConfirmed) { comparisonReason = '满分待确认，暂不计算得分率变化'; continue; }
      if (prev.metricBasis !== cur.metricBasis) { comparisonReason = '前后考试分数口径不同，不直接比较'; continue; }
      previousComparable = prev;
      if (prev.scoreRate !== null && cur.scoreRate !== null) deltaRate = round(cur.scoreRate - prev.scoreRate, 2);
      if (prev.points !== null && cur.points !== null && prev.maxPoints === cur.maxPoints) deltaPoints = round(cur.points - prev.points, 2);
      break;
    }
    if (!previousComparable && !comparisonReason) comparisonReason = '缺少同口径历史基线考试';
  } else {
    comparisonReason = validRecords.length === 0 ? '暂无有效历史成绩' : '仅有一次有效历史成绩，导入下一次考试后可对比';
  }
  if (profile.mergedNotice) warnings.push(String(profile.mergedNotice));
  const followups = ((profile.followups || []) as Row[]).map((f) => ({ id: f.id, state: f.state, reason: f.reason, metricRef: f.metricRef || f.metric_ref || '', target: f.target || {} }));
  return {
    studentId: String(student.id), displayName: String(student.display_name), currentClassId, currentClassName,
    dataRevision, records, latest, previousComparable, deltaRate, deltaPoints, comparisonReason, followups, warnings
  };
}

export function historyCompare(ctx: ServiceContext, input: {
  baselineExamId: string; currentExamId: string; classId?: string; populationMode?: 'EXAM_PARTICIPANTS' | 'COMMON_STUDENTS';
  directionFilter?: 'IMPROVE' | 'DECLINE' | 'FLAT' | 'ALL'; page?: number; pageSize?: number; sort?: string; rankScope?: string;
}): HistoryCompareResult & Row {
  if (!input?.baselineExamId || !input?.currentExamId) throw new AppError('INVALID_ARGUMENT', 'baselineExamId 与 currentExamId 必填');
  if (input.baselineExamId === input.currentExamId) throw new AppError('INVALID_ARGUMENT', '基线与当前考试不能相同');
  const base = qget(ctx, 'SELECT * FROM exam WHERE id=?', input.baselineExamId);
  const cur = qget(ctx, 'SELECT * FROM exam WHERE id=?', input.currentExamId);
  if (!base) throw new AppError('NOT_FOUND', '基线考试不存在');
  if (!cur) throw new AppError('NOT_FOUND', '当前考试不存在');
  const classId = input.classId || null;
  if (classId && !qget(ctx, 'SELECT 1 AS x FROM class WHERE id=?', classId)) throw new AppError('NOT_FOUND', '班级不存在');
  const baseMetrics = loadHistoryMetrics(ctx, base.id);
  const curMetrics = loadHistoryMetrics(ctx, cur.id);
  const baseMetric = pickPrimaryMetric(ctx, baseMetrics, classId);
  const curMetric = pickPrimaryMetric(ctx, curMetrics, classId);
  const dataRevision = ctx.dbm.getDataRevision();
  const unmet = (reason: string, metricBase: string | null, metricKey: string | null): HistoryCompareResult & Row => ({
    comparable: false, reasons: [reason], baselineExamId: base.id, currentExamId: cur.id, classId, metricKey, metricBase,
    populationMode: input.populationMode || 'COMMON_STUDENTS', commonStudentCount: 0, baseOnlyCount: 0, currentOnlyCount: 0,
    improveCount: 0, declineCount: 0, flatCount: 0, comparableCount: 0, notComparableCount: 0, items: [], total: 0, page: input.page || 1, pageSize: input.pageSize || 50, dataRevision
  });
  if (!baseMetric || !curMetric) return unmet(!baseMetric ? '基线考试没有历史学科数据' : '当前考试没有历史学科数据', null, null);
  const reasons: string[] = [];
  if (historyMetricBase(String(baseMetric.metric_code)) !== historyMetricBase(String(curMetric.metric_code))) reasons.push('基线与当前历史指标口径不同');
  if (String(baseMetric.score_basis) !== String(curMetric.score_basis)) reasons.push('基线与当前历史分数口径（原始分/赋分）不同');
  const baseMax = metricMaxU(baseMetric); const curMax = metricMaxU(curMetric);
  if (!baseMax || !curMax) reasons.push('满分待确认，无法按得分率比较');
  const metricBase = historyMetricBase(String(curMetric.metric_code));
  if (reasons.length) return unmet(reasons.join('；'), metricBase, null);
  const metricKey = historyMetricKey(String(curMetric.metric_code), 'SCORE_RATE');
  const populationMode = input.populationMode || 'COMMON_STUDENTS';
  const scope: AnalysisScope = {
    examIds: [base.id, cur.id], ...(classId ? { classIds: [classId] } : {}), subjectCodes: [HISTORY_SUBJECT], metricCodes: [String(curMetric.metric_code)], populationMode
  };
  const res = compareExams(ctx, {
    baselineExamId: base.id, currentExamId: cur.id, scope,
    metricKeys: [metricKey], page: input.page, pageSize: input.pageSize, sort: input.sort, directionFilter: input.directionFilter || 'ALL'
  }) as Row;
  const dc = (res.directionCounts || {}) as Row;
  const improve = Number(dc.IMPROVE || 0);
  const decline = Number(dc.DECLINE || 0);
  const flat = Number(dc.FLAT || 0);
  return {
    comparable: true, reasons: ['按同口径历史得分率比较；不同试卷难度可能影响得分率解释，不等同于能力变化'], baselineExamId: base.id, currentExamId: cur.id, classId,
    metricKey, metricBase, populationMode,
    commonStudentCount: Number(res.commonStudentCount || 0), baseOnlyCount: Number(res.baseOnlyCount || 0), currentOnlyCount: Number(res.currentOnlyCount || 0),
    improveCount: improve, declineCount: decline, flatCount: flat,
    comparableCount: improve + decline + flat, notComparableCount: Number(res.notComparableCount || 0),
    items: (res.items || []) as Row[], total: Number(res.total || 0), page: Number(res.page || 1), pageSize: Number(res.pageSize || 50), dataRevision,
    resolvedColumns: res.resolvedColumns, directionCounts: res.directionCounts, warnings: res.warnings, sourceRefIds: res.sourceRefIds
  };
}

export function historyQuestions(ctx: ServiceContext, input: {
  examId: string; classId?: string; studentId?: string; typeTagId?: string; typeCode?: string; page?: number; pageSize?: number;
}): Row {
  if (!input?.examId) throw new AppError('INVALID_ARGUMENT', 'examId 必填');
  const exam = qget(ctx, 'SELECT * FROM exam WHERE id=?', input.examId);
  if (!exam) throw new AppError('NOT_FOUND', '考试不存在');
  if (!examHasHistorySubject(ctx, exam.id)) throw new AppError('INVALID_ARGUMENT', '本场考试没有历史学科数据');
  return getQuestionAnalysis(ctx, {
    examId: input.examId, subjectCode: HISTORY_SUBJECT, ...(input.classId ? { classId: input.classId } : {}),
    ...(input.studentId ? { studentId: input.studentId } : {}), ...(input.typeTagId ? { typeTagId: input.typeTagId } : {}),
    ...(input.typeCode ? { typeCode: input.typeCode } : {}), page: input.page, pageSize: input.pageSize
  }) as Row;
}

export interface HistoryStudentListItem {
  id: string;
  displayName: string;
  currentClassName: string | null;
  latest: HistoryTimelineRecord | null;
  latestValid: HistoryTimelineRecord | null;
  deltaRate: number | null;
  deltaPoints: number | null;
  comparisonReason: string | null;
  rank: number | null;
  rankScope: string | null;
  rankPopulationN: number | null;
  reviewSignals: Array<{ ruleId: string; ruleName: string; explanation: string }>;
  followupOpenCount: number;
  followupLatestState: string | null;
}

export function historyStudents(ctx: ServiceContext, input?: {
  classId?: string; search?: string; reviewOnly?: boolean; page?: number; pageSize?: number;
}): { items: HistoryStudentListItem[]; total: number; page: number; pageSize: number; dataRevision: number; reviewCount: number } {
  const classId = input?.classId || null;
  if (classId && !qget(ctx, 'SELECT 1 AS x FROM class WHERE id=?', classId)) throw new AppError('NOT_FOUND', '班级不存在');
  const page = Number.isInteger(input?.page) && (input!.page as number) >= 1 ? Math.min(input!.page as number, 100000) : 1;
  const pageSize = Number.isInteger(input?.pageSize) && (input!.pageSize as number) >= 1 ? Math.min(input!.pageSize as number, 100) : 50;
  const dataRevision = ctx.dbm.getDataRevision();
  const listRes = listStudents(ctx, {
    filter: { status: 'ACTIVE', ...(classId ? { classId } : {}), ...(input?.search ? { search: input.search } : {}) },
    sort: 'name_asc', page: 1, pageSize: 200
  }) as Row;
  const students = (listRes.items || []) as Row[];

  const rules = getHistoryAttentionRules(ctx).filter((r) => r.enabled && r.subjectCode === HISTORY_SUBJECT);
  const historyExams = historyExamRows(ctx, {}).filter((e) => examHasHistorySubject(ctx, e.id)).slice(0, 5).reverse();
  let signalByStudent = new Map<string, Array<{ ruleId: string; ruleName: string; explanation: string }>>();
  if (rules.length && historyExams.length) {
    try {
      const att = getAttentionList(ctx, {
        scope: { examIds: historyExams.map((e) => e.id), ...(classId ? { classIds: [classId] } : {}), populationMode: 'EXAM_PARTICIPANTS' },
        rules, page: 1, pageSize: 500
      }) as Row;
      signalByStudent = new Map();
      for (const s of (att.items || []) as Row[]) {
        const arr = signalByStudent.get(s.studentId) || [];
        arr.push({ ruleId: s.ruleId, ruleName: s.ruleName || s.ruleId, explanation: s.explanation || '' });
        signalByStudent.set(s.studentId, arr);
      }
    } catch { /* signals are advisory only; list still works */ }
  }

  const followupRows = qall(ctx, `SELECT student_id, state, updated_at FROM followup WHERE state IN ('OPEN','REVIEW') ORDER BY updated_at DESC`);
  const followMap = new Map<string, { open: number; latest: string | null }>();
  for (const f of followupRows) {
    const prev = followMap.get(f.student_id) || { open: 0, latest: null };
    prev.open += 1;
    if (!prev.latest) prev.latest = f.state;
    followMap.set(f.student_id, prev);
  }

  const allItems: HistoryStudentListItem[] = students.map((s) => {
    const timeline = historyStudentTimeline(ctx, { studentId: s.id, ...(classId ? { classId } : {}) }) as Row;
    const records = (timeline.records || []) as HistoryTimelineRecord[];
    const latestValid = [...records].reverse().find((r) => r.valueStatus === 'VALID' && r.pointsU !== null) || null;
    const latest = records[records.length - 1] || null;
    const fu = followMap.get(s.id) || { open: 0, latest: null };
    return {
      id: String(s.id),
      displayName: String(s.displayName || s.display_name || '学生'),
      currentClassName: timeline.currentClassName || s.currentClassName || null,
      latest,
      latestValid,
      deltaRate: timeline.deltaRate ?? null,
      deltaPoints: timeline.deltaPoints ?? null,
      comparisonReason: timeline.comparisonReason || null,
      rank: latestValid?.rank ?? null,
      rankScope: latestValid?.rankScope || null,
      rankPopulationN: latestValid?.rankPopulationN ?? null,
      reviewSignals: signalByStudent.get(String(s.id)) || [],
      followupOpenCount: fu.open,
      followupLatestState: fu.latest
    };
  });
  const reviewCount = allItems.filter((x) => x.reviewSignals.length > 0).length;
  const filtered = input?.reviewOnly ? allItems.filter((x) => x.reviewSignals.length > 0) : allItems;
  const items = filtered.slice((page - 1) * pageSize, page * pageSize);
  return { items, total: filtered.length, page, pageSize, dataRevision, reviewCount };
}

export { HISTORY_RAW_METRIC, HISTORY_SUBJECT, METRIC_VERSION, HISTORY_SUBJECT_NAME };
