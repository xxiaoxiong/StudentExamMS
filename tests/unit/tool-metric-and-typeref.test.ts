import { describe, expect, it } from 'vitest';
import { normalizeCompareToolMetricKey, resolveClassStatsMetricSelection, type ClassStatMetricOption } from '../../src/service-worker/application/tool-queries';
import { getOpenAiToolSpecs } from '../../src/main/ai/tools';
import { compareMetrics, scoreRateMetric } from '../../src/shared/metrics/core';

describe('compare_exams metricKey normalization and OpenAI tool schema descriptions', () => {
  it('normalizes case-insensitive modes, Chinese mode words and suffixes without breaking explicit keys', () => {
    expect(normalizeCompareToolMetricKey('SCORE_RATE')).toBe('SCORE_RATE');
    expect(normalizeCompareToolMetricKey('score_rate')).toBe('SCORE_RATE');
    expect(normalizeCompareToolMetricKey('得分率')).toBe('SCORE_RATE');
    expect(normalizeCompareToolMetricKey('subject:math:raw:score_rate')).toBe('subject:math:raw:SCORE_RATE');
    expect(normalizeCompareToolMetricKey('subject:math:raw:SCORE_RATE')).toBe('subject:math:raw:SCORE_RATE');
    expect(normalizeCompareToolMetricKey('原始分')).toBe('POINTS');
    expect(normalizeCompareToolMetricKey('POINTS')).toBe('POINTS');
    expect(normalizeCompareToolMetricKey('排名')).toBe('RANK');
    expect(normalizeCompareToolMetricKey('RANK')).toBe('RANK');
    expect(normalizeCompareToolMetricKey('数学:得分率')).toBe('数学:SCORE_RATE');
    // Explicit metricCode prefix without mode keeps legacy POINTS default (CAUTION policy preserved).
    expect(normalizeCompareToolMetricKey('subject:math:raw')).toBe('subject:math:raw:POINTS');
  });

  it('OpenAI tool specs expose tool/property descriptions needed to choose metricKey, typeRef and threshold (compare_exams params stay SDD-verbatim)', () => {
    const specs = getOpenAiToolSpecs(true);
    const cmp = specs.find((s) => s.function.name === 'compare_exams')!;
    expect(cmp.function.description).toContain('SCORE_RATE');
    expect(cmp.function.description).toContain('baselineRef');
    // SDD verbatim JSON schema for compare_exams remains unchanged:
    const cmpProps = (cmp.function.parameters as { properties: Record<string, unknown> }).properties;
    expect(cmpProps.metricKey).toEqual({ type: 'string', maxLength: 64 });

    const qa = specs.find((s) => s.function.name === 'get_question_analysis')!;
    const qaProps = (qa.function.parameters as { properties: Record<string, { description?: string }> }).properties;
    expect(qa.function.description).toContain('threshold');
    expect(qaProps.typeRef.description).toContain('选择题');
    expect(qaProps.threshold.description).toContain('合计');
  });

  it('compareMetrics core refuses cross-metric comparison whenever metric codes differ', () => {
    const base = scoreRateMetric(840000, 1500000, 'VALID', []);
    const cur = scoreRateMetric(1430000, 1500000, 'VALID', []);
    const r = compareMetrics(base, cur, {
      mode: 'SCORE_RATE',
      metricCodeBase: 'subject:history:raw',
      metricCodeCurrent: 'subject:math:raw',
      scoreBasisBase: 'RAW',
      scoreBasisCurrent: 'RAW',
      maxUBase: 1500000,
      maxUCurrent: 1500000
    });
    expect(r.comparability).toBe('NOT_COMPARABLE');
    expect(r.reasons.some((s) => s.includes('指标或学科口径不一致'))).toBe(true);
  });
});

describe('get_class_statistics metricKeys resolution against exam score_metric rows', () => {
  const examMetrics: ClassStatMetricOption[] = [
    { id: 'm-total', metricCode: 'total:source:new_gaokao', kind: 'TOTAL', scoreBasis: 'SOURCE_COMPOSITE', validCount: 40 },
    { id: 'm-math', metricCode: 'subject:math:raw', subjectCode: 'math', scoreBasis: 'RAW', displayName: '数学原始分', validCount: 40 },
    { id: 'm-math-asg', metricCode: 'subject:math:assigned', subjectCode: 'math', scoreBasis: 'ASSIGNED', displayName: '数学赋分', validCount: 40 },
    { id: 'm-his', metricCode: 'subject:history:raw', subjectCode: 'history', scoreBasis: 'RAW', displayName: '历史原始分', validCount: 38 }
  ];

  it('resolves model-natural shorthand keys to real metric codes and never substitutes unrelated subjects', () => {
    const r1 = resolveClassStatsMetricSelection(['math:SCORE', 'math:SCORE_RATE'], examMetrics);
    expect(r1.concreteMetrics).toEqual(['subject:math:raw']);
    expect(r1.unresolvedKeys).toEqual([]);

    const r2 = resolveClassStatsMetricSelection(['subject:math:raw:SCORE_RATE', 'subject:history:raw'], examMetrics);
    expect(r2.concreteMetrics).toEqual(['subject:math:raw', 'subject:history:raw']);

    expect(resolveClassStatsMetricSelection(['数学'], examMetrics).concreteMetrics).toEqual(['subject:math:raw']);
    expect(resolveClassStatsMetricSelection(['数学:ASSIGNED'], examMetrics).concreteMetrics).toEqual(['subject:math:assigned']);
    expect(resolveClassStatsMetricSelection(['subject:math'], examMetrics).concreteMetrics).toEqual(['subject:math:raw']);

    const bare = resolveClassStatsMetricSelection(['SCORE_RATE'], examMetrics);
    expect(bare.concreteMetrics).toBeUndefined();
    expect(bare.hasBareMode).toBe(true);

    const unknown = resolveClassStatsMetricSelection(['physics:SCORE'], examMetrics);
    expect(unknown.concreteMetrics).toEqual([]);
    expect(unknown.unresolvedKeys).toEqual(['physics:SCORE']);

    const mixed = resolveClassStatsMetricSelection(['math:SCORE', 'unknown-key'], examMetrics);
    expect(mixed.concreteMetrics).toEqual(['subject:math:raw']);
    expect(mixed.unresolvedKeys).toEqual(['unknown-key']);
  });

  it('exposes metricKeys format hint in get_class_statistics tool description and item schema without mutating shared refJson', () => {
    const specs = getOpenAiToolSpecs(true);
    const cs = specs.find((s) => s.function.name === 'get_class_statistics')!;
    expect(cs.function.description).toContain('subject:math:raw');
    const props = (cs.function.parameters as { properties: Record<string, { items?: { description?: string } }> }).properties;
    expect(props.metricKeys.items?.description).toContain('subject:math:raw');
  });
});
