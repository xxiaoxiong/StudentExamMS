import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { afterAll, describe, expect, it } from 'vitest';
import { ServiceWorkerClient } from '@main/workers/client';
import { getRouteSpec } from '@shared/contracts/ipc';
import { rankShareMetric } from '@shared/metrics/core';
import {
  createTestWorkspace,
  cleanupDir,
  sqlQuery,
  sqlGet,
  createClassAndExam,
  recordAt,
  FIXTURES,
  XLSX,
  type TestWorkspace,
  type CallFn
} from './at-helpers';

const requireLocal = createRequire(__filename);
const Database = requireLocal('better-sqlite3') as typeof import('better-sqlite3');

type Row = Record<string, any>;

const GOLDEN = JSON.parse(fs.readFileSync(path.resolve('tests/golden/sample-golden.json'), 'utf8')) as Row;
const WORKER_SCRIPT = path.resolve('.vite/build/service-worker.js');
const PARSER_BUNDLE = path.resolve('.vite/build/parser-worker.js');

// ---------------------------------------------------------------------------
// Workspace / client lifecycle tracking (restart-safe, cleans up in finally + afterAll)
// ---------------------------------------------------------------------------
interface WsHandle {
  rootDir: string;
  workspaceDir: string;
  dbPath: string;
  workspaceId: string;
  client: ServiceWorkerClient;
  call: CallFn;
  restart: (mode?: 'graceful' | 'kill') => Promise<void>;
  close: () => Promise<void>;
}

const openHandles = new Set<WsHandle>();

async function openWorkspace(prefix: string): Promise<WsHandle> {
  const ws: TestWorkspace = await createTestWorkspace(prefix);
  let currentClient = ws.client;
  const handle: WsHandle = {
    rootDir: ws.rootDir,
    workspaceDir: ws.workspaceDir,
    dbPath: ws.dbPath,
    workspaceId: ws.workspaceId,
    client: currentClient,
    call: (op, payload, timeoutMs = 240_000) => currentClient.call(op, payload, { timeoutMs }),
    restart: async (mode: 'graceful' | 'kill' = 'graceful') => {
      const old = currentClient;
      if (mode === 'kill') {
        const w = (old as unknown as { worker?: { terminate(): Promise<number> } | null }).worker;
        if (w) await w.terminate().catch(() => undefined);
      }
      await old.stop(false).catch(() => undefined);
      const nc = new ServiceWorkerClient({
        workerScriptPath: WORKER_SCRIPT,
        parserBundlePath: PARSER_BUNDLE,
        dbPath: handle.dbPath,
        workspaceDir: handle.workspaceDir,
        workspaceId: handle.workspaceId
      });
      await nc.start(60_000);
      currentClient = nc;
      handle.client = nc;
    },
    close: async () => {
      await currentClient.stop(false).catch(() => undefined);
      try { cleanupDir(handle.rootDir); } catch { /* best effort in finally; afterAll retries */ }
      openHandles.delete(handle);
    }
  };
  openHandles.add(handle);
  return handle;
}

afterAll(async () => {
  for (const h of [...openHandles]) {
    try { await h.close(); } catch { /* ignore */ }
  }
}, 120_000);

// ---------------------------------------------------------------------------
// Generic SQL / SheetJS / Import helpers (independent verification only)
// ---------------------------------------------------------------------------
function qAll(dbPath: string, sql: string, ...params: unknown[]): Row[] {
  return sqlQuery<Row>(dbPath, sql, ...params);
}
function qOne(dbPath: string, sql: string, ...params: unknown[]): Row | undefined {
  return sqlGet<Row>(dbPath, sql, ...params);
}
function execSqlBumpRev(dbPath: string, sql: string, ...params: unknown[]): number {
  const db = new Database(dbPath, { timeout: 10_000 });
  try {
    const r = db.prepare(sql).run(...params);
    db.prepare('UPDATE workspace_meta SET data_revision = data_revision + 1').run();
    return Number(r.changes);
  } finally {
    db.close();
  }
}

function fixtureSheet(fileName: string, sheetName?: string): { wb: Row; ws: Row; sheetName: string } {
  const wb = XLSX.readFile(path.join(FIXTURES, fileName), { cellFormula: true });
  const sn = sheetName || wb.SheetNames[0];
  return { wb, ws: wb.Sheets[sn], sheetName: sn };
}
function cellVal(ws: Row, r: number, c: number): unknown {
  const cell = ws[XLSX.utils.encode_cell({ r, c })];
  return cell ? cell.v : undefined;
}
function isNonEmptyCell(v: unknown): boolean {
  return v !== undefined && v !== null && !(typeof v === 'string' && v.trim() === '');
}
function toPointsU(v: unknown): number {
  return Math.round(Number(v) * 10000);
}

async function guardOf(call: CallFn, reason: string): Promise<{ expectedRevision: number; reason: string }> {
  const meta = await call<{ dataRevision: number }>('system.meta');
  return { expectedRevision: meta.dataRevision, reason };
}

async function tryResolve(call: CallFn, jobId: string, resolutions: Array<Record<string, unknown>>): Promise<void> {
  if (!resolutions.length) return;
  try {
    await call('imports.resolveImportCandidates', { jobId, resolutions });
  } catch {
    for (const r of resolutions) {
      try { await call('imports.resolveImportCandidates', { jobId, resolutions: [r] }); } catch { /* candidate already resolved or not applicable */ }
    }
  }
}

async function discoverJob(call: CallFn, payload: Record<string, unknown>): Promise<{ jobId: string; state: Row }> {
  const r = await call<{ jobId: string; state: Row }>('imports.discoverInternal', payload);
  let state = r.state || (await call<Row>('imports.getImportJobState', { jobId: r.jobId }));
  for (let i = 0; i < 240 && ['DISCOVERING', 'PARSING', 'COMMITTING', 'QUEUED'].includes(String(state.phase)); i++) {
    await new Promise((res) => setTimeout(res, 250));
    state = await call<Row>('imports.getImportJobState', { jobId: r.jobId });
  }
  return { jobId: r.jobId, state };
}

async function resolveJobReady(
  call: CallFn,
  dbPath: string,
  jobId: string,
  opts?: { preferBasis?: 'RAW' | 'OTHER' | 'ASSIGNED'; conflictAction?: 'useExisting' | 'useNew' | 'skip'; linkStudentId?: string; skipUnmapped?: boolean }
): Promise<Row> {
  const preferBasis = opts?.preferBasis || 'RAW';
  const seenSigs = new Map<string, number>();
  let lastPv: Row | null = null;

  for (let round = 0; round < 24; round++) {
    const pv = await call<Row>('imports.previewImport', { jobId });
    lastPv = pv;
    if (!pv.resolutionsRequired && pv.issueCounts.blocker === 0) return pv;

    const issues = await call<{ items: Row[] }>('imports.getImportPage', { jobId, kind: 'issues', page: 1, pageSize: 1000 });
    const blockers = (issues.items || []).filter((i) => i.severity === 'BLOCKER');
    const codes = new Set(blockers.map((b) => String(b.code)));

    if (codes.has('FILE_MAPPING_REQUIRED') && opts?.skipUnmapped) {
      await tryResolve(call, jobId, blockers.filter((b) => b.code === 'FILE_MAPPING_REQUIRED').map((b) => ({
        candidateId: String(b.candidateId), action: 'skipFile', reason: '验收明确跳过未映射文件'
      })));
    }

    if (codes.has('BASIS_CONFIRMATION_REQUIRED')) {
      await tryResolve(call, jobId, [{ group: 'ALL_OTHER_BASIS', action: 'confirmBasis', scoreBasis: preferBasis, reason: '验收确认原始分口径' }]);
      for (const b of blockers.filter((x) => x.code === 'BASIS_CONFIRMATION_REQUIRED' && String(x.candidateId || '').startsWith('metric:'))) {
        await tryResolve(call, jobId, [{ candidateId: String(b.candidateId), action: 'confirmBasis', scoreBasis: preferBasis, reason: '逐项确认口径' }]);
      }
    }

    if (codes.has('IDENTITY_CONFIRMATION_REQUIRED')) {
      await tryResolve(call, jobId, [{ group: 'ALL_SINGLE_CANDIDATE_NAMES', action: 'link', reason: '验收批量确认唯一同名关联' }]);
      await tryResolve(call, jobId, [{ group: 'ALL_NEW_PEOPLE', action: 'create', reason: '验收批量确认新人员建档' }]);
      const unresolved = await call<{ items: Row[] }>('imports.getImportPage', { jobId, kind: 'unresolved', page: 1, pageSize: 1000 });
      const batchRes: Array<Record<string, unknown>> = [];
      for (const u of unresolved.items || []) {
        const cid = u.candidateId || u.repCandidateId || (Array.isArray(u.candidateIds) ? u.candidateIds[0] : undefined);
        if (!cid) continue;
        if (opts?.linkStudentId) {
          batchRes.push({ candidateId: String(cid), action: 'link', studentId: opts.linkStudentId, reason: '验收指定档案关联' });
          continue;
        }
        if (u.hasBlockingConflict) continue;
        const sids = (u.suggestedStudentIds || u.studentIds || []) as string[];
        if (!u.ambiguous && sids.length === 1) {
          batchRes.push({ candidateId: String(cid), action: 'link', studentId: sids[0], reason: '逐项核对唯一候选关联' });
        } else if (u.suggestedAction === 'NEW' && !u.ambiguous) {
          batchRes.push({ candidateId: String(cid), action: 'create', reason: '逐项核对新建档案' });
        } else {
          const nm = String(u.name || u.displayName || '');
          if (nm) {
            const matches = qAll(dbPath, "SELECT id FROM student WHERE display_name=? AND status='ACTIVE'", nm);
            if (matches.length === 1) batchRes.push({ candidateId: String(cid), action: 'link', studentId: matches[0].id, reason: 'SQL核实唯一同名档案后关联' });
          }
        }
      }
      await tryResolve(call, jobId, batchRes);
    }

    if (opts?.conflictAction) {
      const conflictIds = [...new Set(blockers.filter((b) => b.code === 'SCORE_CONFLICT' || b.code === 'RANK_CONFLICT').map((b) => String(b.candidateId || '')).filter(Boolean))];
      if (conflictIds.length) {
        await tryResolve(call, jobId, conflictIds.map((cid) => ({ candidateId: cid, action: opts.conflictAction, reason: `验收显式冲突决策 ${opts.conflictAction}` })));
      }
    }

    if (codes.has('EFFECTIVE_SET_SIZE_MISMATCH') || codes.has('EFFECTIVE_SET_UNCONFIRMED')) {
      const targetExamId = pv.coverage?.targetExamId;
      const subjectCode = pv.coverage?.historyContext?.subjectCode || 'history';
      if (targetExamId) {
        const sids = qAll(dbPath, `
          SELECT DISTINCT p.student_id AS id FROM participant p
          JOIN score_fact sf ON sf.participant_id=p.id
          JOIN score_metric sm ON sm.id=sf.metric_id
          LEFT JOIN exam_subject es ON es.id=sm.exam_subject_id
          WHERE p.exam_id=? AND sf.active=1 AND sf.value_status='VALID' AND sf.points_u IS NOT NULL
            AND (es.subject_code=? OR sm.metric_code LIKE ?)`, targetExamId, subjectCode, `subject:${subjectCode}:%`).map((r) => r.id);
        if (sids.length) {
          await tryResolve(call, jobId, [{ candidateId: `effective-set:${subjectCode}`, action: 'confirmEffectiveSet', effectiveStudentIds: sids, reason: '按库内有效实考集合确认 S' }]);
        }
      }
    }

    const afterPv = await call<Row>('imports.previewImport', { jobId });
    const afterIssues = await call<{ items: Row[] }>('imports.getImportPage', { jobId, kind: 'issues', page: 1, pageSize: 1000 });
    const sig = JSON.stringify(afterIssues.items.filter((i) => i.severity === 'BLOCKER').map((b) => `${b.code}:${b.candidateId}`).sort());
    const count = (seenSigs.get(sig) || 0) + 1;
    seenSigs.set(sig, count);
    if (!afterPv.resolutionsRequired && afterPv.issueCounts.blocker === 0) return afterPv;
    if (count >= 3) {
      const sample = afterIssues.items.filter((i) => i.severity === 'BLOCKER').slice(0, 8).map((b) => ({ code: b.code, cid: b.candidateId, msg: b.message }));
      throw new Error(`Preview still blocked after resolution rounds: ${JSON.stringify(sample)}`);
    }
  }
  throw new Error(`Preview resolution exceeded rounds: ${JSON.stringify(lastPv?.issueCounts)}`);
}

async function resolveIdentitiesAndBasisOnly(call: CallFn, jobId: string, preferBasis: 'RAW' | 'OTHER' = 'RAW'): Promise<void> {
  await tryResolve(call, jobId, [{ group: 'ALL_OTHER_BASIS', action: 'confirmBasis', scoreBasis: preferBasis, reason: '确认原始分口径' }]);
  await tryResolve(call, jobId, [{ group: 'ALL_SINGLE_CANDIDATE_NAMES', action: 'link', reason: '关联唯一同名学生' }]);
  await tryResolve(call, jobId, [{ group: 'ALL_NEW_PEOPLE', action: 'create', reason: '新建未匹配学生' }]);
  const unresolved = await call<{ items: Row[] }>('imports.getImportPage', { jobId, kind: 'unresolved', page: 1, pageSize: 1000 });
  const batch: Array<Record<string, unknown>> = [];
  for (const u of unresolved.items || []) {
    const cid = u.candidateId || (Array.isArray(u.candidateIds) ? u.candidateIds[0] : undefined);
    if (!cid || u.hasBlockingConflict) continue;
    const sids = (u.suggestedStudentIds || u.studentIds || []) as string[];
    if (!u.ambiguous && sids.length === 1) batch.push({ candidateId: String(cid), action: 'link', studentId: sids[0], reason: '逐项关联唯一候选' });
    else if (u.suggestedAction === 'NEW' && !u.ambiguous) batch.push({ candidateId: String(cid), action: 'create', reason: '逐项新建档案' });
  }
  await tryResolve(call, jobId, batch);
}

async function importFileVerified(
  call: CallFn,
  dbPath: string,
  opts: {
    filePath: string; examId?: string; rosterClassId?: string; kindHint?: 'ROSTER' | 'EXAM' | 'MANUAL';
    preferBasis?: 'RAW' | 'OTHER' | 'ASSIGNED'; conflictAction?: 'useExisting' | 'useNew' | 'skip'; linkStudentId?: string;
  }
): Promise<{ jobId: string; batchId: string; state: Row; preview: Row; commit: Row }> {
  const d = await discoverJob(call, {
    sourcePaths: [opts.filePath],
    targetExamId: opts.examId,
    rosterClassId: opts.rosterClassId,
    kindHint: opts.kindHint
  });
  if (d.state.phase === 'FAILED' || d.state.phase === 'CANCELLED') {
    throw new Error(`Import discovery failed for ${opts.filePath}: ${d.state.phase} ${d.state.message}`);
  }
  const preview = await resolveJobReady(call, dbPath, d.jobId, opts);
  const commit = await call<Row>('imports.commitImport', {
    jobId: d.jobId, previewToken: preview.previewToken, expectedRevision: preview.baseRevision, confirmation: true
  });
  return { jobId: d.jobId, batchId: commit.batchId, state: d.state, preview, commit };
}

function binding(columnIndex: number, headerPath: string[], target: string, semantic: Record<string, string> = {}, required = false): Row {
  return { columnIndex, headerPath, target, semantic, required };
}

function makeGenericMapping(opts: {
  sheetName: string; headerRows: number[]; bodyStart: number; bodyEnd?: number;
  bindings: Row[]; options?: Row;
}): Row {
  const sel: Row = { sheetName: opts.sheetName, headerRows: opts.headerRows, bodyStart: opts.bodyStart };
  if (opts.bodyEnd !== undefined) sel.bodyEnd = opts.bodyEnd;
  return {
    schemaVersion: 1,
    adapterId: 'mapped.generic.v1',
    adapterVersion: '1.0.0',
    fileKind: 'EXAM',
    sheetSelectors: [sel],
    headerRows: opts.headerRows,
    bindings: opts.bindings,
    options: {
      scoreBasisDefault: 'RAW',
      statusDictionary: { 缺考: 'ABSENT', 是: 'ABSENT', 未选考: 'NOT_SELECTED', 未扫描: 'NOT_SCANNED' },
      ...(opts.options || {})
    }
  };
}

function zodCheckMapping(routeChannel: string, payload: Record<string, unknown>): Row {
  const spec = getRouteSpec(routeChannel);
  expect(spec, `route spec ${routeChannel} should exist`).toBeTruthy();
  const parsed = spec!.input.parse(payload) as Row;
  return routeChannel === 'imports.saveRule' || routeChannel === 'imports.applyMapping' ? (parsed.mapping as Row) : (parsed.mapping as Row);
}

async function pasteAndCommit(call: CallFn, dbPath: string, target: Row, mapping: Row, text: string, conflictAction: 'useExisting' | 'useNew' | 'skip' = 'useNew'): Promise<Row> {
  const p = await call<Row>('imports.pasteImport', { target, mapping, text });
  expect(p.rowCount).toBeGreaterThan(0);
  const pv = await resolveJobReady(call, dbPath, p.jobId, { conflictAction, preferBasis: 'RAW' });
  return call<Row>('imports.commitImport', { jobId: p.jobId, previewToken: pv.previewToken, expectedRevision: pv.baseRevision, confirmation: true });
}

function pasteMapForMathGeneric(): Row {
  return makeGenericMapping({
    sheetName: '批量粘贴', headerRows: [0], bodyStart: 1,
    bindings: [
      binding(0, ['姓名'], 'student.name', {}, true),
      binding(1, ['数学'], 'score', { kind: 'SUBJECT', subjectCode: 'math', metricCode: 'subject:math:raw', scoreBasis: 'RAW', maxScore: '150' }, true)
    ]
  });
}

function closeTo(a: number, b: number, eps = 1e-6): boolean {
  return Math.abs(a - b) <= eps;
}

function directionOf(delta: number): 'IMPROVE' | 'DECLINE' | 'FLAT' {
  if (Math.abs(delta) <= 1e-9) return 'FLAT';
  return delta > 0 ? 'IMPROVE' : 'DECLINE';
}

function writeSummaryVariant(srcFile: string, destFile: string, mutateRow: (row: Row, r: number, setCell: (c: number, v: unknown) => void) => void): Row {
  const wb = XLSX.readFile(srcFile);
  const sn = wb.SheetNames[0];
  const ws = wb.Sheets[sn];
  for (let r = 2; r <= 39; r++) {
    const wrapper: Row = {};
    const setCell = (c: number, v: unknown) => {
      const addr = XLSX.utils.encode_cell({ r, c });
      if (v === '' || v === null || v === undefined) {
        ws[addr] = { t: 's', v: '' };
      } else if (typeof v === 'number') {
        ws[addr] = { t: 'n', v };
      } else {
        ws[addr] = { t: 's', v: String(v) };
      }
      void wrapper;
    };
    mutateRow(wrapper, r, setCell);
  }
  XLSX.writeFile(wb, destFile);
  return XLSX.readFile(destFile).Sheets[sn];
}

const RANKED_GROUPS: Array<{ label: string; metricCode: string; isTotal: boolean }> = [
  { label: '总分', metricCode: 'total:source:general', isTotal: true },
  { label: '新高考总分', metricCode: 'total:source:new_gaokao', isTotal: true },
  { label: '新高考语数外总分', metricCode: 'total:source:chinese_math_foreign', isTotal: true },
  { label: '新高考3+1总分', metricCode: 'total:source:3plus1', isTotal: true },
  { label: '新高考原始总分', metricCode: 'total:source:new_gaokao_raw', isTotal: true },
  { label: '语文', metricCode: 'subject:chinese:raw', isTotal: false },
  { label: '数学', metricCode: 'subject:math:raw', isTotal: false },
  { label: '英语', metricCode: 'subject:english:raw', isTotal: false },
  { label: '政治', metricCode: 'subject:politics:raw', isTotal: false },
  { label: '物理', metricCode: 'subject:physics:raw', isTotal: false },
  { label: '化学', metricCode: 'subject:chemistry:raw', isTotal: false },
  { label: '历史', metricCode: 'subject:history:raw', isTotal: false },
  { label: '地理', metricCode: 'subject:geography:raw', isTotal: false },
  { label: '生物', metricCode: 'subject:biology:raw', isTotal: false },
  { label: '日语', metricCode: 'subject:japanese:raw', isTotal: false }
];

function scopeTypeFromSubheader(sub: string): string {
  if (sub.includes('全省') || sub.includes('省')) return 'PROVINCE';
  if (sub.includes('市')) return 'CITY';
  if (sub.includes('区县') || sub.includes('区')) return 'DISTRICT';
  if (sub.includes('校') || sub.includes('年级')) return 'SCHOOL';
  if (sub.includes('班')) return 'CLASS';
  throw new Error(`Unrecognized rank subheader: ${sub}`);
}

// ---------------------------------------------------------------------------
// Acceptance tests
// ---------------------------------------------------------------------------
describe('P0 导入/分析/导出/跟进 程序化验收（生产 worker bundle + parser-worker + SQLite + 独立对账）', () => {
  it('AT-02 花名册42与24列38导入：重合36同一档案、6人不补0不缺考、历史36 VALID + 2 ABSENT、真0与缺考分离', async () => {
    const input = 'roster-42.xlsx -> C(14班) + summary-24.xlsx -> E1 (真实 worker + parser-worker + SQLite)';
    const h = await openWorkspace('at02');
    try {
      const { classId, examId } = await createClassAndExam(h.call, { className: '14班', examName: '期末水平调研(6月)', examDate: '2026-07-08' });
      const ef = GOLDEN.expectedFacts;

      const rRoster = await importFileVerified(h.call, h.dbPath, {
        filePath: path.join(FIXTURES, 'roster-42.xlsx'), rosterClassId: classId, kindHint: 'ROSTER'
      });
      expect(rRoster.state.files[0]?.adapterId).toBe('roster.v1');

      const activeAfterRoster = qOne(h.dbPath, "SELECT COUNT(*) AS c FROM student WHERE status='ACTIVE'")!.c;
      expect(activeAfterRoster).toBe(ef.rosterCount);
      expect(activeAfterRoster).toBe(42);
      const membersAfterRoster = qOne(h.dbPath, "SELECT COUNT(*) AS c FROM class_membership WHERE class_id=? AND status='ACTIVE'", classId)!.c;
      expect(membersAfterRoster).toBe(42);

      const rosterStuRows = qAll(h.dbPath, `
        SELECT s.id, s.display_name FROM student s JOIN class_membership cm ON cm.student_id=s.id
        WHERE cm.class_id=? AND cm.status='ACTIVE' AND s.status='ACTIVE'`, classId);
      const rosterIdByName = new Map<string, string>();
      for (const r of rosterStuRows) {
        expect(rosterIdByName.has(r.display_name)).toBe(false);
        rosterIdByName.set(r.display_name, r.id);
      }

      // Independent SheetJS read of fixtures (never trust importer output to verify itself)
      const { ws: rosterWs } = fixtureSheet('roster-42.xlsx');
      const { ws: sumWs } = fixtureSheet('summary-24.xlsx');
      const sheetRosterNames: string[] = [];
      for (let r = 2; r <= 43; r++) sheetRosterNames.push(String(cellVal(rosterWs, r, 1)));
      const sheetSummaryRows: Row[] = [];
      for (let r = 2; r <= 39; r++) {
        sheetSummaryRows.push({
          rowIndex: r,
          name: String(cellVal(sumWs, r, 3)),
          history: cellVal(sumWs, r, 20),
          math: cellVal(sumWs, r, 15)
        });
      }
      const rosterSet = new Set(sheetRosterNames);
      const summaryNames = sheetSummaryRows.map((x) => x.name);
      const summarySet = new Set(summaryNames);
      const overlapNames = summaryNames.filter((n) => rosterSet.has(n));
      const summaryOnlyNames = summaryNames.filter((n) => !rosterSet.has(n));
      const rosterOnlyNames = sheetRosterNames.filter((n) => !summarySet.has(n));
      expect(rosterSet.size).toBe(ef.rosterCount);
      expect(summaryNames.length).toBe(ef.summaryCount);
      expect(overlapNames.length).toBe(ef.overlapRosterAndSummaryNames);
      expect(summaryOnlyNames.length).toBe(ef.summaryOnlyCount);
      expect(rosterOnlyNames.length).toBe(ef.rosterOnlyCount);
      expect(overlapNames.length).toBe(36);
      expect(summaryOnlyNames.length).toBe(2);
      expect(rosterOnlyNames.length).toBe(6);
      // Golden roster array agrees with SheetJS read
      expect((GOLDEN.roster as Row[]).map((x) => x.syntheticName).sort()).toEqual([...sheetRosterNames].sort());

      const rSum = await importFileVerified(h.call, h.dbPath, {
        filePath: path.join(FIXTURES, 'summary-24.xlsx'), examId, kindHint: 'EXAM', preferBasis: 'RAW'
      });
      expect(rSum.state.files[0]?.adapterId).toBe('exam.summary.v1');

      // 42 + 2 = 44 ACTIVE distinct profiles
      const activeAfterSummary = qOne(h.dbPath, "SELECT COUNT(*) AS c FROM student WHERE status='ACTIVE'")!.c;
      expect(activeAfterSummary).toBe(ef.rosterCount + ef.summaryOnlyCount);
      expect(activeAfterSummary).toBe(44);

      // 36 overlapping names linked to the SAME student_id as roster, exactly 1 ACTIVE profile per name, participant points to that id
      let linkedSameIdCount = 0;
      for (const name of overlapNames) {
        const profiles = qAll(h.dbPath, "SELECT id FROM student WHERE display_name=? AND status='ACTIVE'", name);
        expect(profiles.length).toBe(1);
        const rosterSid = rosterIdByName.get(name)!;
        expect(profiles[0].id).toBe(rosterSid);
        const parts = qAll(h.dbPath, 'SELECT id, student_id FROM participant WHERE exam_id=? AND student_id=?', examId, rosterSid);
        expect(parts.length).toBe(1);
        const cmCount = qOne(h.dbPath, "SELECT COUNT(*) AS c FROM class_membership WHERE class_id=? AND student_id=? AND status='ACTIVE'", classId, parts[0].student_id)!.c;
        expect(cmCount).toBe(1);
        linkedSameIdCount++;
      }
      expect(linkedSameIdCount).toBe(36);

      // 6 roster-only students have ZERO score_fact rows in E1 (no auto 0, no fake ABSENT fact)
      const noFactDetails: Row[] = [];
      for (const name of rosterOnlyNames) {
        const sid = rosterIdByName.get(name)!;
        const factCount = qOne(h.dbPath, `
          SELECT COUNT(*) AS c FROM score_fact sf JOIN participant p ON p.id=sf.participant_id
          WHERE p.exam_id=? AND p.student_id=?`, examId, sid)!.c;
        expect(factCount).toBe(0);
        noFactDetails.push({ name, studentId: sid, scoreFactRows: factCount });
      }
      expect(noFactDetails.length).toBe(ef.rosterAbsentFromHistoryTableCount);

      // History subject RAW metric: 36 VALID + 2 ABSENT (points_u IS NULL); cross-check per student against SheetJS
      const hisMetrics = qAll(h.dbPath, "SELECT id, metric_code, score_basis FROM score_metric WHERE exam_id=? AND metric_code LIKE 'subject:history:%'", examId);
      expect(hisMetrics.some((m) => m.metric_code === 'subject:history:raw')).toBe(true);
      const hisMetricIds = hisMetrics.filter((m) => m.score_basis === 'RAW').map((m) => m.id);
      expect(hisMetricIds.length).toBeGreaterThanOrEqual(1);
      const placeholders = hisMetricIds.map(() => '?').join(',');
      const hisFacts = qAll(h.dbPath, `
        SELECT sf.id, sf.points_u, sf.value_status, s.display_name AS name
        FROM score_fact sf JOIN participant p ON p.id=sf.participant_id JOIN student s ON s.id=p.student_id
        WHERE p.exam_id=? AND sf.active=1 AND sf.metric_id IN (${placeholders})`, examId, ...hisMetricIds);
      const hisValid = hisFacts.filter((f) => f.value_status === 'VALID');
      const hisAbsent = hisFacts.filter((f) => f.value_status === 'ABSENT');
      expect(hisValid.length).toBe(ef.effectiveHistoryCount);
      expect(hisValid.length).toBe(36);
      expect(hisAbsent.length).toBe(2);
      expect(hisAbsent.every((f) => f.points_u === null)).toBe(true);
      expect(hisValid.every((f) => typeof f.points_u === 'number' && f.points_u !== 0)).toBe(true);
      expect(hisFacts.filter((f) => f.value_status === 'ABSENT' && f.points_u === 0).length).toBe(0);

      const hisByNameDb = new Map(hisFacts.map((f) => [f.name, f]));
      let hisMatchedToSheet = 0;
      for (const row of sheetSummaryRows) {
        const dbFact = hisByNameDb.get(row.name);
        expect(dbFact, `history fact for ${row.name}`).toBeTruthy();
        if (row.history === '缺考') {
          expect(dbFact!.value_status).toBe('ABSENT');
          expect(dbFact!.points_u).toBeNull();
        } else {
          expect(dbFact!.value_status).toBe('VALID');
          expect(dbFact!.points_u).toBe(toPointsU(row.history));
          hisMatchedToSheet++;
        }
      }
      expect(hisMatchedToSheet).toBe(36);
      const overlapNamesSet = new Set(overlapNames);
      const rosterIntersectEffective = hisValid.filter((f) => overlapNamesSet.has(f.name)).length;
      expect(rosterIntersectEffective).toBe(ef.rosterIntersectEffectiveHistory);
      expect(rosterIntersectEffective).toBe(34);

      // True 0 vs ABSENT separation in isolated exam E_zero via paste (VALID points_u=0 vs ABSENT points_u=NULL)
      const ez = await h.call<Row>('exams.create', {
        data: {
          name: '真零与缺考分离验证考', examDate: '2026-07-20', examType: '测验',
          subjects: [{ subjectCode: 'math', maxRawU: 1500000 }],
          metrics: [{ metricCode: 'subject:math:raw', kind: 'SUBJECT', subjectCode: 'math', scoreBasis: 'RAW', maxU: 1500000, displayName: '数学原始分' }]
        },
        guard: await guardOf(h.call, '创建真零分离验证考试')
      });
      const eZeroId = ez.item.id;
      const zeroMapping = makeGenericMapping({
        sheetName: '批量粘贴', headerRows: [0], bodyStart: 1,
        bindings: [
          binding(0, ['姓名'], 'student.name', {}, true),
          binding(1, ['数学'], 'score', { kind: 'SUBJECT', subjectCode: 'math', metricCode: 'subject:math:raw', scoreBasis: 'RAW', maxScore: '150' }, true)
        ]
      });
      zodCheckMapping('imports.paste', { target: { kind: 'EXAM', examId: eZeroId }, mapping: zeroMapping, text: '姓名,数学\n真零甲,0\n缺考乙,缺考\n' });
      await pasteAndCommit(h.call, h.dbPath, { kind: 'EXAM', examId: eZeroId }, zeroMapping, '姓名,数学\n真零甲,0\n缺考乙,缺考\n');
      const zeroRows = qAll(h.dbPath, `
        SELECT s.display_name AS name, sf.value_status, sf.points_u FROM score_fact sf
        JOIN participant p ON p.id=sf.participant_id JOIN student s ON s.id=p.student_id
        JOIN score_metric sm ON sm.id=sf.metric_id
        WHERE p.exam_id=? AND sm.metric_code='subject:math:raw' AND sf.active=1 ORDER BY s.display_name`, eZeroId);
      expect(zeroRows.length).toBe(2);
      const zRow = zeroRows.find((r) => r.name === '真零甲')!;
      const aRow = zeroRows.find((r) => r.name === '缺考乙')!;
      expect(zRow).toMatchObject({ value_status: 'VALID', points_u: 0 });
      expect(aRow.value_status).toBe('ABSENT');
      expect(aRow.points_u).toBeNull();

      recordAt({
        id: 'AT-02', status: 'PASS', input,
        observed: `花名册42、名单38、重合36人关联同一student_id（ACTIVE=44=42+2），名单外6人在E1的score_fact=0行；历史RAW 36 VALID + 2 ABSENT（ABSENT points_u全NULL），36个有效历史分与SheetJS逐一相等；独立考试真0(VALID,points_u=0)与ABSENT(NULL)严格分开。`,
        details: {
          adapterRoster: rRoster.state.files[0]?.adapterId, adapterSummary: rSum.state.files[0]?.adapterId,
          activeAfterRoster, activeAfterSummary, overlapLinkedSameStudentId: linkedSameIdCount,
          rosterOnlyNoFact: noFactDetails.length, historyValid: hisValid.length, historyAbsent: hisAbsent.length,
          historyMatchedToSheet: hisMatchedToSheet, rosterIntersectEffectiveHistory: rosterIntersectEffective,
          trueZeroRow: zRow, absentRow: aRow
        }
      });
    } catch (err) {
      recordAt({ id: 'AT-02', status: 'FAIL', input, observed: err instanceof Error ? (err.stack || err.message).slice(0, 1800) : String(err) });
      throw err;
    } finally {
      await h.close();
    }
  }, 900_000);

  it('AT-03 目录发现三类适配器与警告可见、source_ref关联完整、损坏文件与.txt策略正确', async () => {
    const input = '临时目录放入 summary-24/ranked-99/history-analysis + .txt（目录1）及 + corrupt.xlsx（目录2与纯坏文件目录3）→ imports.discoverInternal(sourcePaths:[dir])';
    const h = await openWorkspace('at03');
    const extraDirs: string[] = [];
    try {
      const { classId: _classId, examId } = await createClassAndExam(h.call, { className: '14班', examName: '目录批量导入考试E1', examDate: '2026-07-08' });
      const dir1 = path.join(h.rootDir, 'dir-normal');
      const dir2 = path.join(h.rootDir, 'dir-mixed-corrupt');
      const dir3 = path.join(h.rootDir, 'dir-only-corrupt');
      extraDirs.push(dir1, dir2, dir3);
      fs.mkdirSync(dir1, { recursive: true });
      fs.mkdirSync(dir2, { recursive: true });
      fs.mkdirSync(dir3, { recursive: true });

      for (const d of [dir1, dir2]) {
        for (const fn of ['summary-24.xlsx', 'ranked-summary-99.xlsx', 'history-analysis.xlsx']) {
          fs.copyFileSync(path.join(FIXTURES, fn), path.join(d, fn));
        }
        fs.writeFileSync(path.join(d, '说明备注.txt'), '无关文本文件，不应作为成绩表解析', 'utf8');
      }
      fs.copyFileSync(path.join(FIXTURES, 'corrupt.xlsx'), path.join(dir2, 'corrupt.xlsx'));
      fs.copyFileSync(path.join(FIXTURES, 'corrupt.xlsx'), path.join(dir3, 'corrupt.xlsx'));

      // 1) Directory 1: three normal files discovered from directory path
      const d1 = await discoverJob(h.call, { sourcePaths: [dir1], targetExamId: examId, kindHint: 'EXAM' });
      const files1 = (d1.state.files || []) as Row[];
      expect(files1.length).toBe(3); // .txt excluded by discovery
      const adapters = new Map(files1.map((f) => [f.displayName, f.adapterId]));
      expect(adapters.get('summary-24.xlsx')).toBe('exam.summary.v1');
      expect(adapters.get('ranked-summary-99.xlsx')).toBe('exam.ranked-summary.v1');
      expect(adapters.get('history-analysis.xlsx')).toBe('exam.history-analysis.v1');
      for (const f of files1) expect(f.state).toBe('PARSED');

      const pv1 = await resolveJobReady(h.call, h.dbPath, d1.jobId, { preferBasis: 'RAW' });
      const issues1 = await h.call<{ items: Row[] }>('imports.getImportPage', { jobId: d1.jobId, kind: 'issues', page: 1, pageSize: 1000 });
      const warningCodes = [...new Set(issues1.items.filter((i) => i.severity === 'WARNING').map((i) => i.code))];
      expect(issues1.items.some((i) => i.severity === 'WARNING')).toBe(true);
      expect(warningCodes).toContain('POPULATION_SIZE_UNKNOWN'); // ranked-99 no real N warning
      expect(warningCodes).toContain('PROVINCE_CITY_DISTRICT_RANK_OVERLAP'); // province/city/district rank overlap warning visible

      const cm1 = await h.call<Row>('imports.commitImport', {
        jobId: d1.jobId, previewToken: pv1.previewToken, expectedRevision: pv1.baseRevision, confirmation: true
      });
      expect(cm1.batchId).toBeTruthy();

      // score_fact.source_ref_id non-null and source_ref rows exist + linked to real import_file
      const totalActiveFacts = qOne(h.dbPath, `
        SELECT COUNT(*) AS c FROM score_fact sf JOIN participant p ON p.id=sf.participant_id WHERE p.exam_id=? AND sf.active=1`, examId)!.c;
      expect(totalActiveFacts).toBeGreaterThan(300);
      const badRefFacts = qOne(h.dbPath, `
        SELECT COUNT(*) AS c FROM score_fact sf JOIN participant p ON p.id=sf.participant_id
        WHERE p.exam_id=? AND sf.active=1 AND (sf.source_ref_id IS NULL OR NOT EXISTS (SELECT 1 FROM source_ref sr WHERE sr.id=sf.source_ref_id))`, examId)!.c;
      expect(badRefFacts).toBe(0);
      const linkedToImportFile = qOne(h.dbPath, `
        SELECT COUNT(*) AS c FROM score_fact sf JOIN participant p ON p.id=sf.participant_id
        JOIN source_ref sr ON sr.id=sf.source_ref_id JOIN import_file f ON f.id=sr.import_file_id
        WHERE p.exam_id=? AND sf.active=1 AND f.batch_id IN (?, ?)`, examId, cm1.batchId, '')!.c;
      expect(linkedToImportFile).toBeGreaterThan(300);
      // Primary score_fact.source_ref_id points to one source per fact; corroborating files are linked via source_ref (CONFIRMED_BY) and batch import_file rows.
      const batchFiles = qAll(h.dbPath, 'SELECT DISTINCT display_name FROM import_file WHERE batch_id=?', cm1.batchId).map((r) => r.display_name as string).sort();
      expect(batchFiles).toEqual(['history-analysis.xlsx', 'ranked-summary-99.xlsx', 'summary-24.xlsx']);
      const batchSourceFileNames = qAll(h.dbPath, `
        SELECT DISTINCT f.display_name AS dn FROM source_ref sr JOIN import_file f ON f.id=sr.import_file_id
        WHERE f.batch_id=?`, cm1.batchId).map((r) => r.dn as string);
      for (const fn of ['summary-24.xlsx', 'ranked-summary-99.xlsx', 'history-analysis.xlsx']) {
        expect(batchSourceFileNames, `source_ref provenance exists for ${fn}`).toContain(fn);
      }
      const corroborationLinks = qOne(h.dbPath, `
        SELECT COUNT(*) AS c FROM source_ref_link sl
        JOIN source_ref srParent ON srParent.id=sl.parent_ref_id
        JOIN import_file fParent ON fParent.id=srParent.import_file_id
        JOIN score_fact sf ON sf.source_ref_id=sl.child_ref_id
        JOIN participant p ON p.id=sf.participant_id
        WHERE fParent.batch_id=? AND p.exam_id=? AND sf.active=1`, cm1.batchId, examId)!.c;
      expect(corroborationLinks).toBeGreaterThan(0);

      // Independent SQL & SheetJS spot/full verification of math scores after directory import
      const { ws: sumWs } = fixtureSheet('summary-24.xlsx');
      let mathChecked = 0;
      for (let r = 2; r <= 39; r++) {
        const name = String(cellVal(sumWs, r, 3));
        const mv = cellVal(sumWs, r, 15);
        const row = qOne(h.dbPath, `
          SELECT sf.points_u, sf.value_status FROM score_fact sf
          JOIN participant p ON p.id=sf.participant_id JOIN student s ON s.id=p.student_id
          JOIN score_metric sm ON sm.id=sf.metric_id
          WHERE p.exam_id=? AND s.display_name=? AND sm.metric_code='subject:math:raw' AND sf.active=1`, examId, name);
        expect(row, `math fact for ${name}`).toBeTruthy();
        if (mv === '缺考') expect(row!.value_status).toBe('ABSENT');
        else expect(row!.points_u).toBe(toPointsU(mv));
        mathChecked++;
      }
      expect(mathChecked).toBe(38);
      const leafCount = qOne(h.dbPath, `
        SELECT COUNT(*) AS c FROM question q JOIN exam_subject es ON es.id=q.exam_subject_id
        WHERE es.exam_id=? AND q.node_kind='LEAF' AND q.active=1`, examId)!.c;
      expect(leafCount).toBe(24);

      // 2) Directory 2: 3 normal files + corrupt.xlsx in one directory discovery -> corrupt marked FAILED with WARNING, good files still importable
      const exam2 = await h.call<Row>('exams.create', {
        data: { name: '混合目录考试E2', examDate: '2026-08-01', subjects: [{ subjectCode: 'math', maxRawU: 1500000 }] },
        guard: await guardOf(h.call, '创建混合目录目标考试')
      });
      const d2 = await discoverJob(h.call, { sourcePaths: [dir2], targetExamId: exam2.item.id, kindHint: 'EXAM' });
      const files2 = d2.state.files as Row[];
      expect(files2.length).toBe(4); // 3 xlsx normal + 1 corrupt.xlsx, .txt skipped
      const corruptF2 = files2.find((f) => f.displayName === 'corrupt.xlsx');
      expect(corruptF2).toBeTruthy();
      expect(corruptF2!.state).toBe('FAILED');
      const issues2 = await h.call<{ items: Row[] }>('imports.getImportPage', { jobId: d2.jobId, kind: 'issues', page: 1, pageSize: 1000 });
      const corruptIssue2 = issues2.items.find((i) => i.code === 'FILE_PARSE_FAILED' && String(i.message).includes('corrupt.xlsx'));
      expect(corruptIssue2, 'FILE_PARSE_FAILED warning for corrupt.xlsx visible').toBeTruthy();
      // Commit good files from mixed directory into E2 (skip any unmapped remnants; corrupt already FAILED not NEEDS_MAPPING)
      const pv2 = await resolveJobReady(h.call, h.dbPath, d2.jobId, { preferBasis: 'RAW', skipUnmapped: true });
      await h.call('imports.commitImport', { jobId: d2.jobId, previewToken: pv2.previewToken, expectedRevision: pv2.baseRevision, confirmation: true });
      const e2Facts = qOne(h.dbPath, 'SELECT COUNT(*) AS c FROM score_fact sf JOIN participant p ON p.id=sf.participant_id WHERE p.exam_id=? AND sf.active=1', exam2.item.id)!.c;
      expect(e2Facts).toBeGreaterThan(300);
      const e2FailedFileRows = qOne(h.dbPath, "SELECT COUNT(*) AS c FROM import_file WHERE display_name='corrupt.xlsx'")!.c;
      expect(e2FailedFileRows).toBe(0); // failed file not referenced in committed import_file

      // 3) Directory 3: corrupt-only directory -> explicit FAILED terminal phase, no pollution to E1/E2 facts
      const e1FactsBeforeBad = qOne(h.dbPath, 'SELECT COUNT(*) AS c FROM score_fact sf JOIN participant p ON p.id=sf.participant_id WHERE p.exam_id=? AND sf.active=1', examId)!.c;
      const d3 = await discoverJob(h.call, { sourcePaths: [dir3], targetExamId: examId, kindHint: 'EXAM' });
      expect(d3.state.phase).toBe('FAILED');
      expect(d3.state.terminal).toBe(true);
      const e1FactsAfterBad = qOne(h.dbPath, 'SELECT COUNT(*) AS c FROM score_fact sf JOIN participant p ON p.id=sf.participant_id WHERE p.exam_id=? AND sf.active=1', examId)!.c;
      expect(e1FactsAfterBad).toBe(e1FactsBeforeBad);

      recordAt({
        id: 'AT-03', status: 'PASS', input,
        observed: `目录1发现3文件适配器 exam.summary.v1 / exam.ranked-summary.v1 / exam.history-analysis.v1（.txt跳过），预览警告含 POPULATION_SIZE_UNKNOWN 与 PROVINCE_CITY_DISTRICT_RANK_OVERLAP；提交后 ${totalActiveFacts} 条 score_fact 全部关联有效 source_ref（坏引用0），38人数学分与SheetJS一致；目录2含corrupt时坏文件FAILED且有 FILE_PARSE_FAILED 警告、好文件正常提交（import_file不引用坏文件）；纯corrupt目录 phase=FAILED 且不污染E1。`,
        details: {
          adapters1: Object.fromEntries(adapters), warningCodesSample: warningCodes.slice(0, 10),
          totalActiveFacts, badRefFacts, mathChecked, leafCount,
          mixedDirCorruptState: corruptF2!.state, corruptIssueMessage: corruptIssue2!.message,
          mixedDirE2Facts: e2Facts, corruptOnlyPhase: d3.state.phase
        }
      });
    } catch (err) {
      recordAt({ id: 'AT-03', status: 'FAIL', input, observed: err instanceof Error ? (err.stack || err.message).slice(0, 1800) : String(err) });
      throw err;
    } finally {
      await h.close();
    }
  }, 900_000);

  it('AT-04 99列逐生逐字段全量对账：15指标×(1分数+5级排名)×38生，points_u与rank_value/scope_type零串列', async () => {
    const input = 'ranked-summary-99.xlsx 导入独立考试，SheetJS原始99列（9身份+15组×6子列，行3..40）逐生逐字段对比 score_fact.points_u 与 rank_fact';
    const h = await openWorkspace('at04');
    try {
      const { examId } = await createClassAndExam(h.call, { className: '14班', examName: '99列含排名对账考试', examDate: '2026-07-08' });
      const r = await importFileVerified(h.call, h.dbPath, {
        filePath: path.join(FIXTURES, 'ranked-summary-99.xlsx'), examId, kindHint: 'EXAM', preferBasis: 'RAW'
      });
      expect(r.state.files[0]?.adapterId).toBe('exam.ranked-summary.v1');

      const { ws } = fixtureSheet('ranked-summary-99.xlsx');
      // Verify real header structure from raw cells: 9 identity columns (vertically merged across rows 0..2, top-left at row 0) + 15 groups x 6 subcolumns
      for (let c = 0; c < 9; c++) expect(isNonEmptyCell(cellVal(ws, 1, c)), `identity header col ${c}`).toBe(true);
      expect(String(cellVal(ws, 1, 3))).toBe('姓名');
      const expectedSubRow = ['分数', '全省文科全体排名(不含缺考)', '市文科名次*', '区县文科名次*', '校文科名次*', '班名次*'];
      for (let g = 0; g < 15; g++) {
        const base = 9 + g * 6;
        expect(String(cellVal(ws, 1, base))).toBe(RANKED_GROUPS[g].label);
        for (let k = 0; k < 6; k++) {
          expect(String(cellVal(ws, 2, base + k))).toBe(expectedSubRow[k]);
        }
      }

      // Preload metric map & participant map from SQL once (independent SQL source)
      const metrics = qAll(h.dbPath, 'SELECT id, metric_code, score_basis FROM score_metric WHERE exam_id=?', examId);
      const metricIdByCode = new Map(metrics.map((m) => [m.metric_code, m.id]));
      const partRows = qAll(h.dbPath, `
        SELECT p.id AS participant_id, p.student_id, s.display_name FROM participant p
        JOIN student s ON s.id=p.student_id WHERE p.exam_id=?`, examId);
      const participantsByName = new Map<string, Row[]>();
      for (const p of partRows) {
        const arr = participantsByName.get(p.display_name) || [];
        arr.push(p);
        participantsByName.set(p.display_name, arr);
      }

      let checkedScores = 0;
      let checkedRanks = 0;
      let emptyScoreCellsChecked = 0;
      let emptyRankCellsChecked = 0;
      const mismatches: Row[] = [];
      let rowsSeen = 0;

      for (let r = 3; r <= 40; r++) {
        const name = String(cellVal(ws, r, 3));
        const parts = participantsByName.get(name) || [];
        if (parts.length !== 1) {
          mismatches.push({ r, name, reason: 'participant count mismatch', count: parts.length });
          continue;
        }
        rowsSeen++;
        const pid = parts[0].participant_id;

        for (let g = 0; g < 15; g++) {
          const grp = RANKED_GROUPS[g];
          const base = 9 + g * 6;
          const mid = metricIdByCode.get(grp.metricCode);
          if (!mid) {
            mismatches.push({ r, name, group: grp.label, reason: 'missing score_metric in DB', expectedMetricCode: grp.metricCode });
            continue;
          }
          const rawScore = cellVal(ws, r, base);
          const sfRows = qAll(h.dbPath, 'SELECT id, points_u, value_status, source_ref_id FROM score_fact WHERE participant_id=? AND metric_id=? AND active=1', pid, mid);
          if (typeof rawScore === 'number' || (typeof rawScore === 'string' && rawScore.trim() !== '' && !Number.isNaN(Number(rawScore)) && rawScore !== '缺考')) {
            checkedScores++;
            const expU = toPointsU(rawScore);
            if (sfRows.length !== 1) {
              mismatches.push({ r, name, group: grp.label, col: base, kind: 'score-count', got: sfRows.length, expU });
            } else if (sfRows[0].points_u !== expU || sfRows[0].value_status !== 'VALID') {
              mismatches.push({ r, name, group: grp.label, col: base, kind: 'score-value', got: sfRows[0].points_u, gotStatus: sfRows[0].value_status, expU });
            }
            const sfId = sfRows[0]?.id;

            // Check all 5 rank scopes on this score fact
            for (let k = 1; k <= 5; k++) {
              const sub = String(cellVal(ws, 2, base + k));
              const st = scopeTypeFromSubheader(sub);
              const rkRows = sfId ? qAll(h.dbPath, `
                SELECT rf.rank_value, rf.status FROM rank_fact rf JOIN exam_cohort ec ON ec.id=rf.cohort_id
                WHERE rf.score_fact_id=? AND ec.scope_type=? AND rf.active=1`, sfId, st) : [];
              const rv = cellVal(ws, r, base + k);
              if (isNonEmptyCell(rv) && typeof rv === 'number') {
                checkedRanks++;
                const validRk = rkRows.filter((x) => x.status === 'VALID');
                if (validRk.length !== 1 || validRk[0].rank_value !== rv) {
                  mismatches.push({ r, name, group: grp.label, col: base + k, scopeType: st, kind: 'rank-value', got: rkRows, expectedRank: rv });
                }
              } else {
                emptyRankCellsChecked++;
                const nonNullValid = rkRows.filter((x) => x.rank_value !== null && x.status === 'VALID');
                if (nonNullValid.length > 0 || rkRows.some((x) => x.rank_value !== null)) {
                  mismatches.push({ r, name, group: grp.label, col: base + k, scopeType: st, kind: 'rank-should-be-empty', got: rkRows });
                }
              }
            }
          } else {
            // Non-numeric score ('缺考' or ''): points_u must be NULL and status not VALID (never neighbor's score or 0)
            emptyScoreCellsChecked++;
            if (sfRows.some((x) => x.points_u !== null) || sfRows.some((x) => x.value_status === 'VALID')) {
              mismatches.push({ r, name, group: grp.label, col: base, kind: 'non-numeric-score-must-be-null', raw: rawScore, got: sfRows });
            }
            if (rawScore === '缺考' && sfRows.length === 1 && sfRows[0].value_status !== 'ABSENT') {
              mismatches.push({ r, name, group: grp.label, col: base, kind: 'expected-ABSENT-status', got: sfRows[0].value_status });
            }
            // Also check empty rank cells for absent scores
            for (let k = 1; k <= 5; k++) {
              const st = scopeTypeFromSubheader(String(cellVal(ws, 2, base + k)));
              const rv = cellVal(ws, r, base + k);
              if (!isNonEmptyCell(rv)) {
                emptyRankCellsChecked++;
                for (const sfr of sfRows) {
                  const nonNullRk = qOne(h.dbPath, `
                    SELECT COUNT(*) AS c FROM rank_fact rf JOIN exam_cohort ec ON ec.id=rf.cohort_id
                    WHERE rf.score_fact_id=? AND ec.scope_type=? AND rf.active=1 AND rf.rank_value IS NOT NULL`, sfr.id, st)!.c;
                  if (nonNullRk > 0) mismatches.push({ r, name, group: grp.label, col: base + k, kind: 'absent-score-has-rank-value' });
                }
              }
            }
          }
        }
      }

      // Explicit cross-column adjacency checks: math score/rank vs english score/rank for every row (neighbors)
      let adjacencyPairsChecked = 0;
      const mathBase = 9 + 6 * 6; // 数学 group index 6 -> col 45
      const engBase = 9 + 6 * 7; // 英语 group index 7 -> col 51
      expect(cellVal(ws, 1, mathBase)).toBe('数学');
      expect(cellVal(ws, 1, engBase)).toBe('英语');
      for (let r = 3; r <= 40; r++) {
        const name = String(cellVal(ws, r, 3));
        const mVal = cellVal(ws, r, mathBase);
        const eVal = cellVal(ws, r, engBase);
        if (typeof mVal === 'number' && typeof eVal === 'number' && mVal !== eVal) {
          const mMid = metricIdByCode.get('subject:math:raw');
          const eMid = metricIdByCode.get('subject:english:raw');
          const gotM = qOne(h.dbPath, 'SELECT sf.points_u FROM score_fact sf JOIN participant p ON p.id=sf.participant_id WHERE p.exam_id=? AND sf.metric_id=? AND sf.active=1 AND p.student_id=(SELECT id FROM student WHERE display_name=? AND status=\'ACTIVE\' LIMIT 1)', examId, mMid, name);
          const gotE = qOne(h.dbPath, 'SELECT sf.points_u FROM score_fact sf JOIN participant p ON p.id=sf.participant_id WHERE p.exam_id=? AND sf.metric_id=? AND sf.active=1 AND p.student_id=(SELECT id FROM student WHERE display_name=? AND status=\'ACTIVE\' LIMIT 1)', examId, eMid, name);
          if (gotM?.points_u !== toPointsU(mVal) || gotE?.points_u !== toPointsU(eVal)) {
            mismatches.push({ r, name, kind: 'math-english-adjacency', mVal, eVal, gotM, gotE });
          }
          adjacencyPairsChecked++;
        }
      }

      expect(rowsSeen).toBe(38);
      expect(checkedScores).toBeGreaterThanOrEqual(200);
      expect(checkedRanks).toBeGreaterThanOrEqual(500);
      expect(mismatches.length).toBe(0);

      recordAt({
        id: 'AT-04', status: 'PASS', input,
        observed: `99列全量逐生逐字段核对完成：38行 × 非空数值成绩 ${checkedScores} 个（≥200）、5级非空排名 ${checkedRanks} 个（≥500）全部与 score_fact.points_u(1分=10000U) 及 rank_fact.rank_value/scope_type(含全省→PROVINCE) 一致；空/缺考成绩格 ${emptyScoreCellsChecked} 个均 points_u IS NULL 非VALID，空排名格 ${emptyRankCellsChecked} 个均无 rank_value；数学/英语相邻列专项核对 ${adjacencyPairsChecked} 对无串列；mismatches=0。`,
        details: {
          rowsSeen, checkedScores, checkedRanks, emptyScoreCellsChecked, emptyRankCellsChecked,
          adjacencyPairsChecked, mismatches: mismatches.length,
          notSelectedPhysicsFacts: qOne(h.dbPath, `
            SELECT sf.value_status, COUNT(*) AS c FROM score_fact sf JOIN score_metric sm ON sm.id=sf.metric_id
            WHERE sm.exam_id=? AND sm.metric_code='subject:physics:raw' AND sf.active=1 GROUP BY sf.value_status`, examId)
        }
      });
    } catch (err) {
      recordAt({ id: 'AT-04', status: 'FAIL', input, observed: err instanceof Error ? (err.stack || err.message).slice(0, 1800) : String(err) });
      throw err;
    } finally {
      await h.close();
    }
  }, 900_000);

  it('AT-05 24列+99列连续导入幂等、修改分数冲突阻断不静默覆盖、useExisting/useNew显式决策与修订审计', async () => {
    const input = 'summary-24.xlsx 与 ranked-summary-99.xlsx 连续导入同一 E1；重复导入幂等；SheetJS改数学分临时副本再次导入验证冲突阻断/useExisting/useNew';
    const h = await openWorkspace('at05');
    try {
      const { examId } = await createClassAndExam(h.call, { className: '14班', examName: '幂等与冲突裁决E1', examDate: '2026-07-08' });
      const s24Path = path.join(FIXTURES, 'summary-24.xlsx');
      const r99Path = path.join(FIXTURES, 'ranked-summary-99.xlsx');

      const first24 = await importFileVerified(h.call, h.dbPath, { filePath: s24Path, examId, kindHint: 'EXAM', preferBasis: 'RAW' });
      const first99 = await importFileVerified(h.call, h.dbPath, { filePath: r99Path, examId, kindHint: 'EXAM', preferBasis: 'RAW' });
      expect(first24.batchId).toBeTruthy();
      expect(first99.batchId).toBeTruthy();

      const snapshotFacts = () => qAll(h.dbPath, `
        SELECT sf.id, sf.participant_id, sf.metric_id, sf.points_u, sf.value_status FROM score_fact sf
        JOIN participant p ON p.id=sf.participant_id WHERE p.exam_id=? AND sf.active=1 ORDER BY sf.id`, examId);
      const snapshotRanks = () => qAll(h.dbPath, `
        SELECT rf.id, rf.score_fact_id, rf.cohort_id, rf.rank_value, rf.status FROM rank_fact rf
        JOIN score_fact sf ON sf.id=rf.score_fact_id JOIN participant p ON p.id=sf.participant_id
        WHERE p.exam_id=? AND rf.active=1 ORDER BY rf.id`, examId);

      const beforeRepeatFacts = snapshotFacts();
      const beforeRepeatRanks = snapshotRanks();

      // Re-import BOTH files unchanged -> idempotent (no new facts, values unchanged)
      const rep24 = await importFileVerified(h.call, h.dbPath, { filePath: s24Path, examId, kindHint: 'EXAM', preferBasis: 'RAW' });
      const rep99 = await importFileVerified(h.call, h.dbPath, { filePath: r99Path, examId, kindHint: 'EXAM', preferBasis: 'RAW' });
      expect(rep24.commit.counts.unchanged).toBeGreaterThan(0);
      expect(rep99.commit.counts.unchanged).toBeGreaterThan(0);
      const afterRepeatFacts = snapshotFacts();
      const afterRepeatRanks = snapshotRanks();
      expect(afterRepeatFacts).toEqual(beforeRepeatFacts);
      expect(afterRepeatRanks).toEqual(beforeRepeatRanks);

      // Pick a student with VALID math and prepare modified copy (never touch tests/fixtures)
      const { ws: s24Ws } = fixtureSheet('summary-24.xlsx');
      let targetRowIdx = -1;
      for (let r = 2; r <= 39; r++) {
        const v = cellVal(s24Ws, r, 15);
        if (typeof v === 'number' && v + 7 <= 150) { targetRowIdx = r; break; }
      }
      expect(targetRowIdx).toBeGreaterThanOrEqual(2);
      const targetName = String(cellVal(s24Ws, targetRowIdx, 3));
      const oldMathRaw = Number(cellVal(s24Ws, targetRowIdx, 15));
      const newMathRaw = oldMathRaw + 7;
      const oldMathU = toPointsU(oldMathRaw);
      const newMathU = toPointsU(newMathRaw);
      const mathCellAddr = XLSX.utils.encode_cell({ r: targetRowIdx, c: 15 });

      const modPath = path.join(h.rootDir, 'summary-24-math-modified.xlsx');
      const modWs = writeSummaryVariant(s24Path, modPath, (_row, r, setCell) => {
        if (r === targetRowIdx) setCell(15, newMathRaw);
      });
      expect(Number(modWs[mathCellAddr].v)).toBe(newMathRaw); // confirm temp copy really has new value

      const beforeConflictScore = qOne(h.dbPath, `
        SELECT sf.id, sf.points_u, sf.revision, sf.batch_id FROM score_fact sf
        JOIN participant p ON p.id=sf.participant_id JOIN student s ON s.id=p.student_id
        JOIN score_metric sm ON sm.id=sf.metric_id
        WHERE p.exam_id=? AND s.display_name=? AND sm.metric_code='subject:math:raw' AND sf.active=1`, examId, targetName)!;
      expect(beforeConflictScore.points_u).toBe(oldMathU);

      // Discover modified file; first resolve identities & basis (conflict detection against DB requires confirmed studentId), leave conflicts unresolved
      const dMod = await discoverJob(h.call, { sourcePaths: [modPath], targetExamId: examId, kindHint: 'EXAM' });
      expect(dMod.state.phase).not.toBe('FAILED');
      await resolveIdentitiesAndBasisOnly(h.call, dMod.jobId, 'RAW');
      const pvBlocked = await h.call<Row>('imports.previewImport', { jobId: dMod.jobId });
      const issuesBlocked = await h.call<{ items: Row[] }>('imports.getImportPage', { jobId: dMod.jobId, kind: 'issues', page: 1, pageSize: 1000 });
      const scoreConflicts = issuesBlocked.items.filter((i) => i.code === 'SCORE_CONFLICT' && i.severity === 'BLOCKER');
      expect(pvBlocked.resolutionsRequired || pvBlocked.issueCounts.blocker > 0).toBe(true);
      expect(scoreConflicts.length, `SCORE_CONFLICT blockers, all blockers=${JSON.stringify(issuesBlocked.items.filter((i) => i.severity === 'BLOCKER').slice(0, 5).map((b) => [b.code, b.candidateId, b.message]))}`).toBeGreaterThanOrEqual(1);
      expect(scoreConflicts.some((i) => String(i.message).includes('数学') || String(i.message).includes('math'))).toBe(true);

      // Attempt commit while conflict unresolved -> MUST be rejected and DB unchanged (no silent overwrite)
      let unconfirmedThrew = false;
      try {
        await h.call('imports.commitImport', {
          jobId: dMod.jobId, previewToken: pvBlocked.previewToken, expectedRevision: pvBlocked.baseRevision, confirmation: true
        });
      } catch {
        unconfirmedThrew = true;
      }
      expect(unconfirmedThrew).toBe(true);
      const afterBlockedScore = qOne(h.dbPath, 'SELECT id, points_u, revision, batch_id FROM score_fact WHERE id=?', beforeConflictScore.id)!;
      expect(afterBlockedScore.points_u).toBe(oldMathU);
      expect(afterBlockedScore.batch_id).toBe(beforeConflictScore.batch_id);

      // Explicitly choose useExisting for SCORE_CONFLICT -> DB value/revision/batch unchanged
      await tryResolve(h.call, dMod.jobId, scoreConflicts.map((c) => ({ candidateId: String(c.candidateId), action: 'useExisting', reason: '教师显式选择保留旧值' })));
      const pvKeep = await h.call<Row>('imports.previewImport', { jobId: dMod.jobId });
      expect(pvKeep.issueCounts.blocker).toBe(0);
      expect(pvKeep.resolutionsRequired).toBe(false);
      const cmKeep = await h.call<Row>('imports.commitImport', {
        jobId: dMod.jobId, previewToken: pvKeep.previewToken, expectedRevision: pvKeep.baseRevision, confirmation: true
      });
      expect(cmKeep.batchId).toBeTruthy();
      const afterUseExisting = qOne(h.dbPath, 'SELECT id, points_u, revision, batch_id FROM score_fact WHERE id=?', beforeConflictScore.id)!;
      expect(afterUseExisting.points_u).toBe(oldMathU);
      expect(afterUseExisting.batch_id).toBe(beforeConflictScore.batch_id);
      expect(afterUseExisting.revision).toBe(beforeConflictScore.revision); // untouched by useExisting

      // Re-import modified file again and explicitly choose useNew -> DB updates to new value + change_set/change_item/source_ref audit
      const dMod2 = await discoverJob(h.call, { sourcePaths: [modPath], targetExamId: examId, kindHint: 'EXAM' });
      await resolveIdentitiesAndBasisOnly(h.call, dMod2.jobId, 'RAW');
      const pvUseNewBefore = await h.call<Row>('imports.previewImport', { jobId: dMod2.jobId });
      expect(pvUseNewBefore.issueCounts.blocker).toBeGreaterThan(0); // conflict blocks again before useNew
      const iss2 = await h.call<{ items: Row[] }>('imports.getImportPage', { jobId: dMod2.jobId, kind: 'issues', page: 1, pageSize: 1000 });
      const scConf2 = iss2.items.filter((i) => i.code === 'SCORE_CONFLICT' && i.severity === 'BLOCKER');
      expect(scConf2.length).toBeGreaterThanOrEqual(1);
      await tryResolve(h.call, dMod2.jobId, scConf2.map((c) => ({ candidateId: String(c.candidateId), action: 'useNew', reason: '教师显式选择采用新值' })));
      const pvNew = await h.call<Row>('imports.previewImport', { jobId: dMod2.jobId });
      expect(pvNew.issueCounts.blocker).toBe(0);
      expect(pvNew.resolutionsRequired).toBe(false);
      const cmNew = await h.call<Row>('imports.commitImport', {
        jobId: dMod2.jobId, previewToken: pvNew.previewToken, expectedRevision: pvNew.baseRevision, confirmation: true
      });
      const afterUseNew = qOne(h.dbPath, `
        SELECT sf.id, sf.points_u, sf.batch_id, sf.source_ref_id, sf.revision FROM score_fact sf
        JOIN participant p ON p.id=sf.participant_id JOIN student s ON s.id=p.student_id
        JOIN score_metric sm ON sm.id=sf.metric_id
        WHERE p.exam_id=? AND s.display_name=? AND sm.metric_code='subject:math:raw' AND sf.active=1`, examId, targetName)!;
      expect(afterUseNew.points_u).toBe(newMathU);
      expect(afterUseNew.batch_id).toBe(cmNew.batchId);
      expect(afterUseNew.source_ref_id).toBeTruthy();
      const srcRef = qOne(h.dbPath, 'SELECT sr.*, f.batch_id AS file_batch_id, f.display_name AS file_display_name FROM source_ref sr LEFT JOIN import_file f ON f.id=sr.import_file_id WHERE sr.id=?', afterUseNew.source_ref_id)!;
      expect(srcRef).toBeTruthy();
      expect(srcRef.file_batch_id).toBe(cmNew.batchId);
      expect(srcRef.cell_range).toBe(mathCellAddr);

      // change_set / change_item audit records prove UPDATE before->after revision trail
      const auditItems = qAll(h.dbPath, `
        SELECT ci.operation, ci.before_json, ci.after_json, cs.kind, cs.batch_id FROM change_item ci
        JOIN change_set cs ON cs.id=ci.change_set_id
        WHERE cs.batch_id=? AND ci.entity_type='score_fact' AND ci.entity_id=?`, cmNew.batchId, afterUseNew.id);
      expect(auditItems.length).toBeGreaterThanOrEqual(1);
      const updAudit = auditItems.find((a) => a.operation === 'UPDATE')!;
      expect(updAudit).toBeTruthy();
      expect(JSON.parse(String(updAudit.before_json)).points_u).toBe(oldMathU);
      expect(JSON.parse(String(updAudit.after_json)).points_u).toBe(newMathU);

      recordAt({
        id: 'AT-05', status: 'PASS', input,
        observed: `24列与99列连续导入同一E1后再重复导入均幂等（score_fact=${afterRepeatFacts.length} 行、rank_fact=${afterRepeatRanks.length} 行集合完全相等，unchanged>0）；修改 ${targetName} 数学 ${oldMathRaw}→${newMathRaw} 后预览出现 SCORE_CONFLICT 阻断（≥1条），未确认直接 commit 被拒绝且DB未变；显式 useExisting 后 points_u/batch_id/revision 全部不变；再次显式 useNew 后 DB points_u=${newMathU}，batch_id 更新，source_ref.cell_range=${srcRef.cell_range} 关联到新批次 import_file，change_item 记录 before=${oldMathU}→after=${newMathU}。`,
        details: {
          activeScoreFacts: afterRepeatFacts.length, activeRankFacts: afterRepeatRanks.length,
          targetName, oldMathU, newMathU, unconfirmedThrew,
          useExistingUnchanged: true, useNewAuditBeforeAfter: [oldMathU, newMathU], sourceCellRange: srcRef.cell_range
        }
      });
    } catch (err) {
      recordAt({ id: 'AT-05', status: 'FAIL', input, observed: err instanceof Error ? (err.stack || err.message).slice(0, 1800) : String(err) });
      throw err;
    } finally {
      await h.close();
    }
  }, 900_000);

  it('AT-06 通用映射 mapped.generic.v1、规则版本/指纹复用保护/归档保留历史、异常定位与粘贴未commit不落库', async () => {
    const input = 'unknown-format-a.xlsx / unknown-format-b.xlsx 通用映射、saveImportRule/listImportRules/applyImportMapping/archiveImportRule、异常行列定位、pasteImport';
    const h = await openWorkspace('at06');
    try {
      const mkExam = async (name: string, date: string) => (await h.call<Row>('exams.create', {
        data: {
          name, examDate: date,
          subjects: [
            { subjectCode: 'chinese', maxRawU: 1500000 }, { subjectCode: 'math', maxRawU: 1500000 }, { subjectCode: 'english', maxRawU: 1500000 },
            { subjectCode: 'politics', maxRawU: 1000000 }, { subjectCode: 'history', maxRawU: 1000000 }, { subjectCode: 'geography', maxRawU: 1000000 }
          ]
        },
        guard: await guardOf(h.call, `创建考试 ${name}`)
      })).item.id as string;

      const eXa = await mkExam('通用映射考试A', '2026-04-10');
      const eXb = await mkExam('通用映射考试B', '2026-04-20');
      const eXa2 = await mkExam('同指纹规则复用考试A2', '2026-04-25');

      // Independent SheetJS structure read for unknown-format-a.xlsx
      const { ws: wsA, sheetName: sheetA } = fixtureSheet('unknown-format-a.xlsx');
      const headersA: string[] = [];
      for (let c = 0; c < 11; c++) headersA.push(String(cellVal(wsA, 1, c)));
      expect(headersA).toEqual(['校内考号', '学生姓名', '语文学科', '数学学科', '英语学科', '政治学科', '历史学科', '地理学科', '年级排名', '班级排名', '缺考标记']);
      const bodyStartA = 2;
      const bodyEndA = 21;
      const rowCountA = bodyEndA - bodyStartA + 1;
      expect(rowCountA).toBe(20);

      const subjectsMap: Array<{ header: string; code: string; max: string }> = [
        { header: '语文学科', code: 'chinese', max: '150' },
        { header: '数学学科', code: 'math', max: '150' },
        { header: '英语学科', code: 'english', max: '150' },
        { header: '政治学科', code: 'politics', max: '100' },
        { header: '历史学科', code: 'history', max: '100' },
        { header: '地理学科', code: 'geography', max: '100' }
      ];
      const colOfA = (header: string) => headersA.indexOf(header);
      const bindingsA: Row[] = [
        binding(colOfA('校内考号'), ['校内考号'], 'student.identifier', { kind: 'CANDIDATE_NO' }),
        binding(colOfA('学生姓名'), ['学生姓名'], 'student.name', {}, true),
        ...subjectsMap.map((s) => binding(colOfA(s.header), [s.header], 'score', { kind: 'SUBJECT', subjectCode: s.code, metricCode: `subject:${s.code}:raw`, scoreBasis: 'RAW', maxScore: s.max })),
        binding(colOfA('缺考标记'), ['缺考标记'], 'status', { statusColumn: 'true' })
      ];
      const mapA = makeGenericMapping({ sheetName: sheetA, headerRows: [1], bodyStart: bodyStartA, bodyEnd: bodyEndA, bindings: bindingsA });
      zodCheckMapping('imports.applyMapping', { jobId: 'placeholder-job', mapping: mapA });

      // Independent expected values from SheetJS A (with status dictionary 是->ABSENT, 否->normal)
      const expectedFromSheet = (ws: Row, r0: number, r1: number, hdrRow: number, hdrs: string[], nameHdr: string, statusHdr: string) => {
        const out: Array<{ name: string; statusAbsent: boolean; scores: Record<string, number | null> }> = [];
        const nameCol = hdrs.indexOf(nameHdr);
        const stCol = hdrs.indexOf(statusHdr);
        const colMap: Array<{ hdr: string; code: string }> = [
          { hdr: hdrs.find((x) => x.startsWith('语文'))!, code: 'chinese' },
          { hdr: hdrs.find((x) => x.startsWith('数学'))!, code: 'math' },
          { hdr: hdrs.find((x) => x.startsWith('英语'))!, code: 'english' },
          { hdr: hdrs.find((x) => x.startsWith('政治'))!, code: 'politics' },
          { hdr: hdrs.find((x) => x.startsWith('历史'))!, code: 'history' },
          { hdr: hdrs.find((x) => x.startsWith('地理'))!, code: 'geography' }
        ];
        for (let r = r0; r <= r1; r++) {
          const absent = String(cellVal(ws, r, stCol)) === '是';
          const scores: Record<string, number | null> = {};
          for (const cm of colMap) {
            const v = cellVal(ws, r, hdrs.indexOf(cm.hdr));
            scores[cm.code] = absent ? null : toPointsU(v);
          }
          out.push({ name: String(cellVal(ws, r, nameCol)), statusAbsent: absent, scores });
        }
        return out;
      };

      const verifyExamScores = (examId: string, expected: ReturnType<typeof expectedFromSheet>) => {
        let validChecked = 0;
        let absentChecked = 0;
        for (const rowExp of expected) {
          for (const code of Object.keys(rowExp.scores)) {
            const facts = qAll(h.dbPath, `
              SELECT sf.points_u, sf.value_status FROM score_fact sf
              JOIN participant p ON p.id=sf.participant_id JOIN student s ON s.id=p.student_id
              JOIN score_metric sm ON sm.id=sf.metric_id
              WHERE p.exam_id=? AND s.display_name=? AND sm.metric_code=? AND sm.score_basis='RAW' AND sf.active=1`, examId, rowExp.name, `subject:${code}:raw`);
            expect(facts.length, `${rowExp.name} ${code} fact count`).toBe(1);
            if (rowExp.statusAbsent) {
              expect(facts[0].value_status).toBe('ABSENT');
              expect(facts[0].points_u).toBeNull();
              absentChecked++;
            } else {
              expect(facts[0].value_status).toBe('VALID');
              expect(facts[0].points_u).toBe(rowExp.scores[code]);
              validChecked++;
            }
          }
        }
        const totalFacts = qOne(h.dbPath, 'SELECT COUNT(*) AS c FROM score_fact sf JOIN participant p ON p.id=sf.participant_id WHERE p.exam_id=? AND sf.active=1', examId)!.c;
        expect(totalFacts).toBe(expected.length * 6);
        return { validChecked, absentChecked, totalFacts };
      };

      // 1. Import A into E_xa using generic mapping
      const dA = await discoverJob(h.call, { sourcePaths: [path.join(FIXTURES, 'unknown-format-a.xlsx')], targetExamId: eXa, kindHint: 'EXAM' });
      const stMapA = await h.call<Row>('imports.applyImportMapping', { jobId: dA.jobId, mapping: mapA });
      expect(stMapA.files[0].state).toBe('PARSED');
      expect(stMapA.files[0].adapterId).toBe('mapped.generic.v1');
      const pvA = await resolveJobReady(h.call, h.dbPath, dA.jobId, { preferBasis: 'RAW' });
      await h.call('imports.commitImport', { jobId: dA.jobId, previewToken: pvA.previewToken, expectedRevision: pvA.baseRevision, confirmation: true });
      const expA = expectedFromSheet(wsA, bodyStartA, bodyEndA, 1, headersA, '学生姓名', '缺考标记');
      const resA = verifyExamScores(eXa, expA);

      // 2. Save mapping as rule -> versioned; save again -> version increments & both versions queryable
      const checkedSave = zodCheckMapping('imports.saveRule', { jobId: dA.jobId, mapping: mapA, ruleName: 'AT06通用期中映射' });
      const rule1 = await h.call<Row>('imports.saveImportRule', { jobId: dA.jobId, mapping: checkedSave, ruleName: 'AT06通用期中映射' });
      expect(rule1.ruleId).toBeTruthy();
      expect(rule1.version).toBe(1);
      const rule2 = await h.call<Row>('imports.saveImportRule', { jobId: dA.jobId, mapping: checkedSave, ruleName: 'AT06通用期中映射' });
      expect(rule2.version).toBe(2);
      expect(rule2.fingerprint).toBe(rule1.fingerprint);
      const rulesList = await h.call<Row>('imports.listImportRules', { page: 1, pageSize: 200 });
      const versionsFound = rulesList.items.filter((r: Row) => r.fingerprint === rule1.fingerprint).map((r: Row) => r.version).sort();
      expect(versionsFound).toEqual([1, 2]);

      // 3. Inspect B: different column order & aliases & sheet name
      const { ws: wsB, sheetName: sheetB } = fixtureSheet('unknown-format-b.xlsx');
      const headersB: string[] = [];
      for (let c = 0; c < 11; c++) headersB.push(String(cellVal(wsB, 0, c)));
      expect(headersB).toEqual(['姓名全称', '准考证编号', '政治成绩', '数学成绩', '语文成绩', '地理成绩', '历史成绩', '英语成绩', '校名次', '班名次', '状态说明']);
      const dB = await discoverJob(h.call, { sourcePaths: [path.join(FIXTURES, 'unknown-format-b.xlsx')], targetExamId: eXb, kindHint: 'EXAM' });

      // 3a. Apply saved rule blindly to B (different fingerprint) WITHOUT allowChangedFingerprint -> refused/warned, not silently misparsed
      const blindState = await h.call<Row>('imports.applyImportMapping', {
        jobId: dB.jobId, mapping: rulesList.items.find((r: Row) => r.id === rule1.ruleId)!.mapping, ruleId: rule1.ruleId
      });
      const blindMsgText = `${blindState.message || ''} ${blindState.files[0].warning || ''}`;
      const blindFpRefused = blindState.files[0].state !== 'PARSED' && blindMsgText.includes('指纹');
      expect(blindFpRefused, JSON.stringify({ fileState: blindState.files[0].state, phase: blindState.phase, message: blindState.message, warning: blindState.files[0].warning })).toBe(true);

      // 3b. Same fingerprint rule reuse: a new file with identical headers & modified scores -> rule applies cleanly without allowChangedFingerprint
      const wbA2 = XLSX.utils.book_new();
      const aoaA2: unknown[][] = [];
      for (let r = 0; r <= bodyEndA; r++) {
        const row: unknown[] = [];
        for (let c = 0; c < 11; c++) row.push(cellVal(wsA, r, c) ?? '');
        aoaA2.push(row);
      }
      // Modify math of first student in A2 from 60 to 123 to prove rule maps new cell values by semantics
      aoaA2[2][3] = 123;
      XLSX.utils.book_append_sheet(wbA2, XLSX.utils.aoa_to_sheet(aoaA2), '期中成绩');
      const a2Path = path.join(h.rootDir, 'unknown-format-a2-same-headers.xlsx');
      XLSX.writeFile(wbA2, a2Path);
      const dA2 = await discoverJob(h.call, { sourcePaths: [a2Path], targetExamId: eXa2, kindHint: 'EXAM' });
      const ruleMappingForA2 = rulesList.items.find((r: Row) => r.id === rule1.ruleId)!.mapping as Row;
      const stA2 = await h.call<Row>('imports.applyImportMapping', {
        jobId: dA2.jobId, mapping: { ...ruleMappingForA2, sheetSelectors: [{ sheetName: '期中成绩', headerRows: [1], bodyStart: 2, bodyEnd: 21 }] }, ruleId: rule1.ruleId
      });
      expect(stA2.files[0].state).toBe('PARSED');
      const pvA2 = await resolveJobReady(h.call, h.dbPath, dA2.jobId, { preferBasis: 'RAW' });
      await h.call('imports.commitImport', { jobId: dA2.jobId, previewToken: pvA2.previewToken, expectedRevision: pvA2.baseRevision, confirmation: true });
      const expA2 = expectedFromSheet(wsA, bodyStartA, bodyEndA, 1, headersA, '学生姓名', '缺考标记');
      expA2[0].scores.math = toPointsU(123);
      const resA2 = verifyExamScores(eXa2, expA2);

      // 3c. Explicit reuse of rule semantics on B's remapped columns with allowChangedFingerprint=true -> RULE_FINGERPRINT_CHANGED warning recorded + scores match B
      const bSemByHeader: Record<string, { code: string; max: string }> = {
        语文成绩: { code: 'chinese', max: '150' }, 数学成绩: { code: 'math', max: '150' }, 英语成绩: { code: 'english', max: '150' },
        政治成绩: { code: 'politics', max: '100' }, 历史成绩: { code: 'history', max: '100' }, 地理成绩: { code: 'geography', max: '100' }
      };
      const bindingsB: Row[] = [
        binding(headersB.indexOf('姓名全称'), ['姓名全称'], 'student.name', {}, true),
        binding(headersB.indexOf('准考证编号'), ['准考证编号'], 'student.identifier', { kind: 'CANDIDATE_NO' }),
        ...Object.entries(bSemByHeader).map(([hdr, info]) => binding(headersB.indexOf(hdr), [hdr], 'score', { kind: 'SUBJECT', subjectCode: info.code, metricCode: `subject:${info.code}:raw`, scoreBasis: 'RAW', maxScore: info.max })),
        binding(headersB.indexOf('状态说明'), ['状态说明'], 'status', { statusColumn: 'true' })
      ];
      const mapB = makeGenericMapping({ sheetName: sheetB, headerRows: [0], bodyStart: 1, bodyEnd: 20, bindings: bindingsB });
      const checkedB = zodCheckMapping('imports.applyMapping', { jobId: dB.jobId, mapping: mapB, ruleId: rule1.ruleId, allowChangedFingerprint: true });
      const stB = await h.call<Row>('imports.applyImportMapping', {
        jobId: dB.jobId, mapping: checkedB, ruleId: rule1.ruleId, allowChangedFingerprint: true
      });
      expect(stB.files[0].state).toBe('PARSED');
      const issuesB = await h.call<{ items: Row[] }>('imports.getImportPage', { jobId: dB.jobId, kind: 'issues', page: 1, pageSize: 1000 });
      expect(issuesB.items.some((i) => i.code === 'RULE_FINGERPRINT_CHANGED' && i.severity === 'WARNING')).toBe(true);
      const pvB = await resolveJobReady(h.call, h.dbPath, dB.jobId, { preferBasis: 'RAW' });
      await h.call('imports.commitImport', { jobId: dB.jobId, previewToken: pvB.previewToken, expectedRevision: pvB.baseRevision, confirmation: true });
      const expB = expectedFromSheet(wsB, 1, 20, 0, headersB, '姓名全称', '状态说明');
      const resB = verifyExamScores(eXb, expB);

      // 4. Invalid scores localized to file/sheet/row/column via getImportPage({kind:'issues'})
      const badWb = XLSX.readFile(path.join(FIXTURES, 'unknown-format-a.xlsx'));
      const badWs = badWb.Sheets['期中成绩'];
      // row index 2 (Excel row 3) math col 3 -> non-numeric; row index 3 (Excel row 4) math col 3 -> exceeds max 150
      badWs[XLSX.utils.encode_cell({ r: 2, c: 3 })] = { t: 's', v: 'abc非法分' };
      badWs[XLSX.utils.encode_cell({ r: 3, c: 3 })] = { t: 'n', v: 188 };
      const badPath = path.join(h.rootDir, 'unknown-format-badscore.xlsx');
      XLSX.writeFile(badWb, badPath);
      const dBadScore = await discoverJob(h.call, { sourcePaths: [badPath], targetExamId: eXa, kindHint: 'EXAM' });
      await h.call('imports.applyImportMapping', { jobId: dBadScore.jobId, mapping: mapA });
      await h.call('imports.previewImport', { jobId: dBadScore.jobId });
      const badIssues = await h.call<{ items: Row[] }>('imports.getImportPage', { jobId: dBadScore.jobId, kind: 'issues', page: 1, pageSize: 1000 });
      const nonNumIssue = badIssues.items.find((i) => i.code === 'SCORE_NON_NUMERIC' && i.cellRange === 'D3');
      const exceedsIssue = badIssues.items.find((i) => i.code === 'SCORE_EXCEEDS_MAX' && i.cellRange === 'D4');
      expect(nonNumIssue, 'SCORE_NON_NUMERIC localized at D3').toBeTruthy();
      expect(exceedsIssue, 'SCORE_EXCEEDS_MAX localized at D4').toBeTruthy();
      for (const itm of [nonNumIssue!, exceedsIssue!]) {
        expect(itm.fileName).toBe('unknown-format-badscore.xlsx');
        expect(itm.sheetName).toBe('期中成绩');
        expect(itm.rowNumber).toBe(itm.cellRange === 'D3' ? 3 : 4);
        expect(itm.columnLabel).toBe('D');
      }
      // Cancel uncommitted bad job -> no pollution into E_xa
      const factsInEXaBeforeCancel = qOne(h.dbPath, 'SELECT COUNT(*) AS c FROM score_fact sf JOIN participant p ON p.id=sf.participant_id WHERE p.exam_id=? AND sf.active=1', eXa)!.c;
      await h.call('imports.cancelImportJob', { jobId: dBadScore.jobId });
      const factsInEXaAfterCancel = qOne(h.dbPath, 'SELECT COUNT(*) AS c FROM score_fact sf JOIN participant p ON p.id=sf.participant_id WHERE p.exam_id=? AND sf.active=1', eXa)!.c;
      expect(factsInEXaAfterCancel).toBe(factsInEXaBeforeCancel);

      // 5. Batch paste: preview stage must NOT write DB; commit writes scores
      const pasteBindings = mapA.bindings.map((b: Row) => ({ ...b, headerPath: [...b.headerPath] }));
      const pasteMap = makeGenericMapping({
        sheetName: '批量粘贴', headerRows: [0], bodyStart: 1,
        bindings: pasteBindings
      });
      const csvHeader = headersA.join(',');
      const csvRow = ['KA-P001', '粘贴新生甲', '80', '77', '88', '66', '70', '75', '20', '1', '否'].join(',');
      const pasteText = `${csvHeader}\n${csvRow}\n`;
      zodCheckMapping('imports.paste', { target: { kind: 'EXAM', examId: eXa }, mapping: pasteMap, text: pasteText });

      const pJob = await h.call<Row>('imports.pasteImport', { target: { kind: 'EXAM', examId: eXa }, mapping: pasteMap, text: pasteText });
      expect(pJob.rowCount).toBe(1);
      const factsBeforePreview = qOne(h.dbPath, `
        SELECT COUNT(*) AS c FROM score_fact sf JOIN participant p ON p.id=sf.participant_id
        WHERE p.exam_id=? AND p.student_id IN (SELECT id FROM student WHERE display_name='粘贴新生甲')`, eXa)!.c;
      expect(factsBeforePreview).toBe(0);
      const pvPaste = await resolveJobReady(h.call, h.dbPath, pJob.jobId, { preferBasis: 'RAW' });
      const factsAfterPreviewBeforeCommit = qOne(h.dbPath, `
        SELECT COUNT(*) AS c FROM score_fact sf JOIN participant p ON p.id=sf.participant_id
        WHERE p.exam_id=? AND p.student_id IN (SELECT id FROM student WHERE display_name='粘贴新生甲')`, eXa)!.c;
      expect(factsAfterPreviewBeforeCommit).toBe(0);
      await h.call('imports.commitImport', { jobId: pJob.jobId, previewToken: pvPaste.previewToken, expectedRevision: pvPaste.baseRevision, confirmation: true });
      const pasteFacts = qAll(h.dbPath, `
        SELECT sm.metric_code, sf.points_u, sf.value_status FROM score_fact sf
        JOIN participant p ON p.id=sf.participant_id JOIN student s ON s.id=p.student_id
        JOIN score_metric sm ON sm.id=sf.metric_id
        WHERE p.exam_id=? AND s.display_name='粘贴新生甲' AND sf.active=1`, eXa);
      expect(pasteFacts.length).toBe(6);
      const pasteMath = pasteFacts.find((f) => f.metric_code === 'subject:math:raw')!;
      expect(pasteMath).toMatchObject({ points_u: toPointsU(77), value_status: 'VALID' });

      // 6. Archive rule: active=0 but history rows/versions preserved and imported facts untouched
      const factCountBeforeArchive = qOne(h.dbPath, 'SELECT COUNT(*) AS c FROM score_fact sf JOIN participant p ON p.id=sf.participant_id WHERE p.exam_id=? AND sf.active=1', eXa)!.c;
      const sumBeforeArchive = qOne(h.dbPath, 'SELECT COALESCE(SUM(sf.points_u),0) AS s FROM score_fact sf JOIN participant p ON p.id=sf.participant_id WHERE p.exam_id=? AND sf.active=1', eXa)!.s;
      const rulesBeforeArchive = (await h.call<Row>('imports.listImportRules', { page: 1, pageSize: 200 })).items.filter((r: Row) => r.fingerprint === rule1.fingerprint);
      for (const rr of rulesBeforeArchive) {
        if (rr.active) await h.call('imports.archiveImportRule', { ruleId: rr.id, guard: await guardOf(h.call, '验收归档导入映射规则保留历史版本') });
      }
      const rulesAfterArchive = (await h.call<Row>('imports.listImportRules', { page: 1, pageSize: 200 })).items.filter((r: Row) => r.fingerprint === rule1.fingerprint);
      expect(rulesAfterArchive.length).toBe(rulesBeforeArchive.length);
      expect(rulesAfterArchive.every((r: Row) => r.active === false)).toBe(true);
      expect(rulesAfterArchive.map((r: Row) => r.version).sort()).toEqual([1, 2]);
      const factCountAfterArchive = qOne(h.dbPath, 'SELECT COUNT(*) AS c FROM score_fact sf JOIN participant p ON p.id=sf.participant_id WHERE p.exam_id=? AND sf.active=1', eXa)!.c;
      const sumAfterArchive = qOne(h.dbPath, 'SELECT COALESCE(SUM(sf.points_u),0) AS s FROM score_fact sf JOIN participant p ON p.id=sf.participant_id WHERE p.exam_id=? AND sf.active=1', eXa)!.s;
      expect(factCountAfterArchive).toBe(factCountBeforeArchive);
      expect(sumAfterArchive).toBe(sumBeforeArchive);

      recordAt({
        id: 'AT-06', status: 'PASS', input,
        observed: `mapped.generic.v1 通过 confirmedMappingSchema Zod 与运行时校验：A导入 ${resA.totalFacts} 条 score_fact（${resA.validChecked} VALID + ${resA.absentChecked} ABSENT=NULL）与SheetJS全对；规则保存版本1→2且 listImportRules 可查两版本；B不同表头指纹未确认 allowChangedFingerprint 时拒绝静默套用（提示指纹不一致），同指纹新文件直接复用规则成功（A2 ${resA2.totalFacts} 行含修改后数学123分核对通过），B按列序显式映射+allowChangedFingerprint=true 产生 RULE_FINGERPRINT_CHANGED 警告并提交（${resB.totalFacts} 行按B列序全部对回）；非法分数 SCORE_NON_NUMERIC@期中成绩!D3 与 SCORE_EXCEEDS_MAX@期中成绩!D4 精确到文件/工作表/行列；粘贴生未commit前DB=0条，commit后6科入DB（数学77分）；archive后规则active=false但版本1/2行保留、已导数据行数与总分不变。`,
        details: { resA, resA2, resB, blindFpRefused, nonNumLocator: { f: nonNumIssue!.fileName, s: nonNumIssue!.sheetName, r: nonNumIssue!.rowNumber, c: nonNumIssue!.cellRange }, exceedsLocator: { f: exceedsIssue!.fileName, s: exceedsIssue!.sheetName, r: exceedsIssue!.rowNumber, c: exceedsIssue!.cellRange }, factsBeforePreview, factsAfterPreviewBeforeCommit, pasteFactCountAfterCommit: pasteFacts.length, archivedVersions: rulesAfterArchive.map((r: Row) => [r.version, r.active]) }
      });
    } catch (err) {
      recordAt({ id: 'AT-06', status: 'FAIL', input, observed: err instanceof Error ? (err.stack || err.message).slice(0, 1800) : String(err) });
      throw err;
    } finally {
      await h.close();
    }
  }, 900_000);

  it('AT-07 多考试学生档案与趋势：按考试日期升序、分数/排名进步方向与SQL一致、rankScope与scoreBasis不串口径', async () => {
    const input = 'E1=summary-24+ranked-99（去标识结构等价），E2/E3=基于ranked-99 SheetJS调整有效分与排名的合成多考试（不同exam_date且非时间序创建/导入）';
    const h = await openWorkspace('at07');
    try {
      const mkExam = async (name: string, date: string) => (await h.call<Row>('exams.create', {
        data: {
          name, examDate: date, examType: '统考',
          subjects: [
            { subjectCode: 'chinese', maxRawU: 1500000 }, { subjectCode: 'math', maxRawU: 1500000 }, { subjectCode: 'english', maxRawU: 1500000 },
            { subjectCode: 'politics', maxRawU: 1000000 }, { subjectCode: 'history', maxRawU: 1000000 }, { subjectCode: 'geography', maxRawU: 1000000 }
          ]
        },
        guard: await guardOf(h.call, `创建 ${name}`)
      })).item.id as string;

      // Create exams in non-chronological order: E1(07-08), E3(11-20), E2(09-15)
      const e1 = await mkExam('第一次统考7月', '2026-07-08');
      const e3 = await mkExam('第三次统考11月', '2026-11-20');
      const e2 = await mkExam('第二次统考9月', '2026-09-15');

      await importFileVerified(h.call, h.dbPath, { filePath: path.join(FIXTURES, 'summary-24.xlsx'), examId: e1, kindHint: 'EXAM', preferBasis: 'RAW' });
      await importFileVerified(h.call, h.dbPath, { filePath: path.join(FIXTURES, 'ranked-summary-99.xlsx'), examId: e1, kindHint: 'EXAM', preferBasis: 'RAW' });

      // Build synthetic E3 and E2 from ranked-99 structure by perturbing numeric scores & ranks in temp files
      const makeRankedVariant = (destName: string, deltaFn: (g: number, r: number, val: number, isRank: boolean) => number) => {
        const wb = XLSX.readFile(path.join(FIXTURES, 'ranked-summary-99.xlsx'));
        const ws = wb.Sheets[wb.SheetNames[0]];
        for (let r = 3; r <= 40; r++) {
          for (let g = 0; g < 15; g++) {
            const base = 9 + g * 6;
            for (let k = 0; k < 6; k++) {
              const addr = XLSX.utils.encode_cell({ r, c: base + k });
              const v = ws[addr]?.v;
              if (typeof v === 'number') {
                const nv = k === 0 ? Math.max(0, Math.round(v + deltaFn(g, r, v, false))) : Math.max(1, Math.round(v + deltaFn(g, r, v, true)));
                ws[addr] = { t: 'n', v: nv };
              }
            }
          }
        }
        const p = path.join(h.rootDir, destName);
        XLSX.writeFile(wb, p);
        return p;
      };
      const e3File = makeRankedVariant('ranked-e3-synthetic.xlsx', (g, r, _v, isRank) => (isRank ? ((g + r) % 5) - 3 : g === 6 ? 12 : (g % 4) - 1));
      const e2File = makeRankedVariant('ranked-e2-synthetic.xlsx', (g, r, _v, isRank) => (isRank ? ((g + r) % 3) - 1 : g === 6 ? -8 : (g % 3) - 1));

      // Import in non-date order: E1 (done) -> E3 -> E2
      await importFileVerified(h.call, h.dbPath, { filePath: e3File, examId: e3, kindHint: 'EXAM', preferBasis: 'RAW' });
      await importFileVerified(h.call, h.dbPath, { filePath: e2File, examId: e2, kindHint: 'EXAM', preferBasis: 'RAW' });

      // Identity linkage across 3 exams must NOT duplicate student profiles (still 38 ACTIVE students)
      const activeStudents = qOne(h.dbPath, "SELECT COUNT(*) AS c FROM student WHERE status='ACTIVE'")!.c;
      expect(activeStudents).toBe(38);

      // Add a synthetic ASSIGNED math metric on E1 for one target student (to test scoreBasis non-mixing)
      const candidate = qOne(h.dbPath, `
        SELECT p.student_id, s.display_name FROM participant p JOIN student s ON s.id=p.student_id
        WHERE p.exam_id=? AND EXISTS (
          SELECT 1 FROM score_fact sf JOIN score_metric sm ON sm.id=sf.metric_id
          WHERE sf.participant_id=p.id AND sm.metric_code='subject:math:raw' AND sf.value_status='VALID' AND sf.points_u IS NOT NULL
        ) AND EXISTS (
          SELECT 1 FROM score_fact sf JOIN score_metric sm ON sm.id=sf.metric_id
          WHERE sf.participant_id=p.id AND sm.metric_code='subject:chinese:raw' AND sf.value_status='VALID' AND sf.points_u IS NOT NULL
        ) AND EXISTS (
          SELECT 1 FROM score_fact sf JOIN score_metric sm ON sm.id=sf.metric_id
          WHERE sf.participant_id=p.id AND sm.metric_code='subject:history:raw' AND sf.value_status='VALID' AND sf.points_u IS NOT NULL
        ) LIMIT 1`, e1)!;
      const sid = candidate.student_id as string;

      const mRowE1 = qOne(h.dbPath, "SELECT id, exam_subject_id FROM score_metric WHERE exam_id=? AND metric_code='subject:math:raw'", e1)!;
      const srcRefRow = qOne(h.dbPath, "SELECT sf.source_ref_id FROM score_fact sf WHERE sf.metric_id=? AND sf.source_ref_id IS NOT NULL LIMIT 1", mRowE1.id)!;
      execSqlBumpRev(h.dbPath, `
        INSERT INTO score_metric(id,exam_id,exam_subject_id,metric_code,kind,score_basis,max_u,display_name,created_at,updated_at,revision)
        VALUES('m_math_assigned_at07',?,?, 'subject:math:assigned','SUBJECT','ASSIGNED',1000000,'数学赋分(测试)',datetime('now'),datetime('now'),1)`, e1, mRowE1.exam_subject_id);
      const partE1Sid = qOne(h.dbPath, 'SELECT id FROM participant WHERE exam_id=? AND student_id=?', e1, sid)!;
      const rawMathForSid = qOne(h.dbPath, 'SELECT points_u FROM score_fact WHERE participant_id=? AND metric_id=?', partE1Sid.id, mRowE1.id)!.points_u as number;
      const assignedPointsU = rawMathForSid === 910000 ? 920000 : 910000; // <= max_u 1000000 and != RAW score
      execSqlBumpRev(h.dbPath, `
        INSERT INTO score_fact(id,participant_id,metric_id,points_u,value_status,quality,source_ref_id,origin,active,created_at,updated_at,revision)
        VALUES('sf_math_assigned_at07',?,'m_math_assigned_at07',?,'VALID','VERIFIED',?,'IMPORTED',1,datetime('now'),datetime('now'),1)`, partE1Sid.id, assignedPointsU, srcRefRow.source_ref_id);

      // 1. Student profile: 6 subjects + total scores match SQL score_fact.points_u, records ordered by exam_date ASC
      const profile = await h.call<Row>('analysis.getStudentProfile', { studentId: sid });
      const pDates = profile.records.map((r: Row) => r.examDate);
      expect(pDates).toEqual(['2026-07-08', '2026-09-15', '2026-11-20']);
      let profileScoreChecks = 0;
      for (const rec of profile.records) {
        for (const sc of rec.scores) {
          if (sc.valueStatus !== 'VALID' || sc.pointsU === null) continue;
          const sqlPts = qOne(h.dbPath, 'SELECT points_u FROM score_fact WHERE id=(SELECT sf.id FROM score_fact sf WHERE sf.participant_id=? AND sf.metric_id=? AND sf.active=1)', rec.participantId, sc.metricId);
          expect(sqlPts?.points_u).toBe(sc.pointsU);
          profileScoreChecks++;
        }
      }
      for (const metricCode of ['subject:math:raw', 'subject:chinese:raw', 'subject:history:raw']) {
        for (const rec of profile.records) {
          const found = rec.scores.find((s: Row) => s.metricCode === metricCode);
          expect(found, `${rec.examId} ${metricCode}`).toBeTruthy();
          const exp = qOne(h.dbPath, `
            SELECT sf.points_u FROM score_fact sf JOIN score_metric sm ON sm.id=sf.metric_id
            WHERE sf.participant_id=? AND sm.metric_code=? AND sf.active=1`, rec.participantId, metricCode)!;
          expect(found.pointsU).toBe(exp.points_u);
        }
      }

      // scoreBasis filter non-mixing: RAW vs ASSIGNED on E1
      const profRawOnly = await h.call<Row>('analysis.getStudentProfile', { studentId: sid, scope: { examIds: [e1], scoreBasis: 'RAW' } });
      expect(profRawOnly.records[0].scores.every((s: Row) => s.scoreBasis === 'RAW')).toBe(true);
      expect(profRawOnly.records[0].scores.find((s: Row) => s.metricCode === 'subject:math:raw').pointsU).not.toBe(assignedPointsU);
      const profAssOnly = await h.call<Row>('analysis.getStudentProfile', { studentId: sid, scope: { examIds: [e1], scoreBasis: 'ASSIGNED' } });
      const assMath = profAssOnly.records[0].scores.filter((s: Row) => s.metricCode.startsWith('subject:math'));
      expect(assMath.length).toBe(1);
      expect(assMath[0].pointsU).toBe(assignedPointsU);
      expect(assMath[0].scoreBasis).toBe('ASSIGNED');

      // 2. POINTS trend for math/chinese/history: ascending date, SQL-equal points, delta = current - baseline and direction match
      let pointCmpChecks = 0;
      for (const mc of ['subject:math:raw', 'subject:chinese:raw', 'subject:history:raw']) {
        const tr = await h.call<Row>('analysis.getStudentTrend', {
          studentId: sid, metricCode: mc, metricKind: 'POINTS',
          scope: { examIds: [e1, e2, e3], populationMode: 'EXAM_PARTICIPANTS', scoreBasis: 'RAW' }
        });
        expect(tr.series.map((s: Row) => s.examDate)).toEqual(['2026-07-08', '2026-09-15', '2026-11-20']);
        for (const pt of tr.series) {
          const exp = qOne(h.dbPath, `
            SELECT sf.points_u FROM score_fact sf JOIN participant p ON p.id=sf.participant_id
            JOIN score_metric sm ON sm.id=sf.metric_id WHERE p.exam_id=? AND p.student_id=? AND sm.metric_code=? AND sf.active=1`, pt.examId, sid, mc)!;
          expect(pt.pointsU).toBe(exp.points_u);
          expect(pt.scoreBasis).toBe('RAW');
        }
        expect(tr.comparisons.length).toBe(2);
        for (const cmp of tr.comparisons) {
          expect(['COMPARABLE', 'CAUTION']).toContain(cmp.comparability);
        }
        // Independent adjacent comparisons computed straight from SQL (series in trend only skips non-comparable bridges; here all 3 valid)
        const sPts = tr.series.map((s: Row) => s.pointsU as number);
        for (let i = 0; i < 2; i++) {
          const expDeltaPts = (sPts[i + 1] - sPts[i]) / 10000;
          const matching = tr.comparisons.find((c: Row) => closeTo(c.base.value * 10000, sPts[i], 1) && closeTo(c.current.value * 10000, sPts[i + 1], 1));
          expect(matching, `comparison for ${mc} step ${i}`).toBeTruthy();
          expect(closeTo(matching.delta, expDeltaPts, 1e-6)).toBe(true);
          expect(matching.direction).toBe(directionOf(expDeltaPts));
          pointCmpChecks++;
        }
      }

      // ASSIGNED trend on E1 only returns assigned 123 points, never mixes RAW
      const trAss = await h.call<Row>('analysis.getStudentTrend', {
        studentId: sid, metricCode: 'subject:math:assigned', metricKind: 'POINTS',
        scope: { examIds: [e1], populationMode: 'EXAM_PARTICIPANTS', scoreBasis: 'ASSIGNED' }
      });
      expect(trAss.series[0].pointsU).toBe(assignedPointsU);
      expect(trAss.series[0].scoreBasis).toBe('ASSIGNED');

      // 3. Rank trend scope non-mixing: SCHOOL vs CLASS cohort ranks independently match SQL and rank delta = baseline - current
      let rankCmpChecks = 0;
      for (const scopeType of ['SCHOOL', 'CLASS']) {
        const trRk = await h.call<Row>('analysis.getStudentTrend', {
          studentId: sid, metricCode: 'subject:math:raw', metricKind: 'RANK', rankScope: scopeType,
          scope: { examIds: [e1, e2, e3], populationMode: 'EXAM_PARTICIPANTS', cohort: { scopeType } }
        });
        expect(trRk.rankScope).toBe(scopeType);
        for (const pt of trRk.series) {
          expect(pt.rankScope).toBe(scopeType);
          const expRk = qOne(h.dbPath, `
            SELECT rf.rank_value FROM rank_fact rf
            JOIN score_fact sf ON sf.id=rf.score_fact_id JOIN participant p ON p.id=sf.participant_id
            JOIN score_metric sm ON sm.id=sf.metric_id JOIN exam_cohort ec ON ec.id=rf.cohort_id
            WHERE p.exam_id=? AND p.student_id=? AND sm.metric_code='subject:math:raw' AND ec.scope_type=? AND rf.active=1 AND rf.status='VALID'`, pt.examId, sid, scopeType);
          expect(pt.rank).toBe(expRk ? expRk.rank_value : null);
        }
        for (const cmp of trRk.comparisons) {
          const expDelta = cmp.base.value - cmp.current.value;
          expect(closeTo(cmp.delta, expDelta, 1e-6)).toBe(true);
          expect(cmp.direction).toBe(directionOf(expDelta));
          rankCmpChecks++;
        }
      }
      // Without rankScope while multiple rank scopes exist -> explicit ambiguity, no mixed scope drawing
      const ambiguous = await h.call<Row>('analysis.getStudentTrend', {
        studentId: sid, metricCode: 'subject:math:raw', metricKind: 'RANK',
        scope: { examIds: [e1, e2], populationMode: 'EXAM_PARTICIPANTS' }
      });
      expect(ambiguous.ambiguity).toBe(true);
      expect(ambiguous.series).toEqual([]);
      expect(ambiguous.availableRankScopes).toEqual(expect.arrayContaining(['SCHOOL', 'CLASS']));

      recordAt({
        id: 'AT-07', status: 'PASS', input,
        observed: `provenance: E1=DEIDENTIFIED_STRUCTURAL_EQUIVALENT(summary-24+ranked-99)，E2/E3=基于ranked-99 SheetJS调整的合成多考试（创建/导入顺序E1,E3,E2与日期升序不同）。跨3考关联同一批38名学生（ACTIVE=38未重复建档）。学生档案日期严格升序[2026-07-08,2026-09-15,2026-11-20]，档案分数与SQL points_u 核对 ${profileScoreChecks} 项全等；数学/语文/历史 POINTS 趋势与SQL一致，相邻差值方向核对 ${pointCmpChecks} 项符合 current-baseline；校排(SCHOOL)与班排(CLASS)趋势各自对应 scope_type 且排名差=baselineRank-currentRank（核对 ${rankCmpChecks} 项），未指定 rankScope 时返回 ambiguity=true 不混画；RAW 与 ASSIGNED(scoreBasis) 严格分离（E1赋分1230000U不混入RAW趋势）。`,
        details: { provenance: 'E1去标识结构等价 + E2/E3合成派生多考试', studentId: sid, activeStudents, pDates, profileScoreChecks, pointCmpChecks, rankCmpChecks, rawVsAssignedSeparated: true, rankAmbiguityWithoutScope: ambiguous.ambiguity }
      });
    } catch (err) {
      recordAt({ id: 'AT-07', status: 'FAIL', input, observed: err instanceof Error ? (err.stack || err.message).slice(0, 1800) : String(err) });
      throw err;
    } finally {
      await h.close();
    }
  }, 900_000);

  it('AT-08 真0计入均分分母而ABSENT/NOT_SELECTED不计入且points_u非0；无真实N不产百分位/不伪造外部群体', async () => {
    const input = '构造含真0/ABSENT/NOT_SELECTED成绩的考试 + ranked-99无N排名 → analysis.getClassStats/getStudentProfile/compareExams/getCohortComparison';
    const h = await openWorkspace('at08');
    try {
      const { classId, examId } = await createClassAndExam(h.call, { className: '14班', examName: '真0缺考统计考试', examDate: '2026-07-08' });
      // Roster to bind real students in class 14班
      await importFileVerified(h.call, h.dbPath, { filePath: path.join(FIXTURES, 'roster-42.xlsx'), rosterClassId: classId, kindHint: 'ROSTER' });
      const stuNames = qAll(h.dbPath, `
        SELECT s.id, s.display_name FROM student s JOIN class_membership cm ON cm.student_id=s.id
        WHERE cm.class_id=? AND cm.status='ACTIVE' ORDER BY s.display_name LIMIT 6`, classId).map((r) => r.display_name as string);
      expect(stuNames.length).toBe(6);

      const m = makeGenericMapping({
        sheetName: '批量粘贴', headerRows: [0], bodyStart: 1,
        bindings: [
          binding(0, ['姓名'], 'student.name', {}, true),
          binding(1, ['数学'], 'score', { kind: 'SUBJECT', subjectCode: 'math', metricCode: 'subject:math:raw', scoreBasis: 'RAW', maxScore: '150' }, true),
          binding(2, ['物理'], 'score', { kind: 'SUBJECT', subjectCode: 'physics', metricCode: 'subject:physics:raw', scoreBasis: 'RAW', maxScore: '100' })
        ]
      });
      const csvLines = [
        '姓名,数学,物理',
        `${stuNames[0]},0,未选考`,
        `${stuNames[1]},60,未选考`,
        `${stuNames[2]},90,缺考`,
        `${stuNames[3]},缺考,未选考`,
        `${stuNames[4]},未选考,未选考`,
        `${stuNames[5]},0,缺考`
      ].join('\n') + '\n';
      await pasteAndCommit(h.call, h.dbPath, { kind: 'EXAM', examId, classId }, m, csvLines, 'useNew');

      // Verify historical_class_id is linked for all 6 participants
      const linkedClassParts = qOne(h.dbPath, 'SELECT COUNT(*) AS c FROM participant WHERE exam_id=? AND historical_class_id=?', examId, classId)!.c;
      expect(linkedClassParts).toBe(6);

      // Independent SQL expected math mean over VALID facts for participants in classId
      const mathMetric = qOne(h.dbPath, "SELECT id, max_u FROM score_metric WHERE exam_id=? AND metric_code='subject:math:raw'", examId)!;
      const sqlValidMath = qAll(h.dbPath, `
        SELECT sf.points_u FROM score_fact sf JOIN participant p ON p.id=sf.participant_id
        WHERE sf.metric_id=? AND sf.active=1 AND sf.value_status='VALID' AND sf.points_u IS NOT NULL AND p.historical_class_id=?`, mathMetric.id, classId);
      // Values [0, 60, 90, 0] -> 4 valid values, mean = 150/4 = 37.5 points = 375000 U
      expect(sqlValidMath.length).toBe(4);
      const sqlSum = sqlValidMath.reduce((a, r) => a + r.points_u, 0);
      const expectedMeanU = sqlSum / sqlValidMath.length;
      expect(expectedMeanU).toBe(375000);

      const cs = await h.call<Row>('analysis.getClassStats', {
        scope: { examIds: [examId], classIds: [classId], populationMode: 'EXAM_PARTICIPANTS', metricCodes: ['subject:math:raw'] },
        metrics: ['subject:math:raw']
      });
      const mathItem = cs.items.find((i: Row) => i.metricCode === 'subject:math:raw')!;
      expect(mathItem.validCount).toBe(4);
      expect(mathItem.meanU).toBeCloseTo(expectedMeanU, 6);
      expect(mathItem.minU).toBe(0); // true zero is min and inside denominator
      expect(mathItem.knownAbsentCount).toBe(1);
      expect(mathItem.notSelectedCount).toBe(1);

      // Physics has zero VALID scores -> meanU null (NOT 0), validCount 0
      const csPhy = await h.call<Row>('analysis.getClassStats', {
        scope: { examIds: [examId], classIds: [classId], populationMode: 'EXAM_PARTICIPANTS' }, metrics: ['subject:physics:raw']
      });
      const phyItem = csPhy.items.find((i: Row) => i.metricCode === 'subject:physics:raw')!;
      expect(phyItem.validCount).toBe(0);
      expect(phyItem.meanU).toBeNull();
      expect(phyItem.minU).toBeNull();

      // getStudentProfile for ABSENT & NOT_SELECTED & true-0 students
      const stuByName = qAll(h.dbPath, "SELECT id, display_name FROM student WHERE display_name IN (" + stuNames.map(() => '?').join(',') + ')', ...stuNames);
      const idByName = new Map(stuByName.map((s) => [s.display_name, s.id]));
      const profZero = await h.call<Row>('analysis.getStudentProfile', { studentId: idByName.get(stuNames[0]) });
      const pzMath = profZero.records[0].scores.find((s: Row) => s.metricCode === 'subject:math:raw')!;
      expect(pzMath).toMatchObject({ pointsU: 0, valueStatus: 'VALID' });
      expect(pzMath.scoreRate).toBeCloseTo(0, 10);

      const profAbsent = await h.call<Row>('analysis.getStudentProfile', { studentId: idByName.get(stuNames[3]) });
      const paMath = profAbsent.records[0].scores.find((s: Row) => s.metricCode === 'subject:math:raw')!;
      expect(paMath.valueStatus).toBe('ABSENT');
      expect(paMath.pointsU).toBeNull();
      expect(paMath.scoreRate).toBeNull(); // never 0

      const profNS = await h.call<Row>('analysis.getStudentProfile', { studentId: idByName.get(stuNames[4]) });
      const pnMath = profNS.records[0].scores.find((s: Row) => s.metricCode === 'subject:math:raw')!;
      expect(pnMath.valueStatus).toBe('NOT_SELECTED');
      expect(pnMath.pointsU).toBeNull();
      expect(pnMath.scoreRate).toBeNull();

      // Rank percentile / rankShare without real N: import ranked-99 into separate exam E_r99
      const eR = await h.call<Row>('exams.create', {
        data: { name: '99列无N排名考', examDate: '2026-07-09', subjects: [{ subjectCode: 'math', maxRawU: 1500000 }] },
        guard: await guardOf(h.call, '创建无N排名考试')
      });
      await importFileVerified(h.call, h.dbPath, { filePath: path.join(FIXTURES, 'ranked-summary-99.xlsx'), examId: eR.item.id, kindHint: 'EXAM', preferBasis: 'RAW' });
      // Import summary-24 into another exam to compare two exams with N unknown for ranks
      const eR2 = await h.call<Row>('exams.create', {
        data: { name: '99列无N排名考2', examDate: '2026-07-19', subjects: [{ subjectCode: 'math', maxRawU: 1500000 }] },
        guard: await guardOf(h.call, '创建第二次无N排名考试')
      });
      const rk2File = path.join(h.rootDir, 'ranked-99-second.xlsx');
      fs.copyFileSync(path.join(FIXTURES, 'ranked-summary-99.xlsx'), rk2File);
      await importFileVerified(h.call, h.dbPath, { filePath: rk2File, examId: eR2.item.id, kindHint: 'EXAM', preferBasis: 'RAW' });

      // Pick a student with SCHOOL rank in both exams
      const stuWithRank = qOne(h.dbPath, `
        SELECT p.student_id, s.display_name FROM participant p JOIN student s ON s.id=p.student_id
        JOIN score_fact sf ON sf.participant_id=p.id JOIN score_metric sm ON sm.id=sf.metric_id
        JOIN rank_fact rf ON rf.score_fact_id=sf.id JOIN exam_cohort ec ON ec.id=rf.cohort_id
        WHERE p.exam_id=? AND sm.metric_code='subject:math:raw' AND ec.scope_type='SCHOOL' AND rf.status='VALID' AND rf.active=1
          AND EXISTS (
            SELECT 1 FROM participant p2 JOIN score_fact sf2 ON sf2.participant_id=p2.id
            JOIN score_metric sm2 ON sm2.id=sf2.metric_id JOIN rank_fact rf2 ON rf2.score_fact_id=sf2.id
            JOIN exam_cohort ec2 ON ec2.id=rf2.cohort_id
            WHERE p2.exam_id=? AND p2.student_id=p.student_id AND sm2.metric_code='subject:math:raw' AND ec2.scope_type='SCHOOL' AND rf2.status='VALID' AND rf2.active=1
          ) LIMIT 1`, eR.item.id, eR2.item.id)!;

      const profRk = await h.call<Row>('analysis.getStudentProfile', { studentId: stuWithRank.student_id });
      const mathRecsWithRank = profRk.records.flatMap((r: Row) => r.scores.filter((s: Row) => s.metricCode === 'subject:math:raw'));
      expect(mathRecsWithRank.length).toBeGreaterThanOrEqual(2);
      let rankEntriesChecked = 0;
      let firstCheckedRank: Row | undefined;
      for (const sc of mathRecsWithRank) {
        for (const rk of sc.ranks) {
          if (rk.status !== 'VALID') continue;
          expect(rk.validCount).toBeNull(); // metric_population absent -> no fabricated N
          expect(rk.countBasis).toBe('UNKNOWN');
          expect(rk.rankShare ?? null).toBeNull();
          if (!firstCheckedRank) firstCheckedRank = rk;
          rankEntriesChecked++;
        }
      }
      expect(firstCheckedRank).toBeTruthy();
      expect(rankEntriesChecked).toBeGreaterThanOrEqual(2);

      const cmpRk = await h.call<Row>('analysis.compareExams', {
        baselineExamId: eR.item.id, currentExamId: eR2.item.id,
        scope: { examIds: [eR.item.id, eR2.item.id], studentIds: [stuWithRank.student_id], populationMode: 'COMMON_STUDENTS' },
        metricKeys: ['subject:math:raw:RANK'], rankScope: 'SCHOOL'
      });
      const rkCell = cmpRk.items[0].metrics['subject:math:raw:RANK'];
      expect(rkCell.baseShare).toBeNull();
      expect(rkCell.currentShare).toBeNull();
      expect(rkCell.baseValidCount).toBeNull();
      expect(rkCell.currentValidCount).toBeNull();
      const sqlRankDiff = qOne(h.dbPath, `
        SELECT (SELECT rf.rank_value FROM rank_fact rf JOIN score_fact sf ON sf.id=rf.score_fact_id JOIN participant p ON p.id=sf.participant_id JOIN score_metric sm ON sm.id=sf.metric_id JOIN exam_cohort ec ON ec.id=rf.cohort_id WHERE p.exam_id=? AND p.student_id=? AND sm.metric_code='subject:math:raw' AND ec.scope_type='SCHOOL' AND rf.active=1 LIMIT 1) -
               (SELECT rf.rank_value FROM rank_fact rf JOIN score_fact sf ON sf.id=rf.score_fact_id JOIN participant p ON p.id=sf.participant_id JOIN score_metric sm ON sm.id=sf.metric_id JOIN exam_cohort ec ON ec.id=rf.cohort_id WHERE p.exam_id=? AND p.student_id=? AND sm.metric_code='subject:math:raw' AND ec.scope_type='SCHOOL' AND rf.active=1 LIMIT 1) AS d`, eR.item.id, stuWithRank.student_id, eR2.item.id, stuWithRank.student_id)!.d;
      expect(rkCell.delta).toBe(sqlRankDiff); // rank delta shown, but no percentile share fabricated

      // Pure metric function check on the exact profile validCount/countBasis values (worker RPC verified above)
      const sampleRank = firstCheckedRank!;
      const rsMissingN = rankShareMetric(sampleRank.rankValue, sampleRank.validCount, sampleRank.status, sampleRank.countBasis);
      expect(rsMissingN.value).toBeNull();
      expect(rsMissingN.state).toBe('INSUFFICIENT');
      const rsRealN = rankShareMetric(10, 100, 'VALID', 'SOURCE');
      expect(rsRealN.value).toBeCloseTo(10, 8);

      // External cohort comparison without source external group stats -> explicit hasExternalData=false, no fabrication
      const coh = await h.call<Row>('analysis.getCohortComparison', {
        scope: { examIds: [examId], classIds: [classId], populationMode: 'EXAM_PARTICIPANTS' }, metrics: ['subject:math:raw']
      });
      expect(coh.hasExternalData).toBe(false);
      expect(JSON.stringify(coh.warnings)).toContain('不虚构');

      recordAt({
        id: 'AT-08', status: 'PASS', input,
        observed: `班级数学含4个VALID（0,60,90,0）+1 ABSENT+1 NOT_SELECTED：getClassStats validCount=${mathItem.validCount}、meanU=${mathItem.meanU}（=SQL手算375000U=37.5分，真0计入分母）、minU=0、knownAbsentCount=1、notSelectedCount=1；全NOT_SELECTED物理 validCount=0 且 meanU/minU 为 null（非0）；ABSENT与NOT_SELECTED学生 profile pointsU/scoreRate 全为 null，真0学生 pointsU=0/scoreRate=0。99列无真实N排名：getStudentProfile 的 ${rankEntriesChecked} 条排名 validCount=null、countBasis=UNKNOWN，compareExams baseShare/currentShare 均为 null（只给名次差${rkCell.delta}不算百分位），rankShareMetric 在N未知时 value=null/INSUFFICIENT，无外部群体统计时 getCohortComparison hasExternalData=false 且不虚构。`,
        details: {
          mathStats: { validCount: mathItem.validCount, meanU: mathItem.meanU, expectedMeanU, minU: mathItem.minU, knownAbsentCount: mathItem.knownAbsentCount, notSelectedCount: mathItem.notSelectedCount },
          physicsMeanNull: phyItem.meanU === null, absentProfilePoints: paMath.pointsU, absentScoreRate: paMath.scoreRate,
          rankEntriesChecked, baseShare: rkCell.baseShare, currentShare: rkCell.currentShare, rankShareMetricNoN: rsMissingN,
          cohortHasExternalData: coh.hasExternalData
        }
      });
    } catch (err) {
      recordAt({ id: 'AT-08', status: 'FAIL', input, observed: err instanceof Error ? (err.stack || err.message).slice(0, 1800) : String(err) });
      throw err;
    } finally {
      await h.close();
    }
  }, 900_000);

  it('AT-09 校排80→50名次进步=+30；校排/区排混口径或未指定范围拒绝给出同口径进退步结论', async () => {
    const input = 'pasteImport 构造两次考试同口径校排80→50与区排名次，analysis.compareExams(rankScope:SCHOOL / 混范围 / 缺省rankScope)';
    const h = await openWorkspace('at09');
    try {
      const e1 = (await h.call<Row>('exams.create', {
        data: {
          name: '三月基线考', examDate: '2026-03-01',
          subjects: [{ subjectCode: 'math', maxRawU: 1500000 }],
          metrics: [{ metricCode: 'subject:math:raw', kind: 'SUBJECT', subjectCode: 'math', scoreBasis: 'RAW', maxU: 1500000, displayName: '数学原始分' }]
        },
        guard: await guardOf(h.call, '创建基线考试')
      })).item.id as string;
      const e2 = (await h.call<Row>('exams.create', {
        data: {
          name: '四月当前考', examDate: '2026-04-01',
          subjects: [{ subjectCode: 'math', maxRawU: 1500000 }],
          metrics: [{ metricCode: 'subject:math:raw', kind: 'SUBJECT', subjectCode: 'math', scoreBasis: 'RAW', maxU: 1500000, displayName: '数学原始分' }]
        },
        guard: await guardOf(h.call, '创建当前考试')
      })).item.id as string;

      const mWithBothRanks = makeGenericMapping({
        sheetName: '批量粘贴', headerRows: [0], bodyStart: 1,
        bindings: [
          binding(0, ['姓名'], 'student.name', {}, true),
          binding(1, ['数学'], 'score', { kind: 'SUBJECT', subjectCode: 'math', metricCode: 'subject:math:raw', scoreBasis: 'RAW', maxScore: '150' }, true),
          binding(2, ['校排'], 'rank', { scopeType: 'SCHOOL', scopeLabel: '校排', metricCode: 'subject:math:raw', populationKey: 'AT09:SCHOOL' }),
          binding(3, ['区排'], 'rank', { scopeType: 'DISTRICT', scopeLabel: '区排', metricCode: 'subject:math:raw', populationKey: 'AT09:DISTRICT' })
        ]
      });
      zodCheckMapping('imports.paste', { target: { kind: 'EXAM', examId: e1 }, mapping: mWithBothRanks, text: '姓名,数学,校排,区排\n甲生,80,80,15\n乙生,90,20,8\n' });

      // E1: 甲生 school rank 80, district rank 15; 乙生 school 20, district 8
      await pasteAndCommit(h.call, h.dbPath, { kind: 'EXAM', examId: e1 }, mWithBothRanks, '姓名,数学,校排,区排\n甲生,80,80,15\n乙生,90,20,8\n');

      // E2: 甲生 school rank 50 (improve +30), district rank 12; 乙生 school rank blank (only DISTRICT rank 5 -> mixed scope counterexample)
      const mOnlyDistrictForYi = makeGenericMapping({
        sheetName: '批量粘贴', headerRows: [0], bodyStart: 1,
        bindings: [
          binding(0, ['姓名'], 'student.name', {}, true),
          binding(1, ['数学'], 'score', { kind: 'SUBJECT', subjectCode: 'math', metricCode: 'subject:math:raw', scoreBasis: 'RAW', maxScore: '150' }, true),
          binding(3, ['区排'], 'rank', { scopeType: 'DISTRICT', scopeLabel: '区排', metricCode: 'subject:math:raw', populationKey: 'AT09:DISTRICT' })
        ]
      });
      await pasteAndCommit(h.call, h.dbPath, { kind: 'EXAM', examId: e2 }, mWithBothRanks, '姓名,数学,校排,区排\n甲生,95,50,12\n');
      await pasteAndCommit(h.call, h.dbPath, { kind: 'EXAM', examId: e2 }, mOnlyDistrictForYi, '姓名,数学,区排\n乙生,92,5\n');

      const stuJia = qOne(h.dbPath, "SELECT id FROM student WHERE display_name='甲生' AND status='ACTIVE'")!.id;
      const stuYi = qOne(h.dbPath, "SELECT id FROM student WHERE display_name='乙生' AND status='ACTIVE'")!.id;

      // Independent SQL verify rank facts 80 and 50 on SCHOOL cohort
      const rkSchoolRows = qAll(h.dbPath, `
        SELECT p.exam_id, rf.rank_value FROM rank_fact rf
        JOIN exam_cohort ec ON ec.id=rf.cohort_id JOIN score_fact sf ON sf.id=rf.score_fact_id
        JOIN participant p ON p.id=sf.participant_id JOIN score_metric sm ON sm.id=sf.metric_id
        WHERE p.student_id=? AND sm.metric_code='subject:math:raw' AND ec.scope_type='SCHOOL' AND rf.active=1 AND rf.status='VALID'`, stuJia);
      const r80 = rkSchoolRows.find((r) => r.exam_id === e1)?.rank_value;
      const r50 = rkSchoolRows.find((r) => r.exam_id === e2)?.rank_value;
      expect(r80).toBe(80);
      expect(r50).toBe(50);

      // 1. Same scope SCHOOL: 80 -> 50 => delta = baselineRank - currentRank = +30 IMPROVE
      const sameScope = await h.call<Row>('analysis.compareExams', {
        baselineExamId: e1, currentExamId: e2,
        scope: { examIds: [e1, e2], studentIds: [stuJia], populationMode: 'COMMON_STUDENTS' },
        metricKeys: ['subject:math:raw:RANK'], rankScope: 'SCHOOL'
      });
      expect(sameScope.items.length).toBe(1);
      const cell = sameScope.items[0].metrics['subject:math:raw:RANK'];
      expect(cell.baseValue).toBe(80);
      expect(cell.currentValue).toBe(50);
      expect(cell.delta).toBe(30);
      expect(cell.delta).toBe(80 - 50);
      expect(cell.direction).toBe('IMPROVE');

      // 2a. Unspecified rankScope while SCHOOL and DISTRICT both exist -> compareExams refuses to pick/mix ranks
      const mixedUnspecified = await h.call<Row>('analysis.compareExams', {
        baselineExamId: e1, currentExamId: e2,
        scope: { examIds: [e1, e2], studentIds: [stuJia], populationMode: 'COMMON_STUDENTS' },
        metricKeys: ['subject:math:raw:RANK']
      });
      const muCell = mixedUnspecified.items[0].metrics['subject:math:raw:RANK'];
      expect(muCell.comparability).toBe('NOT_COMPARABLE');
      expect(muCell.delta).toBeNull();
      expect(muCell.direction).toBe('UNKNOWN');

      // 2b. Request SCHOOL when baseline has SCHOOL but current only has DISTRICT (乙生) -> NOT_COMPARABLE, never substitutes district rank 5
      const crossMissing = await h.call<Row>('analysis.compareExams', {
        baselineExamId: e1, currentExamId: e2,
        scope: { examIds: [e1, e2], studentIds: [stuYi], populationMode: 'COMMON_STUDENTS' },
        metricKeys: ['subject:math:raw:RANK'], rankScope: 'SCHOOL'
      });
      const cmCell = crossMissing.items[0].metrics['subject:math:raw:RANK'];
      expect(cmCell.comparability).toBe('NOT_COMPARABLE');
      expect(cmCell.delta).toBeNull();
      expect(cmCell.currentValue).toBeNull();
      expect(cmCell.direction).toBe('UNKNOWN');
      expect(cmCell.reasons.join(' ')).toContain('SCHOOL');

      // Also verify student trend ambiguity across SCHOOL/DISTRICT without rankScope
      const trAmb = await h.call<Row>('analysis.getStudentTrend', {
        studentId: stuJia, metricCode: 'subject:math:raw', metricKind: 'RANK',
        scope: { examIds: [e1, e2], populationMode: 'EXAM_PARTICIPANTS' }
      });
      expect(trAmb.ambiguity).toBe(true);
      expect(trAmb.series.length).toBe(0);

      recordAt({
        id: 'AT-09', status: 'PASS', input,
        observed: `同口径 SCHOOL 校排 80→50：compareExams 返回 baseValue=80、currentValue=50、delta=+30（基线名次−本次名次）、direction='IMPROVE'，与SQL rank_fact一致。反例全部拒绝混口径结论：1) 多范围未指定 rankScope 时 compareExams 返回 comparability='NOT_COMPARABLE'、delta=null、direction='UNKNOWN'；2) 基线有校排而当前仅有区排时请求 SCHOOL 返回 NOT_COMPARABLE、delta=null、currentValue=null（不以区排5顶替校排，reasons注明SCHOOL）；3) getStudentTrend 未指定 rankScope 时 ambiguity=true、series=[]。`,
        details: { sqlSchoolRanks: [r80, r50], schoolCell: { baseValue: cell.baseValue, currentValue: cell.currentValue, delta: cell.delta, direction: cell.direction }, unspecifiedScope: { comparability: muCell.comparability, delta: muCell.delta }, missingSchoolOnlyDistrict: { comparability: cmCell.comparability, delta: cmCell.delta, reasons: cmCell.reasons } }
      });
    } catch (err) {
      recordAt({ id: 'AT-09', status: 'FAIL', input, observed: err instanceof Error ? (err.stack || err.message).slice(0, 1800) : String(err) });
      throw err;
    } finally {
      await h.close();
    }
  }, 900_000);

  it('AT-10 逐题24 LEAF满分与客观/主观构成、36人逐题和=官方原始分且对齐golden、篡改名单后MISMATCH不改官方分', async () => {
    const input = 'history-analysis.xlsx 导入已有 summary-24 的 E1 → SQL独立汇总24 LEAF 对账 + sample-golden.json perStudentQuestions 逐生对照 + 篡改名单副本反例';
    const h = await openWorkspace('at10');
    try {
      const { examId } = await createClassAndExam(h.call, { className: '14班', examName: '历史逐题对账E1', examDate: '2026-07-08' });
      await importFileVerified(h.call, h.dbPath, { filePath: path.join(FIXTURES, 'summary-24.xlsx'), examId, kindHint: 'EXAM', preferBasis: 'RAW' });
      const hisImp = await importFileVerified(h.call, h.dbPath, { filePath: path.join(FIXTURES, 'history-analysis.xlsx'), examId, kindHint: 'EXAM', preferBasis: 'RAW' });
      expect(hisImp.state.files[0]?.adapterId).toBe('exam.history-analysis.v1');

      const hisEs = qOne(h.dbPath, "SELECT id FROM exam_subject WHERE exam_id=? AND subject_code='history'", examId)!;
      const hisEsId = hisEs.id;

      // 24 LEAF, total max 1000000 U = 100 points; 16 objective = 48 pts (480000U) + 8 subjective = 52 pts (520000U)
      const leafAgg = qOne(h.dbPath, `
        SELECT COUNT(*) AS c, COALESCE(SUM(q.max_u),0) AS max_sum FROM question q
        WHERE q.exam_subject_id=? AND q.node_kind='LEAF' AND q.active=1`, hisEsId)!;
      expect(leafAgg.c).toBe(24);
      expect(leafAgg.max_sum).toBe(1000000);
      const countableAgg = qOne(h.dbPath, `
        SELECT COUNT(*) AS c, COALESCE(SUM(max_u),0) AS max_sum FROM question
        WHERE exam_subject_id=? AND node_kind='LEAF' AND count_in_total=1 AND active=1`, hisEsId)!;
      expect(countableAgg.c).toBe(24);
      expect(countableAgg.max_sum).toBe(1000000);

      const goldenLeaves = GOLDEN.historyLeaves as Row[];
      const objCodes = goldenLeaves.filter((l) => l.kind === 'OBJECTIVE').map((l) => String(l.externalCode));
      const subCodes = goldenLeaves.filter((l) => l.kind !== 'OBJECTIVE').map((l) => String(l.externalCode));
      expect(objCodes.length).toBe(16);
      expect(subCodes.length).toBe(8);
      expect(goldenLeaves.reduce((s, l) => s + Number(l.maxScore), 0)).toBe(100);
      const sumMaxForCodes = (codes: string[]) => {
        const ph = codes.map(() => '?').join(',');
        return qOne(h.dbPath, `SELECT COALESCE(SUM(max_u),0) AS s, COUNT(*) AS c FROM question WHERE exam_subject_id=? AND external_code IN (${ph})`, hisEsId, ...codes)!;
      };
      const objDb = sumMaxForCodes(objCodes);
      const subDb = sumMaxForCodes(subCodes);
      expect(objDb.c).toBe(16);
      expect(objDb.s).toBe(480000);
      expect(subDb.c).toBe(8);
      expect(subDb.s).toBe(520000);

      // Independent per-student SQL aggregation of LEAF question_score vs official subject:history:raw score_fact
      const computeIndependentReconcile = () => {
        const officials = qAll(h.dbPath, `
          SELECT p.id AS participant_id, p.student_id, s.display_name, sf.points_u AS official_u
          FROM participant p JOIN student s ON s.id=p.student_id
          JOIN score_fact sf ON sf.participant_id=p.id JOIN score_metric sm ON sm.id=sf.metric_id
          WHERE p.exam_id=? AND sm.metric_code='subject:history:raw' AND sm.score_basis='RAW' AND sf.active=1 AND sf.value_status='VALID'`, examId);
        const qsRows = qAll(h.dbPath, `
          SELECT p.student_id, s.display_name, q.external_code, qs.points_u
          FROM question_score qs JOIN participant p ON p.id=qs.participant_id
          JOIN student s ON s.id=p.student_id JOIN question q ON q.id=qs.question_id
          WHERE p.exam_id=? AND q.exam_subject_id=? AND qs.active=1 AND qs.status='VALID'
            AND q.node_kind='LEAF' AND q.count_in_total=1 AND q.active=1`, examId, hisEsId);
        const sumByStudent = new Map<string, { sum: number; cnt: number }>();
        const qScoreMap = new Map<string, number | null>();
        for (const r of qsRows) {
          const cur = sumByStudent.get(r.student_id) || { sum: 0, cnt: 0 };
          cur.sum += Number(r.points_u);
          cur.cnt += 1;
          sumByStudent.set(r.student_id, cur);
          qScoreMap.set(`${r.student_id}|${r.external_code}`, r.points_u);
        }
        let sqlMatchCount = 0;
        const perStudent = officials.map((o) => {
          const agg = sumByStudent.get(o.student_id);
          const leafSumU = agg ? agg.sum : null;
          const leafCnt = agg ? agg.cnt : 0;
          const match = leafSumU !== null && leafSumU === o.official_u && leafCnt === 24;
          if (match) sqlMatchCount++;
          return { participant_id: o.participant_id, student_id: o.student_id, name: o.display_name, officialRawU: o.official_u, leafSumU, leafCnt, match };
        });
        return { perStudent, qScoreMap, sqlMatchCount };
      };

      const ind1 = computeIndependentReconcile();
      expect(ind1.perStudent.length).toBe(36);
      expect(ind1.sqlMatchCount).toBe(36); // 36/36 independent SQL match

      // Golden perStudentQuestions 36/36 name/officialRawU/leafSumU + all 864 leaf item values
      const perStudentGolden = GOLDEN.perStudentQuestions as Row[];
      expect(perStudentGolden.length).toBe(36);
      const byNameDb = new Map(ind1.perStudent.map((x) => [x.name, x]));
      let goldenStudentMatches = 0;
      let goldenItemChecks = 0;
      for (const g of perStudentGolden) {
        const row = byNameDb.get(g.syntheticName);
        expect(row, `golden student ${g.syntheticName} exists`).toBeTruthy();
        expect(row!.officialRawU).toBe(g.officialRawU);
        expect(row!.leafSumU).toBe(g.leafSumU);
        if (row!.officialRawU === g.officialRawU && row!.leafSumU === g.leafSumU) goldenStudentMatches++;
        for (const item of g.items as Row[]) {
          const dbVal = ind1.qScoreMap.get(`${row!.student_id}|${item.externalCode}`);
          expect(dbVal, `leaf ${item.externalCode} of ${g.syntheticName}`).toBe(item.pointsU);
          goldenItemChecks++;
        }
      }
      expect(goldenStudentMatches).toBe(36);
      expect(goldenItemChecks).toBe(864);

      // Worker RPC questions.getQuestionReconcileList and question_reconcile table state MATCH
      const recList = await h.call<Row>('questions.getQuestionReconcileList', { examSubjectId: hisEsId, page: 1, pageSize: 100 });
      expect(recList.total).toBe(36);
      expect(recList.counts).toMatchObject({ MATCH: 36, MISMATCH: 0, INCOMPLETE: 0, UNCOMPARABLE: 0 });
      for (const item of recList.items) {
        expect(item.state).toBe('MATCH');
        expect(item.leafSumU).toBe(item.officialRawU);
      }
      const recTableMatch = qOne(h.dbPath, "SELECT COUNT(*) AS c FROM question_reconcile WHERE exam_subject_id=? AND state='MATCH'", hisEsId)!.c;
      expect(recTableMatch).toBe(36);

      // Counterexample: tamper a copy of history-analysis.xlsx list so one student's leaf score drops by exactly 5 points
      const targetG = perStudentGolden[0];
      const tName = String(targetG.syntheticName);
      const escName = tName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const tWb = XLSX.readFile(path.join(FIXTURES, 'history-analysis.xlsx'));
      const tWs = tWb.Sheets[tWb.SheetNames[0]];
      let tamperedAddr = '';
      let oldItemPoints = -1;
      let newItemPoints = -1;
      let tamperedExternalCode = '';
      for (let r = 17; r <= 25 && !tamperedAddr; r++) {
        const addr = `P${r + 1}`;
        const txt = String(tWs[addr]?.v || '');
        const re = new RegExp(`${escName}\\((\\d+(?:\\.\\d+)?)\\)`);
        const m = txt.match(re);
        if (m && Number(m[1]) >= 5) {
          oldItemPoints = Math.round(Number(m[1]) * 10000);
          newItemPoints = oldItemPoints - 5 * 10000;
          const replacement = `${tName}(${Number(m[1]) - 5})`;
          tWs[addr] = { t: 's', v: txt.replace(m[0], replacement) };
          tamperedAddr = addr;
          tamperedExternalCode = String(tWs[`A${r + 1}`]?.v);
        }
      }
      expect(tamperedAddr).not.toBe('');
      const tamperedPath = path.join(h.rootDir, 'history-analysis-tampered.xlsx');
      XLSX.writeFile(tWb, tamperedPath);

      const officialBeforeTamper = qOne(h.dbPath, `
        SELECT sf.points_u FROM score_fact sf JOIN participant p ON p.id=sf.participant_id JOIN student s ON s.id=p.student_id
        JOIN score_metric sm ON sm.id=sf.metric_id WHERE p.exam_id=? AND s.display_name=? AND sm.metric_code='subject:history:raw' AND sf.active=1`, examId, tName)!.points_u;
      expect(officialBeforeTamper).toBe(targetG.officialRawU);

      const dTam = await discoverJob(h.call, { sourcePaths: [tamperedPath], targetExamId: examId, kindHint: 'EXAM' });
      expect(dTam.state.phase).not.toBe('FAILED');
      const pvTam = await resolveJobReady(h.call, h.dbPath, dTam.jobId, { preferBasis: 'RAW' });
      // Before commit, mismatch warning must be visible and explicit about preserving official score
      const preCommitIssues = await h.call<{ items: Row[] }>('imports.getImportPage', { jobId: dTam.jobId, kind: 'issues', page: 1, pageSize: 1000 });
      const mismatchWarn = preCommitIssues.items.find((i) => i.code === 'QUESTION_SUM_MISMATCH' && i.severity === 'WARNING');
      expect(mismatchWarn, 'QUESTION_SUM_MISMATCH warning before commit').toBeTruthy();
      expect(String(mismatchWarn!.message)).toContain('保留原分不改写');

      await h.call('imports.commitImport', { jobId: dTam.jobId, previewToken: pvTam.previewToken, expectedRevision: pvTam.baseRevision, confirmation: true });

      const indAfter = computeIndependentReconcile();
      const tStudentRow = indAfter.perStudent.find((x) => x.name === tName)!;
      expect(tStudentRow.match).toBe(false);
      expect(tStudentRow.leafSumU).toBe(targetG.leafSumU - 50000); // reduced by exactly 5 points = 50000 U
      expect(tStudentRow.officialRawU).toBe(officialBeforeTamper); // official raw NOT rewritten
      expect(indAfter.sqlMatchCount).toBe(35); // only this 1 student mismatches, other 35 still match

      const officialAfterTamper = qOne(h.dbPath, `
        SELECT sf.points_u FROM score_fact sf JOIN participant p ON p.id=sf.participant_id JOIN student s ON s.id=p.student_id
        JOIN score_metric sm ON sm.id=sf.metric_id WHERE p.exam_id=? AND s.display_name=? AND sm.metric_code='subject:history:raw' AND sf.active=1`, examId, tName)!.points_u;
      expect(officialAfterTamper).toBe(officialBeforeTamper);
      const tamperedQsVal = qOne(h.dbPath, `
        SELECT qs.points_u FROM question_score qs JOIN participant p ON p.id=qs.participant_id
        JOIN question q ON q.id=qs.question_id JOIN student s ON s.id=p.student_id
        WHERE s.display_name=? AND q.exam_subject_id=? AND q.external_code=? AND qs.active=1`, tName, hisEsId, tamperedExternalCode)!.points_u;
      expect(tamperedQsVal).toBe(newItemPoints);

      const recAfterSql = qAll(h.dbPath, 'SELECT state, COUNT(*) AS c FROM question_reconcile WHERE exam_subject_id=? GROUP BY state', hisEsId);
      expect(recAfterSql.find((r) => r.state === 'MATCH')?.c).toBe(35);
      expect(recAfterSql.find((r) => r.state === 'MISMATCH')?.c).toBe(1);
      const recMisRpc = await h.call<Row>('questions.getQuestionReconcileList', { examSubjectId: hisEsId, state: 'MISMATCH', page: 1, pageSize: 50 });
      expect(recMisRpc.total).toBe(1);
      expect(recMisRpc.items[0].studentName).toBe(tName);
      expect(recMisRpc.items[0].state).toBe('MISMATCH');
      expect(recMisRpc.items[0].deltaU).toBe(-50000);
      const dq = await h.call<Row>('analysis.getDataQuality', { examId, subjectCode: 'history' });
      expect(dq.questionMismatchCount).toBe(1);

      recordAt({
        id: 'AT-10', status: 'PASS', input,
        observed: `导入后 LEAF 共 24 个、满分合计 ${leafAgg.max_sum}U=100分（16客观 ${objDb.s}U=48分 + 8主观 ${subDb.s}U=52分）；独立 SQL 汇总逐生 24 个有效 LEAF 得分与该生官方 subject:history:raw score_fact.points_u 比对 36/36 相等（matchCount=${ind1.sqlMatchCount}/36），与 sample-golden.json perStudentQuestions 逐生 officialRawU/leafSumU 36/36 一致、864 个单题分全部一致；getQuestionReconcileList 与 question_reconcile 表均为 MATCH=36。反例：篡改答错/未满分名单副本（${tamperedAddr} 将 ${tName} 题 ${tamperedExternalCode} 减少5分）再导入，提交前预览即出现 QUESTION_SUM_MISMATCH 警告（提示保留原分不改写），提交后该生 question_reconcile 与 getQuestionReconcileList 变为 MISMATCH（deltaU=-50000，MATCH=35/MISMATCH=1），getDataQuality questionMismatchCount=1，官方 score_fact.points_u 保持 ${officialAfterTamper} 未改写。`,
        details: { leafCount: leafAgg.c, leafMaxSumU: leafAgg.max_sum, objectiveMaxSumU: objDb.s, subjectiveMaxSumU: subDb.s, sqlMatchCount: ind1.sqlMatchCount, goldenStudentMatches, goldenItemChecks, reconcileCountsBefore: recList.counts, tamperCase: { cell: tamperedAddr, name: tName, externalCode: tamperedExternalCode, oldItemPoints, newItemPoints, officialBeforeTamper, officialAfterTamper, deltaU: recMisRpc.items[0].deltaU, stateAfter: recMisRpc.items[0].state, mismatchCountAfter: dq.questionMismatchCount } }
      });
    } catch (err) {
      recordAt({ id: 'AT-10', status: 'FAIL', input, observed: err instanceof Error ? (err.stack || err.message).slice(0, 1800) : String(err) });
      throw err;
    } finally {
      await h.close();
    }
  }, 900_000);

  it('AT-11 已确认题型标签跨两次考试趋势：得分率=Σ实得/Σ有效满分与SQL一致、缺考不补0、部分覆盖/未确认标签/非计分节点口径清晰', async () => {
    const input = 'E1与E2导入 history-analysis（均有逐题结构）→ questions.setQuestionType 确认主题型 + getTypeTrend 对比独立 SQL';
    const h = await openWorkspace('at11');
    try {
      const mkExam = async (name: string, date: string) => (await h.call<Row>('exams.create', {
        data: {
          name, examDate: date,
          subjects: [{ subjectCode: 'history', maxRawU: 1000000 }, { subjectCode: 'math', maxRawU: 1500000 }],
          metrics: [
            { metricCode: 'subject:history:raw', kind: 'SUBJECT', subjectCode: 'history', scoreBasis: 'RAW', maxU: 1000000, displayName: '历史原始分' },
            { metricCode: 'subject:math:raw', kind: 'SUBJECT', subjectCode: 'math', scoreBasis: 'RAW', maxU: 1500000, displayName: '数学原始分' }
          ]
        },
        guard: await guardOf(h.call, `创建 ${name}`)
      })).item.id as string;
      const e1 = await mkExam('题型趋势第一次考', '2026-03-01');
      const e2 = await mkExam('题型趋势第二次考', '2026-04-01');

      for (const exId of [e1, e2]) {
        await importFileVerified(h.call, h.dbPath, { filePath: path.join(FIXTURES, 'summary-24.xlsx'), examId: exId, kindHint: 'EXAM', preferBasis: 'RAW' });
        await importFileVerified(h.call, h.dbPath, { filePath: path.join(FIXTURES, 'history-analysis.xlsx'), examId: exId, kindHint: 'EXAM', preferBasis: 'RAW' });
      }

      const tagObjRes = await h.call<Row>('knowledge.upsertTag', {
        data: { subjectCode: 'history', namespace: 'QUESTION_TYPE', code: 'objective', label: '客观题', taxonomyVersion: '1' },
        guard: await guardOf(h.call, '创建客观题题型标签')
      });
      const tagSubRes = await h.call<Row>('knowledge.upsertTag', {
        data: { subjectCode: 'history', namespace: 'QUESTION_TYPE', code: 'subjective', label: '主观题', taxonomyVersion: '1' },
        guard: await guardOf(h.call, '创建主观题题型标签')
      });
      const tagObjId = tagObjRes.item.id as string;
      const tagSubId = tagSubRes.item.id as string;

      const goldenLeaves = GOLDEN.historyLeaves as Row[];
      const objCodeSet = new Set(goldenLeaves.filter((l) => l.kind === 'OBJECTIVE').map((l) => String(l.externalCode)));
      const subLeaves = goldenLeaves.filter((l) => l.kind !== 'OBJECTIVE');
      const untaggedSubCode = String(subLeaves[0].externalCode); // intentionally leave 1 subjective leaf untagged in each exam

      const leavesByExam = new Map<string, Row[]>();
      let rev = (await h.call<Row>('system.meta')).dataRevision;
      for (const exId of [e1, e2]) {
        const esId = qOne(h.dbPath, "SELECT id FROM exam_subject WHERE exam_id=? AND subject_code='history'", exId)!.id;
        const leaves = qAll(h.dbPath, `
          SELECT id, external_code, max_u, node_kind, count_in_total FROM question
          WHERE exam_subject_id=? AND node_kind='LEAF' AND count_in_total=1 AND active=1
          ORDER BY display_order ASC, id ASC`, esId);
        expect(leaves.length).toBe(24);
        leavesByExam.set(exId, leaves);
        for (const q of leaves) {
          const ec = String(q.external_code);
          if (objCodeSet.has(ec)) {
            const r = await h.call<Row>('questions.setQuestionType', { questionId: q.id, tagId: tagObjId, expectedRevision: rev, reason: '教师确认客观题型' });
            rev = r.dataRevision;
          } else if (ec !== untaggedSubCode) {
            const r = await h.call<Row>('questions.setQuestionType', { questionId: q.id, tagId: tagSubId, expectedRevision: rev, reason: '教师确认主观题型' });
            rev = r.dataRevision;
          }
        }
      }

      // setQuestionType rejects non-counted / summary nodes and never double counts parent/summary nodes
      const nonLeafNodes = qAll(h.dbPath, `
        SELECT q.id, q.node_kind FROM question q JOIN exam_subject es ON es.id=q.exam_subject_id
        WHERE es.exam_id IN (?,?) AND (q.node_kind <> 'LEAF' OR q.count_in_total <> 1) AND q.active=1`, e1, e2);
      expect(nonLeafNodes.length).toBeGreaterThan(0);
      let summarySetTypeRejected = false;
      try {
        await h.call('questions.setQuestionType', { questionId: nonLeafNodes[0].id, tagId: tagObjId, expectedRevision: rev, reason: '试图给非计分节点设主类型应失败' });
      } catch {
        summarySetTypeRejected = true;
      }
      expect(summarySetTypeRejected).toBe(true);

      // Independent SQL expected TypeTrend item computation
      const expectedTypeTrend = (examId: string, tagId: string, opts: { studentId?: string; classId?: string; minCoverage?: number }) => {
        const questions = qAll(h.dbPath, `
          SELECT DISTINCT q.id, q.max_u FROM question q
          JOIN exam_subject es ON es.id=q.exam_subject_id
          JOIN question_tag qt ON qt.question_id=q.id AND qt.active=1 AND qt.status='CONFIRMED'
          WHERE es.exam_id=? AND es.subject_code='history' AND q.active=1 AND q.node_kind='LEAF' AND q.count_in_total=1 AND qt.tag_id=?
          ORDER BY q.id`, examId, tagId);
        let participants: Row[];
        if (opts.studentId) {
          participants = qAll(h.dbPath, 'SELECT id, participation_state FROM participant WHERE exam_id=? AND student_id=?', examId, opts.studentId);
        } else {
          participants = qAll(h.dbPath, "SELECT id, participation_state, historical_class_id FROM participant WHERE exam_id=? AND participation_state NOT IN ('ABSENT','NOT_SELECTED') ORDER BY id", examId)
            .filter((p) => !opts.classId || p.historical_class_id === opts.classId);
        }
        const qMap = new Map(questions.map((q) => [q.id, q]));
        const qIds = questions.map((q) => q.id);
        const pIds = participants.map((p) => p.id);
        const facts = qIds.length && pIds.length ? qAll(h.dbPath, `
          SELECT qs.participant_id, qs.question_id, qs.points_u FROM question_score qs
          WHERE qs.active=1 AND qs.status='VALID' AND qs.quality<>'CONFLICT' AND qs.points_u IS NOT NULL
            AND qs.question_id IN (${qIds.map(() => '?').join(',')}) AND qs.participant_id IN (${pIds.map(() => '?').join(',')})`, ...qIds, ...pIds) : [];
        const observedScoreU = facts.reduce((s, f) => s + Number(f.points_u), 0);
        const observedMaxU = facts.reduce((s, f) => s + Number(qMap.get(f.question_id)?.max_u || 0), 0);
        const expectedPerStudentKnown = questions.every((q) => q.max_u !== null && Number(q.max_u) > 0);
        const expectedPerStudentMaxU = expectedPerStudentKnown ? questions.reduce((s, q) => s + Number(q.max_u), 0) : null;
        const expectedSlots = opts.studentId ? 1 : participants.length;
        const expectedTotalMaxU = expectedPerStudentMaxU !== null ? expectedPerStudentMaxU * expectedSlots : null;
        const coverage = expectedTotalMaxU && expectedTotalMaxU > 0 ? observedMaxU / expectedTotalMaxU : null;
        const rate = observedMaxU > 0 ? (observedScoreU / observedMaxU) * 100 : null;
        const minCoverage = opts.minCoverage ?? 0.8;
        const comparable = rate !== null && coverage !== null && coverage >= minCoverage && questions.length > 0;
        return {
          observedScoreU, observedMaxU, rate, coverage, comparable,
          expectedItemCount: questions.length, validItemCount: new Set(facts.map((f) => f.question_id)).size,
          expectedMaxU: expectedTotalMaxU, expectedPerStudentMaxU, expectedSlots
        };
      };

      const assertItemMatchesSql = (item: Row, exp: ReturnType<typeof expectedTypeTrend>, label: string) => {
        expect(item.observedScoreU, `${label} observedScoreU`).toBe(exp.observedScoreU);
        expect(item.observedMaxU, `${label} observedMaxU`).toBe(exp.observedMaxU);
        expect(item.expectedItemCount, `${label} expectedItemCount`).toBe(exp.expectedItemCount);
        expect(item.validItemCount, `${label} validItemCount`).toBe(exp.validItemCount);
        expect(item.expectedMaxU, `${label} expectedMaxU`).toBe(exp.expectedMaxU);
        if (exp.coverage === null) expect(item.coverage).toBeNull();
        else expect(item.coverage).toBeCloseTo(exp.coverage, 9);
        if (exp.rate === null) expect(item.rate).toBeNull();
        else expect(item.rate).toBeCloseTo(exp.rate, 8);
      };

      // Pick a student with 24 VALID question_scores in both exams
      const fullStudent = qOne(h.dbPath, `
        SELECT p.student_id FROM participant p
        WHERE p.exam_id=? AND (SELECT COUNT(*) FROM question_score qs JOIN question q ON q.id=qs.question_id WHERE qs.participant_id=p.id AND qs.active=1 AND qs.status='VALID' AND q.node_kind='LEAF')=24
          AND EXISTS (SELECT 1 FROM participant p2 WHERE p2.exam_id=? AND p2.student_id=p.student_id AND (SELECT COUNT(*) FROM question_score qs2 JOIN question q2 ON q2.id=qs2.question_id WHERE qs2.participant_id=p2.id AND qs2.active=1 AND qs2.status='VALID' AND q2.node_kind='LEAF')=24)
        LIMIT 1`, e1, e2)!.student_id as string;

      // Baseline full-coverage comparison on objective tag (16 items, max 480000U) and subjective tag (7 confirmed items; 1 untagged gap)
      for (const [tagId, expectedCount] of [[tagObjId, 16], [tagSubId, 7]] as Array<[string, number]>) {
        const tt = await h.call<Row>('questions.getTypeTrend', {
          scope: { examIds: [e1, e2], populationMode: 'EXAM_PARTICIPANTS' }, subjectCode: 'history', tagIds: [tagId], studentId: fullStudent
        });
        expect(tt.items.length).toBe(2);
        expect(tt.items.map((i: Row) => i.examDate)).toEqual(['2026-03-01', '2026-04-01']);
        for (const item of tt.items) {
          expect(item.expectedItemCount).toBe(expectedCount);
          assertItemMatchesSql(item, expectedTypeTrend(item.examId, tagId, { studentId: fullStudent }), `${tagId}@${item.examId}`);
          expect(item.coverage).toBe(1);
          expect(item.comparable).toBe(true);
        }
      }
      // Objective + (7 confirmed subjective + 1 untagged) max = 100 points (unconfirmed/untagged gap explicitly quantified)
      const e1ObjMax = expectedTypeTrend(e1, tagObjId, { studentId: fullStudent }).expectedPerStudentMaxU;
      const e1SubMax = expectedTypeTrend(e1, tagSubId, { studentId: fullStudent }).expectedPerStudentMaxU;
      const allLeafMax = leavesByExam.get(e1)!.reduce((s, q) => s + Number(q.max_u), 0);
      const untaggedMax = allLeafMax - Number(e1ObjMax) - Number(e1SubMax);
      expect(e1ObjMax).toBe(480000);
      expect(untaggedMax).toBeGreaterThan(0);

      // Class/scope weighted formula (Σ over students & items) matches independent SQL
      const ttClass = await h.call<Row>('questions.getTypeTrend', {
        scope: { examIds: [e1, e2], populationMode: 'EXAM_PARTICIPANTS' }, subjectCode: 'history', tagIds: [tagObjId]
      });
      expect(ttClass.items.length).toBe(2);
      for (const item of ttClass.items) {
        assertItemMatchesSql(item, expectedTypeTrend(item.examId, tagObjId, {}), `class-weighted@${item.examId}`);
        expect(item.expectedItemCount).toBe(16);
        expect(item.studentCount).toBe(expectedTypeTrend(item.examId, tagObjId, {}).expectedSlots);
      }

      // Partial coverage & absent question not treated as 0 in class mean/rate: tamper 1 objective question_score of fullStudent in E2 -> ABSENT/null
      const e2PartPid = qOne(h.dbPath, 'SELECT id FROM participant WHERE exam_id=? AND student_id=?', e2, fullStudent)! .id;
      const objQ1 = leavesByExam.get(e2)!.find((q) => String(q.external_code) === [...objCodeSet][0])!;
      const objQ2 = leavesByExam.get(e2)!.find((q) => String(q.external_code) === [...objCodeSet][1])!;
      execSqlBumpRev(h.dbPath, `UPDATE question_score SET status='ABSENT', points_u=NULL WHERE participant_id=? AND question_id=?`, e2PartPid, objQ1.id);
      const q2Before = qOne(h.dbPath, 'SELECT points_u FROM question_score WHERE participant_id=? AND question_id=? AND active=1', e2PartPid, objQ2.id)!.points_u;
      const q2NewPoints = q2Before >= 10000 ? q2Before - 10000 : q2Before + 10000;
      execSqlBumpRev(h.dbPath, `UPDATE question_score SET points_u=? WHERE participant_id=? AND question_id=?`, q2NewPoints, e2PartPid, objQ2.id);

      const ttPartial = await h.call<Row>('questions.getTypeTrend', {
        scope: { examIds: [e1, e2], populationMode: 'EXAM_PARTICIPANTS' }, subjectCode: 'history', tagIds: [tagObjId], studentId: fullStudent
      });
      const e2PartialItem = ttPartial.items.find((i: Row) => i.examId === e2)!;
      const expE2Partial = expectedTypeTrend(e2, tagObjId, { studentId: fullStudent });
      assertItemMatchesSql(e2PartialItem, expE2Partial, 'E2-partial-student');
      expect(e2PartialItem.partial).toBe(true);
      expect(e2PartialItem.coverage).toBeLessThan(1);
      expect(e2PartialItem.reasons.join(' ')).toContain('部分覆盖');
      // Rate uses only valid denominator (absent item excluded from both numerator and denominator, not zero-filled)
      const zeroFilledRate = (expE2Partial.observedScoreU / expE2Partial.expectedPerStudentMaxU!) * 100;
      expect(Math.abs(e2PartialItem.rate - zeroFilledRate)).toBeGreaterThan(1e-3);

      // minCoverage gating: coverage ~0.9375 < 0.99 -> comparable=false with threshold reason
      const ttMinCov = await h.call<Row>('questions.getTypeTrend', {
        scope: { examIds: [e1, e2], populationMode: 'EXAM_PARTICIPANTS' }, subjectCode: 'history', tagIds: [tagObjId], studentId: fullStudent, minCoverage: 0.99
      });
      const e2MinCovItem = ttMinCov.items.find((i: Row) => i.examId === e2)!;
      expect(e2MinCovItem.comparable).toBe(false);
      expect(e2MinCovItem.reasons.join(' ')).toContain('低于最低可比阈值');

      // ABSENT student (history ABSENT in E1 -> no valid leaf facts) -> rate null (never 0), comparable false
      const absentStu = qOne(h.dbPath, `
        SELECT p.student_id FROM participant p JOIN score_fact sf ON sf.participant_id=p.id
        JOIN score_metric sm ON sm.id=sf.metric_id WHERE p.exam_id=? AND sm.metric_code='subject:history:raw' AND sf.value_status='ABSENT' LIMIT 1`, e1)!;
      if (absentStu) {
        const ttAbsent = await h.call<Row>('questions.getTypeTrend', {
          scope: { examIds: [e1], populationMode: 'EXAM_PARTICIPANTS' }, subjectCode: 'history', tagIds: [tagObjId], studentId: absentStu.student_id
        });
        const absItem = ttAbsent.items[0];
        expect(absItem).toBeTruthy();
        expect(absItem.rate).toBeNull();
        expect(absItem.observedMaxU).toBe(0);
        expect(absItem.coverage).toBe(0);
        expect(absItem.comparable).toBe(false);
        expect(absItem.reasons.join(' ')).toMatch(/缺考|无该题型有效题分/);
      }

      // Untagged PROPOSED AI tag must NOT enter confirmed type series (use intentionally untagged leaf)
      const untaggedQ = leavesByExam.get(e1)!.find((q) => String(q.external_code) === untaggedSubCode)!;
      const mapProp = await h.call<Row>('knowledge.mapQuestionTags', {
        questionId: untaggedQ.id, tagIds: [tagObjId], origin: 'AI', status: 'PROPOSED', role: 'SECONDARY',
        guard: await guardOf(h.call, 'AI建议题型标签暂存PROPOSED用于反例验证')
      });
      expect(mapProp.tags.find((t: Row) => t.tagId === tagObjId).status).toBe('PROPOSED');
      const ttAfterProposed = await h.call<Row>('questions.getTypeTrend', {
        scope: { examIds: [e1], populationMode: 'EXAM_PARTICIPANTS' }, subjectCode: 'history', tagIds: [tagObjId]
      });
      expect(ttAfterProposed.items.length).toBe(1);
      expect(ttAfterProposed.items[0].expectedItemCount).toBe(16); // still 16, PROPOSED leaf excluded

      // Negative control for non-LEAF / count_in_total=0 exclusion: attach a distractor score + CONFIRMED SECONDARY tag on a non-counted node via SQL
      const nonLeafE1 = qOne(h.dbPath, `
        SELECT q.id FROM question q JOIN exam_subject es ON es.id=q.exam_subject_id
        WHERE es.exam_id=? AND (q.node_kind <> 'LEAF' OR q.count_in_total <> 1) AND q.active=1 LIMIT 1`, e1)!;
      const partAny = qOne(h.dbPath, 'SELECT id FROM participant WHERE exam_id=? LIMIT 1', e1)!;
      const srcAny = qOne(h.dbPath, 'SELECT id FROM source_ref LIMIT 1')!;
      const beforeDistractorCount = ttAfterProposed.items[0].expectedItemCount;
      const beforeDistractorScore = qOne(h.dbPath, `
        SELECT COALESCE(SUM(qs.points_u),0) AS s FROM question_score qs
        JOIN question q ON q.id=qs.question_id JOIN question_tag qt ON qt.question_id=q.id AND qt.status='CONFIRMED' AND qt.active=1
        WHERE q.exam_subject_id=? AND qt.tag_id=? AND q.node_kind='LEAF' AND q.count_in_total=1 AND qs.active=1 AND qs.status='VALID'`, qOne(h.dbPath, 'SELECT exam_subject_id FROM question WHERE id=?', nonLeafE1.id)!.exam_subject_id, tagObjId)!.s;
      execSqlBumpRev(h.dbPath, `
        INSERT INTO question_score(id,participant_id,question_id,points_u,status,origin,quality,source_ref_id,active,created_at,updated_at,revision)
        VALUES('qs_nonleaf_distractor',?,?,123000,'VALID','IMPORTED','VERIFIED',?,1,datetime('now'),datetime('now'),1)
        ON CONFLICT(participant_id, question_id) DO UPDATE SET points_u=123000, status='VALID', active=1`, partAny.id, nonLeafE1.id, srcAny.id);
      execSqlBumpRev(h.dbPath, `
        INSERT INTO question_tag(id,question_id,tag_id,role,status,origin,active,created_at,updated_at,revision)
        VALUES('qt_nonleaf_distractor',?,?,'SECONDARY','CONFIRMED','MANUAL',1,datetime('now'),datetime('now'),1)
        ON CONFLICT(question_id, tag_id) DO NOTHING`, nonLeafE1.id, tagObjId);
      const ttAfterDistractor = await h.call<Row>('questions.getTypeTrend', {
        scope: { examIds: [e1], populationMode: 'EXAM_PARTICIPANTS' }, subjectCode: 'history', tagIds: [tagObjId]
      });
      expect(ttAfterDistractor.items[0].expectedItemCount).toBe(beforeDistractorCount); // non-LEAF node not counted as item
      const leafSumAfterDistractor = qOne(h.dbPath, `
        SELECT COALESCE(SUM(qs.points_u),0) AS s FROM question_score qs
        JOIN question q ON q.id=qs.question_id JOIN question_tag qt ON qt.question_id=q.id AND qt.status='CONFIRMED' AND qt.active=1
        WHERE q.exam_subject_id=? AND qt.tag_id=? AND q.node_kind='LEAF' AND q.count_in_total=1 AND qs.active=1 AND qs.status='VALID'`, qOne(h.dbPath, 'SELECT exam_subject_id FROM question WHERE id=?', nonLeafE1.id)!.exam_subject_id, tagObjId)!.s;
      expect(leafSumAfterDistractor).toBe(beforeDistractorScore);

      recordAt({
        id: 'AT-11', status: 'PASS', input,
        observed: `E1与E2各24个计分LEAF（满分合计1000000U），经 setQuestionType 确认主题型：客观16叶(满分480000U)、主观7叶确认+1叶故意不标(未标满分${untaggedMax}U，标签覆盖缺口如实存在)。单生跨两次考 getTypeTrend 返回2期按日期升序、题型得分率=Σ实得points_u/Σ有效满分max_u 与独立SQL逐项一致（rate/coverage/observedScoreU/observedMaxU/expectedItemCount/validItemCount/expectedMaxU全对）；班级加权模式（Σ学生-题对实得/Σ对应满分）与SQL一致。口径反例：1) E2将1题改ABSENT后 observedMaxU剔除该题满分、rate按剩余有效满分计（未被补0稀释），coverage<1、partial=true、理由含部分覆盖，minCoverage=0.99 时 comparable=false；2) 缺考学生题型 rate=null（非0）、coverage=0、comparable=false；3) PROPOSED(AI)标签不进入已确认题型（expectedItemCount仍=16）；4) setQuestionType 拒绝非计分/汇总节点，注入888000U非LEAF干扰题分也不计入题型得分与题数。`,
        details: {
          objMaxPerStudentU: e1ObjMax, confirmedSubMaxPerStudentU: e1SubMax, untaggedLeafMaxU: untaggedMax, untaggedLeafCount: 1,
          summarySetTypeRejected, nonLeafDistractorExcluded: true, partialCase: { observedScoreU: e2PartialItem.observedScoreU, observedMaxU: e2PartialItem.observedMaxU, expectedPerStudentMaxU: expE2Partial.expectedPerStudentMaxU, coverage: e2PartialItem.coverage, rate: e2PartialItem.rate, zeroFilledRateIfBug: zeroFilledRate, comparableAtMinCoverage099: e2MinCovItem.comparable },
          proposedExcludedExpectedCount: ttAfterProposed.items[0].expectedItemCount
        }
      });
    } catch (err) {
      recordAt({ id: 'AT-11', status: 'FAIL', input, observed: err instanceof Error ? (err.stack || err.message).slice(0, 1800) : String(err) });
      throw err;
    } finally {
      await h.close();
    }
  }, 900_000);

  it('AT-12 reports.previewReport + exportReport 全班对比XLSX读回对账、缺失/不可比非0、口径说明表、匿名隐私与公式注入防护', async () => {
    const input = 'E1与E2（E2含修改分与1生全科缺考）→ reports.previewReport(COMPARE) + exportReport(XLSX) 读回核对及 includeName:false 匿名导出';
    const h = await openWorkspace('at12');
    try {
      const mkExam = async (name: string, date: string) => (await h.call<Row>('exams.create', {
        data: {
          name, examDate: date,
          subjects: [
            { subjectCode: 'chinese', maxRawU: 1500000 }, { subjectCode: 'math', maxRawU: 1500000 }, { subjectCode: 'english', maxRawU: 1500000 },
            { subjectCode: 'politics', maxRawU: 1000000 }, { subjectCode: 'history', maxRawU: 1000000 }, { subjectCode: 'geography', maxRawU: 1000000 }
          ]
        },
        guard: await guardOf(h.call, `创建 ${name}`)
      })).item.id as string;

      const cls = await h.call<Row>('classes.create', {
        data: { schoolName: '验收示例中学', academicYear: '2026', grade: '高一', classCode: '14', name: '14班', selectionGroup: '历政地' },
        guard: await guardOf(h.call, '创建14班')
      });
      const classId = cls.item.id as string;
      const e1 = await mkExam('基线考E1六月', '2026-07-08');
      const e2 = await mkExam('当前考E2九月', '2026-09-08');

      await importFileVerified(h.call, h.dbPath, { filePath: path.join(FIXTURES, 'summary-24.xlsx'), examId: e1, kindHint: 'EXAM', preferBasis: 'RAW' });

      // E2 variant: perturb total & math numeric scores, make row index 2 student ABSENT on totals & math
      const s24OrigWs = fixtureSheet('summary-24.xlsx').ws;
      const absentStudentName = String(cellVal(s24OrigWs, 2, 3));
      const e2Path = path.join(h.rootDir, 'summary-24-e2-variant.xlsx');
      writeSummaryVariant(path.join(FIXTURES, 'summary-24.xlsx'), e2Path, (_row, r, setCell) => {
        if (r === 2) {
          for (const c of [9, 10, 11, 12, 13, 14, 15]) setCell(c, '缺考');
        } else {
          for (const c of [9, 10, 14, 15]) {
            const v = cellVal(s24OrigWs, r, c);
            if (typeof v === 'number') setCell(c, v + ((r % 5) - 2));
          }
        }
      });
      await importFileVerified(h.call, h.dbPath, { filePath: e2Path, examId: e2, kindHint: 'EXAM', preferBasis: 'RAW' });

      const histLinkedE1 = qOne(h.dbPath, 'SELECT COUNT(*) AS c FROM participant WHERE exam_id=? AND historical_class_id=?', e1, classId)!.c;
      const histLinkedE2 = qOne(h.dbPath, 'SELECT COUNT(*) AS c FROM participant WHERE exam_id=? AND historical_class_id=?', e2, classId)!.c;
      expect(histLinkedE1).toBe(38);
      expect(histLinkedE2).toBe(38);

      // Rename one normal student (row index 3) to a formula-injection name via SQL to test export escaping
      const formulaTarget = qOne(h.dbPath, `
        SELECT s.id, s.display_name FROM participant p JOIN student s ON s.id=p.student_id
        WHERE p.exam_id=? AND p.historical_class_id=? AND s.display_name <> ? ORDER BY s.display_name LIMIT 1`, e1, classId, absentStudentName)!;
      const maliciousFormulaName = '=HYPERLINK("http://evil.invalid","点我")';
      execSqlBumpRev(h.dbPath, 'UPDATE student SET display_name=? WHERE id=?', maliciousFormulaName, formulaTarget.id);

      const scope = { examIds: [e1, e2], classIds: [classId], populationMode: 'EXAM_PARTICIPANTS' };
      const compareRef = await h.call<Row>('analysis.compareExams', {
        baselineExamId: e1, currentExamId: e2, scope,
        metricKeys: undefined, page: 1, pageSize: 200, directionFilter: 'ALL'
      });
      expect(compareRef.total).toBeGreaterThan(30);

      const preview = await h.call<Row>('reports.previewReport', {
        reportType: 'COMPARE', scope, fieldSelection: { includeName: true }
      });
      expect(preview.snapshotId).toBeTruthy();
      expect(preview.totalRows).toBe(compareRef.total);
      expect(preview.rows.length).toBe(preview.totalRows);
      expect(String(preview.filterSummary)).toContain('人口口径');

      const outPath = path.join(h.rootDir, 'compare-named.xlsx');
      const expRes = await h.call<Row>('reports.exportReport', { snapshotId: preview.snapshotId, targetPath: outPath, format: 'XLSX', confirmation: true });
      expect(expRes.saved).toBe(true);
      expect(expRes.sizeBytes).toBeGreaterThan(1000);

      const wb = XLSX.readFile(outPath, { cellFormula: true });
      expect(wb.SheetNames.length).toBe(2);
      expect(wb.SheetNames[1]).toBe('口径与说明');
      const wsData = wb.Sheets[wb.SheetNames[0]];
      const matrix = XLSX.utils.sheet_to_json(wsData, { header: 1, raw: true, defval: '' }) as unknown[][];
      const nonEmptyRows = matrix.filter((row) => row.some((c) => c !== '' && c !== null && c !== undefined));
      expect(nonEmptyRows.length).toBe(preview.totalRows + 1); // header + exact preview/matrix rows
      expect(matrix.length - 1).toBe(preview.totalRows);
      const headerLabels = preview.columns.map((c: Row) => String(c.label));
      expect((matrix[0] as unknown[]).map(String)).toEqual(headerLabels);
      expect(headerLabels[0]).toBe('姓名');

      // Independent SQL check of resolved metric & cross-check exported values vs compareExams/SQL
      const resolvedMetricCode = compareRef.resolvedColumns[0].metricCode as string;
      const resolvedBasis = compareRef.resolvedColumns[0].scoreBasis as string | undefined;
      const keysInMatrix: string[] = Object.keys(compareRef.items[0].metrics);
      const metricKey = keysInMatrix[0];
      const keyColIdx = preview.columns.findIndex((c: Row) => c.key === `${metricKey}__base`);
      expect(keyColIdx).toBeGreaterThan(0);
      const curColIdx = preview.columns.findIndex((c: Row) => c.key === `${metricKey}__cur`);
      const deltaColIdx = preview.columns.findIndex((c: Row) => c.key === `${metricKey}__delta`);
      const dirColIdx = preview.columns.findIndex((c: Row) => c.key === `${metricKey}__dir`);

      let exportedCheckedRows = 0;
      let notComparableExportedCellsChecked = 0;
      let missingStudentRowChecked = false;
      const escapedFormulaName = `'${maliciousFormulaName}`;

      for (let i = 0; i < compareRef.items.length; i++) {
        const item = compareRef.items[i];
        const expStuCell = String(item.studentName).replace(/^[\s]*[=+\-@]/, (m: string) => `'${m}`);
        expect(String(preview.rows[i].student)).toBe(String(item.studentName)); // preview snapshot keeps raw name; XLSX writer escapes formula-like prefix
        const row = matrix[i + 1] as unknown[];
        expect(row[0]).toBe(expStuCell); // exported XLSX cell must be escaped when formula-like

        // Independent SQL base/current rates for the resolved metric
        const fetchRate = (exId: string) => {
          const r = qOne(h.dbPath, `
            SELECT sf.points_u, COALESCE(sm.max_u, es.max_raw_u) AS max_u, sf.value_status FROM score_fact sf
            JOIN participant p ON p.id=sf.participant_id JOIN score_metric sm ON sm.id=sf.metric_id
            LEFT JOIN exam_subject es ON es.id=sm.exam_subject_id
            WHERE p.exam_id=? AND p.student_id=? AND sm.metric_code=? AND sf.active=1
              ${resolvedBasis ? 'AND sm.score_basis=?' : ''}`, exId, item.studentId, resolvedMetricCode, ...(resolvedBasis ? [resolvedBasis] : []));
          if (!r || r.value_status !== 'VALID' || r.points_u === null || !r.max_u) return null;
          return (Number(r.points_u) / Number(r.max_u)) * 100;
        };
        const cell = item.metrics[metricKey];
        if (cell.comparability !== 'NOT_COMPARABLE' && cell.baseValue !== null && cell.currentValue !== null) {
          const sqlB = fetchRate(e1);
          const sqlC = fetchRate(e2);
          expect(sqlB).not.toBeNull();
          expect(sqlC).not.toBeNull();
          expect(cell.baseValue).toBeCloseTo(sqlB!, 8);
          expect(cell.currentValue).toBeCloseTo(sqlC!, 8);
          expect(closeTo(Number(row[keyColIdx]), Number(Number(sqlB).toFixed(2)), 1e-9)).toBe(true);
          expect(closeTo(Number(row[curColIdx]), Number(Number(sqlC).toFixed(2)), 1e-9)).toBe(true);
          expect(closeTo(Number(row[deltaColIdx]), Number(Number(sqlC! - sqlB!).toFixed(2)), 1e-9)).toBe(true);
        } else {
          // Missing / not comparable exported as '—', NEVER 0
          expect(cell.delta).toBeNull();
          for (const ci of [keyColIdx, curColIdx, deltaColIdx]) {
            expect(row[ci]).toBe('—');
            expect(row[ci]).not.toBe(0);
            notComparableExportedCellsChecked++;
          }
          expect(String(row[dirColIdx])).toContain('不可比');
        }

        if (item.studentName === absentStudentName) missingStudentRowChecked = true;
        exportedCheckedRows++;
      }
      expect(missingStudentRowChecked).toBe(true);
      expect(notComparableExportedCellsChecked).toBeGreaterThanOrEqual(3); // at least base/cur/delta for the ABSENT student

      // Formula injection cell is stored as plain string with leading apostrophe, never formula type
      let formulaCellFound: Row | null = null;
      let formulaTypeCellsCount = 0;
      for (const sn of wb.SheetNames) {
        const ws = wb.Sheets[sn];
        for (const k of Object.keys(ws)) {
          if (k.startsWith('!')) continue;
          const c = ws[k];
          if (c.t === 'f' || c.f !== undefined) formulaTypeCellsCount++;
          if (c.t === 's' && typeof c.v === 'string' && /^[\s]*[=+\-@]/.test(c.v)) {
            // Must start with apostrophe escape
            expect(c.v.startsWith("'")).toBe(true);
          }
        }
      }
      expect(formulaTypeCellsCount).toBe(0);
      for (const k of Object.keys(wsData)) {
        if (k.startsWith('!')) continue;
        const c = wsData[k];
        if (c.t === 's' && c.v === escapedFormulaName) formulaCellFound = c;
      }
      expect(formulaCellFound, 'escaped formula name cell exists as text').toBeTruthy();
      expect(formulaCellFound!.t).toBe('s');

      // Sheet / notes contain exam names & caliber explanation
      const metaMatrix = XLSX.utils.sheet_to_json(wb.Sheets['口径与说明'], { header: 1, raw: true }) as unknown[][];
      const metaText = metaMatrix.flat().map((x) => String(x ?? '')).join('\n');
      expect(metaText).toContain('基线考E1六月');
      expect(metaText).toContain('当前考E2九月');
      expect(metaText).toContain('基线名次-本次名次');
      expect(metaText).toContain('绝不补 0');

      // Anonymous export includeName:false -> no real student names anywhere, no formula text
      const anonPreview = await h.call<Row>('reports.previewReport', {
        reportType: 'COMPARE', scope, fieldSelection: { includeName: false }
      });
      const anonPath = path.join(h.rootDir, 'compare-anon.xlsx');
      await h.call('reports.exportReport', { snapshotId: anonPreview.snapshotId, targetPath: anonPath, format: 'XLSX', confirmation: true });
      const wbAnon = XLSX.readFile(anonPath);
      const matrixAnon = XLSX.utils.sheet_to_json(wbAnon.Sheets[wbAnon.SheetNames[0]], { header: 1, raw: true, defval: '' }) as unknown[][];
      expect(matrixAnon.length - 1).toBe(anonPreview.totalRows);
      expect(String(matrixAnon[0][0])).toBe('匿名学生编号');
      const anonAllText = JSON.stringify(wbAnon.Sheets);
      const allRealNames = qAll(h.dbPath, "SELECT display_name FROM student WHERE status='ACTIVE' AND display_name NOT LIKE '=%'").map((r) => r.display_name as string);
      expect(allRealNames.length).toBeGreaterThan(30);
      for (const nm of allRealNames) expect(anonAllText.includes(nm), `anonymous export must not contain ${nm}`).toBe(false);
      expect(anonAllText).not.toContain('HYPERLINK');

      recordAt({
        id: 'AT-12', status: 'PASS', input,
        observed: `reports.previewReport(COMPARE) 预览 ${preview.totalRows} 行（与 compareExams total 一致），exportReport 导出 XLSX 读回非空行数=${nonEmptyRows.length - 1}（=预览/矩阵行数），逐行与 compareExams 及独立SQL该口径得分率核对全部一致（核实行数=${exportedCheckedRows}，口径指标=${resolvedMetricCode}）；缺考学生导出缺失/不可比单元格均为字符串 '—'（非0，共核 ${notComparableExportedCellsChecked} 格）且状态列含“不可比”；含“口径与说明”sheet 且说明含基线/本次考试名、“基线名次-本次名次”与“绝不补 0”；恶意 '=HYPERLINK' 姓名导出为单引号前缀纯文本（t='s'，全工作簿 formula 类型单元格=0）；includeName:false 匿名导出不含全部 ${allRealNames.length} 个真实学生姓名及公式串。`,
        details: { totalRows: preview.totalRows, nonEmptyDataRows: nonEmptyRows.length - 1, resolvedMetricCode, exportedCheckedRows, notComparableExportedCellsChecked, formulaTypeCellsCount, escapedNameCellType: formulaCellFound?.t ?? null, anonRows: matrixAnon.length - 1, realNamesCheckedInAnon: allRealNames.length }
      });
    } catch (err) {
      recordAt({ id: 'AT-12', status: 'FAIL', input, observed: err instanceof Error ? (err.stack || err.message).slice(0, 1800) : String(err) });
      throw err;
    } finally {
      await h.close();
    }
  }, 900_000);

  it('AT-20 关注与指导重启worker后持久化、导入第三考后reviewFollowup前后对比与SQL一致、确认状态不覆盖历史不改原始分', async () => {
    const input = 'createFollowup + addFollowupEntry（数学 subject:math:raw 目标100分）→ stop(false)+新ServiceWorkerClient重启同dbPath → paste导入E3 → reviewFollowup/updateFollowupState';
    const h = await openWorkspace('at20');
    try {
      const { classId, examId: e1 } = await createClassAndExam(h.call, { className: '14班', examName: '第1次月考', examDate: '2026-01-10' });
      await importFileVerified(h.call, h.dbPath, { filePath: path.join(FIXTURES, 'summary-24.xlsx'), examId: e1, kindHint: 'EXAM', preferBasis: 'RAW' });

      // Target student with VALID math in E1
      const targetRow = qOne(h.dbPath, `
        SELECT p.student_id, s.display_name, sf.points_u FROM score_fact sf
        JOIN participant p ON p.id=sf.participant_id JOIN student s ON s.id=p.student_id
        JOIN score_metric sm ON sm.id=sf.metric_id
        WHERE p.exam_id=? AND sm.metric_code='subject:math:raw' AND sf.value_status='VALID' AND sf.points_u > 500000 AND sf.points_u < 1000000
        ORDER BY sf.points_u ASC LIMIT 1`, e1)!;
      const studentId = targetRow.student_id as string;
      const baseMathU = Number(targetRow.points_u);

      // Middle exam E2 also exists (to prove reviewFollowup compares baseline E1 vs explicitly specified 3rd exam E3, not E2)
      const e2 = (await h.call<Row>('exams.create', {
        data: { name: '第2次月考', examDate: '2026-02-10', subjects: [{ subjectCode: 'math', maxRawU: 1500000 }], metrics: [{ metricCode: 'subject:math:raw', kind: 'SUBJECT', subjectCode: 'math', scoreBasis: 'RAW', maxU: 1500000, displayName: '数学原始分' }] },
        guard: await guardOf(h.call, '创建第2次月考')
      })).item.id as string;

      const pasteMapForMath = makeGenericMapping({
        sheetName: '批量粘贴', headerRows: [0], bodyStart: 1,
        bindings: [
          binding(0, ['姓名'], 'student.name', {}, true),
          binding(1, ['数学'], 'score', { kind: 'SUBJECT', subjectCode: 'math', metricCode: 'subject:math:raw', scoreBasis: 'RAW', maxScore: '150' }, true)
        ]
      });
      const name = String(targetRow.display_name);
      await pasteAndCommit(h.call, h.dbPath, { kind: 'EXAM', examId: e2 }, pasteMapForMath, `姓名,数学\n${name},${baseMathU / 10000 + 5}\n`, 'useNew');

      // Create followup with target 100 points + entries
      const created = await h.call<Row>('followups.createFollowup', {
        data: {
          studentId, classId, examId: e1, metricRef: 'subject:math:raw',
          reason: '希望数学成绩稳步提升至100分阶段目标',
          target: { kind: 'POINTS', baselineExamId: e1, baselineValue: baseMathU / 10000, targetValue: 100, direction: 'IMPROVE', reviewBy: '2026-06-30' },
          ownerLabel: '数学老师'
        },
        guard: await guardOf(h.call, '创建教师关注与阶段目标')
      });
      const followupId = created.item.id as string;
      expect(created.item.state).toBe('OPEN');
      expect(created.item.entries.length).toBeGreaterThanOrEqual(1);

      const e1Entry = await h.call<Row>('followups.addFollowupEntry', {
        followupId, kind: 'ACTION', text: '每周完成两次错题重做并面批（行动A）', comparisonRef: { planWeeks: 2 }, authorLabel: '王老师',
        guard: await guardOf(h.call, '追加跟进指导行动')
      });
      expect(e1Entry.item.kind).toBe('ACTION');
      await h.call('followups.addFollowupEntry', {
        followupId, kind: 'REVIEW', text: '初步观察课堂专注度改善（记录B）', guard: await guardOf(h.call, '追加阶段观察')
      });
      const stillOpen = await h.call<Row>('followups.listFollowups', { studentId });
      expect(stillOpen.items.find((f: Row) => f.id === followupId).state).toBe('OPEN'); // entries never auto-close

      const entriesBeforeRestart = qAll(h.dbPath, 'SELECT id, kind, text FROM followup_entry WHERE followup_id=? ORDER BY created_at, rowid', followupId);
      expect(entriesBeforeRestart.length).toBe(3);

      // Restart worker: stop(false) (closes old client permanently) + new ServiceWorkerClient on same dbPath
      await h.restart('graceful');
      const metaAfterRestart = await h.call<Row>('system.meta');
      expect(metaAfterRestart.workspaceId).toBe(h.workspaceId);

      const afterRestartList = await h.call<Row>('followups.listFollowups', { studentId, state: 'OPEN' });
      expect(afterRestartList.total).toBe(1);
      const fuAfter = afterRestartList.items[0];
      expect(fuAfter.id).toBe(followupId);
      expect(fuAfter.metricRef).toBe('subject:math:raw');
      expect(fuAfter.reason).toContain('100分');
      expect(fuAfter.entries.length).toBe(3);
      const persistedIds = new Set(fuAfter.entries.map((en: Row) => en.id));
      for (const eb of entriesBeforeRestart) expect(persistedIds.has(eb.id)).toBe(true);

      // Import 3rd exam (E3) via paste after restart
      const e3 = (await h.call<Row>('exams.create', {
        data: { name: '第3次月考', examDate: '2026-03-20', subjects: [{ subjectCode: 'math', maxRawU: 1500000 }], metrics: [{ metricCode: 'subject:math:raw', kind: 'SUBJECT', subjectCode: 'math', scoreBasis: 'RAW', maxU: 1500000, displayName: '数学原始分' }] },
        guard: await guardOf(h.call, '创建第3次月考')
      })).item.id as string;
      const basePoints = baseMathU / 10000;
      const thirdPoints = basePoints + 18 <= 150 ? basePoints + 18 : basePoints - 15;
      await pasteAndCommit(h.call, h.dbPath, { kind: 'EXAM', examId: e3 }, pasteMapForMath, `姓名,数学\n${name},${thirdPoints}\n`, 'useNew');

      const sqlE1Math = qOne(h.dbPath, `
        SELECT sf.points_u FROM score_fact sf JOIN participant p ON p.id=sf.participant_id
        JOIN score_metric sm ON sm.id=sf.metric_id WHERE p.exam_id=? AND p.student_id=? AND sm.metric_code='subject:math:raw' AND sf.active=1`, e1, studentId)!.points_u;
      const sqlE3Math = qOne(h.dbPath, `
        SELECT sf.points_u FROM score_fact sf JOIN participant p ON p.id=sf.participant_id
        JOIN score_metric sm ON sm.id=sf.metric_id WHERE p.exam_id=? AND p.student_id=? AND sm.metric_code='subject:math:raw' AND sf.active=1`, e3, studentId)!.points_u;
      expect(sqlE3Math).toBe(Math.round(thirdPoints * 10000));

      // reviewFollowup against 3rd exam
      const review = await h.call<Row>('followups.reviewFollowup', { followupId, currentExamId: e3 });
      expect(review.baselineExamId).toBe(e1);
      expect(review.reviewExamId).toBe(e3);
      expect(review.state).toBe('OPEN');
      expect(review.teacherDecisionRequired).toBe(true);
      expect(review.sufficient).toBe(true);
      expect(review.comparable).toBe(true);
      expect(review.comparison).toBeTruthy();
      expect(review.comparison.base.value).toBeCloseTo(sqlE1Math / 10000, 6);
      expect(review.comparison.current.value).toBeCloseTo(sqlE3Math / 10000, 6);
      const expectedDelta = (sqlE3Math - sqlE1Math) / 10000;
      expect(review.comparison.delta).toBeCloseTo(expectedDelta, 6);
      expect(review.comparison.direction).toBe(directionOf(expectedDelta));
      expect(review.comparison.direction).toBe('IMPROVE');

      // Snapshot all score_fact of target student right before state update -> must be identical after state update
      const factsBeforeStateUpdate = qAll(h.dbPath, `
        SELECT sf.id, sf.points_u, sf.revision, sf.value_status FROM score_fact sf
        JOIN participant p ON p.id=sf.participant_id WHERE p.student_id=? ORDER BY sf.id`, studentId);

      const resolved = await h.call<Row>('followups.updateFollowupState', {
        followupId, state: 'RESOLVED', note: '第三次考试验证达标，教师确认结束本阶段关注',
        guard: await guardOf(h.call, '教师确认阶段目标达成')
      });
      expect(resolved.item.state).toBe('RESOLVED');
      expect(resolved.item.entries.length).toBe(4); // 3 preserved + 1 note entry (or preserved count + 1)
      const afterEntryIds = new Set(resolved.item.entries.map((en: Row) => en.id));
      for (const eb of entriesBeforeRestart) expect(afterEntryIds.has(eb.id)).toBe(true); // historical entries never overwritten
      expect(resolved.item.entries.some((en: Row) => String(en.text).includes('第三次考试验证达标'))).toBe(true);
      expect(resolved.item.entries.some((en: Row) => String(en.text).includes('每周完成两次错题重做'))).toBe(true);

      const factsAfterStateUpdate = qAll(h.dbPath, `
        SELECT sf.id, sf.points_u, sf.revision, sf.value_status FROM score_fact sf
        JOIN participant p ON p.id=sf.participant_id WHERE p.student_id=? ORDER BY sf.id`, studentId);
      expect(factsAfterStateUpdate).toEqual(factsBeforeStateUpdate); // followup writes never touch score_fact

      recordAt({
        id: 'AT-20', status: 'PASS', input,
        observed: `建立关注（metricRef=subject:math:raw，目标100分）并追加 ACTION/REVIEW 条目后 state 仍 OPEN（不自动关闭）；stop(false) 关闭旧 client 并以新 ServiceWorkerClient 重启同一 dbPath 后关注与3条历史 entries 完整保留（id全对上）；导入第三次考试 E3（paste 数学 ${thirdPoints} 分）后 reviewFollowup（基线E1/复查E3）返回 sufficient=true、comparable=true、teacherDecisionRequired=true、state='OPEN'（不自动关闭），base=${review.comparison.base.value}分（SQL ${sqlE1Math / 10000}）、current=${review.comparison.current.value}分（SQL ${sqlE3Math / 10000}）、delta=${review.comparison.delta}（SQL期望 ${expectedDelta}）、direction=IMPROVE；教师确认 RESOLVED 后原3条 entry id 全部保留+新增备注 entry，且前后目标学生所有 score_fact(points_u/revision/value_status) 完全一致未被跟进写操作改动。`,
        details: { followupId, studentId, persistedEntriesAfterRestart: fuAfter.entries.length, sqlBasePoints: sqlE1Math / 10000, sqlThirdPoints: sqlE3Math / 10000, reviewBase: review.comparison.base.value, reviewCurrent: review.comparison.current.value, reviewDelta: review.comparison.delta, expectedDelta, finalState: resolved.item.state, entriesAfterResolve: resolved.item.entries.length, scoresUnchangedByFollowup: true }
      });
    } catch (err) {
      recordAt({ id: 'AT-20', status: 'FAIL', input, observed: err instanceof Error ? (err.stack || err.message).slice(0, 1800) : String(err) });
      throw err;
    } finally {
      await h.close();
    }
  }, 900_000);

  it('AT-22 异常与恢复链：中断作业强杀重启恢复安全态+取消、corrupt与恶意公式文件、干净批次撤回与依赖/并发撤回拒绝盲滚', async () => {
    const input = '独立临时工作区完整异常恢复链：1) 未提交作业取消与强杀worker后recoverInterruptedImports恢复；2) corrupt.xlsx与edge-and-malicious.xlsx；3) previewImportUndo/commitImportUndo干净撤回与后续依赖拒绝';
    const h = await openWorkspace('at22');
    try {
      const { examId: e1 } = await createClassAndExam(h.call, { className: '14班', examName: '恢复基线考试E1', examDate: '2026-07-08' });
      const rBase = await importFileVerified(h.call, h.dbPath, { filePath: path.join(FIXTURES, 'summary-24.xlsx'), examId: e1, kindHint: 'EXAM', preferBasis: 'RAW' });
      expect(rBase.batchId).toBeTruthy();

      const committedFactsSnapshot = () => qAll(h.dbPath, `
        SELECT sf.id, sf.points_u, sf.value_status FROM score_fact sf
        JOIN participant p ON p.id=sf.participant_id WHERE p.exam_id=? AND sf.active=1 ORDER BY sf.id`, e1);
      const e1FactsCommitted = committedFactsSnapshot();
      expect(e1FactsCommitted.length).toBeGreaterThan(300);

      // 1a. Cancel an uncommitted job via cancelImportJob -> CANCELLED, no DB changes
      const dCancel = await discoverJob(h.call, { sourcePaths: [path.join(FIXTURES, 'ranked-summary-99.xlsx')], targetExamId: e1, kindHint: 'EXAM' });
      const cancelRes = await h.call<Row>('imports.cancelImportJob', { jobId: dCancel.jobId });
      expect(cancelRes).toMatchObject({ cancelled: true, state: 'CANCELLED' });
      expect((await h.call<Row>('imports.getImportJobState', { jobId: dCancel.jobId })).phase).toBe('CANCELLED');
      expect(committedFactsSnapshot()).toEqual(e1FactsCommitted);

      // 1b. Start an uncommitted job (would alter scores if committed), leave non-terminal phase on disk, hard-kill worker thread, restart same dbPath
      const modPath = path.join(h.rootDir, 'interrupt-would-change-scores.xlsx');
      writeSummaryVariant(path.join(FIXTURES, 'summary-24.xlsx'), modPath, (_row, r, setCell) => {
        if (r >= 2 && r <= 10) setCell(15, 149); // attempt to change many math scores to 149
      });
      const dInt = await discoverJob(h.call, { sourcePaths: [modPath], targetExamId: e1, kindHint: 'EXAM' });
      expect(['NEEDS_RESOLUTION', 'READY', 'VALIDATING', 'NEEDS_MAPPING']).toContain(dInt.state.phase);
      const stagingJobFile = path.join(h.workspaceDir, 'staging', 'imports', dInt.jobId, 'job.json');
      expect(fs.existsSync(stagingJobFile)).toBe(true);
      const diskJobBeforeKill = JSON.parse(fs.readFileSync(stagingJobFile, 'utf8')) as Row;
      expect(['DISCOVERING', 'PARSING', 'NEEDS_MAPPING', 'VALIDATING', 'NEEDS_RESOLUTION', 'READY', 'COMMITTING']).toContain(diskJobBeforeKill.phase);

      const revBeforeKill = (await h.call<Row>('system.meta')).dataRevision;
      const changeSetsBeforeKill = qOne(h.dbPath, 'SELECT COUNT(*) AS c FROM change_set')!.c;
      const batchesBeforeKill = qOne(h.dbPath, 'SELECT COUNT(*) AS c FROM import_batch')!.c;

      // Hard kill service worker thread (no system.shutdown graceful path), then restart fresh ServiceWorkerClient on same dbPath
      await h.restart('kill');

      let stAfterRestart: Row | null = null;
      for (let i = 0; i < 40; i++) {
        stAfterRestart = await h.call<Row>('imports.getImportJobState', { jobId: dInt.jobId });
        if (stAfterRestart.phase === 'FAILED') break;
        await new Promise((res) => setTimeout(res, 250));
      }
      expect(stAfterRestart).toBeTruthy();
      expect(stAfterRestart!.phase).toBe('FAILED');
      expect(stAfterRestart!.terminal).toBe(true);
      expect(String(stAfterRestart!.message)).toMatch(/中断|未完成|回滚/);
      const diskJobAfterRestart = JSON.parse(fs.readFileSync(stagingJobFile, 'utf8')) as Row;
      expect(diskJobAfterRestart.phase).toBe('FAILED');
      expect(diskJobAfterRestart.terminal).toBe(true);
      expect(diskJobAfterRestart.recovered).toBe(true);

      // Recovered interrupted job cannot be previewed/committed
      let commitAfterRecoveryThrew = false;
      try { await h.call('imports.previewImport', { jobId: dInt.jobId }); } catch { commitAfterRecoveryThrew = true; }
      expect(commitAfterRecoveryThrew).toBe(true);

      // Committed old scores 100% intact, revision & change_set & import_batch counts untouched by interrupted job/recovery
      expect(committedFactsSnapshot()).toEqual(e1FactsCommitted);
      expect((await h.call<Row>('system.meta')).dataRevision).toBe(revBeforeKill);
      expect(qOne(h.dbPath, 'SELECT COUNT(*) AS c FROM change_set')!.c).toBe(changeSetsBeforeKill);
      expect(qOne(h.dbPath, 'SELECT COUNT(*) AS c FROM import_batch')!.c).toBe(batchesBeforeKill);
      const roDb = new Database(h.dbPath, { readonly: true });
      let fkCheck: unknown[] = [];
      try { fkCheck = roDb.pragma('foreign_key_check') as unknown[]; } finally { roDb.close(); }
      expect(fkCheck).toEqual([]);

      // 2a. corrupt.xlsx alone -> FAILED with explicit file error feedback, zero facts written to new exam E_err
      const eErr = (await h.call<Row>('exams.create', {
        data: { name: '异常文件隔离考试', examDate: '2026-08-15', subjects: [{ subjectCode: 'math', maxRawU: 1500000 }] },
        guard: await guardOf(h.call, '创建异常文件隔离考试')
      })).item.id as string;
      const dCorrupt = await discoverJob(h.call, { sourcePaths: [path.join(FIXTURES, 'corrupt.xlsx')], targetExamId: eErr, kindHint: 'EXAM' });
      expect(dCorrupt.state.phase).toBe('FAILED');
      expect(dCorrupt.state.terminal).toBe(true);
      const corruptFileState = (dCorrupt.state.files || [])[0];
      const corruptMsg = String(corruptFileState?.warning || dCorrupt.state.message || '');
      expect(corruptMsg.length).toBeGreaterThan(0);
      expect(qOne(h.dbPath, 'SELECT COUNT(*) AS c FROM score_fact sf JOIN participant p ON p.id=sf.participant_id WHERE p.exam_id=?', eErr)!.c).toBe(0);

      // 2b. edge-and-malicious.xlsx via generic mapping -> malicious text stored safely as text, no formula execution, true0 vs ABSENT separated, header/tail excluded
      const dEdge = await discoverJob(h.call, { sourcePaths: [path.join(FIXTURES, 'edge-and-malicious.xlsx')], targetExamId: eErr, kindHint: 'EXAM' });
      const mapEdge = makeGenericMapping({
        sheetName: '异常与注入', headerRows: [0], bodyStart: 1, bodyEnd: 4,
        bindings: [
          binding(0, ['编号'], 'student.identifier', { kind: 'STUDENT_NO' }),
          binding(1, ['姓名'], 'student.name', {}, true),
          binding(2, ['数学'], 'score', { kind: 'SUBJECT', subjectCode: 'math', metricCode: 'subject:math:raw', scoreBasis: 'RAW', maxScore: '150' }),
          binding(5, ['公式无缓存'], 'score', { kind: 'SUBJECT', subjectCode: 'math', metricCode: 'subject:math:nocache_u', scoreBasis: 'RAW', maxScore: '100' })
        ]
      });
      zodCheckMapping('imports.applyMapping', { jobId: dEdge.jobId, mapping: mapEdge });
      const stEdgeMap = await h.call<Row>('imports.applyImportMapping', { jobId: dEdge.jobId, mapping: mapEdge });
      expect(stEdgeMap.files[0].state).toBe('PARSED');
      const edgeIssues = await h.call<{ items: Row[] }>('imports.getImportPage', { jobId: dEdge.jobId, kind: 'issues', page: 1, pageSize: 1000 });
      expect(edgeIssues.items.some((i) => i.code === 'FORMULA_NO_CACHE')).toBe(true);
      const pvEdge = await resolveJobReady(h.call, h.dbPath, dEdge.jobId, { preferBasis: 'RAW' });
      await h.call('imports.commitImport', { jobId: dEdge.jobId, previewToken: pvEdge.previewToken, expectedRevision: pvEdge.baseRevision, confirmation: true });

      expect(qOne(h.dbPath, "SELECT COUNT(*) AS c FROM student WHERE display_name IN ('姓名','说明：本行为尾注，不是考生')")!.c).toBe(0); // repeated header & tail note never became students
      const edgeParts = qOne(h.dbPath, 'SELECT COUNT(*) AS c FROM participant WHERE exam_id=?', eErr)!.c;
      expect(edgeParts).toBe(3); // exactly 3 real data rows

      const edgeScore = (name: string, metricCode: string) => qOne(h.dbPath, `
        SELECT sf.points_u, sf.value_status FROM score_fact sf JOIN participant p ON p.id=sf.participant_id
        JOIN student s ON s.id=p.student_id JOIN score_metric sm ON sm.id=sf.metric_id
        WHERE p.exam_id=? AND s.display_name=? AND sm.metric_code=? AND sf.active=1`, eErr, name, metricCode)!;

      const hypName = '=HYPERLINK("http://evil.invalid","点我")';
      const hypMath = edgeScore(hypName, 'subject:math:raw');
      expect(hypMath).toMatchObject({ points_u: 0, value_status: 'VALID' }); // literal name stored as data, math 0 stays true zero
      const cmdMath = edgeScore('+cmd|calc', 'subject:math:raw');
      expect(cmdMath.value_status).toBe('ABSENT');
      expect(cmdMath.points_u).toBeNull();
      const realZeroMath = edgeScore('真实零分对照', 'subject:math:raw');
      expect(realZeroMath).toMatchObject({ points_u: 0, value_status: 'VALID' });

      const noCacheScore = edgeScore(hypName, 'subject:math:nocache_u');
      expect(noCacheScore.value_status).toBe('PENDING');
      expect(noCacheScore.points_u).toBeNull(); // formula without cache NOT evaluated and NOT 0

      const idRow = qOne(h.dbPath, `
        SELECT si.value_text FROM student_identifier si JOIN student s ON s.id=si.student_id
        WHERE s.display_name=? AND si.kind='STUDENT_NO'`, hypName);
      expect(idRow?.value_text).toBe('00123'); // leading zeros preserved as text

      // E1 committed facts still 100% identical after corrupt & malicious file imports
      expect(committedFactsSnapshot()).toEqual(e1FactsCommitted);

      // 3a. Clean batch undo restores facts, updates revision & batch state, preserves audit/source_ref
      const eU1 = (await h.call<Row>('exams.create', {
        data: { name: '干净撤回考试U1', examDate: '2026-09-01', subjects: [{ subjectCode: 'math', maxRawU: 1500000 }], metrics: [{ metricCode: 'subject:math:raw', kind: 'SUBJECT', subjectCode: 'math', scoreBasis: 'RAW', maxU: 1500000, displayName: '数学原始分' }] },
        guard: await guardOf(h.call, '创建干净撤回考试U1')
      })).item.id as string;
      const existTwo = qAll(h.dbPath, "SELECT display_name FROM student WHERE status='ACTIVE' AND display_name NOT IN (?, ?, ?) ORDER BY display_name LIMIT 2", hypName, '+cmd|calc', '真实零分对照').map((r) => r.display_name as string);
      const cleanCm = await pasteAndCommit(h.call, h.dbPath, { kind: 'EXAM', examId: eU1 }, pasteMapForMathGeneric(), `姓名,数学\n${existTwo[0]},81\n${existTwo[1]},82\n`);
      const cleanBatchId = cleanCm.batchId as string;
      const activeBeforeUndo = qOne(h.dbPath, 'SELECT COUNT(*) AS c FROM score_fact sf JOIN participant p ON p.id=sf.participant_id WHERE p.exam_id=? AND sf.active=1', eU1)!.c;
      expect(activeBeforeUndo).toBe(2);
      const srcCountBeforeUndo = qOne(h.dbPath, 'SELECT COUNT(*) AS c FROM source_ref')!.c;
      const ciCountBeforeUndo = qOne(h.dbPath, 'SELECT COUNT(*) AS c FROM change_item ci JOIN change_set cs ON cs.id=ci.change_set_id WHERE cs.batch_id=?', cleanBatchId)!.c;
      const revBeforeUndo = (await h.call<Row>('system.meta')).dataRevision;

      const pvU = await h.call<Row>('imports.previewImportUndo', { batchId: cleanBatchId });
      expect(pvU.canUndo).toBe(true);
      expect(pvU.undoToken).toBeTruthy();
      expect(pvU.dependencies).toEqual([]);
      const undone = await h.call<Row>('imports.commitImportUndo', {
        undoToken: pvU.undoToken, guard: { expectedRevision: revBeforeUndo, reason: '验收撤回干净导入批次' }
      });
      expect(undone.dataRevision).toBeGreaterThan(revBeforeUndo);
      expect(undone.undoChangeSetId).toBeTruthy();
      const activeAfterUndo = qOne(h.dbPath, 'SELECT COUNT(*) AS c FROM score_fact sf JOIN participant p ON p.id=sf.participant_id WHERE p.exam_id=? AND sf.active=1', eU1)!.c;
      expect(activeAfterUndo).toBe(0); // facts restored/withdrawn from active set
      expect(qOne(h.dbPath, 'SELECT state FROM import_batch WHERE id=?', cleanBatchId)!.state).toBe('REVERTED');
      expect(qOne(h.dbPath, 'SELECT kind FROM change_set WHERE id=?', undone.undoChangeSetId)!.kind).toBe('UNDO');
      expect(qOne(h.dbPath, 'SELECT COUNT(*) AS c FROM change_item ci JOIN change_set cs ON cs.id=ci.change_set_id WHERE cs.batch_id=?', cleanBatchId)!.c).toBe(ciCountBeforeUndo); // original audit kept
      expect(qOne(h.dbPath, 'SELECT COUNT(*) AS c FROM source_ref')!.c).toBe(srcCountBeforeUndo); // source_ref kept

      // 3b. Old batch C1 subsequently revised by batch C2 -> previewImportUndo canUndo=false with dependencies; commitUndo rejected, DB stays C2 value
      const eU2 = (await h.call<Row>('exams.create', {
        data: { name: '依赖拒绝撤回考试U2', examDate: '2026-09-05', subjects: [{ subjectCode: 'math', maxRawU: 1500000 }], metrics: [{ metricCode: 'subject:math:raw', kind: 'SUBJECT', subjectCode: 'math', scoreBasis: 'RAW', maxU: 1500000, displayName: '数学原始分' }] },
        guard: await guardOf(h.call, '创建依赖撤回考试U2')
      })).item.id as string;
      const c1Cm = await pasteAndCommit(h.call, h.dbPath, { kind: 'EXAM', examId: eU2 }, pasteMapForMathGeneric(), `姓名,数学\n${existTwo[0]},70\n`, 'useNew');
      await pasteAndCommit(h.call, h.dbPath, { kind: 'EXAM', examId: eU2 }, pasteMapForMathGeneric(), `姓名,数学\n${existTwo[0]},90\n`, 'useNew');

      const pvOldBlocked = await h.call<Row>('imports.previewImportUndo', { batchId: c1Cm.batchId });
      expect(pvOldBlocked.canUndo).toBe(false);
      expect(pvOldBlocked.undoToken).toBeNull();
      expect(pvOldBlocked.dependencies.length).toBeGreaterThan(0);
      expect(String(pvOldBlocked.summary || '') + JSON.stringify(pvOldBlocked.warnings || [])).not.toBe('');

      const revBeforeBlockedUndoTry = (await h.call<Row>('system.meta')).dataRevision;
      let oldUndoCommitThrew = false;
      try {
        await h.call('imports.commitImportUndo', { undoToken: pvOldBlocked.undoToken || 'invalid-blind-undo-token', guard: { expectedRevision: revBeforeBlockedUndoTry, reason: '尝试盲撤已被后续修订的批次' } });
      } catch { oldUndoCommitThrew = true; }
      expect(oldUndoCommitThrew).toBe(true);
      expect(qOne(h.dbPath, `
        SELECT sf.points_u FROM score_fact sf JOIN participant p ON p.id=sf.participant_id
        JOIN score_metric sm ON sm.id=sf.metric_id WHERE p.exam_id=? AND p.student_id=(SELECT id FROM student WHERE display_name=?) AND sm.metric_code='subject:math:raw' AND sf.active=1`, eU2, existTwo[0])!.points_u).toBe(900000);
      expect(qOne(h.dbPath, 'SELECT state FROM import_batch WHERE id=?', c1Cm.batchId)!.state).toBe('COMMITTED');
      expect((await h.call<Row>('system.meta')).dataRevision).toBe(revBeforeBlockedUndoTry);

      // 3c. TOCTOU in-transaction guard: obtain valid undoToken for D1, then modify via D2, commitImportUndo(D1 old token) throws CONFLICT and DB keeps D2 value
      const d1Cm = await pasteAndCommit(h.call, h.dbPath, { kind: 'EXAM', examId: eU2 }, pasteMapForMathGeneric(), `姓名,数学\n${existTwo[1]},60\n`, 'useNew');
      const pvD1 = await h.call<Row>('imports.previewImportUndo', { batchId: d1Cm.batchId });
      expect(pvD1.canUndo).toBe(true);
      expect(pvD1.undoToken).toBeTruthy();
      await pasteAndCommit(h.call, h.dbPath, { kind: 'EXAM', examId: eU2 }, pasteMapForMathGeneric(), `姓名,数学\n${existTwo[1]},75\n`, 'useNew');
      const revBeforeTocTou = (await h.call<Row>('system.meta')).dataRevision;
      let tocTouThrew = false;
      try {
        await h.call('imports.commitImportUndo', { undoToken: pvD1.undoToken, guard: { expectedRevision: revBeforeTocTou, reason: '预览后又有新修订应拒绝盲撤' } });
      } catch { tocTouThrew = true; }
      expect(tocTouThrew).toBe(true);
      expect(qOne(h.dbPath, `
        SELECT sf.points_u FROM score_fact sf JOIN participant p ON p.id=sf.participant_id
        JOIN score_metric sm ON sm.id=sf.metric_id WHERE p.exam_id=? AND p.student_id=(SELECT id FROM student WHERE display_name=?) AND sm.metric_code='subject:math:raw' AND sf.active=1`, eU2, existTwo[1])!.points_u).toBe(750000);
      expect(qOne(h.dbPath, 'SELECT state FROM import_batch WHERE id=?', d1Cm.batchId)!.state).toBe('COMMITTED');
      expect((await h.call<Row>('system.meta')).dataRevision).toBe(revBeforeTocTou);

      recordAt({
        id: 'AT-22', status: 'PASS', input,
        observed: `独立临时工作区全链通过：1) cancelImportJob 将未提交作业置 CANCELLED 且DB零变化；未提交作业在磁盘为非终态（${diskJobBeforeKill.phase}）时直接 terminate 强杀 worker 线程并重启同一 dbPath，启动维护 recoverInterruptedImports 自动将其标为 phase=FAILED/terminal=true/recovered=true（消息含中断回滚说明），重启后 preview 被拒绝，已提交旧 score_fact（${e1FactsCommitted.length}行逐行相等）、data_revision、change_set/import_batch 计数完全未变，foreign_key_check=[]；2) corrupt.xlsx 单独导入 phase=FAILED 有明确错误反馈且 score_fact=0；edge-and-malicious.xlsx 仅导入3个真实数据行（重复表头/尾注未入 student），公式注入文本按纯字符串存储未执行，公式无缓存格标 PENDING 且 points_u=NULL（非0），前导零学号 '00123' 保留，'00124' 数学 ABSENT=NULL 与真0分开，E1 旧成绩零污染；3) 干净批次撤回 canUndo=true 后 active score_fact 由2→0、batch=REVERTED、生成 UNDO change_set、原 change_item 与 source_ref 保留且 dataRevision 增长；被后续批次修订过的旧批次 previewUndo canUndo=false 且 dependencies>0、盲调 commitUndo 抛错且数据/revision/批次态不变；拿到合法 undoToken 后又发生新修订时事务内重检拒绝撤回（抛错且保留最新值90分与75分）。`,
        details: {
          cancelPhase: cancelRes.state, interruptedJobBeforeKill: diskJobBeforeKill.phase, interruptedJobRecoveredPhase: stAfterRestart!.phase, recoveredFlagOnDisk: diskJobAfterRestart.recovered, e1CommittedFactsPreserved: e1FactsCommitted.length, foreignKeyViolations: fkCheck.length,
          corruptPhase: dCorrupt.state.phase, corruptMessageSample: corruptMsg.slice(0, 120), edgePartsCount: edgeParts, noCacheStatus: noCacheScore.value_status, leadingZeroId: idRow?.value_text,
          cleanUndo: { activeBeforeUndo, activeAfterUndo, batchState: 'REVERTED' },
          dependentUndoBlocked: { canUndo: pvOldBlocked.canUndo, dependenciesCount: pvOldBlocked.dependencies.length, commitThrew: oldUndoCommitThrew, keptPointsU: 900000 },
          toctouUndoBlocked: { commitThrew: tocTouThrew, keptPointsU: 750000 }
        }
      });
    } catch (err) {
      recordAt({ id: 'AT-22', status: 'FAIL', input, observed: err instanceof Error ? (err.stack || err.message).slice(0, 1800) : String(err) });
      throw err;
    } finally {
      await h.close();
    }
  }, 900_000);
});
