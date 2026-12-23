import { AppError, nowIso } from '../../shared/contracts/common';
import type { JobState } from '../../shared/contracts/import';
import type { DatabaseManager } from '../database/connection';
import { persistImportJobSnapshot, readImportJobSnapshot, type PersistedJobSnapshot } from '../files/staging';
import { notifyMutation, type ServiceContext } from './context';
import { TERMINAL_JOB_PHASES, type InternalJob, type PreviewTokenRecord, type UndoTokenRecord } from './import-types';

export const jobsById = new Map<string, InternalJob>();
export const previewTokens = new Map<string, PreviewTokenRecord>();
export const undoTokens = new Map<string, UndoTokenRecord>();

const testHooksByDb = new Map<DatabaseManager, { beforeCommit?: (stage: string) => void }>();

export function setTestHooks(ctx: ServiceContext, hooks: { beforeCommit?: (stage: string) => void } | null): void {
  if (!hooks) testHooksByDb.delete(ctx.dbm);
  else testHooksByDb.set(ctx.dbm, hooks);
}

export function getTestHooks(dbm: DatabaseManager): { beforeCommit?: (stage: string) => void } | undefined {
  return testHooksByDb.get(dbm);
}

export function invalidateJobTokens(jobId: string): void {
  for (const [k, rec] of previewTokens) {
    if (rec.jobId === jobId) previewTokens.delete(k);
  }
}

export function collectStudentNamesForRedaction(job: InternalJob): Set<string> {
  const names = new Set<string>();
  for (const p of job.persons) {
    if (p.displayName) names.add(p.displayName);
  }
  for (const f of job.files) {
    for (const r of f.candidates.roster) if (r.name) names.add(r.name);
    for (const p of f.candidates.participants) if (p.name) names.add(p.name);
    for (const s of f.candidates.scores) if (s.studentName) names.add(s.studentName);
  }
  return names;
}

export function emitJobProgress(ctx: ServiceContext, job: InternalJob, overrides?: Partial<{ state: string; message: string; terminal: boolean }>): void {
  job.seq += 1;
  job.updatedAt = nowIso();
  const state = overrides?.state ?? job.phase;
  const message = overrides?.message ?? job.message;
  ctx.emitProgress?.({
    jobId: job.jobId,
    seq: job.seq,
    state,
    processed: job.processed,
    total: job.total,
    currentDisplayName: job.currentDisplayName,
    message,
    issueCount: job.issues.length,
    terminal: overrides?.terminal ?? TERMINAL_JOB_PHASES.has(job.phase),
    phase: job.phase,
    baseRevision: job.baseRevision
  } as Parameters<NonNullable<ServiceContext['emitProgress']>>[0]);
}

export function persistJob(job: InternalJob): void {
  const snapshot: PersistedJobSnapshot = {
    jobId: job.jobId,
    phase: job.phase,
    seq: job.seq,
    baseRevision: job.baseRevision,
    message: job.message,
    files: job.files.map((f) => ({
      fileId: f.fileId,
      displayName: f.displayName,
      sizeBytes: f.sizeBytes,
      sha256: f.sha256,
      ...(f.adapterId ? { adapterId: f.adapterId } : {}),
      ...(f.adapterConfidence !== undefined ? { adapterConfidence: f.adapterConfidence } : {}),
      state: f.state,
      ...(f.warning ? { warning: f.warning } : {})
    })),
    mappingDrafts: job.mappingDrafts,
    candidateCounts: job.candidateCounts,
    updatedAt: job.updatedAt || nowIso(),
    terminal: TERMINAL_JOB_PHASES.has(job.phase),
    ...(job.commitResult?.batchId ? { batchId: job.commitResult.batchId, commitResult: job.commitResult } : job.batchId ? { batchId: job.batchId } : {})
  };
  persistImportJobSnapshot(job.workspaceDir, job.jobId, snapshot);
}

export function toJobState(job: InternalJob): JobState {
  return {
    jobId: job.jobId,
    phase: job.phase,
    seq: job.seq,
    ...(job.processed !== undefined ? { processed: job.processed } : {}),
    ...(job.total !== undefined ? { total: job.total } : {}),
    ...(job.currentDisplayName !== undefined ? { currentDisplayName: job.currentDisplayName } : {}),
    baseRevision: job.baseRevision,
    issues: job.issues.slice(0, 200),
    issueCount: job.issues.length,
    message: job.message,
    terminal: TERMINAL_JOB_PHASES.has(job.phase),
    cancelRequested: job.cancelRequested,
    files: job.files.map((f) => ({
      fileId: f.fileId,
      displayName: f.displayName,
      sizeBytes: f.sizeBytes,
      sha256: f.sha256,
      ...(f.adapterId ? { adapterId: f.adapterId } : {}),
      ...(f.adapterConfidence !== undefined ? { adapterConfidence: f.adapterConfidence } : {}),
      state: f.state,
      ...(f.warning ? { warning: f.warning } : {})
    })),
    ...(job.mappingDrafts.length ? { mappingDrafts: job.mappingDrafts } : {}),
    candidateCounts: { ...job.candidateCounts },
    updatedAt: job.updatedAt
  };
}

export function jobStateFromSnapshot(snap: PersistedJobSnapshot): JobState {
  const phase = snap.phase;
  return {
    jobId: snap.jobId,
    phase,
    seq: snap.seq || 1,
    baseRevision: snap.baseRevision || 0,
    issues: [],
    issueCount: 0,
    message: snap.message || (phase === 'FAILED' ? '导入作业已失败' : ''),
    terminal: snap.terminal ?? TERMINAL_JOB_PHASES.has(phase),
    cancelRequested: false,
    files: Array.isArray(snap.files) ? snap.files : [],
    ...(snap.mappingDrafts ? { mappingDrafts: snap.mappingDrafts } : {}),
    candidateCounts: snap.candidateCounts || {},
    updatedAt: snap.updatedAt || nowIso()
  };
}

export function getJobForContext(ctx: ServiceContext, jobId: string): InternalJob {
  const job = jobsById.get(jobId);
  if (!job || job.dbm !== ctx.dbm) {
    throw new AppError('NOT_FOUND', '导入作业不存在或不在当前工作区内存中');
  }
  return job;
}

export function getJobFromMemoryOrSnapshot(ctx: ServiceContext, jobId: string): { job?: InternalJob; snapshot?: PersistedJobSnapshot } {
  const job = jobsById.get(jobId);
  if (job && job.dbm === ctx.dbm) return { job };
  const snapshot = readImportJobSnapshot(ctx.workspaceDir, jobId);
  if (snapshot) return { snapshot };
  return {};
}

export { notifyMutation, readImportJobSnapshot };
