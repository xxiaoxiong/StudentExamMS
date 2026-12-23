import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { DatabaseManager } from '@service/database/connection';
import { RevisionQueryCache } from '@service/database/revision';
import type { ParserClient, ServiceContext } from '@service/application/context';
import {
  cancelImportJob,
  commitImport,
  commitImportUndo,
  discoverImports,
  getImportBatch,
  getImportIssuesForExport,
  getImportJobState,
  getImportPage,
  listImportBatches,
  previewImport,
  previewImportUndo,
  recoverInterruptedImports,
  resolveImportCandidates,
  setImportTestHooks
} from '@service/application/imports';
import { discoverSupportedFiles } from '@service/files/discovery';
import { cleanupUnreferencedObjects, objectAbsolutePath } from '@service/files/object-store';
import { AppError, newId, nowIso, toPointsU } from '@shared/contracts/common';
import type { ParseResult, RosterCandidate, ScoreCandidate, SourceLocator } from '@shared/contracts/import';

// All fixtures in this file are SYNTHETIC, injected via ctx.parser only (never import parser-worker api/adapters).

interface MockSpec {
  adapterId: string;
  confidence?: number;
  result?: ParseResult;
  corrupt?: boolean;
}

class MockParser implements ParserClient {
  specs = new Map<string, MockSpec>();
  async call<T = unknown>(op: string, payload: Record<string, unknown>, options?: { signal?: AbortSignal }): Promise<T> {
    if (options?.signal?.aborted) throw new AppError('CANCELLED', '已取消');
    const spec = this.specs.get(String(payload.fileSha256 || ''));
    if (!spec) throw new AppError('CORRUPT_FILE', 'SYNTHETIC 未注册文件');
    if (op === 'inspectWorkbook') {
      if (spec.corrupt) throw new AppError('CORRUPT_FILE', 'SYNTHETIC 文件损坏');
      return { adapterId: spec.adapterId, confidence: spec.confidence ?? 0.98, regions: spec.result?.regions || [], summary: { sheets: [{ name: 'S' }] } } as T;
    }
    if (op === 'parseWorkbook') {
      if (spec.corrupt) throw new AppError('CORRUPT_FILE', 'SYNTHETIC 文件损坏解析');
      if (!spec.result) throw new AppError('NEEDS_MAPPING', '需映射');
      return structuredClone(spec.result) as T;
    }
    throw new AppError('INVALID_ARGUMENT', 'unexpected op');
  }
}

let tmp = '';
let dbm: DatabaseManager;
let ctx: ServiceContext;
let parser: MockParser;
let events: Array<Record<string, unknown>>;
let opened: DatabaseManager[] = [];

function setupFresh() {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'study-import-sec-'));
  fs.mkdirSync(path.join(tmp, 'objects/sha256'), { recursive: true });
  fs.mkdirSync(path.join(tmp, 'staging'), { recursive: true });
  fs.mkdirSync(path.join(tmp, 'source-files'), { recursive: true });
  dbm = new DatabaseManager(path.join(tmp, 'academic.sqlite'), 'ws-import');
  opened.push(dbm);
  parser = new MockParser();
  events = [];
  ctx = { dbm, workspaceDir: tmp, cache: new RevisionQueryCache(), parser, emitProgress: (e) => { events.push(e as Record<string, unknown>); } };
}

afterEach(() => {
  for (const d of opened.splice(0)) {
    try { d.close(); } catch { /* ignore */ }
  }
  if (tmp) fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

function loc(id: string, sheet: string, row: number, col: number): SourceLocator {
  return { id, sheetName: sheet, cellRange: `B${row}`, rowNumber: row, columnLabel: 'B', sourceKind: 'DIRECT_CELL', locator: { row, col }, description: 'SYNTHETIC来源' };
}

function emptyParse(adapterId: string): ParseResult {
  return {
    adapterId, regions: [{ sheetName: 'S', range: 'A1:C50', headerRows: [1], bodyStart: 2, bodyEnd: 50, purpose: 'SCORES' }],
    roster: [], participants: [], scores: [], ranks: [], questions: [], questionScores: [], groupStats: [], issues: [], sourceRefs: []
  };
}

function registerFile(name: string, content: string | Buffer, spec: MockSpec): string {
  const buf = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8');
  const sha = crypto.createHash('sha256').update(buf).digest('hex');
  const p = path.join(tmp, 'source-files', name);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, buf);
  parser.specs.set(sha, spec);
  return p;
}

function seedExam(name: string, date: string, subjects: string[] = ['math', 'history']): string {
  const id = newId();
  const ts = nowIso();
  const names: Record<string, string> = { math: '数学', history: '历史' };
  dbm.transact(null, 'MANUAL', 'seed exam', (tx) => {
    for (const code of subjects) {
      if (!tx.db.prepare('SELECT 1 FROM subject WHERE code=?').get(code)) {
        tx.insertRow('subject', { id: `sub_${code}_${newId().slice(0, 5)}`, code, display_name: names[code] || code, group_name: '合成', is_active: 1, created_at: ts, updated_at: ts, revision: tx.nextRevision });
      }
    }
    tx.insertRow('exam', { id, name, exam_date: date, exam_type: 'EXAM', status: 'ACTIVE', created_at: ts, updated_at: ts, revision: tx.nextRevision });
    for (const code of subjects) {
      tx.insertRow('exam_subject', {
        id: newId(), exam_id: id, subject_code: code, max_raw_u: code === 'math' ? toPointsU('150') : toPointsU('100'),
        status: 'ACTIVE', created_at: ts, updated_at: ts, revision: tx.nextRevision
      });
    }
  }, { alwaysBump: true });
  return id;
}

function seedStudent(name: string): string {
  const id = newId();
  const ts = nowIso();
  dbm.transact(null, 'MANUAL', 'seed student', (tx) => {
    tx.insertRow('student', { id, display_name: name, status: 'ACTIVE', created_at: ts, updated_at: ts, revision: tx.nextRevision });
  }, { alwaysBump: true });
  return id;
}

function makeOneScoreParse(tag: string, studentName: string, metricCode: string, subjectCode: string, points: number, valueStatus: ScoreCandidate['valueStatus'] = 'VALID'): ParseResult {
  const pr = emptyParse('exam.summary.v1');
  pr.participants = [{
    candidateId: `${tag}_p`, sourceLocator: loc(`${tag}_pl`, 'S', 2, 0), rawText: studentName, confidence: 0.99,
    name: studentName, participantState: valueStatus === 'ABSENT' ? 'ABSENT' : 'PARTICIPATING', identifiersUnverified: true
  }];
  pr.scores = [{
    candidateId: `${tag}_s`, sourceLocator: loc(`${tag}_sl`, 'S', 2, 3), rawText: points === null ? '' : String(points / 10000),
    confidence: 0.99, participantCandidateId: `${tag}_p`, studentName, metricCode, metricLabel: subjectCode,
    kind: 'SUBJECT', subjectCode, scoreBasis: 'RAW', maxU: subjectCode === 'math' ? toPointsU('150') : toPointsU('100'),
    pointsU: valueStatus === 'VALID' ? points : null, valueStatus
  }];
  return pr;
}

async function importSingleScore(examId: string, tag: string, studentName: string, studentId: string, scorePoints: number, opts?: { metricCode?: string; subjectCode?: string; conflict?: 'useNew' | 'useExisting' | 'skip' }) {
  const mc = opts?.metricCode || 'subject:math:raw';
  const sc = opts?.subjectCode || 'math';
  const p = registerFile(`${tag}.xlsx`, `SYNTHETIC ${tag} bytes ${scorePoints} ${mc} ${Date.now()}`, {
    adapterId: 'exam.summary.v1', result: makeOneScoreParse(tag, studentName, mc, sc, scorePoints)
  });
  const d = await discoverImports(ctx, { sourcePaths: [p], targetExamId: examId, kindHint: 'EXAM' });
  const jobId = d.jobId;
  // Explicitly link identity to studentId.
  resolveImportCandidates(ctx, { jobId, resolutions: [{ candidateId: `${tag}_p`, action: 'link', studentId }] });
  const items = getImportPage(ctx, { jobId, kind: 'issues', pageSize: 1000 }).items;
  for (const it of items) {
    if (it.severity !== 'BLOCKER') continue;
    if (it.code === 'SCORE_CONFLICT') {
      resolveImportCandidates(ctx, { jobId, resolutions: [{ candidateId: String(it.candidateId), action: opts?.conflict || 'useNew' }] });
    }
  }
  const st = getImportJobState(ctx, { jobId });
  if (st.phase !== 'READY') throw new Error(`importSingleScore not READY: ${st.phase} ${JSON.stringify(getImportPage(ctx, { jobId, kind: 'issues' }).items.filter((i) => i.severity === 'BLOCKER'))}`);
  const pv = previewImport(ctx, { jobId });
  const res = commitImport(ctx, { jobId, previewToken: pv.previewToken, expectedRevision: pv.baseRevision, confirmation: true });
  return res.batchId;
}

function getStudentScoreInExam(examId: string, studentId: string, metricCode = 'subject:math:raw'): { points_u: number | null; value_status: string; active: number } | undefined {
  return dbm.db.prepare(`
    SELECT sf.points_u, sf.value_status, sf.active FROM score_fact sf
    JOIN score_metric sm ON sm.id=sf.metric_id JOIN participant p ON p.id=sf.participant_id
    WHERE p.exam_id=? AND p.student_id=? AND sm.metric_code=?
  `).get(examId, studentId, metricCode) as { points_u: number | null; value_status: string; active: number } | undefined;
}

async function resolveJobIdentitiesAndCommit(jobId: string) {
  resolveImportCandidates(ctx, {
    jobId,
    resolutions: [{ group: 'ALL_NEW_PEOPLE', action: 'create' }, { group: 'ALL_SINGLE_CANDIDATE_NAMES', action: 'link' }]
  });
  const st = getImportJobState(ctx, { jobId });
  if (st.phase !== 'READY') throw new Error('expected READY got ' + st.phase + ' ' + st.message);
  const pv = previewImport(ctx, { jobId });
  return commitImport(ctx, { jobId, previewToken: pv.previewToken, expectedRevision: pv.baseRevision, confirmation: true });
}

// ---------------------------------------------------------------------------
// Discovery security & limits
// ---------------------------------------------------------------------------
describe('导入安全：文件发现/损坏容错/对象存储/中断恢复（SYNTHETIC）', () => {
  it('符号链接/junction不跟随、隐藏与~$临时文件跳过、仅xlsx/xls/csv、稳定排序、收紧上限抛LIMIT_EXCEEDED', async () => {
    setupFresh();
    const root = path.join(tmp, 'scan');
    const realSub = path.join(tmp, 'real-sub-outside');
    fs.mkdirSync(root, { recursive: true });
    fs.mkdirSync(realSub, { recursive: true });

    fs.writeFileSync(path.join(root, 'b.xlsx'), 'SYNTHETIC b');
    fs.writeFileSync(path.join(root, 'a.csv'), 'SYNTHETIC a');
    fs.writeFileSync(path.join(root, '.hidden.xlsx'), 'SYNTHETIC hidden');
    fs.writeFileSync(path.join(root, '~$lock.xlsx'), 'SYNTHETIC temp');
    fs.writeFileSync(path.join(root, 'notes.txt'), 'SYNTHETIC txt');
    fs.writeFileSync(path.join(realSub, 'inside.xlsx'), 'SYNTHETIC inside symlink dir');

    let junctionMade = false;
    try {
      fs.symlinkSync(realSub, path.join(root, 'link-junction'), 'junction');
      junctionMade = true;
    } catch { /* some filesystems disallow */ }

    const r = discoverSupportedFiles([root]);
    const names = r.files.map((f) => path.basename(f.sourcePath));
    expect(names).toEqual(['a.csv', 'b.xlsx']); // stable sort, only supported, no hidden/temp/junction children
    expect(r.skipped.some((s) => s.reason === 'HIDDEN')).toBe(true);
    expect(r.skipped.some((s) => s.reason === 'TEMP_FILE')).toBe(true);
    if (junctionMade) expect(r.skipped.some((s) => s.reason === 'SYMLINK')).toBe(true);

    expect(() => discoverSupportedFiles([root], { maxFiles: 1 })).toThrowError(expect.objectContaining({ code: 'LIMIT_EXCEEDED' }) as Error);
    expect(() => discoverSupportedFiles([root], { maxTotalBytes: 5 })).toThrowError(expect.objectContaining({ code: 'LIMIT_EXCEEDED' }) as Error);
    expect(() => discoverSupportedFiles([root], { maxFileBytes: 4 })).toThrowError(expect.objectContaining({ code: 'LIMIT_EXCEEDED' }) as Error);
    expect(() => discoverSupportedFiles([path.join(tmp, 'does-not-exist-dir')])).toThrowError(expect.objectContaining({ code: 'NOT_FOUND' }) as Error);
  });

  it('损坏文件标FAILED并给带安全文件名WARNING不影响好文件；单独坏文件phase=FAILED；取消作业保护', async () => {
    setupFresh();
    const examId = seedExam('损坏测试考试', '2025-05-05', ['math']);
    const pr = makeOneScoreParse('okp', '好文件生', 'subject:math:raw', 'math', toPointsU('88'));
    const goodPath = registerFile('good-ok.xlsx', 'SYNTHETIC good bytes', { adapterId: 'exam.summary.v1', result: pr });
    const badPath = registerFile('bad-corrupt.xlsx', 'SYNTHETIC corrupt bytes', { adapterId: 'exam.summary.v1', corrupt: true });

    const d = await discoverImports(ctx, { sourcePaths: [goodPath, badPath], targetExamId: examId, kindHint: 'EXAM' });
    expect(d.state.phase).not.toBe('FAILED');
    expect(d.state.files.find((f) => f.displayName === 'bad-corrupt.xlsx')?.state).toBe('FAILED');
    const warn = getImportPage(ctx, { jobId: d.jobId, kind: 'issues' }).items.find((i) => i.code === 'FILE_PARSE_FAILED' && i.severity === 'WARNING');
    expect(warn).toBeTruthy();
    expect(String(warn!.message)).toContain('bad-corrupt.xlsx');

    const cGood = await resolveJobIdentitiesAndCommit(d.jobId);
    expect(cGood.batchId).toBeTruthy();
    expect((dbm.db.prepare('SELECT COUNT(*) c FROM score_fact').get() as { c: number }).c).toBe(1);
    expect((dbm.db.prepare('SELECT COUNT(*) c FROM import_file').get() as { c: number }).c).toBe(1); // failed file not referenced
    // Issues export & batch history endpoints.
    const exp = getImportIssuesForExport(ctx, { batchId: cGood.batchId });
    expect(exp.length).toBeGreaterThan(0);
    for (const k of ['文件', '位置', '级别', '代码', '问题说明', '处理结果']) expect(Object.prototype.hasOwnProperty.call(exp[0], k)).toBe(true);
    const batches = listImportBatches(ctx, { filter: { examId, state: 'COMMITTED' } });
    expect(batches.total).toBe(1);
    expect(getImportBatch(ctx, { batchId: cGood.batchId }).state).toBe('COMMITTED');
    expect(() => getImportBatch(ctx, { batchId: 'missing-batch' })).toThrowError(expect.objectContaining({ code: 'NOT_FOUND' }) as Error);

    // Cancel a non-committed job -> old previewToken unusable; committed job cancel returns cancelled:false.
    const cAfter = cancelImportJob(ctx, { jobId: getImportJobState(ctx, { jobId: d.jobId }).jobId });
    expect(cAfter.cancelled).toBe(false); // already COMMITTED

    const d2 = await discoverImports(ctx, { sourcePaths: [goodPath], targetExamId: examId, kindHint: 'EXAM' });
    const cancelRes = cancelImportJob(ctx, { jobId: d2.jobId });
    expect(cancelRes).toMatchObject({ cancelled: true, state: 'CANCELLED' });
    expect(cancelRes.state).toBe('CANCELLED');
    expect(getImportJobState(ctx, { jobId: d2.jobId }).cancelRequested).toBe(true);

    const badOnly = registerFile('only-bad.xlsx', 'SYNTHETIC only bad bytes unique', { adapterId: 'exam.summary.v1', corrupt: true });
    const dBad = await discoverImports(ctx, { sourcePaths: [badOnly], targetExamId: examId, kindHint: 'EXAM' });
    expect(dBad.state.phase).toBe('FAILED');
    expect(dBad.state.terminal).toBe(true);
    expect(events.some((e) => e.state === 'FAILED' && e.terminal === true)).toBe(true);
  });

  it('相同字节不同名文件对象库仅1份哈希原件，cleanupUnreferencedObjects绝不删被import_file引用对象', async () => {
    setupFresh();
    const examId = seedExam('去重考试', '2025-05-06', ['math']);
    const sameBytes = Buffer.from('SYNTHETIC identical binary payload for dedup', 'utf8');
    const pr = makeOneScoreParse('dedup', '去重生', 'subject:math:raw', 'math', toPointsU('60'));

    const fA = registerFile('same-a.xlsx', sameBytes, { adapterId: 'exam.summary.v1', result: pr });
    const fB = registerFile('same-b.xlsx', sameBytes, { adapterId: 'exam.summary.v1', result: pr });
    const sha = crypto.createHash('sha256').update(sameBytes).digest('hex');

    const dA = await discoverImports(ctx, { sourcePaths: [fA], targetExamId: examId });
    await resolveJobIdentitiesAndCommit(dA.jobId);
    const dB = await discoverImports(ctx, { sourcePaths: [fB], targetExamId: examId });
    await resolveJobIdentitiesAndCommit(dB.jobId);

    expect((dbm.db.prepare('SELECT COUNT(*) c FROM import_file WHERE sha256=?').get(sha) as { c: number }).c).toBe(2);
    expect((dbm.db.prepare('SELECT COUNT(*) c FROM score_fact').get() as { c: number }).c).toBe(1); // fact not duplicated

    // Count physical object files on disk -> exactly 1.
    const objectRoot = path.join(tmp, 'objects');
    const allObjectFiles: string[] = [];
    const walk = (dir: string) => {
      for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, ent.name);
        if (ent.isDirectory()) walk(full);
        else allObjectFiles.push(full);
      }
    };
    walk(objectRoot);
    expect(allObjectFiles.length).toBe(1);

    // Put an unreferenced orphan object in store.
    const orphanHash = 'f'.repeat(64);
    const orphanDir = path.join(tmp, 'objects', 'sha256', 'ff');
    fs.mkdirSync(orphanDir, { recursive: true });
    const orphanPath = path.join(orphanDir, orphanHash);
    fs.writeFileSync(orphanPath, 'orphan-bytes');
    const past = new Date(Date.now() - 60 * 60 * 1000);
    fs.utimesSync(orphanPath, past, past);

    const cleaned = cleanupUnreferencedObjects(tmp, dbm.db, { olderThanMs: 1000 });
    expect(cleaned.removedFiles).toBe(1);
    expect(fs.existsSync(path.join(orphanDir, orphanHash))).toBe(false);
    expect(fs.existsSync(objectAbsolutePath(tmp, sha))).toBe(true); // referenced preserved
  });

  it('G-17 事务中途(after_scores)抛错整批回滚：score_fact/student/change_set/dataRevision完全不变、无COMMITTED批次，重启数据与来源仍在', async () => {
    setupFresh();
    const examId = seedExam('回滚考试', '2025-05-07', ['math']);
    const stuA = seedStudent('滚测甲');

    // Initial committed baseline B0.
    const b0 = await importSingleScore(examId, 'base70', '滚测甲', stuA, toPointsU('70'));
    expect(getStudentScoreInExam(examId, stuA)!.points_u).toBe(toPointsU('70'));

    // New job modifies existing score to 85 AND adds 3 new students/scores.
    const pr: ParseResult = makeOneScoreParse('g17main', '滚测甲', 'subject:math:raw', 'math', toPointsU('85'));
    for (let i = 1; i <= 3; i++) {
      const pid = `new_p${i}`;
      pr.participants.push({ candidateId: pid, sourceLocator: loc(`np_l${i}`, 'S', i + 2, 0), rawText: `滚新${i}`, confidence: 0.99, name: `滚新${i}`, candidateNo: `G17NEW${i}`, participantState: 'PARTICIPATING', identifiersUnverified: true });
      pr.scores.push({
        candidateId: `new_s${i}`, sourceLocator: loc(`ns_l${i}`, 'S', i + 2, 3), rawText: '80', confidence: 0.99,
        participantCandidateId: pid, studentName: `滚新${i}`, metricCode: 'subject:math:raw', metricLabel: '数学',
        kind: 'SUBJECT', subjectCode: 'math', scoreBasis: 'RAW', maxU: toPointsU('150'), pointsU: toPointsU('80'), valueStatus: 'VALID'
      });
    }
    const fPath = registerFile('g17-update.xlsx', 'SYNTHETIC g17 payload', { adapterId: 'exam.summary.v1', result: pr });
    const d = await discoverImports(ctx, { sourcePaths: [fPath], targetExamId: examId, kindHint: 'EXAM' });
    resolveImportCandidates(ctx, { jobId: d.jobId, resolutions: [{ candidateId: 'g17main_p', action: 'link', studentId: stuA }] });
    resolveImportCandidates(ctx, { jobId: d.jobId, resolutions: [{ group: 'ALL_NEW_PEOPLE', action: 'create' }] });
    resolveImportCandidates(ctx, { jobId: d.jobId, resolutions: [{ candidateId: 'g17main_s', action: 'useNew' }] });
    expect(getImportJobState(ctx, { jobId: d.jobId }).phase).toBe('READY');
    const pv = previewImport(ctx, { jobId: d.jobId });

    const snapshot = {
      students: (dbm.db.prepare('SELECT COUNT(*) c FROM student').get() as { c: number }).c,
      scoreFacts: (dbm.db.prepare('SELECT COUNT(*) c FROM score_fact').get() as { c: number }).c,
      sumPoints: (dbm.db.prepare('SELECT COALESCE(SUM(points_u),0) s FROM score_fact').get() as { s: number }).s,
      changeSets: (dbm.db.prepare('SELECT COUNT(*) c FROM change_set').get() as { c: number }).c,
      changeItems: (dbm.db.prepare('SELECT COUNT(*) c FROM change_item').get() as { c: number }).c,
      batches: (dbm.db.prepare('SELECT COUNT(*) c FROM import_batch').get() as { c: number }).c,
      committedBatches: (dbm.db.prepare(`SELECT COUNT(*) c FROM import_batch WHERE state='COMMITTED'`).get() as { c: number }).c,
      sourceRefs: (dbm.db.prepare('SELECT COUNT(*) c FROM source_ref').get() as { c: number }).c,
      dataRevision: dbm.getDataRevision()
    };

    setImportTestHooks(ctx, {
      beforeCommit(stage) {
        if (stage === 'after_scores') throw new AppError('IO_ERROR', 'SYNTHETIC 模拟提交中断');
      }
    });
    try {
      expect(() => commitImport(ctx, { jobId: d.jobId, previewToken: pv.previewToken, expectedRevision: pv.baseRevision, confirmation: true })).toThrowError(expect.objectContaining({ code: 'IO_ERROR' }) as Error);
    } finally {
      setImportTestHooks(ctx, null);
    }

    const after = {
      students: (dbm.db.prepare('SELECT COUNT(*) c FROM student').get() as { c: number }).c,
      scoreFacts: (dbm.db.prepare('SELECT COUNT(*) c FROM score_fact').get() as { c: number }).c,
      sumPoints: (dbm.db.prepare('SELECT COALESCE(SUM(points_u),0) s FROM score_fact').get() as { s: number }).s,
      changeSets: (dbm.db.prepare('SELECT COUNT(*) c FROM change_set').get() as { c: number }).c,
      changeItems: (dbm.db.prepare('SELECT COUNT(*) c FROM change_item').get() as { c: number }).c,
      batches: (dbm.db.prepare('SELECT COUNT(*) c FROM import_batch').get() as { c: number }).c,
      committedBatches: (dbm.db.prepare(`SELECT COUNT(*) c FROM import_batch WHERE state='COMMITTED'`).get() as { c: number }).c,
      sourceRefs: (dbm.db.prepare('SELECT COUNT(*) c FROM source_ref').get() as { c: number }).c,
      dataRevision: dbm.getDataRevision()
    };
    expect(after).toEqual(snapshot); // G-17 exact equality across all dimensions!
    expect(getStudentScoreInExam(examId, stuA)!.points_u).toBe(toPointsU('70'));
    expect(dbm.db.pragma('foreign_key_check')).toEqual([]);
    const stFailed = getImportJobState(ctx, { jobId: d.jobId });
    expect(stFailed.phase).toBe('FAILED');
    expect(stFailed.terminal).toBe(true);
    expect(events.some((e) => e.jobId === d.jobId && e.state === 'FAILED' && e.terminal === true)).toBe(true);

    // Clean retry (no hook) -> commit succeeds; close & reopen DatabaseManager -> facts & sources still there.
    const bClean = await importSingleScore(examId, 'clean90', '滚测甲', stuA, toPointsU('90'));
    expect(getStudentScoreInExam(examId, stuA)!.points_u).toBe(toPointsU('90'));
    void b0;

    dbm.close();
    opened = opened.filter((d0) => d0 !== dbm);
    const reopened = new DatabaseManager(path.join(tmp, 'academic.sqlite'), 'ws-import');
    opened.push(reopened);
    dbm = reopened;
    ctx = { ...ctx, dbm: reopened };
    expect(getStudentScoreInExam(examId, stuA)!.points_u).toBe(toPointsU('90'));
    expect((reopened.db.prepare('SELECT COUNT(*) c FROM import_file').get() as { c: number }).c).toBeGreaterThanOrEqual(2);
    expect((reopened.db.prepare('SELECT COUNT(*) c FROM source_ref').get() as { c: number }).c).toBeGreaterThan(0);
    expect(reopened.db.pragma('foreign_key_check')).toEqual([]);
    expect(typeof bClean).toBe('string');
  });

  it('recoverInterruptedImports标记中断COMMITTING/READY为FAILED并清理tmp，getImportJobState只读恢复', async () => {
    setupFresh();
    const dir1 = path.join(tmp, 'staging', 'imports', 'interrupted_job_1');
    const dir2 = path.join(tmp, 'staging', 'imports', 'committed_job_2');
    fs.mkdirSync(dir1, { recursive: true });
    fs.mkdirSync(dir2, { recursive: true });
    fs.writeFileSync(path.join(dir1, 'job.json'), JSON.stringify({
      jobId: 'interrupted_job_1', phase: 'COMMITTING', seq: 3, baseRevision: 1, message: '提交中崩溃',
      files: [], candidateCounts: {}, updatedAt: nowIso()
    }));
    fs.writeFileSync(path.join(dir1, 'job.json.tmp-leftover'), '{}');
    fs.writeFileSync(path.join(dir2, 'job.json'), JSON.stringify({
      jobId: 'committed_job_2', phase: 'COMMITTED', seq: 9, baseRevision: 2, message: '已完成',
      files: [], candidateCounts: {}, updatedAt: nowIso()
    }));

    const res = await recoverInterruptedImports(tmp);
    expect(res.markedFailed).toContain('interrupted_job_1');
    expect(res.markedFailed).not.toContain('committed_job_2');
    expect(res.cleanedTempFiles).toBeGreaterThanOrEqual(1);

    const recoveredState = getImportJobState(ctx, { jobId: 'interrupted_job_1' });
    expect(recoveredState.phase).toBe('FAILED');
    expect(recoveredState.terminal).toBe(true);
    const doneState = getImportJobState(ctx, { jobId: 'committed_job_2' });
    expect(doneState.phase).toBe('COMMITTED');
    expect(() => getImportJobState(ctx, { jobId: 'no_such_job_99' })).toThrowError(expect.objectContaining({ code: 'NOT_FOUND' }) as Error);
  });
});

// ---------------------------------------------------------------------------
// 7. 撤回与后续依赖（G-18/AT-22）
// ---------------------------------------------------------------------------
describe('T03-10 导入撤回、后续依赖拒绝盲撤与跨考试隔离（SYNTHETIC G-18/AT-22）', () => {
  it('B1=80->B2=90->撤B2恢复80且审计/source_ref保留、重开库仍80、重复undoToken拒绝、B1被B3改95拒绝盲撤', async () => {
    setupFresh();
    const examId = seedExam('撤回考试E1', '2025-09-01', ['math']);
    const stuA = seedStudent('撤甲');

    const b1 = await importSingleScore(examId, 'b1_80', '撤甲', stuA, toPointsU('80'));
    const b2 = await importSingleScore(examId, 'b2_90', '撤甲', stuA, toPointsU('90'));
    expect(getStudentScoreInExam(examId, stuA)!.points_u).toBe(toPointsU('90'));

    const prevU = previewImportUndo(ctx, { batchId: b2 });
    expect(prevU.canUndo).toBe(true);
    expect(prevU.dependencies).toEqual([]);
    expect(prevU.undoToken).toBeTruthy();
    expect(prevU.expiresAt).toBeTruthy();

    const origCsCount = (dbm.db.prepare('SELECT COUNT(*) c FROM change_set WHERE batch_id=?').get(b2) as { c: number }).c;
    const origCiCount = (dbm.db.prepare('SELECT COUNT(*) c FROM change_item ci JOIN change_set cs ON cs.id=ci.change_set_id WHERE cs.batch_id=?').get(b2) as { c: number }).c;
    const srcBefore = (dbm.db.prepare('SELECT COUNT(*) c FROM source_ref').get() as { c: number }).c;
    const revBefore = dbm.getDataRevision();

    const undone = commitImportUndo(ctx, {
      undoToken: prevU.undoToken!,
      guard: { expectedRevision: dbm.getDataRevision(), reason: '撤回错误修订B2' }
    });
    expect(undone.batchId).toBe(b2);
    expect(undone.dataRevision).toBeGreaterThan(revBefore);
    expect(undone.undoChangeSetId).toBeTruthy();
    expect(undone.restoredCount + undone.archivedCount).toBeGreaterThan(0);

    expect(getStudentScoreInExam(examId, stuA)!.points_u).toBe(toPointsU('80'));
    // Original audit & source_ref untouched.
    expect((dbm.db.prepare('SELECT COUNT(*) c FROM change_set WHERE batch_id=?').get(b2) as { c: number }).c).toBe(origCsCount);
    expect((dbm.db.prepare('SELECT COUNT(*) c FROM change_item ci JOIN change_set cs ON cs.id=ci.change_set_id WHERE cs.batch_id=?').get(b2) as { c: number }).c).toBe(origCiCount);
    expect((dbm.db.prepare('SELECT COUNT(*) c FROM source_ref').get() as { c: number }).c).toBe(srcBefore);
    // New UNDO change_set exists and original batch marked REVERTED.
    const undoCs = dbm.db.prepare('SELECT kind FROM change_set WHERE id=?').get(undone.undoChangeSetId) as { kind: string };
    expect(undoCs.kind).toBe('UNDO');
    expect((dbm.db.prepare('SELECT state FROM import_batch WHERE id=?').get(b2) as { state: string }).state).toBe('REVERTED');
    expect(dbm.db.pragma('foreign_key_check')).toEqual([]);

    // Duplicate undoToken rejected.
    expect(() => commitImportUndo(ctx, { undoToken: prevU.undoToken!, guard: { expectedRevision: dbm.getDataRevision(), reason: '重复撤回' } }))
      .toThrowError(expect.objectContaining({ code: 'CONFLICT' }) as Error);

    // Close & reopen DB -> A is still 80.
    const oldDbm = dbm;
    dbm.close();
    opened = opened.filter((x) => x !== oldDbm);
    const reopened = new DatabaseManager(path.join(tmp, 'academic.sqlite'), 'ws-import');
    opened.push(reopened);
    dbm = reopened;
    ctx = { ...ctx, dbm: reopened, cache: new RevisionQueryCache() };
    expect(getStudentScoreInExam(examId, stuA)!.points_u).toBe(toPointsU('80'));

    // B3 modifies A to 95 -> previewUndo(B1) canUndo:false with dependencies.
    const b3 = await importSingleScore(examId, 'b3_95', '撤甲', stuA, toPointsU('95'));
    expect(b3).toBeTruthy();
    expect(getStudentScoreInExam(examId, stuA)!.points_u).toBe(toPointsU('95'));
    const prevB1 = previewImportUndo(ctx, { batchId: b1 });
    expect(prevB1.canUndo).toBe(false);
    expect(prevB1.undoToken).toBeNull();
    expect(prevB1.dependencies.length).toBeGreaterThan(0);
    expect(prevB1.warnings.length).toBeGreaterThan(0);
    expect(getStudentScoreInExam(examId, stuA)!.points_u).toBe(toPointsU('95'));
    expect((dbm.db.prepare('SELECT state FROM import_batch WHERE id=?').get(b1) as { state: string }).state).toBe('COMMITTED');
  });

  it('先拿合法undoToken再把A改96后commitUndo因事务内重检抛CONFLICT且A仍96、批次未REVERTED；撤E1不影响E2成绩', async () => {
    setupFresh();
    const exam1 = seedExam('考试E1', '2025-09-10', ['math', 'history']);
    const exam2 = seedExam('考试E2', '2025-09-20', ['math', 'history']);
    const stuA = seedStudent('跨考甲');

    await importSingleScore(exam1, 'init_e1', '跨考甲', stuA, toPointsU('80'));
    const b4 = await importSingleScore(exam1, 'b4_88', '跨考甲', stuA, toPointsU('88'));
    const uPrev = previewImportUndo(ctx, { batchId: b4 });
    expect(uPrev.canUndo).toBe(true);
    expect(uPrev.undoToken).toBeTruthy();

    // Change A to 96 AFTER obtaining token (via real new import batch b5).
    await importSingleScore(exam1, 'b5_96', '跨考甲', stuA, toPointsU('96'));
    const revBeforeUndoTry = dbm.getDataRevision();

    expect(() => commitImportUndo(ctx, {
      undoToken: uPrev.undoToken!,
      guard: { expectedRevision: dbm.getDataRevision(), reason: '预览后数据已变应拒绝盲撤' }
    })).toThrowError(expect.objectContaining({ code: 'CONFLICT' }) as Error);

    expect(getStudentScoreInExam(exam1, stuA)!.points_u).toBe(toPointsU('96'));
    expect((dbm.db.prepare('SELECT state FROM import_batch WHERE id=?').get(b4) as { state: string }).state).toBe('COMMITTED');
    expect(dbm.getDataRevision()).toBe(revBeforeUndoTry); // failed undo rolled back completely, revision not bumped

    // Cross-exam isolation: history on E1=55, history on E2=77; undo E1 history insert only affects E1.
    const bE1Hist = await importSingleScore(exam1, 'e1_hist55', '跨考甲', stuA, toPointsU('55'), { metricCode: 'subject:history:raw', subjectCode: 'history' });
    await importSingleScore(exam2, 'e2_hist77', '跨考甲', stuA, toPointsU('77'), { metricCode: 'subject:history:raw', subjectCode: 'history' });
    const prevE1 = previewImportUndo(ctx, { batchId: bE1Hist });
    expect(prevE1.canUndo).toBe(true);
    commitImportUndo(ctx, { undoToken: prevE1.undoToken!, guard: { expectedRevision: dbm.getDataRevision(), reason: '撤回E1历史批次' } });

    const e1HistAfter = getStudentScoreInExam(exam1, stuA, 'subject:history:raw');
    expect(!e1HistAfter || e1HistAfter.active === 0).toBe(true);
    const e2HistAfter = getStudentScoreInExam(exam2, stuA, 'subject:history:raw');
    expect(e2HistAfter).toMatchObject({ active: 1, points_u: toPointsU('77') });
    expect(dbm.db.pragma('foreign_key_check')).toEqual([]);
  });

  it('撤回花名册新建学生批次：student归档不物理删、membership置ENDED、新建identifier清除；撤回失效token与不存在批次报错', async () => {
    setupFresh();
    const classId = newId();
    const ts = nowIso();
    dbm.transact(null, 'MANUAL', 'seed class for roster undo', (tx) => {
      tx.insertRow('class', { id: classId, school_name: '合成', academic_year: '2025', grade: '高一', class_code: 'U1', name: '撤名册班', status: 'ACTIVE', created_at: ts, updated_at: ts, revision: tx.nextRevision });
    }, { alwaysBump: true });

    const roster: RosterCandidate[] = [1, 2].map((i) => ({
      candidateId: `ur_${i}`, sourceLocator: loc(`url_${i}`, '名册', i + 1, 0), rawText: `新册${i}`, confidence: 0.99,
      name: `新册${i}`, classLabel: '撤名册班',
      identifiers: [{ kind: 'STUDENT_NO', value: `URS00${i}` }], sourceKind: 'DIRECT_CELL'
    }));
    const f = registerFile('undo-roster.xlsx', 'SYNTHETIC undo roster bytes', {
      adapterId: 'roster.v1', result: { ...emptyParse('roster.v1'), roster }
    });
    const d = await discoverImports(ctx, { sourcePaths: [f], rosterClassId: classId, kindHint: 'ROSTER' });
    const committed = await resolveJobIdentitiesAndCommit(d.jobId);
    expect((dbm.db.prepare(`SELECT COUNT(*) c FROM student WHERE display_name LIKE '新册%' AND status='ACTIVE'`).get() as { c: number }).c).toBe(2);

    const pv = previewImportUndo(ctx, { batchId: committed.batchId });
    expect(pv.canUndo).toBe(true);
    const u = commitImportUndo(ctx, { undoToken: pv.undoToken!, guard: { expectedRevision: dbm.getDataRevision(), reason: '撤回花名册新建批次' } });
    expect(u.dataRevision).toBeGreaterThan(pv.baseRevision);

    const stuRows = dbm.db.prepare(`SELECT id, status FROM student WHERE display_name LIKE '新册%'`).all() as Array<{ id: string; status: string }>;
    expect(stuRows.length).toBe(2); // preserved audit rows, archived not deleted
    expect(stuRows.every((r) => r.status === 'ARCHIVED')).toBe(true);
    const ids = stuRows.map((r) => r.id);
    const ph = ids.map(() => '?').join(',');
    expect((dbm.db.prepare(`SELECT COUNT(*) c FROM class_membership WHERE student_id IN (${ph}) AND status='ENDED'`).get(...ids) as { c: number }).c).toBe(2);
    expect((dbm.db.prepare(`SELECT COUNT(*) c FROM student_identifier WHERE student_id IN (${ph})`).get(...ids) as { c: number }).c).toBe(0);

    expect(previewImportUndo(ctx, { batchId: committed.batchId }).canUndo).toBe(false); // already REVERTED
    expect(() => commitImportUndo(ctx, { undoToken: newId(), guard: { expectedRevision: dbm.getDataRevision(), reason: '无效token' } })).toThrow();
    expect(() => previewImportUndo(ctx, { batchId: 'not-found-batch' })).toThrowError(expect.objectContaining({ code: 'NOT_FOUND' }) as Error);
  });
});
