import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ServiceWorkerClient } from '@main/workers/client';
import type { ImportPreview, JobState } from '@shared/contracts/import';

const requireLocal = createRequire(__filename);
const XLSX = requireLocal('xlsx') as typeof import('xlsx');
const Database = requireLocal('better-sqlite3') as typeof import('better-sqlite3');

let tmp = '';
let dbPath = '';
let client: ServiceWorkerClient;

async function call<T = any>(op: string, payload?: unknown): Promise<T> {
  return client.call<T>(op, payload, { timeoutMs: 180_000 });
}

async function createClassAndExam() {
  const init = await call('system.initializeInternal');
  const cls = await call('classes.create', { data: { schoolName: '示例中学', academicYear: '2026', grade: '高二', classCode: '14', name: '高二14班', selectionGroup: '历政地' }, guard: { expectedRevision: init.dataRevision } });
  const exam = await call('exams.create', {
    data: {
      name: '期末水平调研(6月)', examDate: '2026-07-08', examType: '期末', academicTerm: '高一下',
      subjects: [
        { subjectCode: 'chinese', maxRawU: 1500000 }, { subjectCode: 'math', maxRawU: 1500000 }, { subjectCode: 'english', maxRawU: 1500000 },
        { subjectCode: 'politics', maxRawU: 1000000 }, { subjectCode: 'history', maxRawU: 1000000 }, { subjectCode: 'geography', maxRawU: 1000000 }
      ]
    },
    guard: { expectedRevision: (cls as { dataRevision: number }).dataRevision }
  });
  return { classId: (cls as { item: { id: string } }).item.id, examId: (exam as { item: { id: string } }).item.id, examDetail: (exam as { item: Record<string, unknown> }).item };
}

async function discoverFile(fileName: string, target: { examId?: string; rosterClassId?: string; kindHint: 'ROSTER' | 'EXAM' }): Promise<string> {
  const sourcePath = path.resolve('tests/fixtures', fileName);
  const r = await call<{ jobId: string; state: JobState }>('imports.discoverInternal', {
    sourcePaths: [sourcePath],
    targetExamId: target.examId,
    rosterClassId: target.rosterClassId,
    kindHint: target.kindHint
  });
  expect(r.jobId).toBeTruthy();
  // Poll until non-transient phase
  let st = r.state;
  for (let i = 0; i < 30 && ['DISCOVERING', 'PARSING', 'COMMITTING'].includes(st.phase); i++) {
    await new Promise((res) => setTimeout(res, 300));
    st = await call<JobState>('imports.getImportJobState', { jobId: r.jobId });
  }
  return r.jobId;
}

async function tryResolve(jobId: string, resolutions: Array<Record<string, unknown>>) {
  try {
    return await call<{ resolvedCount: number; remainingBlockers: number }>('imports.resolveImportCandidates', { jobId, resolutions });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.includes('confirmBasis 未找到对应的指标')) return { resolvedCount: 0, remainingBlockers: -1 };
    throw err;
  }
}

async function resolveUntilPreviewReady(jobId: string, opts?: { preferBasis?: 'RAW' | 'OTHER'; label: string }): Promise<ImportPreview> {
  const preferBasis = opts?.preferBasis || 'RAW';
  let preview: ImportPreview | null = null;
  for (let round = 0; round < 10; round++) {
    preview = await call<ImportPreview>('imports.previewImport', { jobId });
    if (!preview.resolutionsRequired && preview.issueCounts.blocker === 0) return preview;

    // 1. Basis confirmations (independent call so no-op never aborts identity decisions).
    await tryResolve(jobId, [{ group: 'ALL_OTHER_BASIS', action: 'confirmBasis', scoreBasis: preferBasis, reason: '教师确认该来源计分口径' }]);

    // 2. Identity group rules (separate calls).
    await tryResolve(jobId, [{ group: 'ALL_SINGLE_CANDIDATE_NAMES', action: 'link', reason: '教师确认唯一无冲突同名候选关联' }]);
    await tryResolve(jobId, [{ group: 'ALL_NEW_PEOPLE', action: 'create', reason: '教师确认未匹配新人员建立独立档案' }]);

    // 3. Remaining unresolved persons one by one using exact unresolved DTO.
    const unresolved = await call<{ items: Array<Record<string, unknown>> }>('imports.getImportPage', { jobId, kind: 'unresolved', page: 1, pageSize: 200 });
    for (const u of unresolved.items) {
      const cid = String(u.candidateId);
      const sids = (u.suggestedStudentIds || u.studentIds || []) as string[];
      if (!u.ambiguous && !u.hasBlockingConflict && sids.length === 1) {
        await tryResolve(jobId, [{ candidateId: cid, action: 'link', studentId: sids[0], reason: '教师逐项核对确认关联' }]);
      } else if (u.suggestedAction === 'NEW' && !u.hasBlockingConflict) {
        await tryResolve(jobId, [{ candidateId: cid, action: 'create', reason: '教师逐项核对确认新建档案' }]);
      }
    }
  }
  const issues = await call<{ items: Array<Record<string, unknown>> }>('imports.getPage', { jobId, kind: 'issues', page: 1, pageSize: 50 }).catch(() => ({ items: [] }));
  throw new Error(`Preview blockers unresolved for ${opts?.label}: counts=${JSON.stringify(preview?.issueCounts)} sampleIssues=${JSON.stringify(issues.items.slice(0, 8)).slice(0, 1500)}`);
}

function sqlQuery<T = Record<string, unknown>>(sql: string, ...params: unknown[]): T[] {
  const ro = new Database(dbPath, { readonly: true, fileMustExist: true });
  try { return ro.prepare(sql).all(...params) as T[]; } finally { ro.close(); }
}

beforeAll(async () => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'st-e2e-pipe-'));
  fs.mkdirSync(path.join(tmp, 'objects/sha256'), { recursive: true });
  fs.mkdirSync(path.join(tmp, 'staging'), { recursive: true });
  dbPath = path.join(tmp, 'academic.sqlite');
  client = new ServiceWorkerClient({
    workerScriptPath: path.resolve('.vite/build/service-worker.js'),
    parserBundlePath: path.resolve('.vite/build/parser-worker.js'),
    dbPath,
    workspaceDir: tmp,
    workspaceId: 'ws-pipeline-e2e'
  });
  await client.start(60_000);
}, 120_000);

afterAll(async () => {
  if (client) await client.stop(false).catch(() => undefined);
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
}, 60_000);

describe('Full production-bundle pipeline: Main RPC -> service-worker -> parser-worker -> SQLite', () => {
  it('runs roster -> 24-col summary -> 99-col ranked -> history question reconstruction, idempotency, undo guard and restart', async () => {
    // 1. Roster 42
    const { classId, examId, examDetail } = await createClassAndExam();
    const rosterJob = await discoverFile('roster-42.xlsx', { rosterClassId: classId, kindHint: 'ROSTER' });
    const rosterState = await call<JobState>('imports.getImportJobState', { jobId: rosterJob });
    expect(rosterState.files[0]?.adapterId).toBe('roster.v1');
    const rosterPreview = await resolveUntilPreviewReady(rosterJob, { label: 'roster' });
    expect(rosterPreview.issueCounts.blocker).toBe(0);
    const rosterCommit = await call<{ batchId: string; dataRevision: number }>('imports.commitImport', { jobId: rosterJob, previewToken: rosterPreview.previewToken, expectedRevision: rosterPreview.baseRevision, confirmation: true });
    expect(rosterCommit.batchId).toBeTruthy();

    const studentsAfterRoster = await call<{ total: number; items: Array<{ id: string; displayName: string }> }>('students.list', { filter: { status: 'ACTIVE' }, page: 1, pageSize: 100 });
    expect(studentsAfterRoster.total).toBe(42);

    // 2. Summary 24 into E1
    const sumJob = await discoverFile('summary-24.xlsx', { examId, kindHint: 'EXAM' });
    const sumPreview = await resolveUntilPreviewReady(sumJob, { label: 'summary24', preferBasis: 'RAW' });
    const sumCommit = await call<{ batchId: string }>('imports.commitImport', { jobId: sumJob, previewToken: sumPreview.previewToken, expectedRevision: sumPreview.baseRevision, confirmation: true });

    const afterSummaryCount = sqlQuery<{ c: number }>("SELECT COUNT(*) c FROM score_fact sf JOIN participant p ON p.id=sf.participant_id WHERE p.exam_id=? AND sf.active=1", examId)[0].c;
    expect(afterSummaryCount).toBeGreaterThan(0);
    // Roster 42 + 2 summary-only = 44 distinct student records (36 overlapping linked, not duplicated!).
    const stuAfterSummary = sqlQuery<{ c: number }>("SELECT COUNT(*) c FROM student WHERE status='ACTIVE'")[0].c;
    expect(stuAfterSummary).toBe(44);
    // History metric: 36 VALID + 2 ABSENT (points_u null), true zero/NOT_SELECTED distinct
    const hisFacts = sqlQuery<{ value_status: string; c: number; nulls: number }>(
      `SELECT sf.value_status, COUNT(*) c, SUM(CASE WHEN sf.points_u IS NULL THEN 1 ELSE 0 END) nulls FROM score_fact sf
       JOIN score_metric sm ON sm.id=sf.metric_id WHERE sm.exam_id=? AND sm.metric_code LIKE 'subject:history:%' AND sf.active=1 GROUP BY sf.value_status`, examId
    );
    const hisValid = hisFacts.find((r) => r.value_status === 'VALID');
    const hisAbsent = hisFacts.find((r) => r.value_status === 'ABSENT');
    expect(hisValid?.c).toBe(36);
    expect(hisAbsent?.c).toBe(2);
    expect(hisAbsent?.nulls).toBe(2); // ABSENT points_u never 0

    // 6 roster students absent from historical table must NOT have any score_fact rows in E1.
    const allStuNow = sqlQuery<{ id: string }>('SELECT id FROM student WHERE status=\'ACTIVE\'');
    const noHistParticipants = sqlQuery<{ id: string }>('SELECT id FROM participant WHERE exam_id=?', examId).map((r) => r.id);
    const missingFromTable = allStuNow.filter((s) => !new Set(sqlQuery<{ student_id: string }>('SELECT student_id FROM participant WHERE exam_id=?', examId).map((r) => r.student_id)).has(s.id));
    expect(missingFromTable).toHaveLength(6);
    for (const m of missingFromTable) {
      const c = sqlQuery<{ c: number }>('SELECT COUNT(*) c FROM score_fact sf JOIN participant p ON p.id=sf.participant_id WHERE p.exam_id=? AND p.student_id=?', examId, m.id)[0].c;
      expect(c).toBe(0); // NOT in table -> never auto 0 / never auto absent fact
    }
    void noHistParticipants;

    // 3. Ranked 99 into same E1
    const rkJob = await discoverFile('ranked-summary-99.xlsx', { examId, kindHint: 'EXAM' });
    const rkState = await call<JobState>('imports.getImportJobState', { jobId: rkJob });
    expect(rkState.files[0]?.adapterId).toBe('exam.ranked-summary.v1');
    const rkPreview = await resolveUntilPreviewReady(rkJob, { label: 'ranked99', preferBasis: 'RAW' });
    await call('imports.commitImport', { jobId: rkJob, previewToken: rkPreview.previewToken, expectedRevision: rkPreview.baseRevision, confirmation: true });

    const afterRankedScoreCount = sqlQuery<{ c: number }>("SELECT COUNT(*) c FROM score_fact sf JOIN participant p ON p.id=sf.participant_id WHERE p.exam_id=? AND sf.active=1", examId)[0].c;
    expect(afterRankedScoreCount).toBe(afterSummaryCount); // complement ranks, never duplicate scores

    const rankScopes = sqlQuery<{ scope_type: string; c: number }>(
      `SELECT ec.scope_type, COUNT(*) c FROM rank_fact rf JOIN exam_cohort ec ON ec.id=rf.cohort_id WHERE ec.exam_id=? AND rf.active=1 AND rf.status='VALID' GROUP BY ec.scope_type`, examId
    );
    const scopeTypes = rankScopes.map((r) => r.scope_type);
    for (const st of ['CLASS', 'SCHOOL', 'DISTRICT', 'CITY', 'PROVINCE']) expect(scopeTypes).toContain(st);

    // Cross-check math values and SCHOOL rank against raw fixture read independently by SheetJS.
    const rankedWb = XLSX.read(fs.readFileSync(path.resolve('tests/fixtures/ranked-summary-99.xlsx')), { type: 'buffer', nodim: true });
    const rankedWs = rankedWb.Sheets[rankedWb.SheetNames[0]];
    const getCell = (r: number, c: number) => { const cell = rankedWs[XLSX.utils.encode_cell({ r, c })]; return cell ? cell.v : undefined; };
    // Row3 header index 2: math group starts at col AT=45? Find group where row 2 (index 1) is 数学.
    let mathGroupCol = -1;
    for (let c = 9; c < 99; c += 6) if (getCell(1, c) === '数学') { mathGroupCol = c; break; }
    expect(mathGroupCol).toBeGreaterThan(0);
    const firstRowName = getCell(3, 3);
    const firstRowMath = Number(getCell(3, mathGroupCol));
    const schoolRankColOffset = 4; // 分数0, 省1, 市2, 区3, 校4, 班5
    const expectedSchoolRank = Number(getCell(3, mathGroupCol + schoolRankColOffset));
    const dbRow = sqlQuery<{ points_u: number; rank_value: number }>(
      `SELECT sf.points_u, rf.rank_value FROM student s
       JOIN participant p ON p.student_id=s.id AND p.exam_id=?
       JOIN score_fact sf ON sf.participant_id=p.id AND sf.active=1
       JOIN score_metric sm ON sm.id=sf.metric_id AND sm.exam_id=? AND sm.metric_code LIKE 'subject:math:%'
       JOIN rank_fact rf ON rf.score_fact_id=sf.id AND rf.active=1
       JOIN exam_cohort ec ON ec.id=rf.cohort_id AND ec.scope_type='SCHOOL'
       WHERE s.display_name=?`, examId, examId, firstRowName
    );
    expect(dbRow.length).toBeGreaterThanOrEqual(1);
    expect(dbRow[0].points_u).toBe(Math.round(firstRowMath * 10000));
    expect(dbRow[0].rank_value).toBe(expectedSchoolRank);

    // 4. History question analysis: 36 S x 24 leaves reconstruction and school 109 stats separated
    const hisJob = await discoverFile('history-analysis.xlsx', { examId, kindHint: 'EXAM' });
    const hisState = await call<JobState>('imports.getImportJobState', { jobId: hisJob });
    expect(hisState.files[0]?.adapterId).toBe('exam.history-analysis.v1');
    const hisPreview = await resolveUntilPreviewReady(hisJob, { label: 'history-analysis', preferBasis: 'RAW' });
    await call('imports.commitImport', { jobId: hisJob, previewToken: hisPreview.previewToken, expectedRevision: hisPreview.baseRevision, confirmation: true });

    const leafInfo = sqlQuery<{ c: number; max_sum: number }>(
      `SELECT COUNT(*) c, SUM(q.max_u) max_sum FROM question q JOIN exam_subject es ON es.id=q.exam_subject_id WHERE es.exam_id=? AND q.node_kind='LEAF' AND q.count_in_total=1 AND q.active=1`, examId
    );
    expect(leafInfo[0].c).toBe(24);
    expect(leafInfo[0].max_sum).toBe(100 * 10000);

    const qScoreCount = sqlQuery<{ c: number }>(
      `SELECT COUNT(*) c FROM question_score qs JOIN participant p ON p.id=qs.participant_id JOIN question q ON q.id=qs.question_id WHERE p.exam_id=? AND qs.active=1 AND qs.status='VALID' AND q.node_kind='LEAF'`, examId
    )[0].c;
    expect(qScoreCount).toBe(36 * 24); // 864, never 42 roster or 109 school cohort

    const reconcileStates = sqlQuery<{ state: string; c: number }>(
      `SELECT qr.state, COUNT(*) c FROM question_reconcile qr JOIN participant p ON p.id=qr.participant_id WHERE p.exam_id=? GROUP BY qr.state`, examId
    );
    expect(reconcileStates.find((r) => r.state === 'MATCH')?.c).toBe(36);
    expect(reconcileStates.filter((r) => r.state !== 'MATCH').reduce((a, r) => a + r.c, 0)).toBe(0);

    const derivedLinks = sqlQuery<{ c: number }>(
      `SELECT COUNT(*) c FROM source_ref sr WHERE sr.source_kind='RULE_DERIVED'`
    );
    expect(derivedLinks[0].c).toBeGreaterThan(0);
    const schoolGroupStats = sqlQuery<{ c: number }>(
      `SELECT COUNT(*) c FROM group_metric gm JOIN exam_cohort ec ON ec.id=gm.cohort_id WHERE gm.exam_id=? AND ec.scope_type='SCHOOL' AND gm.valid_count=109 AND gm.active=1`, examId
    )[0].c;
    expect(schoolGroupStats).toBeGreaterThan(0);

    // Reconcile UI service check through worker RPC too
    const hisSubject = sqlQuery<{ id: string }>("SELECT id FROM exam_subject WHERE exam_id=? AND subject_code='history'", examId)[0].id;
    const recList = await call<{ total: number }>('questions.getQuestionReconcileList', { examSubjectId: hisSubject, page: 1, pageSize: 50 });
    expect(recList.total).toBe(36);

    // 5. Idempotency: re-import same summary file -> no new score facts, values unchanged.
    const repeatJob = await discoverFile('summary-24.xlsx', { examId, kindHint: 'EXAM' });
    const repeatPreview = await resolveUntilPreviewReady(repeatJob, { label: 'repeat-summary', preferBasis: 'RAW' });
    const repeatCommit = await call<{ counts: { insert: number; unchanged: number; update: number } }>('imports.commitImport', { jobId: repeatJob, previewToken: repeatPreview.previewToken, expectedRevision: repeatPreview.baseRevision, confirmation: true });
    const finalScoreCount = sqlQuery<{ c: number }>("SELECT COUNT(*) c FROM score_fact sf JOIN participant p ON p.id=sf.participant_id WHERE p.exam_id=? AND sf.active=1", examId)[0].c;
    expect(finalScoreCount).toBe(afterRankedScoreCount); // no duplicate fact rows
    expect(repeatCommit.counts.unchanged).toBeGreaterThan(0);

    // 6. Undo dependency protection (G-18): modify one score afterwards -> blind undo of summary batch blocked.
    const undoTarget = sqlQuery<{ id: string }>("SELECT id FROM score_fact WHERE batch_id=? LIMIT 1", sumCommit.batchId)[0].id;
    const rw = new Database(dbPath);
    try { rw.prepare('UPDATE score_fact SET points_u=points_u+10000, revision=revision+100 WHERE id=?').run(undoTarget); } finally { rw.close(); }
    // Note points_u still <= max_u and trigger unaffected. Verify previewUndo refuses blind rollback.
    const prevUndo = await call<{ canUndo: boolean; dependencies: unknown[] }>('imports.previewImportUndo', { batchId: sumCommit.batchId });
    expect(prevUndo.canUndo).toBe(false);
    expect(prevUndo.dependencies.length).toBeGreaterThan(0);
    const valBefore = sqlQuery<{ points_u: number }>('SELECT points_u FROM score_fact WHERE id=?', undoTarget)[0].points_u;

    // 7. Restart persistence across full service worker restart.
    await client.stop(false);
    client = new ServiceWorkerClient({
      workerScriptPath: path.resolve('.vite/build/service-worker.js'),
      parserBundlePath: path.resolve('.vite/build/parser-worker.js'),
      dbPath,
      workspaceDir: tmp,
      workspaceId: 'ws-pipeline-e2e'
    });
    await client.start(60_000);
    expect(sqlQuery<{ c: number }>('SELECT COUNT(*) c FROM question_score WHERE active=1')[0].c).toBe(864);
    expect(sqlQuery<{ points_u: number }>('SELECT points_u FROM score_fact WHERE id=?', undoTarget)[0].points_u).toBe(valBefore);
    const cov = await call<{ dataRevision: number }>('exams.getExamCoverage', { examId });
    expect(cov.dataRevision).toBeGreaterThan(0);
    void examDetail;
  }, 300_000);
});
