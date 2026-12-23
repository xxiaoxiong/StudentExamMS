import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { DatabaseManager } from '@service/database/connection';
import { RevisionQueryCache } from '@service/database/revision';
import type { ParserClient, ServiceContext } from '@service/application/context';
import {
  applyImportMapping,
  commitImport,
  discoverImports,
  getImportBatch,
  getImportJobState,
  getImportPage,
  listImportRules,
  pasteImport,
  previewImport,
  resolveImportCandidates,
  saveImportRule,
  setImportTarget,
  startImportJob,
  parseImportJob,
  waitForImportJob
} from '@service/application/imports';
import { AppError, newId, nowIso, toPointsU } from '@shared/contracts/common';
import type {
  ConfirmedMapping, ParseResult, ParticipantCandidate, RosterCandidate,
  ScoreCandidate, SourceLocator, RankCandidate, QuestionCandidate, GroupStatCandidate
} from '@shared/contracts/import';

// All fixtures in this file are SYNTHETIC (合成、去标识化), injected via ctx.parser (no parser-worker imports).

interface MockSpec {
  adapterId: string;
  confidence?: number;
  result?: ParseResult;
  corrupt?: boolean;
  parseFn?: (payload: Record<string, unknown>) => ParseResult;
  mappingDrafts?: unknown[];
  headerPaths?: string[][];
}

class SyntheticParserClient implements ParserClient {
  specs = new Map<string, MockSpec>();
  calls: Array<{ op: string; payload: Record<string, unknown> }> = [];

  async call<T = unknown>(op: string, payload: Record<string, unknown>, options?: { timeoutMs?: number; signal?: AbortSignal }): Promise<T> {
    if (options?.signal?.aborted) throw new AppError('CANCELLED', '解析已取消');
    this.calls.push({ op, payload });
    const sha = String(payload.fileSha256 || '');
    const spec = this.specs.get(sha);
    if (!spec) throw new AppError('CORRUPT_FILE', 'SYNTHETIC 未注册的测试文件');
    if (op === 'inspectWorkbook') {
      if (spec.corrupt) throw new AppError('CORRUPT_FILE', 'SYNTHETIC 模拟损坏工作簿');
      return {
        adapterId: spec.adapterId,
        confidence: spec.confidence ?? 0.97,
        summary: { fileName: payload.fileName, format: 'XLSX', sheets: [{ name: spec.result?.sheetName || 'Sheet1' }] },
        regions: spec.result?.regions || [],
        headerPaths: spec.headerPaths || spec.result?.headerPaths || [],
        mappingDrafts: spec.mappingDrafts || []
      } as T;
    }
    if (op === 'parseWorkbook') {
      if (spec.corrupt) throw new AppError('CORRUPT_FILE', 'SYNTHETIC 模拟损坏工作簿解析');
      if (spec.parseFn) return structuredClone(spec.parseFn(payload)) as T;
      if (!spec.result) throw new AppError('NEEDS_MAPPING', '需要人工映射');
      return structuredClone(spec.result) as T;
    }
    throw new AppError('INVALID_ARGUMENT', 'unexpected op ' + op);
  }
}

let tmp = '';
let dbm: DatabaseManager;
let ctx: ServiceContext;
let parser: SyntheticParserClient;
let progressEvents: Array<Record<string, unknown>>;
const opened: DatabaseManager[] = [];

function colLetter(c: number): string {
  let n = c + 1, s = '';
  while (n > 0) { const r = (n - 1) % 26; s = String.fromCharCode(65 + r) + s; n = Math.floor((n - 1) / 26); }
  return s;
}

function loc(id: string, sheet: string, row: number, col: number, kind: SourceLocator['sourceKind'] = 'DIRECT_CELL'): SourceLocator {
  return {
    id, sheetName: sheet, cellRange: `${colLetter(col)}${row}`, rowNumber: row, columnLabel: colLetter(col),
    sourceKind: kind, locator: { row: row - 1, rowNumber: row, col, cell: `${colLetter(col)}${row}` }, description: 'SYNTHETIC来源'
  };
}

function emptyParse(adapterId: string): ParseResult {
  return {
    adapterId, regions: [{ sheetName: 'Sheet1', range: 'A1:Z100', headerRows: [1], bodyStart: 2, bodyEnd: 100, purpose: 'SCORES' }],
    roster: [], participants: [], scores: [], ranks: [], questions: [], questionScores: [], groupStats: [],
    issues: [], sourceRefs: []
  };
}

function setupFresh() {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'study-import-flow-'));
  fs.mkdirSync(path.join(tmp, 'objects/sha256'), { recursive: true });
  fs.mkdirSync(path.join(tmp, 'staging'), { recursive: true });
  fs.mkdirSync(path.join(tmp, 'source-files'), { recursive: true });
  dbm = new DatabaseManager(path.join(tmp, 'academic.sqlite'), 'ws-import');
  opened.push(dbm);
  parser = new SyntheticParserClient();
  progressEvents = [];
  ctx = {
    dbm, workspaceDir: tmp, cache: new RevisionQueryCache(), parser,
    emitProgress: (e) => { progressEvents.push(e as Record<string, unknown>); }
  };
  return { tmp, ctx, parser, dbm };
}

afterEach(() => {
  for (const d of opened.splice(0)) {
    try { d.close(); } catch { /* ignore */ }
  }
  if (tmp) fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

function registerFile(fileName: string, content: string | Buffer, spec: MockSpec): { sourcePath: string; sha256: string } {
  const buf = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8');
  const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
  const sourcePath = path.join(tmp, 'source-files', fileName);
  fs.mkdirSync(path.dirname(sourcePath), { recursive: true });
  fs.writeFileSync(sourcePath, buf);
  parser.specs.set(sha256, spec);
  return { sourcePath, sha256 };
}

function seedClass(code: string, name: string): string {
  const id = newId();
  const ts = nowIso();
  dbm.transact(null, 'MANUAL', 'SYNTHETIC seed class', (tx) => {
    tx.insertRow('class', {
      id, school_name: '合成中学', academic_year: '2025', grade: '高三', class_code: code, name,
      status: 'ACTIVE', created_at: ts, updated_at: ts, revision: tx.nextRevision
    });
  }, { alwaysBump: true });
  return id;
}

function seedExam(name: string, examDate: string, subjects: Array<{ code: string; name: string; maxPoints: number }>): string {
  const examId = newId();
  const ts = nowIso();
  dbm.transact(null, 'MANUAL', 'SYNTHETIC seed exam', (tx) => {
    for (const s of subjects) {
      if (!tx.db.prepare('SELECT 1 FROM subject WHERE code=?').get(s.code)) {
        tx.insertRow('subject', { id: `sub_${s.code}_${newId().slice(0, 6)}`, code: s.code, display_name: s.name, group_name: '合成', is_active: 1, created_at: ts, updated_at: ts, revision: tx.nextRevision });
      }
    }
    tx.insertRow('exam', {
      id: examId, name, exam_date: examDate, exam_type: 'EXAM', status: 'ACTIVE', created_at: ts, updated_at: ts, revision: tx.nextRevision
    });
    for (const s of subjects) {
      tx.insertRow('exam_subject', {
        id: newId(), exam_id: examId, subject_code: s.code, max_raw_u: toPointsU(String(s.maxPoints)),
        status: 'ACTIVE', created_at: ts, updated_at: ts, revision: tx.nextRevision
      });
    }
  }, { alwaysBump: true });
  return examId;
}

async function resolveGenericBlockers(jobId: string, opts?: {
  conflict?: 'useNew' | 'useExisting' | 'skip';
  basis?: 'RAW' | 'ASSIGNED' | 'OTHER';
  linkStudentId?: string;
  skipUnmapped?: boolean;
}) {
  let lastRemaining = -1;
  let stagnant = 0;
  for (let iter = 0; iter < 15; iter++) {
    const st = getImportJobState(ctx, { jobId });
    if (st.phase === 'READY') return st;
    if (st.phase === 'FAILED' || st.phase === 'CANCELLED') throw new Error(`job ${st.phase}: ${st.message}`);
    const items = getImportPage(ctx, { jobId, kind: 'issues', page: 1, pageSize: 1000 }).items;
    const blockers = items.filter((i) => i.severity === 'BLOCKER');
    if (!blockers.length && st.phase === 'VALIDATING') {
      previewImport(ctx, { jobId });
      continue;
    }
    if (!blockers.length) throw new Error(`no blockers but phase=${st.phase} msg=${st.message}`);
    const codes = new Set(blockers.map((b) => String(b.code)));
    const resolutions: Array<Record<string, unknown>> = [];

    if (codes.has('FILE_MAPPING_REQUIRED')) {
      if (!opts?.skipUnmapped) throw new Error('unmapped file present in test');
      for (const b of blockers.filter((x) => x.code === 'FILE_MAPPING_REQUIRED')) resolutions.push({ candidateId: b.candidateId, action: 'skipFile' });
    }
    if (codes.has('IDENTITY_CONFIRMATION_REQUIRED')) {
      if (opts?.linkStudentId) {
        for (const b of blockers.filter((x) => x.code === 'IDENTITY_CONFIRMATION_REQUIRED')) {
          resolutions.push({ candidateId: b.candidateId, action: 'link', studentId: opts.linkStudentId });
        }
      } else {
        resolutions.push({ group: 'ALL_SINGLE_CANDIDATE_NAMES', action: 'link' });
        resolutions.push({ group: 'ALL_NEW_PEOPLE', action: 'create' });
      }
    }
    if (codes.has('BASIS_CONFIRMATION_REQUIRED')) {
      resolutions.push({ group: 'ALL_OTHER_BASIS', action: 'confirmBasis', scoreBasis: opts?.basis || 'RAW' });
    }
    if (codes.has('SCORE_CONFLICT')) {
      for (const b of blockers.filter((x) => x.code === 'SCORE_CONFLICT')) {
        resolutions.push({ candidateId: b.candidateId, action: opts?.conflict || 'useNew' });
      }
    }
    if (codes.has('RANK_CONFLICT')) {
      for (const b of blockers.filter((x) => x.code === 'RANK_CONFLICT')) {
        resolutions.push({ candidateId: b.candidateId, action: opts?.conflict || 'useNew' });
      }
    }
    if (!resolutions.length) throw new Error('unhandled blocker codes: ' + [...codes].join(','));
    const r = resolveImportCandidates(ctx, { jobId, resolutions: resolutions as never });
    if (r.remainingBlockers === lastRemaining) stagnant++; else stagnant = 0;
    lastRemaining = r.remainingBlockers;
    if (stagnant >= 2) {
      const unresolved = getImportPage(ctx, { jobId, kind: 'unresolved' }).items;
      const afterIssues = getImportPage(ctx, { jobId, kind: 'issues', pageSize: 1000 }).items.filter((x) => x.severity === 'BLOCKER').map((x) => ({ code: x.code, candidateId: x.candidateId }));
      throw new Error(`stuck at blockers=${r.remainingBlockers}: ${JSON.stringify(afterIssues).slice(0, 600)} unresolved=${JSON.stringify(unresolved).slice(0, 600)}`);
    }
  }
  throw new Error('resolve loop exceeded');
}

async function previewAndCommit(jobId: string) {
  const pv = previewImport(ctx, { jobId });
  expect(pv.issueCounts.blocker).toBe(0);
  const res = commitImport(ctx, { jobId, previewToken: pv.previewToken, expectedRevision: pv.baseRevision, confirmation: true });
  return { pv, res };
}

function buildScore(partial: Partial<ScoreCandidate> & Pick<ScoreCandidate, 'candidateId' | 'participantCandidateId' | 'studentName' | 'metricCode' | 'pointsU' | 'valueStatus'>): ScoreCandidate {
  return {
    rawText: partial.pointsU === null ? '' : String(partial.pointsU / 10000),
    confidence: 0.99,
    metricLabel: partial.metricLabel || partial.metricCode,
    kind: partial.kind || 'SUBJECT',
    scoreBasis: partial.scoreBasis || 'RAW',
    maxU: partial.maxU === undefined ? toPointsU('150') : partial.maxU,
    sourceLocator: loc(`loc_${partial.candidateId}`, 'Sheet1', Number(partial.candidateId.replace(/\D/g, '')) || 2, 4),
    ...partial
  } as ScoreCandidate;
}

// ---------------------------------------------------------------------------
// 1. 42人名册 + 38人成绩 + 重合四象限（AT-02/G-15）
// ---------------------------------------------------------------------------
describe('T03 导入：42名册/38历史四象限与身份规则（SYNTHETIC）', () => {
  it('42人名册导入C_now：批量create一次确认，22人重号学号不verified合并，成员关系完整', async () => {
    setupFresh();
    const cNow = seedClass('C_NOW', '现高三1班');
    const roster: RosterCandidate[] = [];
    for (let i = 1; i <= 42; i++) {
      roster.push({
        candidateId: `roster_${i}`,
        sourceLocator: loc(`rl_${i}`, '名册', i + 1, 1),
        rawText: `生甲${String(i).padStart(2, '0')}`,
        confidence: 0.98,
        name: `生甲${String(i).padStart(2, '0')}`,
        classLabel: '现高三1班',
        identifiers: i <= 22 ? [{ kind: 'STUDENT_NO', value: 'DUP2025001' }] : [{ kind: 'STUDENT_NO', value: `SN${1000 + i}` }],
        sourceKind: 'DIRECT_CELL'
      });
    }
    const pr: ParseResult = { ...emptyParse('roster.v1'), roster, regions: [{ sheetName: '名册', range: 'A1:C43', headerRows: [1], bodyStart: 2, bodyEnd: 43, purpose: 'ROSTER' }] };
    const f = registerFile('roster42.xlsx', 'SYNTHETIC roster bytes 42', { adapterId: 'roster.v1', result: pr });
    const d = await discoverImports(ctx, { sourcePaths: [f.sourcePath], rosterClassId: cNow, kindHint: 'ROSTER' });
    expect(d.state.phase).toBe('NEEDS_RESOLUTION');

    const pvBlocked = previewImport(ctx, { jobId: d.jobId });
    expect(pvBlocked.issueCounts.blocker).toBe(42);
    expect(() => commitImport(ctx, { jobId: d.jobId, previewToken: pvBlocked.previewToken, expectedRevision: pvBlocked.baseRevision, confirmation: true })).toThrow();

    const r = resolveImportCandidates(ctx, { jobId: d.jobId, resolutions: [{ group: 'ALL_NEW_PEOPLE', action: 'create' }] });
    expect(r.resolvedCount).toBe(42);
    expect(r.remainingBlockers).toBe(0);
    expect(r.phase).toBe('READY');

    const { res } = await previewAndCommit(d.jobId);
    expect(res.counts.insert).toBeGreaterThanOrEqual(42);
    const stuCount = (dbm.db.prepare(`SELECT COUNT(*) c FROM student WHERE status='ACTIVE'`).get() as { c: number }).c;
    expect(stuCount).toBe(42);
    const memberCount = (dbm.db.prepare(`SELECT COUNT(*) c FROM class_membership WHERE class_id=? AND status='ACTIVE'`).get(cNow) as { c: number }).c;
    expect(memberCount).toBe(42);

    const dupIds = dbm.db.prepare(`SELECT student_id, verified, value_text FROM student_identifier WHERE kind='STUDENT_NO' AND value_text='DUP2025001'`).all() as Array<{ student_id: string; verified: number }>;
    expect(dupIds.length).toBe(22);
    expect(new Set(dupIds.map((x) => x.student_id)).size).toBe(22);
    expect(dupIds.every((x) => x.verified === 0)).toBe(true);
    expect(getImportJobState(ctx, { jobId: d.jobId }).phase).toBe('COMMITTED');
  });

  it('38人历史成绩：36同名未确认阻断、四象限36≠36集合、ABSENT/真0/6人不补零、历史班快照不被新名册覆盖', async () => {
    setupFresh();
    const cNow = seedClass('C_NOW', '现高三1班');
    const cHist = seedClass('HIST3', '历史3班');
    const examH = seedExam('2024秋历史期末', '2024-11-15', [{ code: 'history', name: '历史', maxPoints: 100 }]);

    // R: 42 students (names 生甲01..生甲42)
    const namesR = Array.from({ length: 42 }, (_, i) => `生甲${String(i + 1).padStart(2, '0')}`);
    // H: 38 students -> first 36 names overlap R, plus 2 H-only names; R-only = last 6 names of R.
    const namesH = [...namesR.slice(0, 36), '历史独有A', '历史独有B'];
    // S: 36 valid scores -> 34 from the 36 overlap (indices 0..33) + 2 H-only (indices 36,37).
    // Overlap indices 34,35 are ABSENT inside H and inside R.
    const sIndices = new Set([...Array.from({ length: 34 }, (_, i) => i), 36, 37]);
    const nameOverlap = namesH.filter((n) => namesR.includes(n));
    const rSet = new Set(namesR);
    const sNames = namesH.filter((_, i) => sIndices.has(i));
    const rInterS = sNames.filter((n) => rSet.has(n));
    const rAbsentInH = nameOverlap.filter((n) => !sNames.includes(n));
    const sNotInR = sNames.filter((n) => !rSet.has(n));
    const rNotInH = namesR.filter((n) => !namesH.includes(n));

    expect(nameOverlap.length).toBe(36);
    expect(sNames.length).toBe(36);
    expect(rInterS.length).toBe(34);
    expect(rAbsentInH.length).toBe(2);
    expect(sNotInR.length).toBe(2);
    expect(rNotInH.length).toBe(6);
    expect(sNames.filter((n) => !nameOverlap.includes(n)).length).toBe(2); // S含2名不在姓名重合集的人，故 重合姓名36 ≠ 实考集合36
    expect(nameOverlap.filter((n) => sNames.includes(n)).length).toBe(34);

    // 1) Roster import to C_now and commit 42 students.
    const roster: RosterCandidate[] = namesR.map((name, i) => ({
      candidateId: `r_${i}`, sourceLocator: loc(`rl_${i}`, '名册', i + 2, 0), rawText: name, confidence: 0.99,
      name, classLabel: '现高三1班', identifiers: [], sourceKind: 'DIRECT_CELL'
    }));
    const rf = registerFile('rosterR.xlsx', 'SYNTHETIC roster R', { adapterId: 'roster.v1', result: { ...emptyParse('roster.v1'), roster } });
    const rd = await discoverImports(ctx, { sourcePaths: [rf.sourcePath], rosterClassId: cNow, kindHint: 'ROSTER' });
    await resolveGenericBlockers(rd.jobId);
    await previewAndCommit(rd.jobId);
    expect((dbm.db.prepare('SELECT COUNT(*) c FROM student').get() as { c: number }).c).toBe(42);

    const idToR = new Map<string, string>();
    for (const row of dbm.db.prepare('SELECT id, display_name FROM student').all() as Array<{ id: string; display_name: string }>) {
      idToR.set(row.display_name, row.id);
    }

    // 2) History summary H import.
    const participants: ParticipantCandidate[] = [];
    const scores: ScoreCandidate[] = [];
    namesH.forEach((name, i) => {
      const pid = `p_${i}`;
      participants.push({
        candidateId: pid, sourceLocator: loc(`pl_${i}`, '历史成绩', i + 2, 1), rawText: name, confidence: 0.99,
        name, candidateNo: `HK2024${String(i + 1).padStart(3, '0')}`,
        studentNo: i < 22 ? 'HIST_DUP_SN' : `HSTU${i}`,
        classLabel: '历史3班', selectionGroup: '历政地',
        participantState: sIndices.has(i) ? 'PARTICIPATING' : 'ABSENT',
        identifiersUnverified: true
      });
      const isValid = sIndices.has(i);
      scores.push(buildScore({
        candidateId: `sc_h_${i}`,
        participantCandidateId: pid,
        studentName: name,
        metricCode: 'subject:history:raw',
        metricLabel: '历史',
        subjectCode: 'history',
        kind: 'SUBJECT',
        scoreBasis: 'RAW',
        maxU: toPointsU('100'),
        // Real zero on overlap index 0 (inside S).
        pointsU: isValid ? (i === 0 ? 0 : toPointsU(String(55 + (i % 40)))) : null,
        valueStatus: isValid ? 'VALID' : 'ABSENT',
        sourceLocator: loc(`scl_${i}`, '历史成绩', i + 2, 5)
      }));
    });
    const hPr = { ...emptyParse('exam.summary.v1'), participants, scores, sourceRefs: participants.map((p) => p.sourceLocator).concat(scores.map((s) => s.sourceLocator)) };
    const hf = registerFile('history38.xlsx', 'SYNTHETIC history summary 38', { adapterId: 'exam.summary.v1', result: hPr });
    const hd = await discoverImports(ctx, { sourcePaths: [hf.sourcePath], targetExamId: examH, kindHint: 'EXAM' });
    expect(hd.state.phase).toBe('NEEDS_RESOLUTION');

    const pv = previewImport(ctx, { jobId: hd.jobId });
    expect(pv.issueCounts.blocker).toBeGreaterThanOrEqual(38);
    expect(pv.resolutionsRequired).toBe(true);
    const idIssues = getImportPage(ctx, { jobId: hd.jobId, kind: 'issues' }).items.filter((x) => x.code === 'IDENTITY_CONFIRMATION_REQUIRED');
    expect(idIssues.length).toBe(38);
    // Unresolved page lists candidate studentIds & labels for overlapping names.
    const unres = getImportPage(ctx, { jobId: hd.jobId, kind: 'unresolved' }).items;
    expect(unres.length).toBe(38);
    expect(unres.some((u) => Array.isArray(u.suggestedStudentIds) && (u.suggestedStudentIds as string[]).length >= 1)).toBe(true);

    // Commit rejected before confirmation.
    expect(() => commitImport(ctx, { jobId: hd.jobId, previewToken: pv.previewToken, expectedRevision: pv.baseRevision, confirmation: true })).toThrow();

    // Explicit batch link for single-name matches + batch create for NEW people.
    const rLink = resolveImportCandidates(ctx, { jobId: hd.jobId, resolutions: [{ group: 'ALL_SINGLE_CANDIDATE_NAMES', action: 'link' }] });
    expect(rLink.resolvedCount).toBe(36);
    expect(rLink.remainingBlockers).toBe(2);
    const rNew = resolveImportCandidates(ctx, { jobId: hd.jobId, resolutions: [{ group: 'ALL_NEW_PEOPLE', action: 'create' }] });
    expect(rNew.remainingBlockers).toBe(0);

    await previewAndCommit(hd.jobId);

    // Assertions on DB facts.
    const activeStudents = (dbm.db.prepare(`SELECT COUNT(*) c FROM student WHERE status='ACTIVE'`).get() as { c: number }).c;
    expect(activeStudents).toBe(44); // H独有2人建档保留，R的42人一个未删

    const hAbsentRows = dbm.db.prepare(`
      SELECT sf.value_status, sf.points_u FROM score_fact sf
      JOIN participant p ON p.id=sf.participant_id JOIN student s ON s.id=p.student_id
      WHERE p.exam_id=? AND s.display_name IN (?, ?)
    `).all(examH, rAbsentInH[0], rAbsentInH[1]) as Array<{ value_status: string; points_u: number | null }>;
    expect(hAbsentRows.length).toBe(2);
    expect(hAbsentRows.every((r) => r.value_status === 'ABSENT' && r.points_u === null)).toBe(true);

    const zeroRow = dbm.db.prepare(`
      SELECT sf.value_status, sf.points_u FROM score_fact sf
      JOIN participant p ON p.id=sf.participant_id JOIN student s ON s.id=p.student_id
      WHERE p.exam_id=? AND s.display_name=?
    `).get(examH, namesR[0]) as { value_status: string; points_u: number | null };
    expect(zeroRow).toEqual({ value_status: 'VALID', points_u: 0 });

    const rOnlyIds = rNotInH.map((n) => idToR.get(n)!);
    const placeholders = rOnlyIds.map(() => '?').join(',');
    const rOnlyScoreCount = (dbm.db.prepare(`
      SELECT COUNT(*) c FROM score_fact sf JOIN participant p ON p.id=sf.participant_id
      WHERE p.exam_id=? AND p.student_id IN (${placeholders})
    `).get(examH, ...rOnlyIds) as { c: number }).c;
    expect(rOnlyScoreCount).toBe(0); // R中不在H的6人绝无补0或VALID 0记录

    // Historical class snapshots point to C_hist (历史3班), NOT current roster class C_now.
    const partsH = dbm.db.prepare('SELECT historical_class_id, class_label_snapshot FROM participant WHERE exam_id=?').all(examH) as Array<{ historical_class_id: string | null; class_label_snapshot: string | null }>;
    expect(partsH.length).toBe(38);
    expect(partsH.every((p) => p.historical_class_id === cHist && p.class_label_snapshot === '历史3班')).toBe(true);
    const cNowMembers = (dbm.db.prepare(`SELECT COUNT(*) c FROM class_membership WHERE class_id=? AND status='ACTIVE'`).get(cNow) as { c: number }).c;
    expect(cNowMembers).toBe(42);
    expect(idToR.size).toBe(42);
  });

  it('同名歧义不被 ALL_SINGLE_CANDIDATE_NAMES 静默合并，显式 studentId 才可关联', async () => {
    setupFresh();
    seedExam('歧义考试', '2025-04-10', [{ code: 'math', name: '数学', maxPoints: 150 }]);
    const examId = (dbm.db.prepare('SELECT id FROM exam LIMIT 1').get() as { id: string }).id;

    const ts = nowIso();
    dbm.transact(null, 'MANUAL', 'seed two same-name students', (tx) => {
      for (const tag of ['s1', 's2']) {
        tx.insertRow('student', { id: `dup_${tag}`, display_name: '林同名', status: 'ACTIVE', created_at: ts, updated_at: ts, revision: tx.nextRevision });
      }
    }, { alwaysBump: true });

    const p: ParticipantCandidate = {
      candidateId: 'amb_p1', sourceLocator: loc('amb_l1', 'Sheet1', 2, 1), rawText: '林同名', confidence: 0.95,
      name: '林同名', candidateNo: 'AMB9001', classLabel: null, participantState: 'PARTICIPATING', identifiersUnverified: true
    };
    const s = buildScore({ candidateId: 'amb_s1', participantCandidateId: 'amb_p1', studentName: '林同名', metricCode: 'subject:math:raw', pointsU: toPointsU('88'), valueStatus: 'VALID' });
    const f = registerFile('amb.xlsx', 'SYNTHETIC ambiguous person', {
      adapterId: 'exam.summary.v1', result: { ...emptyParse('exam.summary.v1'), participants: [p], scores: [s] }
    });
    const d = await discoverImports(ctx, { sourcePaths: [f.sourcePath], targetExamId: examId, kindHint: 'EXAM' });
    const r = resolveImportCandidates(ctx, { jobId: d.jobId, resolutions: [{ group: 'ALL_SINGLE_CANDIDATE_NAMES', action: 'link' }] });
    expect(r.resolvedCount).toBe(0);
    expect(r.remainingBlockers).toBeGreaterThan(0);

    const unres = getImportPage(ctx, { jobId: d.jobId, kind: 'unresolved' }).items;
    expect(unres.length).toBe(1);
    expect(unres[0].ambiguous).toBe(true);
    expect((unres[0].suggestedStudentIds as string[]).sort()).toEqual(['dup_s1', 'dup_s2']);

    const r2 = resolveImportCandidates(ctx, { jobId: d.jobId, resolutions: [{ candidateId: String(unres[0].candidateId), action: 'link', studentId: 'dup_s2' }] });
    expect(r2.remainingBlockers).toBe(0);
    await previewAndCommit(d.jobId);
    const part = dbm.db.prepare('SELECT student_id FROM participant WHERE exam_id=?').get(examId) as { student_id: string };
    expect(part.student_id).toBe('dup_s2');
  });
});

// ---------------------------------------------------------------------------
// 2. 普通表+排名表互补、重复与冲突（AT-04/05/G-16）
// ---------------------------------------------------------------------------
describe('T03 导入：互补/幂等/冲突与多口径（SYNTHETIC）', () => {
  it('普通表basis确认->排名表补5类范围不重复score_fact->二次导入稳定->冲突useExisting/useNew留change_item->400与420独立', async () => {
    setupFresh();
    const examId = seedExam('2025联考', '2025-05-10', [
      { code: 'math', name: '数学', maxPoints: 150 }, { code: 'history', name: '历史', maxPoints: 100 }
    ]);

    const people = [
      { name: '苏一', candNo: 'SUM001' },
      { name: '苏二', candNo: 'SUM002' },
      { name: '苏三', candNo: 'SUM003' }
    ];
    const mathVals = [80, 75, 0];

    // F1 summary with OTHER basis needing confirmation + RAW/ASSIGNED totals.
    const participants1: ParticipantCandidate[] = people.map((p, i) => ({
      candidateId: `f1_p${i}`, sourceLocator: loc(`f1_pl${i}`, '总表', i + 2, 1), rawText: p.name, confidence: 0.98,
      name: p.name, candidateNo: p.candNo, participantState: 'PARTICIPATING', identifiersUnverified: true
    }));
    const scores1: ScoreCandidate[] = people.map((p, i) => buildScore({
      candidateId: `f1_s${i}`, participantCandidateId: `f1_p${i}`, studentName: p.name,
      metricCode: 'subject:math:raw', metricLabel: '数学', subjectCode: 'math',
      scoreBasis: 'OTHER', needsBasisConfirmation: true, maxU: toPointsU('150'),
      pointsU: toPointsU(String(mathVals[i])), valueStatus: 'VALID',
      sourceLocator: loc(`f1_sl${i}`, '总表', i + 2, 4)
    }));
    // RAW 400 vs ASSIGNED 420 for person 0.
    scores1.push(buildScore({
      candidateId: 'f1_tot_raw', participantCandidateId: 'f1_p0', studentName: '苏一',
      metricCode: 'total:source:new_gaokao_raw', metricLabel: '原始总分', kind: 'TOTAL', subjectCode: undefined,
      scoreBasis: 'RAW', maxU: toPointsU('750'), pointsU: toPointsU('400'), valueStatus: 'VALID',
      sourceLocator: loc('f1_tot_raw_loc', '总表', 2, 8)
    }), buildScore({
      candidateId: 'f1_tot_ass', participantCandidateId: 'f1_p0', studentName: '苏一',
      metricCode: 'total:assigned:new_gaokao', metricLabel: '赋分总分', kind: 'TOTAL', subjectCode: undefined,
      scoreBasis: 'ASSIGNED', maxU: toPointsU('750'), pointsU: toPointsU('420'), valueStatus: 'VALID',
      sourceLocator: loc('f1_tot_ass_loc', '总表', 2, 9)
    }));

    const f1 = registerFile('summary1.xlsx', 'SYNTHETIC summary 1', { adapterId: 'exam.summary.v1', result: { ...emptyParse('exam.summary.v1'), participants: participants1, scores: scores1 } });
    const d1 = await discoverImports(ctx, { sourcePaths: [f1.sourcePath], targetExamId: examId, kindHint: 'EXAM' });
    const codes1 = getImportPage(ctx, { jobId: d1.jobId, kind: 'issues' }).items.filter((i) => i.severity === 'BLOCKER').map((i) => i.code);
    expect(codes1).toContain('BASIS_CONFIRMATION_REQUIRED');

    // Confirm math basis RAW explicitly by metric candidateId; confirm identities via link+create.
    resolveImportCandidates(ctx, { jobId: d1.jobId, resolutions: [{ candidateId: 'metric:subject:math:raw', action: 'confirmBasis', scoreBasis: 'RAW' }] });
    resolveGenericBlockers(d1.jobId);
    await previewAndCommit(d1.jobId);

    const sfCountAfterF1 = (dbm.db.prepare('SELECT COUNT(*) c FROM score_fact').get() as { c: number }).c;
    expect(sfCountAfterF1).toBe(5); // 3 math + 2 totals

    // F2 ranked-summary: same math values + 5 scope ranks for 2 students.
    const scopes: Array<RankCandidate['scopeType']> = ['CLASS', 'SCHOOL', 'DISTRICT', 'CITY', 'PROVINCE'];
    const participants2: ParticipantCandidate[] = participants1.slice(0, 2).map((p, i) => ({ ...p, candidateId: `f2_p${i}`, sourceLocator: loc(`f2_pl${i}`, '排名表', i + 2, 1) }));
    const scores2: ScoreCandidate[] = mathVals.slice(0, 2).map((v, i) => buildScore({
      candidateId: `f2_s${i}`, participantCandidateId: `f2_p${i}`, studentName: people[i].name,
      metricCode: 'subject:math:raw', metricLabel: '数学', subjectCode: 'math',
      scoreBasis: 'RAW', maxU: toPointsU('150'), pointsU: toPointsU(String(v)), valueStatus: 'VALID',
      sourceLocator: loc(`f2_sl${i}`, '排名表', i + 2, 3)
    }));
    const ranks2: RankCandidate[] = [];
    participants2.forEach((p, i) => {
      scopes.forEach((sc, si) => {
        ranks2.push({
          candidateId: `r2_${i}_${si}`, sourceLocator: loc(`r2_loc_${i}_${si}`, '排名表', i + 2, 10 + si), rawText: String(5 + i + si),
          confidence: 0.95, participantCandidateId: p.candidateId, studentName: p.name,
          metricCode: 'subject:math:raw', scopeType: sc, scopeLabel: sc, populationKey: `${sc}:ALL`,
          rankValue: 5 + i + si, status: 'VALID', rawLabel: sc
        });
      });
    });
    const f2 = registerFile('ranked2.xlsx', 'SYNTHETIC ranked 2', {
      adapterId: 'exam.ranked-summary.v1',
      result: { ...emptyParse('exam.ranked-summary.v1'), participants: participants2, scores: scores2, ranks: ranks2 }
    });
    const d2 = await discoverImports(ctx, { sourcePaths: [f2.sourcePath], targetExamId: examId, kindHint: 'EXAM' });
    expect(d2.state.phase).toBe('READY'); // verified candidateNo MATCH_VERIFIED auto-binds
    const p2 = await previewAndCommit(d2.jobId);
    expect(p2.res.counts.insert).toBe(10); // 10 rank_fact inserts, score_fact unchanged
    expect((dbm.db.prepare('SELECT COUNT(*) c FROM score_fact').get() as { c: number }).c).toBe(sfCountAfterF1);
    expect((dbm.db.prepare('SELECT COUNT(*) c FROM rank_fact').get() as { c: number }).c).toBe(10);
    expect((dbm.db.prepare('SELECT COUNT(DISTINCT scope_type) c FROM exam_cohort').get() as { c: number }).c).toBe(5);

    // Re-import same ranked file a second time -> no new facts, no revision bump.
    const revBeforeRepeat = dbm.getDataRevision();
    const csBeforeRepeat = (dbm.db.prepare('SELECT COUNT(*) c FROM change_set').get() as { c: number }).c;
    const d2b = await discoverImports(ctx, { sourcePaths: [f2.sourcePath], targetExamId: examId, kindHint: 'EXAM' });
    await resolveGenericBlockers(d2b.jobId);
    const p2b = await previewAndCommit(d2b.jobId);
    expect(p2b.res.counts.insert).toBe(0);
    expect(p2b.res.dataRevision).toBe(revBeforeRepeat);
    expect((dbm.db.prepare('SELECT COUNT(*) c FROM change_set').get() as { c: number }).c).toBe(csBeforeRepeat);
    expect((dbm.db.prepare('SELECT COUNT(*) c FROM score_fact').get() as { c: number }).c).toBe(sfCountAfterF1);
    expect((dbm.db.prepare('SELECT COUNT(*) c FROM rank_fact').get() as { c: number }).c).toBe(10);

    // Verify RAW 400 and ASSIGNED 420 metrics independent.
    const totals = dbm.db.prepare(`
      SELECT sm.metric_code, sm.score_basis, sf.points_u FROM score_fact sf JOIN score_metric sm ON sm.id=sf.metric_id
      WHERE sm.kind='TOTAL'
    `).all() as Array<{ metric_code: string; score_basis: string; points_u: number }>;
    expect(totals.length).toBe(2);
    expect(totals.find((t) => t.points_u === toPointsU('400'))?.metric_code).toBe('total:source:new_gaokao_raw');
    expect(totals.find((t) => t.points_u === toPointsU('420'))?.metric_code).toBe('total:assigned:new_gaokao');

    // F3 conflicting value 90 for 苏一 math.
    const makeConflictFile = (name: string, bytes: string, candidateId: string, val: number) => {
      const p: ParticipantCandidate = { ...participants1[0], candidateId: `${candidateId}_p`, name: '苏一', candidateNo: 'SUM001' };
      const s: ScoreCandidate = buildScore({
        candidateId, participantCandidateId: p.candidateId, studentName: '苏一',
        metricCode: 'subject:math:raw', metricLabel: '数学', subjectCode: 'math',
        scoreBasis: 'RAW', maxU: toPointsU('150'), pointsU: toPointsU(String(val)), valueStatus: 'VALID',
        sourceLocator: loc(`${candidateId}_loc`, '修订单', 2, 3)
      });
      return registerFile(name, bytes, { adapterId: 'exam.summary.v1', result: { ...emptyParse('exam.summary.v1'), participants: [p], scores: [s] } });
    };

    const f3 = makeConflictFile('conflict90.xlsx', 'SYNTHETIC conflict 90', 'c3_math', 90);
    const d3 = await discoverImports(ctx, { sourcePaths: [f3.sourcePath], targetExamId: examId, kindHint: 'EXAM' });
    const pv3 = previewImport(ctx, { jobId: d3.jobId });
    expect(pv3.issueCounts.blocker).toBeGreaterThanOrEqual(1);
    const issueCodes3 = getImportPage(ctx, { jobId: d3.jobId, kind: 'issues' }).items.map((i) => i.code);
    expect(issueCodes3).toContain('SCORE_CONFLICT');
    expect(() => commitImport(ctx, { jobId: d3.jobId, previewToken: pv3.previewToken, expectedRevision: pv3.baseRevision, confirmation: true })).toThrow();
    const valAfterRejected = dbm.db.prepare(`
      SELECT sf.points_u FROM score_fact sf JOIN score_metric sm ON sm.id=sf.metric_id
      JOIN participant p ON p.id=sf.participant_id JOIN student s ON s.id=p.student_id
      WHERE sm.metric_code='subject:math:raw' AND s.display_name='苏一' AND p.exam_id=?
    `).get(examId) as { points_u: number };
    expect(valAfterRejected.points_u).toBe(toPointsU('80'));

    // useExisting keeps 80.
    resolveImportCandidates(ctx, { jobId: d3.jobId, resolutions: [{ candidateId: 'c3_math', action: 'useExisting' }] });
    const pv3b = previewImport(ctx, { jobId: d3.jobId });
    expect(pv3b.issueCounts.blocker).toBe(0);
    commitImport(ctx, { jobId: d3.jobId, previewToken: pv3b.previewToken, expectedRevision: pv3b.baseRevision, confirmation: true });
    expect((dbm.db.prepare(`SELECT sf.points_u FROM score_fact sf JOIN score_metric sm ON sm.id=sf.metric_id JOIN participant p ON p.id=sf.participant_id JOIN student s ON s.id=p.student_id WHERE sm.metric_code='subject:math:raw' AND s.display_name='苏一'`).get() as { points_u: number }).points_u).toBe(toPointsU('80'));

    // F4 useNew updates to 90 with change_item before/after.
    const f4 = makeConflictFile('conflict90b.xlsx', 'SYNTHETIC conflict 90 second', 'c4_math', 90);
    const d4 = await discoverImports(ctx, { sourcePaths: [f4.sourcePath], targetExamId: examId, kindHint: 'EXAM' });
    resolveImportCandidates(ctx, { jobId: d4.jobId, resolutions: [{ candidateId: 'c4_math', action: 'useNew' }] });
    const { res: r4 } = await previewAndCommit(d4.jobId);
    expect((dbm.db.prepare(`SELECT sf.points_u FROM score_fact sf JOIN score_metric sm ON sm.id=sf.metric_id JOIN participant p ON p.id=sf.participant_id JOIN student s ON s.id=p.student_id WHERE sm.metric_code='subject:math:raw' AND s.display_name='苏一'`).get() as { points_u: number }).points_u).toBe(toPointsU('90'));
    const ci = dbm.db.prepare(`
      SELECT ci.before_json, ci.after_json FROM change_item ci
      JOIN change_set cs ON cs.id=ci.change_set_id
      WHERE cs.batch_id=? AND ci.entity_type='score_fact' AND ci.operation='UPDATE'
    `).all(r4.batchId) as Array<{ before_json: string; after_json: string }>;
    expect(ci.length).toBe(1);
    expect(JSON.parse(ci[0].before_json).points_u).toBe(toPointsU('80'));
    expect(JSON.parse(ci[0].after_json).points_u).toBe(toPointsU('90'));
    const detail = getImportBatch(ctx, { batchId: r4.batchId });
    expect((detail.changeSummary as { update: number }).update).toBeGreaterThanOrEqual(1);
    expect(JSON.stringify(detail)).not.toContain(tmp); // never leaks server absolute paths
  });
});

// ---------------------------------------------------------------------------
// 3. 校验异常定位与状态区分
// ---------------------------------------------------------------------------
describe('T03 导入：分数/排名边界校验与状态分母（SYNTHETIC）', () => {
  it('超满分/负分/超4位精度/名次0/名次>N定位到sheet行列并拦截提交；0/ABSENT/NOT_SELECTED/MISSING准确区分', async () => {
    setupFresh();
    const examId = seedExam('边界考试', '2025-06-01', [{ code: 'math', name: '数学', maxPoints: 150 }, { code: 'chinese', name: '语文', maxPoints: 150 }]);

    // Seed metric_population N=100 for SCHOOL:ALL on subject:math:raw.
    const mathMetricId = newId();
    const mathCohortId = newId();
    const ts = nowIso();
    dbm.transact(null, 'MANUAL', 'seed metric_population N=100', (tx) => {
      const es = tx.db.prepare(`SELECT id FROM exam_subject WHERE exam_id=? AND subject_code='math'`).get(examId) as { id: string };
      tx.insertRow('score_metric', {
        id: mathMetricId, exam_id: examId, exam_subject_id: es.id, metric_code: 'subject:math:raw', kind: 'SUBJECT',
        score_basis: 'RAW', max_u: toPointsU('150'), definition_json: '{}', display_name: '数学', created_at: ts, updated_at: ts, revision: tx.nextRevision
      });
      tx.insertRow('exam_cohort', {
        id: mathCohortId, exam_id: examId, scope_type: 'SCHOOL', scope_label: '全校', population_key: 'SCHOOL:ALL',
        rank_policy: 'STANDARD_COMPETITION', created_at: ts, updated_at: ts, revision: tx.nextRevision
      });
      tx.insertRow('metric_population', {
        id: newId(), metric_id: mathMetricId, cohort_id: mathCohortId, valid_count: 100, count_basis: 'SOURCE',
        created_at: ts, updated_at: ts, revision: tx.nextRevision
      });
    }, { alwaysBump: true });

    const bad: Array<{ p: ParticipantCandidate; s?: ScoreCandidate; r?: RankCandidate }> = [
      {
        p: { candidateId: 'bp1', sourceLocator: loc('bpl1', '异常表', 2, 1), rawText: '异甲', confidence: 0.9, name: '异甲', candidateNo: 'BD001', participantState: 'PARTICIPATING', identifiersUnverified: true },
        s: buildScore({ candidateId: 'bs1', participantCandidateId: 'bp1', studentName: '异甲', metricCode: 'subject:math:raw', subjectCode: 'math', maxU: toPointsU('150'), pointsU: toPointsU('151'), valueStatus: 'VALID', sourceLocator: loc('bsl1', '异常表', 2, 5) })
      },
      {
        p: { candidateId: 'bp2', sourceLocator: loc('bpl2', '异常表', 3, 1), rawText: '异乙', confidence: 0.9, name: '异乙', candidateNo: 'BD002', participantState: 'PARTICIPATING', identifiersUnverified: true },
        s: buildScore({ candidateId: 'bs2', participantCandidateId: 'bp2', studentName: '异乙', metricCode: 'subject:chinese:raw', subjectCode: 'chinese', maxU: toPointsU('150'), pointsU: toPointsU('-2'), valueStatus: 'VALID', sourceLocator: loc('bsl2', '异常表', 3, 6) })
      },
      {
        p: { candidateId: 'bp3', sourceLocator: loc('bpl3', '异常表', 4, 1), rawText: '异丙', confidence: 0.9, name: '异丙', candidateNo: 'BD003', participantState: 'PARTICIPATING', identifiersUnverified: true },
        s: buildScore({ candidateId: 'bs3', participantCandidateId: 'bp3', studentName: '异丙', metricCode: 'subject:chinese:raw', subjectCode: 'chinese', maxU: toPointsU('150'), pointsU: 800000.5, valueStatus: 'VALID', sourceLocator: loc('bsl3', '异常表', 4, 6) })
      },
      {
        p: { candidateId: 'bp4', sourceLocator: loc('bpl4', '异常表', 5, 1), rawText: '异丁', confidence: 0.9, name: '异丁', candidateNo: 'BD004', participantState: 'PARTICIPATING', identifiersUnverified: true },
        s: buildScore({ candidateId: 'bs4ok', participantCandidateId: 'bp4', studentName: '异丁', metricCode: 'subject:math:raw', subjectCode: 'math', maxU: toPointsU('150'), pointsU: toPointsU('100'), valueStatus: 'VALID', sourceLocator: loc('bsl4', '异常表', 5, 5) }),
        r: { candidateId: 'br1', sourceLocator: loc('brl1', '异常表', 5, 9), rawText: '0', confidence: 0.9, participantCandidateId: 'bp4', studentName: '异丁', metricCode: 'subject:math:raw', scopeType: 'SCHOOL', scopeLabel: '校', populationKey: 'SCHOOL:ALL', rankValue: 0, status: 'VALID', rawLabel: '校名次' }
      },
      {
        p: { candidateId: 'bp5', sourceLocator: loc('bpl5', '异常表', 6, 1), rawText: '异戊', confidence: 0.9, name: '异戊', candidateNo: 'BD005', participantState: 'PARTICIPATING', identifiersUnverified: true },
        s: buildScore({ candidateId: 'bs5ok', participantCandidateId: 'bp5', studentName: '异戊', metricCode: 'subject:math:raw', subjectCode: 'math', maxU: toPointsU('150'), pointsU: toPointsU('101'), valueStatus: 'VALID', sourceLocator: loc('bsl5', '异常表', 6, 5) }),
        r: { candidateId: 'br2', sourceLocator: loc('brl2', '异常表', 6, 9), rawText: '120', confidence: 0.9, participantCandidateId: 'bp5', studentName: '异戊', metricCode: 'subject:math:raw', scopeType: 'SCHOOL', scopeLabel: '校', populationKey: 'SCHOOL:ALL', rankValue: 120, status: 'VALID', rawLabel: '校名次' }
      }
    ];

    const pr = {
      ...emptyParse('exam.summary.v1'),
      participants: bad.map((b) => b.p),
      scores: bad.filter((b) => b.s).map((b) => b.s!),
      ranks: bad.filter((b) => b.r).map((b) => b.r!)
    };
    const fBad = registerFile('bad-values.xlsx', 'SYNTHETIC bad values', { adapterId: 'exam.summary.v1', result: pr });
    const dBad = await discoverImports(ctx, { sourcePaths: [fBad.sourcePath], targetExamId: examId, kindHint: 'EXAM' });
    // Resolve ONLY identity blockers so value/rank blockers remain.
    resolveImportCandidates(ctx, {
      jobId: dBad.jobId,
      resolutions: [{ group: 'ALL_NEW_PEOPLE', action: 'create' }, { group: 'ALL_SINGLE_CANDIDATE_NAMES', action: 'link' }]
    });

    const issues = getImportPage(ctx, { jobId: dBad.jobId, kind: 'issues', pageSize: 1000 }).items;
    const blockers = issues.filter((i) => i.severity === 'BLOCKER');
    const expected: Array<[string, number]> = [
      ['SCORE_EXCEEDS_MAX', 2], ['SCORE_NEGATIVE', 3], ['SCORE_PRECISION_INVALID', 4], ['RANK_INVALID_VALUE', 5], ['RANK_EXCEEDS_POPULATION', 6]
    ];
    for (const [code, rowNum] of expected) {
      const hit = blockers.find((b) => b.code === code);
      expect(hit, `expected blocker ${code}`).toBeTruthy();
      expect(hit!.sheetName).toBe('异常表');
      expect(hit!.rowNumber).toBe(rowNum);
      expect((hit!.sourceLocator as { rowNumber: number }).rowNumber).toBe(rowNum);
    }

    const pv = previewImport(ctx, { jobId: dBad.jobId });
    expect(pv.issueCounts.blocker).toBeGreaterThanOrEqual(5);
    expect(() => commitImport(ctx, { jobId: dBad.jobId, previewToken: pv.previewToken, expectedRevision: pv.baseRevision, confirmation: true })).toThrow();
    expect((dbm.db.prepare('SELECT COUNT(*) c FROM score_fact').get() as { c: number }).c).toBe(0);

    // Explicitly skip each invalid score/rank candidate -> valid scores (100, 101) can commit.
    resolveImportCandidates(ctx, {
      jobId: dBad.jobId,
      resolutions: ['bs1', 'bs2', 'bs3', 'br1', 'br2'].map((candidateId) => ({ candidateId, action: 'skip' }))
    });
    const { res } = await previewAndCommit(dBad.jobId);
    expect(res.counts.insert).toBeGreaterThanOrEqual(2);
    expect((dbm.db.prepare('SELECT COUNT(*) c FROM score_fact').get() as { c: number }).c).toBe(2);

    // 0, ABSENT, NOT_SELECTED, MISSING denominator states distinct.
    const statuses: Array<{ code: 'VALID' | 'ABSENT' | 'NOT_SELECTED' | 'MISSING'; name: string; pts: number | null; raw: string }> = [
      { code: 'VALID', name: '态甲零', pts: 0, raw: '0' },
      { code: 'ABSENT', name: '态乙缺', pts: null, raw: '缺考' },
      { code: 'NOT_SELECTED', name: '态丙未选', pts: null, raw: '' },
      { code: 'MISSING', name: '态丁空', pts: null, raw: '' }
    ];
    const ps: ParticipantCandidate[] = statuses.map((s, i) => ({
      candidateId: `sp_${i}`, sourceLocator: loc(`spl_${i}`, '状态表', i + 2, 1), rawText: s.name, confidence: 0.99,
      name: s.name, candidateNo: `ST000${i}`, participantState: s.code === 'ABSENT' ? 'ABSENT' : 'PARTICIPATING'
    }));
    const ss: ScoreCandidate[] = statuses.map((s, i) => buildScore({
      candidateId: `ss_${i}`, participantCandidateId: `sp_${i}`, studentName: s.name,
      metricCode: 'subject:math:raw', metricLabel: '数学', subjectCode: 'math', scoreBasis: 'RAW', maxU: toPointsU('150'),
      pointsU: s.pts, valueStatus: s.code, rawText: s.raw, sourceLocator: loc(`ssl_${i}`, '状态表', i + 2, 4)
    }));
    const fS = registerFile('statuses.xlsx', 'SYNTHETIC statuses', { adapterId: 'exam.summary.v1', result: { ...emptyParse('exam.summary.v1'), participants: ps, scores: ss } });
    const dS = await discoverImports(ctx, { sourcePaths: [fS.sourcePath], targetExamId: examId, kindHint: 'EXAM' });
    await resolveGenericBlockers(dS.jobId);
    await previewAndCommit(dS.jobId);

    const got = dbm.db.prepare(`
      SELECT s.display_name, sf.value_status, sf.points_u FROM score_fact sf
      JOIN participant p ON p.id=sf.participant_id JOIN student s ON s.id=p.student_id
      WHERE s.display_name LIKE '态%' ORDER BY s.display_name
    `).all() as Array<{ display_name: string; value_status: string; points_u: number | null }>;
    expect(got.length).toBe(4);
    for (const st of statuses) {
      const row = got.find((g) => g.display_name === st.name)!;
      expect(row.value_status).toBe(st.code);
      expect(row.points_u).toBe(st.pts);
    }
  });
});

// ---------------------------------------------------------------------------
// 4. 规则复用与未知格式/粘贴（AT-06）
// ---------------------------------------------------------------------------
describe('T03 导入：通用映射规则版本/格式指纹/未知文件跳过/粘贴（SYNTHETIC）', () => {
  function makeMapping(colOrder: { name: number; stuNo: number; math: number }, headerPaths?: string[][]): ConfirmedMapping {
    const hp = headerPaths || [['学号'], ['姓名'], ['数学']];
    return {
      schemaVersion: 1,
      adapterId: 'mapped.generic.v1',
      adapterVersion: '1.0.0',
      fileKind: 'EXAM',
      sheetSelectors: [{ sheetName: 'Sheet1', purpose: 'SCORES' }],
      headerRows: [0],
      bindings: [
        { columnIndex: colOrder.stuNo, headerPath: hp[colOrder.stuNo] || ['学号'], target: 'student.identifier', semantic: { kind: 'STUDENT_NO' }, required: false },
        { columnIndex: colOrder.name, headerPath: hp[colOrder.name] || ['姓名'], target: 'student.name', semantic: {}, required: true },
        { columnIndex: colOrder.math, headerPath: hp[colOrder.math] || ['数学'], target: 'score', semantic: { subjectCode: 'math', metricCode: 'subject:math:raw', scoreBasis: 'RAW', kind: 'SUBJECT', maxScore: '150' }, required: true }
      ],
      options: { scoreBasisDefault: 'RAW', statusDictionary: { 缺考: 'ABSENT', 未选考: 'NOT_SELECTED' } }
    };
  }

  it('未知格式NEEDS_MAPPING可skipFile，规则version=1/2与旧批次rule_versions_json不变，fingerprint变化提醒需allow', async () => {
    setupFresh();
    const examId = seedExam('映射考试', '2025-07-01', [{ code: 'math', name: '数学', maxPoints: 150 }]);
    const hpA = [['学号'], ['姓名'], ['数学']];

    const buildFromMapping = (mapping: ConfirmedMapping, names: string[], tag: string): ParseResult => {
      const pr = emptyParse(mapping.adapterId);
      names.forEach((n, i) => {
        pr.participants.push({
          candidateId: `${tag}_p${i}`, sourceLocator: loc(`${tag}_pl${i}`, 'Sheet1', i + 2, 0), rawText: n, confidence: 0.9,
          name: n, participantState: 'PARTICIPATING', identifiersUnverified: true
        });
        pr.scores.push(buildScore({
          candidateId: `${tag}_s${i}`, participantCandidateId: `${tag}_p${i}`, studentName: n,
          metricCode: 'subject:math:raw', metricLabel: '数学', subjectCode: 'math', scoreBasis: 'RAW',
          pointsU: toPointsU(String(70 + i)), valueStatus: 'VALID', sourceLocator: loc(`${tag}_sl${i}`, 'Sheet1', i + 2, 2)
        }));
      });
      pr.headerPaths = mapping.bindings.map((b) => b.headerPath);
      return pr;
    };

    // Unknown format file (low probe confidence).
    const fUnknown = registerFile('unknown-layout.xlsx', 'SYNTHETIC unknown layout', {
      adapterId: 'unknown.custom', confidence: 0.2, headerPaths: hpA,
      parseFn: (payload) => {
        const m = (payload.mapping || payload.confirmedMapping) as ConfirmedMapping;
        return buildFromMapping(m, ['映甲', '映乙'], `m_${Math.random().toString(36).slice(2, 7)}`);
      }
    });
    const knownRoster = (() => {
      const r: RosterCandidate[] = [{ candidateId: 'kr1', sourceLocator: loc('krl1', 'R', 2, 0), rawText: '花名册甲', confidence: 0.99, name: '花名册甲', identifiers: [] }];
      return registerFile('known-roster.xlsx', 'SYNTHETIC known roster alongside unknown', { adapterId: 'roster.v1', result: { ...emptyParse('roster.v1'), roster: r } });
    })();

    const dMix = await discoverImports(ctx, { sourcePaths: [fUnknown.sourcePath, knownRoster.sourcePath], targetExamId: examId });
    expect(dMix.state.phase).toBe('NEEDS_MAPPING');
    expect(dMix.state.mappingDrafts?.length).toBeGreaterThanOrEqual(1);
    const filesInfo = getImportPage(ctx, { jobId: dMix.jobId, kind: 'files' }).items;
    const unknownFileId = String(filesInfo.find((x) => x.displayName === 'unknown-layout.xlsx')!.fileId);

    // Cannot commit while unmapped file not skipped.
    const pvMix = previewImport(ctx, { jobId: dMix.jobId });
    expect(pvMix.resolutionsRequired).toBe(true);
    expect(() => commitImport(ctx, { jobId: dMix.jobId, previewToken: pvMix.previewToken, expectedRevision: pvMix.baseRevision, confirmation: true })).toThrow();

    // Apply mapping m1 via applyImportMapping on unknown file -> then save rule version 1.
    const m1 = makeMapping({ stuNo: 0, name: 1, math: 2 }, hpA);
    const applied = await applyImportMapping(ctx, { jobId: dMix.jobId, fileId: unknownFileId, mapping: m1 });
    expect(applied.files.find((f) => f.fileId === unknownFileId)?.state).toBe('PARSED');

    const saved1 = saveImportRule(ctx, { jobId: dMix.jobId, mapping: m1, ruleName: '异列序通用成绩规则' });
    expect(saved1.version).toBe(1);
    expect(saved1.fingerprint.length).toBe(64);

    // Commit mixed job with both files after resolving identities (3 people: 映甲 映乙 花名册甲).
    await resolveGenericBlockers(dMix.jobId);
    const c1 = await previewAndCommit(dMix.jobId);
    expect(c1.res.batchId).toBeTruthy();
    // Attach ruleId to mapping on a dedicated job to verify rule_versions_json version pinning.
    const dRuleJob = await discoverImports(ctx, { sourcePaths: [fUnknown.sourcePath], targetExamId: examId, kindHint: 'EXAM' });
    expect(dRuleJob.state.phase).toBe('NEEDS_MAPPING');
    const ufId = getImportJobState(ctx, { jobId: dRuleJob.jobId }).files[0].fileId;
    const withRule = { ...m1, ruleId: saved1.ruleId, ruleVersion: 1 };
    await applyImportMapping(ctx, { jobId: dRuleJob.jobId, fileId: ufId, mapping: withRule, ruleId: saved1.ruleId });
    await resolveGenericBlockers(dRuleJob.jobId);
    const cRule = await previewAndCommit(dRuleJob.jobId);

    // Save version 2 (changed mapping bindings order / options on same source format).
    const m2: ConfirmedMapping = { ...makeMapping({ stuNo: 0, name: 1, math: 2 }, hpA), headerRows: [0], options: { ...m1.options, scoreBasisDefault: 'RAW', allowPartial: true } };
    m2.bindings = [m2.bindings[2], m2.bindings[0], m2.bindings[1]];
    const saved2 = saveImportRule(ctx, { jobId: dRuleJob.jobId, mapping: m2, ruleName: '异列序通用成绩规则' });
    expect(saved2.version).toBe(2);
    expect(saved2.fingerprint).toBe(saved1.fingerprint);

    const batchRule = dbm.db.prepare('SELECT rule_versions_json FROM import_batch WHERE id=?').get(cRule.res.batchId) as { rule_versions_json: string };
    const rvObj = JSON.parse(batchRule.rule_versions_json) as Record<string, { id: string; version: number }>;
    expect(rvObj[saved1.ruleId].version).toBe(1);
    expect(rvObj[saved1.ruleId].id).toBe(saved1.ruleId);

    const rulesPage = listImportRules(ctx, { pageSize: 100 });
    const sameFp = rulesPage.items.filter((r) => r.fingerprint === saved1.fingerprint);
    expect(sameFp.map((r) => r.version).sort()).toEqual([1, 2]);
    expect(rulesPage.items.find((r) => r.id === saved1.ruleId)?.version).toBe(1);

    // Reuse rule v1 via ruleId on another file with same header format -> fingerprint matches -> no format change refusal.
    const fSameFmt = registerFile('unknown-same-fmt.xlsx', 'SYNTHETIC same format bytes unique', {
      adapterId: 'unknown.custom', confidence: 0.3, headerPaths: hpA,
      parseFn: (payload) => {
        const m = (payload.mapping || payload.confirmedMapping) as ConfirmedMapping;
        return buildFromMapping(m, ['映丙'], 'samefmt');
      }
    });
    const dSame = await discoverImports(ctx, { sourcePaths: [fSameFmt.sourcePath], targetExamId: examId, kindHint: 'EXAM' });
    const stSame = await applyImportMapping(ctx, { jobId: dSame.jobId, fileId: dSame.state.files[0].fileId, mapping: m1, ruleId: saved1.ruleId });
    expect(stSame.phase).not.toBe('NEEDS_MAPPING');
    expect(stSame.files[0].state).toBe('PARSED');
    expect(stSame.issues.some((i) => i.code === 'RULE_FINGERPRINT_CHANGED')).toBe(false);

    // Changed format (different headers -> different fingerprint): refuse without allow, warn; apply with allowChangedFingerprint.
    const hpB = [['考生编号'], ['学生姓名'], ['高数成绩']];
    const fDiffFmt = registerFile('unknown-changed-fmt.xlsx', 'SYNTHETIC changed format bytes', {
      adapterId: 'unknown.custom', confidence: 0.3, headerPaths: hpB,
      parseFn: (payload) => {
        const m = (payload.mapping || payload.confirmedMapping) as ConfirmedMapping;
        return buildFromMapping(m, ['映丁'], 'difffmt');
      }
    });
    const dDiff2 = await discoverImports(ctx, { sourcePaths: [fDiffFmt.sourcePath], targetExamId: examId, kindHint: 'EXAM' });
    const diffFileId = dDiff2.state.files[0].fileId;
    const refuseSt = await applyImportMapping(ctx, { jobId: dDiff2.jobId, fileId: diffFileId, mapping: m1, ruleId: saved1.ruleId });
    expect(refuseSt.phase).toBe('NEEDS_MAPPING');
    expect(refuseSt.issues.some((i) => i.code === 'RULE_FINGERPRINT_CHANGED') || refuseSt.files.some((f) => f.warning?.includes('指纹'))).toBe(true);

    const allowSt = await applyImportMapping(ctx, { jobId: dDiff2.jobId, fileId: diffFileId, mapping: m1, ruleId: saved1.ruleId, allowChangedFingerprint: true });
    expect(allowSt.files.find((f) => f.fileId === diffFileId)?.state).toBe('PARSED');
    expect(allowSt.issues.some((i) => i.code === 'RULE_FINGERPRINT_CHANGED')).toBe(true);

    // archiveImportRule: archive version 2 while version 1 remains.
    const { archiveImportRule } = await import('@service/application/imports');
    const arch = archiveImportRule(ctx, { ruleId: saved2.ruleId, guard: { expectedRevision: dbm.getDataRevision(), reason: 'SYNTHETIC 停用v2测试' } });
    expect(arch.dataRevision).toBeGreaterThan(saved2.dataRevision);
    expect(listImportRules(ctx, { pageSize: 100 }).items.find((r) => r.id === saved2.ruleId)?.active).toBe(false);
  });

  it('startImportJob / parseImportJob / waitForImportJob / setImportTarget 状态机协作', async () => {
    setupFresh();
    const examA = seedExam('目标A', '2025-07-02', [{ code: 'math', name: '数学', maxPoints: 150 }]);
    const examB = seedExam('目标B', '2025-07-03', [{ code: 'math', name: '数学', maxPoints: 150 }]);

    const f = registerFile('async-job.xlsx', 'SYNTHETIC async job file', {
      adapterId: 'unknown.custom', confidence: 0.2,
      parseFn: () => emptyParse('mapped.generic.v1')
    });
    const d = await discoverImports(ctx, { sourcePaths: [f.sourcePath], targetExamId: examA, kindHint: 'EXAM' });
    expect(d.state.phase).toBe('NEEDS_MAPPING');

    const sT = setImportTarget(ctx, { jobId: d.jobId, targetExamId: examB });
    expect(sT.phase).toBe('NEEDS_MAPPING');

    // Use startImportJob with generic mapping -> async parse via mock -> waitForImportJob.
    const m = makeMapping({ stuNo: 0, name: 1, math: 2 }, [['学号'], ['姓名'], ['数学']]);
    const startRes = startImportJob(ctx, { jobId: d.jobId, confirmedMapping: m });
    expect(startRes.phase).toBe('PARSING');
    const waited = await waitForImportJob(ctx, d.jobId, 15000);
    expect(['READY', 'NEEDS_RESOLUTION']).toContain(waited.phase);

    // parseImportJob alias also forwards.
    const aliasRes = parseImportJob(ctx, { jobId: d.jobId });
    expect(aliasRes.jobId).toBe(d.jobId);
    const waited2 = await waitForImportJob(ctx, d.jobId, 15000);
    expect(typeof waited2.phase).toBe('string');
  });

  it('pasteImport：CSV前导零00123、引号逗号、双引号转义、0分与缺考，未preview禁止commit，来源MANUAL', async () => {
    setupFresh();
    const examId = seedExam('粘贴考试', '2025-07-05', [{ code: 'math', name: '数学', maxPoints: 150 }]);
    const mapping: ConfirmedMapping = {
      schemaVersion: 1, adapterId: 'mapped.generic.v1', adapterVersion: '1.0.0', fileKind: 'paste',
      sheetSelectors: [{ sheetName: '批量粘贴', purpose: 'SCORES', headerRows: [0], bodyStart: 1 }],
      headerRows: [0],
      bindings: [
        { columnIndex: 0, headerPath: ['学号'], target: 'student.identifier', semantic: { kind: 'STUDENT_NO' }, required: true },
        { columnIndex: 1, headerPath: ['姓名'], target: 'student.name', semantic: {}, required: true },
        { columnIndex: 2, headerPath: ['数学'], target: 'score', semantic: { subjectCode: 'math', scoreBasis: 'RAW', metricCode: 'subject:math:raw', kind: 'SUBJECT', maxScore: '150' }, required: true },
        { columnIndex: 3, headerPath: ['状态'], target: 'status', semantic: {}, required: false }
      ],
      options: { statusDictionary: { 缺考: 'ABSENT', 未选考: 'NOT_SELECTED' } }
    };
    const text = [
      '学号,姓名,数学,状态',
      '00123,张一数,0,',
      '00456,"张,三",0,缺考',
      '00789,"李""四",95,',
      '00999,王状态,88,缺考'
    ].join('\r\n');

    const p = pasteImport(ctx, { target: { kind: 'EXAM', examId }, mapping, text });
    expect(p.jobId.length).toBeGreaterThan(8);
    expect(p.rowCount).toBe(4);
    expect(p.state.candidateCounts.scores).toBe(4);

    // Commit before preview must fail.
    expect(() => commitImport(ctx, { jobId: p.jobId, previewToken: newId(), expectedRevision: dbm.getDataRevision(), confirmation: true })).toThrow();

    await resolveGenericBlockers(p.jobId);
    const { res } = await previewAndCommit(p.jobId);
    expect(res.counts.insert).toBeGreaterThan(0);

    const stuNos = (dbm.db.prepare(`SELECT value_text, verified FROM student_identifier WHERE kind='STUDENT_NO'`).all() as Array<{ value_text: string }>).map((r) => r.value_text).sort();
    expect(stuNos).toEqual(['00123', '00456', '00789', '00999']); // leading zeros preserved!

    const names = (dbm.db.prepare('SELECT display_name FROM student').all() as Array<{ display_name: string }>).map((r) => r.display_name);
    expect(names).toContain('张,三');
    expect(names).toContain('李"四');

    const facts = dbm.db.prepare(`
      SELECT s.display_name, sf.value_status, sf.points_u, sr.source_kind
      FROM score_fact sf JOIN participant pt ON pt.id=sf.participant_id
      JOIN student s ON s.id=pt.student_id JOIN source_ref sr ON sr.id=sf.source_ref_id
      WHERE sf.batch_id=?
    `).all(res.batchId) as Array<{ display_name: string; value_status: string; points_u: number | null; source_kind: string }>;
    expect(facts.length).toBe(4);
    expect(facts.every((f) => f.source_kind === 'MANUAL')).toBe(true);
    expect(facts.find((f) => f.display_name === '张一数')).toMatchObject({ value_status: 'VALID', points_u: 0 });
    expect(facts.find((f) => f.display_name === '张,三')).toMatchObject({ value_status: 'ABSENT', points_u: null });
    expect(facts.find((f) => f.display_name === '王状态')).toMatchObject({ value_status: 'ABSENT', points_u: null });

    // TSV paste to ROSTER target (tabs, leading zeros).
    const tsvMapping: ConfirmedMapping = {
      ...mapping,
      fileKind: 'ROSTER',
      sheetSelectors: [{ sheetName: '批量粘贴', purpose: 'ROSTER', headerRows: [0], bodyStart: 1 }],
      bindings: [
        { columnIndex: 0, headerPath: ['学号'], target: 'student.identifier', semantic: { kind: 'STUDENT_NO' }, required: true },
        { columnIndex: 1, headerPath: ['姓名'], target: 'student.name', semantic: {}, required: true }
      ]
    };
    const tsv = pasteImport(ctx, { target: { kind: 'ROSTER', classId: seedClass('C_TSV', '粘贴班') }, mapping: tsvMapping, text: '学号\t姓名\n00077\t插生乙' });
    expect(tsv.rowCount).toBe(1);
    await resolveGenericBlockers(tsv.jobId);
    await previewAndCommit(tsv.jobId);
    expect((dbm.db.prepare(`SELECT COUNT(*) c FROM student_identifier WHERE value_text='00077'`).get() as { c: number }).c).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// 5. previewToken 与 revision（T03-08）
// ---------------------------------------------------------------------------
describe('T03-08 previewToken 与 baseRevision 绑定（SYNTHETIC）', () => {
  it('重复preview/resolve/applyMapping/外部DB写入均令旧token失效，重新preview后可提交且数据不污染', async () => {
    setupFresh();
    const examId = seedExam('Token考试', '2025-08-01', [{ code: 'math', name: '数学', maxPoints: 150 }]);
    const p1: ParticipantCandidate = { candidateId: 'tp1', sourceLocator: loc('tpl1', 'S', 2, 0), rawText: '令甲', confidence: 0.99, name: '令甲', candidateNo: 'TOK001', participantState: 'PARTICIPATING' };
    const s1 = buildScore({ candidateId: 'ts1', participantCandidateId: 'tp1', studentName: '令甲', metricCode: 'subject:math:raw', subjectCode: 'math', scoreBasis: 'RAW', pointsU: toPointsU('70'), valueStatus: 'VALID' });
    const f = registerFile('token.xlsx', 'SYNTHETIC token file', {
      adapterId: 'exam.summary.v1',
      result: { ...emptyParse('exam.summary.v1'), participants: [p1], scores: [s1], headerPaths: [['姓名'], ['数学']] }
    });
    const d = await discoverImports(ctx, { sourcePaths: [f.sourcePath], targetExamId: examId, kindHint: 'EXAM' });
    await resolveGenericBlockers(d.jobId);

    const pv1 = previewImport(ctx, { jobId: d.jobId });
    const pv2 = previewImport(ctx, { jobId: d.jobId });
    expect(pv1.previewToken).not.toBe(pv2.previewToken);
    expect(() => commitImport(ctx, { jobId: d.jobId, previewToken: pv1.previewToken, expectedRevision: pv1.baseRevision, confirmation: true })).toThrow();
    expect((dbm.db.prepare('SELECT COUNT(*) c FROM score_fact').get() as { c: number }).c).toBe(0);

    // resolve invalidates pv2 even if it re-applies existing link rule.
    resolveImportCandidates(ctx, { jobId: d.jobId, resolutions: [{ group: 'ALL_SINGLE_CANDIDATE_NAMES', action: 'link' }, { group: 'ALL_NEW_PEOPLE', action: 'create' }] });
    expect(() => commitImport(ctx, { jobId: d.jobId, previewToken: pv2.previewToken, expectedRevision: pv2.baseRevision, confirmation: true })).toThrow();

    // applyMapping invalidates token from fresh preview.
    await resolveGenericBlockers(d.jobId);
    const pvM0 = previewImport(ctx, { jobId: d.jobId });
    await applyImportMapping(ctx, {
      jobId: d.jobId,
      fileId: d.state.files[0].fileId,
      mapping: {
        schemaVersion: 1, adapterId: 'exam.summary.v1', adapterVersion: '1.0.0', fileKind: 'EXAM',
        sheetSelectors: [{ sheetName: 'Sheet1', purpose: 'SCORES' }], headerRows: [0],
        bindings: [{ columnIndex: 1, headerPath: ['数学'], target: 'score', semantic: { subjectCode: 'math' }, required: true }],
        options: { scoreBasisDefault: 'RAW' }
      }
    });
    expect(() => commitImport(ctx, { jobId: d.jobId, previewToken: pvM0.previewToken, expectedRevision: pvM0.baseRevision, confirmation: true })).toThrow();

    // Re-preview after applyMapping, then external DB revision bump invalidates token.
    await resolveGenericBlockers(d.jobId);
    const pvExt = previewImport(ctx, { jobId: d.jobId });
    dbm.transact(null, 'MANUAL', 'SYNTHETIC 外部写入推进dataRevision', (tx) => {
      const sid = newId();
      tx.insertRow('student', {
        id: sid, display_name: '外部写入生', status: 'ACTIVE', created_at: nowIso(), updated_at: nowIso(), revision: tx.nextRevision
      });
      tx.record({ entityType: 'student', entityId: sid, operation: 'INSERT', before: null, after: { id: sid } });
    });
    expect(() => commitImport(ctx, { jobId: d.jobId, previewToken: pvExt.previewToken, expectedRevision: pvExt.baseRevision, confirmation: true })).toThrowError(expect.objectContaining({ code: 'STALE_REVISION' }) as Error);
    expect((dbm.db.prepare('SELECT COUNT(*) c FROM score_fact').get() as { c: number }).c).toBe(0);
    expect(getImportJobState(ctx, { jobId: d.jobId }).phase).toBe('VALIDATING');

    // Re-preview -> commit succeeds.
    const pvOk = previewImport(ctx, { jobId: d.jobId });
    const cOk = commitImport(ctx, { jobId: d.jobId, previewToken: pvOk.previewToken, expectedRevision: pvOk.baseRevision, confirmation: true });
    expect(cOk.batchId).toBeTruthy();
    expect((dbm.db.prepare('SELECT COUNT(*) c FROM score_fact').get() as { c: number }).c).toBe(1);
  });
});

// ---------------------------------------------------------------------------
// 8. 历史名单还原与拒盲补（G-12/13、AT-10）
// ---------------------------------------------------------------------------
describe('T03/T05 历史名单还原、对账与拒盲补（SYNTHETIC G-12/13）', () => {
  it('24叶×36实考=864逐题与RULE_DERIVED来源链、MATCH对账、不改官方分、学校109仅群体统计；漏人MISMATCH；外人/重复阻断与skipDerivedQuestions', async () => {
    setupFresh();
    const examId = seedExam('2024历史学业考', '2024-12-20', [{ code: 'history', name: '历史', maxPoints: 100 }]);

    // Step 1: import 36 official history RAW scores via summary adapter first.
    const names36 = Array.from({ length: 36 }, (_, i) => `史生${String(i + 1).padStart(2, '0')}`);
    const officialScores = names36.map((_, i) => 50 + (i % 45)); // 50..94 points
    const sumP: ParticipantCandidate[] = names36.map((n, i) => ({
      candidateId: `hp_${i}`, sourceLocator: loc(`hpl_${i}`, '官方成绩', i + 2, 1), rawText: n, confidence: 0.99,
      name: n, candidateNo: `HIS${String(i + 1).padStart(4, '0')}`, participantState: 'PARTICIPATING', identifiersUnverified: true
    }));
    const sumS: ScoreCandidate[] = names36.map((n, i) => buildScore({
      candidateId: `hs_${i}`, participantCandidateId: `hp_${i}`, studentName: n,
      metricCode: 'subject:history:raw', metricLabel: '历史', subjectCode: 'history', kind: 'SUBJECT',
      scoreBasis: 'RAW', maxU: toPointsU('100'), pointsU: toPointsU(String(officialScores[i])), valueStatus: 'VALID',
      sourceLocator: loc(`hsl_${i}`, '官方成绩', i + 2, 4)
    }));
    const fSum = registerFile('history-official.xlsx', 'SYNTHETIC official history scores 36', {
      adapterId: 'exam.summary.v1', result: { ...emptyParse('exam.summary.v1'), participants: sumP, scores: sumS }
    });
    const dSum = await discoverImports(ctx, { sourcePaths: [fSum.sourcePath], targetExamId: examId, kindHint: 'EXAM' });
    await resolveGenericBlockers(dSum.jobId);
    await previewAndCommit(dSum.jobId);
    expect((dbm.db.prepare('SELECT COUNT(*) c FROM score_fact').get() as { c: number }).c).toBe(36);

    // Step 2: build 24 scoring leaves: 16*3 + (4*6 + 4*7) = 48 + 52 = 100 points; + 1 PAPER_SUMMARY ('全卷', countInTotal false).
    const subjMaxPoints = [...Array.from({ length: 16 }, () => 3), 6, 6, 6, 6, 7, 7, 7, 7];
    expect(subjMaxPoints.length).toBe(24);
    expect(subjMaxPoints.reduce((a, b) => a + b, 0)).toBe(100);

    const questions: QuestionCandidate[] = subjMaxPoints.map((mp, q) => ({
      candidateId: `q_leaf_${q + 1}`, sourceLocator: loc(`ql_${q + 1}`, '历史分析', q + 2, 0), rawText: String(q + 1), confidence: 0.99,
      subjectCode: 'history', externalCode: String(q + 1), displayNumber: String(q + 1), nodeKind: 'LEAF',
      maxU: toPointsU(String(mp)), countInTotal: true, displayOrder: q + 1
    }));
    questions.push({
      candidateId: 'q_paper_sum', sourceLocator: loc('qps_loc', '历史分析', 40, 0), rawText: '全卷', confidence: 0.99,
      subjectCode: 'history', externalCode: '全卷', displayNumber: '全卷', nodeKind: 'PAPER_SUMMARY',
      maxU: toPointsU('100'), countInTotal: false, displayOrder: 25
    });

    // Compute per-student per-leaf points that sum EXACTLY to officialScores[i].
    const cellU: number[][] = names36.map(() => subjMaxPoints.map((mp) => toPointsU(String(mp))));
    names36.forEach((_, si) => {
      let needDeduct = toPointsU('100') - toPointsU(String(officialScores[si]));
      for (let q = 0; q < 24 && needDeduct > 0; q++) {
        const d = Math.min(cellU[si][q], needDeduct);
        cellU[si][q] -= d;
        needDeduct -= d;
      }
      expect(needDeduct).toBe(0);
      expect(cellU[si].reduce((a, b) => a + b, 0)).toBe(toPointsU(String(officialScores[si])));
    });

    const buildRawLists = (omitPair?: { si: number; q: number }, extraText?: string) => {
      const sourceRefs: SourceLocator[] = [...questions.map((q) => q.sourceLocator)];
      const rawLists = subjMaxPoints.map((mp, q) => {
        const entries: string[] = [];
        for (let si = 0; si < names36.length; si++) {
          if (omitPair && omitPair.si === si && omitPair.q === q) continue;
          if (cellU[si][q] < toPointsU(String(mp))) {
            entries.push(`${names36[si]}(${cellU[si][q] / 10000})`);
          }
        }
        let listText = entries.join(q % 2 === 0 ? ',' : '，');
        if (extraText && q === 0) listText = listText ? `${listText}${extraText}` : extraText.slice(1);
        const l = loc(`list_loc_${q}`, '历史分析', q + 2, 10);
        sourceRefs.push(l);
        return { externalCode: String(q + 1), maxU: toPointsU(String(mp)), listText, sourceRefId: l.id, rowNumber: q + 2, listHeader: '答错名单' };
      });
      return { rawLists, sourceRefs };
    };

    const baseLists = buildRawLists();

    const groupStats: GroupStatCandidate[] = [
      {
        candidateId: 'gs_class_valid', sourceLocator: loc('gs_cv', '历史分析', 40, 3), rawText: '36', confidence: 0.99,
        subjectCode: 'history', questionExternalCode: '全卷', metricCode: null, cohortScope: 'CLASS', cohortLabel: '来源班级',
        populationKey: 'CLASS:来源班级', metricKind: 'VALID_COUNT', valueNum: 36, unit: 'count', validCount: 36
      },
      {
        candidateId: 'gs_school_valid', sourceLocator: loc('gs_sv', '历史分析', 45, 3), rawText: '109', confidence: 0.99,
        subjectCode: 'history', questionExternalCode: '全卷', metricCode: null, cohortScope: 'SCHOOL', cohortLabel: '学校全体',
        populationKey: 'SCHOOL:学校全体', metricKind: 'VALID_COUNT', valueNum: 109, unit: 'count', validCount: 109
      },
      ...subjMaxPoints.map((_, q): GroupStatCandidate => ({
        candidateId: `gs_school_pass_${q}`, sourceLocator: loc(`gs_sp_${q}`, '历史分析', 45 + q, 5), rawText: '0.8', confidence: 0.99,
        subjectCode: 'history', questionExternalCode: String(q + 1), metricCode: null, cohortScope: 'SCHOOL', cohortLabel: '学校全体',
        populationKey: 'SCHOOL:学校全体', metricKind: 'PASS_RATE', valueNum: 0.8, unit: 'ratio', validCount: 109, threshold: 'PASS=0.6,EXCELLENT=0.8,LOW=0.3'
      }))
    ];

    const makeHistPr = (rawLists: ReturnType<typeof buildRawLists>['rawLists'], sourceRefs: SourceLocator[], tag: string): ParseResult => ({
      adapterId: 'exam.history-analysis.v1',
      sheetName: '历史分析',
      headerPaths: [['题目'], ['名称'], ['满分值'], ['实考人数']],
      regions: [{ sheetName: '历史分析', range: 'A1:K50', headerRows: [1], bodyStart: 2, bodyEnd: 40, purpose: 'QUESTION_STATS' }],
      roster: [], participants: [], scores: [], ranks: [], questionScores: [],
      questions: questions.map((q) => ({ ...q, candidateId: `${tag}_${q.candidateId}` })),
      groupStats: groupStats.map((g, i) => ({ ...g, candidateId: `${tag}_gs_${i}` })),
      historyRawLists: rawLists,
      issues: [], sourceRefs
    });

    // SCHOOL groupStats 109 must not touch personal tables.
    const fH1 = registerFile('history-analysis-ok.xlsx', 'SYNTHETIC history raw lists v1', {
      adapterId: 'exam.history-analysis.v1', result: makeHistPr(baseLists.rawLists, baseLists.sourceRefs, 'h1')
    });
    const dH1 = await discoverImports(ctx, { sourcePaths: [fH1.sourcePath], targetExamId: examId, kindHint: 'EXAM' });
    expect(dH1.state.phase).toBe('READY');
    const pvH1 = previewImport(ctx, { jobId: dH1.jobId });
    expect(pvH1.resolutionsRequired).toBe(false);
    const cH1 = commitImport(ctx, { jobId: dH1.jobId, previewToken: pvH1.previewToken, expectedRevision: pvH1.baseRevision, confirmation: true });

    const leafCount = (dbm.db.prepare(`SELECT COUNT(*) c FROM question WHERE node_kind='LEAF' AND count_in_total=1`).get() as { c: number }).c;
    expect(leafCount).toBe(24);
    const paperSummary = dbm.db.prepare(`SELECT count_in_total FROM question WHERE external_code='全卷' AND node_kind='PAPER_SUMMARY'`).get() as { count_in_total: number };
    expect(paperSummary.count_in_total).toBe(0);

    const qsCount = (dbm.db.prepare('SELECT COUNT(*) c FROM question_score WHERE batch_id=?').get(cH1.batchId) as { c: number }).c;
    expect(qsCount).toBe(36 * 24); // 864 rows

    const derivedRows = dbm.db.prepare(`
      SELECT DISTINCT sr.id, sr.locator_json FROM question_score qs JOIN source_ref sr ON sr.id=qs.source_ref_id
      WHERE qs.batch_id=? AND sr.source_kind='RULE_DERIVED'
    `).all(cH1.batchId) as Array<{ id: string; locator_json: string }>;
    expect(derivedRows.length).toBeGreaterThan(0);
    for (const dr of derivedRows) {
      const link = dbm.db.prepare(`
        SELECT l.relation FROM source_ref_link l WHERE l.parent_ref_id=? OR l.child_ref_id=?
      `).all(dr.id, dr.id) as Array<{ relation: string }>;
      expect(link.some((l) => l.relation === 'LIST_SOURCE')).toBe(true);
      const parsed = JSON.parse(dr.locator_json);
      expect(parsed.rule).toBeTruthy();
      expect(typeof parsed.fullMarkU).toBe('number');
    }

    const recStates = dbm.db.prepare('SELECT state FROM question_reconcile WHERE state IN (\'MATCH\',\'MISMATCH\',\'INCOMPLETE\',\'UNCOMPARABLE\')').all() as Array<{ state: string }>;
    expect(recStates.length).toBe(36);
    expect(recStates.every((r) => r.state === 'MATCH')).toBe(true);

    // Official score_facts unchanged.
    const afterOfficial = dbm.db.prepare('SELECT points_u FROM score_fact ORDER BY points_u').all() as Array<{ points_u: number }>;
    expect(afterOfficial.length).toBe(36);

    // SCHOOL 109 only in group_metric / SCHOOL cohort.
    const schoolCohort = dbm.db.prepare(`SELECT id FROM exam_cohort WHERE scope_type='SCHOOL' AND population_key='SCHOOL:学校全体'`).get() as { id: string };
    const schoolGmCount = (dbm.db.prepare('SELECT COUNT(*) c FROM group_metric WHERE cohort_id=?').get(schoolCohort.id) as { c: number }).c;
    expect(schoolGmCount).toBe(25);
    expect((dbm.db.prepare('SELECT COUNT(*) c FROM participant WHERE exam_id=?').get(examId) as { c: number }).c).toBe(36);
    expect((dbm.db.prepare('SELECT COUNT(*) c FROM score_fact WHERE batch_id=?').get(cH1.batchId) as { c: number }).c).toBe(0);

    // Counterexample A: omit one real non-full student from leaf 1 -> MISMATCH for that student, official score untouched.
    let omitTarget: { si: number; q: number } | null = null;
    for (let si = 0; si < 36 && !omitTarget; si++) {
      if (cellU[si][0] < toPointsU('3')) omitTarget = { si: si, q: 0 };
    }
    expect(omitTarget).not.toBeNull();
    const beforeOfficialPts = (dbm.db.prepare('SELECT points_u FROM score_fact ORDER BY points_u').all() as Array<{ points_u: number }>).map((x) => x.points_u);
    const badListA = buildRawLists(omitTarget!);
    const fHA = registerFile('history-analysis-miss1.xlsx', 'SYNTHETIC missing one non-full student', {
      adapterId: 'exam.history-analysis.v1', result: makeHistPr(badListA.rawLists, badListA.sourceRefs, 'ha')
    });
    const dHA = await discoverImports(ctx, { sourcePaths: [fHA.sourcePath], targetExamId: examId, kindHint: 'EXAM' });
    expect(dHA.state.phase).toBe('READY'); // MISMATCH is WARNING, not blind-fill of unknown students
    const pvHA = previewImport(ctx, { jobId: dHA.jobId });
    commitImport(ctx, { jobId: dHA.jobId, previewToken: pvHA.previewToken, expectedRevision: pvHA.baseRevision, confirmation: true });
    const omittedStudentId = (dbm.db.prepare('SELECT id FROM student WHERE display_name=?').get(names36[omitTarget!.si]) as { id: string }).id;
    const mismatchRow = dbm.db.prepare('SELECT state, delta_u FROM question_reconcile WHERE participant_id=(SELECT id FROM participant WHERE student_id=? AND exam_id=?)').get(omittedStudentId, examId) as { state: string; delta_u: number | null };
    expect(mismatchRow.state).toBe('MISMATCH');
    expect(mismatchRow.delta_u).not.toBe(0);
    const afterOfficialPts = (dbm.db.prepare('SELECT points_u FROM score_fact ORDER BY points_u').all() as Array<{ points_u: number }>).map((x) => x.points_u);
    expect(afterOfficialPts).toEqual(beforeOfficialPts); // 官方原始分完全没被改

    // Counterexample B: unknown name in list -> blocked, commit rejected, no inferred rows added; then skipDerivedQuestions.
    const badListB = buildRawLists(undefined, '，神秘外校生(0)');
    const fHB = registerFile('history-analysis-unknown.xlsx', 'SYNTHETIC unknown name in list', {
      adapterId: 'exam.history-analysis.v1', result: makeHistPr(badListB.rawLists, badListB.sourceRefs, 'hb')
    });
    const dHB = await discoverImports(ctx, { sourcePaths: [fHB.sourcePath], targetExamId: examId, kindHint: 'EXAM' });
    expect(dHB.state.phase).toBe('NEEDS_RESOLUTION');
    const codesB = getImportPage(ctx, { jobId: dHB.jobId, kind: 'issues', pageSize: 1000 }).items.filter((i) => i.severity === 'BLOCKER').map((i) => i.code);
    expect(codesB).toContain('LIST_STUDENT_UNMATCHED');
    const pvB = previewImport(ctx, { jobId: dHB.jobId });
    expect(() => commitImport(ctx, { jobId: dHB.jobId, previewToken: pvB.previewToken, expectedRevision: pvB.baseRevision, confirmation: true })).toThrow();
    expect((dbm.db.prepare('SELECT COUNT(*) c FROM question_score').get() as { c: number }).c).toBe(864);

    resolveImportCandidates(ctx, { jobId: dHB.jobId, resolutions: [{ action: 'skipDerivedQuestions', reason: '名单含外人明确放弃推断逐题' }] });
    const { res: cHB } = await previewAndCommit(dHB.jobId);
    expect((dbm.db.prepare('SELECT COUNT(*) c FROM question_score WHERE batch_id=?').get(cHB.batchId) as { c: number }).c).toBe(0);
    expect((dbm.db.prepare('SELECT COUNT(*) c FROM question_score').get() as { c: number }).c).toBe(864);

    // Duplicate name in list also blocked before skip.
    const badListC = buildRawLists(undefined, `，${names36[0]}(1)`);
    const fHC = registerFile('history-analysis-dup.xlsx', 'SYNTHETIC duplicate student in list', {
      adapterId: 'exam.history-analysis.v1', result: makeHistPr(badListC.rawLists, badListC.sourceRefs, 'hc')
    });
    const dHC = await discoverImports(ctx, { sourcePaths: [fHC.sourcePath], targetExamId: examId, kindHint: 'EXAM' });
    expect(dHC.state.phase).toBe('NEEDS_RESOLUTION');
    const codesC = getImportPage(ctx, { jobId: dHC.jobId, kind: 'issues', pageSize: 1000 }).items.filter((i) => i.severity === 'BLOCKER').map((i) => i.code);
    expect(codesC.includes('LIST_DUPLICATE_STUDENT') || codesC.includes('LIST_PARSE_INCOMPLETE')).toBe(true);
  });
});

