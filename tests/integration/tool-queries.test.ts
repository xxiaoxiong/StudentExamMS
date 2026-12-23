import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DatabaseManager } from '@service/database/connection';
import { RevisionQueryCache } from '@service/database/revision';
import type { ServiceContext } from '@service/application/context';
import { executeDomainToolQuery, normalizeToolName, type ToolQueryInjected } from '@service/application/tool-queries';
import { compareExams, getAttentionList, getClassStats } from '@service/application/analysis';
import { getQuestionAnalysis } from '@service/application/questions';
import { confirmQuestionTag } from '@service/application/knowledge';
import { nowIso } from '@shared/contracts/common';

type Row = Record<string, any>;
let tmp = '';
const managers: DatabaseManager[] = [];
beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'st-tool-int-')); });
afterEach(() => {
  for (const m of managers.splice(0)) { try { m.close(); } catch { /* ignore */ } }
  for (let i = 0; i < 5; i++) {
    try { fs.rmSync(tmp, { recursive: true, force: true }); break; } catch { /* Windows retry */ }
  }
});

function open(): { ctx: ServiceContext; dbm: DatabaseManager } {
  const dbm = new DatabaseManager(path.join(tmp, 'tool.sqlite'), 'ws-test');
  managers.push(dbm);
  return { ctx: { dbm, workspaceDir: tmp, cache: new RevisionQueryCache() }, dbm };
}

// Complete synthetic seed with source_ref created before metric_population.
function seedAll(ctx: ServiceContext): void {
  const db = ctx.dbm.db;
  const ts = nowIso();
  runSql(db, 'INSERT INTO source_ref(id,source_kind,locator_json,created_at,updated_at,revision) VALUES(?,?,?,?,?,0)', 'sr', 'MANUAL', '{}', ts, ts);
  seedInner(ctx, ts);
}

function runSql(db: DatabaseManager['db'], sql: string, ...p: unknown[]): void {
  try { db.prepare(sql).run(...p); } catch (e) { throw new Error(`tool seed SQL failed: ${sql} :: ${(e as Error).message}`); }
}

function seedInner(ctx: ServiceContext, ts: string): void {
  const db = ctx.dbm.db;
  const run = (sql: string, ...p: unknown[]) => runSql(db, sql, ...p);
  for (const [code, name] of [['math', '数学'], ['chinese', '语文']]) {
    run('INSERT INTO subject(id,code,display_name,group_name,is_active,created_at,updated_at,revision) VALUES(?,?,?,?,1,?,?,0)', `sub_${code}`, code, name, '统考', ts, ts);
  }
  for (const [id, code, name] of [['c1', '1', '1班'], ['c2', '2', '2班']]) {
    run('INSERT INTO class(id,school_name,academic_year,grade,class_code,name,status,created_at,updated_at,revision) VALUES(?,?,?,?,?,?,?,?,?,0)', id, '测试中学', '2025', '高一', code, name, 'ACTIVE', ts, ts);
  }
  const students: Array<[string, string, string]> = [];
  for (let i = 1; i <= 10; i++) students.push([`st${String(i).padStart(2, '0')}`, `学生${String(i).padStart(2, '0')}`, 'c1']);
  students.push(['stB', '他班学生', 'c2'], ['stTransfer', '转班学生', 'c1']);
  for (const [id, name] of students) run('INSERT INTO student(id,display_name,status,created_at,updated_at,revision) VALUES(?,?,?,?,?,0)', id, name, 'ACTIVE', ts, ts);
  for (const [id, cid] of students.map(([s, , c]) => [s, c])) {
    run('INSERT INTO class_membership(id,student_id,class_id,from_date,to_date,status,created_at,updated_at,revision) VALUES(?,?,?,?,?,?,?,?,0)', `cm_${id}`, id, cid, '2025-09-01', null, 'ACTIVE', ts, ts);
  }

  for (const [id, name, date] of [['e1', '第一次考试', '2026-03-01'], ['e2', '第二次考试', '2026-04-01'], ['e3', '第三次考试', '2026-05-01']]) {
    run('INSERT INTO exam(id,name,exam_date,exam_type,status,created_at,updated_at,revision) VALUES(?,?,?,?,?,?,?,0)', id, name, date, 'EXAM', 'ACTIVE', ts, ts);
    run('INSERT INTO exam_cohort(id,exam_id,scope_type,scope_label,population_key,stream,selection_group,created_at,updated_at,revision) VALUES(?,?,?,?,?,?,?,?,?,0)', `co_s_${id}`, id, 'SCHOOL', '全校物理组', `${id}:school`, 'physics', 'physics', ts, ts);
    run('INSERT INTO exam_cohort(id,exam_id,scope_type,scope_label,population_key,created_at,updated_at,revision) VALUES(?,?,?,?,?,?,?,0)', `co_d_${id}`, id, 'DISTRICT', '全区', `${id}:district`, ts, ts);
    run('INSERT INTO exam_subject(id,exam_id,subject_code,max_raw_u,status,created_at,updated_at,revision) VALUES(?,?,?,?,?,?,?,0)', `es_m_${id}`, id, 'math', 1500000, 'ACTIVE', ts, ts);
    run('INSERT INTO score_metric(id,exam_id,exam_subject_id,metric_code,kind,score_basis,max_u,display_name,created_at,updated_at,revision) VALUES(?,?,?,?,?,?,?,?,?,?,0)', `m_math_${id}`, id, `es_m_${id}`, 'subject:math:raw', 'SUBJECT', 'RAW', 1500000, '数学', ts, ts);
    run('INSERT INTO metric_population(id,metric_id,cohort_id,valid_count,count_basis,source_ref_id,created_at,updated_at,revision) VALUES(?,?,?,?,?,?,?,?,0)', `mp_s_${id}`, `m_math_${id}`, `co_s_${id}`, 200, 'SOURCE', 'sr', ts, ts);
  }

  const addP = (e: string, s: string, cid: string, state = 'PARTICIPATING') => run('INSERT INTO participant(id,exam_id,student_id,historical_class_id,participation_state,source_ref_id,created_at,updated_at,revision) VALUES(?,?,?,?,?,?,?,?,0)', `p_${e}_${s}`, e, s, cid, state, 'sr', ts, ts);
  const addS = (e: string, s: string, pts: number | null, status = 'VALID', quality = 'VERIFIED') => {
    run('INSERT INTO score_fact(id,participant_id,metric_id,points_u,value_status,quality,source_ref_id,origin,active,created_at,updated_at,revision) VALUES(?,?,?,?,?,?,?,?,1,?,?,0)', `sf_${e}_${s}`, `p_${e}_${s}`, `m_math_${e}`, pts, status, quality, 'sr', 'IMPORTED', ts, ts);
    return `sf_${e}_${s}`;
  };
  const addR = (e: string, sf: string, rank: number | null, scope = 's') => {
    run('INSERT INTO rank_fact(id,score_fact_id,cohort_id,rank_value,status,origin,source_ref_id,active,created_at,updated_at,revision) VALUES(?,?,?,?,?,?,?,1,?,?,0)', `rf_${sf}_${scope}`, sf, `co_${scope}_${e}`, rank, rank === null ? 'MISSING' : 'VALID', 'SOURCE', 'sr', ts, ts);
  };

  const baseRanks: Record<string, number> = { st01: 100, st02: 90, st03: 80, st04: 70, st05: 60, st06: 55, st07: 40 };
  for (let i = 1; i <= 10; i++) {
    const s = `st${String(i).padStart(2, '0')}`;
    addP('e1', s, 'c1'); addP('e2', s, 'c1');
    if (s === 'st08') { const f = addS('e1', s, null, 'ABSENT'); void f; }
    else if (s === 'st09') { addS('e1', s, null, 'NOT_SELECTED'); }
    else if (s === 'st10') { const f = addS('e1', s, 0); addR('e1', f, 90); } // true zero baseline
    else { const f = addS('e1', s, (baseRanks[s] || 50) * 10000); addR('e1', f, baseRanks[s]); }
  }
  // st01 also has district rank so RANK trend without rankScope is ambiguous across two rank scopes.
  addR('e1', 'sf_e1_st01', 300, 'd');

  const curRanks: Record<string, number> = { st01: 50, st02: 50, st03: 50, st04: 50, st05: 50, st06: 45, st07: 70 }; // st07 delta -30 DECLINE; st07 rank drop 40->70 =30 for attention
  for (let i = 1; i <= 10; i++) {
    const s = `st${String(i).padStart(2, '0')}`;
    if (s === 'st10') continue; // missing score_fact in e2 -> missing row
    const pts = s === 'st08' ? 700000 : s === 'st09' ? 650000 : (140 - (curRanks[s] || 50)) * 10000;
    const f = addS('e2', s, s === 'st08' || s === 'st09' ? (s === 'st08' ? 700000 : null) : pts, s === 'st08' ? 'VALID' : s === 'st09' ? 'NOT_SELECTED' : 'VALID');
    if (curRanks[s]) addR('e2', f, curRanks[s]);
  }

  // stB only in c2; stTransfer was in c2 in e1 and moved to c1 in e2.
  addP('e1', 'stB', 'c2'); const fb1 = addS('e1', 'stB', 900000); addR('e1', fb1, 20);
  addP('e2', 'stB', 'c2'); const fb2 = addS('e2', 'stB', 850000); addR('e2', fb2, 30);
  addP('e1', 'stTransfer', 'c2'); addS('e1', 'stTransfer', 600000);
  addP('e2', 'stTransfer', 'c1'); addS('e2', 'stTransfer', 650000);

  // School source mean for e1 math.
  run('INSERT INTO group_metric(id,exam_id,metric_id,cohort_id,metric_kind,value_num,unit,valid_count,threshold_json,natural_key,source_ref_id,active,created_at,updated_at,revision) VALUES(?,?,?,?,?,?,?,?,?,?,?,1,?,?,0)', 'gm_s1', 'e1', 'm_math_e1', 'co_s_e1', 'MEAN', 600000, 'point_u', 200, '{}', 'gm_s1_key', 'sr', ts, ts);

  // Confirmed objective tag and leaf questions on e1 (AT-16) and e2 (type trend).
  run('INSERT INTO tag(id,subject_code,namespace,code,label,parent_id,taxonomy_version,active,created_at,updated_at,revision) VALUES(?,?,?,?,?,NULL,?,1,?,?,0)', 'tagObj', 'math', 'QUESTION_TYPE', 'objective', '客观题', '1', ts, ts);
  const addQ = (qid: string, e: string, code: string, maxU: number) => {
    run('INSERT INTO question(id,exam_subject_id,external_code,display_number,node_kind,section_key,max_u,count_in_total,display_order,source_ref_id,active,created_at,updated_at,revision) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)', qid, `es_m_${e}`, code, code, 'LEAF', 'objective', maxU, 1, code === '1' ? 1 : 2, 'sr', 1, ts, ts, 0);
    run('INSERT INTO question_tag(id,question_id,tag_id,role,status,origin,active,created_at,updated_at,revision) VALUES(?,?,?,?,?,?,1,?,?,0)', `qt_${qid}`, qid, 'tagObj', 'PRIMARY', 'CONFIRMED', 'MANUAL', ts, ts);
  };
  const qs = (e: string, s: string, qid: string, pts: number | null, status = 'VALID') => run('INSERT INTO question_score(id,participant_id,question_id,points_u,status,origin,quality,source_ref_id,active,created_at,updated_at,revision) VALUES(?,?,?,?,?,?,?,?,1,?,?,0)', `qs_${e}_${s}_${qid}`, `p_${e}_${s}`, qid, pts, status, 'IMPORTED', 'VERIFIED', 'sr', ts, ts);
  addQ('q11', 'e1', '1', 20000); addQ('q12', 'e1', '2', 30000);
  const qSets: Record<string, [number | null, number | null, string]> = {
    st01: [10000, 10000, 'VALID'], st02: [20000, 10000, 'VALID'], st03: [0, 0, 'VALID'],
    st04: [20000, 20000, 'VALID'], st05: [10000, 20000, 'VALID'], st06: [null, null, 'ABSENT'], st07: [null, null, 'NOT_SELECTED']
  };
  for (const [s, [a, b, st]] of Object.entries(qSets)) { qs('e1', s, 'q11', a, st); qs('e1', s, 'q12', b, st); }
  addQ('q21', 'e2', '1', 20000); addQ('q22', 'e2', '2', 30000);
  qs('e2', 'st01', 'q21', 20000); qs('e2', 'st01', 'q22', 25000);

  // Knowledge tag initially only PROPOSED.
  run('INSERT INTO tag(id,subject_code,namespace,code,label,parent_id,taxonomy_version,active,created_at,updated_at,revision) VALUES(?,?,?,?,?,NULL,?,1,?,?,0)', 'kTag', 'math', 'KNOWLEDGE', 'kp1', '一元二次函数', '1', ts, ts);
  run('INSERT INTO question_tag(id,question_id,tag_id,role,status,origin,active,created_at,updated_at,revision) VALUES(?,?,?,?,?,?,1,?,?,0)', 'qk_prop', 'q11', 'kTag', 'SECONDARY', 'PROPOSED', 'AI', ts, ts);

  // Configured attention rule bound to math school rank so get_attention_signals is deterministic.
  const rules = [{ id: 'rule-school-rank', name: '数学校排名下降', enabled: true, metricFamily: 'RANK', baselineSelector: 'PREVIOUS_COMPARABLE', threshold: 15, direction: 'DECLINE', minComparables: 2, requireComparable: true, rankScope: 'SCHOOL', subjectCode: 'math' }];
  run("INSERT INTO app_setting(key,value_json,revision,created_at,updated_at) VALUES('attention.rules',?,0,?,?)", JSON.stringify(rules), ts, ts);

  // Formal followup + entry with sensitive text markers.
  run('INSERT INTO followup(id,student_id,class_id,exam_id,metric_ref,reason,evidence_ref_json,target_json,owner_label,state,created_at,updated_at,revision) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,0)', 'fu1', 'st01', 'c1', 'e1', 'subject:math:raw', 'TOP_SECRET_PERSONAL_REASON_绝密谈话内容', '[]', '{"targetScore":120,"direction":"UP","reviewExamId":"e2","noteText":"this is private free text"}', '班主任', 'OPEN', ts, ts);
  run('INSERT INTO followup_entry(id,followup_id,entry_date,kind,text,comparison_ref_json,author_label,created_at,updated_at,revision) VALUES(?,?,?,?,?,?,?,?,?,0)', 'fe1', 'fu1', '2026-03-05', 'OBSERVATION', 'ENTRY_SECRET_TEXT_家庭情况隐私', '{}', '班主任', ts, ts);
}

function injected(ctx: ServiceContext, over: Partial<ToolQueryInjected> = {}): ToolQueryInjected {
  return { workspaceId: 'ws-test', allowCrossClass: true, dataRevision: ctx.dbm.getDataRevision(), maxRows: 100, ...over };
}

describe('executeDomainToolQuery shared service contract, security and golden queries', () => {
  it('normalizeToolName supports 13 canonical names, task short aliases and P1 pass-through', () => {
    const pairs: Array<[string, string]> = [
      ['resolve_entities', 'resolve_entities'], ['exam_catalog', 'get_exam_catalog'], ['student_profile', 'get_student_profile'],
      ['student_trend', 'get_student_trend'], ['compare_exams', 'compare_exams'], ['class_statistics', 'get_class_statistics'],
      ['compare_cohorts', 'compare_cohorts'], ['question_analysis', 'get_question_analysis'], ['type_trend', 'get_type_trend'],
      ['attention_signals', 'get_attention_signals'], ['followup_summary', 'get_followup_summary'], ['data_quality', 'get_data_quality'],
      ['evidence_details', 'get_evidence_details']
    ];
    for (const [alias, canonical] of pairs) {
      expect(normalizeToolName(alias)).toBe(canonical);
      expect(normalizeToolName(canonical)).toBe(canonical);
    }
    expect(normalizeToolName('get_knowledge_trend')).toBe('get_knowledge_trend');
    expect(normalizeToolName('get_question_heatmap')).toBe('get_question_heatmap');
    expect(normalizeToolName('not_a_tool')).toBe('');
    expect(normalizeToolName('select_sql')).toBe('');
  });

  it('all 13 tools work by short alias and canonical name, return expected egressClass/totalCount/dataRevision and never mutate DB', async () => {
    const { ctx } = open();
    seedAll(ctx);
    const cases: Array<{ short: string; canonical: string; args: Row; egress: string }> = [
      { short: 'resolve_entities', canonical: 'resolve_entities', args: { entityKind: 'student', queryAlias: '学生01' }, egress: 'LOCAL_ONLY' },
      { short: 'exam_catalog', canonical: 'get_exam_catalog', args: { dateRange: { start: '2026-01-01', end: '2026-12-31' } }, egress: 'AGGREGATE' },
      { short: 'student_profile', canonical: 'get_student_profile', args: { studentId: 'st01', examId: 'e1' }, egress: 'INDIVIDUAL_DETAIL' },
      { short: 'student_trend', canonical: 'get_student_trend', args: { studentId: 'st01', metricKey: 'subject:math:raw:SCORE_RATE' }, egress: 'INDIVIDUAL_DETAIL' },
      { short: 'compare_exams', canonical: 'compare_exams', args: { baselineId: 'e1', currentId: 'e2', metricKey: 'RANK', rankingScope: 'SCHOOL', populationMode: 'COMMON_STUDENTS', sortDirection: 'IMPROVEMENT', limit: 5 }, egress: 'INDIVIDUAL_DETAIL' },
      { short: 'class_statistics', canonical: 'get_class_statistics', args: { classId: 'c1', examId: 'e1', metricKeys: ['subject:math:raw'] }, egress: 'AGGREGATE' },
      { short: 'compare_cohorts', canonical: 'compare_cohorts', args: { examId: 'e1', metricKey: 'subject:math:raw' }, egress: 'AGGREGATE' },
      { short: 'question_analysis', canonical: 'get_question_analysis', args: { examId: 'e1', subjectCode: 'math', classId: 'c1', typeTagId: 'tagObj' }, egress: 'AGGREGATE' },
      { short: 'type_trend', canonical: 'get_type_trend', args: { studentId: 'st01', subjectCode: 'math', typeRef: 'objective' }, egress: 'INDIVIDUAL_DETAIL' },
      { short: 'attention_signals', canonical: 'get_attention_signals', args: { classId: 'c1', examId: 'e2', ruleId: 'rule-school-rank' }, egress: 'INDIVIDUAL_DETAIL' },
      { short: 'followup_summary', canonical: 'get_followup_summary', args: { studentId: 'st01' }, egress: 'INDIVIDUAL_DETAIL' },
      { short: 'data_quality', canonical: 'get_data_quality', args: { examId: 'e1' }, egress: 'AGGREGATE' },
      { short: 'evidence_details', canonical: 'get_evidence_details', args: { evidenceIds: ['ev_x'] }, egress: 'LOCAL_ONLY' }
    ];
    const revBefore = ctx.dbm.getDataRevision();
    for (const c of cases) {
      const byShort = await executeDomainToolQuery(ctx, c.short, c.args, injected(ctx));
      const byCanonical = await executeDomainToolQuery(ctx, c.canonical, c.args, injected(ctx));
      expect(byShort.rows).toEqual(byCanonical.rows);
      expect(byShort.totalCount).toBe(byCanonical.totalCount);
      expect(byShort.dataRevision).toBe(revBefore);
      expect(byShort.egressClass).toBe(c.egress);
      expect(Array.isArray(byShort.rows)).toBe(true);
      expect(Array.isArray(byShort.warnings)).toBe(true);
      // 13 tools on seeded data: only evidence_details intentionally returns NO_DATA (handled by Main).
      if (c.canonical !== 'get_evidence_details') expect(byShort.state, c.canonical).not.toBe('NO_DATA');
    }
    expect(ctx.dbm.getDataRevision()).toBe(revBefore); // strictly read-only
    expect((ctx.dbm.db.pragma('foreign_key_check') as unknown[])).toEqual([]);
  });

  it('compare_exams top-N matches full UI pool sorted before slice, includes only COMPARABLE and flags boundary ties', async () => {
    const { ctx } = open();
    seedAll(ctx);
    const res = await executeDomainToolQuery(ctx, 'compare_exams', {
      baselineId: 'e1', currentId: 'e2', metricKey: 'RANK', rankingScope: 'SCHOOL',
      populationMode: 'COMMON_STUDENTS', sortDirection: 'IMPROVEMENT', limit: 5
    }, injected(ctx));
    expect(res.state).toBe('OK');
    expect(res.totalCount).toBe(8); // 8 COMPARABLE candidates (st01..st07 + stB; 4 ABSENT/NOT_SELECTED/missing excluded)
    expect(res.rows.map((r) => r.studentId)).toEqual(['st01', 'st02', 'st03', 'st04', 'st05']);
    expect(res.rows.map((r) => r.delta)).toEqual([50, 40, 30, 20, 10]);
    expect(res.rows.every((r) => r.comparability === 'COMPARABLE')).toBe(true);
    expect(res.summary?.boundaryTie).toBe(true);
    expect(res.summary?.excludedNotComparableCount).toBe(4);
    expect(res.warnings.join(' ')).toContain('并列');

    const ui = compareExams(ctx, {
      baselineExamId: 'e1', currentExamId: 'e2',
      scope: { examIds: ['e1', 'e2'], populationMode: 'COMMON_STUDENTS', cohort: { scopeType: 'SCHOOL' } },
      metricKeys: ['RANK'], rankScope: 'SCHOOL', sort: 'delta_desc', page: 1, pageSize: 200
    });
    const uiComparable = ui.items.filter((r) => r.metrics['RANK'].comparability === 'COMPARABLE');
    expect(uiComparable.slice(0, 5).map((r) => r.studentId)).toEqual(res.rows.map((r) => r.studentId));

    const decline = await executeDomainToolQuery(ctx, 'compare_exams', {
      baselineId: 'e1', currentId: 'e2', metricKey: 'RANK', rankingScope: 'SCHOOL',
      populationMode: 'COMMON_STUDENTS', sortDirection: 'DECLINE', limit: 5
    }, injected(ctx));
    expect(decline.rows[0].studentId).toBe('st07');
    expect(decline.rows[0].direction).toBe('DECLINE');
    expect(decline.rows.every((r) => r.comparability === 'COMPARABLE')).toBe(true);
  });

  it('AT-16 get_question_analysis threshold summary matches UI service and hand count and reacts to threshold parameter', async () => {
    const { ctx } = open();
    seedAll(ctx);
    const r3 = await executeDomainToolQuery(ctx, 'get_question_analysis', { examId: 'e1', subjectCode: 'math', classId: 'c1', typeRef: 'objective', threshold: 3, limit: 100 }, injected(ctx));
    expect(r3.egressClass).toBe('INDIVIDUAL_DETAIL');
    expect(r3.summary).toMatchObject({ belowCount: 2, validStudentCount: 5, atOrAboveCount: 3, thresholdPoints: 3, questionCount: 2 });
    expect(r3.summary?.excludedNoDataCount).toBe(5); // class c1 e1 has 10 participants; 5 have valid subset facts
    expect(r3.rows.filter((r) => r.belowThreshold).map((r) => r.studentId).sort()).toEqual(['st01', 'st03']);
    const ui3 = getQuestionAnalysis(ctx, { examId: 'e1', subjectCode: 'math', classId: 'c1', typeCode: 'objective', studentAggregateThresholdU: 30000 });
    expect(r3.summary?.belowCount).toBe(ui3.studentThresholdSummary.belowCount);

    const r4 = await executeDomainToolQuery(ctx, 'get_question_analysis', { examId: 'e1', subjectCode: 'math', classId: 'c1', typeRef: 'objective', threshold: 4, limit: 100 }, injected(ctx));
    expect(r4.summary?.belowCount).toBe(4); // sums 2,3,0,4,3 -> four strictly <4

    // Aggregate-only call without threshold/studentId has AGGREGATE egress and no studentId rows.
    const agg = await executeDomainToolQuery(ctx, 'get_question_analysis', { examId: 'e1', subjectCode: 'math', classId: 'c1' }, injected(ctx));
    expect(agg.egressClass).toBe('AGGREGATE');
    expect(agg.rows.every((r) => !('studentId' in r))).toBe(true);
    expect(agg.rows.find((r) => r.questionId === 'q11')).toMatchObject({ validCount: 5 });
  });

  it('student trend RANK_SCOPE_REQUIRED, class statistics match UI, cohort and knowledge no-data honesty', async () => {
    const { ctx } = open();
    seedAll(ctx);
    await expect(executeDomainToolQuery(ctx, 'get_student_trend', { studentId: 'st01', metricKey: 'RANK' }, injected(ctx))).rejects.toMatchObject({ code: 'INVALID_ARGUMENT', message: expect.stringMatching(/^RANK_SCOPE_REQUIRED:/) });
    const tr = await executeDomainToolQuery(ctx, 'get_student_trend', { studentId: 'st01', metricKey: 'RANK', rankScope: 'SCHOOL' }, injected(ctx));
    expect(tr.rows[0].rank).toBe(100);

    const cls = await executeDomainToolQuery(ctx, 'get_class_statistics', { classId: 'c1', examId: 'e1', metricKeys: ['subject:math:raw'] }, injected(ctx));
    const uiCls = getClassStats(ctx, { scope: { examIds: ['e1'], classIds: ['c1'], populationMode: 'EXAM_PARTICIPANTS' }, metrics: ['subject:math:raw'] });
    expect(cls.rows[0].meanPoints).toBeCloseTo(uiCls.items[0].meanU! / 10000, 10);
    expect(cls.egressClass).toBe('AGGREGATE');

    const coh = await executeDomainToolQuery(ctx, 'compare_cohorts', { examId: 'e1', metricKey: 'subject:math:raw' }, injected(ctx));
    expect(coh.state).toBe('OK');
    expect(coh.rows.some((r) => r.classId === 'c1' && typeof r.gapPoints === 'number')).toBe(true);
    const noCoh = await executeDomainToolQuery(ctx, 'compare_cohorts', { examId: 'e3', metricKey: 'subject:math:raw' }, injected(ctx));
    expect(noCoh.state).toBe('NO_DATA');
    expect(noCoh.warnings.join(' ')).toContain('未生成横向对比');

    const noKnowledge = await executeDomainToolQuery(ctx, 'get_knowledge_trend', { knowledgeCodes: ['ghost-code'] }, injected(ctx));
    expect(noKnowledge.state).toBe('NO_DATA');
    expect(noKnowledge.warnings.join(' ')).toContain('暂无已确认知识点标签');

    // Known tag with only PROPOSED mapping also yields NO_DATA, then CONFIRMED yields real rate.
    const proposedOnly = await executeDomainToolQuery(ctx, 'get_knowledge_trend', { knowledgeCodes: ['kp1'], examIds: ['e1'] }, injected(ctx));
    expect(proposedOnly.state).toBe('NO_DATA');
    confirmQuestionTag(ctx, { questionId: 'q11', tagId: 'kTag', decision: 'CONFIRM', guard: { expectedRevision: ctx.dbm.getDataRevision(), reason: '确认知识点' } });
    const confirmed = await executeDomainToolQuery(ctx, 'get_knowledge_trend', { knowledgeCodes: ['kp1'], examIds: ['e1'], studentId: 'st01', minItems: 1, minExams: 1 }, injected(ctx));
    expect(confirmed.state).toBe('OK');
    expect(confirmed.rows[0]).toMatchObject({ tagCode: 'kp1', sampleInsufficient: false, statusLabel: '得分表现（非掌握概率）', overlapWarning: expect.any(String) });

    const typeMiss = await executeDomainToolQuery(ctx, 'get_type_trend', { subjectCode: 'math', typeRef: 'no-such-type' }, injected(ctx));
    expect(typeMiss.state).toBe('NO_DATA');
    expect(typeMiss.warnings.join(' ')).toContain('未找到对应已确认题型标签');
  });

  it('get_attention_signals supplies prior baseline exams and matches service total; followup_summary strips all free text secrets', async () => {
    const { ctx } = open();
    seedAll(ctx);
    const att = await executeDomainToolQuery(ctx, 'get_attention_signals', { classId: 'c1', examId: 'e2', ruleId: 'rule-school-rank', limit: 50 }, injected(ctx));
    const ui = getAttentionList(ctx, { scope: { examIds: ['e1', 'e2'], classIds: ['c1'], populationMode: 'EXAM_PARTICIPANTS' }, ruleIds: ['rule-school-rank'], pageSize: 50 });
    expect(att.totalCount).toBe(ui.total);
    expect(att.rows.length).toBe(ui.items.length);
    expect(att.rows.some((r) => r.studentId === 'st07')).toBe(true); // rank 40 -> 70 drop30 >=15, prior exam auto-supplied

    const fu = await executeDomainToolQuery(ctx, 'get_followup_summary', { studentId: 'st01' }, injected(ctx));
    const json = JSON.stringify(fu);
    expect(json).not.toContain('TOP_SECRET_PERSONAL_REASON');
    expect(json).not.toContain('ENTRY_SECRET_TEXT');
    expect(json).not.toContain('private free text');
    expect(json).not.toContain('reason"');
    expect(fu.rows[0]).toMatchObject({ studentId: 'st01', state: 'OPEN', examId: 'e1', targetNumbers: { targetScore: 120, direction: 'UP', reviewExamId: 'e2' } });

    const dq = await executeDomainToolQuery(ctx, 'get_data_quality', { examId: 'e1' }, injected(ctx));
    expect(dq.egressClass).toBe('AGGREGATE');
    expect(JSON.stringify(dq)).not.toContain('学生01');
    expect(dq.rows[0]).toMatchObject({ participantCount: expect.any(Number), absentCount: 1, zeroScoreCount: 1 });
  });

  it('enforces historical-class scope permissions (transferred student cannot bypass via current class), STALE_REVISION, maxRows clamp, strict keys and read-only safety', async () => {
    const { ctx, dbm } = open();
    seedAll(ctx);
    // stTransfer had historical_class_id=c2 in e1 and c1 in e2; membership now c1. Historical e1 must still be denied under allowed=[c1].
    const restricted = injected(ctx, { allowCrossClass: false, allowedClassIds: ['c1'] });
    await expect(executeDomainToolQuery(ctx, 'get_student_profile', { studentId: 'stTransfer', examId: 'e1' }, restricted)).rejects.toMatchObject({ code: 'NOT_AUTHORIZED' });
    const okCur = await executeDomainToolQuery(ctx, 'get_student_profile', { studentId: 'stTransfer', examId: 'e2' }, restricted);
    expect(okCur.state).toBe('OK');
    await expect(executeDomainToolQuery(ctx, 'get_student_profile', { studentId: 'stB', examId: 'e1' }, restricted)).rejects.toMatchObject({ code: 'NOT_AUTHORIZED' });
    await expect(executeDomainToolQuery(ctx, 'get_class_statistics', { classId: 'c2', examId: 'e1', metricKeys: ['subject:math:raw'] }, restricted)).rejects.toMatchObject({ code: 'NOT_AUTHORIZED' });

    // Unknown tool / extra SQL or path keys / workspace injection keys rejected; student table intact.
    const studentCount = Number((dbm.db.prepare('SELECT COUNT(*) AS n FROM student').get() as Row).n);
    await expect(executeDomainToolQuery(ctx, 'unknown_drop_tool', {}, injected(ctx))).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    for (const badKey of ['whereSql', 'sql', '$where', 'filePath', 'workspaceId']) {
      await expect(executeDomainToolQuery(ctx, 'get_student_profile', { studentId: 'st01', [badKey]: 'DROP TABLE student' }, injected(ctx))).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    }
    await expect(executeDomainToolQuery(ctx, 'get_student_profile', { studentId: 'missing-student' }, injected(ctx))).rejects.toMatchObject({ code: 'NOT_FOUND' });
    await expect(executeDomainToolQuery(ctx, 'compare_exams', { baselineId: 'e1', currentId: 'e1', metricKey: 'RANK' }, injected(ctx))).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    expect(Number((dbm.db.prepare('SELECT COUNT(*) AS n FROM student').get() as Row).n)).toBe(studentCount);

    // maxRows clamped to [1,100]: seed 120 extra exams and request maxRows=999 -> at most 100 rows.
    const ts = nowIso();
    const ins = dbm.db.prepare('INSERT INTO exam(id,name,exam_date,exam_type,status,created_at,updated_at,revision) VALUES(?,?,?,?,?,?,?,0)');
    for (let i = 0; i < 120; i++) ins.run(`bulk_e_${i}`, `批量考试${i}`, '2026-06-01', 'EXAM', 'ACTIVE', ts, ts);
    const many = await executeDomainToolQuery(ctx, 'get_exam_catalog', { limit: 200 }, injected(ctx, { maxRows: 999 }));
    expect(many.rows.length).toBeLessThanOrEqual(100);
    expect(many.rows.length).toBe(100);
    expect(many.totalCount).toBe(123);
    const one = await executeDomainToolQuery(ctx, 'get_exam_catalog', {}, injected(ctx, { maxRows: 0 }));
    expect(one.rows.length).toBe(1);
    // args.limit cannot exceed maxRows either.
    const lim = await executeDomainToolQuery(ctx, 'compare_exams', { baselineId: 'e1', currentId: 'e2', metricKey: 'RANK', rankingScope: 'SCHOOL', sortDirection: 'IMPROVEMENT', limit: 50 }, injected(ctx, { maxRows: 3 }));
    expect(lim.rows.length).toBeLessThanOrEqual(3);

    // STALE_REVISION thrown when workspace revision differs from injected snapshot.
    const snap = ctx.dbm.getDataRevision();
    dbm.transact(snap, 'MANUAL', 'advance revision for stale test', (tx) => {
      tx.db.prepare("UPDATE app_setting SET value_json=value_json, revision=revision+1, updated_at=? WHERE key='attention.rules'").run(nowIso());
      tx.record({ entityType: 'app_setting', entityId: 'attention.rules', operation: 'UPDATE', before: {}, after: {} });
      return 1;
    });
    await expect(executeDomainToolQuery(ctx, 'get_exam_catalog', {}, injected(ctx, { dataRevision: snap }))).rejects.toMatchObject({ code: 'STALE_REVISION' });
  });
});
