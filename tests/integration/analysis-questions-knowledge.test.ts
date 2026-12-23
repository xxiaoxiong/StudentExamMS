import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DatabaseManager } from '@service/database/connection';
import { RevisionQueryCache } from '@service/database/revision';
import type { ServiceContext } from '@service/application/context';
import {
  compareExams, getAttentionList, getAttentionRules, getClassStats, getClassTrend, getCohortComparison,
  getDashboard, getDataQuality, getSourceEvidence, getStudentProfile, getStudentTrend, setAttentionOverride
} from '@service/application/analysis';
import {
  getQuestionAnalysis, getQuestionDetail, getQuestionReconcileList, getTypeTrend, listQuestions,
  refreshQuestionReconcile, setQuestionType
} from '@service/application/questions';
import {
  archiveTag, commitCurriculumImport, confirmQuestionTag, getKnowledgeTrend, getTagCatalog,
  mapQuestionTags, previewCurriculumImport, saveQuestionText, getQuestionText, upsertTag
} from '@service/application/knowledge';
import { AppError, nowIso } from '@shared/contracts/common';
import { SUBJECT_DEFAULTS } from '@shared/contracts/domain';
import { stddevPopulation } from '@shared/metrics/core';

type Row = Record<string, any>;
let tmp = '';
const managers: DatabaseManager[] = [];

beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'st-ana-int-')); });
afterEach(() => {
  for (const m of managers.splice(0)) { try { m.close(); } catch { /* ignore */ } }
  for (let i = 0; i < 5; i++) {
    try { fs.rmSync(tmp, { recursive: true, force: true }); break; } catch { /* retry on Windows */ }
  }
});

function openDb(name = 'academic.sqlite'): { ctx: ServiceContext; dbm: DatabaseManager } {
  const dbm = new DatabaseManager(path.join(tmp, name), 'ws-test');
  managers.push(dbm);
  const ctx: ServiceContext = { dbm, workspaceDir: tmp, cache: new RevisionQueryCache() };
  return { ctx, dbm };
}

function seedCore(ctx: ServiceContext): void {
  const db = ctx.dbm.db;
  const ts = nowIso();
  const run = (sql: string, ...p: unknown[]) => {
    try { return db.prepare(sql).run(...p); } catch (e) { throw new Error(`seed SQL failed: ${sql} :: ${(e as Error).message}`); }
  };

  for (const s of SUBJECT_DEFAULTS) {
    run('INSERT INTO subject(id,code,display_name,group_name,is_active,created_at,updated_at,revision) VALUES(?,?,?,?,1,?,?,0)', `sub_${s.code}`, s.code, s.displayName, s.group, ts, ts);
  }
  const addClass = (id: string, code: string, name: string) => run('INSERT INTO class(id,school_name,academic_year,grade,class_code,name,status,created_at,updated_at,revision) VALUES(?,?,?,?,?,?,?,?,?,0)', id, '示例中学', '2025', '高一', code, name, 'ACTIVE', ts, ts);
  addClass('cA', '01', '1班'); addClass('cB', '02', '2班');

  const names: Record<string, string> = { s1: '学生甲', s2: '学生乙', s3: '学生丙', s4: '学生丁', s5: '学生戊', s6: '学生己', s7: '学生庚' };
  for (const [id, name] of Object.entries(names)) run('INSERT INTO student(id,display_name,status,created_at,updated_at,revision) VALUES(?,?,?,?,?,0)', id, name, 'ACTIVE', ts, ts);
  run('INSERT INTO class_membership(id,student_id,class_id,from_date,to_date,status,created_at,updated_at,revision) VALUES(?,?,?,?,?,?,?,?,0)', 'cm1a', 's1', 'cA', '2025-09-01', '2026-03-31', 'ACTIVE', ts, ts);
  run('INSERT INTO class_membership(id,student_id,class_id,from_date,to_date,status,created_at,updated_at,revision) VALUES(?,?,?,?,?,?,?,?,0)', 'cm1b', 's1', 'cB', '2026-04-01', null, 'ACTIVE', ts, ts);
  for (const sid of ['s2', 's3', 's5', 's6']) run('INSERT INTO class_membership(id,student_id,class_id,from_date,to_date,status,created_at,updated_at,revision) VALUES(?,?,?,?,?,?,?,?,0)', `cm_${sid}`, sid, 'cA', '2025-09-01', null, 'ACTIVE', ts, ts);
  for (const sid of ['s4', 's7']) run('INSERT INTO class_membership(id,student_id,class_id,from_date,to_date,status,created_at,updated_at,revision) VALUES(?,?,?,?,?,?,?,?,0)', `cm_${sid}`, sid, 'cB', '2025-09-01', null, 'ACTIVE', ts, ts);

  // Source file and parent/child source_ref chain.
  run('INSERT INTO file_object(sha256,size_bytes,mime,relative_path,retention_state,created_at,updated_at,revision) VALUES(?,?,?,?,?,?,?,0)', 'a'.repeat(64), 123, 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'objects/aa/file.xlsx', 'ACTIVE', ts, ts);
  run('INSERT INTO import_batch(id,exam_id,kind,state,job_fingerprint,base_revision,created_at,updated_at,revision) VALUES(?,?,?,?,?,?,?,?,0)', 'batch1', null, 'EXAM', 'COMMITTED', 'fp-seed-1', 0, ts, ts);
  run('INSERT INTO import_file(id,batch_id,sha256,display_name,original_relpath,kind,status,created_at,updated_at,revision) VALUES(?,?,?,?,?,?,?,?,?,0)', 'if1', 'batch1', 'a'.repeat(64), '脱敏成绩.xlsx', 'imports/a.xlsx', 'EXAM', 'COMMITTED', ts, ts);
  const addSrc = (id: string, kind: string, cell: string | null, desc: string) => run('INSERT INTO source_ref(id,import_file_id,sheet_name,cell_range,row_number,column_label,source_kind,locator_json,description,created_at,updated_at,revision) VALUES(?,?,?,?,?,?,?,?,?,?,?,0)', id, 'if1', '数学', cell, cell ? 2 : null, '数学', kind, '{"adapter":"seed"}', desc, ts, ts);
  addSrc('srRoot', 'DIRECT_CELL', 'B2', '原始数学成绩单元格');
  addSrc('srRoster', 'DIRECT_CELL', 'A2', '实考名单来源');
  addSrc('srDerived', 'RULE_DERIVED', null, '依据满分与实考集合推断');
  run('INSERT INTO source_ref_link(parent_ref_id,child_ref_id,relation,created_at,revision) VALUES(?,?,?,?,0)', 'srRoot', 'srDerived', 'SCORE_SOURCE', ts);
  run('INSERT INTO source_ref_link(parent_ref_id,child_ref_id,relation,created_at,revision) VALUES(?,?,?,?,0)', 'srRoster', 'srDerived', 'ROSTER_SOURCE', ts);

  const exams = [
    { id: 'e1', name: '三月月考', date: '2026-03-01', maxMath: 1500000 },
    { id: 'e2', name: '四月月考', date: '2026-04-01', maxMath: 1500000 },
    { id: 'e3', name: '五月月考', date: '2026-05-01', maxMath: 1200000 }
  ];
  const six = ['chinese', 'math', 'english', 'physics', 'politics', 'history'];
  const subjectMax: Record<string, number> = { chinese: 1500000, math: 1500000, english: 1500000, physics: 1000000, politics: 1000000, history: 1000000 };
  const addParticipant = (e: string, s: string, cid: string | null, state = 'PARTICIPATING') => {
    run('INSERT INTO participant(id,exam_id,student_id,historical_class_id,class_label_snapshot,participation_state,source_ref_id,created_at,updated_at,revision) VALUES(?,?,?,?,?,?,?,?,?,0)', `p_${e}_${s}`, e, s, cid, cid === 'cA' ? '1班' : cid === 'cB' ? '2班' : null, state, 'srRoot', ts, ts);
  };
  const addScore = (e: string, s: string, mKey: string, pointsU: number | null, status = 'VALID', quality = 'VERIFIED', src = 'srRoot') => {
    const id = `sf_${e}_${s}_${mKey}`;
    run('INSERT INTO score_fact(id,participant_id,metric_id,points_u,value_status,quality,source_ref_id,origin,active,created_at,updated_at,revision) VALUES(?,?,?,?,?,?,?,?,1,?,?,0)', id, `p_${e}_${s}`, `m_${mKey}_${e}`, pointsU, status, quality, src, 'IMPORTED', ts, ts);
    return id;
  };
  const addRank = (e: string, sfId: string, cohort: string, rank: number | null, status = 'VALID') => {
    run('INSERT INTO rank_fact(id,score_fact_id,cohort_id,rank_value,status,origin,source_ref_id,active,created_at,updated_at,revision) VALUES(?,?,?,?,?,?,?,1,?,?,0)', `rf_${e}_${sfId}_${cohort}`, sfId, `co_${cohort}_${e}`, rank, status, 'SOURCE', 'srRoot', ts, ts);
  };

  for (const ex of exams) {
    run('INSERT INTO exam(id,name,exam_date,exam_type,status,created_at,updated_at,revision) VALUES(?,?,?,?,?,?,?,0)', ex.id, ex.name, ex.date, 'EXAM', 'ACTIVE', ts, ts);
    run('INSERT INTO exam_cohort(id,exam_id,scope_type,scope_label,population_key,stream,selection_group,entity_ref,created_at,updated_at,revision) VALUES(?,?,?,?,?,?,?,?,?,?,0)', `co_school_${ex.id}`, ex.id, 'SCHOOL', '全校物理组', `${ex.id}:school:physics`, 'physics', 'physics', null, ts, ts);
    run('INSERT INTO exam_cohort(id,exam_id,scope_type,scope_label,population_key,stream,selection_group,entity_ref,created_at,updated_at,revision) VALUES(?,?,?,?,?,?,?,?,?,?,0)', `co_district_${ex.id}`, ex.id, 'DISTRICT', '全区', `${ex.id}:district`, null, null, null, ts, ts);
    for (const code of six) {
      const esId = `es_${code}_${ex.id}`;
      const maxRaw = code === 'math' ? ex.maxMath : subjectMax[code];
      run('INSERT INTO exam_subject(id,exam_id,subject_code,max_raw_u,status,created_at,updated_at,revision) VALUES(?,?,?,?,?,?,?,0)', esId, ex.id, code, maxRaw, 'ACTIVE', ts, ts);
      run('INSERT INTO score_metric(id,exam_id,exam_subject_id,metric_code,kind,score_basis,max_u,display_name,created_at,updated_at,revision) VALUES(?,?,?,?,?,?,?,?,?,?,0)', `m_${code}_raw_${ex.id}`, ex.id, esId, `subject:${code}:raw`, 'SUBJECT', 'RAW', maxRaw, `${code}原始分`, ts, ts);
      run('INSERT INTO metric_population(id,metric_id,cohort_id,valid_count,count_basis,source_ref_id,created_at,updated_at,revision) VALUES(?,?,?,?,?,?,?,?,0)', `mp_school_${code}_${ex.id}`, `m_${code}_raw_${ex.id}`, `co_school_${ex.id}`, 200, 'SOURCE', 'srRoot', ts, ts);
      run('INSERT INTO metric_population(id,metric_id,cohort_id,valid_count,count_basis,source_ref_id,created_at,updated_at,revision) VALUES(?,?,?,?,?,?,?,?,0)', `mp_district_${code}_${ex.id}`, `m_${code}_raw_${ex.id}`, `co_district_${ex.id}`, code === 'math' ? null : 500, code === 'math' ? 'UNKNOWN' : 'SOURCE', 'srRoot', ts, ts);
    }
    run('INSERT INTO score_metric(id,exam_id,exam_subject_id,metric_code,kind,score_basis,max_u,display_name,created_at,updated_at,revision) VALUES(?,?,?,?,?,?,?,?,?,?,0)', `m_ass_${ex.id}`, ex.id, `es_math_${ex.id}`, 'subject:math:assigned', 'SUBJECT', 'ASSIGNED', 1000000, '数学赋分', ts, ts);
    run('INSERT INTO metric_population(id,metric_id,cohort_id,valid_count,count_basis,source_ref_id,created_at,updated_at,revision) VALUES(?,?,?,?,?,?,?,?,0)', `mp_ass_s_${ex.id}`, `m_ass_${ex.id}`, `co_school_${ex.id}`, 200, 'SOURCE', 'srRoot', ts, ts);
    run('INSERT INTO score_metric(id,exam_id,exam_subject_id,metric_code,kind,score_basis,max_u,display_name,created_at,updated_at,revision) VALUES(?,?,?,?,?,?,?,?,?,?,0)', `m_total_${ex.id}`, ex.id, null, 'total:source:general', 'TOTAL', 'SOURCE_COMPOSITE', 7500000, '总分（来源）', ts, ts);
    run('INSERT INTO metric_population(id,metric_id,cohort_id,valid_count,count_basis,source_ref_id,created_at,updated_at,revision) VALUES(?,?,?,?,?,?,?,?,0)', `mp_total_s_${ex.id}`, `m_total_${ex.id}`, `co_school_${ex.id}`, 200, 'SOURCE', 'srRoot', ts, ts);
  }

  run("UPDATE import_batch SET exam_id='e1' WHERE id='batch1'");

  // Participants by exam with historical class snapshots.
  addParticipant('e1', 's1', 'cA'); addParticipant('e1', 's2', 'cA'); addParticipant('e1', 's3', 'cA', 'ABSENT');
  addParticipant('e1', 's5', 'cA'); addParticipant('e1', 's6', 'cA', 'NOT_SELECTED'); addParticipant('e1', 's7', 'cB');
  addParticipant('e2', 's1', 'cB'); addParticipant('e2', 's2', 'cA'); addParticipant('e2', 's3', 'cA', 'ABSENT');
  addParticipant('e2', 's4', 'cB'); addParticipant('e2', 's6', 'cA', 'NOT_SELECTED'); addParticipant('e2', 's7', 'cB');
  addParticipant('e3', 's1', 'cB'); addParticipant('e3', 's2', 'cA'); addParticipant('e3', 's3', 'cA');
  addParticipant('e3', 's4', 'cB'); addParticipant('e3', 's7', 'cB');

  const mathRaw: Record<string, Record<string, [number | null, string, number | null, number | null]>> = {
    e1: {
      s1: [900000, 'VALID', 80, 60], s2: [0, 'VALID', 150, 120], s3: [null, 'ABSENT', null, null],
      s5: [600000, 'VALID', 110, 100], s6: [null, 'NOT_SELECTED', null, null], s7: [800000, 'VALID', 70, 65]
    },
    e2: {
      s1: [1000000, 'VALID', 50, 40], s2: [500000, 'VALID', 60, 50], s3: [null, 'ABSENT', null, null],
      s4: [800000, 'VALID', 40, 35], s6: [null, 'NOT_SELECTED', null, null], s7: [950000, 'VALID', null, 25]
    },
    e3: {
      s1: [650000, 'VALID', 70, 55], s3: [800000, 'VALID', 20, 15], s4: [500000, 'VALID', 80, 70], s7: [600000, 'VALID', 60, 50]
    }
  };
  for (const [e, byS] of Object.entries(mathRaw)) {
    for (const [s, [pts, status, schoolR, districtR]] of Object.entries(byS)) {
      const sf = addScore(e, s, 'math_raw', pts, status);
      if (schoolR !== null) addRank(e, sf, 'school', schoolR);
      if (districtR !== null) addRank(e, sf, 'district', districtR);
    }
  }
  // Missing score_fact row for s2 on e3 math_raw -> trend null MISSING.

  // Assigned math and Chinese/other subject scores, kept independent.
  const assigned: Record<string, Record<string, number>> = { e1: { s1: 880000, s2: 700000 }, e2: { s1: 820000, s2: 600000 }, e3: { s1: 700000 } };
  for (const [e, m] of Object.entries(assigned)) for (const [s, p] of Object.entries(m)) addScore(e, s, 'ass', p);
  for (const ex of exams) {
    for (const code of ['chinese', 'english', 'physics', 'politics', 'history']) {
      for (const [s, base] of [['s1', code === 'chinese' || code === 'english' ? 110 : 80], ['s2', 95], ['s5', 70]] as Array<[string, number]>) {
        if (!qExistsParticipant(ctx, ex.id, s)) continue;
        if (s === 's5' && ex.id !== 'e1') continue;
        const sf = addScore(ex.id, s, `${code}_raw`, base * 10000);
        if (code === 'chinese') addRank(ex.id, sf, 'school', s === 's1' ? 50 : 90);
      }
    }
  }
  // Physics official scores on e1 for refreshQuestionReconcile MATCH/MISMATCH/INCOMPLETE cases.
  addScore('e1', 's3', 'physics_raw', 500000, 'VALID'); // sum will be incomplete
  // Total source scores and ranks.
  const totalVals: Record<string, Array<[string, number, number]>> = {
    e1: [['s1', 4800000, 100], ['s2', 4500000, 140]], e2: [['s1', 5100000, 85], ['s2', 4300000, 120]], e3: [['s1', 4800000, 110]]
  };
  for (const [e, list] of Object.entries(totalVals)) for (const [s, p, r] of list) {
    const sf = addScore(e, s, 'total', p);
    addRank(e, sf, 'school', r);
  }

  // Questions on e1 and e2 math, plus e3 leaves for partial coverage.
  const addTag = (id: string, ns: string, code: string, label: string, subject = 'math', version = '1') => run('INSERT INTO tag(id,subject_code,namespace,code,label,parent_id,taxonomy_version,active,created_at,updated_at,revision) VALUES(?,?,?,?,?,NULL,?,1,?,?,0)', id, subject, ns, code, label, version, ts, ts);
  addTag('tObj', 'QUESTION_TYPE', 'objective', '客观题');
  addTag('tSubj', 'QUESTION_TYPE', 'subjective', '主观题');
  addTag('tTypeA', 'QUESTION_TYPE', 'typeA', '专项A');
  addTag('tTypeB', 'QUESTION_TYPE', 'typeB', '专项B');
  addTag('k1', 'KNOWLEDGE', 'func', '函数');
  addTag('k2', 'KNOWLEDGE', 'geo', '几何');

  const addQ = (id: string, e: string, code: string, kind: string, maxU: number | null, order: number, section: string, parent: string | null = null, countInTotal = 1) => {
    run('INSERT INTO question(id,exam_subject_id,external_code,display_number,parent_id,node_kind,section_key,max_u,count_in_total,display_order,source_ref_id,active,created_at,updated_at,revision) VALUES(?,?,?,?,?,?,?,?,?,?,?,1,?,?,0)', id, `es_math_${e}`, code, code, parent, kind, section, maxU, countInTotal, order, 'srRoot', ts, ts);
  };
  const qTag = (id: string, qid: string, tid: string, status = 'CONFIRMED', origin = 'MANUAL', role = 'PRIMARY') => run('INSERT INTO question_tag(id,question_id,tag_id,role,status,origin,active,created_at,updated_at,revision) VALUES(?,?,?,?,?,?,1,?,?,0)', id, qid, tid, role, status, origin, ts, ts);
  const qs = (e: string, s: string, qid: string, pts: number | null, status = 'VALID') => run('INSERT INTO question_score(id,participant_id,question_id,points_u,status,origin,quality,source_ref_id,active,created_at,updated_at,revision) VALUES(?,?,?,?,?,?,?,?,1,?,?,0)', `qs_${e}_${s}_${qid}`, `p_${e}_${s}`, qid, pts, status, 'IMPORTED', 'VERIFIED', 'srRoot', ts, ts);

  addQ('q1', 'e1', '1', 'LEAF', 30000, 1, 'objective');
  addQ('q2', 'e1', '2', 'LEAF', 60000, 2, 'objective');
  addQ('q3', 'e1', '3', 'LEAF', 40000, 3, 'subjective');
  addQ('parent1', 'e1', 'P', 'GROUP', 90000, 4, 'objective', null, 0);
  addQ('sum1', 'e1', 'SUM', 'PAPER_SUMMARY', 1000000, 99, 'all', null, 0);
  addQ('spA', 'e1', '7', 'LEAF', 50000, 7, 'objective');
  qTag('qt1', 'q1', 'tObj'); qTag('qt2', 'q2', 'tObj'); qTag('qt3', 'q3', 'tSubj');
  qTag('qtSA', 'spA', 'tTypeA');
  for (const s of ['s1', 's2', 's5']) {
    qs('e1', s, 'q1', s === 's1' ? 20000 : s === 's2' ? 0 : 30000);
    qs('e1', s, 'q2', s === 's1' ? 40000 : s === 's2' ? 60000 : 20000);
    qs('e1', s, 'q3', s === 's1' ? 30000 : s === 's2' ? 20000 : 10000);
  }
  qs('e1', 's3', 'q1', null, 'ABSENT'); qs('e1', 's3', 'q2', null, 'ABSENT');
  qs('e1', 's6', 'q1', null, 'NOT_SELECTED');
  // Parent score exists and must never be added on top of q1/q2.
  run('INSERT INTO question_score(id,participant_id,question_id,points_u,status,origin,quality,source_ref_id,active,created_at,updated_at,revision) VALUES(?,?,?,?,?,?,?,?,1,?,?,0)', 'qs_parent_s1', 'p_e1_s1', 'parent1', 60000, 'VALID', 'IMPORTED', 'VERIFIED', 'srRoot', ts, ts);

  addQ('q21', 'e2', '1', 'LEAF', 30000, 1, 'objective');
  addQ('q22', 'e2', '2', 'LEAF', 60000, 2, 'objective');
  addQ('spB', 'e2', '7', 'LEAF', 50000, 7, 'subjective');
  qTag('qt21', 'q21', 'tObj'); qTag('qt22', 'q22', 'tObj'); qTag('qtSB', 'spB', 'tTypeB');
  for (const [s, a, b] of [['s1', 20000, 50000], ['s2', 15000, 50000], ['s4', 30000, 60000]] as Array<[string, number, number]>) {
    qs('e2', s, 'q21', a); qs('e2', s, 'q22', b);
  }

  addQ('q31', 'e3', '1', 'LEAF', 30000, 1, 'objective');
  addQ('q32', 'e3', '2', 'LEAF', 60000, 2, 'objective');
  qTag('qt31', 'q31', 'tObj'); qTag('qt32', 'q32', 'tObj');
  qs('e3', 's1', 'q31', 20000); // q32 intentionally missing -> partial coverage

  // Physics leaf questions on e1 for reconcile refresh tests.
  addQ('pq1', 'e1', 'phy1', 'LEAF', 30000, 1, 'objective'); // Note external_code distinct from math because exam_subject differs
  addQ('pq2', 'e1', 'phy2', 'LEAF', 20000, 2, 'objective');
  // Move physics questions to physics exam_subject (addQ above used math; fix exam_subject_id directly).
  run('UPDATE question SET exam_subject_id=? WHERE id IN (?,?)', 'es_physics_e1', 'pq1', 'pq2');
  qs('e1', 's1', 'pq1', 20000); qs('e1', 's1', 'pq2', 20000); // sum 4 points, official physics 4? generic seed was 110 -> update below
  qs('e1', 's2', 'pq1', 0); qs('e1', 's2', 'pq2', 10000); // sum 1, official physics 5 (generic 95 -> update below)
  run('UPDATE score_fact SET points_u=40000 WHERE participant_id=? AND metric_id=?', 'p_e1_s1', 'm_physics_raw_e1');
  run('UPDATE score_fact SET points_u=50000 WHERE participant_id=? AND metric_id=?', 'p_e1_s2', 'm_physics_raw_e1');

  // Explicit cached reconcile rows for math e1 list/state tests (refresh is tested on physics separately).
  const addReconcile = (s: string, leaf: number | null, official: number | null, delta: number | null, state: string) => run('INSERT INTO question_reconcile(id,participant_id,exam_subject_id,leaf_sum_u,official_raw_u,delta_u,state,revision,method_version,created_at,updated_at) VALUES(?,?,?,?,?,?,?,1,?,?,?)', `qr_${s}`, `p_e1_${s}`, 'es_math_e1', leaf, official, delta, state, '1.0.0', ts, ts);
  addReconcile('s1', 90000, 900000, -810000, 'MISMATCH');
  addReconcile('s2', 80000, 80000, 0, 'MATCH');
  addReconcile('s5', 50000, null, null, 'INCOMPLETE');
  addReconcile('s6', null, null, null, 'UNCOMPARABLE');

  // Group metrics: precise school mean on e1, DIFFICULTY-only on e2, none on e3.
  run('INSERT INTO group_metric(id,exam_id,metric_id,cohort_id,metric_kind,value_num,unit,valid_count,threshold_json,natural_key,source_ref_id,active,created_at,updated_at,revision) VALUES(?,?,?,?,?,?,?,?,?,?,?,1,?,?,0)', 'gm_mean_e1', 'e1', 'm_math_raw_e1', 'co_school_e1', 'MEAN', 700000, 'point_u', 200, '{}', 'gm_mean_e1_key', 'srRoot', ts, ts);
  run('INSERT INTO group_metric(id,exam_id,metric_id,cohort_id,metric_kind,value_num,unit,valid_count,threshold_json,natural_key,source_ref_id,active,created_at,updated_at,revision) VALUES(?,?,?,?,?,?,?,?,?,?,?,1,?,?,0)', 'gm_diff_e2', 'e2', 'm_math_raw_e2', 'co_school_e2', 'DIFFICULTY', 0.6123, 'DIFFICULTY', 200, '{}', 'gm_diff_e2_key', 'srRoot', ts, ts);

  // Followup with sensitive free text that must never leave getFollowupSummary / tool layer.
  run('INSERT INTO followup(id,student_id,class_id,exam_id,metric_ref,reason,evidence_ref_json,target_json,owner_label,state,created_at,updated_at,revision) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,0)', 'f1', 's1', 'cA', 'e2', 'subject:math:raw', 'SENSITIVE_TEACHER_REASON_绝密家访记录', '[]', '{"targetScore":110,"direction":"UP","reviewExamId":"e3","notes":"private note text"}', '班主任', 'OPEN', ts, ts);
}

function qExistsParticipant(ctx: ServiceContext, examId: string, studentId: string): boolean {
  return Boolean(ctx.dbm.db.prepare('SELECT 1 FROM participant WHERE exam_id=? AND student_id=?').get(examId, studentId));
}

const scopeOf = (examIds: string[], over: Record<string, unknown> = {}) => ({ examIds, populationMode: 'EXAM_PARTICIPANTS' as const, ...over });
const rev = (ctx: ServiceContext) => ctx.dbm.getDataRevision();

describe('analysis, questions and knowledge SQLite integration', () => {
  it('student profile, trend and source evidence: history class, zero/absent/missing, rank scope and six-subject maxU', () => {
    const { ctx } = openDb();
    seedCore(ctx);
    const profile = getStudentProfile(ctx, { studentId: 's1' });
    expect(profile.records.map((r) => r.examId)).toEqual(['e1', 'e2', 'e3']);
    expect(profile.records.map((r) => r.historicalClassId)).toEqual(['cA', 'cB', 'cB']);
    expect(profile.memberships.length).toBe(2);
    const e1 = profile.records[0];
    const math1 = e1.scores.find((s) => s.metricCode === 'subject:math:raw')!;
    expect(math1).toMatchObject({ subjectCode: 'math', pointsU: 900000, maxU: 1500000, valueStatus: 'VALID' });
    expect(math1.scoreRate).toBeCloseTo(60, 10);
    const schoolRank = math1.ranks.find((r) => r.scopeType === 'SCHOOL')!;
    expect(schoolRank.rankValue).toBe(80);
    expect(schoolRank.validCount).toBe(200);
    const districtRank = math1.ranks.find((r) => r.scopeType === 'DISTRICT')!;
    expect(districtRank.rankValue).toBe(60);
    expect(districtRank.validCount).toBeNull(); // metric_population countBasis UNKNOWN
    expect(e1.scores.filter((s) => s.subjectCode && s.metricCode.endsWith(':raw')).map((s) => s.subjectCode).sort()).toEqual(['chinese', 'english', 'history', 'math', 'physics', 'politics']);
    for (const s of e1.scores.filter((x) => x.subjectCode && x.metricCode.endsWith(':raw'))) {
      expect(s.scoreRate).toBeCloseTo(((s.pointsU || 0) / (s.maxU || 1)) * 100, 8);
    }
    expect(profile.followups[0].reason).toContain('SENSITIVE_TEACHER_REASON');

    // Profile filter by scoreBasis and metricCodes.
    const filtered = getStudentProfile(ctx, { studentId: 's1', scope: { scoreBasis: 'ASSIGNED', metricCodes: ['subject:math:assigned'] } });
    expect(filtered.records.every((r) => r.scores.every((s) => s.scoreBasis === 'ASSIGNED' && s.metricCode === 'subject:math:assigned'))).toBe(true);

    // Trend with true 0 (s2), missing (s2 e3 missing fact -> null, not 0) and rankScope.
    const tS1 = getStudentTrend(ctx, { studentId: 's1', metricCode: 'subject:math:raw', metricKind: 'SCORE_RATE', scope: scopeOf([]) });
    expect(tS1.series.map((p) => p.examDate)).toEqual(['2026-03-01', '2026-04-01', '2026-05-01']);
    expect(tS1.series.map((p) => p.historicalClassId)).toEqual(['cA', 'cB', 'cB']); // individual tracking survives transfer
    expect(tS1.series[0].scoreRate).toBeCloseTo(60, 10);
    expect(tS1.comparisons.length).toBe(2);

    const tS2 = getStudentTrend(ctx, { studentId: 's2', metricCode: 'subject:math:raw', scope: scopeOf([]) });
    expect(tS2.series.map((p) => p.pointsU)).toEqual([0, 500000, null]);
    expect(tS2.series[2].valueStatus).toBe('MISSING');
    expect(tS2.series[2].scoreRate).toBeNull();
    expect(tS2.comparisons.length).toBe(1); // no bridging across missing e3

    const tRank = getStudentTrend(ctx, { studentId: 's1', metricCode: 'subject:math:raw', metricKind: 'RANK', rankScope: 'DISTRICT', scope: scopeOf(['e1', 'e2']) });
    expect(tRank.series.map((p) => p.rank)).toEqual([60, 40]);
    expect(tRank.series[0].rankScope).toBe('DISTRICT');
    expect(tRank.series[0].validCount).toBeNull();

    // Unknown metric for student returns points with missing state when concrete code absent.
    const src = getSourceEvidence(ctx, { sourceRefId: 'srDerived' });
    expect(src.fileDisplayName).toBe('脱敏成绩.xlsx');
    expect(src.fileSha256).toBe('a'.repeat(64));
    expect(src.cellRange).toBeNull();
    expect(src.links!.some((l) => l.direction === 'parent' && l.ref.id === 'srRoot')).toBe(true);
    expect((src as Row).flatLinks.map((x: Row) => x.id)).toEqual(expect.arrayContaining(['srRoot', 'srRoster']));
    const rootSrc = getSourceEvidence(ctx, { sourceRefId: 'srRoot' });
    expect(rootSrc.links!.some((l) => l.direction === 'child' && l.ref.id === 'srDerived')).toBe(true);
    expect(() => getSourceEvidence(ctx, { sourceRefId: 'no-such-src' })).toThrowError(expect.objectContaining({ code: 'NOT_FOUND' }));
  });

  it('merged student profile redirects with notice and MERGED source note', () => {
    const { ctx, dbm } = openDb();
    seedCore(ctx);
    const ts = nowIso();
    dbm.db.prepare("INSERT INTO student(id,display_name,status,merged_into_id,created_at,updated_at,revision) VALUES('oldMerged','旧甲','MERGED','s1',?,?,0)").run(ts, ts);
    const p = getStudentProfile(ctx, { studentId: 'oldMerged' });
    expect(p.studentId).toBe('s1');
    expect(p.warnings.join(' ')).toContain('合并');
  });

  it('compareExams: COMMON vs PARTICIPANTS vs CURRENT_ROSTER, rank direction, missing scope, full max, sort/page all before slice', () => {
    const { ctx, dbm } = openDb();
    seedCore(ctx);
    const scope = scopeOf([], { populationMode: 'COMMON_STUDENTS' });
    const r = compareExams(ctx, { baselineExamId: 'e1', currentExamId: 'e2', scope, metricKeys: ['subject:math:raw:RANK'], rankScope: 'SCHOOL' });
    expect(r.metricKeys).toEqual(['subject:math:raw:RANK']);
    expect(r.commonStudentCount).toBe(5); // {s1,s2,s3,s6,s7} (participant intersection; missing metric still listed)
    expect(r.baseOnlyCount).toBe(1); // s5
    expect(r.currentOnlyCount).toBe(1); // s4
    expect(r.items.map((i) => i.studentId).sort()).toEqual(['s1', 's2', 's3', 's6', 's7']);
    const row1 = r.items.find((i) => i.studentId === 's1')!;
    expect(row1.metrics['subject:math:raw:RANK']).toMatchObject({ baseValue: 80, currentValue: 50, delta: 30, direction: 'IMPROVE', unit: 'rank', comparability: 'COMPARABLE' });
    expect(r.items[0].studentId).toBe('s2'); // delta 90 before s1 delta 30, nulls last

    const union = compareExams(ctx, { baselineExamId: 'e1', currentExamId: 'e2', scope: scopeOf([], { populationMode: 'EXAM_PARTICIPANTS' }), metricKeys: ['subject:math:raw:POINTS'], sort: 'student_id' });
    expect(union.total).toBe(7);
    const s5 = union.items.find((i) => i.studentId === 's5')!;
    expect(s5).toMatchObject({ participationBase: true, participationCurrent: false, currentStatus: 'ABSENT_IN_EXAM' });
    expect(s5.metrics['subject:math:raw:POINTS'].delta).toBeNull();

    // Class filter uses historical_class_id at each exam (s1 moved from A to B).
    const histA = compareExams(ctx, { baselineExamId: 'e1', currentExamId: 'e2', scope: scopeOf([], { populationMode: 'COMMON_STUDENTS', classIds: ['cA'] }), metricKeys: ['subject:math:raw:SCORE_RATE'] });
    expect(histA.items.some((i) => i.studentId === 's1')).toBe(false);

    // Full max differs (150 -> 120): POINTS NOT_COMPARABLE, SCORE_RATE comparable.
    const fullDiff = compareExams(ctx, {
      baselineExamId: 'e2', currentExamId: 'e3', scope: scopeOf([], { studentIds: ['s1'] }),
      metricKeys: ['subject:math:raw:POINTS', 'subject:math:raw:SCORE_RATE']
    });
    const cFull = fullDiff.items[0].metrics;
    expect(cFull['subject:math:raw:POINTS'].comparability).toBe('NOT_COMPARABLE');
    expect(cFull['subject:math:raw:POINTS'].delta).toBeNull();
    expect(cFull['subject:math:raw:SCORE_RATE'].comparability).toBe('COMPARABLE');
    expect(cFull['subject:math:raw:SCORE_RATE'].delta).toBeCloseTo((65 / 120 - 100 / 150) * 100, 8);

    // s7 has SCHOOL rank in e1 but only DISTRICT rank in e2: SCHOOL request must not substitute district rank.
    const noSub = compareExams(ctx, { baselineExamId: 'e1', currentExamId: 'e2', scope: scopeOf([], { studentIds: ['s7'] }), metricKeys: ['subject:math:raw:RANK'], rankScope: 'SCHOOL' });
    expect(noSub.items[0].metrics['subject:math:raw:RANK']).toMatchObject({ delta: null, comparability: 'NOT_COMPARABLE' });
    expect(noSub.items[0].metrics['subject:math:raw:RANK'].reasons.join(' ')).toContain('SCHOOL');

    // Sorting/filtering full pool before pagination.
    const page1 = compareExams(ctx, { baselineExamId: 'e1', currentExamId: 'e2', scope, metricKeys: ['subject:math:raw:RANK'], rankScope: 'SCHOOL', directionFilter: 'IMPROVE', sort: 'delta_desc', page: 1, pageSize: 1 });
    const page2 = compareExams(ctx, { baselineExamId: 'e1', currentExamId: 'e2', scope, metricKeys: ['subject:math:raw:RANK'], rankScope: 'SCHOOL', directionFilter: 'IMPROVE', sort: 'delta_desc', page: 2, pageSize: 1 });
    expect(page1.total).toBe(2);
    expect(page1.items[0].studentId).toBe('s2');
    expect(page2.items[0].studentId).toBe('s1');
    expect(page1.notComparableCount).toBe(3); // s3, s6, and s7 (s7 lacks SCHOOL rank in e2)
    expect(page1.directionCounts.IMPROVE).toBe(2);

    // Boundary tie on page boundary (make s2 rank 120 -> delta 30 equal to s1 delta 30).
    dbm.db.prepare("UPDATE rank_fact SET rank_value=120 WHERE score_fact_id='sf_e2_s2_math_raw' AND cohort_id='co_school_e2'").run();
    ctx.cache.clear();
    const tied = compareExams(ctx, { baselineExamId: 'e1', currentExamId: 'e2', scope, metricKeys: ['subject:math:raw:RANK'], rankScope: 'SCHOOL', sort: 'delta_desc', page: 1, pageSize: 1 });
    expect(tied.boundaryTies).toBe(true);
    expect(tied.warnings.join(' ')).toMatch(/并列/);

    expect(() => compareExams(ctx, { baselineExamId: 'e1', currentExamId: 'e1', scope, metricKeys: ['POINTS'] })).toThrowError(expect.objectContaining({ code: 'INVALID_ARGUMENT' }));
  });

  it('CURRENT_ROSTER uses active current class memberships without filling absent scores with zero', () => {
    const { ctx, dbm } = openDb();
    seedCore(ctx);
    // Current roster of cA = s1? s1 moved to cB membership, so active memberships in cA are s2,s3,s5,s6.
    const r = compareExams(ctx, { baselineExamId: 'e1', currentExamId: 'e2', scope: scopeOf([], { populationMode: 'CURRENT_ROSTER', classIds: ['cA'] }), metricKeys: ['subject:math:raw:SCORE_RATE'] });
    expect(r.items.map((i) => i.studentId).sort()).toEqual(['s2', 's3', 's5', 's6']);
    const s5 = r.items.find((i) => i.studentId === 's5')!;
    expect(s5.participationCurrent).toBe(false);
    expect(s5.metrics['subject:math:raw:SCORE_RATE'].currentValue).toBeNull();
    void dbm;
  });

  it('classStats & classTrend: true zero denominator, absent/not-selected separate, n=0 nulls, stddev/threshold/histogram exact', () => {
    const { ctx, dbm } = openDb();
    seedCore(ctx);
    const st = getClassStats(ctx, {
      scope: scopeOf(['e1'], { classIds: ['cA'], metricCodes: ['subject:math:raw'] }),
      metrics: ['subject:math:raw'], thresholds: { pass: 60, excellent: 80, low: 30 }
    });
    expect(st.items.length).toBe(1);
    const it0 = st.items[0];
    expect(it0.validCount).toBe(3); // 90, 0, 60 (s3 absent, s6 not selected)
    expect(it0.knownAbsentCount).toBe(1);
    expect(it0.notSelectedCount).toBe(1);
    expect(it0.meanU).toBeCloseTo(500000, 8);
    expect(it0.minU).toBe(0);
    expect(it0.maxValueU).toBe(900000);
    expect(it0.stddevU).toBeCloseTo(stddevPopulation([900000, 0, 600000])!, 8);
    expect(it0.passRate).toBeCloseTo((1 / 3) * 100, 8); // maxU=150: rates are 60%, 0%, 40%
    expect(it0.excellentRate).toBe(0);
    expect(it0.lowRate).toBeCloseTo((1 / 3) * 100, 8); // only true 0 < 30%
    expect(it0.thresholds).toMatchObject({ pass: 60, excellent: 80, low: 30, basis: 'SCORE_RATE' });
    expect(it0.histogram.reduce((s, b) => s + b.count, 0)).toBe(it0.validCount);
    expect(it0.quantiles).not.toBeNull();

    // n=0 must return null mean/min/max/stddev/rates, never 0.
    const ts = nowIso();
    dbm.db.prepare("INSERT INTO class(id,school_name,academic_year,grade,class_code,name,status,created_at,updated_at,revision) VALUES('cEmpty','示例中学','2025','高一','99','空班','ACTIVE',?,?,0)").run(ts, ts);
    const empty = getClassStats(ctx, { scope: scopeOf(['e1'], { classIds: ['cEmpty'] }), metrics: ['subject:math:raw'] });
    expect(empty.items[0]).toMatchObject({ validCount: 0, meanU: null, minU: null, maxValueU: null, stddevU: null, passRate: null, excellentRate: null, lowRate: null });

    // COMMON_STUDENTS across e1/e2 valid math: {s1,s2,s7}, primary mean of their e1 values (90+0+80)/3.
    const common = getClassStats(ctx, { scope: scopeOf(['e1', 'e2'], { populationMode: 'COMMON_STUDENTS' }), metrics: ['subject:math:raw'] });
    expect(common.items[0].validCount).toBe(3);
    expect(common.items[0].meanU).toBeCloseTo((1700000) / 3, 6);

    // G-15: class A e1 vs e2 statistics use each exam's historical_class_id (s1 only in e1 for cA).
    const gt = getClassTrend(ctx, { scope: scopeOf(['e1', 'e2'], { classIds: ['cA'] }), metricCode: 'subject:math:raw' });
    expect(gt.series.map((s) => s.examId)).toEqual(['e1', 'e2']);
    expect(gt.series[0]).toMatchObject({ meanU: 500000, validCount: 3 });
    expect(gt.series[1]).toMatchObject({ meanU: 500000, validCount: 1 }); // only s2 in historical cA with valid math in e2

    const gtCommon = getClassTrend(ctx, { scope: scopeOf(['e1', 'e2'], { classIds: ['cA'], populationMode: 'COMMON_STUDENTS' }), metricCode: 'subject:math:raw' });
    expect(gtCommon.series.every((s) => s.validCount === 1)).toBe(true); // s2 is only common valid student in historical cA
  });

  it('cohort comparison: exact point_u gap, DIFFICULTY not extrapolated, no school data -> explicit no fabrication', () => {
    const { ctx } = openDb();
    seedCore(ctx);
    const c1 = getCohortComparison(ctx, { scope: scopeOf(['e1'], { classIds: ['cA'] }), metrics: ['subject:math:raw'] });
    expect(c1.hasExternalData).toBe(true);
    expect(c1.items.length).toBe(1);
    expect(c1.items[0]).toMatchObject({ sourceType: 'SOURCE_GROUP_METRIC', classMeanU: 500000, schoolMeanU: 700000, gapU: -200000, unit: 'point_u' });
    expect(c1.localItems[0].sourceType).toBe('LOCAL_COMPUTED');

    const diff = getCohortComparison(ctx, { scope: scopeOf(['e2'], { classIds: ['cA'] }), metrics: ['subject:math:raw'] });
    expect(diff.items.length).toBe(1);
    expect(diff.items[0].gapU).toBeNull();
    expect(diff.items[0].schoolMeanU).toBeNull();
    expect(diff.items[0].difficulty).toBe(0.6123);
    expect(diff.items[0].reasons.join(' ')).toContain('4位小数难度');

    const none = getCohortComparison(ctx, { scope: scopeOf(['e3'], { classIds: ['cA'] }), metrics: ['subject:math:raw'] });
    expect(none.items).toEqual([]);
    expect(none.hasExternalData).toBe(false);
    expect(none.warnings.join(' ')).toContain('不虚构');
  });

  it('data quality aggregates real SQL counts and dashboard has empty and real states with matching drilldown numbers', () => {
    const fresh = openDb('empty.sqlite');
    const emptyDash = getDashboard(fresh.ctx, { scope: scopeOf([]) });
    expect(emptyDash.hasData).toBe(false);
    expect(emptyDash.cards.every((c) => c.value === null)).toBe(true);
    expect(emptyDash.attention).toEqual({ total: 0, items: [] });

    seedCore(fresh.ctx);
    const ctx = fresh.ctx;
    const dq = getDataQuality(ctx, { examId: 'e1' });
    expect(dq.participantCount).toBe(6);
    expect(dq.zeroScoreCount).toBe(1);
    expect(dq.absentCount).toBe(1);
    expect(dq.notSelectedCount).toBe(1);
    expect(dq.questionMismatchCount).toBe(1);
    expect(dq.questionIncompleteCount).toBe(1);
    expect(dq.coverageSummary.totalMetrics).toBeGreaterThan(0);

    const dash = getDashboard(ctx, { scope: scopeOf([]), classId: 'cA', examId: 'e2' });
    expect(dash.hasData).toBe(true);
    expect(dash.latestExamId).toBe('e2');
    expect(dash.baselineExamId).toBe('e1');
    expect(dash.attention.total).toBe(dash.attention.items.length);
    const impCard = dash.cards.find((c) => c.key === 'improveCount')!;
    expect(impCard.hint).toContain('三月月考');
    expect(impCard.hint).toContain('四月月考');
    expect(dash.coverage.overallPercent).toBeGreaterThanOrEqual(0);
  });

  it('attention rules: adjacent comparable rank/rate rules, absence breaks chain, CAUTION gating, overrides audited, followup untouched', () => {
    const { ctx, dbm } = openDb();
    seedCore(ctx);
    const defaults = getAttentionRules(ctx);
    expect(defaults.map((r) => r.id)).toEqual(expect.arrayContaining(['rank-drop-15', 'rate-drop', 'type-low']));

    const baseScope = scopeOf(['e1', 'e2', 'e3']);
    const auto = getAttentionList(ctx, { scope: baseScope });
    const s1Signals = auto.items.filter((s) => s.studentId === 's1');
    expect(s1Signals.some((s) => s.ruleId === 'rank-drop-15')).toBe(true); // total school rank 85 -> 110 (drop 25 >= 15)
    expect(s1Signals[0].explanation).toContain('数据规则提示，非人格评价');
    expect(s1Signals[0].evidenceIds[0]).toMatch(/^ev_/);
    // s3 had ABSENT in e2; missing interrupts continuity and must not trigger.
    expect(auto.items.some((s) => s.studentId === 's3' && s.ruleId === 'rank-drop-15')).toBe(false);

    // Subject math rank rule via custom rules (s1 50 -> 70 = rank drop 20).
    const mathRankRule = { ...defaults.find((r) => r.id === 'rank-drop-15')!, id: 'math-rank-drop', name: '数学排名退步', subjectCode: 'math' };
    const mathAuto = getAttentionList(ctx, { scope: baseScope, rules: [mathRankRule] });
    expect(mathAuto.items.some((s) => s.studentId === 's1' && s.ruleId === 'math-rank-drop')).toBe(true);

    // Math score-rate rule (s1 100/150 -> 65/120 drop 12.5pp); higher threshold 20 does not trigger.
    const mathRateRule = { ...defaults.find((r) => r.id === 'rate-drop')!, id: 'math-rate-drop', subjectCode: 'math', threshold: 5 };
    expect(getAttentionList(ctx, { scope: baseScope, rules: [mathRateRule] }).items.some((s) => s.studentId === 's1')).toBe(true);
    expect(getAttentionList(ctx, { scope: baseScope, rules: [{ ...mathRateRule, threshold: 20 }] }).items.some((s) => s.studentId === 's1')).toBe(false);

    // N changes (200 -> 210) makes rank comparison CAUTION: requireComparable=true suppresses default signal.
    dbm.db.prepare("UPDATE metric_population SET valid_count=210 WHERE id='mp_school_math_e3'").run();
    ctx.cache.clear();
    const cautionRes = getAttentionList(ctx, { scope: baseScope, rules: [mathRankRule] });
    expect(cautionRes.items.some((s) => s.studentId === 's1')).toBe(false);
    const cautionAllowed = getAttentionList(ctx, { scope: baseScope, rules: [{ ...mathRankRule, requireComparable: false }] });
    expect(cautionAllowed.items.some((s) => s.studentId === 's1')).toBe(true);

    // Restore N and verify EXCLUDE/INCLUDE overrides and revision/audit, with zero writes to followup.
    dbm.db.prepare("UPDATE metric_population SET valid_count=200 WHERE id='mp_school_math_e3'").run();
    ctx.cache.clear();
    const followupBefore = dbm.db.prepare('SELECT COUNT(*) AS n FROM followup').get() as Row;
    const r0 = rev(ctx);
    const exRes = setAttentionOverride(ctx, { studentId: 's1', ruleId: 'math-rank-drop', mode: 'EXCLUDE', reason: '教师核实为试卷难度因素', guard: { expectedRevision: r0, reason: '人工排除测试' } });
    expect(exRes.dataRevision).toBe(r0 + 1);
    expect(getAttentionList(ctx, { scope: baseScope, rules: [mathRankRule] }).items.some((s) => s.studentId === 's1')).toBe(false);
    const auditCount = dbm.db.prepare("SELECT COUNT(*) AS n FROM change_item WHERE entity_type='app_setting' AND entity_id='attention.overrides'").get() as Row;
    expect(Number(auditCount.n)).toBe(1);

    const r1 = rev(ctx);
    setAttentionOverride(ctx, { studentId: 's3', ruleId: 'math-rank-drop', mode: 'INCLUDE', reason: '教师手工关注课堂状态', guard: { expectedRevision: r1, reason: '人工纳入测试' } });
    const manualList = getAttentionList(ctx, { scope: baseScope, rules: [mathRankRule] });
    const s3Manual = manualList.items.find((s) => s.studentId === 's3')!;
    expect(s3Manual.explanation).toContain('教师手工纳入');
    expect(s3Manual.explanation).toContain('教师手工关注课堂状态');
    const followupAfter = dbm.db.prepare('SELECT COUNT(*) AS n FROM followup').get() as Row;
    expect(followupAfter.n).toBe(followupBefore.n); // signals never auto-write formal followup
    expect(rev(ctx)).toBe(r1 + 1);
  });

  it('questions list/detail/analysis: leaf vs parent/summary separation, option source rule, AT-16 threshold subset and reconcile', () => {
    const { ctx, dbm } = openDb();
    seedCore(ctx);
    const list = listQuestions(ctx, { examId: 'e1', subjectCode: 'math', pageSize: 50 });
    expect(list.items.length).toBeGreaterThan(5);
    expect(list.items[0].displayOrder).toBeLessThanOrEqual(list.items[list.items.length - 1].displayOrder);
    const q1InList = list.items.find((q) => q.id === 'q1')!;
    expect(q1InList.tags!.some((t) => t.code === 'objective' && t.label === '客观题')).toBe(true);
    const leavesOnly = listQuestions(ctx, { examId: 'e1', subjectCode: 'math', nodeKind: 'LEAF' });
    expect(leavesOnly.items.every((q) => q.nodeKind === 'LEAF')).toBe(true);

    const detail = getQuestionDetail(ctx, { questionId: 'q1' });
    expect(detail.stats).toMatchObject({ validCount: 3, nonFullCount: 2, fullScoreCount: 1, absentCount: 1, notSelectedCount: 1 });
    expect(detail.stats.meanU).toBeCloseTo((20000 + 0 + 30000) / 3, 8);
    expect(detail.optionStats).toBeNull();
    expect(detail.optionNote).toBe('来源未提供选项统计，不推测选错选项');

    // With source OPTION_RATIO data, options are shown from source only.
    const ts = nowIso();
    dbm.db.prepare("INSERT INTO group_metric(id,exam_id,metric_id,cohort_id,question_id,metric_kind,value_num,unit,valid_count,threshold_json,natural_key,source_ref_id,active,created_at,updated_at,revision) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,1,?,?,0)")
      .run('gm_opt1', 'e1', 'm_math_raw_e1', 'co_school_e1', 'q1', 'OPTION_RATIO', 62.5, 'percent', 40, '{"option":"A"}', 'opt1', 'srRoot', ts, ts);
    ctx.cache.clear(); // direct seed SQL bypassed revision bump
    const detailWithOpt = getQuestionDetail(ctx, { questionId: 'q1' });
    expect(detailWithOpt.optionStats).toHaveLength(1);
    expect(detailWithOpt.optionStats[0]).toMatchObject({ option: 'A', value: 62.5 });

    const qa = getQuestionAnalysis(ctx, { examId: 'e1', subjectCode: 'math', classId: 'cA', typeCode: 'objective' });
    expect(qa.items.map((q: Row) => q.id).sort()).toEqual(['q1', 'q2']); // tObj only q1/q2, no parent/summary/spA(typeA)
    expect(qa.items.some((q: Row) => q.nodeKind !== 'LEAF' || !q.countInTotal)).toBe(false);
    expect(qa.summaryRows.some((q: Row) => q.id === 'sum1')).toBe(true);
    const q2agg = qa.items.find((q: Row) => q.id === 'q2');
    expect(q2agg.validCount).toBe(3);
    expect(q2agg.nonFullCount).toBe(2); // s1=4, s5=2 below 6; s2=6 full
    expect(q2agg.reconcileSummary).toEqual({ MATCH: 1, MISMATCH: 1, INCOMPLETE: 1, UNCOMPARABLE: 1 });
    expect(qa.reconcileSummary).toEqual({ MATCH: 1, MISMATCH: 1, INCOMPLETE: 1, UNCOMPARABLE: 1 });

    const studentView = getQuestionAnalysis(ctx, { examId: 'e1', subjectCode: 'math', studentId: 's1' });
    expect(studentView.studentScores.length).toBeGreaterThanOrEqual(3);
    expect(studentView.studentScores.some((s: Row) => s.questionId === 'parent1' || s.questionId === 'sum1')).toBe(false);

    // AT-16: confirmed objective q1/q2 per-student sum; strict sumPointsU < thresholdU.
    const t55 = getQuestionAnalysis(ctx, { examId: 'e1', subjectCode: 'math', classId: 'cA', typeCode: 'objective', studentAggregateThresholdU: 55000 })!;
    // s1=6, s2=6, s5=5 -> only s5 below 5.5; s3 ABSENT and s6 NOT_SELECTED excluded.
    expect(t55.studentThresholdSummary).toMatchObject({ validStudentCount: 3, belowCount: 1, atOrAboveCount: 2, excludedNoDataCount: 2 });
    expect(t55.studentThresholdSummary.students.filter((s: Row) => s.below).map((s: Row) => s.studentId)).toEqual(['s5']);
    const t50 = getQuestionAnalysis(ctx, { examId: 'e1', subjectCode: 'math', classId: 'cA', typeCode: 'objective', studentAggregateThresholdU: 50000 })!;
    expect(t50.studentThresholdSummary.belowCount).toBe(0); // 5.0 is not strictly below 5.0

    const recPage = getQuestionReconcileList(ctx, { examSubjectId: 'es_math_e1', state: 'MISMATCH' });
    expect(recPage.total).toBe(1);
    expect(recPage.items[0].studentId).toBe('s1');
    expect(recPage.counts).toEqual({ MATCH: 1, MISMATCH: 1, INCOMPLETE: 1, UNCOMPARABLE: 1 });

    // refreshQuestionReconcile recomputes cache from physics facts and never overwrites official score_fact.
    const officialBefore = (dbm.db.prepare("SELECT points_u FROM score_fact WHERE participant_id='p_e1_s1' AND metric_id='m_physics_raw_e1'").get() as Row).points_u;
    const rBefore = rev(ctx);
    refreshQuestionReconcile(ctx, { examSubjectId: 'es_physics_e1', expectedRevision: rBefore });
    const officialAfter = (dbm.db.prepare("SELECT points_u FROM score_fact WHERE participant_id='p_e1_s1' AND metric_id='m_physics_raw_e1'").get() as Row).points_u;
    expect(officialAfter).toBe(officialBefore);
    expect(rev(ctx)).toBe(rBefore + 1);
    const physList = getQuestionReconcileList(ctx, { examSubjectId: 'es_physics_e1', pageSize: 50 });
    expect(physList.counts).toEqual({ MATCH: 1, MISMATCH: 1, INCOMPLETE: 2, UNCOMPARABLE: 2 });
    const rStable = rev(ctx);
    refreshQuestionReconcile(ctx, { examSubjectId: 'es_physics_e1', expectedRevision: rStable });
    expect(rev(ctx)).toBe(rStable); // idempotent cache rebuild does not bump when unchanged
  });

  it('setQuestionType enforces single confirmed PRIMARY and tag tree CRUD prevents cycles/duplicates/cross-scope parents', () => {
    const { ctx, dbm } = openDb();
    seedCore(ctx);
    const r0 = rev(ctx);
    const first = setQuestionType(ctx, { questionId: 'q1', tagId: 'tSubj', expectedRevision: r0, reason: '改为主观题' });
    expect(first.dataRevision).toBe(r0 + 1);
    let primaries = dbm.db.prepare("SELECT * FROM question_tag WHERE question_id='q1' AND role='PRIMARY' AND status='CONFIRMED' AND active=1").all() as Row[];
    expect(primaries).toHaveLength(1);
    expect(primaries[0].tag_id).toBe('tSubj');

    const second = setQuestionType(ctx, { questionId: 'q1', tagId: 'tObj', expectedRevision: first.dataRevision });
    expect(second.dataRevision).toBe(first.dataRevision + 1);
    primaries = dbm.db.prepare("SELECT * FROM question_tag WHERE question_id='q1' AND role='PRIMARY' AND status='CONFIRMED' AND active=1").all() as Row[];
    expect(primaries).toHaveLength(1);
    expect(primaries[0].tag_id).toBe('tObj');
    // Old tag row preserved with REJECTED status for audit.
    expect((dbm.db.prepare("SELECT status FROM question_tag WHERE question_id='q1' AND tag_id='tSubj'").get() as Row).status).toBe('REJECTED');
    expect(() => setQuestionType(ctx, { questionId: 'q1', tagId: 'k1', expectedRevision: rev(ctx) })).toThrowError(expect.objectContaining({ code: 'INVALID_ARGUMENT' }));

    // Tag upsert + parent cycle + cross-version + duplicate code.
    const root = upsertTag(ctx, { data: { subjectCode: 'math', namespace: 'KNOWLEDGE', code: 'rootK', label: '根' }, guard: { expectedRevision: rev(ctx), reason: '建根' } });
    const child = upsertTag(ctx, { data: { subjectCode: 'math', namespace: 'KNOWLEDGE', code: 'childK', label: '子', parentId: root.item.id }, guard: { expectedRevision: rev(ctx), reason: '建子' } });
    expect(child.item.parentId).toBe(root.item.id);
    expect(() => upsertTag(ctx, { data: { id: root.item.id, subjectCode: 'math', namespace: 'KNOWLEDGE', code: 'rootK', label: '根', parentId: child.item.id }, guard: { expectedRevision: rev(ctx) } })).toThrowError(expect.objectContaining({ code: 'INVALID_ARGUMENT' }));
    expect(() => upsertTag(ctx, { data: { subjectCode: 'math', namespace: 'KNOWLEDGE', code: 'rootK', label: '重复' }, guard: { expectedRevision: rev(ctx) } })).toThrowError(expect.objectContaining({ code: 'CONFLICT' }));
    expect(() => upsertTag(ctx, { data: { subjectCode: 'math', namespace: 'KNOWLEDGE', code: 'badParent', label: '跨版本', parentId: root.item.id, taxonomyVersion: '2' }, guard: { expectedRevision: rev(ctx) } })).toThrowError(expect.objectContaining({ code: 'INVALID_ARGUMENT' }));

    archiveTag(ctx, { tagId: child.item.id, guard: { expectedRevision: rev(ctx), reason: '停用旧标签' } });
    const catDefault = getTagCatalog(ctx, { subjectCode: 'math', namespace: 'KNOWLEDGE' });
    expect(catDefault.items.some((t) => t.id === child.item.id)).toBe(false);
    expect(getTagCatalog(ctx, { subjectCode: 'math', namespace: 'KNOWLEDGE', includeInactive: true }).items.some((t) => t.id === child.item.id)).toBe(true);
    expect(catDefault.suggestedDefaults.length).toBe(0); // KNOWLEDGE namespace has no objective defaults
    expect(getTagCatalog(ctx, { namespace: 'QUESTION_TYPE', subjectCode: 'math' }).suggestedDefaults.length).toBe(2);
  });

  it('getTypeTrend: confirmed leaf-only rates, student/class weighted sums, partial coverage and G-14 same code different type', () => {
    const { ctx, dbm } = openDb();
    seedCore(ctx);
    // Add PROPOSED tObj on q3 (subjective) to verify unconfirmed tag never enters tObj statistics.
    const ts = nowIso();
    dbm.db.prepare("INSERT INTO question_tag(id,question_id,tag_id,role,status,origin,active,created_at,updated_at,revision) VALUES('qt_prop_obj','q3','tObj','SECONDARY','PROPOSED','AI',1,?,?,0)").run(ts, ts);

    const tS1 = getTypeTrend(ctx, { scope: scopeOf(['e1', 'e2', 'e3']), subjectCode: 'math', tagIds: ['tObj'], studentId: 's1' });
    const items = tS1.items;
    expect(items.map((i) => i.examId)).toEqual(['e1', 'e2', 'e3']);
    expect(items[0]).toMatchObject({ observedScoreU: 60000, observedMaxU: 90000, expectedItemCount: 2, validItemCount: 2, coverage: 1, comparable: true });
    expect(items[0].rate).toBeCloseTo((200 / 3), 8);
    expect(items[1]).toMatchObject({ observedScoreU: 70000, observedMaxU: 90000, coverage: 1, comparable: true });
    expect(items[2].coverage).toBeCloseTo(1 / 3, 8);
    expect(items[2].rate).toBeCloseTo(200 / 3, 8); // partial observed rate shown
    expect(items[2].comparable).toBe(false);
    expect(items[2].reasons.join(' ')).toContain('部分覆盖');
    expect(items[0].expectedItemCount).toBe(2); // PROPOSED q3 not counted

    // Class weighted formula: Σ all valid student-item scores / Σ corresponding valid max.
    const tClass = getTypeTrend(ctx, { scope: scopeOf(['e1'], { classIds: ['cA'] }), subjectCode: 'math', tagIds: ['tObj'] });
    const cRow = tClass.items[0];
    expect(cRow.observedScoreU).toBe(170000); // s1 6 + s2 6 + s5 5 = 17 points
    expect(cRow.observedMaxU).toBe(270000); // 3 students * 9 points
    expect(cRow.rate).toBeCloseTo((170000 / 270000) * 100, 8);
    expect(cRow.coverage).toBe(1);

    // G-14: external_code '7' is typeA in e1 and typeB in e2; never merge by question number.
    const g14A = getTypeTrend(ctx, { scope: scopeOf(['e1', 'e2']), subjectCode: 'math', tagIds: ['tTypeA'], studentId: 's1' });
    expect(g14A.items.map((i) => i.examId)).toEqual(['e1']);
    const g14B = getTypeTrend(ctx, { scope: scopeOf(['e1', 'e2']), subjectCode: 'math', tagIds: ['tTypeB'], studentId: 's1' });
    expect(g14B.items.map((i) => i.examId)).toEqual(['e2']);
  });

  it('knowledge mapping: AI PROPOSED excluded, confirmQuestionTag confirms/rejects, unknown tag NOT_FOUND, overlap loss dedup G-11', () => {
    const { ctx, dbm } = openDb();
    seedCore(ctx);
    const mapped = mapQuestionTags(ctx, {
      questionId: 'q1', tagIds: ['k1'], origin: 'AI', role: 'SECONDARY',
      guard: { expectedRevision: rev(ctx), reason: 'AI 建议草稿' }
    });
    expect(mapped.tags.find((t) => t.tagId === 'k1')).toMatchObject({ status: 'PROPOSED', origin: 'AI' });
    mapQuestionTags(ctx, { questionId: 'q2', tagIds: ['k1'], origin: 'AI', role: 'SECONDARY', guard: { expectedRevision: rev(ctx) } });

    const beforeConfirm = getKnowledgeTrend(ctx, { scope: scopeOf(['e1']), tagIds: ['k1'], studentId: 's1' });
    expect(beforeConfirm.hasConfirmedTags).toBe(false);
    expect(beforeConfirm.items[0].questionCount).toBe(0);
    expect(beforeConfirm.warnings.join(' ')).toContain('暂无已确认知识点标签');

    const confirmed = confirmQuestionTag(ctx, { questionId: 'q1', tagId: 'k1', decision: 'CONFIRM', guard: { expectedRevision: rev(ctx), reason: '教师确认AI建议' } });
    expect(confirmed.tag).toMatchObject({ status: 'CONFIRMED', origin: 'AI' }); // origin preserved as AI, status confirmed
    confirmQuestionTag(ctx, { questionId: 'q2', tagId: 'k1', decision: 'CONFIRM', guard: { expectedRevision: rev(ctx) } });

    const onlyOne = getKnowledgeTrend(ctx, { scope: scopeOf(['e1']), tagIds: ['k1'], studentId: 's1', minItems: 1, minExams: 1 });
    expect(onlyOne.items[0].questionCount).toBe(2);

    // Reject q2 mapping again via REJECTED mapping test: set q2 to REJECTED then confirm q1 only -> questionCount 1.
    confirmQuestionTag(ctx, { questionId: 'q2', tagId: 'k1', decision: 'REJECT', guard: { expectedRevision: rev(ctx), reason: '误标' } });
    const afterReject = getKnowledgeTrend(ctx, { scope: scopeOf(['e1']), tagIds: ['k1'], studentId: 's1', minItems: 1, minExams: 1 });
    expect(afterReject.items[0].questionCount).toBe(1);
    confirmQuestionTag(ctx, { questionId: 'q2', tagId: 'k1', decision: 'CONFIRM', guard: { expectedRevision: rev(ctx) } });

    const tagCountBefore = Number((dbm.db.prepare('SELECT COUNT(*) AS n FROM tag').get() as Row).n);
    expect(() => confirmQuestionTag(ctx, { questionId: 'q1', tagId: 'never-exists-tag', decision: 'CONFIRM', guard: { expectedRevision: rev(ctx) } })).toThrowError(expect.objectContaining({ code: 'NOT_FOUND' }));
    expect(Number((dbm.db.prepare('SELECT COUNT(*) AS n FROM tag').get() as Row).n)).toBe(tagCountBefore);

    // Add k2 CONFIRMED on q1 so q1 belongs to both k1 and k2 (overlap), while q2 belongs only to k1.
    mapQuestionTags(ctx, { questionId: 'q1', tagIds: ['k2'], status: 'CONFIRMED', origin: 'MANUAL', role: 'SECONDARY', guard: { expectedRevision: rev(ctx) } });
    const trend = getKnowledgeTrend(ctx, { scope: scopeOf(['e1']), tagIds: ['k1', 'k2'], studentId: 's1', minItems: 1, minExams: 1 });
    expect(trend.items.find((i: Row) => i.tagId === 'k1')).toMatchObject({ questionCount: 2, examCount: 1, sampleInsufficient: false, statusLabel: '得分表现（非掌握概率）' });
    expect(trend.items.find((i: Row) => i.tagId === 'k2').questionCount).toBe(1);
    expect(trend.overlap.overlapQuestionCount).toBe(1);
    expect(trend.overlapWarning).toContain('不可跨标签累加失分');
    expect(trend.sumAcrossTagsIsMeaningful).toBe(false);
    // s1 losses: q1 loss 1 point (10000U), q2 loss 2 points (20000U). Total deduplicated = 30000U, sum of tag losses = 40000U.
    expect(trend.totalLossU).toBe(30000);
    expect(trend.items.reduce((s: number, it: Row) => s + it.lossU, 0)).toBe(40000);

    const lowSample = getKnowledgeTrend(ctx, { scope: scopeOf(['e1']), tagIds: ['k2'], studentId: 's1', minItems: 5, minExams: 2 });
    expect(lowSample.items[0].sampleInsufficient).toBe(true);
    expect(lowSample.items[0].statusLabel).toBe('待验证（样本不足）');
  });

  it('question text and curriculum preview/commit: validation, diff, cycle rejection, new taxonomy version keeps old tags/mappings unchanged', () => {
    const { ctx, dbm } = openDb();
    seedCore(ctx);
    const ts = nowIso();
    for (const [id, eid] of [['att1', 'e1'], ['att2', 'e2']]) {
      dbm.db.prepare("INSERT INTO exam_attachment(id,exam_id,exam_subject_id,object_hash,kind,created_at,updated_at,revision) VALUES(?,?,?,?,?,?,?,0)").run(id, eid, null, 'a'.repeat(64), 'PAPER', ts, ts);
    }
    const saved = saveQuestionText(ctx, { questionId: 'q1', excerpt: '已知函数 f(x)=x^2，求导数。', answerExcerpt: "f'(x)=2x", sourceAttachmentId: 'att1', locator: 'P2-Q1', status: 'CONFIRMED', guard: { expectedRevision: rev(ctx), reason: '录入题干' } });
    expect(saved.item).toMatchObject({ excerpt: '已知函数 f(x)=x^2，求导数。', answerExcerpt: "f'(x)=2x", status: 'CONFIRMED' });
    saveQuestionText(ctx, { questionId: 'q1', answerExcerpt: 'updated answer', guard: { expectedRevision: rev(ctx), reason: '修改答案片段' } });
    expect(getQuestionText(ctx, { questionId: 'q1' })).toMatchObject({ excerpt: '已知函数 f(x)=x^2，求导数。', answerExcerpt: 'updated answer' });
    expect(() => saveQuestionText(ctx, { questionId: 'q1', sourceAttachmentId: 'att2', guard: { expectedRevision: rev(ctx) } })).toThrowError(expect.objectContaining({ code: 'INVALID_ARGUMENT' }));
    expect(() => saveQuestionText(ctx, { questionId: 'q1', excerpt: 'x'.repeat(20001), guard: { expectedRevision: rev(ctx) } })).toThrowError(expect.objectContaining({ code: 'INVALID_ARGUMENT' }));

    const oldK1 = dbm.db.prepare("SELECT * FROM tag WHERE id IN ('k1','k2') ORDER BY id").all();
    const oldQTags = dbm.db.prepare('SELECT * FROM question_tag ORDER BY id').all();

    const preview = previewCurriculumImport(ctx, {
      subjectCode: 'math', namespace: 'KNOWLEDGE', version: '2026.1', sourceLabel: '教师合成课程标准测试资料',
      tree: [
        { code: 'ROOT', label: '数与代数' },
        { code: 'FN', label: '函数基础', parentCode: 'ROOT' },
        { code: 'DER', label: '导数初步', parentCode: 'ROOT' }
      ]
    });
    expect(preview.valid).toBe(true);
    expect(preview.errors).toEqual([]);
    expect(preview.taxonomyVersion).toBe('2026.1');
    expect(preview.diff.addedCodes.sort()).toEqual(['DER', 'FN', 'ROOT']);
    expect(preview.diff.removedCodes.sort()).toEqual(['func', 'geo']);

    const cyclic = previewCurriculumImport(ctx, {
      subjectCode: 'math', version: 'bad-cycle', sourceLabel: '合成测试',
      tree: [{ code: 'A', label: 'A', parentCode: 'B' }, { code: 'B', label: 'B', parentCode: 'A' }]
    });
    expect(cyclic.valid).toBe(false);
    expect(cyclic.errors.join(' ')).toMatch(/循环/);
    expect(() => commitCurriculumImport(ctx, { previewToken: cyclic.previewToken, guard: { expectedRevision: rev(ctx), reason: '不应提交' } })).toThrowError(expect.objectContaining({ code: 'INVALID_ARGUMENT' }));

    const committed = commitCurriculumImport(ctx, { previewToken: preview.previewToken, mode: 'CREATE_TAGS_DRAFT', guard: { expectedRevision: rev(ctx), reason: '导入合成课程标准新版本' } });
    expect(committed).toMatchObject({ createdCount: 3, taxonomyVersion: '2026.1' });
    expect(committed.tagIds).toHaveLength(3);
    const pkg = dbm.db.prepare('SELECT * FROM curriculum_package WHERE id=?').get(committed.packageId) as Row;
    expect(pkg.source_label).toBe('教师合成课程标准测试资料');
    expect(JSON.parse(pkg.tree_json)).toHaveLength(3);
    const newTags = dbm.db.prepare("SELECT * FROM tag WHERE subject_code='math' AND namespace='KNOWLEDGE' AND taxonomy_version='2026.1'").all() as Row[];
    expect(newTags).toHaveLength(3);
    const rootTag = newTags.find((t) => t.code === 'ROOT')!;
    expect(newTags.filter((t) => t.code !== 'ROOT').every((t) => t.parent_id === rootTag.id)).toBe(true);

    // Old version tags and every question_tag mapping are completely untouched.
    expect(dbm.db.prepare("SELECT * FROM tag WHERE id IN ('k1','k2') ORDER BY id").all()).toEqual(oldK1);
    expect(dbm.db.prepare('SELECT * FROM question_tag ORDER BY id').all()).toEqual(oldQTags);

    // Token/revision binding: preview then unrelated write invalidates CREATE_TAGS_DRAFT preview token.
    const preview2 = previewCurriculumImport(ctx, { subjectCode: 'math', version: '2026.2', sourceLabel: '测试', tree: [{ code: 'NEWX', label: '新课' }] });
    upsertTag(ctx, { data: { subjectCode: 'math', namespace: 'KNOWLEDGE', code: 'unrelated', label: '其他' }, guard: { expectedRevision: rev(ctx) } });
    expect(() => commitCurriculumImport(ctx, { previewToken: preview2.previewToken, guard: { expectedRevision: rev(ctx), reason: '过期预览提交' } })).toThrowError(expect.objectContaining({ code: 'STALE_REVISION' }));
    expect(AppError).toBeDefined();
  });
});
