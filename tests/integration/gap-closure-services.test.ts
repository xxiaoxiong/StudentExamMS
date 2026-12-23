import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { afterEach, describe, expect, it } from 'vitest';
import { DatabaseManager } from '@service/database/connection';
import { RevisionQueryCache } from '@service/database/revision';
import { ServiceWorkerHost } from '@service/host';
import type { ServiceContext } from '@service/application/context';
import {
  compareExams, getAttentionList, getAttentionRules, getDashboard, setAttentionOverride, setAttentionRules
} from '@service/application/analysis';
import { exportReport, previewReport } from '@service/application/reports';
import { nowIso } from '@shared/contracts/common';
import type { AttentionRule } from '@shared/contracts/analysis';
import type { WorkerRequest } from '@shared/protocols/worker';

const requireLocal = createRequire(__filename);
const XLSX = requireLocal('xlsx') as typeof import('xlsx');

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  while (cleanups.length) {
    const fn = cleanups.pop()!;
    try { await fn(); } catch { /* ignore */ }
  }
});

function freshCtx(): { ctx: ServiceContext; dbm: DatabaseManager; dir: string } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'st-gap-int-'));
  for (const d of ['objects/sha256', 'staging/imports', 'logs', 'backups', 'reports']) fs.mkdirSync(path.join(dir, d), { recursive: true });
  const dbm = new DatabaseManager(path.join(dir, 'academic.sqlite'), 'ws-gap-int');
  cleanups.push(() => {
    try { dbm.close(); } catch { /* ignore */ }
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
  });
  const ctx: ServiceContext = { dbm, workspaceDir: dir, cache: new RevisionQueryCache() };
  return { ctx, dbm, dir };
}

function seedScores(ctx: ServiceContext, studentCount = 6): { e1: string; e2: string } {
  const db = ctx.dbm.db;
  const ts = nowIso();
  db.exec(`
    INSERT OR IGNORE INTO subject(id,code,display_name,group_name,is_active,created_at,updated_at,revision) VALUES('sub_math','math','数学','理科',1,'${ts}','${ts}',0);
    INSERT INTO class(id,school_name,academic_year,grade,class_code,name,status,created_at,updated_at,revision) VALUES('c1','合成中学','2025','高二','01','高二合成1班','ACTIVE','${ts}','${ts}',0);
    INSERT INTO file_object(sha256,size_bytes,mime,relative_path,retention_state,created_at,updated_at,revision) VALUES('${'b'.repeat(64)}',100,'application/octet-stream','objects/bb/f.xlsx','ACTIVE','${ts}','${ts}',0);
    INSERT INTO import_batch(id,exam_id,kind,state,job_fingerprint,base_revision,created_at,updated_at,revision) VALUES('b1',NULL,'EXAM','COMMITTED','fp-gap-1',0,'${ts}','${ts}',0);
    INSERT INTO import_file(id,batch_id,sha256,display_name,original_relpath,kind,status,created_at,updated_at,revision) VALUES('if1','b1','${'b'.repeat(64)}','合成.xlsx','imports/a.xlsx','EXAM','COMMITTED','${ts}','${ts}',0);
    INSERT INTO source_ref(id,import_file_id,sheet_name,cell_range,row_number,column_label,source_kind,locator_json,description,created_at,updated_at,revision) VALUES('sr1','if1','统计','A1',1,'数学','DIRECT_CELL','{}','合成种子','${ts}','${ts}',0);
  `);
  const run = (sql: string, ...p: unknown[]) => db.prepare(sql).run(...p);
  for (const [id, name, date] of [['e1', '三月月考', '2026-03-01'], ['e2', '四月月考', '2026-04-01']] as const) {
    run('INSERT INTO exam(id,name,exam_date,exam_type,status,created_at,updated_at,revision) VALUES(?,?,?,?,?,?,?,0)', id, name, date, '月考', 'ACTIVE', ts, ts);
    run('INSERT INTO exam_subject(id,exam_id,subject_code,max_raw_u,status,created_at,updated_at,revision) VALUES(?,?,?,?,?,?,?,0)', `es_math_${id}`, id, 'math', 1500000, 'ACTIVE', ts, ts);
    run('INSERT INTO score_metric(id,exam_id,exam_subject_id,metric_code,kind,score_basis,max_u,display_name,created_at,updated_at,revision) VALUES(?,?,?,?,?,?,?,?,?,?,0)', `m_math_raw_${id}`, id, `es_math_${id}`, 'subject:math:raw', 'SUBJECT', 'RAW', 1500000, '数学原始分', ts, ts);
    run('INSERT INTO score_metric(id,exam_id,exam_subject_id,metric_code,kind,score_basis,max_u,display_name,created_at,updated_at,revision) VALUES(?,?,?,?,?,?,?,?,?,?,0)', `m_math_ass_${id}`, id, `es_math_${id}`, 'subject:math:assigned', 'SUBJECT', 'ASSIGNED', 1000000, '数学赋分', ts, ts);
  }
  const insertAll = db.transaction(() => {
    for (let i = 1; i <= studentCount; i++) {
      const sid = `s${i}`;
      const name = studentCount > 50 ? `合成学生${String(i).padStart(4, '0')}` : `合成生${i}`;
      run('INSERT INTO student(id,display_name,status,created_at,updated_at,revision) VALUES(?,?,?,?,?,0)', sid, name, 'ACTIVE', ts, ts);
      run('INSERT INTO class_membership(id,student_id,class_id,from_date,to_date,status,created_at,updated_at,revision) VALUES(?,?,?,?,?,?,?,?,0)', `cm_${sid}`, sid, 'c1', '2025-09-01', null, 'ACTIVE', ts, ts);
      const baseRaw = studentCount > 50 ? 600000 + (i % 20) * 10000 : [null, 800000, 700000, 850000, 0, 600000, 500000][i];
      const curRaw: number | null = studentCount > 50 ? (i % 3 === 0 ? Number(baseRaw) - 150000 : i % 3 === 1 ? Number(baseRaw) + 100000 : null) : [null, 550000, 900000, 680000, 400000, null, 950000][i];
      for (const [exId, pts] of [['e1', baseRaw], ['e2', curRaw]] as Array<[string, number | null]>) {
        const pid = `p_${exId}_${sid}`;
        run('INSERT INTO participant(id,exam_id,student_id,historical_class_id,class_label_snapshot,participation_state,source_ref_id,created_at,updated_at,revision) VALUES(?,?,?,?,?,?,?,?,?,0)',
          pid, exId, sid, 'c1', '高二合成1班', pts === null ? 'ABSENT' : 'PARTICIPATING', 'sr1', ts, ts);
        run('INSERT INTO score_fact(id,participant_id,metric_id,points_u,value_status,quality,source_ref_id,origin,active,created_at,updated_at,revision) VALUES(?,?,?,?,?,?,?,?,1,?,?,0)',
          `sf_${exId}_${sid}_raw`, pid, `m_math_raw_${exId}`, pts, pts === null ? 'ABSENT' : 'VALID', 'VERIFIED', 'sr1', 'IMPORTED', ts, ts);
        const assPts = pts === null ? null : Math.round(pts / 15000) * 10000;
        run('INSERT INTO score_fact(id,participant_id,metric_id,points_u,value_status,quality,source_ref_id,origin,active,created_at,updated_at,revision) VALUES(?,?,?,?,?,?,?,?,1,?,?,0)',
          `sf_${exId}_${sid}_ass`, pid, `m_math_ass_${exId}`, assPts, assPts === null ? 'ABSENT' : 'VALID', 'VERIFIED', 'sr1', 'IMPORTED', ts, ts);
      }
      void curRaw;
    }
  });
  insertAll();
  return { e1: 'e1', e2: 'e2' };
}

function scopeFor(e1: string, e2: string) {
  return { examIds: [e1, e2], classIds: ['c1'], populationMode: 'COMMON_STUDENTS' as const };
}

describe('UI gap closure service regressions (T04-06, T04-07, T05-07, T07-01)', () => {
  it('T04-06: persisted rules via setAttentionRules drive getAttentionList without passing rules; subjectCode/scoreBasis round-trip; duplicate & stale guard rejected', () => {
    const { ctx, dbm } = freshCtx();
    const { e1, e2 } = seedScores(ctx, 6);
    const scope = scopeFor(e1, e2);
    const customRules: AttentionRule[] = [
      {
        id: 'math-raw-rate-drop', name: '数学原始分得分率下降', enabled: true, metricFamily: 'SCORE_RATE',
        baselineSelector: 'PREVIOUS_COMPARABLE', threshold: 5, direction: 'DECLINE', minComparables: 2,
        requireComparable: true, subjectCode: 'math', scoreBasis: 'RAW'
      }
    ];
    const r0 = dbm.getDataRevision();
    const saved = setAttentionRules(ctx, { rules: customRules, guard: { expectedRevision: r0, reason: '集成测试保存单科原始分规则' } });
    expect(saved.dataRevision).toBe(r0 + 1);
    const readBack = getAttentionRules(ctx);
    expect(readBack.map((r) => r.id)).toEqual(['math-raw-rate-drop']);
    expect(readBack[0].subjectCode).toBe('math');
    expect(readBack[0].scoreBasis).toBe('RAW');

    // No input.rules passed -> must read persisted attention.rules (not DEFAULT_ATTENTION_RULES).
    const list = getAttentionList(ctx, { scope, page: 1, pageSize: 50 });
    expect(list.rulesUsed.map((r) => r.id)).toEqual(['math-raw-rate-drop']);
    const sids = list.items.map((s) => s.studentId).sort();
    expect(sids).toEqual(['s1', 's3']);
    expect(list.activeTotal).toBe(2);
    expect(list.distinctStudentCount).toBe(2);
    expect(list.items[0].metricFamily).toBe('SCORE_RATE');

    // Dashboard attention total and items share the exact same persisted rules count.
    const dash = getDashboard(ctx, { scope: { examIds: [], classIds: ['c1'], populationMode: 'EXAM_PARTICIPANTS' }, classId: 'c1' });
    const attCard = dash.cards.find((c) => c.key === 'attentionCount');
    expect(attCard?.value).toBe(dash.attention.total);
    expect(attCard?.drillDown).toContain('/dashboard');
    expect(attCard?.drillDown).toContain('focus=attention');

    const revBeforeBad = dbm.getDataRevision();
    expect(() => setAttentionRules(ctx, {
      rules: [customRules[0], { ...customRules[0] }],
      guard: { expectedRevision: revBeforeBad, reason: '重复ID' }
    })).toThrow(/重复/);
    expect(dbm.getDataRevision()).toBe(revBeforeBad);

    expect(() => setAttentionRules(ctx, { rules: [], guard: { expectedRevision: revBeforeBad - 1, reason: '过期版本' } })).toThrow(/STALE_REVISION|版本|revision/i);
    expect(dbm.getDataRevision()).toBe(revBeforeBad);
  });

  it('T04-06: EXCLUDE / INCLUDE / RESET overrides update signals, audit reasons and includeExcluded view without touching scores or followups', () => {
    const { ctx, dbm } = freshCtx();
    const { e1, e2 } = seedScores(ctx, 6);
    const scope = scopeFor(e1, e2);
    setAttentionRules(ctx, {
      rules: [{
        id: 'math-rate-drop', name: '数学得分率下降', enabled: true, metricFamily: 'SCORE_RATE',
        baselineSelector: 'PREVIOUS_COMPARABLE', threshold: 5, direction: 'DECLINE', minComparables: 2, requireComparable: true
      }],
      guard: { expectedRevision: dbm.getDataRevision(), reason: '规则种子' }
    });
    const sumBefore = (dbm.db.prepare('SELECT COALESCE(SUM(points_u),0) s FROM score_fact').get() as { s: number }).s;
    const fuBefore = (dbm.db.prepare('SELECT COUNT(*) n FROM followup').get() as { n: number }).n;

    // s2 improves (90 -> 90? s2 is 70->90 improves) so s2 not auto-signaled; EXCLUDE s1 hides it.
    const r1 = dbm.getDataRevision();
    setAttentionOverride(ctx, { studentId: 's1', ruleId: 'math-rate-drop', mode: 'EXCLUDE', reason: '教师核实试卷难度因素', guard: { expectedRevision: r1, reason: '排除' } });
    expect(getAttentionList(ctx, { scope, pageSize: 50 }).items.some((s) => s.studentId === 's1')).toBe(false);
    const withExcl = getAttentionList(ctx, { scope, page: 1, pageSize: 50, includeExcluded: true });
    expect(withExcl.items.some((s) => s.studentId === 's1' && s.overrideMode === 'EXCLUDE' && s.overrideReason === '教师核实试卷难度因素')).toBe(true);
    expect(withExcl.excludedTotal).toBe(1);

    // Manual INCLUDE student s2 (improving student) -> appears with overrideMode INCLUDE.
    setAttentionOverride(ctx, { studentId: 's2', ruleId: 'math-rate-drop', mode: 'INCLUDE', reason: '课堂波动需观察', guard: { expectedRevision: dbm.getDataRevision(), reason: '纳入' } });
    const active = getAttentionList(ctx, { scope, page: 1, pageSize: 50 });
    const s2Sig = active.items.find((s) => s.studentId === 's2')!;
    expect(s2Sig).toBeTruthy();
    expect(s2Sig.overrideMode).toBe('INCLUDE');
    expect(s2Sig.explanation).toContain('课堂波动需观察');

    // RESET removes overrides cleanly so s1 auto returns and s2 manual disappears.
    setAttentionOverride(ctx, { studentId: 's1', ruleId: 'math-rate-drop', mode: 'RESET', reason: '复核完毕恢复自动', guard: { expectedRevision: dbm.getDataRevision(), reason: '恢复1' } });
    setAttentionOverride(ctx, { studentId: 's2', ruleId: 'math-rate-drop', mode: 'RESET', reason: '复核完毕恢复自动', guard: { expectedRevision: dbm.getDataRevision(), reason: '恢复2' } });
    const restored = getAttentionList(ctx, { scope, page: 1, pageSize: 50 });
    expect(restored.items.map((s) => s.studentId).sort()).toEqual(['s1', 's3']);
    expect(restored.excludedTotal).toBe(0);

    const sumAfter = (dbm.db.prepare('SELECT COALESCE(SUM(points_u),0) s FROM score_fact').get() as { s: number }).s;
    const fuAfter = (dbm.db.prepare('SELECT COUNT(*) n FROM followup').get() as { n: number }).n;
    expect(sumAfter).toBe(sumBefore);
    expect(fuAfter).toBe(fuBefore);
    const audits = dbm.db.prepare("SELECT COUNT(*) n FROM change_item WHERE entity_type='app_setting' AND entity_id='attention.overrides'").get() as { n: number };
    expect(Number(audits.n)).toBe(4);
  });

  it('T05-07: COMPARE preview/export honors directionFilter, metricKeys, sort across >200 pagination and keeps missing cells non-zero with pre-rename verification', async () => {
    const { ctx, dbm } = freshCtx();
    const { e1, e2 } = seedScores(ctx, 210);
    const scope = scopeFor(e1, e2);
    const k = 'subject:math:raw:POINTS';

    const decRef = compareExams(ctx, { baselineExamId: e1, currentExamId: e2, scope, metricKeys: [k], directionFilter: 'DECLINE', sort: 'delta_asc', page: 1, pageSize: 200 });
    expect(decRef.total).toBeGreaterThan(0);

    const prev = await previewReport(ctx, {
      reportType: 'COMPARE', scope,
      fieldSelection: { includeName: true, format: 'XLSX' },
      directionFilter: 'DECLINE', metricKeys: [k], sort: 'delta_asc'
    });
    expect(prev.totalRows).toBe(decRef.total);
    expect(prev.filterSummary).toContain('仅退步');
    expect(prev.notes.some((n) => n.includes('仅退步'))).toBe(true);
    expect(prev.columns.some((c) => c.key.startsWith(`${k}__`))).toBe(true);
    expect(prev.columns.filter((c) => c.key.includes('__'))).toHaveLength(4);
    expect(prev.rows.every((r) => r[`${k}__dir`] !== '')).toBe(true);

    const dir = path.dirname(dbm.dbPath);
    const outDecline = path.join(dir, 'decline-export.xlsx');
    const exRes = await exportReport(ctx, { snapshotId: prev.snapshotId, targetPath: outDecline, format: 'XLSX', confirmation: true });
    expect(exRes.saved).toBe(true);
    const wb = XLSX.read(fs.readFileSync(outDecline), { type: 'buffer' });
    const aoa = XLSX.utils.sheet_to_json<unknown[]>(wb.Sheets[wb.SheetNames[0]], { header: 1, raw: true });
    expect(aoa.length - 1).toBe(prev.totalRows);
    expect(wb.SheetNames).toContain('口径与说明');
    // Read back rows match filtered comparison order and metric values (no 0 substituted for missing).
    const dataRows = XLSX.utils.sheet_to_json<Record<string, unknown>>(wb.Sheets[wb.SheetNames[0]], { raw: true });
    expect(dataRows.map((r) => r['姓名'])).toEqual(prev.rows.map((r) => r.student));

    // Pagination > 200 rows with explicit non-default sort must not fall back to default sort on page >= 2.
    const prevAll = await previewReport(ctx, {
      reportType: 'COMPARE', scope,
      fieldSelection: { includeName: true, format: 'XLSX' },
      directionFilter: 'ALL', metricKeys: [k], sort: 'name_asc'
    });
    expect(prevAll.totalRows).toBe(210);
    expect(prevAll.totalRows).toBeGreaterThan(200);
    const cmpP1 = compareExams(ctx, { baselineExamId: e1, currentExamId: e2, scope, metricKeys: [k], directionFilter: 'ALL', sort: 'name_asc', page: 1, pageSize: 200 });
    const cmpP2 = compareExams(ctx, { baselineExamId: e1, currentExamId: e2, scope, metricKeys: [k], directionFilter: 'ALL', sort: 'name_asc', page: 2, pageSize: 200 });
    const expectedNames = [...cmpP1.items, ...cmpP2.items].map((r) => r.studentName);
    expect(prevAll.rows.length).toBe(200); // preview DTO slices to first 200 rows for UI display; snapshot/export holds full 210

    const outAll = path.join(dir, 'all-export.xlsx');
    await exportReport(ctx, { snapshotId: prevAll.snapshotId, targetPath: outAll, format: 'XLSX', confirmation: true });
    const wbAll = XLSX.read(fs.readFileSync(outAll), { type: 'buffer' });
    const allData = XLSX.utils.sheet_to_json<Record<string, unknown>>(wbAll.Sheets[wbAll.SheetNames[0]], { raw: true });
    expect(allData.length).toBe(210);
    expect(allData.map((r) => r['姓名'])).toEqual(expectedNames);
    // Students absent in current exam have '—' in current & delta, never numeric 0 (XLSX headers use column labels).
    const curLabel = prevAll.columns.find((c) => c.key === `${k}__cur`)!.label;
    const deltaLabel = prevAll.columns.find((c) => c.key === `${k}__delta`)!.label;
    const missingRows = allData.filter((r) => r[curLabel] === '—');
    expect(missingRows.length).toBeGreaterThan(0);
    expect(missingRows.every((r) => r[deltaLabel] === '—')).toBe(true);

    // Atomic failure before rename never replaces existing good target file and leaves no temp files.
    const sentinel = path.join(dir, 'sentinel-target.xlsx');
    fs.writeFileSync(sentinel, Buffer.from('SENTINEL_GOOD_BYTES'));
    const sentinelSha = crypto.createHash('sha256').update(fs.readFileSync(sentinel)).digest('hex');
    // Target a directory path -> fails without touching sentinel and cleans tmp; also overwrite sentinel with valid export works atomically.
    await expect(exportReport(ctx, { snapshotId: prevAll.snapshotId, targetPath: path.join(dir, 'objects'), format: 'XLSX', confirmation: true })).rejects.toThrow();
    expect(crypto.createHash('sha256').update(fs.readFileSync(sentinel)).digest('hex')).toBe(sentinelSha);
    expect(fs.readdirSync(dir).filter((f) => f.startsWith('.st-export-'))).toEqual([]);
    await exportReport(ctx, { snapshotId: prevAll.snapshotId, targetPath: sentinel, format: 'XLSX', confirmation: true });
    expect(fs.statSync(sentinel).size).toBeGreaterThan(1000);

    // confirmation false rejected.
    await expect(exportReport(ctx, { snapshotId: prevAll.snapshotId, targetPath: path.join(dir, 'never.xlsx'), format: 'XLSX', confirmation: false })).rejects.toThrow();
    expect(fs.existsSync(path.join(dir, 'never.xlsx'))).toBe(false);
  });

  it('T07-01: system.storageCleanup previews & deletes old terminal jobs in staging/imports and legacy staging while keeping active/recent jobs', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'st-cleanup-int-'));
    for (const d of ['objects/sha256', 'staging/imports', 'logs', 'backups', 'reports']) fs.mkdirSync(path.join(dir, d), { recursive: true });
    const host = new ServiceWorkerHost({ dbPath: path.join(dir, 'academic.sqlite'), workspaceDir: dir, workspaceId: 'ws-clean', onEvent: () => undefined });
    cleanups.push(async () => {
      await host.close().catch(() => undefined);
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
    });
    const mkJob = (rel: string, phase: string, ageHours: number) => {
      const p = path.join(dir, rel);
      fs.mkdirSync(p, { recursive: true });
      fs.writeFileSync(path.join(p, 'job.json'), JSON.stringify({ jobId: path.basename(rel), phase, createdAt: new Date().toISOString() }));
      fs.writeFileSync(path.join(p, 'blob.bin'), Buffer.from('x'.repeat(256)));
      if (ageHours > 0) {
        const t = new Date(Date.now() - ageHours * 3600 * 1000);
        fs.utimesSync(path.join(p, 'job.json'), t, t);
        fs.utimesSync(path.join(p, 'blob.bin'), t, t);
        fs.utimesSync(p, t, t);
      }
      return p;
    };
    const oldCommitted = mkJob('staging/imports/job_old_committed', 'COMMITTED', 72);
    const oldFailedLegacy = mkJob('staging/job_old_failed_legacy', 'FAILED', 72);
    const activeNeeds = mkJob('staging/imports/job_active_needs', 'NEEDS_RESOLUTION', 72);
    const recentCancel = mkJob('staging/imports/job_recent_cancel', 'CANCELLED', 0);

    const req = (op: string, payload?: unknown) => host.handleRequest({ type: 'request', requestId: crypto.randomUUID(), op, payload } as WorkerRequest);
    const prev = await req('system.storageCleanup', { previewOnly: true, olderThanHours: 24, confirm: false });
    expect(prev.ok).toBe(true);
    const pdata = prev.data as { previewOnly: boolean; oldStagingJobCount: number; stagingBytes: number };
    expect(pdata.previewOnly).toBe(true);
    expect(pdata.oldStagingJobCount).toBe(2);
    expect(pdata.stagingBytes).toBeGreaterThan(0);

    const exec = await req('system.storageCleanup', { previewOnly: false, olderThanHours: 24, confirm: true, guard: { expectedRevision: 0, reason: '清理超龄已结束暂存' } });
    expect(exec.ok).toBe(true);
    expect((exec.data as { removedStagingCount: number }).removedStagingCount).toBe(2);
    expect(fs.existsSync(oldCommitted)).toBe(false);
    expect(fs.existsSync(oldFailedLegacy)).toBe(false);
    expect(fs.existsSync(activeNeeds)).toBe(true);
    expect(fs.existsSync(recentCancel)).toBe(true);
  });
});
