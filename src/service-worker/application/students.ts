import { AppError, newId, nowIso, type PageResult, type WriteGuard } from '../../shared/contracts/common';
import type {
  MembershipDto,
  StudentDto,
  StudentIdentifierDto,
  StudentNoteDto
} from '../../shared/contracts/domain';
import type { TxContext } from '../database/connection';
import { translateDbError } from './classes';
import { notifyMutation, type ServiceContext } from './context';
import { assertNoVerifiedIdentifierOverlap, normalizeName } from './identity-matcher';

export { matchStudentCandidates, assertNoVerifiedIdentifierOverlap } from './identity-matcher';
export {
  previewMerge,
  commitMerge,
  confirmMerge,
  unmergeStudent,
  repairAssociation,
  reassignParticipantStudent,
  reassignIdentifier,
  type MergePreviewResult,
  type CommitMergeResult
} from './students-merge';

export type IdentifierKind = 'STUDENT_NO' | 'CANDIDATE_NO' | 'ADMISSION_NO' | 'OTHER';

export interface StudentIdentifierInput {
  id?: string;
  kind: IdentifierKind;
  value: string;
  issuer?: string;
  verified?: boolean;
  validFrom?: string | null;
  validTo?: string | null;
  examId?: string | null;
}

export interface CreateStudentData {
  displayName: string;
  gender?: string | null;
  identifiers?: StudentIdentifierInput[];
  classId?: string | null;
  fromDate?: string | null;
  selectionGroup?: string | null;
  closePrevious?: boolean;
}

type DbRow = Record<string, unknown>;

const AUDITED_TABLES = new Set([
  'student', 'student_identifier', 'class_membership', 'student_note', 'source_ref', 'followup'
]);
const IDENTIFIER_KINDS = new Set<string>(['STUDENT_NO', 'CANDIDATE_NO', 'ADMISSION_NO', 'OTHER']);

function requireGuard(guard: WriteGuard | undefined, requireReason: true): WriteGuard & { reason: string };
function requireGuard(guard: WriteGuard | undefined, requireReason: false): WriteGuard;
function requireGuard(guard: WriteGuard | undefined, requireReason: boolean): WriteGuard {
  if (!guard || !Number.isInteger(guard.expectedRevision) || guard.expectedRevision < 0) {
    throw new AppError('INVALID_ARGUMENT', '缺少有效的 expectedRevision');
  }
  if (requireReason && (typeof guard.reason !== 'string' || !guard.reason.trim())) {
    throw new AppError('INVALID_ARGUMENT', '该操作必须填写操作理由');
  }
  return guard;
}

function clampPage(value: number | undefined, fallback: number, max: number): number {
  if (value === undefined || value === null || Number.isNaN(value)) return fallback;
  if (!Number.isInteger(value) || value < 1) throw new AppError('INVALID_ARGUMENT', '分页参数无效');
  return Math.min(max, value);
}

export function isValidIsoDate(value: unknown): value is string {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const d = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === value;
}

function requireIsoDate(value: unknown, label: string): string {
  if (!isValidIsoDate(value)) throw new AppError('INVALID_ARGUMENT', `${label}须为有效的 YYYY-MM-DD 日期`);
  return value;
}

function addDays(date: string, days: number): string {
  const d = new Date(`${date}T00:00:00.000Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function rangesOverlap(aStart: string, aEnd: string | null, bStart: string, bEnd: string | null): boolean {
  const aEndVal = aEnd || '9999-12-31';
  const bEndVal = bEnd || '9999-12-31';
  return aStart <= bEndVal && bStart <= aEndVal;
}

function nullableTrim(value: unknown, label: string, maxLen: number): string | null {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string') throw new AppError('INVALID_ARGUMENT', `${label}必须为文本`);
  const trimmed = value.trim();
  if (!trimmed) return null;
  if (trimmed.length > maxLen) throw new AppError('INVALID_ARGUMENT', `${label}长度不能超过 ${maxLen} 个字符`);
  return trimmed;
}

function normalizeDisplayName(value: unknown): string {
  if (typeof value !== 'string') throw new AppError('INVALID_ARGUMENT', '姓名必须为文本');
  const name = value.trim();
  const len = Array.from(name).length;
  if (len < 1 || len > 50) throw new AppError('INVALID_ARGUMENT', '姓名 trim 后长度须为 1..50 个字符');
  return name;
}

function normalizeGender(value: unknown): string | null {
  return nullableTrim(value, '性别', 20);
}

interface NormalizedIdentifier {
  id?: string;
  kind: IdentifierKind;
  issuer: string;
  valueText: string;
  verified: boolean;
  validFrom: string | null;
  validTo: string | null;
  examId: string | null;
}

function normalizeIdentifier(raw: StudentIdentifierInput): NormalizedIdentifier {
  if (!raw || typeof raw !== 'object') throw new AppError('INVALID_ARGUMENT', '编号数据无效');
  if (!IDENTIFIER_KINDS.has(String(raw.kind))) throw new AppError('INVALID_ARGUMENT', '编号类型无效');
  const valueText = typeof raw.value === 'number' ? String(raw.value) : raw.value;
  if (typeof valueText !== 'string' || !valueText.trim()) throw new AppError('INVALID_ARGUMENT', '编号值不能为空');
  const value = valueText.trim();
  if (value.length > 100) throw new AppError('INVALID_ARGUMENT', '编号长度不能超过 100 个字符');
  const issuer = raw.issuer === undefined || raw.issuer === null || raw.issuer === ''
    ? 'DEFAULT_SCHOOL'
    : (typeof raw.issuer === 'string' && raw.issuer.trim() ? raw.issuer.trim() : (() => { throw new AppError('INVALID_ARGUMENT', '编号发行方无效'); })());
  if (issuer.length > 80) throw new AppError('INVALID_ARGUMENT', '编号发行方长度不能超过 80 个字符');
  const validFrom = raw.validFrom === undefined || raw.validFrom === null ? null : requireIsoDate(raw.validFrom, '编号生效日期');
  const validTo = raw.validTo === undefined || raw.validTo === null ? null : requireIsoDate(raw.validTo, '编号失效日期');
  if (validFrom && validTo && validFrom > validTo) throw new AppError('INVALID_ARGUMENT', '编号有效期开始日期不能晚于结束日期');
  const examId = raw.examId === undefined || raw.examId === null || raw.examId === '' ? null : String(raw.examId).trim();
  const id = raw.id !== undefined && raw.id !== null && String(raw.id).trim() ? String(raw.id).trim() : undefined;
  return {
    ...(id ? { id } : {}),
    kind: raw.kind,
    issuer,
    valueText: value,
    verified: Boolean(raw.verified ?? false),
    validFrom,
    validTo,
    examId
  };
}

function identifierNaturalKey(item: { kind: string; issuer: string; valueText: string; examId: string | null; validFrom: string | null }): string {
  return JSON.stringify([item.kind, item.issuer, item.valueText, item.examId || '', item.validFrom || '']);
}

function assertIdentifierReferences(tx: TxContext, item: NormalizedIdentifier): void {
  if (item.examId) {
    const exam = tx.db.prepare('SELECT id FROM exam WHERE id=?').get(item.examId);
    if (!exam) throw new AppError('NOT_FOUND', '编号关联的考试不存在');
  }
}

function assertVerifiedAvailable(
  ctx: ServiceContext,
  tx: TxContext,
  item: { kind: string; issuer: string; valueText: string; validFrom: string | null; validTo: string | null; examId: string | null; verified: boolean },
  overlapStudentIdExclusion: string,
  excludeRowId?: string
): void {
  if (!item.verified) return;
  assertNoVerifiedIdentifierOverlap(ctx, {
    studentId: overlapStudentIdExclusion,
    issuer: item.issuer,
    kind: item.kind,
    valueText: item.valueText,
    validFrom: item.validFrom,
    validTo: item.validTo,
    examId: item.examId,
    verified: true
  });
  const sameSlot = tx.db.prepare(`
    SELECT id, exam_id, valid_from FROM student_identifier
    WHERE verified=1 AND issuer=? AND kind=? AND value_text=?
  `).all(item.issuer, item.kind, item.valueText) as Array<{ id: string; exam_id: string | null; valid_from: string | null }>;
  for (const r of sameSlot) {
    if (excludeRowId && r.id === excludeRowId) continue;
    if ((r.exam_id || '') === (item.examId || '') && (r.valid_from || '') === (item.validFrom || '')) {
      throw new AppError('CONFLICT', '该已验证编号槽位已被其他记录占用');
    }
  }
}

function createManualSourceRef(tx: TxContext, action: string, description: string): string {
  const id = newId();
  const ts = nowIso();
  tx.insertRow('source_ref', {
    id,
    import_file_id: null,
    sheet_name: null,
    cell_range: null,
    row_number: null,
    column_label: null,
    source_kind: 'MANUAL',
    locator_json: JSON.stringify({ action }),
    description,
    created_at: ts,
    updated_at: ts,
    revision: tx.nextRevision
  });
  const after = tx.db.prepare('SELECT * FROM source_ref WHERE id=?').get(id) as DbRow;
  tx.record({ entityType: 'source_ref', entityId: id, operation: 'INSERT', before: null, after, beforeRevision: null });
  return id;
}

function insertIdentifierRow(
  tx: TxContext,
  studentId: string,
  item: NormalizedIdentifier,
  sourceRefId: string
): string {
  const id = newId();
  const ts = nowIso();
  tx.insertRow('student_identifier', {
    id,
    student_id: studentId,
    issuer: item.issuer,
    kind: item.kind,
    value_text: item.valueText,
    valid_from: item.validFrom,
    valid_to: item.validTo,
    exam_id: item.examId,
    verified: item.verified ? 1 : 0,
    source_ref_id: sourceRefId,
    created_at: ts,
    updated_at: ts,
    revision: tx.nextRevision
  });
  const after = tx.db.prepare('SELECT * FROM student_identifier WHERE id=?').get(id) as DbRow;
  tx.record({ entityType: 'student_identifier', entityId: id, operation: 'INSERT', before: null, after, beforeRevision: null });
  return id;
}

function updateRowWithAudit(tx: TxContext, table: string, id: string, patch: DbRow): boolean {
  if (!AUDITED_TABLES.has(table)) throw new AppError('INVALID_ARGUMENT', '不允许写入该表');
  const before = tx.db.prepare(`SELECT * FROM "${table}" WHERE id=?`).get(id) as DbRow | undefined;
  if (!before) throw new AppError('NOT_FOUND', '待修改记录不存在');
  const effective: DbRow = { ...patch, revision: tx.nextRevision, updated_at: nowIso() };
  const changed = Object.keys(patch).some((k) => before[k] !== effective[k]);
  if (!changed) return false;
  tx.updateRow(table, id, effective);
  const after = tx.db.prepare(`SELECT * FROM "${table}" WHERE id=?`).get(id) as DbRow;
  tx.record({ entityType: table, entityId: id, operation: 'UPDATE', before, after, beforeRevision: Number(before.revision ?? tx.currentRevision) });
  return true;
}

function runStudentTransaction<T>(
  ctx: ServiceContext,
  guard: WriteGuard,
  kind: 'MANUAL',
  reason: string | undefined,
  work: (tx: TxContext) => T
): { result: T; dataRevision: number; changed: boolean } {
  try {
    const res = ctx.dbm.transact(guard.expectedRevision, kind, reason, work);
    if (res.changed) notifyMutation(ctx, res.dataRevision, reason);
    return res;
  } catch (err) {
    throw translateDbError(err);
  }
}

function mapIdentifier(row: DbRow): StudentIdentifierDto {
  return {
    id: String(row.id),
    studentId: String(row.student_id),
    issuer: String(row.issuer),
    kind: row.kind as IdentifierKind,
    valueText: String(row.value_text),
    validFrom: row.valid_from === null || row.valid_from === undefined ? null : String(row.valid_from),
    validTo: row.valid_to === null || row.valid_to === undefined ? null : String(row.valid_to),
    examId: row.exam_id === null || row.exam_id === undefined ? null : String(row.exam_id),
    verified: Number(row.verified) === 1,
    sourceRefId: row.source_ref_id === null || row.source_ref_id === undefined ? null : String(row.source_ref_id)
  };
}

function mapMembership(row: DbRow): MembershipDto {
  return {
    id: String(row.id),
    studentId: String(row.student_id),
    classId: String(row.class_id),
    className: row.class_name === null || row.class_name === undefined ? undefined : String(row.class_name),
    fromDate: String(row.from_date),
    toDate: row.to_date === null || row.to_date === undefined ? null : String(row.to_date),
    selectionGroup: row.selection_group === null || row.selection_group === undefined ? null : String(row.selection_group),
    status: String(row.status),
    isPrimary: Number(row.is_primary) === 1,
    sourceRefId: row.source_ref_id === null || row.source_ref_id === undefined ? null : String(row.source_ref_id)
  };
}

function mapNote(row: DbRow): StudentNoteDto {
  return {
    id: String(row.id),
    studentId: String(row.student_id),
    kind: String(row.kind),
    text: String(row.text),
    authorLabel: String(row.author_label),
    createdAt: String(row.created_at)
  };
}

function pickCurrentMembership(rows: Array<{ from_date: string; to_date: string | null; status: string; id: string; class_id: string; class_name?: string | null }>, today: string): { classId: string; className: string | null } | null {
  const active = rows.filter((r) => r.status === 'ACTIVE');
  if (!active.length) return null;
  const effective = active.filter((r) => r.from_date <= today && (r.to_date === null || r.to_date >= today));
  const pool = effective.length ? effective : active;
  pool.sort((a, b) => {
    if (a.from_date !== b.from_date) return b.from_date.localeCompare(a.from_date);
    return b.id.localeCompare(a.id);
  });
  const best = pool[0];
  return { classId: best.class_id, className: best.class_name === undefined || best.class_name === null ? null : best.class_name };
}

function toStudentBase(row: DbRow): Omit<StudentDto, 'identifiers' | 'memberships' | 'notes' | 'currentClassId' | 'currentClassName' | 'examCount' | 'followupCount'> {
  return {
    id: String(row.id),
    displayName: String(row.display_name),
    gender: row.gender === null || row.gender === undefined ? null : String(row.gender),
    status: row.status as StudentDto['status'],
    mergedIntoId: row.merged_into_id === null || row.merged_into_id === undefined ? null : String(row.merged_into_id),
    revision: Number(row.revision)
  };
}

export function getStudent(ctx: ServiceContext, input: { studentId: string }): StudentDto {
  const studentId = input?.studentId;
  if (!studentId || typeof studentId !== 'string') throw new AppError('INVALID_ARGUMENT', '缺少学生 ID');
  const row = ctx.dbm.db.prepare('SELECT * FROM student WHERE id=?').get(studentId) as DbRow | undefined;
  if (!row) throw new AppError('NOT_FOUND', '学生不存在', { details: { studentId } });

  const identifiers = (ctx.dbm.db.prepare('SELECT * FROM student_identifier WHERE student_id=? ORDER BY created_at ASC, id ASC').all(studentId) as DbRow[]).map(mapIdentifier);
  const membershipRows = ctx.dbm.db.prepare(`
    SELECT cm.*, c.name AS class_name
    FROM class_membership cm JOIN class c ON c.id = cm.class_id
    WHERE cm.student_id=?
    ORDER BY cm.from_date ASC, cm.id ASC
  `).all(studentId) as DbRow[];
  const notes = (ctx.dbm.db.prepare('SELECT * FROM student_note WHERE student_id=? ORDER BY created_at ASC, id ASC').all(studentId) as DbRow[]).map(mapNote);
  const examCount = (ctx.dbm.db.prepare('SELECT COUNT(DISTINCT exam_id) AS c FROM participant WHERE student_id=?').get(studentId) as { c: number }).c;
  const followupCount = (ctx.dbm.db.prepare('SELECT COUNT(*) AS c FROM followup WHERE student_id=?').get(studentId) as { c: number }).c;
  const current = pickCurrentMembership(membershipRows.map((r) => ({
    from_date: String(r.from_date),
    to_date: r.to_date === null ? null : String(r.to_date),
    status: String(r.status),
    id: String(r.id),
    class_id: String(r.class_id),
    class_name: r.class_name === null ? null : String(r.class_name)
  })), nowIso().slice(0, 10));

  return {
    ...toStudentBase(row),
    identifiers,
    memberships: membershipRows.map(mapMembership),
    notes,
    currentClassId: current ? current.classId : null,
    currentClassName: current ? current.className : null,
    examCount: Number(examCount),
    followupCount: Number(followupCount)
  };
}

export function listStudents(
  ctx: ServiceContext,
  input?: {
    filter?: { search?: string; classId?: string; status?: 'ACTIVE' | 'ARCHIVED' | 'MERGED' | 'ALL'; selectionGroup?: string; identifier?: string };
    page?: number;
    pageSize?: number;
    sort?: string;
  }
): PageResult<StudentDto> {
  const filter = input?.filter ?? {};
  const page = clampPage(input?.page, 1, 100000);
  const pageSize = clampPage(input?.pageSize, 50, 200);
  const today = nowIso().slice(0, 10);
  const where: string[] = [];
  const params: unknown[] = [];

  const status = filter.status === undefined ? 'ACTIVE' : filter.status;
  if (status !== 'ALL') {
    if (!['ACTIVE', 'ARCHIVED', 'MERGED'].includes(status)) throw new AppError('INVALID_ARGUMENT', '学生状态筛选无效');
    where.push('s.status = ?');
    params.push(status);
  }

  const search = filter.search === undefined ? '' : String(filter.search).trim();
  if (search) {
    where.push('(instr(s.display_name, ?) > 0 OR EXISTS (SELECT 1 FROM student_identifier si WHERE si.student_id = s.id AND instr(si.value_text, ?) > 0))');
    params.push(search, search);
  }
  if (filter.identifier !== undefined && String(filter.identifier).trim() !== '') {
    where.push('EXISTS (SELECT 1 FROM student_identifier si WHERE si.student_id = s.id AND instr(si.value_text, ?) > 0)');
    params.push(String(filter.identifier).trim());
  }
  if (filter.classId !== undefined && String(filter.classId).trim() !== '') {
    where.push(`EXISTS (
      SELECT 1 FROM class_membership cm
      WHERE cm.student_id = s.id AND cm.class_id = ? AND cm.status = 'ACTIVE'
        AND cm.from_date <= ? AND (cm.to_date IS NULL OR cm.to_date >= ?)
    )`);
    params.push(String(filter.classId).trim(), today, today);
  }
  if (filter.selectionGroup !== undefined && String(filter.selectionGroup).trim() !== '') {
    where.push(`EXISTS (
      SELECT 1 FROM class_membership cm JOIN class c ON c.id = cm.class_id
      WHERE cm.student_id = s.id AND cm.status = 'ACTIVE'
        AND cm.from_date <= ? AND (cm.to_date IS NULL OR cm.to_date >= ?)
        AND (cm.selection_group = ? OR c.selection_group = ?)
    )`);
    const sg = String(filter.selectionGroup).trim();
    params.push(today, today, sg, sg);
  }

  const sortMap: Record<string, string> = {
    name_asc: 's.display_name ASC, s.id ASC',
    name_desc: 's.display_name DESC, s.id ASC',
    created_asc: 's.created_at ASC, s.id ASC',
    created_desc: 's.created_at DESC, s.id ASC',
    createdAt_asc: 's.created_at ASC, s.id ASC',
    createdAt_desc: 's.created_at DESC, s.id ASC'
  };
  const sortKey = input?.sort === undefined || input.sort === '' ? 'name_asc' : input.sort;
  const orderBy = sortMap[sortKey];
  if (!orderBy) throw new AppError('INVALID_ARGUMENT', '不支持的排序字段', { details: { sort: sortKey } });

  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const total = Number((ctx.dbm.db.prepare(`SELECT COUNT(*) AS c FROM student s ${whereSql}`).get(...params) as { c: number }).c);
  const rows = ctx.dbm.db.prepare(`SELECT s.* FROM student s ${whereSql} ORDER BY ${orderBy} LIMIT ? OFFSET ?`)
    .all(...params, pageSize, (page - 1) * pageSize) as DbRow[];

  if (!rows.length) {
    return { items: [], total, page, pageSize, dataRevision: ctx.dbm.getDataRevision() };
  }

  const ids = rows.map((r) => String(r.id));
  const placeholders = ids.map(() => '?').join(',');
  // 绑定列表与占位符严格一一对应，所有外部值均参数化。
  const idParams = ids;

  const idRows = ctx.dbm.db.prepare(`SELECT * FROM student_identifier WHERE student_id IN (${placeholders}) ORDER BY created_at ASC, id ASC`).all(...idParams) as DbRow[];
  const idsByStudent = new Map<string, StudentIdentifierDto[]>();
  for (const r of idRows) {
    const key = String(r.student_id);
    const arr = idsByStudent.get(key) ?? [];
    arr.push(mapIdentifier(r));
    idsByStudent.set(key, arr);
  }

  const cmRows = ctx.dbm.db.prepare(`
    SELECT cm.*, c.name AS class_name FROM class_membership cm JOIN class c ON c.id = cm.class_id
    WHERE cm.student_id IN (${placeholders})
  `).all(...idParams) as DbRow[];
  const cmByStudent = new Map<string, DbRow[]>();
  for (const r of cmRows) {
    const key = String(r.student_id);
    const arr = cmByStudent.get(key) ?? [];
    arr.push(r);
    cmByStudent.set(key, arr);
  }

  const examRows = ctx.dbm.db.prepare(`SELECT student_id, COUNT(DISTINCT exam_id) AS c FROM participant WHERE student_id IN (${placeholders}) GROUP BY student_id`).all(...idParams) as Array<{ student_id: string; c: number }>;
  const examByStudent = new Map(examRows.map((r) => [r.student_id, Number(r.c)]));
  const followRows = ctx.dbm.db.prepare(`SELECT student_id, COUNT(*) AS c FROM followup WHERE student_id IN (${placeholders}) GROUP BY student_id`).all(...idParams) as Array<{ student_id: string; c: number }>;
  const followByStudent = new Map(followRows.map((r) => [r.student_id, Number(r.c)]));

  const items = rows.map((row) => {
    const id = String(row.id);
    const mList = (cmByStudent.get(id) ?? []).map((r) => ({
      from_date: String(r.from_date),
      to_date: r.to_date === null ? null : String(r.to_date),
      status: String(r.status),
      id: String(r.id),
      class_id: String(r.class_id),
      class_name: r.class_name === null || r.class_name === undefined ? null : String(r.class_name)
    }));
    const current = pickCurrentMembership(mList, today);
    return {
      ...toStudentBase(row),
      identifiers: idsByStudent.get(id) ?? [],
      currentClassId: current ? current.classId : null,
      currentClassName: current ? current.className : null,
      examCount: examByStudent.get(id) ?? 0,
      followupCount: followByStudent.get(id) ?? 0
    };
  });

  return { items, total, page, pageSize, dataRevision: ctx.dbm.getDataRevision() };
}

export function createStudent(
  ctx: ServiceContext,
  input: {
    data: CreateStudentData;
    guard: WriteGuard;
  }
): { item: StudentDto; dataRevision: number; warnings: string[] } {
  const guard = requireGuard(input?.guard, false);
  const data = input?.data;
  if (!data || typeof data !== 'object') throw new AppError('INVALID_ARGUMENT', '缺少学生数据');
  const displayName = normalizeDisplayName(data.displayName);
  const gender = data.gender === undefined ? null : normalizeGender(data.gender);
  const rawIdentifiers = data.identifiers === undefined ? [] : data.identifiers;
  if (!Array.isArray(rawIdentifiers)) throw new AppError('INVALID_ARGUMENT', 'identifiers 必须为数组');
  const normalizedIds: NormalizedIdentifier[] = [];
  const seenKeys = new Set<string>();
  for (const raw of rawIdentifiers) {
    const item = normalizeIdentifier(raw);
    const key = identifierNaturalKey(item);
    if (seenKeys.has(key)) continue;
    seenKeys.add(key);
    normalizedIds.push(item);
  }

  const classId = data.classId === undefined || data.classId === null || data.classId === '' ? null : String(data.classId).trim();
  const fromDate = data.fromDate === undefined || data.fromDate === null || data.fromDate === '' ? nowIso().slice(0, 10) : requireIsoDate(data.fromDate, '归属开始日期');
  const selectionGroup = data.selectionGroup === undefined ? undefined : nullableTrim(data.selectionGroup, '选科组合', 64);

  let sameNameCount = 0;
  const res = runStudentTransaction(ctx, guard, 'MANUAL', guard.reason, (tx) => {
    sameNameCount = Number((tx.db.prepare("SELECT COUNT(*) AS c FROM student WHERE display_name=? AND status='ACTIVE'").get(displayName) as { c: number }).c);
    let classRow: DbRow | undefined;
    if (classId) {
      classRow = tx.db.prepare('SELECT * FROM class WHERE id=?').get(classId) as DbRow | undefined;
      if (!classRow) throw new AppError('NOT_FOUND', '所属班级不存在');
    }
    for (const item of normalizedIds) {
      assertIdentifierReferences(tx, item);
      assertVerifiedAvailable(ctx, tx, item, '__new_student__');
    }

    const manualRefId = normalizedIds.length || classId ? createManualSourceRef(tx, 'createStudent', '手动建档来源') : null;
    const id = newId();
    const ts = nowIso();
    tx.insertRow('student', {
      id,
      display_name: displayName,
      gender,
      status: 'ACTIVE',
      merged_into_id: null,
      created_at: ts,
      updated_at: ts,
      revision: tx.nextRevision
    });
    const studentAfter = tx.db.prepare('SELECT * FROM student WHERE id=?').get(id) as DbRow;
    tx.record({ entityType: 'student', entityId: id, operation: 'INSERT', before: null, after: studentAfter, beforeRevision: null });

    for (const item of normalizedIds) insertIdentifierRow(tx, id, item, manualRefId!);

    if (classId && classRow) {
      const cmId = newId();
      const cmRow = {
        id: cmId,
        student_id: id,
        class_id: classId,
        from_date: fromDate,
        to_date: null,
        selection_group: selectionGroup !== undefined ? selectionGroup : (classRow.selection_group as string | null),
        status: 'ACTIVE',
        is_primary: 1,
        source_ref_id: manualRefId,
        created_at: ts,
        updated_at: ts,
        revision: tx.nextRevision
      };
      tx.insertRow('class_membership', cmRow);
      const after = tx.db.prepare('SELECT * FROM class_membership WHERE id=?').get(cmId) as DbRow;
      tx.record({ entityType: 'class_membership', entityId: cmId, operation: 'INSERT', before: null, after, beforeRevision: null });
    }

    return getStudent(ctx, { studentId: id });
  });

  const warnings = sameNameCount > 0
    ? [`存在同名学生 ${sameNameCount} 人（含新建档案共 ${sameNameCount + 1} 人同名），已保留独立身份，不会自动合并`]
    : [];
  return { item: res.result, dataRevision: res.dataRevision, warnings };
}

export function updateStudent(
  ctx: ServiceContext,
  input: {
    id: string;
    patch: {
      displayName?: string;
      gender?: string | null;
      identifiers?: StudentIdentifierInput[];
      replaceIdentifiers?: boolean;
    };
    guard: WriteGuard & { reason: string };
  }
): { item: StudentDto; dataRevision: number; warnings?: string[] } {
  const guard = requireGuard(input?.guard, true);
  if (!input?.id || typeof input.id !== 'string') throw new AppError('INVALID_ARGUMENT', '缺少学生 ID');
  const patch = input.patch ?? {};
  const hasDisplayName = patch.displayName !== undefined;
  const displayName = hasDisplayName ? normalizeDisplayName(patch.displayName) : undefined;
  const hasGender = Object.prototype.hasOwnProperty.call(patch, 'gender');
  const gender = hasGender ? normalizeGender(patch.gender) : undefined;
  if (patch.identifiers !== undefined && !Array.isArray(patch.identifiers)) throw new AppError('INVALID_ARGUMENT', 'identifiers 必须为数组');
  const replaceIdentifiers = Boolean(patch.replaceIdentifiers);
  const rawIds = patch.identifiers ?? [];
  const normalizedIncoming = rawIds.map(normalizeIdentifier);
  const warnings: string[] = [];

  const res = runStudentTransaction(ctx, guard, 'MANUAL', guard.reason.trim(), (tx) => {
    const current = tx.db.prepare('SELECT * FROM student WHERE id=?').get(input.id) as DbRow | undefined;
    if (!current) throw new AppError('NOT_FOUND', '学生不存在');
    if (current.status === 'MERGED') throw new AppError('CONFLICT', '学生已合并，请修改保留的目标档案');

    const studentPatch: DbRow = {};
    if (hasDisplayName) studentPatch.display_name = displayName;
    if (hasGender) studentPatch.gender = gender;
    updateRowWithAudit(tx, 'student', input.id, studentPatch);

    if (hasDisplayName && displayName && displayName !== current.display_name) {
      const sameName = Number((tx.db.prepare("SELECT COUNT(*) AS c FROM student WHERE display_name=? AND status='ACTIVE' AND id<>?").get(displayName, input.id) as { c: number }).c);
      if (sameName > 0) warnings.push(`存在同名学生 ${sameName} 人，已保留独立身份`);
    }

    let manualRefId: string | null = null;
    const ensureManualRef = (): string => {
      if (!manualRefId) manualRefId = createManualSourceRef(tx, 'updateStudent', guard.reason.trim());
      return manualRefId;
    };

    if (patch.identifiers !== undefined || replaceIdentifiers) {
      const existing = tx.db.prepare('SELECT * FROM student_identifier WHERE student_id=? ORDER BY created_at ASC, id ASC').all(input.id) as DbRow[];
      const byId = new Map(existing.map((r) => [String(r.id), r]));
      const usedIds = new Set<string>();
      const keptIds = new Set<string>();
      const seenIncomingNatural = new Set<string>();

      for (const inc of normalizedIncoming) {
        let match: DbRow | undefined;
        if (inc.id) {
          const candidate = byId.get(inc.id);
          if (!candidate) throw new AppError('NOT_FOUND', '要修改的编号记录不属于该学生');
          match = candidate;
        } else {
          const key = identifierNaturalKey(inc);
          if (seenIncomingNatural.has(key)) continue;
          seenIncomingNatural.add(key);
          match = existing.find((r) => !usedIds.has(String(r.id)) && identifierNaturalKey({
            kind: String(r.kind),
            issuer: String(r.issuer),
            valueText: String(r.value_text),
            examId: r.exam_id === null ? null : String(r.exam_id),
            validFrom: r.valid_from === null ? null : String(r.valid_from)
          }) === key);
        }

        if (match) {
          const matchId = String(match.id);
          usedIds.add(matchId);
          keptIds.add(matchId);
          const matchedById = Boolean(inc.id);
          const raw = findRawForIdentifier(rawIds, inc, matchedById);
          const hasField = (f: 'validFrom' | 'validTo' | 'examId') => Boolean(raw && Object.prototype.hasOwnProperty.call(raw, f));
          const next: NormalizedIdentifier = {
            kind: raw ? inc.kind : (match.kind as IdentifierKind),
            issuer: raw ? inc.issuer : String(match.issuer),
            valueText: raw ? inc.valueText : String(match.value_text),
            verified: raw?.verified !== undefined ? Boolean(raw.verified) : Number(match.verified) === 1,
            validFrom: hasField('validFrom') ? inc.validFrom : (match.valid_from === null ? null : String(match.valid_from)),
            validTo: hasField('validTo') ? inc.validTo : (match.valid_to === null ? null : String(match.valid_to)),
            examId: hasField('examId') ? inc.examId : (match.exam_id === null ? null : String(match.exam_id))
          };
          assertIdentifierReferences(tx, next);
          assertVerifiedAvailable(ctx, tx, next, input.id, matchId);
          updateRowWithAudit(tx, 'student_identifier', matchId, {
            kind: next.kind,
            issuer: next.issuer,
            value_text: next.valueText,
            verified: next.verified ? 1 : 0,
            valid_from: next.validFrom,
            valid_to: next.validTo,
            exam_id: next.examId,
            source_ref_id: match.source_ref_id ?? null
          });
        } else {
          assertIdentifierReferences(tx, inc);
          assertVerifiedAvailable(ctx, tx, inc, input.id);
          insertIdentifierRow(tx, input.id, inc, ensureManualRef());
        }
      }

      if (replaceIdentifiers) {
        for (const row of existing) {
          const id = String(row.id);
          if (keptIds.has(id)) continue;
          tx.db.prepare('DELETE FROM student_identifier WHERE id=?').run(id);
          tx.record({
            entityType: 'student_identifier',
            entityId: id,
            operation: 'ARCHIVE',
            before: row,
            after: { ...row, deleted: true },
            beforeRevision: Number(row.revision ?? tx.currentRevision)
          });
        }
      }
    }

    return getStudent(ctx, { studentId: input.id });
  });

  return { item: res.result, dataRevision: res.dataRevision, ...(warnings.length ? { warnings } : {}) };
}

function findRawForIdentifier(rawIds: StudentIdentifierInput[], inc: NormalizedIdentifier, matchedById: boolean): StudentIdentifierInput | undefined {
  return rawIds.find((r) => {
    if (matchedById) return r.id !== undefined && String(r.id) === inc.id;
    return r.kind === inc.kind && String(r.value).trim() === inc.valueText &&
      (r.issuer === undefined || r.issuer === null || r.issuer === '' ? 'DEFAULT_SCHOOL' : String(r.issuer).trim()) === inc.issuer &&
      (r.examId ? String(r.examId).trim() : null) === inc.examId &&
      (r.validFrom || null) === inc.validFrom;
  });
}

export function archiveStudent(
  ctx: ServiceContext,
  input: { id: string; guard: WriteGuard & { reason: string } }
): { item: StudentDto; dataRevision: number } {
  const guard = requireGuard(input?.guard, true);
  if (!input?.id || typeof input.id !== 'string') throw new AppError('INVALID_ARGUMENT', '缺少学生 ID');

  const res = runStudentTransaction(ctx, guard, 'MANUAL', guard.reason.trim(), (tx) => {
    const current = tx.db.prepare('SELECT * FROM student WHERE id=?').get(input.id) as DbRow | undefined;
    if (!current) throw new AppError('NOT_FOUND', '学生不存在');
    if (current.status === 'MERGED') throw new AppError('CONFLICT', '学生已被合并，不能单独归档');
    updateRowWithAudit(tx, 'student', input.id, { status: 'ARCHIVED' });
    return getStudent(ctx, { studentId: input.id });
  });

  return { item: res.result, dataRevision: res.dataRevision };
}

export function setMembership(
  ctx: ServiceContext,
  input: {
    studentId: string;
    classId: string;
    fromDate: string;
    toDate?: string | null;
    selectionGroup?: string | null;
    isPrimary?: boolean;
    closePrevious?: boolean;
    guard: WriteGuard & { reason: string };
  }
): { item: MembershipDto; dataRevision: number } {
  const guard = requireGuard(input?.guard, true);
  const studentId = input?.studentId;
  const classId = input?.classId;
  if (!studentId || typeof studentId !== 'string') throw new AppError('INVALID_ARGUMENT', '缺少学生 ID');
  if (!classId || typeof classId !== 'string') throw new AppError('INVALID_ARGUMENT', '缺少班级 ID');
  const fromDate = requireIsoDate(input.fromDate, '归属开始日期');
  const toDate = input.toDate === undefined || input.toDate === null ? null : requireIsoDate(input.toDate, '归属结束日期');
  if (toDate !== null && fromDate > toDate) throw new AppError('INVALID_ARGUMENT', '归属开始日期不能晚于结束日期');
  const isPrimary = input.isPrimary === undefined ? true : Boolean(input.isPrimary);
  const closePrevious = Boolean(input.closePrevious);

  const res = runStudentTransaction(ctx, guard, 'MANUAL', guard.reason.trim(), (tx) => {
    const student = tx.db.prepare('SELECT * FROM student WHERE id=?').get(studentId) as DbRow | undefined;
    if (!student) throw new AppError('NOT_FOUND', '学生不存在');
    if (student.status === 'MERGED') throw new AppError('CONFLICT', '学生已合并，请对目标档案设置成员关系');
    const cls = tx.db.prepare('SELECT * FROM class WHERE id=?').get(classId) as DbRow | undefined;
    if (!cls) throw new AppError('NOT_FOUND', '班级不存在');

    const conflicts = isPrimary
      ? (tx.db.prepare("SELECT * FROM class_membership WHERE student_id=? AND status='ACTIVE' AND is_primary=1").all(studentId) as DbRow[])
        .filter((r) => rangesOverlap(fromDate, toDate, String(r.from_date), r.to_date === null ? null : String(r.to_date)))
      : [];

    if (conflicts.length && !closePrevious) {
      throw new AppError('CONFLICT', '该时段已存在主行政班归属，不能重叠；如需转班请确认关闭原归属', {
        details: { conflictCount: conflicts.length }
      });
    }

    for (const old of conflicts) {
      const oldFrom = String(old.from_date);
      if (oldFrom < fromDate) {
        const truncatedTo = addDays(fromDate, -1);
        updateRowWithAudit(tx, 'class_membership', String(old.id), { to_date: truncatedTo });
      } else {
        updateRowWithAudit(tx, 'class_membership', String(old.id), { status: 'ENDED' });
      }
    }

    const sourceRefId = createManualSourceRef(tx, 'setMembership', guard.reason.trim());
    const id = newId();
    const ts = nowIso();
    const selectionGroup = input.selectionGroup !== undefined ? nullableTrim(input.selectionGroup, '选科组合', 64) : (cls.selection_group as string | null);
    tx.insertRow('class_membership', {
      id,
      student_id: studentId,
      class_id: classId,
      from_date: fromDate,
      to_date: toDate,
      selection_group: selectionGroup,
      status: 'ACTIVE',
      is_primary: isPrimary ? 1 : 0,
      source_ref_id: sourceRefId,
      created_at: ts,
      updated_at: ts,
      revision: tx.nextRevision
    });
    const after = tx.db.prepare(`
      SELECT cm.*, c.name AS class_name FROM class_membership cm JOIN class c ON c.id=cm.class_id WHERE cm.id=?
    `).get(id) as DbRow;
    tx.record({ entityType: 'class_membership', entityId: id, operation: 'INSERT', before: null, after: fetchMembershipOnly(tx, id), beforeRevision: null });
    return mapMembership(after);
  });

  return { item: res.result, dataRevision: res.dataRevision };
}

function fetchMembershipOnly(tx: TxContext, id: string): DbRow {
  return tx.db.prepare('SELECT * FROM class_membership WHERE id=?').get(id) as DbRow;
}

export const assignMembership = setMembership;

export function addStudentNote(
  ctx: ServiceContext,
  input: {
    studentId: string;
    kind?: string;
    text: string;
    authorLabel?: string;
    guard: WriteGuard;
  }
): { item: StudentNoteDto; dataRevision: number } {
  const guard = requireGuard(input?.guard, false);
  const studentId = input?.studentId;
  if (!studentId || typeof studentId !== 'string') throw new AppError('INVALID_ARGUMENT', '缺少学生 ID');
  if (typeof input.text !== 'string' || !input.text.trim()) throw new AppError('INVALID_ARGUMENT', '备注内容不能为空');
  const text = input.text.trim();
  if (text.length > 5000) throw new AppError('INVALID_ARGUMENT', '备注内容不能超过 5000 个字符');
  const kind = input.kind === undefined || input.kind === null || String(input.kind).trim() === '' ? 'GENERAL' : String(input.kind).trim();
  const authorLabel = input.authorLabel === undefined || input.authorLabel === null || String(input.authorLabel).trim() === '' ? '教师' : String(input.authorLabel).trim();

  const res = runStudentTransaction(ctx, guard, 'MANUAL', guard.reason, (tx) => {
    const student = tx.db.prepare('SELECT * FROM student WHERE id=?').get(studentId) as DbRow | undefined;
    if (!student) throw new AppError('NOT_FOUND', '学生不存在');
    const id = newId();
    const ts = nowIso();
    tx.insertRow('student_note', {
      id,
      student_id: studentId,
      kind,
      text,
      author_label: authorLabel,
      created_at: ts,
      updated_at: ts,
      revision: tx.nextRevision
    });
    const after = tx.db.prepare('SELECT * FROM student_note WHERE id=?').get(id) as DbRow;
    tx.record({ entityType: 'student_note', entityId: id, operation: 'INSERT', before: null, after, beforeRevision: null });
    return mapNote(after);
  });

  return { item: res.result, dataRevision: res.dataRevision };
}

export function deleteStudentNote(
  ctx: ServiceContext,
  input: { studentId: string; noteId: string; guard: WriteGuard & { reason: string } }
): { dataRevision: number } {
  const guard = requireGuard(input?.guard, true);
  const { studentId, noteId } = input ?? {};
  if (!studentId || !noteId) throw new AppError('INVALID_ARGUMENT', '缺少学生或备注 ID');

  const res = runStudentTransaction(ctx, guard, 'MANUAL', guard.reason.trim(), (tx) => {
    const row = tx.db.prepare('SELECT * FROM student_note WHERE id=? AND student_id=?').get(noteId, studentId) as DbRow | undefined;
    if (!row) throw new AppError('NOT_FOUND', '备注不存在或不属于该学生');
    tx.db.prepare('DELETE FROM student_note WHERE id=?').run(noteId);
    tx.record({
      entityType: 'student_note',
      entityId: noteId,
      operation: 'ARCHIVE',
      before: row,
      after: { ...row, deleted: true },
      beforeRevision: Number(row.revision ?? tx.currentRevision)
    });
    return true;
  });

  return { dataRevision: res.dataRevision };
}

export { normalizeName };
