import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { ServiceWorkerClient } from '@main/workers/client';
import { AIManager } from '@main/ai/index';
import type { AiServiceBridge } from '@main/ai/types';
import type { AIRequest, AIResult, AIRunEvent } from '@shared/contracts/ai';
import { computeSourceFingerprint } from '../source-fingerprint';

const requireLocal = createRequire(__filename);
const Database = requireLocal('better-sqlite3') as typeof import('better-sqlite3');
const XLSX = requireLocal('xlsx') as typeof import('xlsx');
export { XLSX };

export const FIXTURES = path.resolve(process.cwd(), 'tests/fixtures');
export const EVIDENCE_DIR = path.resolve(process.cwd(), 'docs/execution/evidence');
export const AT_PARTS_DIR = path.join(EVIDENCE_DIR, 'at-parts');

export type CallFn = <T = any>(op: string, payload?: unknown, timeoutMs?: number) => Promise<T>;

export interface TestWorkspace {
  rootDir: string;
  workspaceDir: string;
  dbPath: string;
  workspaceId: string;
  client: ServiceWorkerClient;
  call: CallFn;
  stop: () => Promise<void>;
}

export async function createTestWorkspace(prefix: string, workspaceId?: string): Promise<TestWorkspace> {
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), `st-at-${prefix}-`));
  const workspaceDir = path.join(rootDir, 'ws');
  const wsId = workspaceId || `ws-${prefix}-${crypto.randomBytes(4).toString('hex')}`;
  fs.mkdirSync(path.join(workspaceDir, 'objects/sha256'), { recursive: true });
  fs.mkdirSync(path.join(workspaceDir, 'staging'), { recursive: true });
  fs.mkdirSync(path.join(workspaceDir, 'backups'), { recursive: true });
  fs.mkdirSync(path.join(workspaceDir, 'logs'), { recursive: true });
  const dbPath = path.join(workspaceDir, 'academic.sqlite');
  const client = new ServiceWorkerClient({
    workerScriptPath: path.resolve('.vite/build/service-worker.js'),
    parserBundlePath: path.resolve('.vite/build/parser-worker.js'),
    dbPath,
    workspaceDir,
    workspaceId: wsId
  });
  await client.start(60_000);
  const call: CallFn = (op, payload, timeoutMs = 240_000) => client.call(op, payload, { timeoutMs });
  return {
    rootDir,
    workspaceDir,
    dbPath,
    workspaceId: wsId,
    client,
    call,
    stop: async () => {
      try { await client.stop(false); } catch { /* ignore */ }
      // Do not delete workspace immediately here so restored comparison can read it; caller cleans rootDir.
    }
  };
}

export function cleanupDir(dir: string): void {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 15, retryDelay: 200 });
  } catch { /* best-effort temp cleanup; never mask test result with OS file lock timing */ }
}

export function sqlQuery<T = Record<string, any>>(dbPath: string, sql: string, ...params: unknown[]): T[] {
  const db = new Database(dbPath, { readonly: true, fileMustExist: true });
  try { return db.prepare(sql).all(...params) as T[]; } finally { db.close(); }
}

export function sqlGet<T = Record<string, any>>(dbPath: string, sql: string, ...params: unknown[]): T {
  const rows = sqlQuery<T>(dbPath, sql, ...params);
  return rows[0];
}

export async function createClassAndExam(
  call: CallFn,
  opts?: { className?: string; examName?: string; examDate?: string; selectionGroup?: string }
): Promise<{ classId: string; examId: string; dataRevision: number }> {
  const init = await call<{ dataRevision: number }>('system.initializeInternal');
  let rev = init.dataRevision;
  const cls = await call<{ item: { id: string }; dataRevision?: number }>('classes.create', {
    data: {
      schoolName: '验收示例中学',
      academicYear: '2026',
      grade: '高二',
      classCode: '14',
      name: opts?.className || '高二14班',
      selectionGroup: opts?.selectionGroup || '历政地'
    },
    guard: { expectedRevision: rev }
  });
  rev = cls.dataRevision ?? rev + 1;
  const exam = await call<{ item: { id: string }; dataRevision?: number }>('exams.create', {
    data: {
      name: opts?.examName || '期末水平调研(6月)',
      examDate: opts?.examDate || '2026-07-08',
      examType: '期末',
      academicTerm: '高一下',
      subjects: [
        { subjectCode: 'chinese', maxRawU: 1500000 }, { subjectCode: 'math', maxRawU: 1500000 }, { subjectCode: 'english', maxRawU: 1500000 },
        { subjectCode: 'politics', maxRawU: 1000000 }, { subjectCode: 'history', maxRawU: 1000000 }, { subjectCode: 'geography', maxRawU: 1000000 }
      ]
    },
    guard: { expectedRevision: rev }
  });
  rev = exam.dataRevision ?? rev + 1;
  return { classId: cls.item.id, examId: exam.item.id, dataRevision: rev };
}

export async function resolvePreview(
  call: CallFn,
  jobId: string,
  opts?: { preferBasis?: 'RAW' | 'OTHER' | 'ASSIGNED'; conflictAction?: 'useExisting' | 'useNew' | 'skip' }
): Promise<any> {
  const preferBasis = opts?.preferBasis || 'RAW';
  const conflictAction = opts?.conflictAction || 'useExisting';
  const tryResolve = async (resolutions: Array<Record<string, unknown>>) => {
    try { await call('imports.resolveImportCandidates', { jobId, resolutions }); } catch { /* group not applicable */ }
  };
  let preview: any = null;
  for (let round = 0; round < 14; round++) {
    preview = await call<any>('imports.previewImport', { jobId });
    if (!preview.resolutionsRequired && preview.issueCounts.blocker === 0) return preview;

    await tryResolve([{ group: 'ALL_OTHER_BASIS', action: 'confirmBasis', scoreBasis: preferBasis, reason: '验收确认原始分口径' }]);
    await tryResolve([{ group: 'ALL_SINGLE_CANDIDATE_NAMES', action: 'link', reason: '验收确认唯一身份关联' }]);
    await tryResolve([{ group: 'ALL_NEW_PEOPLE', action: 'create', reason: '验收确认新人员建档' }]);

    const unresolved = await call<{ items: Array<Record<string, any>> }>('imports.getImportPage', { jobId, kind: 'unresolved', page: 1, pageSize: 200 });
    for (const u of unresolved.items || []) {
      const cid = u.candidateId || u.repCandidateId || (Array.isArray(u.candidateIds) ? u.candidateIds[0] : undefined);
      const sids = (u.suggestedStudentIds || u.studentIds || []) as string[];
      if (!cid || u.hasBlockingConflict) continue;
      if (!u.ambiguous && sids.length === 1) await tryResolve([{ candidateId: cid, action: 'link', studentId: sids[0], reason: '逐项核对关联' }]);
      else if (u.suggestedAction === 'NEW') await tryResolve([{ candidateId: cid, action: 'create', reason: '逐项核对新建档案' }]);
    }

    const issues = await call<{ items: Array<Record<string, any>> }>('imports.getImportPage', { jobId, kind: 'issues', page: 1, pageSize: 500 });
    const issueItems = issues.items || [];
    const basisCids = new Set<string>();
    const conflictCids = new Set<string>();
    for (const i of issueItems) {
      const cid = i.candidateId || i.display?.candidateId;
      if (!cid) continue;
      const code = String(i.code || '');
      if (code.includes('BASIS')) basisCids.add(String(cid));
      if (i.severity === 'BLOCKER' && (code.includes('CONFLICT') || code.includes('VALUE') || code.includes('DIFF'))) conflictCids.add(String(cid));
    }
    for (const cid of basisCids) await tryResolve([{ candidateId: cid, action: 'confirmBasis', scoreBasis: preferBasis, reason: '逐项确认口径' }]);
    for (const cid of conflictCids) await tryResolve([{ candidateId: cid, action: conflictAction, reason: `验收显式选择 ${conflictAction}` }]);
  }
  const issues = await call<{ items: unknown[] }>('imports.getImportPage', { jobId, kind: 'issues', page: 1, pageSize: 30 });
  throw new Error(`Preview still blocked after resolution loop: ${JSON.stringify(preview?.issueCounts)} ${JSON.stringify((issues.items || []).slice(0, 6)).slice(0, 2000)}`);
}

export async function importFile(
  call: CallFn,
  opts: { filePath: string; examId?: string; rosterClassId?: string; kindHint?: 'ROSTER' | 'EXAM' | 'MANUAL'; preferBasis?: 'RAW' | 'OTHER'; conflictAction?: 'useExisting' | 'useNew' | 'skip' }
): Promise<{ jobId: string; batchId: string; state: any; preview: any; commit: any }> {
  const r = await call<{ jobId: string; state: any }>('imports.discoverInternal', {
    sourcePaths: [opts.filePath],
    targetExamId: opts.examId,
    rosterClassId: opts.rosterClassId,
    kindHint: opts.kindHint
  });
  const jobId = r.jobId;
  let state = r.state || (await call<any>('imports.getImportJobState', { jobId }));
  for (let i = 0; i < 120 && ['DISCOVERING', 'PARSING', 'COMMITTING', 'QUEUED'].includes(state.phase); i++) {
    await new Promise((res) => setTimeout(res, 250));
    state = await call<any>('imports.getImportJobState', { jobId });
  }
  const preview = await resolvePreview(call, jobId, { preferBasis: opts.preferBasis, conflictAction: opts.conflictAction });
  const commit = await call<any>('imports.commitImport', {
    jobId, previewToken: preview.previewToken, expectedRevision: preview.baseRevision, confirmation: true
  });
  return { jobId, batchId: commit.batchId, state, preview, commit };
}

export function recordAt(item: {
  id: string;
  status: 'PASS' | 'FAIL' | 'BLOCKED_AUTH' | 'BLOCKED_DATA' | 'BLOCKED_ENV';
  input: string;
  observed: string;
  evidence?: string;
  details?: unknown;
}): void {
  fs.mkdirSync(AT_PARTS_DIR, { recursive: true });
  const out = { ...item, evidence: item.evidence || `docs/execution/evidence/at-parts/${item.id}.json`, sourceFingerprint: computeSourceFingerprint(), recordedAt: new Date().toISOString() };
  const dest = path.join(AT_PARTS_DIR, `${item.id}.json`);
  const tmp = `${dest}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(out, null, 2));
  fs.renameSync(tmp, dest);
}

export function makePageContext(workspaceId: string, dataRevision: number, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    pageId: 'dashboard',
    workspaceId,
    filters: {},
    dataRevision,
    capturedAt: new Date().toISOString(),
    ...extra
  };
}

export const testProtector = {
  isAvailable: () => true,
  // Test-only obfuscation for isolated temporary test directories (never used in product).
  async encrypt(plain: string) { return 'test-cipher:' + Buffer.from(plain, 'utf8').toString('base64'); },
  async decrypt(cipher: string) { return Buffer.from(cipher.replace(/^test-cipher:/, ''), 'base64').toString('utf8'); }
};

export interface AiHarness {
  ai: AIManager;
  events: AIRunEvent[];
  doneMap: Map<string, AIResult>;
  sendAndWait: (req: Partial<AIRequest> & { sessionId: string; userText: string }, opts?: { timeoutMs?: number; onConsent?: (e: any) => Promise<void> | void; onClarification?: (e: any) => Promise<void> | void }) => Promise<AIResult>;
}

export async function createRealBridgeAi(
  call: CallFn,
  workspaceId: string,
  tmpRoot: string,
  opts?: { fetchImpl?: typeof fetch }
): Promise<AiHarness> {
  const configDir = path.join(tmpRoot, 'ai-config');
  const secureDir = path.join(tmpRoot, 'ai-secure');
  fs.mkdirSync(configDir, { recursive: true });
  fs.mkdirSync(secureDir, { recursive: true });

  const bridge: AiServiceBridge = {
    getDataRevision: async () => Number(await call('ai.getDataRevision')),
    toolQuery: async (canonicalToolName, resolvedArgs, injected) =>
      call('ai.toolQuery', { canonicalTool: canonicalToolName, resolvedArgs, injected }, 60_000),
    entityDirectory: async (query) => call('ai.entityDirectory', { query }, 30_000),
    persistEvidence: async (record) => { await call('ai.persistEvidence', { record }); },
    getEvidenceRecord: async (id) => call('ai.getEvidenceRecord', { id }),
    listEvidenceByRun: async (runId) => call('ai.listEvidenceByRun', { runId }),
    upsertSession: async (record) => { await call('ai.upsertSession', { record }); },
    getSession: async (id) => call('ai.getSession', { id }),
    appendMessage: async (record) => { await call('ai.appendMessage', { record }); },
    listMessages: async (sessionId, page, pageSize) => call('ai.listMessages', { sessionId, page, pageSize }),
    listSessions: async (options) => call('ai.listSessions', options || {}),
    renameSession: async (sessionId, title) => { await call('ai.renameSession', { sessionId, title }); },
    deleteSessionData: async (sessionIds) => call('ai.deleteSessionData', { sessionIds }),
    saveDraft: async (record) => { await call('ai.saveDraft', { record }); },
    updateDraft: async (id, patch) => { await call('ai.updateDraft', { id, patch }); },
    listDrafts: async (options) => call('ai.listDrafts', options || {})
  } as AiServiceBridge;

  const events: AIRunEvent[] = [];
  const doneMap = new Map<string, AIResult>();
  const pendingHooks = new Map<string, { onConsent?: (e: any) => Promise<void> | void; onClarification?: (e: any) => Promise<void> | void }>();

  const ai = new AIManager({
    configDir,
    secureDir,
    protector: testProtector,
    bridge,
    getWorkspaceId: () => workspaceId,
    onEvent: (ev) => {
      events.push(ev);
      if (ev.type === 'DONE') doneMap.set(ev.runId, ev.result);
      const hooks = pendingHooks.get(ev.runId);
      if (hooks) {
        if (ev.type === 'CONSENT_REQUIRED' && hooks.onConsent) void Promise.resolve(hooks.onConsent(ev)).catch(() => undefined);
        if (ev.type === 'CLARIFICATION' && hooks.onClarification) void Promise.resolve(hooks.onClarification(ev)).catch(() => undefined);
      }
    },
    ...(opts?.fetchImpl ? { fetchImpl: opts.fetchImpl } : {})
  });
  await ai.initialize();

  const sendAndWait: AiHarness['sendAndWait'] = async (req, sendOpts) => {
    const timeoutMs = sendOpts?.timeoutMs ?? 60_000;
    const init = await call('ai.getDataRevision');
    const rev = typeof init === 'number' ? init : Number(init);
    const full = {
      clientRequestId: crypto.randomUUID(),
      contextSnapshot: makePageContext(workspaceId, rev),
      scopeSelection: 'PAGE',
      dataRevision: rev,
      providerProfileId: 'local-deterministic',
      ...req
    } as AIRequest;
    const started = await ai.send(full);
    pendingHooks.set(started.runId, { onConsent: sendOpts?.onConsent, onClarification: sendOpts?.onClarification });
    if (doneMap.has(started.runId)) {
      const r = doneMap.get(started.runId)!;
      pendingHooks.delete(started.runId);
      return r;
    }
    return new Promise<AIResult>((resolve, reject) => {
      const t0 = Date.now();
      const timer = setInterval(() => {
        if (doneMap.has(started.runId)) {
          clearInterval(timer);
          const r = doneMap.get(started.runId)!;
          pendingHooks.delete(started.runId);
          resolve(r);
        } else if (Date.now() - t0 > timeoutMs) {
          clearInterval(timer);
          pendingHooks.delete(started.runId);
          reject(new Error(`AI run ${started.runId} timed out after ${timeoutMs}ms`));
        }
      }, 50);
    });
  };

  return { ai, events, doneMap, sendAndWait };
}
