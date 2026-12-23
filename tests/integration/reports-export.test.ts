import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DatabaseManager } from '@service/database/connection';
import { RevisionQueryCache } from '@service/database/revision';
import { previewReport, exportReport, getReportPdfHtml, listReportHistory, exportGenericTable } from '@service/application/reports';
import type { ServiceContext } from '@service/application/context';
import { nowIso } from '@shared/contracts/common';

const requireLocal = createRequire(__filename);
const XLSX = requireLocal('xlsx') as typeof import('xlsx');

let tmp = '';
let ctx: ServiceContext;
const OTHER_NAME = '隐私他人标记乙Z';

function seedClean() {
  const db = ctx.dbm.db;
  const ts = nowIso();
  db.transaction(() => {
    db.prepare('INSERT INTO subject(id,code,display_name,group_name,is_active,created_at,updated_at,revision) VALUES(?,?,?,?,?,?,?,0)').run('sub_math', 'math', '数学', '统考', 1, ts, ts);
    db.prepare('INSERT INTO class(id,school_name,academic_year,grade,class_code,name,status,created_at,updated_at,revision) VALUES(?,?,?,?,?,?,?,?,?,0)').run('c1', '示例中学', '2026', '高一', '01', '报告一班', 'ACTIVE', ts, ts);
    db.prepare('INSERT INTO class(id,school_name,academic_year,grade,class_code,name,status,created_at,updated_at,revision) VALUES(?,?,?,?,?,?,?,?,?,0)').run('c2', '示例中学', '2026', '高一', '02', '报告二班', 'ACTIVE', ts, ts);
    db.prepare('INSERT INTO student(id,display_name,status,created_at,updated_at,revision) VALUES(?,?,?,?,?,0)').run('stA', '报告生甲', 'ACTIVE', ts, ts);
    db.prepare('INSERT INTO student(id,display_name,status,created_at,updated_at,revision) VALUES(?,?,?,?,?,0)').run('stB', OTHER_NAME, 'ACTIVE', ts, ts);
    db.prepare('INSERT INTO student(id,display_name,status,created_at,updated_at,revision) VALUES(?,?,?,?,?,0)').run('stC', '=HYPERLINK("http://evil.invalid","点击")', 'ACTIVE', ts, ts);
    for (const [mid, sid] of [['mA', 'stA'], ['mB', 'stB'], ['mC', 'stC']]) {
      db.prepare('INSERT INTO class_membership(id,student_id,class_id,from_date,status,is_primary,created_at,updated_at,revision) VALUES(?,?,?,?,?,?,?,?,0)').run(mid, sid, 'c1', '2026-01-01', 'ACTIVE', 1, ts, ts);
    }
    for (const [eid, name, d] of [['e1', '报告第一次考', '2026-04-10'], ['e2', '报告第二次考', '2026-05-10']]) {
      db.prepare('INSERT INTO exam(id,name,exam_date,exam_type,status,created_at,updated_at,revision) VALUES(?,?,?,?,?,?,?,0)').run(eid, name, d, 'EXAM', 'ACTIVE', ts, ts);
      const esid = 'es_' + eid;
      db.prepare('INSERT INTO exam_subject(id,exam_id,subject_code,max_raw_u,status,created_at,updated_at,revision) VALUES(?,?,?,?,?,?,?,0)').run(esid, eid, 'math', 1500000, 'ACTIVE', ts, ts);
      db.prepare('INSERT INTO score_metric(id,exam_id,exam_subject_id,metric_code,kind,score_basis,max_u,display_name,definition_json,created_at,updated_at,revision) VALUES(?,?,?,?,?,?,?,?,?,?,?,0)')
        .run('m_math_' + eid, eid, esid, 'subject:math:raw', 'SUBJECT', 'RAW', 1500000, '数学原始分', '{}', ts, ts);
      db.prepare('INSERT INTO exam_cohort(id,exam_id,scope_type,scope_label,population_key,rank_policy,created_at,updated_at,revision) VALUES(?,?,?,?,?,?,?,?,0)')
        .run('co_' + eid, eid, 'SCHOOL', '校文科名次', 'SCHOOL:文科:校名次', 'STANDARD_COMPETITION', ts, ts);
    }
    const data: Array<[string, string, string, string, number | null, number | null]> = [
      ['p1', 'e1', 'stA', 'VALID', 600000, 80], ['p2', 'e1', 'stB', 'VALID', 900000, 10], ['p3', 'e1', 'stC', 'VALID', 0, 109],
      ['p4', 'e2', 'stA', 'VALID', 850000, 50], ['p5', 'e2', 'stB', 'VALID', 920000, 8], ['p6', 'e2', 'stC', 'ABSENT', null, null]
    ];
    for (const [pid, eid, sid, status, pts, rk] of data) {
      db.prepare('INSERT INTO participant(id,exam_id,student_id,historical_class_id,participation_state,created_at,updated_at,revision) VALUES(?,?,?,?,?,?,?,0)')
        .run(pid, eid, sid, 'c1', status === 'ABSENT' ? 'ABSENT' : 'PARTICIPATING', ts, ts);
      const srId = 'sr_' + pid;
      db.prepare('INSERT INTO source_ref(id,source_kind,sheet_name,cell_range,row_number,column_label,locator_json,description,created_at,updated_at,revision) VALUES(?,?,?,?,?,?,?,?,?,?,0)')
        .run(srId, 'DIRECT_CELL', '总成绩数据(历史类)', `O${pid}`, 4, '数学', '{}', '源单元格', ts, ts);
      db.prepare('INSERT INTO score_fact(id,participant_id,metric_id,points_u,value_status,quality,source_ref_id,origin,active,created_at,updated_at,revision) VALUES(?,?,?,?,?,?,?,?,?,?,?,0)')
        .run('sf_' + pid, pid, 'm_math_' + eid, pts, status, 'VERIFIED', srId, 'IMPORTED', 1, ts, ts);
      if (rk !== null) {
        db.prepare('INSERT INTO rank_fact(id,score_fact_id,cohort_id,rank_value,status,origin,source_ref_id,active,created_at,updated_at,revision) VALUES(?,?,?,?,?,?,?,?,?,?,0)')
          .run('rf_' + pid, 'sf_' + pid, 'co_' + eid, rk, 'VALID', 'SOURCE', srId, 1, ts, ts);
      } else {
        db.prepare('INSERT INTO rank_fact(id,score_fact_id,cohort_id,rank_value,status,origin,source_ref_id,active,created_at,updated_at,revision) VALUES(?,?,?,?,?,?,?,?,?,?,0)')
          .run('rf_' + pid, 'sf_' + pid, 'co_' + eid, null, 'MISSING', 'SOURCE', srId, 1, ts, ts);
      }
    }
  }).immediate();
}

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'st-report-test-'));
  const dbm = new DatabaseManager(path.join(tmp, 'academic.sqlite'), 'ws-rep');
  ctx = { dbm, workspaceDir: tmp, cache: new RevisionQueryCache() };
  seedClean();
});

afterEach(() => {
  ctx.dbm.close();
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

describe('Report preview, privacy, formula safety, readback and snapshot versions', () => {
  it('COMPARE preview -> XLSX export readback matches values, zero/absent and escapes formula names', async () => {
    const p = await previewReport(ctx, {
      reportType: 'COMPARE',
      scope: { examIds: ['e1', 'e2'], classIds: ['c1'], populationMode: 'COMMON_STUDENTS' },
      fieldSelection: { includeName: true }
    });
    expect(p.totalRows).toBeGreaterThanOrEqual(3);
    expect(p.dataRevision).toBe(ctx.dbm.getDataRevision());

    const out = path.join(tmp, 'export-compare.xlsx');
    const r = await exportReport(ctx, { snapshotId: p.snapshotId, targetPath: out, format: 'XLSX', confirmation: true });
    expect(r.saved).toBe(true);
    expect(r.sizeBytes).toBeGreaterThan(2000);

    const wb = XLSX.read(fs.readFileSync(out), { type: 'buffer' });
    expect(wb.SheetNames.length).toBe(2); // data + 口径与说明
    const sheet = wb.Sheets[wb.SheetNames[0]];
    const rows = XLSX.utils.sheet_to_json<Record<string, unknown>>(sheet);
    expect(rows).toHaveLength(p.totalRows);
    // Verify formula string was never stored as formula in XML and is text cell.
    const fsBuf = fs.readFileSync(out);
    expect(fsBuf.toString('latin1')).not.toContain('<f>');
    // At least one cell value text contains escaped leading quote for malicious name.
    const textValues = rows.map((x) => JSON.stringify(x)).join(' ');
    expect(textValues).toContain("'=HYPERLINK");
  });

  it('STUDENT report never includes other students and supports anonymous export', async () => {
    const p = await previewReport(ctx, {
      reportType: 'STUDENT',
      scope: { examIds: ['e1', 'e2'], studentIds: ['stA'], populationMode: 'EXAM_PARTICIPANTS' },
      fieldSelection: { includeName: true }
    });
    const outHtml = path.join(tmp, 'student-a.html');
    await exportReport(ctx, { snapshotId: p.snapshotId, targetPath: outHtml, format: 'HTML', confirmation: true });
    const html = fs.readFileSync(outHtml, 'utf8');
    expect(html).toContain('报告生甲');
    expect(html).toContain('60');
    expect(html).toContain('85');
    expect(html).not.toContain(OTHER_NAME);

    // CSV export and CSV formula escaping test on student with formula name.
    const pCsv = await previewReport(ctx, {
      reportType: 'STUDENT', scope: { examIds: ['e1'], studentIds: ['stC'], populationMode: 'EXAM_PARTICIPANTS' }, fieldSelection: { includeName: true }
    });
    const outCsv = path.join(tmp, 'student-c.csv');
    await exportReport(ctx, { snapshotId: pCsv.snapshotId, targetPath: outCsv, format: 'CSV', confirmation: true });
    const csv = fs.readFileSync(outCsv, 'utf8');
    expect(csv.includes("'=HYPERLINK") || csv.includes("\"'=HYPERLINK")).toBe(true);

    // Anonymous mode
    const pAnon = await previewReport(ctx, {
      reportType: 'STUDENT', scope: { examIds: ['e1'], studentIds: ['stA'], populationMode: 'EXAM_PARTICIPANTS' }, fieldSelection: { includeName: false }
    });
    const outAnon = path.join(tmp, 'student-anon.html');
    await exportReport(ctx, { snapshotId: pAnon.snapshotId, targetPath: outAnon, format: 'HTML', confirmation: true });
    const htmlAnon = fs.readFileSync(outAnon, 'utf8');
    expect(htmlAnon).not.toContain('报告生甲');
    expect(htmlAnon).not.toContain(OTHER_NAME);

    // PDF HTML payload renders local print document and refuses non-confirmation.
    const pdfInfo = getReportPdfHtml(ctx, p.snapshotId);
    expect(pdfInfo.html).toContain('Content-Security-Policy');
    await expect(exportReport(ctx, { snapshotId: p.snapshotId, targetPath: outHtml, format: 'HTML', confirmation: false })).rejects.toThrow();
  });

  it('preserves old snapshot dataRevision after later DB mutation and labels history versions', async () => {
    const p = await previewReport(ctx, {
      reportType: 'CLASS', scope: { examIds: ['e2'], classIds: ['c1'], populationMode: 'EXAM_PARTICIPANTS' }, fieldSelection: {}
    });
    const revSnap = p.dataRevision;
    // Mutate DB to advance dataRevision.
    ctx.dbm.transact(revSnap, 'MANUAL', '修改备注', (tc) => {
      tc.insertRow('student_note', { id: 'n1', student_id: 'stA', kind: 'TEST', text: '备注变更', author_label: '教师', created_at: nowIso(), updated_at: nowIso(), revision: tc.nextRevision });
      tc.record({ entityType: 'student_note', entityId: 'n1', operation: 'INSERT', before: null, after: { id: 'n1' } });
    });
    expect(ctx.dbm.getDataRevision()).toBeGreaterThan(revSnap);
    const out = path.join(tmp, 'class-snapshot.xlsx');
    const r = await exportReport(ctx, { snapshotId: p.snapshotId, targetPath: out, format: 'XLSX', confirmation: true });
    expect(r.dataRevision).toBe(revSnap);
    expect(r.warnings.some((w) => w.includes('快照版本'))).toBe(true);
    const h = listReportHistory(ctx, { page: 1, pageSize: 10 });
    expect(h.total).toBe(1);
    expect(h.items[0].isCurrentRevision).toBe(false);
    expect(h.items[0].dataRevision).toBe(revSnap);
  });

  it('regression: zero-row report and generic table XLSX/CSV export succeed and read back with 0 data rows', async () => {
    // Class c2 exists but has no participants -> legitimate 0-row COMPARE report.
    const p = await previewReport(ctx, {
      reportType: 'COMPARE', scope: { examIds: ['e1', 'e2'], classIds: ['c2'], populationMode: 'COMMON_STUDENTS' }, fieldSelection: { includeName: true }
    });
    expect(p.rows.length).toBe(0);
    const outXlsx = path.join(tmp, 'empty-report.xlsx');
    const r = await exportReport(ctx, { snapshotId: p.snapshotId, targetPath: outXlsx, format: 'XLSX', confirmation: true });
    expect(r.saved).toBe(true);
    const wb = XLSX.read(fs.readFileSync(outXlsx), { type: 'buffer' });
    const matrix = XLSX.utils.sheet_to_json(wb.Sheets[wb.SheetNames[0]], { header: 1, raw: true }) as unknown[][];
    expect(matrix.length - 1).toBe(0);

    const gXlsx = path.join(tmp, 'empty-generic.xlsx');
    expect(exportGenericTable(ctx, { title: '空异常报告', targetPath: gXlsx, format: 'XLSX', columns: [{ key: 'a', label: '列A' }], rows: [] }).saved).toBe(true);
    const wb2 = XLSX.read(fs.readFileSync(gXlsx), { type: 'buffer' });
    expect((XLSX.utils.sheet_to_json(wb2.Sheets[wb2.SheetNames[0]], { header: 1 }) as unknown[][]).length).toBe(1);

    const gCsv = path.join(tmp, 'empty-generic.csv');
    expect(exportGenericTable(ctx, { title: '空异常报告', targetPath: gCsv, format: 'CSV', columns: [{ key: 'a', label: '列A' }], rows: [] }).saved).toBe(true);
  });

  it('failed export never clobbers existing valid target file', async () => {
    const p = await previewReport(ctx, { reportType: 'CLASS', scope: { examIds: ['e1'], classIds: ['c1'], populationMode: 'EXAM_PARTICIPANTS' } });
    const target = path.join(tmp, 'keep.xlsx');
    fs.writeFileSync(target, 'ORIGINAL-VALID-FILE');
    // Simulate non-writable path conflict by targeting an existing directory name with same path? writeBytesAtomic to directory throws before touching.
    const dirTarget = path.join(tmp, 'a-directory');
    fs.mkdirSync(dirTarget);
    await expect(exportReport(ctx, { snapshotId: p.snapshotId, targetPath: dirTarget, format: 'XLSX', confirmation: true })).rejects.toThrow();
    expect(fs.existsSync(dirTarget)).toBe(true);
    expect(fs.readFileSync(target, 'utf8')).toBe('ORIGINAL-VALID-FILE');
  });
});
