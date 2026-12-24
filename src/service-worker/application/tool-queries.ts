import { AppError, METRIC_VERSION } from '../../shared/contracts/common';
import type { AnalysisScope, AttentionRule } from '../../shared/contracts/analysis';
import { SUBJECT_DISPLAY_NAMES, type ScopeType } from '../../shared/contracts/domain';
import type { ServiceContext } from './context';
import {
  compareExams, getAttentionList, getAttentionRules, getCohortComparison, getClassStats,
  getDataQuality, getStudentProfile, getStudentTrend
} from './analysis';
import { getQuestionAnalysis, getQuestionHeatmap, getTypeTrend } from './questions';
import { getKnowledgeTrend } from './knowledge';

type Row = Record<string, unknown>;
type MutableRow = Record<string, any>;
type EgressClass = 'AGGREGATE' | 'INDIVIDUAL_DETAIL' | 'LOCAL_ONLY';
type ToolState = 'OK' | 'NO_DATA' | 'NOT_COMPARABLE';

export interface ToolQueryInjected {
  workspaceId: string;
  allowedClassIds?: string[];
  allowCrossClass: boolean;
  dataRevision: number;
  maxRows: number;
}

export interface DomainToolQueryResult {
  rows: Record<string, unknown>[];
  summary?: Record<string, unknown>;
  warnings: string[];
  totalCount: number;
  sourceRefIds: string[];
  egressClass: EgressClass;
  state: ToolState;
  dataRevision: number;
  metricVersion: string;
  truncated: boolean;
}

const STANDARD_TOOLS = new Set([
  'resolve_entities', 'get_exam_catalog', 'get_student_profile', 'get_student_trend',
  'compare_exams', 'get_class_statistics', 'compare_cohorts', 'get_question_analysis',
  'get_type_trend', 'get_attention_signals', 'get_followup_summary', 'get_data_quality', 'get_evidence_details'
]);
const P1_TOOLS = new Set(['get_knowledge_trend', 'get_question_heatmap']);

const NAME_ALIASES: Record<string, string> = {
  resolve_entities: 'resolve_entities',
  exam_catalog: 'get_exam_catalog',
  student_profile: 'get_student_profile',
  student_trend: 'get_student_trend',
  compare_exams: 'compare_exams',
  class_statistics: 'get_class_statistics',
  compare_cohorts: 'compare_cohorts',
  question_analysis: 'get_question_analysis',
  type_trend: 'get_type_trend',
  attention_signals: 'get_attention_signals',
  followup_summary: 'get_followup_summary',
  data_quality: 'get_data_quality',
  evidence_details: 'get_evidence_details',
  get_exam_catalog: 'get_exam_catalog',
  get_student_profile: 'get_student_profile',
  get_student_trend: 'get_student_trend',
  get_class_statistics: 'get_class_statistics',
  get_question_analysis: 'get_question_analysis',
  get_type_trend: 'get_type_trend',
  get_attention_signals: 'get_attention_signals',
  get_followup_summary: 'get_followup_summary',
  get_data_quality: 'get_data_quality',
  get_evidence_details: 'get_evidence_details',
  get_knowledge_trend: 'get_knowledge_trend',
  get_question_heatmap: 'get_question_heatmap'
};

export function normalizeToolName(name: string): string {
  if (typeof name !== 'string') return '';
  const n = name.trim();
  const mapped = NAME_ALIASES[n] || '';
  if (!mapped) return '';
  return STANDARD_TOOLS.has(mapped) || P1_TOOLS.has(mapped) ? mapped : '';
}

const ALLOWED_KEYS: Record<string, ReadonlySet<string>> = {
  resolve_entities: new Set(['entityKind', 'queryAlias', 'dateRange']),
  get_exam_catalog: new Set(['scope', 'dateRange', 'examType', 'examIds', 'classId', 'limit']),
  get_student_profile: new Set(['studentId', 'studentRef', 'examId', 'examRef']),
  get_student_trend: new Set(['studentId', 'studentRef', 'metricKey', 'examIds', 'examRefs', 'dateRange', 'rankScope', 'populationKey']),
  compare_exams: new Set(['baselineId', 'currentId', 'baselineRef', 'currentRef', 'metricKey', 'scopeId', 'scopeRef', 'classId', 'rankingScope', 'rankScope', 'populationMode', 'sortDirection', 'limit']),
  get_class_statistics: new Set(['classId', 'classRef', 'examId', 'examRef', 'metricKeys', 'populationMode']),
  compare_cohorts: new Set(['examRef', 'examId', 'metricKey', 'cohortIds', 'cohortRefs']),
  get_question_analysis: new Set(['examId', 'examRef', 'subjectCode', 'studentId', 'studentRef', 'classId', 'classRef', 'typeTagId', 'typeCode', 'sectionKey', 'typeRef', 'threshold', 'limit', 'examSubjectId']),
  get_type_trend: new Set(['studentId', 'studentRef', 'classId', 'classRef', 'subjectCode', 'tagId', 'typeRef', 'dateRange', 'examIds', 'examRefs']),
  get_attention_signals: new Set(['classId', 'classRef', 'examId', 'examRef', 'metricKey', 'ruleId', 'limit']),
  get_followup_summary: new Set(['studentId', 'studentRef', 'classId', 'classRef', 'dateRange', 'state']),
  get_data_quality: new Set(['examId', 'examRef', 'subjectCode']),
  get_evidence_details: new Set(['evidenceIds', 'evidenceRefs']),
  get_knowledge_trend: new Set(['tagIds', 'knowledgeCodes', 'examIds', 'examRefs', 'subjectCode', 'studentId', 'studentRef', 'classId', 'minItems', 'minExams']),
  get_question_heatmap: new Set(['examIds', 'subjectCode', 'tagIds', 'studentId', 'classId', 'startDate', 'endDate', 'limit'])
};

function checkArgs(tool: string, raw: Record<string, unknown>): MutableRow {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new AppError('INVALID_ARGUMENT', '工具 args 必须是对象');
  const proto = Object.getPrototypeOf(raw);
  if (proto !== Object.prototype && proto !== null) throw new AppError('INVALID_ARGUMENT', '工具 args 必须是普通对象');
  const allowed = ALLOWED_KEYS[tool];
  if (!allowed) throw new AppError('INVALID_ARGUMENT', '未知或不允许的工具');
  for (const k of Object.keys(raw)) {
    if (k === '__proto__' || k === 'prototype' || k === 'constructor' || !allowed.has(k)) {
      throw new AppError('INVALID_ARGUMENT', `工具 ${tool} 不允许参数键：${k}`);
    }
  }
  return raw as MutableRow;
}

function strArg(args: MutableRow, keys: string[], label: string, required = true, maxLen = 120): string | undefined {
  for (const k of keys) {
    const v = args[k];
    if (v !== undefined && v !== null) {
      if (typeof v !== 'string' || (required && !v.trim()) || v.length > maxLen) throw new AppError('INVALID_ARGUMENT', `${label} 必须是有效字符串`);
      return v.trim();
    }
  }
  if (required) throw new AppError('INVALID_ARGUMENT', `${label} 必填`);
  return undefined;
}

function stringArrayArg(args: MutableRow, keys: string[], label: string, maxItems = 200): string[] | undefined {
  for (const k of keys) {
    const v = args[k];
    if (v === undefined || v === null) continue;
    if (!Array.isArray(v) || v.length > maxItems || v.some((x) => typeof x !== 'string' || !x.trim() || x.length > 120)) {
      throw new AppError('INVALID_ARGUMENT', `${label} 必须是最多 ${maxItems} 个非空字符串的数组`);
    }
    return v.map((x) => x.trim());
  }
  return undefined;
}

function dateRangeArg(args: MutableRow): { start?: string; end?: string } | undefined {
  const d = args.dateRange;
  if (d === undefined || d === null) return undefined;
  if (!d || typeof d !== 'object' || Array.isArray(d)) throw new AppError('INVALID_ARGUMENT', 'dateRange 必须是对象');
  for (const k of Object.keys(d)) if (k !== 'start' && k !== 'end') throw new AppError('INVALID_ARGUMENT', `dateRange 不允许字段 ${k}`);
  const out: { start?: string; end?: string } = {};
  for (const k of ['start', 'end'] as const) {
    if ((d as Row)[k] !== undefined) {
      const v = (d as Row)[k];
      if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}/.test(v)) throw new AppError('INVALID_ARGUMENT', 'dateRange 日期格式须为 YYYY-MM-DD');
      out[k] = v.slice(0, 10);
    }
  }
  return out;
}

function scopeTypeArg(v: unknown, label: string): ScopeType | undefined {
  if (v === undefined || v === null || v === '') return undefined;
  if (!['CLASS', 'SCHOOL', 'DISTRICT', 'CITY', 'PROVINCE', 'OTHER'].includes(String(v))) throw new AppError('INVALID_ARGUMENT', `${label} 不是合法排名范围`);
  return v as ScopeType;
}

function likeParam(query: string): string {
  return '%' + query.replace(/[\\%_]/g, (m) => '\\' + m) + '%';
}
function escapeSqlLikeNotice(): string { return " ESCAPE '\\'"; }

function makeResult(
  ctx: ServiceContext, partial: Omit<Partial<DomainToolQueryResult>, 'rows'> & { rows: Row[]; egressClass: EgressClass }
): DomainToolQueryResult {
  const totalCount = partial.totalCount ?? partial.rows.length;
  const state: ToolState = partial.state || (partial.rows.length ? 'OK' : 'NO_DATA');
  return {
    rows: partial.rows,
    ...(partial.summary ? { summary: partial.summary } : {}),
    warnings: partial.warnings || [],
    totalCount,
    sourceRefIds: partial.sourceRefIds || [],
    egressClass: partial.egressClass,
    state,
    dataRevision: ctx.dbm.getDataRevision(),
    metricVersion: METRIC_VERSION,
    truncated: partial.truncated ?? partial.rows.length < totalCount
  };
}

function qget(ctx: ServiceContext, sql: string, ...params: unknown[]): MutableRow | undefined {
  return ctx.dbm.db.prepare(sql).get(...params) as MutableRow | undefined;
}
function qall(ctx: ServiceContext, sql: string, ...params: unknown[]): MutableRow[] {
  return ctx.dbm.db.prepare(sql).all(...params) as MutableRow[];
}
function inClause(ids: unknown[]): string { return ids.map(() => '?').join(','); }

function ensureClass(ctx: ServiceContext, classId: string): MutableRow {
  const c = qget(ctx, 'SELECT * FROM class WHERE id=?', classId);
  if (!c) throw new AppError('NOT_FOUND', `班级不存在：${classId}`);
  return c;
}
function ensureExam(ctx: ServiceContext, examId: string): MutableRow {
  const e = qget(ctx, 'SELECT * FROM exam WHERE id=?', examId);
  if (!e) throw new AppError('NOT_FOUND', `考试不存在：${examId}`);
  return e;
}
function ensureStudent(ctx: ServiceContext, studentId: string): MutableRow {
  const s = qget(ctx, 'SELECT * FROM student WHERE id=?', studentId);
  if (!s) throw new AppError('NOT_FOUND', `学生不存在：${studentId}`);
  return s;
}

function hasClassRestriction(injected: ToolQueryInjected): boolean {
  return !injected.allowCrossClass && Boolean(injected.allowedClassIds && injected.allowedClassIds.length);
}

function authorizeClasses(injected: ToolQueryInjected, classIds: Array<string | null | undefined>): void {
  if (!hasClassRestriction(injected)) return;
  const allowed = injected.allowedClassIds || [];
  for (const cid of classIds) {
    if (!cid || !allowed.includes(cid)) throw new AppError('NOT_AUTHORIZED', '请求范围超出已授权班级范围');
  }
}

function authorizeStudent(
  ctx: ServiceContext, studentId: string, injected: ToolQueryInjected,
  opts: { examIds?: string[]; examId?: string; classId?: string; dateRange?: { start?: string; end?: string } } = {}
): void {
  ensureStudent(ctx, studentId);
  if (opts.classId && hasClassRestriction(injected)) authorizeClasses(injected, [opts.classId]);
  if (!hasClassRestriction(injected)) return;
  const allowed = injected.allowedClassIds || [];
  const examIds = opts.examIds?.length ? opts.examIds : opts.examId ? [opts.examId] : [];
  const where = ['p.student_id=?'];
  const params: unknown[] = [studentId];
  if (examIds.length) { where.push(`p.exam_id IN (${inClause(examIds)})`); params.push(...examIds); }
  if (opts.dateRange?.start) { where.push('e.exam_date>=?'); params.push(opts.dateRange.start); }
  if (opts.dateRange?.end) { where.push('e.exam_date<=?'); params.push(opts.dateRange.end); }
  const parts = qall(ctx, `SELECT p.historical_class_id, e.exam_date FROM participant p JOIN exam e ON e.id=p.exam_id WHERE ${where.join(' AND ')}`, ...params);
  if (parts.length) {
    for (const p of parts) {
      if (!p.historical_class_id || !allowed.includes(String(p.historical_class_id))) {
        throw new AppError('NOT_AUTHORIZED', '请求学生历史考试归属超出已授权班级范围');
      }
    }
    return;
  }
  const mWhere = ['cm.student_id=?'];
  const mParams: unknown[] = [studentId];
  if (opts.dateRange?.start) { mWhere.push('(cm.to_date IS NULL OR cm.to_date>=?)'); mParams.push(opts.dateRange.start); }
  if (opts.dateRange?.end) { mWhere.push('cm.from_date<=?'); mParams.push(opts.dateRange.end); }
  const memberships = qall(ctx, `SELECT cm.class_id FROM class_membership cm WHERE ${mWhere.join(' AND ')}`, ...mParams);
  if (!memberships.some((m) => allowed.includes(String(m.class_id)))) {
    throw new AppError('NOT_AUTHORIZED', '无法确认学生在已授权班级范围内，拒绝越权查询');
  }
}

function defaultMetricCode(ctx: ServiceContext, examId: string): string | undefined {
  const r = qget(ctx, `
    SELECT sm.metric_code FROM score_metric sm
    WHERE sm.exam_id=?
    ORDER BY CASE WHEN sm.metric_code='total:source:new_gaokao' THEN 0 WHEN sm.metric_code='total:source:general' THEN 1
      WHEN sm.metric_code LIKE 'total:%' OR sm.kind='TOTAL' THEN 2 ELSE 3 END,
      (SELECT COUNT(*) FROM score_fact sf WHERE sf.metric_id=sm.id AND sf.active=1 AND sf.value_status='VALID') DESC, sm.id ASC
    LIMIT 1`, examId);
  return r?.metric_code;
}

function parseTrendMetric(metricKey: string): { metricCode: string; metricKind?: 'POINTS' | 'SCORE_RATE' | 'RANK' } {
  if (metricKey === 'POINTS' || metricKey === 'SCORE_RATE' || metricKey === 'RANK') return { metricCode: metricKey, metricKind: metricKey };
  const m = metricKey.match(/^(.*):(POINTS|SCORE_RATE|RANK)$/);
  if (m) return { metricCode: m[1], metricKind: m[2] as 'POINTS' | 'SCORE_RATE' | 'RANK' };
  return { metricCode: metricKey };
}

/**
 * Normalizes compare_exams metricKey input from models or teachers:
 * - bare modes case-insensitively (score_rate -> SCORE_RATE) and Chinese mode words (得分率/原始分/排名);
 * - case-insensitive suffix '<metricCode>:score_rate' -> '<metricCode>:SCORE_RATE' (never appends :POINTS to SCORE_RATE);
 * - explicit metricCode prefix without mode still defaults to ':POINTS' (preserves existing CAUTION semantics).
 */
export function normalizeCompareToolMetricKey(raw: string): string {
  const s = String(raw || '').trim();
  if (!s) return 'SCORE_RATE';
  const lower = s.toLowerCase();
  if (lower === 'score_rate' || lower === 'score-rate' || s === '得分率') return 'SCORE_RATE';
  if (lower === 'points' || s === '原始分' || s === '分数' || s === '分差') return 'POINTS';
  if (lower === 'rank' || s === '排名' || s === '名次') return 'RANK';
  const suffix = s.match(/^(.*):(POINTS|SCORE_RATE|RANK)$/i);
  if (suffix) return `${suffix[1]}:${suffix[2].toUpperCase()}`;
  const cnSuffix = s.match(/^(.*)[::](得分率|原始分|排名|名次)$/);
  if (cnSuffix) {
    const mode = cnSuffix[2] === '得分率' ? 'SCORE_RATE' : (cnSuffix[2] === '原始分' ? 'POINTS' : 'RANK');
    return `${cnSuffix[1]}:${mode}`;
  }
  return `${s}:POINTS`;
}

export interface ClassStatMetricOption {
  id: string;
  metricCode: string;
  subjectCode?: string | null;
  scoreBasis?: string | null;
  displayName?: string | null;
  kind?: string | null;
  validCount?: number;
}

export interface ClassStatsMetricSelection {
  concreteMetrics: string[] | undefined;
  unresolvedKeys: string[];
  hasBareMode: boolean;
}

const BARE_CLASS_STAT_MODES = new Set(['POINTS', 'SCORE', 'SCORE_RATE', 'RANK', '分数', '原始分', '得分率', '均分', '排名', '名次']);
const CLASS_STAT_MODE_SUFFIX_RE = /:(SCORE_RATE|POINTS|RANK|SCORE|得分率|原始分|分数|均分|排名|名次)$/i;

function stripClassStatModeSuffix(input: string): string {
  let s = input.trim();
  for (let i = 0; i < 4; i++) {
    const next = s.replace(CLASS_STAT_MODE_SUFFIX_RE, '');
    if (next === s) break;
    s = next.trim();
  }
  return s;
}

const CN_TO_SUBJECT_CODE: Record<string, string> = Object.fromEntries(
  Object.entries(SUBJECT_DISPLAY_NAMES).map(([code, label]) => [label, code])
);

/**
 * Resolves model/teacher metricKeys against the exam's actual score_metric rows.
 * Accepts full metric_code/id, "<subject>:SCORE_RATE", "<subject>:SCORE", "<subject>:raw",
 * bare subject code or Chinese subject name, and bare mode keys (SCORE_RATE etc. -> default metrics).
 * Never substitutes an unrelated subject/metric silently: unresolved explicit keys are reported back.
 */
export function resolveClassStatsMetricSelection(
  metricKeys: string[] | undefined,
  examMetrics: ClassStatMetricOption[]
): ClassStatsMetricSelection {
  if (!metricKeys || !metricKeys.length) return { concreteMetrics: undefined, unresolvedKeys: [], hasBareMode: false };

  const resolved: string[] = [];
  const unresolvedKeys: string[] = [];
  let hasBareMode = false;
  const pushCode = (code: string | undefined) => {
    if (code && !resolved.includes(code)) resolved.push(code);
  };
  const findExact = (token: string): ClassStatMetricOption | undefined => {
    const low = token.toLowerCase();
    return examMetrics.find((m) => String(m.metricCode).toLowerCase() === low || String(m.id).toLowerCase() === low);
  };
  const bestOf = (list: ClassStatMetricOption[], preferRaw: boolean): ClassStatMetricOption | undefined =>
    list.slice().sort((a, b) => {
      if (preferRaw) {
        const ar = String(a.scoreBasis || '').toUpperCase() === 'RAW' ? 0 : 1;
        const br = String(b.scoreBasis || '').toUpperCase() === 'RAW' ? 0 : 1;
        if (ar !== br) return ar - br;
      }
      return Number(b.validCount || 0) - Number(a.validCount || 0) || String(a.metricCode).localeCompare(String(b.metricCode));
    })[0];

  for (const rawItem of metricKeys) {
    const k = String(rawItem ?? '').trim();
    if (!k) continue;
    if (BARE_CLASS_STAT_MODES.has(k.toUpperCase()) || BARE_CLASS_STAT_MODES.has(k)) {
      hasBareMode = true;
      continue;
    }
    const exact = findExact(k);
    if (exact) { pushCode(exact.metricCode); continue; }

    const base = stripClassStatModeSuffix(k);
    if (!base) { unresolvedKeys.push(k); continue; }
    if (BARE_CLASS_STAT_MODES.has(base.toUpperCase()) || BARE_CLASS_STAT_MODES.has(base)) {
      hasBareMode = true;
      continue;
    }
    const baseExact = findExact(base);
    if (baseExact) { pushCode(baseExact.metricCode); continue; }

    // Subject shorthand: "math", "subject:math", "math:raw", "数学", "数学:assigned".
    const parts = base.split(':').map((p) => p.trim()).filter(Boolean);
    if (parts.length >= 1 && parts.length <= 2 && (!parts[0] || parts[0].toLowerCase() !== 'subject' || parts.length === 2)) {
      const subParts = parts[0].toLowerCase() === 'subject' ? parts.slice(1) : parts;
      if (subParts.length >= 1 && subParts.length <= 2) {
        const subRaw = subParts[0];
        const subLower = subRaw.toLowerCase();
        const basisToken = subParts[1] ? subParts[1].toUpperCase() : undefined;
        const basisValid = !basisToken || basisToken === 'RAW' || basisToken === 'ASSIGNED';
        if (basisValid) {
          const codeBySubjectCode = examMetrics.find((m) => String(m.subjectCode || '').toLowerCase() === subLower)?.subjectCode;
          const mappedCn = CN_TO_SUBJECT_CODE[subRaw];
          const canonicalSub = codeBySubjectCode || (mappedCn && examMetrics.some((m) => String(m.subjectCode || '').toLowerCase() === mappedCn) ? mappedCn : undefined);
          if (canonicalSub) {
            const cands = examMetrics.filter((m) =>
              String(m.subjectCode || '').toLowerCase() === canonicalSub.toLowerCase()
              && (!basisToken || String(m.scoreBasis || '').toUpperCase() === basisToken)
            );
            const chosen = bestOf(cands, !basisToken);
            if (chosen) { pushCode(chosen.metricCode); continue; }
          }
        }
      }
    }

    // Exact display name match (e.g. "数学原始分").
    const byDisplay = bestOf(examMetrics.filter((m) => m.displayName && String(m.displayName).trim().toLowerCase() === base.toLowerCase()), true);
    if (byDisplay) { pushCode(byDisplay.metricCode); continue; }

    unresolvedKeys.push(k);
  }

  const concreteMetrics = resolved.length > 0
    ? resolved
    : (hasBareMode ? undefined : []);
  return { concreteMetrics, unresolvedKeys, hasBareMode };
}

function resolveClassStatsMetricsFromDb(ctx: ServiceContext, examId: string, metricKeys: string[] | undefined): ClassStatsMetricSelection {
  const rows = qall(ctx, `
    SELECT sm.id, sm.metric_code AS metricCode, sm.score_basis AS scoreBasis, sm.display_name AS displayName, sm.kind,
      es.subject_code AS subjectCode,
      (SELECT COUNT(*) FROM score_fact sf WHERE sf.metric_id=sm.id AND sf.active=1 AND sf.value_status='VALID') AS validCount
    FROM score_metric sm LEFT JOIN exam_subject es ON es.id=sm.exam_subject_id AND es.exam_id=sm.exam_id
    WHERE sm.exam_id=?`, examId) as unknown as ClassStatMetricOption[];
  return resolveClassStatsMetricSelection(metricKeys, rows);
}

function clampInt(v: unknown, min: number, max: number, def: number): number {
  if (v === undefined || v === null) return def;
  if (typeof v !== 'number' || !Number.isFinite(v)) throw new AppError('INVALID_ARGUMENT', '分页/limit 参数必须是数字');
  return Math.min(max, Math.max(min, Math.floor(v)));
}

export async function executeDomainToolQuery(
  ctx: ServiceContext, toolName: string, args: Record<string, unknown>, injected: ToolQueryInjected
): Promise<DomainToolQueryResult> {
  const maxRows = injected && Number.isFinite(Number(injected.maxRows))
    ? Math.min(100, Math.max(1, Math.floor(Number(injected.maxRows))))
    : 50;
  if (!injected || typeof injected.dataRevision !== 'number') throw new AppError('INVALID_ARGUMENT', '缺少后端注入的 dataRevision');
  const currentRevision = ctx.dbm.getDataRevision();
  if (currentRevision !== injected.dataRevision) {
    throw new AppError('STALE_REVISION', `查询数据版本已变化（当前 ${currentRevision}，快照 ${injected.dataRevision}），请刷新后重试`);
  }
  const tool = normalizeToolName(toolName);
  if (!tool || (!STANDARD_TOOLS.has(tool) && !P1_TOOLS.has(tool))) {
    throw new AppError('INVALID_ARGUMENT', '未知或不允许的工具');
  }
  const a = checkArgs(tool, args);

  switch (tool) {
    case 'resolve_entities': {
      const entityKind = strArg(a, ['entityKind'], 'entityKind')!;
      if (!['student', 'exam', 'class', 'subject', 'metric'].includes(entityKind)) throw new AppError('INVALID_ARGUMENT', 'entityKind 仅支持 student/exam/class/subject/metric');
      const queryAlias = strArg(a, ['queryAlias'], 'queryAlias', true, 100)!;
      const dr = dateRangeArg(a);
      const limit = Math.min(20, maxRows);
      const like = likeParam(queryAlias);
      const esc = escapeSqlLikeNotice();
      let rows: MutableRow[] = [];
      if (entityKind === 'student') {
        rows = qall(ctx, `SELECT id, display_name, status FROM student WHERE display_name LIKE ? ${esc} ORDER BY CASE WHEN status='ACTIVE' THEN 0 ELSE 1 END, display_name, id LIMIT ?`, like, limit + 1);
        rows = rows.map((r) => ({ entityKind: 'student', entityId: r.id, label: r.display_name, status: r.status, matchNote: r.display_name === queryAlias ? '姓名精确匹配（同名需结合班级/编号确认）' : '姓名模糊匹配候选' }));
      } else if (entityKind === 'exam') {
        const w = [`name LIKE ? ${esc}`];
        const p: unknown[] = [like];
        if (dr?.start) { w.push('exam_date>=?'); p.push(dr.start); }
        if (dr?.end) { w.push('exam_date<=?'); p.push(dr.end); }
        rows = qall(ctx, `SELECT id, name, exam_date, status FROM exam WHERE ${w.join(' AND ')} ORDER BY exam_date DESC, id ASC LIMIT ?`, ...p, limit + 1);
        rows = rows.map((r) => ({ entityKind: 'exam', entityId: r.id, label: r.name, examDate: r.exam_date, status: r.status, matchNote: '考试名称候选，同名考试请按日期区分' }));
      } else if (entityKind === 'class') {
        rows = qall(ctx, `SELECT id, name, class_code, academic_year, grade, status FROM class WHERE (name LIKE ? ${esc} OR class_code LIKE ? ${esc}) ORDER BY academic_year DESC, name ASC LIMIT ?`, like, like, limit + 1);
        rows = rows.map((r) => ({ entityKind: 'class', entityId: r.id, label: r.name, status: r.status, matchNote: `班级编号 ${r.class_code} / ${r.academic_year} 学年` }));
      } else if (entityKind === 'subject') {
        rows = qall(ctx, `SELECT id, code, display_name, is_active FROM subject WHERE code LIKE ? ${esc} OR display_name LIKE ? ${esc} ORDER BY display_name ASC LIMIT ?`, like, like, limit + 1);
        rows = rows.map((r) => ({ entityKind: 'subject', entityId: r.code, code: r.code, label: `${r.display_name}（${r.code}）`, status: r.is_active ? 'ACTIVE' : 'INACTIVE', matchNote: '学科候选（code 用于学科口径筛选）' }));
      } else {
        const w = [`(sm.display_name LIKE ? ${esc} OR sm.metric_code LIKE ? ${esc})`];
        const p: unknown[] = [like, like];
        if (dr?.start) { w.push('e.exam_date>=?'); p.push(dr.start); }
        if (dr?.end) { w.push('e.exam_date<=?'); p.push(dr.end); }
        rows = qall(ctx, `SELECT sm.id, sm.metric_code, sm.display_name, sm.kind, sm.score_basis, e.exam_date, e.id AS exam_id FROM score_metric sm JOIN exam e ON e.id=sm.exam_id WHERE ${w.join(' AND ')} ORDER BY e.exam_date DESC, sm.id LIMIT ?`, ...p, limit + 1);
        rows = rows.map((r) => ({ entityKind: 'metric', entityId: r.metric_code, metricId: r.id, examId: r.exam_id, label: r.display_name, status: 'ACTIVE', matchNote: `指标口径 ${r.metric_code} / ${r.score_basis} / ${r.kind}` }));
      }
      const hasMore = rows.length > limit;
      const outRows = rows.slice(0, limit) as Row[];
      return makeResult(ctx, {
        rows: outRows, totalCount: hasMore ? outRows.length : outRows.length, egressClass: 'LOCAL_ONLY',
        warnings: hasMore ? ['本地候选最多展示前20个，请补充更精确条件缩小候选'] : ['候选身份仅用于本地澄清确认，不直接外发'],
        summary: { truncated: hasMore, candidateLimit: limit }
      });
    }

    case 'get_exam_catalog': {
      if (a.scope !== undefined && typeof a.scope !== 'string') throw new AppError('INVALID_ARGUMENT', 'scope 必须为字符串');
      if (a.examType !== undefined && (typeof a.examType !== 'string' || a.examType.length > 64)) throw new AppError('INVALID_ARGUMENT', 'examType 不合法');
      const examIds = stringArrayArg(a, ['examIds'], 'examIds');
      const classId = strArg(a, ['classId'], 'classId', false);
      const dr = dateRangeArg(a);
      if (classId) { ensureClass(ctx, classId); authorizeClasses(injected, [classId]); }
      if (hasClassRestriction(injected) && a.scope === 'CLASS') authorizeClasses(injected, classId ? [classId] : (injected.allowedClassIds || []));
      const where: string[] = ['1=1'];
      const params: unknown[] = [];
      if (examIds?.length) { where.push(`e.id IN (${inClause(examIds)})`); params.push(...examIds); }
      if (typeof a.examType === 'string' && a.examType.trim()) { where.push('e.exam_type=?'); params.push(a.examType); }
      if (typeof a.scope === 'string' && ['DRAFT', 'ACTIVE', 'ARCHIVED'].includes(a.scope)) { where.push('e.status=?'); params.push(a.scope); }
      if (dr?.start) { where.push('e.exam_date>=?'); params.push(dr.start); }
      if (dr?.end) { where.push('e.exam_date<=?'); params.push(dr.end); }
      const exams = qall(ctx, `SELECT * FROM exam e WHERE ${where.join(' AND ')} ORDER BY e.exam_date DESC, e.id DESC`, ...params);
      const allRows = exams.map((e) => {
        const subjectCodes = qall(ctx, "SELECT subject_code FROM exam_subject WHERE exam_id=? AND status='ACTIVE' ORDER BY subject_code", e.id).map((r) => String(r.subject_code));
        const subjectCount = subjectCodes.length;
        const metricsCount = Number(qget(ctx, 'SELECT COUNT(*) AS n FROM score_metric WHERE exam_id=?', e.id)?.n || 0);
        const participantCount = classId
          ? Number(qget(ctx, 'SELECT COUNT(*) AS n FROM participant WHERE exam_id=? AND historical_class_id=?', e.id, classId)?.n || 0)
          : Number(qget(ctx, 'SELECT COUNT(*) AS n FROM participant WHERE exam_id=?', e.id)?.n || 0);
        const effectiveFacts = Number(qget(ctx, `
          SELECT COUNT(*) AS n FROM score_fact sf JOIN participant p ON p.id=sf.participant_id
          WHERE p.exam_id=? AND sf.active=1 AND sf.value_status='VALID' AND sf.quality<>'CONFLICT' ${classId ? 'AND p.historical_class_id=?' : ''}`,
          ...(classId ? [e.id, classId] : [e.id]))?.n || 0);
        return {
          examId: e.id, name: e.name, examDate: e.exam_date, examType: e.exam_type, status: e.status,
          subjectCount, subjectCodes, metricsCount, participantCount,
          coverageHint: `${subjectCount} 科 / ${metricsCount} 个指标，有效成绩记录 ${effectiveFacts} 条，参评记录 ${participantCount} 人`
        } as Row;
      });
      const limit = clampInt(a.limit, 1, maxRows, Math.min(50, maxRows));
      return makeResult(ctx, {
        rows: allRows.slice(0, limit), totalCount: allRows.length, egressClass: 'AGGREGATE',
        warnings: allRows.length > limit ? ['考试目录已按注入上限截断，totalCount 为完整目录条数'] : []
      });
    }

    case 'get_student_profile': {
      const studentId = strArg(a, ['studentId', 'studentRef'], 'studentId')!;
      const examId = strArg(a, ['examId', 'examRef'], 'examId', false);
      if (examId) ensureExam(ctx, examId);
      authorizeStudent(ctx, studentId, injected, { ...(examId ? { examId } : {}) });
      const profile = getStudentProfile(ctx, { studentId, scope: { examIds: examId ? [examId] : [], populationMode: 'EXAM_PARTICIPANTS' } });
      const fullRows: Row[] = [];
      for (const rec of profile.records) {
        for (const s of rec.scores) {
          fullRows.push({
            studentId: profile.studentId, examId: rec.examId, examDate: rec.examDate,
            metricCode: s.metricCode, metricLabel: s.displayName, kind: s.kind, subjectCode: s.subjectCode ?? null,
            scoreBasis: s.scoreBasis, maxU: s.maxU, pointsU: s.pointsU, valueStatus: s.valueStatus,
            quality: s.quality, scoreRate: s.scoreRate,
            ranks: s.ranks.map((r) => ({ scopeType: r.scopeType, rankValue: r.rankValue, status: r.status, validCount: r.validCount })),
            sourceRefIds: [...new Set([s.sourceRefId, ...s.ranks.map((r) => r.sourceRefId)].filter(Boolean))],
            historicalClassId: rec.historicalClassId, participationState: rec.participationState
          });
        }
      }
      return makeResult(ctx, {
        rows: fullRows.slice(0, maxRows), totalCount: fullRows.length, egressClass: 'INDIVIDUAL_DETAIL',
        state: fullRows.length ? 'OK' : 'NO_DATA',
        warnings: [...profile.warnings, ...(fullRows.length ? [] : ['该生在所选范围内无成绩事实']), ...(fullRows.length > maxRows ? ['结果已按 maxRows 截断，totalCount 为完整条数'] : [])],
        sourceRefIds: [...new Set((profile.sourceRefIds || []) as string[])]
      });
    }

    case 'get_student_trend': {
      const studentId = strArg(a, ['studentId', 'studentRef'], 'studentId')!;
      const metricKey = strArg(a, ['metricKey'], 'metricKey')!;
      const examIds = stringArrayArg(a, ['examIds', 'examRefs'], 'examIds');
      for (const id of examIds || []) ensureExam(ctx, id);
      const dr = dateRangeArg(a);
      const rankScope = scopeTypeArg(a.rankScope, 'rankScope');
      const populationKey = strArg(a, ['populationKey'], 'populationKey', false);
      authorizeStudent(ctx, studentId, injected, { examIds, dateRange: dr });
      const parsed = parseTrendMetric(metricKey);
      let cohortScope: AnalysisScope['cohort'] = rankScope ? { scopeType: rankScope, ...(populationKey ? { populationKeys: [populationKey] } : {}) } : null;
      if (!cohortScope && populationKey) {
        const scopes = qall(ctx, 'SELECT DISTINCT scope_type FROM exam_cohort WHERE population_key=?', populationKey).map((r) => r.scope_type as ScopeType);
        if (scopes.length === 1) cohortScope = { scopeType: scopes[0], populationKeys: [populationKey] };
      }
      const trend = getStudentTrend(ctx, {
        studentId,
        scope: {
          examIds: examIds || [], populationMode: 'EXAM_PARTICIPANTS',
          ...(dr?.start ? { startDate: dr.start } : {}), ...(dr?.end ? { endDate: dr.end } : {}),
          cohort: cohortScope
        },
        metricCode: parsed.metricCode, ...(parsed.metricKind ? { metricKind: parsed.metricKind } : {}), ...(rankScope ? { rankScope } : {})
      });
      if (trend.ambiguity) throw new AppError('INVALID_ARGUMENT', `RANK_SCOPE_REQUIRED:名次指标存在多个排名范围（${trend.availableRankScopes.join('、')}），需明确排名范围`);
      const fullRows: Row[] = trend.series.map((p) => ({
        examId: p.examId, examName: p.examName, examDate: p.examDate,
        pointsU: p.pointsU, maxU: p.maxU, scoreRate: p.scoreRate, rank: p.rank, valueStatus: p.valueStatus,
        metricKey, metricCode: p.metricCode, rankScope: p.rankScope ?? trend.rankScope ?? null,
        scoreBasis: p.scoreBasis, sourceRefId: p.sourceRefId ?? null
      }));
      return makeResult(ctx, {
        rows: fullRows.slice(0, maxRows), totalCount: fullRows.length, egressClass: 'INDIVIDUAL_DETAIL',
        state: fullRows.length ? 'OK' : 'NO_DATA',
        warnings: [...trend.warnings, ...(fullRows.length ? [] : ['所选范围内无趋势考试点'])],
        sourceRefIds: trend.sourceRefIds
      });
    }

    case 'compare_exams': {
      const baselineId = strArg(a, ['baselineId', 'baselineRef'], 'baselineId')!;
      const currentId = strArg(a, ['currentId', 'currentRef'], 'currentId')!;
      if (baselineId === currentId) throw new AppError('INVALID_ARGUMENT', '基线与当前考试不能相同');
      ensureExam(ctx, baselineId); ensureExam(ctx, currentId);
      const metricKey = strArg(a, ['metricKey'], 'metricKey')!;
      const scopeId = strArg(a, ['scopeId', 'scopeRef'], 'scopeId', false);
      let classId = strArg(a, ['classId'], 'classId', false);
      const warnings: string[] = [];
      if (classId) {
        ensureClass(ctx, classId);
        authorizeClasses(injected, [classId]);
      }
      if (!classId && scopeId) {
        const cls = qget(ctx, 'SELECT id FROM class WHERE id=?', scopeId);
        if (cls) { classId = scopeId; authorizeClasses(injected, [classId]); }
        else warnings.push('scopeId 不是本工作区班级 ID，按授权范围与考试参与范围处理');
      }
      if (hasClassRestriction(injected) && !classId) warnings.push('结果仅覆盖后端注入的授权班级 participant 历史归属');

      const populationMode = a.populationMode === undefined ? 'COMMON_STUDENTS' : String(a.populationMode);
      if (!['COMMON_STUDENTS', 'EXAM_PARTICIPANTS', 'CURRENT_ROSTER'].includes(populationMode)) throw new AppError('INVALID_ARGUMENT', 'populationMode 不合法');
      const sortDirection = a.sortDirection === undefined ? 'IMPROVEMENT' : String(a.sortDirection);
      if (sortDirection !== 'IMPROVEMENT' && sortDirection !== 'DECLINE') throw new AppError('INVALID_ARGUMENT', 'sortDirection 仅支持 IMPROVEMENT 或 DECLINE');
      const rankingScope = scopeTypeArg(a.rankingScope ?? a.rankScope, 'rankingScope');
      const limit = clampInt(a.limit, 1, Math.min(100, maxRows), Math.min(5, maxRows));

      const metricKeys: string[] = [normalizeCompareToolMetricKey(metricKey)];

      const scope: AnalysisScope = {
        examIds: [baselineId, currentId], populationMode: populationMode as AnalysisScope['populationMode'],
        classIds: classId ? [classId] : (hasClassRestriction(injected) ? [...(injected.allowedClassIds || [])] : undefined),
        cohort: rankingScope ? { scopeType: rankingScope } : null
      };
      const sort = sortDirection === 'IMPROVEMENT' ? 'delta_desc' : 'delta_asc';
      const first = compareExams(ctx, { baselineExamId: baselineId, currentExamId: currentId, scope, metricKeys, rankScope: rankingScope, page: 1, pageSize: 200, sort, directionFilter: 'ALL' });
      const pool = [...first.items];
      for (let p = 2; pool.length < first.total; p++) {
        const next = compareExams(ctx, { baselineExamId: baselineId, currentExamId: currentId, scope, metricKeys, rankScope: rankingScope, page: p, pageSize: 200, sort, directionFilter: 'ALL' });
        if (!next.items.length) break;
        pool.push(...next.items);
      }
      const colKey = first.metricKeys[0];
      const comparable = pool.filter((r) => {
        const c = r.metrics[colKey];
        return c && c.comparability === 'COMPARABLE' && c.delta !== null && c.direction !== 'UNKNOWN';
      });
      comparable.sort((x, y) => {
        const dx = x.metrics[colKey].delta as number;
        const dy = y.metrics[colKey].delta as number;
        const diff = sortDirection === 'IMPROVEMENT' ? dy - dx : dx - dy;
        return diff !== 0 ? diff : x.studentId.localeCompare(y.studentId);
      });

      const selected = comparable.slice(0, limit);
      const rows: Row[] = selected.map((r) => {
        const c = r.metrics[colKey];
        return {
          studentId: r.studentId, studentName: r.studentName, delta: c.delta, unit: c.unit, direction: c.direction,
          baseValue: c.baseValue, currentValue: c.currentValue, baselineExamId: baselineId, currentExamId: currentId,
          comparability: c.comparability, reasons: c.reasons, rankScope: (c as Row).rankScope ?? rankingScope ?? null,
          sourceRefIds: c.sourceRefIds
        };
      });
      let boundaryTie = false;
      if (selected.length === limit && comparable.length > limit) {
        const d1 = selected[selected.length - 1].metrics[colKey].delta;
        const d2 = comparable[limit].metrics[colKey].delta;
        if (d1 !== null && d2 !== null && Math.abs(d1 - d2) < 1e-9) {
          boundaryTie = true;
          warnings.push(`第 ${limit} 名与第 ${limit + 1} 名 delta 相同（${d1}），存在边界并列`);
        }
      }
      const excluded = pool.length - comparable.length;
      if (excluded > 0) warnings.push(`${excluded} 名不可比/谨慎（CAUTION）/缺失学生未混入默认进步退步榜`);
      if (pool.length === 0) warnings.push('所选人员范围内没有参与记录');
      else if (comparable.length === 0) warnings.push('所选范围内没有 COMPARABLE 可排名记录（可能满分、计分口径或排名范围不一致）');
      if (limit < comparable.length) warnings.push(`按 ${sortDirection} 在全量 ${comparable.length} 名可比候选排序后截取前 ${limit} 名，totalCount 为可比候选总数`);

      return makeResult(ctx, {
        rows, totalCount: comparable.length, egressClass: 'INDIVIDUAL_DETAIL',
        state: pool.length === 0 ? 'NO_DATA' : comparable.length === 0 ? 'NOT_COMPARABLE' : 'OK',
        warnings, sourceRefIds: first.sourceRefIds,
        summary: {
          totalComparableCount: comparable.length, candidatePoolCount: pool.length,
          excludedNotComparableCount: excluded, boundaryTie, limit,
          metricKey, resolvedMetricKey: colKey, populationMode, sortDirection,
          resolvedMetricCode: ((first as unknown as { resolvedColumns?: Array<Record<string, unknown>> }).resolvedColumns?.[0]?.metricCode as string) || null,
          metricLabel: ((first as unknown as { resolvedColumns?: Array<Record<string, unknown>> }).resolvedColumns?.[0]?.label as string) || null,
          baselineExamId: baselineId, currentExamId: currentId,
          truncated: rows.length < comparable.length
        }
      });
    }

    case 'get_class_statistics': {
      const classId = strArg(a, ['classId', 'classRef'], 'classId')!;
      const examId = strArg(a, ['examId', 'examRef'], 'examId')!;
      ensureClass(ctx, classId); ensureExam(ctx, examId);
      authorizeClasses(injected, [classId]);
      const metricKeys = stringArrayArg(a, ['metricKeys'], 'metricKeys');
      const populationMode = a.populationMode === undefined ? 'EXAM_PARTICIPANTS' : String(a.populationMode);
      if (!['EXAM_PARTICIPANTS', 'COMMON_STUDENTS', 'CURRENT_ROSTER'].includes(populationMode)) throw new AppError('INVALID_ARGUMENT', 'populationMode 不合法');
      const sel = resolveClassStatsMetricsFromDb(ctx, examId, metricKeys);
      const noResolvedExplicitKeys = Boolean(sel.concreteMetrics && sel.concreteMetrics.length === 0);
      const stats = noResolvedExplicitKeys
        ? { items: [] as Array<Record<string, any>>, warnings: [] as string[], sourceRefIds: [] as string[] }
        : getClassStats(ctx, {
          scope: { examIds: [examId], classIds: [classId], populationMode: populationMode as AnalysisScope['populationMode'] },
          ...(sel.concreteMetrics && sel.concreteMetrics.length ? { metrics: sel.concreteMetrics } : {})
        });
      const extraWarnings = sel.unresolvedKeys.length
        ? [`未识别的指标键未参与统计：${sel.unresolvedKeys.slice(0, 10).map((k) => k.slice(0, 64)).join('、')}`]
        : [];
      const fullRows: Row[] = stats.items.map((it) => ({
        metricCode: it.metricCode, metricName: it.displayName,
        meanPoints: it.meanU !== null ? it.meanU / 10000 : null, meanScoreRate: it.meanScoreRate,
        validCount: it.validCount, maxPoints: it.maxValueU !== null ? it.maxValueU / 10000 : null,
        minPoints: it.minU !== null ? it.minU / 10000 : null, passRate: it.passRate,
        scoreBasis: it.scoreBasis, maxU: it.maxU,
        knownAbsentCount: it.knownAbsentCount, thresholds: (it as Row).thresholds || null
      }));
      return makeResult(ctx, {
        rows: fullRows.slice(0, maxRows), totalCount: fullRows.length, egressClass: 'AGGREGATE',
        state: fullRows.length ? 'OK' : 'NO_DATA',
        summary: {
          validParticipantCount: fullRows.length ? Number(fullRows[0].validCount || 0) : 0,
          classId, examId, populationMode,
          validParticipantCountsByMetric: Object.fromEntries(fullRows.map((r) => [r.metricCode, r.validCount])),
          resolvedMetricCodes: fullRows.map((r) => r.metricCode)
        },
        warnings: [...stats.warnings, ...extraWarnings, ...(fullRows.length > maxRows ? ['指标行已按 maxRows 截断'] : [])],
        sourceRefIds: stats.sourceRefIds
      });
    }

    case 'compare_cohorts': {
      const examId = strArg(a, ['examId', 'examRef'], 'examId')!;
      ensureExam(ctx, examId);
      const metricKey = strArg(a, ['metricKey'], 'metricKey')!;
      const cohortIds = stringArrayArg(a, ['cohortIds', 'cohortRefs'], 'cohortIds');
      const cohortMetricSel = resolveClassStatsMetricsFromDb(ctx, examId, [metricKey]);
      const metricCode = cohortMetricSel.concreteMetrics && cohortMetricSel.concreteMetrics.length
        ? cohortMetricSel.concreteMetrics[0]
        : (['POINTS', 'SCORE_RATE', 'RANK'].includes(metricKey) ? defaultMetricCode(ctx, examId) : metricKey);
      const comparison = getCohortComparison(ctx, {
        scope: {
          examIds: [examId], populationMode: 'EXAM_PARTICIPANTS',
          ...(hasClassRestriction(injected) ? { classIds: [...(injected.allowedClassIds || [])] } : {})
        },
        ...(metricCode ? { metrics: [metricCode] } : {})
      });
      let items = comparison.items;
      if (cohortIds) items = items.filter((it) => cohortIds.includes(String(it.cohortId)) || cohortIds.includes(String(it.classId)));
      const rows: Row[] = items.map((it) => ({
        examId: it.examId, metricCode: it.metricCode, metricName: it.displayName,
        scopeType: it.scopeType, cohortId: it.cohortId, classId: it.classId, className: it.className,
        sourceType: it.sourceType, classSourceType: it.classSourceType,
        classMeanPoints: typeof it.classMeanU === 'number' ? it.classMeanU / 10000 : null,
        schoolMeanPoints: typeof it.schoolMeanU === 'number' ? it.schoolMeanU / 10000 : null,
        gapPoints: typeof it.gapU === 'number' ? it.gapU / 10000 : null,
        difficulty: it.difficulty ?? null, value: it.value, unit: it.unit, gapUnit: it.gapUnit,
        scoreBasis: it.scoreBasis, comparability: it.comparability, reasons: it.reasons, sourceRefIds: it.sourceRefIds
      }));
      return makeResult(ctx, {
        rows: rows.slice(0, maxRows), totalCount: rows.length, egressClass: 'AGGREGATE',
        state: rows.length ? 'OK' : 'NO_DATA',
        warnings: rows.length ? comparison.warnings : [...comparison.warnings, '缺少同次同口径学校/群体来源统计，未生成横向对比'],
        sourceRefIds: comparison.sourceRefIds
      });
    }

    case 'get_question_analysis': {
      const examId = strArg(a, ['examId', 'examRef'], 'examId')!;
      ensureExam(ctx, examId);
      const subjectCode = strArg(a, ['subjectCode'], 'subjectCode')!;
      const studentId = strArg(a, ['studentId', 'studentRef'], 'studentId', false);
      let classId = strArg(a, ['classId', 'classRef'], 'classId', false);
      if (studentId) authorizeStudent(ctx, studentId, injected, { examId });
      if (classId) { ensureClass(ctx, classId); authorizeClasses(injected, [classId]); }
      if (studentId && hasClassRestriction(injected) && !classId) {
        // Single allowed class can safely serve as the class context if student belongs to it in this exam.
        if (injected.allowedClassIds!.length === 1) classId = injected.allowedClassIds![0];
      }

      let typeTagId = strArg(a, ['typeTagId'], 'typeTagId', false);
      const typeCode = strArg(a, ['typeCode'], 'typeCode', false);
      const typeRef = strArg(a, ['typeRef'], 'typeRef', false);
      const sectionKey = strArg(a, ['sectionKey'], 'sectionKey', false);
      const examSubjectId = strArg(a, ['examSubjectId'], 'examSubjectId', false);
      if (typeRef && !typeTagId && !typeCode) {
        // Resolve by tag id, code, or exact Chinese label (models naturally pass "选择题").
        const t = qget(ctx, "SELECT id, code FROM tag WHERE subject_code=? AND namespace='QUESTION_TYPE' AND (id=? OR code=? OR label=?) AND active=1 ORDER BY CASE WHEN id=? THEN 0 WHEN code=? THEN 1 ELSE 2 END LIMIT 1", subjectCode, typeRef, typeRef, typeRef, typeRef, typeRef);
        if (t) typeTagId = String(t.id); else typeTagId = undefined;
        if (!t) {
          // Pass code filter so service returns empty items rather than inventing a tag.
          const sectionOnly = sectionKey;
          void sectionOnly;
        }
      }

      if (a.threshold !== undefined) {
        const threshold = a.threshold;
        if (typeof threshold !== 'number' || !Number.isFinite(threshold) || threshold < 0) throw new AppError('INVALID_ARGUMENT', 'threshold 必须是非负分数数值');
        if (!classId) {
          if (hasClassRestriction(injected) && injected.allowedClassIds!.length === 1) classId = injected.allowedClassIds![0];
          else throw new AppError('INVALID_ARGUMENT', '按阈值统计全班学生时必须指定 classId');
        }
        ensureClass(ctx, classId); authorizeClasses(injected, [classId]);
        const thresholdU = Math.round(threshold * 10000);
        const res = getQuestionAnalysis(ctx, {
          examId, subjectCode, classId, ...(typeTagId ? { typeTagId } : {}), ...(typeCode ? { typeCode } : {}),
          ...(typeRef && !typeTagId && !typeCode ? { typeCode: typeRef } : {}), ...(sectionKey ? { sectionKey } : {}),
          ...(examSubjectId ? { examSubjectId } : {}), studentAggregateThresholdU: thresholdU, page: 1, pageSize: 200
        });
        const sst = res.studentThresholdSummary as MutableRow;
        const allStudents: MutableRow[] = (sst.allStudents as MutableRow[] | undefined) || (sst.students as MutableRow[] | undefined) || [];
        const rowLimit = clampInt(a.limit, 1, Math.min(100, maxRows), Math.min(50, maxRows));
        const selected = allStudents.slice(0, rowLimit);
        const rows: Row[] = selected.map((s) => ({
          studentId: s.studentId, sumPointsU: s.sumPointsU, sumMaxU: s.sumMaxU,
          scoreU: s.sumPointsU / 10000, maxScore: s.sumMaxU / 10000,
          belowThreshold: Boolean(s.below), validQuestionCount: s.validQuestionCount
        }));
        const sourceRefIds = [...new Set((allStudents as MutableRow[]).flatMap((s) => s.sourceRefIds || []))];
        return makeResult(ctx, {
          rows, totalCount: allStudents.length, egressClass: 'INDIVIDUAL_DETAIL',
          state: Number(sst.validStudentCount) > 0 ? 'OK' : 'NO_DATA',
          summary: {
            belowCount: sst.belowCount, validStudentCount: sst.validStudentCount,
            atOrAboveCount: sst.atOrAboveCount, excludedNoDataCount: sst.excludedNoDataCount,
            thresholdPoints: threshold, thresholdU, questionCount: res.total,
            totalStudentRows: allStudents.length, questionScopeDescription: res.questionScopeDescription,
            truncated: rows.length < allStudents.length
          },
          warnings: [...(res.warnings || []), '低于阈值按 sumPointsU < thresholdU（严格小于）判定；无有效题学生不进入 belowCount'],
          sourceRefIds
        });
      }

      if (studentId) {
        const res = getQuestionAnalysis(ctx, {
          examId, subjectCode, ...(classId ? { classId } : {}), studentId,
          ...(typeTagId ? { typeTagId } : {}), ...(typeCode ? { typeCode } : {}),
          ...(!typeTagId && !typeCode && typeRef ? { typeCode: typeRef } : {}),
          ...(sectionKey ? { sectionKey } : {}), ...(examSubjectId ? { examSubjectId } : {}), page: 1, pageSize: 200
        });
        const ss = (res.studentScores || []) as MutableRow[];
        const rowLimit = clampInt(a.limit, 1, Math.min(100, maxRows), Math.min(50, maxRows));
        const rows: Row[] = ss.slice(0, rowLimit).map((s) => ({
          studentId, questionId: s.questionId, externalCode: s.externalCode, pointsU: s.pointsU,
          maxU: s.maxU, status: s.status, origin: s.origin, quality: s.quality, sourceRefId: s.sourceRefId
        }));
        return makeResult(ctx, {
          rows, totalCount: ss.length, egressClass: 'INDIVIDUAL_DETAIL',
          state: rows.length ? 'OK' : 'NO_DATA',
          summary: { questionCount: res.total, questionScopeDescription: res.questionScopeDescription },
          warnings: [...(res.warnings || []), ...(rows.length === 0 ? ['该生在所选题目范围内无逐题个人记录'] : [])],
          sourceRefIds: [...new Set(ss.map((s) => s.sourceRefId).filter(Boolean))] as string[]
        });
      }

      // Aggregate per-question rows (no individual student rows). Fetch full filtered question set across pages before slicing.
      const baseInput = {
        examId, subjectCode, ...(classId ? { classId } : {}),
        ...(typeTagId ? { typeTagId } : {}), ...(typeCode ? { typeCode } : {}),
        ...(!typeTagId && !typeCode && typeRef ? { typeCode: typeRef } : {}),
        ...(sectionKey ? { sectionKey } : {}), ...(examSubjectId ? { examSubjectId } : {})
      };
      const first = getQuestionAnalysis(ctx, { ...baseInput, page: 1, pageSize: 200 });
      const allItems: MutableRow[] = [...first.items];
      for (let p = 2; allItems.length < first.total; p++) {
        const next = getQuestionAnalysis(ctx, { ...baseInput, page: p, pageSize: 200 });
        if (!next.items.length) break;
        allItems.push(...next.items);
      }
      const fullRows: Row[] = allItems.map((q) => ({
        questionId: q.id, externalCode: q.externalCode, displayNumber: q.displayNumber, subjectCode: q.subjectCode ?? subjectCode,
        maxU: q.maxU, validCount: q.validCount, absentCount: q.absentCount, notSelectedCount: q.notSelectedCount,
        meanPoints: typeof q.meanU === 'number' ? q.meanU / 10000 : null, meanScoreRate: q.scoreRate,
        scoreRate: q.scoreRate, lossU: q.lossU, lossPoints: typeof q.lossU === 'number' ? q.lossU / 10000 : null,
        fullScoreCount: q.fullScoreCount, nonFullCount: q.nonFullCount,
        reconcileSummary: q.reconcileSummary, verificationState: q.verificationState, sourceRefIds: q.sourceRefIds || []
      }));
      const rowLimit = clampInt(a.limit, 1, Math.min(100, maxRows), Math.min(50, maxRows));
      return makeResult(ctx, {
        rows: fullRows.slice(0, rowLimit), totalCount: fullRows.length, egressClass: 'AGGREGATE',
        state: fullRows.length ? 'OK' : 'NO_DATA',
        summary: { questionCount: first.total, summaryRowCount: (first.summaryRows || []).length, questionScopeDescription: first.questionScopeDescription },
        warnings: [...(first.warnings || []), ...(fullRows.length === 0 ? ['所选范围内无匹配计分叶题'] : [])],
        sourceRefIds: [...new Set(fullRows.flatMap((r) => (r.sourceRefIds as string[]) || []))]
      });
    }

    case 'get_type_trend': {
      const subjectCode = strArg(a, ['subjectCode'], 'subjectCode')!;
      const studentId = strArg(a, ['studentId', 'studentRef'], 'studentId', false);
      const classId = strArg(a, ['classId', 'classRef'], 'classId', false);
      if (studentId) authorizeStudent(ctx, studentId, injected, { examIds: stringArrayArg(a, ['examIds', 'examRefs'], 'examIds'), dateRange: dateRangeArg(a) });
      if (classId) { ensureClass(ctx, classId); authorizeClasses(injected, [classId]); }
      const tagId = strArg(a, ['tagId'], 'tagId', false);
      const typeRef = strArg(a, ['typeRef'], 'typeRef', false);
      const examIds = stringArrayArg(a, ['examIds', 'examRefs'], 'examIds');
      for (const id of examIds || []) ensureExam(ctx, id);
      const dr = dateRangeArg(a);
      const egressClass: EgressClass = studentId ? 'INDIVIDUAL_DETAIL' : 'AGGREGATE';

      let resolvedTagId = tagId;
      const warnings: string[] = [];
      if (!resolvedTagId && typeRef) {
        const t = qget(ctx, "SELECT id FROM tag WHERE subject_code=? AND namespace='QUESTION_TYPE' AND (code=? OR id=?) AND active=1 ORDER BY CASE WHEN code=? THEN 0 ELSE 1 END LIMIT 1", subjectCode, typeRef, typeRef, typeRef);
        if (t) resolvedTagId = String(t.id);
        else {
          return makeResult(ctx, {
            rows: [], totalCount: 0, egressClass, state: 'NO_DATA',
            warnings: ['未找到对应已确认题型标签'], summary: { typeRef, subjectCode }
          });
        }
      }
      if (resolvedTagId) {
        const t = qget(ctx, 'SELECT id FROM tag WHERE id=?', resolvedTagId);
        if (!t) throw new AppError('NOT_FOUND', `题型标签不存在：${resolvedTagId}`);
      }
      const trend = getTypeTrend(ctx, {
        scope: {
          examIds: examIds || [], populationMode: 'EXAM_PARTICIPANTS',
          ...(dr?.start ? { startDate: dr.start } : {}), ...(dr?.end ? { endDate: dr.end } : {}),
          ...(classId ? { classIds: [classId] } : {})
        },
        subjectCode, ...(resolvedTagId ? { tagIds: [resolvedTagId] } : {}), ...(studentId ? { studentId } : {}), ...(classId ? { classId } : {})
      });
      warnings.push(...trend.warnings);
      const items = trend.items;
      const fullRows: Row[] = items.map((it) => ({
        examId: it.examId, examName: it.examName, examDate: it.examDate,
        tagId: it.tagId, tagCode: it.tagCode, tagLabel: it.tagLabel,
        observedScoreU: it.observedScoreU, observedMaxU: it.observedMaxU,
        rate: it.rate, lossU: it.lossU, validItemCount: it.validItemCount, expectedItemCount: it.expectedItemCount,
        coverage: it.coverage, comparable: it.comparable, reasons: it.reasons, sourceRefIds: it.sourceRefIds
      }));
      if (fullRows.some((r) => !r.comparable)) warnings.push('部分题型点 coverage 不足或缺失，comparable=false，不应解释为完整趋势结论');
      return makeResult(ctx, {
        rows: fullRows.slice(0, maxRows), totalCount: fullRows.length, egressClass,
        state: fullRows.length ? 'OK' : 'NO_DATA', warnings,
        sourceRefIds: trend.sourceRefIds || []
      });
    }

    case 'get_attention_signals': {
      const classId = strArg(a, ['classId', 'classRef'], 'classId')!;
      ensureClass(ctx, classId);
      authorizeClasses(injected, [classId]);
      const examId = strArg(a, ['examId', 'examRef'], 'examId', false);
      if (examId) ensureExam(ctx, examId);
      const metricKey = strArg(a, ['metricKey'], 'metricKey', false);
      const ruleId = strArg(a, ['ruleId'], 'ruleId', false);
      let scopeExamIds: string[];
      if (examId) {
        const target = ensureExam(ctx, examId);
        const prior = qall(ctx, `
          SELECT DISTINCT e.id, e.exam_date FROM exam e JOIN participant p ON p.exam_id=e.id
          WHERE p.historical_class_id=? AND (e.exam_date<? OR (e.exam_date=? AND e.id<?))
          ORDER BY e.exam_date DESC, e.id DESC LIMIT 2`, classId, target.exam_date, target.exam_date, target.id)
          .reverse().map((r) => String(r.id));
        scopeExamIds = [...new Set([...prior, examId])];
      } else {
        scopeExamIds = qall(ctx, `
          SELECT DISTINCT e.id FROM exam e JOIN participant p ON p.exam_id=e.id
          WHERE p.historical_class_id=? AND e.status<>'ARCHIVED' ORDER BY e.exam_date ASC, e.id ASC`, classId).map((r) => String(r.id));
      }
      if (!scopeExamIds.length) {
        return makeResult(ctx, { rows: [], totalCount: 0, egressClass: 'INDIVIDUAL_DETAIL', state: 'NO_DATA', warnings: ['该班在所选考试下无参与记录'] });
      }
      let rules: AttentionRule[] | undefined;
      if (metricKey === 'RANK' || metricKey === 'SCORE_RATE' || metricKey === 'POINTS') {
        rules = getAttentionRules(ctx).filter((r) => r.metricFamily === metricKey);
      }
      const res = getAttentionList(ctx, {
        scope: { examIds: scopeExamIds, classIds: [classId], populationMode: 'EXAM_PARTICIPANTS' },
        ...(ruleId ? { ruleIds: [ruleId] } : {}), ...(rules ? { rules } : {}), page: 1, pageSize: 200
      });
      const limit = clampInt(a.limit, 1, Math.min(100, maxRows), Math.min(50, maxRows));
      const selected = res.items.slice(0, limit);
      const rows: Row[] = selected.map((s) => ({
        studentId: s.studentId, ruleId: s.ruleId, explanation: s.explanation,
        metricKey: s.metricKey, measuredValues: s.measuredValues, evidenceIds: s.evidenceIds,
        sourceRefIds: s.sourceRefIds || []
      }));
      const warnings: string[] = [];
      if (res.total > 0 && rows.length < res.total) warnings.push(`关注信号共 ${res.total} 条，按 limit/maxRows 截取 ${rows.length} 条，totalCount 为完整信号数`);
      if (ruleId && !res.rulesUsed.length) warnings.push(`规则 ${ruleId} 不存在或未启用`);
      return makeResult(ctx, {
        rows, totalCount: res.totalUnpaged, egressClass: 'INDIVIDUAL_DETAIL',
        state: rows.length ? 'OK' : 'NO_DATA', warnings,
        summary: { rulesUsed: res.rulesUsed.map((r) => r.id), scopeExamIds, requestedMetricKey: metricKey || null },
        sourceRefIds: res.sourceRefIds
      });
    }

    case 'get_followup_summary': {
      const studentId = strArg(a, ['studentId', 'studentRef'], 'studentId', false);
      const classId = strArg(a, ['classId', 'classRef'], 'classId', false);
      const dr = dateRangeArg(a);
      const state = strArg(a, ['state'], 'state', false);
      if (state && !['OPEN', 'REVIEW', 'RESOLVED', 'ARCHIVED'].includes(state)) throw new AppError('INVALID_ARGUMENT', 'followup state 不合法');
      if (studentId) authorizeStudent(ctx, studentId, injected, { dateRange: dr });
      if (classId) { ensureClass(ctx, classId); authorizeClasses(injected, [classId]); }

      const where: string[] = ['1=1'];
      const params: unknown[] = [];
      if (studentId) { where.push('f.student_id=?'); params.push(studentId); }
      if (classId) { where.push('f.class_id=?'); params.push(classId); }
      if (state) { where.push('f.state=?'); params.push(state); }
      if (dr?.start) { where.push('substr(f.created_at,1,10)>=?'); params.push(dr.start); }
      if (dr?.end) { where.push('substr(f.created_at,1,10)<=?'); params.push(dr.end); }
      if (!studentId && hasClassRestriction(injected)) {
        const allowed = injected.allowedClassIds || [];
        where.push(`f.class_id IN (${inClause(allowed)})`); params.push(...allowed);
      }
      const totalCount = Number(qget(ctx, `SELECT COUNT(*) AS n FROM followup f WHERE ${where.join(' AND ')}`, ...params)?.n || 0);
      // Explicitly select only non-free-text columns: reason, owner_label, evidence_ref_json and followup_entry text are never read here.
      const selected = qall(ctx, `SELECT f.student_id, f.state, f.metric_ref, f.target_json, f.exam_id, f.updated_at FROM followup f WHERE ${where.join(' AND ')} ORDER BY f.updated_at DESC, f.id ASC LIMIT ?`, ...params, maxRows);
      const enumKeys = new Set(['reviewExamId', 'kind', 'direction', 'metricKey', 'metricCode', 'scoreBasis', 'rankScope', 'operator', 'comparisonOperator', 'unit']);
      const rows: Row[] = selected.map((r) => {
        let target: MutableRow = {};
        try { const parsed = JSON.parse(String(r.target_json || '{}')); if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) target = parsed; } catch { target = {}; }
        const targetNumbers: MutableRow = {};
        for (const [k, v] of Object.entries(target)) {
          if (!/^[A-Za-z][A-Za-z0-9_]{0,40}$/.test(k)) continue;
          if (typeof v === 'number' && Number.isFinite(v)) targetNumbers[k] = v;
          else if (typeof v === 'string' && enumKeys.has(k) && /^[A-Za-z0-9_:.-]{1,64}$/.test(v)) targetNumbers[k] = v;
        }
        return { studentId: r.student_id, state: r.state, metricRef: r.metric_ref, targetNumbers, examId: r.exam_id, updatedAt: r.updated_at };
      });
      return makeResult(ctx, {
        rows, totalCount, egressClass: 'INDIVIDUAL_DETAIL', state: rows.length ? 'OK' : 'NO_DATA',
        warnings: ['已按最小化原则省略教师 reason 自由文本、负责人、证据备注与 followup_entry 文本'],
        sourceRefIds: []
      });
    }

    case 'get_data_quality': {
      const examId = strArg(a, ['examId', 'examRef'], 'examId')!;
      const subjectCode = strArg(a, ['subjectCode'], 'subjectCode', false);
      const r = getDataQuality(ctx, { examId, ...(subjectCode ? { subjectCode } : {}) });
      return makeResult(ctx, {
        rows: [{
          examId: r.examId, subjectCode: r.subjectCode, participantCount: r.participantCount,
          effectiveScoreCount: r.effectiveScoreCount, absentCount: r.absentCount, notSelectedCount: r.notSelectedCount,
          zeroScoreCount: r.zeroScoreCount, basisUnconfirmedCount: r.basisUnconfirmedCount, conflictCount: r.conflictCount,
          unverifiedCount: r.unverifiedCount, questionMismatchCount: r.questionMismatchCount,
          questionIncompleteCount: r.questionIncompleteCount, coverageSummary: r.coverageSummary,
          importIssueSummary: r.importIssueSummary
        }],
        totalCount: 1, egressClass: 'AGGREGATE', state: 'OK', warnings: [], sourceRefIds: [],
        summary: { unitNote: r.unitNote }
      });
    }

    case 'get_evidence_details': {
      const ids = stringArrayArg(a, ['evidenceIds', 'evidenceRefs'], 'evidenceIds', 100);
      void ids;
      return makeResult(ctx, {
        rows: [], totalCount: 0, egressClass: 'LOCAL_ONLY', state: 'NO_DATA',
        warnings: ['证据卡详情由本地 AI 证据存储按 run/session 授权读取，本查询层不返回跨会话证据（由 Main 拦截处理）']
      });
    }

    case 'get_knowledge_trend': {
      const examIds = stringArrayArg(a, ['examIds', 'examRefs'], 'examIds');
      for (const id of examIds || []) ensureExam(ctx, id);
      const subjectCode = strArg(a, ['subjectCode'], 'subjectCode', false);
      const studentId = strArg(a, ['studentId', 'studentRef'], 'studentId', false);
      const classId = strArg(a, ['classId'], 'classId', false);
      if (studentId) authorizeStudent(ctx, studentId, injected, { examIds });
      if (classId) { ensureClass(ctx, classId); authorizeClasses(injected, [classId]); }
      const directTagIds = stringArrayArg(a, ['tagIds'], 'tagIds') || [];
      const knowledgeCodes = stringArrayArg(a, ['knowledgeCodes'], 'knowledgeCodes');
      const warnings: string[] = [];
      let codeTagIds: string[] = [];
      if (knowledgeCodes?.length) {
        const where = ["namespace='KNOWLEDGE'", 'active=1', `code IN (${inClause(knowledgeCodes)})`];
        const params: unknown[] = [...knowledgeCodes];
        if (subjectCode) { where.push('subject_code=?'); params.push(subjectCode); }
        const found = qall(ctx, `SELECT id, code FROM tag WHERE ${where.join(' AND ')} ORDER BY code ASC, id ASC`, ...params);
        codeTagIds = found.map((t) => String(t.id));
        const foundCodes = new Set(found.map((t) => String(t.code)));
        const missing = knowledgeCodes.filter((c) => !foundCodes.has(c));
        if (missing.length) warnings.push(`未找到知识标签 code（未自动创建）：${missing.join('、')}`);
      }
      const tagIds = [...new Set([...directTagIds, ...codeTagIds])];
      const egressClass: EgressClass = studentId ? 'INDIVIDUAL_DETAIL' : 'AGGREGATE';
      if (!tagIds.length && knowledgeCodes !== undefined) {
        return makeResult(ctx, {
          rows: [], totalCount: 0, egressClass, state: 'NO_DATA',
          warnings: ['暂无已确认知识点标签，无法给出掌握诊断', ...warnings], sourceRefIds: []
        });
      }
      const minItems = a.minItems === undefined ? 5 : clampInt(a.minItems, 1, 10000, 5);
      const minExams = a.minExams === undefined ? 2 : clampInt(a.minExams, 1, 1000, 2);
      const r = getKnowledgeTrend(ctx, {
        scope: {
          examIds: examIds || [], populationMode: 'EXAM_PARTICIPANTS',
          ...(classId ? { classIds: [classId] } : {}), ...(subjectCode ? { subjectCodes: [subjectCode] } : {})
        },
        tagIds, ...(studentId ? { studentId } : {}), ...(classId ? { classId } : {}), minItems, minExams
      });
      const fullRows: Row[] = r.items.map((it: MutableRow) => ({
        tagId: it.tagId, tagCode: it.tagCode, tagLabel: it.tagLabel, taxonomyVersion: it.taxonomyVersion,
        examCount: it.examCount, questionCount: it.questionCount, totalItemOccurrences: it.totalItemOccurrences,
        observedScoreU: it.observedScoreU, observedMaxU: it.observedMaxU, scoreRate: it.scoreRate,
        lossU: it.lossU, coverage: it.coverage, sampleInsufficient: it.sampleInsufficient,
        statusLabel: it.statusLabel, overlapWarning: r.overlapWarning, sumAcrossTagsIsMeaningful: false,
        sourceRefIds: it.sourceRefIds
      }));
      const hasData = Boolean(r.hasConfirmedTags);
      if (!hasData) warnings.push('所选标签在范围内暂无已确认题目映射，无法给出掌握诊断');
      return makeResult(ctx, {
        rows: hasData ? fullRows.slice(0, maxRows) : [], totalCount: hasData ? fullRows.length : 0,
        egressClass, state: hasData ? 'OK' : 'NO_DATA', warnings: [...warnings, ...r.warnings.filter((w: string) => !warnings.includes(w))],
        sourceRefIds: r.sourceRefIds,
        summary: {
          totalLossU: r.totalLossU, overlapWarning: r.overlapWarning, sumAcrossTagsIsMeaningful: false,
          unmappedQuestionCount: r.unmappedQuestionCount
        }
      });
    }

    case 'get_question_heatmap': {
      const subjectCode = strArg(a, ['subjectCode'], 'subjectCode')!;
      const examIds = stringArrayArg(a, ['examIds'], 'examIds') || [];
      for (const id of examIds) ensureExam(ctx, id);
      const studentId = strArg(a, ['studentId'], 'studentId', false);
      const classId = strArg(a, ['classId'], 'classId', false);
      if (studentId) authorizeStudent(ctx, studentId, injected, { examIds });
      if (classId) { ensureClass(ctx, classId); authorizeClasses(injected, [classId]); }
      const tagIds = stringArrayArg(a, ['tagIds'], 'tagIds');
      const startDate = strArg(a, ['startDate'], 'startDate', false);
      const endDate = strArg(a, ['endDate'], 'endDate', false);
      const hm = getQuestionHeatmap(ctx, {
        scope: {
          examIds, populationMode: 'EXAM_PARTICIPANTS',
          ...(classId ? { classIds: [classId] } : {}), ...(startDate ? { startDate } : {}), ...(endDate ? { endDate } : {})
        },
        subjectCode, ...(studentId ? { studentId } : {}), ...(classId ? { classId } : {}), ...(tagIds ? { tagIds } : {})
      });
      const rows = (hm.rows || []) as Row[];
      return makeResult(ctx, {
        rows: rows.slice(0, maxRows), totalCount: rows.length,
        egressClass: studentId ? 'INDIVIDUAL_DETAIL' : 'AGGREGATE',
        state: rows.length ? 'OK' : 'NO_DATA', warnings: hm.warnings || [], sourceRefIds: []
      });
    }

    default:
      throw new AppError('INVALID_ARGUMENT', '未知或不允许的工具');
  }
}


