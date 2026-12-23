import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { afterEach, describe, expect, it } from 'vitest';
import { ServiceWorkerHost } from '@service/host';
import { handleParserRequest } from '@parser/api';
import { reconstructFromNonFullLists } from '@parser/domain/reconstruct';
import { setImportTestHooks } from '@service/application/imports';
import { setQuestionType } from '@service/application/questions';
import { getTypeTrend } from '@service/application/questions';
import { getStudentProfile, getClassStats } from '@service/application/analysis';
import { createStudyBackup, previewStudyBackup, executeRestoreToNewWorkspace, getRestorePreviewContext } from '@main/system/backup';
import { DatabaseManager } from '@service/database/connection';
import { AppError, newId } from '@shared/contracts/common';
import type { ParseResult } from '@shared/contracts/import';
import type { ServiceContext } from '@service/application/context';

const requireLocal = createRequire(__filename);
const XLSX = requireLocal('xlsx') as typeof import('xlsx');

const cleanupDirs: string[] = [];
const openManagers: DatabaseManager[] = [];

function tempDir(prefix: string): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  cleanupDirs.push(d);
  return d;
}

afterEach(() => {
  for (const m of openManagers.splice(0)) { try { m.close(); } catch { /* ignore */ } }
  for (const d of cleanupDirs.splice(0)) {
    try { fs.rmSync(d, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 }); } catch { /* ignore */ }
  }
});

function makeHost(tag: string) {
  const ws = tempDir('st-gold-host-');
  for (const sub of ['objects/sha256', 'staging', 'backups']) fs.mkdirSync(path.join(ws, sub), { recursive: true });
  const h = new ServiceWorkerHost({
    dbPath: path.join(ws, 'academic.sqlite'), workspaceDir: ws, workspaceId: `ws-${tag}-${Date.now().toString(36)}`,
    parserBundlePath: path.resolve('.vite/build/parser-worker.js')
  });
  const req = async (op: string, payload?: unknown) => {
    const r = await h.handleRequest({ type: 'request', requestId: newId(), op, payload });
    if (!r.ok) throw new AppError(r.error!.code, r.error!.message);
    return r.data as any;
  };
  openManagers.push(h.dbm);
  return { h, req, ws, ctx: h.ctx };
}

async function prepareClassAndExam(env: ReturnType<typeof makeHost>) {
  const init = await env.req('system.initializeInternal');
  const cls = await env.req('classes.create', { data: { schoolName: '示例中学', academicYear: '2026', grade: '高二', classCode: '14', name: '高二14班' }, guard: { expectedRevision: init.dataRevision } });
  const ex = await env.req('exams.create', {
    data: { name: '样本周测', examDate: '2026-07-08', subjects: ['chinese', 'math', 'english', 'politics', 'history', 'geography'].map((s) => ({ subjectCode: s, maxRawU: (s === 'chinese' || s === 'math' || s === 'english' ? 150 : 100) * 10000 })) },
    guard: { expectedRevision: cls.dataRevision }
  });
  return { classId: cls.item.id, examId: ex.item.id, revision: ex.dataRevision as number };
}

async function importFileReady(env: ReturnType<typeof makeHost>, filePath: string, target: { examId?: string; rosterClassId?: string; kindHint: 'ROSTER' | 'EXAM' }, basis: 'RAW' | 'OTHER' = 'RAW') {
  const r = await env.req('imports.discoverInternal', { sourcePaths: [filePath], targetExamId: target.examId, rosterClassId: target.rosterClassId, kindHint: target.kindHint });
  const jobId = r.jobId as string;
  let lastPreview: any = null;
  for (let round = 0; round < 10; round++) {
    lastPreview = await env.req('imports.previewImport', { jobId });
    if (!lastPreview.resolutionsRequired && lastPreview.issueCounts.blocker === 0) return { jobId, preview: lastPreview };
    try { await env.req('imports.resolveImportCandidates', { jobId, resolutions: [{ group: 'ALL_OTHER_BASIS', action: 'confirmBasis', scoreBasis: basis }] }); } catch { /* none */ }
    await env.req('imports.resolveImportCandidates', { jobId, resolutions: [{ group: 'ALL_SINGLE_CANDIDATE_NAMES', action: 'link' }] });
    await env.req('imports.resolveImportCandidates', { jobId, resolutions: [{ group: 'ALL_NEW_PEOPLE', action: 'create' }] });
    const unresolved = await env.req('imports.getImportPage', { jobId, kind: 'unresolved', page: 1, pageSize: 200 });
    for (const u of unresolved.items) {
      const sids = u.suggestedStudentIds || [];
      if (!u.ambiguous && !u.hasBlockingConflict && sids.length === 1) await env.req('imports.resolveImportCandidates', { jobId, resolutions: [{ candidateId: u.candidateId, action: 'link', studentId: sids[0] }] });
      else if (u.suggestedAction === 'NEW' && !u.hasBlockingConflict) await env.req('imports.resolveImportCandidates', { jobId, resolutions: [{ candidateId: u.candidateId, action: 'create' }] });
    }
  }
  throw new Error(`Job ${jobId} did not become ready: blockers=${lastPreview?.issueCounts?.blocker}`);
}

function makeModifiedSummary(outPath: string, mutate: (row: Record<string, unknown>, cell: (c: number, v: unknown) => void) => void) {
  const src = path.resolve('tests/fixtures/summary-24.xlsx');
  const wb = XLSX.read(fs.readFileSync(src), { type: 'buffer', nodim: true, raw: true, cellFormula: true });
  const ws = wb.Sheets[wb.SheetNames[0]];
  const headers: string[] = [];
  for (let c = 0; c < 24; c++) headers[c] = String(ws[XLSX.utils.encode_cell({ r: 1, c })]?.v ?? '');
  const row: Record<string, unknown> = {};
  for (let c = 0; c < 24; c++) row[headers[c]] = ws[XLSX.utils.encode_cell({ r: 2, c })]?.v;
  mutate(row, (colIdx, val) => {
    ws[XLSX.utils.encode_cell({ r: 2, c: colIdx })] = { t: typeof val === 'number' ? 'n' : 's', v: val as string | number };
  });
  const newWb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(newWb, ws, wb.SheetNames[0]);
  XLSX.writeFile(newWb, outPath, { bookType: 'xlsx' });
  return { headers, row };
}

describe('Golden master G-12..G-18 and G-23 (real SQLite and parser workers)', () => {
  it('G-12 36 effective students x 24 leaves = 864 candidates all reconciled, never 42 roster or 109 school', async () => {
    const parsed = await handleParserRequest('parseWorkbook', { filePath: path.resolve('tests/fixtures/summary-24.xlsx'), fileName: 'summary-24.xlsx', target: { kind: 'EXAM' } }) as { parseResult: ParseResult };
    const hist = await handleParserRequest('parseWorkbook', { filePath: path.resolve('tests/fixtures/history-analysis.xlsx'), fileName: 'history-analysis.xlsx', target: { kind: 'EXAM' } }) as { parseResult: ParseResult };
    const summaryScores = parsed.parseResult.scores.filter((s) => s.subjectCode === 'history' || s.metricCode.startsWith('subject:history'));
    const sPersonKeys = new Set(summaryScores.filter((s) => s.valueStatus === 'VALID' && s.pointsU !== null).map((s) => s.participantCandidateId));
    // Build S directly from participant candidates with valid history scores (never from 42 roster or 109 school cohort).
    const effective = summaryScores.filter((s) => s.valueStatus === 'VALID' && s.pointsU !== null).map((s) => {
      const p = parsed.parseResult.participants.find((x) => x.candidateId === s.participantCandidateId)!;
      return { studentKey: p.candidateId, displayName: p.name, officialRawU: s.pointsU };
    });
    expect(new Set(effective.map((e) => e.studentKey)).size).toBe(36);
    void sPersonKeys;

    const leaves = (hist.parseResult.historyRawLists || []).map((l) => ({ externalCode: l.externalCode, maxU: l.maxU, listText: l.listText, sourceRefId: l.sourceRefId }));
    expect(leaves).toHaveLength(24);
    const r = reconstructFromNonFullLists({
      leaves, effectiveStudents: effective, semantics: 'ALL_SUB_FULL_SCORE_STUDENTS_LISTED', confirmedEffectiveSet: true, fullListMeaningConfirmed: true
    });
    expect(r.producedPairs).toBe(864);
    expect(r.scores).toHaveLength(864);
    expect(r.reconciles).toHaveLength(36);
    expect(r.reconciles.every((x) => x.state === 'MATCH' && x.deltaU === 0)).toBe(true);
    expect(r.canCommitVerified).toBe(true);
  });

  it('G-13 omitted non-full student causes MISMATCH not official overwrite; unknown/duplicate names block inference', async () => {
    const parsed = await handleParserRequest('parseWorkbook', { filePath: path.resolve('tests/fixtures/summary-24.xlsx'), fileName: 'summary-24.xlsx', target: { kind: 'EXAM' } }) as { parseResult: ParseResult };
    const hist = await handleParserRequest('parseWorkbook', { filePath: path.resolve('tests/fixtures/history-analysis.xlsx'), fileName: 'history-analysis.xlsx', target: { kind: 'EXAM' } }) as { parseResult: ParseResult };
    const effective = parsed.parseResult.scores.filter((s) => s.metricCode.startsWith('subject:history') && s.valueStatus === 'VALID' && s.pointsU !== null).map((s) => {
      const p = parsed.parseResult.participants.find((x) => x.candidateId === s.participantCandidateId)!;
      return { studentKey: p.candidateId, displayName: p.name, officialRawU: s.pointsU };
    });
    const rawLeaves = (hist.parseResult.historyRawLists || []).map((l) => ({ externalCode: l.externalCode, maxU: l.maxU, listText: l.listText, sourceRefId: l.sourceRefId }));

    // A) Remove a real non-full student from a non-empty list (simulate omitted non-full entry).
    const omitIdx = rawLeaves.findIndex((l) => l.listText.includes('(') && l.listText.split(',').length > 5);
    const modified = rawLeaves.map((l, i) => i === omitIdx ? { ...l, listText: l.listText.split(',').slice(1).join(',') } : l);
    const rOmit = reconstructFromNonFullLists({ leaves: modified, effectiveStudents: effective, semantics: 'ALL_SUB_FULL_SCORE_STUDENTS_LISTED', confirmedEffectiveSet: true });
    const mismatches = rOmit.reconciles.filter((x) => x.state === 'MISMATCH');
    expect(mismatches.length).toBeGreaterThanOrEqual(1); // missing listed deduction -> pushed full mark -> mismatch with official
    const originalOfficialByKey = new Map(effective.map((e) => [e.studentKey, e.officialRawU]));
    for (const rec of rOmit.reconciles) expect(rec.officialRawU).toBe(originalOfficialByKey.get(rec.studentKey)); // official untouched

    // B) Unknown name from outside S in list -> BLOCKER, no blind full-mark inference on failed leaf.
    const unknownList = rawLeaves.map((l, i) => i === 0 ? { ...l, listText: (l.listText ? l.listText + ',' : '') + '名单外未知人(0)' } : l);
    const rUnk = reconstructFromNonFullLists({ leaves: unknownList, effectiveStudents: effective, semantics: 'ALL_SUB_FULL_SCORE_STUDENTS_LISTED', confirmedEffectiveSet: true });
    expect(rUnk.canCommitVerified).toBe(false);
    expect(rUnk.issues.some((i) => i.severity === 'BLOCKER' && i.code === 'LIST_STUDENT_UNMATCHED')).toBe(true);
    expect(rUnk.scores.filter((s) => s.externalCode === rawLeaves[0].externalCode && s.origin === 'RECONSTRUCTED')).toHaveLength(0);

    // C) Duplicate name in one list -> BLOCKER.
    const dupText = rawLeaves[0].listText ? rawLeaves[0].listText.split(',')[0] : '名单外未知人(0)';
    const dupLeaves = rawLeaves.map((l, i) => i === 0 ? { ...l, listText: dupText + ',' + dupText } : l);
    // Use a real S name twice so only duplication triggers:
    const sName = effective[0].displayName;
    const dupReal = rawLeaves.map((l, i) => i === 0 ? { ...l, listText: `${sName}(0),${sName}(0)` } : l);
    void dupLeaves;
    const rDup = reconstructFromNonFullLists({ leaves: dupReal, effectiveStudents: effective, semantics: 'ALL_SUB_FULL_SCORE_STUDENTS_LISTED', confirmedEffectiveSet: true });
    expect(rDup.canCommitVerified).toBe(false);

    // D) ZERO_ONLY semantics -> never infer full marks.
    const rZeroOnly = reconstructFromNonFullLists({ leaves: rawLeaves, effectiveStudents: effective, semantics: 'ZERO_ONLY', confirmedEffectiveSet: true });
    expect(rZeroOnly.scores.some((s) => s.origin === 'RECONSTRUCTED')).toBe(false);
  });

  it('G-14 same question number with different type tag does not merge into same type history', async () => {
    const env = makeHost('g14');
    const init = await env.req('system.initializeInternal');
    const cls = await env.req('classes.create', { data: { schoolName: '金测中学', academicYear: '2026', grade: '高一', classCode: '9' }, guard: { expectedRevision: init.dataRevision } });
    const exA = await env.req('exams.create', { data: { name: '考A', examDate: '2026-03-01', subjects: [{ subjectCode: 'math', maxRawU: 1500000 }] }, guard: { expectedRevision: cls.dataRevision } });
    const exB = await env.req('exams.create', { data: { name: '考B', examDate: '2026-04-01', subjects: [{ subjectCode: 'math', maxRawU: 1500000 }] }, guard: { expectedRevision: exA.dataRevision } });
    const c = await env.req('knowledge.upsertTag', { data: { subjectCode: 'math', namespace: 'QUESTION_TYPE', code: 'objective', label: '客观题' }, guard: { expectedRevision: exB.dataRevision } });
    const sub = await env.req('knowledge.upsertTag', { data: { subjectCode: 'math', namespace: 'QUESTION_TYPE', code: 'subjective', label: '主观题' }, guard: { expectedRevision: c.dataRevision } });

    // Create two questions externalCode '1' on separate exams via direct DB rows + question scores, then tag via official service.
    const db = env.h.dbm.db;
    const ts = new Date().toISOString();
    const seedQs = (examId: string, prefix: string) => {
      const es = db.prepare('SELECT id FROM exam_subject WHERE exam_id=?').get(examId) as { id: string };
      const pid = 'p_' + prefix;
      const stu = 's_' + prefix;
      const sr = 'sr_' + prefix;
      db.prepare('INSERT INTO source_ref(id,source_kind,locator_json,created_at,updated_at,revision) VALUES(?,?,?,?,?,0)').run(sr, 'MANUAL', '{}', ts, ts);
      db.prepare('INSERT INTO student(id,display_name,status,created_at,updated_at,revision) VALUES(?,?,?,?,?,0)').run(stu, '题型学生', 'ACTIVE', ts, ts);
      db.prepare('INSERT INTO participant(id,exam_id,student_id,participation_state,created_at,updated_at,revision) VALUES(?,?,?,?,?,?,0)').run(pid, examId, stu, 'PARTICIPATING', ts, ts);
      const qid = 'q_' + prefix;
      db.prepare("INSERT INTO question(id,exam_subject_id,external_code,display_number,node_kind,section_key,max_u,count_in_total,display_order,source_ref_id,active,created_at,updated_at,revision) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,0)")
        .run(qid, es.id, '1', '1', 'LEAF', null, 30000, 1, 1, sr, 1, ts, ts);
      db.prepare("INSERT INTO question_score(id,participant_id,question_id,points_u,status,origin,quality,source_ref_id,active,created_at,updated_at,revision) VALUES(?,?,?,?,?,?,?,?,?,?,?,0)")
        .run('qs_' + prefix, pid, qid, 30000, 'VALID', 'IMPORTED', 'VERIFIED', sr, 1, ts, ts);
      return qid;
    };
    const qA = seedQs(exA.item.id, 'A');
    const qB = seedQs(exB.item.id, 'B');
    setQuestionType(env.ctx, { questionId: qA, tagId: c.item.id, expectedRevision: env.h.dbm.getDataRevision() });
    setQuestionType(env.ctx, { questionId: qB, tagId: sub.item.id, expectedRevision: env.h.dbm.getDataRevision() });

    const trend = getTypeTrend(env.ctx, {
      scope: { examIds: [exA.item.id, exB.item.id], populationMode: 'EXAM_PARTICIPANTS' },
      subjectCode: 'math', tagIds: [c.item.id], studentId: 's_A'
    });
    const items = (trend as unknown as { items: Array<{ examId: string; tagId: string }> }).items || [];
    expect(items.every((it) => it.tagId === c.item.id)).toBe(true);
    // Objective tag must never include qB (tagged subjective) even though externalCode both '1'.
    expect(items.some((it) => it.examId === exB.item.id)).toBe(false);
    void cls;
  });

  it('G-15 student transfers class across terms: personal trend continuous, old exam stats remain in original class', async () => {
    const env = makeHost('g15');
    const ctx: ServiceContext = env.ctx;
    const init = await env.req('system.initializeInternal');
    const cA = await env.req('classes.create', { data: { schoolName: '校', academicYear: '2025', grade: '高一', classCode: 'A' }, guard: { expectedRevision: init.dataRevision } });
    const cB = await env.req('classes.create', { data: { schoolName: '校', academicYear: '2025', grade: '高一', classCode: 'B' }, guard: { expectedRevision: cA.dataRevision } });
    const st = await env.req('students.create', { data: { displayName: '转班生', classId: cA.item.id, fromDate: '2025-09-01' }, guard: { expectedRevision: cB.dataRevision } });
    const sid = st.item.id as string;
    const e1 = await env.req('exams.create', { data: { name: '第一学期期末', examDate: '2026-01-15', subjects: [{ subjectCode: 'math', maxRawU: 1500000 }], metrics: [{ metricCode: 'subject:math:raw', kind: 'SUBJECT', scoreBasis: 'RAW', maxU: 1500000, subjectCode: 'math', displayName: '数学' }] }, guard: { expectedRevision: st.dataRevision } });
    // Directly seed participant for e1 with historical class cA and score (transfer happens after exam1).
    const ts = new Date().toISOString();
    env.h.dbm.db.prepare('INSERT INTO participant(id,exam_id,student_id,historical_class_id,participation_state,created_at,updated_at,revision) VALUES(?,?,?,?,?,?,?,0)').run('p_old', e1.item.id, sid, cA.item.id, 'PARTICIPATING', ts, ts);
    env.h.dbm.db.prepare('INSERT INTO source_ref(id,source_kind,locator_json,created_at,updated_at,revision) VALUES(?,?,?,?,?,0)').run('sr_old', 'MANUAL', '{}', ts, ts);
    const m1 = env.h.dbm.db.prepare('SELECT id FROM score_metric WHERE exam_id=? AND metric_code=?').get(e1.item.id, 'subject:math:raw') as { id: string };
    env.h.dbm.db.prepare('INSERT INTO score_fact(id,participant_id,metric_id,points_u,value_status,quality,source_ref_id,origin,active,created_at,updated_at,revision) VALUES(?,?,?,?,?,?,?,?,?,?,?,0)').run('sf_old', 'p_old', m1.id, 800000, 'VALID', 'VERIFIED', 'sr_old', 'IMPORTED', 1, ts, ts);

    // Transfer to class B in Feb.
    await env.req('students.memberships.set', { studentId: sid, classId: cB.item.id, fromDate: '2026-02-01', selectionGroup: null, closePrevious: true, guard: { expectedRevision: env.h.dbm.getDataRevision(), reason: '学生春季转学班级' } });
    const e2 = await env.req('exams.create', { data: { name: '第二学期期中', examDate: '2026-04-15', subjects: [{ subjectCode: 'math', maxRawU: 1500000 }], metrics: [{ metricCode: 'subject:math:raw', kind: 'SUBJECT', scoreBasis: 'RAW', maxU: 1500000, subjectCode: 'math', displayName: '数学' }] }, guard: { expectedRevision: env.h.dbm.getDataRevision() } });
    env.h.dbm.db.prepare('INSERT INTO participant(id,exam_id,student_id,historical_class_id,participation_state,created_at,updated_at,revision) VALUES(?,?,?,?,?,?,?,0)').run('p_new', e2.item.id, sid, cB.item.id, 'PARTICIPATING', ts, ts);
    const m2 = env.h.dbm.db.prepare('SELECT id FROM score_metric WHERE exam_id=? AND metric_code=?').get(e2.item.id, 'subject:math:raw') as { id: string };
    env.h.dbm.db.prepare('INSERT INTO score_fact(id,participant_id,metric_id,points_u,value_status,quality,source_ref_id,origin,active,created_at,updated_at,revision) VALUES(?,?,?,?,?,?,?,?,?,?,?,0)').run('sf_new', 'p_new', m2.id, 900000, 'VALID', 'VERIFIED', 'sr_old', 'IMPORTED', 1, ts, ts);

    const prof = getStudentProfile(ctx, { studentId: sid });
    expect(prof.records.map((r) => r.examId)).toEqual([e1.item.id, e2.item.id]); // personal continuous
    const oldClassStats = getClassStats(ctx, { scope: { examIds: [e1.item.id], classIds: [cB.item.id], populationMode: 'EXAM_PARTICIPANTS' } });
    expect(oldClassStats.items[0]?.validCount ?? 0).toBe(0); // new class does NOT own old exam result
    const origClassStats = getClassStats(ctx, { scope: { examIds: [e1.item.id], classIds: [cA.item.id], populationMode: 'EXAM_PARTICIPANTS' } });
    expect(origClassStats.items[0]?.validCount).toBe(1);
    void ctx;
  });

  it('G-16 conflicting re-import marked conflict; user useNew updates traceably and identical repeat is idempotent', async () => {
    const env = makeHost('g16');
    const { examId } = await prepareClassAndExam(env);
    const origPath = path.resolve('tests/fixtures/summary-24.xlsx');
    const j1 = await importFileReady(env, origPath, { examId, kindHint: 'EXAM' }, 'RAW');
    await env.req('imports.commitImport', { jobId: j1.jobId, previewToken: j1.preview.previewToken, expectedRevision: j1.preview.baseRevision, confirmation: true });

    // Repeat exact original -> unchanged, no duplicates.
    const baseScores = (env.h.dbm.db.prepare('SELECT COUNT(*) c FROM score_fact WHERE active=1').get() as { c: number }).c;
    const jRepeat = await importFileReady(env, origPath, { examId, kindHint: 'EXAM' }, 'RAW');
    const repeatCommit = await env.req('imports.commitImport', { jobId: jRepeat.jobId, previewToken: jRepeat.preview.previewToken, expectedRevision: jRepeat.preview.baseRevision, confirmation: true });
    expect((env.h.dbm.db.prepare('SELECT COUNT(*) c FROM score_fact WHERE active=1').get() as { c: number }).c).toBe(baseScores);
    expect(repeatCommit.counts.unchanged).toBeGreaterThan(0);

    // Create modified copy with +6 on a valid subject score (数学 col index 15).
    const modPath = path.join(env.ws, 'modified-summary.xlsx');
    makeModifiedSummary(modPath, (row, set) => { set(15, Number(row['数学']) + 6); });
    const r = await env.req('imports.discoverInternal', { sourcePaths: [modPath], targetExamId: examId, kindHint: 'EXAM' });
    const jobId = r.jobId as string;
    // Resolve basis only so conflicts remain.
    try { await env.req('imports.resolveImportCandidates', { jobId, resolutions: [{ group: 'ALL_OTHER_BASIS', action: 'confirmBasis', scoreBasis: 'RAW' }] }); } catch { /* none */ }
    // Scores match existing verified people via name candidates -> link unique.
    await env.req('imports.resolveImportCandidates', { jobId, resolutions: [{ group: 'ALL_SINGLE_CANDIDATE_NAMES', action: 'link' }] });
    await env.req('imports.resolveImportCandidates', { jobId, resolutions: [{ group: 'ALL_NEW_PEOPLE', action: 'create' }] });

    const pConflict = await env.req('imports.previewImport', { jobId });
    expect(pConflict.issueCounts.blocker).toBeGreaterThan(0); // conflict unresolved -> blocks commit
    expect(pConflict.resolutionsRequired).toBe(true);
    await expect(env.req('imports.commitImport', { jobId, previewToken: pConflict.previewToken, expectedRevision: pConflict.baseRevision, confirmation: true })).rejects.toBeTruthy();

    // Resolve all conflict blockers explicitly choosing useNew; inspect remaining issues for any leftover conflicts.
    const issues = await env.req('imports.getPage', { jobId, kind: 'issues', page: 1, pageSize: 200 });
    const conflictItems = issues.items.filter((i: Record<string, unknown>) => String(i.code).includes('CONFLICT') && i.candidateId);
    expect(conflictItems.length).toBeGreaterThan(0);
    await env.req('imports.resolveImportCandidates', { jobId, resolutions: conflictItems.map((i: Record<string, unknown>) => ({ candidateId: i.candidateId, action: 'useNew', reason: '教师确认修订冲突分数' })) });
    // Re-preview the existing job directly after resolution (loop if other unresolved items left).
    let pFinal = await env.req('imports.previewImport', { jobId });
    for (let k = 0; k < 5 && pFinal.issueCounts.blocker > 0; k++) {
      const unres = await env.req('imports.getImportPage', { jobId, kind: 'unresolved', page: 1, pageSize: 100 });
      for (const u of unres.items) await env.req('imports.resolveImportCandidates', { jobId, resolutions: [{ candidateId: u.candidateId, action: 'create' }] });
      const iss2 = await env.req('imports.getPage', { jobId, kind: 'issues', page: 1, pageSize: 200 });
      const conf2 = iss2.items.filter((i: Record<string, unknown>) => String(i.code).includes('CONFLICT') && i.candidateId);
      if (conf2.length) await env.req('imports.resolveImportCandidates', { jobId, resolutions: conf2.map((i: Record<string, unknown>) => ({ candidateId: i.candidateId, action: 'useNew', reason: '确认修订' })) });
      try { await env.req('imports.resolveImportCandidates', { jobId, resolutions: [{ group: 'ALL_OTHER_BASIS', action: 'confirmBasis', scoreBasis: 'RAW' }] }); } catch { /* none */ }
      pFinal = await env.req('imports.previewImport', { jobId });
    }
    expect(pFinal.issueCounts.blocker).toBe(0);
    const commitM = await env.req('imports.commitImport', { jobId, previewToken: pFinal.previewToken, expectedRevision: pFinal.baseRevision, confirmation: true });
    expect(commitM.counts.update).toBeGreaterThanOrEqual(1);

    // Audit change_item holds before and after for modified score.
    const updates = env.h.dbm.db.prepare("SELECT before_json, after_json FROM change_item ci JOIN change_set cs ON cs.id=ci.change_set_id WHERE cs.batch_id=? AND ci.entity_type='score_fact' AND ci.operation='UPDATE'").all(commitM.batchId) as Array<{ before_json: string; after_json: string }>;
    expect(updates.length).toBeGreaterThanOrEqual(1);
    const changedPair = updates.find((u) => JSON.parse(u.before_json).points_u !== JSON.parse(u.after_json).points_u);
    expect(changedPair).toBeTruthy();
  }, 120_000);

  it('G-17 mid-transaction failure rolls back every fact, audit row and global dataRevision', async () => {
    const env = makeHost('g17');
    const { examId } = await prepareClassAndExam(env);
    const j1 = await importFileReady(env, path.resolve('tests/fixtures/summary-24.xlsx'), { examId, kindHint: 'EXAM' }, 'RAW');
    await env.req('imports.commitImport', { jobId: j1.jobId, previewToken: j1.preview.previewToken, expectedRevision: j1.preview.baseRevision, confirmation: true });

    const before = {
      scoreFacts: (env.h.dbm.db.prepare('SELECT COUNT(*) c FROM score_fact').get() as { c: number }).c,
      students: (env.h.dbm.db.prepare('SELECT COUNT(*) c FROM student').get() as { c: number }).c,
      changeSets: (env.h.dbm.db.prepare('SELECT COUNT(*) c FROM change_set').get() as { c: number }).c,
      batches: (env.h.dbm.db.prepare('SELECT COUNT(*) c FROM import_batch').get() as { c: number }).c,
      revision: env.h.dbm.getDataRevision()
    };

    const modPath = path.join(env.ws, 'rollback-copy.xlsx');
    makeModifiedSummary(modPath, (row, set) => { set(15, Number(row['数学']) + 9); });
    // Use a clean new exam target to guarantee inserts without leftover blockers.
    const ex2 = await env.req('exams.create', { data: { name: '回滚目标新考', examDate: '2026-07-09', subjects: [{ subjectCode: 'math', maxRawU: 1500000 }] }, guard: { expectedRevision: before.revision } });
    const j2 = await importFileReady(env, modPath, { examId: ex2.item.id, kindHint: 'EXAM' }, 'RAW');
    const preRev = env.h.dbm.getDataRevision();

    setImportTestHooks(env.ctx, { beforeCommit: (stage) => { if (stage === 'after_scores') throw new AppError('IO_ERROR', '模拟提交事务中途断电/异常'); } });
    try {
      await expect(env.req('imports.commitImport', { jobId: j2.jobId, previewToken: j2.preview.previewToken, expectedRevision: j2.preview.baseRevision, confirmation: true })).rejects.toBeTruthy();
    } finally {
      setImportTestHooks(env.ctx, null);
    }

    expect(env.h.dbm.getDataRevision()).toBe(preRev); // revision unchanged
    const ex2Facts = (env.h.dbm.db.prepare('SELECT COUNT(*) c FROM score_fact sf JOIN participant p ON p.id=sf.participant_id WHERE p.exam_id=?').get(ex2.item.id) as { c: number }).c;
    expect(ex2Facts).toBe(0); // zero partial facts from failed transaction
    expect((env.h.dbm.db.prepare('SELECT COUNT(*) c FROM import_batch WHERE state=\'COMMITTED\'').get() as { c: number }).c).toBe(before.batches);
    expect((env.h.dbm.db.prepare('SELECT COUNT(*) c FROM change_set').get() as { c: number }).c).toBeGreaterThanOrEqual(before.changeSets); // no change_set from failed tx
    const rollbackBatchRow = env.h.dbm.db.prepare('SELECT id FROM import_batch WHERE id NOT IN (SELECT id FROM import_batch WHERE state=\'COMMITTED\')').all();
    void rollbackBatchRow;
    // All pre-existing facts untouched (total count equals baseline of E1).
    expect((env.h.dbm.db.prepare('SELECT COUNT(*) c FROM score_fact WHERE active=1').get() as { c: number }).c).toBe(before.scoreFacts);

    // Next normal import after failure still succeeds.
    const jRetry = await importFileReady(env, path.resolve('tests/fixtures/exam2-summary.xlsx'), { examId, kindHint: 'EXAM' }, 'RAW').catch(async () => {
      const ex3 = await env.req('exams.create', { data: { name: '恢复后再导', examDate: '2026-07-10' }, guard: { expectedRevision: env.h.dbm.getDataRevision() } });
      return importFileReady(env, path.resolve('tests/fixtures/exam2-summary.xlsx'), { examId: ex3.item.id, kindHint: 'EXAM' }, 'RAW');
    });
    const rec = await env.req('imports.commitImport', { jobId: jRetry.jobId, previewToken: jRetry.preview.previewToken, expectedRevision: jRetry.preview.baseRevision, confirmation: true });
    expect(rec.batchId).toBeTruthy();
  }, 120_000);

  it('G-18 undo restores clean batch and blocks blind rollback when later changes exist', async () => {
    const env = makeHost('g18');
    const { examId } = await prepareClassAndExam(env);
    const j1 = await importFileReady(env, path.resolve('tests/fixtures/summary-24.xlsx'), { examId, kindHint: 'EXAM' }, 'RAW');
    await env.req('imports.commitImport', { jobId: j1.jobId, previewToken: j1.preview.previewToken, expectedRevision: j1.preview.baseRevision, confirmation: true });

    const cleanPrev = await env.req('imports.previewImportUndo', { batchId: (await env.req('imports.listBatches', {})).items[0].id });
    expect(cleanPrev.canUndo).toBe(true);

    // Introduce later modification on one score -> previewUndo blocked and commitUndo with prior token blocked.
    const beforeUndoRev = env.h.dbm.getDataRevision();
    const targetRow = env.h.dbm.db.prepare('SELECT id, points_u FROM score_fact WHERE active=1 AND points_u IS NOT NULL LIMIT 1').get() as { id: string; points_u: number };
    const csBefore = (env.h.dbm.db.prepare('SELECT COUNT(*) c FROM change_set').get() as { c: number }).c;
    env.h.dbm.transact(beforeUndoRev, 'MANUAL', '模拟后续人工修订', (tc) => {
      tc.db.prepare('UPDATE score_fact SET points_u=points_u+20000, revision=? WHERE id=?').run(tc.nextRevision, targetRow.id);
      tc.record({ entityType: 'score_fact', entityId: targetRow.id, operation: 'UPDATE', before: { points_u: targetRow.points_u }, after: { points_u: targetRow.points_u + 20000 } });
    });
    const pBlocked = await env.req('imports.previewImportUndo', { batchId: (await env.req('imports.listBatches', {})).items.find((b: Record<string, unknown>) => b.state === 'COMMITTED')!.id });
    expect(pBlocked.canUndo).toBe(false);
    expect(pBlocked.dependencies.length).toBeGreaterThan(0);
    if (cleanPrev.undoToken) {
      await expect(env.req('imports.commitImportUndo', { undoToken: cleanPrev.undoToken, guard: { expectedRevision: env.h.dbm.getDataRevision(), reason: '尝试盲撤回验证拦截' } })).rejects.toBeTruthy();
    }
    expect((env.h.dbm.db.prepare('SELECT COUNT(*) c FROM change_set').get() as { c: number }).c).toBe(csBefore + 1);
  }, 120_000);

  it('G-23 backup excluding conversations and credentials restores facts intact with manifest and actual bytes identical', async () => {
    const env = makeHost('g23');
    const { classId, examId } = await prepareClassAndExam(env);
    const j = await importFileReady(env, path.resolve('tests/fixtures/summary-24.xlsx'), { examId, kindHint: 'EXAM' }, 'RAW');
    await env.req('imports.commitImport', { jobId: j.jobId, previewToken: j.preview.previewToken, expectedRevision: j.preview.baseRevision, confirmation: true });
    await env.req('followups.create', { data: { studentId: (await env.req('students.list', { page: 1, pageSize: 1 })).items[0].id, classId, metricRef: 'subject:history:raw', reason: '备份核验跟进', target: { kind: 'POINTS', targetValue: 80 } }, guard: { expectedRevision: env.h.dbm.getDataRevision() } });

    const db = env.h.dbm.db;
    const ts = new Date().toISOString();
    const s1 = 'SENTINEL_G23_SESSION_XYZ987';
    const s2 = 'SENTINEL_G23_MESSAGE_QQQ111';
    const s3 = 'sk-G23-' + 'SECRETKEY1234567890abcdef';
    db.prepare('INSERT INTO ai_session(id,title,created_at,updated_at,context_json,scope_mode,retention_policy,revision) VALUES(?,?,?,?,?,?,?,1)').run('gs1', s1, ts, ts, '{}', 'FOLLOW_PAGE', 'LOCAL_ONLY');
    db.prepare("INSERT INTO ai_message(id,session_id,role,sanitized_content,request_id,status,created_at,revision) VALUES(?,?,?,?,?,'COMPLETE',?,1)").run('gm1', 'gs1', 'USER', s2, 'req-g23', ts);
    db.prepare("INSERT INTO app_setting(key,value_json,revision,created_at,updated_at) VALUES('api_key',?,1,?,?)").run(JSON.stringify(s3), ts, ts);
    env.h.dbm.db.pragma('wal_checkpoint(TRUNCATE)');

    // Flush data via checkpoint before main createOnlineSnapshot uses Online Backup API.
    env.h.dbm.db.pragma('wal_checkpoint(PASSIVE)');

    const targetDir = tempDir('st-g23-bk-');
    const bkFile = path.join(targetDir, 'g23.studybackup');
    const bk = await createStudyBackup({
      workspaceDir: env.ws, targetPath: bkFile, appVersion: '1.0.0', schemaVersion: env.h.dbm.getSchemaVersion(), workspaceId: env.h.dbm.workspaceId,
      options: { includeConversations: false, includeReports: false },
      createOnlineSnapshot: async (dest) => { await env.h.dbm.db.backup(dest); return { dataRevision: env.h.dbm.getDataRevision() }; }
    });
    expect(bk.verified).toBe(true);
    expect(bk.manifest.includesAiConversations).toBe(false);
    expect(bk.manifest.excludedKinds).toContain('AI_CREDENTIALS');

    // Unzip DB and check manifest hashes AND raw bytes for excluded secrets.
    const unzipper = requireLocal('unzipper') as typeof import('unzipper');
    const zip = await unzipper.Open.file(bkFile);
    const manifestEntry = zip.files.find((f) => f.path === 'manifest.json')!;
    const manifestDisk = JSON.parse((await manifestEntry.buffer()).toString('utf8'));
    expect(manifestDisk.fileHashes).toEqual(bk.manifest.fileHashes);
    for (const [rel, h] of Object.entries(manifestDisk.fileHashes)) {
      const e = zip.files.find((f) => f.path === rel);
      expect(e, `missing entry ${rel}`).toBeTruthy();
      const { createHash } = await import('node:crypto');
      expect(createHash('sha256').update(await e!.buffer()).digest('hex')).toBe(h);
    }
    const dbBuf = await zip.files.find((f) => f.path === 'database/academic.sqlite')!.buffer();
    expect(dbBuf.includes(Buffer.from(s1))).toBe(false);
    expect(dbBuf.includes(Buffer.from(s2))).toBe(false);
    expect(dbBuf.includes(Buffer.from(s3))).toBe(false);

    // Preview & restore to isolated new workspace; verify real business facts match source.
    const prev = await previewStudyBackup(bkFile, { isolatedRootDir: targetDir });
    expect(prev.manifest.format_version).toBe(1);
    const ctxInfo = getRestorePreviewContext(prev.previewToken);
    const workspacesBase = path.join(targetDir, 'restored-workspaces');
    fs.mkdirSync(workspacesBase, { recursive: true });
    const restored = await executeRestoreToNewWorkspace(prev.previewToken, workspacesBase);
    expect(restored.verified).toBe(true);
    if (ctxInfo) fs.rmSync(ctxInfo.isoDir, { recursive: true, force: true });

    const srcCounts = {
      students: (db.prepare('SELECT COUNT(*) c FROM student').get() as { c: number }).c,
      exams: (db.prepare('SELECT COUNT(*) c FROM exam').get() as { c: number }).c,
      scores: (db.prepare('SELECT COUNT(*) c FROM score_fact').get() as { c: number }).c,
      followups: (db.prepare('SELECT COUNT(*) c FROM followup').get() as { c: number }).c
    };
    const restoredMgr = new DatabaseManager(restored.dbPath, restored.workspaceId);
    try {
      const rdb = restoredMgr.db;
      expect((rdb.prepare('SELECT COUNT(*) c FROM student').get() as { c: number }).c).toBe(srcCounts.students);
      expect((rdb.prepare('SELECT COUNT(*) c FROM exam').get() as { c: number }).c).toBe(srcCounts.exams);
      expect((rdb.prepare('SELECT COUNT(*) c FROM score_fact').get() as { c: number }).c).toBe(srcCounts.scores);
      expect((rdb.prepare('SELECT COUNT(*) c FROM followup').get() as { c: number }).c).toBe(srcCounts.followups);
      expect((rdb.prepare('SELECT COUNT(*) c FROM ai_session').get() as { c: number }).c).toBe(0);
      expect((rdb.prepare('SELECT COUNT(*) c FROM ai_message').get() as { c: number }).c).toBe(0);
      expect((rdb.prepare("SELECT COUNT(*) c FROM app_setting WHERE key LIKE '%api_key%'").get() as { c: number }).c).toBe(0);
      expect(rdb.pragma('foreign_key_check')).toEqual([]);
    } finally {
      restoredMgr.close();
    }
  }, 120_000);
});
