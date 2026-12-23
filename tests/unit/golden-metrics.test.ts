import { describe, expect, it } from 'vitest';
import {
  compareMetrics, computeCompetitionRanks, formatMetric, meanMetric, pointsMetric,
  rankMetric, rankShareMetric, scoreRateMetric
} from '@shared/metrics/core';

const rankOpts = (over: Record<string, unknown> = {}) => ({
  mode: 'RANK' as const, metricCodeBase: 'total:source:general', metricCodeCurrent: 'total:source:general',
  scoreBasisBase: 'SOURCE_COMPOSITE', scoreBasisCurrent: 'SOURCE_COMPOSITE',
  scopeBase: 'SCHOOL' as const, scopeCurrent: 'SCHOOL' as const,
  populationSemanticBase: 'SCHOOL|all', populationSemanticCurrent: 'SCHOOL|all',
  validCountBase: 200, validCountCurrent: 200, ...over
});

describe('SDD golden metrics G-01..G-08 against core.ts', () => {
  it('G-01 rank 80 -> 50 improves by 30; reverse declines by 30', () => {
    const a = compareMetrics(rankMetric(80, 'VALID', 200), rankMetric(50, 'VALID', 200), rankOpts());
    expect(a).toMatchObject({ delta: 30, unit: 'rank', direction: 'IMPROVE', comparability: 'COMPARABLE' });
    const b = compareMetrics(rankMetric(50, 'VALID', 200), rankMetric(80, 'VALID', 200), rankOpts());
    expect(b).toMatchObject({ delta: -30, unit: 'rank', direction: 'DECLINE' });
  });

  it('G-02 true zero and 50 points make n=2 mean=25, ABSENT/NOT_SELECTED/missing excluded', () => {
    expect(pointsMetric(0, 'VALID')).toMatchObject({ value: 0, state: 'VALID' });
    expect(pointsMetric(null, 'ABSENT')).toMatchObject({ value: null, state: 'MISSING' });
    expect(pointsMetric(null, 'NOT_SELECTED').value).toBeNull();
    expect(pointsMetric(null, 'MISSING').value).toBeNull();
    // points_u: 0 and 50*10000 = 500000
    const m = meanMetric([0, 500000]);
    expect(m).toMatchObject({ value: 25, validCount: 2, unit: 'point' });
    expect(meanMetric([])).toMatchObject({ value: null, validCount: 0 });
  });

  it('G-03 72/150 -> 65/150: points -7, rate -4.67pp (-4.7 display), school rank 65->28 +37, difficulty reason', () => {
    const maxU = 150 * 10000;
    const pCmp = compareMetrics(pointsMetric(72 * 10000, 'VALID'), pointsMetric(65 * 10000, 'VALID'), {
      mode: 'POINTS', metricCodeBase: 'subject:math:raw', metricCodeCurrent: 'subject:math:raw',
      scoreBasisBase: 'RAW', scoreBasisCurrent: 'RAW', maxUBase: maxU, maxUCurrent: maxU
    });
    expect(pCmp.delta).toBeCloseTo(-7, 10);
    expect(pCmp.unit).toBe('point');
    expect(pCmp.reasons.join(' ')).toMatch(/难度/);

    const rCmp = compareMetrics(scoreRateMetric(72 * 10000, maxU), scoreRateMetric(65 * 10000, maxU), {
      mode: 'SCORE_RATE', metricCodeBase: 'subject:math:raw', metricCodeCurrent: 'subject:math:raw',
      scoreBasisBase: 'RAW', scoreBasisCurrent: 'RAW', maxUBase: maxU, maxUCurrent: maxU
    });
    expect(rCmp.delta!.toFixed(2)).toBe('-4.67');
    expect(rCmp.unit).toBe('pp');
    expect(formatMetric({ ...scoreRateMetric(65 * 10000, maxU), value: rCmp.delta, precision: 1 })).toBe('-4.7');

    const rk = compareMetrics(rankMetric(65, 'VALID', 500), rankMetric(28, 'VALID', 500), rankOpts({ validCountBase: 500, validCountCurrent: 500 }));
    expect(rk).toMatchObject({ delta: 37, direction: 'IMPROVE' });
    expect([pCmp.reasons, rCmp.reasons, rk.reasons].flat().join(' ')).not.toMatch(/能力下降/);
  });

  it('G-04 school rank 80 vs district rank 50 is NOT_COMPARABLE with null delta', () => {
    const c = compareMetrics(
      rankMetric(80, 'VALID', 500), rankMetric(50, 'VALID', 500),
      rankOpts({ scopeCurrent: 'DISTRICT', validCountCurrent: 5000, populationSemanticCurrent: 'DISTRICT|all' })
    );
    expect(c.comparability).toBe('NOT_COMPARABLE');
    expect(c.delta).toBeNull();
    expect(c.direction).toBe('UNKNOWN');
  });

  it('G-05 r=40,N=100 vs r=45,N=200: raw rank delta -5 CAUTION, rankShare 40%->22.5% improves +17.5pp', () => {
    const raw = compareMetrics(rankMetric(40, 'VALID', 100), rankMetric(45, 'VALID', 200), rankOpts({ validCountBase: 100, validCountCurrent: 200 }));
    expect(raw).toMatchObject({ delta: -5, direction: 'DECLINE', comparability: 'CAUTION' });
    expect(raw.reasons.join(' ')).toMatch(/参考人数/);

    const sb = rankShareMetric(40, 100);
    const sc = rankShareMetric(45, 200);
    expect(sb).toMatchObject({ value: 40, unit: 'percent' });
    expect(sc).toMatchObject({ value: 22.5, unit: 'percent' });
    const shareCmp = compareMetrics(sb, sc, { mode: 'RANK_SHARE', validCountBase: 100, validCountCurrent: 200 });
    expect(shareCmp).toMatchObject({ delta: 17.5, unit: 'pp', direction: 'IMPROVE', comparability: 'CAUTION' });
  });

  it('G-06 unknown N shows positive rank, rankShare INSUFFICIENT, rank delta CAUTION', () => {
    const rs = rankShareMetric(50, null);
    expect(rs.value).toBeNull();
    expect(rs.state).toBe('INSUFFICIENT');
    expect(rankMetric(50, 'VALID', null).value).toBe(50);
    const cmp = compareMetrics(rankMetric(50, 'VALID', null), rankMetric(60, 'VALID', null), rankOpts({ validCountBase: null, validCountCurrent: null }));
    expect(cmp.comparability).toBe('CAUTION');
    expect(cmp.delta).toBe(-10); // base - current
    expect(cmp.reasons.join(' ')).toMatch(/参考人数未知/);
  });

  it('G-07 RAW total 400 and ASSIGNED total 420 stay in independent metric/basis sequences', () => {
    const raw = pointsMetric(400 * 10000, 'VALID');
    const assigned = pointsMetric(420 * 10000, 'VALID');
    expect(raw.value).toBe(400);
    expect(assigned.value).toBe(420);
    const mixed = compareMetrics(raw, assigned, {
      mode: 'POINTS', metricCodeBase: 'total:raw', metricCodeCurrent: 'total:assigned',
      scoreBasisBase: 'RAW', scoreBasisCurrent: 'ASSIGNED', maxUBase: 750 * 10000, maxUCurrent: 750 * 10000
    });
    expect(mixed.comparability).toBe('NOT_COMPARABLE');
    expect(mixed.delta).toBeNull();
    // Independent sequences never overwrite one another.
    const rawSeries = [380, 400].map((p) => pointsMetric(p * 10000, 'VALID').value);
    const assignedSeries = [410, 420].map((p) => pointsMetric(p * 10000, 'VALID').value);
    expect(rawSeries).toEqual([380, 400]);
    expect(assignedSeries).toEqual([410, 420]);
  });

  it('G-08 competition ranking for 90,90,85 is 1,1,3 (core Map API)', () => {
    // core.ts accepts {id, pointsU, status?}[] and returns Map<id, rank|null>.
    const map = computeCompetitionRanks([
      { id: 's1', pointsU: 90 * 10000, status: 'VALID' },
      { id: 's2', pointsU: 90 * 10000, status: 'VALID' },
      { id: 's3', pointsU: 85 * 10000, status: 'VALID' },
      { id: 'absent', pointsU: null, status: 'ABSENT' }
    ]);
    expect(['s1', 's2', 's3'].map((id) => map.get(id))).toEqual([1, 1, 3]);
    expect(map.get('absent')).toBeNull();
  });
});
