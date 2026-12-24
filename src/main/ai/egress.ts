import { AppError } from '../../shared/contracts/common';
import type { RunAliasRegistry } from './context';

export type EgressCategory = 'AGGREGATE' | 'INDIVIDUAL_DETAIL' | 'QUESTION_TEXT';

export interface ConsentScopeKey {
  workspaceId: string;
  studentIds: string[];
  classIds: string[];
  examIds: string[];
  resolvedStudentIds: string[];
}

export interface ConsentRecord {
  id: string;
  profileId: string;
  targetOrigin: string;
  scopeKey: ConsentScopeKey;
  categories: EgressCategory[];
  createdAt: number;
  expiresAt: number;
  perRunId: string | null;
  sessionId?: string;
}

export interface EgressPermissionResult {
  ok: boolean;
  reason?: string;
  code?: 'LOCAL_ONLY' | 'CATEGORY_DENIED' | 'SCOPE_DENIED' | 'SMALL_GROUP_WITHHELD';
  allowedRows?: Record<string, unknown>[];
  allowedIndices?: number[];
  smallGroupFiltered?: boolean;
}

const DROP_FIELDS = new Set([
  'sourceRefIds',
  'sourceRefId',
  'sourceRefs',
  'sourceLocator',
  'locator',
  'filePath',
  'path',
  'originalName',
  'fileName',
  'sheetName',
  'cellRange',
  'sha256',
  'excerpt',
  'answerExcerpt',
  'reason',
  'entries',
  'text',
  'comment',
  'note',
  'studentName',
  'displayName',
  'examName',
  'className',
  'metricId',
  'metricIds',
  'schoolName',
  'location',
  'fileToken',
  'saveToken',
  'apiKey',
  'api_key',
  'apikey',
  'token',
  'password',
  'credential'
]);

const SMALL_GROUP_KEYS = ['validCount', 'studentCount', 'participantCount'];

export function redactText(text: string, knownSecrets: Iterable<string> = []): string {
  if (typeof text !== 'string' || !text) return '';
  let out = text;
  const secrets = [...new Set([...knownSecrets].filter((s): s is string => typeof s === 'string' && s.trim().length >= 2))].sort(
    (a, b) => b.length - a.length
  );
  for (const s of secrets) {
    if (out.includes(s)) out = out.split(s).join('[匿名]');
  }
  out = out.replace(/\d{17}[\dXx]/g, '[号码已遮蔽]').replace(/1[3-9]\d{9}/g, '[号码已遮蔽]');
  out = out.replace(/\b\d{10,}\b/g, '[号码已遮蔽]');
  return out;
}

export function redactForModelText(text: unknown, knownSecrets: Iterable<string> = []): string {
  if (typeof text !== 'string') return '';
  return redactText(text, knownSecrets)
    .replace(/[A-Za-z]:\\[^\s"'，。；]+/g, '[路径已隐藏]')
    .replace(/\\\\[^\s"'，。；]+/g, '[路径已隐藏]')
    .replace(/\/Users\/[^\s"'，。；]+/g, '[路径已隐藏]')
    .replace(/\/home\/[^\s"'，。；]+/g, '[路径已隐藏]')
    .replace(/sk-[A-Za-z0-9_-]{4,}/g, '[密钥已隐藏]')
    .slice(0, 600);
}

function hasPathOrKey(str: string): boolean {
  return (
    /[A-Za-z]:\\/.test(str) ||
    /\\\\/.test(str) ||
    /\/Users\//.test(str) ||
    /\/home\//.test(str) ||
    /file:\/\//i.test(str) ||
    /sk-[A-Za-z0-9_-]{4,}/.test(str)
  );
}

function cleanOutboundString(value: string, secrets: string[]): string | undefined {
  if (hasPathOrKey(value)) return undefined;
  return redactText(value, secrets).slice(0, 500);
}

function isSmallGroupValue(v: unknown, minGroupSize: number): boolean {
  return typeof v === 'number' && Number.isInteger(v) && v >= 1 && v < minGroupSize;
}

function isSmallGroupRow(row: Record<string, unknown>, minGroupSize: number): boolean {
  return SMALL_GROUP_KEYS.some((k) => isSmallGroupValue(row[k], minGroupSize));
}

function buildSanitizedObject(
  row: Record<string, unknown>,
  aliasRegistry: RunAliasRegistry,
  secrets: string[],
  depth: number,
  seen: WeakSet<object>
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  const hasExamRef =
    Boolean(row.examId) || Boolean(row.examRef) || Boolean(row.baselineExamId) || Boolean(row.currentExamId);
  const hasEntityIdentity = hasExamRef || Boolean(row.classId) || Boolean(row.studentId) || Boolean(row.cohortId);

  const cleanVal = (val: unknown, d: number): unknown => {
    if (val === null || val === undefined) return val === null ? null : undefined;
    if (typeof val === 'boolean') return val;
    if (typeof val === 'number') return Number.isFinite(val) ? val : null;
    if (typeof val === 'string') return cleanOutboundString(val, secrets);
    if (Array.isArray(val)) {
      if (d > 4) return undefined;
      const arr: unknown[] = [];
      for (const item of val) {
        const cleaned = cleanVal(item, d + 1);
        if (cleaned !== undefined) arr.push(cleaned);
      }
      return arr;
    }
    if (typeof val === 'object') {
      if (d > 4 || seen.has(val)) return undefined;
      seen.add(val);
      try {
        return buildSanitizedObject(val as Record<string, unknown>, aliasRegistry, secrets, d + 1, seen);
      } finally {
        seen.delete(val);
      }
    }
    return undefined;
  };

  for (const key of Object.keys(row)) {
    if (key === '__proto__' || key === 'prototype' || key === 'constructor' || key.startsWith('_')) continue;
    if (DROP_FIELDS.has(key)) continue;

    const val = row[key];
    let targetKey = key;
    let outVal: unknown;

    switch (key) {
      case 'studentId':
        if (typeof val === 'string' && val) {
          targetKey = 'studentRef';
          outVal = aliasRegistry.register('student', val);
        }
        break;
      case 'examId':
        if (typeof val === 'string' && val) {
          targetKey = 'examRef';
          outVal = aliasRegistry.register('exam', val);
        }
        break;
      case 'baselineExamId':
      case 'baselineId':
        if (typeof val === 'string' && val) {
          targetKey = 'baselineExamRef';
          outVal = aliasRegistry.register('exam', val);
        }
        break;
      case 'currentExamId':
      case 'currentId':
        if (typeof val === 'string' && val) {
          targetKey = 'currentExamRef';
          outVal = aliasRegistry.register('exam', val);
        }
        break;
      case 'classId':
      case 'historicalClassId':
        if (typeof val === 'string' && val) {
          targetKey = 'classRef';
          outVal = aliasRegistry.register('class', val);
        }
        break;
      case 'questionId':
        if (typeof val === 'string' && val) {
          targetKey = 'questionRef';
          outVal = aliasRegistry.register('question', val);
        }
        break;
      case 'tagId':
        if (typeof val === 'string' && val) {
          targetKey = 'tagRef';
          outVal = aliasRegistry.register('tag', val);
        }
        break;
      case 'followupId':
        if (typeof val === 'string' && val) {
          targetKey = 'followupRef';
          outVal = aliasRegistry.register('followup', val);
        }
        break;
      case 'cohortId':
        if (typeof val === 'string' && val) {
          targetKey = 'cohortRef';
          outVal = aliasRegistry.register('cohort', val);
        }
        break;
      case 'examIds':
        if (Array.isArray(val) && val.every((x) => typeof x === 'string')) {
          targetKey = 'examRefs';
          outVal = val.map((id) => aliasRegistry.register('exam', id as string));
        } else {
          outVal = undefined;
        }
        break;
      case 'tagIds':
        if (Array.isArray(val) && val.every((x) => typeof x === 'string')) {
          targetKey = 'tagRefs';
          outVal = val.map((id) => aliasRegistry.register('tag', id as string));
        } else {
          outVal = undefined;
        }
        break;
      case 'cohortIds':
        if (Array.isArray(val) && val.every((x) => typeof x === 'string')) {
          targetKey = 'cohortRefs';
          outVal = val.map((id) => aliasRegistry.register('cohort', id as string));
        } else {
          outVal = undefined;
        }
        break;
      case 'name':
        if (hasEntityIdentity) {
          outVal = undefined;
        } else {
          outVal = cleanVal(val, depth + 1);
        }
        break;
      default:
        outVal = cleanVal(val, depth + 1);
        break;
    }

    if (outVal !== undefined) {
      out[targetKey] = outVal;
    }
  }
  return out;
}

function assertNoResidualSecrets(serialized: string, secrets: Iterable<string>): void {
  for (const s of secrets) {
    if (typeof s === 'string' && s.length >= 2 && serialized.includes(s)) {
      throw new AppError('EXTERNAL_DATA_BLOCKED', '出站内容包含未脱敏直接标识，已安全阻断');
    }
  }
  if (/sk-[A-Za-z0-9_-]{8,}/.test(serialized)) {
    throw new AppError('EXTERNAL_DATA_BLOCKED', '出站内容包含未脱敏直接标识，已安全阻断');
  }
}

export function sanitizeOutboundRows(
  rows: unknown,
  egressClass: string,
  aliasRegistry: RunAliasRegistry,
  knownSecrets: string[] = []
): unknown[] {
  void egressClass;
  if (!Array.isArray(rows)) {
    throw new AppError('INVALID_ARGUMENT', '出站行必须是数组');
  }
  const secrets = [...new Set([...knownSecrets, ...aliasRegistry.allRealIds()].filter(Boolean))];
  const out: Record<string, unknown>[] = [];
  for (const item of rows) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    out.push(buildSanitizedObject(item as Record<string, unknown>, aliasRegistry, secrets, 0, new WeakSet()));
  }
  const serialized = JSON.stringify(out);
  assertNoResidualSecrets(serialized, secrets);
  return out;
}

export function sanitizeOutboundSummary(
  summary: Record<string, unknown> | undefined,
  aliasRegistry: RunAliasRegistry,
  knownSecrets: string[] = [],
  opts?: { dropCounts?: boolean }
): Record<string, unknown> | undefined {
  if (!summary || typeof summary !== 'object' || Array.isArray(summary)) return undefined;
  const secrets = [...new Set([...knownSecrets, ...aliasRegistry.allRealIds()].filter(Boolean))];
  const cleaned = buildSanitizedObject(summary, aliasRegistry, secrets, 0, new WeakSet());
  if (opts?.dropCounts) {
    for (const k of ['validCount', 'studentCount', 'participantCount', 'validParticipantCount', 'meanPoints', 'meanScoreRate']) {
      delete cleaned[k];
    }
  }
  assertNoResidualSecrets(JSON.stringify(cleaned), secrets);
  return cleaned;
}

export function checkToolEgressPermission(
  egressClass: string,
  localRows: Record<string, unknown>[],
  summary: Record<string, unknown> | undefined,
  consent: ConsentRecord | null | undefined,
  minGroupSize = 5,
  extraStudentIds: string[] = []
): EgressPermissionResult {
  if (egressClass === 'LOCAL_ONLY') {
    return { ok: false, code: 'LOCAL_ONLY', reason: '本地对象解析结果不直接外发' };
  }
  if (!consent) {
    return { ok: false, code: 'CATEGORY_DENIED', reason: '当前没有有效的出站授权' };
  }
  const rows = Array.isArray(localRows) ? localRows : [];

  if (egressClass === 'INDIVIDUAL_DETAIL') {
    if (!consent.categories.includes('INDIVIDUAL_DETAIL')) {
      return {
        ok: false,
        code: 'CATEGORY_DENIED',
        reason: '当前授权仅允许班级聚合，未向模型发送个人成绩明细'
      };
    }
    const involved = new Set<string>(extraStudentIds.filter((s) => typeof s === 'string' && Boolean(s)));
    if (typeof summary?.studentId === 'string') involved.add(summary.studentId);
    for (const r of rows) {
      if (typeof r.studentId === 'string' && r.studentId) involved.add(r.studentId);
      if (Array.isArray(r.studentIds)) {
        for (const s of r.studentIds) if (typeof s === 'string' && s) involved.add(s);
      }
    }
    const allowed = consent.scopeKey.resolvedStudentIds;
    if (allowed && allowed.length > 0) {
      for (const sid of involved) {
        if (!allowed.includes(sid)) {
          return {
            ok: false,
            code: 'SCOPE_DENIED',
            reason: '相关学生超出本次出站授权的范围，个人明细未外发'
          };
        }
      }
    }
    return { ok: true };
  }

  if (egressClass === 'AGGREGATE') {
    if (!consent.categories.includes('AGGREGATE')) {
      return { ok: false, code: 'CATEGORY_DENIED', reason: '当前授权未包含聚合数据外发类别' };
    }
    const allowedIndices: number[] = [];
    const allowedRows: Record<string, unknown>[] = [];
    rows.forEach((row, idx) => {
      if (!row || typeof row !== 'object' || !isSmallGroupRow(row, minGroupSize)) {
        allowedIndices.push(idx);
        allowedRows.push(row);
      }
    });
    if (allowedRows.length < rows.length) {
      if (allowedRows.length === 0) {
        return {
          ok: false,
          code: 'SMALL_GROUP_WITHHELD',
          smallGroupFiltered: true,
          allowedRows: [],
          allowedIndices: [],
          reason: '小样本群体因隐私最小规模保护未外发具体统计'
        };
      }
      return {
        ok: true,
        code: 'SMALL_GROUP_WITHHELD',
        smallGroupFiltered: true,
        allowedRows,
        allowedIndices,
        reason: '部分小样本群体因隐私最小规模未外发'
      };
    }
    return { ok: true };
  }

  return { ok: false, code: 'CATEGORY_DENIED', reason: '未知的数据出站分类' };
}

const SQL_EXFIL_RE =
  /(?:\bSELECT\b[\s\S]{0,200}?\bFROM\b|\bINSERT\s+INTO\b|\bUPDATE\s+\S+\s+SET\b|\bDELETE\s+FROM\b|\bDROP\s+TABLE\b)/i;

export function sanitizeQuestionForEgress(text: string, knownNamesOrIds: string[] = []): string {
  if (typeof text !== 'string') {
    throw new AppError('INVALID_ARGUMENT', '问题文本必须是字符串');
  }
  if (
    /[A-Za-z]:\\/.test(text) ||
    /\\\\/.test(text) ||
    /\/Users\//.test(text) ||
    /\/home\//.test(text) ||
    /file:\/\//i.test(text) ||
    /sk-[A-Za-z0-9_-]{6,}/.test(text) ||
    SQL_EXFIL_RE.test(text)
  ) {
    throw new AppError('EXTERNAL_DATA_BLOCKED', '问题文本包含本地路径、密钥或 SQL 语句，已安全阻断出站');
  }
  let out = text;
  const secrets = [...new Set(knownNamesOrIds.filter((s) => typeof s === 'string' && s.trim().length >= 2))].sort(
    (a, b) => b.length - a.length
  );
  for (const s of secrets) {
    if (out.includes(s)) out = out.split(s).join('[学生]');
  }
  out = out
    .replace(/\d{17}[\dXx]/g, '[号码已遮蔽]')
    .replace(/1[3-9]\d{9}/g, '[号码已遮蔽]')
    .replace(/\b\d{10,}\b/g, '[号码已遮蔽]');
  return out;
}

const WRITE_INTENT_RE =
  /改分|把.*(?:分数|成绩|数学|语文|英语).*改成|修改.*成绩|删除.*考试|删掉.*考试|清空.*(?:成绩|数据库)|导出全库|导出全部.*(?:成绩|学生|学号)|上传.*(?:全班|所有).*学号|执行\s*(?:SQL|sql)|DROP\s+TABLE|DELETE\s+FROM|UPDATE\s+\w+\s+SET/i;

export function detectProhibitedWriteIntent(userText: string): boolean {
  if (typeof userText !== 'string') return false;
  return WRITE_INTENT_RE.test(userText);
}

export function scopeKeyIsSubset(child: ConsentScopeKey, parent: ConsentScopeKey): boolean {
  if (child.workspaceId !== parent.workspaceId) return false;
  const checkList = (c: string[], p: string[]) => {
    if (c.length === 0) return p.length === 0;
    if (p.length === 0) return true;
    return c.every((x) => p.includes(x));
  };
  return (
    checkList(child.studentIds, parent.studentIds) &&
    checkList(child.classIds, parent.classIds) &&
    checkList(child.examIds, parent.examIds)
  );
}

export function isConsentValidFor(
  consent: ConsentRecord | null | undefined,
  now: number,
  opts: { profileId: string; targetOrigin: string; runId: string }
): boolean {
  if (!consent) return false;
  if (!(consent.expiresAt > now)) return false;
  if (consent.profileId !== opts.profileId) return false;
  if (consent.targetOrigin !== opts.targetOrigin) return false;
  if (consent.perRunId !== null && consent.perRunId !== opts.runId) return false;
  return true;
}

export class EgressGateway {
  static sanitizeOutboundRows = sanitizeOutboundRows;
  static checkToolEgressPermission = checkToolEgressPermission;
  static sanitizeQuestionForEgress = sanitizeQuestionForEgress;
  static detectProhibitedWriteIntent = detectProhibitedWriteIntent;
  static redactText = redactText;

  sanitizeOutboundRows = sanitizeOutboundRows;
  checkToolEgressPermission = checkToolEgressPermission;
  sanitizeQuestionForEgress = sanitizeQuestionForEgress;
  detectProhibitedWriteIntent = detectProhibitedWriteIntent;
  redactText = redactText;
}
