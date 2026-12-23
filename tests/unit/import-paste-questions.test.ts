import { describe, expect, it } from 'vitest';
import { buildPasteCandidates, validateImportMapping } from '../../src/service-worker/application/import-paste';
import type { ConfirmedMapping } from '../../src/shared/contracts/import';

function mappingOf(bindings: ConfirmedMapping['bindings']): ConfirmedMapping {
  return validateImportMapping({
    schemaVersion: 1,
    adapterId: 'mapped.generic.v1',
    adapterVersion: '1.0.0',
    fileKind: 'SCORES',
    sheetSelectors: [{ sheetName: '批量粘贴', headerRows: [0] }],
    headerRows: [0],
    bindings,
    options: { scoreBasisDefault: 'RAW' }
  });
}

describe('buildPasteCandidates questionScore support (no silent drop)', () => {
  it('emits question metadata and question scores (true 0, value, ABSENT, MISSING) from questionScore bindings', () => {
    const m = mappingOf([
      { columnIndex: 0, headerPath: ['姓名'], target: 'student.name', semantic: {}, required: true },
      { columnIndex: 1, headerPath: ['第1题'], target: 'questionScore', semantic: { subjectCode: 'history', questionExternalCode: 'Q1', maxScore: '3' }, required: true },
      { columnIndex: 2, headerPath: ['第2题'], target: 'questionScore', semantic: { subjectCode: 'history', questionExternalCode: 'Q2', maxScore: '3' }, required: true }
    ]);
    const text = '姓名,第1题,第2题\n合成甲,0,2\n合成乙,缺考,\n';
    const { candidates, rowCount } = buildPasteCandidates(text, { kind: 'EXAM', examId: 'ex1' }, m);

    expect(rowCount).toBe(2);
    expect(candidates.questions).toHaveLength(2);
    expect(candidates.questions.map((q) => [q.subjectCode, q.externalCode, q.maxU])).toEqual([
      ['history', 'Q1', 30000],
      ['history', 'Q2', 30000]
    ]);
    expect(candidates.questionScores).toHaveLength(4);
    expect(candidates.participants).toHaveLength(2);

    const findQs = (stu: string, code: string) => candidates.questionScores.find((q) => q.studentName === stu && q.questionExternalCode === code);
    expect(findQs('合成甲', 'Q1')).toMatchObject({ pointsU: 0, status: 'VALID' });
    expect(findQs('合成甲', 'Q2')).toMatchObject({ pointsU: 20000, status: 'VALID' });
    expect(findQs('合成乙', 'Q1')).toMatchObject({ pointsU: null, status: 'ABSENT' });
    expect(findQs('合成乙', 'Q2')).toMatchObject({ pointsU: null, status: 'MISSING' });
    expect(candidates.parseIssues.filter((i) => i.severity === 'BLOCKER')).toHaveLength(0);
  });

  it('throws on invalid questionScore cell text rather than dropping it silently', () => {
    const m = mappingOf([
      { columnIndex: 0, headerPath: ['姓名'], target: 'student.name', semantic: {}, required: true },
      { columnIndex: 1, headerPath: ['第1题'], target: 'questionScore', semantic: { subjectCode: 'math', questionExternalCode: 'Q1', maxScore: '5' }, required: true }
    ]);
    const { candidates } = buildPasteCandidates('姓名,第1题\n合成甲,不是分数\n', { kind: 'EXAM' }, m);
    expect(candidates.questionScores).toHaveLength(1);
    expect(candidates.parseIssues.some((i) => i.severity === 'BLOCKER' && i.code === 'SCORE_NON_NUMERIC')).toBe(true);
  });

  it('rejects questionScore binding missing questionExternalCode or subjectCode', () => {
    expect(() => mappingOf([
      { columnIndex: 0, headerPath: ['姓名'], target: 'student.name', semantic: {}, required: true },
      { columnIndex: 1, headerPath: ['第1题'], target: 'questionScore', semantic: { questionExternalCode: 'Q1' }, required: true }
    ])).toThrow();
    expect(() => buildPasteCandidates('姓名,第1题\n合成甲,2', { kind: 'EXAM' }, {
      schemaVersion: 1, adapterId: 'mapped.generic.v1', adapterVersion: '1.0.0', fileKind: 'SCORES',
      sheetSelectors: [{ sheetName: '批量粘贴', headerRows: [0] }], headerRows: [0],
      bindings: [
        { columnIndex: 0, headerPath: ['姓名'], target: 'student.name', semantic: {}, required: true },
        { columnIndex: 1, headerPath: ['第1题'], target: 'questionScore', semantic: { questionExternalCode: 'Q1' }, required: true }
      ],
      options: { scoreBasisDefault: 'RAW' }
    })).toThrow();
  });
});
