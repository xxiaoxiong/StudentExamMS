import { AppError, METRIC_VERSION } from '../../shared/contracts/common';
import { SUBJECT_DISPLAY_NAMES } from '../../shared/contracts/domain';
import type { ServiceContext } from './context';

/**
 * Local-only read retrieval tools used by the offline local assistant.
 * They never leave the machine: all rows are LOCAL_ONLY and are not exposed in the model tool whitelist.
 * Every numeric value is read from the workspace database; no estimation or synthesis.
 */

type Row = Record<string, unknown>;
type MutableRow = Record<string, any>;
type EgressClass = 'LOCAL_ONLY' | 'AGGREGATE' | 'INDIVIDUAL_DETAIL';
type ToolState = 'OK' | 'NO_DATA' | 'NOT_COMPARABLE';

export interface LocalRetrievalInjected {
  workspaceId: string;
  allowedClassIds?: string[];
  allowCrossClass: boolean;
  dataRevision: number;
  maxRows: number;
}

export interface LocalRetrievalResult {
  rows: Row[];
  summary?: Row;
  warnings: string[];
  totalCount: number;
  sourceRefIds: string[];
  egressClass: EgressClass;
  state: ToolState;
  dataRevision: number;
  metricVersion: string;
  truncated: boolean;
}

export const LOCAL_RETRIEVAL_TOOL_NAMES = [
  'local_workspace_overview',
  'local_list_classes',
  'local_list_students',
  'local_get_exam_detail',
  'local_get_class_ranking',
  'local_get_question_catalog',
  'local_get_absentees',
  'local_get_knowledge_catalog',
  'local_get_followup_details',
  'local_get_report_history',
  'local_get_import_history',
  'local_search'
] as const;

export type LocalRetrievalToolName = (typeof LOCAL_RETRIEVAL_TOOL_NAMES)[number];

export function isLocalRetrievalTool(name: string): boolean {
  return (LOCAL_RETRIEVAL_TOOL_NAMES as readonly string[]).includes(name);
}

const ALLOWED_KEYS: Record<LocalRetrievalToolName, ReadonlySet<string>> = {
  local_workspace_overview: new Set([]),
  local_list_classes: new Set(['text', 'limit']),
  local_list_students: new Set(['classId', 'text', 'limit']),
  local_get_exam_detail: new Set(['examId', 'classId']),
  local_get_class_ranking: new Set(['classId', 'examId', 'subjectCode', 'metricCode', 'limit', 'order']),
  local_get_question_catalog: new Set(['examId', 'subjectCode', 'studentId', 'classId', 'questionCode', 'text', 'sectionKey', 'sort', 'limit']),
  local_get_absentees: new Set(['examId', 'classId', 'subjectCode', 'includeZero']),
  local_get_knowledge_catalog: new Set(['subjectCode', 'namespace', 'text', 'limit']),
  local_get_followup_details: new Set(['studentId', 'classId', 'state', 'text', 'limit']),
  local_get_report_history: new Set(['type', 'text', 'limit']),
  local_get_import_history: new Set(['examId', 'limit']),
  local_search: new Set(['query', 'limit', 'kinds'])
};

const FOLLOWUP_STATE_LABEL: Record<string, string> = {
  OPEN: '开放跟进中',
  REVIEW: '待复查',
  RESOLVED: '已解决',
  ARCHIVED: '已归档'
};

const ENTRY_KIND_LABEL: Record<string, string> = {
  OBSERVATION: '观察',
  ACTION: '行动',
  REVIEW: '复查'
};

const VALUE_STATUS_LABEL: Record<string, string> = {
  VALID: '有效',
  ABSENT: '缺考',
  NOT_SELECTED: '未选考',
  NOT_SCANNED: '未扫描',
  MISSING: '缺失',
  PENDING: '待确认'
};

const TAG_NAMESPACE_LABEL: Record<string, string> = {
  KNOWLEDGE: '知识点',
  QUESTION_TYPE: '题型',
  SKILL: '技能'
};

const IMPORT_STATE_LABEL: Record<string, string> = {
  DISCOVERING: '发现文件',
  PARSING: '解析中',
  NEEDS_MAPPING: '待列映射',
  VALIDATING: '校验中',
  NEEDS_RESOLUTION: '待核对',
  READY: '待确认提交',
  COMMITTING: '提交中',
  COMMITTED: '已提交',
  REVERTED: '已撤回',
  CANCELLED: '已取消',
  FAILED: '失败'
};

const IMPORT_KIND_LABEL: Record<string, string> = {
  ROSTER: '名册导入',
  EXAM: '成绩/逐题导入',
  MANUAL: '手动录入'
};

const REPORT_TYPE_LABEL: Record<string, string> = {
  CLASS: '班级讲评报告',
  STUDENT: '学生个人报告',
  FOLLOWUP_SUMMARY: '教学跟进汇总',
  EXAM: '考试报告',
  SCHOOL: '学校报告'
};

function qall(ctx: ServiceContext, sql: string, ...params: unknown[]): MutableRow[] {
  return ctx.dbm.db.prepare(sql).all(...params) as MutableRow[];
}
function qget(ctx: ServiceContext, sql: string, ...params: unknown[]): MutableRow | undefined {
  return ctx.dbm.db.prepare(sql).get(...params) as MutableRow | undefined;
}
function inClause(ids: unknown[]): string {
  return ids.map(() => '?').join(',');
}
function likeParam(query: string): string {
  return '%' + query.replace(/[\\%_]/g, (m) => '\\' + m) + '%';
}
function clampInt(v: unknown, min: number, max: number, def: number): number {
  if (v === undefined || v === null) return def;
  if (typeof v !== 'number' || !Number.isFinite(v)) throw new AppError('INVALID_ARGUMENT', 'limit 必须是数字');
  return Math.min(max, Math.max(min, Math.floor(v)));
}
function round(v: number | null | undefined, digits = 2): number | null {
  if (v === null || v === undefined || !Number.isFinite(v)) return null;
  const f = 10 ** digits;
  return Math.round(v * f) / f;
}
function safeJson(text: unknown, fallback: unknown): unknown {
  if (typeof text !== 'string' || !text) return fallback;
  try { return JSON.parse(text); } catch { return fallback; }
}
function ostring(v: unknown): string {
  return v === null || v === undefined ? '' : String(v);
}
function snippet(text: unknown, max = 80): string {
  const s = ostring(text).replace(/\s+/g, ' ').trim();
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

function checkArgs(tool: LocalRetrievalToolName, raw: unknown): MutableRow {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new AppError('INVALID_ARGUMENT', '检索参数必须是对象');
  const proto = Object.getPrototypeOf(raw);
  if (proto !== Object.prototype && proto !== null) throw new AppError('INVALID_ARGUMENT', '检索参数必须是普通对象');
  const allowed = ALLOWED_KEYS[tool];
  for (const k of Object.keys(raw as Record<string, unknown>)) {
    if (k === '__proto__' || k === 'prototype' || k === 'constructor' || !allowed.has(k)) {
      throw new AppError('INVALID_ARGUMENT', `工具 ${tool} 不允许参数键：${k}`);
    }
  }
  return raw as MutableRow;
}

function strArg(args: MutableRow, key: string, maxLen = 120): string | undefined {
  const v = args[key];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== 'string' || v.length > maxLen) throw new AppError('INVALID_ARGUMENT', `${key} 必须是有效字符串`);
  const t = v.trim();
  return t || undefined;
}

function hasClassRestriction(injected: LocalRetrievalInjected): boolean {
  return !injected.allowCrossClass && Boolean(injected.allowedClassIds && injected.allowedClassIds.length);
}

function authorizeClass(injected: LocalRetrievalInjected, classId: string | undefined): void {
  if (!classId || !hasClassRestriction(injected)) return;
  if (!(injected.allowedClassIds || []).includes(classId)) throw new AppError('NOT_AUTHORIZED', '请求范围超出已授权班级范围');
}

function classScopeSql(classIds: string[]): { sql: string; params: unknown[] } {
  const ph = inClause(classIds);
  return {
    sql: `(p.historical_class_id IN (${ph}) OR (p.historical_class_id IS NULL AND EXISTS (SELECT 1 FROM class_membership cm WHERE cm.student_id=p.student_id AND cm.status='ACTIVE' AND cm.class_id IN (${ph}))))`,
    params: [...classIds, ...classIds]
  };
}

function authorizeStudent(ctx: ServiceContext, injected: LocalRetrievalInjected, studentId: string): void {
  const s = qget(ctx, 'SELECT id FROM student WHERE id=?', studentId);
  if (!s) throw new AppError('NOT_FOUND', `学生不存在：${studentId}`);
  if (!hasClassRestriction(injected)) return;
  const allowed = injected.allowedClassIds || [];
  const ph = inClause(allowed);
  const p = qget(ctx, `SELECT 1 AS ok FROM participant WHERE student_id=? AND historical_class_id IN (${ph}) LIMIT 1`, studentId, ...allowed);
  if (p) return;
  const m = qget(ctx, `SELECT 1 AS ok FROM class_membership WHERE student_id=? AND class_id IN (${ph}) LIMIT 1`, studentId, ...allowed);
  if (!m) throw new AppError('NOT_AUTHORIZED', '无法确认学生在已授权班级范围内，拒绝越权查询');
}

function ensureExam(ctx: ServiceContext, examId: string): MutableRow {
  const e = qget(ctx, 'SELECT * FROM exam WHERE id=?', examId);
  if (!e) throw new AppError('NOT_FOUND', `考试不存在：${examId}`);
  return e;
}

function ensureClass(ctx: ServiceContext, classId: string): MutableRow {
  const c = qget(ctx, 'SELECT * FROM class WHERE id=?', classId);
  if (!c) throw new AppError('NOT_FOUND', `班级不存在：${classId}`);
  return c;
}

function makeResult(
  ctx: ServiceContext,
  partial: Partial<LocalRetrievalResult> & { rows: Row[] }
): LocalRetrievalResult {
  const totalCount = partial.totalCount ?? partial.rows.length;
  const state: ToolState = partial.state || (partial.rows.length ? 'OK' : 'NO_DATA');
  return {
    rows: partial.rows,
    ...(partial.summary ? { summary: partial.summary } : {}),
    warnings: partial.warnings || [],
    totalCount,
    sourceRefIds: partial.sourceRefIds || [],
    egressClass: partial.egressClass || 'LOCAL_ONLY',
    state,
    dataRevision: ctx.dbm.getDataRevision(),
    metricVersion: METRIC_VERSION,
    truncated: partial.truncated ?? partial.rows.length < totalCount
  };
}

function subjectLabel(code: string): string {
  return SUBJECT_DISPLAY_NAMES[code] || code;
}

function availableSubjectCodes(ctx: ServiceContext, examId: string): string[] {
  return qall(ctx, "SELECT DISTINCT subject_code FROM exam_subject WHERE exam_id=? AND status='ACTIVE' ORDER BY subject_code", examId).map((r) => String(r.subject_code));
}

function pickSubjectMetric(ctx: ServiceContext, examId: string, subjectCode?: string): { metricCode: string; metricName: string; subjectCode: string; maxU: number | null; scoreBasis: string } | null {
  const subs = availableSubjectCodes(ctx, examId);
  let code = subjectCode;
  if (!code) {
    if (subs.includes('history')) code = 'history';
    else code = subs[0];
  }
  if (!code || !subs.includes(code)) return null;
  const rows = qall(
    ctx,
    `SELECT sm.metric_code, sm.display_name, sm.max_u, sm.score_basis, es.subject_code
     FROM score_metric sm JOIN exam_subject es ON es.id=sm.exam_subject_id
     WHERE sm.exam_id=? AND es.subject_code=? AND sm.kind='SUBJECT' ORDER BY CASE WHEN sm.score_basis='RAW' THEN 0 ELSE 1 END, sm.id`,
    examId, code
  );
  if (!rows.length) return null;
  const chosen = rows[0];
  return {
    metricCode: String(chosen.metric_code),
    metricName: String(chosen.display_name || subjectLabel(code)),
    subjectCode: String(chosen.subject_code || code),
    maxU: typeof chosen.max_u === 'number' ? chosen.max_u : null,
    scoreBasis: String(chosen.score_basis || 'RAW')
  };
}

function participantCountsByStatus(ctx: ServiceContext, examId: string, metricId: string | null, classIds?: string[]): MutableRow {
  if (!metricId) {
    return { validCount: 0, absentCount: 0, notSelectedCount: 0, notScannedCount: 0, missingCount: 0, zeroCount: 0, totalRows: 0, meanU: null, maxPtsU: null, minPtsU: null };
  }
  const where = ['p.exam_id=?', 'sf.metric_id=?', 'sf.active=1'];
  const params: unknown[] = [examId, metricId];
  if (classIds && classIds.length) {
    const scope = classScopeSql(classIds);
    where.push(scope.sql);
    params.push(...scope.params);
  }
  const r = qget(
    ctx,
    `SELECT
      COUNT(CASE WHEN sf.value_status='VALID' THEN 1 END) AS valid_count,
      COUNT(CASE WHEN sf.value_status='ABSENT' THEN 1 END) AS absent_count,
      COUNT(CASE WHEN sf.value_status='NOT_SELECTED' THEN 1 END) AS not_selected_count,
      COUNT(CASE WHEN sf.value_status='NOT_SCANNED' THEN 1 END) AS not_scanned_count,
      COUNT(CASE WHEN sf.value_status='MISSING' OR sf.value_status='PENDING' THEN 1 END) AS missing_count,
      COUNT(CASE WHEN sf.value_status='VALID' AND sf.points_u=0 THEN 1 END) AS zero_count,
      AVG(CASE WHEN sf.value_status='VALID' THEN sf.points_u END) AS mean_u,
      MAX(CASE WHEN sf.value_status='VALID' THEN sf.points_u END) AS max_pts_u,
      MIN(CASE WHEN sf.value_status='VALID' THEN sf.points_u END) AS min_pts_u,
      COUNT(*) AS total_rows
     FROM score_fact sf JOIN participant p ON p.id=sf.participant_id
     WHERE ${where.join(' AND ')}`,
    ...params
  ) || {};
  return r;
}

function answerTypeAndKnowledgeTags(ctx: ServiceContext, examId: string, subjectCode: string): Map<string, { type: string[]; knowledge: string[] }> {
  const tags = qall(
    ctx,
    `SELECT qt.question_id, t.namespace, t.label
     FROM question_tag qt JOIN tag t ON t.id=qt.tag_id JOIN question q ON q.id=qt.question_id
     JOIN exam_subject es ON es.id=q.exam_subject_id
     WHERE es.exam_id=? AND es.subject_code=? AND qt.active=1 AND qt.status='CONFIRMED' AND t.active=1
     ORDER BY t.namespace, t.label`,
    examId, subjectCode
  );
  const map = new Map<string, { type: string[]; knowledge: string[] }>();
  for (const t of tags) {
    const qid = String(t.question_id);
    if (!map.has(qid)) map.set(qid, { type: [], knowledge: [] });
    const entry = map.get(qid)!;
    if (t.namespace === 'QUESTION_TYPE') entry.type.push(String(t.label));
    else if (t.namespace === 'KNOWLEDGE') entry.knowledge.push(String(t.label));
  }
  return map;
}

export function executeLocalRetrievalQuery(
  ctx: ServiceContext,
  rawToolName: string,
  rawArgs: Record<string, unknown>,
  injected: LocalRetrievalInjected
): LocalRetrievalResult {
  if (!injected || typeof injected.workspaceId !== 'string' || injected.workspaceId !== ctx.dbm.workspaceId) {
    throw new AppError('NOT_AUTHORIZED', '检索请求超出当前工作区');
  }
  if (typeof injected.dataRevision !== 'number') throw new AppError('INVALID_ARGUMENT', '缺少数据版本');
  const currentRevision = ctx.dbm.getDataRevision();
  if (currentRevision !== injected.dataRevision) {
    throw new AppError('STALE_REVISION', `查询数据版本已变化（当前 ${currentRevision}，快照 ${injected.dataRevision}），请刷新后重试`);
  }
  if (!isLocalRetrievalTool(rawToolName)) throw new AppError('INVALID_ARGUMENT', '未知或不允许的本地检索工具');
  const tool = rawToolName as LocalRetrievalToolName;
  const a = checkArgs(tool, rawArgs);
  const maxRows = Number.isFinite(Number(injected.maxRows)) ? Math.min(100, Math.max(1, Math.floor(Number(injected.maxRows)))) : 50;

  switch (tool) {
    case 'local_workspace_overview': {
      const classRows = qall(ctx, "SELECT id, name FROM class WHERE status='ACTIVE' ORDER BY name");
      const classCount = classRows.length;
      const studentCount = Number(qget(ctx, "SELECT COUNT(*) AS n FROM student WHERE status='ACTIVE'")?.n || 0);
      const examRows = qall(ctx, "SELECT id, name, exam_date, status FROM exam ORDER BY exam_date DESC, id DESC");
      const examCount = examRows.length;
      const historyExamIds = new Set(qall(ctx, "SELECT DISTINCT exam_id FROM exam_subject WHERE subject_code='history' AND status='ACTIVE'").map((r) => String(r.exam_id)));
      const historyExams = examRows.filter((e) => historyExamIds.has(String(e.id)));
      const leafQuestionCount = Number(qget(ctx, "SELECT COUNT(*) AS n FROM question WHERE active=1 AND node_kind='LEAF' AND count_in_total=1")?.n || 0);
      const scoredQuestionCount = Number(qget(ctx, "SELECT COUNT(DISTINCT question_id) AS n FROM question_score WHERE active=1")?.n || 0);
      const taggedQuestionCount = Number(qget(ctx, "SELECT COUNT(DISTINCT qt.question_id) AS n FROM question_tag qt JOIN tag t ON t.id=qt.tag_id WHERE qt.active=1 AND qt.status='CONFIRMED' AND t.active=1")?.n || 0);
      const questionScoreCount = Number(qget(ctx, "SELECT COUNT(*) AS n FROM question_score WHERE active=1")?.n || 0);
      const tagRows = qall(ctx, 'SELECT namespace, COUNT(*) AS n FROM tag WHERE active=1 GROUP BY namespace');
      const tagCount = tagRows.reduce((sum, r) => sum + Number(r.n || 0), 0);
      const followupRows = qall(ctx, 'SELECT state, COUNT(*) AS n FROM followup GROUP BY state');
      const followupTotal = followupRows.reduce((sum, r) => sum + Number(r.n || 0), 0);
      const reportCount = Number(qget(ctx, 'SELECT COUNT(*) AS n FROM report_record')?.n || 0);
      const importCount = Number(qget(ctx, 'SELECT COUNT(*) AS n FROM import_batch')?.n || 0);
      const aiSessionCount = Number(qget(ctx, 'SELECT COUNT(*) AS n FROM ai_session')?.n || 0);
      const aiDraftCount = Number(qget(ctx, 'SELECT COUNT(*) AS n FROM ai_draft')?.n || 0);
      const followupStateText = followupRows.length
        ? followupRows.map((r) => `${FOLLOWUP_STATE_LABEL[String(r.state)] || String(r.state)} ${Number(r.n)}`).join('、')
        : '暂无';
      const rows: Row[] = [
        { 模块: '班级', 数量: classCount, 说明: classRows.length ? classRows.map((c) => String(c.name)).join('、') : '暂无班级' },
        { 模块: '学生', 数量: studentCount, 说明: '状态为在读的学生档案' },
        { 模块: '考试', 数量: examCount, 说明: examRows.length ? examRows.slice(0, 6).map((e) => `${e.name}（${e.exam_date}）`).join('、') : '暂无考试' },
        { 模块: '历史考试', 数量: historyExams.length, 说明: historyExams.length ? historyExams.map((e) => String(e.name)).join('、') : '暂未导入历史成绩' },
        { 模块: '试题与逐题数据', 数量: leafQuestionCount, 说明: `${scoredQuestionCount} 道题有逐题得分，${questionScoreCount} 条逐题记录，${taggedQuestionCount} 道题已确认标签` },
        { 模块: '知识点/题型标签', 数量: tagCount, 说明: tagRows.length ? tagRows.map((r) => `${TAG_NAMESPACE_LABEL[String(r.namespace)] || String(r.namespace)} ${Number(r.n)}`).join('、') : '暂无标签' },
        { 模块: '教学跟进', 数量: followupTotal, 说明: followupStateText },
        { 模块: '导出报告', 数量: reportCount, 说明: reportCount ? '已生成报告记录可在报告页查看' : '暂无报告记录' },
        { 模块: '导入批次', 数量: importCount, 说明: importCount ? '可在数据导入中心查看导入历史' : '暂无导入记录' },
        { 模块: 'AI 会话与草稿', 数量: aiSessionCount + aiDraftCount, 说明: `${aiSessionCount} 个会话，${aiDraftCount} 份草稿` }
      ];
      return makeResult(ctx, {
        rows,
        state: 'OK',
        summary: {
          classCount, studentCount, examCount, historyExamCount: historyExams.length,
          leafQuestionCount, scoredQuestionCount, taggedQuestionCount, tagCount, followupTotal, reportCount, importCount, aiSessionCount, aiDraftCount
        }
      });
    }

    case 'local_list_classes': {
      const text = strArg(a, 'text', 60);
      const limit = clampInt(a.limit, 1, 100, 50);
      const where: string[] = ["c.status='ACTIVE'"];
      const params: unknown[] = [];
      if (text) { where.push("(c.name LIKE ? ESCAPE '\\' OR c.class_code LIKE ? ESCAPE '\\' OR c.school_name LIKE ? ESCAPE '\\')"); params.push(likeParam(text), likeParam(text), likeParam(text)); }
      if (hasClassRestriction(injected)) {
        const allowed = injected.allowedClassIds || [];
        if (!allowed.length) return makeResult(ctx, { rows: [], state: 'NO_DATA', warnings: ['当前授权范围内没有可用班级'] });
        where.push(`c.id IN (${inClause(allowed)})`); params.push(...allowed);
      }
      const all = qall(
        ctx,
        `SELECT c.id, c.name, c.school_name, c.grade, c.academic_year, c.selection_group, c.status,
          (SELECT COUNT(*) FROM class_membership cm JOIN student s ON s.id=cm.student_id WHERE cm.class_id=c.id AND cm.status='ACTIVE' AND s.status='ACTIVE') AS student_count,
          (SELECT COUNT(DISTINCT p.exam_id) FROM participant p WHERE p.historical_class_id=c.id) AS exam_count
         FROM class c WHERE ${where.join(' AND ')} ORDER BY c.academic_year DESC, c.name, c.id`,
        ...params
      );
      const rows: Row[] = all.slice(0, limit).map((r) => ({
        classId: r.id, className: r.name, schoolName: r.school_name, grade: r.grade,
        academicYear: r.academic_year, selectionGroup: r.selection_group || '', status: r.status,
        studentCount: Number(r.student_count || 0), examCount: Number(r.exam_count || 0)
      }));
      return makeResult(ctx, {
        rows, totalCount: all.length,
        warnings: all.length === 0 ? ['当前工作区暂无班级，请先在设置或导入中心创建班级'] : []
      });
    }

    case 'local_list_students': {
      const classId = strArg(a, 'classId', 64);
      if (classId) { ensureClass(ctx, classId); authorizeClass(injected, classId); }
      const text = strArg(a, 'text', 60);
      const limit = clampInt(a.limit, 1, 100, 100);
      const where: string[] = ["s.status='ACTIVE'"];
      const params: unknown[] = [];
      if (text) { where.push("s.display_name LIKE ? ESCAPE '\\'"); params.push(likeParam(text)); }
      const classIds: string[] = [];
      if (classId) classIds.push(classId);
      else if (hasClassRestriction(injected)) classIds.push(...(injected.allowedClassIds || []));
      if (classIds.length) {
        where.push(`EXISTS (SELECT 1 FROM class_membership cm WHERE cm.student_id=s.id AND cm.status='ACTIVE' AND cm.class_id IN (${inClause(classIds)}))`);
        params.push(...classIds);
      }
      const all = qall(
        ctx,
        `SELECT s.id, s.display_name, s.status,
          (SELECT group_concat(c.name, '、') FROM class_membership cm JOIN class c ON c.id=cm.class_id WHERE cm.student_id=s.id AND cm.status='ACTIVE') AS class_names,
          (SELECT COUNT(DISTINCT p.exam_id) FROM participant p WHERE p.student_id=s.id) AS exam_count,
          (SELECT COUNT(*) FROM followup f WHERE f.student_id=s.id AND f.state IN ('OPEN','REVIEW')) AS active_followup_count
         FROM student s WHERE ${where.join(' AND ')} ORDER BY s.display_name, s.id`,
        ...params
      );
      const rows: Row[] = all.slice(0, limit).map((r) => ({
        studentId: r.id, studentName: r.display_name, className: r.class_names || '',
        status: r.status, examCount: Number(r.exam_count || 0), activeFollowupCount: Number(r.active_followup_count || 0)
      }));
      return makeResult(ctx, {
        rows, totalCount: all.length,
        warnings: all.length === 0 ? ['没有匹配的学生档案'] : []
      });
    }

    case 'local_get_exam_detail': {
      const examId = strArg(a, 'examId', 64);
      if (!examId) throw new AppError('INVALID_ARGUMENT', 'examId 必填');
      const exam = ensureExam(ctx, examId);
      const classId = strArg(a, 'classId', 64);
      if (classId) { ensureClass(ctx, classId); authorizeClass(injected, classId); }
      const pWhere = ['p.exam_id=?'];
      const pParams: unknown[] = [examId];
      if (classId) {
        const scope = classScopeSql([classId]);
        pWhere.push(scope.sql);
        pParams.push(...scope.params);
      }
      const participantCount = Number(qget(ctx, `SELECT COUNT(*) AS n FROM participant p WHERE ${pWhere.join(' AND ')}`, ...pParams)?.n || 0);

      const metricRows = qall(
        ctx,
        `SELECT es.subject_code, es.paper_name, sub.display_name AS subject_name,
          sm.id AS metric_id, sm.metric_code, sm.display_name AS metric_name, sm.max_u, sm.score_basis
         FROM exam_subject es JOIN subject sub ON sub.code=es.subject_code
         LEFT JOIN score_metric sm ON sm.exam_subject_id=es.id AND sm.kind='SUBJECT'
         WHERE es.exam_id=? AND es.status='ACTIVE'
         ORDER BY sub.display_name, CASE WHEN sm.score_basis='RAW' THEN 0 ELSE 1 END, sm.id`,
        examId
      );
      const perSubject = new Map<string, MutableRow>();
      for (const m of metricRows) {
        const code = String(m.subject_code);
        if (!perSubject.has(code)) perSubject.set(code, m);
      }
      const rows: Row[] = [];
      for (const [subjectCode, m] of perSubject) {
        const metricId = m.metric_id ? String(m.metric_id) : null;
        const st = participantCountsByStatus(ctx, examId, metricId, classId ? [classId] : undefined);
        const maxU = typeof m.max_u === 'number' && m.max_u > 0 ? m.max_u : null;
        const meanU = typeof st.mean_u === 'number' ? st.mean_u : null;
        const meanPoints = meanU !== null ? round(meanU / 10000, 4) : null;
        const meanScoreRate = meanU !== null && maxU ? round((meanU / maxU) * 100, 2) : null;
        const qCount = Number(qget(ctx, "SELECT COUNT(*) AS n FROM question q JOIN exam_subject es ON es.id=q.exam_subject_id WHERE es.exam_id=? AND es.subject_code=? AND q.active=1 AND q.node_kind='LEAF' AND q.count_in_total=1", examId, subjectCode)?.n || 0);
        const tagged = Number(qget(ctx, "SELECT COUNT(DISTINCT qt.question_id) AS n FROM question_tag qt JOIN tag t ON t.id=qt.tag_id JOIN question q ON q.id=qt.question_id JOIN exam_subject es ON es.id=q.exam_subject_id WHERE es.exam_id=? AND es.subject_code=? AND qt.active=1 AND qt.status='CONFIRMED' AND t.active=1", examId, subjectCode)?.n || 0);
        rows.push({
          subjectName: String(m.subject_name || subjectLabel(subjectCode)),
          subjectCode,
          metricName: String(m.metric_name || m.metric_code || subjectLabel(subjectCode)),
          metricCode: metricId ? String(m.metric_code) : '',
          scoreBasis: String(m.score_basis || ''),
          validCount: Number(st.valid_count || 0),
          absentCount: Number(st.absent_count || 0),
          notSelectedCount: Number(st.not_selected_count || 0),
          zeroCount: Number(st.zero_count || 0),
          meanPoints,
          meanScoreRate,
          maxPoints: typeof st.max_pts_u === 'number' ? round(st.max_pts_u / 10000, 4) : null,
          minPoints: typeof st.min_pts_u === 'number' ? round(st.min_pts_u / 10000, 4) : null,
          questionCount: qCount,
          taggedQuestionCount: tagged
        });
      }
      if (rows.length === 0) {
        return makeResult(ctx, {
          rows: [],
          state: 'NO_DATA',
          warnings: ['该考试尚未导入学科设置或成绩数据'],
          summary: { examId, examName: exam.name, examDate: exam.exam_date, participantCount }
        });
      }
      return makeResult(ctx, {
        rows,
        totalCount: rows.length,
        summary: {
          examId, examName: String(exam.name), examDate: String(exam.exam_date), examType: String(exam.exam_type), status: String(exam.status),
          participantCount, subjectCount: rows.length,
          totalQuestionCount: rows.reduce((s, r) => s + Number(r.questionCount || 0), 0)
        }
      });
    }

    case 'local_get_class_ranking': {
      const examId = strArg(a, 'examId', 64);
      if (!examId) throw new AppError('INVALID_ARGUMENT', 'examId 必填');
      const exam = ensureExam(ctx, examId);
      const classId = strArg(a, 'classId', 64);
      let className = '全部参评学生';
      if (classId) {
        const cls = ensureClass(ctx, classId);
        authorizeClass(injected, classId);
        className = String(cls.name);
      } else if (hasClassRestriction(injected)) {
        const allowed = injected.allowedClassIds || [];
        if (allowed.length === 1) {
          const cls = qget(ctx, 'SELECT name FROM class WHERE id=?', allowed[0]);
          className = String(cls?.name || '授权班级');
        }
      }
      const subjectCode = strArg(a, 'subjectCode', 32);
      const metricCodeArg = strArg(a, 'metricCode', 80);
      let metric: { id: string; metricCode: string; metricName: string; maxU: number | null; subjectCode: string | null; scoreBasis: string } | null = null;
      const warnings: string[] = [];
      const metricUpper = (metricCodeArg || '').toUpperCase();
      const genericMetricToken = metricUpper === 'SCORE_RATE' || metricUpper === 'POINTS' || metricUpper === 'RAW' || metricCodeArg === '原始分' || metricCodeArg === '得分率';
      const subjectMetricToken = Boolean(metricCodeArg && availableSubjectCodes(ctx, examId).includes(metricCodeArg));
      if (metricCodeArg && !genericMetricToken && !subjectMetricToken) {
        const m = qget(
          ctx,
          `SELECT sm.id, sm.metric_code, sm.display_name, sm.max_u, sm.score_basis, es.subject_code
           FROM score_metric sm LEFT JOIN exam_subject es ON es.id=sm.exam_subject_id
           WHERE sm.exam_id=? AND sm.metric_code=? LIMIT 1`,
          examId, metricCodeArg
        );
        if (m) {
          metric = { id: String(m.id), metricCode: String(m.metric_code), metricName: String(m.display_name || m.metric_code), maxU: typeof m.max_u === 'number' && m.max_u > 0 ? m.max_u : null, subjectCode: m.subject_code ? String(m.subject_code) : null, scoreBasis: String(m.score_basis || 'RAW') };
        } else {
          return makeResult(ctx, {
            rows: [], state: 'NO_DATA',
            warnings: [`该考试没有指标 ${metricCodeArg}；可用科目：${availableSubjectCodes(ctx, examId).map(subjectLabel).join('、') || '无'}`]
          });
        }
      } else {
        const subs = availableSubjectCodes(ctx, examId);
        const chosenSub = subjectMetricToken ? metricCodeArg! : (subjectCode || (subs.includes('history') ? 'history' : subs[0]));
        if (!chosenSub || !subs.includes(chosenSub)) {
          return makeResult(ctx, {
            rows: [], state: 'NO_DATA',
            warnings: [`该考试没有${subjectCode ? subjectLabel(subjectCode) : '可用科目'}成绩；可用科目：${subs.map(subjectLabel).join('、') || '无'}`]
          });
        }
        if (!subjectCode) warnings.push(`未指定科目，默认按${subjectLabel(chosenSub)}成绩统计`);
        const picked = pickSubjectMetric(ctx, examId, chosenSub);
        if (!picked) {
          return makeResult(ctx, { rows: [], state: 'NO_DATA', warnings: [`该考试没有${subjectLabel(chosenSub)}学科成绩指标`] });
        }
        const m = qget(ctx, 'SELECT id, metric_code, display_name, max_u, score_basis FROM score_metric WHERE exam_id=? AND metric_code=? LIMIT 1', examId, picked.metricCode);
        metric = { id: String(m!.id), metricCode: String(m!.metric_code), metricName: String(m!.display_name || picked.metricName), maxU: picked.maxU, subjectCode: picked.subjectCode, scoreBasis: picked.scoreBasis };
      }
      if (!metric) return makeResult(ctx, { rows: [], state: 'NO_DATA', warnings: ['未找到可用成绩指标'] });

      const where = ['p.exam_id=?'];
      const params: unknown[] = [examId];
      const scopeClassIds: string[] = classId ? [classId] : hasClassRestriction(injected) ? [...(injected.allowedClassIds || [])] : [];
      if (scopeClassIds.length) {
        const scope = classScopeSql(scopeClassIds);
        where.push(scope.sql);
        params.push(...scope.params);
      } else if (hasClassRestriction(injected)) {
        return makeResult(ctx, { rows: [], state: 'NO_DATA', warnings: ['当前授权范围内没有班级'] });
      }
      const raw = qall(
        ctx,
        `SELECT p.student_id, s.display_name AS student_name, p.historical_class_id, c.name AS class_name,
          sf.points_u, sf.value_status, sf.source_ref_id
         FROM participant p JOIN student s ON s.id=p.student_id
         LEFT JOIN class c ON c.id=p.historical_class_id
         LEFT JOIN score_fact sf ON sf.participant_id=p.id AND sf.metric_id=? AND sf.active=1
         WHERE ${where.join(' AND ')}`,
        metric.id, ...params
      );
      const valid: Array<MutableRow & { points_u: number; rank_calc?: number }> = [];
      for (const r of raw) {
        if (r.value_status === 'VALID' && typeof r.points_u === 'number') {
          valid.push({ ...(r as MutableRow), points_u: Number(r.points_u) } as MutableRow & { points_u: number; rank_calc?: number });
        }
      }
      valid.sort((x, y) => y.points_u - x.points_u || String(x.student_name).localeCompare(String(y.student_name), 'zh-CN') || String(x.student_id).localeCompare(String(y.student_id)));
      // Standard competition ranking (ties share the same rank).
      let prevPoints: number | null = null;
      let prevRank = 0;
      valid.forEach((r, idx) => {
        if (prevPoints !== null && r.points_u === prevPoints) r.rank_calc = prevRank;
        else { r.rank_calc = idx + 1; prevRank = idx + 1; prevPoints = r.points_u; }
      });
      const maxPoints = metric.maxU ? round(metric.maxU / 10000, 4) : null;
      const allRows: Row[] = valid.map((r) => ({
        rank: r.rank_calc,
        studentId: r.student_id,
        studentName: r.student_name,
        className: r.class_name || '',
        examName: String(exam.name),
        metricName: metric!.metricName,
        scoreBasis: metric!.scoreBasis,
        points: round(r.points_u / 10000, 4),
        pointsU: r.points_u,
        maxPoints,
        scoreRate: metric!.maxU ? round((r.points_u / metric!.maxU) * 100, 2) : null,
        sourceRefId: r.source_ref_id ? String(r.source_ref_id) : ''
      }));
      const order = strArg(a, 'order', 16) || 'TOP';
      if (!['TOP', 'BOTTOM', 'ALL'].includes(order)) throw new AppError('INVALID_ARGUMENT', 'order 仅支持 TOP/BOTTOM/ALL');
      const limit = clampInt(a.limit, 1, 100, 10);
      let selected = allRows;
      if (order === 'TOP') selected = allRows.slice(0, limit);
      else if (order === 'BOTTOM') selected = allRows.slice(Math.max(0, allRows.length - limit));
      else selected = allRows.slice(0, limit);
      const invalid = raw.filter((r) => !(r.value_status === 'VALID' && typeof r.points_u === 'number'));
      const absentCount = invalid.filter((r) => r.value_status === 'ABSENT').length;
      const notSelectedCount = invalid.filter((r) => r.value_status === 'NOT_SELECTED').length;
      const missingCount = invalid.length - absentCount - notSelectedCount;
      const warningsOut = [...warnings];
      if (!valid.length) warningsOut.push(`该范围内没有有效的${metric.metricName}成绩（可能全部缺考/未选考或尚未导入）`);
      if (invalid.length > 0) warningsOut.push(`另有 ${invalid.length} 名学生无有效成绩（缺考 ${absentCount}、未选考 ${notSelectedCount}、缺失/未扫描 ${missingCount}），未参与排名`);
      const summary = {
        examId: String(exam.id), examName: String(exam.name), examDate: String(exam.exam_date),
        classId: classId || '', className,
        metricCode: metric.metricCode, metricName: metric.metricName, subjectCode: metric.subjectCode || '',
        validCount: valid.length, participantCount: raw.length,
        absentCount, notSelectedCount, missingCount,
        meanPoints: valid.length ? round(valid.reduce((s, r) => s + r.points_u, 0) / valid.length / 10000, 4) : null,
        maxPoints: maxPoints ?? undefined,
        topPoints: valid.length ? round(valid[0].points_u / 10000, 4) : null,
        minPoints: valid.length ? round(valid[valid.length - 1].points_u / 10000, 4) : null,
        order, limit
      };
      return makeResult(ctx, {
        rows: selected,
        totalCount: allRows.length,
        state: valid.length ? 'OK' : 'NO_DATA',
        warnings: warningsOut,
        sourceRefIds: [...new Set(selected.map((r) => String(r.sourceRefId || '')).filter(Boolean))],
        summary
      });
    }

    case 'local_get_question_catalog': {
      const examId = strArg(a, 'examId', 64);
      if (!examId) throw new AppError('INVALID_ARGUMENT', 'examId 必填');
      const exam = ensureExam(ctx, examId);
      const classId = strArg(a, 'classId', 64);
      if (classId) { ensureClass(ctx, classId); authorizeClass(injected, classId); }
      const studentId = strArg(a, 'studentId', 64);
      if (studentId) authorizeStudent(ctx, injected, studentId);
      const subs = availableSubjectCodes(ctx, examId);
      let subjectCode = strArg(a, 'subjectCode', 32);
      if (!subjectCode) subjectCode = subs.includes('history') ? 'history' : subs[0];
      if (!subjectCode || !subs.includes(subjectCode)) {
        return makeResult(ctx, {
          rows: [], state: 'NO_DATA',
          warnings: [`该考试没有${subjectCode ? subjectLabel(subjectCode) : '学科'}的逐题数据；可用学科：${subs.map(subjectLabel).join('、') || '无'}`],
          summary: { examId, availableSubjects: subs }
        });
      }
      const classScope = classId ? classScopeSql([classId]) : null;
      const classFilter = classScope ? ` AND ${classScope.sql}` : '';
      const perSubParams = [examId, ...(classScope ? classScope.params : [])];
      const questions = qall(
        ctx,
        `SELECT q.id, q.external_code, q.display_number, q.section_key, q.max_u, q.display_order,
          qt.excerpt, qt.answer_excerpt, qt.status AS text_status,
          (SELECT COUNT(*) FROM question_score qs JOIN participant p ON p.id=qs.participant_id
            WHERE qs.question_id=q.id AND qs.active=1 AND qs.status='VALID' AND p.exam_id=?${classFilter}) AS valid_count,
          (SELECT AVG(qs.points_u) FROM question_score qs JOIN participant p ON p.id=qs.participant_id
            WHERE qs.question_id=q.id AND qs.active=1 AND qs.status='VALID' AND p.exam_id=?${classFilter}) AS mean_u,
          (SELECT COUNT(*) FROM question_score qs JOIN participant p ON p.id=qs.participant_id
            WHERE qs.question_id=q.id AND qs.active=1 AND qs.status='ABSENT' AND p.exam_id=?${classFilter}) AS absent_count,
          (SELECT COUNT(*) FROM question_score qs JOIN participant p ON p.id=qs.participant_id
            WHERE qs.question_id=q.id AND qs.active=1 AND qs.status='VALID' AND qs.points_u < q.max_u AND p.exam_id=?${classFilter}) AS non_full_count
         FROM question q JOIN exam_subject es ON es.id=q.exam_subject_id
         LEFT JOIN question_text qt ON qt.question_id=q.id AND qt.status <> 'ARCHIVED'
         WHERE es.exam_id=? AND es.subject_code=? AND q.active=1 AND q.node_kind='LEAF' AND q.count_in_total=1
         ORDER BY q.display_order, q.id`,
        ...perSubParams, ...perSubParams, ...perSubParams, ...perSubParams,
        examId, subjectCode
      );
      const tagMap = answerTypeAndKnowledgeTags(ctx, examId, subjectCode);
      let studentScores = new Map<string, MutableRow>();
      if (studentId) {
        const rows = qall(
          ctx,
          `SELECT qs.question_id, qs.points_u, qs.status
           FROM question_score qs JOIN participant p ON p.id=qs.participant_id
           JOIN question q ON q.id=qs.question_id JOIN exam_subject es ON es.id=q.exam_subject_id
           WHERE p.exam_id=? AND p.student_id=? AND es.subject_code=? AND qs.active=1`,
          examId, studentId, subjectCode
        );
        studentScores = new Map(rows.map((r) => [String(r.question_id), r]));
      }
      let rows: Row[] = questions.map((q) => {
        const qid = String(q.id);
        const maxU = typeof q.max_u === 'number' ? q.max_u : null;
        const meanU = typeof q.mean_u === 'number' ? q.mean_u : null;
        const scoreRate = meanU !== null && maxU && maxU > 0 ? round((meanU / maxU) * 100, 2) : null;
        const lossU = meanU !== null && maxU !== null ? Math.max(0, maxU - meanU) : null;
        const tags = tagMap.get(qid) || { type: [], knowledge: [] };
        const ss = studentId ? studentScores.get(qid) : undefined;
        const stuPointsU = ss && ss.status === 'VALID' && typeof ss.points_u === 'number' ? Number(ss.points_u) : null;
        return {
          questionId: qid,
          displayNumber: String(q.display_number || q.external_code || ''),
          externalCode: String(q.external_code || ''),
          sectionKey: String(q.section_key || ''),
          maxPoints: maxU !== null ? round(maxU / 10000, 4) : null,
          meanPoints: meanU !== null ? round(meanU / 10000, 4) : null,
          scoreRate,
          lossPoints: lossU !== null ? round(lossU / 10000, 4) : null,
          lossU: lossU !== null ? round(lossU / 10000, 4) : null,
          validCount: Number(q.valid_count || 0),
          absentCount: Number(q.absent_count || 0),
          nonFullCount: Number(q.non_full_count || 0),
          typeLabel: tags.type.join('、'),
          knowledgeLabel: tags.knowledge.join('、'),
          stem: q.excerpt ? String(q.excerpt) : '',
          answer: q.answer_excerpt ? String(q.answer_excerpt) : '',
          studentId: studentId || '',
          studentPoints: stuPointsU !== null ? round(stuPointsU / 10000, 4) : null,
          studentStatus: ss ? (VALUE_STATUS_LABEL[String(ss.status)] || String(ss.status)) : undefined,
          studentLossPoints: ss && stuPointsU !== null && maxU !== null ? round((maxU - stuPointsU) / 10000, 4) : null
        };
      });
      const codeRaw = strArg(a, 'questionCode', 32);
      if (codeRaw) {
        const norm = codeRaw.replace(/^第/, '').replace(/题$/, '').replace(/\s+/g, '').replace(/（/g, '(').replace(/）/g, ')');
        rows = rows.filter((r) => {
          const ec = String(r.externalCode).replace(/\s+/g, '');
          const dn = String(r.displayNumber).replace(/\s+/g, '').replace(/（/g, '(').replace(/）/g, ')');
          return ec === norm || dn === norm || dn === codeRaw || ec === codeRaw || dn.startsWith(norm + '(') || dn === `${norm}`;
        });
      }
      const textFilter = strArg(a, 'text', 80);
      if (textFilter) {
        const needle = textFilter.toLowerCase();
        rows = rows.filter((r) => [r.displayNumber, r.externalCode, r.stem, r.answer, r.typeLabel, r.knowledgeLabel].some((v) => String(v || '').toLowerCase().includes(needle)));
      }
      const sectionKey = strArg(a, 'sectionKey', 32);
      if (sectionKey) {
        const sk = sectionKey.toUpperCase();
        rows = rows.filter((r) => String(r.sectionKey || '').toUpperCase() === sk);
      }
      const sort = strArg(a, 'sort', 16) || 'ORDER';
      if (sort === 'HARDEST') {
        rows.sort((x, y) => {
          const a1 = typeof x.scoreRate === 'number' ? x.scoreRate : Number.POSITIVE_INFINITY;
          const b1 = typeof y.scoreRate === 'number' ? y.scoreRate : Number.POSITIVE_INFINITY;
          return a1 - b1;
        });
      } else if (sort === 'EASIEST') {
        rows.sort((x, y) => Number(y.scoreRate ?? -1) - Number(x.scoreRate ?? -1));
      } else if (sort === 'LOSS') {
        rows.sort((x, y) => Number(y.lossPoints ?? -1) - Number(x.lossPoints ?? -1));
      } else if (sort === 'STUDENT_LOSS' && studentId) {
        rows.sort((x, y) => Number(y.studentLossPoints ?? -1) - Number(x.studentLossPoints ?? -1));
      }
      const limit = clampInt(a.limit, 1, 100, Math.min(60, maxRows));
      const matched = rows;
      const selected = matched.slice(0, limit);
      const warnings: string[] = [];
      if (!questions.length) warnings.push('该场考试该学科尚未导入逐题分析数据（只有成绩、没有逐题）；可先导入逐题分析表');
      else if (!selected.length) warnings.push('未匹配到符合条件的题目，可尝试题号（如“第3题”）或更短的关键词');
      const scoredCount = matched.filter((r) => typeof r.meanPoints === 'number').length;
      const taggedCount = matched.filter((r) => r.typeLabel || r.knowledgeLabel).length;
      if (matched.length && !taggedCount) warnings.push('题目尚未确认题型/知识点标签，可在知识点页确认');
      const selectedQIds = selected.map((r) => String(r.questionId));
      const sourceRefIds = selectedQIds.length
        ? [...new Set(
          qall(ctx, `SELECT DISTINCT qs.source_ref_id AS srid FROM question_score qs JOIN participant p ON p.id=qs.participant_id WHERE p.exam_id=? AND qs.active=1 AND qs.question_id IN (${inClause(selectedQIds)}) LIMIT 50`, examId, ...selectedQIds)
            .map((r) => String(r.srid || '')).filter(Boolean)
        )]
        : [];
      return makeResult(ctx, {
        rows: selected,
        totalCount: matched.length,
        state: matched.length ? 'OK' : 'NO_DATA',
        warnings,
        sourceRefIds,
        summary: {
          examId: String(exam.id), examName: String(exam.name), examDate: String(exam.exam_date),
          subjectCode, subjectName: subjectLabel(subjectCode), classId: classId || '',
          totalQuestionCount: questions.length, matchedQuestionCount: matched.length,
          scoredQuestionCount: scoredCount, taggedQuestionCount: taggedCount,
          studentId: studentId || '', sort, limit
        }
      });
    }

    case 'local_get_absentees': {
      const examId = strArg(a, 'examId', 64);
      if (!examId) throw new AppError('INVALID_ARGUMENT', 'examId 必填');
      const exam = ensureExam(ctx, examId);
      const classId = strArg(a, 'classId', 64);
      if (classId) { ensureClass(ctx, classId); authorizeClass(injected, classId); }
      const subjectCode = strArg(a, 'subjectCode', 32);
      const includeZero = a.includeZero === true;
      const metric = pickSubjectMetric(ctx, examId, subjectCode);
      const warnings: string[] = [];
      if (subjectCode && !metric) {
        return makeResult(ctx, {
          rows: [], state: 'NO_DATA',
          warnings: [`该考试没有${subjectLabel(subjectCode)}学科成绩；可用科目：${availableSubjectCodes(ctx, examId).map(subjectLabel).join('、') || '无'}`]
        });
      }
      if (!metric) warnings.push('该考试未找到学科成绩指标，按参与状态检查缺考');
      const where = ['p.exam_id=?'];
      const params: unknown[] = [examId];
      const scopeClassIds: string[] = classId ? [classId] : hasClassRestriction(injected) ? [...(injected.allowedClassIds || [])] : [];
      if (scopeClassIds.length) {
        const scope = classScopeSql(scopeClassIds);
        where.push(scope.sql);
        params.push(...scope.params);
      } else if (hasClassRestriction(injected)) {
        return makeResult(ctx, { rows: [], state: 'NO_DATA', warnings: ['当前授权范围内没有班级'] });
      }
      const metricId = metric ? String(qget(ctx, 'SELECT id FROM score_metric WHERE exam_id=? AND metric_code=?', examId, metric.metricCode)?.id || '') : '';
      const records = qall(
        ctx,
        `SELECT p.student_id, s.display_name AS student_name, p.historical_class_id, c.name AS class_name,
          p.participation_state, sf.points_u, sf.value_status
         FROM participant p JOIN student s ON s.id=p.student_id
         LEFT JOIN class c ON c.id=p.historical_class_id
         ${metricId ? 'LEFT JOIN score_fact sf ON sf.participant_id=p.id AND sf.metric_id=? AND sf.active=1' : ''}
         WHERE ${where.join(' AND ')}
         ORDER BY s.display_name, s.id`,
        ...(metricId ? [metricId] : []),
        ...params
      );
      const rows: Row[] = [];
      for (const r of records) {
        const rawStatus = metricId ? (r.value_status ? String(r.value_status) : 'MISSING') : (r.participation_state === 'PARTICIPATING' ? 'VALID' : r.participation_state === 'ABSENT' ? 'ABSENT' : r.participation_state === 'NOT_SELECTED' ? 'NOT_SELECTED' : 'MISSING');
        if (rawStatus === 'VALID') {
          if (includeZero && metricId && r.points_u === 0) {
            rows.push({
              studentId: r.student_id, studentName: r.student_name, className: r.class_name || '',
              statusCode: 'ZERO', statusLabel: '有效（0 分，真 0）',
              examName: String(exam.name), subjectName: metric ? subjectLabel(metric.subjectCode) : '',
              note: '真 0 分与缺考分开统计，不替代缺考'
            });
          }
          continue;
        }
        rows.push({
          studentId: r.student_id, studentName: r.student_name, className: r.class_name || '',
          statusCode: rawStatus, statusLabel: VALUE_STATUS_LABEL[rawStatus] || rawStatus,
          examName: String(exam.name), subjectName: metric ? subjectLabel(metric.subjectCode) : '',
          note: rawStatus === 'NOT_SELECTED' ? '未选考该科目' : rawStatus === 'ABSENT' ? '缺考不计入均分与进退步' : '无有效成绩记录'
        });
      }
      const countBy = (code: string) => rows.filter((r) => r.statusCode === code).length;
      return makeResult(ctx, {
        rows,
        totalCount: rows.length,
        state: rows.length ? 'OK' : 'NO_DATA',
        warnings: [
          ...warnings,
          ...(rows.length === 0 ? ['该范围内没有缺考、未选考或缺失记录'] : [])
        ],
        summary: {
          examId: String(exam.id), examName: String(exam.name), examDate: String(exam.exam_date),
          subjectCode: metric?.subjectCode || '', subjectName: metric ? subjectLabel(metric.subjectCode) : '',
          checkedCount: records.length,
          absentCount: countBy('ABSENT'), notSelectedCount: countBy('NOT_SELECTED'),
          notScannedCount: countBy('NOT_SCANNED'), missingCount: countBy('MISSING'),
          zeroCount: countBy('ZERO'), validCount: records.length - rows.length + countBy('ZERO')
        }
      });
    }

    case 'local_get_knowledge_catalog': {
      const subjectCode = strArg(a, 'subjectCode', 32);
      const namespace = strArg(a, 'namespace', 32);
      if (namespace && !['KNOWLEDGE', 'QUESTION_TYPE', 'SKILL'].includes(namespace)) throw new AppError('INVALID_ARGUMENT', 'namespace 不合法');
      const text = strArg(a, 'text', 60);
      const limit = clampInt(a.limit, 1, 100, 100);
      const where = ['t.active=1'];
      const params: unknown[] = [];
      if (subjectCode) { where.push('t.subject_code=?'); params.push(subjectCode); }
      if (namespace) { where.push('t.namespace=?'); params.push(namespace); }
      const all = qall(
        ctx,
        `SELECT t.id, t.subject_code, t.namespace, t.code, t.label, t.taxonomy_version,
          COUNT(DISTINCT CASE WHEN qt.active=1 AND qt.status='CONFIRMED' THEN qt.question_id END) AS confirmed_count,
          COUNT(DISTINCT CASE WHEN qt.active=1 AND qt.status='PROPOSED' THEN qt.question_id END) AS proposed_count,
          COUNT(DISTINCT CASE WHEN qt.active=1 AND qt.status='REJECTED' THEN qt.question_id END) AS rejected_count
         FROM tag t LEFT JOIN question_tag qt ON qt.tag_id=t.id
         WHERE ${where.join(' AND ')}
         GROUP BY t.id ORDER BY t.subject_code, t.namespace, t.label, t.id`,
        ...params
      );
      let rows: Row[] = all.map((r) => ({
        tagId: r.id, subjectCode: r.subject_code, subjectName: subjectLabel(String(r.subject_code)),
        namespace: r.namespace, namespaceLabel: TAG_NAMESPACE_LABEL[String(r.namespace)] || String(r.namespace),
        code: r.code, label: r.label, taxonomyVersion: r.taxonomy_version,
        confirmedQuestionCount: Number(r.confirmed_count || 0),
        proposedQuestionCount: Number(r.proposed_count || 0),
        rejectedQuestionCount: Number(r.rejected_count || 0)
      }));
      if (text) {
        const needle = text.toLowerCase();
        rows = rows.filter((r) => String(r.label).toLowerCase().includes(needle) || String(r.code).toLowerCase().includes(needle));
      }
      const selected = rows.slice(0, limit);
      const warnings: string[] = [];
      if (!rows.length) warnings.push(text ? `未找到匹配“${text}”的知识点/题型标签` : '暂无已创建的标签，可在知识点页创建或导入');
      else if (rows.every((r) => Number(r.confirmedQuestionCount) === 0)) warnings.push('标签已创建但尚未确认题目映射，暂不能用于知识点掌握分析');
      return makeResult(ctx, {
        rows: selected, totalCount: rows.length,
        state: rows.length ? 'OK' : 'NO_DATA',
        warnings,
        summary: {
          totalCount: rows.length,
          knowledgeCount: rows.filter((r) => r.namespace === 'KNOWLEDGE').length,
          questionTypeCount: rows.filter((r) => r.namespace === 'QUESTION_TYPE').length,
          confirmedTagCount: rows.filter((r) => Number(r.confirmedQuestionCount) > 0).length
        }
      });
    }

    case 'local_get_followup_details': {
      const studentId = strArg(a, 'studentId', 64);
      if (studentId) authorizeStudent(ctx, injected, studentId);
      const classId = strArg(a, 'classId', 64);
      if (classId) { ensureClass(ctx, classId); authorizeClass(injected, classId); }
      const state = strArg(a, 'state', 16);
      if (state && !FOLLOWUP_STATE_LABEL[state]) throw new AppError('INVALID_ARGUMENT', 'state 不合法');
      const text = strArg(a, 'text', 60);
      const limit = clampInt(a.limit, 1, 100, 50);
      const where: string[] = ['1=1'];
      const params: unknown[] = [];
      if (studentId) { where.push('f.student_id=?'); params.push(studentId); }
      if (classId) { where.push('f.class_id=?'); params.push(classId); }
      if (state) { where.push('f.state=?'); params.push(state); }
      if (!studentId && !classId && hasClassRestriction(injected)) {
        const allowed = injected.allowedClassIds || [];
        if (!allowed.length) return makeResult(ctx, { rows: [], state: 'NO_DATA', warnings: ['当前授权范围内没有班级'] });
        where.push(`f.class_id IN (${inClause(allowed)})`); params.push(...allowed);
      }
      const base = qall(
        ctx,
        `SELECT f.id, f.student_id, f.class_id, f.exam_id, f.metric_ref, f.reason, f.target_json, f.owner_label, f.state, f.created_at, f.updated_at,
          s.display_name AS student_name, c.name AS class_name, e.name AS exam_name
         FROM followup f JOIN student s ON s.id=f.student_id
         LEFT JOIN class c ON c.id=f.class_id LEFT JOIN exam e ON e.id=f.exam_id
         WHERE ${where.join(' AND ')}
         ORDER BY CASE f.state WHEN 'OPEN' THEN 0 WHEN 'REVIEW' THEN 1 WHEN 'RESOLVED' THEN 2 ELSE 3 END, f.updated_at DESC, f.id`,
        ...params
      );
      const ids = base.map((r) => String(r.id));
      const entriesByFollowup = new Map<string, MutableRow[]>();
      if (ids.length) {
        const entries = qall(
          ctx,
          `SELECT followup_id, entry_date, kind, text, author_label FROM followup_entry WHERE followup_id IN (${inClause(ids)}) ORDER BY entry_date ASC, created_at ASC, id ASC`,
          ...ids
        );
        for (const e of entries) {
          const fid = String(e.followup_id);
          if (!entriesByFollowup.has(fid)) entriesByFollowup.set(fid, []);
          entriesByFollowup.get(fid)!.push(e);
        }
      }
      const examNameById = new Map<string, string>();
      for (const e of qall(ctx, 'SELECT id, name FROM exam')) examNameById.set(String(e.id), String(e.name));
      const formatTarget = (rawJson: unknown): string => {
        const obj = safeJson(rawJson, {});
        if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return '';
        const labels: Record<string, string> = {
          kind: '目标类型', targetValue: '目标值', baselineValue: '基线值', direction: '方向', reviewBy: '复查日期',
          rankScope: '排名范围', metricCode: '指标', subjectCode: '学科', baselineExamId: '基线考试', reviewExamId: '复查考试',
          startDate: '开始日期', endDate: '结束日期'
        };
        const parts: string[] = [];
        for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
          if (v === null || v === undefined || v === '') continue;
          let val = String(v);
          if (k === 'reviewExamId' || k === 'baselineExamId') val = examNameById.get(val) || val;
          if (k === 'subjectCode') val = subjectLabel(val);
          const label = labels[k] || k;
          if (['targetValue', 'baselineValue', 'reviewBy', 'rankScope', 'kind', 'direction', 'metricCode', 'subjectCode', 'baselineExamId', 'reviewExamId'].includes(k)) {
            parts.push(`${label}：${val}`);
          }
        }
        return parts.slice(0, 6).join('；');
      };
      let rows: Row[] = base.map((r) => {
        const entries = entriesByFollowup.get(String(r.id)) || [];
        const entriesText = entries
          .map((e) => `${e.entry_date}【${ENTRY_KIND_LABEL[String(e.kind)] || String(e.kind)}·${e.author_label || '教师'}】${e.text}`)
          .join('\n');
        return {
          followupId: r.id, studentId: r.student_id, studentName: r.student_name,
          className: r.class_name || '', examName: r.exam_name || '',
          state: r.state, stateLabel: FOLLOWUP_STATE_LABEL[String(r.state)] || String(r.state),
          metricRef: r.metric_ref, reason: r.reason, targetSummary: formatTarget(r.target_json),
          ownerLabel: r.owner_label || '', createdAt: r.created_at, updatedAt: r.updated_at,
          entryCount: entries.length,
          latestEntryDate: entries.length ? entries[entries.length - 1].entry_date : '',
          entriesText
        };
      });
      if (text) {
        const needle = text.toLowerCase();
        rows = rows.filter((r) => [r.studentName, r.className, r.examName, r.reason, r.entriesText, r.targetSummary, r.stateLabel].some((v) => String(v || '').toLowerCase().includes(needle)));
      }
      const total = rows.length;
      const selected = rows.slice(0, limit);
      return makeResult(ctx, {
        rows: selected, totalCount: total,
        state: selected.length ? 'OK' : 'NO_DATA',
        warnings: selected.length ? [] : ['当前范围内没有匹配的教学跟进记录'],
        summary: {
          totalCount: total,
          openCount: rows.filter((r) => r.state === 'OPEN').length,
          reviewCount: rows.filter((r) => r.state === 'REVIEW').length,
          resolvedCount: rows.filter((r) => r.state === 'RESOLVED').length,
          archivedCount: rows.filter((r) => r.state === 'ARCHIVED').length
        }
      });
    }

    case 'local_get_report_history': {
      const type = strArg(a, 'type', 32);
      const text = strArg(a, 'text', 60);
      const limit = clampInt(a.limit, 1, 100, 50);
      const examNameMap = new Map<string, string>();
      for (const e of qall(ctx, 'SELECT id, name FROM exam')) examNameMap.set(String(e.id), String(e.name));
      const classMap = new Map<string, string>();
      for (const c of qall(ctx, 'SELECT id, name FROM class')) classMap.set(String(c.id), String(c.name));
      const studentMap = new Map<string, string>();
      for (const s of qall(ctx, 'SELECT id, display_name FROM student')) studentMap.set(String(s.id), String(s.display_name));
      const all = qall(ctx, 'SELECT id, type, filter_json, data_revision, metric_version, created_at, file_ref_nullable, status FROM report_record ORDER BY created_at DESC, id DESC');
      let rows: Row[] = all.map((r) => {
        const filter = safeJson(r.filter_json, {}) as MutableRow;
        const scope = (filter && typeof filter.scope === 'object' && filter.scope ? filter.scope : {}) as MutableRow;
        const examIds = Array.isArray(scope.examIds) ? scope.examIds.map(String) : [];
        const classIds = Array.isArray(scope.classIds) ? scope.classIds.map(String) : [];
        const studentIds = Array.isArray(scope.studentIds) ? scope.studentIds.map(String) : (Array.isArray(filter.studentIds) ? filter.studentIds.map(String) : []);
        const parts: string[] = [];
        if (examIds.length) parts.push(`考试：${examIds.slice(0, 4).map((id) => examNameMap.get(id) || id).join('、')}${examIds.length > 4 ? `等${examIds.length}场` : ''}`);
        if (classIds.length) parts.push(`班级：${classIds.slice(0, 3).map((id) => classMap.get(id) || id).join('、')}`);
        if (studentIds.length) parts.push(`学生：${studentIds.slice(0, 3).map((id) => studentMap.get(id) || id).join('、')}${studentIds.length > 3 ? `等${studentIds.length}人` : ''}`);
        return {
          reportId: r.id,
          type: r.type,
          typeLabel: REPORT_TYPE_LABEL[String(r.type)] || String(r.type),
          status: r.status,
          statusLabel: r.status === 'EXPORTED' ? '已导出' : r.status === 'GENERATED' ? '已生成' : String(r.status || ''),
          createdAt: r.created_at,
          fileRef: r.file_ref_nullable || '',
          dataRevision: r.data_revision,
          filterSummary: parts.join('；')
        };
      });
      if (type) rows = rows.filter((r) => r.type === type);
      if (text) {
        const needle = text.toLowerCase();
        rows = rows.filter((r) => [r.typeLabel, r.fileRef, r.filterSummary].some((v) => String(v || '').toLowerCase().includes(needle)));
      }
      return makeResult(ctx, {
        rows: rows.slice(0, limit), totalCount: rows.length,
        state: rows.length ? 'OK' : 'NO_DATA',
        warnings: rows.length ? [] : ['尚未找到报告记录；可在报告页生成并导出讲评报告、学生报告或跟进汇总'],
        summary: { totalCount: rows.length, exportedCount: rows.filter((r) => r.status === 'EXPORTED').length }
      });
    }

    case 'local_get_import_history': {
      const examId = strArg(a, 'examId', 64);
      if (examId) ensureExam(ctx, examId);
      const limit = clampInt(a.limit, 1, 100, 50);
      const where = ['1=1'];
      const params: unknown[] = [];
      if (examId) { where.push('b.exam_id=?'); params.push(examId); }
      const all = qall(
        ctx,
        `SELECT b.id, b.kind, b.state, b.exam_id, b.counts_json, b.created_at, b.finished_at, e.name AS exam_name
         FROM import_batch b LEFT JOIN exam e ON e.id=b.exam_id
         WHERE ${where.join(' AND ')} ORDER BY b.created_at DESC, b.id DESC`,
        ...params
      );
      const ids = all.map((r) => String(r.id));
      const filesByBatch = new Map<string, string[]>();
      const issuesByBatch = new Map<string, { total: number; blockers: number }>();
      if (ids.length) {
        const files = qall(ctx, `SELECT batch_id, display_name FROM import_file WHERE batch_id IN (${inClause(ids)}) ORDER BY display_name`, ...ids);
        for (const f of files) {
          const bid = String(f.batch_id);
          if (!filesByBatch.has(bid)) filesByBatch.set(bid, []);
          filesByBatch.get(bid)!.push(String(f.display_name));
        }
        const issues = qall(ctx, `SELECT batch_id, severity FROM import_issue WHERE batch_id IN (${inClause(ids)})`, ...ids);
        for (const i of issues) {
          const bid = String(i.batch_id);
          const cur = issuesByBatch.get(bid) || { total: 0, blockers: 0 };
          cur.total += 1;
          if (i.severity === 'BLOCKER') cur.blockers += 1;
          issuesByBatch.set(bid, cur);
        }
      }
      const countLabels: Record<string, string> = { insert: '新增', update: '更新', unchanged: '未变化', skip: '跳过' };
      const rows: Row[] = all.map((r) => {
        const counts = safeJson(r.counts_json, {}) as Record<string, unknown>;
        const countText = counts && typeof counts === 'object'
          ? Object.entries(counts).filter(([, v]) => typeof v === 'number' || typeof v === 'string').slice(0, 5).map(([k, v]) => `${countLabels[k] || k} ${v}`).join('，')
          : '';
        const issue = issuesByBatch.get(String(r.id)) || { total: 0, blockers: 0 };
        return {
          batchId: r.id, kind: r.kind, kindLabel: IMPORT_KIND_LABEL[String(r.kind)] || String(r.kind),
          state: r.state, stateLabel: IMPORT_STATE_LABEL[String(r.state)] || String(r.state),
          examName: r.exam_name || '', createdAt: r.created_at, finishedAt: r.finished_at || '',
          fileNames: (filesByBatch.get(String(r.id)) || []).join('、'),
          issueCount: issue.total, blockerCount: issue.blockers, countsSummary: countText
        };
      });
      return makeResult(ctx, {
        rows: rows.slice(0, limit), totalCount: rows.length,
        state: rows.length ? 'OK' : 'NO_DATA',
        warnings: rows.length ? [] : ['暂无导入批次记录，可在数据导入中心导入名册或成绩'],
        summary: {
          totalCount: rows.length,
          committedCount: rows.filter((r) => r.state === 'COMMITTED').length,
          failedCount: rows.filter((r) => r.state === 'FAILED').length,
          revertedCount: rows.filter((r) => r.state === 'REVERTED').length
        }
      });
    }

    case 'local_search': {
      const query = strArg(a, 'query', 80);
      if (!query) throw new AppError('INVALID_ARGUMENT', '搜索关键词不能为空');
      const limit = clampInt(a.limit, 1, 100, 40);
      const kindsFilter = Array.isArray(a.kinds) ? new Set((a.kinds as unknown[]).map(String)) : null;
      const tokens = [...new Set(query.split(/[\s,，。;；、/|]+/).map((t) => t.trim()).filter((t) => t.length >= 1).slice(0, 4))];
      const searchTokens = tokens.length ? tokens : [query];
      const hits: Array<Row & { _score: number; _order: number }> = [];
      const addHit = (hit: Row, matchedTokens: number, baseScore: number, order: number) => {
        hits.push({ ...hit, _score: matchedTokens * 10 + baseScore, _order: order });
      };

      // Students
      for (const token of searchTokens) {
        const rows = qall(ctx, "SELECT s.id, s.display_name, s.status, (SELECT group_concat(c.name, '、') FROM class_membership cm JOIN class c ON c.id=cm.class_id WHERE cm.student_id=s.id AND cm.status='ACTIVE') AS class_names FROM student s WHERE s.display_name LIKE ? ESCAPE '\\' LIMIT 10", likeParam(token));
        for (const r of rows) addHit({ kind: 'student', kindLabel: '学生', title: r.display_name, snippet: `班级：${r.class_names || '未分班'}`, entityId: r.id, studentId: r.id, hint: '可在“学生”页查看档案' }, 1, 8, 1);
      }
      // Classes
      for (const token of searchTokens) {
        const rows = qall(ctx, "SELECT id, name, class_code, school_name, grade FROM class WHERE status='ACTIVE' AND (name LIKE ? ESCAPE '\\' OR class_code LIKE ? ESCAPE '\\' OR school_name LIKE ? ESCAPE '\\') LIMIT 10", likeParam(token), likeParam(token), likeParam(token));
        for (const r of rows) addHit({ kind: 'class', kindLabel: '班级', title: r.name, snippet: `${r.school_name} ${r.grade} ${r.class_code}班`, entityId: r.id, classId: r.id, grade: r.grade, hint: '可在“工作台/设置”查看班级' }, 1, 8, 2);
      }
      // Exams
      for (const token of searchTokens) {
        const rows = qall(ctx, "SELECT id, name, exam_date, exam_type, status FROM exam WHERE name LIKE ? ESCAPE '\\' OR exam_type LIKE ? ESCAPE '\\' OR COALESCE(memo,'') LIKE ? ESCAPE '\\' ORDER BY exam_date DESC LIMIT 10", likeParam(token), likeParam(token), likeParam(token));
        for (const r of rows) addHit({ kind: 'exam', kindLabel: '考试', title: r.name, snippet: `${r.exam_date} · ${r.exam_type} · ${r.status}`, entityId: r.id, examId: r.id, hint: '可在“历史考试”查看考试工作区' }, 1, 7, 3);
      }
      // Questions (stem/answer/tags)
      for (const token of searchTokens) {
        const rows = qall(
          ctx,
          `SELECT q.id, q.display_number, q.external_code, e.id AS exam_id, e.name AS exam_name, es.subject_code,
            COALESCE(qt.excerpt, '') AS excerpt, COALESCE(qt.answer_excerpt, '') AS answer_excerpt
           FROM question q JOIN exam_subject es ON es.id=q.exam_subject_id JOIN exam e ON e.id=es.exam_id
           LEFT JOIN question_text qt ON qt.question_id=q.id AND qt.status <> 'ARCHIVED'
           WHERE q.active=1 AND q.node_kind='LEAF' AND (
             COALESCE(qt.excerpt,'') LIKE ? ESCAPE '\\' OR COALESCE(qt.answer_excerpt,'') LIKE ? ESCAPE '\\'
             OR q.display_number LIKE ? ESCAPE '\\' OR q.external_code LIKE ? ESCAPE '\\'
             OR EXISTS (SELECT 1 FROM question_tag qq JOIN tag tt ON tt.id=qq.tag_id WHERE qq.question_id=q.id AND qq.active=1 AND qq.status='CONFIRMED' AND (tt.label LIKE ? ESCAPE '\\' OR tt.code LIKE ? ESCAPE '\\'))
           ) LIMIT 15`,
          likeParam(token), likeParam(token), likeParam(token), likeParam(token), likeParam(token), likeParam(token)
        );
        for (const r of rows) {
          addHit({
            kind: 'question', kindLabel: '试题',
            title: `${r.exam_name} 第${r.display_number}题`,
            snippet: snippet(r.excerpt || r.answer_excerpt || `${subjectLabel(String(r.subject_code))}试题（无题干文本）`),
            entityId: r.id, questionId: r.id, examId: r.exam_id, hint: '可在“历史考试 → 逐题分析”查看'
          }, 1, 5, 4);
        }
      }
      // Followups & entries
      for (const token of searchTokens) {
        const fRows = qall(
          ctx,
          `SELECT f.id, f.student_id, f.state, f.reason, s.display_name AS student_name, e.name AS exam_name
           FROM followup f JOIN student s ON s.id=f.student_id LEFT JOIN exam e ON e.id=f.exam_id
           WHERE f.reason LIKE ? ESCAPE '\\' OR s.display_name LIKE ? ESCAPE '\\' LIMIT 10`,
          likeParam(token), likeParam(token)
        );
        for (const r of fRows) {
          addHit({ kind: 'followup', kindLabel: '教学跟进', title: `${r.student_name} · ${FOLLOWUP_STATE_LABEL[String(r.state)] || r.state}`, snippet: snippet(r.reason, 100), entityId: r.id, studentId: r.student_id, stateLabel: FOLLOWUP_STATE_LABEL[String(r.state)] || r.state, hint: '可在“教学跟进”页查看' }, 1, 6, 5);
        }
        const eRows = qall(
          ctx,
          `SELECT fe.followup_id, fe.kind, fe.entry_date, fe.text, f.student_id, s.display_name AS student_name
           FROM followup_entry fe JOIN followup f ON f.id=fe.followup_id JOIN student s ON s.id=f.student_id
           WHERE fe.text LIKE ? ESCAPE '\\' LIMIT 10`,
          likeParam(token)
        );
        for (const r of eRows) {
          addHit({ kind: 'followup_entry', kindLabel: '跟进记录', title: `${r.student_name} · ${ENTRY_KIND_LABEL[String(r.kind)] || r.kind}（${r.entry_date}）`, snippet: snippet(r.text, 100), entityId: r.followup_id, studentId: r.student_id, stateLabel: ENTRY_KIND_LABEL[String(r.kind)] || r.kind, hint: '可在“教学跟进”页查看完整记录' }, 1, 5, 6);
        }
      }
      // Student notes
      for (const token of searchTokens) {
        const rows = qall(ctx, "SELECT sn.id, sn.text, sn.kind, s.display_name AS student_name, s.id AS student_id FROM student_note sn JOIN student s ON s.id=sn.student_id WHERE sn.text LIKE ? ESCAPE '\\' LIMIT 10", likeParam(token));
        for (const r of rows) addHit({ kind: 'student_note', kindLabel: '学生备注', title: `${r.student_name} 的备注`, snippet: snippet(r.text, 100), entityId: r.student_id, hint: '可在“学生档案”查看' }, 1, 4, 7);
      }
      // AI drafts
      for (const token of searchTokens) {
        const rows = qall(ctx, "SELECT id, draft_kind, state, body, updated_at FROM ai_draft WHERE body LIKE ? ESCAPE '\\' LIMIT 8", likeParam(token));
        for (const r of rows) addHit({ kind: 'ai_draft', kindLabel: 'AI 草稿', title: `${r.draft_kind === 'REPORT' ? '讲评草稿' : '跟进草稿'}（${r.state}）`, snippet: snippet(r.body, 100), entityId: r.id, hint: '可在“AI 助教”会话草稿中查看' }, 1, 4, 8);
      }
      // Reports
      for (const token of searchTokens) {
        const rows = qall(ctx, "SELECT id, type, status, file_ref_nullable, created_at FROM report_record WHERE COALESCE(file_ref_nullable,'') LIKE ? ESCAPE '\\' OR type LIKE ? ESCAPE '\\' LIMIT 8", likeParam(token), likeParam(token));
        for (const r of rows) addHit({ kind: 'report', kindLabel: '导出报告', title: REPORT_TYPE_LABEL[String(r.type)] || String(r.type), snippet: `${r.file_ref_nullable || '未命名文件'} · ${r.created_at}`, entityId: r.id, hint: '可在“报告”页查看' }, 1, 3, 9);
      }
      // Import files
      for (const token of searchTokens) {
        const rows = qall(ctx, "SELECT ifl.id, ifl.batch_id, ifl.display_name, b.state, b.created_at FROM import_file ifl JOIN import_batch b ON b.id=ifl.batch_id WHERE ifl.display_name LIKE ? ESCAPE '\\' LIMIT 8", likeParam(token));
        for (const r of rows) addHit({ kind: 'import_file', kindLabel: '导入文件', title: r.display_name, snippet: `${IMPORT_STATE_LABEL[String(r.state)] || r.state} · ${r.created_at}`, entityId: r.batch_id, hint: '可在“数据导入中心”查看' }, 1, 3, 10);
      }
      // Tags
      for (const token of searchTokens) {
        const rows = qall(ctx, "SELECT id, namespace, code, label, subject_code FROM tag WHERE active=1 AND (label LIKE ? ESCAPE '\\' OR code LIKE ? ESCAPE '\\') LIMIT 10", likeParam(token), likeParam(token));
        for (const r of rows) addHit({ kind: 'tag', kindLabel: TAG_NAMESPACE_LABEL[String(r.namespace)] || '标签', title: r.label, snippet: `${subjectLabel(String(r.subject_code))} · ${r.code}`, entityId: r.id, tagId: r.id, hint: '可在“知识点”页查看' }, 1, 5, 11);
      }
      // AI sessions
      for (const token of searchTokens) {
        const rows = qall(ctx, "SELECT id, title, updated_at FROM ai_session WHERE title LIKE ? ESCAPE '\\' LIMIT 8", likeParam(token));
        for (const r of rows) addHit({ kind: 'ai_session', kindLabel: 'AI 会话', title: r.title, snippet: String(r.updated_at), entityId: r.id, hint: '可在“AI 助教”会话列表查看' }, 1, 2, 12);
      }
      // Deduplicate by kind + entityId + title/snippet
      const byKey = new Map<string, Row & { _score: number; _order: number }>();
      for (const h of hits) {
        const key = `${h.kind}|${h.entityId}|${h.title}|${h.snippet}`;
        const existing = byKey.get(key);
        if (!existing || existing._score < h._score) byKey.set(key, h);
      }
      const ranked = [...byKey.values()]
        .filter((h) => !kindsFilter || kindsFilter.has(String(h.kind)))
        .sort((x, y) => y._score - x._score || x._order - y._order);
      const rows: Row[] = ranked.slice(0, limit).map((h) => {
        const out: Row = {};
        for (const [k, v] of Object.entries(h)) {
          if (k !== '_score' && k !== '_order') out[k] = v;
        }
        return out;
      });
      return makeResult(ctx, {
        rows, totalCount: ranked.length,
        state: rows.length ? 'OK' : 'NO_DATA',
        warnings: rows.length ? [] : [`未找到与“${query}”匹配的记录，可尝试更短的关键词或直接问某场考试/某位学生`],
        summary: { hitCount: ranked.length, query, tokens: searchTokens.length }
      });
    }

    default:
      throw new AppError('INVALID_ARGUMENT', '未知或不允许的本地检索工具');
  }
}

export const MODEL_RETRIEVAL_TOOL_NAMES = [
  'get_workspace_overview',
  'list_directory',
  'get_exam_overview',
  'get_class_ranking',
  'get_question_catalog',
  'list_absentees',
  'get_followup_records',
  'search_workspace',
  'get_operation_history'
] as const;

export type ModelRetrievalToolName = (typeof MODEL_RETRIEVAL_TOOL_NAMES)[number];

export function isModelRetrievalTool(name: string): name is ModelRetrievalToolName {
  return (MODEL_RETRIEVAL_TOOL_NAMES as readonly string[]).includes(name);
}

/**
 * Model-facing workspace retrieval dispatcher: reuses executeLocalRetrievalQuery SQL after Main has
 * resolved anonymous refs into real IDs, then assigns the proper egress class so Main's egress gateway
 * can enforce consent categories/student scope and outbound field projection.
 */
export function executeModelRetrievalQuery(
  ctx: ServiceContext,
  modelTool: ModelRetrievalToolName,
  args: Record<string, unknown>,
  injected: LocalRetrievalInjected
): LocalRetrievalResult {
  let localTool: LocalRetrievalToolName;
  let localArgs: Record<string, unknown> = { ...args };

  switch (modelTool) {
    case 'get_workspace_overview':
      localTool = 'local_workspace_overview';
      localArgs = {};
      break;
    case 'list_directory': {
      const kind = String(args.directoryKind || 'class');
      delete localArgs.directoryKind;
      if (kind === 'student') localTool = 'local_list_students';
      else if (kind === 'tag') {
        localTool = 'local_get_knowledge_catalog';
        delete localArgs.classId;
      } else {
        localTool = 'local_list_classes';
        delete localArgs.classId;
        delete localArgs.subjectCode;
        delete localArgs.namespace;
      }
      break;
    }
    case 'get_exam_overview':
      localTool = 'local_get_exam_detail';
      break;
    case 'get_class_ranking':
      localTool = 'local_get_class_ranking';
      break;
    case 'get_question_catalog':
      localTool = 'local_get_question_catalog';
      break;
    case 'list_absentees':
      localTool = 'local_get_absentees';
      break;
    case 'get_followup_records':
      localTool = 'local_get_followup_details';
      break;
    case 'search_workspace':
      localTool = 'local_search';
      break;
    case 'get_operation_history': {
      const kind = String(args.recordKind || 'REPORT');
      delete localArgs.recordKind;
      if (kind === 'IMPORT') {
        localTool = 'local_get_import_history';
        delete localArgs.type;
      } else {
        localTool = 'local_get_report_history';
        delete localArgs.examId;
      }
      break;
    }
  }

  const result = executeLocalRetrievalQuery(ctx, localTool, localArgs, injected);
  const summary: Row = { ...(result.summary || {}) };
  if (modelTool === 'list_directory') summary.directoryKind = String(args.directoryKind || 'class');
  if (modelTool === 'get_operation_history') summary.recordKind = String(args.recordKind || 'REPORT');

  let egressClass: EgressClass = 'AGGREGATE';
  if (modelTool === 'get_class_ranking' || modelTool === 'list_absentees' || modelTool === 'get_followup_records') {
    egressClass = 'INDIVIDUAL_DETAIL';
  } else if (modelTool === 'list_directory' && String(args.directoryKind || 'class') === 'student') {
    egressClass = 'INDIVIDUAL_DETAIL';
  } else if (modelTool === 'get_question_catalog') {
    egressClass = localArgs.studentId ? 'INDIVIDUAL_DETAIL' : 'AGGREGATE';
  } else if (modelTool === 'search_workspace') {
    egressClass = result.rows.some((r) => Boolean(r.studentId)) ? 'INDIVIDUAL_DETAIL' : 'AGGREGATE';
  }

  return { ...result, summary, egressClass };
}
