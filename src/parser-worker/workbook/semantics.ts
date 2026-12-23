import { AppError, toPointsU } from '../../shared/contracts/common';
import type { ValueStatus } from '../../shared/contracts/domain';
import {
  DEFAULT_SUBJECT_MAX_U,
  SUBJECT_ALIASES,
  SUBJECT_DISPLAY_NAMES,
  TOTAL_COLUMN_METRICS
} from '../../shared/contracts/domain';
import type { MappingOptions, ScoreCandidate } from '../../shared/contracts/import';
import type { ScopeType } from '../../shared/contracts/domain';

export type IdentityField =
  | 'name'
  | 'candidateNo'
  | 'admissionNo'
  | 'studentNo'
  | 'classLabel'
  | 'selectionGroup'
  | 'schoolName'
  | 'sequenceNo'
  | 'gender';

export function cleanText(value: unknown): string {
  if (value === null || value === undefined) return '';
  return String(value).replace(/^\uFEFF/, '').trim();
}

export function compactText(value: unknown): string {
  return cleanText(value).replace(/\s+/g, '');
}

const SUBJECT_HEADER_MAP: Record<string, string> = {};
for (const [label, code] of Object.entries(SUBJECT_ALIASES)) {
  SUBJECT_HEADER_MAP[label] = code;
  SUBJECT_HEADER_MAP[`${label}学科`] = code;
  SUBJECT_HEADER_MAP[`${label}成绩`] = code;
  SUBJECT_HEADER_MAP[`${label}分数`] = code;
}
Object.assign(SUBJECT_HEADER_MAP, {
  语文学科: 'chinese', 语文成绩: 'chinese', 数学学科: 'math', 数学成绩: 'math',
  英语学科: 'english', 英语成绩: 'english', 外语成绩: 'english', 外语学科: 'english',
  政治学科: 'politics', 政治成绩: 'politics', 思想政治成绩: 'politics',
  历史学科: 'history', 历史成绩: 'history', 地理学科: 'geography', 地理成绩: 'geography',
  物理学科: 'physics', 物理成绩: 'physics', 化学学科: 'chemistry', 化学成绩: 'chemistry',
  生物学科: 'biology', 生物成绩: 'biology', 日语学科: 'japanese', 日语成绩: 'japanese'
});

export function resolveSubjectFromHeader(text: unknown): string | undefined {
  const norm = compactText(text);
  if (!norm) return undefined;
  if (norm.includes('总分') || norm.includes('排名') || norm.includes('名次')) return undefined;
  if (SUBJECT_HEADER_MAP[norm]) return SUBJECT_HEADER_MAP[norm];
  const stripped = norm.replace(/(学科|成绩|分数)$/, '');
  return SUBJECT_HEADER_MAP[stripped];
}

export function totalMetricForHeader(text: unknown): keyof typeof TOTAL_COLUMN_METRICS | undefined {
  const raw = cleanText(text);
  if (Object.prototype.hasOwnProperty.call(TOTAL_COLUMN_METRICS, raw)) {
    return raw as keyof typeof TOTAL_COLUMN_METRICS;
  }
  const norm = compactText(text);
  for (const key of Object.keys(TOTAL_COLUMN_METRICS)) {
    if (compactText(key) === norm) return key as keyof typeof TOTAL_COLUMN_METRICS;
  }
  return undefined;
}

export function isNameHeader(text: unknown): boolean {
  const norm = compactText(text);
  return norm === '姓名' || norm === '学生姓名' || norm === '姓名全称';
}

export function resolveIdentityField(text: unknown): IdentityField | undefined {
  const norm = compactText(text);
  if (isNameHeader(norm)) return 'name';
  if (norm === '考生号' || norm === '考号' || norm === '考生编号') return 'candidateNo';
  if (norm === '准考证号' || norm === '准考证编号' || norm === '准考证') return 'admissionNo';
  if (norm === '学号' || norm === '学校学号' || norm === '学籍号') return 'studentNo';
  if (norm === '行政班' || norm === '班级' || norm === '班别' || norm === '教学班') return 'classLabel';
  if (norm === '选科组合' || norm === '选科' || norm === '科目组合') return 'selectionGroup';
  if (norm === '学校' || norm === '学校名称' || norm === '就读学校') return 'schoolName';
  if (norm === '序号') return 'sequenceNo';
  if (norm === '性别') return 'gender';
  return undefined;
}

export function isTailNoteText(text: unknown): boolean {
  const s = cleanText(text);
  if (!s) return false;
  return /^(说明|注\s*[：:]|备注\s*[：:]|尾注)/.test(s) || /^\d+\s*[：:]/.test(s);
}

export function isRankSubheader(text: unknown): boolean {
  const t = cleanText(text);
  return /排名|名次/.test(t);
}

export function resolveScopeType(text: unknown): ScopeType {
  const raw = cleanText(text).toUpperCase();
  if (['CLASS', 'SCHOOL', 'DISTRICT', 'CITY', 'PROVINCE', 'OTHER'].includes(raw)) return raw as ScopeType;
  const t = cleanText(text);
  if (t.includes('全省') || t.includes('省')) return 'PROVINCE';
  if (t.includes('市')) return 'CITY';
  if (t.includes('区县') || t.includes('区')) return 'DISTRICT';
  if (t.includes('校') || t.includes('年级')) return 'SCHOOL';
  if (t.includes('班')) return 'CLASS';
  return 'OTHER';
}

export function resolveStream(label?: string | null, selectionGroup?: string | null): string | null {
  const l = cleanText(label);
  if (l.includes('文科') || l.includes('历史类')) return '文科';
  if (l.includes('理科') || l.includes('物理类')) return '理科';
  const sg = cleanText(selectionGroup);
  if (sg) {
    if (sg.includes('物')) return '理科';
    if (sg.includes('历') || sg.includes('史')) return '文科';
  }
  return null;
}

export const ELECTIVE_SUBJECTS = new Set([
  'politics', 'history', 'geography', 'physics', 'chemistry', 'biology', 'japanese', 'russian', 'technology'
]);

export function isSubjectSelected(subjectCode: string, selectionGroup?: string | null): boolean {
  const sg = compactText(selectionGroup);
  if (!sg) return true;
  switch (subjectCode) {
    case 'chinese':
    case 'math':
      return true;
    case 'english':
      if ((sg.includes('日') || sg.includes('俄')) && !sg.includes('英')) return false;
      return true;
    case 'japanese':
      return sg.includes('日');
    case 'russian':
      return sg.includes('俄');
    case 'politics':
      return sg.includes('政');
    case 'history':
      return sg.includes('历') || sg.includes('史');
    case 'geography':
      return sg.includes('地');
    case 'physics':
      return sg.includes('物');
    case 'chemistry':
      return sg.includes('化');
    case 'biology':
      return sg.includes('生');
    case 'technology':
      return sg.includes('技');
    default:
      return true;
  }
}

export const DEFAULT_SCORE_STATUS_MAP: Record<string, ValueStatus> = {
  缺考: 'ABSENT',
  未选考: 'NOT_SELECTED',
  未选: 'NOT_SELECTED',
  未扫描: 'NOT_SCANNED',
  待补: 'PENDING'
};

const VALID_VALUE_STATUSES = new Set<ValueStatus>(['VALID', 'ABSENT', 'NOT_SELECTED', 'NOT_SCANNED', 'MISSING', 'PENDING']);

export function isValueStatus(value: unknown): value is ValueStatus {
  return typeof value === 'string' && VALID_VALUE_STATUSES.has(value as ValueStatus);
}

export function mergedStatusDictionary(options?: MappingOptions): Record<string, ValueStatus> {
  const out: Record<string, ValueStatus> = { ...DEFAULT_SCORE_STATUS_MAP };
  const custom = options?.statusDictionary || {};
  for (const [k, v] of Object.entries(custom)) {
    if (isValueStatus(v)) out[k.trim()] = v;
  }
  return out;
}

export function statusFromText(text: string, dict: Record<string, ValueStatus>): ValueStatus | undefined {
  const t = text.trim();
  return dict[t] ?? dict[text];
}

export function identifierText(raw: unknown, display?: string | null): { value: string | null; numericSource: boolean } {
  if (raw === null || raw === undefined) return { value: null, numericSource: false };
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw)) return { value: null, numericSource: true };
    const base = String(raw);
    const disp = cleanText(display);
    if (disp && /^\d+$/.test(disp) && disp.startsWith('0') && disp.length > base.length) {
      return { value: disp, numericSource: true };
    }
    return { value: base, numericSource: true };
  }
  if (typeof raw === 'boolean') return { value: String(raw), numericSource: false };
  const s = String(raw).replace(/^\uFEFF/, '').trim();
  return s ? { value: s, numericSource: false } : { value: null, numericSource: false };
}

export function externalCodeText(raw: unknown): string {
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return Number.isInteger(raw) ? String(raw) : String(Number(raw.toFixed(4)));
  }
  const s = cleanText(raw);
  if (/^\d+\.0+$/.test(s)) return s.replace(/\.0+$/, '');
  return s;
}

export function isExactNumericText(s: string): boolean {
  return /^[+-]?(\d+)(\.\d+)?$/.test(s.trim());
}

/** Accept either points (e.g. 150) or already-scaled U (e.g. 1500000); always returns U. */
export function normalizeMaxU(value: number | string | null | undefined): number | null {
  if (value === null || value === undefined || value === '') return null;
  const n = typeof value === 'number' ? value : Number(String(value).trim());
  if (!Number.isFinite(n) || n <= 0) return null;
  if (n < 10000) return Math.round(n * 10000);
  return Math.round(n);
}

export function subjectMaxU(
  subjectCode: string | undefined,
  options?: MappingOptions,
  semanticMaxScore?: string
): number | null {
  if (semanticMaxScore !== undefined && cleanText(semanticMaxScore) !== '') {
    const parsed = normalizeMaxU(semanticMaxScore);
    if (parsed !== null) return parsed;
  }
  if (subjectCode && options?.maxScores && options.maxScores[subjectCode] !== undefined) {
    const parsed = normalizeMaxU(options.maxScores[subjectCode]);
    if (parsed !== null) return parsed;
  }
  if (subjectCode && DEFAULT_SUBJECT_MAX_U[subjectCode] !== undefined) return DEFAULT_SUBJECT_MAX_U[subjectCode];
  return null;
}

export interface ScoreMetricDescriptor {
  metricCode: string;
  metricLabel: string;
  kind: ScoreCandidate['kind'];
  subjectCode?: string;
  scoreBasis: ScoreCandidate['scoreBasis'];
  needsBasisConfirmation: boolean;
}

export function metricDescriptorForHeader(
  headerLabel: string,
  options?: MappingOptions,
  overrides?: { scoreBasis?: string; metricCode?: string; kind?: string }
): ScoreMetricDescriptor | undefined {
  const label = cleanText(headerLabel);
  const totalKey = totalMetricForHeader(label);
  if (totalKey) {
    const t = TOTAL_COLUMN_METRICS[totalKey];
    const basis = (overrides?.scoreBasis as ScoreCandidate['scoreBasis'] | undefined) || t.basis;
    return {
      metricCode: overrides?.metricCode || t.metricCode,
      metricLabel: label || t.label,
      kind: 'TOTAL',
      scoreBasis: basis,
      needsBasisConfirmation: basis === 'OTHER'
    };
  }
  const subjectCode = resolveSubjectFromHeader(label);
  if (subjectCode) {
    const explicitBasis = overrides?.scoreBasis || options?.scoreBasisDefault;
    const basis: ScoreCandidate['scoreBasis'] = (explicitBasis as ScoreCandidate['scoreBasis'] | undefined) || 'OTHER';
    const defaultCode = basis === 'ASSIGNED' ? `subject:${subjectCode}:assigned` : `subject:${subjectCode}:raw`;
    return {
      metricCode: overrides?.metricCode || defaultCode,
      metricLabel: label || SUBJECT_DISPLAY_NAMES[subjectCode] || subjectCode,
      kind: overrides?.kind === 'COMBINATION' || overrides?.kind === 'TOTAL' ? overrides.kind : 'SUBJECT',
      subjectCode,
      scoreBasis: basis,
      needsBasisConfirmation: basis === 'OTHER'
    };
  }
  return undefined;
}

export function scorePrecisionPointsU(raw: string | number): number {
  try {
    return toPointsU(raw);
  } catch (err) {
    if (err instanceof AppError && err.code === 'LIMIT_EXCEEDED') throw err;
    throw err;
  }
}
