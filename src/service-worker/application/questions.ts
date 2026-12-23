import { AppError, METRIC_VERSION, newId, nowIso, type PageResult, type WriteGuard } from '../../shared/contracts/common';
import type { AnalysisScope, TypeTrendItem } from '../../shared/contracts/analysis';
import type { QuestionDto, QuestionTagDto, ScopeType } from '../../shared/contracts/domain';
import type { ServiceContext } from './context';
import { notifyMutation } from './context';

type Row = Record<string, any>;

function qall(ctx: ServiceContext, sql: string, ...params: unknown[]): Row[] {
  return ctx.dbm.db.prepare(sql).all(...params) as Row[];
}
function qget(ctx: ServiceContext, sql: string, ...params: unknown[]): Row | undefined {
  return ctx.dbm.db.prepare(sql).get(...params) as Row | undefined;
}
function inClause(ids: unknown[]): string {
  return ids.map(() => '?').join(',');
}
function pageOf(page?: number, pageSize?: number): { page: number; pageSize: number; offset: number } {
  const p = Number.isInteger(page) && (page as number) >= 1 ? Math.min(page as number, 100000) : 1;
  const ps = Number.isInteger(pageSize) && (pageSize as number) >= 1 ? Math.min(pageSize as number, 200) : 50;
  return { page: p, pageSize: ps, offset: (p - 1) * ps };
}
function cached<T>(ctx: ServiceContext, namespace: string, params: unknown, compute: () => T): T {
  const rev = ctx.dbm.getDataRevision();
  const hit = ctx.cache.get<T>(namespace, params, rev);
  if (hit !== undefined) return hit;
  const value = compute();
  ctx.cache.set(namespace, params, rev, value);
  return value;
}
function parseJson<T>(s: string | null | undefined, fallback: T): T {
  if (!s) return fallback;
  try { return JSON.parse(s) as T; } catch { return fallback; }
}

export function loadQuestionTags(ctx: ServiceContext, questionIds: string[]): Map<string, QuestionTagDto[]> {
  const out = new Map<string, QuestionTagDto[]>();
  if (!questionIds.length) return out;
  for (const qid of questionIds) out.set(qid, []);
  const rows = qall(ctx, `
    SELECT qt.*, t.label AS tag_label, t.code AS tag_code, t.namespace AS tag_namespace, t.subject_code AS tag_subject_code, t.taxonomy_version
    FROM question_tag qt JOIN tag t ON t.id=qt.tag_id
    WHERE qt.question_id IN (${inClause(questionIds)})
    ORDER BY CASE WHEN qt.status='CONFIRMED' THEN 0 WHEN qt.status='PROPOSED' THEN 1 ELSE 2 END, t.namespace ASC, t.code ASC, qt.id ASC`, ...questionIds);
  for (const r of rows) {
    const list = out.get(r.question_id);
    if (!list) continue;
    list.push({
      id: r.id, questionId: r.question_id, tagId: r.tag_id, role: r.role, status: r.status, origin: r.origin,
      label: r.tag_label, code: r.code || r.tag_code, namespace: r.tag_namespace,
      subjectCode: r.tag_subject_code, taxonomyVersion: r.taxonomy_version, active: r.active === 1, note: r.note ?? null
    } as QuestionTagDto);
  }
  return out;
}

function rowToQuestion(r: Row, tags: QuestionTagDto[] = []): QuestionDto {
  return {
    id: r.id, examSubjectId: r.exam_subject_id, subjectCode: r.subject_code ?? undefined,
    externalCode: r.external_code, displayNumber: r.display_number, parentId: r.parent_id ?? null,
    nodeKind: r.node_kind, sectionKey: r.section_key ?? null, maxU: r.max_u ?? null,
    countInTotal: r.count_in_total === 1, displayOrder: Number(r.display_order || 0),
    sourceRefId: r.source_ref_id ?? null, tags
  };
}

function effectiveQuestionFact(qs: Row): boolean {
  return qs.active === 1 && qs.status === 'VALID' && qs.quality !== 'CONFLICT' && qs.points_u !== null && qs.points_u !== undefined;
}

function loadQuestionsForExam(ctx: ServiceContext, examId: string): Row[] {
  return qall(ctx, `
    SELECT q.*, es.subject_code, es.exam_id FROM question q
    JOIN exam_subject es ON es.id=q.exam_subject_id
    WHERE es.exam_id=? AND q.active=1
    ORDER BY q.display_order ASC, q.id ASC`, examId);
}

function matchesQuestionScope(q: Row, input: { subjectCode?: string; examSubjectId?: string; sectionKey?: string }): boolean {
  if (input.subjectCode && q.subject_code !== input.subjectCode) return false;
  if (input.examSubjectId && q.exam_subject_id !== input.examSubjectId) return false;
  if (input.sectionKey && q.section_key !== input.sectionKey) return false;
  return true;
}

function filterByTypeTags(questions: Row[], ctx: ServiceContext, typeTagId?: string, typeCode?: string): Row[] {
  if (!typeTagId && !typeCode) return questions;
  const params: unknown[] = [];
  const conds: string[] = ["qt.active=1", "qt.status='CONFIRMED'"];
  if (typeTagId) { conds.push('qt.tag_id=?'); params.push(typeTagId); }
  if (typeCode) { conds.push('t.code=?'); params.push(typeCode); }
  const rows = qall(ctx, `
    SELECT DISTINCT qt.question_id FROM question_tag qt JOIN tag t ON t.id=qt.tag_id
    WHERE ${conds.join(' AND ')}`, ...params);
  const ids = new Set(rows.map((r) => r.question_id));
  return questions.filter((q) => ids.has(q.id));
}

interface AggregateContextData {
  factsByQuestion: Map<string, Row[]>;
  reconcileByExamSubject: Map<string, Row[]>;
  participants: Row[];
}

function loadAggregateData(ctx: ServiceContext, questions: Row[], participants: Row[], classId?: string): AggregateContextData {
  const qIds = [...new Set(questions.map((q) => q.id))];
  const facts = qIds.length ? qall(ctx, `
    SELECT qs.*, p.historical_class_id, p.student_id, p.participation_state AS p_state
    FROM question_score qs JOIN participant p ON p.id=qs.participant_id
    WHERE qs.active=1 AND qs.question_id IN (${inClause(qIds)})`, ...qIds) : [];
  const targetPIds = new Set(participants.filter((p) => !classId || p.historical_class_id === classId).map((p) => p.id));
  const factsByQuestion = new Map<string, Row[]>();
  for (const qid of qIds) factsByQuestion.set(qid, []);
  for (const f of facts) {
    if (!targetPIds.has(f.participant_id)) continue;
    factsByQuestion.get(f.question_id)?.push(f);
  }
  const esIds = [...new Set(questions.map((q) => q.exam_subject_id))];
  const reconcileRows = esIds.length ? qall(ctx, `
    SELECT qr.* FROM question_reconcile qr WHERE qr.exam_subject_id IN (${inClause(esIds)})`, ...esIds) : [];
  const participantById = new Map(participants.map((p) => [p.id, p]));
  const reconcileByExamSubject = new Map<string, Row[]>();
  for (const esId of esIds) reconcileByExamSubject.set(esId, []);
  for (const r of reconcileRows) {
    const p = participantById.get(r.participant_id);
    if (!p || (classId && p.historical_class_id !== classId)) continue;
    reconcileByExamSubject.get(r.exam_subject_id)?.push(r);
  }
  return { factsByQuestion, reconcileByExamSubject, participants: participants.filter((p) => !classId || p.historical_class_id === classId) };
}

function aggregateOneQuestion(q: Row, data: AggregateContextData): Row {
  const facts = data.factsByQuestion.get(q.id) || [];
  const validFacts = facts.filter(effectiveQuestionFact);
  const values = validFacts.map((f) => Number(f.points_u));
  const validCount = values.length;
  const sumU = values.reduce((a, b) => a + b, 0);
  const meanU = validCount ? sumU / validCount : null;
  const maxU = typeof q.max_u === 'number' ? q.max_u : null;
  const scoreRate = meanU !== null && maxU !== null && maxU > 0 ? (meanU / maxU) * 100 : null;
  const absentSet = new Set<string>();
  const notSelectedSet = new Set<string>();
  const nonFullStudentIds: string[] = [];
  const nonFullStudents: Row[] = [];
  for (const f of facts) {
    if (f.quality === 'CONFLICT') continue;
    if (f.status === 'ABSENT' || f.p_state === 'ABSENT') absentSet.add(f.participant_id);
    if (f.status === 'NOT_SELECTED') notSelectedSet.add(f.participant_id);
    if (effectiveQuestionFact(f) && maxU !== null && Number(f.points_u) < maxU) {
      nonFullStudentIds.push(f.student_id);
      nonFullStudents.push({ studentId: f.student_id, participantId: f.participant_id, pointsU: f.points_u, maxU, quality: f.quality, origin: f.origin, sourceRefId: f.source_ref_id });
    }
  }
  for (const p of data.participants) if (p.participation_state === 'ABSENT') absentSet.add(p.id);
  const recs = data.reconcileByExamSubject.get(q.exam_subject_id) || [];
  const reconcileSummary = {
    MATCH: recs.filter((r) => r.state === 'MATCH').length,
    MISMATCH: recs.filter((r) => r.state === 'MISMATCH').length,
    INCOMPLETE: recs.filter((r) => r.state === 'INCOMPLETE').length,
    UNCOMPARABLE: recs.filter((r) => r.state === 'UNCOMPARABLE').length
  };
  const sourceRefIds = [...new Set(validFacts.map((f) => f.source_ref_id).filter(Boolean))] as string[];
  return {
    validCount, absentCount: absentSet.size, notSelectedCount: notSelectedSet.size,
    expectedParticipantCount: data.participants.length, meanU, scoreRate,
    minPointsU: values.length ? Math.min(...values) : null, maxValueU: values.length ? Math.max(...values) : null,
    sumPointsU: validCount ? sumU : null, sumMaxU: validCount && maxU !== null ? validCount * maxU : null,
    lossU: maxU !== null ? validFacts.reduce((s, f) => s + (maxU - Number(f.points_u)), 0) : null,
    fullScoreCount: maxU !== null ? validFacts.filter((f) => Number(f.points_u) === maxU).length : 0,
    nonFullCount: maxU !== null ? nonFullStudentIds.length : 0,
    unverifiedCount: validFacts.filter((f) => f.quality === 'UNVERIFIED').length,
    verificationState: validFacts.some((f) => f.quality === 'UNVERIFIED') ? 'UNVERIFIED' : validCount ? 'VERIFIED' : 'NO_DATA',
    reconcileSummary, sourceRefIds, nonFullStudents,
    grainLimited: q.node_kind !== 'LEAF'
  };
}

export function listQuestions(ctx: ServiceContext, input: {
  examId: string; subjectCode?: string; examSubjectId?: string;
  nodeKind?: 'LEAF' | 'GROUP' | 'PAPER_SUMMARY' | 'ALL'; includeSummaries?: boolean; page?: number; pageSize?: number;
}): PageResult<QuestionDto> & Row {
  if (!input?.examId) throw new AppError('INVALID_ARGUMENT', 'examId 必填');
  return cached(ctx, 'questions.listQuestions', input, () => {
    const where = ['es.exam_id=?', 'q.active=1'];
    const params: unknown[] = [input.examId];
    if (input.subjectCode) { where.push('es.subject_code=?'); params.push(input.subjectCode); }
    if (input.examSubjectId) { where.push('q.exam_subject_id=?'); params.push(input.examSubjectId); }
    if (input.nodeKind && input.nodeKind !== 'ALL') { where.push('q.node_kind=?'); params.push(input.nodeKind); }
    else if (input.includeSummaries === false) where.push("q.node_kind <> 'PAPER_SUMMARY'");
    const base = `FROM question q JOIN exam_subject es ON es.id=q.exam_subject_id WHERE ${where.join(' AND ')}`;
    const total = Number(qget(ctx, `SELECT COUNT(*) AS n ${base}`, ...params)?.n || 0);
    const { page, pageSize, offset } = pageOf(input.page, input.pageSize);
    const rows = qall(ctx, `SELECT q.*, es.subject_code ${base} ORDER BY q.display_order ASC, q.id ASC LIMIT ? OFFSET ?`, ...params, pageSize, offset);
    const tagMap = loadQuestionTags(ctx, rows.map((r) => r.id));
    return { items: rows.map((r) => rowToQuestion(r, tagMap.get(r.id) || [])), total, page, pageSize, dataRevision: ctx.dbm.getDataRevision(), metricVersion: METRIC_VERSION };
  });
}

export function getQuestionDetail(ctx: ServiceContext, input: { questionId: string }): Row {
  if (!input?.questionId) throw new AppError('INVALID_ARGUMENT', 'questionId 必填');
  return cached(ctx, 'questions.getQuestionDetail', input.questionId, () => {
    const q = qget(ctx, `
      SELECT q.*, es.subject_code, es.exam_id FROM question q
      JOIN exam_subject es ON es.id=q.exam_subject_id WHERE q.id=?`, input.questionId);
    if (!q) throw new AppError('NOT_FOUND', '题目不存在');
    const tagMap = loadQuestionTags(ctx, [q.id]);
    const item = rowToQuestion(q, tagMap.get(q.id) || []);
    const participants = qall(ctx, 'SELECT * FROM participant WHERE exam_id=? ORDER BY student_id ASC', q.exam_id);
    const agg = aggregateOneQuestion(q, loadAggregateData(ctx, [q], participants));

    const gm = qall(ctx, `
      SELECT gm.*, c.scope_type, c.scope_label, c.population_key FROM group_metric gm
      JOIN exam_cohort c ON c.id=gm.cohort_id
      WHERE gm.question_id=? AND gm.active=1 AND gm.metric_kind IN ('OPTION_RATIO','OPTION_COUNT')
      ORDER BY c.scope_type ASC, gm.id ASC`, q.id);
    const optionStats = gm.map((r) => {
      const parsed = r.threshold_json && String(r.threshold_json).startsWith('{') ? parseJson<Row>(r.threshold_json, {}) : {};
      const option = parsed.option ?? parsed.optionKey ?? parsed.choice ?? (r.threshold_json && !String(r.threshold_json).startsWith('{') ? r.threshold_json : null);
      return {
        id: r.id, cohortId: r.cohort_id, scopeType: r.scope_type as ScopeType, scopeLabel: r.scope_label,
        metricKind: r.metric_kind, option: option === null ? null : String(option),
        value: r.value_num ?? null, valueNum: r.value_num ?? null, unit: r.unit,
        validCount: r.valid_count ?? null, threshold: r.threshold_json || null, sourceRefId: r.source_ref_id ?? null
      };
    });

    const textRow = qget(ctx, 'SELECT * FROM question_text WHERE question_id=?', q.id);
    const text = textRow ? {
      questionId: textRow.question_id, excerpt: textRow.excerpt ?? null, answerExcerpt: textRow.answer_excerpt ?? null,
      locator: textRow.locator ?? null, status: textRow.status, sourceAttachmentId: textRow.source_attachment_id ?? null
    } : null;

    const sourceRefIds = [...new Set([...(q.source_ref_id ? [q.source_ref_id] : []), ...agg.sourceRefIds, ...optionStats.map((o) => o.sourceRefId).filter(Boolean)])];
    return {
      item, question: item, ...item,
      tags: item.tags,
      stats: {
        validCount: agg.validCount, absentCount: agg.absentCount, notSelectedCount: agg.notSelectedCount,
        meanU: agg.meanU, scoreRate: agg.scoreRate, minU: agg.minPointsU, maxValueU: agg.maxValueU,
        minPointsU: agg.minPointsU, maxPointsU: agg.maxValueU, lossU: agg.lossU,
        fullScoreCount: agg.fullScoreCount, nonFullCount: agg.nonFullCount,
        unverifiedCount: agg.unverifiedCount, verificationState: agg.verificationState,
        nonFullStudents: agg.nonFullStudents, sourceRefIds: agg.sourceRefIds
      },
      validCount: agg.validCount, meanU: agg.meanU, scoreRate: agg.scoreRate, lossU: agg.lossU,
      maxPointsU: agg.maxValueU, minPointsU: agg.minPointsU, nonFullCount: agg.nonFullCount, fullScoreCount: agg.fullScoreCount,
      optionStats: optionStats.length ? optionStats : null,
      optionNote: optionStats.length ? null : '来源未提供选项统计，不推测选错选项',
      text, dataRevision: ctx.dbm.getDataRevision(), metricVersion: METRIC_VERSION, sourceRefIds
    };
  });
}

export interface StudentThresholdSummary {
  thresholdU: number;
  validStudentCount: number;
  belowCount: number;
  atOrAboveCount: number;
  excludedNoDataCount: number;
  students: Array<{
    studentId: string; sumPointsU: number; sumMaxU: number; scoreRate: number | null;
    validQuestionCount: number; below: boolean; sourceRefIds: string[];
  }>;
}

export function getQuestionAnalysis(ctx: ServiceContext, input: {
  examId: string; subjectCode?: string; examSubjectId?: string; classId?: string; studentId?: string;
  typeTagId?: string; typeCode?: string; sectionKey?: string; page?: number; pageSize?: number;
  studentAggregateThresholdU?: number;
}): Row {
  if (!input?.examId) throw new AppError('INVALID_ARGUMENT', 'examId 必填');
  if (input.studentAggregateThresholdU !== undefined && (!Number.isFinite(input.studentAggregateThresholdU) || input.studentAggregateThresholdU < 0)) {
    throw new AppError('INVALID_ARGUMENT', 'studentAggregateThresholdU 必须是非负有限数');
  }
  return cached(ctx, 'questions.getQuestionAnalysis', input, () => {
    const dataRevision = ctx.dbm.getDataRevision();
    if (!qget(ctx, 'SELECT id FROM exam WHERE id=?', input.examId)) throw new AppError('NOT_FOUND', '考试不存在');
    if (input.studentId && !qget(ctx, 'SELECT id FROM student WHERE id=?', input.studentId)) throw new AppError('NOT_FOUND', '学生不存在');

    const baseQuestions = loadQuestionsForExam(ctx, input.examId).filter((q) => matchesQuestionScope(q, input));
    const summaries = baseQuestions.filter((q) => q.node_kind === 'PAPER_SUMMARY');
    const allQuestions = filterByTypeTags(baseQuestions.filter((q) => q.node_kind !== 'PAPER_SUMMARY'), ctx, input.typeTagId, input.typeCode);
    let countable = allQuestions.filter((q) => q.node_kind === 'LEAF' && q.count_in_total === 1);
    // If a subject only imported GROUP totals marked count_in_total=1, expose them explicitly as limited-grain facts, never alongside child leaves.
    const esWithLeaves = new Set(countable.map((q) => q.exam_subject_id));
    const esPresent = [...new Set(allQuestions.map((q) => q.exam_subject_id))];
    const fallbackGroups: Row[] = [];
    for (const esId of esPresent) {
      if (esWithLeaves.has(esId)) continue;
      fallbackGroups.push(...allQuestions.filter((q) => q.exam_subject_id === esId && q.node_kind === 'GROUP' && q.count_in_total === 1));
    }
    if (fallbackGroups.length) countable = [...countable, ...fallbackGroups].sort((a, b) => a.display_order - b.display_order || String(a.id).localeCompare(String(b.id)));

    const participants = qall(ctx, 'SELECT * FROM participant WHERE exam_id=? ORDER BY student_id ASC, id ASC', input.examId);
    const data = loadAggregateData(ctx, [...countable, ...summaries], participants, input.classId);
    const countableWithAgg: Array<QuestionDto & Row> = countable.map((q) => {
      const item = rowToQuestion(q, loadQuestionTags(ctx, [q.id]).get(q.id) || []);
      return { ...item, ...aggregateOneQuestion(q, data), question: item };
    });
    const summaryRows: Array<QuestionDto & Row> = summaries.map((q) => {
      const item = rowToQuestion(q, loadQuestionTags(ctx, [q.id]).get(q.id) || []);
      return { ...item, ...aggregateOneQuestion(q, data), question: item };
    });

    const { page, pageSize, offset } = pageOf(input.page, input.pageSize);
    const items = countableWithAgg.slice(offset, offset + pageSize);

    let studentScores: Row[] | undefined;
    if (input.studentId) {
      const sp = qget(ctx, 'SELECT * FROM participant WHERE exam_id=? AND student_id=?', input.examId, input.studentId);
      studentScores = sp ? qall(ctx, `
        SELECT qs.*, q.external_code, q.display_number, q.max_u AS q_max_u FROM question_score qs
        JOIN question q ON q.id=qs.question_id
        WHERE qs.participant_id=? AND qs.active=1
          ${countable.length ? `AND qs.question_id IN (${inClause(countable.map((q) => q.id))})` : 'AND 1=0'}
        ORDER BY q.display_order ASC, q.id ASC`, sp.id, ...countable.map((q) => q.id)).map((r) => ({
        questionId: r.question_id, externalCode: r.external_code, displayNumber: r.display_number,
        pointsU: r.points_u ?? null, maxU: r.q_max_u ?? null, status: r.status, origin: r.origin,
        quality: r.quality, sourceRefId: r.source_ref_id ?? null
      })) : [];
    }

    let studentThresholdSummary: StudentThresholdSummary | undefined;
    if (input.classId && input.studentAggregateThresholdU !== undefined) {
      const thresholdU = input.studentAggregateThresholdU;
      const classParticipants = participants.filter((p) => p.historical_class_id === input.classId);
      const targetPIds = new Set(classParticipants.map((p) => p.id));
      const qMaxMap = new Map(countable.map((q) => [q.id, q.max_u as number | null]));
      const byStudent = new Map<string, { sumPointsU: number; sumMaxU: number; qSet: Set<string>; src: Set<string> }>();
      for (const p of classParticipants) byStudent.set(p.student_id, { sumPointsU: 0, sumMaxU: 0, qSet: new Set(), src: new Set() });
      for (const q of countable) {
        for (const f of data.factsByQuestion.get(q.id) || []) {
          if (!targetPIds.has(f.participant_id) || !effectiveQuestionFact(f)) continue;
          const maxU = qMaxMap.get(q.id);
          if (!maxU || maxU <= 0) continue;
          const entry = byStudent.get(f.student_id);
          if (!entry) continue;
          entry.sumPointsU += Number(f.points_u);
          entry.sumMaxU += maxU;
          entry.qSet.add(q.id);
          if (f.source_ref_id) entry.src.add(f.source_ref_id);
        }
      }
      const fullList = [...byStudent.entries()].map(([studentId, e]) => {
        const validQuestionCount = e.qSet.size;
        const valid = validQuestionCount > 0;
        const below = valid && e.sumPointsU < thresholdU;
        return {
          studentId, sumPointsU: e.sumPointsU, sumMaxU: e.sumMaxU,
          scoreRate: valid && e.sumMaxU > 0 ? (e.sumPointsU / e.sumMaxU) * 100 : null,
          validQuestionCount, below, sourceRefIds: [...e.src].sort()
        };
      }).sort((a, b) => {
        if (a.validQuestionCount === 0 && b.validQuestionCount > 0) return 1;
        if (a.validQuestionCount > 0 && b.validQuestionCount === 0) return -1;
        return a.sumPointsU - b.sumPointsU || a.studentId.localeCompare(b.studentId);
      });
      const validStudentCount = fullList.filter((s) => s.validQuestionCount > 0).length;
      const belowCount = fullList.filter((s) => s.below).length;
      studentThresholdSummary = {
        thresholdU, validStudentCount, belowCount, atOrAboveCount: validStudentCount - belowCount,
        excludedNoDataCount: fullList.length - validStudentCount,
        students: fullList.slice(0, 100)
      };
      Object.defineProperty(studentThresholdSummary, 'allStudents', { value: fullList, enumerable: false });
    }

    const overallReconcile = { MATCH: 0, MISMATCH: 0, INCOMPLETE: 0, UNCOMPARABLE: 0 };
    for (const esId of new Set(countable.map((q) => q.exam_subject_id))) {
      for (const r of data.reconcileByExamSubject.get(esId) || []) {
        if (r.state in overallReconcile) (overallReconcile as Row)[r.state]++;
      }
    }
    const warnings: string[] = [];
    if (fallbackGroups.length) warnings.push('部分科目缺少计分叶题，按 count_in_total=1 的 GROUP 父题粒度有限展示，未与子题重复合计');
    if (countableWithAgg.some((q) => q.unverifiedCount > 0)) warnings.push('部分逐题成绩质量为 UNVERIFIED（未核对），逐题统计展示已有事实并标注核对状态');
    return {
      examId: input.examId, subjectCode: input.subjectCode ?? null, classId: input.classId ?? null, studentId: input.studentId ?? null,
      items, summaryRows, total: countable.length, page, pageSize, dataRevision, metricVersion: METRIC_VERSION,
      reconcileSummary: overallReconcile,
      ...(studentScores ? { studentScores } : {}),
      ...(studentThresholdSummary ? { studentThresholdSummary } : {}),
      filter: { typeTagId: input.typeTagId ?? null, typeCode: input.typeCode ?? null, sectionKey: input.sectionKey ?? null },
      questionScopeDescription: `考试 ${input.examId}${input.subjectCode ? ` / ${input.subjectCode}` : ''}${input.classId ? ` / 历史班级 ${input.classId}` : ''}${input.typeCode || input.typeTagId ? ` / 已确认题型 ${input.typeCode || input.typeTagId}` : ''}${input.sectionKey ? ` / 分区 ${input.sectionKey}` : ''}：${countable.length} 个去重计分题`,
      warnings,
      sourceRefIds: [...new Set(countableWithAgg.flatMap((q) => q.sourceRefIds))]
    };
  });
}

export function setQuestionType(ctx: ServiceContext, input: {
  questionId: string; tagId: string; expectedRevision: number; reason?: string;
}): { item: QuestionDto; dataRevision: number } {
  if (!input?.questionId || !input.tagId) throw new AppError('INVALID_ARGUMENT', 'questionId 与 tagId 必填');
  if (!Number.isInteger(input.expectedRevision)) throw new AppError('INVALID_ARGUMENT', 'expectedRevision 必填');
  const q = qget(ctx, 'SELECT q.*, es.subject_code FROM question q JOIN exam_subject es ON es.id=q.exam_subject_id WHERE q.id=?', input.questionId);
  if (!q) throw new AppError('NOT_FOUND', '题目不存在');
  if (q.node_kind === 'PAPER_SUMMARY' || (q.node_kind !== 'LEAF' && q.count_in_total !== 1)) {
    throw new AppError('INVALID_ARGUMENT', '汇总或非计分节点不设置计分主分类');
  }
  const tag = qget(ctx, 'SELECT * FROM tag WHERE id=?', input.tagId);
  if (!tag) throw new AppError('NOT_FOUND', '题型标签不存在');
  if (tag.namespace !== 'QUESTION_TYPE') throw new AppError('INVALID_ARGUMENT', '主分类标签必须属于 QUESTION_TYPE namespace');
  if (tag.subject_code !== q.subject_code) throw new AppError('INVALID_ARGUMENT', '题型标签学科与题目学科不一致');
  if (tag.active !== 1) throw new AppError('INVALID_ARGUMENT', '不能设置已归档标签为主题型');

  const reason = input.reason?.trim() || '教师设置确认主题型';
  const res = ctx.dbm.transact(input.expectedRevision, 'MANUAL', reason, (tx) => {
    const ts = nowIso();
    const others = tx.db.prepare(`
      SELECT qt.* FROM question_tag qt JOIN tag t ON t.id=qt.tag_id
      WHERE qt.question_id=? AND qt.active=1 AND qt.status='CONFIRMED' AND qt.role='PRIMARY'
        AND t.namespace='QUESTION_TYPE' AND qt.tag_id<>?`).all(input.questionId, input.tagId) as Row[];
    for (const old of others) {
      const patch = { status: 'REJECTED', active: 1, note: `${old.note ? old.note + '；' : ''}${reason}`, updated_at: ts, revision: tx.nextRevision };
      tx.updateRow('question_tag', old.id, patch);
      const after = tx.db.prepare('SELECT * FROM question_tag WHERE id=?').get(old.id);
      tx.record({ entityType: 'question_tag', entityId: old.id, operation: 'UPDATE', before: old, after, beforeRevision: old.revision });
    }

    const existing = tx.db.prepare('SELECT * FROM question_tag WHERE question_id=? AND tag_id=?').get(input.questionId, input.tagId) as Row | undefined;
    if (existing) {
      if (existing.status === 'CONFIRMED' && existing.role === 'PRIMARY' && existing.active === 1) return true;
      const patch = { role: 'PRIMARY', status: 'CONFIRMED', origin: 'MANUAL', active: 1, note: reason, updated_at: ts, revision: tx.nextRevision };
      tx.updateRow('question_tag', existing.id, patch);
      const after = tx.db.prepare('SELECT * FROM question_tag WHERE id=?').get(existing.id);
      tx.record({ entityType: 'question_tag', entityId: existing.id, operation: 'UPDATE', before: existing, after, beforeRevision: existing.revision });
    } else {
      const row = {
        id: newId(), question_id: input.questionId, tag_id: input.tagId, role: 'PRIMARY', weight: null,
        status: 'CONFIRMED', origin: 'MANUAL', note: reason, source_ref_id: null, active: 1,
        created_at: ts, updated_at: ts, revision: tx.nextRevision
      };
      tx.insertRow('question_tag', row);
      tx.record({ entityType: 'question_tag', entityId: row.id, operation: 'INSERT', before: null, after: row });
    }
    return true;
  });
  if (res.changed) notifyMutation(ctx, res.dataRevision, '主题型已更新');
  const fresh = qget(ctx, 'SELECT q.*, es.subject_code FROM question q JOIN exam_subject es ON es.id=q.exam_subject_id WHERE q.id=?', input.questionId)!;
  const item = rowToQuestion(fresh, loadQuestionTags(ctx, [input.questionId]).get(input.questionId) || []);
  return { item, dataRevision: res.dataRevision };
}

export interface TypeTrendResult {
  items: TypeTrendItem[];
  tags: Array<{ id: string; code: string; label: string; taxonomyVersion: string }>;
  byTag: Record<string, TypeTrendItem[]>;
  warnings: string[];
  dataRevision: number;
  metricVersion: string;
  sourceRefIds: string[];
  minCoverage: number;
}

export function getTypeTrend(ctx: ServiceContext, input: {
  scope: AnalysisScope; subjectCode: string; tagIds?: string[]; studentId?: string; classId?: string;
  minCoverage?: number; equivalentTagIds?: Record<string, string[]>;
}): TypeTrendResult {
  if (!input?.subjectCode) throw new AppError('INVALID_ARGUMENT', 'subjectCode 必填');
  if (!input.scope) throw new AppError('INVALID_ARGUMENT', 'scope 必填');
  return cached(ctx, 'questions.getTypeTrend', input, () => {
    const scope = input.scope;
    const dataRevision = ctx.dbm.getDataRevision();
    const minCoverage = input.minCoverage !== undefined && Number.isFinite(input.minCoverage) ? Math.min(1, Math.max(0, input.minCoverage)) : 0.8;
    const warnings: string[] = [];

    let tags: Row[];
    if (input.tagIds?.length) {
      const rows = qall(ctx, `SELECT * FROM tag WHERE id IN (${inClause(input.tagIds)}) AND namespace='QUESTION_TYPE'`, ...input.tagIds);
      const byId = new Map(rows.map((r) => [r.id, r]));
      tags = input.tagIds.map((id) => byId.get(id)).filter(Boolean) as Row[];
      const wrongSubject = tags.filter((t) => t.subject_code !== input.subjectCode);
      if (wrongSubject.length) throw new AppError('INVALID_ARGUMENT', '题型标签学科与 subjectCode 不一致');
    } else {
      tags = qall(ctx, `
        SELECT DISTINCT t.* FROM tag t JOIN question_tag qt ON qt.tag_id=t.id AND qt.active=1 AND qt.status='CONFIRMED' AND qt.role='PRIMARY'
        WHERE t.subject_code=? AND t.namespace='QUESTION_TYPE' AND t.active=1
        ORDER BY t.code ASC, t.id ASC`, input.subjectCode);
      if (!tags.length) {
        warnings.push('暂无已确认 PRIMARY 题型标签，未确认标签不进入题型趋势统计');
      }
    }

    // Exam list from scope.examIds, or all non-archived exams having this subject within date bounds.
    const eWhere: string[] = [];
    const eParams: unknown[] = [];
    if (scope.examIds?.length) { eWhere.push(`e.id IN (${inClause(scope.examIds)})`); eParams.push(...scope.examIds); }
    if (!scope.includeArchived) eWhere.push("e.status <> 'ARCHIVED'");
    if (scope.startDate) { eWhere.push('e.exam_date>=?'); eParams.push(scope.startDate); }
    if (scope.endDate) { eWhere.push('e.exam_date<=?'); eParams.push(scope.endDate); }
    const exams = qall(ctx, `
      SELECT DISTINCT e.* FROM exam e JOIN exam_subject es ON es.exam_id=e.id
      WHERE es.subject_code=? AND es.status<>'ARCHIVED' ${eWhere.length ? 'AND ' + eWhere.join(' AND ') : ''}
      ORDER BY e.exam_date ASC, e.id ASC`, input.subjectCode, ...eParams);

    const items: TypeTrendItem[] = [];
    const byTag: Record<string, TypeTrendItem[]> = {};
    const sourceSet = new Set<string>();

    for (const tag of tags) {
      const explicitEquiv = input.equivalentTagIds?.[tag.id];
      const equivRows = explicitEquiv?.length
        ? qall(ctx, `SELECT id, taxonomy_version FROM tag WHERE id IN (${inClause(explicitEquiv)}) AND subject_code=? AND namespace='QUESTION_TYPE' AND code=?`, ...explicitEquiv, input.subjectCode, tag.code)
        : qall(ctx, `SELECT id, taxonomy_version FROM tag WHERE subject_code=? AND namespace='QUESTION_TYPE' AND code=? AND taxonomy_version=?`, input.subjectCode, tag.code, tag.taxonomy_version);
      const equivTagIds = [...new Set([tag.id, ...equivRows.map((r) => r.id)])];
      const tagSeries: TypeTrendItem[] = [];
      byTag[tag.id] = tagSeries;

      for (const exam of exams) {
        const questions = qall(ctx, `
          SELECT DISTINCT q.* FROM question q JOIN exam_subject es ON es.id=q.exam_subject_id
          JOIN question_tag qt ON qt.question_id=q.id AND qt.active=1 AND qt.status='CONFIRMED' AND qt.role='PRIMARY'
          WHERE es.exam_id=? AND es.subject_code=? AND q.active=1 AND q.node_kind='LEAF' AND q.count_in_total=1
            AND qt.tag_id IN (${inClause(equivTagIds)})
          ORDER BY q.display_order ASC, q.id ASC`, exam.id, input.subjectCode, ...equivTagIds);
        const expectedItemCount = questions.length;
        // G-14: if this type is not assigned in this exam, do not emit an entry in this type's series merely because the question number exists.
        if (!expectedItemCount) continue;

        const classId = input.classId || (scope.classIds?.length === 1 ? scope.classIds[0] : undefined);
        let targetParticipants: Row[];
        if (input.studentId) {
          const p = qget(ctx, 'SELECT * FROM participant WHERE exam_id=? AND student_id=?', exam.id, input.studentId);
          targetParticipants = p ? [p] : [];
        } else {
          targetParticipants = qall(ctx, 'SELECT * FROM participant WHERE exam_id=? ORDER BY student_id ASC, id ASC', exam.id)
            .filter((p) => (!classId || p.historical_class_id === classId) && p.participation_state !== 'ABSENT' && p.participation_state !== 'NOT_SELECTED');
          if (scope.studentIds?.length) targetParticipants = targetParticipants.filter((p) => scope.studentIds!.includes(p.student_id));
        }

        const qIds = questions.map((q) => q.id);
        const facts = targetParticipants.length ? qall(ctx, `
          SELECT qs.* FROM question_score qs
          WHERE qs.active=1 AND qs.status='VALID' AND qs.quality<>'CONFLICT'
            AND qs.participant_id IN (${inClause(targetParticipants.map((p) => p.id))})
            AND qs.question_id IN (${inClause(qIds)})`, ...targetParticipants.map((p) => p.id), ...qIds) : [];

        const validFacts = facts.filter((f) => {
          const q = questions.find((qq) => qq.id === f.question_id)!;
          return f.points_u !== null && Number.isFinite(Number(f.points_u)) && q.max_u !== null && Number(q.max_u) > 0;
        });
        const observedScoreU = validFacts.reduce((s, f) => s + Number(f.points_u), 0);
        const observedMaxU = validFacts.reduce((s, f) => {
          const q = questions.find((qq) => qq.id === f.question_id)!;
          return s + Number(q.max_u);
        }, 0);
        const expectedPerStudentKnown = questions.every((q) => q.max_u !== null && Number(q.max_u) > 0);
        const expectedPerStudentMaxU = expectedPerStudentKnown ? questions.reduce((s, q) => s + Number(q.max_u), 0) : null;
        // In class mode each (student, question) pair contributes to both observed and expected possible max so coverage stays within [0,1].
        const expectedSlots = input.studentId ? 1 : targetParticipants.length;
        const expectedTotalMaxU = expectedPerStudentMaxU !== null ? expectedPerStudentMaxU * expectedSlots : null;
        const coverage = expectedTotalMaxU && expectedTotalMaxU > 0 ? observedMaxU / expectedTotalMaxU : null;
        const rate = observedMaxU > 0 ? (observedScoreU / observedMaxU) * 100 : null;
        const lossU = observedMaxU - observedScoreU;
        const validQuestionIds = new Set(validFacts.map((f) => f.question_id));
        const srcIds = [...new Set([
          ...validFacts.map((f) => f.source_ref_id).filter(Boolean),
          ...questions.map((q) => q.source_ref_id).filter(Boolean)
        ])] as string[];
        for (const sr of srcIds) sourceSet.add(sr);

        const reasons: string[] = [
          `只统计已 CONFIRMED 且 tag.code=${tag.code}、taxonomy_version=${tag.taxonomy_version}（等价版本）的计分叶题`,
          '题型率=Σ有效题得分/Σ有效满分（班级为所有有效学生-题对加权汇总）',
          `标签版本 ${tag.taxonomy_version}`
        ];
        if (coverage === null) reasons.push('预期满分未知或目标学生集合为空，覆盖率未知，不能判为完整可比');
        else {
          if (coverage < 1 - 1e-12) reasons.push(`部分覆盖（coverage=${coverage.toFixed(4)}），不冒充完整结论`);
          if (coverage < minCoverage) reasons.push(`coverage=${coverage.toFixed(4)} 低于最低可比阈值 ${minCoverage}，仅展示可用子集`);
        }
        if (!input.studentId || targetParticipants.length === 0) {
          if (!targetParticipants.length) reasons.push(input.studentId ? '该生当次无参与记录或缺考，缺失不补0' : '范围内无当次历史班级参评学生');
        }
        if (input.studentId && !validFacts.length) reasons.push('该生当次无该题型有效题分（缺考/缺失不补0）');
        const comparable = rate !== null && coverage !== null && coverage >= minCoverage && expectedItemCount > 0;

        tagSeries.push({
          examId: exam.id, examName: exam.name, examDate: exam.exam_date,
          tagId: tag.id, tagCode: tag.code, tagLabel: tag.label,
          observedScoreU, observedMaxU, rate, lossU,
          validItemCount: validQuestionIds.size, expectedItemCount, coverage, comparable, reasons, sourceRefIds: srcIds,
          taxonomyVersion: tag.taxonomy_version, partial: coverage !== null && coverage < 1 - 1e-12,
          expectedMaxU: expectedTotalMaxU, expectedPerStudentMaxU, validScoreCount: validFacts.length,
          studentCount: targetParticipants.length, unverifiedCount: validFacts.filter((f) => f.quality === 'UNVERIFIED').length
        } as TypeTrendItem);
      }
      items.push(...tagSeries);
    }

    items.sort((a, b) => String(a.tagCode).localeCompare(String(b.tagCode)) || String(a.examDate).localeCompare(String(b.examDate)) || a.examId.localeCompare(b.examId));
    for (const tag of tags) {
      byTag[tag.id] = items.filter((i) => i.tagId === tag.id);
    }
    return {
      items,
      tags: tags.map((t) => ({ id: t.id, code: t.code, label: t.label, taxonomyVersion: t.taxonomy_version })),
      byTag, warnings, dataRevision, metricVersion: METRIC_VERSION, sourceRefIds: [...sourceSet], minCoverage
    };
  });
}

export function getQuestionReconcileList(ctx: ServiceContext, input: {
  examSubjectId: string; state?: string; page?: number; pageSize?: number;
}): PageResult<Row> & { counts: Record<string, number>; metricVersion: string } {
  if (!input?.examSubjectId) throw new AppError('INVALID_ARGUMENT', 'examSubjectId 必填');
  const states = ['MATCH', 'MISMATCH', 'INCOMPLETE', 'UNCOMPARABLE'];
  if (input.state && !states.includes(input.state)) throw new AppError('INVALID_ARGUMENT', '核对状态不合法');
  return cached(ctx, 'questions.getQuestionReconcileList', input, () => {
    if (!qget(ctx, 'SELECT id FROM exam_subject WHERE id=?', input.examSubjectId)) throw new AppError('NOT_FOUND', '考试学科不存在');
    const where = ['qr.exam_subject_id=?'];
    const params: unknown[] = [input.examSubjectId];
    if (input.state) { where.push('qr.state=?'); params.push(input.state); }
    const total = Number(qget(ctx, `SELECT COUNT(*) AS n FROM question_reconcile qr WHERE ${where.join(' AND ')}`, ...params)?.n || 0);
    const { page, pageSize, offset } = pageOf(input.page, input.pageSize);
    const rows = qall(ctx, `
      SELECT qr.*, s.display_name AS student_name, p.student_id FROM question_reconcile qr
      JOIN participant p ON p.id=qr.participant_id JOIN student s ON s.id=p.student_id
      WHERE ${where.join(' AND ')} ORDER BY s.display_name ASC, p.student_id ASC LIMIT ? OFFSET ?`, ...params, pageSize, offset);
    const countRows = qall(ctx, 'SELECT state, COUNT(*) AS n FROM question_reconcile WHERE exam_subject_id=? GROUP BY state', input.examSubjectId);
    const counts: Record<string, number> = { MATCH: 0, MISMATCH: 0, INCOMPLETE: 0, UNCOMPARABLE: 0 };
    for (const r of countRows) counts[r.state] = Number(r.n);
    return {
      items: rows.map((r) => ({
        id: r.id, participantId: r.participant_id, studentId: r.student_id, studentName: r.student_name,
        examSubjectId: r.exam_subject_id, leafSumU: r.leaf_sum_u ?? null, officialRawU: r.official_raw_u ?? null,
        deltaU: r.delta_u ?? null, state: r.state, methodVersion: r.method_version, method_version: r.method_version,
        revision: r.revision, createdAt: r.created_at, updatedAt: r.updated_at
      })),
      total, page, pageSize, dataRevision: ctx.dbm.getDataRevision(), counts, metricVersion: METRIC_VERSION
    };
  });
}

/**
 * Rebuild only the question_reconcile cache from existing question_score facts and official RAW score_fact.
 * Never modifies score_fact official scores.
 */
export function refreshQuestionReconcile(ctx: ServiceContext, input: {
  examSubjectId: string; expectedRevision?: number; guard?: WriteGuard; reason?: string;
}): { examSubjectId: string; processedCount: number; dataRevision: number } {
  if (!input?.examSubjectId) throw new AppError('INVALID_ARGUMENT', 'examSubjectId 必填');
  const es = qget(ctx, 'SELECT * FROM exam_subject WHERE id=?', input.examSubjectId);
  if (!es) throw new AppError('NOT_FOUND', '考试学科不存在');
  const expectedRevision = input.guard?.expectedRevision ?? input.expectedRevision ?? ctx.dbm.getDataRevision();
  const res = ctx.dbm.transact(expectedRevision, 'OTHER', input.reason || input.guard?.reason || '按既有逐题事实重算对账缓存（不改官方分）', (tx) => {
    const ts = nowIso();
    const questions = tx.db.prepare(`
      SELECT * FROM question WHERE exam_subject_id=? AND active=1 AND node_kind='LEAF' AND count_in_total=1
      ORDER BY display_order ASC, id ASC`).all(input.examSubjectId) as Row[];
    const qIds = questions.map((q) => q.id);
    const rawMetrics = tx.db.prepare("SELECT id FROM score_metric WHERE exam_subject_id=? AND score_basis='RAW' ORDER BY id ASC").all(input.examSubjectId) as Row[];
    const rawMetricIds = rawMetrics.map((m) => m.id);
    const participants = tx.db.prepare('SELECT * FROM participant WHERE exam_id=? ORDER BY student_id ASC, id ASC').all(es.exam_id) as Row[];

    for (const p of participants) {
      let officialRawU: number | null = null;
      if (rawMetricIds.length) {
        const row = tx.db.prepare(`
          SELECT points_u FROM score_fact WHERE participant_id=? AND active=1 AND value_status='VALID' AND quality<>'CONFLICT'
            AND metric_id IN (${inClause(rawMetricIds)}) ORDER BY metric_id ASC LIMIT 1`).get(p.id, ...rawMetricIds) as Row | undefined;
        if (row && row.points_u !== null) officialRawU = Number(row.points_u);
      }
      const facts = qIds.length ? tx.db.prepare(`
        SELECT * FROM question_score WHERE participant_id=? AND active=1 AND question_id IN (${inClause(qIds)})`).all(p.id, ...qIds) as Row[] : [];
      const validFacts = facts.filter((f) => f.status === 'VALID' && f.quality !== 'CONFLICT' && f.points_u !== null);
      const complete = questions.length > 0 && validFacts.length === questions.length;
      const leafSumU = validFacts.length ? validFacts.reduce((s, f) => s + Number(f.points_u), 0) : null;
      let state: string;
      if (!questions.length || officialRawU === null) state = 'UNCOMPARABLE';
      else if (!complete) state = 'INCOMPLETE';
      else state = leafSumU === officialRawU ? 'MATCH' : 'MISMATCH';
      const deltaU = leafSumU !== null && officialRawU !== null ? leafSumU - officialRawU : null;

      const existing = tx.db.prepare('SELECT * FROM question_reconcile WHERE participant_id=? AND exam_subject_id=?').get(p.id, input.examSubjectId) as Row | undefined;
      if (existing) {
        const patch = { leaf_sum_u: leafSumU, official_raw_u: officialRawU, delta_u: deltaU, state, method_version: METRIC_VERSION, revision: tx.nextRevision, updated_at: ts };
        if (existing.leaf_sum_u !== patch.leaf_sum_u || existing.official_raw_u !== patch.official_raw_u || existing.delta_u !== patch.delta_u || existing.state !== patch.state) {
          tx.updateRow('question_reconcile', existing.id, patch);
          const after = tx.db.prepare('SELECT * FROM question_reconcile WHERE id=?').get(existing.id);
          tx.record({ entityType: 'question_reconcile', entityId: existing.id, operation: 'UPDATE', before: existing, after, beforeRevision: existing.revision });
        }
      } else {
        const row = {
          id: newId(), participant_id: p.id, exam_subject_id: input.examSubjectId,
          leaf_sum_u: leafSumU, official_raw_u: officialRawU, delta_u: deltaU, state,
          method_version: METRIC_VERSION, revision: tx.nextRevision, created_at: ts, updated_at: ts
        };
        tx.insertRow('question_reconcile', row);
        tx.record({ entityType: 'question_reconcile', entityId: row.id, operation: 'INSERT', before: null, after: row });
      }
    }
    return true;
  });
  if (res.changed) notifyMutation(ctx, res.dataRevision, '逐题对账缓存已重算');
  const processedCount = Number((ctx.dbm.db.prepare('SELECT COUNT(*) AS n FROM question_reconcile WHERE exam_subject_id=?').get(input.examSubjectId) as Row).n || 0);
  return { examSubjectId: input.examSubjectId, processedCount, dataRevision: res.dataRevision };
}

export function getQuestionHeatmap(ctx: ServiceContext, input: {
  scope: AnalysisScope; subjectCode: string; studentId?: string; classId?: string; tagIds?: string[];
}): Row {
  const trend = getTypeTrend(ctx, input);
  const rows: Row[] = trend.items.map((it) => ({
    tagId: it.tagId, tagCode: it.tagCode, tagLabel: it.tagLabel, examId: it.examId, examName: it.examName, examDate: it.examDate,
    scoreRate: it.rate, lossU: it.lossU, lossRatio: it.observedMaxU > 0 ? it.lossU / it.observedMaxU : null,
    validItemCount: it.validItemCount, expectedItemCount: it.expectedItemCount, coverage: it.coverage,
    comparable: it.comparable, reasons: it.reasons, sourceRefIds: it.sourceRefIds
  }));
  return { items: rows, rows, dataRevision: ctx.dbm.getDataRevision(), metricVersion: METRIC_VERSION, warnings: trend.warnings };
}

