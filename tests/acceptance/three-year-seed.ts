import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import type Database from 'better-sqlite3';
import { SUBJECT_DEFAULTS } from '@shared/contracts/domain';

// 3 academic years (2024-09 ~ 2027-06), 10 exams per academic year = 30 exams,
// 60 students x 6 subjects x 40 leaf questions = 432,000 question_score rows.
// 100% SYNTHETIC data, no real personal data.

type Db = InstanceType<typeof Database>;

const MARKER = 'SYNTHETIC_THREE_YEAR_AT21';
const SEED_TS = '2027-06-21T08:00:00.000Z';

const pad2 = (n: number) => String(n).padStart(2, '0');
const pad3 = (n: number) => String(n).padStart(3, '0');

const SUBJECTS = ['chinese', 'math', 'english', 'politics', 'history', 'geography'].map((code) => {
  const s = SUBJECT_DEFAULTS.find((x) => x.code === code)!;
  const maxPoints = s.maxU / 10000;
  const questionMaxPoints = maxPoints === 150
    ? [...Array(10).fill(4), ...Array(20).fill(3), ...Array(10).fill(5)]
    : [...Array(20).fill(2), ...Array(20).fill(3)];
  return { code: s.code, displayName: s.displayName, group: s.group, maxPoints, maxU: s.maxU, questionMaxPoints };
});

const EXAM_DATES: string[] = [];
for (const startYear of [2024, 2025, 2026]) {
  for (const m of [9, 10, 11, 12, 1, 2, 3, 4, 5, 6]) {
    const y = m >= 9 ? startYear : startYear + 1;
    EXAM_DATES.push(`${y}-${pad2(m)}-20`);
  }
}
const EXAM_TERMS = ['2024-2025', '2025-2026', '2026-2027'];

function hash01(a: number, b: number, c: number): number {
  let h = Math.imul(a + 1, 73856093) ^ Math.imul(b + 1, 19349663) ^ Math.imul(c + 1, 83492791);
  h ^= h >>> 13;
  h = Math.imul(h, 1274126177);
  h ^= h >>> 16;
  return (h >>> 0) / 4294967296;
}

function subjectStatus(s: number, e: number, subIdx: number): 'VALID' | 'ABSENT' | 'NOT_SELECTED' | 'NOT_SCANNED' {
  if (hash01(s, e, 777) < 0.012) return 'ABSENT';
  const u = hash01(s + 13, e + 29, subIdx * 31 + 5);
  if (u < 0.0085) return 'ABSENT';
  if (u < 0.0185) return 'NOT_SELECTED';
  if (u < 0.03) return 'NOT_SCANNED';
  return 'VALID';
}

function questionPointsU(s: number, e: number, subIdx: number, qIdx: number, maxPoints: number): number {
  const ability = 0.36 + (s / 59) * 0.44 + e * 0.0012 + (subIdx < 3 ? 0.02 : -0.02);
  const noise = (hash01(s + 101, e * 97 + qIdx * 7 + 3, subIdx * 13 + 11) - 0.5) * 0.34;
  const special = hash01(s + 303, e * 53 + qIdx, subIdx * 17 + 7);
  let ratio = ability + noise;
  if (special < 0.012) ratio = 0; // true zero scores exist in dataset
  let p = Math.round(ratio * maxPoints);
  if (special > 0.988) p = maxPoints;
  p = Math.max(0, Math.min(maxPoints, p));
  return p * 10000;
}

function colLetter(oneBased: number): string {
  let n = oneBased, out = '';
  while (n > 0) {
    const rem = (n - 1) % 26;
    out = String.fromCharCode(65 + rem) + out;
    n = Math.floor((n - 1) / 26);
  }
  return out;
}

export function seedThreeYearDatabase(db: Db, workspaceDir: string, workspaceId: string) {
  const STUDENT_IDS = Array.from({ length: 60 }, (_, i) => `st_${pad3(i + 1)}`);
  const EXAM_IDS = Array.from({ length: 30 }, (_, i) => `ex_${pad2(i + 1)}`);
  const CLASS_ID = 'cls_three_year_01';

  const esId = (e: number, code: string) => `es_${pad2(e + 1)}_${code}`;
  const metricId = (e: number, code: string) => `m_${pad2(e + 1)}_${code}`;
  const participantId = (e: number, s: number) => `p_${pad2(e + 1)}_${pad2(s + 1)}`;
  const questionId = (e: number, code: string, q: number) => `q_${pad2(e + 1)}_${code}_${pad2(q + 1)}`;
  const scoreFactId = (e: number, code: string, s: number) => `sf_${pad2(e + 1)}_${code}_${pad2(s + 1)}`;
  const batchId = (e: number, code: string) => `ib_${pad2(e + 1)}_${code}`;
  const importFileId = (e: number, code: string) => `if_${pad2(e + 1)}_${code}`;
  const subSourceRefId = (e: number, code: string) => `sr_sub_${pad2(e + 1)}_${code}`;
  const qSourceRefId = (e: number, code: string, q: number) => `sr_q_${pad2(e + 1)}_${code}_${pad2(q + 1)}`;
  const schoolCohortId = (e: number) => `co_school_${pad2(e + 1)}`;
  const classCohortId = (e: number) => `co_class_${pad2(e + 1)}`;

  const files: Array<{ sha256: string; sizeBytes: number; relativePath: string; examIdx: number; subIdx: number }> = [];
  for (let e = 0; e < 30; e++) {
    for (let sIdx = 0; sIdx < 6; sIdx++) {
      const sub = SUBJECTS[sIdx];
      const lines = [`# ${MARKER} exam=${EXAM_IDS[e]} subject=${sub.code} date=${EXAM_DATES[e]}`];
      for (let s = 0; s < 60; s++) {
        lines.push(`${STUDENT_IDS[s]},规模生${pad3(s + 1)},${sub.code},${s},${e},${Math.round(hash01(s, e, sIdx) * 10000)}`);
      }
      const buf = Buffer.from(lines.join('\r\n') + '\r\n', 'utf8');
      const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
      const relativePath = `objects/sha256/${sha256.slice(0, 2)}/${sha256}`;
      const absPath = path.join(workspaceDir, ...relativePath.split('/'));
      fs.mkdirSync(path.dirname(absPath), { recursive: true });
      fs.writeFileSync(absPath, buf);
      files.push({ sha256, sizeBytes: buf.length, relativePath, examIdx: e, subIdx: sIdx });
    }
  }

  const metaTx = db.transaction(() => {
    const insSubject = db.prepare('INSERT OR IGNORE INTO subject(id,code,display_name,group_name,is_active,created_at,updated_at,revision) VALUES(?,?,?,?,1,?,?,0)');
    for (const s of SUBJECTS) insSubject.run(`sub_${s.code}`, s.code, s.displayName, s.group, SEED_TS, SEED_TS);

    db.prepare('INSERT INTO "class"(id,school_name,academic_year,grade,class_code,name,selection_group,status,created_at,updated_at,revision) VALUES(?,?,?,?,?,?,?,?,?,?,0)')
      .run(CLASS_ID, '三年规模中学', '2024-2027', '高中', '01', '三年跟踪1班', '历政地', 'ACTIVE', SEED_TS, SEED_TS);

    const insStudent = db.prepare('INSERT INTO student(id,display_name,gender,status,merged_into_id,created_at,updated_at,revision) VALUES(?,?,?,? ,NULL,?,?,0)');
    const insMembership = db.prepare('INSERT INTO class_membership(id,student_id,class_id,from_date,to_date,status,is_primary,source_ref_id,created_at,updated_at,revision) VALUES(?,?,?,?,NULL,\'ACTIVE\',1,NULL,?,?,0)');
    for (let s = 0; s < 60; s++) {
      insStudent.run(STUDENT_IDS[s], `规模生${pad3(s + 1)}`, s % 2 === 0 ? 'F' : 'M', 'ACTIVE', SEED_TS, SEED_TS);
      insMembership.run(`cm_${pad3(s + 1)}`, STUDENT_IDS[s], CLASS_ID, '2024-09-01', SEED_TS, SEED_TS);
    }

    const insExam = db.prepare('INSERT INTO exam(id,name,exam_date,date_end,academic_term,exam_type,organizer,status,memo,created_at,updated_at,revision) VALUES(?,?,?,NULL,?,?,?,?,?,?,?,0)');
    const insCohort = db.prepare('INSERT INTO exam_cohort(id,exam_id,scope_type,scope_label,population_key,stream,selection_group,rank_policy,entity_ref,created_at,updated_at,revision) VALUES(?,?,?,?,?,NULL,NULL,\'STANDARD_COMPETITION\',?,?,?,0)');
    for (let e = 0; e < 30; e++) {
      insExam.run(EXAM_IDS[e], `第${e + 1}次考试(${EXAM_TERMS[Math.floor(e / 10)]})`, EXAM_DATES[e], EXAM_TERMS[Math.floor(e / 10)], 'EXAM', '三年规模合成命题组', 'ACTIVE', MARKER, SEED_TS, SEED_TS);
      insCohort.run(schoolCohortId(e), EXAM_IDS[e], 'SCHOOL', '全校群体', `scale:school:${e + 1}`, null, SEED_TS, SEED_TS);
      insCohort.run(classCohortId(e), EXAM_IDS[e], 'CLASS', '三年跟踪1班', `scale:class:${CLASS_ID}:${e + 1}`, CLASS_ID, SEED_TS, SEED_TS);
    }

    const insFileObj = db.prepare('INSERT INTO file_object(sha256,size_bytes,mime,relative_path,retention_state,created_at,updated_at,revision) VALUES(?,?,?,?, \'ACTIVE\',?,?,0)');
    const insBatch = db.prepare('INSERT INTO import_batch(id,exam_id,kind,state,job_fingerprint,base_revision,commit_revision,manifest_json,rule_versions_json,counts_json,finished_at,created_at,updated_at,revision) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,0)');
    const insImportFile = db.prepare('INSERT INTO import_file(id,batch_id,sha256,display_name,original_relpath,kind,sheet_summary,status,created_at,updated_at,revision) VALUES(?,?,?,?,?,?,?,?,?,?,0)');

    for (const f of files) {
      const sub = SUBJECTS[f.subIdx];
      const eid = EXAM_IDS[f.examIdx];
      insFileObj.run(f.sha256, f.sizeBytes, 'text/csv', f.relativePath, SEED_TS, SEED_TS);
      insBatch.run(batchId(f.examIdx, sub.code), eid, 'EXAM', 'COMMITTED', `${MARKER}_fp_${f.examIdx}_${sub.code}`, f.examIdx * 6 + f.subIdx, f.examIdx * 6 + f.subIdx + 1, JSON.stringify({ marker: MARKER }), '{}', JSON.stringify({ participants: 60 }), SEED_TS, SEED_TS, SEED_TS);
      insImportFile.run(importFileId(f.examIdx, sub.code), batchId(f.examIdx, sub.code), f.sha256, `E${pad2(f.examIdx + 1)}_${sub.code}.csv`, `imports/E${pad2(f.examIdx + 1)}/${sub.code}.csv`, 'EXAM', '{"Sheet1":60}', 'COMMITTED', SEED_TS, SEED_TS);
    }

    const insSourceRef = db.prepare('INSERT INTO source_ref(id,import_file_id,sheet_name,cell_range,row_number,column_label,source_kind,locator_json,description,created_at,updated_at,revision) VALUES(?,?,?,?,?,?,?,?,?,?,?,0)');
    for (let e = 0; e < 30; e++) {
      for (const sub of SUBJECTS) {
        const ifId = importFileId(e, sub.code);
        insSourceRef.run(subSourceRefId(e, sub.code), ifId, sub.displayName, 'B2', 2, `${sub.displayName}原始分`, 'DIRECT_CELL', JSON.stringify({ cell: 'B2' }), `${MARKER} 科目来源`, SEED_TS, SEED_TS);
        for (let q = 0; q < 40; q++) {
          const col = colLetter(q + 4);
          insSourceRef.run(qSourceRefId(e, sub.code, q), ifId, `${sub.displayName}逐题`, `${col}2`, 2, `第${q + 1}题`, 'DIRECT_CELL', JSON.stringify({ sheet: `${sub.displayName}逐题`, cell: `${col}2` }), `${MARKER} 题来源`, SEED_TS, SEED_TS);
        }
      }
    }

    const insEs = db.prepare('INSERT INTO exam_subject(id,exam_id,subject_code,max_raw_u,paper_name,status,created_at,updated_at,revision) VALUES(?,?,?,?,?,\'ACTIVE\',?,?,0)');
    const insMetric = db.prepare('INSERT INTO score_metric(id,exam_id,exam_subject_id,metric_code,kind,score_basis,max_u,definition_json,display_name,created_at,updated_at,revision) VALUES(?,?,?,?,\'SUBJECT\',\'RAW\',?,?,?,?,?,0)');
    const insPop = db.prepare('INSERT INTO metric_population(id,metric_id,cohort_id,valid_count,count_basis,source_ref_id,created_at,updated_at,revision) VALUES(?,?,?,60,\'SOURCE\',?,?,?,0)');
    const insPart = db.prepare('INSERT INTO participant(id,exam_id,student_id,historical_class_id,class_label_snapshot,selection_group_snapshot,participation_state,source_ref_id,created_at,updated_at,revision) VALUES(?,?,?,?,?,?,?,NULL,?,?,0)');
    const insQuestion = db.prepare('INSERT INTO question(id,exam_subject_id,external_code,display_number,parent_id,node_kind,section_key,max_u,count_in_total,display_order,source_ref_id,active,created_at,updated_at,revision) VALUES(?,?,?,?,NULL,\'LEAF\',?,?,1,?,?,1,?,?,0)');

    for (let e = 0; e < 30; e++) {
      for (let s = 0; s < 60; s++) {
        insPart.run(participantId(e, s), EXAM_IDS[e], STUDENT_IDS[s], CLASS_ID, '三年跟踪1班', '历政地', 'PARTICIPATING', SEED_TS, SEED_TS);
      }
      for (let subIdx = 0; subIdx < 6; subIdx++) {
        const sub = SUBJECTS[subIdx];
        const esid = esId(e, sub.code);
        const mid = metricId(e, sub.code);
        insEs.run(esid, EXAM_IDS[e], sub.code, sub.maxU, `${sub.displayName}试卷`, SEED_TS, SEED_TS);
        insMetric.run(mid, EXAM_IDS[e], esid, `subject:${sub.code}:raw`, sub.maxU, '{}', `${sub.displayName}原始分`, SEED_TS, SEED_TS);
        insPop.run(`mp_school_${mid}`, mid, schoolCohortId(e), subSourceRefId(e, sub.code), SEED_TS, SEED_TS);
        insPop.run(`mp_class_${mid}`, mid, classCohortId(e), subSourceRefId(e, sub.code), SEED_TS, SEED_TS);
        for (let q = 0; q < 40; q++) {
          const section = sub.maxPoints === 150 ? (q < 10 ? 'objective' : q < 30 ? 'fill_blank' : 'subjective') : (q < 20 ? 'objective' : 'subjective');
          insQuestion.run(questionId(e, sub.code, q), esid, `Q${pad2(q + 1)}`, String(q + 1), section, sub.questionMaxPoints[q] * 10000, q + 1, qSourceRefId(e, sub.code, q), SEED_TS, SEED_TS);
        }
      }
    }
  });
  metaTx();

  const insSf = db.prepare('INSERT INTO score_fact(id,participant_id,metric_id,points_u,value_status,quality,source_ref_id,batch_id,origin,active,created_at,updated_at,revision) VALUES(?,?,?,?,?,\'VERIFIED\',?,?,\'IMPORTED\',1,?,?,0)');
  const insQscore = db.prepare('INSERT INTO question_score(id,participant_id,question_id,points_u,status,origin,quality,source_ref_id,batch_id,active,created_at,updated_at,revision) VALUES(?,?,?,?,?,\'IMPORTED\',\'VERIFIED\',?,?,1,?,?,0)');
  const insRank = db.prepare('INSERT INTO rank_fact(id,score_fact_id,cohort_id,rank_value,status,origin,source_ref_id,active,created_at,updated_at,revision) VALUES(?,?,?,?,?,\'SOURCE\',?,1,?,?,0)');

  const insertExamSubjectFacts = db.transaction((e: number, subIdx: number) => {
    const sub = SUBJECTS[subIdx];
    const bid = batchId(e, subIdx === -1 ? '' : sub.code);
    const mid = metricId(e, sub.code);
    const subSrc = subSourceRefId(e, sub.code);
    const validRows: Array<{ s: number; sfId: string; pointsU: number }> = [];
    const statuses: Array<'VALID' | 'ABSENT' | 'NOT_SELECTED' | 'NOT_SCANNED'> = [];

    for (let s = 0; s < 60; s++) {
      const st = subjectStatus(s, e, subIdx);
      statuses.push(st);
      const pid = participantId(e, s);
      if (st !== 'VALID') {
        insSf.run(scoreFactId(e, sub.code, s), pid, mid, null, st, subSrc, bid, SEED_TS, SEED_TS);
        for (let q = 0; q < 40; q++) {
          insQscore.run(`qs_${pad2(e + 1)}_${sub.code}_${pad2(s + 1)}_${pad2(q + 1)}`, pid, questionId(e, sub.code, q), null, st, qSourceRefId(e, sub.code, q), bid, SEED_TS, SEED_TS);
        }
      } else {
        let sumU = 0;
        for (let q = 0; q < 40; q++) {
          const pu = questionPointsU(s, e, subIdx, q, sub.questionMaxPoints[q]);
          sumU += pu;
          insQscore.run(`qs_${pad2(e + 1)}_${sub.code}_${pad2(s + 1)}_${pad2(q + 1)}`, pid, questionId(e, sub.code, q), pu, 'VALID', qSourceRefId(e, sub.code, q), bid, SEED_TS, SEED_TS);
        }
        const sfId = scoreFactId(e, sub.code, s);
        validRows.push({ s, sfId, pointsU: sumU });
        insSf.run(sfId, pid, mid, sumU, 'VALID', subSrc, bid, SEED_TS, SEED_TS);
      }
    }

    const sortedValid = [...validRows].sort((a, b) => b.pointsU - a.pointsU || a.s - b.s);
    const rankByS = new Map<number, number>();
    let prevPts: number | null = null, prevRank = 0;
    sortedValid.forEach((row, idx) => {
      const rank = prevPts !== null && row.pointsU === prevPts ? prevRank : idx + 1;
      rankByS.set(row.s, rank);
      prevPts = row.pointsU;
      prevRank = rank;
    });

    for (let s = 0; s < 60; s++) {
      const st = statuses[s];
      const sfId = scoreFactId(e, sub.code, s);
      const rStatus = st === 'VALID' ? 'VALID' : st === 'NOT_SELECTED' ? 'NOT_APPLICABLE' : 'MISSING';
      const rVal = st === 'VALID' ? rankByS.get(s)! : null;
      insRank.run(`rf_sc_${pad2(e + 1)}_${sub.code}_${pad2(s + 1)}`, sfId, schoolCohortId(e), rVal, rStatus, subSrc, SEED_TS, SEED_TS);
      insRank.run(`rf_cl_${pad2(e + 1)}_${sub.code}_${pad2(s + 1)}`, sfId, classCohortId(e), rVal, rStatus, subSrc, SEED_TS, SEED_TS);
    }
  });

  for (let e = 0; e < 30; e++) {
    for (let subIdx = 0; subIdx < 6; subIdx++) insertExamSubjectFacts.immediate(e, subIdx);
  }
  db.prepare('UPDATE workspace_meta SET data_revision=? WHERE workspace_id=?').run(180, workspaceId);
  db.pragma('wal_checkpoint(TRUNCATE)');

  return {
    studentCount: STUDENT_IDS.length,
    examCount: EXAM_IDS.length,
    schoolYears: 3,
    questionCount: 30 * 6 * 40,
    scoreFactCount: 30 * 6 * 60,
    questionScoreCount: 30 * 6 * 60 * 40,
    referencedObjectCount: files.length
  };
}
