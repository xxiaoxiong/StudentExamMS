import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import type Database from 'better-sqlite3';
import { AppError, newId, nowIso, type Issue, type PageResult, type WriteGuard } from '../../shared/contracts/common';
import {
  DEFAULT_SUBJECT_MAX_U,
  SUBJECT_DEFAULTS,
  SUBJECT_DISPLAY_NAMES,
  type CoverageItem,
  type CoverageSummary,
  type ExamCohortDto,
  type ExamDto,
  type ExamSubjectDto,
  type ScoreBasis,
  type ScoreMetricDto,
  type ScopeType,
} from '../../shared/contracts/domain';
import {
  insertFileObjectMetadata,
  objectAbsolutePath,
  promoteObjectToStore,
  stageObjectFile,
  type StagedObject,
} from '../files/object-store';
import type { TxContext } from '../database/connection';
import { notifyMutation, type ServiceContext } from './context';

const SCOPE_TYPES: readonly ScopeType[] = ['CLASS', 'SCHOOL', 'DISTRICT', 'CITY', 'PROVINCE', 'OTHER'];
const SCORE_BASES: readonly ScoreBasis[] = ['RAW', 'ASSIGNED', 'SOURCE_COMPOSITE', 'CALCULATED_RAW', 'CALCULATED_ASSIGNED', 'OTHER'];
const METRIC_KINDS = ['SUBJECT', 'TOTAL', 'COMBINATION'] as const;
const ATTACHMENT_KINDS = ['PAPER', 'ANSWER', 'STATISTICS', 'OTHER'] as const;
const ATTACHMENT_EXTS = new Set(['.pdf', '.docx', '.txt', '.md']);
const SCAN_TEXT_WARNING = '未提取到文本层：可能是扫描件，请使用手工题干录入（本系统不默认执行OCR）';
const MAX_ATTACHMENT_BYTES = 50 * 1024 * 1024;
const MAX_TEXT_ATTACHMENT_BYTES = 5 * 1024 * 1024;

type ExamRow = {
  id: string;
  name: string;
  exam_date: string;
  date_end: string | null;
  academic_term: string | null;
  exam_type: string;
  organizer: string | null;
  status: 'DRAFT' | 'ACTIVE' | 'ARCHIVED';
  memo: string | null;
  created_at: string;
  updated_at: string;
  revision: number;
};

type ExamSubjectRow = {
  id: string;
  exam_id: string;
  subject_code: string;
  max_raw_u: number | null;
  paper_name: string | null;
  status: string;
  created_at: string;
  updated_at: string;
  revision: number;
};

type MetricRow = {
  id: string;
  exam_id: string;
  exam_subject_id: string | null;
  metric_code: string;
  kind: 'SUBJECT' | 'TOTAL' | 'COMBINATION';
  score_basis: ScoreBasis;
  max_u: number | null;
  definition_json: string;
  display_name: string;
  created_at: string;
  updated_at: string;
  revision: number;
};

type CohortRow = {
  id: string;
  exam_id: string;
  scope_type: ScopeType;
  scope_label: string;
  population_key: string;
  stream: string | null;
  selection_group: string | null;
  rank_policy: string;
  entity_ref: string | null;
  created_at: string;
  updated_at: string;
  revision: number;
};

export interface ExamSubjectInput {
  subjectCode: string;
  maxRawU?: number | null;
  paperName?: string | null;
  status?: string;
}

export interface ExamMetricInput {
  id?: string;
  metricCode?: string;
  kind?: 'SUBJECT' | 'TOTAL' | 'COMBINATION';
  scoreBasis?: ScoreBasis;
  maxU?: number | null;
  examSubjectId?: string | null;
  subjectCode?: string | null;
  displayName?: string;
  definition?: Record<string, unknown>;
}

export interface ExamCohortInput {
  id?: string;
  scopeType: ScopeType;
  scopeLabel?: string;
  populationKey: string;
  stream?: string | null;
  selectionGroup?: string | null;
  rankPolicy?: string;
  entityRef?: string | null;
}

export interface CreateExamData {
  name: string;
  examDate: string;
  dateEnd?: string | null;
  academicTerm?: string | null;
  examType?: string;
  organizer?: string | null;
  memo?: string | null;
  status?: 'DRAFT' | 'ACTIVE';
  subjects?: ExamSubjectInput[];
  metrics?: ExamMetricInput[];
  cohorts?: ExamCohortInput[];
}

export interface ExamConfigPreview {
  canApply: boolean;
  affectedScoreCount: number;
  affectedRankCount: number;
  warnings: string[];
  risks: string[];
  proposed: {
    subjects: Array<Record<string, unknown>>;
    metrics: Array<Record<string, unknown>>;
    cohorts: Array<Record<string, unknown>>;
  };
}

export type ConfigureExamResult = ExamConfigPreview & {
  item: ExamDto;
  preview: ExamConfigPreview;
  dataRevision: number;
};

function loadNodeModule<T>(id: string): T {
  const req: NodeRequire | undefined = typeof require === 'function'
    ? require
    : createRequire(path.join(process.cwd(), 'package.json'));
  return req(id) as T;
}

function isPlainObject(value: unknown): boolean {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  const obj = value as Record<string, unknown>;
  return `{${Object.keys(obj).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(',')}}`;
}

function toPlainJson(value: Record<string, unknown> | undefined, label: string): Record<string, unknown> {
  if (value === undefined) return {};
  if (!isPlainObject(value)) throw new AppError('INVALID_ARGUMENT', `${label} 必须是普通对象`);
  try {
    const text = JSON.stringify(value);
    if (text.length > 64 * 1024) throw new AppError('LIMIT_EXCEEDED', `${label} 内容过大`);
    return JSON.parse(text) as Record<string, unknown>;
  } catch (err) {
    if (err instanceof AppError) throw err;
    throw new AppError('INVALID_ARGUMENT', `${label} 必须是可 JSON 序列化的对象`);
  }
}

function parseJsonObject(text: string | null | undefined): Record<string, unknown> {
  if (!text) return {};
  try {
    const parsed: unknown = JSON.parse(text);
    return isPlainObject(parsed) ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

export function assertIsoDate(value: unknown, field = '日期'): string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    throw new AppError('INVALID_ARGUMENT', `${field} 必须为 YYYY-MM-DD 格式`);
  }
  const y = Number(value.slice(0, 4));
  const m = Number(value.slice(5, 7));
  const d = Number(value.slice(8, 10));
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (y < 1000 || y > 9999 || dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) {
    throw new AppError('INVALID_ARGUMENT', `${field} 不是真实有效的日历日期：${value}`);
  }
  return value;
}

function optionalText(value: unknown, field: string, maxLen = 500): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') throw new AppError('INVALID_ARGUMENT', `${field} 必须是字符串`);
  const trimmed = value.trim();
  if (trimmed.length > maxLen) throw new AppError('INVALID_ARGUMENT', `${field} 长度不能超过 ${maxLen}`);
  return trimmed || null;
}

function requiredText(value: unknown, field: string, maxLen = 200): string {
  if (typeof value !== 'string' || !value.trim()) throw new AppError('INVALID_ARGUMENT', `${field} 不能为空`);
  const trimmed = value.trim();
  if (trimmed.length > maxLen) throw new AppError('INVALID_ARGUMENT', `${field} 长度不能超过 ${maxLen}`);
  return trimmed;
}

function assertSubjectCode(value: unknown): string {
  const code = requiredText(value, 'subjectCode', 64);
  if (!/^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(code)) throw new AppError('INVALID_ARGUMENT', `非法学科代码：${code}`);
  return code;
}

function assertNullableNonNegInt(value: unknown, field: string, strictlyPositive = false): number | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'number' || !Number.isInteger(value) || (strictlyPositive ? value <= 0 : value < 0)) {
    throw new AppError('INVALID_ARGUMENT', `${field} 必须是${strictlyPositive ? '正' : '非负'}整数（points_u）或 null`);
  }
  return value;
}

function assertScopeType(value: unknown): ScopeType {
  if (typeof value !== 'string' || !SCOPE_TYPES.includes(value as ScopeType)) {
    throw new AppError('INVALID_ARGUMENT', `非法排名/参评范围 scopeType：${String(value)}`);
  }
  return value as ScopeType;
}

function assertScoreBasis(value: unknown): ScoreBasis {
  if (typeof value !== 'string' || !SCORE_BASES.includes(value as ScoreBasis)) {
    throw new AppError('INVALID_ARGUMENT', `非法计分口径 scoreBasis：${String(value)}`);
  }
  return value as ScoreBasis;
}

function assertGuard(guard: WriteGuard | undefined, requireReason = false): asserts guard is WriteGuard & { reason: string } {
  if (!guard || typeof guard !== 'object' || !Number.isInteger(guard.expectedRevision) || guard.expectedRevision < 0) {
    throw new AppError('INVALID_ARGUMENT', '写操作必须提供有效的 expectedRevision 写保护');
  }
  if (requireReason && (typeof guard.reason !== 'string' || !guard.reason.trim())) {
    throw new AppError('INVALID_ARGUMENT', '该操作必须填写变更理由 reason');
  }
  if (guard.reason !== undefined && typeof guard.reason !== 'string') {
    throw new AppError('INVALID_ARGUMENT', 'reason 必须是字符串');
  }
}

function placeholders(count: number): string {
  return Array.from({ length: count }, () => '?').join(',');
}

function commonCols(ts: string, revision: number): { created_at: string; updated_at: string; revision: number } {
  return { created_at: ts, updated_at: ts, revision };
}

function insertRecorded(tx: TxContext, table: string, entityId: string, row: Record<string, unknown>): void {
  tx.insertRow(table, row);
  tx.record({ entityType: table, entityId, operation: 'INSERT', before: null, after: row });
}

function updateRecorded(tx: TxContext, table: string, entityId: string, before: Record<string, unknown>, patch: Record<string, unknown>, operation: 'UPDATE' | 'ARCHIVE' = 'UPDATE'): Record<string, unknown> {
  tx.updateRow(table, entityId, patch);
  const after = { ...before, ...patch };
  tx.record({ entityType: table, entityId, operation, before, after });
  return after;
}

function seedDefaultSubjectsInTx(tx: TxContext): void {
  const findStmt = tx.db.prepare('SELECT id FROM subject WHERE code=?');
  for (const s of SUBJECT_DEFAULTS) {
    if (findStmt.get(s.code)) continue;
    const id = newId();
    insertRecorded(tx, 'subject', id, {
      id,
      code: s.code,
      display_name: s.displayName,
      group_name: s.group,
      is_active: 1,
      ...commonCols(nowIso(), tx.nextRevision),
    });
  }
}

export function ensureDefaultSubjects(ctx: ServiceContext): void {
  const res = ctx.dbm.transact(null, 'MANUAL', '幂等初始化默认学科字典', (tx) => seedDefaultSubjectsInTx(tx));
  if (res.changed) notifyMutation(ctx, res.dataRevision, 'subject');
}

function ensureSubjectInTx(tx: TxContext, subjectCode: string): void {
  const existing = tx.db.prepare('SELECT id FROM subject WHERE code=?').get(subjectCode);
  if (existing) return;
  const def = SUBJECT_DEFAULTS.find((s) => s.code === subjectCode);
  const id = newId();
  insertRecorded(tx, 'subject', id, {
    id,
    code: subjectCode,
    display_name: def?.displayName || SUBJECT_DISPLAY_NAMES[subjectCode] || subjectCode,
    group_name: def?.group || '扩展',
    is_active: 1,
    ...commonCols(nowIso(), tx.nextRevision),
  });
}

function defaultMaxRawFor(code: string): number {
  return DEFAULT_SUBJECT_MAX_U[code] ?? 100 * 10000;
}

export function buildDefaultExamConfig(subjectCodes: string[], maxOverrides?: Record<string, number>): {
  subjects: ExamSubjectInput[];
  metrics: ExamMetricInput[];
} {
  if (!Array.isArray(subjectCodes)) throw new AppError('INVALID_ARGUMENT', 'subjectCodes 必须是数组');
  const codes: string[] = [];
  for (const raw of subjectCodes) {
    const code = assertSubjectCode(raw);
    if (!codes.includes(code)) codes.push(code);
  }
  const subjects: ExamSubjectInput[] = codes.map((code) => {
    const override = maxOverrides?.[code];
    const maxRawU = override !== undefined
      ? assertNullableNonNegInt(override, `maxOverrides.${code}`, true)
      : defaultMaxRawFor(code);
    return { subjectCode: code, maxRawU, paperName: null };
  });
  const metrics: ExamMetricInput[] = codes.map((code) => {
    const label = SUBJECT_DISPLAY_NAMES[code] || SUBJECT_DEFAULTS.find((s) => s.code === code)?.displayName || code;
    const maxU = subjects.find((s) => s.subjectCode === code)?.maxRawU ?? null;
    return {
      metricCode: `subject:${code}:raw`,
      kind: 'SUBJECT' as const,
      subjectCode: code,
      scoreBasis: 'RAW' as const,
      maxU,
      displayName: `${label}原始分`,
      definition: { subjectCode: code, scoreBasis: 'RAW', basisConfirmed: maxU !== null },
    };
  });
  if (subjects.length > 0) {
    const allKnown = subjects.every((s) => typeof s.maxRawU === 'number');
    metrics.push({
      metricCode: 'total:computed:raw_combination_v1',
      kind: 'TOTAL',
      scoreBasis: 'CALCULATED_RAW',
      maxU: allKnown ? subjects.reduce((sum, s) => sum + (s.maxRawU || 0), 0) : null,
      displayName: '计算原始总分（默认组合示例）',
      definition: {
        scoreBasis: 'CALCULATED_RAW',
        memberMetricCodes: codes.map((code) => `subject:${code}:raw`),
        missingRule: 'ALL_REQUIRED_VALID',
        isExampleCombination: true,
      },
    });
  }
  return { subjects, metrics };
}

function mapExam(row: ExamRow, extras?: Record<string, unknown>): ExamDto {
  return {
    id: row.id,
    name: row.name,
    examDate: row.exam_date,
    dateEnd: row.date_end,
    academicTerm: row.academic_term,
    examType: row.exam_type,
    organizer: row.organizer,
    status: row.status,
    memo: row.memo,
    revision: row.revision,
    ...(extras || {}),
  };
}

function mapSubject(row: ExamSubjectRow & { subject_name?: string | null }): ExamSubjectDto {
  return {
    id: row.id,
    examId: row.exam_id,
    subjectCode: row.subject_code,
    subjectName: row.subject_name || SUBJECT_DISPLAY_NAMES[row.subject_code] || row.subject_code,
    maxRawU: row.max_raw_u,
    paperName: row.paper_name,
    status: row.status,
  };
}

function mapMetric(row: MetricRow): ScoreMetricDto {
  return {
    id: row.id,
    examId: row.exam_id,
    examSubjectId: row.exam_subject_id,
    metricCode: row.metric_code,
    kind: row.kind,
    scoreBasis: row.score_basis,
    maxU: row.max_u,
    definition: parseJsonObject(row.definition_json),
    displayName: row.display_name,
  };
}

function mapCohort(row: CohortRow): ExamCohortDto {
  return {
    id: row.id,
    examId: row.exam_id,
    scopeType: row.scope_type,
    scopeLabel: row.scope_label,
    populationKey: row.population_key,
    stream: row.stream,
    selectionGroup: row.selection_group,
    rankPolicy: row.rank_policy,
    entityRef: row.entity_ref,
  };
}

function loadExamChildren(db: Database.Database, examIds: string[]): Map<string, { subjects: ExamSubjectDto[]; metrics: ScoreMetricDto[]; cohorts: ExamCohortDto[] }> {
  const map = new Map<string, { subjects: ExamSubjectDto[]; metrics: ScoreMetricDto[]; cohorts: ExamCohortDto[] }>();
  for (const id of examIds) map.set(id, { subjects: [], metrics: [], cohorts: [] });
  for (let i = 0; i < examIds.length; i += 400) {
    const chunk = examIds.slice(i, i + 400);
    const ph = placeholders(chunk.length);
    const subjects = db.prepare(`
      SELECT es.*, s.display_name AS subject_name
      FROM exam_subject es JOIN subject s ON s.code = es.subject_code
      WHERE es.exam_id IN (${ph})
      ORDER BY es.subject_code ASC, es.id ASC
    `).all(...chunk) as Array<ExamSubjectRow & { subject_name: string | null }>;
    for (const r of subjects) map.get(r.exam_id)?.subjects.push(mapSubject(r));
    const metrics = db.prepare(`SELECT * FROM score_metric WHERE exam_id IN (${ph}) ORDER BY metric_code ASC, id ASC`).all(...chunk) as MetricRow[];
    for (const r of metrics) map.get(r.exam_id)?.metrics.push(mapMetric(r));
    const cohorts = db.prepare(`SELECT * FROM exam_cohort WHERE exam_id IN (${ph}) ORDER BY scope_type ASC, population_key ASC, id ASC`).all(...chunk) as CohortRow[];
    for (const r of cohorts) map.get(r.exam_id)?.cohorts.push(mapCohort(r));
  }
  return map;
}

export function listExams(ctx: ServiceContext, input?: {
  filter?: {
    search?: string;
    status?: 'DRAFT' | 'ACTIVE' | 'ARCHIVED' | 'ALL';
    examType?: string;
    dateFrom?: string;
    dateTo?: string;
    includeArchived?: boolean;
  };
  page?: number;
  pageSize?: number;
  sort?: string;
}): PageResult<ExamDto> {
  const db = ctx.dbm.db;
  const filter = input?.filter || {};
  const where: string[] = [];
  const params: unknown[] = [];

  if (filter.status && filter.status !== 'ALL') {
    if (!['DRAFT', 'ACTIVE', 'ARCHIVED'].includes(filter.status)) throw new AppError('INVALID_ARGUMENT', `非法考试状态：${String(filter.status)}`);
    where.push('e.status = ?');
    params.push(filter.status);
  } else if (filter.status === 'ALL') {
    if (filter.includeArchived === false) where.push(`e.status <> 'ARCHIVED'`);
  } else if (!filter.includeArchived) {
    where.push(`e.status <> 'ARCHIVED'`);
  }

  if (typeof filter.search === 'string' && filter.search.trim()) {
    where.push(`(instr(lower(e.name), lower(?)) > 0 OR instr(lower(COALESCE(e.organizer, '')), lower(?)) > 0)`);
    const q = filter.search.trim();
    params.push(q, q);
  }
  if (filter.examType && filter.examType.trim()) {
    where.push('e.exam_type = ?');
    params.push(filter.examType.trim());
  }
  if (filter.dateFrom) {
    where.push('e.exam_date >= ?');
    params.push(assertIsoDate(filter.dateFrom, 'dateFrom'));
  }
  if (filter.dateTo) {
    where.push('e.exam_date <= ?');
    params.push(assertIsoDate(filter.dateTo, 'dateTo'));
  }

  const page = Number.isInteger(input?.page) && (input?.page ?? 0) >= 1 ? Math.floor(input!.page!) : 1;
  const rawPageSize = input?.pageSize ?? 50;
  const pageSize = Number.isInteger(rawPageSize) && rawPageSize >= 1 ? Math.min(200, Math.floor(rawPageSize)) : 50;

  const sortKey = input?.sort || 'exam_date_asc';
  let orderBy = 'e.exam_date ASC, e.id ASC';
  if (sortKey === 'date_desc' || sortKey === 'exam_date_desc' || sortKey === '-examDate') orderBy = 'e.exam_date DESC, e.id ASC';
  else if (sortKey === 'name' || sortKey === 'name_asc') orderBy = 'e.name ASC, e.exam_date ASC, e.id ASC';
  else if (sortKey === 'name_desc') orderBy = 'e.name DESC, e.exam_date ASC, e.id ASC';

  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const total = (db.prepare(`SELECT COUNT(*) AS c FROM exam e ${whereSql}`).get(...params) as { c: number }).c;
  const dataRevision = ctx.dbm.getDataRevision();
  const rows = db.prepare(`SELECT * FROM exam e ${whereSql} ORDER BY ${orderBy} LIMIT ? OFFSET ?`)
    .all(...params, pageSize, (page - 1) * pageSize) as ExamRow[];
  const children = loadExamChildren(db, rows.map((r) => r.id));

  const countsByExam = new Map<string, { participantCount: number; validScoreCount: number }>();
  if (rows.length) {
    const ids = rows.map((r) => r.id);
    const ph = placeholders(ids.length);
    const pCounts = db.prepare(`SELECT exam_id, COUNT(*) AS c FROM participant WHERE exam_id IN (${ph}) GROUP BY exam_id`).all(...ids) as Array<{ exam_id: string; c: number }>;
    for (const r of pCounts) countsByExam.set(r.exam_id, { participantCount: r.c, validScoreCount: 0 });
    const sCounts = db.prepare(`
      SELECT p.exam_id, COUNT(*) AS c
      FROM score_fact sf JOIN participant p ON p.id = sf.participant_id
      WHERE p.exam_id IN (${ph}) AND sf.active = 1 AND sf.value_status = 'VALID' AND sf.quality <> 'CONFLICT'
      GROUP BY p.exam_id
    `).all(...ids) as Array<{ exam_id: string; c: number }>;
    for (const r of sCounts) {
      const entry = countsByExam.get(r.exam_id) || { participantCount: 0, validScoreCount: 0 };
      entry.validScoreCount = r.c;
      countsByExam.set(r.exam_id, entry);
    }
  }

  const items: ExamDto[] = rows.map((row) => {
    const c = children.get(row.id) || { subjects: [], metrics: [], cohorts: [] };
    const counts = countsByExam.get(row.id) || { participantCount: 0, validScoreCount: 0 };
    return mapExam(row, {
      subjects: c.subjects,
      metrics: c.metrics,
      cohorts: c.cohorts,
      participantCount: counts.participantCount,
      subjectCount: c.subjects.length,
      metricCount: c.metrics.length,
      cohortCount: c.cohorts.length,
      validScoreCount: counts.validScoreCount,
    });
  });
  return { items, total, page, pageSize, dataRevision };
}

export function getExam(ctx: ServiceContext, input: { examId: string }): ExamDto {
  const id = requiredText(input?.examId, 'examId', 80);
  const row = ctx.dbm.db.prepare('SELECT * FROM exam WHERE id=?').get(id) as ExamRow | undefined;
  if (!row) throw new AppError('NOT_FOUND', '考试不存在');
  const children = loadExamChildren(ctx.dbm.db, [id]).get(id)!;
  const participantCount = (ctx.dbm.db.prepare('SELECT COUNT(*) AS c FROM participant WHERE exam_id=?').get(id) as { c: number }).c;
  const validScoreCount = (ctx.dbm.db.prepare(`
    SELECT COUNT(*) AS c FROM score_fact sf JOIN participant p ON p.id=sf.participant_id
    WHERE p.exam_id=? AND sf.active=1 AND sf.value_status='VALID' AND sf.quality<>'CONFLICT'
  `).get(id) as { c: number }).c;
  return mapExam(row, {
    subjects: children.subjects.map((s) => ({ ...s, displayName: s.subjectName })),
    metrics: children.metrics,
    cohorts: children.cohorts,
    participantCount,
    subjectCount: children.subjects.length,
    metricCount: children.metrics.length,
    cohortCount: children.cohorts.length,
    validScoreCount,
  });
}

function upsertSubjectInTx(tx: TxContext, examId: string, item: ExamSubjectInput, isCreate: boolean): ExamSubjectRow {
  const code = assertSubjectCode(item.subjectCode);
  const maxRawU = item.maxRawU === undefined ? defaultMaxRawFor(code) : assertNullableNonNegInt(item.maxRawU, `${code}.maxRawU`);
  if (item.paperName !== undefined && item.paperName !== null && typeof item.paperName !== 'string') {
    throw new AppError('INVALID_ARGUMENT', 'paperName 必须是字符串或 null');
  }
  const status = item.status === undefined ? 'ACTIVE' : requiredText(item.status, 'subject.status', 20);
  if (status !== 'ACTIVE' && status !== 'ARCHIVED') throw new AppError('INVALID_ARGUMENT', `非法考试科目状态：${status}`);
  const before = tx.db.prepare('SELECT * FROM exam_subject WHERE exam_id=? AND subject_code=?').get(examId, code) as ExamSubjectRow | undefined;
  const ts = nowIso();
  if (!before) {
    const id = newId();
    const row: Record<string, unknown> = {
      id, exam_id: examId, subject_code: code, max_raw_u: maxRawU,
      paper_name: item.paperName === undefined ? null : optionalText(item.paperName, 'paperName', 200),
      status, ...commonCols(ts, tx.nextRevision),
    };
    insertRecorded(tx, 'exam_subject', id, row);
    return { ...(row as unknown as ExamSubjectRow) };
  }
  const nextMax = isCreate ? maxRawU : (item.maxRawU === undefined ? before.max_raw_u : maxRawU);
  const nextPaper = item.paperName === undefined && !isCreate ? before.paper_name : (item.paperName === undefined ? null : optionalText(item.paperName, 'paperName', 200));
  const nextStatus = item.status === undefined && !isCreate ? before.status : status;
  const patch = { max_raw_u: nextMax, paper_name: nextPaper, status: nextStatus, updated_at: ts, revision: tx.nextRevision };
  const changed = before.max_raw_u !== patch.max_raw_u || before.paper_name !== patch.paper_name || before.status !== patch.status;
  if (changed) updateRecorded(tx, 'exam_subject', before.id, before as unknown as Record<string, unknown>, patch);
  return { ...before, ...patch } as ExamSubjectRow;
}

function ensureExamSubjectForMetric(tx: TxContext, examId: string, subjectCode: string, preferredMaxRawU?: number | null): ExamSubjectRow {
  const code = assertSubjectCode(subjectCode);
  ensureSubjectInTx(tx, code);
  const found = tx.db.prepare('SELECT * FROM exam_subject WHERE exam_id=? AND subject_code=?').get(examId, code) as ExamSubjectRow | undefined;
  if (found) return found;
  return upsertSubjectInTx(tx, examId, { subjectCode: code, maxRawU: preferredMaxRawU === undefined ? defaultMaxRawFor(code) : preferredMaxRawU }, true);
}

function writeMetricInTx(tx: TxContext, examId: string, item: ExamMetricInput, existing: MetricRow | undefined, subjectMaxRawU: number | null): MetricRow {
  const metricCode = requiredText(item.metricCode ?? existing?.metric_code, 'metricCode', 160);
  const kind = item.kind ?? existing?.kind ?? (item.subjectCode || item.examSubjectId || existing?.exam_subject_id ? 'SUBJECT' : 'TOTAL');
  if (!METRIC_KINDS.includes(kind)) throw new AppError('INVALID_ARGUMENT', `非法指标 kind：${String(kind)}`);
  const scoreBasis = item.scoreBasis !== undefined ? assertScoreBasis(item.scoreBasis) : (existing?.score_basis ?? 'OTHER');
  const displayName = requiredText(item.displayName ?? existing?.display_name ?? metricCode, 'displayName', 200);

  let examSubjectId: string | null = item.examSubjectId === undefined ? (existing?.exam_subject_id ?? null) : (item.examSubjectId || null);
  if (item.subjectCode) {
    const es = ensureExamSubjectForMetric(tx, examId, item.subjectCode, kind === 'SUBJECT' ? (item.maxU ?? subjectMaxRawU) : undefined);
    if (examSubjectId && examSubjectId !== es.id) throw new AppError('INVALID_ARGUMENT', 'metric 的 examSubjectId 与 subjectCode 指向不同考试科目');
    examSubjectId = es.id;
  }
  if (examSubjectId) {
    const es = tx.db.prepare('SELECT id, exam_id FROM exam_subject WHERE id=?').get(examSubjectId) as { id: string; exam_id: string } | undefined;
    if (!es) throw new AppError('INVALID_ARGUMENT', `exam_subject 不存在：${examSubjectId}`);
    if (es.exam_id !== examId) throw new AppError('INVALID_ARGUMENT', '指标 exam_subject_id 必须属于同一考试 exam_id');
  }

  let maxU: number | null;
  if (item.maxU === undefined) {
    if (existing) maxU = existing.max_u;
    else if (kind === 'SUBJECT') {
      if (subjectMaxRawU !== null) maxU = subjectMaxRawU;
      else if (examSubjectId) {
        const esRow = tx.db.prepare('SELECT max_raw_u FROM exam_subject WHERE id=?').get(examSubjectId) as { max_raw_u: number | null } | undefined;
        maxU = esRow?.max_raw_u ?? null;
      } else maxU = null;
    } else maxU = null;
  } else {
    maxU = assertNullableNonNegInt(item.maxU, `${metricCode}.maxU`, true);
  }

  const prevDef = existing ? parseJsonObject(existing.definition_json) : {};
  const nextDef: Record<string, unknown> = item.definition !== undefined ? toPlainJson(item.definition, 'metric.definition') : { ...prevDef };
  if (item.subjectCode && nextDef.subjectCode === undefined) nextDef.subjectCode = item.subjectCode;
  if (scoreBasis === 'OTHER' && nextDef.basisConfirmed === undefined) nextDef.basisConfirmed = false;
  if (existing && existing.score_basis !== scoreBasis) {
    const hist = Array.isArray(prevDef.basisHistory) ? [...prevDef.basisHistory as unknown[]] : [];
    hist.push({ scoreBasis: existing.score_basis, definition: prevDef, note: '原计分口径快照；既有 score_fact 数值未被改写' });
    nextDef.basisHistory = hist;
  }
  const definitionJson = JSON.stringify(nextDef);
  const ts = nowIso();

  if (!existing) {
    const clash = tx.db.prepare('SELECT id FROM score_metric WHERE exam_id=? AND metric_code=?').get(examId, metricCode);
    if (clash) throw new AppError('CONFLICT', `指标 metric_code 已存在：${metricCode}`);
    const id = newId();
    const row: MetricRow = {
      id, exam_id: examId, exam_subject_id: examSubjectId, metric_code: metricCode, kind, score_basis: scoreBasis,
      max_u: maxU, definition_json: definitionJson, display_name: displayName, ...commonCols(ts, tx.nextRevision),
    };
    insertRecorded(tx, 'score_metric', id, row as unknown as Record<string, unknown>);
    return row;
  }

  const patch = {
    exam_subject_id: examSubjectId, metric_code: metricCode, kind, score_basis: scoreBasis,
    max_u: maxU, definition_json: definitionJson, display_name: displayName, updated_at: ts, revision: tx.nextRevision,
  };
  const changed = beforeMetricDiffers(existing, patch);
  if (changed) updateRecorded(tx, 'score_metric', existing.id, existing as unknown as Record<string, unknown>, patch);
  return { ...existing, ...patch };
}

function beforeMetricDiffers(b: MetricRow, p: { exam_subject_id: string | null; metric_code: string; kind: string; score_basis: string; max_u: number | null; definition_json: string; display_name: string }): boolean {
  return b.exam_subject_id !== p.exam_subject_id || b.metric_code !== p.metric_code || b.kind !== p.kind
    || b.score_basis !== p.score_basis || b.max_u !== p.max_u
    || canonicalJson(parseJsonObject(b.definition_json)) !== canonicalJson(parseJsonObject(p.definition_json))
    || b.display_name !== p.display_name;
}

function writeCohortInTx(tx: TxContext, examId: string, item: ExamCohortInput): CohortRow {
  const scopeType = assertScopeType(item.scopeType);
  const populationKey = requiredText(item.populationKey, 'populationKey', 200);
  const scopeLabel = requiredText(item.scopeLabel ?? populationKey, 'scopeLabel', 200);
  const rankPolicy = optionalText(item.rankPolicy, 'rankPolicy', 80) || 'STANDARD_COMPETITION';
  const before = item.id
    ? (tx.db.prepare('SELECT * FROM exam_cohort WHERE id=? AND exam_id=?').get(item.id, examId) as CohortRow | undefined)
    : (tx.db.prepare('SELECT * FROM exam_cohort WHERE exam_id=? AND scope_type=? AND population_key=?').get(examId, scopeType, populationKey) as CohortRow | undefined);
  if (item.id && !before) throw new AppError('INVALID_ARGUMENT', `cohort 不存在或不属于该考试：${item.id}`);
  const stream = item.stream === undefined ? (before?.stream ?? null) : optionalText(item.stream, 'stream', 80);
  const selectionGroup = item.selectionGroup === undefined ? (before?.selection_group ?? null) : optionalText(item.selectionGroup, 'selectionGroup', 80);
  const entityRef = item.entityRef === undefined ? (before?.entity_ref ?? null) : optionalText(item.entityRef, 'entityRef', 120);
  const ts = nowIso();

  if (!before) {
    const dup = tx.db.prepare('SELECT id FROM exam_cohort WHERE exam_id=? AND scope_type=? AND population_key=?').get(examId, scopeType, populationKey);
    if (dup) throw new AppError('CONFLICT', `同考试同范围群体已存在：${scopeType}/${populationKey}`);
    const id = newId();
    const row: CohortRow = {
      id, exam_id: examId, scope_type: scopeType, scope_label: scopeLabel, population_key: populationKey,
      stream, selection_group: selectionGroup, rank_policy: rankPolicy, entity_ref: entityRef, ...commonCols(ts, tx.nextRevision),
    };
    insertRecorded(tx, 'exam_cohort', id, row as unknown as Record<string, unknown>);
    return row;
  }

  const clash = tx.db.prepare('SELECT id FROM exam_cohort WHERE exam_id=? AND scope_type=? AND population_key=? AND id<>?')
    .get(examId, scopeType, populationKey, before.id);
  if (clash) throw new AppError('CONFLICT', `群体 population_key 与同考试其他群体冲突：${populationKey}`);
  const patch = {
    scope_type: scopeType, scope_label: scopeLabel, population_key: populationKey,
    stream, selection_group: selectionGroup, rank_policy: rankPolicy, entity_ref: entityRef,
    updated_at: ts, revision: tx.nextRevision,
  };
  const changed = before.scope_type !== patch.scope_type || before.scope_label !== patch.scope_label
    || before.population_key !== patch.population_key || before.stream !== patch.stream
    || before.selection_group !== patch.selection_group || before.rank_policy !== patch.rank_policy || before.entity_ref !== patch.entity_ref;
  if (changed) updateRecorded(tx, 'exam_cohort', before.id, before as unknown as Record<string, unknown>, patch);
  return { ...before, ...patch } as CohortRow;
}

function assertUniqueInputs(data: CreateExamData | { subjects?: ExamSubjectInput[]; metrics?: ExamMetricInput[]; cohorts?: ExamCohortInput[] }): void {
  if (data.subjects !== undefined) {
    if (!Array.isArray(data.subjects)) throw new AppError('INVALID_ARGUMENT', 'subjects 必须是数组');
    const seen = new Set<string>();
    for (const s of data.subjects) {
      const code = assertSubjectCode(s?.subjectCode);
      if (seen.has(code)) throw new AppError('INVALID_ARGUMENT', `subjects 中 subjectCode 重复：${code}`);
      seen.add(code);
    }
  }
  if (data.cohorts !== undefined) {
    if (!Array.isArray(data.cohorts)) throw new AppError('INVALID_ARGUMENT', 'cohorts 必须是数组');
    const seen = new Set<string>();
    for (const c of data.cohorts) {
      const scope = assertScopeType(c?.scopeType);
      const pk = requiredText(c?.populationKey, 'populationKey', 200);
      const key = `${scope}\u0000${pk}`;
      if (seen.has(key)) throw new AppError('INVALID_ARGUMENT', `cohorts 中同范围 population_key 重复：${scope}/${pk}`);
      seen.add(key);
    }
  }
}

export function createExam(ctx: ServiceContext, input: { data: CreateExamData; guard: WriteGuard }): { item: ExamDto; dataRevision: number } {
  assertGuard(input?.guard);
  const data = input?.data;
  if (!isPlainObject(data)) throw new AppError('INVALID_ARGUMENT', '缺少考试 data 对象');
  const name = requiredText(data.name, 'name', 200);
  const examDate = assertIsoDate(data.examDate, 'examDate');
  const dateEnd = data.dateEnd === undefined || data.dateEnd === null ? null : assertIsoDate(data.dateEnd, 'dateEnd');
  if (dateEnd && dateEnd < examDate) throw new AppError('INVALID_ARGUMENT', '结束日期 dateEnd 不能早于考试开始日期 examDate');
  const status = data.status === undefined ? 'ACTIVE' : data.status;
  if (status !== 'DRAFT' && status !== 'ACTIVE') throw new AppError('INVALID_ARGUMENT', `创建考试状态仅支持 DRAFT/ACTIVE：${String(status)}`);
  const examType = data.examType === undefined || data.examType === null ? 'EXAM' : requiredText(data.examType, 'examType', 60);
  const academicTerm = optionalText(data.academicTerm, 'academicTerm', 100);
  const organizer = optionalText(data.organizer, 'organizer', 200);
  const memo = optionalText(data.memo, 'memo', 2000);
  assertUniqueInputs(data);

  const res = ctx.dbm.transact(input.guard.expectedRevision, 'MANUAL', input.guard.reason || `创建考试 ${name}`, (tx) => {
    seedDefaultSubjectsInTx(tx);
    const id = newId();
    const ts = nowIso();
    const row: ExamRow = {
      id, name, exam_date: examDate, date_end: dateEnd, academic_term: academicTerm,
      exam_type: examType, organizer, status, memo, ...commonCols(ts, tx.nextRevision),
    };
    insertRecorded(tx, 'exam', id, row as unknown as Record<string, unknown>);

    if (data.subjects) {
      for (const s of data.subjects) {
        ensureSubjectInTx(tx, assertSubjectCode(s.subjectCode));
        upsertSubjectInTx(tx, id, s, true);
      }
    }
    if (data.cohorts) {
      for (const c of data.cohorts) writeCohortInTx(tx, id, c);
    }
    if (data.metrics) {
      if (!Array.isArray(data.metrics)) throw new AppError('INVALID_ARGUMENT', 'metrics 必须是数组');
      const codes = new Set<string>();
      for (const m of data.metrics) {
        const code = requiredText(m.metricCode ?? '', 'metricCode', 160);
        if (codes.has(code)) throw new AppError('INVALID_ARGUMENT', `metrics 中 metric_code 重复：${code}`);
        codes.add(code);
        assertScoreBasis(m.scoreBasis);
        writeMetricInTx(tx, id, m, undefined, null);
      }
    }
    return id;
  });
  if (res.changed) notifyMutation(ctx, res.dataRevision, 'exam');
  return { item: getExam(ctx, { examId: res.result }), dataRevision: res.dataRevision };
}

export function updateExam(ctx: ServiceContext, input: {
  examId: string;
  patch: Partial<{
    name: string;
    examDate: string;
    dateEnd: string | null;
    academicTerm: string | null;
    examType: string;
    organizer: string | null;
    memo: string | null;
    status: 'DRAFT' | 'ACTIVE';
  }>;
  guard: WriteGuard & { reason: string };
}): { item: ExamDto; dataRevision: number } {
  assertGuard(input?.guard, true);
  const examId = requiredText(input?.examId, 'examId', 80);
  const patch = input?.patch;
  if (!isPlainObject(patch)) throw new AppError('INVALID_ARGUMENT', 'patch 必须是对象');

  const res = ctx.dbm.transact(input.guard.expectedRevision, 'MANUAL', input.guard.reason, (tx) => {
    const before = tx.db.prepare('SELECT * FROM exam WHERE id=?').get(examId) as ExamRow | undefined;
    if (!before) throw new AppError('NOT_FOUND', '考试不存在');
    const cols: Record<string, unknown> = {};
    if (Object.prototype.hasOwnProperty.call(patch, 'name')) cols.name = requiredText(patch.name, 'name', 200);
    if (Object.prototype.hasOwnProperty.call(patch, 'examDate')) cols.exam_date = assertIsoDate(patch.examDate, 'examDate');
    if (Object.prototype.hasOwnProperty.call(patch, 'dateEnd')) {
      cols.date_end = patch.dateEnd === null ? null : assertIsoDate(patch.dateEnd, 'dateEnd');
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'academicTerm')) cols.academic_term = optionalText(patch.academicTerm, 'academicTerm', 100);
    if (Object.prototype.hasOwnProperty.call(patch, 'examType')) cols.exam_type = requiredText(patch.examType, 'examType', 60);
    if (Object.prototype.hasOwnProperty.call(patch, 'organizer')) cols.organizer = optionalText(patch.organizer, 'organizer', 200);
    if (Object.prototype.hasOwnProperty.call(patch, 'memo')) cols.memo = optionalText(patch.memo, 'memo', 2000);
    if (Object.prototype.hasOwnProperty.call(patch, 'status')) {
      if (patch.status !== 'DRAFT' && patch.status !== 'ACTIVE') throw new AppError('INVALID_ARGUMENT', '归档请使用 archiveExam，updateExam 状态仅支持 DRAFT/ACTIVE');
      cols.status = patch.status;
    }
    const nextExamDate = (cols.exam_date as string | undefined) ?? before.exam_date;
    const nextDateEnd = 'date_end' in cols ? (cols.date_end as string | null) : before.date_end;
    if (nextDateEnd && nextDateEnd < nextExamDate) throw new AppError('INVALID_ARGUMENT', '结束日期 dateEnd 不能早于考试开始日期 examDate');

    const changedKeys = Object.keys(cols).filter((k) => (before as unknown as Record<string, unknown>)[k] !== cols[k]);
    if (!changedKeys.length) return { changed: false };
    const updatePatch: Record<string, unknown> = {};
    for (const k of changedKeys) updatePatch[k] = cols[k];
    updatePatch.updated_at = nowIso();
    updatePatch.revision = tx.nextRevision;
    updateRecorded(tx, 'exam', examId, before as unknown as Record<string, unknown>, updatePatch);
    return { changed: true };
  });
  if (res.changed) notifyMutation(ctx, res.dataRevision, 'exam');
  return { item: getExam(ctx, { examId }), dataRevision: res.dataRevision };
}

export function archiveExam(ctx: ServiceContext, input: { examId: string; guard: WriteGuard & { reason: string } }): { item: ExamDto; dataRevision: number } {
  assertGuard(input?.guard, true);
  const examId = requiredText(input?.examId, 'examId', 80);
  const res = ctx.dbm.transact(input.guard.expectedRevision, 'MANUAL', input.guard.reason, (tx) => {
    const before = tx.db.prepare('SELECT * FROM exam WHERE id=?').get(examId) as ExamRow | undefined;
    if (!before) throw new AppError('NOT_FOUND', '考试不存在');
    if (before.status === 'ARCHIVED') return false;
    updateRecorded(
      tx,
      'exam',
      examId,
      before as unknown as Record<string, unknown>,
      { status: 'ARCHIVED', updated_at: nowIso(), revision: tx.nextRevision },
      'ARCHIVE',
    );
    return true;
  });
  if (res.changed) notifyMutation(ctx, res.dataRevision, 'exam.archive');
  return { item: getExam(ctx, { examId }), dataRevision: res.dataRevision };
}

interface PlanEntry<T> {
  op: 'INSERT' | 'UPDATE' | 'UNCHANGED';
  before: T | null;
  id: string;
  values: Record<string, unknown>;
  substantiveChange: boolean;
}

function maxValidScoreForMetric(db: Database.Database, metricId: string): number | null {
  const row = db.prepare(`SELECT MAX(points_u) AS m FROM score_fact WHERE metric_id=? AND active=1 AND value_status='VALID'`).get(metricId) as { m: number | null };
  return row.m;
}

function maxValidScoreForSubject(db: Database.Database, examSubjectId: string): number | null {
  const row = db.prepare(`
    SELECT MAX(sf.points_u) AS m
    FROM score_fact sf
    JOIN score_metric sm ON sm.id = sf.metric_id
    WHERE sm.exam_subject_id = ? AND sf.active = 1 AND sf.value_status = 'VALID'
  `).get(examSubjectId) as { m: number | null };
  return row.m;
}

function prepareExamConfig(db: Database.Database, examId: string, input: {
  subjects?: ExamSubjectInput[];
  metrics?: ExamMetricInput[];
  cohorts?: ExamCohortInput[];
}): { preview: ExamConfigPreview; subjectsPlan: Array<PlanEntry<ExamSubjectRow>>; metricsPlan: Array<PlanEntry<MetricRow>>; cohortsPlan: Array<PlanEntry<CohortRow>> } {
  const exam = db.prepare('SELECT id FROM exam WHERE id=?').get(examId);
  if (!exam) throw new AppError('NOT_FOUND', '考试不存在');

  assertUniqueInputs(input);
  const warnings: string[] = [];
  const risks: string[] = [];

  const existingSubjects = db.prepare(`
    SELECT es.*, s.display_name AS subject_name FROM exam_subject es JOIN subject s ON s.code=es.subject_code WHERE es.exam_id=?
  `).all(examId) as Array<ExamSubjectRow & { subject_name: string }>;
  const existingMetrics = db.prepare('SELECT * FROM score_metric WHERE exam_id=?').all(examId) as MetricRow[];
  const existingCohorts = db.prepare('SELECT * FROM exam_cohort WHERE exam_id=?').all(examId) as CohortRow[];

  const subjectByCode = new Map(existingSubjects.map((s) => [s.subject_code, s]));

  // Resolve subject plans first so metric subject references can resolve to planned exam_subject rows.
  const subjectPlans = new Map<string, PlanEntry<ExamSubjectRow>>();
  const subjectsPlan: Array<PlanEntry<ExamSubjectRow>> = [];
  if (input.subjects) {
    for (const raw of input.subjects) {
      const code = assertSubjectCode(raw.subjectCode);
      const before = subjectByCode.get(code) || null;
      const maxRawU = raw.maxRawU === undefined
        ? (before ? before.max_raw_u : defaultMaxRawFor(code))
        : assertNullableNonNegInt(raw.maxRawU, `${code}.maxRawU`);
      const paperName = raw.paperName === undefined
        ? (before ? before.paper_name : null)
        : optionalText(raw.paperName, 'paperName', 200);
      const status = raw.status === undefined ? (before?.status || 'ACTIVE') : requiredText(raw.status, 'subject.status', 20);
      if (status !== 'ACTIVE' && status !== 'ARCHIVED') throw new AppError('INVALID_ARGUMENT', `非法考试科目状态：${status}`);

      if (before && maxRawU !== null) {
        const maxScore = maxValidScoreForSubject(db, before.id);
        if (maxScore !== null && maxRawU < maxScore) {
          risks.push(`科目 ${code} 满分调低到 ${maxRawU / 10000}，低于已有最高有效分 ${maxScore / 10000}，已阻止`);
        }
      }
      const values: Record<string, unknown> = {
        subject_code: code, max_raw_u: maxRawU, paper_name: paperName, status,
      };
      const changed = before
        ? (before.max_raw_u !== maxRawU || before.paper_name !== paperName || before.status !== status)
        : true;
      const entry: PlanEntry<ExamSubjectRow> = {
        op: !before ? 'INSERT' : (changed ? 'UPDATE' : 'UNCHANGED'),
        before,
        id: before?.id || `new:${code}`,
        values,
        substantiveChange: Boolean(before && before.max_raw_u !== maxRawU),
      };
      subjectPlans.set(code, entry);
      subjectsPlan.push(entry);
    }
  }

  // Metric plans: match by id (if provided and owned by exam) or metric_code; upsert semantics, never delete omitted rows.
  const metricByCode = new Map(existingMetrics.map((m) => [m.metric_code, m]));
  const metricById = new Map(existingMetrics.map((m) => [m.id, m]));
  const seenMetricIds = new Set<string>();
  const metricsPlan: Array<PlanEntry<MetricRow>> = [];
  if (input.metrics) {
    if (!Array.isArray(input.metrics)) throw new AppError('INVALID_ARGUMENT', 'metrics 必须是数组');
    const seenCodes = new Set<string>();
    for (const raw of input.metrics) {
      if (!isPlainObject(raw)) throw new AppError('INVALID_ARGUMENT', 'metric 配置项必须是对象');
      const byId = raw.id ? metricById.get(raw.id) : undefined;
      if (raw.id && !byId) throw new AppError('INVALID_ARGUMENT', `待更新指标不属于该考试或不存在：${raw.id}`);
      const metricCode = requiredText(raw.metricCode ?? byId?.metric_code, 'metricCode', 160);
      if (seenCodes.has(metricCode)) throw new AppError('INVALID_ARGUMENT', `同一考试下 metric_code 重复：${metricCode}`);
      seenCodes.add(metricCode);

      const byCode = metricByCode.get(metricCode);
      if (byCode && byId && byCode.id !== byId.id) {
        throw new AppError('CONFLICT', `metric_code ${metricCode} 已被同考试其他指标占用`);
      }
      const before = byId || byCode || null;
      if (before && seenMetricIds.has(before.id)) throw new AppError('INVALID_ARGUMENT', `同一指标被重复提交：${metricCode}`);
      if (before) seenMetricIds.add(before.id);

      const kind = raw.kind ?? before?.kind ?? (raw.subjectCode || raw.examSubjectId || before?.exam_subject_id ? 'SUBJECT' : 'TOTAL');
      if (!METRIC_KINDS.includes(kind)) throw new AppError('INVALID_ARGUMENT', `非法指标 kind：${String(kind)}`);
      const scoreBasis = raw.scoreBasis !== undefined ? assertScoreBasis(raw.scoreBasis) : (before?.score_basis ?? 'OTHER');
      const displayName = requiredText(raw.displayName ?? before?.display_name ?? metricCode, 'displayName', 200);

      let examSubjectId: string | null = raw.examSubjectId === undefined ? (before?.exam_subject_id ?? null) : (raw.examSubjectId || null);
      let linkedCode: string | undefined;
      if (examSubjectId && !examSubjectId.startsWith('new:')) {
        const dbEs = db.prepare('SELECT exam_id, subject_code FROM exam_subject WHERE id=?').get(examSubjectId) as { exam_id: string; subject_code: string } | undefined;
        if (!dbEs || dbEs.exam_id !== examId) {
          throw new AppError('INVALID_ARGUMENT', `指标 ${metricCode} 的 exam_subject_id 不存在或不属于当前考试 exam_id`);
        }
        linkedCode = dbEs.subject_code;
      }
      if (raw.subjectCode) {
        const subjectCode = assertSubjectCode(raw.subjectCode);
        if (linkedCode && linkedCode !== subjectCode) {
          throw new AppError('INVALID_ARGUMENT', `指标 ${metricCode} 的 examSubjectId 与 subjectCode 不一致`);
        }
        linkedCode = subjectCode;
        if (subjectPlans.has(subjectCode)) examSubjectId = String(subjectPlans.get(subjectCode)!.id);
        else if (subjectByCode.has(subjectCode)) examSubjectId = subjectByCode.get(subjectCode)!.id;
        else examSubjectId = `new:${subjectCode}`;
      }

      let maxU: number | null;
      if (raw.maxU !== undefined) {
        maxU = assertNullableNonNegInt(raw.maxU, `${metricCode}.maxU`, true);
      } else if (before) {
        maxU = before.max_u;
      } else if (kind === 'SUBJECT') {
        if (linkedCode && subjectPlans.has(linkedCode)) {
          maxU = (subjectPlans.get(linkedCode)!.values.max_raw_u as number | null) ?? null;
        } else if (linkedCode && subjectByCode.has(linkedCode)) {
          maxU = subjectByCode.get(linkedCode)!.max_raw_u;
        } else if (linkedCode) {
          maxU = defaultMaxRawFor(linkedCode);
        } else maxU = null;
      } else maxU = null;

      if (before && maxU !== null) {
        const maxScore = maxValidScoreForMetric(db, before.id);
        if (maxScore !== null && maxU < maxScore) {
          risks.push(`指标 ${metricCode} 满分调低到 ${maxU / 10000}，低于已有最高有效分 ${maxScore / 10000}，已阻止`);
        }
      }
      if (maxU === null) warnings.push(`指标 ${metricCode} 满分未确认（max_u=null），不能计算得分率`);
      if (scoreBasis === 'OTHER') warnings.push(`指标 ${metricCode} 计分口径为 OTHER（未确认原始/赋分口径），需教师确认后才宜跨考比较`);

      const prevDef = before ? parseJsonObject(before.definition_json) : {};
      const nextDef: Record<string, unknown> = raw.definition !== undefined ? toPlainJson(raw.definition, `${metricCode}.definition`) : { ...prevDef };
      if (scoreBasis === 'OTHER' && nextDef.basisConfirmed === undefined) nextDef.basisConfirmed = false;
      if (before && before.score_basis !== scoreBasis) {
        const hist = Array.isArray(prevDef.basisHistory) ? [...prevDef.basisHistory as unknown[]] : [];
        hist.push({ scoreBasis: before.score_basis, definition: prevDef, note: '原计分口径快照；既有 score_fact 数值未被改写' });
        nextDef.basisHistory = hist;
      }

      const values: Record<string, unknown> = {
        exam_subject_id: examSubjectId, metric_code: metricCode, kind, score_basis: scoreBasis,
        max_u: maxU, definition_json: JSON.stringify(nextDef), display_name: displayName,
      };
      const substantiveChange = Boolean(before && (
        before.max_u !== maxU || before.score_basis !== scoreBasis || before.kind !== kind || before.exam_subject_id !== examSubjectId
        || canonicalJson(prevDef) !== canonicalJson(nextDef)
      ));
      const anyChange = !before || substantiveChange || before.metric_code !== metricCode || before.display_name !== displayName;
      metricsPlan.push({
        op: !before ? 'INSERT' : (anyChange ? 'UPDATE' : 'UNCHANGED'),
        before,
        id: before?.id || `new-metric:${metricCode}`,
        values,
        substantiveChange,
      });
    }
  }

  // Cohort plans.
  const cohortsPlan: Array<PlanEntry<CohortRow>> = [];
  if (input.cohorts) {
    if (!Array.isArray(input.cohorts)) throw new AppError('INVALID_ARGUMENT', 'cohorts 必须是数组');
    const seenIds = new Set<string>();
    for (const raw of input.cohorts) {
      if (!isPlainObject(raw)) throw new AppError('INVALID_ARGUMENT', 'cohort 配置项必须是对象');
      const scopeType = assertScopeType(raw.scopeType);
      const populationKey = requiredText(raw.populationKey, 'populationKey', 200);
      const scopeLabel = requiredText(raw.scopeLabel ?? populationKey, 'scopeLabel', 200);
      const byId = raw.id ? existingCohorts.find((c) => c.id === raw.id) : undefined;
      if (raw.id && !byId) throw new AppError('INVALID_ARGUMENT', `待更新群体不属于该考试或不存在：${raw.id}`);
      const byKey = existingCohorts.find((c) => c.scope_type === scopeType && c.population_key === populationKey);
      if (byKey && byId && byKey.id !== byId.id) throw new AppError('CONFLICT', `群体 ${populationKey} 已与同考试其他群体冲突`);
      const before = byId || byKey || null;
      if (before && seenIds.has(before.id)) throw new AppError('INVALID_ARGUMENT', `同一群体被重复提交：${scopeType}/${populationKey}`);
      if (before) seenIds.add(before.id);

      const stream = raw.stream === undefined ? (before?.stream ?? null) : optionalText(raw.stream, 'stream', 80);
      const selectionGroup = raw.selectionGroup === undefined ? (before?.selection_group ?? null) : optionalText(raw.selectionGroup, 'selectionGroup', 80);
      const rankPolicy = optionalText(raw.rankPolicy, 'rankPolicy', 80) || before?.rank_policy || 'STANDARD_COMPETITION';
      const entityRef = raw.entityRef === undefined ? (before?.entity_ref ?? null) : optionalText(raw.entityRef, 'entityRef', 120);
      const values: Record<string, unknown> = {
        scope_type: scopeType, scope_label: scopeLabel, population_key: populationKey,
        stream, selection_group: selectionGroup, rank_policy: rankPolicy, entity_ref: entityRef,
      };
      const changed = !before || before.scope_label !== scopeLabel || before.stream !== stream
        || before.selection_group !== selectionGroup || before.rank_policy !== rankPolicy || before.entity_ref !== entityRef
        || before.scope_type !== scopeType || before.population_key !== populationKey;
      cohortsPlan.push({
        op: !before ? 'INSERT' : (changed ? 'UPDATE' : 'UNCHANGED'),
        before,
        id: before?.id || `new-cohort:${scopeType}:${populationKey}`,
        values,
        substantiveChange: false,
      });
    }
  }

  // Affected score/rank facts: scores on substantively changed metrics + scores linked to subjects whose maxRawU changes.
  const changedMetricIds = new Set<string>();
  for (const m of metricsPlan) {
    if (m.op === 'UPDATE' && m.before && m.substantiveChange) changedMetricIds.add(m.before.id);
  }
  for (const s of subjectsPlan) {
    if (s.op === 'UPDATE' && s.substantiveChange && s.before) {
      const linked = db.prepare(`SELECT id, metric_code, score_basis FROM score_metric WHERE exam_subject_id=?`).all(s.before.id) as Array<{ id: string; metric_code: string; score_basis: ScoreBasis }>;
      for (const m of linked) {
        changedMetricIds.add(m.id);
        warnings.push(`科目 ${s.before.subject_code} 满分调整会影响指标 ${m.metric_code} 的满分解释`);
      }
    }
  }

  let affectedScoreCount = 0;
  let affectedRankCount = 0;
  const changedIdList = [...changedMetricIds];
  if (changedIdList.length) {
    const ph = placeholders(changedIdList.length);
    affectedScoreCount = (db.prepare(`SELECT COUNT(*) AS c FROM score_fact WHERE active=1 AND metric_id IN (${ph})`).get(...changedIdList) as { c: number }).c;
    affectedRankCount = (db.prepare(`SELECT COUNT(*) AS c FROM rank_fact rf JOIN score_fact sf ON sf.id=rf.score_fact_id WHERE rf.active=1 AND sf.metric_id IN (${ph})`).get(...changedIdList) as { c: number }).c;
  }

  for (const m of metricsPlan) {
    if (m.op !== 'UPDATE' || !m.before || !m.substantiveChange) continue;
    if (m.before.score_basis !== m.values.score_basis) {
      warnings.push(`指标 ${m.before.metric_code} 计分口径由 ${m.before.score_basis} 调整为 ${String(m.values.score_basis)}：不会改写已有 score_fact 分数，但引用该指标口径的历史成绩解释与跨考可比性可能受影响（原口径已记入 definition.basisHistory）`);
      if (affectedScoreCount > 0) warnings.push(`本次口径/满分修订关联到最多 ${affectedScoreCount} 条有效或历史成绩事实与 ${affectedRankCount} 条排名事实，请确认修订范围`);
    }
    if (m.before.max_u !== m.values.max_u && m.before.max_u !== null && m.values.max_u !== null) {
      warnings.push(`指标 ${m.before.metric_code} 满分由 ${m.before.max_u / 10000} 调整为 ${(m.values.max_u as number) / 10000}，原始分跨考比较需重新核对满分一致性`);
    }
  }

  const preview: ExamConfigPreview = {
    canApply: risks.length === 0,
    affectedScoreCount,
    affectedRankCount,
    warnings: Array.from(new Set(warnings)),
    risks: Array.from(new Set(risks)),
    proposed: {
      subjects: subjectsPlan.map((p) => ({ op: p.op, id: p.id, ...p.values })),
      metrics: metricsPlan.map((p) => ({ op: p.op, id: p.id, metricCode: p.values.metric_code, scoreBasis: p.values.score_basis, maxU: p.values.max_u, displayName: p.values.display_name, examSubjectId: p.values.exam_subject_id })),
      cohorts: cohortsPlan.map((p) => ({ op: p.op, id: p.id, scopeType: p.values.scope_type, populationKey: p.values.population_key, scopeLabel: p.values.scope_label })),
    },
  };

  return { preview, subjectsPlan, metricsPlan, cohortsPlan };
}

function findMetricRowByCodeOrId(db: Database.Database, examId: string, id: string, metricCode: string): MetricRow | undefined {
  if (!id.startsWith('new-metric:')) {
    const byId = db.prepare('SELECT * FROM score_metric WHERE id=? AND exam_id=?').get(id, examId) as MetricRow | undefined;
    if (byId) return byId;
  }
  return db.prepare('SELECT * FROM score_metric WHERE exam_id=? AND metric_code=?').get(examId, metricCode) as MetricRow | undefined;
}

export function configureExam(ctx: ServiceContext, input: {
  examId: string;
  subjects?: ExamSubjectInput[];
  metrics?: ExamMetricInput[];
  cohorts?: ExamCohortInput[];
  previewOnly?: boolean;
  guard: WriteGuard & { reason?: string };
}): ConfigureExamResult {
  const examId = requiredText(input?.examId, 'examId', 80);
  const dataRevisionNow = ctx.dbm.getDataRevision();

  if (input.previewOnly === true) {
    const { preview } = prepareExamConfig(ctx.dbm.db, examId, input);
    const item = getExam(ctx, { examId });
    return { ...preview, item, preview, dataRevision: dataRevisionNow };
  }

  assertGuard(input?.guard);
  const res = ctx.dbm.transact(input.guard.expectedRevision, 'MANUAL', input.guard.reason || '配置考试口径与参评群体', (tx) => {
    // Validate and compute full preview before any write so conflicts abort cleanly.
    const prep = prepareExamConfig(tx.db, examId, input);
    if (!prep.preview.canApply) {
      throw new AppError('CONFLICT', prep.preview.risks.join('；') || '口径配置存在冲突，未写入');
    }
    seedDefaultSubjectsInTx(tx);
    const ts = nowIso();

    for (const p of prep.subjectsPlan) {
      const code = String(p.values.subject_code);
      ensureSubjectInTx(tx, code);
      if (p.op === 'INSERT') {
        const id = newId();
        insertRecorded(tx, 'exam_subject', id, { id, exam_id: examId, ...p.values, ...commonCols(ts, tx.nextRevision) });
      } else if (p.op === 'UPDATE' && p.before) {
        updateRecorded(tx, 'exam_subject', p.before.id, p.before as unknown as Record<string, unknown>, { ...p.values, updated_at: ts, revision: tx.nextRevision });
      }
    }

    for (const p of prep.cohortsPlan) {
      if (p.op === 'INSERT') {
        const id = newId();
        insertRecorded(tx, 'exam_cohort', id, { id, exam_id: examId, ...p.values, ...commonCols(ts, tx.nextRevision) });
      } else if (p.op === 'UPDATE' && p.before) {
        updateRecorded(tx, 'exam_cohort', p.before.id, p.before as unknown as Record<string, unknown>, { ...p.values, updated_at: ts, revision: tx.nextRevision });
      }
    }

    // Insert/update metrics sequentially, resolving any newly created exam_subject ids.
    for (const p of prep.metricsPlan) {
      const metricCode = String(p.values.metric_code);
      if (p.op === 'INSERT') {
        let examSubjectId = (p.values.exam_subject_id as string | null) ?? null;
        if (examSubjectId && examSubjectId.startsWith('new:')) {
          const code = examSubjectId.slice(4);
          const es = ensureExamSubjectForMetric(tx, examId, code);
          examSubjectId = es.id;
        }
        const existing = findMetricRowByCodeOrId(tx.db, examId, p.id, metricCode);
        if (existing) {
          updateRecorded(tx, 'score_metric', existing.id, existing as unknown as Record<string, unknown>, {
            ...p.values, exam_subject_id: examSubjectId, updated_at: ts, revision: tx.nextRevision,
          });
        } else {
          const id = newId();
          insertRecorded(tx, 'score_metric', id, {
            id, exam_id: examId, ...p.values, exam_subject_id: examSubjectId, ...commonCols(ts, tx.nextRevision),
          });
        }
      } else if (p.op === 'UPDATE' && p.before) {
        let examSubjectId = (p.values.exam_subject_id as string | null) ?? null;
        if (examSubjectId && examSubjectId.startsWith('new:')) {
          const code = examSubjectId.slice(4);
          const es = ensureExamSubjectForMetric(tx, examId, code);
          examSubjectId = es.id;
        }
        const patch = { ...p.values, exam_subject_id: examSubjectId };
        const nonRevPatch = patch;
        if (beforeMetricDiffers(p.before, nonRevPatch as { exam_subject_id: string | null; metric_code: string; kind: string; score_basis: string; max_u: number | null; definition_json: string; display_name: string })) {
          updateRecorded(tx, 'score_metric', p.before.id, p.before as unknown as Record<string, unknown>, { ...patch, updated_at: ts, revision: tx.nextRevision });
        }
      }
    }
    return prep.preview;
  });

  if (res.changed) notifyMutation(ctx, res.dataRevision, 'exam.configure');
  const item = getExam(ctx, { examId });
  return { ...res.result, item, preview: res.result, dataRevision: res.dataRevision };
}

export function getExamCoverage(ctx: ServiceContext, input: { examId: string }): CoverageSummary {
  const examId = requiredText(input?.examId, 'examId', 80);
  const db = ctx.dbm.db;
  const exam = db.prepare('SELECT id, exam_date, status FROM exam WHERE id=?').get(examId) as { id: string; exam_date: string; status: string } | undefined;
  if (!exam) throw new AppError('NOT_FOUND', '考试不存在');
  const dataRevision = ctx.dbm.getDataRevision();

  const participantRecords = (db.prepare('SELECT COUNT(*) AS c FROM participant WHERE exam_id=?').get(examId) as { c: number }).c;
  const matchedStudents = (db.prepare(`
    SELECT COUNT(DISTINCT p.student_id) AS c FROM participant p JOIN student s ON s.id=p.student_id
    WHERE p.exam_id=? AND s.status <> 'MERGED'
  `).get(examId) as { c: number }).c;
  const effectiveParticipants = (db.prepare(`
    SELECT COUNT(DISTINCT sf.participant_id) AS c
    FROM score_fact sf JOIN participant p ON p.id=sf.participant_id
    WHERE p.exam_id=? AND sf.active=1 AND sf.value_status='VALID' AND sf.quality<>'CONFLICT' AND sf.points_u IS NOT NULL
  `).get(examId) as { c: number }).c;
  const knownAbsent = (db.prepare(`
    SELECT COUNT(DISTINCT sf.participant_id) AS c
    FROM score_fact sf JOIN participant p ON p.id=sf.participant_id
    WHERE p.exam_id=? AND sf.active=1 AND sf.value_status='ABSENT'
  `).get(examId) as { c: number }).c;
  const unknownParticipantRecords = (db.prepare(`SELECT COUNT(*) AS c FROM participant WHERE exam_id=? AND participation_state='UNKNOWN'`).get(examId) as { c: number }).c;

  // Determine roster basis from classes explicitly attached to this exam's participants at exam time.
  const classRows = db.prepare('SELECT DISTINCT historical_class_id AS cid FROM participant WHERE exam_id=? AND historical_class_id IS NOT NULL').all(examId) as Array<{ cid: string }>;
  let expectedParticipants: number | null = null;
  let unknownNotInTable: number | null = null;
  if (classRows.length > 0) {
    const cids = classRows.map((r) => r.cid);
    const ph = placeholders(cids.length);
    const rosterCount = (db.prepare(`
      SELECT COUNT(DISTINCT cm.student_id) AS c
      FROM class_membership cm JOIN student s ON s.id = cm.student_id
      WHERE cm.class_id IN (${ph}) AND cm.status = 'ACTIVE' AND s.status <> 'MERGED'
        AND cm.from_date <= ? AND (cm.to_date IS NULL OR cm.to_date >= ?)
    `).get(...cids, exam.exam_date, exam.exam_date) as { c: number }).c;
    expectedParticipants = rosterCount;
    unknownNotInTable = Math.max(0, rosterCount - participantRecords);
  }

  const items: CoverageItem[] = [];

  // 1. SCORE items: every score_metric in the exam.
  const metrics = db.prepare(`
    SELECT sm.*, es.subject_code
    FROM score_metric sm LEFT JOIN exam_subject es ON es.id = sm.exam_subject_id
    WHERE sm.exam_id=? ORDER BY COALESCE(es.subject_code,''), sm.metric_code, sm.id
  `).all(examId) as Array<MetricRow & { subject_code: string | null }>;

  for (const m of metrics) {
    const stats = db.prepare(`
      SELECT
        COALESCE(SUM(CASE WHEN sf.value_status='VALID' AND sf.quality<>'CONFLICT' THEN 1 ELSE 0 END), 0) AS available,
        COALESCE(SUM(CASE WHEN sf.value_status='ABSENT' THEN 1 ELSE 0 END), 0) AS absent,
        COALESCE(SUM(CASE WHEN sf.value_status='NOT_SELECTED' THEN 1 ELSE 0 END), 0) AS not_selected,
        COALESCE(SUM(CASE WHEN sf.value_status='VALID' AND sf.quality<>'CONFLICT' AND (sf.quality='UNVERIFIED' OR ?='OTHER') THEN 1 ELSE 0 END), 0) AS unverified
      FROM score_fact sf JOIN participant p ON p.id=sf.participant_id
      WHERE sf.metric_id=? AND p.exam_id=? AND sf.active=1
    `).get(m.score_basis, m.id, examId) as { available: number; absent: number; not_selected: number; unverified: number };

    let expectedCount = expectedParticipants;
    if (expectedCount === null) {
      const pop = db.prepare(`
        SELECT mp.valid_count FROM metric_population mp
        JOIN exam_cohort ec ON ec.id = mp.cohort_id
        WHERE mp.metric_id=? AND mp.valid_count IS NOT NULL AND mp.count_basis IN ('SOURCE','COMPUTED_COMPLETE')
        ORDER BY CASE WHEN ec.scope_type='SCHOOL' THEN 0 WHEN ec.scope_type='CLASS' THEN 1 ELSE 2 END, mp.valid_count DESC
        LIMIT 1
      `).get(m.id) as { valid_count: number } | undefined;
      expectedCount = pop ? pop.valid_count : null;
    }

    let status: CoverageItem['verificationStatus'];
    if (stats.available === 0) status = 'MISSING';
    else if (m.score_basis === 'OTHER' || stats.unverified >= stats.available) status = 'UNVERIFIED';
    else if (expectedCount !== null && expectedCount > 0 && stats.available + stats.not_selected >= expectedCount && stats.unverified === 0) status = 'COMPLETE';
    else status = 'PARTIAL';

    const parsedSubject = m.subject_code || (m.metric_code.match(/^subject:([^:]+):/)?.[1] ?? undefined);
    items.push({
      key: `score:${m.metric_code}`,
      label: m.display_name,
      kind: 'SCORE',
      ...(parsedSubject ? { subjectCode: parsedSubject } : {}),
      metricCode: m.metric_code,
      expectedCount,
      availableCount: stats.available,
      knownMissing: stats.absent,
      notSelected: stats.not_selected,
      unverifiedCount: stats.unverified,
      verificationStatus: status,
      ...( { scoreBasis: m.score_basis, maxU: m.max_u, unknownCount: expectedCount !== null ? Math.max(0, expectedCount - stats.available - stats.absent - stats.not_selected) : null } as object),
    } as CoverageItem);
  }

  // 2. RANK items: one per scopeType that has active rank facts.
  const rankScopes = db.prepare(`
    SELECT DISTINCT ec.scope_type
    FROM rank_fact rf
    JOIN score_fact sf ON sf.id = rf.score_fact_id
    JOIN participant p ON p.id = sf.participant_id
    JOIN exam_cohort ec ON ec.id = rf.cohort_id
    WHERE p.exam_id=? AND rf.active=1 AND ec.exam_id=?
    ORDER BY ec.scope_type
  `).all(examId, examId) as Array<{ scope_type: ScopeType }>;

  for (const rs of rankScopes) {
    const scopeType = rs.scope_type;
    const stats = db.prepare(`
      SELECT
        COUNT(DISTINCT CASE WHEN rf.status='VALID' AND sf.quality<>'CONFLICT' THEN sf.participant_id END) AS available,
        COUNT(DISTINCT CASE WHEN rf.status='MISSING' THEN sf.participant_id END) AS missing,
        COUNT(DISTINCT CASE WHEN rf.status='VALID' AND (sf.quality='UNVERIFIED' OR sm.score_basis='OTHER') THEN sf.participant_id END) AS unverified
      FROM rank_fact rf
      JOIN score_fact sf ON sf.id=rf.score_fact_id
      JOIN score_metric sm ON sm.id=sf.metric_id
      JOIN participant p ON p.id=sf.participant_id
      JOIN exam_cohort ec ON ec.id=rf.cohort_id
      WHERE p.exam_id=? AND ec.exam_id=? AND ec.scope_type=? AND rf.active=1
    `).get(examId, examId, scopeType) as { available: number; missing: number; unverified: number };

    let expectedCount: number | null = scopeType === 'CLASS' ? expectedParticipants : null;
    if (expectedCount === null) {
      const pop = db.prepare(`
        SELECT MAX(mp.valid_count) AS n
        FROM metric_population mp JOIN exam_cohort ec ON ec.id=mp.cohort_id
        WHERE ec.exam_id=? AND ec.scope_type=? AND mp.valid_count IS NOT NULL AND mp.count_basis IN ('SOURCE','COMPUTED_COMPLETE')
      `).get(examId, scopeType) as { n: number | null };
      expectedCount = pop.n;
    }
    let status: CoverageItem['verificationStatus'];
    if (stats.available === 0) status = 'MISSING';
    else if (stats.unverified >= stats.available) status = 'UNVERIFIED';
    else if (expectedCount !== null && expectedCount > 0 && stats.available >= expectedCount && stats.unverified === 0) status = 'COMPLETE';
    else status = 'PARTIAL';

    items.push({
      key: `rank:${scopeType}`,
      label: `排名覆盖（${scopeType}）`,
      kind: 'RANK',
      scopeType,
      expectedCount,
      availableCount: stats.available,
      knownMissing: stats.missing,
      unverifiedCount: stats.unverified,
      verificationStatus: status,
      ...(expectedCount === null ? { note: '参考总人数未知：名次可用但禁止换算百分位' } : {}),
    } as CoverageItem);
  }

  // 3. QUESTION and 4. TAG coverage per exam_subject that has questions.
  const examSubjects = db.prepare('SELECT * FROM exam_subject WHERE exam_id=? ORDER BY subject_code ASC, id ASC').all(examId) as ExamSubjectRow[];
  for (const es of examSubjects) {
    const qStats = db.prepare(`
      SELECT COUNT(*) AS total_q,
        SUM(CASE WHEN q.node_kind='LEAF' AND q.count_in_total=1 THEN 1 ELSE 0 END) AS leaf_q
      FROM question q WHERE q.exam_subject_id=? AND q.active=1
    `).get(es.id) as { total_q: number; leaf_q: number | null };
    const totalQ = qStats.total_q || 0;
    if (totalQ === 0) continue;
    const leafQ = qStats.leaf_q || 0;

    // Question leaf coverage by participating students.
    const leafCoverage = db.prepare(`
      WITH leaves AS (
        SELECT id FROM question WHERE exam_subject_id=? AND active=1 AND node_kind='LEAF' AND count_in_total=1
      ),
      per_p AS (
        SELECT p.id AS pid,
          COUNT(DISTINCT CASE WHEN qs.status='VALID' AND qs.quality<>'CONFLICT' THEN qs.question_id END) AS valid_q,
          COUNT(DISTINCT CASE WHEN qs.status='VALID' AND qs.quality='UNVERIFIED' THEN qs.question_id END) AS unver_q
        FROM participant p
        LEFT JOIN question_score qs ON qs.participant_id=p.id AND qs.active=1 AND qs.question_id IN (SELECT id FROM leaves)
        WHERE p.exam_id=?
        GROUP BY p.id
      )
      SELECT
        SUM(CASE WHEN valid_q > 0 THEN 1 ELSE 0 END) AS any_valid,
        SUM(CASE WHEN (SELECT COUNT(*) FROM leaves) > 0 AND valid_q >= (SELECT COUNT(*) FROM leaves) THEN 1 ELSE 0 END) AS full_valid,
        SUM(CASE WHEN unver_q > 0 THEN 1 ELSE 0 END) AS unver_p
      FROM per_p
    `).get(es.id, examId) as { any_valid: number | null; full_valid: number | null; unver_p: number | null };

    const presentRow = db.prepare(`SELECT COUNT(*) AS c FROM participant_subject_state pss JOIN participant p ON p.id=pss.participant_id WHERE p.exam_id=? AND pss.exam_subject_id=? AND pss.status='PRESENT'`).get(examId, es.id) as { c: number };
    const qExpected = expectedParticipants ?? (presentRow.c > 0 ? presentRow.c : (participantRecords > 0 ? participantRecords : null));
    const qAvailable = leafCoverage.any_valid || 0;
    const qFull = leafCoverage.full_valid || 0;
    const qUnver = leafCoverage.unver_p || 0;
    const qStatus: CoverageItem['verificationStatus'] = qAvailable === 0
      ? 'MISSING'
      : (qUnver >= qAvailable ? 'UNVERIFIED'
        : (qExpected !== null && qExpected > 0 && qFull >= (qExpected - (items.find((i) => i.kind === 'SCORE' && i.subjectCode === es.subject_code)?.notSelected || 0)) && qUnver === 0 ? 'COMPLETE' : 'PARTIAL'));

    items.push({
      key: `question:${es.subject_code}`,
      label: `${SUBJECT_DISPLAY_NAMES[es.subject_code] || es.subject_code}逐题叶子覆盖`,
      kind: 'QUESTION',
      subjectCode: es.subject_code,
      expectedCount: qExpected,
      availableCount: qAvailable,
      knownMissing: 0,
      unverifiedCount: qUnver,
      verificationStatus: qStatus,
      ...({ questionCount: totalQ, countableLeafCount: leafQ, fullLeafParticipantCount: qFull } as object),
    } as CoverageItem);

    // Tag coverage: primary confirmed QUESTION_TYPE tags on countable leaves (plus any confirmed tag fallback for display count).
    const tagDictCount = (db.prepare(`SELECT COUNT(*) AS c FROM tag WHERE subject_code=? AND namespace='QUESTION_TYPE' AND active=1`).get(es.subject_code) as { c: number }).c;
    const tagLeafStats = db.prepare(`
      SELECT
        SUM(CASE WHEN EXISTS (
          SELECT 1 FROM question_tag qt JOIN tag t ON t.id=qt.tag_id
          WHERE qt.question_id=q.id AND qt.active=1 AND qt.status='CONFIRMED' AND qt.role='PRIMARY'
            AND t.namespace='QUESTION_TYPE' AND t.active=1
        ) THEN 1 ELSE 0 END) AS tagged,
        SUM(CASE WHEN NOT EXISTS (
          SELECT 1 FROM question_tag qt JOIN tag t ON t.id=qt.tag_id
          WHERE qt.question_id=q.id AND qt.active=1 AND qt.status='CONFIRMED' AND qt.role='PRIMARY'
            AND t.namespace='QUESTION_TYPE' AND t.active=1
        ) AND EXISTS (
          SELECT 1 FROM question_tag qt2 JOIN tag t2 ON t2.id=qt2.tag_id
          WHERE qt2.question_id=q.id AND qt2.active=1 AND qt2.status='PROPOSED' AND t2.namespace='QUESTION_TYPE'
        ) THEN 1 ELSE 0 END) AS proposed_only
      FROM question q WHERE q.exam_subject_id=? AND q.active=1 AND q.node_kind='LEAF' AND q.count_in_total=1
    `).get(es.id) as { tagged: number | null; proposed_only: number | null };

    const tagged = tagLeafStats.tagged || 0;
    const proposedOnly = tagLeafStats.proposed_only || 0;
    let tStatus: CoverageItem['verificationStatus'];
    if (tagDictCount === 0) tStatus = 'NOT_AVAILABLE';
    else if (leafQ === 0 || tagged === 0) tStatus = 'MISSING';
    else if (tagged >= leafQ) tStatus = 'COMPLETE';
    else tStatus = 'PARTIAL';

    items.push({
      key: `tag:${es.subject_code}`,
      label: `${SUBJECT_DISPLAY_NAMES[es.subject_code] || es.subject_code}题型标签覆盖`,
      kind: 'TAG',
      subjectCode: es.subject_code,
      expectedCount: leafQ || null,
      availableCount: tagged,
      knownMissing: 0,
      unverifiedCount: proposedOnly,
      verificationStatus: tStatus,
      ...({ tagDictionaryCount: tagDictCount, countableLeafCount: leafQ, note: tagDictCount === 0 ? '该学科尚未配置题型标签字典，不编造标签' : undefined } as object),
    } as CoverageItem);
  }

  const summary = { complete: 0, partial: 0, missing: 0, unverified: 0 };
  for (const item of items) {
    if (item.verificationStatus === 'COMPLETE') summary.complete++;
    else if (item.verificationStatus === 'PARTIAL') summary.partial++;
    else if (item.verificationStatus === 'MISSING') summary.missing++;
    else if (item.verificationStatus === 'UNVERIFIED') summary.unverified++;
  }

  return {
    examId,
    expectedParticipants,
    participantRecords,
    matchedStudents,
    effectiveParticipants,
    knownAbsent,
    unknownNotInTable,
    items,
    summary,
    dataRevision,
    ...( { unknownParticipantRecords, scoreBasisNote: 'effectiveParticipants 统计至少一门有效非冲突成绩（含真0）的去重 participant；ABSENT/NOT_SELECTED 不计入有效分' } as object),
  } as CoverageSummary;
}

function mapAttachmentRow(db: Database.Database, row: {
  id: string; exam_id: string; exam_subject_id: string | null; object_hash: string; kind: string;
  source_ref_id: string | null; created_at: string; updated_at: string; revision: number;
  size_bytes?: number | null; mime?: string | null; locator_json?: string | null; description?: string | null;
}): Record<string, unknown> {
  let locator: Record<string, unknown> = {};
  if (row.locator_json === undefined && row.source_ref_id) {
    const sr = db.prepare('SELECT locator_json, description FROM source_ref WHERE id=?').get(row.source_ref_id) as { locator_json: string; description: string | null } | undefined;
    locator = parseJsonObject(sr?.locator_json);
    row = { ...row, description: row.description ?? sr?.description ?? null };
  } else {
    locator = parseJsonObject(row.locator_json);
  }
  const safeLocator: Record<string, unknown> = {};
  for (const k of ['fileName', 'originalName', 'objectHash', 'kind', 'locatorNote']) {
    if (locator[k] !== undefined) safeLocator[k] = locator[k];
  }
  const fileName = (typeof locator.fileName === 'string' && locator.fileName)
    || (typeof locator.originalName === 'string' && locator.originalName)
    || `${row.kind.toLowerCase()}-${row.object_hash.slice(0, 8)}`;
  return {
    id: row.id,
    examId: row.exam_id,
    examSubjectId: row.exam_subject_id,
    kind: row.kind,
    objectHash: row.object_hash,
    sizeBytes: row.size_bytes ?? null,
    mime: row.mime ?? null,
    fileName,
    description: row.description ?? null,
    locatorNote: safeLocator.locatorNote ?? null,
    sourceRefId: row.source_ref_id,
    locator: safeLocator,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    revision: row.revision,
  };
}

function getAttachmentItem(db: Database.Database, id: string): Record<string, unknown> {
  const row = db.prepare(`
    SELECT a.*, fo.size_bytes, fo.mime, sr.locator_json, sr.description
    FROM exam_attachment a
    JOIN file_object fo ON fo.sha256=a.object_hash
    LEFT JOIN source_ref sr ON sr.id=a.source_ref_id
    WHERE a.id=?
  `).get(id) as Parameters<typeof mapAttachmentRow>[1] | undefined;
  if (!row) throw new AppError('NOT_FOUND', '考试附件记录不存在');
  return mapAttachmentRow(db, row);
}

function safeAttachmentFileName(filePath: string): string {
  const base = path.basename(String(filePath).replace(/\\/g, '/'));
  const clean = base.replace(/[\0\r\n]/g, '').trim();
  if (!clean || clean === '.' || clean === '..') throw new AppError('INVALID_ARGUMENT', '非法附件文件名');
  return clean.slice(0, 255);
}

export function addExamAttachment(ctx: ServiceContext, input: {
  examId: string;
  examSubjectId?: string | null;
  filePath: string;
  kind: 'PAPER' | 'ANSWER' | 'STATISTICS' | 'OTHER';
  locatorNote?: string;
  guard: WriteGuard;
}): { item: Record<string, unknown>; dataRevision: number } {
  assertGuard(input?.guard);
  const examId = requiredText(input?.examId, 'examId', 80);
  if (!input.filePath || typeof input.filePath !== 'string') throw new AppError('INVALID_ARGUMENT', '必须提供附件 filePath');
  const ext = path.extname(input.filePath).toLowerCase();
  if (!ATTACHMENT_EXTS.has(ext)) {
    throw new AppError('UNSUPPORTED_FORMAT', `不支持的附件类型 ${ext || '(无扩展名)'}：仅允许 .pdf/.docx/.txt/.md，禁止宏文档或可执行文件`);
  }
  const kind = input.kind;
  if (!ATTACHMENT_KINDS.includes(kind)) throw new AppError('INVALID_ARGUMENT', `非法附件类型 kind：${String(kind)}`);
  const locatorNote = input.locatorNote === undefined || input.locatorNote === null ? null : optionalText(input.locatorNote, 'locatorNote', 1000);
  const examSubjectId = input.examSubjectId || null;
  const safeName = safeAttachmentFileName(input.filePath);

  // Validate exam and subject before touching the filesystem.
  const db = ctx.dbm.db;
  if (!db.prepare('SELECT id FROM exam WHERE id=?').get(examId)) throw new AppError('NOT_FOUND', '考试不存在');
  if (examSubjectId && !db.prepare('SELECT id FROM exam_subject WHERE id=? AND exam_id=?').get(examSubjectId, examId)) {
    throw new AppError('INVALID_ARGUMENT', 'examSubjectId 不属于该考试');
  }

  let staged: StagedObject | null = null;
  try {
    try {
      staged = stageObjectFile(ctx.workspaceDir, input.filePath, { maxBytes: MAX_ATTACHMENT_BYTES });
    } catch (err) {
      if (err instanceof AppError) throw err;
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === 'ENOENT') throw new AppError('NOT_FOUND', '附件源文件不存在');
      throw new AppError('IO_ERROR', '无法安全读取附件源文件');
    }

    const findDuplicate = (d: Database.Database) => d.prepare(`
      SELECT id FROM exam_attachment WHERE exam_id=? AND object_hash=? AND kind=? ORDER BY created_at ASC, id ASC LIMIT 1
    `).get(examId, staged!.sha256, kind) as { id: string } | undefined;

    const preDup = findDuplicate(db);
    if (preDup) {
      const infoIssue: Issue = { severity: 'INFO', code: 'ATTACHMENT_DUPLICATE', message: '相同文件已关联到本考试，未重复创建附件记录', candidateId: preDup.id };
      return {
        item: { ...getAttachmentItem(db, preDup.id), duplicate: true, reused: true, message: infoIssue.message, issues: [infoIssue], info: infoIssue },
        dataRevision: ctx.dbm.getDataRevision(),
      };
    }

    try {
      promoteObjectToStore(ctx.workspaceDir, staged);
    } catch (err) {
      if (err instanceof AppError) throw err;
      throw new AppError('IO_ERROR', '附件哈希对象落盘失败');
    }

    const ts = nowIso();
    const res = ctx.dbm.transact(input.guard.expectedRevision, 'MANUAL', input.guard.reason || '关联考试附件', (tx) => {
      if (!tx.db.prepare('SELECT id FROM exam WHERE id=?').get(examId)) throw new AppError('NOT_FOUND', '考试不存在');
      if (examSubjectId && !tx.db.prepare('SELECT id FROM exam_subject WHERE id=? AND exam_id=?').get(examSubjectId, examId)) {
        throw new AppError('INVALID_ARGUMENT', 'examSubjectId 不属于该考试');
      }
      const dup = findDuplicate(tx.db);
      if (dup) return { id: dup.id, duplicate: true };

      const fileObjBefore = tx.db.prepare('SELECT * FROM file_object WHERE sha256=?').get(staged!.sha256);
      insertFileObjectMetadata(tx.db, staged!, ts, tx.nextRevision);
      if (!fileObjBefore) {
        const foAfter = tx.db.prepare('SELECT * FROM file_object WHERE sha256=?').get(staged!.sha256);
        tx.record({ entityType: 'file_object', entityId: staged!.sha256, operation: 'INSERT', before: null, after: foAfter });
      }

      const sourceRefId = newId();
      const locator = {
        fileName: safeName,
        originalName: safeName,
        objectHash: staged!.sha256,
        kind,
        locatorNote,
      };
      insertRecorded(tx, 'source_ref', sourceRefId, {
        id: sourceRefId,
        import_file_id: null,
        sheet_name: null,
        cell_range: null,
        row_number: null,
        column_label: null,
        source_kind: 'MANUAL',
        locator_json: JSON.stringify(locator),
        description: locatorNote,
        ...commonCols(ts, tx.nextRevision),
      });

      const attachmentId = newId();
      insertRecorded(tx, 'exam_attachment', attachmentId, {
        id: attachmentId,
        exam_id: examId,
        exam_subject_id: examSubjectId,
        object_hash: staged!.sha256,
        kind,
        source_ref_id: sourceRefId,
        ...commonCols(ts, tx.nextRevision),
      });
      return { id: attachmentId, duplicate: false };
    });

    if (res.changed) notifyMutation(ctx, res.dataRevision, 'exam.attachment');
    const item = getAttachmentItem(db, res.result.id);
    if (res.result.duplicate) {
      const infoIssue: Issue = { severity: 'INFO', code: 'ATTACHMENT_DUPLICATE', message: '相同文件已关联到本考试，未重复创建附件记录', candidateId: res.result.id };
      return { item: { ...item, duplicate: true, reused: true, message: infoIssue.message, issues: [infoIssue], info: infoIssue }, dataRevision: res.dataRevision };
    }
    return { item: { ...item, duplicate: false, issues: [] }, dataRevision: res.dataRevision };
  } finally {
    if (staged?.stagedPath) {
      try { fs.rmSync(staged.stagedPath, { force: true }); } catch { /* best-effort temp cleanup */ }
    }
  }
}

export function listExamAttachments(ctx: ServiceContext, input: { examId: string; examSubjectId?: string }): Array<Record<string, unknown>> {
  const examId = requiredText(input?.examId, 'examId', 80);
  const params: unknown[] = [examId];
  let where = 'a.exam_id=?';
  if (input.examSubjectId) {
    where += ' AND a.exam_subject_id=?';
    params.push(input.examSubjectId);
  }
  const rows = ctx.dbm.db.prepare(`
    SELECT a.*, fo.size_bytes, fo.mime, sr.locator_json, sr.description
    FROM exam_attachment a
    JOIN file_object fo ON fo.sha256=a.object_hash
    LEFT JOIN source_ref sr ON sr.id=a.source_ref_id
    WHERE ${where}
    ORDER BY a.created_at ASC, a.id ASC
  `).all(...params) as Array<Parameters<typeof mapAttachmentRow>[1]>;
  return rows.map((r) => mapAttachmentRow(ctx.dbm.db, r));
}

function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new AppError('LIMIT_EXCEEDED', message)), ms);
    timer.unref?.();
  });
  return Promise.race([promise, timeout]).finally(() => { if (timer) clearTimeout(timer); });
}

export async function extractAttachmentText(ctx: ServiceContext, input: { attachmentId: string; maxChars?: number }): Promise<{
  text: string;
  pages?: number;
  truncated: boolean;
  warning?: string;
  charCount: number;
} & { totalChars?: number }> {
  const attachmentId = requiredText(input?.attachmentId, 'attachmentId', 80);
  const row = ctx.dbm.db.prepare(`
    SELECT a.object_hash, a.kind, fo.size_bytes, fo.mime, sr.locator_json
    FROM exam_attachment a
    JOIN file_object fo ON fo.sha256=a.object_hash
    LEFT JOIN source_ref sr ON sr.id=a.source_ref_id
    WHERE a.id=?
  `).get(attachmentId) as { object_hash: string; kind: string; size_bytes: number; mime: string; locator_json: string | null } | undefined;
  if (!row) throw new AppError('NOT_FOUND', '考试附件记录不存在');

  const locator = parseJsonObject(row.locator_json);
  const fileName = typeof locator.fileName === 'string' ? locator.fileName : '';
  let ext = path.extname(fileName).toLowerCase();
  if (!ATTACHMENT_EXTS.has(ext)) {
    if (row.mime === 'application/pdf') ext = '.pdf';
    else if (row.mime === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document') ext = '.docx';
    else ext = '.txt';
  }

  const filePath = objectAbsolutePath(ctx.workspaceDir, row.object_hash);
  let stat: fs.Stats;
  try {
    const lst = fs.lstatSync(filePath);
    if (lst.isSymbolicLink() || !lst.isFile()) throw new AppError('IO_ERROR', '附件对象不是普通文件');
    stat = lst;
  } catch (err) {
    if (err instanceof AppError) throw err;
    throw new AppError('NOT_FOUND', '附件哈希副本文件不存在或不可读');
  }
  if (stat.size > MAX_ATTACHMENT_BYTES) throw new AppError('LIMIT_EXCEEDED', '附件超过50MB解析限制');

  const maxChars = input.maxChars === undefined ? 20000 : Math.floor(input.maxChars);
  if (!Number.isFinite(maxChars) || maxChars < 1) throw new AppError('INVALID_ARGUMENT', 'maxChars 必须是正整数');
  const boundedMax = Math.min(maxChars, 500000);

  let fullText = '';
  let pages: number | undefined;
  let warning: string | undefined;

  if (ext === '.txt' || ext === '.md') {
    if (stat.size > MAX_TEXT_ATTACHMENT_BYTES) throw new AppError('LIMIT_EXCEEDED', '纯文本附件超过5MB读取限制');
    const buf = fs.readFileSync(filePath);
    fullText = buf.toString('utf8').replace(/^\uFEFF/, '').replace(/\0/g, '');
  } else if (ext === '.docx') {
    const mammoth = loadNodeModule<{ extractRawText(opts: { path: string }): Promise<{ value: string }> }>('mammoth');
    try {
      const result = await withTimeout(mammoth.extractRawText({ path: filePath }), 20000, 'DOCX 文本提取超时');
      fullText = (result.value || '').replace(/\0/g, '');
    } catch (err) {
      if (err instanceof AppError) throw err;
      throw new AppError('CORRUPT_FILE', 'DOCX 文本提取失败：文件损坏或不是有效的 Word 文档');
    }
    if (!fullText.trim()) warning = 'DOCX 未提取到文本内容，请核对文档或手工录入题干';
  } else if (ext === '.pdf') {
    const pdfParseMod = loadNodeModule<unknown>('pdf-parse/lib/pdf-parse.js');
    const pdfParse = (typeof pdfParseMod === 'function' ? pdfParseMod : (pdfParseMod as { default?: unknown })?.default) as
      (data: Uint8Array, options?: { max?: number }) => Promise<{ text: string; numpages?: number; numrender?: number }>;
    if (typeof pdfParse !== 'function') throw new AppError('IO_ERROR', '本地 PDF 解析模块加载失败');
    try {
      // Copy into a zero-offset Uint8Array: pdf.js v1.10 mishandles pooled Buffer byteOffset.
      const buf = fs.readFileSync(filePath);
      const data = new Uint8Array(buf.length);
      data.set(buf);
      const result = await withTimeout(pdfParse(data, { max: 30 }), 25000, 'PDF 文本提取超时');
      pages = result.numrender ?? result.numpages;
      fullText = (result.text || '').replace(/\0/g, '');
    } catch (err) {
      if (err instanceof AppError) throw err;
      throw new AppError('CORRUPT_FILE', 'PDF 文本提取失败：文件损坏、加密或格式不受支持');
    }
    if (!fullText.replace(/\s+/g, '')) {
      fullText = '';
      warning = SCAN_TEXT_WARNING;
    } else {
      fullText = fullText.trim();
    }
  }

  const truncated = fullText.length > boundedMax;
  const text = truncated ? fullText.slice(0, boundedMax) : fullText;
  return {
    text,
    ...(pages !== undefined ? { pages } : {}),
    truncated,
    ...(warning ? { warning } : {}),
    charCount: text.length,
    totalChars: fullText.length,
  };
}
