import { METRIC_VERSION, POINTS_UNIT, type Issue } from '../contracts/common';
import type { ComparisonResult, MetricValue } from '../contracts/analysis';
import type { ScopeType, ValueStatus } from '../contracts/domain';

export function isValidScore(pointsU: number | null | undefined, status?: ValueStatus): boolean {
  return (status === undefined || status === 'VALID') && typeof pointsU === 'number' && Number.isFinite(pointsU) && pointsU >= 0;
}

export function formatNumberExact(n: number, precision = 1): string {
  return Number(n.toFixed(precision)).toString();
}

export function pointsMetric(pointsU: number | null | undefined, valueStatus: ValueStatus = 'VALID', sourceRefIds: string[] = []): MetricValue {
  if (!isValidScore(pointsU, valueStatus)) {
    return { metric: 'POINTS', value: null, unit: 'point', precision: 2, state: valueStatus === 'PENDING' ? 'UNVERIFIED' : 'MISSING', sourceRefIds, reasons: [`成绩状态为 ${valueStatus}，不作为有效分数`] };
  }
  return { metric: 'POINTS', value: pointsU! / POINTS_UNIT, unit: 'point', precision: 2, state: 'VALID', sourceRefIds, reasons: [] };
}

export function scoreRateMetric(pointsU: number | null | undefined, maxU: number | null | undefined, valueStatus: ValueStatus = 'VALID', sourceRefIds: string[] = []): MetricValue {
  if (!isValidScore(pointsU, valueStatus)) {
    return { metric: 'SCORE_RATE', value: null, unit: 'percent', precision: 1, state: 'MISSING', sourceRefIds, reasons: [`成绩状态 ${valueStatus} 不参与得分率`] };
  }
  if (!maxU || maxU <= 0) {
    return { metric: 'SCORE_RATE', value: null, unit: 'percent', precision: 1, state: 'INSUFFICIENT', sourceRefIds, reasons: ['满分未知或未确认，不能计算得分率'] };
  }
  return { metric: 'SCORE_RATE', value: (pointsU! / maxU) * 100, unit: 'percent', precision: 1, state: 'VALID', numerator: pointsU!, denominator: maxU, sourceRefIds, reasons: [] };
}

export function rankMetric(rank: number | null | undefined, status = 'VALID', validCount?: number | null, sourceRefIds: string[] = []): MetricValue {
  if (status !== 'VALID' || rank === null || rank === undefined || rank < 1) {
    return { metric: 'RANK', value: null, unit: 'rank', precision: 0, state: 'MISSING', sourceRefIds, reasons: ['名次缺失或不适用'] };
  }
  return {
    metric: 'RANK', value: rank, unit: 'rank', precision: 0, state: 'VALID', sourceRefIds,
    validCount: validCount ?? undefined,
    reasons: validCount ? [] : ['参考人数未知，名次不可换算百分位']
  };
}

export function rankShareMetric(rank: number | null | undefined, validCount: number | null | undefined, rankStatus = 'VALID', countBasis = 'SOURCE', sourceRefIds: string[] = []): MetricValue {
  if (rankStatus !== 'VALID' || !rank || rank < 1) {
    return { metric: 'RANK_SHARE', value: null, unit: 'percent', precision: 1, state: 'MISSING', sourceRefIds, reasons: ['名次无效，不能计算相对位置'] };
  }
  if (!validCount || validCount <= 0 || countBasis === 'UNKNOWN') {
    return { metric: 'RANK_SHARE', value: null, unit: 'percent', precision: 1, state: 'INSUFFICIENT', validCount: validCount ?? undefined, sourceRefIds, reasons: ['参考总人数未知，禁止计算百分位'] };
  }
  return { metric: 'RANK_SHARE', value: (rank / validCount) * 100, unit: 'percent', precision: 1, state: 'VALID', validCount, denominator: validCount, sourceRefIds, reasons: [] };
}

export function meanMetric(validPointsU: number[], sourceRefIds: string[] = []): MetricValue {
  if (!validPointsU.length) return { metric: 'MEAN', value: null, unit: 'point', precision: 2, state: 'MISSING', validCount: 0, sourceRefIds, reasons: ['无有效成绩（真0应计入有效数，缺考/未选考不计入）'] };
  const sum = validPointsU.reduce((a, b) => a + b, 0);
  return { metric: 'MEAN', value: sum / POINTS_UNIT / validPointsU.length, unit: 'point', precision: 2, state: 'VALID', validCount: validPointsU.length, numerator: sum, denominator: validPointsU.length, sourceRefIds, reasons: [] };
}

export function stddevPopulation(values: number[]): number | null {
  if (!values.length) return null;
  const mean = values.reduce((a, b) => a + b, 0) / values.length;
  return Math.sqrt(values.reduce((a, b) => a + (b - mean) ** 2, 0) / values.length);
}

export interface CompareOptions {
  mode: 'POINTS' | 'SCORE_RATE' | 'RANK' | 'RANK_SHARE';
  metricCodeBase?: string;
  metricCodeCurrent?: string;
  scoreBasisBase?: string;
  scoreBasisCurrent?: string;
  maxUBase?: number | null;
  maxUCurrent?: number | null;
  scopeBase?: ScopeType;
  scopeCurrent?: ScopeType;
  populationSemanticBase?: string;
  populationSemanticCurrent?: string;
  selectionGroupBase?: string | null;
  selectionGroupCurrent?: string | null;
  validCountBase?: number | null;
  validCountCurrent?: number | null;
  countBasisBase?: string;
  countBasisCurrent?: string;
  sameGroupConfirmed?: boolean;
  tagVersionBase?: string;
  tagVersionCurrent?: string;
  populationModeBase?: string;
  populationModeCurrent?: string;
  examDateBase?: string;
  examDateCurrent?: string;
  dataRevision?: number;
}

function cmp(a: number, tolerance = 1e-9): 'IMPROVE' | 'DECLINE' | 'FLAT' {
  if (Math.abs(a) <= tolerance) return 'FLAT';
  return a > 0 ? 'IMPROVE' : 'DECLINE';
}

export function compareMetrics(base: MetricValue, current: MetricValue, opts: CompareOptions): ComparisonResult {
  const reasons: string[] = [];
  let comparability: ComparisonResult['comparability'] = 'COMPARABLE';
  const notComparable = (reason: string) => {
    comparability = 'NOT_COMPARABLE';
    reasons.push(reason);
  };
  const caution = (reason: string) => {
    if (comparability === 'COMPARABLE') comparability = 'CAUTION';
    reasons.push(reason);
  };

  if (base.state !== 'VALID' || current.state !== 'VALID' || base.value === null || current.value === null) {
    return {
      base, current, delta: null, unit: opts.mode === 'SCORE_RATE' || opts.mode === 'RANK_SHARE' ? 'pp' : opts.mode === 'RANK' ? 'rank' : 'point',
      direction: 'UNKNOWN', comparability: 'NOT_COMPARABLE',
      reasons: [...(base.reasons.length ? base.reasons : [`基线状态 ${base.state} 无有效值`]), ...(current.reasons.length ? current.reasons : [`当前状态 ${current.state} 无有效值`])],
      ruleVersion: METRIC_VERSION, dataRevision: opts.dataRevision ?? 0
    };
  }

  if (opts.metricCodeBase && opts.metricCodeCurrent && opts.metricCodeBase !== opts.metricCodeCurrent) notComparable('指标或学科口径不一致');
  if (opts.scoreBasisBase && opts.scoreBasisCurrent && opts.scoreBasisBase !== opts.scoreBasisCurrent) notComparable(`计分类型不一致：${opts.scoreBasisBase} vs ${opts.scoreBasisCurrent}`);

  let delta = 0;
  let unit = 'point';
  if (opts.mode === 'POINTS') {
    if (!opts.maxUBase || !opts.maxUCurrent) notComparable('满分未知，不计算原始分差');
    else if (opts.maxUBase !== opts.maxUCurrent) notComparable('两次满分不同，应比较得分率而非绝对分差');
    else caution('即使满分相同，试卷难度差异也会影响原始分解释');
    if (opts.scoreBasisBase === 'OTHER' || opts.scoreBasisCurrent === 'OTHER') caution('单科计分口径待确认');
    delta = current.value - base.value;
    unit = 'point';
  } else if (opts.mode === 'SCORE_RATE') {
    if (opts.scoreBasisBase === 'OTHER' || opts.scoreBasisCurrent === 'OTHER') caution('单科计分口径待确认，得分率仅供参考');
    if (opts.maxUBase !== opts.maxUCurrent) reasons.push('满分不同，按得分率比较并注意试卷难度差异');
    delta = current.value - base.value;
    unit = 'pp';
  } else if (opts.mode === 'RANK') {
    if (!opts.scopeBase || !opts.scopeCurrent || opts.scopeBase !== opts.scopeCurrent) notComparable(`排名范围不同（${opts.scopeBase || '未知'} vs ${opts.scopeCurrent || '未知'}），禁止混算名次差`);
    if (opts.populationSemanticBase && opts.populationSemanticCurrent && opts.populationSemanticBase !== opts.populationSemanticCurrent) notComparable('排名群体语义不一致（如文理/选科群体不同）');
    if (opts.selectionGroupBase && opts.selectionGroupCurrent && opts.selectionGroupBase !== opts.selectionGroupCurrent) notComparable('选科组合不同，排名群体不可直接比较');
    delta = base.value - current.value; // lower rank number is better
    unit = 'rank';
    const nBase = opts.validCountBase ?? base.validCount;
    const nCurrent = opts.validCountCurrent ?? current.validCount;
    const nUnknown = !nBase || !nCurrent || opts.countBasisBase === 'UNKNOWN' || opts.countBasisCurrent === 'UNKNOWN';
    if (nUnknown) {
      caution('参考人数未知，仅展示已确认群体名次差，禁止换算百分位');
    } else if (nBase !== nCurrent) {
      caution(`参考人数变化（${nBase} → ${nCurrent}），名次变化需谨慎解释，建议结合相对位置`);
    }
    if (opts.sameGroupConfirmed === false) caution('两次群体同一性未经教师确认');
  } else {
    unit = 'pp';
    // For RANK_SHARE smaller value is better, so improvement is base - current.
    delta = base.value - current.value;
    if ((opts.validCountBase ?? base.denominator) !== (opts.validCountCurrent ?? current.denominator)) caution('参考人数不同，按相对位置百分点比较');
  }

  if ((opts.populationModeBase && opts.populationModeCurrent && opts.populationModeBase !== opts.populationModeCurrent)) caution('比较群体口径不同（共同学生/当次参评）');
  if (opts.tagVersionBase && opts.tagVersionCurrent && opts.tagVersionBase !== opts.tagVersionCurrent) notComparable('题型或知识标签体系版本不一致');

  const compFinal = comparability as ComparisonResult['comparability'];
  const direction = compFinal === 'NOT_COMPARABLE' ? 'UNKNOWN' : cmp(delta);
  return { base, current, delta: compFinal === 'NOT_COMPARABLE' ? null : delta, unit, direction, comparability: compFinal, reasons, ruleVersion: METRIC_VERSION, dataRevision: opts.dataRevision ?? 0 };
}

/** Competition ranking (1,2,2,4) over complete valid class values. */
export function computeCompetitionRanks(values: Array<{ id: string; pointsU: number | null; status?: ValueStatus }>): Map<string, number | null> {
  const valid = values.filter((v) => isValidScore(v.pointsU, v.status ?? 'VALID')).map((v) => ({ id: v.id, p: v.pointsU! }));
  const out = new Map<string, number | null>();
  for (const v of values) out.set(v.id, null);
  for (const item of valid) {
    const rank = 1 + valid.filter((other) => other.p > item.p).length;
    out.set(item.id, rank);
  }
  return out;
}

export function formatMetric(m: MetricValue): string {
  if (m.value === null || m.state !== 'VALID') {
    if (m.state === 'INSUFFICIENT') return '数据不足';
    if (m.state === 'NOT_COMPARABLE') return '不可比';
    return '—';
  }
  return m.value.toFixed(m.precision);
}

export function directionText(d: ComparisonResult['direction'], unit?: string): string {
  if (d === 'IMPROVE') return unit === 'rank' ? '进步 ↑' : '提升 ↑';
  if (d === 'DECLINE') return unit === 'rank' ? '退步 ↓' : '下降 ↓';
  if (d === 'FLAT') return '持平 —';
  return '不可判定';
}

export function issuesBlocker(issues: Issue[]): number {
  return issues.filter((i) => i.severity === 'BLOCKER').length;
}
