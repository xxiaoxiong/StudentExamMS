import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { AppError } from '../../shared/contracts/common';
import { recoverRestoreJournal } from './backup';

const WORKSPACE_ID_RE = /^[a-zA-Z0-9-]{8,64}$/;
const TERMINAL_PHASES = new Set(['COMMITTED', 'REVERTED', 'CANCELLED', 'FAILED']);
const ONE_HOUR_MS = 60 * 60 * 1000;

export function assertLocalNonUncPath(p: string): void {
  if (typeof p !== 'string' || p.trim().length === 0) {
    throw new AppError('INVALID_ARGUMENT', '路径不能为空');
  }
  if (p.startsWith('\\\\') || p.startsWith('//') || path.parse(p).root.startsWith('\\\\') || path.win32.parse(p).root.startsWith('\\\\')) {
    throw new AppError('IO_ERROR', '禁止在网络共享路径创建工作区');
  }
}

function atomicWriteJson(filePath: string, value: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = path.join(path.dirname(filePath), `.${path.basename(filePath)}.tmp-${process.pid}-${randomUUID()}`);
  try {
    fs.writeFileSync(tmp, JSON.stringify(value, null, 2), { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, filePath);
  } finally {
    if (fs.existsSync(tmp)) fs.rmSync(tmp, { force: true });
  }
}

export function createWorkspaceDirectories(baseWorkspacesDir: string, workspaceId?: string): { workspaceId: string; workspaceDir: string; dbPath: string } {
  assertLocalNonUncPath(baseWorkspacesDir);
  const id = workspaceId ?? randomUUID();
  if (!WORKSPACE_ID_RE.test(id)) {
    throw new AppError('INVALID_ARGUMENT', '工作区 ID 格式不合法');
  }
  const workspaceDir = path.join(baseWorkspacesDir, id);
  const resolvedRoot = path.resolve(baseWorkspacesDir);
  if (!path.resolve(workspaceDir).startsWith(resolvedRoot + path.sep)) {
    throw new AppError('INVALID_ARGUMENT', '工作区目录越界');
  }
  for (const sub of ['objects/sha256', 'staging', 'logs', 'backups', 'reports', 'restore']) {
    fs.mkdirSync(path.join(workspaceDir, sub), { recursive: true });
  }
  return { workspaceId: id, workspaceDir, dbPath: path.join(workspaceDir, 'academic.sqlite') };
}

export function getDirectorySizeSafe(dir: string): { bytes: number; files: number } {
  let bytes = 0;
  let files = 0;
  const stack: Array<{ dir: string; depth: number }> = [{ dir, depth: 0 }];
  while (stack.length > 0) {
    const cur = stack.pop() as { dir: string; depth: number };
    let names: string[];
    try {
      names = fs.readdirSync(cur.dir);
    } catch {
      continue;
    }
    for (const name of names) {
      const full = path.join(cur.dir, name);
      try {
        const lst = fs.lstatSync(full);
        if (lst.isSymbolicLink()) continue;
        if (lst.isFile()) {
          bytes += lst.size;
          files += 1;
        } else if (lst.isDirectory() && cur.depth < 20) {
          stack.push({ dir: full, depth: cur.depth + 1 });
        }
      } catch {
        // Skip entries that cannot be inspected.
      }
    }
  }
  return { bytes, files };
}

export function listWorkspaces(userDataDir: string): Array<{ workspaceId: string; workspaceDir: string; sizeBytes: number; hasDatabase: boolean }> {
  const wsRoot = path.join(userDataDir, 'workspaces');
  if (!fs.existsSync(wsRoot)) return [];
  let dirents: fs.Dirent[];
  try {
    dirents = fs.readdirSync(wsRoot, { withFileTypes: true });
  } catch {
    return [];
  }
  const out: Array<{ workspaceId: string; workspaceDir: string; sizeBytes: number; hasDatabase: boolean }> = [];
  for (const d of dirents) {
    if (!d.isDirectory()) continue;
    if (!/^[a-zA-Z0-9-]{1,64}$/.test(d.name)) continue;
    const workspaceDir = path.join(wsRoot, d.name);
    out.push({
      workspaceId: d.name,
      workspaceDir,
      sizeBytes: getDirectorySizeSafe(workspaceDir).bytes,
      hasDatabase: fs.existsSync(path.join(workspaceDir, 'academic.sqlite'))
    });
  }
  return out.sort((a, b) => (a.workspaceId < b.workspaceId ? -1 : 1));
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException | undefined)?.code !== 'ESRCH';
  }
}

export class WorkspaceManager {
  private readonly userDataDir: string;
  private readonly minFreeBytes: number;
  private readonly requestedWorkspaceId?: string;
  private readonly now: () => number;
  private readonly secureDirPath: string;

  private workspaceDirPath: string | null = null;
  private dbPathValue: string | null = null;
  private lockPath: string | null = null;
  private lockToken: string | null = null;

  constructor(userDataDir: string, options?: { minFreeBytes?: number; workspaceId?: string; now?: () => number }) {
    this.userDataDir = userDataDir;
    this.minFreeBytes = options?.minFreeBytes ?? 100 * 1024 * 1024;
    this.requestedWorkspaceId = options?.workspaceId;
    this.now = options?.now ?? (() => Date.now());
    this.secureDirPath = path.join(userDataDir, 'secure');
  }

  async initialize(): Promise<{
    workspaceId: string;
    workspaceDir: string;
    dbPath: string;
    userDataDir: string;
    secureDir: string;
    isNewWorkspace: boolean;
    warnings: string[];
    recoveredRestore?: { recovered: boolean; action?: string };
    interruptedJobs: string[];
  }> {
    assertLocalNonUncPath(this.userDataDir);
    const warnings: string[] = [];

    fs.mkdirSync(this.userDataDir, { recursive: true, mode: 0o700 });
    try { fs.chmodSync(this.userDataDir, 0o700); } catch { /* Windows ACL may ignore posix mode */ }
    fs.mkdirSync(this.secureDirPath, { recursive: true, mode: 0o700 });
    try { fs.chmodSync(this.secureDirPath, 0o700); } catch { /* ignore */ }
    const workspacesRoot = path.join(this.userDataDir, 'workspaces');
    fs.mkdirSync(workspacesRoot, { recursive: true });

    let recoveredRestore: { recovered: boolean; action?: string } | undefined;
    const journalPath = path.join(this.userDataDir, 'restore-journal.json');
    if (fs.existsSync(journalPath)) {
      const rec = await recoverRestoreJournal(journalPath);
      recoveredRestore = { recovered: rec.recovered, ...(rec.action !== undefined ? { action: rec.action } : {}) };
      if (!rec.recovered && rec.detail) warnings.push('检测到恢复日志，已按安全策略处理');
    }

    const settingsPath = path.join(this.userDataDir, 'app-settings.json');
    let settings: Record<string, unknown> = {};
    if (fs.existsSync(settingsPath)) {
      try {
        const parsed: unknown = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('settings must be an object');
        settings = parsed as Record<string, unknown>;
      } catch {
        const corruptPath = `${settingsPath}.corrupt-${this.now()}`;
        try { fs.renameSync(settingsPath, corruptPath); } catch { /* ignore */ }
        warnings.push('app-settings.json 内容损坏，已备份原文件并重建默认设置');
        settings = {};
      }
    }

    let workspaceId: string;
    if (this.requestedWorkspaceId !== undefined) {
      if (!WORKSPACE_ID_RE.test(this.requestedWorkspaceId)) {
        throw new AppError('INVALID_ARGUMENT', '指定的工作区 ID 格式不合法');
      }
      workspaceId = this.requestedWorkspaceId;
    } else if (settings.currentWorkspaceId !== undefined) {
      if (typeof settings.currentWorkspaceId === 'string' && WORKSPACE_ID_RE.test(settings.currentWorkspaceId)) {
        workspaceId = settings.currentWorkspaceId;
      } else {
        workspaceId = randomUUID();
        warnings.push('app-settings.json 中的 currentWorkspaceId 不合法，已安全生成新的工作区 ID');
      }
    } else {
      workspaceId = randomUUID();
    }

    if (settings.currentWorkspaceId !== workspaceId) {
      settings.currentWorkspaceId = workspaceId;
      atomicWriteJson(settingsPath, settings);
    }

    const isNewWorkspace = !fs.existsSync(path.join(workspacesRoot, workspaceId));
    const dirs = createWorkspaceDirectories(workspacesRoot, workspaceId);
    assertLocalNonUncPath(dirs.workspaceDir);

    try {
      const st = fs.statfsSync(dirs.workspaceDir);
      const freeBytes = Number(st.bavail) * Number(st.bsize);
      if (freeBytes < this.minFreeBytes) {
        throw new AppError('DISK_FULL', '磁盘可用空间不足，无法启动工作区');
      }
    } catch (err) {
      if (err instanceof AppError && err.code === 'DISK_FULL') throw err;
      warnings.push('无法读取磁盘剩余空间，已跳过空间预检');
    }

    const probePath = path.join(dirs.workspaceDir, `.write-probe-${randomUUID()}`);
    try {
      fs.writeFileSync(probePath, 'ok', { flag: 'wx' });
    } catch (err) {
      throw new AppError('IO_ERROR', '工作区目录不可写', { cause: err });
    } finally {
      try { fs.rmSync(probePath, { force: true }); } catch { /* ignore */ }
    }

    const lockPath = path.join(dirs.workspaceDir, 'workspace.lock');
    const token = randomUUID();
    const lockPayload = JSON.stringify({ pid: process.pid, token, startedAt: new Date(this.now()).toISOString() });
    const tryAcquireExclusive = (): boolean => {
      let fd: number | undefined;
      try {
        fd = fs.openSync(lockPath, 'wx', 0o600);
        fs.writeFileSync(fd, lockPayload, 'utf8');
        return true;
      } catch (err) {
        if ((err as NodeJS.ErrnoException | undefined)?.code === 'EEXIST') return false;
        throw err;
      } finally {
        if (fd !== undefined) { try { fs.closeSync(fd); } catch { /* ignore */ } }
      }
    };

    if (!tryAcquireExclusive()) {
      let ownerPid = NaN;
      try {
        const raw = JSON.parse(fs.readFileSync(lockPath, 'utf8')) as { pid?: unknown } | null;
        if (raw && typeof raw.pid === 'number') ownerPid = raw.pid;
      } catch {
        ownerPid = NaN;
      }
      if (!Number.isNaN(ownerPid) && isPidAlive(ownerPid)) {
        throw new AppError('CONFLICT', '工作区已被另一运行实例锁定');
      }
      fs.rmSync(lockPath, { force: true });
      if (!tryAcquireExclusive()) {
        throw new AppError('CONFLICT', '工作区已被另一运行实例锁定');
      }
    }

    this.workspaceDirPath = dirs.workspaceDir;
    this.dbPathValue = dirs.dbPath;
    this.lockPath = lockPath;
    this.lockToken = token;

    try {
      const interruptedJobsSet = new Set<string>();
      const stagingDir = path.join(dirs.workspaceDir, 'staging');
      const scanStagingJobs = (parentDir: string, skipSubdir: string | null, writeLegacyFailed: boolean) => {
        try {
          const dirents = fs.readdirSync(parentDir, { withFileTypes: true });
          for (const d of dirents) {
            if (!d.isDirectory() || (skipSubdir && d.name === skipSubdir)) continue;
            const jobFile = path.join(parentDir, d.name, 'job.json');
            if (!fs.existsSync(jobFile)) continue;
            try {
              let job: Record<string, unknown> = {};
              try {
                const parsed: unknown = JSON.parse(fs.readFileSync(jobFile, 'utf8'));
                if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) job = parsed as Record<string, unknown>;
              } catch {
                job = {};
              }
              const phase = typeof job.phase === 'string' ? job.phase : (typeof job.state === 'string' ? job.state : '');
              if (!TERMINAL_PHASES.has(phase)) {
                interruptedJobsSet.add(d.name);
                // Import jobs in staging/imports are authoritatively recovered by worker recoverInterruptedImports
                // (which writes phase=FAILED + recovered=true); do not pre-mark them terminal here.
                if (writeLegacyFailed) {
                  atomicWriteJson(jobFile, {
                    ...job,
                    phase: 'FAILED',
                    terminal: true,
                    message: '上次运行中断，未提交事务已回滚或标记失败'
                  });
                }
              }
            } catch {
              warnings.push('标记中断 staging 任务状态时跳过一项');
            }
          }
        } catch {
          // Staging scan is best-effort and must not block workspace startup.
        }
      };
      scanStagingJobs(stagingDir, 'imports', true);
      scanStagingJobs(path.join(stagingDir, 'imports'), null, false);
      const interruptedJobs = [...interruptedJobsSet];

      const nowMs = this.now();
      const cleanTmpFiles = (dir: string, depth: number): void => {
        if (depth > 8) return;
        let entries: fs.Dirent[];
        try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
        for (const e of entries) {
          const full = path.join(dir, e.name);
          if (e.isDirectory()) {
            cleanTmpFiles(full, depth + 1);
          } else if (e.isFile() && e.name.includes('.tmp-')) {
            try {
              const lst = fs.lstatSync(full);
              if (nowMs - lst.mtimeMs > ONE_HOUR_MS) fs.rmSync(full, { force: true });
            } catch { /* ignore */ }
          }
        }
      };
      cleanTmpFiles(stagingDir, 0);

      return {
        workspaceId: dirs.workspaceId,
        workspaceDir: dirs.workspaceDir,
        dbPath: dirs.dbPath,
        userDataDir: this.userDataDir,
        secureDir: this.secureDirPath,
        isNewWorkspace,
        warnings,
        ...(recoveredRestore !== undefined ? { recoveredRestore } : {}),
        interruptedJobs
      };
    } catch (err) {
      this.release();
      throw err;
    }
  }

  getWorkspaceDir(): string {
    if (!this.workspaceDirPath) throw new AppError('IO_ERROR', '工作区尚未初始化');
    return this.workspaceDirPath;
  }

  getDbPath(): string {
    if (!this.dbPathValue) throw new AppError('IO_ERROR', '工作区尚未初始化');
    return this.dbPathValue;
  }

  getSecureDir(): string {
    return this.secureDirPath;
  }

  getLockToken(): string {
    if (!this.lockToken) throw new AppError('IO_ERROR', '工作区锁未持有');
    return this.lockToken;
  }

  release(): void {
    const lockPath = this.lockPath;
    const token = this.lockToken;
    this.lockToken = null;
    if (!lockPath || !token) return;
    try {
      if (!fs.existsSync(lockPath)) return;
      const raw = JSON.parse(fs.readFileSync(lockPath, 'utf8')) as { token?: unknown } | null;
      if (raw && raw.token === token) {
        fs.rmSync(lockPath, { force: true });
      }
    } catch {
      // Never remove a lock whose ownership cannot be confirmed.
    }
  }

  writeAppSettingPatch(patch: Record<string, unknown>): void {
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
      throw new AppError('INVALID_ARGUMENT', '设置补丁必须是对象');
    }
    if ('currentWorkspaceId' in patch && (typeof patch.currentWorkspaceId !== 'string' || !WORKSPACE_ID_RE.test(patch.currentWorkspaceId))) {
      throw new AppError('INVALID_ARGUMENT', '工作区 ID 格式不合法');
    }
    const settingsPath = path.join(this.userDataDir, 'app-settings.json');
    let current: Record<string, unknown> = {};
    if (fs.existsSync(settingsPath)) {
      try {
        const parsed: unknown = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) current = parsed as Record<string, unknown>;
      } catch {
        current = {};
      }
    }
    atomicWriteJson(settingsPath, { ...current, ...patch });
  }
}
