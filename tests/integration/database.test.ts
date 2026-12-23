import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DatabaseManager } from '@service/database/connection';
import { LATEST_SCHEMA_VERSION } from '@service/database/migrations';
import { AppError } from '@shared/contracts/common';

let tmp = '';
const opened: DatabaseManager[] = [];
function track(m: DatabaseManager): DatabaseManager { opened.push(m); return m; }
beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'st-db-test-')); });
afterEach(() => {
  for (const m of opened.splice(0)) { try { m.close(); } catch { /* ignore */ } }
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
});

describe('SQLite persistence, migrations, constraints and revision', () => {
  it('creates all 42 business tables, sets pragmas, persists after restart', () => {
    const dbPath = path.join(tmp, 'academic.sqlite');
    const manager = new DatabaseManager(dbPath, 'ws-1');
    const tables = manager.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all() as Array<{ name: string }>;
    const expectedBusiness = [
      'workspace_meta', 'class', 'student', 'student_identifier', 'class_membership', 'subject', 'student_note',
      'exam', 'exam_subject', 'exam_cohort', 'participant', 'score_metric', 'metric_population', 'exam_attachment',
      'score_fact', 'rank_fact', 'group_metric', 'participant_subject_state',
      'question', 'question_score', 'question_reconcile', 'tag', 'question_tag', 'question_template', 'question_text',
      'file_object', 'import_rule', 'import_batch', 'import_file', 'source_ref', 'source_ref_link', 'change_set', 'change_item', 'import_issue',
      'followup', 'followup_entry', 'app_setting', 'ai_session', 'ai_message', 'ai_evidence', 'ai_draft', 'report_record'
    ];
    expect(expectedBusiness).toHaveLength(42);
    for (const t of expectedBusiness) expect(tables.map((x) => x.name)).toContain(t);
    expect(manager.getSchemaVersion()).toBe(LATEST_SCHEMA_VERSION);
    expect(manager.db.pragma('foreign_keys', { simple: true })).toBe(1);
    expect(String(manager.db.pragma('journal_mode', { simple: true })).toLowerCase()).toBe('wal');
    expect(manager.db.pragma('busy_timeout', { simple: true })).toBe(5000);

    const r1 = manager.transact(0, 'MANUAL', 'seed', (ctx) => {
      ctx.insertRow('subject', { id: 's1', code: 'math', display_name: '数学', group_name: '统考', is_active: 1, created_at: new Date().toISOString(), updated_at: new Date().toISOString(), revision: ctx.nextRevision });
      ctx.record({ entityType: 'subject', entityId: 's1', operation: 'INSERT', before: null, after: { code: 'math' } });
      return 'done';
    });
    expect(r1.dataRevision).toBe(1);
    manager.close();

    const reopened = new DatabaseManager(dbPath, 'ws-1');
    expect(reopened.getDataRevision()).toBe(1);
    expect((reopened.db.prepare("SELECT display_name FROM subject WHERE code='math'").get() as { display_name: string }).display_name).toBe('数学');
    reopened.close();
  });

  it('enforces true zero vs NULL, cross-exam triggers, rollback without revision growth, FK and EXPLAIN index', () => {
    const m = track(new DatabaseManager(path.join(tmp, 'academic.sqlite'), 'ws-2'));
    const db = m.db;
    const ts = new Date().toISOString();
    const seedBase = db.transaction(() => {
      db.prepare("INSERT INTO subject(id,code,display_name,group_name,is_active,created_at,updated_at,revision) VALUES('sub1','math','数学','统考',1,?,?,0)").run(ts, ts);
      db.prepare("INSERT INTO class(id,school_name,academic_year,grade,class_code,name,status,created_at,updated_at,revision) VALUES('c1','示例中学','2026','高一','14','14班','ACTIVE',?,?,0)").run(ts, ts);
      db.prepare("INSERT INTO student(id,display_name,status,created_at,updated_at,revision) VALUES('st1','测试甲','ACTIVE',?,?,0)").run(ts, ts);
      db.prepare("INSERT INTO exam(id,name,exam_date,status,created_at,updated_at,revision) VALUES('e1','同名考试','2026-04-01','ACTIVE',?,?,0),('e2','同名考试','2026-05-01','ACTIVE',?,?,0)").run(ts, ts, ts, ts);
      db.prepare("INSERT INTO exam_subject(id,exam_id,subject_code,max_raw_u,status,created_at,updated_at,revision) VALUES('es1','e1','math',1500000,'ACTIVE',?,?,0)").run(ts, ts);
      db.prepare("INSERT INTO exam_subject(id,exam_id,subject_code,max_raw_u,status,created_at,updated_at,revision) VALUES('es2','e2','math',1500000,'ACTIVE',?,?,0)").run(ts, ts);
      db.prepare("INSERT INTO participant(id,exam_id,student_id,historical_class_id,participation_state,created_at,updated_at,revision) VALUES('p1','e1','st1','c1','PARTICIPATING',?,?,0)").run(ts, ts);
      db.prepare("INSERT INTO participant(id,exam_id,student_id,historical_class_id,participation_state,created_at,updated_at,revision) VALUES('p2','e2','st1','c1','PARTICIPATING',?,?,0)").run(ts, ts);
      db.prepare("INSERT INTO score_metric(id,exam_id,exam_subject_id,metric_code,kind,score_basis,max_u,display_name,created_at,updated_at,revision) VALUES('m1','e1','es1','subject:math:raw','SUBJECT','RAW',1500000,'数学',?,?,0),('m2','e2','es2','subject:math:raw','SUBJECT','RAW',1500000,'数学',?,?,0)").run(ts, ts, ts, ts);
      db.prepare("INSERT INTO file_object(sha256,size_bytes,mime,relative_path,created_at,updated_at,revision) VALUES('abc',10,'application/octet-stream','sha256/ab/abc',?,?,0)").run(ts, ts);
      db.prepare("INSERT INTO source_ref(id,source_kind,locator_json,created_at,updated_at,revision) VALUES('src1','MANUAL','{}',?,?,0)").run(ts, ts);
    });
    seedBase();

    // Cross-exam metric (e2 subject with e1 exam) blocked by composite FK.
    expect(() => db.prepare("INSERT INTO score_metric(id,exam_id,exam_subject_id,metric_code,kind,score_basis,max_u,display_name,created_at,updated_at,revision) VALUES('bad','e1','es2','x','SUBJECT','RAW',100,'坏',?, ?,0)").run(ts, ts)).toThrow();

    // True zero valid vs ABSENT with NULL.
    db.prepare("INSERT INTO score_fact(id,participant_id,metric_id,points_u,value_status,quality,source_ref_id,origin,active,created_at,updated_at,revision) VALUES('f0','p1','m1',0,'VALID','VERIFIED','src1','IMPORTED',1,?,?,0)").run(ts, ts);
    expect((db.prepare("SELECT points_u, value_status FROM score_fact WHERE id='f0'").get() as { points_u: number }).points_u).toBe(0);
    expect(() => db.prepare("INSERT INTO score_fact(id,participant_id,metric_id,points_u,value_status,quality,source_ref_id,origin,active,created_at,updated_at,revision) VALUES('fa','p2','m2',50,'ABSENT','VERIFIED','src1','IMPORTED',1,?,?,0)").run(ts, ts)).toThrow();
    db.prepare("INSERT INTO score_fact(id,participant_id,metric_id,points_u,value_status,quality,source_ref_id,origin,active,created_at,updated_at,revision) VALUES('fa','p2','m2',NULL,'ABSENT','VERIFIED','src1','IMPORTED',1,?,?,0)").run(ts, ts);

    // Score fact participant from e2 with metric from e1 blocked by trigger.
    expect(() => db.prepare("INSERT INTO score_fact(id,participant_id,metric_id,points_u,value_status,quality,source_ref_id,origin,active,created_at,updated_at,revision) VALUES('fx','p2','m1',50,'VALID','VERIFIED','src1','IMPORTED',1,?,?,0)").run(ts, ts)).toThrow(/cross_exam_score_fact/);
    // Over-max score blocked.
    expect(() => db.prepare("INSERT INTO score_fact(id,participant_id,metric_id,points_u,value_status,quality,source_ref_id,origin,active,created_at,updated_at,revision) VALUES('fover','p2','m2',2000000,'VALID','VERIFIED','src1','IMPORTED',1,?,?,0)").run(ts, ts)).toThrow(/score_exceeds_max/);

    const revBefore = m.getDataRevision();
    expect(() => m.transact(revBefore, 'MANUAL', 'fail', (ctx) => {
      ctx.insertRow('student_note', { id: 'note-x', student_id: 'st1', kind: 'GOAL', text: '不应存在', author_label: '教师', created_at: ts, updated_at: ts, revision: ctx.nextRevision });
      ctx.record({ entityType: 'student_note', entityId: 'note-x', operation: 'INSERT', before: null, after: { text: '不应存在' } });
      throw new AppError('INVALID_ARGUMENT', '模拟事务中途失败');
    })).toThrow('模拟事务中途失败');
    expect(m.getDataRevision()).toBe(revBefore);
    expect(db.prepare("SELECT 1 FROM student_note WHERE id='note-x'").get()).toBeUndefined();
    expect(db.pragma('foreign_key_check')).toEqual([]);
    expect(db.prepare("SELECT 1 FROM change_set WHERE reason='fail'").get()).toBeUndefined();

    // Idempotent no-change transaction does not bump revision.
    const same = m.transact(revBefore, 'MANUAL', 'noop', () => 'noop');
    expect(same.changed).toBe(false);
    expect(same.dataRevision).toBe(revBefore);

    // Stale revision rejected.
    expect(() => m.transact(revBefore - 1, 'MANUAL', 'stale', () => 1)).toThrow();

    const plan = db.prepare('EXPLAIN QUERY PLAN SELECT * FROM score_fact WHERE metric_id=? AND active=1 AND value_status=?').all('m1', 'VALID') as Array<{ detail: string }>;
    expect(plan.map((p) => p.detail).join(' ')).toMatch(/idx_score_metric_status|idx_score_fact/);
    m.close();
  });

  it('rejects migration checksum tampering in maintenance mode', () => {
    const dbPath = path.join(tmp, 'mig.sqlite');
    const m1 = new DatabaseManager(dbPath, 'ws-3');
    m1.db.prepare("UPDATE schema_migration SET checksum='tampered' WHERE version=1").run();
    m1.close();
    expect(() => new DatabaseManager(dbPath, 'ws-3')).toThrow();
    // File still readable by admin recovery with skipMigrations flag, marked maintenance mode.
    const rec = new DatabaseManager(dbPath, 'ws-3', { skipMigrations: true });
    rec.close();
  });
});
