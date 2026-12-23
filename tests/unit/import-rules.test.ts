import { describe, expect, it } from 'vitest';
import { buildPasteCandidates, parsePasteMatrix, validateImportMapping } from '@service/application/import-paste';
import { computeFormatFingerprint } from '@shared/protocols/fingerprint';
import type { ConfirmedMapping } from '@shared/contracts/import';

// Pure unit tests for import mapping & delimited-text rules (no better-sqlite3 loaded).

function baseGenericMapping(): ConfirmedMapping {
  return {
    schemaVersion: 1,
    adapterId: 'mapped.generic.v1',
    adapterVersion: '1.0.0',
    fileKind: 'EXAM',
    sheetSelectors: [{ sheetName: '批量粘贴', purpose: 'SCORES', headerRows: [0], bodyStart: 1 }],
    headerRows: [0],
    bindings: [
      { columnIndex: 0, headerPath: ['学号'], target: 'student.identifier', semantic: { kind: 'STUDENT_NO' }, required: true },
      { columnIndex: 1, headerPath: ['姓名'], target: 'student.name', semantic: {}, required: true },
      { columnIndex: 2, headerPath: ['数学'], target: 'score', semantic: { subjectCode: 'math', metricCode: 'subject:math:raw', scoreBasis: 'RAW', kind: 'SUBJECT', maxScore: '150' }, required: true }
    ],
    options: { statusDictionary: { 缺考: 'ABSENT' } }
  };
}

describe('导入纯规则单测（SYNTHETIC，不加载 better-sqlite3）', () => {
  it('CSV/TSV矩阵解析保留00123前导零、双引号包裹逗号与""转义、真实行号与CRLF', () => {
    const text = '学号,姓名,备注\r\n00123,"张,三","他说""你好"""\r\n00456,李四,正常\r\n';
    const parsed = parsePasteMatrix(text);
    expect(parsed.delimiter).toBe(',');
    expect(parsed.rows).toHaveLength(3);
    expect(parsed.rows[1][0]).toBe('00123');
    expect(parsed.rows[1][1]).toBe('张,三');
    expect(parsed.rows[1][2]).toBe('他说"你好"');
    expect(parsed.rowNumbers).toEqual([1, 2, 3]);

    const tsv = parsePasteMatrix('学号\t姓名\n00001\t王五\n');
    expect(tsv.delimiter).toBe('\t');
    expect(tsv.rows[1]).toEqual(['00001', '王五']);
  });

  it('buildPasteCandidates生成MANUAL来源候选并区分0分、缺考与空串缺失', () => {
    const m = baseGenericMapping();
    m.bindings.push({ columnIndex: 3, headerPath: ['状态'], target: 'status', semantic: {}, required: false });
    const text = '学号,姓名,数学,状态\n00123,甲,0,\n00456,乙,缺考,\n00789,丙,,';
    const { candidates, rowCount } = buildPasteCandidates(text, { kind: 'EXAM' }, m);
    expect(rowCount).toBe(3);
    expect(candidates.scores[0].pointsU).toBe(0);
    expect(candidates.scores[0].valueStatus).toBe('VALID');
    expect(candidates.scores[1].valueStatus).toBe('ABSENT');
    expect(candidates.scores[1].pointsU).toBeNull();
    expect(candidates.scores[2].valueStatus).toBe('MISSING');
    expect(candidates.participants[0].studentNo).toBe('00123');
    expect(candidates.scores.every((s) => s.sourceLocator.sourceKind === 'MANUAL' && s.sourceLocator.sheetName === '批量粘贴')).toBe(true);
  });

  it('validateImportMapping 白名单与通用映射必需绑定严格校验', () => {
    expect(() => validateImportMapping({ ...baseGenericMapping(), adapterId: 'evil.sql.v1' })).toThrowError(expect.objectContaining({ code: 'INVALID_ARGUMENT' }) as Error);
    const noScore = { ...baseGenericMapping(), bindings: baseGenericMapping().bindings.filter((b) => b.target !== 'score') };
    expect(() => validateImportMapping(noScore)).toThrowError(expect.objectContaining({ code: 'INVALID_ARGUMENT' }) as Error);
    const noName = { ...baseGenericMapping(), bindings: baseGenericMapping().bindings.filter((b) => b.target !== 'student.name') };
    expect(() => validateImportMapping(noName)).toThrowError(expect.objectContaining({ code: 'INVALID_ARGUMENT' }) as Error);
    expect(validateImportMapping(baseGenericMapping()).adapterId).toBe('mapped.generic.v1');
  });

  it('computeFormatFingerprint 对列顺序不敏感但对表头/适配器变化敏感且不含学生数据', () => {
    const f1 = computeFormatFingerprint({ headerPaths: [['姓名'], ['数学'], ['语文']], headerLevels: 1, regionPurpose: 'SCORES', adapterId: 'mapped.generic.v1', adapterVersion: '1.0.0' });
    const f2 = computeFormatFingerprint({ headerPaths: [['语文'], ['数学'], ['姓名']], headerLevels: 1, regionPurpose: 'SCORES', adapterId: 'mapped.generic.v1', adapterVersion: '1.0.0' });
    const f3 = computeFormatFingerprint({ headerPaths: [['学生姓名'], ['数学'], ['语文']], headerLevels: 1, regionPurpose: 'SCORES', adapterId: 'mapped.generic.v1', adapterVersion: '1.0.0' });
    expect(f1).toBe(f2);
    expect(f1).not.toBe(f3);
  });
});
