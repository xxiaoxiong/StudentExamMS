import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DatabaseManager } from '@service/database/connection';
import { RevisionQueryCache } from '@service/database/revision';
import type { ServiceContext } from '@service/application/context';
import {
  archiveClass,
  createClass,
  ensureDefaultSubjects,
  listClasses,
  listSubjects,
  saveSubject,
  updateClass
} from '@service/application/classes';
import {
  addStudentNote,
  archiveStudent,
  commitMerge,
  createStudent,
  deleteStudentNote,
  getStudent,
  listStudents,
  previewMerge,
  reassignIdentifier,
  reassignParticipantStudent,
  setMembership,
  unmergeStudent,
  updateStudent
} from '@service/application/students';
import { matchStudentCandidates } from '@service/application/identity-matcher';
import { AppError, POINTS_UNIT } from '@shared/contracts/common';

let tmp = '';
const opened: DatabaseManager[] = [];

function track(dbm: DatabaseManager): DatabaseManager {
  opened.push(dbm);
  return dbm;
}

function closeTracked(dbm: DatabaseManager): void {
  const idx = opened.indexOf(dbm);
  if (idx >= 0) opened.splice(idx, 1);
  dbm.close();
}

function newDb(fileName = 'academic.sqlite', wsId = 'ws-test'): DatabaseManager {
  return track(new DatabaseManager(path.join(tmp, fileName), wsId));
}

function makeCtx(dbm: DatabaseManager): ServiceContext {
  return { dbm, workspaceDir: tmp, cache: new RevisionQueryCache() };
}

function guard(dbm: DatabaseManager, reason: string): { expectedRevision: number; reason: string };
function guard(dbm: DatabaseManager, reason?: undefined): { expectedRevision: number; reason?: undefined };
function guard(dbm: DatabaseManager, reason?: string): { expectedRevision: number; reason?: string } {
  return { expectedRevision: dbm.getDataRevision(), ...(reason ? { reason } : {}) };
}

function expectAppError(fn: () => unknown, code: AppError['code'], match?: string | RegExp): AppError {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(AppError);
    const e = err as AppError;
    expect(e.code).toBe(code);
    if (match !== undefined) {
      if (typeof match === 'string') expect(e.message).toContain(match);
      else expect(e.message).toMatch(match);
    }
    return e;
  }
  throw new Error(`Expected AppError(${code}) but call succeeded`);
}

function expectFkClean(dbm: DatabaseManager): void {
  expect(dbm.db.pragma('foreign_key_check')).toEqual([]);
}

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'st-stu-cls-'));
});

afterEach(() => {
  for (const m of opened.splice(0).reverse()) {
    try { m.close(); } catch { /* ignore */ }
  }
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

function seedExam(
  dbm: DatabaseManager,
  id: string,
  date: string,
  name = '合成测试考试'
): { examId: string; metricId: string; chineseMetricId: string; cohortId: string; sourceRefId: string } {
  ensureDefaultSubjects(makeCtx(dbm));
  const ts = new Date().toISOString();
  const metricId = `m_math_${id}`;
  const chineseMetricId = `m_chinese_${id}`;
  const cohortId = `coh_${id}`;
  const sourceRefId = `src_${id}`;
  dbm.db.transaction(() => {
    dbm.db.prepare("INSERT INTO exam(id,name,exam_date,status,created_at,updated_at,revision) VALUES(?,?,?,'ACTIVE',?,?,0)")
      .run(id, name, date, ts, ts);
    dbm.db.prepare("INSERT INTO exam_subject(id,exam_id,subject_code,max_raw_u,status,created_at,updated_at,revision) VALUES(?,?,?,1500000,'ACTIVE',?,?,0)")
      .run(`es_math_${id}`, id, 'math', ts, ts);
    dbm.db.prepare("INSERT INTO exam_subject(id,exam_id,subject_code,max_raw_u,status,created_at,updated_at,revision) VALUES(?,?,?,1500000,'ACTIVE',?,?,0)")
      .run(`es_chinese_${id}`, id, 'chinese', ts, ts);
    dbm.db.prepare("INSERT INTO score_metric(id,exam_id,exam_subject_id,metric_code,kind,score_basis,max_u,definition_json,display_name,created_at,updated_at,revision) VALUES(?,?,?,'subject:math:raw','SUBJECT','RAW',1500000,'{}','数学',?,?,0)")
      .run(metricId, id, `es_math_${id}`, ts, ts);
    dbm.db.prepare("INSERT INTO score_metric(id,exam_id,exam_subject_id,metric_code,kind,score_basis,max_u,definition_json,display_name,created_at,updated_at,revision) VALUES(?,?,?,'subject:chinese:raw','SUBJECT','RAW',1500000,'{}','语文',?,?,0)")
      .run(chineseMetricId, id, `es_chinese_${id}`, ts, ts);
    dbm.db.prepare("INSERT INTO exam_cohort(id,exam_id,scope_type,scope_label,population_key,rank_policy,created_at,updated_at,revision) VALUES(?,?,'SCHOOL','全校','school','STANDARD_COMPETITION',?,?,0)")
      .run(cohortId, id, ts, ts);
    dbm.db.prepare("INSERT INTO source_ref(id,source_kind,locator_json,description,created_at,updated_at,revision) VALUES(?,'MANUAL','{}','合成测试来源',?,?,0)")
      .run(sourceRefId, ts, ts);
  })();
  return { examId: id, metricId, chineseMetricId, cohortId, sourceRefId };
}

function seedParticipant(
  dbm: DatabaseManager,
  input: {
    id: string;
    examId: string;
    studentId: string;
    classId?: string | null;
    classLabel?: string | null;
    scores?: Array<{ id: string; metricId: string; pointsU: number; rank?: number; cohortId?: string; sourceRefId: string }>;
  }
): string {
  const ts = new Date().toISOString();
  dbm.db.transaction(() => {
    dbm.db.prepare(`
      INSERT INTO participant(id,exam_id,student_id,historical_class_id,class_label_snapshot,participation_state,created_at,updated_at,revision)
      VALUES(?,?,?,?,?,'PARTICIPATING',?,?,0)
    `).run(input.id, input.examId, input.studentId, input.classId ?? null, input.classLabel ?? null, ts, ts);
    for (const s of input.scores ?? []) {
      dbm.db.prepare(`
        INSERT INTO score_fact(id,participant_id,metric_id,points_u,value_status,quality,source_ref_id,origin,active,created_at,updated_at,revision)
        VALUES(?,?,?,?,'VALID','VERIFIED',?,'IMPORTED',1,?,?,0)
      `).run(s.id, input.id, s.metricId, s.pointsU, s.sourceRefId, ts, ts);
      if (s.rank !== undefined && s.cohortId) {
        dbm.db.prepare(`
          INSERT INTO rank_fact(id,score_fact_id,cohort_id,rank_value,status,origin,source_ref_id,active,created_at,updated_at,revision)
          VALUES(?,?,?,?,'VALID','SOURCE',?,1,?,?,0)
        `).run(`rk_${s.id}_${s.cohortId}`, s.id, s.cohortId, s.rank, s.sourceRefId, ts, ts);
      }
    }
  })();
  return input.id;
}

function businessSnapshot(dbm: DatabaseManager): Record<string, Array<Record<string, unknown>>> {
  const tables = [
    'class', 'student', 'student_identifier', 'class_membership', 'student_note',
    'participant', 'score_fact', 'rank_fact', 'question_score', 'followup', 'subject'
  ];
  const out: Record<string, Array<Record<string, unknown>>> = {};
  for (const t of tables) {
    const rows = dbm.db.prepare(`SELECT * FROM "${t}"`).all() as Array<Record<string, unknown>>;
    for (const r of rows) {
      delete r.revision;
      delete r.updated_at;
    }
    rows.sort((a, b) => String(a.id).localeCompare(String(b.id)));
    out[t] = rows;
  }
  return out;
}

describe('T02-01 班级与学科字典服务', () => {
  it('默认学科幂等初始化、扩展学科新增/启停/改名与引用保护', () => {
    const dbm = newDb();
    const ctx = makeCtx(dbm);
    expect(dbm.getDataRevision()).toBe(0);

    ensureDefaultSubjects(ctx);
    const rev1 = dbm.getDataRevision();
    expect(rev1).toBeGreaterThan(0);
    ensureDefaultSubjects(ctx);
    expect(dbm.getDataRevision()).toBe(rev1);
    expect(listSubjects(ctx)).toHaveLength(12);
    expect(listSubjects(ctx).map((s) => s.code)).toContain('technology');

    const extra = saveSubject(ctx, { data: { code: 'school_elective_ai', displayName: '人工智能校本选修', group: '校本选修' }, guard: guard(dbm) });
    expect(extra.item.code).toBe('school_elective_ai');
    expect(extra.item.isActive).toBe(true);
    expect(listSubjects(ctx)).toHaveLength(13);

    const renamed = saveSubject(ctx, { data: { id: extra.item.id, code: extra.item.code, displayName: 'AI 校本课程', isActive: false }, guard: guard(dbm) });
    expect(renamed.item.displayName).toBe('AI 校本课程');
    expect(renamed.item.isActive).toBe(false);
    expect(listSubjects(ctx)).toHaveLength(12);
    expect(listSubjects(ctx, { includeInactive: true })).toHaveLength(13);

    // 未引用扩展学科允许改 code；与已有 code 冲突拒绝
    const codeChanged = saveSubject(ctx, {
      data: { id: extra.item.id, code: 'school_ai_v2', displayName: 'AI 校本课程' },
      guard: guard(dbm)
    });
    expect(codeChanged.item.code).toBe('school_ai_v2');
    const chineseCode = saveSubject(ctx, { data: { code: '校本心理', displayName: '心理健康校本课' }, guard: guard(dbm) });
    expect(chineseCode.item.code).toBe('校本心理');
    const revBefore = dbm.getDataRevision();
    expectAppError(() => saveSubject(ctx, {
      data: { id: extra.item.id, code: 'math', displayName: '数学' },
      guard: guard(dbm)
    }), 'CONFLICT');
    expect(dbm.getDataRevision()).toBe(revBefore);
  });

  it('学科 code 被 exam_subject 引用后禁止改 code 但允许改名，空库 listSubjects 自动初始化', () => {
    const dbm = newDb('sub_ref.sqlite');
    const ctx = makeCtx(dbm);
    expect(listSubjects(ctx)).toHaveLength(12);
    const ex = seedExam(dbm, 'e_ref', '2026-10-01');
    void ex;
    const math = listSubjects(ctx).find((s) => s.code === 'math')!;
    const revBefore = dbm.getDataRevision();
    expectAppError(() => saveSubject(ctx, {
      data: { id: math.id, code: 'math_renamed', displayName: math.displayName },
      guard: guard(dbm)
    }), 'CONFLICT', 'code');
    expect(dbm.getDataRevision()).toBe(revBefore);

    const ok = saveSubject(ctx, {
      data: { id: math.id, code: 'math', displayName: '数学（基础）', isActive: true },
      guard: guard(dbm)
    });
    expect(ok.item.displayName).toBe('数学（基础）');
    expect(dbm.getDataRevision()).toBe(revBefore + 1);
    expectFkClean(dbm);
  });

  it('两个选科组合班级、前导零班号、学年隔离、重名自然键冲突、改班名归档与重启持久化', () => {
    const dbm = newDb('classes.sqlite');
    const ctx = makeCtx(dbm);

    const c1 = createClass(ctx, {
      data: { schoolName: '示例中学', academicYear: '2026', grade: '高一', classCode: '01', selectionGroup: '历政地' },
      guard: guard(dbm)
    });
    expect(c1.item.classCode).toBe('01');
    expect(c1.item.selectionGroup).toBe('历政地');
    expect(c1.item.name).toContain('01');
    expect(c1.item.status).toBe('ACTIVE');

    const c2 = createClass(ctx, {
      data: { schoolName: '示例中学', academicYear: '2026', grade: '高一', classCode: '14', name: '物化生14班', selectionGroup: '物化生' },
      guard: guard(dbm)
    });
    const cPrevYear = createClass(ctx, {
      data: { schoolName: '示例中学', academicYear: '2025', grade: '高二', classCode: '01', selectionGroup: '物化生' },
      guard: guard(dbm)
    });
    expect(cPrevYear.item.classCode).toBe('01');

    const revBeforeDup = dbm.getDataRevision();
    expectAppError(() => createClass(ctx, {
      data: { schoolName: '示例中学', academicYear: '2026', grade: '高一', classCode: '01', name: '另一个名字' },
      guard: guard(dbm)
    }), 'CONFLICT');
    expect(dbm.getDataRevision()).toBe(revBeforeDup);

    // 旧考试归属与快照（验证改班名/归档不影响历史）
    const st = createStudent(ctx, { data: { displayName: '历史归属学生', classId: c1.item.id }, guard: guard(dbm) }).item;
    const ex = seedExam(dbm, 'e_hist_cls', '2026-10-15');
    seedParticipant(dbm, { id: 'p_hist_cls', examId: ex.examId, studentId: st.id, classId: c1.item.id, classLabel: '旧班名快照' });

    const updated = updateClass(ctx, {
      id: c1.item.id,
      patch: { name: '新班名（历政地）' },
      guard: guard(dbm, '更正班级名称')
    });
    expect(updated.item.name).toBe('新班名（历政地）');
    let p = dbm.db.prepare('SELECT historical_class_id, class_label_snapshot FROM participant WHERE id=?').get('p_hist_cls') as { historical_class_id: string; class_label_snapshot: string };
    expect(p.historical_class_id).toBe(c1.item.id);
    expect(p.class_label_snapshot).toBe('旧班名快照');

    // 未来生效归属触发归档 warning
    const futureFrom = '2099-09-01';
    const stFuture = createStudent(ctx, { data: { displayName: '未来入学学生' }, guard: guard(dbm) }).item;
    setMembership(ctx, { studentId: stFuture.id, classId: c2.item.id, fromDate: futureFrom, isPrimary: false, guard: guard(dbm, '未来分班') });
    const futureCls = createClass(ctx, {
      data: { schoolName: '示例中学', academicYear: '2026', grade: '高一', classCode: '99', selectionGroup: '物化生' },
      guard: guard(dbm)
    });
    setMembership(ctx, { studentId: stFuture.id, classId: futureCls.item.id, fromDate: futureFrom, guard: guard(dbm, '未来主班') });
    const archivedFuture = archiveClass(ctx, { id: futureCls.item.id, guard: guard(dbm, '撤销未来班级') });
    expect(archivedFuture.item.status).toBe('ARCHIVED');
    expect(archivedFuture.warnings?.length ?? 0).toBeGreaterThan(0);

    const archived = archiveClass(ctx, { id: c1.item.id, guard: guard(dbm, '学期结束归档班级') });
    expect(archived.item.status).toBe('ARCHIVED');
    expect(listClasses(ctx).items.map((c) => c.id)).not.toContain(c1.item.id);
    expect(listClasses(ctx, { includeArchived: true }).items.map((c) => c.id)).toContain(c1.item.id);
    expect(listClasses(ctx, { filter: { status: 'ARCHIVED' } }).items.map((c) => c.id)).toContain(c1.item.id);
    expect(listClasses(ctx, { filter: { status: 'ALL' } }).total).toBeGreaterThanOrEqual(4);
    expect(listClasses(ctx, { filter: { academicYear: '2025' } }).total).toBe(1);

    closeTracked(dbm);
    const reopened = newDb('classes.sqlite');
    const ctx2 = makeCtx(reopened);
    const c1Again = listClasses(ctx2, { filter: { status: 'ARCHIVED' }, pageSize: 100 }).items.find((c) => c.id === c1.item.id)!;
    expect(c1Again).toBeDefined();
    expect(c1Again.name).toBe('新班名（历政地）');
    expect(c1Again.classCode).toBe('01');
    expect(c1Again.selectionGroup).toBe('历政地');
    p = reopened.db.prepare('SELECT historical_class_id, class_label_snapshot FROM participant WHERE id=?').get('p_hist_cls') as { historical_class_id: string; class_label_snapshot: string };
    expect(p.historical_class_id).toBe(c1.item.id);
    expect(p.class_label_snapshot).toBe('旧班名快照');
    expectFkClean(reopened);
  });

  it('班级乐观锁与 change_item 完整 before/after 快照', () => {
    const dbm = newDb('class_audit.sqlite');
    const ctx = makeCtx(dbm);
    const created = createClass(ctx, { data: { schoolName: 'A中学', academicYear: '2026', grade: '高一', classCode: '03' }, guard: guard(dbm) });
    const beforeItems = dbm.db.prepare('SELECT COUNT(*) AS c FROM change_item').get() as { c: number };
    expectAppError(() => updateClass(ctx, {
      id: created.item.id,
      patch: { name: '错误版本' },
      guard: { expectedRevision: created.dataRevision - 1, reason: '测试过期版本' }
    }), 'STALE_REVISION');
    expect(dbm.getDataRevision()).toBe(created.dataRevision);
    expect((dbm.db.prepare('SELECT COUNT(*) AS c FROM change_item').get() as { c: number }).c).toBe(beforeItems.c);

    const u = updateClass(ctx, { id: created.item.id, patch: { name: '高三一班' }, guard: guard(dbm, '升级年级班名') });
    expect(u.dataRevision).toBe(created.dataRevision + 1);
    const cs = dbm.db.prepare('SELECT * FROM change_set WHERE commit_revision=?').get(u.dataRevision) as { id: string };
    const items = dbm.db.prepare('SELECT * FROM change_item WHERE change_set_id=?').all(cs.id) as Array<Record<string, unknown>>;
    expect(items).toHaveLength(1);
    expect(items[0].entity_type).toBe('class');
    const before = JSON.parse(String(items[0].before_json)) as Record<string, unknown>;
    const after = JSON.parse(String(items[0].after_json)) as Record<string, unknown>;
    expect(before.name).toBe(created.item.name);
    expect(after.name).toBe('高三一班');
    expect(Number(after.revision)).toBe(u.dataRevision);
    expectFkClean(dbm);
  });
});

describe('T02-02 / T02-03 学生长期身份、成员关系、列表详情与手动建档', () => {
  it('同名学生独立 UUID 与 warnings、未验证重号不合并、已验证编号 issuer/时段冲突检测与前导零保留', () => {
    const dbm = newDb('identity.sqlite');
    const ctx = makeCtx(dbm);

    const a = createStudent(ctx, {
      data: {
        displayName: '王同名',
        identifiers: [{ kind: 'STUDENT_NO', value: '0012300' }]
      },
      guard: guard(dbm)
    });
    expect(a.item.identifiers![0].valueText).toBe('0012300');
    expect(a.item.identifiers![0].issuer).toBe('DEFAULT_SCHOOL');
    expect(a.item.identifiers![0].verified).toBe(false);

    const b = createStudent(ctx, {
      data: {
        displayName: '王同名',
        identifiers: [{ kind: 'STUDENT_NO', value: '0012300' }]
      },
      guard: guard(dbm)
    });
    expect(b.item.id).not.toBe(a.item.id);
    expect(b.warnings.length).toBeGreaterThan(0);
    expect(b.warnings.join(' ')).toContain('同名');
    expect(getStudent(ctx, { studentId: a.item.id }).identifiers).toHaveLength(1);
    expect(getStudent(ctx, { studentId: b.item.id }).identifiers).toHaveLength(1);

    const list = listStudents(ctx, { filter: { search: '王同名' } });
    expect(list.total).toBe(2);
    expect(listStudents(ctx, { filter: { search: '0012300' } }).total).toBe(2);

    // 未验证编号匹配只作为候选而非已验证唯一匹配
    const matchUnverified = matchStudentCandidates(ctx, { name: '王同名', studentNo: '0012300' });
    expect(matchUnverified.suggestedAction).toBe('NEEDS_CONFIRM');
    expect(matchUnverified.candidates.every((c) => !c.verifiedMatch)).toBe(true);

    const v1 = updateStudent(ctx, {
      id: a.item.id,
      patch: { identifiers: [{ kind: 'STUDENT_NO', value: '007007', verified: true, validFrom: '2026-09-01' }] },
      guard: guard(dbm, '确认学生甲真实学号')
    });
    expect(v1.item.identifiers!.some((i) => i.valueText === '007007' && i.verified)).toBe(true);

    // 同 issuer 重叠有效期另一学生占用 -> CONFLICT
    const revBefore = dbm.getDataRevision();
    expectAppError(() => createStudent(ctx, {
      data: { displayName: '另一人', identifiers: [{ kind: 'STUDENT_NO', value: '007007', verified: true, validFrom: '2026-10-01' }] },
      guard: guard(dbm)
    }), 'CONFLICT', '编号');
    expect(dbm.getDataRevision()).toBe(revBefore);

    // 不同 issuer 或不相交时段允许
    const otherIssuer = createStudent(ctx, {
      data: { displayName: '跨校编号', identifiers: [{ kind: 'STUDENT_NO', value: '007007', issuer: 'OTHER_SCHOOL', verified: true, validFrom: '2026-09-01' }] },
      guard: guard(dbm)
    });
    expect(otherIssuer.item.id).toBeTruthy();

    const nonOverlap = createStudent(ctx, {
      data: { displayName: '前届学生', identifiers: [{ kind: 'STUDENT_NO', value: '007007', verified: true, validFrom: '2025-09-01', validTo: '2026-06-30' }] },
      guard: guard(dbm)
    });
    expect(nonOverlap.item.id).toBeTruthy();

    // 已验证考号可直接匹配到唯一学生
    updateStudent(ctx, {
      id: a.item.id,
      patch: { identifiers: [{ kind: 'CANDIDATE_NO', value: '009900', verified: true, validFrom: '2026-01-01', examId: null }] },
      guard: guard(dbm, '登记已验证考号')
    });
    const matched = matchStudentCandidates(ctx, { name: '随便一个名字', candidateNo: '009900', examDate: '2026-10-01' });
    expect(matched.suggestedAction).toBe('MATCH_VERIFIED');
    expect(matched.candidates[0].studentId).toBe(a.item.id);
    expectFkClean(dbm);
  });

  it('考号变更/新增标识后历史成绩连续、非法姓名与日期拒绝且 revision 不变', () => {
    const dbm = newDb('id_change.sqlite');
    const ctx = makeCtx(dbm);
    const s = createStudent(ctx, {
      data: { displayName: '考生乙', identifiers: [{ kind: 'CANDIDATE_NO', value: '000111', verified: true }] },
      guard: guard(dbm)
    }).item;
    const ex1 = seedExam(dbm, 'e_id_1', '2026-04-10');
    seedParticipant(dbm, {
      id: 'p_id_1', examId: ex1.examId, studentId: s.id,
      scores: [{ id: 'sf_id_1', metricId: ex1.metricId, pointsU: 92 * POINTS_UNIT, sourceRefId: ex1.sourceRefId }]
    });
    expect(getStudent(ctx, { studentId: s.id }).examCount).toBe(1);

    const upd = updateStudent(ctx, {
      id: s.id,
      patch: {
        identifiers: [
          { kind: 'CANDIDATE_NO', value: '000111', verified: true },
          { kind: 'CANDIDATE_NO', value: '008888', verified: true, examId: ex1.examId }
        ]
      },
      guard: guard(dbm, '更换并追加考号')
    });
    expect(upd.item.identifiers!.map((i) => i.valueText).sort()).toEqual(['000111', '008888']);
    expect(upd.item.examCount).toBe(1);
    const score = dbm.db.prepare('SELECT points_u FROM score_fact WHERE id=?').get('sf_id_1') as { points_u: number };
    expect(score.points_u).toBe(92 * POINTS_UNIT);

    const ex2 = seedExam(dbm, 'e_id_2', '2026-11-10');
    seedParticipant(dbm, {
      id: 'p_id_2', examId: ex2.examId, studentId: s.id,
      scores: [{ id: 'sf_id_2', metricId: ex2.metricId, pointsU: 95 * POINTS_UNIT, sourceRefId: ex2.sourceRefId }]
    });
    expect(getStudent(ctx, { studentId: s.id }).examCount).toBe(2);

    const revBefore = dbm.getDataRevision();
    expectAppError(() => createStudent(ctx, { data: { displayName: '   ' }, guard: guard(dbm) }), 'INVALID_ARGUMENT');
    expectAppError(() => createStudent(ctx, { data: { displayName: 'x'.repeat(51) }, guard: guard(dbm) }), 'INVALID_ARGUMENT');
    expectAppError(() => setMembership(ctx, { studentId: s.id, classId: 'missing', fromDate: '2026-09-01', guard: guard(dbm, '测试') }), 'NOT_FOUND');
    expect(dbm.getDataRevision()).toBe(revBefore);
    expectFkClean(dbm);
  });

  it('G-15 转班 closePrevious 分段：同期主班冲突阻断、旧考 participant 班级归属与快照不变、个人历史连续', () => {
    const dbm = newDb('transfer.sqlite');
    const ctx = makeCtx(dbm);
    const cls1 = createClass(ctx, { data: { schoolName: '示例中学', academicYear: '2026', grade: '高一', classCode: '01', name: '高一（01）班', selectionGroup: '历政地' }, guard: guard(dbm) }).item;
    const cls2 = createClass(ctx, { data: { schoolName: '示例中学', academicYear: '2026', grade: '高一', classCode: '14', name: '高一（14）班', selectionGroup: '物化生' }, guard: guard(dbm) }).item;

    const st = createStudent(ctx, {
      data: { displayName: '转班学生甲', classId: cls1.id, fromDate: '2026-09-01', selectionGroup: '历政地' },
      guard: guard(dbm)
    }).item;
    expect(st.currentClassId).toBe(cls1.id);
    expect(listClasses(ctx).items.find((c) => c.id === cls1.id)!.memberCount).toBe(1);

    const examOld = seedExam(dbm, 'e_old_exam', '2026-10-15', '十月月考');
    seedParticipant(dbm, {
      id: 'p_old_exam', examId: examOld.examId, studentId: st.id,
      classId: cls1.id, classLabel: '高一（01）班',
      scores: [{ id: 'sf_old_exam', metricId: examOld.metricId, pointsU: 88 * POINTS_UNIT, sourceRefId: examOld.sourceRefId }]
    });

    const revBeforeConflict = dbm.getDataRevision();
    expectAppError(() => setMembership(ctx, {
      studentId: st.id, classId: cls2.id, fromDate: '2026-11-01', guard: guard(dbm, '尝试重叠转入')
    }), 'CONFLICT');
    expect(dbm.getDataRevision()).toBe(revBeforeConflict);

    const transfer = setMembership(ctx, {
      studentId: st.id, classId: cls2.id, fromDate: '2026-11-01', closePrevious: true, selectionGroup: '物化生', guard: guard(dbm, '学生转入14班')
    });
    expect(transfer.item.classId).toBe(cls2.id);
    expect(transfer.dataRevision).toBe(revBeforeConflict + 1);

    const detail = getStudent(ctx, { studentId: st.id });
    expect(detail.memberships!.map((m) => m.classId).sort()).toEqual([cls1.id, cls2.id].sort());
    expect(detail.memberships!.map((m) => m.fromDate)).toEqual(['2026-09-01', '2026-11-01']);
    expect(detail.memberships!.length).toBe(2);
    const oldMembership = detail.memberships!.find((m) => m.classId === cls1.id)!;
    expect(oldMembership.toDate).toBe('2026-10-31');
    expect(detail.currentClassId).toBe(cls2.id);

    // 个人档案两个班都有，但当前有效班级筛选不再把已转出学生算入旧班
    expect(listStudents(ctx, { filter: { classId: cls2.id } }).total).toBe(1);
    expect(listStudents(ctx, { filter: { classId: cls1.id } }).total).toBe(0);

    // 旧考试统计仍归原班，快照不变
    const oldExamClassCount = (dbm.db.prepare('SELECT COUNT(*) AS c FROM participant WHERE exam_id=? AND historical_class_id=?').get(examOld.examId, cls1.id) as { c: number }).c;
    expect(oldExamClassCount).toBe(1);
    const pOld = dbm.db.prepare('SELECT historical_class_id, class_label_snapshot FROM participant WHERE id=?').get('p_old_exam') as { historical_class_id: string; class_label_snapshot: string };
    expect(pOld.historical_class_id).toBe(cls1.id);
    expect(pOld.class_label_snapshot).toBe('高一（01）班');

    const examNew = seedExam(dbm, 'e_new_exam', '2026-12-05', '十二月月考');
    seedParticipant(dbm, {
      id: 'p_new_exam', examId: examNew.examId, studentId: st.id,
      classId: cls2.id, classLabel: '高一（14）班',
      scores: [{ id: 'sf_new_exam', metricId: examNew.metricId, pointsU: 90 * POINTS_UNIT, sourceRefId: examNew.sourceRefId }]
    });
    const personal = dbm.db.prepare(`
      SELECT p.id, p.historical_class_id FROM participant p WHERE p.student_id=? ORDER BY p.id
    `).all(st.id) as Array<{ id: string; historical_class_id: string }>;
    expect(personal).toHaveLength(2);
    expect(new Set(personal.map((p) => p.historical_class_id))).toEqual(new Set([cls1.id, cls2.id]));
    expect(getStudent(ctx, { studentId: st.id }).examCount).toBe(2);

    expectAppError(() => setMembership(ctx, {
      studentId: st.id, classId: cls1.id, fromDate: '2026-11-10', toDate: '2026-11-05', guard: guard(dbm, '非法日期区间')
    }), 'INVALID_ARGUMENT');
    expectFkClean(dbm);
  });

  it('列表分页/排序白名单/筛选、详情空成绩状态、CRUD/归档重启与乐观锁', () => {
    const dbm = newDb('crud.sqlite');
    const ctx = makeCtx(dbm);
    const clsA = createClass(ctx, { data: { schoolName: '学校', academicYear: '2026', grade: '高一', classCode: '01', selectionGroup: '物化生' }, guard: guard(dbm) }).item;
    const clsB = createClass(ctx, { data: { schoolName: '学校', academicYear: '2026', grade: '高一', classCode: '02', selectionGroup: '历政地' }, guard: guard(dbm) }).item;

    const createdIds: string[] = [];
    const names = ['张三', '李四', '王五', '赵六', '孙七'];
    names.forEach((n, i) => {
      const r = createStudent(ctx, {
        data: {
          displayName: n,
          gender: i % 2 === 0 ? '女' : '男',
          classId: i < 3 ? clsA.id : clsB.id,
          fromDate: '2026-09-01',
          identifiers: [{ kind: 'STUDENT_NO', value: `202600${i}` }]
        },
        guard: guard(dbm)
      });
      createdIds.push(r.item.id);
      expect(r.item.examCount).toBe(0);
      expect(r.item.followupCount).toBe(0);
    });

    const p1 = listStudents(ctx, { page: 1, pageSize: 2, sort: 'name_asc' });
    const p2 = listStudents(ctx, { page: 2, pageSize: 2, sort: 'name_asc' });
    expect(p1.items).toHaveLength(2);
    expect(p1.total).toBe(5);
    expect(p1.pageSize).toBe(2);
    expect(p1.items.map((s) => s.displayName)).not.toEqual(p2.items.map((s) => s.displayName));
    const allSorted = [...p1.items, ...p2.items, ...listStudents(ctx, { page: 3, pageSize: 2, sort: 'name_asc' }).items].map((s) => s.displayName);
    expect(allSorted).toEqual([...names].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)));

    const desc = listStudents(ctx, { sort: 'name_desc', pageSize: 10 });
    expect(desc.items.map((s) => s.displayName)).toEqual([...allSorted].reverse());
    expectAppError(() => listStudents(ctx, { sort: 'name; DROP TABLE student' }), 'INVALID_ARGUMENT');
    expect(listStudents(ctx, { pageSize: 999 }).pageSize).toBe(200);
    expect(listStudents(ctx, { filter: { classId: clsA.id } }).total).toBe(3);
    expect(listStudents(ctx, { filter: { selectionGroup: '历政地' } }).total).toBe(2);
    expect(listStudents(ctx, { filter: { identifier: '2026003' } }).items[0].id).toBe(createdIds[3]);
    expect(listStudents(ctx, { filter: { search: '2026004' } }).items[0].id).toBe(createdIds[4]);

    const target = getStudent(ctx, { studentId: createdIds[0] });
    expect(target.examCount).toBe(0);
    expect(target.notes).toEqual([]);
    expect(target.memberships![0].className).toBe(clsA.name);

    const revBeforeStale = dbm.getDataRevision();
    expectAppError(() => updateStudent(ctx, {
      id: createdIds[0], patch: { displayName: '并发修改' }, guard: { expectedRevision: revBeforeStale - 1, reason: '测试' }
    }), 'STALE_REVISION');
    expect(dbm.getDataRevision()).toBe(revBeforeStale);

    const updated = updateStudent(ctx, {
      id: createdIds[0], patch: { displayName: '张三丰', gender: null }, guard: guard(dbm, '更正学生姓名')
    });
    expect(updated.item.displayName).toBe('张三丰');
    expect(updated.item.gender).toBeNull();

    const archived = archiveStudent(ctx, { id: createdIds[1], guard: guard(dbm, '学生退学归档') });
    expect(archived.item.status).toBe('ARCHIVED');
    expect(listStudents(ctx).total).toBe(4);
    expect(listStudents(ctx, { filter: { status: 'ARCHIVED' } }).items.map((s) => s.id)).toEqual([createdIds[1]]);
    expect(listStudents(ctx, { filter: { status: 'ALL' } }).total).toBe(5);
    expectAppError(() => getStudent(ctx, { studentId: 'not-exist-id' }), 'NOT_FOUND');

    closeTracked(dbm);
    const reopened = newDb('crud.sqlite');
    const ctx2 = makeCtx(reopened);
    expect(getStudent(ctx2, { studentId: createdIds[1] }).status).toBe('ARCHIVED');
    expect(getStudent(ctx2, { studentId: createdIds[0] }).displayName).toBe('张三丰');
    expect(listStudents(ctx2).total).toBe(4);
    expect(reopened.db.prepare("SELECT COUNT(*) AS c FROM score_fact").get()).toEqual({ c: 0 });
    expectFkClean(reopened);
  });

  it('教师备注与目标独立于成绩事实，增删备注前后 score_fact 完全不变', () => {
    const dbm = newDb('notes.sqlite');
    const ctx = makeCtx(dbm);
    const s = createStudent(ctx, { data: { displayName: '备注学生' }, guard: guard(dbm) }).item;
    const ex = seedExam(dbm, 'e_note_exam', '2026-10-01');
    seedParticipant(dbm, {
      id: 'p_note_exam', examId: ex.examId, studentId: s.id,
      scores: [{ id: 'sf_note_exam', metricId: ex.metricId, pointsU: 77 * POINTS_UNIT, sourceRefId: ex.sourceRefId }]
    });

    const scoresBefore = dbm.db.prepare('SELECT * FROM score_fact ORDER BY id').all();
    const rev0 = dbm.getDataRevision();
    const n1 = addStudentNote(ctx, { studentId: s.id, kind: 'GOAL', text: '期末数学目标 90 分', authorLabel: '班主任', guard: guard(dbm, '记录目标') });
    expect(n1.dataRevision).toBe(rev0 + 1);
    expect(n1.item.kind).toBe('GOAL');
    const n2 = addStudentNote(ctx, { studentId: s.id, kind: 'GENERAL', text: '近期状态稳定', guard: guard(dbm) });
    const detail = getStudent(ctx, { studentId: s.id });
    expect(detail.notes).toHaveLength(2);
    expect(detail.examCount).toBe(1);
    expect(dbm.db.prepare('SELECT * FROM score_fact ORDER BY id').all()).toEqual(scoresBefore);

    const revBeforeDel = dbm.getDataRevision();
    const del = deleteStudentNote(ctx, { studentId: s.id, noteId: n1.item.id, guard: guard(dbm, '删除过期目标备注') });
    expect(del.dataRevision).toBe(revBeforeDel + 1);
    expect(getStudent(ctx, { studentId: s.id }).notes!.map((n) => n.id)).toEqual([n2.item.id]);
    expect(dbm.db.prepare('SELECT * FROM score_fact ORDER BY id').all()).toEqual(scoresBefore);
    expectAppError(() => deleteStudentNote(ctx, { studentId: s.id, noteId: 'no-such', guard: guard(dbm, '重复删除') }), 'NOT_FOUND');
    expect(dbm.getDataRevision()).toBe(del.dataRevision);
    expectFkClean(dbm);
  });
});

describe('T09-05 学生身份合并、拆解与误关联修复', () => {
  it('无冲突合并：preview→commit 历史连续、MERGED 指向目标、审计与重启持久化，跨重启拆解完整恢复', () => {
    const dbm = newDb('merge_ok.sqlite');
    const ctx = makeCtx(dbm);
    const clsA = createClass(ctx, { data: { schoolName: '学校', academicYear: '2026', grade: '高一', classCode: '01' }, guard: guard(dbm) }).item;

    const target = createStudent(ctx, {
      data: { displayName: '合并保留人', identifiers: [{ kind: 'STUDENT_NO', value: 'S100' }], classId: clsA.id, fromDate: '2026-09-01' },
      guard: guard(dbm)
    }).item;
    const secondary = createStudent(ctx, {
      data: { displayName: '转学前重复档案', identifiers: [{ kind: 'CANDIDATE_NO', value: 'C200' }] },
      guard: guard(dbm)
    }).item;

    const ex1 = seedExam(dbm, 'e_m1', '2026-10-01');
    const ex2 = seedExam(dbm, 'e_m2', '2026-11-01');
    seedParticipant(dbm, {
      id: 'p_m1', examId: ex1.examId, studentId: target.id, classId: clsA.id, classLabel: '原班快照',
      scores: [{ id: 'sf_m1', metricId: ex1.metricId, pointsU: 81 * POINTS_UNIT, rank: 5, cohortId: ex1.cohortId, sourceRefId: ex1.sourceRefId }]
    });
    seedParticipant(dbm, {
      id: 'p_m2', examId: ex2.examId, studentId: secondary.id,
      scores: [{ id: 'sf_m2', metricId: ex2.metricId, pointsU: 86 * POINTS_UNIT, rank: 3, cohortId: ex2.cohortId, sourceRefId: ex2.sourceRefId }]
    });

    const fuTs = new Date().toISOString();
    dbm.db.prepare("INSERT INTO followup(id,student_id,metric_ref,reason,created_at,updated_at,revision) VALUES('fu_m2',?,'subject:math:raw','关注数学基础',?,?,0)")
      .run(secondary.id, fuTs, fuTs);
    addStudentNote(ctx, { studentId: secondary.id, kind: 'GENERAL', text: '转学前备注', guard: guard(dbm) });

    const revBeforePreview = dbm.getDataRevision();
    const preview = previewMerge(ctx, { ids: [target.id, secondary.id] });
    expect(dbm.getDataRevision()).toBe(revBeforePreview);
    expect(preview.canAutoMerge).toBe(true);
    expect(preview.examConflicts).toHaveLength(0);
    expect(preview.mergeToken).toMatch(/^[0-9a-f-]{36}$/i);
    expect(preview.mergeToken).not.toContain('S100');
    expect(preview.mergeToken).not.toContain('C200');
    expect(preview.suggestedPrimaryId).toBe(target.id);
    expect(preview.affected).toMatchObject({ participants: 1, scores: 1, followups: 1, notes: 1 });
    expect(preview.baseRevision).toBe(revBeforePreview);

    const revBeforeCommit = dbm.getDataRevision();
    const committed = commitMerge(ctx, {
      mergeToken: preview.mergeToken,
      primaryStudentId: target.id,
      guard: guard(dbm, '确认两档重复档案合并')
    });
    expect(committed.dataRevision).toBe(revBeforeCommit + 1);
    expect(committed.mergeRecordId).toBeTruthy();
    expect(committed.changeSetId).toBeTruthy();

    const cs = dbm.db.prepare('SELECT kind FROM change_set WHERE id=?').get(committed.changeSetId) as { kind: string };
    expect(cs.kind).toBe('MERGE');
    const mergeItems = dbm.db.prepare('SELECT * FROM change_item WHERE change_set_id=?').all(committed.changeSetId) as Array<Record<string, unknown>>;
    expect(mergeItems.length).toBeGreaterThan(3);
    for (const it of mergeItems) {
      expect(['student', 'student_identifier', 'class_membership', 'participant', 'followup', 'student_note', 'app_setting']).toContain(String(it.entity_type));
      const after = JSON.parse(String(it.after_json)) as Record<string, unknown>;
      expect(after).toBeTruthy();
      if (it.operation === 'UPDATE') {
        const before = JSON.parse(String(it.before_json)) as Record<string, unknown>;
        expect(before.id).toBe(it.entity_id);
      }
    }

    const targetAfter = getStudent(ctx, { studentId: target.id });
    expect(targetAfter.examCount).toBe(2);
    expect(targetAfter.followupCount).toBe(1);
    expect(targetAfter.notes).toHaveLength(1);
    expect(targetAfter.identifiers!.map((i) => i.valueText).sort()).toEqual(['C200', 'S100']);
    const secondaryAfter = getStudent(ctx, { studentId: secondary.id });
    expect(secondaryAfter.status).toBe('MERGED');
    expect(secondaryAfter.mergedIntoId).toBe(target.id);
    expect(dbm.db.prepare('SELECT points_u FROM score_fact WHERE id=?').get('sf_m2')).toEqual({ points_u: 86 * POINTS_UNIT });
    expect(listStudents(ctx).total).toBe(1);
    expect(listStudents(ctx, { filter: { status: 'MERGED' } }).total).toBe(1);

    // token 单次使用
    expectAppError(() => commitMerge(ctx, {
      mergeToken: preview.mergeToken, primaryStudentId: target.id, guard: guard(dbm, '重复使用 token')
    }), 'CONFLICT');
    expect(dbm.getDataRevision()).toBe(committed.dataRevision);
    expectFkClean(dbm);

    // 跨重启保持 MERGED 关系与审计，随后在重启后的连接上拆解
    const mergeRecordId = committed.mergeRecordId;
    closeTracked(dbm);
    const reopened = newDb('merge_ok.sqlite');
    const ctx2 = makeCtx(reopened);
    expect(getStudent(ctx2, { studentId: secondary.id }).status).toBe('MERGED');
    expect(getStudent(ctx2, { studentId: target.id }).examCount).toBe(2);
    expect(reopened.db.prepare("SELECT value_json FROM app_setting WHERE key=?").get(`merge.audit.${mergeRecordId}`)).toBeTruthy();

    const revBeforeUnmerge = reopened.getDataRevision();
    const unmerged = unmergeStudent(ctx2, { mergeRecordId, guard: guard(reopened, '核查后撤销合并') });
    expect(unmerged.dataRevision).toBe(revBeforeUnmerge + 1);
    expect(getStudent(ctx2, { studentId: secondary.id }).status).toBe('ACTIVE');
    expect(getStudent(ctx2, { studentId: secondary.id }).mergedIntoId).toBeNull();
    expect(getStudent(ctx2, { studentId: target.id }).examCount).toBe(1);
    expect(getStudent(ctx2, { studentId: secondary.id }).examCount).toBe(1);
    expect(getStudent(ctx2, { studentId: secondary.id }).followupCount).toBe(1);
    expect(getStudent(ctx2, { studentId: secondary.id }).notes).toHaveLength(1);
    expect(getStudent(ctx2, { studentId: secondary.id }).identifiers!.map((i) => i.valueText)).toEqual(['C200']);
    expect(getStudent(ctx2, { studentId: secondary.id }).currentClassId).toBeNull();
    expect(getStudent(ctx2, { studentId: target.id }).currentClassId).toBe(clsA.id);
    expect(dbmRowScore(reopened, 'sf_m2')).toBe(86 * POINTS_UNIT);
    expect(dbmRowScore(reopened, 'sf_m1')).toBe(81 * POINTS_UNIT);
    const pM2 = reopened.db.prepare('SELECT student_id FROM participant WHERE id=?').get('p_m2') as { student_id: string };
    expect(pM2.student_id).toBe(secondary.id);

    // 重复拆解拒绝且不改变 revision
    expectAppError(() => unmergeStudent(ctx2, { mergeRecordId, guard: guard(reopened, '再次拆解') }), 'CONFLICT');
    expect(reopened.getDataRevision()).toBe(unmerged.dataRevision);
    expectFkClean(reopened);
  });

  it('同考试同指标冲突默认 ABORT 抛 CONFLICT 且数据/revision 不变、token 可重试 KEEP_TARGET / KEEP_SECONDARY，冲突成绩事后修改拒绝盲拆', () => {
    const dbm = newDb('merge_conflict.sqlite');
    const ctx = makeCtx(dbm);
    const target = createStudent(ctx, { data: { displayName: '冲突甲' }, guard: guard(dbm) }).item;
    const secondary = createStudent(ctx, { data: { displayName: '冲突乙' }, guard: guard(dbm) }).item;

    const exShared = seedExam(dbm, 'e_conflict_shared', '2026-10-01');
    const exOnlySecondary = seedExam(dbm, 'e_conflict_extra', '2026-11-01');

    seedParticipant(dbm, {
      id: 'p_c_t', examId: exShared.examId, studentId: target.id, classId: null, classLabel: '目标班标签',
      scores: [{ id: 'sf_c_t_math', metricId: exShared.metricId, pointsU: 80 * POINTS_UNIT, rank: 10, cohortId: exShared.cohortId, sourceRefId: exShared.sourceRefId }]
    });
    seedParticipant(dbm, {
      id: 'p_c_s', examId: exShared.examId, studentId: secondary.id, classId: null, classLabel: '次档班标签',
      scores: [
        { id: 'sf_c_s_math', metricId: exShared.metricId, pointsU: 85 * POINTS_UNIT, rank: 4, cohortId: exShared.cohortId, sourceRefId: exShared.sourceRefId },
        { id: 'sf_c_s_cn', metricId: exShared.chineseMetricId, pointsU: 70 * POINTS_UNIT, sourceRefId: exShared.sourceRefId }
      ]
    });
    seedParticipant(dbm, {
      id: 'p_c_extra', examId: exOnlySecondary.examId, studentId: secondary.id,
      scores: [{ id: 'sf_c_extra', metricId: exOnlySecondary.metricId, pointsU: 91 * POINTS_UNIT, sourceRefId: exOnlySecondary.sourceRefId }]
    });

    const preview = previewMerge(ctx, { ids: [target.id, secondary.id] });
    expect(preview.canAutoMerge).toBe(false);
    expect(preview.examConflicts).toHaveLength(1);
    expect(preview.examConflicts[0].metricCount).toBe(2);
    expect(preview.examConflicts[0].examId).toBe(exShared.examId);
    expect(preview.examConflicts[0].examName).toContain('合成');
    expect(preview.fieldConflicts.some((f) => f.leftPointsU === 80 * POINTS_UNIT && f.rightPointsU === 85 * POINTS_UNIT)).toBe(true);

    const snapshotBefore = businessSnapshot(dbm);
    const revBefore = dbm.getDataRevision();
    const ciBefore = (dbm.db.prepare('SELECT COUNT(*) AS c FROM change_item').get() as { c: number }).c;

    for (const policyArg of [undefined, 'ABORT'] as const) {
      const e = expectAppError(() => commitMerge(ctx, {
        mergeToken: preview.mergeToken,
        primaryStudentId: target.id,
        ...(policyArg ? { conflictPolicy: policyArg } : {}),
        guard: guard(dbm, '默认冲突合并测试')
      }), 'CONFLICT', '同一学生候选在同一考试存在记录冲突，已阻止自动合并');
      expect(e.details?.examConflictCount).toBe(1);
      expect(dbm.getDataRevision()).toBe(revBefore);
      expect(businessSnapshot(dbm)).toEqual(snapshotBefore);
      expect((dbm.db.prepare('SELECT COUNT(*) AS c FROM change_item').get() as { c: number }).c).toBe(ciBefore);
    }

    // 复用同一 token 显式 KEEP_TARGET
    const committed = commitMerge(ctx, {
      mergeToken: preview.mergeToken,
      primaryStudentId: target.id,
      conflictPolicy: 'KEEP_TARGET',
      guard: guard(dbm, '人工确认保留目标成绩合并')
    });
    expect(committed.dataRevision).toBe(revBefore + 1);

    // 冲突指标无重复 active 事实，目标数学 80 保留，次档非冲突语文 70 和另一场考试 91 已并入目标
    const targetActiveScores = dbm.db.prepare(`
      SELECT sf.id, sf.metric_id, sf.points_u FROM score_fact sf
      JOIN participant p ON p.id = sf.participant_id
      WHERE p.student_id = ? AND sf.active = 1 ORDER BY sf.metric_id
    `).all(target.id) as Array<{ id: string; metric_id: string; points_u: number }>;
    expect(targetActiveScores).toHaveLength(3);
    expect(targetActiveScores.find((s) => s.metric_id === exShared.metricId)!.points_u).toBe(80 * POINTS_UNIT);
    expect(targetActiveScores.find((s) => s.metric_id === exShared.chineseMetricId)!.points_u).toBe(70 * POINTS_UNIT);
    expect(targetActiveScores.some((s) => s.points_u === 91 * POINTS_UNIT)).toBe(true);
    expect(targetActiveScores.filter((s) => s.metric_id === exShared.metricId)).toHaveLength(1);

    const leftoverActive = (dbm.db.prepare(`
      SELECT COUNT(*) AS c FROM score_fact sf JOIN participant p ON p.id=sf.participant_id
      WHERE p.student_id=? AND sf.active=1
    `).get(secondary.id) as { c: number }).c;
    expect(leftoverActive).toBe(0);
    const rankKept = dbm.db.prepare('SELECT rank_value FROM rank_fact WHERE score_fact_id=? AND active=1').get('sf_c_t_math') as { rank_value: number };
    expect(rankKept.rank_value).toBe(10);

    // 合并后修改被合并迁移过的成绩（含 revision 未递增的原生 SQL 修改）必须拒绝盲拆
    const revAfterMerge = dbm.getDataRevision();
    // sf_c_s_cn 是合并时从次档迁移到目标 participant 的语文成绩，原生 SQL 只改分值不改 revision 也要被内容比对拦截
    dbm.db.prepare('UPDATE score_fact SET points_u=? WHERE id=?').run(99 * POINTS_UNIT, 'sf_c_s_cn');
    expectAppError(() => unmergeStudent(ctx, { mergeRecordId: committed.mergeRecordId, guard: guard(dbm, '尝试盲拆未递增版本修改') }), 'CONFLICT', '不能盲拆');
    dbm.db.prepare('UPDATE score_fact SET points_u=? WHERE id=?').run(70 * POINTS_UNIT, 'sf_c_s_cn');

    // 被合并归档的 sf_c_s_math 若事后恢复/修改 revision，同样拒绝盲拆
    dbm.db.prepare('UPDATE score_fact SET active=1, revision=revision+1 WHERE id=?').run('sf_c_s_math');
    expectAppError(() => unmergeStudent(ctx, { mergeRecordId: committed.mergeRecordId, guard: guard(dbm, '尝试盲拆后续修改') }), 'CONFLICT', '不能盲拆');
    expect(dbm.getDataRevision()).toBe(revAfterMerge);
    expect(getStudent(ctx, { studentId: secondary.id }).status).toBe('MERGED');
    expectFkClean(dbm);
  });

  it('KEEP_SECONDARY 冲突取舍及干净合并的零残留完整还原（全表字段快照等价）', () => {
    const dbm = newDb('merge_restore.sqlite');
    const ctx = makeCtx(dbm);
    const target = createStudent(ctx, { data: { displayName: '还原甲' }, guard: guard(dbm) }).item;
    const secondary = createStudent(ctx, { data: { displayName: '还原乙' }, guard: guard(dbm) }).item;

    const exShared = seedExam(dbm, 'e_restore_shared', '2026-10-01');
    const exOnlySec = seedExam(dbm, 'e_restore_only', '2026-11-01');
    seedParticipant(dbm, {
      id: 'p_rs_t', examId: exShared.examId, studentId: target.id, classLabel: '目标班',
      scores: [{ id: 'sf_rs_t', metricId: exShared.metricId, pointsU: 60 * POINTS_UNIT, rank: 20, cohortId: exShared.cohortId, sourceRefId: exShared.sourceRefId }]
    });
    seedParticipant(dbm, {
      id: 'p_rs_s', examId: exShared.examId, studentId: secondary.id, classLabel: '次档班',
      scores: [{ id: 'sf_rs_s', metricId: exShared.metricId, pointsU: 88 * POINTS_UNIT, rank: 2, cohortId: exShared.cohortId, sourceRefId: exShared.sourceRefId }]
    });
    seedParticipant(dbm, {
      id: 'p_rs_only', examId: exOnlySec.examId, studentId: secondary.id,
      scores: [{ id: 'sf_rs_only', metricId: exOnlySec.metricId, pointsU: 75 * POINTS_UNIT, sourceRefId: exOnlySec.sourceRefId }]
    });
    setMembership(ctx, { studentId: target.id, classId: createClass(ctx, { data: { schoolName: '学校', academicYear: '2026', grade: '高二', classCode: '05' }, guard: guard(dbm) }).item.id, fromDate: '2026-09-01', guard: guard(dbm, '目标分班') });

    // 1) KEEP_SECONDARY 生效值校验
    const prev1 = previewMerge(ctx, { ids: [target.id, secondary.id] });
    const m1 = commitMerge(ctx, {
      mergeToken: prev1.mergeToken, primaryStudentId: target.id, conflictPolicy: 'KEEP_SECONDARY', guard: guard(dbm, '采用次档分数')
    });
    const mathAfterSecondary = dbm.db.prepare(`
      SELECT sf.points_u FROM score_fact sf JOIN participant p ON p.id=sf.participant_id
      WHERE p.student_id=? AND sf.metric_id=? AND sf.active=1
    `).get(target.id, exShared.metricId) as { points_u: number };
    expect(mathAfterSecondary.points_u).toBe(88 * POINTS_UNIT);
    const rkAfterSecondary = dbm.db.prepare('SELECT rank_value FROM rank_fact WHERE score_fact_id=? AND active=1').get('sf_rs_t') as { rank_value: number };
    expect(rkAfterSecondary.rank_value).toBe(2);

    // 无后续修改 -> 拆解必须恢复到合并前全业务字段快照等价
    const revBeforeUnmerge = dbm.getDataRevision();
    unmergeStudent(ctx, { mergeRecordId: m1.mergeId, guard: guard(dbm, '无依赖撤销合并') });
    expect(dbm.getDataRevision()).toBe(revBeforeUnmerge + 1);
    expect(dbm.db.prepare('SELECT points_u FROM score_fact WHERE id=?').get('sf_rs_t')).toEqual({ points_u: 60 * POINTS_UNIT });
    expect(dbm.db.prepare('SELECT rank_value FROM rank_fact WHERE score_fact_id=? AND active=1').get('sf_rs_t')).toEqual({ rank_value: 20 });
    expect(dbm.db.prepare('SELECT student_id FROM participant WHERE id=?').get('p_rs_only')).toEqual({ student_id: secondary.id });

    // 2) 再做一次合并+拆解，核对包含 student/status/membership/score 的全快照与合并前完全一致
    const cleanBefore = businessSnapshot(dbm);
    const prev2 = previewMerge(ctx, { ids: [secondary.id, target.id] });
    const m2 = commitMerge(ctx, { mergeToken: prev2.mergeToken, primaryStudentId: secondary.id, conflictPolicy: 'KEEP_SECONDARY', guard: guard(dbm, '第二次合并验证') });
    expect(businessSnapshot(dbm)).not.toEqual(cleanBefore);
    unmergeStudent(ctx, { mergeRecordId: m2.changeSetId!, guard: guard(dbm, '通过 changeSetId 兼容拆解') });
    expect(businessSnapshot(dbm)).toEqual(cleanBefore);
    expectFkClean(dbm);
  });

  it('合并版本过期 STALE_REVISION、非法候选校验与乐观锁', () => {
    const dbm = newDb('merge_stale.sqlite');
    const ctx = makeCtx(dbm);
    const a = createStudent(ctx, { data: { displayName: '甲' }, guard: guard(dbm) }).item;
    const b = createStudent(ctx, { data: { displayName: '乙' }, guard: guard(dbm) }).item;
    const c = createStudent(ctx, { data: { displayName: '丙' }, guard: guard(dbm) }).item;

    expectAppError(() => previewMerge(ctx, { ids: [a.id] }), 'INVALID_ARGUMENT');
    expectAppError(() => previewMerge(ctx, { ids: [a.id, a.id] }), 'INVALID_ARGUMENT');
    expectAppError(() => previewMerge(ctx, { ids: [a.id, b.id, a.id] }), 'INVALID_ARGUMENT');
    expectAppError(() => previewMerge(ctx, { ids: [a.id, b.id, c.id, a.id] }), 'INVALID_ARGUMENT');

    const prev = previewMerge(ctx, { ids: [a.id, b.id] });
    // 其他变更推进全局 revision
    addStudentNote(ctx, { studentId: c.id, text: '无关备注', guard: guard(dbm) });
    const revBefore = dbm.getDataRevision();
    expectAppError(() => commitMerge(ctx, {
      mergeToken: prev.mergeToken, primaryStudentId: a.id, guard: guard(dbm, '过期预览合并')
    }), 'STALE_REVISION');
    expect(dbm.getDataRevision()).toBe(revBefore);

    // primaryStudentId 不属于候选
    expectAppError(() => commitMerge(ctx, {
      mergeToken: prev.mergeToken, primaryStudentId: c.id, guard: guard(dbm, '不属于候选的目标')
    }), 'INVALID_ARGUMENT');

    const fresh = previewMerge(ctx, { ids: [a.id, b.id] });
    const merged = commitMerge(ctx, { mergeToken: fresh.mergeToken, primaryStudentId: a.id, guard: guard(dbm, '正常合并后测状态') });
    expectAppError(() => previewMerge(ctx, { ids: [b.id, c.id] }), 'CONFLICT');
    expectAppError(() => unmergeStudent(ctx, {
      mergeRecordId: merged.mergeRecordId, guard: { expectedRevision: merged.dataRevision - 1, reason: '过期版本拆解' }
    }), 'STALE_REVISION');
    expect(getStudent(ctx, { studentId: b.id }).status).toBe('MERGED');
    expectFkClean(dbm);
  });

  it('reassignParticipantStudent 与 reassignIdentifier 修正误关联并记录审计，目标冲突拒绝', () => {
    const dbm = newDb('reassign.sqlite');
    const ctx = makeCtx(dbm);
    const a = createStudent(ctx, {
      data: { displayName: '误关联原学生', identifiers: [{ kind: 'CANDIDATE_NO', value: 'CA100', verified: true, examId: null, validFrom: '2026-01-01' }] },
      guard: guard(dbm)
    }).item;
    const b = createStudent(ctx, { data: { displayName: '真正归属学生' }, guard: guard(dbm) }).item;

    const ex1 = seedExam(dbm, 'e_re_1', '2026-10-01');
    seedParticipant(dbm, {
      id: 'p_wrong', examId: ex1.examId, studentId: a.id, classId: null, classLabel: '误关联历史班',
      scores: [{ id: 'sf_wrong', metricId: ex1.metricId, pointsU: 93 * POINTS_UNIT, sourceRefId: ex1.sourceRefId }]
    });

    const rev0 = dbm.getDataRevision();
    const rp = reassignParticipantStudent(ctx, { participantId: 'p_wrong', targetStudentId: b.id, guard: guard(dbm, '确认该考号行实际属于学生乙') });
    expect(rp.dataRevision).toBe(rev0 + 1);
    expect(rp.item.studentId).toBe(b.id);
    expect(rp.item.classLabelSnapshot).toBe('误关联历史班');
    expect(getStudent(ctx, { studentId: b.id }).examCount).toBe(1);
    expect(getStudent(ctx, { studentId: a.id }).examCount).toBe(0);

    const ci = dbm.db.prepare('SELECT before_json, after_json FROM change_item WHERE entity_type=? AND entity_id=? ORDER BY rowid DESC LIMIT 1').get('participant', 'p_wrong') as { before_json: string; after_json: string };
    expect(JSON.parse(ci.before_json).student_id).toBe(a.id);
    expect(JSON.parse(ci.after_json).student_id).toBe(b.id);

    // 目标同考试已有 participant 时拒绝
    seedParticipant(dbm, { id: 'p_a_ex1_again', examId: ex1.examId, studentId: a.id });
    const revBeforeDup = dbm.getDataRevision();
    expectAppError(() => reassignParticipantStudent(ctx, {
      participantId: 'p_a_ex1_again', targetStudentId: b.id, guard: guard(dbm, '目标已有该考试记录')
    }), 'CONFLICT');
    expect(dbm.getDataRevision()).toBe(revBeforeDup);

    // 误关联 identifier 改派
    const idA = getStudent(ctx, { studentId: a.id }).identifiers![0];
    const ri = reassignIdentifier(ctx, { identifierId: idA.id, targetStudentId: b.id, verified: true, guard: guard(dbm, '考号归属更正到学生乙') });
    expect(ri.item.studentId).toBe(b.id);
    expect(ri.item.verified).toBe(true);
    expect(getStudent(ctx, { studentId: b.id }).identifiers!.some((i) => i.id === idA.id)).toBe(true);
    expect(getStudent(ctx, { studentId: a.id }).identifiers!.some((i) => i.id === idA.id)).toBe(false);
    const m = matchStudentCandidates(ctx, { name: '真正归属学生', candidateNo: 'CA100', examDate: '2026-10-01' });
    expect(m.suggestedAction).toBe('MATCH_VERIFIED');
    expect(m.candidates[0].studentId).toBe(b.id);

    // 将未验证编号改派并置 verified=true 时，若他人已验证同编号重叠占用则拒绝
    const c = createStudent(ctx, {
      data: { displayName: '第三人', identifiers: [{ kind: 'CANDIDATE_NO', value: 'CC300', verified: true }] },
      guard: guard(dbm)
    }).item;
    const aUnverified = updateStudent(ctx, {
      id: a.id,
      patch: { identifiers: [{ kind: 'CANDIDATE_NO', value: 'CC300', verified: false }] },
      guard: guard(dbm, '先记录未验证考号线索')
    });
    const unverId = aUnverified.item.identifiers!.find((i) => i.valueText === 'CC300')!;
    expect(c.id).toBeTruthy();
    const revBeforeIdConflict = dbm.getDataRevision();
    expectAppError(() => reassignIdentifier(ctx, {
      identifierId: unverId.id, targetStudentId: b.id, verified: true, guard: guard(dbm, '将未验证重号直接设为已验证')
    }), 'CONFLICT');
    expect(dbm.getDataRevision()).toBe(revBeforeIdConflict);
    expect(getStudent(ctx, { studentId: a.id }).identifiers!.find((i) => i.id === unverId.id)!.verified).toBe(false);
    expectFkClean(dbm);
  });
});

function dbmRowScore(dbm: DatabaseManager, id: string): number {
  return (dbm.db.prepare('SELECT points_u FROM score_fact WHERE id=?').get(id) as { points_u: number }).points_u;
}

describe('T09-05 多候选合并边界', () => {
  it('3 人共享同考试多指标部分重叠时按策略合并且可无损拆解，成员关系不双主班', () => {
    const dbm = newDb('merge_three.sqlite');
    const ctx = makeCtx(dbm);
    const cls1 = createClass(ctx, { data: { schoolName: '学校', academicYear: '2026', grade: '高一', classCode: '11' }, guard: guard(dbm) }).item;
    const cls2 = createClass(ctx, { data: { schoolName: '学校', academicYear: '2026', grade: '高一', classCode: '12' }, guard: guard(dbm) }).item;

    const s1 = createStudent(ctx, { data: { displayName: '三档甲', classId: cls1.id, fromDate: '2026-09-01' }, guard: guard(dbm) }).item;
    const s2 = createStudent(ctx, { data: { displayName: '三档乙', classId: cls2.id, fromDate: '2026-09-01' }, guard: guard(dbm) }).item;
    const s3 = createStudent(ctx, { data: { displayName: '三档丙', identifiers: [{ kind: 'STUDENT_NO', value: 'S3NO' }] }, guard: guard(dbm) }).item;

    const ex1 = seedExam(dbm, 'e_three_1', '2026-10-01');
    const ex2 = seedExam(dbm, 'e_three_2', '2026-11-01');
    seedParticipant(dbm, {
      id: 'p3_1', examId: ex1.examId, studentId: s1.id,
      scores: [{ id: 'sf3_1m', metricId: ex1.metricId, pointsU: 50 * POINTS_UNIT, sourceRefId: ex1.sourceRefId }]
    });
    seedParticipant(dbm, {
      id: 'p3_2', examId: ex1.examId, studentId: s2.id,
      scores: [
        { id: 'sf3_2m', metricId: ex1.metricId, pointsU: 60 * POINTS_UNIT, sourceRefId: ex1.sourceRefId },
        { id: 'sf3_2c', metricId: ex1.chineseMetricId, pointsU: 70 * POINTS_UNIT, sourceRefId: ex1.sourceRefId }
      ]
    });
    seedParticipant(dbm, {
      id: 'p3_3', examId: ex1.examId, studentId: s3.id,
      scores: [{ id: 'sf3_3c', metricId: ex1.chineseMetricId, pointsU: 80 * POINTS_UNIT, sourceRefId: ex1.sourceRefId }]
    });
    seedParticipant(dbm, {
      id: 'p3_only2', examId: ex2.examId, studentId: s2.id,
      scores: [{ id: 'sf3_only2', metricId: ex2.metricId, pointsU: 77 * POINTS_UNIT, sourceRefId: ex2.sourceRefId }]
    });

    const before = businessSnapshot(dbm);
    const revBefore = dbm.getDataRevision();
    const prev = previewMerge(ctx, { ids: [s1.id, s2.id, s3.id] });
    expect(prev.ids).toHaveLength(3);
    expect(prev.examConflicts).toHaveLength(1);

    const m = commitMerge(ctx, {
      mergeToken: prev.mergeToken, primaryStudentId: s1.id, conflictPolicy: 'KEEP_SECONDARY', guard: guard(dbm, '三人合并保留后者值')
    });
    expect(m.dataRevision).toBe(revBefore + 1);
    expect(getStudent(ctx, { studentId: s1.id }).examCount).toBe(2);
    for (const sid of [s2.id, s3.id]) {
      expect(getStudent(ctx, { studentId: sid }).status).toBe('MERGED');
      expect(getStudent(ctx, { studentId: sid }).mergedIntoId).toBe(s1.id);
    }

    // 目标只有一条 ACTIVE 主班关系，不会双主班；数学、语文各只有一条 ACTIVE score_fact
    const targetActivePrimary = (dbm.db.prepare("SELECT COUNT(*) AS c FROM class_membership WHERE student_id=? AND status='ACTIVE' AND is_primary=1").get(s1.id) as { c: number }).c;
    expect(targetActivePrimary).toBe(1);
    const activeMetrics = dbm.db.prepare(`
      SELECT sf.metric_id FROM score_fact sf JOIN participant p ON p.id=sf.participant_id
      WHERE p.student_id=? AND sf.active=1
    `).all(s1.id) as Array<{ metric_id: string }>;
    expect(new Set(activeMetrics.map((r) => r.metric_id)).size).toBe(activeMetrics.length);
    // KEEP_SECONDARY：后处理的 s3 语文 80 覆盖；s2 语文 70 所在的冲突行被归档次档
    expect(dbm.db.prepare('SELECT points_u FROM score_fact WHERE id=?').get('sf3_1m')).toEqual({ points_u: 60 * POINTS_UNIT });
    expectFkClean(dbm);

    unmergeStudent(ctx, { mergeRecordId: m.mergeRecordId, guard: guard(dbm, '拆解三人合并') });
    expect(businessSnapshot(dbm)).toEqual(before);
    expectFkClean(dbm);
  });
});
