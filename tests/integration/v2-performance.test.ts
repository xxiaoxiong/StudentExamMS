import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { DatabaseManager } from '@service/database/connection';
import { RevisionQueryCache } from '@service/database/revision';
import type { ServiceContext } from '@service/application/context';
import {
  historyCompare, historyDashboard, historyExamList, historyExamOverview, historyQuestions, historyStudents
} from '@service/application/history-analysis';
import { HISTORY_RAW_METRIC } from '@shared/history-domain';
import { SUBJECT_DEFAULTS } from '@shared/contracts/domain';
import { nowIso } from '@shared/contracts/common';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'st-v2-perf-'));
const managers: DatabaseManager[] = [];
afterAll(() => {
  for (const m of managers) { try { m.close(); } catch { /* already closed */ } }
  for (let i = 0; i < 5; i++) { try { fs.rmSync(tmp, { recursive: true, force: true }); break; } catch { /* retry */ } }
});

function percentile(sorted: number[], p: number): number {
  if (!sorted.length) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Number(sorted[idx].toFixed(2));
}

async function bench(name: string, fn: () => Promise<void> | void, rounds = 7) {
  const samples: number[] = [];
  for (let i = 0; i < rounds; i++) {
    const t0 = performance.now();
    await fn();
    samples.push(performance.now() - t0);
  }
  samples.sort((a, b) => a - b);
  return { name, runs: rounds, p50Ms: percentile(samples, 50), p95Ms: percentile(samples, 95), minMs: Number(samples[0].toFixed(2)), maxMs: Number(samples[samples.length - 1].toFixed(2)) };
}

/** Synthetic history data only: 60 students, N exams, 40 LEAF questions per exam, with absent +真0 cases. */
function seedHistoryData(db: any, STUDENTS: number, EXAMS: number, QUESTIONS: number) {
  const ts = nowIso();
  const seed = db.transaction(() => {
    for (const s of SUBJECT_DEFAULTS) db.prepare('INSERT INTO subject(id,code,display_name,group_name,is_active,created_at,updated_at,revision) VALUES(?,?,?,?,1,?,?,0)').run(`sub_${s.code}`, s.code, s.displayName, s.group, ts, ts);
    db.prepare('INSERT INTO class(id,school_name,academic_year,grade,class_code,name,status,created_at,updated_at,revision) VALUES(?,?,?,?,?,?,?,?,?,0)').run('c1', '示例中学', '2024-2025', '高二', '01', '高二1班', 'ACTIVE', ts, ts);
    const insStudent = db.prepare('INSERT INTO student(id,display_name,status,created_at,updated_at,revision) VALUES(?,?,?,?,?,0)');
    const insMem = db.prepare('INSERT INTO class_membership(id,student_id,class_id,from_date,to_date,status,created_at,updated_at,revision) VALUES(?,?,?,?,?,?,?,?,0)');
    for (let s = 0; s < STUDENTS; s++) {
      insStudent.run(`s${s}`, `学生${String(s + 1).padStart(2, '0')}`, 'ACTIVE', ts, ts);
      insMem.run(`cm_s${s}`, `s${s}`, 'c1', '2024-09-01', null, 'ACTIVE', ts, ts);
    }
    db.prepare('INSERT INTO file_object(sha256,size_bytes,mime,relative_path,retention_state,created_at,updated_at,revision) VALUES(?,?,?,?,?,?,?,0)').run('c'.repeat(64), 52000, 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', 'objects/cc/perf.xlsx', 'ACTIVE', ts, ts);
    db.prepare('INSERT INTO import_batch(id,exam_id,kind,state,job_fingerprint,base_revision,created_at,updated_at,revision) VALUES(?,?,?,?,?,?,?,?,0)').run('batch_perf', null, 'EXAM', 'COMMITTED', 'fp-perf', 0, ts, ts);
    db.prepare('INSERT INTO import_file(id,batch_id,sha256,display_name,original_relpath,kind,status,created_at,updated_at,revision) VALUES(?,?,?,?,?,?,?,?,?,0)').run('if_perf', 'batch_perf', 'c'.repeat(64), 'perf.xlsx', 'imports/perf.xlsx', 'EXAM', 'COMMITTED', ts, ts);
    db.prepare("INSERT INTO source_ref(id,import_file_id,sheet_name,cell_range,row_number,column_label,source_kind,locator_json,description,created_at,updated_at,revision) VALUES(?,?,?,?,?,?,?,?,?,?,?,0)").run('sr_perf', 'if_perf', '历史', 'A2', 2, '历史', 'DIRECT_CELL', '{"perf":"synthetic"}', '合成性能来源', ts, ts);

    const insExam = db.prepare('INSERT INTO exam(id,name,exam_date,exam_type,status,created_at,updated_at,revision) VALUES(?,?,?,?,?,?,?,0)');
    const insEs = db.prepare('INSERT INTO exam_subject(id,exam_id,subject_code,max_raw_u,status,created_at,updated_at,revision) VALUES(?,?,?,?,?,?,?,0)');
    const insMetric = db.prepare('INSERT INTO score_metric(id,exam_id,exam_subject_id,metric_code,kind,score_basis,max_u,display_name,created_at,updated_at,revision) VALUES(?,?,?,?,?,?,?,?,?,?,0)');
    const insPart = db.prepare('INSERT INTO participant(id,exam_id,student_id,historical_class_id,class_label_snapshot,participation_state,source_ref_id,created_at,updated_at,revision) VALUES(?,?,?,?,?,?,?,?,?,0)');
    const insFact = db.prepare('INSERT INTO score_fact(id,participant_id,metric_id,points_u,value_status,quality,source_ref_id,origin,active,created_at,updated_at,revision) VALUES(?,?,?,?,?,?,?,?,1,?,?,0)');
    const insQ = db.prepare('INSERT INTO question(id,exam_subject_id,external_code,display_number,parent_id,node_kind,section_key,max_u,count_in_total,display_order,source_ref_id,active,created_at,updated_at,revision) VALUES(?,?,?,?,?,?,?,?,?,?,?,1,?,?,0)');
    const insQs = db.prepare('INSERT INTO question_score(id,participant_id,question_id,points_u,status,origin,quality,source_ref_id,active,created_at,updated_at,revision) VALUES(?,?,?,?,?,?,?,?,1,?,?,0)');

    for (let e = 0; e < EXAMS; e++) {
      const examId = `e${String(e + 1).padStart(2, '0')}`;
      const month = (e % 12) + 1;
      const year = 2024 + Math.floor(e / 12);
      const date = `${year}-${String(month).padStart(2, '0')}-15`;
      insExam.run(examId, `历史第${e + 1}次月考`, date, 'EXAM', 'ACTIVE', ts, ts);
      insEs.run(`es_${examId}`, examId, 'history', 1000000, 'ACTIVE', ts, ts);
      insMetric.run(`m_${examId}`, examId, `es_${examId}`, HISTORY_RAW_METRIC, 'SUBJECT', 'RAW', 1000000, '历史原始分', ts, ts);
      for (let q = 0; q < QUESTIONS; q++) {
        const qid = `q_${examId}_${q}`;
        insQ.run(qid, `es_${examId}`, `Q${q + 1}`, `Q${q + 1}`, null, 'LEAF', 'S1', 25000, 1, q + 1, 'sr_perf', ts, ts);
      }
      for (let s = 0; s < STUDENTS; s++) {
        const absent = (s === 5 && e === EXAMS - 1) || (s === 17 && e === EXAMS - 1);
        const zero = s === 11 && e === EXAMS - 1;
        const pid = `p_${examId}_s${s}`;
        insPart.run(pid, examId, `s${s}`, 'c1', '高二1班', absent ? 'ABSENT' : 'PARTICIPATING', 'sr_perf', ts, ts);
        const score = absent ? 0 : zero ? 0 : Math.max(0, Math.min(100, 55 + ((s * 7 + e * 3) % 41)));
        const pointsU = score * 10000;
        insFact.run(`sf_${examId}_s${s}`, pid, `m_${examId}`, absent ? null : pointsU, absent ? 'ABSENT' : 'VALID', 'VERIFIED', 'sr_perf', 'IMPORTED', ts, ts);
        if (!absent) {
          let remaining = pointsU;
          for (let q = 0; q < QUESTIONS; q++) {
            const maxU = 25000;
            const share = q === QUESTIONS - 1 ? remaining : Math.min(remaining, Math.floor(pointsU / QUESTIONS / 100) * 100 + ((s + q + e) % 1500));
            const val = Math.max(0, Math.min(maxU, share - (q % 3) * 2500 + ((s + q) % 2 === 0 ? 2500 : 0)));
            const safe = Math.max(0, Math.min(maxU, val));
            remaining = Math.max(0, remaining - safe);
            insQs.run(`qs_${examId}_s${s}_q${q}`, pid, `q_${examId}_${q}`, safe, 'VALID', 'IMPORTED', 'VERIFIED', 'sr_perf', ts, ts);
          }
        }
      }
    }
  });
  seed();
}

function sqliteFootprint(file: string) {
  let total = 0;
  for (const p of [file, `${file}-wal`, `${file}-shm`]) {
    if (fs.existsSync(p)) total += fs.statSync(p).size;
  }
  return total;
}

function diskStats() {
  try {
    const st = fs.statfsSync(tmp);
    const total = Number(st.blocks) * Number(st.bsize);
    const free = Number(st.bavail) * Number(st.bsize);
    return { totalGB: Number((total / 1024 ** 3).toFixed(2)), freeGB: Number((free / 1024 ** 3).toFixed(2)) };
  } catch {
    return null;
  }
}

describe('V2 performance & reliability benchmark (V2-602)', () => {
  it('60 students × 30 history exams × 40 questions: p50/p95, 1/10/30 tiers, reopen/switch, hardware/disk/package delta', async () => {
    const STUDENTS = 60; const EXAMS = 30; const QUESTIONS = 40;
    const mainFile = path.join(tmp, 'academic.sqlite');
    let dbm = new DatabaseManager(mainFile, 'ws-perf');
    managers.push(dbm);
    const seedStart = Date.now();
    seedHistoryData(dbm.db, STUDENTS, EXAMS, QUESTIONS);
    const seedMs = Date.now() - seedStart;
    const factCount = dbm.db.prepare("SELECT COUNT(*) AS c FROM score_fact WHERE active=1 AND value_status='VALID'").get() as { c: number };
    const qsCount = dbm.db.prepare("SELECT COUNT(*) AS c FROM question_score WHERE active=1 AND status='VALID'").get() as { c: number };
    expect(factCount.c).toBeGreaterThanOrEqual((STUDENTS - 2) * EXAMS);
    expect(qsCount.c).toBeGreaterThanOrEqual((STUDENTS - 2) * EXAMS * QUESTIONS);

    const ctx: ServiceContext = { dbm, workspaceDir: tmp, cache: new RevisionQueryCache() };
    const latestExamId = `e${String(EXAMS).padStart(2, '0')}`;
    const prevExamId = `e${String(EXAMS - 1).padStart(2, '0')}`;

    // Scale tiers 1 / 10 exams (30-exam tier is the main database below) to catch linear-scaling issues.
    const tiers: Array<Record<string, unknown>> = [];
    for (const tierExams of [1, 10]) {
      const file = path.join(tmp, `tier-${tierExams}.sqlite`);
      const tierDb = new DatabaseManager(file, `ws-tier-${tierExams}`);
      managers.push(tierDb);
      const t0 = Date.now();
      seedHistoryData(tierDb.db, STUDENTS, tierExams, QUESTIONS);
      const tierSeedMs = Date.now() - t0;
      const tierCtx: ServiceContext = { dbm: tierDb, workspaceDir: tmp, cache: new RevisionQueryCache() };
      const lastId = `e${String(tierExams).padStart(2, '0')}`;
      const dash = await bench(`tier${tierExams}:historyDashboard(latest)`, () => {
        const d = historyDashboard(tierCtx, { scope: { classIds: ['c1'], examId: lastId, metricCode: HISTORY_RAW_METRIC } }) as any;
        if (!d.hasData) throw new Error('unexpected dashboard');
      }, 5);
      const list = await bench(`tier${tierExams}:historyExamList`, () => {
        const l = historyExamList(tierCtx, { classId: 'c1' }) as any;
        if (l.items.length !== tierExams) throw new Error('unexpected exam list');
      }, 5);
      tiers.push({ exams: tierExams, students: STUDENTS, questionsPerExam: QUESTIONS, seedMs: tierSeedMs, dbSizeBytes: sqliteFootprint(file), operations: [dash, list] });
      tierDb.close();
      for (const op of [dash, list]) expect(op.p50Ms, `${op.name} p50=${op.p50Ms}ms`).toBeLessThanOrEqual(1500);
    }

    const results = [];
    results.push(await bench('historyDashboard(latest)', () => {
      const d = historyDashboard(ctx, { scope: { classIds: ['c1'], examId: latestExamId, metricCode: HISTORY_RAW_METRIC } }) as any;
      if (!d.hasData || d.metrics.validCount !== STUDENTS - 2) throw new Error('unexpected dashboard result');
    }));
    results.push(await bench('historyExamOverview(latest)', () => {
      const o = historyExamOverview(ctx, { examId: latestExamId, classId: 'c1' }) as any;
      if (!o.hasHistory || o.metric.validCount !== STUDENTS - 2) throw new Error('unexpected overview');
    }));
    results.push(await bench('historyCompare(prev,latest)', () => {
      const c = historyCompare(ctx, { baselineExamId: prevExamId, currentExamId: latestExamId, classId: 'c1' }) as any;
      if (c.commonStudentCount !== STUDENTS) throw new Error('unexpected compare');
    }, 5));
    results.push(await bench('historyStudents(page50)', () => {
      const s = historyStudents(ctx, { classId: 'c1', page: 1, pageSize: 50 }) as any;
      if (s.total < STUDENTS) throw new Error('unexpected students');
    }, 3));
    results.push(await bench('historyQuestions(latest,200)', () => {
      const q = historyQuestions(ctx, { examId: latestExamId, classId: 'c1', page: 1, pageSize: 200 }) as any;
      if (q.total !== QUESTIONS) throw new Error('unexpected questions');
    }));
    results.push(await bench('historyExamList(all30)', () => { historyExamList(ctx, { classId: 'c1' }); }));

    // Frequent scope switching between two exams (dashboard + overview alternating).
    let switchIdx = 0;
    results.push(await bench('historyScopeSwitch(10x dashboard+overview)', () => {
      const examId = switchIdx % 2 === 0 ? latestExamId : prevExamId;
      switchIdx += 1;
      historyDashboard(ctx, { scope: { classIds: ['c1'], examId, metricCode: HISTORY_RAW_METRIC } });
      historyExamOverview(ctx, { examId, classId: 'c1' });
    }, 10));

    // Restart/reopen persistence: close and reopen the same SQLite database, then run the first query.
    dbm.close();
    const reopenStart = performance.now();
    dbm = new DatabaseManager(mainFile, 'ws-perf');
    const reopenMs = Number((performance.now() - reopenStart).toFixed(2));
    managers.push(dbm);
    const reopenCtx: ServiceContext = { dbm, workspaceDir: tmp, cache: new RevisionQueryCache() };
    const firstAfterReopen = await bench('historyExamOverview(after reopen)', () => {
      const o = historyExamOverview(reopenCtx, { examId: latestExamId, classId: 'c1' }) as any;
      if (!o.hasHistory || o.metric.validCount !== STUDENTS - 2) throw new Error('unexpected overview after reopen');
    }, 1);
    results.push(firstAfterReopen);

    const dbFootprint = sqliteFootprint(mainFile);
    const report = {
      generatedAt: new Date().toISOString(),
      scale: { students: STUDENTS, exams: EXAMS, questionsPerExam: QUESTIONS, validScoreFacts: factCount.c, validQuestionScores: qsCount.c, absentCases: 2, trueZeroCases: 1, tiers: [1, 10, 30] },
      environment: {
        platform: process.platform, arch: process.arch, cpus: os.cpus().length, cpuModel: os.cpus()[0]?.model || 'unknown',
        totalMemMB: Math.round(os.totalmem() / 1024 / 1024), node: process.version,
        electron: process.env.ELECTRON_RUN_AS_NODE === '1' ? process.versions.electron || '37.x (electron run-as-node)' : null,
        electronRunAsNode: process.env.ELECTRON_RUN_AS_NODE === '1'
      },
      disk: diskStats(),
      memory: { rssMB: Math.round(process.memoryUsage().rss / 1024 / 1024) },
      seedMs,
      reopenMs,
      dbSizeBytes: dbFootprint,
      dbSizeNote: 'SQLite 主库 + WAL/SHM 文件总占用（性能测试结束时）',
      operations: results,
      tiers,
      packageEvidence: {
        file: 'docs/v2/evidence/package-size.json',
        generator: 'scripts/v2-package-size.mjs',
        note: '最终 Setup/zip/asar 与 V1 1.0.1 安装包的体积及哈希对比在最终构建后写入 package-size.json。'
      },
      thresholds: { historyDashboardP95Ms: 1500, historyExamOverviewP95Ms: 1500, historyCompareP95Ms: 1500, historyStudentsP95Ms: 4000, historyQuestionsP95Ms: 1200, tierP50Ms: 1500 }
    };
    const outDir = path.resolve('docs/v2/evidence');
    fs.mkdirSync(outDir, { recursive: true });
    fs.writeFileSync(path.join(outDir, 'performance.json'), JSON.stringify(report, null, 2) + '\n');
    console.log('[V2 perf]', JSON.stringify(report.operations));
    console.log('[V2 perf tiers]', JSON.stringify(tiers));

    for (const op of results) {
      const limit = op.name.startsWith('historyDashboard') ? 1500
        : op.name.startsWith('historyExamOverview') ? 1500
          : op.name.startsWith('historyCompare') ? 1500
            : op.name.startsWith('historyStudents') ? 4000
              : op.name.startsWith('historyQuestions') ? 1200 : 1500;
      expect(op.p95Ms, `${op.name} p95=${op.p95Ms}ms`).toBeLessThanOrEqual(limit);
    }
  }, 120_000);
});
