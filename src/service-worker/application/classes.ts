import { AppError, newId, nowIso, type PageResult, type WriteGuard } from '../../shared/contracts/common';
import { SUBJECT_DEFAULTS, type ClassDto, type SubjectDto } from '../../shared/contracts/domain';
import type { TxContext } from '../database/connection';
import { notifyMutation, type ServiceContext } from './context';

type DbRow = Record<string, unknown>;

const CLASS_TABLES = new Set(['class', 'subject']);

function requireText(value: unknown, label: string, maxLength: number): string {
  if (typeof value !== 'string') throw new AppError('INVALID_ARGUMENT', `${label}必须为文本`);
  const trimmed = value.trim();
  if (!trimmed) throw new AppError('INVALID_ARGUMENT', `${label}不能为空`);
  if (trimmed.length > maxLength) throw new AppError('INVALID_ARGUMENT', `${label}长度不能超过 ${maxLength} 个字符`);
  return trimmed;
}

function optionalText(value: unknown, label: string, maxLength: number): string | null {
  if (value === undefined || value === null || value === '') return null;
  return requireText(value, label, maxLength);
}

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

function fetchRow(ctx: TxContext, table: string, id: string): DbRow {
  if (!CLASS_TABLES.has(table)) throw new AppError('INVALID_ARGUMENT', '非法表名');
  return ctx.db.prepare(`SELECT * FROM "${table}" WHERE id = ?`).get(id) as DbRow;
}

function updateClassRow(tx: TxContext, id: string, patch: DbRow): boolean {
  const before = fetchRow(tx, 'class', id);
  const effective: DbRow = { ...patch, revision: tx.nextRevision, updated_at: nowIso() };
  const keys = Object.keys(patch).filter((k) => before[k] !== effective[k]);
  if (!keys.length) return false;
  tx.updateRow('class', id, effective);
  tx.record({
    entityType: 'class',
    entityId: id,
    operation: 'UPDATE',
    before,
    after: fetchRow(tx, 'class', id),
    beforeRevision: Number(before.revision ?? tx.currentRevision)
  });
  return true;
}

function toClassDto(row: DbRow, memberCount?: number): ClassDto {
  return {
    id: String(row.id),
    schoolName: String(row.school_name),
    academicYear: String(row.academic_year),
    grade: String(row.grade),
    classCode: String(row.class_code),
    name: String(row.name),
    selectionGroup: row.selection_group === null || row.selection_group === undefined ? null : String(row.selection_group),
    status: row.status === 'ARCHIVED' ? 'ARCHIVED' : 'ACTIVE',
    ...(memberCount !== undefined ? { memberCount } : {}),
    revision: Number(row.revision)
  };
}

function toSubjectDto(row: DbRow): SubjectDto {
  return {
    id: String(row.id),
    code: String(row.code),
    displayName: String(row.display_name),
    group: String(row.group_name),
    isActive: Number(row.is_active) === 1
  };
}

function runClassTransaction<T>(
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

export function translateDbError(err: unknown): unknown {
  if (err instanceof AppError) return err;
  const msg = err instanceof Error ? err.message : String(err);
  if (/UNIQUE constraint failed/i.test(msg)) return new AppError('CONFLICT', '存在重复或冲突的唯一记录', { cause: err });
  if (/FOREIGN KEY constraint failed/i.test(msg)) return new AppError('CONFLICT', '关联记录不存在或仍被引用，操作已取消', { cause: err });
  if (/CHECK constraint failed/i.test(msg)) return new AppError('INVALID_ARGUMENT', '数据不符合约束规则', { cause: err });
  if (/SQLITE_BUSY|SQLITE_LOCKED/i.test(msg)) return new AppError('DB_BUSY', '数据库正忙，请稍后重试', { cause: err });
  return err;
}

/**
 * memberCount 口径：今日有效（from_date <= today 且 to_date 为空或 >= today）、status='ACTIVE'
 * 且所属 student.status='ACTIVE' 的去重学生数，避免已转出或归档学生重复计入。
 */
export function listClasses(
  ctx: ServiceContext,
  input?: {
    filter?: { search?: string; status?: 'ACTIVE' | 'ARCHIVED' | 'ALL'; academicYear?: string; grade?: string };
    page?: number;
    pageSize?: number;
    includeArchived?: boolean;
  }
): PageResult<ClassDto> {
  const filter = input?.filter ?? {};
  const page = clampPage(input?.page, 1, 100000);
  const pageSize = clampPage(input?.pageSize, 50, 200);
  const where: string[] = [];
  const params: unknown[] = [];

  if (filter.status === 'ARCHIVED') where.push("c.status = 'ARCHIVED'");
  else if (filter.status === 'ALL') {
    // no status restriction
  } else if (filter.status === 'ACTIVE') where.push("c.status = 'ACTIVE'");
  else if (!input?.includeArchived) where.push("c.status = 'ACTIVE'");

  if (filter.academicYear !== undefined && String(filter.academicYear).trim() !== '') {
    where.push('c.academic_year = ?');
    params.push(String(filter.academicYear).trim());
  }
  if (filter.grade !== undefined && String(filter.grade).trim() !== '') {
    where.push('c.grade = ?');
    params.push(String(filter.grade).trim());
  }
  const search = filter.search === undefined ? '' : String(filter.search).trim();
  if (search) {
    where.push('(instr(c.name, ?) > 0 OR instr(c.class_code, ?) > 0 OR instr(c.grade, ?) > 0 OR instr(c.school_name, ?) > 0 OR instr(COALESCE(c.selection_group, \'\'), ?) > 0)');
    params.push(search, search, search, search, search);
  }

  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const totalRow = ctx.dbm.db.prepare(`SELECT COUNT(*) AS c FROM class c ${whereSql}`).get(...params) as { c: number };
  const rows = ctx.dbm.db.prepare(`
    SELECT c.*,
      (SELECT COUNT(DISTINCT cm.student_id)
       FROM class_membership cm
       JOIN student s ON s.id = cm.student_id AND s.status = 'ACTIVE'
       WHERE cm.class_id = c.id AND cm.status = 'ACTIVE'
         AND cm.from_date <= date('now') AND (cm.to_date IS NULL OR cm.to_date >= date('now'))) AS member_count
    FROM class c
    ${whereSql}
    ORDER BY c.academic_year DESC, c.grade ASC, c.class_code ASC, c.id ASC
    LIMIT ? OFFSET ?
  `).all(...params, pageSize, (page - 1) * pageSize) as DbRow[];

  return {
    items: rows.map((r) => toClassDto(r, Number(r.member_count ?? 0))),
    total: Number(totalRow.c),
    page,
    pageSize,
    dataRevision: ctx.dbm.getDataRevision()
  };
}

export function createClass(
  ctx: ServiceContext,
  input: {
    data: {
      schoolName: string;
      academicYear: string;
      grade: string;
      classCode: string;
      name?: string;
      selectionGroup?: string | null;
    };
    guard: WriteGuard;
  }
): { item: ClassDto; dataRevision: number } {
  const guard = requireGuard(input?.guard, false);
  const data = input?.data;
  if (!data || typeof data !== 'object') throw new AppError('INVALID_ARGUMENT', '缺少班级数据');

  const schoolName = requireText(data.schoolName, '学校名称', 100);
  const academicYear = requireText(data.academicYear, '学年', 32);
  const grade = requireText(data.grade, '年级', 32);
  const classCode = requireText(typeof data.classCode === 'number' ? String(data.classCode) : data.classCode, '班号', 32);
  const name = data.name === undefined || data.name === null || data.name === '' ? `${grade}（${classCode}）班` : requireText(data.name, '班级名称', 100);
  const selectionGroup = optionalText(data.selectionGroup, '选科组合', 64);

  const res = runClassTransaction(ctx, guard, 'MANUAL', guard.reason, (tx) => {
    const dup = tx.db.prepare('SELECT id FROM class WHERE school_name=? AND academic_year=? AND grade=? AND class_code=?')
      .get(schoolName, academicYear, grade, classCode);
    if (dup) throw new AppError('CONFLICT', '同学校、学年、年级的班号已存在', { details: { classCode } });

    const id = newId();
    const ts = nowIso();
    const row = {
      id,
      school_name: schoolName,
      academic_year: academicYear,
      grade,
      class_code: classCode,
      name,
      selection_group: selectionGroup,
      status: 'ACTIVE',
      created_at: ts,
      updated_at: ts,
      revision: tx.nextRevision
    };
    tx.insertRow('class', row);
    const after = fetchRow(tx, 'class', id);
    tx.record({ entityType: 'class', entityId: id, operation: 'INSERT', before: null, after, beforeRevision: null });
    return toClassDto(after, 0);
  });

  return { item: res.result, dataRevision: res.dataRevision };
}

export function updateClass(
  ctx: ServiceContext,
  input: {
    id: string;
    patch: Partial<{
      schoolName: string;
      academicYear: string;
      grade: string;
      classCode: string;
      name: string;
      selectionGroup: string | null;
    }>;
    guard: WriteGuard & { reason: string };
  }
): { item: ClassDto; dataRevision: number } {
  const guard = requireGuard(input?.guard, true);
  if (!input?.id || typeof input.id !== 'string') throw new AppError('INVALID_ARGUMENT', '缺少班级 ID');
  const patch = input.patch ?? {};

  const res = runClassTransaction(ctx, guard, 'MANUAL', guard.reason.trim(), (tx) => {
    const current = tx.db.prepare('SELECT * FROM class WHERE id=?').get(input.id) as DbRow | undefined;
    if (!current) throw new AppError('NOT_FOUND', '班级不存在');

    const schoolName = patch.schoolName !== undefined ? requireText(patch.schoolName, '学校名称', 100) : String(current.school_name);
    const academicYear = patch.academicYear !== undefined ? requireText(patch.academicYear, '学年', 32) : String(current.academic_year);
    const grade = patch.grade !== undefined ? requireText(patch.grade, '年级', 32) : String(current.grade);
    const classCodeRaw = patch.classCode !== undefined ? patch.classCode : String(current.class_code);
    const classCode = requireText(typeof classCodeRaw === 'number' ? String(classCodeRaw) : classCodeRaw, '班号', 32);
    const name = patch.name !== undefined ? requireText(patch.name, '班级名称', 100) : String(current.name);
    const selectionGroup = patch.selectionGroup !== undefined ? optionalText(patch.selectionGroup, '选科组合', 64) : (current.selection_group as string | null);

    const dup = tx.db.prepare(`
      SELECT id FROM class
      WHERE school_name=? AND academic_year=? AND grade=? AND class_code=? AND id <> ?
    `).get(schoolName, academicYear, grade, classCode, input.id);
    if (dup) throw new AppError('CONFLICT', '同学校、学年、年级的班号已存在', { details: { classCode } });

    updateClassRow(tx, input.id, {
      school_name: schoolName,
      academic_year: academicYear,
      grade,
      class_code: classCode,
      name,
      selection_group: selectionGroup
    });
    // 历史考试归属（participant.historical_class_id / class_label_snapshot）刻意不更新。
    const after = fetchRow(tx, 'class', input.id);
    return toClassDto(after);
  });

  return { item: res.result, dataRevision: res.dataRevision };
}

export function archiveClass(
  ctx: ServiceContext,
  input: { id: string; guard: WriteGuard & { reason: string } }
): { item: ClassDto; dataRevision: number; warnings?: string[] } {
  const guard = requireGuard(input?.guard, true);
  if (!input?.id || typeof input.id !== 'string') throw new AppError('INVALID_ARGUMENT', '缺少班级 ID');
  const warnings: string[] = [];
  const today = nowIso().slice(0, 10);

  const res = runClassTransaction(ctx, guard, 'MANUAL', guard.reason.trim(), (tx) => {
    const current = tx.db.prepare('SELECT * FROM class WHERE id=?').get(input.id) as DbRow | undefined;
    if (!current) throw new AppError('NOT_FOUND', '班级不存在');

    const future = tx.db.prepare(`
      SELECT COUNT(*) AS c FROM class_membership
      WHERE class_id=? AND status='ACTIVE' AND from_date > ?
    `).get(input.id, today) as { c: number };
    if (Number(future.c) > 0) {
      warnings.push(`该班级仍有 ${Number(future.c)} 条未来生效的 ACTIVE 成员关系，归档不会删除历史与成员记录`);
    }

    updateClassRow(tx, input.id, { status: 'ARCHIVED' });
    return toClassDto(fetchRow(tx, 'class', input.id));
  });

  return { item: res.result, dataRevision: res.dataRevision, ...(warnings.length ? { warnings } : {}) };
}

export function ensureDefaultSubjects(ctx: ServiceContext): void {
  const codes = SUBJECT_DEFAULTS.map((s) => s.code);
  const placeholders = codes.map(() => '?').join(',');
  const existing = ctx.dbm.db.prepare(`SELECT code FROM subject WHERE code IN (${placeholders})`).all(...codes) as Array<{ code: string }>;
  const existingCodes = new Set(existing.map((r) => r.code));
  const missing = SUBJECT_DEFAULTS.filter((s) => !existingCodes.has(s.code));
  if (!missing.length) return;

  try {
    const res = ctx.dbm.transact(null, 'MANUAL', '初始化默认学科', (tx) => {
      const stillExisting = new Set(
        (tx.db.prepare(`SELECT code FROM subject WHERE code IN (${placeholders})`).all(...codes) as Array<{ code: string }>).map((r) => r.code)
      );
      for (const def of missing) {
        if (stillExisting.has(def.code)) continue;
        let id = `sub_${def.code}`;
        if (tx.db.prepare('SELECT 1 FROM subject WHERE id=?').get(id)) id = newId();
        const ts = nowIso();
        tx.insertRow('subject', {
          id,
          code: def.code,
          display_name: def.displayName,
          group_name: def.group,
          is_active: 1,
          created_at: ts,
          updated_at: ts,
          revision: tx.nextRevision
        });
        const after = fetchRow(tx, 'subject', id);
        tx.record({ entityType: 'subject', entityId: id, operation: 'INSERT', before: null, after, beforeRevision: null });
      }
    });
    if (res.changed) notifyMutation(ctx, res.dataRevision, '初始化默认学科');
  } catch (err) {
    throw translateDbError(err);
  }
}

export function listSubjects(ctx: ServiceContext, input?: { includeInactive?: boolean }): SubjectDto[] {
  const count = (ctx.dbm.db.prepare('SELECT COUNT(*) AS c FROM subject').get() as { c: number }).c;
  if (Number(count) === 0) ensureDefaultSubjects(ctx);
  const where = input?.includeInactive ? '' : 'WHERE is_active = 1';
  const rows = ctx.dbm.db.prepare(`SELECT * FROM subject ${where}`).all() as DbRow[];
  const order = new Map(SUBJECT_DEFAULTS.map((s, i) => [s.code, i]));
  rows.sort((a, b) => {
    const ai = order.has(String(a.code)) ? order.get(String(a.code))! : 1000;
    const bi = order.has(String(b.code)) ? order.get(String(b.code))! : 1000;
    if (ai !== bi) return ai - bi;
    const cmp = String(a.display_name).localeCompare(String(b.display_name), 'zh-CN');
    return cmp !== 0 ? cmp : String(a.code).localeCompare(String(b.code));
  });
  return rows.map(toSubjectDto);
}

export function saveSubject(
  ctx: ServiceContext,
  input: {
    data: { id?: string; code: string; displayName: string; group?: string; isActive?: boolean };
    guard: WriteGuard;
  }
): { item: SubjectDto; dataRevision: number } {
  const guard = requireGuard(input?.guard, false);
  const data = input?.data;
  if (!data || typeof data !== 'object') throw new AppError('INVALID_ARGUMENT', '缺少学科数据');
  const code = requireText(data.code, '学科代码', 64);
  if (/\s/.test(code)) throw new AppError('INVALID_ARGUMENT', '学科代码不能包含空白字符');
  const displayName = requireText(data.displayName, '学科名称', 50);

  const res = runClassTransaction(ctx, guard, 'MANUAL', guard.reason, (tx) => {
    let current: DbRow | undefined;
    if (data.id !== undefined && data.id !== null && String(data.id).trim() !== '') {
      current = tx.db.prepare('SELECT * FROM subject WHERE id=?').get(String(data.id).trim()) as DbRow | undefined;
    }
    if (!current) current = tx.db.prepare('SELECT * FROM subject WHERE code=?').get(code) as DbRow | undefined;

    if (current) {
      const currentCode = String(current.code);
      const id = String(current.id);
      if (code !== currentCode) {
        const examRefs = (tx.db.prepare('SELECT COUNT(*) AS c FROM exam_subject WHERE subject_code=?').get(currentCode) as { c: number }).c;
        const tagRefs = (tx.db.prepare('SELECT COUNT(*) AS c FROM tag WHERE subject_code=?').get(currentCode) as { c: number }).c;
        const curRefs = (tx.db.prepare('SELECT COUNT(*) AS c FROM curriculum_package WHERE subject_code=?').get(currentCode) as { c: number }).c;
        if (Number(examRefs) + Number(tagRefs) + Number(curRefs) > 0) {
          throw new AppError('CONFLICT', '学科代码已被考试或标签引用，不允许修改 code，只能修改名称、分组或启停状态');
        }
        const codeOwner = tx.db.prepare('SELECT id FROM subject WHERE code=?').get(code) as DbRow | undefined;
        if (codeOwner && String(codeOwner.id) !== id) throw new AppError('CONFLICT', '学科代码已存在');
      }
      const groupName = data.group !== undefined ? requireText(data.group, '学科分组', 40) : String(current.group_name);
      const isActive = data.isActive !== undefined ? Boolean(data.isActive) : Number(current.is_active) === 1;
      const patch: DbRow = {
        code,
        display_name: displayName,
        group_name: groupName,
        is_active: isActive ? 1 : 0
      };
      const before = fetchRow(tx, 'subject', id);
      const effective: DbRow = { ...patch, revision: tx.nextRevision, updated_at: nowIso() };
      if (Object.keys(patch).some((k) => before[k] !== effective[k])) {
        tx.updateRow('subject', id, effective);
        tx.record({
          entityType: 'subject',
          entityId: id,
          operation: 'UPDATE',
          before,
          after: fetchRow(tx, 'subject', id),
          beforeRevision: Number(before.revision ?? tx.currentRevision)
        });
      }
      return toSubjectDto(fetchRow(tx, 'subject', id));
    }

    const codeOwner = tx.db.prepare('SELECT id FROM subject WHERE code=?').get(code);
    if (codeOwner) throw new AppError('CONFLICT', '学科代码已存在');
    const id = data.id !== undefined && data.id !== null && String(data.id).trim() ? String(data.id).trim() : `sub_${code}`;
    if (tx.db.prepare('SELECT 1 FROM subject WHERE id=?').get(id)) throw new AppError('CONFLICT', '学科 ID 已存在');
    const groupName = data.group !== undefined ? requireText(data.group, '学科分组', 40) : '校本选修';
    const isActive = data.isActive !== undefined ? Boolean(data.isActive) : true;
    const ts = nowIso();
    tx.insertRow('subject', {
      id,
      code,
      display_name: displayName,
      group_name: groupName,
      is_active: isActive ? 1 : 0,
      created_at: ts,
      updated_at: ts,
      revision: tx.nextRevision
    });
    const after = fetchRow(tx, 'subject', id);
    tx.record({ entityType: 'subject', entityId: id, operation: 'INSERT', before: null, after, beforeRevision: null });
    return toSubjectDto(after);
  });

  return { item: res.result, dataRevision: res.dataRevision };
}
