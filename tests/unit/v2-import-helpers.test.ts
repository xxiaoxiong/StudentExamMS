import { describe, expect, it } from 'vitest';
import {
  buildHistoryPasteMapping, buildMappingFromManualRows, defaultAcademicYear, manualRowsFromDraft,
  splitPastedTable, todayLocalIso
} from '../../src/renderer/pages/import/import-helpers';

describe('V2 history import helpers (V2-203/204/205)', () => {
  it('splits pasted tables and maps only identity + history fields, ignoring other subjects', () => {
    const text = '姓名\t考号\t班级\t历史\t历史排名\t数学\t总分\n合成生01\t8800000001\t高二1班\t86\t12\t95\t520\n合成生02\t8800000002\t高二1班\t缺考\t\t77\t缺考';
    const rows = splitPastedTable(text);
    expect(rows).toHaveLength(3);
    expect(rows[1][1]).toBe('8800000001');
    const built = buildHistoryPasteMapping(text, { kind: 'EXAM', maxPoints: 100 });
    expect(built.mapping.adapterId).toBe('mapped.generic.v1');
    expect(built.mapping.fileKind).toBe('SCORES');
    const targets = built.mapping.bindings.map((b) => b.target);
    expect(targets).toEqual(['student.name', 'student.identifier', 'classLabel', 'score', 'rank']);
    const scoreBinding: any = built.mapping.bindings.find((b) => b.target === 'score');
    expect(scoreBinding.semantic).toMatchObject({ subjectCode: 'history', scoreBasis: 'RAW', kind: 'SUBJECT', maxScore: '100' });
    const rankBinding: any = built.mapping.bindings.find((b) => b.target === 'rank');
    expect(rankBinding.semantic.scopeType).toBe('SCHOOL');
    expect(rankBinding.semantic.metricCode).toBe('subject:history:raw');
    expect(built.ignored).toEqual(expect.arrayContaining(['数学', '总分']));
    expect(built.mapping.bindings.some((b) => String(b.headerPath || '').includes('数学'))).toBe(false);
    // Score column header must keep history semantic only; status dictionary included.
    expect(built.mapping.options?.statusDictionary?.缺考).toBe('ABSENT');
    expect(built.warnings.join('')).toContain('满分 100');
  });

  it('warns when exam max is unknown and never invents score rate metadata', () => {
    const built = buildHistoryPasteMapping('姓名,历史\n甲,88\n乙,0', { kind: 'EXAM', maxPoints: null });
    const scoreBinding: any = built.mapping.bindings.find((b) => b.target === 'score');
    expect(scoreBinding.semantic.maxScore).toBeUndefined();
    expect(built.warnings.join('')).toContain('满分尚未确认');
  });

  it('maps history-only roster paste and rejects missing required headers clearly', () => {
    const roster = buildHistoryPasteMapping('学号,姓名,班级,数学\n2026001,合成生甲,高二1班,90', { kind: 'ROSTER' });
    expect(roster.mapping.fileKind).toBe('ROSTER');
    expect(roster.mapping.bindings.map((b) => b.target)).toEqual(['student.identifier', 'student.name', 'classLabel']);
    expect((roster.mapping.bindings[0] as any).semantic.kind).toBe('STUDENT_NO');
    expect(roster.ignored).toContain('数学');
    expect(() => buildHistoryPasteMapping('考号,数学\n1,90', { kind: 'EXAM', maxPoints: 100 })).toThrow(/姓名/);
    expect(() => buildHistoryPasteMapping('姓名,数学\n甲,90', { kind: 'EXAM', maxPoints: 100 })).toThrow(/历史/);
    expect(() => buildHistoryPasteMapping('只有表头', { kind: 'EXAM', maxPoints: 100 })).toThrow(/至少需要/);
  });

  it('converts parser mapping drafts into editable manual rows and builds strict history mapping', () => {
    const draft = {
      mapping: {
        adapterId: 'mapped.generic.v1', adapterVersion: '1.0.0', fileKind: 'SCORES', headerRows: [1],
        sheetSelectors: [{ sheetName: '期中成绩' }],
        bindings: [
          { columnIndex: 0, headerPath: ['学生姓名'], target: 'student.name', semantic: {}, required: true },
          { columnIndex: 1, headerPath: ['历史'], target: 'score', semantic: { subjectCode: 'history', scoreBasis: 'RAW', kind: 'SUBJECT' }, required: true },
          { columnIndex: 2, headerPath: ['数学'], target: 'score', semantic: { subjectCode: 'math', scoreBasis: 'RAW' }, required: false },
          { columnIndex: 3, headerPath: ['历史名次'], target: 'rank', semantic: { scopeType: 'SCHOOL', metricCode: 'subject:history:raw' }, required: false }
        ],
        options: { statusDictionary: { 缺考: 'ABSENT' } }
      }
    };
    const rows = manualRowsFromDraft(draft, 100);
    expect(rows.map((r) => r.target)).toEqual(['student.name', 'score', 'ignore', 'rank']);
    // Teacher remaps math column as ignore, keeps history; edits scope to CLASS.
    rows[3].scopeType = 'CLASS';
    const mapping = buildMappingFromManualRows(rows, draft, { kind: 'EXAM' });
    expect(mapping.headerRows).toEqual([1]);
    expect(mapping.sheetSelectors).toEqual([{ sheetName: '期中成绩' }]);
    expect(mapping.bindings.map((b) => b.target)).toEqual(['student.name', 'score', 'rank']);
    const score: any = mapping.bindings.find((b) => b.target === 'score');
    expect(score.semantic.subjectCode).toBe('history');
    const rank: any = mapping.bindings.find((b) => b.target === 'rank');
    expect(rank.semantic.scopeType).toBe('CLASS');
    expect(mapping.options?.statusDictionary?.缺考).toBe('ABSENT');
  });

  it('derives default dates dynamically instead of hardcoding a school year', () => {
    expect(todayLocalIso()).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    const year = new Date().getFullYear();
    const expected = new Date().getMonth() + 1 >= 9 ? `${year}-${year + 1}` : `${year - 1}-${year}`;
    expect(defaultAcademicYear()).toBe(expected);
  });
});
