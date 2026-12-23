import { toPointsU } from '../../shared/contracts/common';
import type { Issue } from '../../shared/contracts/common';
import type { ValueStatus } from '../../shared/contracts/domain';
import type { RawCell, ScoreCandidate } from '../../shared/contracts/import';
import { ELECTIVE_SUBJECTS, isExactNumericText, isSubjectSelected, statusFromText } from '../workbook/semantics';

export interface EvalIssue {
  severity: Issue['severity'];
  code: string;
  message: string;
}

export interface ScoreEvalInput {
  cell: RawCell | undefined;
  maxU: number | null;
  subjectCode?: string;
  selectionGroup?: string | null;
  columnAllBlank?: boolean;
  statusDict: Record<string, ValueStatus>;
  rowStatusOverride?: { status: ValueStatus; rawText: string } | null;
}

export interface ScoreEvalOutput {
  valueStatus: ValueStatus;
  pointsU: number | null;
  statusHint?: string;
  issues: EvalIssue[];
  warnings: string[];
}

export function evaluateScoreCell(input: ScoreEvalInput): ScoreEvalOutput {
  const { cell, maxU, subjectCode, selectionGroup, columnAllBlank, statusDict, rowStatusOverride } = input;
  const issues: EvalIssue[] = [];
  const warnings: string[] = [];

  if (cell?.type === 'formula' && !cell.hasCachedValue) {
    issues.push({ severity: 'WARNING', code: 'FORMULA_NO_CACHE', message: '公式单元格无缓存结果，分数标记为 PENDING 未取值，绝不按 0 分处理' });
    warnings.push(`${cell.address} 公式无缓存结果，已标记 PENDING 未取值（非 0 分）`);
    if (rowStatusOverride && (rowStatusOverride.status === 'ABSENT' || rowStatusOverride.status === 'NOT_SELECTED')) {
      return { valueStatus: rowStatusOverride.status, pointsU: null, statusHint: rowStatusOverride.rawText, issues, warnings };
    }
    return { valueStatus: 'PENDING', pointsU: null, statusHint: '公式无缓存结果', issues, warnings };
  }

  if (cell?.type === 'formula' && cell.hasCachedValue) {
    issues.push({ severity: 'INFO', code: 'FORMULA_CACHED_VALUE_USED', message: `公式单元格（${cell.address}）仅采用来源缓存值，未重新计算公式` });
    warnings.push(`${cell.address} 分数来自公式缓存值（未重新计算）`);
  }

  const raw = cell ? cell.raw : null;
  const rawString = raw === null || raw === undefined ? '' : String(raw).trim();
  const isBlank = raw === null || raw === undefined || rawString === '';

  const applyRowOverride = (out: ScoreEvalOutput): ScoreEvalOutput => {
    if (rowStatusOverride && rowStatusOverride.status !== 'VALID') {
      return {
        ...out,
        valueStatus: rowStatusOverride.status,
        pointsU: null,
        statusHint: rowStatusOverride.rawText
      };
    }
    return out;
  };

  if (isBlank) {
    let status: ValueStatus = 'MISSING';
    if (subjectCode) {
      if (selectionGroup && selectionGroup.trim() && !isSubjectSelected(subjectCode, selectionGroup)) {
        status = 'NOT_SELECTED';
      } else if (columnAllBlank && ELECTIVE_SUBJECTS.has(subjectCode)) {
        status = 'NOT_SELECTED';
      } else {
        status = 'MISSING';
      }
    }
    return applyRowOverride({ valueStatus: status, pointsU: null, issues, warnings });
  }

  if (typeof raw === 'string') {
    const mappedStatus = statusFromText(rawString, statusDict);
    if (mappedStatus && mappedStatus !== 'VALID') {
      return applyRowOverride({ valueStatus: mappedStatus, pointsU: null, statusHint: rawString, issues, warnings });
    }
    if (!isExactNumericText(rawString)) {
      issues.push({ severity: 'BLOCKER', code: 'SCORE_NON_NUMERIC', message: '分数内容不是有效数值或已知状态文本，需人工确认' });
      return applyRowOverride({ valueStatus: 'PENDING', pointsU: null, statusHint: rawString.slice(0, 40), issues, warnings });
    }
  }

  let pointsU: number;
  try {
    pointsU = toPointsU(rawString);
  } catch {
    issues.push({ severity: 'BLOCKER', code: 'SCORE_PRECISION_INVALID', message: '分数小数位超过 4 位或十进制格式非法，拒绝四舍五入，标记 PENDING 待确认' });
    return applyRowOverride({ valueStatus: 'PENDING', pointsU: null, statusHint: rawString.slice(0, 40), issues, warnings });
  }

  if (pointsU < 0) {
    issues.push({ severity: 'BLOCKER', code: 'SCORE_NEGATIVE', message: '分数小于 0，超出合法分数范围' });
  } else if (maxU !== null && pointsU > maxU) {
    issues.push({ severity: 'BLOCKER', code: 'SCORE_EXCEEDS_MAX', message: '分数超过该指标满分上限，保留候选供预览但禁止直接提交' });
  }

  return applyRowOverride({ valueStatus: 'VALID', pointsU, issues, warnings });
}

export interface RankEvalOutput {
  status: 'VALID' | 'MISSING' | 'NOT_APPLICABLE';
  rankValue: number | null;
  issues: EvalIssue[];
  warnings: string[];
}

export function evaluateRankCell(cell: RawCell | undefined): RankEvalOutput {
  const issues: EvalIssue[] = [];
  const warnings: string[] = [];
  if (cell?.type === 'formula' && !cell.hasCachedValue) {
    issues.push({ severity: 'WARNING', code: 'FORMULA_NO_CACHE', message: '排名公式无缓存结果，排名标记 MISSING（不当作 0 或名次）' });
    warnings.push(`${cell.address} 排名公式无缓存结果`);
    return { status: 'MISSING', rankValue: null, issues, warnings };
  }
  if (cell?.type === 'formula' && cell.hasCachedValue) {
    issues.push({ severity: 'INFO', code: 'FORMULA_CACHED_VALUE_USED', message: `排名公式单元格（${cell.address}）仅采用来源缓存值` });
  }
  const raw = cell ? cell.raw : null;
  if (raw === null || raw === undefined || (typeof raw === 'string' && raw.trim() === '')) {
    return { status: 'MISSING', rankValue: null, issues, warnings };
  }
  const s = typeof raw === 'string' ? raw.trim() : String(raw);
  if (s === '缺考' || s === '未选' || s === '未选考' || s === '未扫描') {
    return { status: 'MISSING', rankValue: null, issues, warnings };
  }
  const n = typeof raw === 'number' ? raw : (/^[+-]?(\d+)(\.\d+)?$/.test(s) ? Number(s) : NaN);
  if (!Number.isFinite(n) || !Number.isInteger(n) || n < 1) {
    issues.push({ severity: 'BLOCKER', code: 'RANK_INVALID', message: '排名必须为正整数（<1、0、负数或非整数均不允许）' });
    return { status: 'MISSING', rankValue: Number.isFinite(n) ? n : null, issues, warnings };
  }
  return { status: 'VALID', rankValue: n, issues, warnings };
}

export function computeParticipantState(scores: ScoreCandidate[]): 'PARTICIPATING' | 'ABSENT' {
  const relevant = scores.filter((s) => s.kind !== 'SUBJECT' || s.valueStatus !== 'NOT_SELECTED');
  if (relevant.length > 0 && relevant.every((s) => s.valueStatus === 'ABSENT')) return 'ABSENT';
  return 'PARTICIPATING';
}
