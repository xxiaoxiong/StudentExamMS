import { describe, expect, it } from 'vitest';
import {
  pointsMetric, scoreRateMetric, rankMetric, rankShareMetric, meanMetric,
  compareMetrics, computeCompetitionRanks, formatMetric
} from '@shared/metrics/core';
import { itemRateAggregate, knowledgeOverlapSummary } from '@shared/metrics/advanced';

// Independent master verification of SDD §12.2 G-01 ~ G-11 against shared metric engine (no duplicated formulas).

describe('Golden master cases G-01..G-11 (pure metric engine)', () => {
  it('G-01 rank 80->50 improves 30; reverse declines 30', () => {
    const a = rankMetric(80), b = rankMetric(50);
    const fwd = compareMetrics(a, b, { mode: 'RANK', scopeBase: 'SCHOOL', scopeCurrent: 'SCHOOL', populationSemanticBase: '历史类', populationSemanticCurrent: '历史类', validCountBase: 109, validCountCurrent: 109 });
    expect(fwd.delta).toBe(30);
    expect(fwd.direction).toBe('IMPROVE');
    const rev = compareMetrics(b, a, { mode: 'RANK', scopeBase: 'SCHOOL', scopeCurrent: 'SCHOOL', validCountBase: 109, validCountCurrent: 109 });
    expect(rev.delta).toBe(-30);
    expect(rev.direction).toBe('DECLINE');
  });

  it('G-02 true zero, 50, absent, not-selected, null -> n=2 mean 25', () => {
    const inputs = [
      { pointsU: 0, status: 'VALID' as const },
      { pointsU: 50 * 10000, status: 'VALID' as const },
      { pointsU: null, status: 'ABSENT' as const },
      { pointsU: null, status: 'NOT_SELECTED' as const },
      { pointsU: null, status: 'MISSING' as const }
    ];
    const validPoints = inputs.filter((x) => pointsMetric(x.pointsU, x.status).state === 'VALID').map((x) => x.pointsU!);
    expect(validPoints).toHaveLength(2);
    const m = meanMetric(validPoints);
    expect(m.validCount).toBe(2);
    expect(m.value).toBe(25);
    expect(pointsMetric(0, 'VALID').value).toBe(0); // true zero kept
    expect(pointsMetric(null, 'ABSENT').value).toBeNull();
  });

  it('G-03 72/150 -> 65/150, class mean 80->54, school rank 65->28', () => {
    const pts = compareMetrics(pointsMetric(720000), pointsMetric(650000), { mode: 'POINTS', maxUBase: 1500000, maxUCurrent: 1500000, scoreBasisBase: 'RAW', scoreBasisCurrent: 'RAW' });
    expect(pts.delta).toBeCloseTo(-7, 6);
    expect(pts.unit).toBe('point');
    const rate = compareMetrics(scoreRateMetric(720000, 1500000), scoreRateMetric(650000, 1500000), { mode: 'SCORE_RATE', maxUBase: 1500000, maxUCurrent: 1500000, scoreBasisBase: 'RAW', scoreBasisCurrent: 'RAW' });
    expect(rate.delta).toBeCloseTo(-4.6666666667, 6);
    expect(formatMetric({ ...rate.base, value: Math.abs(rate.delta!) })).toBe('4.7');
    expect(formatMetric({ ...rate.base, value: rate.delta! })).toBe('-4.7');
    expect(rate.unit).toBe('pp');
    const rk = compareMetrics(rankMetric(65, 'VALID', 109), rankMetric(28, 'VALID', 109), { mode: 'RANK', scopeBase: 'SCHOOL', scopeCurrent: 'SCHOOL', validCountBase: 109, validCountCurrent: 109 });
    expect(rk.delta).toBe(37);
    expect(rk.direction).toBe('IMPROVE');
    expect(pts.reasons.join('')).toMatch(/难度/); // explicitly cautions difficulty rather than asserting ability decline
  });

  it('G-04 school rank 80 vs district rank 50 is NOT_COMPARABLE', () => {
    const c = compareMetrics(rankMetric(80), rankMetric(50), { mode: 'RANK', scopeBase: 'SCHOOL', scopeCurrent: 'DISTRICT' });
    expect(c.comparability).toBe('NOT_COMPARABLE');
    expect(c.delta).toBeNull();
    expect(c.direction).toBe('UNKNOWN');
  });

  it('G-05 r=40 N=100 vs r=45 N=200: rank -5 caution, relative share improves 17.5pp', () => {
    const rComp = compareMetrics(rankMetric(40, 'VALID', 100), rankMetric(45, 'VALID', 200), { mode: 'RANK', scopeBase: 'SCHOOL', scopeCurrent: 'SCHOOL', validCountBase: 100, validCountCurrent: 200 });
    expect(rComp.delta).toBe(-5);
    expect(rComp.comparability).toBe('CAUTION');
    const s1 = rankShareMetric(40, 100), s2 = rankShareMetric(45, 200);
    expect(s1.value).toBe(40);
    expect(s2.value).toBe(22.5);
    const sComp = compareMetrics(s1, s2, { mode: 'RANK_SHARE', scopeBase: 'SCHOOL', scopeCurrent: 'SCHOOL', validCountBase: 100, validCountCurrent: 200 });
    expect(sComp.delta).toBeCloseTo(17.5, 6);
    expect(sComp.unit).toBe('pp');
    expect(sComp.direction).toBe('IMPROVE');
  });

  it('G-06 unknown N shows rank only, never percentile', () => {
    const r = rankMetric(23, 'VALID', null);
    expect(r.value).toBe(23);
    const share = rankShareMetric(23, null, 'VALID', 'UNKNOWN');
    expect(share.value).toBeNull();
    expect(share.state).toBe('INSUFFICIENT');
    const c = compareMetrics(rankMetric(23), rankMetric(19), { mode: 'RANK', scopeBase: 'SCHOOL', scopeCurrent: 'SCHOOL', countBasisBase: 'UNKNOWN', countBasisCurrent: 'UNKNOWN', sameGroupConfirmed: true });
    expect(c.comparability).toBe('CAUTION');
    expect(c.reasons.join('')).toMatch(/参考人数未知/);
  });

  it('G-07 raw total 400 and assigned total 420 stay independent', () => {
    const raw = pointsMetric(4000000);
    const ass = pointsMetric(4200000);
    const cross = compareMetrics(raw, ass, { mode: 'POINTS', scoreBasisBase: 'RAW', scoreBasisCurrent: 'ASSIGNED', maxUBase: 7500000, maxUCurrent: 7500000 });
    expect(cross.comparability).toBe('NOT_COMPARABLE');
    // Within same basis trends compare normally and do not replace each other.
    const rawTrend = compareMetrics(pointsMetric(3800000), raw, { mode: 'POINTS', scoreBasisBase: 'RAW', scoreBasisCurrent: 'RAW', maxUBase: 7500000, maxUCurrent: 7500000 });
    expect(rawTrend.delta).toBe(20);
    expect(ass.value).toBe(420);
  });

  it('G-08 competition ranking 90,90,85 gives 1,1,3', () => {
    const m = computeCompetitionRanks([
      { id: 'a', pointsU: 900000, status: 'VALID' },
      { id: 'b', pointsU: 900000, status: 'VALID' },
      { id: 'c', pointsU: 850000, status: 'VALID' },
      { id: 'd', pointsU: null, status: 'ABSENT' }
    ]);
    expect([m.get('a'), m.get('b'), m.get('c')]).toEqual([1, 1, 3]);
    expect(m.get('d')).toBeNull();
  });

  it('G-09 leaf type rate 2/3 + 4/6 = 6/9 = 66.666...% and loss 3', () => {
    const r = itemRateAggregate([
      { questionId: 'a', nodeKind: 'LEAF', countInTotal: true, pointsU: 20000, maxU: 30000, status: 'VALID', tagCodes: ['obj'] },
      { questionId: 'b', nodeKind: 'LEAF', countInTotal: true, pointsU: 40000, maxU: 60000, status: 'VALID', tagCodes: ['obj'] }
    ], 'obj');
    expect(r.observedScoreU).toBe(60000);
    expect(r.observedMaxU).toBe(90000);
    expect(r.rate).toBeCloseTo(66.6666666667, 8);
    expect(r.lossU).toBe(30000);
  });

  it('G-10 parent 6/9 plus child leaves 6/9 sums to 6 not 12', () => {
    const r = itemRateAggregate([
      { questionId: 'child1', nodeKind: 'LEAF', countInTotal: true, pointsU: 20000, maxU: 30000, status: 'VALID', tagCodes: ['obj'] },
      { questionId: 'child2', nodeKind: 'LEAF', countInTotal: true, pointsU: 40000, maxU: 60000, status: 'VALID', tagCodes: ['obj'] },
      { questionId: 'parent17', nodeKind: 'GROUP', countInTotal: false, pointsU: 60000, maxU: 90000, status: 'VALID', tagCodes: ['obj'] }
    ], 'obj');
    expect(r.observedScoreU).toBe(60000);
    expect(r.observedMaxU).toBe(90000);
    expect(r.lossU).toBe(30000);
  });

  it('G-11 same question tagged two knowledge points counted once in total loss', () => {
    const s = knowledgeOverlapSummary([
      { tagId: 'kp1', questionIds: ['q1', 'q2'] },
      { tagId: 'kp2', questionIds: ['q2'] }
    ], { q1: 10000, q2: 40000 });
    expect(s.overlappingQuestionIds).toContain('q2');
    expect(s.totalLossU).toBe(50000); // q1(1分) + q2(4分) = 5分，q2 not double counted
    expect(s.sumAcrossTagsIsMeaningful).toBe(false);
    expect(s.overlapWarning).toContain('不可跨标签累加失分');
  });
});
