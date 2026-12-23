import { describe, expect, it } from 'vitest';
import { escapeSpreadsheetText, safeCsvCell, toCsvContent, safeSheetName, safeFileName, escapeHtml } from '@shared/protocols/export-safety';
import { toPointsU, fromPointsU, AppError } from '@shared/contracts/common';

describe('Export safety and fixed-point helpers', () => {
  it('escapes formula injection while preserving numbers and quoting CSV', () => {
    expect(escapeSpreadsheetText('=HYPERLINK("http://x")')).toMatch(/^'/);
    expect(safeCsvCell('=1+1')).toBe("'=1+1");
    expect(safeCsvCell('+cmd')).toBe("'+cmd");
    expect(safeCsvCell('-2+3')).toBe("'-2+3");
    expect(safeCsvCell('@sum')).toBe("'@sum");
    expect(safeCsvCell(0)).toBe('0');
    expect(safeCsvCell(42.5)).toBe('42.5');
    expect(safeCsvCell('含,逗号"引号"')).toBe('"含,逗号""引号"""');
    const csv = toCsvContent([{ a: '=cmd', b: 0, c: null }], [{ key: 'a', label: '文本' }, { key: 'b', label: '分数' }, { key: 'c', label: '缺失' }]);
    expect(csv.startsWith('\uFEFF')).toBe(true);
    expect(csv).toContain("'=cmd");
    expect(csv).toContain(",0,");
    expect(safeSheetName('a/b:c*d?e[f]g\\h very long name for sheet name')).toHaveLength(31);
    expect(safeFileName('../../evil/name<>:"')).not.toContain('..');
    expect(escapeHtml('<script>alert("x")</script>')).not.toContain('<script>');
  });

  it('converts exact decimal scores and rejects >4 decimals', () => {
    expect(toPointsU(0)).toBe(0);
    expect(toPointsU('72')).toBe(720000);
    expect(toPointsU('72.1234')).toBe(721234);
    expect(fromPointsU(721234)).toBeCloseTo(72.1234, 6);
    expect(() => toPointsU('1.12345')).toThrow(AppError);
    expect(() => toPointsU('缺考')).toThrow(AppError);
  });
});
