import fs from 'node:fs';
import path from 'node:path';
import { AppError, newId, nowIso } from '../../shared/contracts/common';
import type { JobState } from '../../shared/contracts/import';
import { sha256File, type StagedObject } from './object-store';

const SAFE_JOB_ID = /^[A-Za-z0-9_-]{1,80}$/;
const INTERRUPTIBLE_PHASES = new Set([
  'DISCOVERING', 'PARSING', 'NEEDS_MAPPING', 'VALIDATING', 'NEEDS_RESOLUTION', 'READY', 'COMMITTING'
]);
const TERMINAL_PHASES = new Set(['COMMITTED', 'FAILED', 'CANCELLED', 'REVERTED']);

export function assertSafeJobId(jobId: string): string {
  if (typeof jobId !== 'string' || !SAFE_JOB_ID.test(jobId)) {
    throw new AppError('INVALID_ARGUMENT', '非法的导入作业标识');
  }
  return jobId;
}

export function jobStagingDir(workspaceDir: string, jobId: string): string {
  return path.join(workspaceDir, 'staging', 'imports', assertSafeJobId(jobId));
}

export function jobSourcesDir(workspaceDir: string, jobId: string): string {
  return path.join(jobStagingDir(workspaceDir, jobId), 'sources');
}

export function writeJsonAtomic(filePath: string, value: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp-${newId()}`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2), { encoding: 'utf8', mode: 0o600 });
  try {
    fs.renameSync(tmp, filePath);
  } catch (err) {
    try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
    throw err;
  }
}

export interface PersistedJobSnapshot {
  jobId: string;
  phase: JobState['phase'];
  seq: number;
  baseRevision: number;
  message: string;
  files: JobState['files'];
  mappingDrafts?: JobState['mappingDrafts'];
  candidateCounts: Record<string, number>;
  updatedAt: string;
  batchId?: string;
  commitResult?: unknown;
  terminal?: boolean;
  recovered?: boolean;
}

export function persistImportJobSnapshot(workspaceDir: string, jobId: string, snapshot: PersistedJobSnapshot): void {
  writeJsonAtomic(path.join(jobStagingDir(workspaceDir, jobId), 'job.json'), snapshot);
}

export function readImportJobSnapshot(workspaceDir: string, jobId: string): PersistedJobSnapshot | null {
  if (!SAFE_JOB_ID.test(jobId || '')) return null;
  const file = path.join(jobStagingDir(workspaceDir, jobId), 'job.json');
  if (!fs.existsSync(file)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as PersistedJobSnapshot;
    if (!parsed || parsed.jobId !== jobId || typeof parsed.phase !== 'string') return null;
    return parsed;
  } catch {
    return null;
  }
}

/**
 * Stage bytes via content-addressed object-store helper, then expose an extension-preserving
 * hardlink (fallback copy) inside the job staging dir so parser-worker format detection works.
 */
export function stageFileForParser(workspaceDir: string, jobId: string, fileId: string, sourcePath: string, stageFn: (dir: string, src: string) => StagedObject): StagedObject {
  const st = stageFn(workspaceDir, sourcePath);
  const extRaw = path.extname(sourcePath).toLowerCase();
  const ext = ['.xlsx', '.xls', '.csv'].includes(extRaw) ? extRaw : '.xlsx';
  const dir = jobSourcesDir(workspaceDir, jobId);
  fs.mkdirSync(dir, { recursive: true });
  const dest = path.join(dir, `${assertSafeJobIdPart(fileId)}${ext}`);
  if (!fs.existsSync(dest)) {
    try {
      fs.linkSync(st.stagedPath, dest);
    } catch {
      fs.copyFileSync(st.stagedPath, dest);
    }
  }
  if (sha256File(dest) !== st.sha256) {
    try { fs.rmSync(dest, { force: true }); } catch { /* ignore */ }
    fs.copyFileSync(st.stagedPath, dest);
  }
  return { ...st, stagedPath: dest };
}

function assertSafeJobIdPart(part: string): string {
  return part.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 80) || newId();
}

/**
 * Startup recovery: mark non-terminal persisted jobs as FAILED (transactions never survive a crash),
 * preserve COMMITTED/REVERTED/CANCELLED/FAILED jobs, and clean orphaned atomic-write temp files.
 */
export async function recoverInterruptedImports(workspaceDir: string): Promise<{ markedFailed: string[]; cleanedTempFiles: number }> {
  const markedFailed: string[] = [];
  let cleanedTempFiles = 0;
  const stagingRoot = path.join(workspaceDir, 'staging');
  if (!fs.existsSync(stagingRoot)) return { markedFailed, cleanedTempFiles };

  const candidateDirs: string[] = [];
  const importsRoot = path.join(stagingRoot, 'imports');
  if (fs.existsSync(importsRoot) && fs.statSync(importsRoot).isDirectory()) {
    for (const name of fs.readdirSync(importsRoot)) {
      const full = path.join(importsRoot, name);
      try { if (fs.statSync(full).isDirectory()) candidateDirs.push(full); } catch { /* ignore */ }
    }
  }

  for (const dir of candidateDirs) {
    const jobFile = path.join(dir, 'job.json');
    let jobId = path.basename(dir);
    if (fs.existsSync(jobFile)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(jobFile, 'utf8')) as PersistedJobSnapshot;
        if (parsed && typeof parsed.jobId === 'string' && SAFE_JOB_ID.test(parsed.jobId)) jobId = parsed.jobId;
        if (parsed && INTERRUPTIBLE_PHASES.has(parsed.phase) && !TERMINAL_PHASES.has(parsed.phase)) {
          const ts = nowIso();
          const next: PersistedJobSnapshot = {
            ...parsed,
            jobId,
            phase: 'FAILED',
            terminal: true,
            recovered: true,
            message: '进程中断导致导入未完成，事务未提交已安全回滚；请重新发起导入',
            updatedAt: ts
          };
          writeJsonAtomic(jobFile, next);
          markedFailed.push(jobId);
        }
      } catch {
        // Corrupted job metadata cannot be resumed.
        try {
          const raw = JSON.parse(fs.readFileSync(jobFile, 'utf8')) as { jobId?: string };
          if (raw && typeof raw.jobId === 'string' && SAFE_JOB_ID.test(raw.jobId)) {
            writeJsonAtomic(jobFile, {
              jobId: raw.jobId, phase: 'FAILED', seq: 1, baseRevision: 0, message: '作业元数据损坏，已标记失败',
              files: [], candidateCounts: {}, updatedAt: nowIso(), terminal: true, recovered: true
            } satisfies PersistedJobSnapshot);
            markedFailed.push(raw.jobId);
          }
        } catch { /* ignore unreadable file */ }
      }
    }
  }

  // Clean orphaned *.tmp-* files produced by atomic writes or interrupted staging copies.
  const cleanTmpRecursive = (dir: string, depth: number): void => {
    if (depth > 6) return;
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const ent of entries) {
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        cleanTmpRecursive(full, depth + 1);
      } else if (ent.isFile() && (ent.name.includes('.tmp-') || ent.name.endsWith('.tmp'))) {
        try { fs.rmSync(full, { force: true }); cleanedTempFiles++; } catch { /* ignore */ }
      }
    }
  };
  cleanTmpRecursive(stagingRoot, 0);

  markedFailed.sort();
  return { markedFailed, cleanedTempFiles };
}
