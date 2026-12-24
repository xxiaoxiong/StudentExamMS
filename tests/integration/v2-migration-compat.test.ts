import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { DatabaseManager } from '@service/database/connection';
import { RevisionQueryCache } from '@service/database/revision';
import type { ServiceContext } from '@service/application/context';
import { getDashboard } from '@service/application/analysis';
import { historyDashboard, historyExamList } from '@service/application/history-analysis';
import { HISTORY_RAW_METRIC } from '@shared/history-domain';
import { SUBJECT_DEFAULTS } from '@shared/contracts/domain';
import { nowIso } from '@shared/contracts/common';

const dirs: string[] = [];
const dbs: DatabaseManager[] = [];
afterEach(() => {
  for (const d of dbs.splice(0)) { try { d.close(); } catch { /* ignore */ } }
  for (const d of dirs.splice(0)) { for (let i = 0; i < 5; i++) { try { fs.rmSync(d, { recursive: true, force: true }); break; } catch { /* retry */ } } }
});

function open(dbPath: string, ws = 'ws-v1'): { dbm: DatabaseManager; ctx: ServiceContext } {
  const dbm = new DatabaseManager(dbPath, ws);
  dbs.push(dbm);
  return { dbm, ctx: { dbm, workspaceDir: path.dirname(dbPath), cache: new RevisionQueryCache() } };
}

function seedV1Style(ctx: ServiceContext): void {
  const db = ctx.dbm.db; const ts = nowIso();
  const run = (sql: string, ...p: unknown[]) => db.prepare(sql).run(...p);
  for (const s of SUBJECT_DEFAULTS) run('INSERT INTO subject(id,code,display_name,group_name,is_active,created_at,updated_at,revision) VALUES(?,?,?,?,1,?,?,0)', `sub_${s.code}`, s.code, s.displayName, s.group, ts, ts);
  run('INSERT INTO class(id,school_name,academic_year,grade,class_code,name,status,created_at,updated_at,revision) VALUES(?,?,?,?,?,?,?,?,?,0)', 'c1', '示例中学', '2025-2026', '高二', '01', '高二1班', 'ACTIVE', ts, ts);
  for (const [id, name] of [['s1', '旧数据甲'], ['s2', '旧数据乙']]) {
    run('INSERT INTO student(id,display_name,status,created_at,updated_at,revision) VALUES(?,?,?,?,?,0)', id, name, 'ACTIVE', ts, ts);
    run('INSERT INTO class_membership(id,student_id,class_id,from_date,to_date,status,created_at,updated_at,revision) VALUES(?,?,?,?,?,?,?,?,0)', `cm_${id}`, id, 'c1', '2025-09-01', null, 'ACTIVE', ts, ts);
  }
  run('INSERT INTO file_object(sha256,size_bytes,mime,relative_path,retention_state,created_at,updated_at,revision) VALUES(?,?,?,?,?,?,?,0)', 'd'.repeat(64), 100, 'application/octet-stream', 'objects/dd/v1.xlsx', 'ACTIVE', ts, ts);
  run('INSERT INTO import_batch(id,exam_id,kind,state,job_fingerprint,base_revision,created_at,updated_at,revision) VALUES(?,?,?,?,?,?,?,?,0)', 'b_v1', null, 'EXAM', 'COMMITTED', 'fp-v1', 0, ts, ts);
  run('INSERT INTO import_file(id,batch_id,sha256,display_name,original_relpath,kind,status,created_at,updated_at,revision) VALUES(?,?,?,?,?,?,?,?,?,0)', 'if_v1', 'b_v1', 'd'.repeat(64), '旧全科成绩.xlsx', 'imports/v1.xlsx', 'EXAM', 'COMMITTED', ts, ts);
  run("INSERT INTO source_ref(id,import_file_id,sheet_name,cell_range,row_number,column_label,source_kind,locator_json,description,created_at,updated_at,revision) VALUES(?,?,?,?,?,?,?,?,?,?,?,0)", 'sr_v1', 'if_v1', '总表', 'A2', 2, '总表', 'DIRECT_CELL', '{"v1":true}', 'V1 旧来源', ts, ts);
  run('INSERT INTO exam(id,name,exam_date,exam_type,status,created_at,updated_at,revision) VALUES(?,?,?,?,?,?,?,0)', 'e_v1', 'V1 全科期末考试', '2025-07-01', 'FINAL', 'ACTIVE', ts, ts);
  // V1 legacy total metric uses a synthetic subject row to satisfy FK; history façade must never read it.
  run('INSERT INTO subject(id,code,display_name,group_name,is_active,created_at,updated_at,revision) VALUES(?,?,?,?,1,?,?,0)', 'sub_total', 'total', '总分', '汇总', ts, ts);
  const metrics: Array<[string, string, string, number]> = [
    ['es_cn', 'chinese', 'subject:chinese:raw', 1500000], ['es_ma', 'math', 'subject:math:raw', 1500000],
    ['es_hi', 'history', 'subject:history:raw', 1000000], ['es_total', 'total', 'total:source:general', 7500000]
  ];
  for (const [esId, subj, code, maxU] of metrics) {
    run('INSERT INTO exam_subject(id,exam_id,subject_code,max_raw_u,status,created_at,updated_at,revision) VALUES(?,?,?,?,?,?,?,0)', `${esId}_es`, 'e_v1', subj, maxU, 'ACTIVE', ts, ts);
    run('INSERT INTO score_metric(id,exam_id,exam_subject_id,metric_code,kind,score_basis,max_u,display_name,created_at,updated_at,revision) VALUES(?,?,?,?,?,?,?,?,?,?,0)', `${esId}_m`, 'e_v1', `${esId}_es`, code, subj === 'total' ? 'TOTAL' : 'SUBJECT', 'RAW', maxU, subj === 'total' ? '来源总分' : `${subj}原始分`, ts, ts);
  }
  const scores: Array<[string, string, number]> = [
    ['s1', 'es_cn', 1200000], ['s1', 'es_ma', 1300000], ['s1', 'es_hi', 800000], ['s1', 'es_total', 4800000],
    ['s2', 'es_cn', 1100000], ['s2', 'es_ma', 1150000], ['s2', 'es_hi', 600000], ['s2', 'es_total', 4200000]
  ];
  for (const [sid] of [['s1'], ['s2']]) {
    run('INSERT INTO participant(id,exam_id,student_id,historical_class_id,class_label_snapshot,participation_state,source_ref_id,created_at,updated_at,revision) VALUES(?,?,?,?,?,?,?,?,?,0)', `p_${sid}`, 'e_v1', sid, 'c1', '高二1班', 'PARTICIPATING', 'sr_v1', ts, ts);
  }
  for (const [sid, metricId, pts] of scores) {
    run('INSERT INTO score_fact(id,participant_id,metric_id,points_u,value_status,quality,source_ref_id,origin,active,created_at,updated_at,revision) VALUES(?,?,?,?,?,?,?,?,1,?,?,0)', `sf_${sid}_${metricId}`, `p_${sid}`, `${metricId}_m`, pts, 'VALID', 'VERIFIED', 'sr_v1', 'IMPORTED', ts, ts);
  }
}

function counts(ctx: ServiceContext): Record<string, number> {
  const out: Record<string, number> = {};
  for (const t of ['exam', 'exam_subject', 'score_metric', 'participant', 'score_fact', 'student', 'class', 'source_ref']) {
    out[t] = Number((ctx.dbm.db.prepare(`SELECT COUNT(*) AS c FROM ${t}`).get() as any).c);
  }
  return out;
}

describe('V2 upgrade compatibility / rollback safety (V2-601)', () => {
  it('keeps V1 all-subject data intact, V1 dashboard still works, and V2 history façade only uses history fields', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'st-v2-migrate-')); dirs.push(dir);
    const dbPath = path.join(dir, 'academic.sqlite');
    const { ctx } = open(dbPath);
    seedV1Style(ctx);
    const before = counts(ctx);

    // V1 dashboard remains functional on old data (no V1 regression).
    const v1 = getDashboard(ctx, { scope: { examIds: [], populationMode: 'EXAM_PARTICIPANTS' } } as any) as any;
    expect(v1.hasData).toBe(true);
    expect(v1.latestExamId || v1.latestExam?.id || v1.examId).toBeTruthy();

    // V2 history dashboard uses only history: mean 70 (not total 450 or math etc), valid 2, max 100.
    const v2 = historyDashboard(ctx, { scope: { classIds: ['c1'], metricCode: HISTORY_RAW_METRIC } }) as any;
    expect(v2.hasData).toBe(true);
    expect(v2.metrics.validCount).toBe(2);
    expect(v2.metrics.meanPoints).toBe(70);
    expect(v2.metrics.meanScoreRate).toBe(70);
    expect(v2.scope.metricCode).toBe(HISTORY_RAW_METRIC);
    expect(JSON.stringify(v2)).not.toContain('total:source:general');
    expect(v2.trend.length).toBe(1);
    expect(v2.metrics.comparisonAvailable).toBe(false);
    expect(v2.todos.some((t: any) => t.kind === 'NO_COMPARISON_BASELINE')).toBe(true);

    const list = historyExamList(ctx, { classId: 'c1' });
    expect(list.items).toHaveLength(1);
    expect(list.items[0]).toMatchObject({ id: 'e_v1', maxPoints: 100, validCount: 2 });

    // Calling V2 services did not alter any V1 records (read-only façade; no destructive migration).
    expect(counts(ctx)).toEqual(before);
  });

  it('reopening the same V1 workspace database (upgrade/rollback cycle) preserves scores, identities, audit rows and history results', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'st-v2-migrate2-')); dirs.push(dir);
    const dbPath = path.join(dir, 'academic.sqlite');
    const first = open(dbPath);
    seedV1Style(first.ctx);
    const beforeCounts = counts(first.ctx);
    const beforeAudit = Number((first.ctx.dbm.db.prepare('SELECT COUNT(*) AS c FROM change_set').get() as any).c);
    const beforeDash = historyDashboard(first.ctx, { scope: { classIds: ['c1'] } }) as any;
    first.dbm.close();
    dbs.pop();
    // Simulate V2 opening existing DB without destructive migration, then V1 rollback reopening same file.
    const second = open(dbPath, 'ws-v1');
    expect(counts(second.ctx)).toEqual(beforeCounts);
    expect(Number((second.ctx.dbm.db.prepare('SELECT COUNT(*) AS c FROM change_set').get() as any).c)).toBe(beforeAudit);
    const afterDash = historyDashboard(second.ctx, { scope: { classIds: ['c1'] } }) as any;
    expect(afterDash.metrics).toEqual(beforeDash.metrics);
    const v1 = getDashboard(second.ctx, { scope: { examIds: [], populationMode: 'EXAM_PARTICIPANTS' } } as any) as any;
    expect(v1.hasData).toBe(true);
  });
});
