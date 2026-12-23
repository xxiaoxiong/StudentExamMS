import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { AppError, sanitizeLogText } from '../../shared/contracts/common';

const AUTO_BACKUP_RE = /^auto-backup-(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})(?:-(\d+))?\.studybackup$/;

export interface BackupSchedulerOptions {
  now?: () => number;
  backupDir: string;
  getConfig: () => { enabled: boolean; intervalHours: number; retentionCount: number };
  createBackup: (targetPath: string, options: { isAuto: true }) => Promise<{ verified: boolean; sizeBytes: number; targetPath?: string }>;
  onStatus?: (status: Record<string, unknown>) => void;
}

function pad2(n: number): string { return String(n).padStart(2, '0'); }

function formatTimestamp(ms: number): string {
  const d = new Date(ms);
  return `${d.getFullYear()}${pad2(d.getMonth() + 1)}${pad2(d.getDate())}-${pad2(d.getHours())}${pad2(d.getMinutes())}${pad2(d.getSeconds())}`;
}

function shortSafeError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  const cleaned = sanitizeLogText(raw).replace(/[\r\n\t]+/g, ' ').trim();
  return cleaned.length > 120 ? cleaned.slice(0, 120) : (cleaned || '备份失败');
}

export class BackupScheduler {
  private readonly now: () => number;
  private readonly backupDir: string;
  private readonly getConfig: BackupSchedulerOptions['getConfig'];
  private readonly createBackupFn: BackupSchedulerOptions['createBackup'];
  private readonly onStatus?: (status: Record<string, unknown>) => void;
  private readonly statusPath: string;

  private lastStatus: string = 'IDLE';
  private lastSuccessAt: number | null = null;
  private lastError: string | null = null;
  private running = false;
  private timer: NodeJS.Timeout | null = null;

  constructor(options: BackupSchedulerOptions) {
    this.now = options.now ?? (() => Date.now());
    this.backupDir = options.backupDir;
    this.getConfig = options.getConfig;
    this.createBackupFn = options.createBackup;
    this.onStatus = options.onStatus;
    this.statusPath = path.join(this.backupDir, '.schedule-status.json');
    try {
      fs.mkdirSync(this.backupDir, { recursive: true });
      if (fs.existsSync(this.statusPath)) {
        const raw = JSON.parse(fs.readFileSync(this.statusPath, 'utf8')) as Record<string, unknown>;
        if (raw && typeof raw === 'object') {
          if (typeof raw.lastStatus === 'string') this.lastStatus = raw.lastStatus;
          if (typeof raw.lastSuccessAt === 'number' && Number.isFinite(raw.lastSuccessAt)) this.lastSuccessAt = raw.lastSuccessAt;
          if (typeof raw.lastError === 'string' || raw.lastError === null) this.lastError = raw.lastError as string | null;
        }
      }
    } catch {
      // Ignore unreadable/corrupt schedule status and start fresh in memory.
    }
  }

  private persistStatus(): void {
    fs.mkdirSync(this.backupDir, { recursive: true });
    const tmp = `${this.statusPath}.tmp-${process.pid}-${crypto.randomUUID()}`;
    try {
      fs.writeFileSync(tmp, JSON.stringify({
        lastStatus: this.lastStatus,
        lastSuccessAt: this.lastSuccessAt,
        lastError: this.lastError,
        updatedAt: new Date(this.now()).toISOString()
      }, null, 2), { encoding: 'utf8', mode: 0o600 });
      fs.renameSync(tmp, this.statusPath);
    } finally {
      if (fs.existsSync(tmp)) fs.rmSync(tmp, { force: true });
    }
  }

  private emitStatus(): void {
    if (!this.onStatus) return;
    try { this.onStatus(this.exportStatus()); } catch { /* status listener must not break backup */ }
  }

  private cleanRetention(retentionCount: number): void {
    const keep = Math.max(1, Math.floor(Number(retentionCount) || 1));
    let entries: Array<{ full: string; key: [number, number, number] }> = [];
    for (const name of fs.readdirSync(this.backupDir)) {
      const m = name.match(AUTO_BACKUP_RE);
      if (!m) continue;
      const full = path.join(this.backupDir, name);
      try {
        const st = fs.lstatSync(full);
        if (!st.isFile()) continue;
        const ts = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6])).getTime();
        entries.push({ full, key: [ts, m[7] ? Number(m[7]) : 0, st.mtimeMs] });
      } catch {
        // Skip entries that disappear during scan.
      }
    }
    entries = entries.sort((a, b) => {
      if (a.key[0] !== b.key[0]) return a.key[0] - b.key[0];
      if (a.key[1] !== b.key[1]) return a.key[1] - b.key[1];
      return a.key[2] - b.key[2];
    });
    if (entries.length <= keep) return;
    for (const item of entries.slice(0, entries.length - keep)) {
      try { fs.rmSync(item.full, { force: true }); } catch { /* keep best-effort cleanup failure non-fatal */ }
    }
  }

  async tick(): Promise<{ ran: boolean; reason?: string; ok?: boolean; error?: string }> {
    let cfg: { enabled: boolean; intervalHours: number; retentionCount: number };
    try {
      cfg = this.getConfig();
    } catch {
      return { ran: false, reason: 'DISABLED' };
    }
    if (!cfg.enabled) return { ran: false, reason: 'DISABLED' };
    if (this.running) return { ran: false, reason: 'RUNNING' };
    const intervalMs = Math.max(0, Number(cfg.intervalHours) || 0) * 3600_000;
    if (this.lastSuccessAt !== null && this.now() - this.lastSuccessAt < intervalMs) {
      return { ran: false, reason: 'NOT_DUE' };
    }
    try {
      await this.runNow();
      return { ran: true, ok: true };
    } catch (err) {
      return { ran: true, ok: false, error: shortSafeError(err) };
    }
  }

  async runNow(): Promise<{ verified: true; sizeBytes: number; targetPath: string }> {
    if (this.running) throw new AppError('CONFLICT', '自动备份任务正在运行中');
    this.running = true;
    try {
      fs.mkdirSync(this.backupDir, { recursive: true });
      const nowMs = this.now();
      const base = `auto-backup-${formatTimestamp(nowMs)}`;
      let seq = 0;
      let fileName = `${base}.studybackup`;
      while (fs.existsSync(path.join(this.backupDir, fileName))) {
        seq += 1;
        fileName = `${base}-${seq}.studybackup`;
        if (seq > 100000) throw new AppError('CONFLICT', '无法生成不冲突的自动备份文件名');
      }
      const targetPath = path.join(this.backupDir, fileName);
      const res = await this.createBackupFn(targetPath, { isAuto: true });
      const actualPath = res && typeof res.targetPath === 'string' && res.targetPath ? path.resolve(res.targetPath) : path.resolve(targetPath);
      let verifiedSize = 0;
      try {
        const st = fs.statSync(actualPath);
        if (st.isFile()) verifiedSize = st.size;
      } catch {
        verifiedSize = 0;
      }
      if (!res || res.verified !== true || verifiedSize <= 0) {
        throw new AppError('BACKUP_INVALID', '自动备份未通过完整性校验或文件为空，已保留旧备份');
      }

      this.lastStatus = 'OK';
      this.lastSuccessAt = this.now();
      this.lastError = null;
      this.persistStatus();
      this.emitStatus();

      const cfg = this.getConfig();
      this.cleanRetention(cfg.retentionCount);
      return { verified: true, sizeBytes: verifiedSize, targetPath: actualPath };
    } catch (err) {
      this.lastStatus = 'FAILED';
      this.lastError = shortSafeError(err);
      try { this.persistStatus(); } catch { /* never mask original failure */ }
      this.emitStatus();
      throw err;
    } finally {
      this.running = false;
    }
  }

  exportStatus(): Record<string, unknown> {
    let enabled = false;
    try { enabled = Boolean(this.getConfig().enabled); } catch { enabled = false; }
    return {
      enabled,
      running: this.running,
      lastStatus: this.lastStatus,
      lastSuccessAt: this.lastSuccessAt,
      lastError: this.lastError
    };
  }

  listBackups(): Array<{ name: string; sizeBytes: number; mtime: number }> {
    if (!fs.existsSync(this.backupDir)) return [];
    const out: Array<{ name: string; sizeBytes: number; mtime: number }> = [];
    for (const name of fs.readdirSync(this.backupDir)) {
      if (!name.endsWith('.studybackup')) continue;
      const full = path.join(this.backupDir, name);
      try {
        const st = fs.lstatSync(full);
        if (!st.isFile()) continue;
        out.push({ name, sizeBytes: st.size, mtime: st.mtimeMs });
      } catch {
        // Ignore files removed during listing.
      }
    }
    return out.sort((a, b) => b.mtime - a.mtime || (a.name < b.name ? 1 : -1));
  }

  start(intervalMs?: number): void {
    this.stop();
    const defaultMs = (() => {
      try { return Math.max(60_000, (Number(this.getConfig().intervalHours) || 24) * 3600_000); } catch { return 24 * 3600_000; }
    })();
    const ms = intervalMs && intervalMs > 0 ? intervalMs : defaultMs;
    this.timer = setInterval(() => { void this.tick(); }, ms);
    if (typeof this.timer.unref === 'function') this.timer.unref();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }
}
