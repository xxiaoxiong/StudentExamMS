import crypto from 'node:crypto';
import { AppError, METRIC_VERSION, POINTS_UNIT, nowIso, type PageResult, type WriteGuard } from '../../shared/contracts/common';
import type {
  AnalysisScope, AttentionRule, AttentionSignal, ClassStatsDTO, CompareMatrixDTO, CompareMatrixRow,
  ComparisonResult, DashboardDTO, MetricValue, StudentProfileDTO, TrendPoint
} from '../../shared/contracts/analysis';
import type { ScopeType, SourceRefDto, ValueStatus } from '../../shared/contracts/domain';
import {
  compareMetrics, pointsMetric, rankMetric, rankShareMetric, scoreRateMetric, stddevPopulation
} from '../../shared/metrics/core';
import { histogramBuckets, quantiles } from '../../shared/metrics/advanced';
import type { ServiceContext } from './context';
import { notifyMutation } from './context';

type Row = Record<string, any>;
const SCOPE_TYPES: ScopeType[] = ['CLASS', 'SCHOOL', 'DISTRICT', 'CITY', 'PROVINCE', 'OTHER'];
const VALUE_STATUSES: ValueStatus[] = ['VALID', 'ABSENT', 'NOT_SELECTED', 'NOT_SCANNED', 'MISSING', 'PENDING'];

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
function parseJson<T>(text: string | null | undefined, fallback: T): T {
  if (!text) return fallback;
  try { return JSON.parse(text) as T; } catch { return fallback; }
}
function getSetting(ctx: ServiceContext, key: string): unknown {
  const r = qget(ctx, 'SELECT value_json FROM app_setting WHERE key=?', key);
  return r ? parseJson(r.value_json, null) : null;
}
function safeValueStatus(v: unknown, fallback: ValueStatus = 'MISSING'): ValueStatus {
  return VALUE_STATUSES.includes(v as ValueStatus) ? v as ValueStatus : fallback;
}
function safeScopeType(v: unknown): ScopeType | undefined {
  return SCOPE_TYPES.includes(v as ScopeType) ? v as ScopeType : undefined;
}

function resolveStudentRow(ctx: ServiceContext, studentId: string): { student: Row; requestedStudentId: string; mergedNotice?: string } {
  let row = qget(ctx, 'SELECT * FROM student WHERE id=?', studentId);
  if (!row) throw new AppError('NOT_FOUND', '学生不存在');
  const requestedStudentId = row.id;
  const visited = new Set<string>([row.id]);
  const chain: string[] = [];
  while (row.status === 'MERGED' && row.merged_into_id && !visited.has(row.merged_into_id) && chain.length < 20) {
    visited.add(row.merged_into_id);
    chain.push(row.id);
    const next = qget(ctx, 'SELECT * FROM student WHERE id=?', row.merged_into_id);
    if (!next) break;
    row = next;
  }
  return {
    student: row,
    requestedStudentId,
    ...(chain.length ? { mergedNotice: `原学生档案已合并，已重定向至保留档案 ${row.id}` } : {})
  };
}

function examWhere(scope: Partial<AnalysisScope>, alias = 'e'): { sql: string; params: unknown[] } {
  const where: string[] = [];
  const params: unknown[] = [];
  if (scope.examIds && scope.examIds.length) {
    where.push(`${alias}.id IN (${inClause(scope.examIds)})`);
    params.push(...scope.examIds);
  }
  if (!scope.includeArchived) where.push(`${alias}.status <> 'ARCHIVED'`);
  if (scope.startDate) { where.push(`${alias}.exam_date >= ?`); params.push(scope.startDate); }
  if (scope.endDate) { where.push(`${alias}.exam_date <= ?`); params.push(scope.endDate); }
  return { sql: where.length ? where.join(' AND ') : '1=1', params };
}

function getExamOrThrow(ctx: ServiceContext, examId: string): Row {
  const exam = qget(ctx, 'SELECT * FROM exam WHERE id=?', examId);
  if (!exam) throw new AppError('NOT_FOUND', `考试不存在：${examId}`);
  return exam;
}

function listScopeExams(ctx: ServiceContext, scope: Partial<AnalysisScope>): Row[] {
  const w = examWhere(scope);
  return qall(ctx, `SELECT e.* FROM exam e WHERE ${w.sql} ORDER BY e.exam_date ASC, e.id ASC`, ...w.params);
}

function metricMaxU(m: Row | null | undefined): number | null {
  if (!m) return null;
  const v = m.max_u ?? m.subject_max_raw_u ?? null;
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : null;
}

function loadExamMetrics(ctx: ServiceContext, examId: string): Row[] {
  return qall(ctx, `
    SELECT sm.*, es.subject_code, es.max_raw_u AS subject_max_raw_u,
      (SELECT COUNT(*) FROM score_fact sf WHERE sf.metric_id=sm.id AND sf.active=1 AND sf.value_status='VALID' AND sf.quality<>'CONFLICT') AS valid_score_count
    FROM score_metric sm LEFT JOIN exam_subject es ON es.id=sm.exam_subject_id AND es.exam_id=sm.exam_id
    WHERE sm.exam_id=?
    ORDER BY sm.id ASC`, examId);
}

function pickDefaultMetric(metrics: Row[]): Row | undefined {
  if (!metrics.length) return undefined;
  return metrics.slice().sort((a, b) => {
    const codeRank = (m: Row): number => m.metric_code === 'total:source:new_gaokao' ? 0
      : m.metric_code === 'total:source:general' ? 1
        : String(m.metric_code).startsWith('total:') || m.kind === 'TOTAL' ? 2 : 3;
    return codeRank(a) - codeRank(b) || Number(b.valid_score_count || 0) - Number(a.valid_score_count || 0) || String(a.id).localeCompare(String(b.id));
  })[0];
}

function defaultMetricForExam(ctx: ServiceContext, examId: string, rankScope?: ScopeType, preferRank = false): Row | undefined {
  const metrics = loadExamMetrics(ctx, examId);
  if (preferRank && rankScope) {
    const withRanks = qall(ctx, `
      SELECT sm.id, COUNT(rf.id) AS rank_count FROM score_metric sm
      LEFT JOIN score_fact sf ON sf.metric_id=sm.id AND sf.active=1 AND sf.value_status='VALID' AND sf.quality<>'CONFLICT'
      LEFT JOIN rank_fact rf ON rf.score_fact_id=sf.id AND rf.active=1 AND rf.status='VALID'
      LEFT JOIN exam_cohort c ON c.id=rf.cohort_id AND c.scope_type=?
      WHERE sm.exam_id=? GROUP BY sm.id`, rankScope, examId);
    const counts = new Map(withRanks.map((r) => [r.id, Number(r.rank_count || 0)]));
    const positive = metrics.filter((m) => (counts.get(m.id) || 0) > 0);
    if (positive.length) return positive.sort((a, b) => (counts.get(b.id)! - counts.get(a.id)!) || String(a.id).localeCompare(String(b.id)))[0];
  }
  return pickDefaultMetric(metrics);
}

function findMetricInList(metrics: Row[], code: string): Row | undefined {
  return metrics.find((m) => m.metric_code === code || m.id === code);
}

function populationSemantic(c: Row | undefined, exam?: Row): string {
  if (!c) return '';
  const examId = String(c.exam_id || exam?.id || '');
  let label = String(c.scope_label || '');
  if (examId) label = label.split(examId).join(' ');
  if (exam?.name) label = label.split(String(exam.name)).join(' ');
  label = label.replace(/\d{4}[-/.年]\d{1,2}([-/.月]\d{1,2}日?)?/g, '').replace(/\s+/g, ' ').trim();
  const key = String(c.population_key || '');
  const cleanKey = (examId ? key.split(examId).join('') : key).replace(/^[:\-_/]+|[:\-_/]+$/g, '');
  return [c.scope_type || '', c.entity_ref || '', c.stream || '', c.selection_group || '', label || cleanKey].join('|');
}

function populationInfo(ctx: ServiceContext, metricId: string, cohortId: string): { validCount: number | null; countBasis: string } {
  const mp = qget(ctx, 'SELECT * FROM metric_population WHERE metric_id=? AND cohort_id=?', metricId, cohortId);
  if (!mp || mp.count_basis === 'UNKNOWN' || mp.valid_count === null || mp.valid_count === undefined) {
    return { validCount: null, countBasis: mp?.count_basis || 'UNKNOWN' };
  }
  return { validCount: Number(mp.valid_count), countBasis: String(mp.count_basis) };
}

function isEffectiveFact(sf: Row | undefined): boolean {
  return Boolean(sf && sf.active === 1 && sf.value_status === 'VALID' && sf.quality !== 'CONFLICT' && sf.points_u !== null && sf.points_u !== undefined);
}


export function getStudentProfile(ctx: ServiceContext, input: { studentId: string; scope?: Partial<AnalysisScope> }): StudentProfileDTO & Row {
  if (!input?.studentId) throw new AppError('INVALID_ARGUMENT', 'studentId 不能为空');
  return cached(ctx, 'analysis.getStudentProfile', input, () => {
    const scope = input.scope || {};
    const resolved = resolveStudentRow(ctx, input.studentId);
    const student = resolved.student;
    const sid = student.id as string;
    const dataRevision = ctx.dbm.getDataRevision();

    const memberships = qall(ctx, `
      SELECT cm.class_id, c.name AS class_name, cm.from_date, cm.to_date, cm.selection_group, cm.status
      FROM class_membership cm LEFT JOIN class c ON c.id=cm.class_id
      WHERE cm.student_id=? ORDER BY cm.from_date ASC, cm.id ASC`, sid)
      .map((m) => ({ classId: m.class_id, className: m.class_name || '', fromDate: m.from_date, toDate: m.to_date ?? null, selectionGroup: m.selection_group ?? null, status: m.status }));

    const where: string[] = ['p.student_id=?'];
    const params: unknown[] = [sid];
    const ew = examWhere(scope, 'e');
    where.push(ew.sql); params.push(...ew.params);
    if (scope.examIds?.length) {
      where.push(`e.id IN (${inClause(scope.examIds)})`); params.push(...scope.examIds);
    }
    if (scope.classIds?.length) {
      where.push(`p.historical_class_id IN (${inClause(scope.classIds)})`); params.push(...scope.classIds);
    }
    const participants = qall(ctx, `
      SELECT p.*, e.name AS exam_name, e.exam_date, e.status AS exam_status, c.name AS historical_class_name
      FROM participant p JOIN exam e ON e.id=p.exam_id LEFT JOIN class c ON c.id=p.historical_class_id
      WHERE ${where.join(' AND ')}
      ORDER BY e.exam_date ASC, e.id ASC`, ...params);

    const metricFilterSql: string[] = [];
    const metricFilterParams: unknown[] = [];
    if (scope.metricCodes?.length) {
      metricFilterSql.push(`sm.metric_code IN (${inClause(scope.metricCodes)})`);
      metricFilterParams.push(...scope.metricCodes);
    }
    if (scope.scoreBasis) { metricFilterSql.push('sm.score_basis=?'); metricFilterParams.push(scope.scoreBasis); }
    if (scope.subjectCodes?.length) {
      metricFilterSql.push(`es.subject_code IN (${inClause(scope.subjectCodes)})`);
      metricFilterParams.push(...scope.subjectCodes);
    }
    const extraMetricWhere = metricFilterSql.length ? `AND ${metricFilterSql.join(' AND ')}` : '';

    const allSourceIds = new Set<string>();
    const records: StudentProfileDTO['records'] = [];
    for (const p of participants) {
      const metrics = qall(ctx, `
        SELECT sm.*, es.subject_code, es.max_raw_u AS subject_max_raw_u
        FROM score_metric sm LEFT JOIN exam_subject es ON es.id=sm.exam_subject_id AND es.exam_id=sm.exam_id
        WHERE sm.exam_id=? ${extraMetricWhere}
        ORDER BY CASE WHEN sm.kind='TOTAL' THEN 0 ELSE 1 END, es.subject_code ASC, sm.id ASC`, p.exam_id, ...metricFilterParams);
      const scores: StudentProfileDTO['records'][number]['scores'] = [];
      for (const m of metrics) {
        const facts = qall(ctx, 'SELECT * FROM score_fact WHERE participant_id=? AND metric_id=? AND active=1 ORDER BY id', p.id, m.id);
        for (const sf of facts) {
          if (sf.source_ref_id) allSourceIds.add(sf.source_ref_id);
          const maxU = metricMaxU(m);
          const effective = isEffectiveFact(sf);
          const scoreRate = effective && maxU ? (Number(sf.points_u) / maxU) * 100 : null;
          const rankRows = qall(ctx, `
            SELECT rf.*, c.scope_type, c.scope_label, c.population_key
            FROM rank_fact rf JOIN exam_cohort c ON c.id=rf.cohort_id
            WHERE rf.score_fact_id=? AND rf.active=1
            ORDER BY CASE WHEN rf.origin='SOURCE' THEN 0 ELSE 1 END, c.scope_type ASC, c.population_key ASC, rf.id ASC`, sf.id);
          const ranks: StudentProfileDTO['records'][number]['scores'][number]['ranks'] = [];
          for (const rf of rankRows) {
            if (rf.source_ref_id) allSourceIds.add(rf.source_ref_id);
            const pop = populationInfo(ctx, m.id, rf.cohort_id);
            ranks.push({
              cohortId: rf.cohort_id, scopeType: safeScopeType(rf.scope_type) || 'OTHER', scopeLabel: rf.scope_label,
              populationKey: rf.population_key, rankValue: rf.status === 'VALID' ? rf.rank_value : null,
              status: rf.status, validCount: pop.validCount, countBasis: pop.countBasis,
              sourceRefId: rf.source_ref_id ?? null, origin: rf.origin
            } as StudentProfileDTO['records'][number]['scores'][number]['ranks'][number]);
          }
          scores.push({
            metricId: m.id, metricCode: m.metric_code, displayName: m.display_name, kind: m.kind,
            subjectCode: m.subject_code ?? null, scoreBasis: m.score_basis, maxU,
            pointsU: sf.points_u ?? null, valueStatus: safeValueStatus(sf.value_status), quality: sf.quality,
            scoreRate, sourceRefId: sf.source_ref_id ?? null, ranks,
            origin: sf.origin, active: sf.active, unverified: sf.quality === 'UNVERIFIED'
          } as StudentProfileDTO['records'][number]['scores'][number]);
        }
      }
      records.push({
        examId: p.exam_id, examName: p.exam_name, examDate: p.exam_date,
        historicalClassId: p.historical_class_id ?? null, classLabel: p.class_label_snapshot ?? p.historical_class_name ?? null,
        selectionGroup: p.selection_group_snapshot ?? null, participationState: p.participation_state,
        scores, participantId: p.id, examStatus: p.exam_status, sourceRefId: p.source_ref_id ?? null
      } as StudentProfileDTO['records'][number]);
    }

    const followups = qall(ctx, 'SELECT id, state, reason, target_json, class_id, exam_id, metric_ref, updated_at FROM followup WHERE student_id=? ORDER BY updated_at DESC, id ASC', sid)
      .map((f) => ({ id: f.id, state: f.state, reason: f.reason, target: parseJson<Record<string, unknown>>(f.target_json, {}), classId: f.class_id, examId: f.exam_id, metricRef: f.metric_ref }));

    return {
      studentId: sid,
      requestedStudentId: resolved.requestedStudentId,
      displayName: student.display_name,
      studentStatus: student.status,
      dataRevision,
      metricVersion: METRIC_VERSION,
      memberships: memberships.map(({ selectionGroup: _sg, status: _st, ...m }) => m),
      records,
      followups,
      sourceRefIds: [...allSourceIds],
      warnings: resolved.mergedNotice ? [resolved.mergedNotice] : [],
      ...(resolved.mergedNotice ? { notice: resolved.mergedNotice } : {})
    };
  });
}

export interface StudentTrendResult {
  studentId: string;
  metricCode: string;
  metricKind: 'POINTS' | 'SCORE_RATE' | 'RANK';
  rankScope?: ScopeType;
  series: Array<TrendPoint & Row>;
  comparisons: ComparisonResult[];
  ambiguity: boolean;
  availableRankScopes: ScopeType[];
  warnings: string[];
  dataRevision: number;
  metricVersion: string;
  sourceRefIds: string[];
}

export function getStudentTrend(ctx: ServiceContext, input: {
  studentId: string; scope: AnalysisScope; metricCode?: string; metricKind?: 'POINTS' | 'SCORE_RATE' | 'RANK'; rankScope?: ScopeType;
}): StudentTrendResult {
  if (!input?.studentId || !input.scope) throw new AppError('INVALID_ARGUMENT', 'studentId 与 scope 必填');
  return cached(ctx, 'analysis.getStudentTrend', input, () => {
    const resolved = resolveStudentRow(ctx, input.studentId);
    const studentId = resolved.student.id as string;
    const scope = input.scope;
    const requested = input.metricCode || (input as Row).metric || '';
    const isModeKey = requested === 'POINTS' || requested === 'SCORE_RATE' || requested === 'RANK';
    const metricKind: 'POINTS' | 'SCORE_RATE' | 'RANK' = input.metricKind || (isModeKey ? requested : 'POINTS');
    const dataRevision = ctx.dbm.getDataRevision();
    const ew = examWhere(scope, 'e');
    const participants = qall(ctx, `
      SELECT p.*, e.name AS exam_name, e.exam_date FROM participant p JOIN exam e ON e.id=p.exam_id
      WHERE p.student_id=? AND ${ew.sql}
      ORDER BY e.exam_date ASC, e.id ASC`, studentId, ...ew.params);

    const examMetrics = new Map<string, Row[]>();
    const metricByExam = new Map<string, Row | undefined>();
    for (const p of participants) {
      const ms = loadExamMetrics(ctx, p.exam_id).filter((m) => !scope.scoreBasis || m.score_basis === scope.scoreBasis);
      examMetrics.set(p.exam_id, ms);
      metricByExam.set(p.exam_id, requested && !isModeKey
        ? findMetricInList(ms, requested)
        : defaultMetricForExam(ctx, p.exam_id, input.rankScope || scope.cohort?.scopeType, metricKind === 'RANK'));
    }

    const warnings: string[] = [];
    let rankScope: ScopeType | undefined = input.rankScope || scope.cohort?.scopeType;
    const relevantMetrics = [...metricByExam.values()].filter(Boolean) as Row[];
    if (!relevantMetrics.length && participants.length && requested && !isModeKey) {
      warnings.push(`未找到指标 ${requested}，对应考试以缺失状态返回`);
    }
    const scopeRows = relevantMetrics.length
      ? qall(ctx, `
        SELECT DISTINCT c.scope_type FROM rank_fact rf
        JOIN score_fact sf ON sf.id=rf.score_fact_id
        JOIN exam_cohort c ON c.id=rf.cohort_id
        WHERE rf.active=1 AND rf.status='VALID' AND sf.active=1 AND c.scope_type IS NOT NULL
          AND sf.metric_id IN (${inClause(relevantMetrics.map((m) => m.id))})`, ...relevantMetrics.map((m) => m.id)).map((r) => r.scope_type as ScopeType)
      : [];
    const availableRankScopes = SCOPE_TYPES.filter((s) => scopeRows.includes(s));
    if (metricKind === 'RANK' && !rankScope) {
      if (availableRankScopes.length > 1) {
        return {
          studentId, metricCode: requested || '', metricKind, series: [], comparisons: [], ambiguity: true,
          availableRankScopes, warnings: [`名次指标存在多个排名范围（${availableRankScopes.join('、')}），未指定 rankScope，不混画`],
          dataRevision, metricVersion: METRIC_VERSION, sourceRefIds: []
        };
      }
      if (availableRankScopes.length === 1) rankScope = availableRankScopes[0];
    } else if (metricKind !== 'RANK' && !rankScope && availableRankScopes.length === 1) {
      rankScope = availableRankScopes[0];
    }

    const series: Array<TrendPoint & Row> = [];
    const meta: Array<{ participant: Row; metric?: Row; scoreBasis?: string; maxU?: number | null; cohort?: Row; countBasis?: string; validCount?: number | null; sf?: Row; quality?: string }> = [];
    const sourceSet = new Set<string>();
    let unverifiedCount = 0;
    for (const p of participants) {
      const ms = examMetrics.get(p.exam_id) || [];
      const m = metricByExam.get(p.exam_id) || (requested && !isModeKey
        ? findMetricInList(ms, requested)
        : defaultMetricForExam(ctx, p.exam_id, metricKind === 'RANK' ? rankScope : undefined, metricKind === 'RANK'));
      const metricCode = m?.metric_code || (requested && !isModeKey ? requested : '');
      const sf = m ? qget(ctx, 'SELECT * FROM score_fact WHERE participant_id=? AND metric_id=? AND active=1', p.id, m.id) : undefined;
      const maxU = metricMaxU(m);
      const valueStatus = sf ? safeValueStatus(sf.value_status) : 'MISSING';
      const valid = isEffectiveFact(sf);
      if (sf?.quality === 'UNVERIFIED') unverifiedCount++;
      if (sf?.source_ref_id) sourceSet.add(sf.source_ref_id);
      const pointsU = valid && sf ? Number(sf.points_u) : null;
      const scoreRate = pointsU !== null && maxU ? (pointsU / maxU) * 100 : null;
      let rank: number | null = null;
      let rankCohortId: string | undefined;
      let validCount: number | null = null;
      let cohort: Row | undefined;
      let countBasis = 'UNKNOWN';
      if (sf && rankScope) {
        const popKeys = scope.cohort?.populationKeys || [];
        const rWhere = ['rf.score_fact_id=?', 'rf.active=1', "rf.status='VALID'", 'c.scope_type=?'];
        const rParams: unknown[] = [sf.id, rankScope];
        if (popKeys.length) { rWhere.push(`c.population_key IN (${inClause(popKeys)})`); rParams.push(...popKeys); }
        const candidates = qall(ctx, `
          SELECT rf.*, c.scope_type, c.scope_label, c.population_key, c.stream, c.selection_group, c.entity_ref, c.exam_id
          FROM rank_fact rf JOIN exam_cohort c ON c.id=rf.cohort_id
          WHERE ${rWhere.join(' AND ')}
          ORDER BY CASE WHEN rf.origin='SOURCE' THEN 0 ELSE 1 END, c.population_key ASC, rf.id ASC`, ...rParams);
        const chosen = candidates[0];
        if (chosen) {
          cohort = chosen;
          rank = valid ? Number(chosen.rank_value) : null;
          rankCohortId = chosen.cohort_id;
          const pop = populationInfo(ctx, m!.id, chosen.cohort_id);
          validCount = pop.validCount; countBasis = pop.countBasis;
          if (chosen.source_ref_id) sourceSet.add(chosen.source_ref_id);
        }
      }
      series.push({
        examId: p.exam_id, examName: p.exam_name, examDate: p.exam_date, metricCode,
        scoreBasis: m?.score_basis, pointsU, maxU, valueStatus, rank,
        ...(rankScope ? { rankScope } : {}),
        ...(rankCohortId ? { rankCohortId } : {}), validCount, scoreRate,
        sourceRefId: sf?.source_ref_id ?? null, quality: sf?.quality ?? null,
        state: sf?.quality === 'CONFLICT' ? 'NOT_COMPARABLE' : sf?.quality === 'UNVERIFIED' ? 'UNVERIFIED' : valid ? 'VALID' : 'MISSING',
        historicalClassId: p.historical_class_id ?? null, participationState: p.participation_state
      } as TrendPoint & Row);
      meta.push({ participant: p, metric: m, scoreBasis: m?.score_basis, maxU, cohort, countBasis, validCount, sf, quality: sf?.quality });
    }

    const comparisons: ComparisonResult[] = [];
    const optsExplicitCode = Boolean(requested && !isModeKey);
    for (let i = 1; i < series.length; i++) {
      const a = series[i - 1];
      const b = series[i];
      const ma = meta[i - 1];
      const mb = meta[i];
      const okA = a.pointsU !== null && ma.quality !== 'CONFLICT' && a.valueStatus === 'VALID';
      const okB = b.pointsU !== null && mb.quality !== 'CONFLICT' && b.valueStatus === 'VALID';
      if (!okA || !okB) continue; // missing exams interrupt; never bridge an absence to compute continuous decline
      if (metricKind === 'RANK' && (a.rank === null || b.rank === null)) continue;
      let baseMv: MetricValue;
      let currentMv: MetricValue;
      if (metricKind === 'RANK') {
        baseMv = rankMetric(a.rank, 'VALID', a.validCount, a.sourceRefId ? [a.sourceRefId] : []);
        currentMv = rankMetric(b.rank, 'VALID', b.validCount, b.sourceRefId ? [b.sourceRefId] : []);
      } else if (metricKind === 'SCORE_RATE') {
        baseMv = scoreRateMetric(a.pointsU, a.maxU, 'VALID', a.sourceRefId ? [a.sourceRefId] : []);
        currentMv = scoreRateMetric(b.pointsU, b.maxU, 'VALID', b.sourceRefId ? [b.sourceRefId] : []);
      } else {
        baseMv = pointsMetric(a.pointsU, 'VALID', a.sourceRefId ? [a.sourceRefId] : []);
        currentMv = pointsMetric(b.pointsU, 'VALID', b.sourceRefId ? [b.sourceRefId] : []);
      }
      const cmp = compareMetrics(baseMv, currentMv, {
        mode: metricKind,
        ...(optsExplicitCode ? { metricCodeBase: ma.metric?.metric_code, metricCodeCurrent: mb.metric?.metric_code } : {}),
        scoreBasisBase: ma.scoreBasis, scoreBasisCurrent: mb.scoreBasis, maxUBase: ma.maxU, maxUCurrent: mb.maxU,
        scopeBase: safeScopeType(ma.cohort?.scope_type) || rankScope,
        scopeCurrent: safeScopeType(mb.cohort?.scope_type) || rankScope,
        populationSemanticBase: populationSemantic(ma.cohort, { id: a.examId, name: a.examName }),
        populationSemanticCurrent: populationSemantic(mb.cohort, { id: b.examId, name: b.examName }),
        selectionGroupBase: ma.cohort?.selection_group ?? null, selectionGroupCurrent: mb.cohort?.selection_group ?? null,
        validCountBase: ma.validCount, validCountCurrent: mb.validCount,
        countBasisBase: ma.countBasis, countBasisCurrent: mb.countBasis,
        dataRevision
      });
      if (metricKind === 'SCORE_RATE') cmp.reasons.push('不同考试试卷难度可能影响得分率解释，不等同于能力变化');
      if (ma.quality === 'UNVERIFIED' || mb.quality === 'UNVERIFIED') cmp.reasons.push('含未核对成绩（UNVERIFIED），已展示但尚未核对');
      comparisons.push(cmp);
    }
    if (unverifiedCount > 0) warnings.push(`${unverifiedCount} 个成绩点质量为 UNVERIFIED（未核对），仅作来源展示参考`);
    if (resolved.mergedNotice) warnings.push(resolved.mergedNotice);
    return {
      studentId, metricCode: series.find((s) => s.metricCode)?.metricCode || requested, metricKind, ...(rankScope ? { rankScope } : {}),
      series, comparisons, ambiguity: false, availableRankScopes, warnings, dataRevision, metricVersion: METRIC_VERSION,
      sourceRefIds: [...sourceSet]
    };
  });
}

export interface ResolvedCompareColumn {
  key: string;
  metricCode: string;
  metricCodeCurrent?: string;
  label: string;
  mode: 'POINTS' | 'SCORE_RATE' | 'RANK';
  rankScope?: ScopeType;
  scoreBasis?: string;
}

export interface CompareMatrixResult extends CompareMatrixDTO {
  resolvedColumns: ResolvedCompareColumn[];
  notComparableCount: number;
  directionCounts: { IMPROVE: number; DECLINE: number; FLAT: number; UNKNOWN: number };
  boundaryTies: boolean;
  warnings: string[];
  sourceRefIds: string[];
  rankScope?: ScopeType;
}

interface CompareCellInternal {
  publicCell: CompareMatrixRow['metrics'][string] & Row;
  valueStatus: ValueStatus | 'ABSENT_IN_EXAM';
  hasParticipant: boolean;
}

function parseCompareKey(key: string): { mode: 'POINTS' | 'SCORE_RATE' | 'RANK'; codePrefix?: string } {
  const m = key.match(/^(.*):(POINTS|SCORE_RATE|RANK)$/);
  if (m) return { mode: m[2] as 'POINTS' | 'SCORE_RATE' | 'RANK', codePrefix: m[1] };
  if (key === 'POINTS' || key === 'SCORE_RATE' || key === 'RANK') return { mode: key };
  return { mode: 'POINTS', codePrefix: key };
}

export function compareExams(ctx: ServiceContext, input: {
  baselineExamId: string; currentExamId: string; scope: AnalysisScope; metricKeys?: string[];
  page?: number; pageSize?: number; sort?: string; directionFilter?: 'IMPROVE' | 'DECLINE' | 'FLAT' | 'ALL';
  rankScope?: ScopeType;
}): CompareMatrixResult {
  if (!input?.baselineExamId || !input?.currentExamId) throw new AppError('INVALID_ARGUMENT', 'baselineExamId 与 currentExamId 必填');
  if (input.baselineExamId === input.currentExamId) throw new AppError('INVALID_ARGUMENT', '基线与当前考试不能相同');
  return cached(ctx, 'analysis.compareExams', input, () => {
    const dataRevision = ctx.dbm.getDataRevision();
    const baseExam = getExamOrThrow(ctx, input.baselineExamId);
    const currentExam = getExamOrThrow(ctx, input.currentExamId);
    if (!input.scope.includeArchived && (baseExam.status === 'ARCHIVED' || currentExam.status === 'ARCHIVED')) {
      // Explicitly compared exams remain queryable even when archived; archive only hides default lists.
    }
    const scope = input.scope || ({ examIds: [], populationMode: 'COMMON_STUDENTS' } as AnalysisScope);
    const populationMode = input.scope?.populationMode || 'COMMON_STUDENTS';
    const requestedKeys = input.metricKeys?.length ? [...new Set(input.metricKeys)] : ['SCORE_RATE'];
    const rankScopeInput: ScopeType | undefined = input.rankScope || scope.cohort?.scopeType;

    const baseMetrics = loadExamMetrics(ctx, baseExam.id);
    const curMetrics = loadExamMetrics(ctx, currentExam.id);
    // Semantic-only keys (POINTS/SCORE_RATE/RANK) must select ONE shared metric_code present in BOTH exams.
    // Selecting defaults independently per exam can pick different subjects (e.g. history on E1 vs math on E2)
    // and otherwise report cross-subject deltas as COMPARABLE.
    const sharedDefaultMetrics = new Map<string, { base?: Row; current?: Row }>();
    const resolveSemanticDefaults = (mode: 'POINTS' | 'SCORE_RATE' | 'RANK', rankScope?: ScopeType): { base?: Row; current?: Row } => {
      const cacheKey = `${mode}|${rankScope || ''}`;
      if (sharedDefaultMetrics.has(cacheKey)) return sharedDefaultMetrics.get(cacheKey)!;
      const preferRank = mode === 'RANK';
      let b = defaultMetricForExam(ctx, baseExam.id, rankScope, preferRank);
      let c = defaultMetricForExam(ctx, currentExam.id, rankScope, preferRank);
      if (b && c && b.metric_code !== c.metric_code) {
        const curCodes = new Set(curMetrics.map((m) => String(m.metric_code)));
        const candidates = baseMetrics.filter((m) => curCodes.has(String(m.metric_code)));
        if (candidates.length) {
          const codeRank = (m: Row): number => m.metric_code === 'total:source:new_gaokao' ? 0
            : m.metric_code === 'total:source:general' ? 1
              : String(m.metric_code).startsWith('total:') || m.kind === 'TOTAL' ? 2 : 3;
          const combinedValid = (code: string) =>
            Number(baseMetrics.find((m) => m.metric_code === code)?.valid_score_count || 0) +
            Number(curMetrics.find((m) => m.metric_code === code)?.valid_score_count || 0);
          const sorted = candidates.slice().sort((x, y) =>
            codeRank(x) - codeRank(y)
            || combinedValid(String(y.metric_code)) - combinedValid(String(x.metric_code))
            || String(x.metric_code).localeCompare(String(y.metric_code))
          );
          const chosenCode = String(sorted[0].metric_code);
          b = findMetricInList(baseMetrics, chosenCode);
          c = findMetricInList(curMetrics, chosenCode);
        }
      }
      const entry = { base: b, current: c };
      sharedDefaultMetrics.set(cacheKey, entry);
      return entry;
    };

    const resolvedColumns: ResolvedCompareColumn[] = requestedKeys.map((key) => {
      const { mode, codePrefix } = parseCompareKey(key);
      let rankScope = rankScopeInput;
      let bm: Row | undefined;
      let cm: Row | undefined;
      if (codePrefix) {
        bm = findMetricInList(baseMetrics, codePrefix);
        cm = findMetricInList(curMetrics, codePrefix);
      } else {
        const shared = resolveSemanticDefaults(mode, rankScope);
        bm = shared.base;
        cm = shared.current;
      }
      if (mode === 'RANK' && !rankScope) {
        const candidateCodes = [bm?.metric_code, cm?.metric_code].filter(Boolean);
        const codes = candidateCodes.length ? candidateCodes : [...baseMetrics.map((m) => m.metric_code), ...curMetrics.map((m) => m.metric_code)];
        const found = codes.length ? qall(ctx, `
          SELECT DISTINCT c.scope_type FROM rank_fact rf JOIN score_fact sf ON sf.id=rf.score_fact_id
          JOIN score_metric sm ON sm.id=sf.metric_id JOIN exam_cohort c ON c.id=rf.cohort_id
          WHERE rf.active=1 AND rf.status='VALID' AND sm.metric_code IN (${inClause(codes)})`, ...codes).map((r) => r.scope_type as ScopeType) : [];
        const uniq = SCOPE_TYPES.filter((s) => found.includes(s));
        if (uniq.length === 1) rankScope = uniq[0];
      }
      const labelBase = bm?.display_name || cm?.display_name || codePrefix || '默认总分';
      const modeLabel = mode === 'POINTS' ? '分数' : mode === 'SCORE_RATE' ? '得分率' : `名次(${rankScope || '范围未定'})`;
      return {
        key, metricCode: bm?.metric_code || codePrefix || '', metricCodeCurrent: cm?.metric_code || codePrefix || '',
        label: `${labelBase}·${modeLabel}`, mode, ...(rankScope ? { rankScope } : {}), scoreBasis: bm?.score_basis || cm?.score_basis
      };
    });

    const examIds = [baseExam.id, currentExam.id];
    const participants = qall(ctx, `
      SELECT p.*, s.display_name, c.name AS class_name, e.exam_date
      FROM participant p JOIN student s ON s.id=p.student_id JOIN exam e ON e.id=p.exam_id
      LEFT JOIN class c ON c.id=p.historical_class_id
      WHERE p.exam_id IN (?,?) ORDER BY p.id ASC`, ...examIds);
    // Apply scope.studentIds and classIds per exam's historical participant row.
    const filteredParticipants = participants.filter((p) => {
      if (scope.classIds?.length && !scope.classIds.includes(p.historical_class_id)) return false;
      if (scope.studentIds?.length && !scope.studentIds.includes(p.student_id)) return false;
      return true;
    });
    const basePByStudent = new Map<string, Row>();
    const curPByStudent = new Map<string, Row>();
    for (const p of filteredParticipants) {
      if (p.exam_id === baseExam.id) basePByStudent.set(p.student_id, p);
      else if (p.exam_id === currentExam.id) curPByStudent.set(p.student_id, p);
    }
    const baseIds = new Set(basePByStudent.keys());
    const curIds = new Set(curPByStudent.keys());
    let commonStudentCount = 0;
    let baseOnlyCount = 0;
    let currentOnlyCount = 0;
    for (const id of baseIds) { if (curIds.has(id)) commonStudentCount++; else baseOnlyCount++; }
    for (const id of curIds) if (!baseIds.has(id)) currentOnlyCount++;

    let candidateStudentIds: string[];
    if (populationMode === 'COMMON_STUDENTS') {
      candidateStudentIds = [...baseIds].filter((id) => curIds.has(id));
    } else if (populationMode === 'CURRENT_ROSTER') {
      const classFilter = scope.classIds?.length ? `AND cm.class_id IN (${inClause(scope.classIds)})` : '';
      const rosterParams: unknown[] = scope.classIds?.length ? [...scope.classIds] : [];
      const roster = qall(ctx, `
        SELECT DISTINCT cm.student_id FROM class_membership cm JOIN class c ON c.id=cm.class_id
        WHERE cm.status='ACTIVE' AND c.status='ACTIVE' AND (cm.to_date IS NULL OR cm.to_date >= date('now')) ${classFilter}`, ...rosterParams);
      candidateStudentIds = roster.map((r) => r.student_id);
      if (!candidateStudentIds.length && scope.classIds?.length) candidateStudentIds = [...curIds];
      if (scope.studentIds?.length) candidateStudentIds = candidateStudentIds.filter((id) => scope.studentIds!.includes(id));
    } else {
      candidateStudentIds = [...new Set([...baseIds, ...curIds])];
    }
    candidateStudentIds.sort();

    const participantIds = filteredParticipants.map((p) => p.id);
    const facts: Row[] = participantIds.length
      ? qall(ctx, `SELECT * FROM score_fact WHERE active=1 AND participant_id IN (${inClause(participantIds)})`, ...participantIds)
      : [];
    const factByPMetric = new Map<string, Row>();
    for (const sf of facts) factByPMetric.set(`${sf.participant_id}|${sf.metric_id}`, sf);
    const factIds = facts.map((f) => f.id);
    const rankRows: Row[] = factIds.length
      ? qall(ctx, `
        SELECT rf.*, c.scope_type, c.scope_label, c.population_key, c.stream, c.selection_group, c.entity_ref, c.exam_id
        FROM rank_fact rf JOIN exam_cohort c ON c.id=rf.cohort_id
        WHERE rf.active=1 AND rf.score_fact_id IN (${inClause(factIds)})
        ORDER BY CASE WHEN rf.origin='SOURCE' THEN 0 ELSE 1 END, c.population_key ASC, rf.id ASC`, ...factIds)
      : [];
    const ranksByFact = new Map<string, Row[]>();
    for (const r of rankRows) {
      if (!ranksByFact.has(r.score_fact_id)) ranksByFact.set(r.score_fact_id, []);
      ranksByFact.get(r.score_fact_id)!.push(r);
    }
    const popRows: Row[] = qall(ctx, `
      SELECT mp.* FROM metric_population mp JOIN exam_cohort c ON c.id=mp.cohort_id WHERE c.exam_id IN (?,?)`, ...examIds);
    const popMap = new Map<string, Row>();
    for (const mp of popRows) popMap.set(`${mp.metric_id}|${mp.cohort_id}`, mp);

    const studentInfo = new Map<string, Row>();
    for (const s of qall(ctx, `SELECT id, display_name FROM student WHERE id IN (${candidateStudentIds.length ? inClause(candidateStudentIds) : "''"})`, ...candidateStudentIds)) {
      studentInfo.set(s.id, s);
    }
    for (const p of filteredParticipants) if (!studentInfo.has(p.student_id)) studentInfo.set(p.student_id, { id: p.student_id, display_name: p.display_name });

    const defaultCellMetrics = new Map<string, Row | undefined>();
    const defaultCellMetric = (side: 'base' | 'current', col: ResolvedCompareColumn): Row | undefined => {
      const k = `${side}|${col.mode}|${col.rankScope || ''}`;
      if (!defaultCellMetrics.has(k)) {
        const shared = resolveSemanticDefaults(col.mode, col.rankScope);
        defaultCellMetrics.set(k, side === 'base' ? shared.base : shared.current);
      }
      return defaultCellMetrics.get(k);
    };
    const cellCache = new Map<string, CompareCellInternal>();
    const getCell = (side: 'base' | 'current', studentId: string, col: ResolvedCompareColumn): CompareCellInternal => {
      const cacheKey = `${side}|${studentId}|${col.key}`;
      const hit = cellCache.get(cacheKey);
      if (hit) return hit;
      const p = side === 'base' ? basePByStudent.get(studentId) : curPByStudent.get(studentId);
      const metrics = side === 'base' ? baseMetrics : curMetrics;
      const explicit = !requestedIsSemanticOnly(col.key);
      const m = explicit
        ? findMetricInList(metrics, (side === 'base' ? col.metricCode : col.metricCodeCurrent) || '')
        : defaultCellMetric(side, col);
      const srcIds: string[] = [];
      let mv: MetricValue;
      let valueStatus: ValueStatus | 'ABSENT_IN_EXAM' = p ? 'MISSING' : 'ABSENT_IN_EXAM';
      let cohort: Row | undefined;
      let pop: { validCount: number | null; countBasis: string } = { validCount: null, countBasis: 'UNKNOWN' };
      let baseShare: number | null = null;
      let currentShare: number | null = null;
      const mMax = metricMaxU(m);
      if (!p) {
        mv = col.mode === 'RANK' ? rankMetric(null, 'MISSING', null, []) : col.mode === 'SCORE_RATE' ? scoreRateMetric(null, null, 'ABSENT') : pointsMetric(null, 'ABSENT');
        mv.reasons.unshift('当次考试无参与记录（未参加）');
      } else {
        const sf = m ? factByPMetric.get(`${p.id}|${m.id}`) : undefined;
        valueStatus = sf ? safeValueStatus(sf.value_status) : (p.participation_state === 'ABSENT' ? 'ABSENT' : p.participation_state === 'NOT_SELECTED' ? 'NOT_SELECTED' : 'MISSING');
        if (sf?.source_ref_id) srcIds.push(sf.source_ref_id);
        if (!m) {
          mv = col.mode === 'RANK' ? rankMetric(null, 'MISSING') : col.mode === 'SCORE_RATE' ? scoreRateMetric(null, null, 'MISSING') : pointsMetric(null, 'MISSING');
          mv.reasons.unshift(`该考试缺少指标 ${side === 'base' ? col.metricCode : col.metricCodeCurrent || col.metricCode}`);
        } else if (col.mode === 'RANK') {
          if (!col.rankScope) {
            mv = rankMetric(null, 'MISSING', null, srcIds);
            mv.reasons.unshift('未指定排名范围 rankScope，无法确定名次口径');
          } else {
            const candidates = (ranksByFact.get(sf?.id || '') || []).filter((r) => r.scope_type === col.rankScope && (!scope.cohort?.populationKeys?.length || scope.cohort.populationKeys.includes(r.population_key)));
            const r = candidates[0];
            if (!isEffectiveFact(sf)) {
              mv = rankMetric(null, 'MISSING', null, srcIds);
              mv.reasons.unshift(`成绩状态/质量不满足有效口径（${valueStatus}），名次不参与比较`);
            } else if (!r || r.status !== 'VALID' || !r.rank_value) {
              mv = rankMetric(null, 'MISSING', null, srcIds);
              mv.reasons.unshift(`该指标在 ${col.rankScope} 范围无有效排名（绝不以其他范围名次代替）`);
            } else {
              if (r.source_ref_id) srcIds.push(r.source_ref_id);
              cohort = r;
              const mp = popMap.get(`${m.id}|${r.cohort_id}`);
              pop = !mp || mp.count_basis === 'UNKNOWN' ? { validCount: null, countBasis: mp?.count_basis || 'UNKNOWN' } : { validCount: Number(mp.valid_count), countBasis: String(mp.count_basis) };
              mv = rankMetric(r.rank_value, r.status, pop.validCount, srcIds);
              const share = rankShareMetric(r.rank_value, pop.validCount, r.status, pop.countBasis, r.source_ref_id ? [r.source_ref_id] : []);
              if (side === 'base') baseShare = share.value; else currentShare = share.value;
            }
          }
        } else if (!isEffectiveFact(sf)) {
          mv = col.mode === 'SCORE_RATE' ? scoreRateMetric(null, mMax, valueStatus, srcIds) : pointsMetric(null, valueStatus, srcIds);
          if (sf?.quality === 'CONFLICT') mv.reasons.push('成绩质量 CONFLICT，默认不进入结论');
        } else if (col.mode === 'SCORE_RATE') {
          mv = scoreRateMetric(sf!.points_u, mMax, 'VALID', srcIds);
        } else {
          mv = pointsMetric(sf!.points_u, 'VALID', srcIds);
        }
        if (sf?.quality === 'UNVERIFIED') mv.reasons.push('成绩质量 UNVERIFIED（未核对），展示来源状态');
      }
      const result: CompareCellInternal = {
        publicCell: {
          baseValue: mv.value, currentValue: null, delta: null, unit: mv.unit, direction: 'UNKNOWN',
          comparability: 'NOT_COMPARABLE', reasons: mv.reasons.slice(), sourceRefIds: [...new Set(srcIds)],
          _mv: mv, _metric: m, _cohort: cohort, _pop: pop, _share: col.mode === 'RANK' ? (side === 'base' ? baseShare : currentShare) : null,
          _maxU: mMax, _scoreBasis: m?.score_basis, _scope: cohort?.scope_type
        },
        valueStatus,
        hasParticipant: Boolean(p)
      };
      cellCache.set(cacheKey, result);
      return result;
    };

    const rowsAll: Array<CompareMatrixRow & { _primary?: CompareCellInternal['publicCell'] }> = candidateStudentIds.map((studentId) => {
      const bp = basePByStudent.get(studentId);
      const cp = curPByStudent.get(studentId);
      const st = studentInfo.get(studentId);
      const metrics: CompareMatrixRow['metrics'] = {};
      let firstBase: CompareCellInternal | undefined;
      let firstCur: CompareCellInternal | undefined;
      for (const col of resolvedColumns) {
        const bc = getCell('base', studentId, col);
        const cc = getCell('current', studentId, col);
        if (!firstBase) firstBase = bc;
        if (!firstCur) firstCur = cc;
        const bm = bc.publicCell._mv as MetricValue;
        const cm = cc.publicCell._mv as MetricValue;
        const opts: Parameters<typeof compareMetrics>[2] = {
          mode: col.mode,
          scoreBasisBase: bc.publicCell._scoreBasis,
          scoreBasisCurrent: cc.publicCell._scoreBasis,
          maxUBase: bc.publicCell._maxU, maxUCurrent: cc.publicCell._maxU,
          scopeBase: bc.publicCell._scope || col.rankScope, scopeCurrent: cc.publicCell._scope || col.rankScope,
          populationSemanticBase: populationSemantic(bc.publicCell._cohort, baseExam),
          populationSemanticCurrent: populationSemantic(cc.publicCell._cohort, currentExam),
          selectionGroupBase: bc.publicCell._cohort?.selection_group ?? null,
          selectionGroupCurrent: cc.publicCell._cohort?.selection_group ?? null,
          validCountBase: bc.publicCell._pop?.validCount ?? bm.validCount ?? null,
          validCountCurrent: cc.publicCell._pop?.validCount ?? cm.validCount ?? null,
          countBasisBase: bc.publicCell._pop?.countBasis, countBasisCurrent: cc.publicCell._pop?.countBasis,
          dataRevision
        };
        opts.scoreBasisBase = bc.publicCell._scoreBasis;
        opts.scoreBasisCurrent = cc.publicCell._scoreBasis;
        // Always pass metric codes to compareMetrics (including semantic keys) so cross-metric/subject
        // comparisons can never bypass the core '指标或学科口径不一致' guard.
        opts.metricCodeBase = bc.publicCell._metric?.metric_code || col.metricCode || undefined;
        opts.metricCodeCurrent = cc.publicCell._metric?.metric_code || col.metricCodeCurrent || col.metricCode || undefined;
        const cmp = compareMetrics(bm, cm, opts);
        const reasons = [...cmp.reasons];
        if (col.mode === 'SCORE_RATE' && cmp.comparability !== 'NOT_COMPARABLE' && !reasons.some((r) => r.includes('试卷难度'))) {
          reasons.push('不同考试试卷难度可能影响得分率解释，不等同于能力变化');
        }
        const sourceRefIds = [...new Set([...bc.publicCell.sourceRefIds, ...cc.publicCell.sourceRefIds])];
        metrics[col.key] = {
          baseValue: bm.value, currentValue: cm.value, delta: cmp.delta, unit: cmp.unit,
          direction: cmp.direction, comparability: cmp.comparability, reasons, sourceRefIds,
          ...(col.mode === 'RANK' ? {
            rankScope: col.rankScope ?? null,
            baseShare: bc.publicCell._share ?? null, currentShare: cc.publicCell._share ?? null,
            baseValidCount: bm.validCount ?? bc.publicCell._pop?.validCount ?? null,
            currentValidCount: cm.validCount ?? cc.publicCell._pop?.validCount ?? null
          } : {})
        };
      }
      const primary = metrics[resolvedColumns[0]?.key || ''];
      return {
        studentId, studentName: st?.display_name || '', classId: cp?.historical_class_id ?? bp?.historical_class_id ?? null,
        className: cp?.class_name ?? bp?.class_name ?? null,
        participationBase: Boolean(bp), participationCurrent: Boolean(cp),
        baseStatus: !bp ? 'ABSENT_IN_EXAM' : (firstBase?.valueStatus || 'MISSING'),
        currentStatus: !cp ? 'ABSENT_IN_EXAM' : (firstCur?.valueStatus || 'MISSING'),
        metrics, ...(primary ? { _primary: primary } : {})
      } as CompareMatrixRow & { _primary?: CompareCellInternal['publicCell'] };
    });

    const sortSpec = input.sort || 'delta_desc';
    let sortMode: 'delta_desc' | 'delta_asc' | 'name_asc' | 'name_desc' | 'student_id' = 'delta_desc';
    let sortColKey = resolvedColumns[0]?.key;
    if (sortSpec === 'delta_desc' || sortSpec === 'delta_asc' || sortSpec === 'name_asc' || sortSpec === 'name_desc' || sortSpec === 'student_id') {
      sortMode = sortSpec;
    } else {
      const m = sortSpec.match(/^(.*):(asc|desc)$/);
      if (m && requestedKeys.includes(m[1])) {
        sortColKey = m[1]; sortMode = m[2] === 'asc' ? 'delta_asc' : 'delta_desc';
      } else if (sortSpec === 'student_id_asc') sortMode = 'student_id';
      else throw new AppError('INVALID_ARGUMENT', `不支持的排序方式：${sortSpec}`);
    }

    const primaryKey = sortColKey || resolvedColumns[0]?.key || '';
    const directionCounts = { IMPROVE: 0, DECLINE: 0, FLAT: 0, UNKNOWN: 0 };
    let notComparableCount = 0;
    for (const r of rowsAll) {
      const c = r.metrics[primaryKey] || r.metrics[resolvedColumns[0]?.key || ''];
      if (!c || c.comparability === 'NOT_COMPARABLE' || c.direction === 'UNKNOWN') notComparableCount++;
      directionCounts[c?.direction || 'UNKNOWN']++;
    }
    const directionFilter = input.directionFilter || 'ALL';
    if (!['IMPROVE', 'DECLINE', 'FLAT', 'ALL'].includes(directionFilter)) throw new AppError('INVALID_ARGUMENT', 'directionFilter 不合法');
    const filtered = directionFilter === 'ALL'
      ? rowsAll.slice()
      : rowsAll.filter((r) => {
        const c = r.metrics[primaryKey] || r.metrics[resolvedColumns[0]?.key || ''];
        return c?.direction === directionFilter && c.comparability !== 'NOT_COMPARABLE';
      });

    const cmpId = (a: CompareMatrixRow, b: CompareMatrixRow) => a.studentId.localeCompare(b.studentId);
    const cmpName = (a: CompareMatrixRow, b: CompareMatrixRow) => (a.studentName || '').localeCompare(b.studentName || '', 'zh-CN') || cmpId(a, b);
    filtered.sort((a, b) => {
      if (sortMode === 'name_asc') return cmpName(a, b);
      if (sortMode === 'name_desc') return -cmpName(a, b) || cmpId(a, b);
      if (sortMode === 'student_id') return cmpId(a, b);
      const da = a.metrics[primaryKey]?.delta;
      const db = b.metrics[primaryKey]?.delta;
      const ca = a.metrics[primaryKey]?.comparability;
      const cb = b.metrics[primaryKey]?.comparability;
      const va = da !== null && da !== undefined && ca !== 'NOT_COMPARABLE';
      const vb = db !== null && db !== undefined && cb !== 'NOT_COMPARABLE';
      if (va && !vb) return -1;
      if (!va && vb) return 1;
      if (!va && !vb) return cmpName(a, b) || cmpId(a, b);
      const diff = sortMode === 'delta_desc' ? (db as number) - (da as number) : (da as number) - (db as number);
      return diff !== 0 ? diff : cmpId(a, b);
    });

    const { page, pageSize, offset } = pageOf(input.page, input.pageSize);
    const items = filtered.slice(offset, offset + pageSize).map((r) => {
      const { _primary: _p, ...rest } = r;
      void _p;
      return rest;
    });
    const warnings: string[] = [];
    let boundaryTies = false;
    const pageLastIndex = Math.min(offset + pageSize, filtered.length) - 1;
    if (pageLastIndex >= 0 && pageLastIndex + 1 < filtered.length) {
      const left = filtered[pageLastIndex].metrics[primaryKey]?.delta;
      const right = filtered[pageLastIndex + 1].metrics[primaryKey]?.delta;
      if (left !== null && left !== undefined && right !== null && left === right) {
        boundaryTies = true;
        warnings.push(`排序边界处 delta=${left} 存在并列，第 ${offset + pageSize} 条截断未拆开并列值`);
      }
    }
    if (notComparableCount > 0) warnings.push(`${notComparableCount} 名学生主排序列不可比或缺失，已排在有效差值之后且不计入进步/退步筛选`);

    const cleanItems: CompareMatrixRow[] = items;
    void cleanItems;
    return {
      baselineExamId: baseExam.id, currentExamId: currentExam.id,
      baselineExamName: baseExam.name, currentExamName: currentExam.name,
      metricKeys: requestedKeys.map((k) => resolvedColumns.find((c) => c.key === k)?.key || k),
      populationMode, dataRevision, metricVersion: METRIC_VERSION,
      commonStudentCount, baseOnlyCount, currentOnlyCount,
      items, total: filtered.length, page, pageSize,
      resolvedColumns, notComparableCount, directionCounts, boundaryTies, warnings,
      sourceRefIds: [...new Set(filtered.flatMap((r) => Object.values(r.metrics).flatMap((m) => m.sourceRefIds)))],
      ...(resolvedColumns[0]?.rankScope ? { rankScope: resolvedColumns[0].rankScope } : {})
    };
  });
}

function requestedIsSemanticOnly(key: string): boolean {
  return key === 'POINTS' || key === 'SCORE_RATE' || key === 'RANK';
}

type ClassStatsItem = ClassStatsDTO['items'][number] & Row;
export interface ClassStatsResult extends Omit<ClassStatsDTO, 'items' | 'trend'> {
  items: ClassStatsItem[];
  trend: Array<NonNullable<ClassStatsDTO['trend']>[number] & Row>;
  memberChanges: { commonCount: number; currentOnlyCount: number; previousOnlyCount: number };
  thresholds: { pass: number; excellent: number; low: number; basis: 'SCORE_RATE' };
  warnings: string[];
  sourceRefIds: string[];
  hasSchoolComparisonData?: boolean;
}

function readThresholds(ctx: ServiceContext, override?: { pass?: number; excellent?: number; low?: number }): { pass: number; excellent: number; low: number } {
  const raw = getSetting(ctx, 'thresholds');
  const base = (raw && typeof raw === 'object' ? ((raw as Row).scoreRate || (raw as Row).SCORE_RATE || raw) : {}) as Row;
  const scale = (base.unit === 'ratio' || base.basis === 'RATIO') ? 100 : 1;
  const pick = (key: string, def: number): number => {
    const v = override?.[key as 'pass' | 'excellent' | 'low'] ?? base[key];
    return typeof v === 'number' && Number.isFinite(v) ? v * (override?.[key as 'pass' | 'excellent' | 'low'] !== undefined ? 1 : scale) : def;
  };
  return { pass: pick('pass', 60), excellent: pick('excellent', 80), low: pick('low', 30) };
}

function examParticipantsFiltered(ctx: ServiceContext, examId: string, scope: AnalysisScope, ignoreClassFilter = false): Row[] {
  const where = ['p.exam_id=?'];
  const params: unknown[] = [examId];
  if (!ignoreClassFilter && scope.classIds?.length) {
    where.push(`p.historical_class_id IN (${inClause(scope.classIds)})`); params.push(...scope.classIds);
  }
  if (scope.studentIds?.length) { where.push(`p.student_id IN (${inClause(scope.studentIds)})`); params.push(...scope.studentIds); }
  return qall(ctx, `SELECT p.* FROM participant p WHERE ${where.join(' AND ')} ORDER BY p.student_id ASC, p.id ASC`, ...params);
}

function effectiveScoresForStudents(ctx: ServiceContext, participantIds: string[], metricId: string): Row[] {
  if (!participantIds.length) return [];
  return qall(ctx, `
    SELECT sf.*, p.student_id FROM score_fact sf JOIN participant p ON p.id=sf.participant_id
    WHERE sf.metric_id=? AND sf.active=1 AND sf.value_status='VALID' AND sf.quality<>'CONFLICT'
      AND sf.participant_id IN (${inClause(participantIds)})`, metricId, ...participantIds);
}

function commonValidStudentIdsForExams(ctx: ServiceContext, exams: Row[], metricCode: string, scope: AnalysisScope): Set<string> {
  let common: Set<string> | null = null;
  for (const exam of exams) {
    const ms = loadExamMetrics(ctx, exam.id);
    const m = findMetricInList(ms, metricCode);
    const ps = examParticipantsFiltered(ctx, exam.id, scope);
    const ids = new Set<string>();
    if (m && ps.length) {
      const facts = effectiveScoresForStudents(ctx, ps.map((p) => p.id), m.id);
      const byP = new Map(ps.map((p) => [p.id, p.student_id as string]));
      for (const f of facts) if (byP.has(f.participant_id)) ids.add(byP.get(f.participant_id)!);
    }
    if (common === null) common = ids;
    else common = new Set<string>((common as Set<string>).size ? [...(common as Set<string>)].filter((id: string) => ids.has(id)) : []);
    if (common.size === 0) break;
  }
  return common || new Set();
}

function statsForPoints(valuesU: number[], maxU: number | null, thresholds: { pass: number; excellent: number; low: number }): {
  meanU: number | null; minU: number | null; maxValueU: number | null; meanScoreRate: number | null;
  stddevU: number | null; passRate: number | null; excellentRate: number | null; lowRate: number | null;
  histogram: Array<{ label: string; minU: number; maxU: number; count: number }>; quantiles: { q1: number; median: number; q3: number } | null;
} {
  const n = valuesU.length;
  if (!n) {
    const edges = [0, 60, 70, 80, 90, 100];
    const labels = ['0-60%', '60-70%', '70-80%', '80-90%', '90-100%'];
    const hist = histogramBuckets([], edges).map((b, i) => ({ label: labels[i], minU: maxU ? Math.round((b.min / 100) * maxU) : 0, maxU: maxU ? Math.round((b.max / 100) * maxU) : 0, count: b.count }));
    return { meanU: null, minU: null, maxValueU: null, meanScoreRate: null, stddevU: null, passRate: null, excellentRate: null, lowRate: null, histogram: hist, quantiles: null };
  }
  const sum = valuesU.reduce((a, b) => a + b, 0);
  const rates = maxU && maxU > 0 ? valuesU.map((v) => (v / maxU) * 100) : [];
  const passCount = rates.filter((r) => r >= thresholds.pass).length;
  const excellentCount = rates.filter((r) => r >= thresholds.excellent).length;
  const lowCount = rates.filter((r) => r < thresholds.low).length;
  const edges = [0, 60, 70, 80, 90, 100];
  const labels = ['0-60%', '60-70%', '70-80%', '80-90%', '90-100%'];
  let histogram: Array<{ label: string; minU: number; maxU: number; count: number }>;
  if (maxU && maxU > 0) {
    histogram = histogramBuckets(rates, edges).map((b, i) => ({ label: labels[i], minU: Math.round((b.min / 100) * maxU), maxU: Math.round((b.max / 100) * maxU), count: b.count }));
  } else {
    histogram = [{ label: '满分未知（全部有效值）', minU: Math.min(...valuesU), maxU: Math.max(...valuesU), count: n }];
  }
  return {
    meanU: sum / n, minU: Math.min(...valuesU), maxValueU: Math.max(...valuesU),
    meanScoreRate: rates.length ? rates.reduce((a, b) => a + b, 0) / rates.length : null,
    stddevU: stddevPopulation(valuesU),
    passRate: maxU ? (passCount / n) * 100 : null,
    excellentRate: maxU ? (excellentCount / n) * 100 : null,
    lowRate: maxU ? (lowCount / n) * 100 : null,
    histogram, quantiles: quantiles(valuesU)
  };
}

function resolveStatsExamList(ctx: ServiceContext, scope: AnalysisScope): Row[] {
  if (scope.examIds?.length) return listScopeExams(ctx, { ...scope, examIds: scope.examIds });
  // When examIds is omitted, list exams that have participant records in the requested historical class scope.
  const w = examWhere({ ...scope, examIds: [] }, 'e');
  const extra: string[] = [];
  const params: unknown[] = [...w.params];
  if (scope.classIds?.length) {
    extra.push(`EXISTS (SELECT 1 FROM participant p WHERE p.exam_id=e.id AND p.historical_class_id IN (${inClause(scope.classIds)}))`);
    params.push(...scope.classIds);
  }
  return qall(ctx, `SELECT e.* FROM exam e WHERE ${w.sql} ${extra.length ? 'AND ' + extra.join(' AND ') : ''} ORDER BY e.exam_date ASC, e.id ASC`, ...params);
}

export function getClassStats(ctx: ServiceContext, input: {
  scope: AnalysisScope; metrics?: string[]; thresholds?: { pass?: number; excellent?: number; low?: number };
}): ClassStatsResult {
  if (!input?.scope) throw new AppError('INVALID_ARGUMENT', 'scope 必填');
  return cached(ctx, 'analysis.getClassStats', input, () => {
    const scope = input.scope;
    const dataRevision = ctx.dbm.getDataRevision();
    const exams = resolveStatsExamList(ctx, scope);
    const primary = exams[0];
    const classId = scope.classIds?.length === 1 ? scope.classIds[0] : null;
    const thresholds = readThresholds(ctx, input.thresholds);
    const thObj = { ...thresholds, basis: 'SCORE_RATE' as const };
    if (!primary) {
      return {
        classId, examId: null, dataRevision, metricVersion: METRIC_VERSION, populationMode: scope.populationMode,
        memberChanges: { commonCount: 0, currentOnlyCount: 0, previousOnlyCount: 0 }, items: [], trend: [], thresholds: thObj,
        warnings: ['范围内无考试'], sourceRefIds: []
      };
    }

    const primaryMetrics = loadExamMetrics(ctx, primary.id).filter((m) => {
      if (input.metrics?.length && !input.metrics.includes(m.id) && !input.metrics.includes(m.metric_code)) return false;
      if (scope.metricCodes?.length && !scope.metricCodes.includes(m.metric_code)) return false;
      if (scope.scoreBasis && m.score_basis !== scope.scoreBasis) return false;
      if (scope.subjectCodes?.length && m.subject_code && !scope.subjectCodes.includes(m.subject_code)) return false;
      return true;
    }).sort((a, b) => (a.kind === 'TOTAL' ? -1 : b.kind === 'TOTAL' ? 1 : 0) || String(a.metric_code).localeCompare(String(b.metric_code)));

    const examIdsAll = exams.map((e) => e.id);
    const factStatusRows = qall(ctx, `
      SELECT sf.participant_id, sf.value_status, sf.quality, p.exam_id, p.student_id, sf.metric_id
      FROM score_fact sf JOIN participant p ON p.id=sf.participant_id
      WHERE sf.active=1 AND p.exam_id IN (${inClause(examIdsAll)})`, ...examIdsAll);

    const commonCache = new Map<string, Set<string>>();
    const commonFor = (metricCode: string): Set<string> => {
      if (!commonCache.has(metricCode)) commonCache.set(metricCode, commonValidStudentIdsForExams(ctx, exams, metricCode, scope));
      return commonCache.get(metricCode)!;
    };

    const sourceSet = new Set<string>();
    const items: ClassStatsItem[] = [];
    for (const m of primaryMetrics) {
      const ps = examParticipantsFiltered(ctx, primary.id, scope).filter((p) => scope.populationMode !== 'COMMON_STUDENTS' || commonFor(m.metric_code).has(p.student_id));
      const pIds = ps.map((p) => p.id);
      const validFacts = effectiveScoresForStudents(ctx, pIds, m.id);
      const valuesU = validFacts.map((f) => Number(f.points_u));
      const maxU = metricMaxU(m);
      for (const f of validFacts) if (f.source_ref_id) sourceSet.add(f.source_ref_id);
      const absentSet = new Set<string>();
      const notSelectedSet = new Set<string>();
      const conflictSet = new Set<string>();
      const pSet = new Set(pIds);
      for (const sf of factStatusRows) {
        if (!pSet.has(sf.participant_id) || sf.metric_id !== m.id) continue;
        if (sf.quality === 'CONFLICT') { conflictSet.add(sf.participant_id); continue; }
        if (sf.value_status === 'ABSENT') absentSet.add(sf.participant_id);
        if (sf.value_status === 'NOT_SELECTED') notSelectedSet.add(sf.participant_id);
      }
      for (const p of ps) {
        if (p.participation_state === 'ABSENT') absentSet.add(p.id);
        if (p.participation_state === 'NOT_SELECTED') notSelectedSet.add(p.id);
      }
      const agg = statsForPoints(valuesU, maxU, thresholds);
      items.push({
        metricId: m.id, metricCode: m.metric_code, displayName: m.display_name, subjectCode: m.subject_code ?? null,
        maxU, scoreBasis: m.score_basis, validCount: valuesU.length,
        knownAbsentCount: absentSet.size, notSelectedCount: notSelectedSet.size,
        conflictCount: conflictSet.size, expectedParticipantCount: ps.length,
        unverifiedCount: validFacts.filter((f) => f.quality === 'UNVERIFIED').length,
        meanU: agg.meanU, minU: agg.minU, maxValueU: agg.maxValueU, meanScoreRate: agg.meanScoreRate,
        stddevU: agg.stddevU, passRate: agg.passRate, excellentRate: agg.excellentRate, lowRate: agg.lowRate,
        histogram: agg.histogram, quantiles: agg.quantiles, thresholds: thObj,
        unit: 'point_u', rateUnit: 'percent', coverageNote: 'knownAbsentCount/notSelectedCount 按 participant 去重；真0计入有效分母',
        sourceRefIds: [...new Set(validFacts.map((f) => f.source_ref_id).filter(Boolean))]
      } as ClassStatsItem);
    }

    const trend: ClassStatsResult['trend'] = [];
    for (const item of primaryMetrics) {
      const common = scope.populationMode === 'COMMON_STUDENTS' ? commonFor(item.metricCode) : null;
      for (const exam of exams) {
        const m = findMetricInList(loadExamMetrics(ctx, exam.id), item.metricCode);
        if (!m) {
          trend.push({ examId: exam.id, examName: exam.name, examDate: exam.exam_date, metricCode: item.metricCode, meanU: null, validCount: 0, meanScoreRate: null, maxU: metricMaxU(m) });
          continue;
        }
        const ps = examParticipantsFiltered(ctx, exam.id, scope).filter((p) => !common || common.has(p.student_id));
        const facts = effectiveScoresForStudents(ctx, ps.map((p) => p.id), m.id);
        const values = facts.map((f) => Number(f.points_u));
        const meanU = values.length ? values.reduce((a, b) => a + b, 0) / values.length : null;
        const maxU = metricMaxU(m);
        trend.push({
          examId: exam.id, examName: exam.name, examDate: exam.exam_date, metricCode: m.metric_code,
          meanU, validCount: values.length, meanScoreRate: meanU !== null && maxU ? (meanU / maxU) * 100 : null, maxU,
          scoreBasis: m.score_basis
        } as ClassStatsResult['trend'][number]);
      }
    }

    const firstPs = examParticipantsFiltered(ctx, exams[0].id, scope);
    const lastPs = examParticipantsFiltered(ctx, exams[exams.length - 1].id, scope);
    const firstIds = new Set(firstPs.map((p) => p.student_id));
    const lastIds = new Set(lastPs.map((p) => p.student_id));
    let commonCount = 0;
    let previousOnlyCount = 0;
    let currentOnlyCount = 0;
    for (const id of firstIds) { if (lastIds.has(id)) commonCount++; else previousOnlyCount++; }
    for (const id of lastIds) if (!firstIds.has(id)) currentOnlyCount++;

    const warnings: string[] = [];
    if (items.some((it) => Number(it.unverifiedCount || 0) > 0)) warnings.push('部分有效成绩质量为 UNVERIFIED（未核对），统计包含这些值并已标注');
    return {
      classId, examId: primary.id, dataRevision, metricVersion: METRIC_VERSION, populationMode: scope.populationMode,
      memberChanges: { commonCount, currentOnlyCount, previousOnlyCount }, items, trend, thresholds: thObj,
      warnings, sourceRefIds: [...sourceSet], examIds: examIdsAll
    };
  });
}

export interface ClassTrendResult {
  series: Array<{ examId: string; examName: string; examDate: string; metricCode: string; meanU: number | null; meanScoreRate: number | null; validCount: number; rankScope?: ScopeType; maxU?: number | null; scoreBasis?: string }>;
  memberChanges: { commonCount: number; currentOnlyCount: number; previousOnlyCount: number };
  metricCode: string;
  populationMode: string;
  dataRevision: number;
  metricVersion: string;
  warnings: string[];
  sourceRefIds: string[];
}

export function getClassTrend(ctx: ServiceContext, input: {
  scope: AnalysisScope; metricCode?: string; rankScope?: ScopeType;
}): ClassTrendResult {
  if (!input?.scope) throw new AppError('INVALID_ARGUMENT', 'scope 必填');
  return cached(ctx, 'analysis.getClassTrend', input, () => {
    const scope = input.scope;
    const dataRevision = ctx.dbm.getDataRevision();
    const exams = resolveStatsExamList(ctx, scope);
    const defaultExam = exams.length ? exams[exams.length - 1] : undefined;
    const metricCode = input.metricCode || (defaultExam ? defaultMetricForExam(ctx, defaultExam.id)?.metric_code || '' : '');
    const common = metricCode && scope.populationMode === 'COMMON_STUDENTS' ? commonValidStudentIdsForExams(ctx, exams, metricCode, scope) : null;
    const series: ClassTrendResult['series'] = [];
    const sourceSet = new Set<string>();
    for (const exam of exams) {
      const m = metricCode ? findMetricInList(loadExamMetrics(ctx, exam.id), metricCode) : undefined;
      const ps = examParticipantsFiltered(ctx, exam.id, scope).filter((p) => !common || common.has(p.student_id));
      const facts = m ? effectiveScoresForStudents(ctx, ps.map((p) => p.id), m.id) : [];
      for (const f of facts) if (f.source_ref_id) sourceSet.add(f.source_ref_id);
      const values = facts.map((f) => Number(f.points_u));
      const meanU = values.length ? values.reduce((a, b) => a + b, 0) / values.length : null;
      const maxU = metricMaxU(m);
      series.push({
        examId: exam.id, examName: exam.name, examDate: exam.exam_date, metricCode: m?.metric_code || metricCode,
        meanU, meanScoreRate: meanU !== null && maxU ? (meanU / maxU) * 100 : null, validCount: values.length,
        maxU, ...(m ? { scoreBasis: m.score_basis } : {}), ...(input.rankScope ? { rankScope: input.rankScope } : {})
      });
    }
    const firstIds = new Set(exams.length ? examParticipantsFiltered(ctx, exams[0].id, scope).map((p) => p.student_id) : []);
    const lastIds = new Set(exams.length ? examParticipantsFiltered(ctx, exams[exams.length - 1].id, scope).map((p) => p.student_id) : []);
    let commonCount = 0; let currentOnlyCount = 0; let previousOnlyCount = 0;
    for (const id of firstIds) { if (lastIds.has(id)) commonCount++; else previousOnlyCount++; }
    for (const id of lastIds) if (!firstIds.has(id)) currentOnlyCount++;
    return {
      series, memberChanges: { commonCount, currentOnlyCount, previousOnlyCount }, metricCode,
      populationMode: scope.populationMode, dataRevision, metricVersion: METRIC_VERSION,
      warnings: !metricCode ? ['未指定 metricCode 且考试中无默认指标'] : [], sourceRefIds: [...sourceSet]
    };
  });
}

export interface CohortComparisonResult {
  examId: string | null;
  examIds: string[];
  items: Array<Row>;
  localItems: Array<Row>;
  hasExternalData: boolean;
  warnings: string[];
  dataRevision: number;
  metricVersion: string;
  sourceRefIds: string[];
}

function sourceMeanToU(valueNum: number | null, unit: string, maxU: number | null): number | null {
  if (valueNum === null || valueNum === undefined || !Number.isFinite(valueNum)) return null;
  if (unit === 'point_u') return valueNum;
  if (unit === 'point') return valueNum * POINTS_UNIT;
  if (unit === 'ratio' && maxU) return valueNum * maxU;
  return null;
}

export function getCohortComparison(ctx: ServiceContext, input: { scope: AnalysisScope; metrics?: string[] }): CohortComparisonResult {
  if (!input?.scope) throw new AppError('INVALID_ARGUMENT', 'scope 必填');
  return cached(ctx, 'analysis.getCohortComparison', input, () => {
    const scope = input.scope;
    const dataRevision = ctx.dbm.getDataRevision();
    const exams = resolveStatsExamList(ctx, scope);
    const examIds = exams.map((e) => e.id);
    const warnings: string[] = [];
    const items: Row[] = [];
    const localItems: Row[] = [];
    const sourceSet = new Set<string>();
    if (!exams.length) {
      return { examId: null, examIds: [], items: [], localItems: [], hasExternalData: false, warnings: ['范围内无考试，无学校来源统计可比较'], dataRevision, metricVersion: METRIC_VERSION, sourceRefIds: [] };
    }

    const meanKinds = new Set(['MEAN', 'MEAN_SCORE', 'MEAN_POINTS', 'SCORE_MEAN', 'AVERAGE', 'AVG', 'MEAN_SCORE_RATE', 'SCORE_RATE', 'RATIO', 'DIFFICULTY']);
    for (const exam of exams) {
      const metrics = loadExamMetrics(ctx, exam.id).filter((m) => {
        if (input.metrics?.length && !input.metrics.includes(m.id) && !input.metrics.includes(m.metric_code)) return false;
        if (scope.metricCodes?.length && !scope.metricCodes.includes(m.metric_code)) return false;
        if (scope.scoreBasis && m.score_basis !== scope.scoreBasis) return false;
        return true;
      });
      const gmRows = qall(ctx, `
        SELECT gm.*, c.scope_type, c.scope_label, c.population_key, c.selection_group AS cohort_selection_group,
          sm.metric_code AS gm_metric_code, sm.score_basis AS gm_score_basis, sm.max_u AS gm_max_u
        FROM group_metric gm JOIN exam_cohort c ON c.id=gm.cohort_id
        LEFT JOIN score_metric sm ON sm.id=gm.metric_id
        WHERE gm.exam_id=? AND gm.active=1 AND gm.question_id IS NULL
        ORDER BY c.scope_type ASC, c.scope_label ASC, gm.id ASC`, exam.id);

      for (const m of metrics) {
        const allPs = examParticipantsFiltered(ctx, exam.id, scope);
        const byClass = new Map<string, Row[]>();
        for (const p of allPs) {
          const cid = p.historical_class_id || '__NO_CLASS__';
          if (!byClass.has(cid)) byClass.set(cid, []);
          byClass.get(cid)!.push(p);
        }
        if (!byClass.size && scope.classIds?.length) for (const cid of scope.classIds) byClass.set(cid, []);
        const localByClass = new Map<string, { meanU: number | null; validCount: number; maxU: number | null; className: string; sourceRefIds: string[] }>();
        for (const [cid, ps] of byClass) {
          const facts = effectiveScoresForStudents(ctx, ps.map((p) => p.id), m.id);
          const vals = facts.map((f) => Number(f.points_u));
          const meanU = vals.length ? vals.reduce((a, b) => a + b, 0) / vals.length : null;
          const className = ps[0]?.historical_class_id
            ? (qget(ctx, 'SELECT name FROM class WHERE id=?', ps[0].historical_class_id)?.name || cid) : '未标注班级';
          const maxU = metricMaxU(m);
          const srefs = [...new Set(facts.map((f) => f.source_ref_id).filter(Boolean))] as string[];
          for (const sr of srefs) sourceSet.add(sr);
          localByClass.set(cid, { meanU, validCount: vals.length, maxU, className, sourceRefIds: srefs });
          localItems.push({
            examId: exam.id, metricId: m.id, metricCode: m.metric_code, displayName: m.display_name,
            classId: cid === '__NO_CLASS__' ? null : cid, className, sourceType: 'LOCAL_COMPUTED', scopeType: 'CLASS',
            meanU, valueU: meanU, valuePoints: meanU !== null ? meanU / POINTS_UNIT : null,
            meanScoreRate: meanU !== null && maxU ? (meanU / maxU) * 100 : null, unit: 'point_u', maxU,
            validCount: vals.length, scoreBasis: m.score_basis, reasons: ['由本地有效个人成绩实时计算（含真0，排除缺考与CONFLICT）'], sourceRefIds: srefs
          });
        }

        const external = gmRows.filter((g) => {
          if (g.scope_type !== 'SCHOOL') return false;
          const kind = String(g.metric_kind || '').toUpperCase();
          const isMeanUnit = ['point_u', 'point', 'ratio', 'DIFFICULTY'].includes(String(g.unit));
          if (!isMeanUnit && !meanKinds.has(kind)) return false;
          if (kind.includes('PASS_RATE') || kind.includes('LOW_RATE') || kind === 'STDDEV') return false;
          if (g.metric_id && g.metric_id !== m.id) return false;
          if (g.gm_metric_code && g.gm_metric_code !== m.metric_code) return false;
          if (g.gm_score_basis && g.gm_score_basis !== m.score_basis) return false;
          const th = typeof g.threshold_json === 'string' && g.threshold_json.startsWith('{') ? parseJson<Row>(g.threshold_json, {}) : {};
          if (th.metricCode && th.metricCode !== m.metric_code) return false;
          if (th.scoreBasis && th.scoreBasis !== m.score_basis) return false;
          if (scope.cohort?.scopeType && scope.cohort.scopeType !== 'SCHOOL') { /* local class still compares against school */ }
          return true;
        });

        for (const [cid, local] of localByClass) {
          for (const g of external) {
            const valueNum = g.value_num === null ? null : Number(g.value_num);
            const isDifficulty = String(g.metric_kind).toUpperCase() === 'DIFFICULTY' || g.unit === 'DIFFICULTY';
            const schoolMeanU = isDifficulty ? null : sourceMeanToU(valueNum, String(g.unit), local.maxU);
            const reasons: string[] = [];
            let gapU: number | null = null;
            if (isDifficulty) {
              reasons.push('源仅提供4位小数难度，不推算精确校均分差');
            } else if (g.unit === 'point_u' || g.unit === 'point') {
              if (local.meanU !== null && schoolMeanU !== null) {
                gapU = local.meanU - schoolMeanU;
                reasons.push('同次考试、同一指标与 scoreBasis、同为精确均分单位，班均分差=班均分-校均分');
              } else {
                reasons.push('班级或学校精确均分缺失，不能计算班校差');
              }
            } else if (g.unit === 'ratio') {
              reasons.push('来源为比例得分率（unit=ratio），可换算展示但不冒充精确均分点值计算班校差');
            } else {
              reasons.push(`来源单位 ${g.unit} 不属于精确均分单位，不计算精确校均分差`);
            }
            if (scope.cohort?.selectionGroup && g.cohort_selection_group && scope.cohort.selectionGroup !== g.cohort_selection_group) {
              reasons.push('排名/统计群体选科口径不一致，不视为同口径');
            }
            const srefs = [...new Set([...local.sourceRefIds, ...(g.source_ref_id ? [g.source_ref_id] : [])])];
            for (const sr of srefs) sourceSet.add(sr);
            items.push({
              examId: exam.id, metricId: m.id, metricCode: m.metric_code, displayName: m.display_name,
              classId: cid === '__NO_CLASS__' ? null : cid, className: local.className,
              scopeType: 'SCHOOL', cohortId: g.cohort_id, cohortLabel: g.scope_label,
              sourceType: 'SOURCE_GROUP_METRIC', classSourceType: 'LOCAL_COMPUTED', schoolSourceType: 'SOURCE_GROUP_METRIC',
              classMeanU: local.meanU, schoolMeanU, gapU, difficulty: isDifficulty ? valueNum : null,
              value: g.unit === 'point' ? valueNum : schoolMeanU, valueU: schoolMeanU, unit: g.unit,
              localUnit: 'point_u', gapUnit: 'point_u', validCount: g.valid_count ?? local.validCount,
              localValidCount: local.validCount, sourceValidCount: g.valid_count ?? null,
              scoreBasis: m.score_basis, comparability: gapU !== null ? 'COMPARABLE' : 'NOT_COMPARABLE',
              reasons, sourceRefIds: srefs, groupMetricId: g.id
            });
          }
        }
      }
    }
    if (!items.length) warnings.push('无同口径学校来源统计，不虚构横向对比');
    const first = exams[0];
    return {
      examId: first?.id || null, examIds, items, localItems, hasExternalData: items.length > 0, warnings,
      dataRevision, metricVersion: METRIC_VERSION, sourceRefIds: [...sourceSet]
    };
  });
}

const DEFAULT_ATTENTION_RULES: AttentionRule[] = [
  {
    id: 'rank-drop-15', name: '校排名明显下降（同口径）', enabled: true, metricFamily: 'RANK',
    baselineSelector: 'PREVIOUS_COMPARABLE', threshold: 15, direction: 'DECLINE', minComparables: 2, requireComparable: true, rankScope: 'SCHOOL'
  },
  {
    id: 'rate-drop', name: '得分率明显下降（同口径）', enabled: true, metricFamily: 'SCORE_RATE',
    baselineSelector: 'PREVIOUS_COMPARABLE', threshold: 5, direction: 'DECLINE', minComparables: 2, requireComparable: true
  },
  {
    id: 'type-low', name: '已确认基础题型持续低得分', enabled: true, metricFamily: 'ITEM_RATE',
    baselineSelector: 'PREVIOUS_COMPARABLE', threshold: 60, direction: 'BELOW', minComparables: 2, requireComparable: true
  }
];

function normalizeAttentionRule(raw: Row): AttentionRule | null {
  if (!raw || typeof raw !== 'object' || typeof raw.id !== 'string' || !raw.id.trim()) return null;
  const base = DEFAULT_ATTENTION_RULES.find((r) => r.id === raw.id) || {
    name: raw.id, enabled: true, metricFamily: 'SCORE_RATE', baselineSelector: 'PREVIOUS_COMPARABLE',
    threshold: 5, direction: 'DECLINE', minComparables: 2, requireComparable: true
  } as AttentionRule;
  const family = ['RANK', 'SCORE_RATE', 'POINTS', 'ITEM_RATE'].includes(raw.metricFamily) ? raw.metricFamily : base.metricFamily;
  const selector = ['PREVIOUS_COMPARABLE', 'ALL_PREVIOUS', 'FIRST_BASELINE'].includes(raw.baselineSelector) ? raw.baselineSelector : base.baselineSelector;
  const direction = ['DECLINE', 'BELOW'].includes(raw.direction) ? raw.direction : base.direction;
  return {
    id: raw.id.trim(), name: typeof raw.name === 'string' && raw.name.trim() ? raw.name : base.name,
    enabled: raw.enabled !== false, metricFamily: family, baselineSelector: selector,
    threshold: typeof raw.threshold === 'number' && Number.isFinite(raw.threshold) ? raw.threshold : base.threshold,
    direction, minComparables: Number.isInteger(raw.minComparables) && raw.minComparables >= 2 ? raw.minComparables : Math.max(2, base.minComparables),
    requireComparable: raw.requireComparable !== undefined ? Boolean(raw.requireComparable) : base.requireComparable,
    ...(safeScopeType(raw.rankScope) || base.rankScope ? { rankScope: safeScopeType(raw.rankScope) || base.rankScope } : {}),
    ...(typeof raw.scoreBasis === 'string' && raw.scoreBasis ? { scoreBasis: raw.scoreBasis } : base.scoreBasis ? { scoreBasis: base.scoreBasis } : {}),
    ...(typeof raw.subjectCode === 'string' && raw.subjectCode ? { subjectCode: raw.subjectCode } : {}),
    ...(typeof raw.tagId === 'string' && raw.tagId ? { tagId: raw.tagId } : {})
  };
}

export function getAttentionRules(ctx: ServiceContext): AttentionRule[] & { items: AttentionRule[] } {
  return cached(ctx, 'analysis.getAttentionRules', {}, () => {
    const raw = getSetting(ctx, 'attention.rules');
    const source = raw === null ? DEFAULT_ATTENTION_RULES : (Array.isArray(raw) ? raw : DEFAULT_ATTENTION_RULES);
    const rules = source
      .map((r) => normalizeAttentionRule(r as Row)).filter(Boolean) as AttentionRule[];
    // Non-enumerable convenience for callers expecting { items } without breaking array semantics.
    Object.defineProperty(rules, 'items', { value: rules, enumerable: false });
    return rules as AttentionRule[] & { items: AttentionRule[] };
  });
}

export function setAttentionRules(ctx: ServiceContext, input: { rules: AttentionRule[]; guard: WriteGuard }): { rules: AttentionRule[]; dataRevision: number } {
  if (!Array.isArray(input?.rules)) throw new AppError('INVALID_ARGUMENT', 'rules 必须是数组');
  const normalized = input.rules.map((r) => normalizeAttentionRule(r as unknown as Row));
  if (normalized.some((r) => !r)) throw new AppError('INVALID_ARGUMENT', '关注规则格式不合法');
  const ids = new Set<string>();
  for (const r of normalized) {
    if (ids.has(r!.id)) throw new AppError('INVALID_ARGUMENT', `规则 ID 重复：${r!.id}`);
    ids.add(r!.id);
  }
  if (!input.guard || !Number.isInteger(input.guard.expectedRevision)) throw new AppError('INVALID_ARGUMENT', '缺少 expectedRevision');
  const res = ctx.dbm.transact(input.guard.expectedRevision, 'MANUAL', input.guard.reason || '更新关注规则', (tx) => {
    const existing = tx.db.prepare('SELECT * FROM app_setting WHERE key=?').get('attention.rules') as Row | undefined;
    const ts = nowIso();
    const value = JSON.stringify(normalized);
    if (existing) {
      tx.updateRow('app_setting', 'attention.rules', { value_json: value, revision: tx.nextRevision, updated_at: ts });
      const after = tx.db.prepare('SELECT * FROM app_setting WHERE key=?').get('attention.rules');
      tx.record({ entityType: 'app_setting', entityId: 'attention.rules', operation: 'UPDATE', before: existing, after, beforeRevision: existing.revision });
    } else {
      const row = { key: 'attention.rules', value_json: value, revision: tx.nextRevision, created_at: ts, updated_at: ts };
      tx.insertRow('app_setting', row);
      tx.record({ entityType: 'app_setting', entityId: 'attention.rules', operation: 'INSERT', before: null, after: row });
    }
    return true;
  });
  if (res.changed) notifyMutation(ctx, res.dataRevision, '关注规则已更新');
  return { rules: normalized as AttentionRule[], dataRevision: res.dataRevision };
}
export const saveAttentionRules = setAttentionRules;

export interface AttentionOverrideInput {
  studentId: string; ruleId: string; mode: 'EXCLUDE' | 'INCLUDE' | 'RESET'; reason: string; guard: WriteGuard;
}

export function setAttentionOverride(ctx: ServiceContext, input: AttentionOverrideInput): { key: string; dataRevision: number; override: Row } {
  if (!input?.studentId || !input.ruleId || !['EXCLUDE', 'INCLUDE', 'RESET'].includes(input.mode)) throw new AppError('INVALID_ARGUMENT', '人工纳入/排除/恢复参数不合法');
  if (!input.reason || !input.reason.trim()) throw new AppError('INVALID_ARGUMENT', '人工纳入/排除/恢复必须填写原因');
  if (!qget(ctx, 'SELECT id FROM student WHERE id=?', input.studentId)) throw new AppError('NOT_FOUND', '学生不存在');
  if (!input.guard || !Number.isInteger(input.guard.expectedRevision)) throw new AppError('INVALID_ARGUMENT', '缺少 expectedRevision');
  const key = `${input.studentId}_${input.ruleId}`;
  const ts = nowIso();
  const modeLabel = input.mode === 'EXCLUDE' ? '排除' : input.mode === 'INCLUDE' ? '纳入' : '恢复自动判定';
  const override: Row = { mode: input.mode, reason: input.reason.trim(), updatedAt: ts };
  let storedBefore: Row | null = null;
  const res = ctx.dbm.transact(input.guard.expectedRevision, 'MANUAL', `关注信号${modeLabel}：${input.reason.trim()}`, (tx) => {
    const existing = tx.db.prepare('SELECT * FROM app_setting WHERE key=?').get('attention.overrides') as Row | undefined;
    const map = existing ? parseJson<Record<string, Row>>(existing.value_json, {}) : {};
    storedBefore = map[key] || null;
    if (input.mode === 'RESET') delete map[key];
    else map[key] = override;
    const valueJson = JSON.stringify(map);
    if (existing) {
      tx.updateRow('app_setting', 'attention.overrides', { value_json: valueJson, revision: tx.nextRevision, updated_at: ts });
      const after = tx.db.prepare('SELECT * FROM app_setting WHERE key=?').get('attention.overrides');
      tx.record({ entityType: 'app_setting', entityId: 'attention.overrides', operation: 'UPDATE', before: existing, after, beforeRevision: existing.revision });
    } else {
      const row = { key: 'attention.overrides', value_json: valueJson, revision: tx.nextRevision, created_at: ts, updated_at: ts };
      tx.insertRow('app_setting', row);
      tx.record({ entityType: 'app_setting', entityId: 'attention.overrides', operation: 'INSERT', before: null, after: row });
    }
    return true;
  });
  if (res.changed) notifyMutation(ctx, res.dataRevision, '关注信号人工配置已更新');
  return { key, dataRevision: res.dataRevision, override: { key, previous: storedBefore, current: input.mode === 'RESET' ? null : override, ...override } };
}

function readAttentionOverrides(ctx: ServiceContext): Record<string, { mode: 'EXCLUDE' | 'INCLUDE'; reason: string; updatedAt: string }> {
  const raw = getSetting(ctx, 'attention.overrides');
  return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, { mode: 'EXCLUDE' | 'INCLUDE'; reason: string; updatedAt: string }> : {};
}

interface RuleObservation {
  examId: string; examName: string; examDate: string; mv: MetricValue; metricCode: string; scoreBasis: string;
  maxU: number | null; rankScope?: ScopeType; cohort?: Row; sourceRefIds: string[]; tagVersion?: string; tagId?: string;
}

function metricForAttentionExam(ctx: ServiceContext, examId: string, rule: AttentionRule, resolvedCode?: string): Row | undefined {
  const ms = loadExamMetrics(ctx, examId);
  if (resolvedCode) return findMetricInList(ms, resolvedCode);
  let candidates = ms.filter((m) => !rule.subjectCode || m.subject_code === rule.subjectCode);
  if (rule.scoreBasis) candidates = candidates.filter((m) => m.score_basis === rule.scoreBasis);
  if (!rule.subjectCode) {
    const def = defaultMetricForExam(ctx, examId);
    return rule.scoreBasis && def?.score_basis !== rule.scoreBasis ? undefined : def;
  }
  candidates.sort((a, b) => (a.score_basis === 'RAW' ? 0 : 1) - (b.score_basis === 'RAW' ? 0 : 1) || String(a.metric_code).localeCompare(String(b.metric_code)));
  return candidates[0];
}

function buildScoreObservation(ctx: ServiceContext, participant: Row | undefined, exam: Row, metric: Row | undefined, rule: AttentionRule, rankScope?: ScopeType, popKeys?: string[]): RuleObservation | null {
  if (!participant || !metric) return null;
  if (rule.scoreBasis && metric.score_basis !== rule.scoreBasis) return null;
  const sf = qget(ctx, 'SELECT * FROM score_fact WHERE participant_id=? AND metric_id=? AND active=1', participant.id, metric.id);
  if (!sf || !isEffectiveFact(sf)) return null; // ABSENT / NOT_SELECTED / MISSING / CONFLICT never trigger
  const maxU = metricMaxU(metric);
  if (!maxU || maxU <= 0) return null; // 满分不明不触发退步规则
  const srcIds = sf.source_ref_id ? [sf.source_ref_id] : [];
  if (rule.metricFamily === 'RANK') {
    if (!rankScope) return null;
    const w = ['rf.score_fact_id=?', 'rf.active=1', "rf.status='VALID'", 'c.scope_type=?'];
    const params: unknown[] = [sf.id, rankScope];
    if (popKeys?.length) { w.push(`c.population_key IN (${inClause(popKeys)})`); params.push(...popKeys); }
    const ranks = qall(ctx, `
      SELECT rf.*, c.scope_type, c.scope_label, c.population_key, c.stream, c.selection_group, c.entity_ref, c.exam_id
      FROM rank_fact rf JOIN exam_cohort c ON c.id=rf.cohort_id WHERE ${w.join(' AND ')}
      ORDER BY CASE WHEN rf.origin='SOURCE' THEN 0 ELSE 1 END, c.population_key ASC, rf.id ASC`, ...params);
    const r = ranks[0];
    if (!r || !r.rank_value || r.rank_value < 1) return null;
    if (r.source_ref_id) srcIds.push(r.source_ref_id);
    const pop = populationInfo(ctx, metric.id, r.cohort_id);
    return {
      examId: exam.id, examName: exam.name, examDate: exam.exam_date,
      mv: rankMetric(r.rank_value, r.status, pop.validCount, srcIds), metricCode: metric.metric_code,
      scoreBasis: metric.score_basis, maxU, rankScope, cohort: r, sourceRefIds: [...new Set(srcIds)]
    };
  }
  const mv = rule.metricFamily === 'POINTS' ? pointsMetric(sf.points_u, 'VALID', srcIds) : scoreRateMetric(sf.points_u, maxU, 'VALID', srcIds);
  return {
    examId: exam.id, examName: exam.name, examDate: exam.exam_date, mv, metricCode: metric.metric_code,
    scoreBasis: metric.score_basis, maxU, sourceRefIds: [...new Set(srcIds)]
  };
}

function compareObservations(a: RuleObservation, b: RuleObservation, rule: AttentionRule, dataRevision: number): ComparisonResult {
  const mode = rule.metricFamily === 'RANK' ? 'RANK' : rule.metricFamily === 'POINTS' ? 'POINTS' : 'SCORE_RATE';
  return compareMetrics(a.mv, b.mv, {
    mode, metricCodeBase: a.metricCode, metricCodeCurrent: b.metricCode,
    scoreBasisBase: a.scoreBasis, scoreBasisCurrent: b.scoreBasis, maxUBase: a.maxU, maxUCurrent: b.maxU,
    scopeBase: safeScopeType(a.cohort?.scope_type) || a.rankScope || rule.rankScope,
    scopeCurrent: safeScopeType(b.cohort?.scope_type) || b.rankScope || rule.rankScope,
    populationSemanticBase: populationSemantic(a.cohort, { id: a.examId, name: a.examName }),
    populationSemanticCurrent: populationSemantic(b.cohort, { id: b.examId, name: b.examName }),
    selectionGroupBase: a.cohort?.selection_group ?? null, selectionGroupCurrent: b.cohort?.selection_group ?? null,
    validCountBase: a.mv.validCount ?? null, validCountCurrent: b.mv.validCount ?? null,
    countBasisBase: a.mv.validCount ? 'KNOWN' : 'UNKNOWN', countBasisCurrent: b.mv.validCount ? 'KNOWN' : 'UNKNOWN',
    dataRevision
  });
}

function comparisonAcceptable(c: ComparisonResult, requireComparable: boolean): boolean {
  return requireComparable ? c.comparability === 'COMPARABLE' : c.comparability !== 'NOT_COMPARABLE';
}

function findSegments<T>(slots: Array<T | null>): T[][] {
  const segments: T[][] = [];
  let cur: T[] = [];
  for (const s of slots) {
    if (s) cur.push(s);
    else if (cur.length) { segments.push(cur); cur = []; }
  }
  if (cur.length) segments.push(cur);
  return segments;
}

function itemObservationForTag(ctx: ServiceContext, participant: Row | undefined, exam: Row, tag: Row, _rule: AttentionRule): RuleObservation | null {
  if (!participant) return null;
  const questions = qall(ctx, `
    SELECT DISTINCT q.id, q.max_u FROM question q JOIN exam_subject es ON es.id=q.exam_subject_id
    JOIN question_tag qt ON qt.question_id=q.id AND qt.active=1 AND qt.status='CONFIRMED' AND qt.role='PRIMARY' AND qt.tag_id=?
    WHERE es.exam_id=? AND es.subject_code=? AND q.active=1 AND q.node_kind='LEAF' AND q.count_in_total=1
    ORDER BY q.display_order ASC, q.id ASC`, tag.id, exam.id, tag.subject_code);
  if (!questions.length) return null;
  const pIds = [participant.id];
  const facts = qall(ctx, `
    SELECT qs.*, q.max_u AS q_max_u FROM question_score qs JOIN question q ON q.id=qs.question_id
    WHERE qs.participant_id IN (${inClause(pIds)}) AND qs.active=1 AND qs.status='VALID' AND qs.quality<>'CONFLICT'
      AND qs.question_id IN (${inClause(questions.map((q) => q.id))})`, participant.id, ...questions.map((q) => q.id));
  const validFacts = facts.filter((f) => f.points_u !== null && f.q_max_u !== null && Number(f.q_max_u) > 0);
  if (!validFacts.length) return null;
  const observedMaxU = validFacts.reduce((s, f) => s + Number(f.q_max_u), 0);
  const observedScoreU = validFacts.reduce((s, f) => s + Number(f.points_u), 0);
  const expectedMaxU = questions.every((q) => q.max_u > 0) ? questions.reduce((s, q) => s + Number(q.max_u), 0) : null;
  const coverage = expectedMaxU ? observedMaxU / expectedMaxU : 0;
  if (coverage < 0.8) return null; // partial coverage cannot trigger a firm trend conclusion
  const srcIds = [...new Set(validFacts.map((f) => f.source_ref_id).filter(Boolean))] as string[];
  const mv: MetricValue = {
    metric: 'ITEM_RATE', value: observedScoreU / observedMaxU * 100, unit: 'percent', precision: 1, state: 'VALID',
    sourceRefIds: srcIds, numerator: observedScoreU, denominator: observedMaxU,
    reasons: [`已确认题型 ${tag.label}（${tag.code}，版本 ${tag.taxonomy_version}），coverage=${coverage.toFixed(3)}`]
  };
  return {
    examId: exam.id, examName: exam.name, examDate: exam.exam_date, mv, metricCode: `ITEM_RATE:${tag.code}`,
    scoreBasis: 'QUESTION_RAW', maxU: expectedMaxU, sourceRefIds: srcIds, tagVersion: String(tag.taxonomy_version), tagId: String(tag.id)
  };
}

function makeSignalFromObservations(
  student: Row, rule: AttentionRule, observations: RuleObservation[], explanationCore: string, dataRevision: number, manualReason?: string
): AttentionSignal {
  const examIds = observations.map((o) => o.examId);
  const sourceRefIds = [...new Set(observations.flatMap((o) => o.sourceRefIds))];
  const seed = `${rule.id}|${student.id}|${examIds.join(',')}|${dataRevision}`;
  const evidenceId = `ev_${crypto.createHash('sha256').update(seed).digest('hex').slice(0, 24)}`;
  const explanation = `${explanationCore}；阈值=${rule.threshold}${rule.metricFamily === 'RANK' ? '名' : rule.metricFamily === 'POINTS' ? '分' : '个百分点/百分比'}。数据规则提示，非人格评价。${manualReason ? `；教师手工纳入：${manualReason}` : ''}`;
  return {
    studentId: student.id, studentName: student.display_name, ruleId: rule.id, ruleName: rule.name,
    examIds, metricKey: observations[observations.length - 1]?.metricCode || rule.metricFamily,
    metricFamily: rule.metricFamily,
    ...(rule.metricFamily === 'ITEM_RATE' ? { tagId: String(observations[observations.length - 1]?.tagId || rule.tagId || '') } : {}),
    severity: 'REVIEW', measuredValues: observations.map((o) => o.mv), explanation,
    dataRevision, evidenceIds: [evidenceId], sourceRefIds
  };
}

function evaluateRuleForStudent(
  ctx: ServiceContext, student: Row, rule: AttentionRule, exams: Row[], rankScope: ScopeType | undefined, popKeys: string[] | undefined, dataRevision: number
): AttentionSignal | null {
  if (rule.metricFamily === 'ITEM_RATE') {
    const tags: Row[] = rule.tagId
      ? (qget(ctx, 'SELECT * FROM tag WHERE id=?', rule.tagId) ? [qget(ctx, 'SELECT * FROM tag WHERE id=?', rule.tagId)!] : [])
      : qall(ctx, `
        SELECT DISTINCT t.* FROM tag t JOIN question_tag qt ON qt.tag_id=t.id AND qt.active=1 AND qt.status='CONFIRMED' AND qt.role='PRIMARY'
        WHERE t.namespace='QUESTION_TYPE' ${rule.subjectCode ? 'AND t.subject_code=?' : ''}
        ORDER BY t.code ASC`, ...(rule.subjectCode ? [rule.subjectCode] : []));
    for (const tag of tags) {
      const obs = exams.map((exam) => {
        const p = qget(ctx, 'SELECT * FROM participant WHERE exam_id=? AND student_id=?', exam.id, student.id);
        return itemObservationForTag(ctx, p, exam, tag, rule);
      });
      const sig = evaluateObservationSlots(student, rule, obs, dataRevision, `${tag.label}（${tag.code}）`);
      if (sig) return sig;
    }
    return null;
  }

  // Resolve one consistent metric family target; comparison still verifies exact metric_code & scoreBasis.
  const referenceExam = exams[exams.length - 1];
  const refMetric = referenceExam ? metricForAttentionExam(ctx, referenceExam.id, rule) : undefined;
  const resolvedCode = refMetric?.metric_code;
  const effectiveRankScope = rule.rankScope || rankScope;
  const slots: Array<RuleObservation | null> = exams.map((exam) => {
    const p = qget(ctx, 'SELECT * FROM participant WHERE exam_id=? AND student_id=?', exam.id, student.id);
    const metric = metricForAttentionExam(ctx, exam.id, rule, resolvedCode);
    return buildScoreObservation(ctx, p, exam, metric, rule, effectiveRankScope, popKeys);
  });
  return evaluateObservationSlots(student, rule, slots, dataRevision, '');
}

function evaluateObservationSlots(
  student: Row, rule: AttentionRule, slots: Array<RuleObservation | null>, dataRevision: number, subjectLabel: string
): AttentionSignal | null {
  const segments = findSegments(slots).filter((seg) => seg.length >= Math.max(2, rule.minComparables));
  if (!segments.length) return null;
  const seg = segments[segments.length - 1]; // most recent contiguous comparable-data segment; absence breaks continuity

  if (rule.direction === 'BELOW') {
    const window = seg.slice(-rule.minComparables);
    const valuesOk = window.every((o) => o.mv.value !== null && o.mv.value < rule.threshold);
    let pairsOk = true;
    for (let i = 1; i < window.length; i++) {
      const cmp = compareObservations(window[i - 1], window[i], rule, dataRevision);
      if (!comparisonAcceptable(cmp, rule.requireComparable)) { pairsOk = false; break; }
    }
    if (!valuesOk || !pairsOk) return null;
    const valuesText = window.map((o) => `${o.examName} ${o.mv.value?.toFixed(1)}%`).join(' → ');
    return makeSignalFromObservations(student, rule, window, `${subjectLabel || rule.name}：连续 ${window.length} 次低于 ${rule.threshold}%（${valuesText}）`, dataRevision);
  }

  let chosen: RuleObservation[] = [];
  if (rule.baselineSelector === 'PREVIOUS_COMPARABLE') {
    const pair = [seg[seg.length - 2], seg[seg.length - 1]];
    const cmp = compareObservations(pair[0], pair[1], rule, dataRevision);
    if (!comparisonAcceptable(cmp, rule.requireComparable) || cmp.delta === null) return null;
    chosen = pair;
  } else {
    const base = seg[0];
    const last = seg[seg.length - 1];
    const cmp = compareObservations(base, last, rule, dataRevision);
    if (!comparisonAcceptable(cmp, rule.requireComparable) || cmp.delta === null) return null;
    chosen = rule.baselineSelector === 'ALL_PREVIOUS' ? seg : [base, last];
  }
  const base = chosen[0];
  const last = chosen[chosen.length - 1];
  const cmp = compareObservations(base, last, rule, dataRevision);
  if (!comparisonAcceptable(cmp, rule.requireComparable) || cmp.delta === null) return null;
  const threshold = rule.threshold;
  const hit = threshold > 0 ? cmp.delta <= -threshold + 1e-9 : cmp.delta < 0;
  if (!hit) return null;
  const fmtVal = (o: RuleObservation): string => rule.metricFamily === 'RANK' ? `${o.mv.value}名` : `${Number(o.mv.value).toFixed(1)}${rule.metricFamily === 'POINTS' ? '分' : '%'}`;
  const deltaText = rule.metricFamily === 'RANK'
    ? `名次下降 ${(last.mv.value! - base.mv.value!).toFixed(0)} 名`
    : `下降 ${Math.abs(cmp.delta).toFixed(2)} ${cmp.unit === 'pp' ? '个百分点' : '分'}`;
  const core = `${subjectLabel || rule.name}：${base.examName} ${fmtVal(base)} → ${last.examName} ${fmtVal(last)}，${deltaText}，达到退步阈值（${threshold}）`;
  return makeSignalFromObservations(student, rule, chosen, core, dataRevision);
}

export function getAttentionList(ctx: ServiceContext, input: {
  scope: AnalysisScope; ruleIds?: string[]; rules?: AttentionRule[]; page?: number; pageSize?: number; includeExcluded?: boolean;
}): PageResult<AttentionSignal> & { rulesUsed: AttentionRule[]; totalUnpaged: number; sourceRefIds: string[]; metricVersion: string; distinctStudentCount: number; activeTotal: number; excludedTotal: number } {
  if (!input?.scope) throw new AppError('INVALID_ARGUMENT', 'scope 必填');
  return cached(ctx, 'analysis.getAttentionList', input, () => {
    const scope = input.scope;
    const dataRevision = ctx.dbm.getDataRevision();
    const exams = listScopeExams(ctx, scope);
    const allRules = input.rules ? input.rules.map((r) => normalizeAttentionRule(r as unknown as Row)).filter(Boolean) as AttentionRule[] : getAttentionRules(ctx);
    const rules = allRules.filter((r) => r.enabled && (!input.ruleIds || input.ruleIds.includes(r.id)));
    const { page, pageSize, offset } = pageOf(input.page, input.pageSize);
    if (!exams.length || !rules.length) {
      return { items: [], total: 0, page, pageSize, dataRevision, rulesUsed: rules, totalUnpaged: 0, sourceRefIds: [], metricVersion: METRIC_VERSION, distinctStudentCount: 0, activeTotal: 0, excludedTotal: 0 };
    }
    const examIds = exams.map((e) => e.id);
    const w: string[] = [`p.exam_id IN (${inClause(examIds)})`];
    const params: unknown[] = [...examIds];
    if (scope.classIds?.length) { w.push(`p.historical_class_id IN (${inClause(scope.classIds)})`); params.push(...scope.classIds); }
    if (scope.studentIds?.length) { w.push(`p.student_id IN (${inClause(scope.studentIds)})`); params.push(...scope.studentIds); }
    const students = qall(ctx, `
      SELECT DISTINCT s.id, s.display_name FROM participant p JOIN student s ON s.id=p.student_id
      WHERE ${w.join(' AND ')} ORDER BY s.display_name ASC, s.id ASC`, ...params);
    const overrides = readAttentionOverrides(ctx);
    const rankScope = scope.cohort?.scopeType;
    const popKeys = scope.cohort?.populationKeys;
    const activeSignals: AttentionSignal[] = [];
    const excludedSignals: AttentionSignal[] = [];
    for (const st of students) {
      for (const rule of rules) {
        const key = `${st.id}_${rule.id}`;
        const ov = overrides[key];
        if (ov?.mode === 'EXCLUDE') {
          if (input.includeExcluded) {
            const autoSignal = evaluateRuleForStudent(ctx, st, rule, exams, rankScope, popKeys, dataRevision);
            const baseSig: AttentionSignal = autoSignal || {
              studentId: st.id, studentName: st.display_name, ruleId: rule.id, ruleName: rule.name,
              examIds: examIds.slice(-2), metricKey: rule.metricFamily, metricFamily: rule.metricFamily, severity: 'REVIEW',
              measuredValues: [{ metric: rule.metricFamily === 'RANK' ? 'RANK' : rule.metricFamily === 'POINTS' ? 'POINTS' : 'SCORE_RATE', value: null, unit: rule.metricFamily === 'RANK' ? 'rank' : rule.metricFamily === 'POINTS' ? 'point' : 'percent', precision: 1, state: 'MISSING', sourceRefIds: [], reasons: ['手工排除记录（当前规则未触发或已变化）'] }],
              explanation: `手工排除记录`, dataRevision,
              evidenceIds: [`ev_excl_${crypto.createHash('sha256').update(key + String(dataRevision)).digest('hex').slice(0, 20)}`], sourceRefIds: []
            };
            excludedSignals.push({
              ...baseSig, overrideMode: 'EXCLUDE', overrideReason: ov.reason,
              explanation: `${baseSig.explanation}；已被教师手工排除（原因：${ov.reason}），不纳入有效信号统计`
            });
          }
          continue;
        }
        let signal = evaluateRuleForStudent(ctx, st, rule, exams, rankScope, popKeys, dataRevision);
        if (ov?.mode === 'INCLUDE') {
          if (signal) {
            signal.explanation += `；教师手工纳入：${ov.reason}`;
          } else {
            const mv: MetricValue = { metric: rule.metricFamily === 'RANK' ? 'RANK' : rule.metricFamily === 'POINTS' ? 'POINTS' : 'SCORE_RATE', value: null, unit: rule.metricFamily === 'RANK' ? 'rank' : rule.metricFamily === 'POINTS' ? 'point' : 'percent', precision: 1, state: 'MISSING', sourceRefIds: [], reasons: ['未满足自动阈值，由教师手工纳入复核'] };
            signal = {
              studentId: st.id, studentName: st.display_name, ruleId: rule.id, ruleName: rule.name,
              examIds: examIds.slice(-2), metricKey: rule.metricFamily, metricFamily: rule.metricFamily, severity: 'REVIEW', measuredValues: [mv],
              explanation: `教师手工纳入：${ov.reason}。数据规则提示，非人格评价。`,
              dataRevision, evidenceIds: [`ev_manual_${crypto.createHash('sha256').update(key + String(dataRevision)).digest('hex').slice(0, 20)}`], sourceRefIds: []
            };
          }
          signal.overrideMode = 'INCLUDE';
          signal.overrideReason = ov.reason;
        }
        if (signal) activeSignals.push(signal);
      }
    }
    const sorter = (a: AttentionSignal, b: AttentionSignal) => a.ruleId.localeCompare(b.ruleId) || a.studentId.localeCompare(b.studentId);
    activeSignals.sort(sorter);
    excludedSignals.sort(sorter);
    const signals = input.includeExcluded ? [...activeSignals, ...excludedSignals] : activeSignals;
    const items = signals.slice(offset, offset + pageSize);
    const distinctStudentCount = new Set(activeSignals.map((s) => s.studentId)).size;
    return {
      items, total: signals.length, page, pageSize, dataRevision, rulesUsed: rules, totalUnpaged: signals.length,
      sourceRefIds: [...new Set(signals.flatMap((s) => s.sourceRefIds || []))], metricVersion: METRIC_VERSION,
      distinctStudentCount, activeTotal: activeSignals.length, excludedTotal: excludedSignals.length
    };
  });
}

export function getDashboard(ctx: ServiceContext, input: { scope: AnalysisScope; classId?: string; examId?: string }): DashboardDTO & Row {
  const scope = input?.scope || ({ examIds: [], populationMode: 'EXAM_PARTICIPANTS' } as AnalysisScope);
  return cached(ctx, 'analysis.getDashboard', { ...input, scope }, () => {
    const dataRevision = ctx.dbm.getDataRevision();
    const workspaceId = scope.workspaceId || ctx.dbm.workspaceId;
    const generatedAt = nowIso();
    const hasRow = qget(ctx, `
      SELECT COUNT(*) AS n FROM exam e WHERE e.status='ACTIVE'
        AND EXISTS (SELECT 1 FROM score_fact sf JOIN participant p ON p.id=sf.participant_id WHERE p.exam_id=e.id AND sf.active=1 AND sf.value_status='VALID' AND sf.quality<>'CONFLICT')`);
    if (!hasRow || Number(hasRow.n) === 0) {
      const hint = '暂无有效成绩数据，请先建班并导入名册/成绩';
      return {
        workspaceId, dataRevision, generatedAt, classId: input.classId || scope.classIds?.[0] || null, latestExamId: input.examId || null, baselineExamId: null,
        hasData: false,
        cards: [
          { key: 'validCount', label: '有效人数', value: null, unit: '人', hint, status: 'EMPTY', drillDown: '/import' },
          { key: 'meanScore', label: '平均分', value: null, unit: '分', hint, status: 'EMPTY', drillDown: '/class' },
          { key: 'meanScoreRate', label: '平均得分率', value: null, unit: '%', hint, status: 'EMPTY', drillDown: '/class' },
          { key: 'improveCount', label: '进步人数', value: null, unit: '人', hint, status: 'EMPTY', drillDown: '/compare' },
          { key: 'declineCount', label: '退步人数', value: null, unit: '人', hint, status: 'EMPTY', drillDown: '/compare' },
          { key: 'attentionCount', label: '关注信号数', value: null, unit: '条', hint, status: 'EMPTY', drillDown: '/followup' }
        ],
        trend: [], attention: { total: 0, items: [] },
        coverage: { overallPercent: null, complete: 0, partial: 0, missing: 0, ratio: null }
      };
    }

    const latestCandidates = qall(ctx, `
      SELECT DISTINCT e.* FROM exam e JOIN participant p ON p.exam_id=e.id
      WHERE e.status='ACTIVE' AND EXISTS (
        SELECT 1 FROM score_fact sf WHERE sf.participant_id=p.id AND sf.active=1 AND sf.value_status='VALID' AND sf.quality<>'CONFLICT'
      ) ORDER BY e.exam_date DESC, e.id DESC`);
    const classId: string | null = input.classId || scope.classIds?.[0] || latestCandidates[0] && (qget(ctx, `
      SELECT p.historical_class_id FROM participant p JOIN score_fact sf ON sf.participant_id=p.id AND sf.active=1
      WHERE p.exam_id=? AND sf.value_status='VALID' ORDER BY p.id ASC LIMIT 1`, latestCandidates[0].id)?.historical_class_id ?? null) || null;
    const examsForClass = latestCandidates.filter((e) => !classId || qget(ctx, `SELECT 1 FROM participant WHERE exam_id=? AND historical_class_id=? LIMIT 1`, e.id, classId));
    let latestExam: Row | undefined = input.examId ? getExamOrThrow(ctx, input.examId) : examsForClass[0];
    if (!latestExam) latestExam = examsForClass[0] || latestCandidates[0];
    const baselineExam = qall(ctx, `
      SELECT DISTINCT e.* FROM exam e JOIN participant p ON p.exam_id=e.id
      WHERE e.status='ACTIVE' AND e.id<>? AND (e.exam_date<? OR (e.exam_date=? AND e.id<?))
        AND EXISTS (SELECT 1 FROM score_fact sf WHERE sf.participant_id=p.id AND sf.active=1 AND sf.value_status='VALID' AND sf.quality<>'CONFLICT')
        ${classId ? 'AND p.historical_class_id=?' : ''}
      ORDER BY e.exam_date DESC, e.id DESC LIMIT 1`,
      ...(classId ? [latestExam.id, latestExam.exam_date, latestExam.exam_date, latestExam.id, classId] : [latestExam.id, latestExam.exam_date, latestExam.exam_date, latestExam.id]))[0];

    const scopeForClass: AnalysisScope = {
      ...scope, classIds: classId ? [classId] : scope.classIds, examIds: [latestExam.id], populationMode: 'EXAM_PARTICIPANTS'
    };
    const stats = getClassStats(ctx, { scope: scopeForClass });
    const primaryItem = stats.items.find((i) => i.metricCode.startsWith('total:') && i.validCount > 0)
      || stats.items.find((i) => i.validCount > 0) || stats.items[0];

    let improveCount: number | null = null;
    let declineCount: number | null = null;
    // Score-rate/points delta comparability requires a known max score; if default total lacks max_u, pick a metric with confirmed max score.
    const cmpMetricItem = (primaryItem?.maxU && Number(primaryItem.maxU) > 0)
      ? primaryItem
      : (stats.items.find((i) => i.maxU && Number(i.maxU) > 0 && i.validCount > 0) || primaryItem);
    const canCompareRate = Boolean(cmpMetricItem?.maxU && Number(cmpMetricItem.maxU) > 0);
    let compareKey = cmpMetricItem ? `${cmpMetricItem.metricCode}:${canCompareRate ? 'SCORE_RATE' : 'POINTS'}` : 'POINTS';
    if (baselineExam && cmpMetricItem) {
      const baseCompareScope: AnalysisScope = {
        ...scopeForClass, examIds: [baselineExam.id, latestExam.id], populationMode: 'COMMON_STUDENTS'
      };
      const imp = compareExams(ctx, { baselineExamId: baselineExam.id, currentExamId: latestExam.id, scope: baseCompareScope, metricKeys: [compareKey], directionFilter: 'IMPROVE', page: 1, pageSize: 1 });
      const dec = compareExams(ctx, { baselineExamId: baselineExam.id, currentExamId: latestExam.id, scope: baseCompareScope, metricKeys: [compareKey], directionFilter: 'DECLINE', page: 1, pageSize: 1 });
      improveCount = imp.total;
      declineCount = dec.total;
      compareKey = imp.metricKeys[0] || compareKey;
    }

    const recentForAttention = qall(ctx, `
      SELECT DISTINCT e.* FROM exam e JOIN participant p ON p.exam_id=e.id
      WHERE e.exam_date<=? ${classId ? 'AND p.historical_class_id=?' : ''}
      ORDER BY e.exam_date ASC, e.id ASC`, ...(classId ? [latestExam.exam_date, classId] : [latestExam.exam_date])).slice(-5);
    const attentionScope: AnalysisScope = {
      ...scope, classIds: classId ? [classId] : scope.classIds, examIds: recentForAttention.map((e) => e.id), populationMode: 'EXAM_PARTICIPANTS'
    };
    const attentionRes = getAttentionList(ctx, { scope: attentionScope, page: 1, pageSize: 200 });

    // Coverage of scores and ranks per exam subject based on real facts only.
    const expectedParticipants = classId
      ? Number(qget(ctx, 'SELECT COUNT(*) AS n FROM participant WHERE exam_id=? AND historical_class_id=?', latestExam.id, classId)?.n || 0)
      : Number(qget(ctx, 'SELECT COUNT(*) AS n FROM participant WHERE exam_id=?', latestExam.id)?.n || 0);
    const subjects = qall(ctx, 'SELECT * FROM exam_subject WHERE exam_id=? AND status=? ORDER BY subject_code ASC', latestExam.id, 'ACTIVE');
    let complete = 0; let partial = 0; let missing = 0; let covAvailableSum = 0; let covExpectedSum = 0;
    for (const es of subjects) {
      for (const kind of ['SCORE', 'RANK'] as const) {
        const expected = expectedParticipants;
        if (expected <= 0) continue;
        const sql = kind === 'SCORE'
          ? `SELECT COUNT(DISTINCT sf.participant_id) AS n FROM score_fact sf JOIN participant p ON p.id=sf.participant_id
             WHERE sf.active=1 AND sf.value_status='VALID' AND sf.quality<>'CONFLICT' AND sf.participant_id IN (SELECT id FROM participant WHERE exam_id=?${classId ? ' AND historical_class_id=?' : ''})
             AND sf.metric_id IN (SELECT id FROM score_metric WHERE exam_subject_id=?)`
          : `SELECT COUNT(DISTINCT rf.score_fact_id) AS n FROM rank_fact rf JOIN score_fact sf ON sf.id=rf.score_fact_id
             WHERE rf.active=1 AND rf.status='VALID' AND sf.participant_id IN (SELECT id FROM participant WHERE exam_id=?${classId ? ' AND historical_class_id=?' : ''})
             AND sf.metric_id IN (SELECT id FROM score_metric WHERE exam_subject_id=?)`;
        const n = Number(qget(ctx, sql, ...(classId ? [latestExam.id, classId, es.id] : [latestExam.id, es.id]))?.n || 0);
        covAvailableSum += Math.min(expected, n); covExpectedSum += expected;
        if (n >= expected) complete++; else if (n > 0) partial++; else missing++;
      }
    }
    const overallPercent = covExpectedSum ? (covAvailableSum / covExpectedSum) * 100 : null;

    const trendExamRows = qall(ctx, `
      SELECT DISTINCT e.* FROM exam e JOIN participant p ON p.exam_id=e.id
      WHERE e.exam_date<=? ${classId ? 'AND p.historical_class_id=?' : ''}
      ORDER BY e.exam_date ASC, e.id ASC`, ...(classId ? [latestExam.exam_date, classId] : [latestExam.exam_date])).slice(-8);
    const classTrend = primaryItem ? getClassTrend(ctx, {
      scope: { ...scopeForClass, examIds: trendExamRows.map((e) => e.id) }, metricCode: primaryItem.metricCode
    }) : null;
    const trend = trendExamRows.map((e) => {
      const pt = classTrend?.series.find((s) => s.examId === e.id);
      return { examId: e.id, examName: e.name, examDate: e.exam_date, meanRate: pt?.meanScoreRate ?? null, meanPoints: pt?.meanU !== null && pt?.meanU !== undefined ? pt.meanU / POINTS_UNIT : null, validCount: pt?.validCount || 0 };
    });

    const className = classId ? (qget(ctx, 'SELECT name FROM class WHERE id=?', classId)?.name || classId) : '全部班级';
    const metricLabel = primaryItem ? `${primaryItem.displayName}（${primaryItem.scoreBasis}）` : '默认指标';
    const validHint = `${className}·${latestExam.name}（${latestExam.exam_date}），${metricLabel}，真0计入分母、缺考排除，有效人数=${primaryItem?.validCount ?? 0}`;
    const cmpHint = baselineExam ? `${className} 基线 ${baselineExam.name} → 当前 ${latestExam.name}，共同学生口径，指标 ${cmpMetricItem?.displayName || ''} ${canCompareRate ? '得分率' : '分数（满分未知不按得分率比较）'}` : '缺少前一可比考试，暂不能计算进退步人数';
    const compareUrl = baselineExam ? `/compare?baselineExamId=${encodeURIComponent(baselineExam.id)}&currentExamId=${encodeURIComponent(latestExam.id)}${classId ? `&classId=${encodeURIComponent(classId)}` : ''}&metricKeys=${encodeURIComponent(compareKey)}` : '/compare';

    const cards: DashboardDTO['cards'] = [
      { key: 'validCount', label: '有效人数', value: primaryItem?.validCount ?? null, unit: '人', hint: validHint, status: primaryItem && primaryItem.validCount > 0 ? 'OK' : 'WARN', drillDown: `/class?examId=${encodeURIComponent(latestExam.id)}${classId ? `&classId=${encodeURIComponent(classId)}` : ''}` },
      { key: 'meanScore', label: '平均分', value: primaryItem && primaryItem.meanU !== null ? primaryItem.meanU / POINTS_UNIT : null, unit: '分', hint: `${validHint}，满分 ${primaryItem?.maxU ? primaryItem.maxU / POINTS_UNIT : '未知'} 分`, status: primaryItem?.meanU !== null && primaryItem ? 'OK' : 'EMPTY', drillDown: `/class?examId=${encodeURIComponent(latestExam.id)}${classId ? `&classId=${encodeURIComponent(classId)}` : ''}` },
      { key: 'meanScoreRate', label: '平均得分率', value: primaryItem?.meanScoreRate ?? null, unit: '%', hint: `${validHint}，按有效满分折算得分率（0-100%）`, status: primaryItem?.meanScoreRate !== null && primaryItem ? 'OK' : 'WARN', drillDown: `/class?examId=${encodeURIComponent(latestExam.id)}${classId ? `&classId=${encodeURIComponent(classId)}` : ''}` },
      { key: 'improveCount', label: '进步人数', value: improveCount, unit: '人', hint: cmpHint, status: improveCount !== null ? 'OK' : 'EMPTY', drillDown: `${compareUrl}&directionFilter=IMPROVE` },
      { key: 'declineCount', label: '退步人数', value: declineCount, unit: '人', hint: cmpHint, status: declineCount !== null ? 'OK' : 'EMPTY', drillDown: `${compareUrl}&directionFilter=DECLINE` },
      { key: 'attentionCount', label: '关注信号数', value: attentionRes.activeTotal, unit: '条', hint: `${className} 最近 ${recentForAttention.length} 次考试确定性规则复核信号 ${attentionRes.activeTotal} 条 / ${attentionRes.distinctStudentCount} 人（与首页信号列表同源，非人格评价）`, status: attentionRes.activeTotal ? 'WARN' : 'OK', drillDown: `/dashboard?focus=attention&examId=${encodeURIComponent(latestExam.id)}${classId ? `&classId=${encodeURIComponent(classId)}` : ''}` },
      { key: 'coveragePercent', label: '分数/排名覆盖率', value: overallPercent, unit: '%', hint: `${latestExam.name} 各科分数与排名有效覆盖项汇总，分母为参评 participant 记录数 ${expectedParticipants}`, status: overallPercent === null ? 'EMPTY' : overallPercent >= 100 ? 'OK' : 'WARN', drillDown: `/data?examId=${encodeURIComponent(latestExam.id)}` }
    ];

    return {
      workspaceId, dataRevision, generatedAt, classId, latestExamId: latestExam.id, baselineExamId: baselineExam?.id || null,
      cards, trend,
      attention: { total: attentionRes.activeTotal, items: attentionRes.items, distinctStudentCount: attentionRes.distinctStudentCount },
      coverage: { overallPercent, complete, partial, missing, ratio: overallPercent === null ? null : overallPercent / 100 },
      hasData: true, metricVersion: METRIC_VERSION, latestExamName: latestExam.name, baselineExamName: baselineExam?.name || null
    };
  });
}

function sourceDtoFromRow(r: Row): SourceRefDto {
  const locator = parseJson<Record<string, unknown>>(r.locator_json, {});
  return {
    id: r.id, importFileId: r.import_file_id ?? null,
    fileDisplayName: r.file_display_name ?? null, fileSha256: r.file_sha256 ?? null,
    sheetName: r.sheet_name ?? null, cellRange: r.cell_range ?? null,
    rowNumber: r.row_number ?? null, columnLabel: r.column_label ?? null,
    sourceKind: r.source_kind, locator, description: r.description ?? null
  };
}

export function getSourceEvidence(ctx: ServiceContext, input: { sourceRefId: string }): SourceRefDto & Row {
  if (!input?.sourceRefId) throw new AppError('INVALID_ARGUMENT', 'sourceRefId 不能为空');
  return cached(ctx, 'analysis.getSourceEvidence', input.sourceRefId, () => {
    const baseSql = `
      SELECT sr.*, im.display_name AS file_display_name, im.sha256 AS file_sha256
      FROM source_ref sr LEFT JOIN import_file im ON im.id=sr.import_file_id`;
    const rootRow = qget(ctx, `${baseSql} WHERE sr.id=?`, input.sourceRefId);
    if (!rootRow) throw new AppError('NOT_FOUND', `来源记录不存在：${input.sourceRefId}`);

    const linkedNodes = (id: string): Array<{ direction: 'parent' | 'child'; relation: string; row: Row }> => {
      const parents = qall(ctx, `${baseSql} JOIN source_ref_link l ON l.parent_ref_id=sr.id WHERE l.child_ref_id=? ORDER BY l.relation, sr.id`, id)
        .map((row) => ({ direction: 'parent' as const, relation: String(row.relation || ''), row }));
      const children = qall(ctx, `${baseSql} JOIN source_ref_link l ON l.child_ref_id=sr.id WHERE l.parent_ref_id=? ORDER BY l.relation, sr.id`, id)
        .map((row) => ({ direction: 'child' as const, relation: String(row.relation || ''), row }));
      return [...parents, ...children];
    };
    const build = (row: Row, depth: number, path: Set<string>): SourceRefDto => {
      const dto = sourceDtoFromRow(row);
      if (depth >= 5) { dto.links = []; return dto; }
      const nextPath = new Set(path);
      nextPath.add(row.id);
      const links: NonNullable<SourceRefDto['links']> = [];
      for (const link of linkedNodes(row.id)) {
        if (nextPath.has(link.row.id)) continue; // cycle guard per branch
        const childDto = build(link.row, depth + 1, nextPath);
        links.push({ direction: link.direction, relation: link.relation, ref: childDto });
      }
      dto.links = links;
      return dto;
    };
    const root = build(rootRow, 0, new Set());
    // Flat de-duplicated neighborhood for clients that prefer flat link lists.
    const flatMap = new Map<string, SourceRefDto>();
    const queue: Array<{ row: Row; depth: number; path: Set<string> }> = [{ row: rootRow, depth: 0, path: new Set([rootRow.id]) }];
    while (queue.length) {
      const cur = queue.shift()!;
      if (cur.depth >= 5) continue;
      for (const l of linkedNodes(cur.row.id)) {
        if (cur.path.has(l.row.id)) continue;
        if (!flatMap.has(l.row.id)) flatMap.set(l.row.id, { ...sourceDtoFromRow(l.row), links: [] });
        const p = new Set(cur.path); p.add(l.row.id);
        queue.push({ row: l.row, depth: cur.depth + 1, path: p });
      }
    }
    const plainRoot = sourceDtoFromRow(rootRow);
    plainRoot.links = root.links;
    return {
      ...plainRoot, links: root.links, flatLinks: [...flatMap.values()],
      fileName: plainRoot.fileDisplayName, sha256: plainRoot.fileSha256, sheet: plainRoot.sheetName,
      cell_range: plainRoot.cellRange, row_number: plainRoot.rowNumber, column_label: plainRoot.columnLabel,
      source_kind: plainRoot.sourceKind, sourceRef: plainRoot, item: plainRoot, dataRevision: ctx.dbm.getDataRevision()
    };
  });
}

export function getDataQuality(ctx: ServiceContext, input: { examId: string; subjectCode?: string }): Row & { dataRevision: number } {
  if (!input?.examId) throw new AppError('INVALID_ARGUMENT', 'examId 必填');
  return cached(ctx, 'analysis.getDataQuality', input, () => {
    const exam = getExamOrThrow(ctx, input.examId);
    if (input.subjectCode) {
      const es = qget(ctx, 'SELECT id FROM exam_subject WHERE exam_id=? AND subject_code=?', input.examId, input.subjectCode);
      if (!es) throw new AppError('NOT_FOUND', `该考试无学科 ${input.subjectCode}`);
    }
    const dataRevision = ctx.dbm.getDataRevision();
    const participantCount = Number(qget(ctx, 'SELECT COUNT(DISTINCT id) AS n FROM participant WHERE exam_id=?', input.examId)?.n || 0);
    const metricWhere = ['sm.exam_id=?'];
    const metricParams: unknown[] = [input.examId];
    if (input.subjectCode) { metricWhere.push('es.subject_code=?'); metricParams.push(input.subjectCode); }
    const metrics = qall(ctx, `
      SELECT sm.*, es.subject_code, es.max_raw_u AS subject_max_raw_u FROM score_metric sm
      LEFT JOIN exam_subject es ON es.id=sm.exam_subject_id WHERE ${metricWhere.join(' AND ')}`, ...metricParams);
    const metricIds = metrics.map((m) => m.id);
    const metricMap = new Map(metrics.map((m) => [m.id, m]));

    const factRows = metricIds.length ? qall(ctx, `
      SELECT sf.*, p.student_id FROM score_fact sf JOIN participant p ON p.id=sf.participant_id
      WHERE sf.active=1 AND sf.metric_id IN (${inClause(metricIds)})`, ...metricIds) : [];

    const distinctCount = (pred: (r: Row) => boolean): number => new Set(factRows.filter(pred).map((r) => r.participant_id)).size;
    const effectiveScoreCount = distinctCount((r) => isEffectiveFact(r));
    const absentScoreParticipants = distinctCount((r) => r.value_status === 'ABSENT' && r.quality !== 'CONFLICT');
    const participantAbsentCount = Number(qget(ctx, 'SELECT COUNT(DISTINCT id) AS n FROM participant WHERE exam_id=? AND participation_state=\'ABSENT\'', input.examId)?.n || 0);
    const absentCount = Math.max(absentScoreParticipants, participantAbsentCount);
    const notSelectedCount = Math.max(
      distinctCount((r) => r.value_status === 'NOT_SELECTED' && r.quality !== 'CONFLICT'),
      Number(qget(ctx, 'SELECT COUNT(DISTINCT id) AS n FROM participant WHERE exam_id=? AND participation_state=\'NOT_SELECTED\'', input.examId)?.n || 0)
    );
    const zeroScoreCount = distinctCount((r) => isEffectiveFact(r) && Number(r.points_u) === 0);
    const basisUnconfirmedCount = distinctCount((r) => isEffectiveFact(r) && (r.metric_id && metricMap.get(r.metric_id)?.score_basis === 'OTHER' || (metricMaxU(metricMap.get(r.metric_id)) === null)));
    const conflictCount = distinctCount((r) => r.quality === 'CONFLICT');
    const unverifiedCount = distinctCount((r) => r.quality === 'UNVERIFIED' && r.value_status === 'VALID');

    const esIds = metrics.map((m) => m.exam_subject_id).filter(Boolean);
    const allEsIds = input.subjectCode
      ? esIds
      : qall(ctx, 'SELECT id FROM exam_subject WHERE exam_id=?', input.examId).map((e) => e.id);
    const esFilterIds = [...new Set([...esIds, ...allEsIds])];
    const reconRows = esFilterIds.length ? qall(ctx, `
      SELECT qr.state, COUNT(DISTINCT qr.participant_id) AS n FROM question_reconcile qr
      WHERE qr.exam_subject_id IN (${inClause(esFilterIds)}) GROUP BY qr.state`, ...esFilterIds) : [];
    const reconCount = (state: string): number => Number(reconRows.find((r) => r.state === state)?.n || 0);
    const questionMismatchCount = reconCount('MISMATCH');
    const questionIncompleteCount = reconCount('INCOMPLETE');

    // Only count UNRESOLVED issues from COMMITTED batches. import_issue also stores resolutionLog history
    // (rows with resolved_at set); those were already resolved before commit and must not be reported as active BLOCKERs.
    const importIssueSummary = qall(ctx, `
      SELECT ii.severity, ii.code, COUNT(*) AS count FROM import_issue ii
      JOIN import_batch ib ON ib.id=ii.batch_id
      WHERE ib.exam_id=? AND ib.state='COMMITTED' AND ii.resolved_at IS NULL GROUP BY ii.severity, ii.code ORDER BY ii.severity ASC, ii.code ASC`, input.examId);

    let availableMetrics = 0;
    for (const m of metrics) {
      const has = qget(ctx, "SELECT 1 FROM score_fact WHERE metric_id=? AND active=1 AND value_status='VALID' AND quality<>'CONFLICT' LIMIT 1", m.id);
      if (has) availableMetrics++;
    }
    const totalMetrics = metrics.length;

    const issues: Array<{ severity: 'BLOCKER' | 'WARNING' | 'INFO'; code: string; count: number; message: string }> = [];
    const pushIssue = (severity: 'BLOCKER' | 'WARNING' | 'INFO', code: string, count: number, message: string) => {
      if (count > 0) issues.push({ severity, code, count, message });
    };
    pushIssue('BLOCKER', 'SCORE_CONFLICT', conflictCount, '存在质量为 CONFLICT 的成绩记录（按去重 participant 计），默认不进入分析结论');
    pushIssue('BLOCKER', 'QUESTION_MISMATCH', questionMismatchCount, '逐题合计与官方原始分不一致的人数（question_reconcile=MISMATCH）');
    pushIssue('WARNING', 'QUESTION_INCOMPLETE', questionIncompleteCount, '计分叶题未完整覆盖的人数（question_reconcile=INCOMPLETE）');
    pushIssue('WARNING', 'SCORE_UNVERIFIED', unverifiedCount, '有效但尚未核对（UNVERIFIED）的成绩人数，可展示但须标明未核对');
    pushIssue('WARNING', 'BASIS_UNCONFIRMED', basisUnconfirmedCount, '计分口径 OTHER 或满分不明的有效成绩人数');
    pushIssue('INFO', 'PARTICIPANT_ABSENT', absentCount, '已知缺考人数（去重 participant，不计入均分有效分母）');
    pushIssue('INFO', 'NOT_SELECTED', notSelectedCount, '未选考人数（去重 participant，不计入均分有效分母）');
    for (const im of importIssueSummary) {
      pushIssue(im.severity, `IMPORT_${im.code}`, Number(im.count), `导入批次问题 ${im.code}（${im.severity}）`);
    }

    return {
      examId: exam.id, examName: exam.name, subjectCode: input.subjectCode ?? null,
      participantCount, effectiveScoreCount, absentCount, notSelectedCount, zeroScoreCount,
      basisUnconfirmedCount, conflictCount, unverifiedCount, questionMismatchCount, questionIncompleteCount,
      importIssueSummary,
      coverageSummary: { availableMetrics, totalMetrics },
      issues,
      unitNote: 'participantCount/effectiveScoreCount/absentCount/notSelectedCount/zeroScoreCount/basisUnconfirmedCount/conflictCount/unverifiedCount 均按去重 participant_id 统计人数；effectiveScoreCount 表示至少有1个有效指标成绩的人数，不等同于成绩条数',
      dataRevision, metricVersion: METRIC_VERSION
    };
  });
}

