import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DatabaseManager } from '@service/database/connection';
import { RevisionQueryCache } from '@service/database/revision';
import type { ServiceContext } from '@service/application/context';
import { AppError } from '@shared/contracts/common';
import { pointsMetric, scoreRateMetric, rankMetric, compareMetrics } from '@shared/metrics/core';
import {
  addExamAttachment,
  archiveExam,
  buildDefaultExamConfig,
  configureExam,
  createExam,
  ensureDefaultSubjects,
  extractAttachmentText,
  getExam,
  getExamCoverage,
  listExamAttachments,
  listExams,
  updateExam,
} from '@service/application/exams';
import {
  addFollowupEntry,
  createFollowup,
  listFollowups,
  reviewFollowup,
  updateFollowupState,
} from '@service/application/followups';
import { getSafeSettings, getStorageSummary, updateSafeSettings } from '@service/application/settings';

let tmpDir = '';
let dbPath = '';
let dbm: DatabaseManager;
let ctx: ServiceContext;
const openManagers: DatabaseManager[] = [];

function track(m: DatabaseManager): DatabaseManager {
  openManagers.push(m);
  return m;
}

function makeCtx(manager: DatabaseManager): ServiceContext {
  return { dbm: manager, workspaceDir: tmpDir, cache: new RevisionQueryCache() };
}

function closeDb(m: DatabaseManager): void {
  const i = openManagers.indexOf(m);
  if (i >= 0) openManagers.splice(i, 1);
  m.close();
}

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'st-exam-fu-set-'));
  dbPath = path.join(tmpDir, 'academic.sqlite');
  dbm = track(new DatabaseManager(dbPath, 'ws-test'));
  ctx = makeCtx(dbm);
});

afterEach(() => {
  for (const m of openManagers.splice(0)) {
    try {
      expect(m.db.pragma('foreign_key_check')).toEqual([]);
    } finally {
      try { m.close(); } catch { /* ignore */ }
    }
  }
  for (let attempt = 1; attempt <= 5; attempt++) {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      break;
    } catch (err) {
      if (attempt === 5) throw err;
      const sab = new SharedArrayBuffer(4);
      Atomics.wait(new Int32Array(sab), 0, 0, 60 * attempt);
    }
  }
});

function guard(extra: Record<string, unknown> = {}) {
  return { expectedRevision: dbm.getDataRevision(), ...extra } as { expectedRevision: number; reason: string };
}

function ts(): string { return new Date().toISOString(); }

function insertClassAndStudent(opts?: { classId?: string; studentId?: string; name?: string; fromDate?: string; withMembership?: boolean }): { classId: string; studentId: string } {
  const cId = opts?.classId || `c-${Math.random().toString(36).slice(2, 10)}`;
  const sId = opts?.studentId || `s-${Math.random().toString(36).slice(2, 10)}`;
  const time = ts();
  const hasClass = dbm.db.prepare('SELECT id FROM "class" WHERE id=?').get(cId);
  if (!hasClass) {
    dbm.db.prepare('INSERT INTO "class"(id,school_name,academic_year,grade,class_code,name,status,created_at,updated_at,revision) VALUES(?,?,?,?,?,?,?,?,?,0)')
      .run(cId, '示例中学', '2025-2026', '高一', cId.slice(-4), `${cId}班`, 'ACTIVE', time, time);
  }
  dbm.db.prepare('INSERT INTO student(id,display_name,gender,status,created_at,updated_at,revision) VALUES(?,?,?,?,?,?,0)')
    .run(sId, opts?.name || `学生${sId.slice(-4)}`, null, 'ACTIVE', time, time);
  if (opts?.withMembership !== false) {
    dbm.db.prepare('INSERT INTO class_membership(id,student_id,class_id,from_date,status,is_primary,created_at,updated_at,revision) VALUES(?,?,?,?,?,?,?,?,0)')
      .run(`m-${sId}`, sId, cId, opts?.fromDate || '2025-09-01', 'ACTIVE', 1, time, time);
  }
  return { classId: cId, studentId: sId };
}

function insertSourceRef(id: string): string {
  const time = ts();
  dbm.db.prepare('INSERT INTO source_ref(id,source_kind,locator_json,description,created_at,updated_at,revision) VALUES(?,?,?,?,?,?,0)')
    .run(id, 'MANUAL', '{"origin":"test-seed"}', '合成测试来源', time, time);
  return id;
}

function insertParticipant(examId: string, studentId: string, classId: string | null, state = 'PARTICIPATING', id?: string): string {
  const pid = id || `p-${examId.slice(-4)}-${studentId.slice(-4)}`;
  const time = ts();
  dbm.db.prepare('INSERT INTO participant(id,exam_id,student_id,historical_class_id,participation_state,created_at,updated_at,revision) VALUES(?,?,?,?,?,?,?,0)')
    .run(pid, examId, studentId, classId, state, time, time);
  return pid;
}

function insertScoreFact(participantId: string, metricId: string, pointsU: number | null, valueStatus: string, quality = 'VERIFIED', sourceRefId?: string, id?: string): string {
  const fid = id || `sf-${participantId}-${metricId}`;
  const time = ts();
  const src = sourceRefId || insertSourceRefOnce(`src-${fid}`);
  dbm.db.prepare(`INSERT INTO score_fact(id,participant_id,metric_id,points_u,value_status,quality,source_ref_id,origin,active,created_at,updated_at,revision)
    VALUES(?,?,?,?,?,?,?,'IMPORTED',1,?,?,0)`)
    .run(fid, participantId, metricId, pointsU, valueStatus, quality, src, time, time);
  return fid;
}

function insertSourceRefOnce(id: string): string {
  const exists = dbm.db.prepare('SELECT id FROM source_ref WHERE id=?').get(id);
  if (!exists) return insertSourceRef(id);
  return id;
}

function insertRankFact(scoreFactId: string, cohortId: string, rank: number | null, status = 'VALID', sourceRefId?: string): string {
  const rid = `rf-${scoreFactId}-${cohortId}`;
  const time = ts();
  const src = sourceRefId || insertSourceRefOnce(`src-rank-${cohortId}`);
  dbm.db.prepare(`INSERT INTO rank_fact(id,score_fact_id,cohort_id,rank_value,status,origin,source_ref_id,active,created_at,updated_at,revision)
    VALUES(?,?,?,?,?,'SOURCE',?,1,?,?,0)`)
    .run(rid, scoreFactId, cohortId, rank, status, src, time, time);
  return rid;
}

function metricIdOf(examId: string, metricCode: string): string {
  return (dbm.db.prepare('SELECT id FROM score_metric WHERE exam_id=? AND metric_code=?').get(examId, metricCode) as { id: string }).id;
}

function metricIdOfOrUndefined(examId: string, code: string): string | undefined {
  return (dbm.db.prepare('SELECT id FROM score_metric WHERE exam_id=? AND metric_code=?').get(examId, code) as { id: string } | undefined)?.id;
}

function subjectExamRow(examId: string, code: string): { id: string; max_raw_u: number | null } {
  return dbm.db.prepare('SELECT id, max_raw_u FROM exam_subject WHERE exam_id=? AND subject_code=?').get(examId, code) as { id: string; max_raw_u: number | null };
}

function cohortIdOf(examId: string, scopeType: string, populationKey?: string): string {
  if (populationKey !== undefined) {
    return (dbm.db.prepare('SELECT id FROM exam_cohort WHERE exam_id=? AND scope_type=? AND population_key=?').get(examId, scopeType, populationKey) as { id: string }).id;
  }
  return (dbm.db.prepare('SELECT id FROM exam_cohort WHERE exam_id=? AND scope_type=?').get(examId, scopeType) as { id: string }).id;
}

function expectAppErrorCode(fn: () => unknown, code: string): void {
  try {
    fn();
  } catch (err) {
    expect(err).toBeInstanceOf(AppError);
    expect((err as AppError).code).toBe(code);
    return;
  }
  throw new Error(`Expected AppError ${code}, but function did not throw`);
}

// CRC32 + minimal uncompressed/deflated ZIP writer for synthetic .docx fixtures (no external tool needed).
const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1);
  return c >>> 0;
});
function crc32(buf: Buffer): number {
  let c = 0xFFFFFFFF;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xFF] ^ (c >>> 8);
  return (c ^ 0xFFFFFFFF) >>> 0;
}
function buildZip(files: Record<string, string>): Buffer {
  const locals: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;
  const names = Object.keys(files);
  for (const name of names) {
    const nameBuf = Buffer.from(name, 'utf8');
    const raw = Buffer.from(files[name], 'utf8');
    const data = zlib.deflateRawSync(raw);
    const crc = crc32(raw);
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0);
    lh.writeUInt16LE(20, 4);
    lh.writeUInt16LE(0, 6);
    lh.writeUInt16LE(8, 8);
    lh.writeUInt16LE(0, 10);
    lh.writeUInt16LE(0, 12);
    lh.writeUInt32LE(crc, 14);
    lh.writeUInt32LE(data.length, 18);
    lh.writeUInt32LE(raw.length, 22);
    lh.writeUInt16LE(nameBuf.length, 26);
    lh.writeUInt16LE(0, 28);
    locals.push(lh, nameBuf, data);

    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0);
    ch.writeUInt16LE(20, 4);
    ch.writeUInt16LE(20, 6);
    ch.writeUInt16LE(0, 8);
    ch.writeUInt16LE(8, 10);
    ch.writeUInt16LE(0, 12);
    ch.writeUInt16LE(0, 14);
    ch.writeUInt32LE(crc, 16);
    ch.writeUInt32LE(data.length, 20);
    ch.writeUInt32LE(raw.length, 24);
    ch.writeUInt16LE(nameBuf.length, 28);
    ch.writeUInt16LE(0, 30);
    ch.writeUInt16LE(0, 32);
    ch.writeUInt16LE(0, 34);
    ch.writeUInt16LE(0, 36);
    ch.writeUInt32LE(0, 38);
    ch.writeUInt32LE(offset, 42);
    centrals.push(ch, nameBuf);
    offset += lh.length + nameBuf.length + data.length;
  }
  const centralBuf = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(names.length, 8);
  end.writeUInt16LE(names.length, 10);
  end.writeUInt32LE(centralBuf.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, centralBuf, end]);
}

function writeSyntheticDocx(filePath: string, paragraphs: string[]): void {
  const bodyXml = paragraphs.map((p) => `<w:p><w:r><w:t xml:space="preserve">${p}</w:t></w:r></w:p>`).join('');
  fs.writeFileSync(filePath, buildZip({
    '[Content_Types].xml': '<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>',
    '_rels/.rels': '<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>',
    'word/document.xml': `<?xml version="1.0" encoding="UTF-8"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${bodyXml}</w:body></w:document>`,
  }));
}

function writeSyntheticPdf(filePath: string, textToRender: string): void {
  const content = textToRender ? `BT /F1 24 Tf 72 720 Td (${textToRender}) Tj ET` : 'BT ET';
  const objs = [
    '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n',
    '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n',
    '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>\nendobj\n',
    '4 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n',
    `5 0 obj\n<< /Length ${content.length} >>\nstream\n${content}\nendstream\nendobj\n`,
  ];
  let body = '%PDF-1.4\n';
  const offsets = [0];
  for (const o of objs) { offsets.push(body.length); body += o; }
  const xrefPos = body.length;
  let xref = 'xref\n0 6\n0000000000 65535 f \n';
  for (let i = 1; i <= 5; i++) xref += `${String(offsets[i]).padStart(10, '0')} 00000 n \n`;
  body += `${xref}trailer\n<< /Size 6 /Root 1 0 R >>\nstartxref\n${xrefPos}\n%%EOF\n`;
  fs.writeFileSync(filePath, Buffer.from(body, 'latin1'));
}

describe('T02-04/T02-05 考试创建、口径配置、归档与数据覆盖', () => {
  it('支持同名不同日期、不同满分与多种总分并存，按 exam_date 而非创建顺序排序，区分各类 cohort', () => {
    ensureDefaultSubjects(ctx);
    const revAfterSeed = dbm.getDataRevision();
    ensureDefaultSubjects(ctx);
    expect(dbm.getDataRevision()).toBe(revAfterSeed);

    // Create May exam first (later exam date), then April exam (earlier exam date).
    const may = createExam(ctx, {
      data: {
        name: '高一期末联考',
        examDate: '2026-05-01',
        examType: 'FINAL',
        subjects: [{ subjectCode: 'math', maxRawU: 120 * 10000 }, { subjectCode: 'physics', maxRawU: 100 * 10000 }],
        metrics: [
          { metricCode: 'subject:math:raw', kind: 'SUBJECT', subjectCode: 'math', scoreBasis: 'RAW', displayName: '数学原始分' },
          { metricCode: 'subject:math:assigned', kind: 'SUBJECT', subjectCode: 'math', scoreBasis: 'ASSIGNED', maxU: 100 * 10000, displayName: '数学赋分' },
          { metricCode: 'total:source:general', kind: 'TOTAL', scoreBasis: 'SOURCE_COMPOSITE', maxU: 750 * 10000, displayName: '总分（来源赋分）' },
          { metricCode: 'total:source:new_gaokao_raw', kind: 'TOTAL', scoreBasis: 'RAW', maxU: 750 * 10000, displayName: '原始总分（来源）' },
        ],
        cohorts: [
          { scopeType: 'CLASS', scopeLabel: '高一1班', populationKey: 'cls-1' },
          { scopeType: 'SCHOOL', scopeLabel: '本校', populationKey: 'school-1' },
          { scopeType: 'DISTRICT', scopeLabel: '本区', populationKey: 'district-1' },
          { scopeType: 'CITY', scopeLabel: '本市', populationKey: 'city-1' },
          { scopeType: 'PROVINCE', scopeLabel: '全省物理类', populationKey: 'prov-physics' },
        ],
      },
      guard: guard(),
    });
    const april = createExam(ctx, {
      data: {
        name: '高一期末联考',
        examDate: '2026-04-01',
        subjects: [{ subjectCode: 'math', maxRawU: 150 * 10000 }],
        metrics: [{ metricCode: 'subject:math:raw', kind: 'SUBJECT', subjectCode: 'math', scoreBasis: 'RAW', displayName: '数学原始分' }],
      },
      guard: guard(),
    });

    const list = listExams(ctx);
    expect(list.total).toBe(2);
    expect(list.items.map((e) => e.id)).toEqual([april.item.id, may.item.id]);
    expect(list.items.map((e) => e.examDate)).toEqual(['2026-04-01', '2026-05-01']);

    const mayRow = getExam(ctx, { examId: may.item.id });
    expect(mayRow.subjects?.map((s) => s.maxRawU).sort()).toEqual([100 * 10000, 120 * 10000]);
    const mathRaw = mayRow.metrics?.find((m) => m.metricCode === 'subject:math:raw');
    expect(mathRaw?.maxU).toBe(120 * 10000); // defaulted from exam_subject.max_raw_u
    const bases = mayRow.metrics?.map((m) => m.scoreBasis);
    expect(bases).toContain('RAW');
    expect(bases).toContain('ASSIGNED');
    expect(bases).toContain('SOURCE_COMPOSITE');
    expect(mayRow.cohorts?.map((c) => c.scopeType).sort()).toEqual(['CITY', 'CLASS', 'DISTRICT', 'PROVINCE', 'SCHOOL']);
    expect(typeof (list.items[0] as unknown as { participantCount: number }).participantCount).toBe('number');

    const desc = listExams(ctx, { sort: 'date_desc' });
    expect(desc.items.map((e) => e.id)).toEqual([may.item.id, april.item.id]);
    expect(listExams(ctx, { filter: { search: '联考' } }).total).toBe(2);
    expect(listExams(ctx, { filter: { dateFrom: '2026-04-15', dateTo: '2026-05-31' } }).total).toBe(1);

    const defCfg = buildDefaultExamConfig(['math', 'physics'], { physics: 100 * 10000 });
    expect(defCfg.subjects).toHaveLength(2);
    expect(defCfg.metrics.some((m) => m.metricCode === 'subject:math:raw' && m.scoreBasis === 'RAW')).toBe(true);
    expect(defCfg.metrics.some((m) => m.kind === 'TOTAL' && Boolean(m.scoreBasis))).toBe(true);
  });

  it('严格拒绝 2月30日 等假日期、空名称、逆序日期范围；闰年2月29日可通过', () => {
    const rev = dbm.getDataRevision();
    for (const bad of ['2026-02-30', '2026-02-29', '2026-04-31', '2026-13-01', '2026-00-10', '2026/04/01', '2026-1-1']) {
      expect(() => createExam(ctx, { data: { name: '假日期考试', examDate: bad }, guard: guard() })).toThrow();
      expect(dbm.getDataRevision()).toBe(rev);
    }
    expect(() => createExam(ctx, { data: { name: '   ', examDate: '2026-04-01' }, guard: guard() })).toThrow();
    expect(() => createExam(ctx, { data: { name: '逆序', examDate: '2026-04-02', dateEnd: '2026-04-01' }, guard: guard() })).toThrow();
    const leap = createExam(ctx, { data: { name: '闰年考试', examDate: '2024-02-29', dateEnd: '2024-03-01' }, guard: guard() });
    expect(leap.item.examDate).toBe('2024-02-29');
  });

  it('编辑日期/名称与归档：归档不删除事实，默认列表隐藏，includeArchived 与详情仍可查', () => {
    const created = createExam(ctx, {
      data: { name: '原名称', examDate: '2026-03-01', subjects: [{ subjectCode: 'math', maxRawU: 150 * 10000 }], metrics: [{ metricCode: 'subject:math:raw', kind: 'SUBJECT', subjectCode: 'math', scoreBasis: 'RAW', displayName: '数学' }] },
      guard: guard(),
    });
    const id = created.item.id;
    const upd = updateExam(ctx, { examId: id, patch: { name: '更正名称', examDate: '2026-03-03' }, guard: guard({ reason: '纠正考试名称与日期' }) });
    expect(upd.item.name).toBe('更正名称');
    expect(upd.item.examDate).toBe('2026-03-03');
    expect(upd.dataRevision).toBe(created.dataRevision + 1);

    const archived = archiveExam(ctx, { examId: id, guard: guard({ reason: '历史批次归档' }) });
    expect(archived.item.status).toBe('ARCHIVED');
    expect(listExams(ctx).items.map((e) => e.id)).not.toContain(id);
    expect(listExams(ctx, { filter: { includeArchived: true } }).items.map((e) => e.id)).toContain(id);
    expect(listExams(ctx, { filter: { status: 'ARCHIVED' } }).items.map((e) => e.id)).toContain(id);
    const fetched = getExam(ctx, { examId: id });
    expect(fetched.subjects?.length).toBe(1);
    expect(fetched.metrics?.length).toBe(1);

    expectAppErrorCode(() => getExam(ctx, { examId: 'missing-exam' }), 'NOT_FOUND');
    expect(dbm.db.prepare('SELECT COUNT(*) AS c FROM change_item WHERE entity_id=?').get(id)).toBeTruthy();
  });

  it('configureExam previewOnly 不写库不涨 revision；把满分改到低于已有分数抛 CONFLICT 并回滚', () => {
    const ex = createExam(ctx, {
      data: {
        name: '覆盖测试考试', examDate: '2026-04-10',
        subjects: [{ subjectCode: 'math', maxRawU: 150 * 10000 }],
        metrics: [{ metricCode: 'subject:math:raw', kind: 'SUBJECT', subjectCode: 'math', scoreBasis: 'RAW', maxU: 150 * 10000, displayName: '数学原始分' }],
        cohorts: [{ scopeType: 'SCHOOL', scopeLabel: '本校', populationKey: 'school-all' }],
      },
      guard: guard(),
    });
    const examId = ex.item.id;
    const mId = metricIdOf(examId, 'subject:math:raw');

    // Preview only: changing full score must not persist or bump revision.
    const beforeRev = dbm.getDataRevision();
    const prev = configureExam(ctx, {
      examId,
      previewOnly: true,
      subjects: [{ subjectCode: 'math', maxRawU: 140 * 10000 }],
      metrics: [
        { metricCode: 'subject:math:raw', maxU: 140 * 10000 },
        { metricCode: 'total:source:general', kind: 'TOTAL', scoreBasis: 'SOURCE_COMPOSITE', maxU: 750 * 10000, displayName: '来源总分' },
      ],
      cohorts: [{ scopeType: 'CLASS', scopeLabel: '1班', populationKey: 'cls-1' }],
      guard: guard(),
    });
    expect(prev.preview).toBeTruthy();
    expect(typeof prev.canApply).toBe('boolean');
    expect(dbm.getDataRevision()).toBe(beforeRev);
    expect(getExam(ctx, { examId }).subjects?.[0]?.maxRawU).toBe(150 * 10000);
    expect(metricIdOfOrUndefined(examId, 'total:source:general')).toBeUndefined();
    expect(prev.item.id).toBe(examId);

    // Seed 4 in-table students + 1 on-roster student not in table.
    const { classId } = insertClassAndStudent({ studentId: 'stu-1', classId: 'cls-cov' });
    const students = ['stu-1', 'stu-2', 'stu-3', 'stu-4', 'stu-5'].map((sid, idx) => {
      if (idx === 0) return sid;
      return insertClassAndStudent({ classId, studentId: sid, withMembership: true }).studentId;
    });
    void students;
    const p1 = insertParticipant(examId, 'stu-1', classId, 'PARTICIPATING');
    const p2 = insertParticipant(examId, 'stu-2', classId, 'PARTICIPATING');
    const p3 = insertParticipant(examId, 'stu-3', classId, 'ABSENT');
    const p4 = insertParticipant(examId, 'stu-4', classId, 'NOT_SELECTED');
    const sf1 = insertScoreFact(p1, mId, 0, 'VALID', 'VERIFIED'); // 真0
    const sf2 = insertScoreFact(p2, mId, 90 * 10000, 'VALID', 'VERIFIED');
    insertScoreFact(p3, mId, null, 'ABSENT', 'VERIFIED');
    insertScoreFact(p4, mId, null, 'NOT_SELECTED', 'VERIFIED');
    const cohortId = cohortIdOf(examId, 'SCHOOL', 'school-all');
    insertRankFact(sf2, cohortId, 1, 'VALID');
    dbm.db.prepare('INSERT INTO metric_population(id,metric_id,cohort_id,valid_count,count_basis,created_at,updated_at,revision) VALUES(?,?,?,?,?,?,?,0)')
      .run('mp-school', mId, cohortId, 100, 'SOURCE', ts(), ts());
    void sf1;

    const cov = getExamCoverage(ctx, { examId });
    expect(cov.participantRecords).toBe(4);
    expect(cov.expectedParticipants).toBe(5);
    expect(cov.unknownNotInTable).toBe(1);
    expect(cov.effectiveParticipants).toBe(2); // 真0 + 90分都算有效；缺考和未选考不算
    expect(cov.knownAbsent).toBe(1);
    expect(cov.matchedStudents).toBe(4);
    const mathItem = cov.items.find((i) => i.kind === 'SCORE' && i.metricCode === 'subject:math:raw')!;
    expect(mathItem.availableCount).toBe(2);
    expect(mathItem.knownMissing).toBe(1);
    expect(mathItem.notSelected).toBe(1);
    expect(mathItem.unverifiedCount).toBe(0);
    expect(mathItem.verificationStatus).toBe('PARTIAL');
    expect(cov.items.some((i) => i.kind === 'RANK' && i.scopeType === 'SCHOOL' && i.availableCount >= 1)).toBe(true);

    // Preview lowering full score below existing 90: canApply=false, then write throws CONFLICT without changes.
    const risky = configureExam(ctx, {
      examId, previewOnly: true,
      metrics: [{ metricCode: 'subject:math:raw', maxU: 50 * 10000 }],
      guard: guard(),
    });
    expect(risky.canApply).toBe(false);
    expect(risky.risks.length).toBeGreaterThan(0);
    expect(risky.affectedScoreCount).toBeGreaterThanOrEqual(2);

    const revBeforeConflict = dbm.getDataRevision();
    expectAppErrorCode(() => configureExam(ctx, {
      examId, metrics: [{ metricCode: 'subject:math:raw', maxU: 50 * 10000 }], guard: guard({ reason: '尝试把满分调低到已有分数以下' }),
    }), 'CONFLICT');
    expectAppErrorCode(() => configureExam(ctx, {
      examId, subjects: [{ subjectCode: 'math', maxRawU: 60 * 10000 }], guard: guard({ reason: '尝试降低科目满分到已有分数以下' }),
    }), 'CONFLICT');
    expect(dbm.getDataRevision()).toBe(revBeforeConflict);
    expect(getExam(ctx, { examId }).metrics?.find((m) => m.metricCode === 'subject:math:raw')?.maxU).toBe(150 * 10000);

    // OTHER basis metric: available remains visible but verificationStatus is UNVERIFIED.
    const cfgOther = configureExam(ctx, {
      examId,
      metrics: [
        { metricCode: 'subject:math:raw', maxU: 150 * 10000, scoreBasis: 'RAW' },
        { metricCode: 'subject:math:unknown_basis', kind: 'SUBJECT', subjectCode: 'math', scoreBasis: 'OTHER', maxU: 150 * 10000, displayName: '口径待确认分' },
      ],
      guard: guard({ reason: '补充口径待确认指标' }),
    });
    expect(cfgOther.item.metrics?.some((m) => m.metricCode === 'subject:math:unknown_basis')).toBe(true);
    const otherMId = metricIdOf(examId, 'subject:math:unknown_basis');
    insertScoreFact(p1, otherMId, 120 * 10000, 'VALID', 'VERIFIED');
    insertScoreFact(p2, otherMId, 80 * 10000, 'VALID', 'VERIFIED');
    const covOther = getExamCoverage(ctx, { examId });
    const otherItem = covOther.items.find((i) => i.metricCode === 'subject:math:unknown_basis')!;
    expect(otherItem.availableCount).toBe(2);
    expect(otherItem.unverifiedCount).toBe(2);
    expect(otherItem.verificationStatus).toBe('UNVERIFIED');

    // Cross-exam examSubjectId, duplicate metricCode and illegal scopeType are rejected.
    const otherExam = createExam(ctx, { data: { name: '另一考试', examDate: '2026-05-10', subjects: [{ subjectCode: 'math', maxRawU: 100 * 10000 }] }, guard: guard() });
    const foreignEs = subjectExamRow(otherExam.item.id, 'math').id;
    expectAppErrorCode(() => configureExam(ctx, {
      examId, metrics: [{ metricCode: 'subject:math:raw', examSubjectId: foreignEs }], guard: guard(),
    }), 'INVALID_ARGUMENT');
    expect(() => configureExam(ctx, {
      examId, metrics: [{ metricCode: 'dup:x', displayName: 'A', scoreBasis: 'RAW' }, { metricCode: 'dup:x', displayName: 'B', scoreBasis: 'RAW' }], guard: guard(),
    })).toThrow();
    expect(() => configureExam(ctx, {
      examId, cohorts: [{ scopeType: 'BAD_SCOPE' as never, scopeLabel: 'x', populationKey: 'x' }], guard: guard(),
    })).toThrow();
    expect(dbm.db.pragma('foreign_key_check')).toEqual([]);
  });

  it('coverage 在空考试显示真实空覆盖（MISSING），完整已核时 COMPLETE，题目/题型标签覆盖诚实呈现', () => {
    const ex = createExam(ctx, {
      data: {
        name: '空覆盖考试', examDate: '2026-03-20',
        subjects: [{ subjectCode: 'math', maxRawU: 100 * 10000 }],
        metrics: [{ metricCode: 'subject:math:raw', kind: 'SUBJECT', subjectCode: 'math', scoreBasis: 'RAW', maxU: 100 * 10000, displayName: '数学原始分' }],
      },
      guard: guard(),
    });
    const examId = ex.item.id;
    const empty = getExamCoverage(ctx, { examId });
    expect(empty.participantRecords).toBe(0);
    expect(empty.effectiveParticipants).toBe(0);
    for (const item of empty.items.filter((i) => i.kind === 'SCORE')) {
      expect(item.availableCount).toBe(0);
      expect(item.verificationStatus).toBe('MISSING');
    }
    expect(empty.summary.complete).toBe(0);
    expect(empty.summary.missing).toBeGreaterThanOrEqual(1);

    // Add roster of 2 and 2 verified scores -> COMPLETE on the SCORE item.
    const { classId } = insertClassAndStudent({ classId: 'cls-two', studentId: 'two-s1' });
    insertClassAndStudent({ classId: 'cls-two', studentId: 'two-s2' });
    const esId = subjectExamRow(examId, 'math').id;
    const mId = metricIdOf(examId, 'subject:math:raw');
    const p1 = insertParticipant(examId, 'two-s1', classId);
    const p2 = insertParticipant(examId, 'two-s2', classId);
    const sf1 = insertScoreFact(p1, mId, 80 * 10000, 'VALID', 'VERIFIED');
    insertScoreFact(p2, mId, 60 * 10000, 'VALID', 'VERIFIED');

    // Insert two countable LEAF questions for math subject.
    const time = ts();
    for (const [i, code] of [[1, 'Q1'], [2, 'Q2']] as const) {
      dbm.db.prepare(`INSERT INTO question(id,exam_subject_id,external_code,display_number,node_kind,max_u,count_in_total,display_order,active,created_at,updated_at,revision)
        VALUES(?,?,?,?, 'LEAF', ?, 1, ?, 1, ?, ?, 0)`)
        .run(`q-${code}`, esId, code, String(i), 50 * 10000, i, time, time);
    }
    // Before tag dictionary exists -> TAG item NOT_AVAILABLE (not fabricated).
    const beforeTags = getExamCoverage(ctx, { examId });
    expect(beforeTags.items.find((i) => i.kind === 'SCORE')?.verificationStatus).toBe('COMPLETE');
    expect(beforeTags.items.find((i) => i.kind === 'QUESTION')?.verificationStatus).toBe('MISSING'); // no question_score yet
    const tagItemBefore = beforeTags.items.find((i) => i.kind === 'TAG')!;
    expect(['NOT_AVAILABLE', 'MISSING']).toContain(tagItemBefore.verificationStatus);
    expect(tagItemBefore.verificationStatus).not.toBe('COMPLETE');

    // Insert question_score for both participants -> QUESTION COMPLETE.
    for (const pid of [p1, p2]) {
      for (const qid of ['q-Q1', 'q-Q2']) {
        dbm.db.prepare(`INSERT INTO question_score(id,participant_id,question_id,points_u,status,origin,quality,source_ref_id,active,created_at,updated_at,revision)
          VALUES(?,?,?,300000,'VALID','IMPORTED','VERIFIED',?,1,?,?,0)`)
          .run(`qs-${pid}-${qid}`, pid, qid, insertSourceRefOnce(`src-${qid}`), time, time);
      }
    }
    expect(getExamCoverage(ctx, { examId }).items.find((i) => i.kind === 'QUESTION')?.verificationStatus).toBe('COMPLETE');

    // Configure tag dictionary and confirmed PRIMARY tags -> TAG COMPLETE.
    const src = insertSourceRef('src-tag');
    void src;
    for (const code of ['choice', 'fill']) {
      dbm.db.prepare(`INSERT INTO tag(id,subject_code,namespace,code,label,taxonomy_version,active,created_at,updated_at,revision)
        VALUES(?,?, 'QUESTION_TYPE', ?, ?, 'v1', 1, ?, ?, 0)`)
        .run(`tag-${code}`, 'math', code, code, time, time);
    }
    for (const [qid, tid] of [['q-Q1', 'tag-choice'], ['q-Q2', 'tag-fill']]) {
      dbm.db.prepare(`INSERT INTO question_tag(id,question_id,tag_id,role,status,origin,active,created_at,updated_at,revision)
        VALUES(?,?,?, 'PRIMARY', 'CONFIRMED', 'MANUAL', 1, ?, ?, 0)`)
        .run(`qt-${qid}`, qid, tid, time, time);
    }
    expect(getExamCoverage(ctx, { examId }).items.find((i) => i.kind === 'TAG')?.verificationStatus).toBe('COMPLETE');
    expect(sf1).toBeTruthy();
  });
});

describe('T10-03 考试附件哈希存储、去重与受限本地文本提取', () => {
  it('支持 txt/docx/pdf 关联与提取，去重不增 revision，不泄露绝对路径，原文件删除后哈希副本仍可读', async () => {
    const ex = createExam(ctx, {
      data: { name: '附件考试', examDate: '2026-04-01', subjects: [{ subjectCode: 'math', maxRawU: 150 * 10000 }] },
      guard: guard(),
    });
    const examId = ex.item.id;
    const mathEsId = subjectExamRow(examId, 'math').id;

    const txtPath = path.join(tmpDir, '试卷说明-original.txt');
    const longText = '数学试卷第1题到第8题说明。'.repeat(30);
    fs.writeFileSync(txtPath, longText, 'utf8');
    const a1 = addExamAttachment(ctx, { examId, examSubjectId: mathEsId, filePath: txtPath, kind: 'PAPER', locatorNote: '第1-8题说明', guard: guard() });
    expect(a1.item.objectHash).toMatch(/^[0-9a-f]{64}$/);

    // Duplicate (same exam + object_hash + kind) -> same record, INFO hint, no revision growth, no extra row.
    const revAfterFirst = dbm.getDataRevision();
    const dup = addExamAttachment(ctx, { examId, examSubjectId: mathEsId, filePath: txtPath, kind: 'PAPER', locatorNote: '重复添加', guard: guard() });
    expect(dup.item.id).toBe(a1.item.id);
    expect(dup.dataRevision).toBe(revAfterFirst);
    expect(JSON.stringify(dup.item)).toContain('INFO');
    expect(listExamAttachments(ctx, { examId })).toHaveLength(1);

    // Same file with different kind is a distinct logical attachment row.
    addExamAttachment(ctx, { examId, filePath: txtPath, kind: 'STATISTICS', guard: guard() });
    expect(listExamAttachments(ctx, { examId })).toHaveLength(2);
    expect(listExamAttachments(ctx, { examId, examSubjectId: mathEsId })).toHaveLength(1);

    // List must not leak absolute filesystem paths.
    const listed = listExamAttachments(ctx, { examId });
    const serializedList = JSON.stringify(listed);
    expect(serializedList).not.toContain(tmpDir);
    expect(serializedList.replace(/\\/g, '/')).not.toContain(tmpDir.replace(/\\/g, '/'));
    expect(listed[0]).toHaveProperty('fileName');
    expect(listed[0]).toHaveProperty('sizeBytes');
    expect(listed[0]).toHaveProperty('createdAt');
    expect((listed[0] as { fileName: string }).fileName).not.toContain(tmpDir);

    // Remove source file: immutable hash object copy must remain readable and truncate correctly.
    fs.rmSync(txtPath, { force: true });
    const full = await extractAttachmentText(ctx, { attachmentId: String(a1.item.id) });
    expect(full.text).toContain('数学试卷第1题到第8题说明');
    expect(full.truncated).toBe(false);
    const sliced = await extractAttachmentText(ctx, { attachmentId: String(a1.item.id), maxChars: 25 });
    expect(sliced.text.length).toBeLessThanOrEqual(25);
    expect(sliced.truncated).toBe(true);

    // DOCX local extraction via mammoth.
    const docxPath = path.join(tmpDir, '参考答案.docx');
    writeSyntheticDocx(docxPath, ['数学参考答案与评分标准', '第一题答案选A，解析如下。']);
    const aDoc = addExamAttachment(ctx, { examId, examSubjectId: mathEsId, filePath: docxPath, kind: 'ANSWER', guard: guard() });
    const docText = await extractAttachmentText(ctx, { attachmentId: String(aDoc.item.id) });
    expect(docText.text).toContain('评分标准');
    expect(docText.text).toContain('第一题答案选A');
    expect(docText.warning).toBeUndefined();

    // PDF local text-layer extraction.
    const pdfPath = path.join(tmpDir, 'paper.pdf');
    writeSyntheticPdf(pdfPath, 'Hello Math Exam Paper');
    const aPdf = addExamAttachment(ctx, { examId, filePath: pdfPath, kind: 'OTHER', guard: guard() });
    const pdfText = await extractAttachmentText(ctx, { attachmentId: String(aPdf.item.id) });
    expect(pdfText.text).toContain('Hello Math Exam Paper');
    expect(pdfText.pages).toBe(1);

    // Scanned / no text layer PDF -> empty text + explicit warning, never fabricate.
    const scanPdfPath = path.join(tmpDir, 'scan.pdf');
    writeSyntheticPdf(scanPdfPath, '');
    const aScan = addExamAttachment(ctx, { examId, filePath: scanPdfPath, kind: 'OTHER', guard: guard() });
    const scanText = await extractAttachmentText(ctx, { attachmentId: String(aScan.item.id) });
    expect(scanText.text).toBe('');
    expect(scanText.warning).toContain('扫描件');
  });

  it('拒绝 .exe/.docm 等危险扩展名、跨考试 examSubjectId 与不存在的附件对象', async () => {
    const ex = createExam(ctx, { data: { name: '附件安全考试', examDate: '2026-04-02' }, guard: guard() });
    const examId = ex.item.id;
    const other = createExam(ctx, { data: { name: '别的考试', examDate: '2026-04-03', subjects: [{ subjectCode: 'english', maxRawU: 150 * 10000 }] }, guard: guard() });
    const foreignEs = subjectExamRow(other.item.id, 'english').id;

    for (const ext of ['.exe', '.docm']) {
      const p = path.join(tmpDir, `bad${ext}`);
      fs.writeFileSync(p, 'MZ fake executable or macro content');
      const revBefore = dbm.getDataRevision();
      expect(() => addExamAttachment(ctx, { examId, filePath: p, kind: 'PAPER', guard: guard() })).toThrow();
      expect(dbm.getDataRevision()).toBe(revBefore);
    }
    const txt = path.join(tmpDir, 'ok.txt');
    fs.writeFileSync(txt, '合法文本内容', 'utf8');
    expectAppErrorCode(() => addExamAttachment(ctx, { examId, examSubjectId: foreignEs, filePath: txt, kind: 'PAPER', guard: guard() }), 'INVALID_ARGUMENT');
    expectAppErrorCode(() => addExamAttachment(ctx, { examId: 'not-exist', filePath: txt, kind: 'PAPER', guard: guard() }), 'NOT_FOUND');
    expect(() => addExamAttachment(ctx, { examId, filePath: path.join(tmpDir, 'missing.txt'), kind: 'PAPER', guard: guard() })).toThrow();
    expect(listExamAttachments(ctx, { examId })).toHaveLength(0);

    await expect(extractAttachmentText(ctx, { attachmentId: 'missing-attachment' })).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });
});

describe('T05-05 / T05-06 / T11-01 关注指导、阶段目标、复查闭环与待复查清单', () => {
  function seedThreeExamScenario() {
    const mkExam = (name: string, date: string) => createExam(ctx, {
      data: {
        name, examDate: date,
        subjects: [{ subjectCode: 'math', maxRawU: 150 * 10000 }],
        metrics: [{ metricCode: 'subject:math:raw', kind: 'SUBJECT', subjectCode: 'math', scoreBasis: 'RAW', maxU: 150 * 10000, displayName: '数学原始分' }],
        cohorts: [{ scopeType: 'SCHOOL', scopeLabel: '本校', populationKey: 'school-physics' }],
      },
      guard: guard(),
    }).item;
    const e1 = mkExam('第1次月考', '2026-02-01');
    const e2 = mkExam('第2次月考', '2026-03-01');
    const e3 = mkExam('第3次月考', '2026-04-01');
    const { classId } = insertClassAndStudent({ classId: 'cls-fu', studentId: 'stu-main', name: '张同学' });
    insertClassAndStudent({ classId, studentId: 'stu-abs' });

    const metrics = { e1: metricIdOf(e1.id, 'subject:math:raw'), e2: metricIdOf(e2.id, 'subject:math:raw'), e3: metricIdOf(e3.id, 'subject:math:raw') };
    const cohorts = { e1: cohortIdOf(e1.id, 'SCHOOL', 'school-physics'), e2: cohortIdOf(e2.id, 'SCHOOL', 'school-physics'), e3: cohortIdOf(e3.id, 'SCHOOL', 'school-physics') };
    for (const cid of [cohorts.e1, cohorts.e2, cohorts.e3]) {
      dbm.db.prepare('INSERT INTO metric_population(id,metric_id,cohort_id,valid_count,count_basis,created_at,updated_at,revision) VALUES(?,?,?,?,?,?,?,0)')
        .run(`mp-${cid}`, metrics[cid === cohorts.e1 ? 'e1' : cid === cohorts.e2 ? 'e2' : 'e3'], cid, 100, 'SOURCE', ts(), ts());
    }

    // Main student scores 80 -> 90 -> 105, ranks 30 -> 20 -> 12.
    const scores: Record<string, string> = {};
    const srcRefs: Record<string, string> = {};
    [['e1', e1, 80, 30], ['e2', e2, 90, 20], ['e3', e3, 105, 12]].forEach(([key, ex, p, r]) => {
      const k = String(key);
      const exObj = ex as { id: string };
      const pId = insertParticipant(exObj.id, 'stu-main', classId);
      const srcId = insertSourceRef(`src-main-${k}`);
      srcRefs[k] = srcId;
      const sf = insertScoreFact(pId, metrics[k as 'e1' | 'e2' | 'e3'], (p as number) * 10000, 'VALID', 'VERIFIED', srcId, `sf-main-${k}`);
      insertRankFact(sf, cohorts[k as 'e1' | 'e2' | 'e3'], r as number, 'VALID', srcId);
      scores[k] = sf;
    });

    // Second student: exam2 true 0, exam3 ABSENT (true zero vs absence counterexample).
    const p2e2 = insertParticipant(e2.id, 'stu-abs', classId, 'PARTICIPATING');
    const p2e3 = insertParticipant(e3.id, 'stu-abs', classId, 'ABSENT');
    insertScoreFact(p2e2, metrics.e2, 0, 'VALID', 'VERIFIED');
    insertScoreFact(p2e3, metrics.e3, null, 'ABSENT', 'VERIFIED');

    return { e1, e2, e3, classId, metrics, cohorts, scores, srcRefs };
  }

  it('关注+指导+目标持久化（重启仍在），reviewFollowup 与 core 独立计算一致且不自动关闭', () => {
    const { e1, e2, e3, classId, srcRefs } = seedThreeExamScenario();
    const created = createFollowup(ctx, {
      data: {
        studentId: 'stu-main', classId, examId: e2.id, metricRef: 'subject:math:raw',
        reason: '希望数学成绩稳步提升，记录针对性训练',
        evidenceRefIds: [srcRefs.e2],
        ownerLabel: '数学老师',
        target: { kind: 'POINTS', baselineExamId: e2.id, reviewExamId: e3.id, baselineValue: 90, targetValue: 100, direction: 'IMPROVE', reviewBy: '2099-01-01' },
      },
      guard: guard(),
    });
    expect(created.item.state).toBe('OPEN');
    expect(created.item.studentName).toBe('张同学');
    expect(created.item.evidenceRefIds).toEqual([srcRefs.e2]);
    expect(created.item.entries!.length).toBeGreaterThanOrEqual(1);
    const fid = created.item.id;

    const entry = addFollowupEntry(ctx, {
      followupId: fid, kind: 'ACTION', text: '每周完成两次错题重做并面批', comparisonRef: { planWeeks: 2 }, authorLabel: '王老师', guard: guard(),
    });
    expect(entry.item.kind).toBe('ACTION');
    expect(entry.item.text).toContain('错题重做');

    // Adding entries (including REVIEW text) never mutates followup.state automatically.
    addFollowupEntry(ctx, { followupId: fid, kind: 'REVIEW', text: '初步观察课堂专注度改善', guard: guard() });
    expect(listFollowups(ctx, { studentId: 'stu-main' }).items[0].state).toBe('OPEN');

    // Target whitelist injection/unsafe input rejected before writing.
    const revBeforeBad = dbm.getDataRevision();
    expect(() => createFollowup(ctx, {
      data: { studentId: 'stu-main', metricRef: 'subject:math:raw', reason: 'x', target: { metricCode: 'javascript:alert(1)' } }, guard: guard(),
    })).toThrow();
    expect(() => createFollowup(ctx, {
      data: { studentId: 'stu-main', metricRef: 'subject:math:raw', reason: 'x', target: { reviewBy: '=1+1' } }, guard: guard(),
    })).toThrow();
    expect(() => createFollowup(ctx, {
      data: { studentId: 'stu-main', metricRef: 'subject:math:raw', reason: 'x', target: { arbitrarySql: 'DROP TABLE student' } }, guard: guard(),
    })).toThrow();
    expect(() => createFollowup(ctx, {
      data: { studentId: 'stu-main', metricRef: 'subject:math:raw', reason: '' }, guard: guard(),
    })).toThrow();
    expect(dbm.getDataRevision()).toBe(revBeforeBad);

    // Restart database and verify persistence.
    closeDb(dbm);
    const reopened = track(new DatabaseManager(dbPath, 'ws-test'));
    ctx = makeCtx(reopened);
    dbm = reopened;

    const afterRestart = listFollowups(ctx, { studentId: 'stu-main', state: 'OPEN' });
    expect(afterRestart.total).toBe(1);
    const f = afterRestart.items[0];
    expect(f.reason).toContain('数学成绩稳步提升');
    const texts = f.entries!.map((en) => en.text).join('\n');
    expect(texts).toContain('每周完成两次错题重做并面批');
    expect(texts).toContain('初步观察课堂专注度改善');
    const historyCountBefore = f.entries!.length;
    expect(f.reviewPreview).toBeTruthy();

    const review = reviewFollowup(ctx, { followupId: fid });
    expect(review.baselineExamId).toBe(e2.id);
    expect(review.reviewExamId).toBe(e3.id);
    expect(review.state).toBe('OPEN');
    expect(review.teacherDecisionRequired).toBe(true);
    expect(review.sufficient).toBe(true);
    expect(review.comparable).toBe(true);

    const hand = compareMetrics(
      pointsMetric(90 * 10000, 'VALID', []),
      pointsMetric(105 * 10000, 'VALID', []),
      { mode: 'POINTS', maxUBase: 150 * 10000, maxUCurrent: 150 * 10000, scoreBasisBase: 'RAW', scoreBasisCurrent: 'RAW' },
    );
    expect(review.comparison?.base.value).toBeCloseTo(90, 6);
    expect(review.comparison?.current.value).toBeCloseTo(105, 6);
    expect(review.comparison?.delta).toBeCloseTo(hand.delta!, 6);
    expect(review.comparison?.direction).toBe(hand.direction);
    expect(review.comparison?.unit).toBe(hand.unit);
    expect(review.evidenceSourceRefs).toContain(srcRefs.e2);

    // Score-rate followup: works even with different max denominators in principle, here 60% -> 70%.
    const rateFu = createFollowup(ctx, {
      data: { studentId: 'stu-main', metricRef: 'subject:math:raw', reason: '看得分率变化', target: { kind: 'SCORE_RATE', baselineExamId: e2.id, reviewExamId: e3.id } },
      guard: guard(),
    });
    const rateReview = reviewFollowup(ctx, { followupId: rateFu.item.id });
    expect(rateReview.sufficient).toBe(true);
    expect(rateReview.comparison?.base.value).toBeCloseTo(60, 5);
    expect(rateReview.comparison?.current.value).toBeCloseTo(70, 5);
    expect(rateReview.comparison?.delta).toBeCloseTo(10, 5);

    // Custom metricRef by metric id (non-colon opaque id) also resolves.
    const idRefFu = createFollowup(ctx, {
      data: { studentId: 'stu-main', metricRef: metricIdOf(e2.id, 'subject:math:raw'), reason: '用指标ID追踪', target: { kind: 'POINTS', baselineExamId: e2.id, reviewExamId: e3.id } },
      guard: guard(),
    });
    expect(reviewFollowup(ctx, { followupId: idRefFu.item.id }).comparison?.delta).toBeCloseTo(15, 6);

    // Rank followup: rank 20 -> 12 -> delta base-current = +8 (improvement).
    const rankFu = createFollowup(ctx, {
      data: { studentId: 'stu-main', metricRef: 'RANK', reason: '跟踪校排变化', target: { kind: 'RANK', rankScope: 'SCHOOL', baselineExamId: e2.id, reviewExamId: e3.id } },
      guard: guard(),
    });
    const rankReview = reviewFollowup(ctx, { followupId: rankFu.item.id });
    expect(rankReview.sufficient).toBe(true);
    expect(rankReview.comparison?.base.value).toBe(20);
    expect(rankReview.comparison?.current.value).toBe(12);
    expect(rankReview.comparison?.delta).toBe(8);
    expect(rankReview.comparison?.direction).toBe('IMPROVE');
    void rankMetric;
    void scoreRateMetric;

    // Rank target without rankScope must NOT guess school/district rank.
    const vagueRank = createFollowup(ctx, {
      data: { studentId: 'stu-main', metricRef: 'RANK', reason: '未指定范围的排名目标', target: { kind: 'RANK', baselineExamId: e2.id, reviewExamId: e3.id } },
      guard: guard(),
    });
    const vagueRes = reviewFollowup(ctx, { followupId: vagueRank.item.id });
    expect(vagueRes.sufficient).toBe(false);
    expect(vagueRes.teacherDecisionRequired).toBe(true);
    expect(vagueRes.message + vagueRes.reasons.join('')).toContain('rankScope');

    // Missing review data -> sufficient=false, state remains OPEN; restoring data makes review computable without overwriting entries.
    dbm.db.prepare(`UPDATE score_fact SET active=0 WHERE participant_id IN (SELECT id FROM participant WHERE exam_id=? AND student_id='stu-main') AND metric_id=?`)
      .run(e3.id, metricIdOf(e3.id, 'subject:math:raw'));
    const missingReview = reviewFollowup(ctx, { followupId: fid });
    expect(missingReview.sufficient).toBe(false);
    expect(missingReview.comparable).toBe(false);
    expect(missingReview.state).toBe('OPEN');
    expect(missingReview.comparison?.direction).toBe('UNKNOWN');
    expect(listFollowups(ctx, { studentId: 'stu-main' }).items.find((x) => x.id === fid)?.entries!.length).toBe(historyCountBefore);
    dbm.db.prepare(`UPDATE score_fact SET active=1 WHERE participant_id IN (SELECT id FROM participant WHERE exam_id=? AND student_id='stu-main') AND metric_id=?`)
      .run(e3.id, metricIdOf(e3.id, 'subject:math:raw'));

    // Teacher explicitly confirms RESOLVED with reason and note -> state changes and history entries retained.
    const resolved = updateFollowupState(ctx, {
      followupId: fid, state: 'RESOLVED', note: '第三次考试验证达标，教师确认结束本阶段关注',
      guard: guard({ reason: '教师确认阶段目标达成' }),
    });
    expect(resolved.item.state).toBe('RESOLVED');
    expect(resolved.item.entries!.length).toBe(historyCountBefore + 1);
    expect(resolved.item.entries!.some((en) => en.text.includes('教师确认结束本阶段关注'))).toBe(true);
    expect(resolved.item.entries!.some((en) => en.text.includes('每周完成两次错题重做并面批'))).toBe(true);
    expect(listFollowups(ctx, { state: 'OPEN' }).items.map((x) => x.id)).not.toContain(fid);
    expect(listFollowups(ctx, { state: 'RESOLVED' }).items.map((x) => x.id)).toContain(fid);

    // Reopen flow (RESOLVED -> REVIEW) allowed with reason.
    const reopenedState = updateFollowupState(ctx, {
      followupId: fid, state: 'REVIEW', guard: guard({ reason: '教师决定继续观察一个月' }),
    });
    expect(reopenedState.item.state).toBe('REVIEW');
    void e1;
  });

  it('真0与缺考严格区分，MERGED 学生不可新建关注', () => {
    const { e2, e3 } = seedThreeExamScenario();
    // Student stu-abs has true 0 at e2 and ABSENT at e3.
    const fu = createFollowup(ctx, {
      data: { studentId: 'stu-abs', examId: e2.id, metricRef: 'subject:math:raw', reason: '核查0分与缺考区别', target: { kind: 'POINTS', baselineExamId: e2.id, reviewExamId: e3.id } },
      guard: guard(),
    });
    const r = reviewFollowup(ctx, { followupId: fu.item.id });
    expect(r.comparison?.base.value).toBe(0); // 真0 是有效0分
    expect(r.comparison?.base.state).toBe('VALID');
    expect(r.sufficient).toBe(false); // 缺考不能当0分，不可比
    expect(r.comparison?.delta).toBeNull();
    expect(r.comparison?.direction).toBe('UNKNOWN');
    expect(r.state).toBe('OPEN');

    // MERGED student rejected.
    const time = ts();
    dbm.db.prepare('INSERT INTO student(id,display_name,status,merged_into_id,created_at,updated_at,revision) VALUES(?,?,?,?,?,?,0)')
      .run('stu-merged', '已合并学生', 'MERGED', 'stu-main', time, time);
    expect(() => createFollowup(ctx, {
      data: { studentId: 'stu-merged', metricRef: 'subject:math:raw', reason: '不应允许' }, guard: guard(),
    })).toThrow();
  });

  it('ITEM_RATE 题型复查：CONFIRMED 计分叶子去重求得分率', () => {
    const { e2, e3, classId } = seedThreeExamScenario();
    const time = ts();
    dbm.db.prepare(`INSERT INTO tag(id,subject_code,namespace,code,label,taxonomy_version,active,created_at,updated_at,revision)
      VALUES('tag-choice-math','math','QUESTION_TYPE','choice','选择题','tax-v1',1,?,?,0)`).run(time, time);
    for (const [exam, exId] of [['e2', e2.id], ['e3', e3.id]] as const) {
      const es = subjectExamRow(exId, 'math').id;
      // Parent group + 2 leaves: leaves should be used, parent excluded (count_in_total=0 for group).
      dbm.db.prepare(`INSERT INTO question(id,exam_subject_id,external_code,display_number,node_kind,max_u,count_in_total,display_order,active,created_at,updated_at,revision)
        VALUES(?,?,?,'一','GROUP',200000,0,1,1,?,?,0)`).run(`qg-${exam}`, es, 'G1', time, time);
      for (const qi of [1, 2]) {
        const qId = `q-${exam}-${qi}`;
        dbm.db.prepare(`INSERT INTO question(id,exam_subject_id,external_code,display_number,node_kind,max_u,count_in_total,display_order,active,created_at,updated_at,revision)
          VALUES(?,?,?,?,'LEAF',100000,1,?,1,?,?,0)`)
          .run(qId, es, String(qi), String(qi), qi + 1, time, time);
      }
      for (const qi of [1, 2]) dbm.db.prepare('UPDATE question SET parent_id=? WHERE id=?').run(`qg-${exam}`, `q-${exam}-${qi}`);
    }
    // Tag only leaves, attach question_score to leaves and also a distractor score on parent (must not be counted).
    for (const [exam, exId] of [['e2', e2.id], ['e3', e3.id]] as const) {
      const pId = (dbm.db.prepare('SELECT id FROM participant WHERE exam_id=? AND student_id=?').get(exId, 'stu-main') as { id: string }).id;
      const src = insertSourceRefOnce(`src-q-${exam}`);
      for (const qi of [1, 2]) {
        const qId = `q-${exam}-${qi}`;
        dbm.db.prepare(`INSERT INTO question_tag(id,question_id,tag_id,role,status,origin,active,created_at,updated_at,revision)
          VALUES(?,?,?,'PRIMARY','CONFIRMED','MANUAL',1,?,?,0)`).run(`qt-${exam}-${qi}`, qId, 'tag-choice-math', time, time);
        const pts = exam === 'e2' ? (qi === 1 ? 50000 : 0) : (qi === 1 ? 80000 : 100000);
        dbm.db.prepare(`INSERT INTO question_score(id,participant_id,question_id,points_u,status,origin,quality,source_ref_id,active,created_at,updated_at,revision)
          VALUES(?,?,?,?,'VALID','IMPORTED','VERIFIED',?,1,?,?,0)`).run(`qsc-${exam}-${qi}`, pId, qId, pts, src, time, time);
      }
      // Distractor GROUP score that must not be summed (also has count_in_total=0 and GROUP kind).
      dbm.db.prepare(`INSERT INTO question_score(id,participant_id,question_id,points_u,status,origin,quality,source_ref_id,active,created_at,updated_at,revision)
        VALUES(?,?,?,180000,'VALID','IMPORTED','VERIFIED',?,1,?,?,0)`).run(`qsc-parent-${exam}`, pId, `qg-${exam}`, src, time, time);
      void classId;
    }

    const fu = createFollowup(ctx, {
      data: { studentId: 'stu-main', tagId: 'tag-choice-math', metricRef: 'ITEM_RATE', reason: '选择题正确率提升跟踪', target: { kind: 'ITEM_RATE', baselineExamId: e2.id, reviewExamId: e3.id } },
      guard: guard(),
    });
    const r = reviewFollowup(ctx, { followupId: fu.item.id });
    expect(r.sufficient).toBe(true);
    expect(r.comparison?.base.value).toBeCloseTo(25, 5); // (50000+0)/200000 = 25%
    expect(r.comparison?.current.value).toBeCloseTo(90, 5); // (80000+100000)/200000 = 90%
    expect(r.comparison?.delta).toBeCloseTo(65, 5);
    expect(r.teacherDecisionRequired).toBe(true);
  });

  it('overdueOnly 对已到复查考/过期 OPEN 命中，对未到期、RESOLVED、无目标数据不命中且不自动改 state', () => {
    const { e2, e3 } = seedThreeExamScenario();
    const future = createExam(ctx, { data: { name: '未来考试', examDate: '2099-05-01', subjects: [{ subjectCode: 'math', maxRawU: 150 * 10000 }] }, guard: guard() });
    const noDataExam = createExam(ctx, { data: { name: '无该生数据考试', examDate: '2026-04-05', subjects: [{ subjectCode: 'math', maxRawU: 150 * 10000 }] }, guard: guard() });
    insertParticipant(noDataExam.item.id, 'stu-main', 'cls-fu', 'ABSENT');
    void e2;

    // 1. reviewExamId has valid target score for student -> due even though reviewBy is far future.
    const fReviewExam = createFollowup(ctx, {
      data: { studentId: 'stu-main', metricRef: 'subject:math:raw', reason: '已到复查考试', target: { kind: 'POINTS', baselineExamId: e2.id, reviewExamId: e3.id, reviewBy: '2099-01-01' } },
      guard: guard(),
    });
    // 2. reviewBy earlier than today -> due.
    const pastDate = new Date(Date.now() - 3 * 86400000).toISOString().slice(0, 10);
    const tomorrow = new Date(Date.now() + 3 * 86400000).toISOString().slice(0, 10);
    const fPast = createFollowup(ctx, {
      data: { studentId: 'stu-main', metricRef: 'subject:math:raw', reason: '已过复查日期', target: { kind: 'POINTS', baselineExamId: e2.id, reviewBy: pastDate } },
      guard: guard(),
    });
    // 3. Future reviewBy + future review exam without scores -> NOT due.
    const fFuture = createFollowup(ctx, {
      data: { studentId: 'stu-main', metricRef: 'subject:math:raw', reason: '尚未到期', target: { kind: 'POINTS', baselineExamId: e2.id, reviewExamId: future.item.id, reviewBy: tomorrow } },
      guard: guard(),
    });
    // 4. ReviewBy past but review exam has no valid target data (only ABSENT) and reviewBy future -> NOT due.
    const fAbsentOnly = createFollowup(ctx, {
      data: { studentId: 'stu-abs', metricRef: 'subject:math:raw', reason: '仅缺考记录且未到日期', target: { kind: 'POINTS', baselineExamId: e2.id, reviewExamId: e3.id, reviewBy: tomorrow } },
      guard: guard(),
    });
    // 5. Past reviewBy but RESOLVED -> NOT due.
    const fResolved = createFollowup(ctx, {
      data: { studentId: 'stu-main', metricRef: 'subject:math:raw', reason: '已完成事项', target: { kind: 'POINTS', baselineExamId: e2.id, reviewBy: pastDate } },
      guard: guard(),
    });
    updateFollowupState(ctx, { followupId: fResolved.item.id, state: 'RESOLVED', guard: guard({ reason: '教师确认已完成' }) });
    void noDataExam;

    const overdue = listFollowups(ctx, { overdueOnly: true, pageSize: 100 });
    const ids = overdue.items.map((i) => i.id).sort();
    expect(ids).toEqual([fReviewExam.item.id, fPast.item.id].sort());
    expect(ids).not.toContain(fFuture.item.id);
    expect(ids).not.toContain(fAbsentOnly.item.id);
    expect(ids).not.toContain(fResolved.item.id);
    for (const item of overdue.items) {
      expect(item.state === 'OPEN' || item.state === 'REVIEW').toBe(true);
      expect((item as unknown as { dueForReview: boolean }).dueForReview).toBe(true);
    }

    // Default list excludes ARCHIVED; explicit state='ALL' includes archived unless includeArchived=false.
    updateFollowupState(ctx, { followupId: fFuture.item.id, state: 'ARCHIVED', guard: guard({ reason: '归档测试关注' }) });
    expect(listFollowups(ctx).items.map((i) => i.id)).not.toContain(fFuture.item.id);
    expect(listFollowups(ctx, { state: 'ALL' }).items.map((i) => i.id)).toContain(fFuture.item.id);
    expect(listFollowups(ctx, { state: 'ALL', includeArchived: false }).items.map((i) => i.id)).not.toContain(fFuture.item.id);
  });
});

describe('安全设置白名单、脱敏过滤与数据存储统计', () => {
  it('thresholds 更新持久化且 revision 精确 +1，拒绝密钥/敏感键/非白名单键且零写入', () => {
    expect(getSafeSettings(ctx)).toEqual({});
    const rev0 = dbm.getDataRevision();
    const r1 = updateSafeSettings(ctx, { settings: { thresholds: { pass: 60, excellent: 80, low: 30 } }, guard: guard() });
    expect(r1.dataRevision).toBe(rev0 + 1);
    expect(r1.settings.thresholds).toEqual({ pass: 60, excellent: 80, low: 30 });
    expect(dbm.getDataRevision()).toBe(rev0 + 1);

    const r2 = updateSafeSettings(ctx, { settings: { thresholds: { excellent: 85 } }, guard: guard() });
    expect(r2.dataRevision).toBe(r1.dataRevision + 1);
    expect(r2.settings.thresholds).toEqual({ pass: 60, excellent: 85, low: 30 });

    // Restart persistence.
    closeDb(dbm);
    dbm = track(new DatabaseManager(dbPath, 'ws-test'));
    ctx = makeCtx(dbm);
    expect(getSafeSettings(ctx).thresholds).toEqual({ pass: 60, excellent: 85, low: 30 });

    const badCases: Array<Record<string, unknown>> = [
      { apiKey: 'abc' },
      { password: 'pw' },
      { token: 'tok' },
      { privacy: { minGroupSize: 5, secret: 'nested-secret' } },
      { ui: { theme: 'dark', nestedToken: 'tok' } },
      { 'ai.defaults': { defaultTimeoutMs: 60000, apiKey: 'sk-abcdef1234567890' } },
      { ui: { note: 'contains sk-abcdef1234567890 inside string' } },
      { randomSetting: 1 },
      { thresholds: { pass: 20, low: 30 } },
      { thresholds: { pass: 101 } },
      { scheduledBackup: { enabled: true, intervalHours: 0, retentionCount: 5 } },
      { scheduledBackup: { enabled: true, intervalHours: 24, retentionCount: 99 } },
      { scheduledBackup: { enabled: true, intervalHours: 24, retentionCount: 5, directory: '\\\\nas\\share\\backups' } },
      { scheduledBackup: { enabled: true, intervalHours: 24, retentionCount: 5, directory: 'C:\\' } },
      { 'ai.defaults': { baseUrl: 'https://user:pass@example.com/api' } },
      { attention: { rules: [] } }, // nested key path must use top-level 'attention.rules'
    ];
    for (const bad of badCases) {
      const beforeRev = dbm.getDataRevision();
      const beforeRows = (dbm.db.prepare('SELECT COUNT(*) AS c FROM app_setting').get() as { c: number }).c;
      expectAppErrorCode(() => updateSafeSettings(ctx, { settings: bad, guard: guard() }), 'INVALID_ARGUMENT');
      expect(dbm.getDataRevision()).toBe(beforeRev);
      expect((dbm.db.prepare('SELECT COUNT(*) AS c FROM app_setting').get() as { c: number }).c).toBe(beforeRows);
    }

    // Valid whitelist settings round-trip.
    const ok = updateSafeSettings(ctx, {
      settings: {
        thresholds: { pass: 60, excellent: 85, low: 30 },
        'attention.rules': [
          { id: 'r-rank-drop', name: '校排明显下降', enabled: true, metricFamily: 'RANK', baselineSelector: 'PREVIOUS_COMPARABLE', threshold: 15, direction: 'DECLINE', minComparables: 2, requireComparable: true, rankScope: 'SCHOOL' },
        ],
        scheduledBackup: { enabled: true, intervalHours: 24, retentionCount: 7, includeConversations: false, directory: path.join(tmpDir, 'local-backups') },
        retention: { archiveAfterDays: 365, sessionRetentionDays: 90 },
        ui: { defaultClassId: 'cls-fu', pageSize: 50 },
        privacy: { minGroupSize: 5, aiHistoryMode: 'SESSION_ONLY' },
        'ai.defaults': { defaultProfileId: 'local-model-1', defaultMaxOutputTokens: 2048, defaultTimeoutMs: 60000, disabled: false },
      },
      guard: guard(),
    });
    expect(ok.settings['attention.rules']).toHaveLength(1);
    expect((ok.settings['ai.defaults'] as Record<string, unknown>).defaultMaxOutputTokens).toBe(2048); // numeric quota not stripped by token filter
    expect((ok.settings.privacy as Record<string, unknown>).minGroupSize).toBe(5);
  });

  it('getSafeSettings 对数据库中手工塞入的敏感键、嵌套 secret 和 sk- 值也绝不泄露', () => {
    const time = ts();
    dbm.db.prepare('INSERT INTO app_setting(key,value_json,revision,created_at,updated_at) VALUES(?,?,0,?,?)')
      .run('api_key', JSON.stringify('sk-' + '1234567890abcdefghijklmnopqrstuvwxyz'), time, time);
    dbm.db.prepare('INSERT INTO app_setting(key,value_json,revision,created_at,updated_at) VALUES(?,?,0,?,?)')
      .run('thresholds', JSON.stringify({
        pass: 60, excellent: 80, low: 30,
        password: 'super-secret-pw',
        nested: { token: 'tok-secret-value', keepMe: 'safe-value', innerKey: 'sk-innersecret123456' },
      }), time, time);
    dbm.db.prepare('INSERT INTO app_setting(key,value_json,revision,created_at,updated_at) VALUES(?,?,0,?,?)')
      .run('openai_token', JSON.stringify({ key: 'sk-zzzzzzzzzz999999' }), time, time);

    const safe = getSafeSettings(ctx);
    const ser = JSON.stringify(safe);
    expect(ser).not.toContain('sk-1234567890');
    expect(ser).not.toContain('sk-innersecret');
    expect(ser).not.toContain('sk-zzzzzzzzzz');
    expect(ser).not.toContain('super-secret-pw');
    expect(ser).not.toContain('tok-secret-value');
    expect(ser).not.toContain('api_key');
    expect(ser).not.toContain('openai_token');
    expect(safe).not.toHaveProperty('api_key');
    expect(safe).not.toHaveProperty('openai_token');
    const th = safe.thresholds as Record<string, unknown>;
    expect(th.pass).toBe(60);
    expect(th).not.toHaveProperty('password');
    expect((th.nested as Record<string, unknown>).keepMe).toBe('safe-value');
    expect((th.nested as Record<string, unknown>)).not.toHaveProperty('token');
  });

  it('getStorageSummary 返回实时行数、版本与安全设置', () => {
    createExam(ctx, { data: { name: '统计考试A', examDate: '2026-01-10' }, guard: guard() });
    createExam(ctx, { data: { name: '统计考试B', examDate: '2026-02-10' }, guard: guard() });
    updateSafeSettings(ctx, { settings: { thresholds: { pass: 55, excellent: 80, low: 25 } }, guard: guard() });
    const summary = getStorageSummary(ctx);
    expect(summary.workspaceId).toBe('ws-test');
    expect(summary.schemaVersion).toBeGreaterThan(0);
    expect(summary.dataRevision).toBe(dbm.getDataRevision());
    expect(summary.counts.exam).toBe(2);
    expect(summary.counts.app_setting).toBe(1);
    expect(summary.ai).toEqual({ sessions: 0, messages: 0 });
    expect((summary.settings.thresholds as Record<string, unknown>).pass).toBe(55);
  });
});
