import type Database from 'better-sqlite3';
import { AppError, newId, nowIso, type PageResult, type WriteGuard } from '../../shared/contracts/common';
import type { FollowupDto, FollowupEntryDto, ScopeType, ValueStatus } from '../../shared/contracts/domain';
import type { ComparisonResult, MetricValue } from '../../shared/contracts/analysis';
import { compareMetrics, directionText, formatMetric, pointsMetric, rankMetric, scoreRateMetric } from '../../shared/metrics/core';
import { notifyMutation, type ServiceContext } from './context';

const FOLLOWUP_STATES = ['OPEN', 'REVIEW', 'RESOLVED', 'ARCHIVED'] as const;
type FollowupState = (typeof FOLLOWUP_STATES)[number];
const ENTRY_KINDS = ['OBSERVATION', 'ACTION', 'REVIEW'] as const;
const TARGET_KEYS = new Set([
  'kind', 'baselineValue', 'targetValue', 'direction', 'baselineExamId', 'reviewExamId',
  'reviewBy', 'subjectCode', 'rankScope', 'metricCode', 'scoreBasis',
]);
const TARGET_KINDS = new Set(['RANK', 'POINTS', 'SCORE_RATE', 'ITEM_RATE', 'POINTS_DELTA']);
const SCOPE_TYPES = new Set<string>(['CLASS', 'SCHOOL', 'DISTRICT', 'CITY', 'PROVINCE', 'OTHER']);
const SCORE_BASES = new Set<string>(['RAW', 'ASSIGNED', 'SOURCE_COMPOSITE', 'CALCULATED_RAW', 'CALCULATED_ASSIGNED', 'OTHER']);
const NON_SUBJECT_REFS = new Set(['RANK', 'RANK_SHARE', 'POINTS', 'POINTS_DELTA', 'SCORE_RATE', 'ITEM_RATE', 'MEAN']);

type FollowupRow = {
  id: string;
  student_id: string;
  class_id: string | null;
  exam_id: string | null;
  metric_ref: string;
  tag_id: string | null;
  reason: string;
  evidence_ref_json: string;
  target_json: string;
  owner_label: string;
  state: FollowupState;
  created_at: string;
  updated_at: string;
  revision: number;
};

type EntryRow = {
  id: string;
  followup_id: string;
  entry_date: string;
  kind: 'OBSERVATION' | 'ACTION' | 'REVIEW';
  text: string;
  comparison_ref_json: string;
  author_label: string;
  created_at: string;
  updated_at: string;
  revision: number;
};

type MetricWithSubject = {
  id: string;
  exam_id: string;
  exam_subject_id: string | null;
  metric_code: string;
  kind: string;
  score_basis: string;
  max_u: number | null;
  display_name: string;
  subject_code: string | null;
  subject_max_raw_u: number | null;
};

export interface FollowupReviewResult {
  followupId: string;
  state: string;
  baselineExamId: string | null;
  reviewExamId: string | null;
  comparison: ComparisonResult | null;
  metricKind: string;
  comparable: boolean;
  sufficient: boolean;
  teacherDecisionRequired: true;
  message: string;
  evidenceSourceRefs: string[];
  reasons: string[];
  insufficient: boolean;
}

function isPlainObject(value: unknown): boolean {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
}

function assertIsoDate(value: unknown, field = '日期'): string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    throw new AppError('INVALID_ARGUMENT', `${field} 必须为 YYYY-MM-DD 格式`);
  }
  const y = Number(value.slice(0, 4));
  const m = Number(value.slice(5, 7));
  const d = Number(value.slice(8, 10));
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (y < 1000 || y > 9999 || dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) {
    throw new AppError('INVALID_ARGUMENT', `${field} 不是真实有效的日历日期：${value}`);
  }
  return value;
}

function hasControlChars(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c < 32 || c === 127) return true;
  }
  return false;
}

function todayLocal(): string {
  const now = new Date();
  return new Date(now.getTime() - now.getTimezoneOffset() * 60000).toISOString().slice(0, 10);
}

function commonCols(ts: string, revision: number): { created_at: string; updated_at: string; revision: number } {
  return { created_at: ts, updated_at: ts, revision };
}

function placeholders(count: number): string {
  return Array.from({ length: count }, () => '?').join(',');
}

function assertGuard(guard: WriteGuard | undefined, requireReason = false): void {
  if (!guard || typeof guard !== 'object' || !Number.isInteger(guard.expectedRevision) || guard.expectedRevision < 0) {
    throw new AppError('INVALID_ARGUMENT', '写操作必须提供有效的 expectedRevision 写保护');
  }
  if (requireReason && (typeof guard.reason !== 'string' || !guard.reason.trim())) {
    throw new AppError('INVALID_ARGUMENT', '该操作必须填写变更理由 reason');
  }
}

function safeTargetString(value: unknown, field: string, maxLen = 200): string {
  if (typeof value !== 'string') throw new AppError('INVALID_ARGUMENT', `target.${field} 必须是字符串`);
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > Math.min(maxLen, 200)) {
    throw new AppError('INVALID_ARGUMENT', `target.${field} 不能为空且长度不能超过200字符`);
  }
  const lower = trimmed.toLowerCase();
  if (trimmed.startsWith('=') || lower.startsWith('javascript:') || /[<>]/.test(trimmed) || hasControlChars(trimmed)) {
    throw new AppError('INVALID_ARGUMENT', `target.${field} 含不允许的公式或脚本字符`);
  }
  return trimmed;
}

function validateAndCleanTarget(input: Record<string, unknown> | undefined | null): Record<string, unknown> {
  if (input === undefined || input === null) return {};
  if (!isPlainObject(input)) throw new AppError('INVALID_ARGUMENT', 'target 必须是普通对象');
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(input)) {
    if (!TARGET_KEYS.has(key)) throw new AppError('INVALID_ARGUMENT', `target 包含非白名单字段：${key}`);
    const value = input[key];
    if (value === undefined) continue;
    switch (key) {
      case 'kind': {
        if (typeof value !== 'string' || !TARGET_KINDS.has(value)) {
          throw new AppError('INVALID_ARGUMENT', 'target.kind 仅允许 RANK/POINTS/SCORE_RATE/ITEM_RATE/POINTS_DELTA');
        }
        out.kind = value;
        break;
      }
      case 'baselineValue':
      case 'targetValue': {
        if (value !== null && (typeof value !== 'number' || !Number.isFinite(value))) {
          throw new AppError('INVALID_ARGUMENT', `target.${key} 必须是数值或 null`);
        }
        out[key] = value;
        break;
      }
      case 'direction': {
        out.direction = safeTargetString(value, key, 60);
        break;
      }
      case 'reviewBy': {
        out.reviewBy = assertIsoDate(value, 'target.reviewBy');
        break;
      }
      case 'rankScope': {
        if (typeof value !== 'string' || !SCOPE_TYPES.has(value)) {
          throw new AppError('INVALID_ARGUMENT', `非法 target.rankScope：${String(value)}`);
        }
        out.rankScope = value;
        break;
      }
      case 'scoreBasis': {
        if (typeof value !== 'string' || !SCORE_BASES.has(value)) {
          throw new AppError('INVALID_ARGUMENT', `非法 target.scoreBasis：${String(value)}`);
        }
        out.scoreBasis = value;
        break;
      }
      case 'subjectCode': {
        const s = safeTargetString(value, key, 64);
        if (!/^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(s)) throw new AppError('INVALID_ARGUMENT', 'target.subjectCode 格式非法');
        out.subjectCode = s;
        break;
      }
      case 'baselineExamId':
      case 'reviewExamId':
      case 'metricCode': {
        out[key] = safeTargetString(value, key, 200);
        break;
      }
      default:
        throw new AppError('INVALID_ARGUMENT', `target 字段不在白名单：${key}`);
    }
  }
  return out;
}

function parseObjectJson(text: string | null | undefined): Record<string, unknown> {
  if (!text) return {};
  try {
    const v: unknown = JSON.parse(text);
    return isPlainObject(v) ? (v as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function parseStringArrayJson(text: string | null | undefined): string[] {
  if (!text) return [];
  try {
    const v: unknown = JSON.parse(text);
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

function nonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function withGuaranteedState(mv: MetricValue, fallbackState: MetricValue['state']): MetricValue {
  const state = (mv as { state?: MetricValue['state'] }).state;
  return state ? mv : { ...mv, state: fallbackState };
}

function buildPointsValue(points: number | null, status: ValueStatus, refs: string[]): MetricValue {
  return withGuaranteedState(pointsMetric(points, status, refs), status === 'VALID' && points !== null && points >= 0 ? 'VALID' : 'MISSING');
}

function buildScoreRateValue(points: number | null, maxU: number | null, status: ValueStatus, refs: string[]): MetricValue {
  const isValid = status === 'VALID' && points !== null && points >= 0;
  const state: MetricValue['state'] = !isValid ? 'MISSING' : (!maxU || maxU <= 0 ? 'INSUFFICIENT' : 'VALID');
  return withGuaranteedState(scoreRateMetric(points, maxU, status, refs), state);
}

function resolveMetricKind(target: Record<string, unknown>, metricRef: string): string {
  const kind = typeof target.kind === 'string' ? target.kind : '';
  if (kind === 'RANK' || /^rank([:_-]|$)/i.test(metricRef) || metricRef.toUpperCase() === 'RANK') return 'RANK';
  if (kind === 'ITEM_RATE') return 'ITEM_RATE';
  if (kind && TARGET_KINDS.has(kind)) return kind;
  return 'POINTS';
}

function extractSubjectFromRef(metricRef: string): string | null {
  const m = metricRef.match(/^subject:([^:]+):/i);
  if (m) return m[1];
  if (/^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(metricRef) && !NON_SUBJECT_REFS.has(metricRef.toUpperCase())) return metricRef;
  return null;
}

function resolveMetricSelectors(db: Database.Database, examId: string | null, row: FollowupRow, target: Record<string, unknown>): { metricCode: string | null; subjectCode: string | null; scoreBasis: string | null } {
  const targetMetricCode = nonEmptyString(target.metricCode);
  const subjectFromTarget = nonEmptyString(target.subjectCode);
  const basis = typeof target.scoreBasis === 'string' && SCORE_BASES.has(target.scoreBasis) ? target.scoreBasis : null;
  const ref = row.metric_ref.trim();

  if (targetMetricCode) {
    let subjectCode: string | null = null;
    if (examId) {
      const known = db.prepare('SELECT es.subject_code FROM score_metric sm LEFT JOIN exam_subject es ON es.id=sm.exam_subject_id WHERE sm.exam_id=? AND sm.metric_code=?')
        .get(examId, targetMetricCode) as { subject_code: string | null } | undefined;
      subjectCode = known?.subject_code || null;
    }
    return { metricCode: targetMetricCode, subjectCode: subjectFromTarget || subjectCode, scoreBasis: basis };
  }
  if (!ref || NON_SUBJECT_REFS.has(ref.toUpperCase())) {
    return { metricCode: null, subjectCode: subjectFromTarget, scoreBasis: basis };
  }
  if (examId) {
    const byCode = db.prepare('SELECT sm.metric_code, es.subject_code FROM score_metric sm LEFT JOIN exam_subject es ON es.id=sm.exam_subject_id WHERE sm.exam_id=? AND (sm.metric_code=? OR sm.id=?)')
      .get(examId, ref, ref) as { metric_code: string; subject_code: string | null } | undefined;
    if (byCode) return { metricCode: byCode.metric_code, subjectCode: subjectFromTarget || byCode.subject_code || null, scoreBasis: basis };
  }
  if (ref.includes(':')) return { metricCode: ref, subjectCode: subjectFromTarget || extractSubjectFromRef(ref), scoreBasis: basis };
  return { metricCode: null, subjectCode: subjectFromTarget || extractSubjectFromRef(ref), scoreBasis: basis };
}

function findMetricForExam(db: Database.Database, examId: string, opts: { metricCode?: string | null; subjectCode?: string | null; scoreBasis?: string | null }): { row: MetricWithSubject | null; matchedExact: boolean } {
  const selectSql = `
    SELECT sm.id, sm.exam_id, sm.exam_subject_id, sm.metric_code, sm.kind, sm.score_basis, sm.max_u, sm.display_name,
           es.subject_code, es.max_raw_u AS subject_max_raw_u
    FROM score_metric sm LEFT JOIN exam_subject es ON es.id = sm.exam_subject_id
  `;
  if (opts.metricCode) {
    const exact = db.prepare(`${selectSql} WHERE sm.exam_id=? AND sm.metric_code=? LIMIT 1`).get(examId, opts.metricCode) as MetricWithSubject | undefined;
    if (exact) return { row: exact, matchedExact: true };
  }
  if (opts.subjectCode) {
    const basis = opts.scoreBasis || null;
    const candidates = db.prepare(`
      ${selectSql}
      WHERE sm.exam_id=? AND es.subject_code=?
      ORDER BY
        CASE WHEN ? IS NOT NULL AND sm.score_basis = ? THEN 0 ELSE 1 END,
        CASE WHEN sm.kind = 'SUBJECT' THEN 0 ELSE 1 END,
        CASE WHEN sm.score_basis = 'RAW' THEN 0 ELSE 1 END,
        sm.metric_code ASC
      LIMIT 1
    `).all(examId, opts.subjectCode, basis, basis) as MetricWithSubject[];
    if (candidates.length) return { row: candidates[0], matchedExact: false };
  }
  return { row: null, matchedExact: false };
}

function findParticipantId(db: Database.Database, examId: string, studentId: string): string | null {
  const row = db.prepare('SELECT id FROM participant WHERE exam_id=? AND student_id=?').get(examId, studentId) as { id: string } | undefined;
  return row?.id || null;
}

function semanticMetricKey(row: MetricWithSubject | null, subjectCodeHint: string | null): string | undefined {
  if (!row) return undefined;
  const sc = subjectCodeHint || row.subject_code;
  return sc ? `subject:${sc}` : row.metric_code;
}

interface ScoreLookup {
  metricValue: MetricValue;
  metricRow: MetricWithSubject | null;
  maxU: number | null;
  scoreBasis: string | undefined;
  refs: string[];
}

function fetchScoreValue(db: Database.Database, examId: string, studentId: string, metric: MetricWithSubject | null, metricLabel: string, mode: 'POINTS' | 'SCORE_RATE'): ScoreLookup {
  if (!metric) {
    const mv = buildPointsValue(null, 'MISSING', []);
    return {
      metricValue: { ...mv, reasons: [`${metricLabel}：该考试未定义对应指标或同科同口径指标`] },
      metricRow: null,
      maxU: null,
      scoreBasis: undefined,
      refs: [],
    };
  }
  const maxU = metric.max_u ?? (metric.score_basis === 'RAW' ? metric.subject_max_raw_u : null);
  const participantId = findParticipantId(db, examId, studentId);
  if (!participantId) {
    const base = mode === 'SCORE_RATE' ? buildScoreRateValue(null, maxU, 'MISSING', []) : buildPointsValue(null, 'MISSING', []);
    return {
      metricValue: { ...base, reasons: [`${metricLabel}：该生在该考试无参与记录`] },
      metricRow: metric,
      maxU,
      scoreBasis: metric.score_basis,
      refs: [],
    };
  }
  const sf = db.prepare(`
    SELECT points_u, value_status, quality, source_ref_id FROM score_fact
    WHERE participant_id=? AND metric_id=? AND active=1
  `).get(participantId, metric.id) as { points_u: number | null; value_status: ValueStatus; quality: string; source_ref_id: string } | undefined;

  if (!sf) {
    const base = mode === 'SCORE_RATE' ? buildScoreRateValue(null, maxU, 'MISSING', []) : buildPointsValue(null, 'MISSING', []);
    return {
      metricValue: { ...base, reasons: [`${metricLabel}：该生缺少对应指标成绩记录`] },
      metricRow: metric,
      maxU,
      scoreBasis: metric.score_basis,
      refs: [],
    };
  }

  const refs = sf.source_ref_id ? [sf.source_ref_id] : [];
  const effectiveStatus: ValueStatus = sf.quality === 'CONFLICT' ? 'MISSING' : sf.value_status;
  const points = effectiveStatus === 'VALID' ? sf.points_u : null;
  const mv = mode === 'SCORE_RATE' ? buildScoreRateValue(points, maxU, effectiveStatus, refs) : buildPointsValue(points, effectiveStatus, refs);
  const reasons = [...mv.reasons];
  if (sf.value_status === 'ABSENT') reasons.unshift('已知缺考（ABSENT），绝不按0分处理');
  else if (sf.value_status === 'NOT_SELECTED') reasons.unshift('该生未选考该科目/指标（NOT_SELECTED）');
  else if (sf.quality === 'CONFLICT') reasons.push('成绩存在未解决冲突（CONFLICT），不作为有效值');
  else if (sf.quality === 'UNVERIFIED') reasons.push('成绩质量为 UNVERIFIED（未核对），比较结果仅供教师参考');

  return {
    metricValue: { ...mv, reasons: Array.from(new Set(reasons)) },
    metricRow: metric,
    maxU,
    scoreBasis: metric.score_basis,
    refs,
  };
}

interface RankLookup {
  metricValue: MetricValue;
  refs: string[];
  populationKey: string | null;
  popSemantic?: string;
  selectionGroup: string | null;
  validCount: number | null;
  countBasis: string;
  semanticMetricCode?: string;
  scoreBasis?: string;
}

function fetchRankValue(db: Database.Database, examId: string, studentId: string, rankScope: ScopeType, opts: {
  metricCode?: string | null;
  subjectCode?: string | null;
  scoreBasis?: string | null;
  metricRow: MetricWithSubject | null;
  preferredPopulationKey?: string | null;
}): RankLookup {
  const participantId = findParticipantId(db, examId, studentId);
  if (!participantId) {
    return { metricValue: { ...rankMetric(null, 'MISSING'), reasons: ['该生在该考试无参与记录'] }, refs: [], populationKey: null, selectionGroup: null, validCount: null, countBasis: 'UNKNOWN' };
  }

  const params: unknown[] = [examId, studentId, examId, rankScope];
  let metricFilter = '';
  if (opts.metricRow) {
    metricFilter = 'AND sm.id = ?';
    params.push(opts.metricRow.id);
  } else if (opts.metricCode) {
    metricFilter = 'AND sm.metric_code = ?';
    params.push(opts.metricCode);
  } else if (opts.subjectCode) {
    metricFilter = 'AND es.subject_code = ?';
    params.push(opts.subjectCode);
  }
  const preferred = opts.preferredPopulationKey || null;
  const rows = db.prepare(`
    SELECT rf.id, rf.rank_value, rf.status, rf.origin, rf.cohort_id, rf.source_ref_id,
           sf.id AS sf_id, sf.source_ref_id AS sf_source_ref_id, sf.metric_id,
           sm.metric_code, sm.score_basis, es.subject_code,
           ec.population_key, ec.selection_group, ec.stream, ec.entity_ref
    FROM rank_fact rf
    JOIN score_fact sf ON sf.id = rf.score_fact_id
    JOIN score_metric sm ON sm.id = sf.metric_id
    LEFT JOIN exam_subject es ON es.id = sm.exam_subject_id
    JOIN participant p ON p.id = sf.participant_id
    JOIN exam_cohort ec ON ec.id = rf.cohort_id
    WHERE p.exam_id=? AND p.student_id=? AND ec.exam_id=? AND ec.scope_type=? AND rf.active=1 AND sf.active=1
    ${metricFilter}
    ORDER BY
      CASE WHEN ? IS NOT NULL AND ec.population_key = ? THEN 0 ELSE 1 END,
      CASE WHEN rf.origin = 'SOURCE' THEN 0 ELSE 1 END,
      CASE WHEN rf.status = 'VALID' THEN 0 ELSE 1 END,
      ec.population_key ASC, rf.id ASC
    LIMIT 1
  `).all(...params, preferred, preferred) as Array<{
    id: string; rank_value: number | null; status: string; origin: string; cohort_id: string; source_ref_id: string;
    sf_id: string; sf_source_ref_id: string; metric_id: string; metric_code: string; score_basis: string; subject_code: string | null;
    population_key: string; selection_group: string | null; stream: string | null; entity_ref: string | null;
  }>;

  if (!rows.length) {
    const mv = rankMetric(null, 'MISSING', null, []);
    return { metricValue: { ...mv, reasons: ['未找到指定排名范围与对应指标的有效名次记录（缺考/缺失不作名次）'] }, refs: [], populationKey: null, selectionGroup: null, validCount: null, countBasis: 'UNKNOWN' };
  }

  const r = rows[0];
  const refs = Array.from(new Set([r.source_ref_id, r.sf_source_ref_id].filter(Boolean)));
  const pop = db.prepare('SELECT valid_count, count_basis FROM metric_population WHERE metric_id=? AND cohort_id=?').get(r.metric_id, r.cohort_id) as { valid_count: number | null; count_basis: string } | undefined;
  const countBasis = pop?.count_basis || 'UNKNOWN';
  const validCount = countBasis === 'UNKNOWN' ? null : (pop?.valid_count ?? null);
  const mv = rankMetric(r.status === 'VALID' ? r.rank_value : null, r.status === 'VALID' ? 'VALID' : 'MISSING', validCount, refs);
  if (r.status !== 'VALID') mv.reasons = Array.from(new Set([...mv.reasons, `名次事实状态为 ${r.status}，不参与名次差计算`]));
  const semParts = [r.selection_group || '', r.stream || '', r.entity_ref || ''].filter(Boolean);
  return {
    metricValue: mv,
    refs,
    populationKey: r.population_key,
    popSemantic: semParts.length ? semParts.join('|') : undefined,
    selectionGroup: r.selection_group,
    validCount,
    countBasis,
    semanticMetricCode: opts.subjectCode || r.subject_code ? `subject:${opts.subjectCode || r.subject_code}` : r.metric_code,
    scoreBasis: r.score_basis,
  };
}

interface ItemRateLookup {
  metricValue: MetricValue;
  refs: string[];
  tagVersion?: string;
}

function fetchItemRateValue(db: Database.Database, examId: string, studentId: string, tagId: string): ItemRateLookup {
  const tag = db.prepare('SELECT id, namespace, taxonomy_version FROM tag WHERE id=?').get(tagId) as { id: string; namespace: string; taxonomy_version: string } | undefined;
  if (!tag) {
    return { metricValue: { metric: 'ITEM_RATE', value: null, unit: 'percent', precision: 1, state: 'MISSING', sourceRefIds: [], reasons: ['题型标签不存在'] }, refs: [] };
  }
  const leaves = db.prepare(`
    SELECT DISTINCT q.id, q.max_u
    FROM question q
    JOIN exam_subject es ON es.id = q.exam_subject_id
    JOIN question_tag qt ON qt.question_id = q.id AND qt.tag_id = ? AND qt.active = 1 AND qt.status = 'CONFIRMED'
    WHERE es.exam_id = ? AND q.active = 1 AND q.node_kind = 'LEAF' AND q.count_in_total = 1
      AND (? <> 'QUESTION_TYPE' OR qt.role = 'PRIMARY')
      AND NOT EXISTS (
        SELECT 1 FROM question child WHERE child.parent_id = q.id AND child.active = 1 AND child.node_kind = 'LEAF' AND child.count_in_total = 1
      )
    ORDER BY q.display_order ASC, q.id ASC
  `).all(tagId, examId, tag.namespace) as Array<{ id: string; max_u: number | null }>;

  const participantId = findParticipantId(db, examId, studentId);
  if (!participantId) {
    return {
      metricValue: { metric: 'ITEM_RATE', value: null, unit: 'percent', precision: 1, state: 'MISSING', sourceRefIds: [], reasons: ['该生在该考试无参与记录'] },
      refs: [],
      tagVersion: tag.taxonomy_version,
    };
  }
  if (!leaves.length) {
    return {
      metricValue: { metric: 'ITEM_RATE', value: null, unit: 'percent', precision: 1, state: 'INSUFFICIENT', sourceRefIds: [], reasons: ['该考试中没有该标签已确认（CONFIRMED）的计分叶子题，不编造题型数据'] },
      refs: [],
      tagVersion: tag.taxonomy_version,
    };
  }

  let earnedU = 0;
  let fullU = 0;
  let validLeaves = 0;
  let unverifiedLeaves = 0;
  let absentMarks = 0;
  const refs: string[] = [];
  const qsStmt = db.prepare('SELECT points_u, status, quality, source_ref_id FROM question_score WHERE participant_id=? AND question_id=? AND active=1');
  for (const q of leaves) {
    const qs = qsStmt.get(participantId, q.id) as { points_u: number | null; status: string; quality: string; source_ref_id: string } | undefined;
    if (qs && qs.status === 'ABSENT') absentMarks++;
    if (qs && qs.status === 'VALID' && qs.points_u !== null && qs.points_u >= 0 && qs.quality !== 'CONFLICT' && q.max_u !== null && q.max_u > 0) {
      earnedU += qs.points_u;
      fullU += q.max_u;
      validLeaves++;
      if (qs.quality === 'UNVERIFIED') unverifiedLeaves++;
      if (qs.source_ref_id) refs.push(qs.source_ref_id);
    }
  }

  const rate = fullU > 0 ? (earnedU / fullU) * 100 : null;
  const uniqueRefs = Array.from(new Set(refs));
  const reasons: string[] = [];
  if (absentMarks > 0) reasons.push(`有 ${absentMarks} 道目标题目标记缺考（ABSENT），不按0分计入`);
  if (validLeaves < leaves.length || fullU <= 0 || rate === null) {
    if (fullU > 0) reasons.push(`题型计分叶子题覆盖不完整（有效 ${validLeaves}/${leaves.length} 题），部分覆盖不生成确定性复查结论`);
    else reasons.push('没有可用有效满分，不能计算题型得分率');
    return {
      metricValue: {
        metric: 'ITEM_RATE', value: rate, unit: 'percent', precision: 1,
        state: validLeaves > 0 ? 'INSUFFICIENT' : 'MISSING', sourceRefIds: uniqueRefs, reasons,
        numerator: fullU > 0 ? earnedU : undefined, denominator: fullU > 0 ? fullU : undefined,
      },
      refs: uniqueRefs,
      tagVersion: tag.taxonomy_version,
    };
  }
  if (unverifiedLeaves > 0) reasons.push(`其中 ${unverifiedLeaves} 道叶子题得分质量为 UNVERIFIED，结果需教师核对`);
  return {
    metricValue: {
      metric: 'ITEM_RATE', value: rate, unit: 'percent', precision: 1, state: 'VALID',
      sourceRefIds: uniqueRefs, reasons, numerator: earnedU, denominator: fullU,
    },
    refs: uniqueRefs,
    tagVersion: tag.taxonomy_version,
  };
}

function findNextDataExam(db: Database.Database, studentId: string, baselineExamId: string | null): string | null {
  if (!baselineExamId) return null;
  const base = db.prepare('SELECT exam_date FROM exam WHERE id=?').get(baselineExamId) as { exam_date: string } | undefined;
  if (!base) return null;
  const row = db.prepare(`
    SELECT e.id FROM exam e
    WHERE e.exam_date > ? AND e.status <> 'ARCHIVED'
      AND EXISTS (SELECT 1 FROM participant p WHERE p.exam_id = e.id AND p.student_id = ?)
    ORDER BY e.exam_date ASC, e.id ASC LIMIT 1
  `).get(base.exam_date, studentId) as { id: string } | undefined;
  if (row) return row.id;
  const anyData = db.prepare(`
    SELECT e.id FROM exam e
    WHERE e.exam_date > ? AND e.status <> 'ARCHIVED'
      AND EXISTS (SELECT 1 FROM score_fact sf JOIN participant p ON p.id=sf.participant_id WHERE p.exam_id=e.id AND sf.active=1)
    ORDER BY e.exam_date ASC, e.id ASC LIMIT 1
  `).get(base.exam_date) as { id: string } | undefined;
  return anyData?.id || null;
}

function computeReview(db: Database.Database, row: FollowupRow, currentExamId: string | undefined, dataRevision: number): FollowupReviewResult {
  const target = parseObjectJson(row.target_json);
  const metricRef = row.metric_ref;
  const metricKind = resolveMetricKind(target, metricRef);
  const baselineExamId = nonEmptyString(target.baselineExamId) || row.exam_id || null;
  const reviewExamId = nonEmptyString(target.reviewExamId) || nonEmptyString(currentExamId) || findNextDataExam(db, row.student_id, baselineExamId);

  const result: FollowupReviewResult = {
    followupId: row.id,
    state: row.state,
    baselineExamId,
    reviewExamId,
    comparison: null,
    metricKind,
    comparable: false,
    sufficient: false,
    teacherDecisionRequired: true,
    message: '',
    evidenceSourceRefs: [],
    reasons: [],
    insufficient: true,
  };

  const failEarly = (reasons: string[]) => {
    const unique = Array.from(new Set(reasons));
    result.reasons = unique;
    result.message = `数据不足或口径不可比，保持待复查：${unique.join('；')}`;
    return result;
  };

  if (metricKind === 'RANK') {
    const scope = typeof target.rankScope === 'string' ? target.rankScope : null;
    if (!scope) return failEarly(['名次目标缺少排名范围 rankScope（如 CLASS/SCHOOL/DISTRICT），不能默认混取校排、班排或区排']);
    if (!SCOPE_TYPES.has(scope)) return failEarly([`非法排名范围 rankScope：${scope}`]);
  }
  if (metricKind === 'ITEM_RATE' && !row.tag_id) {
    return failEarly(['题型指标目标缺少 tagId，无法定位已确认题型标签']);
  }
  if (!baselineExamId) return failEarly(['未指定基线考试（target.baselineExamId 或关注来源 examId）']);
  if (!reviewExamId) return failEarly(['尚未指定复查考试，且基线之后未找到可用的后续数据考试']);

  const baseExam = db.prepare('SELECT id, exam_date FROM exam WHERE id=?').get(baselineExamId) as { id: string; exam_date: string } | undefined;
  const currExam = db.prepare('SELECT id, exam_date FROM exam WHERE id=?').get(reviewExamId) as { id: string; exam_date: string } | undefined;
  if (!baseExam) return failEarly(['基线考试不存在']);
  if (!currExam) return failEarly(['复查考试不存在或尚未创建导入']);
  if (baselineExamId === reviewExamId) return failEarly(['复查考试与基线考试为同一场考试，不能进行前后变化比较']);

  const selectors = resolveMetricSelectors(db, baselineExamId, row, target);
  const metricCode = selectors.metricCode;
  const subjectCodeHint = selectors.subjectCode;
  const scoreBasisHint = selectors.scoreBasis;

  let comparison: ComparisonResult;
  let extraReasons: string[] = [];
  const refs = new Set<string>();

  if (metricKind === 'RANK') {
    const rankScope = target.rankScope as ScopeType;
    const baseMetric = findMetricForExam(db, baselineExamId, { metricCode, subjectCode: subjectCodeHint, scoreBasis: scoreBasisHint }).row;
    const currMetric = findMetricForExam(db, reviewExamId, { metricCode, subjectCode: subjectCodeHint || baseMetric?.subject_code, scoreBasis: scoreBasisHint || baseMetric?.score_basis }).row;
    const b = fetchRankValue(db, baselineExamId, row.student_id, rankScope, {
      metricCode, subjectCode: subjectCodeHint, scoreBasis: scoreBasisHint, metricRow: baseMetric,
    });
    const c = fetchRankValue(db, reviewExamId, row.student_id, rankScope, {
      metricCode, subjectCode: subjectCodeHint || baseMetric?.subject_code || undefined, scoreBasis: scoreBasisHint || baseMetric?.score_basis,
      metricRow: currMetric, preferredPopulationKey: b.populationKey,
    });
    b.refs.forEach((r) => refs.add(r));
    c.refs.forEach((r) => refs.add(r));
    comparison = compareMetrics(b.metricValue, c.metricValue, {
      mode: 'RANK',
      metricCodeBase: b.semanticMetricCode,
      metricCodeCurrent: c.semanticMetricCode,
      scoreBasisBase: b.scoreBasis,
      scoreBasisCurrent: c.scoreBasis,
      scopeBase: rankScope,
      scopeCurrent: rankScope,
      populationSemanticBase: b.popSemantic,
      populationSemanticCurrent: c.popSemantic,
      selectionGroupBase: b.selectionGroup,
      selectionGroupCurrent: c.selectionGroup,
      validCountBase: b.validCount,
      validCountCurrent: c.validCount,
      countBasisBase: b.countBasis,
      countBasisCurrent: c.countBasis,
      sameGroupConfirmed: b.populationKey && c.populationKey ? b.populationKey === c.populationKey : undefined,
      dataRevision,
    });
    extraReasons = [...b.metricValue.reasons, ...c.metricValue.reasons];
  } else if (metricKind === 'ITEM_RATE') {
    const b = fetchItemRateValue(db, baselineExamId, row.student_id, row.tag_id!);
    const c = fetchItemRateValue(db, reviewExamId, row.student_id, row.tag_id!);
    b.refs.forEach((r) => refs.add(r));
    c.refs.forEach((r) => refs.add(r));
    comparison = compareMetrics(b.metricValue, c.metricValue, {
      mode: 'SCORE_RATE',
      tagVersionBase: b.tagVersion,
      tagVersionCurrent: c.tagVersion,
      dataRevision,
    });
    extraReasons = [...b.metricValue.reasons, ...c.metricValue.reasons];
  } else {
    const mode = metricKind === 'SCORE_RATE' ? 'SCORE_RATE' : 'POINTS';
    const baseLookup = findMetricForExam(db, baselineExamId, { metricCode, subjectCode: subjectCodeHint, scoreBasis: scoreBasisHint });
    const effSubject = subjectCodeHint || baseLookup.row?.subject_code || null;
    const effBasis = scoreBasisHint || baseLookup.row?.score_basis || null;
    const currLookup = findMetricForExam(db, reviewExamId, { metricCode, subjectCode: effSubject, scoreBasis: effBasis });
    const b = fetchScoreValue(db, baselineExamId, row.student_id, baseLookup.row, '基线考试', mode);
    const c = fetchScoreValue(db, reviewExamId, row.student_id, currLookup.row, '复查考试', mode);
    b.refs.forEach((r) => refs.add(r));
    c.refs.forEach((r) => refs.add(r));

    const bothExact = baseLookup.matchedExact && currLookup.matchedExact && Boolean(metricCode);
    const metricCodeBase = bothExact ? b.metricRow?.metric_code : semanticMetricKey(b.metricRow, effSubject);
    const metricCodeCurrent = bothExact ? c.metricRow?.metric_code : semanticMetricKey(c.metricRow, effSubject);

    comparison = compareMetrics(b.metricValue, c.metricValue, {
      mode,
      metricCodeBase,
      metricCodeCurrent,
      scoreBasisBase: b.scoreBasis,
      scoreBasisCurrent: c.scoreBasis,
      maxUBase: b.maxU,
      maxUCurrent: c.maxU,
      dataRevision,
    });
    extraReasons = [...b.metricValue.reasons, ...c.metricValue.reasons];
  }

  const combinedReasons = Array.from(new Set([...comparison.reasons, ...extraReasons]));
  result.comparison = { ...comparison, reasons: combinedReasons };
  result.evidenceSourceRefs = Array.from(refs);
  result.comparable = comparison.comparability !== 'NOT_COMPARABLE' && comparison.base.state === 'VALID' && comparison.current.state === 'VALID';
  result.sufficient = result.comparable && comparison.delta !== null && comparison.direction !== 'UNKNOWN';
  result.insufficient = !result.sufficient;
  result.reasons = combinedReasons;

  if (result.sufficient) {
    const bTxt = formatMetric(comparison.base);
    const cTxt = formatMetric(comparison.current);
    const unitText = comparison.unit === 'pp' ? '个百分点' : comparison.unit === 'rank' ? '名' : '分';
    const cautionNote = comparison.comparability === 'CAUTION' || combinedReasons.length
      ? ` 注意：${combinedReasons.slice(0, 2).join('；') || '存在一定可比性限制'}。`
      : '';
    result.message = `基线（${bTxt}）到复查（${cTxt}）的指标变化为 ${comparison.delta} ${unitText}（${directionText(comparison.direction, comparison.unit)}）。${cautionNote}该结果仅作复查证据，是否继续、调整或结束关注须由教师确认。`;
  } else {
    const reasonsText = combinedReasons.length ? combinedReasons.slice(0, 4).join('；') : '缺少可比的目标指标数据';
    result.message = `数据不足或口径不可比（缺考/未选考不按0分处理），不生成进步或退步结论，保持待教师复查：${reasonsText}`;
  }
  return result;
}

function hasValidTargetMetricData(db: Database.Database, row: FollowupRow, target: Record<string, unknown>, examId: string): boolean {
  try {
    const metricKind = resolveMetricKind(target, row.metric_ref);
    if (metricKind === 'ITEM_RATE' && row.tag_id) {
      const r = db.prepare(`
        SELECT 1 FROM question_score qs
        JOIN participant p ON p.id = qs.participant_id
        JOIN question q ON q.id = qs.question_id
        JOIN question_tag qt ON qt.question_id = q.id AND qt.tag_id = ? AND qt.active = 1 AND qt.status = 'CONFIRMED'
        WHERE p.exam_id = ? AND p.student_id = ? AND qs.active = 1 AND qs.status = 'VALID' AND qs.quality <> 'CONFLICT'
          AND q.active = 1 AND q.node_kind = 'LEAF' AND q.count_in_total = 1
        LIMIT 1
      `).get(row.tag_id, examId, row.student_id);
      return Boolean(r);
    }
    if (metricKind === 'RANK') {
      const scope = typeof target.rankScope === 'string' && SCOPE_TYPES.has(target.rankScope) ? target.rankScope : null;
      const r = db.prepare(`
        SELECT 1 FROM rank_fact rf
        JOIN score_fact sf ON sf.id = rf.score_fact_id
        JOIN participant p ON p.id = sf.participant_id
        JOIN exam_cohort ec ON ec.id = rf.cohort_id
        WHERE p.exam_id = ? AND p.student_id = ? AND rf.active = 1 AND sf.active = 1 AND rf.status = 'VALID' AND sf.value_status = 'VALID'
          AND (? IS NULL OR ec.scope_type = ?)
        LIMIT 1
      `).get(examId, row.student_id, scope, scope);
      return Boolean(r);
    }
    const sel = resolveMetricSelectors(db, examId, row, target);
    const metricCode = sel.metricCode;
    const subjectCode = sel.subjectCode;
    const scoreBasis = sel.scoreBasis;
    const metric = findMetricForExam(db, examId, { metricCode, subjectCode, scoreBasis }).row;
    if (!metric) return false;
    const r = db.prepare(`
      SELECT 1 FROM score_fact sf JOIN participant p ON p.id = sf.participant_id
      WHERE p.exam_id = ? AND p.student_id = ? AND sf.metric_id = ? AND sf.active = 1 AND sf.value_status = 'VALID' AND sf.quality <> 'CONFLICT'
      LIMIT 1
    `).get(examId, row.student_id, metric.id);
    return Boolean(r);
  } catch {
    return false;
  }
}

function isDueForReview(db: Database.Database, row: FollowupRow, target: Record<string, unknown>, today: string): boolean {
  if (row.state !== 'OPEN' && row.state !== 'REVIEW') return false;
  const reviewBy = nonEmptyString(target.reviewBy);
  if (reviewBy && reviewBy < today) return true;
  const reviewExamId = nonEmptyString(target.reviewExamId);
  if (reviewExamId && hasValidTargetMetricData(db, row, target, reviewExamId)) return true;
  return false;
}

function mapEntry(r: EntryRow): FollowupEntryDto {
  return {
    id: r.id,
    followupId: r.followup_id,
    entryDate: r.entry_date,
    kind: r.kind,
    text: r.text,
    comparisonRef: parseObjectJson(r.comparison_ref_json),
    authorLabel: r.author_label,
    createdAt: r.created_at,
  };
}

function buildFollowupDto(db: Database.Database, row: FollowupRow, options: {
  studentNames: Map<string, string>;
  entries?: EntryRow[];
  includePreview: boolean;
  dataRevision: number;
  dueForReview: boolean;
}): FollowupDto & { dueForReview: boolean } {
  const target = parseObjectJson(row.target_json);
  const rawEntries = options.entries || (db.prepare('SELECT * FROM followup_entry WHERE followup_id=? ORDER BY entry_date ASC, created_at ASC, id ASC').all(row.id) as EntryRow[]);
  const entries = rawEntries.slice(-50).map(mapEntry);
  let reviewPreview: unknown;
  if (options.includePreview) {
    try {
      const review = computeReview(db, row, undefined, options.dataRevision);
      reviewPreview = review.sufficient
        ? {
          state: 'READY_FOR_REVIEW',
          message: review.message,
          comparison: review.comparison,
          baselineExamId: review.baselineExamId,
          reviewExamId: review.reviewExamId,
          comparable: review.comparable,
          sufficient: true,
          teacherDecisionRequired: true,
        }
        : {
          state: 'PENDING_DATA',
          message: review.message,
          comparison: review.comparison,
          baselineExamId: review.baselineExamId,
          reviewExamId: review.reviewExamId,
          comparable: review.comparable,
          sufficient: false,
        };
    } catch {
      reviewPreview = { state: 'PENDING_DATA', message: '暂时无法计算复查对比（数据可能尚未就绪），请稍后重试' };
    }
  }
  return {
    id: row.id,
    studentId: row.student_id,
    studentName: options.studentNames.get(row.student_id) || undefined,
    classId: row.class_id,
    examId: row.exam_id,
    metricRef: row.metric_ref,
    tagId: row.tag_id,
    reason: row.reason,
    evidenceRefIds: parseStringArrayJson(row.evidence_ref_json),
    target,
    ownerLabel: row.owner_label,
    state: row.state,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    revision: row.revision,
    entries,
    reviewPreview,
    dueForReview: options.dueForReview,
  };
}

export function listFollowups(ctx: ServiceContext, input?: {
  studentId?: string;
  classId?: string;
  state?: 'OPEN' | 'REVIEW' | 'RESOLVED' | 'ARCHIVED' | 'ALL' | 'ACTIVE';
  includeArchived?: boolean;
  overdueOnly?: boolean;
  page?: number;
  pageSize?: number;
  currentExamId?: string;
}): PageResult<FollowupDto> {
  const db = ctx.dbm.db;
  const where: string[] = [];
  const params: unknown[] = [];
  const state = input?.state;

  if (input?.overdueOnly) {
    where.push(`f.state IN ('OPEN','REVIEW')`);
    if (state && state !== 'ALL' && state !== 'ACTIVE') {
      where.push('f.state = ?');
      params.push(state);
    }
  } else if (state === 'ACTIVE') {
    where.push(`f.state IN ('OPEN','REVIEW')`);
  } else if (state && state !== 'ALL') {
    if (!(FOLLOWUP_STATES as readonly string[]).includes(state)) throw new AppError('INVALID_ARGUMENT', `非法跟进状态：${String(state)}`);
    where.push('f.state = ?');
    params.push(state);
  } else if (state === 'ALL') {
    if (input?.includeArchived === false) where.push(`f.state <> 'ARCHIVED'`);
  } else if (!input?.includeArchived) {
    where.push(`f.state <> 'ARCHIVED'`);
  }

  if (input?.studentId) {
    where.push('f.student_id = ?');
    params.push(input.studentId);
  }
  if (input?.classId) {
    where.push('f.class_id = ?');
    params.push(input.classId);
  }

  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const rows = db.prepare(`
    SELECT f.* FROM followup f ${whereSql}
    ORDER BY CASE WHEN f.state IN ('OPEN','REVIEW') THEN 0 ELSE 1 END, f.updated_at DESC, f.id ASC
  `).all(...params) as FollowupRow[];

  const dataRevision = ctx.dbm.getDataRevision();
  const today = todayLocal();
  const studentNames = new Map<string, string>();
  const entriesByFollowup = new Map<string, EntryRow[]>();
  const ids = rows.map((r) => r.id);

  for (let i = 0; i < ids.length; i += 400) {
    const chunk = ids.slice(i, i + 400);
    const ph = placeholders(chunk.length);
    const sr = db.prepare(`SELECT id, display_name FROM student WHERE id IN (SELECT DISTINCT student_id FROM followup WHERE id IN (${ph}))`).all(...chunk) as Array<{ id: string; display_name: string }>;
    for (const s of sr) studentNames.set(s.id, s.display_name);
    const er = db.prepare(`SELECT * FROM followup_entry WHERE followup_id IN (${ph}) ORDER BY entry_date ASC, created_at ASC, id ASC`).all(...chunk) as EntryRow[];
    for (const e of er) {
      const list = entriesByFollowup.get(e.followup_id) || [];
      list.push(e);
      entriesByFollowup.set(e.followup_id, list);
    }
  }

  const dueById = new Map<string, boolean>();
  const filtered = rows.filter((row) => {
    const target = parseObjectJson(row.target_json);
    const due = isDueForReview(db, row, target, today);
    dueById.set(row.id, due);
    return input?.overdueOnly ? due : true;
  });

  const page = Number.isInteger(input?.page) && (input?.page ?? 0) >= 1 ? Math.floor(input!.page!) : 1;
  const rawSize = input?.pageSize ?? 50;
  const pageSize = Number.isInteger(rawSize) && rawSize >= 1 ? Math.min(200, Math.floor(rawSize)) : 50;
  const total = filtered.length;
  const pageRows = filtered.slice((page - 1) * pageSize, (page - 1) * pageSize + pageSize);

  const items = pageRows.map((row) => {
    const dto = buildFollowupDto(db, row, {
      studentNames,
      entries: entriesByFollowup.get(row.id) || [],
      includePreview: true,
      dataRevision,
      dueForReview: dueById.get(row.id) || false,
    });
    if (input?.currentExamId) {
      try {
        const review = computeReview(db, row, input.currentExamId, dataRevision);
        dto.reviewPreview = review.sufficient
          ? { state: 'READY_FOR_REVIEW', message: review.message, comparison: review.comparison, baselineExamId: review.baselineExamId, reviewExamId: review.reviewExamId }
          : { state: 'PENDING_DATA', message: review.message, comparison: review.comparison, baselineExamId: review.baselineExamId, reviewExamId: review.reviewExamId };
      } catch {
        dto.reviewPreview = { state: 'PENDING_DATA', message: '暂时无法计算复查对比' };
      }
    }
    return dto;
  });

  return { items, total, page, pageSize, dataRevision };
}

export function createFollowup(ctx: ServiceContext, input: {
  data: {
    studentId: string;
    classId?: string | null;
    examId?: string | null;
    metricRef: string;
    tagId?: string | null;
    reason: string;
    evidenceRefIds?: string[];
    target?: Record<string, unknown>;
    ownerLabel?: string;
    source?: 'MANUAL' | 'ATTENTION_SIGNAL' | 'AI_DRAFT_CONFIRMED';
  };
  guard: WriteGuard;
}): { item: FollowupDto; dataRevision: number } {
  assertGuard(input?.guard);
  const data = input?.data;
  if (!data || typeof data !== 'object') throw new AppError('INVALID_ARGUMENT', '缺少关注 data 对象');
  const studentId = typeof data.studentId === 'string' ? data.studentId.trim() : '';
  if (!studentId) throw new AppError('INVALID_ARGUMENT', 'studentId 不能为空');
  const reason = typeof data.reason === 'string' ? data.reason.trim() : '';
  if (!reason) throw new AppError('INVALID_ARGUMENT', '关注原因 reason 不能为空');
  if (reason.length > 1000) throw new AppError('INVALID_ARGUMENT', '关注原因 reason 不能超过 1000 字');
  const metricRef = typeof data.metricRef === 'string' ? data.metricRef.trim() : '';
  if (!metricRef || metricRef.length > 200) throw new AppError('INVALID_ARGUMENT', 'metricRef 不能为空且长度不超过200');
  const classId = data.classId === undefined || data.classId === null ? null : (typeof data.classId === 'string' && data.classId.trim() ? data.classId.trim() : null);
  const examId = data.examId === undefined || data.examId === null ? null : (typeof data.examId === 'string' && data.examId.trim() ? data.examId.trim() : null);
  const tagId = data.tagId === undefined || data.tagId === null ? null : (typeof data.tagId === 'string' && data.tagId.trim() ? data.tagId.trim() : null);
  let ownerLabel = '班主任';
  if (data.ownerLabel !== undefined && data.ownerLabel !== null) {
    if (typeof data.ownerLabel !== 'string' || !data.ownerLabel.trim()) throw new AppError('INVALID_ARGUMENT', 'ownerLabel 必须是非空字符串');
    ownerLabel = data.ownerLabel.trim().slice(0, 100);
  }
  const source = data.source || 'MANUAL';
  if (!['MANUAL', 'ATTENTION_SIGNAL', 'AI_DRAFT_CONFIRMED'].includes(source)) throw new AppError('INVALID_ARGUMENT', `非法关注来源 source：${String(source)}`);
  const target = validateAndCleanTarget(data.target);

  let evidenceIds: string[] = [];
  if (data.evidenceRefIds !== undefined) {
    if (!Array.isArray(data.evidenceRefIds) || data.evidenceRefIds.length > 500) throw new AppError('INVALID_ARGUMENT', 'evidenceRefIds 必须是不超过500项的数组');
    for (const e of data.evidenceRefIds) {
      if (typeof e !== 'string' || !e.trim() || e.length > 80) throw new AppError('INVALID_ARGUMENT', 'evidenceRefIds 元素必须是有效ID字符串');
    }
    evidenceIds = Array.from(new Set(data.evidenceRefIds.map((s) => s.trim())));
  }

  const id = newId();
  const res = ctx.dbm.transact(input.guard.expectedRevision, 'MANUAL', input.guard.reason || '新建教师关注与阶段目标', (tx) => {
    const stu = tx.db.prepare('SELECT id, status FROM student WHERE id=?').get(studentId) as { id: string; status: string } | undefined;
    if (!stu) throw new AppError('NOT_FOUND', '学生不存在');
    if (stu.status === 'MERGED') throw new AppError('CONFLICT', '该学生档案已合并（MERGED），不能在已合并档案上新建关注');
    if (classId && !tx.db.prepare('SELECT id FROM "class" WHERE id=?').get(classId)) throw new AppError('INVALID_ARGUMENT', `班级不存在：${classId}`);
    if (examId && !tx.db.prepare('SELECT id FROM exam WHERE id=?').get(examId)) throw new AppError('INVALID_ARGUMENT', `考试不存在：${examId}`);
    if (tagId && !tx.db.prepare('SELECT id FROM tag WHERE id=?').get(tagId)) throw new AppError('INVALID_ARGUMENT', `标签不存在：${tagId}`);

    const ts = nowIso();
    const row: FollowupRow = {
      id, student_id: studentId, class_id: classId, exam_id: examId, metric_ref: metricRef, tag_id: tagId,
      reason, evidence_ref_json: JSON.stringify(evidenceIds), target_json: JSON.stringify(target),
      owner_label: ownerLabel, state: 'OPEN', ...commonCols(ts, tx.nextRevision),
    };
    tx.insertRow('followup', row as unknown as Record<string, unknown>);
    tx.record({ entityType: 'followup', entityId: id, operation: 'INSERT', before: null, after: row });

    const entryId = newId();
    const entryRow: EntryRow = {
      id: entryId, followup_id: id, entry_date: todayLocal(), kind: 'OBSERVATION', text: reason,
      comparison_ref_json: JSON.stringify({ source, evidenceRefIds: evidenceIds }),
      author_label: ownerLabel, ...commonCols(ts, tx.nextRevision),
    };
    tx.insertRow('followup_entry', entryRow as unknown as Record<string, unknown>);
    tx.record({ entityType: 'followup_entry', entityId: entryId, operation: 'INSERT', before: null, after: entryRow });
    return id;
  });

  if (res.changed) notifyMutation(ctx, res.dataRevision, 'followup.create');
  const studentRow = ctx.dbm.db.prepare('SELECT display_name FROM student WHERE id=?').get(studentId) as { display_name: string } | undefined;
  const names = new Map<string, string>(studentRow ? [[studentId, studentRow.display_name]] : []);
  const created = ctx.dbm.db.prepare('SELECT * FROM followup WHERE id=?').get(id) as FollowupRow;
  const due = isDueForReview(ctx.dbm.db, created, target, todayLocal());
  const item = buildFollowupDto(ctx.dbm.db, created, { studentNames: names, includePreview: true, dataRevision: res.dataRevision, dueForReview: due });
  return { item, dataRevision: res.dataRevision };
}

export function addFollowupEntry(ctx: ServiceContext, input: {
  followupId: string;
  kind: 'OBSERVATION' | 'ACTION' | 'REVIEW';
  text: string;
  comparisonRef?: Record<string, unknown>;
  entryDate?: string;
  authorLabel?: string;
  guard: WriteGuard;
}): { item: FollowupEntryDto; dataRevision: number } {
  assertGuard(input?.guard);
  const followupId = typeof input?.followupId === 'string' ? input.followupId.trim() : '';
  if (!followupId) throw new AppError('INVALID_ARGUMENT', 'followupId 不能为空');
  if (!ENTRY_KINDS.includes(input.kind)) throw new AppError('INVALID_ARGUMENT', `非法跟进记录类型 kind：${String(input.kind)}`);
  const text = typeof input.text === 'string' ? input.text.trim() : '';
  if (!text || text.length > 10000) throw new AppError('INVALID_ARGUMENT', '跟进内容 text 不能为空且不能超过10000字');
  const entryDate = input.entryDate ? assertIsoDate(input.entryDate, 'entryDate') : todayLocal();
  const authorLabel = input.authorLabel && input.authorLabel.trim() ? input.authorLabel.trim().slice(0, 100) : '教师';
  let comparisonRefJson = '{}';
  if (input.comparisonRef !== undefined) {
    if (!isPlainObject(input.comparisonRef)) throw new AppError('INVALID_ARGUMENT', 'comparisonRef 必须是普通对象');
    const textJson = JSON.stringify(input.comparisonRef);
    if (textJson.length > 64 * 1024) throw new AppError('LIMIT_EXCEEDED', 'comparisonRef 过大');
    comparisonRefJson = textJson;
  }

  const id = newId();
  const res = ctx.dbm.transact(input.guard.expectedRevision, 'MANUAL', input.guard.reason || '追加跟进记录', (tx) => {
    const before = tx.db.prepare('SELECT * FROM followup WHERE id=?').get(followupId) as FollowupRow | undefined;
    if (!before) throw new AppError('NOT_FOUND', '关注记录不存在');
    const ts = nowIso();
    const row: EntryRow = {
      id, followup_id: followupId, entry_date: entryDate, kind: input.kind, text,
      comparison_ref_json: comparisonRefJson, author_label: authorLabel, ...commonCols(ts, tx.nextRevision),
    };
    tx.insertRow('followup_entry', row as unknown as Record<string, unknown>);
    tx.record({ entityType: 'followup_entry', entityId: id, operation: 'INSERT', before: null, after: row });

    // Touch timestamp/revision only; followup.state is intentionally NOT changed by adding entries.
    const patch = { updated_at: ts, revision: tx.nextRevision };
    tx.updateRow('followup', followupId, patch);
    tx.record({ entityType: 'followup', entityId: followupId, operation: 'UPDATE', before, after: { ...before, ...patch } });
    return { row };
  });

  if (res.changed) notifyMutation(ctx, res.dataRevision, 'followup.entry');
  return { item: mapEntry(res.result.row), dataRevision: res.dataRevision };
}

const ALLOWED_TRANSITIONS: Record<FollowupState, FollowupState[]> = {
  OPEN: ['OPEN', 'REVIEW', 'RESOLVED', 'ARCHIVED'],
  REVIEW: ['OPEN', 'REVIEW', 'RESOLVED', 'ARCHIVED'],
  RESOLVED: ['REVIEW', 'OPEN', 'ARCHIVED'],
  ARCHIVED: ['OPEN'],
};

export function updateFollowupState(ctx: ServiceContext, input: {
  followupId: string;
  state: 'OPEN' | 'REVIEW' | 'RESOLVED' | 'ARCHIVED';
  note?: string;
  guard: WriteGuard & { reason: string };
}): { item: FollowupDto; dataRevision: number } {
  assertGuard(input?.guard, true);
  const followupId = typeof input?.followupId === 'string' ? input.followupId.trim() : '';
  if (!followupId) throw new AppError('INVALID_ARGUMENT', 'followupId 不能为空');
  const nextState = input.state;
  if (!(FOLLOWUP_STATES as readonly string[]).includes(nextState)) throw new AppError('INVALID_ARGUMENT', `非法目标状态 state：${String(nextState)}`);
  let note: string | null = null;
  if (input.note !== undefined && input.note !== null) {
    if (typeof input.note !== 'string') throw new AppError('INVALID_ARGUMENT', 'note 必须是字符串');
    note = input.note.trim() || null;
  }
  if (note && note.length > 5000) throw new AppError('INVALID_ARGUMENT', 'note 不能超过5000字');

  const res = ctx.dbm.transact(input.guard.expectedRevision, 'MANUAL', input.guard.reason, (tx) => {
    const before = tx.db.prepare('SELECT * FROM followup WHERE id=?').get(followupId) as FollowupRow | undefined;
    if (!before) throw new AppError('NOT_FOUND', '关注记录不存在');
    if (!ALLOWED_TRANSITIONS[before.state].includes(nextState)) {
      throw new AppError('INVALID_ARGUMENT', `不允许从 ${before.state} 直接迁移到 ${nextState}`);
    }
    const ts = nowIso();
    if (before.state !== nextState || note) {
      const patch = { state: nextState, updated_at: ts, revision: tx.nextRevision };
      tx.updateRow('followup', followupId, patch);
      tx.record({
        entityType: 'followup', entityId: followupId,
        operation: nextState === 'ARCHIVED' && before.state !== 'ARCHIVED' ? 'ARCHIVE' : 'UPDATE',
        before, after: { ...before, ...patch },
      });
    }
    if (note) {
      const entryId = newId();
      const entryRow: EntryRow = {
        id: entryId, followup_id: followupId, entry_date: todayLocal(), kind: 'REVIEW', text: note,
        comparison_ref_json: JSON.stringify({ reason: input.guard.reason, fromState: before.state, toState: nextState }),
        author_label: '教师', ...commonCols(ts, tx.nextRevision),
      };
      tx.insertRow('followup_entry', entryRow as unknown as Record<string, unknown>);
      tx.record({ entityType: 'followup_entry', entityId: entryId, operation: 'INSERT', before: null, after: entryRow });
    }
    return true;
  });

  if (res.changed) notifyMutation(ctx, res.dataRevision, 'followup.state');
  const row = ctx.dbm.db.prepare('SELECT * FROM followup WHERE id=?').get(followupId) as FollowupRow;
  const studentRow = ctx.dbm.db.prepare('SELECT display_name FROM student WHERE id=?').get(row.student_id) as { display_name: string } | undefined;
  const names = new Map<string, string>(studentRow ? [[row.student_id, studentRow.display_name]] : []);
  const target = parseObjectJson(row.target_json);
  const due = isDueForReview(ctx.dbm.db, row, target, todayLocal());
  return {
    item: buildFollowupDto(ctx.dbm.db, row, { studentNames: names, includePreview: true, dataRevision: res.dataRevision, dueForReview: due }),
    dataRevision: res.dataRevision,
  };
}

export function reviewFollowup(ctx: ServiceContext, input: { followupId: string; currentExamId?: string }): FollowupReviewResult {
  const followupId = typeof input?.followupId === 'string' ? input.followupId.trim() : '';
  if (!followupId) throw new AppError('INVALID_ARGUMENT', 'followupId 不能为空');
  const row = ctx.dbm.db.prepare('SELECT * FROM followup WHERE id=?').get(followupId) as FollowupRow | undefined;
  if (!row) throw new AppError('NOT_FOUND', '关注记录不存在');
  return computeReview(ctx.dbm.db, row, input.currentExamId, ctx.dbm.getDataRevision());
}
