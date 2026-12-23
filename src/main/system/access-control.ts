import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { AppError } from '../../shared/contracts/common';

export const ACCESS_LOCK_NOTICE =
  '本功能仅提供应用入口访问控制，不是数据库加密；同一 Windows 账户的其他进程仍可访问文件，学校共用电脑请配合独立 Windows 账户与磁盘加密。';

const SCRYPT_PARAMS = { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 } as const;
const LOCKOUT_THRESHOLD = 5;
const LOCKOUT_DURATION_MS = 30_000;

interface LockFileRecord {
  version: 1;
  enabled: boolean;
  salt: string;
  hash: string;
  params: { N: 16384; r: 8; p: 1 };
  failedAttempts: number;
  lockoutUntil: number;
  updatedAt: string;
}

function hashPassword(password: string, saltHex: string): Buffer {
  return crypto.scryptSync(password, Buffer.from(saltHex, 'hex'), 32, SCRYPT_PARAMS);
}

function safeEqualHex(aHex: string, bHex: string): boolean {
  const a = Buffer.from(aHex, 'hex');
  const b = Buffer.from(bHex, 'hex');
  if (a.length !== b.length || a.length === 0) return false;
  return crypto.timingSafeEqual(a, b);
}

export class AccessController {
  private readonly filePath: string;
  private readonly now: () => number;
  private sessionUnlocked = false;

  constructor(options: { filePath: string; now?: () => number }) {
    this.filePath = options.filePath;
    this.now = options.now ?? (() => Date.now());
  }

  private readRecord(): LockFileRecord | null {
    if (!fs.existsSync(this.filePath)) return null;
    try {
      const raw = JSON.parse(fs.readFileSync(this.filePath, 'utf8')) as Partial<LockFileRecord> | null;
      if (!raw || typeof raw !== 'object' || raw.version !== 1) return null;
      if (typeof raw.enabled !== 'boolean' || typeof raw.salt !== 'string' || typeof raw.hash !== 'string') return null;
      return {
        version: 1,
        enabled: raw.enabled,
        salt: raw.salt,
        hash: raw.hash,
        params: { N: 16384, r: 8, p: 1 },
        failedAttempts: typeof raw.failedAttempts === 'number' ? raw.failedAttempts : 0,
        lockoutUntil: typeof raw.lockoutUntil === 'number' ? raw.lockoutUntil : 0,
        updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : new Date(this.now()).toISOString()
      };
    } catch {
      return null;
    }
  }

  private writeRecord(record: LockFileRecord): void {
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    const tmp = `${this.filePath}.tmp-${process.pid}-${crypto.randomUUID()}`;
    try {
      fs.writeFileSync(tmp, JSON.stringify(record, null, 2), { encoding: 'utf8', mode: 0o600 });
      fs.renameSync(tmp, this.filePath);
    } finally {
      if (fs.existsSync(tmp)) fs.rmSync(tmp, { force: true });
    }
  }

  getStatus(): { enabled: boolean; unlocked: boolean; failedAttempts: number; lockoutRemainingMs: number } {
    const rec = this.readRecord();
    if (!rec || !rec.enabled) {
      return { enabled: false, unlocked: true, failedAttempts: 0, lockoutRemainingMs: 0 };
    }
    const lockoutRemainingMs = Math.max(0, rec.lockoutUntil - this.now());
    return {
      enabled: true,
      unlocked: this.sessionUnlocked,
      failedAttempts: rec.failedAttempts,
      lockoutRemainingMs
    };
  }

  async setup(password: string, confirmPassword: string): Promise<void> {
    if (typeof password !== 'string' || password.length < 6) {
      throw new AppError('INVALID_ARGUMENT', '访问密码长度至少为6个字符');
    }
    if (password !== confirmPassword) {
      throw new AppError('INVALID_ARGUMENT', '两次输入的访问密码不一致');
    }
    const rec = this.readRecord();
    if (rec?.enabled && !this.sessionUnlocked) {
      throw new AppError('NOT_AUTHORIZED', '访问保护已启用且当前未解锁，请先验证密码');
    }
    const salt = crypto.randomBytes(16).toString('hex');
    this.writeRecord({
      version: 1,
      enabled: true,
      salt,
      hash: hashPassword(password, salt).toString('hex'),
      params: { N: 16384, r: 8, p: 1 },
      failedAttempts: 0,
      lockoutUntil: 0,
      updatedAt: new Date(this.now()).toISOString()
    });
    this.sessionUnlocked = true;
  }

  async verify(password: string): Promise<boolean> {
    const rec = this.readRecord();
    if (!rec || !rec.enabled) {
      this.sessionUnlocked = true;
      return true;
    }
    const nowMs = this.now();
    if (rec.lockoutUntil > nowMs) return false;
    if (rec.lockoutUntil > 0 && rec.lockoutUntil <= nowMs) {
      rec.failedAttempts = 0;
      rec.lockoutUntil = 0;
    }

    const ok = typeof password === 'string' && password.length > 0 && safeEqualHex(
      hashPassword(password, rec.salt).toString('hex'),
      rec.hash
    );
    if (ok) {
      rec.failedAttempts = 0;
      rec.lockoutUntil = 0;
      rec.updatedAt = new Date(nowMs).toISOString();
      this.writeRecord(rec);
      this.sessionUnlocked = true;
      return true;
    }

    rec.failedAttempts += 1;
    if (rec.failedAttempts >= LOCKOUT_THRESHOLD) {
      rec.lockoutUntil = nowMs + LOCKOUT_DURATION_MS;
    }
    rec.updatedAt = new Date(nowMs).toISOString();
    this.writeRecord(rec);
    this.sessionUnlocked = false;
    return false;
  }

  lock(): void {
    this.sessionUnlocked = false;
  }

  async changePassword(oldPassword: string, newPassword: string): Promise<void> {
    if (typeof newPassword !== 'string' || newPassword.length < 6) {
      throw new AppError('INVALID_ARGUMENT', '新访问密码长度至少为6个字符');
    }
    const ok = await this.verify(oldPassword);
    if (!ok) {
      throw new AppError('NOT_AUTHORIZED', '原访问密码验证失败');
    }
    const salt = crypto.randomBytes(16).toString('hex');
    this.writeRecord({
      version: 1,
      enabled: true,
      salt,
      hash: hashPassword(newPassword, salt).toString('hex'),
      params: { N: 16384, r: 8, p: 1 },
      failedAttempts: 0,
      lockoutUntil: 0,
      updatedAt: new Date(this.now()).toISOString()
    });
    this.sessionUnlocked = true;
  }

  async disable(password: string): Promise<void> {
    const ok = await this.verify(password);
    if (!ok) {
      throw new AppError('NOT_AUTHORIZED', '访问密码错误，无法关闭访问保护');
    }
    const rec = this.readRecord();
    if (rec) {
      this.writeRecord({
        ...rec,
        enabled: false,
        failedAttempts: 0,
        lockoutUntil: 0,
        updatedAt: new Date(this.now()).toISOString()
      });
    }
    this.sessionUnlocked = true;
  }

  async recoverByAdminReset(): Promise<string> {
    fs.rmSync(this.filePath, { force: true });
    this.sessionUnlocked = true;
    return `已删除访问锁配置文件并关闭应用入口密码保护，业务数据库未被修改或清空。${ACCESS_LOCK_NOTICE}`;
  }
}
