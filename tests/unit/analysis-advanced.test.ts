import { describe, expect, it } from 'vitest';
import {
  buildKnowledgeTreeValidation, histogramBuckets, itemRateAggregate, knowledgeOverlapSummary,
  quantiles, rateByThreshold, wouldCreateCycle, type ItemRateInput, type TreeTagNode
} from '@shared/metrics/advanced';

describe('advanced pure statistics', () => {
  it('histogramBuckets uses left-closed right-open buckets and closes the last bucket', () => {
    const b = histogramBuckets([0, 10, 20, -1, 21, Number.NaN], [0, 10, 20]);
    expect(b).toEqual([
      { min: 0, max: 10, count: 1 },
      { min: 10, max: 20, count: 2 }
    ]);
    expect(b.reduce((s, x) => s + x.count, 0)).toBe(3);

    const rates = histogramBuckets([0, 59.999, 60, 70, 80, 90, 100], [0, 60, 70, 80, 90, 100]);
    expect(rates.map((x) => x.count)).toEqual([2, 1, 1, 1, 2]);
    expect(rates.reduce((s, x) => s + x.count, 0)).toBe(7);
    expect(() => histogramBuckets([1], [10, 0])).toThrow();
  });

  it('quantiles uses documented linear interpolation (type 7)', () => {
    // h=(n-1)p: for [1,2,3,4], h1=.75, h2=1.5, h3=2.25
    expect(quantiles([4, 1, 3, 2])).toEqual({ q1: 1.75, median: 2.5, q3: 3.25 });
    expect(quantiles([10])).toEqual({ q1: 10, median: 10, q3: 10 });
    expect(quantiles([])).toBeNull();
  });

  it('rateByThreshold honors explicit operators and valid denominator', () => {
    expect(rateByThreshold([0, 10, 20, 30], 10, '>=')).toEqual({ numerator: 3, denominator: 4, rate: 75, unit: 'percent' });
    expect(rateByThreshold([0, 10, 20, 30], 10, '<')).toMatchObject({ numerator: 1, denominator: 4, rate: 25 });
    expect(rateByThreshold([0, 10, 20, 30], 10, '<=')).toMatchObject({ numerator: 2 });
    expect(rateByThreshold([0, 10, 20, 30], 10, '>')).toMatchObject({ numerator: 2, rate: 50 });
    expect(rateByThreshold([], 10, '>=')).toMatchObject({ numerator: 0, denominator: 0 });
  });

  it('G-09/G-10 itemRateAggregate sums deduplicated countable LEAF facts without averaging rates', () => {
    const items: ItemRateInput[] = [
      { questionId: 'q1', nodeKind: 'LEAF', countInTotal: true, pointsU: 20000, maxU: 30000, status: 'VALID', tagCodes: ['objective'] },
      { questionId: 'q2', nodeKind: 'LEAF', countInTotal: true, pointsU: 40000, maxU: 60000, status: 'VALID', tagCodes: ['objective'] },
      // G-10: parent and paper summary exist and must not be counted even if flagged countInTotal.
      { questionId: 'parent', nodeKind: 'GROUP', countInTotal: true, pointsU: 60000, maxU: 90000, status: 'VALID', tagCodes: ['objective'] },
      { questionId: 'summary', nodeKind: 'PAPER_SUMMARY', countInTotal: true, pointsU: 60000, maxU: 90000, status: 'VALID', tagCodes: ['objective'] },
      // Duplicate ID must also not count twice.
      { questionId: 'q1', nodeKind: 'LEAF', countInTotal: true, pointsU: 20000, maxU: 30000, status: 'VALID', tagCodes: ['objective'] }
    ];
    const agg = itemRateAggregate(items, 'objective');
    expect(agg.observedScoreU).toBe(60000);
    expect(agg.observedMaxU).toBe(90000);
    expect(agg.rate).toBeCloseTo(200 / 3, 10);
    expect(agg.lossU).toBe(30000);
    expect(agg.coverage).toBe(1);
    expect(agg.partial).toBe(false);
    expect(agg.validItemCount).toBe(2);
    expect(agg.expectedItemCount).toBe(2);
  });

  it('itemRateAggregate distinguishes true zero from missing and reports partial coverage', () => {
    const items: ItemRateInput[] = [
      { questionId: 'z', nodeKind: 'LEAF', countInTotal: true, pointsU: 0, maxU: 50000, status: 'VALID', tagCodes: ['t'] },
      { questionId: 'absent', nodeKind: 'LEAF', countInTotal: true, pointsU: null, maxU: 50000, status: 'ABSENT', tagCodes: ['t'] },
      { questionId: 'not-tag', nodeKind: 'LEAF', countInTotal: true, pointsU: 50000, maxU: 50000, status: 'VALID', tagCodes: ['other'] }
    ];
    const agg = itemRateAggregate(items, 't');
    expect(agg.expectedItemCount).toBe(2);
    expect(agg.validItemCount).toBe(1);
    expect(agg.observedScoreU).toBe(0);
    expect(agg.observedMaxU).toBe(50000);
    expect(agg.rate).toBe(0);
    expect(agg.lossU).toBe(50000);
    expect(agg.coverage).toBe(0.5);
    expect(agg.partial).toBe(true);

    const none = itemRateAggregate(items.map((x) => ({ ...x, pointsU: null, status: 'MISSING' })), 't');
    expect(none.rate).toBeNull();
    expect(none.observedMaxU).toBe(0);
  });

  it('G-11 knowledgeOverlapSummary warns about overlap and deduplicates total loss', () => {
    const summary = knowledgeOverlapSummary([
      { tagId: 'k1', questionIds: ['q1', 'q2'] },
      { tagId: 'k2', questionIds: ['q2', 'q3'] }
    ], { q1: 10000, q2: 20000, q3: 50000 });
    expect(summary.distinctQuestionCount).toBe(3);
    expect(summary.overlappingQuestionIds).toEqual(['q2']);
    expect(summary.overlapQuestionCount).toBe(1);
    expect(summary.overlapPairCount).toBe(1);
    expect(summary.totalLossU).toBe(80000); // 1 + 2 + 5, not 2*2 duplicated q2
    expect(summary.sumAcrossTagsIsMeaningful).toBe(false);
    expect(summary.overlapWarning).toContain('不可跨标签累加失分');

    const threeTags = knowledgeOverlapSummary([
      { tagId: 'a', questionIds: ['q'] }, { tagId: 'b', questionIds: ['q'] }, { tagId: 'c', questionIds: ['q'] }
    ]);
    expect(threeTags.overlapPairCount).toBe(3); // C(3,2)
    expect(threeTags.totalLossU).toBeNull();
  });

  const node = (id: string, parentId: string | null, extra: Partial<TreeTagNode> = {}): TreeTagNode => ({
    id, parentId, subjectCode: 'math', namespace: 'KNOWLEDGE', code: id, taxonomyVersion: '1', ...extra
  });

  it('knowledge tree validation catches self, mutual cycles, cross-scope parents and duplicate codes', () => {
    expect(buildKnowledgeTreeValidation([node('root', null), node('c1', 'root')])).toEqual([]);

    expect(buildKnowledgeTreeValidation([node('self', 'self')]).join('\n')).toMatch(/自身/);
    const mutual = [node('a', 'b'), node('b', 'a')];
    expect(buildKnowledgeTreeValidation(mutual).join('\n')).toMatch(/循环/);
    expect(wouldCreateCycle([node('root', null), node('c', 'root')], 'root', 'c')).toBe(true);
    expect(wouldCreateCycle([node('root', null), node('c', 'root')], 'c', 'root')).toBe(false);

    expect(buildKnowledgeTreeValidation([node('m', null, { subjectCode: 'math' }), node('c', 'm', { subjectCode: 'physics' })]).join('\n')).toMatch(/跨学科/);
    expect(buildKnowledgeTreeValidation([node('p', null, { namespace: 'SKILL' }), node('c', 'p', { namespace: 'KNOWLEDGE' })]).join('\n')).toMatch(/namespace/);
    expect(buildKnowledgeTreeValidation([node('v1', null, { taxonomyVersion: '1' }), node('v2', 'v1', { taxonomyVersion: '2' })]).join('\n')).toMatch(/跨版本/);
    expect(buildKnowledgeTreeValidation([node('n1', null, { code: 'same' }), node('n2', null, { code: 'same' })]).join('\n')).toMatch(/code 重复/);
    expect(buildKnowledgeTreeValidation([node('orphan', 'missing')]).join('\n')).toMatch(/不存在/);
  });
});
