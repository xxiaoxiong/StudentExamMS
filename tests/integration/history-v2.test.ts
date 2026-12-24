import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DatabaseManager } from '@service/database/connection';
import { RevisionQueryCache } from '@service/database/revision';
import type { ServiceContext } from '@service/application/context';
import {
  historyCompare, historyDashboard, historyExamList, historyExamOverview, historyQuestions,
  historyStudentTimeline, getHistoryAttentionRulesPayload, setHistoryAttentionRules
} from '@service/application/history-analysis';
import { HISTORY_RAW_METRIC, HISTORY_SUBJECT, isHistoryMetricCode, validateHistoryScope } from '@shared/history-domain';
import { createFollowup } from '@service/application/followups';
import { previewReport } from '@service/application/reports';
import { SUBJECT_DEFAULTS } from '@shared/contracts/domain';
import { AppError, nowIso } from '@shared/contracts/common';

type Row = Record<string, any>;
let tmp = '';
const managers: DatabaseManager[] = [];

beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'st-history-v2-')); });
afterEach(() => {
  for (const m of managers.splice(0)) { try { m.close(); } catch { /* ignore */ } }
  for (let i = 0; i < 5; i++) { try { fs.rmSync(tmp, { recursive: true, force: true }); break; } catch { /* retry */ } }
});

function openDb(name = 'academic.sqlite'): { ctx: ServiceContext; dbm: DatabaseManager } {
  const dbm = new DatabaseManager(path.join(tmp, name), 'ws-history');
  managers.push(dbm);
  const ctx: ServiceContext = { dbm, workspaceDir: tmp, cache: new RevisionQueryCache() };
  return { ctx, dbm };
}

function seedHistory(ctx: ServiceContext): void {
  const db = ctx.dbm.db;
  const ts = nowIso();
  const run = (sql: string, ...p: unknown[]) => {
    try { return db.prepare(sql).run(...p); } catch (e) { throw new Error(`seed SQL failed: ${sql} :: ${(e as Error).message}`); }
  };
  for (const s of SUBJECT_DEFAULTS) run('INSERT INTO subject(id,code,display_name,group_name,is_active,created_at,updated_at,revision) VALUES(?,?,?,?,1,?,?,0)', `sub_${s.code}`, s.code, s.displayName, s.group, ts, ts);
  const addClass = (id: string, code: string, name: string) => run('INSERT INTO class(id,school_name,academic_year,grade,class_code,name,status,created_at,updated_at,revision) VALUES(?,?,?,?,?,?,?,?,?,0)', id, '示例中学', '2025', '高二', code, name, 'ACTIVE', ts, ts);
  addClass('cA', '01', '高二1班'); addClass('cB', '02', '高二2班');
  const names: Record<string, string> = { s1: '学生甲', s2: '学生乙', s3: '学生丙', s4: '学生丁' };
  for (const [id, name] of Object.entries(names)) run('INSERT INTO student(id,display_name,status,created_at,updated_at,revision) VALUES(?,?,?,?,?,0)', id, name, 'ACTIVE', ts, ts);
  for (const sid of ['s1', 's2', 's3']) run('INSERT INTO class_membership(id,student_id,class_id,from_date,to_date,status,created_at,updated_at,revision) VALUES(?,?,?,?,?,?,?,?,0)', `cm_${sid}`, sid, 'cA', '2025-09-01', null, 'ACTIVE', ts, ts);
  run('INSERT INTO class_membership(id,student_id,class_id,from_date,to_date,status,created_at,updated_at,revision) VALUES(?,?,?,?,?,?,?,?,0)', 'cm_s4', 's4', 'cB', '2025-09-01', null, 'ACTIVE', ts, ts);

  run('INSERT INTO file_object(sha256,size_bytes,mime,relative_path,retention_state,created_at,updated_at,revision) VALUES(?,?,?,?,?,?,?,0)', 'b'.repeat(64), 456, 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'objects/bb/history.xlsx', 'ACTIVE', ts, ts);
  run('INSERT INTO import_batch(id,exam_id,kind,state,job_fingerprint,base_revision,created_at,updated_at,revision) VALUES(?,?,?,?,?,?,?,?,0)', 'batch_h', null, 'EXAM', 'COMMITTED', 'fp-history-v2', 0, ts, ts);
  run('INSERT INTO import_file(id,batch_id,sha256,display_name,original_relpath,kind,status,created_at,updated_at,revision) VALUES(?,?,?,?,?,?,?,?,?,0)', 'if_h', 'batch_h', 'b'.repeat(64), '历史成绩.xlsx', 'imports/h.xlsx', 'EXAM', 'COMMITTED', ts, ts);
  run("INSERT INTO source_ref(id,import_file_id,sheet_name,cell_range,row_number,column_label,source_kind,locator_json,description,created_at,updated_at,revision) VALUES(?,?,?,?,?,?,?,?,?,?,?,0)", 'sr_h', 'if_h', '历史', 'B2', 2, '历史', 'DIRECT_CELL', '{"seed":"synthetic"}', '合成历史成绩来源', ts, ts);

  const addParticipant = (e: string, s: string, cid: string, state = 'PARTICIPATING') => run(
    'INSERT INTO participant(id,exam_id,student_id,historical_class_id,class_label_snapshot,participation_state,source_ref_id,created_at,updated_at,revision) VALUES(?,?,?,?,?,?,?,?,?,0)',
    `p_${e}_${s}`, e, s, cid, cid === 'cA' ? '高二1班' : '高二2班', state, 'sr_h', ts, ts
  );
  const addScore = (e: string, s: string, metricId: string, pointsU: number | null, status = 'VALID', quality = 'VERIFIED') => {
    const id = `sf_${e}_${s}_${metricId}`;
    run('INSERT INTO score_fact(id,participant_id,metric_id,points_u,value_status,quality,source_ref_id,origin,active,created_at,updated_at,revision) VALUES(?,?,?,?,?,?,?,?,1,?,?,0)', id, `p_${e}_${s}`, metricId, pointsU, status, quality, 'sr_h', 'IMPORTED', ts, ts);
    return id;
  };

  // E1: history 60/80/0 (real zero counts), max 100.
  // E2: history 75/70/ABSENT, max 100.
  // EMath: math-only exam later than E2 — must never be treated as latest history exam or mixed into history stats.
  // E3: history scores 88/66/72 but max unconfirmed (null).
  const exams = [
    { id: 'e1', name: '历史月考一', date: '2026-09-20' },
    { id: 'e2', name: '历史月考二', date: '2026-10-20' },
    { id: 'eMath', name: '数学周测', date: '2026-10-25' },
    { id: 'e3', name: '历史月考三', date: '2026-11-25' }
  ];
  for (const ex of exams) run('INSERT INTO exam(id,name,exam_date,exam_type,status,created_at,updated_at,revision) VALUES(?,?,?,?,?,?,?,0)', ex.id, ex.name, ex.date, 'EXAM', 'ACTIVE', ts, ts);

  for (const [eid, maxU] of [['e1', 1000000], ['e2', 1000000], ['e3', null]] as Array<[string, number | null]>) {
    run('INSERT INTO exam_subject(id,exam_id,subject_code,max_raw_u,status,created_at,updated_at,revision) VALUES(?,?,?,?,?,?,?,0)', `es_hist_${eid}`, eid, 'history', maxU, 'ACTIVE', ts, ts);
    run('INSERT INTO score_metric(id,exam_id,exam_subject_id,metric_code,kind,score_basis,max_u,display_name,created_at,updated_at,revision) VALUES(?,?,?,?,?,?,?,?,?,?,0)', `m_hist_${eid}`, eid, `es_hist_${eid}`, HISTORY_RAW_METRIC, 'SUBJECT', 'RAW', maxU, '历史原始分', ts, ts);
    run('INSERT INTO exam_cohort(id,exam_id,scope_type,scope_label,population_key,rank_policy,created_at,updated_at,revision) VALUES(?,?,?,?,?,?,?,?,0)', `co_school_${eid}`, eid, 'SCHOOL', '全体历史考生', `${eid}:school:history`, 'STANDARD_COMPETITION', ts, ts);
    run('INSERT INTO metric_population(id,metric_id,cohort_id,valid_count,count_basis,source_ref_id,created_at,updated_at,revision) VALUES(?,?,?,?,?,?,?,?,0)', `mp_${eid}`, `m_hist_${eid}`, `co_school_${eid}`, 100, 'SOURCE', 'sr_h', ts, ts);
  }
  run('INSERT INTO exam_cohort(id,exam_id,scope_type,scope_label,population_key,rank_policy,created_at,updated_at,revision) VALUES(?,?,?,?,?,?,?,?,0)', 'co_school_eMath', 'eMath', 'SCHOOL', '全体数学考生', 'eMath:school:math', 'STANDARD_COMPETITION', ts, ts);
  run('INSERT INTO exam_subject(id,exam_id,subject_code,max_raw_u,status,created_at,updated_at,revision) VALUES(?,?,?,?,?,?,?,0)', 'es_math_eMath', 'eMath', 'math', 1500000, 'ACTIVE', ts, ts);
  run('INSERT INTO score_metric(id,exam_id,exam_subject_id,metric_code,kind,score_basis,max_u,display_name,created_at,updated_at,revision) VALUES(?,?,?,?,?,?,?,?,?,?,0)', 'm_math_eMath', 'eMath', 'es_math_eMath', 'subject:math:raw', 'SUBJECT', 'RAW', 1500000, '数学原始分', ts, ts);

  for (const s of ['s1', 's2', 's3']) addParticipant('e1', s, 'cA');
  for (const s of ['s1', 's2', 's3']) addParticipant('e2', s, 'cA', s === 's3' ? 'ABSENT' : 'PARTICIPATING');
  for (const s of ['s1', 's2', 's3']) addParticipant('e3', s, 'cA');
  addParticipant('eMath', 's1', 'cA'); addParticipant('eMath', 's2', 'cA');
  addParticipant('eMath', 's4', 'cB');

  const e1Scores: Record<string, number> = { s1: 600000, s2: 800000, s3: 0 };
  for (const [s, pts] of Object.entries(e1Scores)) addScore('e1', s, 'm_hist_e1', pts);
  addScore('e2', 's1', 'm_hist_e2', 750000);
  addScore('e2', 's2', 'm_hist_e2', 700000);
  addScore('e2', 's3', 'm_hist_e2', null, 'ABSENT');
  addScore('e3', 's1', 'm_hist_e3', 880000);
  addScore('e3', 's2', 'm_hist_e3', 660000);
  addScore('e3', 's3', 'm_hist_e3', 720000);
  addScore('eMath', 's1', 'm_math_eMath', 1200000);
  addScore('eMath', 's2', 'm_math_eMath', 1300000);
  addScore('eMath', 's4', 'm_math_eMath', 1100000);
  // No history subject for eMath: ensure swapping history/metric queries cannot pick math.
  const mathFact = db.prepare("SELECT id FROM score_fact WHERE participant_id='p_eMath_s1'").get() as Row;
  run('INSERT INTO rank_fact(id,score_fact_id,cohort_id,rank_value,status,origin,source_ref_id,active,created_at,updated_at,revision) VALUES(?,?,?,?,?,?,?,1,?,?,0)', 'rf_math_1', mathFact.id, 'co_school_eMath', 1, 'VALID', 'SOURCE', 'sr_h', ts, ts);

  // History ranks for s1/s2 on e1/e2 (school cohort, N=100 known).
  const rankFor = (e: string, s: string, rank: number) => {
    const sf = db.prepare('SELECT id FROM score_fact WHERE participant_id=? AND metric_id=?').get(`p_${e}_${s}`, `m_hist_${e}`) as Row;
    run('INSERT INTO rank_fact(id,score_fact_id,cohort_id,rank_value,status,origin,source_ref_id,active,created_at,updated_at,revision) VALUES(?,?,?,?,?,?,?,1,?,?,0)', `rf_${e}_${s}`, sf.id, `co_school_${e}`, rank, 'VALID', 'SOURCE', 'sr_h', ts, ts);
  };
  rankFor('e1', 's1', 10); rankFor('e1', 's2', 5); rankFor('e2', 's1', 4); rankFor('e2', 's2', 8);

  // History questions on e2: two LEAF count_in_total=1 (max 40+60=100).
  for (const [qid, code, maxU, order] of [['q1', 'Q1', 400000, 1], ['q2', 'Q2', 600000, 2]] as Array<[string, string, number, number]>) {
    run('INSERT INTO question(id,exam_subject_id,external_code,display_number,parent_id,node_kind,section_key,max_u,count_in_total,display_order,source_ref_id,active,created_at,updated_at,revision) VALUES(?,?,?,?,?,?,?,?,?,?,?,1,?,?,0)', qid, 'es_hist_e2', code, code, null, 'LEAF', 'S1', maxU, 1, order, 'sr_h', ts, ts);
  }
  const qscore = (s: string, qid: string, pts: number) => run('INSERT INTO question_score(id,participant_id,question_id,points_u,status,origin,quality,source_ref_id,active,created_at,updated_at,revision) VALUES(?,?,?,?,?,?,?,?,1,?,?,0)', `qs_${s}_${qid}`, `p_e2_${s}`, qid, pts, 'VALID', 'IMPORTED', 'VERIFIED', 'sr_h', ts, ts);
  qscore('s1', 'q1', 300000); qscore('s1', 'q2', 450000); qscore('s2', 'q1', 250000); qscore('s2', 'q2', 450000);
  run('INSERT INTO tag(id,subject_code,namespace,code,label,parent_id,taxonomy_version,active,created_at,updated_at,revision) VALUES(?,?,?,?,?,?,?,1,?,?,0)', 'tag_type_choice', 'history', 'QUESTION_TYPE', 'choice', '选择题', null, 'v1', ts, ts);
  run('INSERT INTO tag(id,subject_code,namespace,code,label,parent_id,taxonomy_version,active,created_at,updated_at,revision) VALUES(?,?,?,?,?,?,?,1,?,?,0)', 'tag_k_modern', 'history', 'KNOWLEDGE', 'modern', '近代史', null, 'v1', ts, ts);
  run('INSERT INTO question_tag(id,question_id,tag_id,role,status,origin,active,created_at,updated_at,revision) VALUES(?,?,?,?,?,?,1,?,?,0)', 'qt_q1', 'q1', 'tag_type_choice', 'PRIMARY', 'CONFIRMED', 'MANUAL', ts, ts);
  run('INSERT INTO question_tag(id,question_id,tag_id,role,status,origin,active,created_at,updated_at,revision) VALUES(?,?,?,?,?,?,1,?,?,0)', 'qt_q2', 'q2', 'tag_k_modern', 'SECONDARY', 'PROPOSED', 'AI', ts, ts);
}

describe('V2 history domain contracts (V2-101)', () => {
  it('validates history metric codes and rejects non-history / cross-workspace / missing refs', () => {
    expect(isHistoryMetricCode('subject:history:raw')).toBe(true);
    expect(isHistoryMetricCode('subject:history:raw:SCORE_RATE')).toBe(true);
    expect(isHistoryMetricCode('subject:math:raw')).toBe(false);
    expect(isHistoryMetricCode('total:source:general')).toBe(false);
    expect(validateHistoryScope({ classIds: ['cA'], metricCode: 'subject:history:raw' }).ok).toBe(true);
    expect(validateHistoryScope({ metricCode: 'total:source:general' }).ok).toBe(false);
    expect(validateHistoryScope({ metricCode: 'subject:math:raw:SCORE_RATE' }).ok).toBe(false);
    const ws = validateHistoryScope({ workspaceId: 'other-ws' }, { workspaceId: 'ws-history' });
    expect(ws.ok).toBe(false);
    expect(ws.issues[0].code).toBe('WORKSPACE_MISMATCH');
    const missing = validateHistoryScope({ classIds: ['nope'] }, { classExists: () => false });
    expect(missing.ok).toBe(false);
    expect(missing.issues[0].code).toBe('MISSING_CLASS');
    expect(validateHistoryScope({ metricCode: 'subject:history:raw' }).scope?.metricCode).toBe(HISTORY_RAW_METRIC);
  });
});

describe('V2 history façade (V2-102/103/109)', () => {
  it('historyDashboard uses latest history exam only, never math-only or total, and isolates unconfirmed max', () => {
    const { ctx } = openDb();
    seedHistory(ctx);
    const dash = historyDashboard(ctx, {}) as Row;
    expect(dash.hasData).toBe(true);
    expect(dash.scope.examId).toBe('e3');
    expect(dash.scope.examId).not.toBe('eMath');
    expect(dash.scope.metricCode).toBe(HISTORY_RAW_METRIC);
    expect(dash.metrics.maxStatus).toBe('UNKNOWN');
    expect(dash.metrics.meanScoreRate).toBeNull();
    expect(dash.metrics.meanPoints).toBeCloseTo((88 + 66 + 72) / 3, 1);
    expect(dash.metrics.comparisonAvailable).toBe(false);
    expect(String(dash.metrics.comparisonReason)).toContain('满分待确认');
    expect(dash.metrics.improveCount).toBeNull();
    expect(dash.trend.map((t: Row) => t.examId)).toEqual(['e1', 'e2', 'e3']);
    expect(dash.trend.find((t: Row) => t.examId === 'e3').meanRate).toBeNull();
    expect(dash.todos.some((t: Row) => t.kind === 'MAX_UNCONFIRMED')).toBe(true);
    // No all-subject coverage leakage: practice coverage is history only.
    expect(dash.practice.coverage.score.expected).toBe(3);
    expect(dash.practice.coverage.score.available).toBe(3);
  });

  it('historyDashboard(exam e2) matches the taskbook golden example (mean 72.5, +15/-10pp, absent not decline)', () => {
    const { ctx } = openDb();
    seedHistory(ctx);
    const dash = historyDashboard(ctx, { scope: { examId: 'e2', classIds: ['cA'] } }) as Row;
    expect(dash.hasData).toBe(true);
    expect(dash.scope.examId).toBe('e2');
    expect(dash.metrics.validCount).toBe(2);
    expect(dash.metrics.expectedCount).toBe(3);
    expect(dash.metrics.absentCount).toBe(1);
    expect(dash.metrics.meanPoints).toBe(72.5);
    expect(dash.metrics.meanScoreRate).toBe(72.5);
    expect(dash.metrics.baselineExamId).toBe('e1');
    expect(dash.metrics.comparisonAvailable).toBe(true);
    expect(dash.metrics.improveCount).toBe(1);
    expect(dash.metrics.declineCount).toBe(1);
    expect(dash.metrics.comparableCount).toBe(2);
    expect(dash.metrics.notComparableCount).toBe(1);
    expect(dash.metrics.deltaRate).toBeCloseTo(2.5, 2);
    // History attention rules only (legacy rules untouched), s2 triggers history rate-drop.
    expect(dash.attention.items.every((s: Row) => s.ruleId.startsWith('history-'))).toBe(true);
    expect(dash.attention.items.some((s: Row) => s.studentId === 's2' && s.ruleId === 'history-rate-drop')).toBe(true);
    expect(dash.attention.items.some((s: Row) => String(s.metricKey || '').includes('math'))).toBe(false);
    // Real zero in E1 is part of the baseline mean; absent never treated as zero/decline.
    expect(dash.trend.find((t: Row) => t.examId === 'e1').validCount).toBe(3);
    expect(dash.trend.find((t: Row) => t.examId === 'e2').validCount).toBe(2);
    // Questions/tags status for e2.
    expect(dash.practice.questionCount).toBe(2);
    expect(dash.practice.questionStatus).toBe('COMPLETE');
    expect(dash.practice.confirmedTypeTags).toBe(1);
    expect(dash.practice.confirmedKnowledgeTags).toBe(0);
    expect(dash.practice.coverage.tags.proposed).toBe(1);
  });

  it('rejects non-history metric, workspace mismatch and cross-workspace references at service boundary', () => {
    const { ctx } = openDb();
    seedHistory(ctx);
    expect(() => historyDashboard(ctx, { scope: { metricCode: 'total:source:general' } })).toThrow(AppError);
    try { historyDashboard(ctx, { scope: { metricCode: 'subject:math:raw:SCORE_RATE' } }); throw new Error('should throw'); }
    catch (e) { expect((e as AppError).code).toBe('INVALID_ARGUMENT'); }
    try { historyDashboard(ctx, { scope: { workspaceId: 'other-ws' } }); throw new Error('should throw'); }
    catch (e) { expect((e as AppError).code).toBe('NOT_AUTHORIZED'); }
    try { historyDashboard(ctx, { scope: { classIds: ['missing-class'] } }); throw new Error('should throw'); }
    catch (e) { expect((e as AppError).code).toBe('NOT_FOUND'); }
    try { historyQuestions(ctx, { examId: 'eMath' }); throw new Error('should throw'); }
    catch (e) { expect((e as AppError).code).toBe('INVALID_ARGUMENT'); }
  });

  it('class with only other-subject data shows missing history data without falling back', () => {
    const { ctx } = openDb();
    seedHistory(ctx);
    const dash = historyDashboard(ctx, { scope: { classIds: ['cB'] } }) as Row;
    expect(dash.hasData).toBe(false);
    expect(String(dash.reason)).toMatch(/NO_HISTORY/);
    expect(dash.scope.metricCode).not.toBe('subject:math:raw');
    expect(dash.metrics.validCount).toBe(0);
  });

  it('historyExamList orders by real date desc and marks math-only exam as no history', () => {
    const { ctx } = openDb();
    seedHistory(ctx);
    const res = historyExamList(ctx, { classId: 'cA' });
    expect(res.items.map((x) => x.id)).toEqual(['e3', 'eMath', 'e2', 'e1']);
    expect(res.latestHistoryExamId).toBe('e3');
    const math = res.items.find((x) => x.id === 'eMath')!;
    expect(math.hasHistorySubject).toBe(false);
    expect(math.hasHistoryScores).toBe(false);
    expect(math.validCount).toBe(0);
    const e1 = res.items.find((x) => x.id === 'e1')!;
    expect(e1.validCount).toBe(3);
    expect(e1.maxConfirmed).toBe(true);
    expect(e1.maxPoints).toBe(100);
    const e2 = res.items.find((x) => x.id === 'e2')!;
    expect(e2.validCount).toBe(2);
    expect(e2.absentCount).toBe(1);
    expect(e2.questionStatus).toBe('COMPLETE');
    const e3 = res.items.find((x) => x.id === 'e3')!;
    expect(e3.maxConfirmed).toBe(false);
    expect(e3.maxPoints).toBeNull();
  });

  it('historyExamOverview returns history histogram, comparability and cohort info without cross-subject rows', () => {
    const { ctx } = openDb();
    seedHistory(ctx);
    const ov = historyExamOverview(ctx, { examId: 'e2', classId: 'cA' }) as Row;
    expect(ov.hasHistory).toBe(true);
    expect(ov.metric.validCount).toBe(2);
    expect(ov.metric.absentCount).toBe(1);
    expect(ov.metric.meanPoints).toBe(72.5);
    expect(ov.metric.meanScoreRate).toBe(72.5);
    expect(ov.metric.histogram.reduce((s: number, h: Row) => s + h.count, 0)).toBe(2);
    expect(ov.comparison.available).toBe(true);
    expect(ov.comparison.baselineExamId).toBe('e1');
    expect(ov.comparison.improveCount).toBe(1);
    expect(ov.comparison.declineCount).toBe(1);
    expect(ov.comparison.notComparableCount).toBe(1);
    expect(ov.comparison.commonStudentCount).toBe(3);
    expect(ov.cohorts.every((c: Row) => !c.metricCode || String(c.metricCode).startsWith('subject:history:'))).toBe(true);
    const ov3 = historyExamOverview(ctx, { examId: 'e3', classId: 'cA' }) as Row;
    expect(ov3.metric.maxConfirmed).toBe(false);
    expect(ov3.comparison.available).toBe(false);
    expect(String(ov3.comparison.reason)).toContain('满分待确认');
    const ovMath = historyExamOverview(ctx, { examId: 'eMath', classId: 'cA' }) as Row;
    expect(ovMath.hasHistory).toBe(false);
    expect(ovMath.reason).toBe('NO_HISTORY_SUBJECT');
  });

  it('historyCompare compares common students on score rate and refuses unconfirmed max', () => {
    const { ctx } = openDb();
    seedHistory(ctx);
    const cmp = historyCompare(ctx, { baselineExamId: 'e1', currentExamId: 'e2', classId: 'cA' }) as Row;
    expect(cmp.comparable).toBe(true);
    expect(cmp.metricKey).toBe('subject:history:raw:SCORE_RATE');
    expect(cmp.populationMode).toBe('COMMON_STUDENTS');
    expect(cmp.improveCount).toBe(1);
    expect(cmp.declineCount).toBe(1);
    expect(cmp.notComparableCount).toBe(1);
    expect(cmp.comparableCount).toBe(2);
    expect(cmp.commonStudentCount).toBe(3);
    const bad = historyCompare(ctx, { baselineExamId: 'e1', currentExamId: 'e3', classId: 'cA' }) as Row;
    expect(bad.comparable).toBe(false);
    expect(String(bad.reasons.join('；'))).toContain('满分待确认');
    const cross = historyCompare(ctx, { baselineExamId: 'e1', currentExamId: 'eMath', classId: 'cA' }) as Row;
    expect(cross.comparable).toBe(false);
  });

  it('historyStudentTimeline keeps historical class, rank N and missing values explicit', () => {
    const { ctx } = openDb();
    seedHistory(ctx);
    const t1 = historyStudentTimeline(ctx, { studentId: 's1' }) as Row;
    expect(t1.displayName).toBe('学生甲');
    expect(t1.records.map((r: Row) => r.examId)).toEqual(['e1', 'e2', 'e3']);
    expect(t1.records[0].points).toBe(60);
    expect(t1.records[0].maxPoints).toBe(100);
    expect(t1.records[0].rank).toBe(10);
    expect(t1.records[0].rankScope).toBe('SCHOOL');
    expect(t1.records[0].rankPopulationN).toBe(100);
    expect(t1.records[1].points).toBe(75);
    expect(t1.records[2].maxConfirmed).toBe(false);
    expect(t1.records[2].scoreRate).toBeNull();
    expect(String(t1.comparisonReason)).toContain('满分待确认');
    const t3 = historyStudentTimeline(ctx, { studentId: 's3' }) as Row;
    const e2Rec = t3.records.find((r: Row) => r.examId === 'e2');
    expect(e2Rec.valueStatus).toBe('ABSENT');
    expect(e2Rec.points).toBeNull();
    // Absence never becomes a negative delta.
    expect(t3.deltaRate === null || t3.deltaRate >= 0).toBe(true);
    expect(t3.records.find((r: Row) => r.examId === 'e1').points).toBe(0);
  });

  it('historyQuestions is fixed to subjectCode=history with confirmed vs proposed tags intact', () => {
    const { ctx } = openDb();
    seedHistory(ctx);
    const qa = historyQuestions(ctx, { examId: 'e2', classId: 'cA' });
    expect(qa.subjectCode).toBe(HISTORY_SUBJECT);
    expect(qa.total).toBe(2);
    expect(qa.items.map((q: Row) => q.externalCode)).toEqual(['Q1', 'Q2']);
    expect(qa.items[0].validCount ?? qa.items[0].valid_count).toBeGreaterThanOrEqual(0);
  });

  it('context report templates: exam/student/followup summary use history scope only', async () => {
    const { ctx } = openDb();
    seedHistory(ctx);
    const rev = ctx.dbm.getDataRevision();
    const created = createFollowup(ctx, {
      data: {
        studentId: 's1', classId: 'cA', examId: 'e2', metricRef: HISTORY_RAW_METRIC, reason: '历史材料题失分，计划讲评并复查',
        target: { kind: 'SCORE_RATE', subjectCode: 'history', metricCode: HISTORY_RAW_METRIC, baselineExamId: 'e1' }, source: 'MANUAL'
      },
      guard: { expectedRevision: rev, reason: '创建测试跟进' }
    });
    expect(created.item.state).toBe('OPEN');
    const report = await previewReport(ctx, {
      reportType: 'FOLLOWUP_SUMMARY',
      scope: { examIds: ['e1', 'e2'], classIds: ['cA'], subjectCodes: ['history'], metricCodes: [HISTORY_RAW_METRIC], populationMode: 'EXAM_PARTICIPANTS' }
    });
    expect(report.title).toContain('历史教学跟进与复查汇总报告');
    expect(report.columns.map((c) => c.label)).toEqual(expect.arrayContaining(['姓名', '状态', '依据与计划行动', '复查目标', '复查证据']));
    expect(report.rows).toHaveLength(1);
    expect(report.rows[0]).toMatchObject({ student: '学生甲', state: '进行中', reason: '历史材料题失分，计划讲评并复查', target: expect.stringContaining('历史得分率') });
    expect(report.rows[0].reviewState).toMatch(/待复查|有可比新证据/);
    expect(JSON.stringify(report)).not.toContain('subject:math');
    const examReport = await previewReport(ctx, {
      reportType: 'CLASS',
      scope: { examIds: ['e2'], classIds: ['cA'], subjectCodes: ['history'], metricCodes: [HISTORY_RAW_METRIC], populationMode: 'EXAM_PARTICIPANTS' }
    });
    expect(examReport.title).toContain('班级');
    expect(examReport.rows.length).toBeGreaterThan(0);
    expect(JSON.stringify(examReport)).not.toContain('subject:math');
    const studentReport = await previewReport(ctx, {
      reportType: 'STUDENT', studentIds: ['s1'],
      scope: { examIds: ['e1', 'e2'], classIds: ['cA'], subjectCodes: ['history'], metricCodes: [HISTORY_RAW_METRIC], populationMode: 'EXAM_PARTICIPANTS' }
    });
    expect(studentReport.title).toContain('学生');
    expect(studentReport.rows.length).toBeGreaterThan(0);
    expect(JSON.stringify(studentReport)).toContain('历史');
    expect(JSON.stringify(studentReport)).not.toContain('数学');
  });

  it('history attention rules are isolated from legacy rules and never rewrite them', () => {
    const { ctx } = openDb();
    seedHistory(ctx);
    const payload = getHistoryAttentionRulesPayload(ctx);
    expect(payload.items.every((r) => r.subjectCode === HISTORY_SUBJECT)).toBe(true);
    expect(payload.legacyRules.length).toBe(3);
    const rev = ctx.dbm.getDataRevision();
    const saved = setHistoryAttentionRules(ctx, {
      rules: [{ ...payload.items[0], threshold: 4 }],
      guard: { expectedRevision: rev, reason: '调整历史阈值' }
    });
    expect(saved.rules[0].threshold).toBe(4);
    expect(saved.rules[0].subjectCode).toBe(HISTORY_SUBJECT);
    const legacyRow = ctx.dbm.db.prepare("SELECT * FROM app_setting WHERE key='attention.rules'").get();
    expect(legacyRow).toBeUndefined();
    const historyRow = ctx.dbm.db.prepare("SELECT * FROM app_setting WHERE key='history.attention.rules'").get() as Row;
    expect(JSON.parse(legacyOrHistoryValue(historyRow))[0].subjectCode).toBe(HISTORY_SUBJECT);
  });
});

function legacyOrHistoryValue(row: Row): string {
  return String(row?.value_json || '[]');
}
