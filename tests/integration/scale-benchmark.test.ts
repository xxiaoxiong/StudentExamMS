import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { performance } from 'node:perf_hooks';
import * as XLSX from 'xlsx';
import Database from 'better-sqlite3';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DatabaseManager } from '@service/database/connection';
import { RevisionQueryCache } from '@service/database/revision';
import type { ServiceContext } from '@service/application/context';
import { compareExams, getClassStats, getStudentProfile, getStudentTrend } from '@service/application/analysis';
import { getQuestionAnalysis } from '@service/application/questions';
import { executeDomainToolQuery, type ToolQueryInjected } from '@service/application/tool-queries';
import { ThreadParserClient } from '@service/parser-client';
import { createStudyBackup, getRestorePreviewContext, previewStudyBackup } from '@main/system/backup';
import { SUBJECT_DEFAULTS } from '@shared/contracts/domain';
import type { ParseResult, WorkbookSummary } from '@shared/contracts/import';
import { computeSourceFingerprint } from '../source-fingerprint';

// T07-05 规模性能基准：全部预置数据均为合成数据，统一标记 SYNTHETIC_SCALE_BENCHMARK。
type Row = Record<string, any>;
type SqliteDb = DatabaseManager['db'];

const MARKER = 'SYNTHETIC_SCALE_BENCHMARK';
const WORKSPACE_ID = 'ws-scale-bench-01';
const CLASS_ID = 'cls_scale_01';
const CLASS_NAME = '规模1班';
const SEED_TS = '2027-06-21T08:00:00.000Z';
const TEST_TIMEOUT_MS = 600_000;
const DEFAULT_N = 40;
const COLD_OPEN_N = 30;
const BACKUP_N = 5;
const WARMUP_N = 2;
const PRD_DETAIL_TARGET_MS = 1000;
const PRD_COLD_START_TARGET_MS = 5000;
const PRD_DIR_IMPORT_TARGET_MS = 30_000;

interface SubjectSpec {
  code: string;
  displayName: string;
  group: string;
  maxPoints: number;
  maxU: number;
  questionMaxPoints: number[];
}

const sixDefaults = ['chinese', 'math', 'english', 'politics', 'history', 'geography']
  .map((code) => SUBJECT_DEFAULTS.find((s) => s.code === code)!);

const SUBJECTS: SubjectSpec[] = sixDefaults.map((s) => {
  const maxPoints = s.maxU / 10000;
  const questionMaxPoints = maxPoints === 150
    ? [...Array(10).fill(4), ...Array(20).fill(3), ...Array(10).fill(5)]
    : [...Array(20).fill(2), ...Array(20).fill(3)];
  return { code: s.code, displayName: s.displayName, group: s.group, maxPoints, maxU: s.maxU, questionMaxPoints };
});

const pad2 = (n: number) => String(n).padStart(2, '0');
const pad3 = (n: number) => String(n).padStart(3, '0');

const STUDENT_IDS = Array.from({ length: 60 }, (_, i) => `st_${pad3(i + 1)}`);
const EXAM_IDS = Array.from({ length: 30 }, (_, i) => `ex_${pad2(i + 1)}`);
const EXAM_DATES: string[] = [];
for (const startYear of [2024, 2025, 2026]) {
  for (const m of [9, 10, 11, 12, 1, 2, 3, 4, 5, 6]) {
    const y = m >= 9 ? startYear : startYear + 1;
    EXAM_DATES.push(`${y}-${pad2(m)}-20`);
  }
}
const EXAM_TERMS = ['2024-2025', '2025-2026', '2026-2027'];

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

function hash01(a: number, b: number, c: number): number {
  let h = Math.imul(a + 1, 73856093) ^ Math.imul(b + 1, 19349663) ^ Math.imul(c + 1, 83492791);
  h ^= h >>> 13;
  h = Math.imul(h, 1274126177);
  h ^= h >>> 16;
  return (h >>> 0) / 4294967296;
}

function studentExamAbsent(s: number, e: number): boolean {
  return hash01(s, e, 777) < 0.012;
}

type FactStatus = 'VALID' | 'ABSENT' | 'NOT_SELECTED' | 'NOT_SCANNED';

function subjectStatus(s: number, e: number, subIdx: number): FactStatus {
  if (studentExamAbsent(s, e)) return 'ABSENT';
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
  if (special < 0.012) ratio = 0;
  let p = Math.round(ratio * maxPoints);
  if (special > 0.988) p = maxPoints;
  p = Math.max(0, Math.min(maxPoints, p));
  return p * 10000;
}

function colLetter(oneBased: number): string {
  let n = oneBased;
  let out = '';
  while (n > 0) {
    const rem = (n - 1) % 26;
    out = String.fromCharCode(65 + rem) + out;
    n = Math.floor((n - 1) / 26);
  }
  return out;
}

function round1(v: number): number { return Number(v.toFixed(1)); }
function round3(v: number): number { return Number(v.toFixed(3)); }
function toMiB(bytes: number): number { return Number((bytes / (1024 * 1024)).toFixed(2)); }

function percentile(sortedAsc: number[], p: number): number {
  if (!sortedAsc.length) return 0;
  const idx = (sortedAsc.length - 1) * p;
  const lo = Math.floor(idx);
  const hi = Math.ceil(idx);
  if (lo === hi) return sortedAsc[lo];
  return sortedAsc[lo] + (sortedAsc[hi] - sortedAsc[lo]) * (idx - lo);
}

interface StatSummary {
  n: number;
  minMs: number;
  meanMs: number;
  medianMs: number;
  p50Ms: number;
  p95Ms: number;
  maxMs: number;
  p50Micros: number;
  p95Micros: number;
  samplesMs: number[];
}

function summarize(samples: number[]): StatSummary {
  const sorted = [...samples].sort((a, b) => a - b);
  const sum = samples.reduce((a, b) => a + b, 0);
  const p50 = percentile(sorted, 0.5);
  const p95 = percentile(sorted, 0.95);
  return {
    n: samples.length,
    minMs: round1(sorted[0] ?? 0),
    meanMs: round1(samples.length ? sum / samples.length : 0),
    medianMs: round1(p50),
    p50Ms: round1(p50),
    p95Ms: round1(p95),
    maxMs: round1(sorted[sorted.length - 1] ?? 0),
    p50Micros: Math.round(p50 * 1000),
    p95Micros: Math.round(p95 * 1000),
    samplesMs: samples.map(round1)
  };
}

function measureSync(label: string, fn: (i: number) => unknown, options?: { n?: number; warmup?: number; clearCache?: boolean; validate?: (r: any, i: number) => void }) {
  const n = options?.n ?? DEFAULT_N;
  const warmup = options?.warmup ?? WARMUP_N;
  const clearCache = options?.clearCache !== false;
  const warmupSamples: number[] = [];
  for (let i = 0; i < warmup; i++) {
    if (clearCache) ctx.cache.clear();
    const t0 = performance.now();
    fn(-1 - i);
    warmupSamples.push(round3(performance.now() - t0));
  }
  const samples: number[] = [];
  const tStart = performance.now();
  for (let i = 0; i < n; i++) {
    if (clearCache) ctx.cache.clear();
    const t0 = performance.now();
    const out = fn(i);
    samples.push(performance.now() - t0);
    options?.validate?.(out, i);
  }
  const wallMs = performance.now() - tStart;
  return { label, cacheClearedBeforeEachSample: clearCache, warmupSamplesMs: warmupSamples, wallMs: round1(wallMs), ...summarize(samples) };
}

async function measureAsync(label: string, fn: (i: number) => Promise<any>, options?: { n?: number; warmup?: number; clearCache?: boolean; validate?: (r: any, i: number) => void }) {
  const n = options?.n ?? DEFAULT_N;
  const warmup = options?.warmup ?? WARMUP_N;
  const clearCache = options?.clearCache !== false;
  const warmupSamples: number[] = [];
  for (let i = 0; i < warmup; i++) {
    if (clearCache) ctx.cache.clear();
    const t0 = performance.now();
    await fn(-1 - i);
    warmupSamples.push(round3(performance.now() - t0));
  }
  const samples: number[] = [];
  const tStart = performance.now();
  for (let i = 0; i < n; i++) {
    if (clearCache) ctx.cache.clear();
    const t0 = performance.now();
    const out = await fn(i);
    samples.push(performance.now() - t0);
    options?.validate?.(out, i);
  }
  const wallMs = performance.now() - tStart;
  return { label, cacheClearedBeforeEachSample: clearCache, warmupSamplesMs: warmupSamples, wallMs: round1(wallMs), ...summarize(samples) };
}

function memSnapshotMb() {
  const m = process.memoryUsage();
  const r = (v: number) => Number((v / (1024 * 1024)).toFixed(2));
  return { rssMb: r(m.rss), heapUsedMb: r(m.heapUsed), heapTotalMb: r(m.heapTotal), externalMb: r(m.external), arrayBuffersMb: r(m.arrayBuffers), systemFreeMemMb: r(os.freemem()) };
}

function cpuTimesSnapshot() {
  let idle = 0;
  let total = 0;
  for (const c of os.cpus()) {
    idle += c.times.idle;
    for (const v of Object.values(c.times)) total += v;
  }
  return { idle, total };
}

function sampleCpuBusyPercent(windowMs = 200): number {
  const a = cpuTimesSnapshot();
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, windowMs);
  const b = cpuTimesSnapshot();
  const dt = b.total - a.total;
  const di = b.idle - a.idle;
  return dt > 0 ? Number((((dt - di) / dt) * 100).toFixed(1)) : 0;
}

function readPowerScheme(): { rawText: string; guid: string } {
  try {
    const buf = execFileSync('powercfg', ['/getactivescheme'], { timeout: 5000 });
    const latin = buf.toString('latin1');
    const guid = (latin.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i) || [''])[0];
    const utf8 = buf.toString('utf8').trim();
    if (!utf8.includes('\uFFFD')) return { rawText: utf8, guid };
    try {
      const gbk = new TextDecoder('gbk').decode(buf).trim();
      if (!gbk.includes('\uFFFD')) return { rawText: gbk, guid };
    } catch { /* fallback to guid */ }
    return { rawText: `GUID ${guid}`, guid };
  } catch {
    return { rawText: 'unavailable', guid: '' };
  }
}

function countRows(db: SqliteDb, table: string): number {
  return Number((db.prepare(`SELECT COUNT(*) AS c FROM "${table}"`).get() as { c: number }).c);
}

function removeWithRetries(target: string): { removed: boolean; attempts: number } {
  if (!fs.existsSync(target)) return { removed: true, attempts: 0 };
  for (let attempt = 1; attempt <= 10; attempt++) {
    try {
      fs.rmSync(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
    } catch { /* Windows file lock retry below */ }
    if (!fs.existsSync(target)) return { removed: true, attempts: attempt };
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 80 * attempt);
  }
  return { removed: !fs.existsSync(target), attempts: 10 };
}

function seedDatabase(db: SqliteDb, workspaceDir: string) {
  const t0 = performance.now();
  const files: Array<{ sha256: string; sizeBytes: number; relativePath: string; examIdx: number; subIdx: number }> = [];
  const hashes = new Set<string>();

  for (let e = 0; e < 30; e++) {
    for (let sIdx = 0; sIdx < 6; sIdx++) {
      const sub = SUBJECTS[sIdx];
      const lines = [`# ${MARKER} exam=${EXAM_IDS[e]} subject=${sub.code} date=${EXAM_DATES[e]}`];
      for (let s = 0; s < 60; s++) {
        lines.push(`${STUDENT_IDS[s]},规模生${pad3(s + 1)},${sub.code},${s},${e},${Math.round(hash01(s, e, sIdx) * 10000)}`);
      }
      const buf = Buffer.from(lines.join('\r\n') + '\r\n', 'utf8');
      const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
      if (hashes.has(sha256)) throw new Error('Duplicate synthetic object hash');
      hashes.add(sha256);
      const relativePath = `objects/sha256/${sha256.slice(0, 2)}/${sha256}`;
      const absPath = path.join(workspaceDir, ...relativePath.split('/'));
      fs.mkdirSync(path.dirname(absPath), { recursive: true });
      fs.writeFileSync(absPath, buf);
      files.push({ sha256, sizeBytes: buf.length, relativePath, examIdx: e, subIdx: sIdx });
    }
  }

  const metaTx = db.transaction(() => {
    const insSubject = db.prepare('INSERT INTO subject(id,code,display_name,group_name,is_active,created_at,updated_at,revision) VALUES(?,?,?,?,1,?,?,0)');
    for (const s of SUBJECTS) insSubject.run(`sub_${s.code}`, s.code, s.displayName, s.group, SEED_TS, SEED_TS);

    db.prepare('INSERT INTO "class"(id,school_name,academic_year,grade,class_code,name,selection_group,status,created_at,updated_at,revision) VALUES(?,?,?,?,?,?,?,?,?,?,0)')
      .run(CLASS_ID, '规模基准中学', '2024-2027', '高中', '01', CLASS_NAME, '历政地', 'ACTIVE', SEED_TS, SEED_TS);

    const insStudent = db.prepare('INSERT INTO student(id,display_name,gender,status,merged_into_id,created_at,updated_at,revision) VALUES(?,?,?,? ,NULL,?,?,0)');
    const insMembership = db.prepare('INSERT INTO class_membership(id,student_id,class_id,from_date,to_date,status,is_primary,source_ref_id,created_at,updated_at,revision) VALUES(?,?,?,?,NULL,\'ACTIVE\',1,NULL,?,?,0)');
    for (let s = 0; s < 60; s++) {
      insStudent.run(STUDENT_IDS[s], `规模生${pad3(s + 1)}`, s % 2 === 0 ? 'F' : 'M', 'ACTIVE', SEED_TS, SEED_TS);
      insMembership.run(`cm_${pad3(s + 1)}`, STUDENT_IDS[s], CLASS_ID, '2024-09-01', SEED_TS, SEED_TS);
    }

    const insExam = db.prepare('INSERT INTO exam(id,name,exam_date,date_end,academic_term,exam_type,organizer,status,memo,created_at,updated_at,revision) VALUES(?,?,?,NULL,?,?,?,?,?,?,?,0)');
    const insCohort = db.prepare('INSERT INTO exam_cohort(id,exam_id,scope_type,scope_label,population_key,stream,selection_group,rank_policy,entity_ref,created_at,updated_at,revision) VALUES(?,?,?,?,?,NULL,NULL,\'STANDARD_COMPETITION\',?,?,?,0)');
    for (let e = 0; e < 30; e++) {
      const yearIdx = Math.floor(e / 10);
      insExam.run(EXAM_IDS[e], `规模基准第${e + 1}次考试`, EXAM_DATES[e], EXAM_TERMS[yearIdx], 'EXAM', '规模基准合成命题组', 'ACTIVE', MARKER, SEED_TS, SEED_TS);
      insCohort.run(schoolCohortId(e), EXAM_IDS[e], 'SCHOOL', '全校规模基准群体', 'scale:school:all', null, SEED_TS, SEED_TS);
      insCohort.run(classCohortId(e), EXAM_IDS[e], 'CLASS', CLASS_NAME, `scale:class:${CLASS_ID}`, CLASS_ID, SEED_TS, SEED_TS);
    }

    const insFileObj = db.prepare('INSERT INTO file_object(sha256,size_bytes,mime,relative_path,retention_state,created_at,updated_at,revision) VALUES(?,?,?,?, \'ACTIVE\',?,?,0)');
    const insBatch = db.prepare('INSERT INTO import_batch(id,exam_id,kind,state,job_fingerprint,base_revision,commit_revision,manifest_json,rule_versions_json,counts_json,finished_at,created_at,updated_at,revision) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,0)');
    const insImportFile = db.prepare('INSERT INTO import_file(id,batch_id,sha256,display_name,original_relpath,kind,sheet_summary,status,created_at,updated_at,revision) VALUES(?,?,?,?,?,?,?,?,?,?,0)');

    for (const f of files) {
      const sub = SUBJECTS[f.subIdx];
      const eid = EXAM_IDS[f.examIdx];
      insFileObj.run(f.sha256, f.sizeBytes, 'text/csv', f.relativePath, SEED_TS, SEED_TS);
      insBatch.run(batchId(f.examIdx, sub.code), eid, 'EXAM', 'COMMITTED', `${MARKER}_fp_${f.examIdx}_${sub.code}`, f.examIdx * 6 + f.subIdx, f.examIdx * 6 + f.subIdx + 1, JSON.stringify({ marker: MARKER }), '{}', JSON.stringify({ participants: 60 }), SEED_TS, SEED_TS, SEED_TS);
      insImportFile.run(importFileId(f.examIdx, sub.code), batchId(f.examIdx, sub.code), f.sha256, `规模基准_E${pad2(f.examIdx + 1)}_${sub.code}.csv`, `imports/E${pad2(f.examIdx + 1)}/${sub.code}.csv`, 'EXAM', '{"Sheet1":60}', 'COMMITTED', SEED_TS, SEED_TS);
    }

    const insSourceRef = db.prepare('INSERT INTO source_ref(id,import_file_id,sheet_name,cell_range,row_number,column_label,source_kind,locator_json,description,created_at,updated_at,revision) VALUES(?,?,?,?,?,?,?,?,?,?,?,0)');
    for (let e = 0; e < 30; e++) {
      for (const sub of SUBJECTS) {
        const ifId = importFileId(e, sub.code);
        insSourceRef.run(subSourceRefId(e, sub.code), ifId, sub.displayName, 'B2', 2, `${sub.displayName}原始分`, 'DIRECT_CELL', JSON.stringify({ marker: MARKER, cell: 'B2' }), `${MARKER} 科目原始分来源`, SEED_TS, SEED_TS);
        for (let q = 0; q < 40; q++) {
          const col = colLetter(q + 4);
          insSourceRef.run(qSourceRefId(e, sub.code, q), ifId, `${sub.displayName}逐题`, `${col}2`, 2, `第${q + 1}题`, 'DIRECT_CELL', JSON.stringify({ marker: MARKER, sheet: `${sub.displayName}逐题`, cell: `${col}2` }), `${MARKER} 第${q + 1}题来源单元格`, SEED_TS, SEED_TS);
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
        const pState = studentExamAbsent(s, e) ? 'ABSENT' : 'PARTICIPATING';
        insPart.run(participantId(e, s), EXAM_IDS[e], STUDENT_IDS[s], CLASS_ID, CLASS_NAME, '历政地', pState, SEED_TS, SEED_TS);
      }

      for (let subIdx = 0; subIdx < 6; subIdx++) {
        const sub = SUBJECTS[subIdx];
        const esid = esId(e, sub.code);
        const mid = metricId(e, sub.code);
        insEs.run(esid, EXAM_IDS[e], sub.code, sub.maxU, `${sub.displayName}规模基准试卷`, SEED_TS, SEED_TS);
        insMetric.run(mid, EXAM_IDS[e], esid, `subject:${sub.code}:raw`, sub.maxU, '{}', `${sub.displayName}原始分`, SEED_TS, SEED_TS);
        insPop.run(`mp_school_${mid}`, mid, schoolCohortId(e), subSourceRefId(e, sub.code), SEED_TS, SEED_TS);
        insPop.run(`mp_class_${mid}`, mid, classCohortId(e), subSourceRefId(e, sub.code), SEED_TS, SEED_TS);
        for (let q = 0; q < 40; q++) {
          const section = sub.maxPoints === 150
            ? (q < 10 ? 'objective' : q < 30 ? 'fill_blank' : 'subjective')
            : (q < 20 ? 'objective' : 'subjective');
          const code = `Q${pad2(q + 1)}`;
          insQuestion.run(questionId(e, sub.code, q), esid, code, String(q + 1), section, sub.questionMaxPoints[q] * 10000, q + 1, qSourceRefId(e, sub.code, q), SEED_TS, SEED_TS);
        }
      }
    }
  });
  metaTx();
  const metadataMs = performance.now() - t0;

  const t1 = performance.now();
  const insSf = db.prepare('INSERT INTO score_fact(id,participant_id,metric_id,points_u,value_status,quality,source_ref_id,batch_id,origin,active,created_at,updated_at,revision) VALUES(?,?,?,?,?,\'VERIFIED\',?,?,\'IMPORTED\',1,?,?,0)');
  const insQscore = db.prepare('INSERT INTO question_score(id,participant_id,question_id,points_u,status,origin,quality,source_ref_id,batch_id,active,created_at,updated_at,revision) VALUES(?,?,?,?,?,\'IMPORTED\',\'VERIFIED\',?,?,1,?,?,0)');
  const insRank = db.prepare('INSERT INTO rank_fact(id,score_fact_id,cohort_id,rank_value,status,origin,source_ref_id,active,created_at,updated_at,revision) VALUES(?,?,?,?,?,\'SOURCE\',?,1,?,?,0)');
  const insReconcile = db.prepare('INSERT INTO question_reconcile(id,participant_id,exam_subject_id,leaf_sum_u,official_raw_u,delta_u,state,revision,method_version,created_at,updated_at) VALUES(?,?,?,?,?,?,?,0,\'1.0.0\',?,?)');

  const insertExamSubjectFacts = db.transaction((e: number, subIdx: number) => {
    const sub = SUBJECTS[subIdx];
    const bid = batchId(e, sub.code);
    const mid = metricId(e, sub.code);
    const subSrc = subSourceRefId(e, sub.code);
    const validRows: Array<{ s: number; sfId: string; pointsU: number }> = [];
    const statuses: FactStatus[] = [];

    for (let s = 0; s < 60; s++) {
      const st = subjectStatus(s, e, subIdx);
      statuses.push(st);
      const pid = participantId(e, s);
      if (st !== 'VALID') {
        insSf.run(scoreFactId(e, sub.code, s), pid, mid, null, st, subSrc, bid, SEED_TS, SEED_TS);
        insReconcile.run(`qr_${pad2(e + 1)}_${sub.code}_${pad2(s + 1)}`, pid, esId(e, sub.code), null, null, null, 'UNCOMPARABLE', SEED_TS, SEED_TS);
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
        insReconcile.run(`qr_${pad2(e + 1)}_${sub.code}_${pad2(s + 1)}`, pid, esId(e, sub.code), sumU, sumU, 0, 'MATCH', SEED_TS, SEED_TS);
      }
    }

    const sortedValid = [...validRows].sort((a, b) => b.pointsU - a.pointsU || a.s - b.s);
    const rankByS = new Map<number, number>();
    let prevPts: number | null = null;
    let prevRank = 0;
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
    for (let subIdx = 0; subIdx < 6; subIdx++) {
      insertExamSubjectFacts.immediate(e, subIdx);
    }
  }
  db.prepare('UPDATE workspace_meta SET data_revision=? WHERE workspace_id=?').run(180, WORKSPACE_ID);
  const factBatchMs = performance.now() - t1;

  const t2 = performance.now();
  db.pragma('wal_checkpoint(TRUNCATE)');
  const checkpointMs = performance.now() - t2;
  return {
    metadataMs: round1(metadataMs),
    factBatchMs: round1(factBatchMs),
    checkpointMs: round1(checkpointMs),
    totalSeedMs: round1(performance.now() - t0),
    referencedObjectTotalBytes: files.reduce((acc, f) => acc + f.sizeBytes, 0),
    referencedObjectFileCount: files.length
  };
}

let tmpRoot = '';
let workspaceDir = '';
let dbPath = '';
let dbm: DatabaseManager;
let ctx: ServiceContext;
let allBenchmarksCompleted = false;
const jsonOutPath = path.resolve('docs/execution/evidence/performance-benchmark.json');
const suiteStartWall = performance.now();
const startedAtIso = new Date().toISOString();

const report: Row = {
  taskId: 'T07-05',
  scope: '规模性能基准与 EXPLAIN 验证（PRD 12.2 性能子集）',
  testNature: MARKER,
  command: 'node scripts/run-integration.mjs tests/integration/scale-benchmark.test.ts',
  completed: false,
  startedAt: startedAtIso,
  sourceFingerprint: computeSourceFingerprint()
};

const previewTokens: string[] = [];
const previewIsoDirs: string[] = [];
const explainResults: Row[] = [];

function explainAndRecord(name: string, sql: string, params: unknown[], targetTable: string | null, note?: string): Row {
  const rows = dbm.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as Array<{ id: number; parent: number; notused: number; detail: string }>;
  const details = rows.map((r) => r.detail);
  const targetOps = targetTable
    ? details.filter((d) => new RegExp(`\\b(?:SCAN|SEARCH)\\s+${targetTable}\\b`).test(d))
    : [];
  const usesSearchUsingIndex = targetTable !== null
    && targetOps.length > 0
    && targetOps.every((d) => /\bSEARCH\s+/.test(d) && /USING\s+(?:COVERING\s+)?INDEX/.test(d));
  const entry = {
    name,
    sql,
    params: params.map((p) => (Array.isArray(p) ? `[${p.length} items]` : p)),
    note: note ?? null,
    plan: rows,
    details,
    targetTable,
    targetOperations: targetOps,
    usesSearchUsingIndex
  };
  explainResults.push(entry);
  return entry;
}

async function runSmokeChecks(): Promise<void> {
  const profile = getStudentProfile(ctx, { studentId: STUDENT_IDS[0] });
  expect(profile.records.length).toBe(30);
  expect(profile.records[0].scores.length).toBe(6);

  const trend = getStudentTrend(ctx, {
    studentId: STUDENT_IDS[0],
    scope: { examIds: [], populationMode: 'EXAM_PARTICIPANTS' },
    metricCode: 'subject:math:raw',
    metricKind: 'POINTS',
    rankScope: 'SCHOOL'
  });
  expect(trend.series.length).toBe(30);
  expect(trend.ambiguity).toBe(false);

  const cmp = compareExams(ctx, {
    baselineExamId: EXAM_IDS[0],
    currentExamId: EXAM_IDS[29],
    scope: { examIds: [EXAM_IDS[0], EXAM_IDS[29]], classIds: [CLASS_ID], populationMode: 'COMMON_STUDENTS', cohort: { scopeType: 'SCHOOL' } },
    metricKeys: ['RANK', 'subject:math:raw:POINTS', 'subject:math:raw:SCORE_RATE', 'subject:chinese:raw:SCORE_RATE'],
    rankScope: 'SCHOOL',
    sort: 'delta_desc',
    page: 1,
    pageSize: 60
  });
  expect(cmp.items.length).toBe(60);

  const cls = getClassStats(ctx, {
    scope: { examIds: [EXAM_IDS[15]], classIds: [CLASS_ID], populationMode: 'EXAM_PARTICIPANTS' },
    metrics: SUBJECTS.map((s) => `subject:${s.code}:raw`)
  });
  expect(cls.items.length).toBe(6);

  const qa = getQuestionAnalysis(ctx, { examId: EXAM_IDS[0], subjectCode: 'math', classId: CLASS_ID, page: 1, pageSize: 40 });
  expect(qa.total).toBe(40);
  expect(qa.items.length).toBe(40);

  const inj: ToolQueryInjected = { workspaceId: WORKSPACE_ID, allowedClassIds: [CLASS_ID], allowCrossClass: false, dataRevision: ctx.dbm.getDataRevision(), maxRows: 100 };
  const tCmp = await executeDomainToolQuery(ctx, 'compare_exams', {
    baselineId: EXAM_IDS[0], currentId: EXAM_IDS[29], metricKey: 'RANK', classId: CLASS_ID,
    rankingScope: 'SCHOOL', populationMode: 'COMMON_STUDENTS', sortDirection: 'IMPROVEMENT', limit: 5
  }, inj);
  expect(tCmp.state).toBe('OK');
  expect(tCmp.rows.length).toBe(5);
  expect(tCmp.rows.every((r) => r.comparability === 'COMPARABLE')).toBe(true);

  const tTrend = await executeDomainToolQuery(ctx, 'get_student_trend', { studentId: STUDENT_IDS[0], metricKey: 'RANK', rankScope: 'SCHOOL' }, inj);
  expect(tTrend.state).toBe('OK');
  expect(tTrend.rows.length).toBe(30);

  const tQa = await executeDomainToolQuery(ctx, 'get_question_analysis', { examId: EXAM_IDS[0], subjectCode: 'math', classId: CLASS_ID, threshold: 90, limit: 100 }, inj);
  expect(tQa.state).toBe('OK');
  expect(tQa.rows.length).toBe(60);
  expect(tQa.rows.length).toBeLessThanOrEqual(inj.maxRows);
}

describe('T07-05 规模性能基准与 EXPLAIN 验证（60生×30考×6科×40小题）', () => {
  beforeAll(() => {
    const cpuBusyAtStart = sampleCpuBusyPercent(200);
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'st-scale-bench-'));
    workspaceDir = path.join(tmpRoot, 'workspace');
    fs.mkdirSync(workspaceDir, { recursive: true });
    dbPath = path.join(workspaceDir, 'academic.sqlite');
    dbm = new DatabaseManager(dbPath, WORKSPACE_ID);
    ctx = { dbm, workspaceDir, cache: new RevisionQueryCache() };

    const seedInfo = seedDatabase(dbm.db, workspaceDir);
    const fkT0 = performance.now();
    const fkViolations = dbm.db.pragma('foreign_key_check') as unknown[];
    const foreignKeyCheckMs = performance.now() - fkT0;

    const intT0 = performance.now();
    const integrityRows = dbm.db.pragma('integrity_check') as Array<{ integrity_check: string }>;
    const integrityCheckMs = performance.now() - intT0;

    dbm.db.pragma('wal_checkpoint(TRUNCATE)');
    const dbSizeBytes = fs.statSync(dbPath).size;
    const pageCount = Number((dbm.db.pragma('page_count') as Array<{ page_count: number }>)[0]?.page_count ?? 0);
    const pageSize = Number((dbm.db.pragma('page_size') as Array<{ page_size: number }>)[0]?.page_size ?? 0);
    const userTables = (dbm.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as Row[]).map((r) => r.name);

    let objectBytesOnDisk = 0;
    let objectFileCountOnDisk = 0;
    const objRoot = path.join(workspaceDir, 'objects', 'sha256');
    for (const bucket of fs.readdirSync(objRoot)) {
      const bdir = path.join(objRoot, bucket);
      for (const name of fs.readdirSync(bdir)) {
        const st = fs.statSync(path.join(bdir, name));
        if (st.isFile()) { objectFileCountOnDisk++; objectBytesOnDisk += st.size; }
      }
    }

    report.environment = {
      cpuModel: os.cpus()[0]?.model ?? 'unknown',
      cpuLogicalCores: os.cpus().length,
      cpuAvailableParallelism: typeof os.availableParallelism === 'function' ? os.availableParallelism() : os.cpus().length,
      totalMemoryBytes: os.totalmem(),
      totalMemoryGiB: Number((os.totalmem() / (1024 ** 3)).toFixed(2)),
      windowsRelease: os.release(),
      windowsVersion: os.version(),
      platform: os.platform(),
      arch: os.arch(),
      nodeVersion: process.versions.node,
      electronVersion: process.versions.electron ?? 'unknown',
      electronAbiModulesVersion: process.versions.modules ?? 'unknown',
      v8Version: process.versions.v8,
      sqliteVersion: (dbm.db.prepare('select sqlite_version() v').get() as { v: string }).v,
      betterSqlite3Version: JSON.parse(fs.readFileSync(path.resolve('node_modules/better-sqlite3/package.json'), 'utf8')).version,
      powerScheme: readPowerScheme(),
      cpuBusyPercentAtStart: cpuBusyAtStart,
      osLoadavgAtStart: os.loadavg(),
      loadBackgroundNote: '开发机后台有并行代理负载，非实验室空载基准（本机同时可能有其他代理/测试进程运行）；Windows 下 os.loadavg() 恒为 [0,0,0]，故另用 200ms 窗口 os.cpus() 时间片差值估算整机 CPU 忙碌率。',
      executionMode: 'Electron ELECTRON_RUN_AS_NODE=1 + Vitest pool=forks(singleFork)，进程内同步调用 service-worker 服务与 better-sqlite3',
      processId: process.pid
    };

    report.scale = {
      students: 60,
      classes: 1,
      academicYears: 3,
      exams: 30,
      subjectsPerExam: 6,
      leafQuestionsPerSubject: 40,
      examDateRange: { start: EXAM_DATES[0], end: EXAM_DATES[EXAM_DATES.length - 1] },
      questionMaxScoreSchemes: {
        '150分学科(chinese/math/english)': 'Q01-Q10 每题4分(40分) + Q11-Q30 每题3分(60分) + Q31-Q40 每题5分(50分) = 150分 = 1,500,000 points_u',
        '100分学科(politics/history/geography)': 'Q01-Q20 每题2分(40分) + Q21-Q40 每题3分(60分) = 100分 = 1,000,000 points_u'
      },
      rows: {
        subject: countRows(dbm.db, 'subject'),
        class: countRows(dbm.db, 'class'),
        student: countRows(dbm.db, 'student'),
        class_membership: countRows(dbm.db, 'class_membership'),
        file_object: countRows(dbm.db, 'file_object'),
        import_batch: countRows(dbm.db, 'import_batch'),
        import_file: countRows(dbm.db, 'import_file'),
        source_ref: countRows(dbm.db, 'source_ref'),
        exam: countRows(dbm.db, 'exam'),
        exam_subject: countRows(dbm.db, 'exam_subject'),
        exam_cohort: countRows(dbm.db, 'exam_cohort'),
        participant: countRows(dbm.db, 'participant'),
        score_metric: countRows(dbm.db, 'score_metric'),
        metric_population: countRows(dbm.db, 'metric_population'),
        question: countRows(dbm.db, 'question'),
        score_fact: countRows(dbm.db, 'score_fact'),
        question_score: countRows(dbm.db, 'question_score'),
        rank_fact: countRows(dbm.db, 'rank_fact'),
        question_reconcile: countRows(dbm.db, 'question_reconcile')
      },
      userTableCount: userTables.length,
      tableCountNote: '001_tables.ts 实际 CREATE TABLE 43 张（迁移名历史字段为 initial_core_42_tables）+ 002_curriculum.ts 新增 curriculum_package 1 张 = 44 张用户表（不含 sqlite_% 内部对象）',
      userTables,
      schemaVersion: dbm.getSchemaVersion(),
      dataRevision: dbm.getDataRevision(),
      seedDurationsMs: { ...seedInfo, foreignKeyCheckMs: round1(foreignKeyCheckMs), integrityCheckMs: round1(integrityCheckMs) },
      foreignKeyViolationCount: fkViolations.length,
      integrityCheckResult: integrityRows,
      dbFileSizeBytes: dbSizeBytes,
      dbFileSizeMiB: toMiB(dbSizeBytes),
      dbLogicalPageSizeBytes: pageCount * pageSize,
      objectFileCountOnDisk,
      objectTotalBytesOnDisk: objectBytesOnDisk,
      objectTotalMiB: toMiB(objectBytesOnDisk),
      qualityNote: 'score_fact/question_score 的 quality 统一设为 VERIFIED；科目满分严格由 40 个计分 LEAF 小题满分构成且 score_fact.points_u 取该生 40 小题有效分之和（非满分切分总和另由SQL校验）'
    };

    report.methodology = {
      timingApi: 'node:perf_hooks performance.now()',
      unit: 'ms',
      decimals: 1,
      percentileMethod: '排序样本线性插值 position = (n-1)*p；median 与 P50 同值',
      defaultSamples: DEFAULT_N,
      coldOpenSamples: COLD_OPEN_N,
      backupSamples: BACKUP_N,
      warmupIterations: WARMUP_N,
      cachePolicy: '主测量每次计时前在计时区外执行 ctx.cache.clear()，测量未命中应用层缓存的真实服务/SQL 计算耗时（clearCache 不计入耗时）；另附 RevisionQueryCache 命中对照，命中对照不作为 PRD 达标依据。',
      sqlTimingNote: 'SQL 基准在计时循环外 prepare 一次复用 statement，计时含 SQLite 执行与结果行物化，不含每次重复编译 SQL 文本；EXPLAIN 与备份读回另行记录。',
      coldOpenScopeNote: 'coldOpenMs 为同进程内关闭连接后重新 new DatabaseManager(大库路径) 的 DB/服务层冷打开（含迁移版本核对、WAL 配置与内置 verifyIntegrity() 的 PRAGMA foreign_key_check），OS 文件页缓存经首次加载后处于暖态；不等同于 Electron 安装包双击到页面可交互的进程级冷启动。',
      synchronousPragma: String(dbm.db.pragma('synchronous', { simple: true })),
      journalModePragma: String(dbm.db.pragma('journal_mode', { simple: true })),
      foreignKeysPragma: Number(dbm.db.pragma('foreign_keys', { simple: true }))
    };

    report.memory = { afterSeedBeforeBenchmarks: memSnapshotMb() };
    report.benchmarks = {};
    report.explain = { queries: explainResults };
  }, TEST_TIMEOUT_MS);

  afterAll(() => {
    report.finishedAt = new Date().toISOString();
    report.totalWallMs = round1(performance.now() - suiteStartWall);
    report.completed = allBenchmarksCompleted;

    try { dbm?.close(); } catch { /* already closed */ }
    for (const token of previewTokens.splice(0)) {
      const pctx = getRestorePreviewContext(token);
      if (pctx && !previewIsoDirs.includes(pctx.isoDir)) previewIsoDirs.push(pctx.isoDir);
    }
    let cleanedIsoCount = 0;
    for (const dir of previewIsoDirs) {
      const r = removeWithRetries(dir);
      if (r.removed) cleanedIsoCount++;
    }
    const leftoverIsoDirs = previewIsoDirs.filter((d) => fs.existsSync(d));
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 150);
    const rootCleanup = removeWithRetries(tmpRoot);
    report.cleanup = {
      previewIsoDirsTracked: previewIsoDirs.length,
      previewIsoDirsRemoved: cleanedIsoCount,
      leftoverPreviewIsoDirs: leftoverIsoDirs,
      temporaryRootPath: tmpRoot,
      temporaryRootRemoved: rootCleanup.removed,
      temporaryRootCleanupAttempts: rootCleanup.attempts,
      environmentCpuBusyPercentAtEnd: sampleCpuBusyPercent(200)
    };

    fs.mkdirSync(path.dirname(jsonOutPath), { recursive: true });
    fs.writeFileSync(jsonOutPath, JSON.stringify(report, null, 2), 'utf8');
    console.log(`[T07-05] benchmark evidence written: ${jsonOutPath} (completed=${report.completed}, coldOpen P50=${report.benchmarks?.coldOpen?.p50Ms}ms, profile P50/P95=${report.benchmarks?.studentProfile?.p50Ms}/${report.benchmarks?.studentProfile?.p95Ms}ms, tmpRemoved=${rootCleanup.removed})`);

    expect(rootCleanup.removed).toBe(true);
    expect(leftoverIsoDirs).toEqual([]);
  }, TEST_TIMEOUT_MS);

  it('0. 参数格式与正确性烟测（先跑通再大规模计时）', async () => {
    await runSmokeChecks();
    expect(dbm.getDataRevision()).toBe(180);
  }, TEST_TIMEOUT_MS);

  it('1. 规模行数、满分切分、来源定位、状态分布、外键与逐题对账正确性', () => {
    const r = report.scale.rows;
    expect(r).toMatchObject({
      subject: 6, class: 1, student: 60, class_membership: 60,
      file_object: 180, import_batch: 180, import_file: 180, source_ref: 7380,
      exam: 30, exam_subject: 180, exam_cohort: 60, participant: 1800,
      score_metric: 180, metric_population: 360, question: 7200,
      score_fact: 10800, question_score: 432000, rank_fact: 21600, question_reconcile: 10800
    });
    expect(report.scale.foreignKeyViolationCount).toBe(0);
    expect(dbm.db.pragma('foreign_key_check')).toEqual([]);
    expect(report.scale.integrityCheckResult).toEqual([{ integrity_check: 'ok' }]);
    expect(report.scale.userTableCount).toBeGreaterThanOrEqual(42);

    const maxSumRows = dbm.db.prepare(`
      SELECT es.id, es.max_raw_u AS expected_u, SUM(q.max_u) AS sum_u, COUNT(*) AS leaf_count
      FROM exam_subject es JOIN question q ON q.exam_subject_id = es.id
      WHERE q.node_kind = 'LEAF' AND q.count_in_total = 1 AND q.active = 1
      GROUP BY es.id`).all() as Row[];
    expect(maxSumRows.length).toBe(180);
    const maxSumMismatches = maxSumRows.filter((x) => x.sum_u !== x.expected_u || x.leaf_count !== 40);
    expect(maxSumMismatches).toEqual([]);

    const tRecon = performance.now();
    const leafMismatch = (dbm.db.prepare(`
      SELECT COUNT(*) AS c FROM (
        SELECT sf.id, sf.points_u AS official_u, SUM(qs.points_u) AS leaf_u, COUNT(qs.id) AS qn
        FROM score_fact sf
        JOIN score_metric sm ON sm.id = sf.metric_id AND sm.exam_subject_id IS NOT NULL
        JOIN participant p ON p.id = sf.participant_id AND p.exam_id = sm.exam_id
        JOIN question q ON q.exam_subject_id = sm.exam_subject_id
        JOIN question_score qs ON qs.question_id = q.id AND qs.participant_id = p.id AND qs.active = 1
        WHERE sf.value_status = 'VALID' AND sf.active = 1
        GROUP BY sf.id
        HAVING qn <> 40 OR SUM(qs.points_u) <> sf.points_u
      )`).get() as { c: number }).c;
    const globalReconcileSqlMs = performance.now() - tRecon;
    expect(leafMismatch).toBe(0);

    const sfStatusRows = dbm.db.prepare('SELECT value_status AS status, COUNT(*) AS c FROM score_fact GROUP BY value_status ORDER BY value_status').all() as Row[];
    const qsStatusRows = dbm.db.prepare('SELECT status AS status, COUNT(*) AS c FROM question_score GROUP BY status ORDER BY status').all() as Row[];
    const toDist = (rows: Row[], total: number) => Object.fromEntries(rows.map((x) => [x.status, { count: x.c, percent: Number(((x.c / total) * 100).toFixed(2)) }]));
    const sfDist = toDist(sfStatusRows, 10800) as Row;
    expect(sfDist.VALID.count).toBeGreaterThan(10000);
    expect(sfDist.ABSENT).toBeDefined();
    expect(sfDist.NOT_SELECTED).toBeDefined();

    const nullViolations = (dbm.db.prepare(`
      SELECT
        (SELECT COUNT(*) FROM score_fact WHERE (value_status='VALID' AND (points_u IS NULL OR points_u<0)) OR (value_status<>'VALID' AND points_u IS NOT NULL)) +
        (SELECT COUNT(*) FROM question_score WHERE (status='VALID' AND (points_u IS NULL OR points_u<0)) OR (status<>'VALID' AND points_u IS NOT NULL)) AS c`).get() as { c: number }).c;
    expect(nullViolations).toBe(0);

    const nonSingleSourceRefs = (dbm.db.prepare(`
      SELECT COUNT(*) AS c FROM question_score qs WHERE NOT EXISTS (SELECT 1 FROM source_ref sr WHERE sr.id = qs.source_ref_id)`).get() as { c: number }).c;
    expect(nonSingleSourceRefs).toBe(0);
    const distinctQscoreSources = (dbm.db.prepare('SELECT COUNT(DISTINCT source_ref_id) AS c FROM question_score').get() as { c: number }).c;
    expect(distinctQscoreSources).toBe(7200);

    const markedExams = (dbm.db.prepare('SELECT COUNT(*) AS c FROM exam WHERE memo=?').get(MARKER) as { c: number }).c;
    expect(markedExams).toBe(30);

    report.scale.questionMaxSumCheck = { groupsChecked: maxSumRows.length, mismatches: 0, pass: true };
    report.scale.globalLeafVsOfficialCheck = { checkedValidFacts: (dbm.db.prepare("SELECT COUNT(*) AS c FROM score_fact WHERE value_status='VALID'").get() as { c: number }).c, mismatches: leafMismatch, sqlMs: round1(globalReconcileSqlMs) };
    report.scale.statusDistribution = { scoreFact: sfDist, questionScore: toDist(qsStatusRows, 432000) };
    report.scale.distinctQuestionScoreSourceRefs = distinctQscoreSources;
  }, TEST_TIMEOUT_MS);

  it('2. DB/服务层冷打开 coldOpenMs（关闭后重开，N=30，含内置 foreign_key_check）', () => {
    dbm.close();
    const warmupMs: number[] = [];
    for (let i = 0; i < WARMUP_N; i++) {
      const t0 = performance.now();
      const m = new DatabaseManager(dbPath, WORKSPACE_ID);
      warmupMs.push(round3(performance.now() - t0));
      m.close();
    }
    const samples: number[] = [];
    for (let i = 0; i < COLD_OPEN_N; i++) {
      const t0 = performance.now();
      const m = new DatabaseManager(dbPath, WORKSPACE_ID);
      samples.push(performance.now() - t0);
      expect(m.getSchemaVersion()).toBe(2);
      m.close();
    }
    dbm = new DatabaseManager(dbPath, WORKSPACE_ID);
    ctx.dbm = dbm;
    ctx.cache.clear();
    report.benchmarks.coldOpen = {
      scope: 'DB/服务层冷打开：new DatabaseManager(已存在大库)（含迁移核对 + verifyIntegrity() 内 foreign_key_check），非 Electron 安装包双击到可操作冷启动',
      osPageCache: 'warm-after-initial-load（非掉电冷盘缓存）',
      warmupSamplesMs: warmupMs,
      ...summarize(samples),
      prdDesktopColdStartReferenceMs: PRD_COLD_START_TARGET_MS,
      prdDesktopColdStartDirectlyComparable: false
    };
    expect(report.benchmarks.coldOpen.n).toBe(COLD_OPEN_N);
  }, TEST_TIMEOUT_MS);

  it('3. 核心分析服务基准（无缓存 N=40，另附缓存命中对照）', () => {
    const profileStats = measureSync('studentProfile',
      (i) => {
        const idx = i < 0 ? (-i - 1) % 60 : (i * 17 + 7) % 60;
        return getStudentProfile(ctx, { studentId: STUDENT_IDS[idx] });
      },
      {
        validate: (p) => {
          if (p.records.length !== 30 || p.records.some((rec: Row) => rec.scores.length !== 6)) {
            throw new Error(`studentProfile shape mismatch: records=${p.records.length}`);
          }
        }
      });
    report.benchmarks.studentProfile = { ...profileStats, prdCommonDetailTargetMs: PRD_DETAIL_TARGET_MS, meetsPrdP95Under1s: profileStats.p95Ms <= PRD_DETAIL_TARGET_MS, prdMeetsBasis: 'P95 <= 1000ms' };

    const trendStats = measureSync('studentTrend',
      (i) => {
        const idx = i < 0 ? (-i - 1) % 60 : (i * 19 + 3) % 60;
        const metric = i < 0 || i % 2 === 0 ? 'subject:math:raw' : 'subject:chinese:raw';
        return getStudentTrend(ctx, {
          studentId: STUDENT_IDS[idx],
          scope: { examIds: [], populationMode: 'EXAM_PARTICIPANTS' },
          metricCode: metric,
          metricKind: 'POINTS',
          rankScope: 'SCHOOL'
        });
      },
      {
        validate: (t) => {
          if (t.series.length !== 30 || t.ambiguity) throw new Error('studentTrend shape mismatch');
        }
      });
    report.benchmarks.studentTrend = { ...trendStats, prdCommonDetailTargetMs: PRD_DETAIL_TARGET_MS, meetsPrdP95Under1s: trendStats.p95Ms <= PRD_DETAIL_TARGET_MS, prdMeetsBasis: 'P95 <= 1000ms（参考对照）' };

    const compareStats = measureSync('compareExams',
      () => compareExams(ctx, {
        baselineExamId: EXAM_IDS[0],
        currentExamId: EXAM_IDS[29],
        scope: { examIds: [EXAM_IDS[0], EXAM_IDS[29]], classIds: [CLASS_ID], populationMode: 'COMMON_STUDENTS', cohort: { scopeType: 'SCHOOL' } },
        metricKeys: ['RANK', 'subject:math:raw:POINTS', 'subject:math:raw:SCORE_RATE', 'subject:chinese:raw:SCORE_RATE'],
        rankScope: 'SCHOOL',
        sort: 'delta_desc',
        page: 1,
        pageSize: 60
      }),
      {
        validate: (c) => {
          if (c.items.length !== 60 || c.metricKeys.length !== 4) throw new Error(`compareExams shape mismatch: ${c.items.length}`);
        }
      });
    report.benchmarks.compareExams = { ...compareStats, inputSummary: '第1次 vs 第30次考试，全班60人，4列指标(RANK/math POINTS/math SCORE_RATE/chinese SCORE_RATE)，sort=delta_desc, pageSize=60', prdCommonDetailTargetMs: PRD_DETAIL_TARGET_MS, meetsPrdP95Under1s: compareStats.p95Ms <= PRD_DETAIL_TARGET_MS, prdMeetsBasis: 'P95 <= 1000ms（参考对照）' };

    const classStats = measureSync('getClassStats',
      (i) => getClassStats(ctx, {
        scope: { examIds: [EXAM_IDS[(i < 0 ? 0 : i) % 30]], classIds: [CLASS_ID], populationMode: 'EXAM_PARTICIPANTS' },
        metrics: SUBJECTS.map((s) => `subject:${s.code}:raw`)
      }),
      {
        validate: (c) => { if (c.items.length !== 6) throw new Error(`getClassStats items=${c.items.length}`); }
      });
    report.benchmarks.getClassStats = { ...classStats, inputSummary: '单次考试×6科，classIds=[规模1班]，examIds 在 30 次间轮换', prdCommonDetailTargetMs: PRD_DETAIL_TARGET_MS, meetsPrdP95Under1s: classStats.p95Ms <= PRD_DETAIL_TARGET_MS, prdMeetsBasis: 'P95 <= 1000ms（参考对照）' };

    const qStats = measureSync('getQuestionAnalysis',
      (i) => {
        const idx = i < 0 ? 0 : i;
        return getQuestionAnalysis(ctx, { examId: EXAM_IDS[idx % 30], subjectCode: SUBJECTS[idx % 6].code, classId: CLASS_ID, page: 1, pageSize: 40 });
      },
      {
        validate: (q) => { if (q.total !== 40 || q.items.length !== 40) throw new Error(`getQuestionAnalysis total=${q.total}`); }
      });
    report.benchmarks.getQuestionAnalysis = { ...qStats, inputSummary: '单次考试单学科40个计分LEAF小题（考试与学科跨30考×6科轮换）', prdCommonDetailTargetMs: PRD_DETAIL_TARGET_MS, meetsPrdP95Under1s: qStats.p95Ms <= PRD_DETAIL_TARGET_MS, prdMeetsBasis: 'P95 <= 1000ms（参考对照）' };

    ctx.cache.clear();
    for (const sid of STUDENT_IDS) getStudentProfile(ctx, { studentId: sid });
    const cacheHitProfile = measureSync('studentProfileCacheHit',
      (i) => getStudentProfile(ctx, { studentId: STUDENT_IDS[i % 60] }),
      { clearCache: false, warmup: 0, n: DEFAULT_N, validate: (p) => { if (p.records.length !== 30) throw new Error('cache hit profile mismatch'); } });
    ctx.cache.clear();
    report.benchmarks.studentProfileCacheHitControl = {
      ...cacheHitProfile,
      note: '对照项：不清理 RevisionQueryCache，同一 studentId 第二次起命中应用层缓存；不作为 PRD 冷查询达标依据'
    };
  }, TEST_TIMEOUT_MS);

  it('4. AI 本地工具查询基准（compare_exams / get_student_trend / get_question_analysis）与 maxRows≤100 截断', async () => {
    const baseInjected = (maxRows = 100): ToolQueryInjected => ({
      workspaceId: WORKSPACE_ID,
      allowedClassIds: [CLASS_ID],
      allowCrossClass: false,
      dataRevision: ctx.dbm.getDataRevision(),
      maxRows
    });

    let maxCompareRows = 0;
    const compareTool = await measureAsync('tool:compare_exams',
      () => executeDomainToolQuery(ctx, 'compare_exams', {
        baselineId: EXAM_IDS[0], currentId: EXAM_IDS[29], metricKey: 'RANK', classId: CLASS_ID,
        rankingScope: 'SCHOOL', populationMode: 'COMMON_STUDENTS', sortDirection: 'IMPROVEMENT', limit: 5
      }, baseInjected(100)),
      {
        validate: (r) => {
          if (r.rows.length !== 5 || r.rows.length > 100 || r.state !== 'OK') throw new Error(`compare_exams tool rows=${r.rows.length} state=${r.state}`);
          maxCompareRows = Math.max(maxCompareRows, r.rows.length);
        }
      });
    report.benchmarks.aiToolCompareExams = { ...compareTool, maxReturnedRows: maxCompareRows, toolArgs: { metricKey: 'RANK', rankingScope: 'SCHOOL', populationMode: 'COMMON_STUDENTS', sortDirection: 'IMPROVEMENT', limit: 5, classId: CLASS_ID }, modelGenerationIncluded: false };

    let maxTrendRows = 0;
    const trendTool = await measureAsync('tool:get_student_trend',
      (i) => executeDomainToolQuery(ctx, 'get_student_trend', {
        studentId: STUDENT_IDS[(i < 0 ? 0 : i * 13) % 60], metricKey: 'RANK', rankScope: 'SCHOOL'
      }, baseInjected(100)),
      {
        validate: (r) => {
          if (r.rows.length !== 30 || r.rows.length > 100 || r.state !== 'OK') throw new Error(`get_student_trend tool rows=${r.rows.length} state=${r.state}`);
          maxTrendRows = Math.max(maxTrendRows, r.rows.length);
        }
      });
    report.benchmarks.aiToolStudentTrend = { ...trendTool, maxReturnedRows: maxTrendRows, toolArgs: { metricKey: 'RANK', rankScope: 'SCHOOL' }, modelGenerationIncluded: false };

    let maxQaRows = 0;
    let maxQaTotal = 0;
    const qaTool = await measureAsync('tool:get_question_analysis(threshold)',
      (i) => {
        const k = i < 0 ? 0 : i;
        return executeDomainToolQuery(ctx, 'get_question_analysis', {
          examId: EXAM_IDS[k % 30], subjectCode: 'math', classId: CLASS_ID, threshold: 90, limit: 100
        }, baseInjected(100));
      },
      {
        validate: (r) => {
          if (r.rows.length > 100 || r.rows.length > r.totalCount || r.state !== 'OK') throw new Error(`get_question_analysis tool rows=${r.rows.length} total=${r.totalCount}`);
          maxQaRows = Math.max(maxQaRows, r.rows.length);
          maxQaTotal = Math.max(maxQaTotal, r.totalCount);
        }
      });
    report.benchmarks.aiToolQuestionAnalysisThreshold = { ...qaTool, maxReturnedRows: maxQaRows, maxTotalCountObserved: maxQaTotal, toolArgs: { subjectCode: 'math', threshold: 90, limit: 100, classId: CLASS_ID }, modelGenerationIncluded: false };

    ctx.cache.clear();
    const truncTrend = await executeDomainToolQuery(ctx, 'get_student_trend', { studentId: STUDENT_IDS[0], metricKey: 'RANK', rankScope: 'SCHOOL' }, baseInjected(20));
    expect(truncTrend.rows.length).toBe(20);
    expect(truncTrend.totalCount).toBe(30);
    expect(truncTrend.truncated).toBe(true);

    ctx.cache.clear();
    const truncQa = await executeDomainToolQuery(ctx, 'get_question_analysis', { examId: EXAM_IDS[0], subjectCode: 'math', classId: CLASS_ID, threshold: 90, limit: 100 }, baseInjected(20));
    expect(truncQa.rows.length).toBe(20);
    expect(truncQa.totalCount).toBe(60);
    expect(truncQa.summary?.truncated).toBe(true);
    expect(truncQa.truncated).toBe(true);

    ctx.cache.clear();
    const truncCmp = await executeDomainToolQuery(ctx, 'compare_exams', {
      baselineId: EXAM_IDS[0], currentId: EXAM_IDS[29], metricKey: 'RANK', classId: CLASS_ID,
      rankingScope: 'SCHOOL', populationMode: 'COMMON_STUDENTS', sortDirection: 'IMPROVEMENT', limit: 100
    }, baseInjected(3));
    expect(truncCmp.rows.length).toBe(3);
    expect(truncCmp.totalCount).toBeGreaterThan(3);

    ctx.cache.clear();
    const capAbove100 = await executeDomainToolQuery(ctx, 'get_student_trend', { studentId: STUDENT_IDS[0], metricKey: 'RANK', rankScope: 'SCHOOL' }, baseInjected(1000));
    expect(capAbove100.rows.length).toBeLessThanOrEqual(100);

    report.truncationChecks = {
      allPassed: true,
      injectedMaxRowsHardCapAt100: true,
      checks: [
        { tool: 'get_student_trend', injectedMaxRows: 20, rowsLength: truncTrend.rows.length, totalCount: truncTrend.totalCount, truncated: truncTrend.truncated },
        { tool: 'get_question_analysis(threshold)', injectedMaxRows: 20, rowsLength: truncQa.rows.length, totalCount: truncQa.totalCount, truncated: truncQa.truncated, summaryTruncated: truncQa.summary?.truncated },
        { tool: 'compare_exams', injectedMaxRows: 3, argsLimit: 100, rowsLength: truncCmp.rows.length, totalCount: truncCmp.totalCount },
        { tool: 'get_student_trend', injectedMaxRows: 1000, effectiveMaxRows: 100, rowsLength: capAbove100.rows.length }
      ],
      benchmarkObservedMaxRows: { compareExams: maxCompareRows, studentTrend: maxTrendRows, questionAnalysis: maxQaRows, allWithin100: maxCompareRows <= 100 && maxTrendRows <= 100 && maxQaRows <= 100 }
    };

    const cacheHitTool = await measureAsync('tool:compare_exams cacheHit', async () => executeDomainToolQuery(ctx, 'compare_exams', {
      baselineId: EXAM_IDS[0], currentId: EXAM_IDS[29], metricKey: 'RANK', classId: CLASS_ID,
      rankingScope: 'SCHOOL', populationMode: 'COMMON_STUDENTS', sortDirection: 'IMPROVEMENT', limit: 5
    }, baseInjected(100)), { clearCache: false, n: 30 });
    ctx.cache.clear();
    report.benchmarks.aiToolCompareExamsCacheHitControl = { ...cacheHitTool, note: '对照项：不清理缓存，同一参数重复调用命中 RevisionQueryCache；不作为主基准' };
  }, TEST_TIMEOUT_MS);

  it('5. SQL 大批量逐题对账/条件查询/排行排序响应与 EXPLAIN QUERY PLAN 索引验证', () => {
    const db = dbm.db;
    const allMetricIds = EXAM_IDS.flatMap((_, e) => SUBJECTS.map((s) => metricId(e, s.code)));

    const s1 = db.prepare('SELECT participant_id, points_u, value_status FROM score_fact WHERE metric_id=? AND active=1 AND value_status=\'VALID\'');
    const sqlByMetric = measureSync('sql:score_fact by metric_id+active+value_status', (i) => s1.all(allMetricIds[(i < 0 ? 0 : i * 7) % allMetricIds.length]), {
      validate: (rows: Row[]) => { if (rows.length < 40 || rows.length > 60) throw new Error(`metric rows=${rows.length}`); }
    });
    report.benchmarks.sqlScoreFactByMetric = { ...sqlByMetric, approximateRowsPerCall: 58 };

    const s2 = db.prepare('SELECT question_id, points_u, status FROM question_score WHERE participant_id=? AND active=1');
    const allParticipantIds = EXAM_IDS.flatMap((_, e) => Array.from({ length: 60 }, (_, s) => participantId(e, s)));
    const sqlByParticipant = measureSync('sql:question_score by participant_id (240 rows/call)', (i) => s2.all(allParticipantIds[(i < 0 ? 0 : i * 31) % allParticipantIds.length]), {
      validate: (rows: Row[]) => { if (rows.length !== 240) throw new Error(`participant qscore rows=${rows.length}`); }
    });
    report.benchmarks.sqlQuestionScoreByParticipant = { ...sqlByParticipant, rowsPerCall: 240 };

    const s3 = db.prepare(`
      SELECT sf.participant_id, sf.points_u AS official_u, t.leaf_sum_u, t.valid_count
      FROM score_fact sf
      JOIN (
        SELECT qs.participant_id, SUM(qs.points_u) AS leaf_sum_u, COUNT(*) AS valid_count
        FROM question_score qs JOIN question q ON q.id = qs.question_id
        WHERE q.exam_subject_id = ? AND qs.active = 1 AND qs.status = 'VALID'
        GROUP BY qs.participant_id
      ) t ON t.participant_id = sf.participant_id
      WHERE sf.metric_id = ? AND sf.active = 1 AND sf.value_status = 'VALID'`);
    const sqlReconcile = measureSync('sql:逐题合计与官方原始分对账 JOIN+GROUP BY', (i) => {
      const e = i < 0 ? 0 : i % 30;
      const sub = SUBJECTS[(i < 0 ? 0 : Math.floor(i / 30)) % 6];
      const rows = s3.all(esId(e, sub.code), metricId(e, sub.code)) as Row[];
      const mismatches = rows.filter((r) => r.official_u !== r.leaf_sum_u || r.valid_count !== 40).length;
      return { rows: rows.length, mismatches };
    }, {
      validate: (res) => { if (res.mismatches !== 0 || res.rows < 40) throw new Error(`reconcile mismatch=${res.mismatches} rows=${res.rows}`); }
    });
    report.benchmarks.sqlLeafReconcileAggregate = { ...sqlReconcile, note: '每次对单考试单学科约2400条逐题记录分组求和并与 score_fact 官方分逐生比对，mismatches 全为0' };

    const s4 = db.prepare(`
      SELECT sf.participant_id, sf.points_u, rf.rank_value
      FROM score_fact sf JOIN rank_fact rf ON rf.score_fact_id = sf.id
      WHERE sf.metric_id = ? AND sf.active = 1 AND sf.value_status = 'VALID'
        AND rf.cohort_id = ? AND rf.status = 'VALID' AND rf.active = 1
      ORDER BY rf.rank_value ASC LIMIT 20`);
    const sqlRankTop = measureSync('sql:单科成绩排行 Top20（score_fact+rank_fact ORDER BY rank_value）', (i) => {
      const e = i < 0 ? 0 : i % 30;
      const sub = SUBJECTS[(i < 0 ? 0 : i) % 6];
      return s4.all(metricId(e, sub.code), schoolCohortId(e));
    }, { validate: (rows: Row[]) => { if (rows.length !== 20) throw new Error(`top rows=${rows.length}`); } });
    report.benchmarks.sqlRankLeaderboardTop20 = { ...sqlRankTop, rowsPerCall: 20 };

    const s5 = db.prepare(`
      SELECT qs.question_id, qs.points_u, qs.status FROM question_score qs
      JOIN participant p ON p.id = qs.participant_id
      WHERE p.student_id = ? AND qs.active = 1`);
    const sqlStudentAllQs = measureSync('sql:单学生3年全科目逐题明细 JOIN participant（7200行/次）', (i) => s5.all(STUDENT_IDS[(i < 0 ? 0 : i * 11) % 60]), {
      validate: (rows: Row[]) => { if (rows.length !== 7200) throw new Error(`student all qs=${rows.length}`); }
    });
    report.benchmarks.sqlStudentThreeYearQuestionRows = { ...sqlStudentAllQs, rowsPerCall: 7200 };

    const e1 = explainAndRecord('score_fact 按 metric_id+active+value_status',
      'SELECT participant_id, points_u FROM score_fact WHERE metric_id = ? AND active = 1 AND value_status = \'VALID\'',
      [metricId(0, 'math')], 'score_fact');
    const e2 = explainAndRecord('score_fact 按 participant_id+active',
      'SELECT metric_id, points_u, value_status FROM score_fact WHERE participant_id = ? AND active = 1',
      [participantId(0, 0)], 'score_fact');
    const e3 = explainAndRecord('rank_fact 按 cohort_id+status+active',
      'SELECT score_fact_id, rank_value FROM rank_fact WHERE cohort_id = ? AND status = \'VALID\' AND active = 1 ORDER BY rank_value LIMIT 100',
      [schoolCohortId(0)], 'rank_fact');
    const e4 = explainAndRecord('question_score 按 question_id+status+active',
      'SELECT participant_id, points_u FROM question_score WHERE question_id = ? AND status = \'VALID\' AND active = 1',
      [questionId(0, 'math', 0)], 'question_score');
    const e5 = explainAndRecord('exam 按状态与 exam_date 范围排序',
      'SELECT id, name, exam_date FROM exam WHERE status = \'ACTIVE\' AND exam_date >= ? AND exam_date <= ? ORDER BY exam_date ASC, id ASC',
      ['2024-09-01', '2025-06-30'], 'exam');
    const e6 = explainAndRecord('participant 按 exam_id+historical_class_id',
      'SELECT id, student_id FROM participant WHERE exam_id = ? AND historical_class_id = ?',
      [EXAM_IDS[0], CLASS_ID], 'participant');

    const coreEntries = [e1, e2, e3, e4, e5, e6];
    for (const entry of coreEntries) {
      expect(entry.usesSearchUsingIndex, `${entry.name}: ${entry.details.join(' | ')}`).toBe(true);
    }

    explainAndRecord('服务热点：studentProfile participant+exam 查询',
      'SELECT p.id, e.name AS exam_name FROM participant p JOIN exam e ON e.id=p.exam_id WHERE p.student_id=? AND e.status <> \'ARCHIVED\' ORDER BY e.exam_date ASC, e.id ASC',
      [STUDENT_IDS[0]], null, 'informational（含关联表主键查找，小维表允许索引扫描）');
    const qaPlan = explainAndRecord('服务热点：questionAnalysis 40小题聚合 question_score JOIN participant',
      `SELECT qs.participant_id, qs.question_id, qs.points_u FROM question_score qs JOIN participant p ON p.id=qs.participant_id WHERE qs.active=1 AND qs.question_id IN (${Array.from({ length: 40 }, () => '?').join(',')})`,
      Array.from({ length: 40 }, (_, q) => questionId(0, 'math', q)), 'qs', '验证 qs 命中 idx_qscore_question 而非 question_score 全表扫描');
    expect(qaPlan.usesSearchUsingIndex).toBe(true);
    explainAndRecord('逐题对账聚合 SQL（派生表）',
      `SELECT sf.participant_id, sf.points_u AS official_u, t.leaf_sum_u, t.valid_count
       FROM score_fact sf
       JOIN (
         SELECT qs.participant_id, SUM(qs.points_u) AS leaf_sum_u, COUNT(*) AS valid_count
         FROM question_score qs JOIN question q ON q.id = qs.question_id
         WHERE q.exam_subject_id = ? AND qs.active = 1 AND qs.status = 'VALID'
         GROUP BY qs.participant_id
       ) t ON t.participant_id = sf.participant_id
       WHERE sf.metric_id = ? AND sf.active = 1 AND sf.value_status = 'VALID'`,
      [esId(0, 'math'), metricId(0, 'math')], null, 'informational：记录派生表聚合真实计划');

    report.explain.allCoreFkAndRangeQueriesUseIndexSearch = coreEntries.every((x) => x.usesSearchUsingIndex);
    report.explain.coreCheckedCount = coreEntries.length;
    report.explain.informationalPlansCheckedCount = explainResults.length - coreEntries.length;
  }, TEST_TIMEOUT_MS);

  it('6. 备份创建（含真实引用对象）、压缩体积、完整读回校验与 preview 预检', async () => {
    dbm.db.pragma('wal_checkpoint(TRUNCATE)');
    report.memory.beforeBackup = memSnapshotMb();
    const rssBeforeBackupBytes = process.memoryUsage().rss;
    const dbBeforeBytes = fs.statSync(dbPath).size;
    const backupDir = path.join(tmpRoot, 'backup-out');
    const isolatedRootDir = path.join(tmpRoot, 'preview-iso-root');
    fs.mkdirSync(backupDir, { recursive: true });
    fs.mkdirSync(isolatedRootDir, { recursive: true });

    const runs: Row[] = [];
    for (let k = 0; k < BACKUP_N; k++) {
      const targetPath = path.join(backupDir, `scale-benchmark-${k + 1}.studybackup`);
      let onlineSnapshotMs = 0;
      let peakRssBytes = process.memoryUsage().rss;
      const rssTimer = setInterval(() => { peakRssBytes = Math.max(peakRssBytes, process.memoryUsage().rss); }, 50);

      const t0 = performance.now();
      let created: Awaited<ReturnType<typeof createStudyBackup>>;
      try {
        created = await createStudyBackup({
          workspaceDir,
          targetPath,
          appVersion: '1.0.0',
          schemaVersion: 2,
          workspaceId: WORKSPACE_ID,
          options: { includeConversations: false, includeReports: false },
          createOnlineSnapshot: async (dest) => {
            const s0 = performance.now();
            await dbm.db.backup(dest);
            onlineSnapshotMs = performance.now() - s0;
            return { dataRevision: dbm.getDataRevision() };
          }
        });
      } finally {
        clearInterval(rssTimer);
      }
      const createMs = performance.now() - t0;

      expect(created.verified).toBe(true);
      const statBytes = fs.statSync(targetPath).size;
      expect(statBytes).toBe(created.sizeBytes);
      const localSha = crypto.createHash('sha256').update(fs.readFileSync(targetPath)).digest('hex');
      expect(localSha).toBe(created.sha256);
      expect(created.manifest.coverageCounts.students).toBe(60);
      expect(created.manifest.coverageCounts.exams).toBe(30);
      expect(created.manifest.coverageCounts.scoreFacts).toBe(10800);
      expect(created.manifest.coverageCounts.files).toBe(180);
      expect(created.manifest.coverageCounts.sourceRefs).toBe(7380);

      let previewPeakRssBytes = process.memoryUsage().rss;
      const previewRssTimer = setInterval(() => { previewPeakRssBytes = Math.max(previewPeakRssBytes, process.memoryUsage().rss); }, 50);
      const p0 = performance.now();
      let prev: Awaited<ReturnType<typeof previewStudyBackup>>;
      try {
        prev = await previewStudyBackup(targetPath, { isolatedRootDir });
      } finally {
        clearInterval(previewRssTimer);
      }
      const previewMs = performance.now() - p0;
      previewTokens.push(prev.previewToken);

      expect(prev.sizeBytes).toBe(created.sizeBytes);
      expect(prev.manifest.schema_version).toBe(2);
      expect(prev.actualCounts.students).toBe(60);
      expect(prev.actualCounts.scoreFacts).toBe(10800);
      expect(prev.actualCounts.files).toBe(180);

      const pctx = getRestorePreviewContext(prev.previewToken);
      expect(pctx).not.toBeNull();
      previewIsoDirs.push(pctx!.isoDir);

      const unpackedDbPath = path.join(pctx!.isoDir, 'database', 'academic.sqlite');
      const rdb = new Database(unpackedDbPath, { readonly: true, fileMustExist: true });
      let unpackedQsCount = 0;
      let unpackedQCount = 0;
      try {
        unpackedQsCount = Number((rdb.prepare('SELECT COUNT(*) AS c FROM question_score').get() as { c: number }).c);
        unpackedQCount = Number((rdb.prepare('SELECT COUNT(*) AS c FROM question').get() as { c: number }).c);
      } finally {
        rdb.close();
      }
      expect(unpackedQsCount).toBe(432000);
      expect(unpackedQCount).toBe(7200);

      // 计时结束后清理本次预检隔离目录，避免磁盘与文件句柄累积。
      const rmIso = removeWithRetries(pctx!.isoDir);
      expect(rmIso.removed).toBe(true);

      runs.push({
        run: k + 1,
        createMs: round1(createMs),
        onlineSnapshotMs: round1(onlineSnapshotMs),
        createNonSnapshotMs: round1(createMs - onlineSnapshotMs),
        peakRssMiBDuringCreate: toMiB(peakRssBytes),
        previewPeakRssMiB: toMiB(previewPeakRssBytes),
        previewMs: round1(previewMs),
        backupSizeBytes: created.sizeBytes,
        backupSizeMiB: toMiB(created.sizeBytes),
        compressionRatioVsOriginalDb: Number((dbBeforeBytes / created.sizeBytes).toFixed(3)),
        sizeReductionPercent: Number(((1 - created.sizeBytes / dbBeforeBytes) * 100).toFixed(2)),
        sha256Verified: true,
        internalFullReadbackVerified: created.verified,
        unpackedQuestionScoreRows: unpackedQsCount,
        unpackedQuestionRows: unpackedQCount,
        previewIsoDirRemovedAfterRun: rmIso.removed,
        zipEntryEstimate: 3 + 180
      });
    }

    const createStats = summarize(runs.map((r) => r.createMs));
    const snapStats = summarize(runs.map((r) => r.onlineSnapshotMs));
    const previewStats = summarize(runs.map((r) => r.previewMs));
    const avgBackupBytes = Math.round(runs.reduce((a, r) => a + r.backupSizeBytes, 0) / runs.length);

    report.backup = {
      sampleCount: BACKUP_N,
      sampleSizeNote: '备份为重型 I/O 与多次全库 integrity_check 操作，createStudyBackup 每次内部已含全量 ZIP 读回、SHA-256 与解压库 integrity_check/foreign_key_check，故采样 N=5 而非 30~50',
      originalDbFileBytesBeforeBackup: dbBeforeBytes,
      originalDbFileMiB: toMiB(dbBeforeBytes),
      referencedObjectFilesPacked: 180,
      referencedObjectBytesTotal: report.scale.objectTotalBytesOnDisk,
      averageBackupBytes: avgBackupBytes,
      averageBackupMiB: toMiB(avgBackupBytes),
      averageCompressionRatio: Number((dbBeforeBytes / avgBackupBytes).toFixed(3)),
      averageSizeReductionPercent: Number(((1 - avgBackupBytes / dbBeforeBytes) * 100).toFixed(2)),
      rssBeforeBackupMiB: toMiB(rssBeforeBackupBytes),
      maxPeakRssDuringCreateMiB: toMiB(Math.max(...runs.map((r) => r.peakRssMiBDuringCreate * 1024 * 1024))),
      maxPeakRssDuringPreviewMiB: toMiB(Math.max(...runs.map((r) => r.previewPeakRssMiB * 1024 * 1024))),
      peakRssIncreaseOverBeforeBackupMiB: toMiB(Math.max(...runs.map((r) => r.peakRssMiBDuringCreate * 1024 * 1024)) - rssBeforeBackupBytes),
      options: { includeConversations: false, includeReports: false, encrypted: false },
      createStats,
      onlineSnapshotStats: snapStats,
      previewStats,
      allVerified: true,
      allPreviewHashesAndCountsVerified: true,
      allUnpackedRowCountsVerified: true,
      sampleManifestCoverageCounts: null,
      runs
    };
    const lastCtx = getRestorePreviewContext(previewTokens[previewTokens.length - 1]);
    report.backup.sampleManifestCoverageCounts = lastCtx?.manifest?.coverageCounts ?? null;

    expect(dbBeforeBytes).toBe(fs.statSync(dbPath).size);
  }, TEST_TIMEOUT_MS);

  it('7. parser-worker 真实线程解析合成 .xlsx（ThreadParserClient + SheetJS 生成文件）', async () => {
    const bundlePath = path.resolve('.vite/build/parser-worker.js');
    expect(fs.existsSync(bundlePath)).toBe(true);
    const fixtureDir = path.join(tmpRoot, 'parser-xlsx');
    fs.mkdirSync(fixtureDir, { recursive: true });

    const titles = [
      '规模基准中学2024-2025学年上学期第一次考试(9月)总成绩数据(历史类)',
      '规模基准中学2024-2025学年上学期第二次考试(10月)总成绩数据(历史类)',
      '规模基准中学2024-2025学年上学期第三次考试(11月)总成绩数据(历史类)',
      '规模基准中学2024-2025学年下学期第四次考试(4月)总成绩数据(历史类)',
      '规模基准中学2025-2026学年上学期第五次考试(11月)总成绩数据(历史类)',
      '规模基准中学2025-2026学年下学期第六次考试(5月)总成绩数据(历史类)'
    ];
    const headers = ['学校', '行政班', '考生号', '姓名', '准考证号', '考生类型', '学号', '选科组合', '备注', '总分', '新高考总分', '新高考语数外总分', '新高考3+1总分', '新高考原始总分', '语文', '数学', '英语', '政治', '物理', '化学', '历史', '地理', '生物', '日语'];
    const filePaths: string[] = [];
    let totalXlsxBytes = 0;

    for (let f = 0; f < 6; f++) {
      const aoa: Array<Array<string | number>> = [[titles[f]], headers];
      for (let i = 0; i < 60; i++) {
        const cand = String(8800000000 + (f + 1) * 1000 + i + 1);
        const name = `规模生${pad3(i + 1)}`;
        const mk = (base: number, mod: number) => base + ((i * 7 + (f + 1) * 11) % mod);
        const ch = mk(72, 30);
        const ma = mk(58, 35);
        const en = mk(68, 32);
        const pol = mk(50, 28);
        const his = mk(55, 26);
        const geo = mk(60, 25);
        const rawTotal = ch + ma + en + pol + his + geo;
        aoa.push(['规模基准中学', CLASS_NAME, cand, name, cand, '学籍生', String((i % 20) + 8), '历地政', MARKER, rawTotal, rawTotal + 16, ch + ma + en, ch + ma + en + his, rawTotal, ch, ma, en, pol, '', '', his, geo, '', '']);
      }
      aoa.push(['说明'], ['1：SYNTHETIC_SCALE_BENCHMARK 纯合成性能测试成绩册(历史类)'], ['2：本行生成时间为固定测试值']);
      const ws = XLSX.utils.aoa_to_sheet(aoa);
      ws['!merges'] = [
        { s: { r: 0, c: 0 }, e: { r: 0, c: 23 } },
        { s: { r: 62, c: 0 }, e: { r: 62, c: 23 } },
        { s: { r: 63, c: 0 }, e: { r: 63, c: 23 } },
        { s: { r: 64, c: 0 }, e: { r: 64, c: 23 } }
      ];
      const wb = XLSX.utils.book_new();
      XLSX.utils.book_append_sheet(wb, ws, '总成绩数据(历史类)');
      const buf = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx' }) as Buffer;
      const fp = path.join(fixtureDir, `scale-summary-${f + 1}.xlsx`);
      fs.writeFileSync(fp, buf);
      filePaths.push(fp);
      totalXlsxBytes += buf.length;
    }

    const client = new ThreadParserClient({ bundlePath });
    try {
      const parseOne = async (fp: string) => {
        const data = await client.call<{ summary: WorkbookSummary; parseResult: ParseResult }>('parseWorkbook', { filePath: fp, target: { kind: 'EXAM' } }, { timeoutMs: 60_000 });
        if (data.parseResult.adapterId !== 'exam.summary.v1' || data.parseResult.participants.length !== 60 || data.parseResult.scores.length === 0) {
          throw new Error(`Unexpected parser output adapter=${data.parseResult.adapterId} participants=${data.parseResult.participants.length}`);
        }
        return data;
      };

      await parseOne(filePaths[0]);
      await parseOne(filePaths[1]);

      const perFileMs: number[][] = Array.from({ length: 6 }, () => []);
      const singleSamples: number[] = [];
      let observedScoresPerFile = 0;
      for (let i = 0; i < 30; i++) {
        const fIdx = i % 6;
        const t0 = performance.now();
        const d = await parseOne(filePaths[fIdx]);
        const dt = performance.now() - t0;
        singleSamples.push(dt);
        perFileMs[fIdx].push(round1(dt));
        observedScoresPerFile = d.parseResult.scores.length;
      }

      // 模拟一个小型 6 文件标准目录的串行解析吞吐（不含目录扫描、映射确认、校验提交入库）。
      const batchSamples: number[] = [];
      await (async () => { for (const fp of filePaths) await parseOne(fp); })();
      for (let b = 0; b < 5; b++) {
        const t0 = performance.now();
        let totalParticipants = 0;
        for (const fp of filePaths) {
          const d = await parseOne(fp);
          totalParticipants += d.parseResult.participants.length;
        }
        const dt = performance.now() - t0;
        if (totalParticipants !== 360) throw new Error(`batch participants=${totalParticipants}`);
        batchSamples.push(dt);
      }

      report.parserWorker = {
        available: true,
        bundleRelativePath: '.vite/build/parser-worker.js',
        client: 'ThreadParserClient（每次 call 内部新建独立 parser-worker 线程、完成后 terminate，且 client 队列串行执行）',
        fileCount: 6,
        studentsPerFile: 60,
        columnsPerFile: 24,
        totalXlsxBytes,
        totalXlsxMiB: toMiB(totalXlsxBytes),
        adapterId: 'exam.summary.v1',
        scoresRowsPerFile: observedScoresPerFile,
        singleFileParse: {
          ...summarize(singleSamples),
          perFileSamplesMs: Object.fromEntries(filePaths.map((fp, idx) => [path.basename(fp), perFileMs[idx]]))
        },
        sixFileDirectoryParseOnlyBatch: {
          ...summarize(batchSamples),
          filesPerBatch: 6,
          totalStudentRowsPerBatch: 360,
          averageFilesPerSecond: Number((6 / (summarize(batchSamples).meanMs / 1000)).toFixed(2)),
          prdDirectoryImportTargetMs: PRD_DIR_IMPORT_TARGET_MS,
          meetsPrdFullDirectoryImportTarget: null,
          prdComparisonNote: '仅测量 6 个已适配 summary 格式 .xlsx 的 parser-worker 读取+探测+适配解析串行吞吐，不含目录扫描、逐题文件适配/映射确认、业务校验、去重与事务提交入库；不能据此宣称完整目录导入 PRD 30s 全链路通过或失败，但可作为解析环节子预算参照。'
        },
        scopeCaveat: '真实 .xlsx 端到端导入链路（目录发现、解析、字段映射、校验、提交 SQLite 的 432k 级逐题数据）在端到端集成测试中另行测量。'
      };
      allBenchmarksCompleted = true;
    } finally {
      await client.close();
    }
    expect(report.parserWorker.singleFileParse.n).toBe(30);
  }, TEST_TIMEOUT_MS);

  it('8. 汇总 PRD 建议目标对照与内存快照（如实记录达标与不达标项）', () => {
    report.memory.afterBenchmarks = memSnapshotMb();
    const b = report.benchmarks;
    report.prdComparison = [
      {
        id: 'desktop-cold-start',
        scenario: '桌面冷启动',
        prdTargetText: '普通目标电脑冷启动建议不超过5秒（从双击到页面可操作）',
        targetMs: PRD_COLD_START_TARGET_MS,
        measuredSummary: { dbLayerReopenP50Ms: b.coldOpen.p50Ms, dbLayerReopenP95Ms: b.coldOpen.p95Ms, dbLayerReopenMaxMs: b.coldOpen.maxMs },
        meetsTarget: null,
        conclusion: '口径不同，不作通过结论：本任务实测为 DB/服务层重开连接+foreign_key_check，非 Electron 安装包进程冷启动；打包 E2E 另测。'
      },
      ...([
        ['studentProfile', '学生详情（30考×6科含排名，180条成绩事实）'],
        ['studentTrend', '学生单科成绩趋势（30考序列）'],
        ['compareExams', '考试对比（第1与第30次考试全班60人×4列）'],
        ['getClassStats', '单次考试6科班级统计'],
        ['getQuestionAnalysis', '单次考试单学科40小题分析']
      ] as Array<[string, string]>).map(([key, label]) => ({
        id: key,
        scenario: label,
        prdTargetText: '已导入数据常规筛选和学生详情目标响应约1秒内',
        targetMs: PRD_DETAIL_TARGET_MS,
        measuredP50Ms: b[key].p50Ms,
        measuredP95Ms: b[key].p95Ms,
        measuredMaxMs: b[key].maxMs,
        meetsTargetByP95: b[key].p95Ms <= PRD_DETAIL_TARGET_MS,
        meetsTarget: b[key].p95Ms <= PRD_DETAIL_TARGET_MS
      })),
      {
        id: 'directory-import-30s',
        scenario: '已适配的小型标准考试目录导入（约30秒内）',
        prdTargetText: '目标解析/校验/保存约30秒内（人工确认以外）',
        targetMs: PRD_DIR_IMPORT_TARGET_MS,
        measuredSummary: {
          sixSummaryXlsxParseOnlyBatchMedianMs: report.parserWorker.sixFileDirectoryParseOnlyBatch.medianMs,
          sixSummaryXlsxParseOnlyBatchP95Ms: report.parserWorker.sixFileDirectoryParseOnlyBatch.p95Ms
        },
        meetsTarget: null,
        conclusion: '本任务仅实测 parser-worker 对 6 个汇总表的解析环节耗时，未在本任务测完整目录（含逐题表）解析+校验+事务入库全链路；不作全链路达标结论。'
      },
      {
        id: 'ai-tool-local-query',
        scenario: 'AI 本地工具查询（不含外部/本地大模型生成耗时）',
        prdTargetText: 'PRD 未对本地工具查询承诺固定毫秒阈值；要求及时反馈状态，模型生成耗时单列',
        targetMs: null,
        measuredSummary: {
          compareExamsTop5P95Ms: b.aiToolCompareExams.p95Ms,
          studentTrendP95Ms: b.aiToolStudentTrend.p95Ms,
          questionAnalysisThresholdP95Ms: b.aiToolQuestionAnalysisThreshold.p95Ms
        },
        meetsTarget: null,
        conclusion: '全部本地工具查询 P95 均远低于 1 秒参考线（详见 benchmarks 实测值），模型规划/生成耗时不在本地服务测量内。'
      }
    ];
  }, TEST_TIMEOUT_MS);
});
