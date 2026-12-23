import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { AppError } from '../../shared/contracts/common';

export type TokenKind = 'FILE' | 'DIR' | 'SAVE';

interface TokenEntry {
  token: string;
  kind: TokenKind;
  realPath: string;
  displayName: string;
  ownerWebContentsId: number;
  workspaceId: string;
  createdAt: number;
  expiresAt: number;
  maxBytes?: number;
  expectedExtension?: string;
}

export interface IssueTokenInput {
  kind: TokenKind;
  targetPath: string;
  ownerWebContentsId: number;
  workspaceId: string;
  ttlMs?: number;
  maxBytes?: number;
  expectedExtension?: string;
}

const ALLOWED_IMPORT_EXTS = new Set(['.xlsx', '.xls', '.csv']);
const ALLOWED_ATTACHMENT_EXTS = new Set(['.pdf', '.docx', '.txt', '.md']);

/**
 * Capability token store: Renderer receives opaque random tokens instead of filesystem paths.
 * Main resolves tokens only after checking owner webContents, workspace, TTL, path type and extension.
 */
export class ResourceTokenStore {
  private tokens = new Map<string, TokenEntry>();
  constructor(private readonly now: () => number = Date.now) {}

  issue(input: IssueTokenInput): { token: string; displayName: string; sizeBytes: number; expiresAt: string } {
    this.purgeExpired();
    const ext = path.extname(input.targetPath).toLowerCase();
    const isSave = input.kind === 'SAVE';
    const resolved = path.resolve(input.targetPath);
    let displayName = path.basename(resolved);
    let sizeBytes = 0;

    if (!isSave) {
      const lst = fs.lstatSync(resolved);
      if (lst.isSymbolicLink()) throw new AppError('NOT_AUTHORIZED', '拒绝符号链接或重解析点目标');
      if (input.kind === 'FILE') {
        if (!lst.isFile()) throw new AppError('INVALID_ARGUMENT', '所选路径不是普通文件');
        if (input.expectedExtension) {
          const allowed = new Set(input.expectedExtension.split(',').map((s) => s.trim().toLowerCase()));
          if (!allowed.has(ext)) throw new AppError('UNSUPPORTED_FORMAT', '文件扩展名不在允许范围内');
        } else if (!ALLOWED_IMPORT_EXTS.has(ext) && !ALLOWED_ATTACHMENT_EXTS.has(ext) && ext !== '.studybackup') {
          throw new AppError('UNSUPPORTED_FORMAT', '仅支持 Excel(.xlsx/.xls)、CSV、PDF、DOCX 或备份文件');
        }
        const maxB = input.maxBytes ?? 50 * 1024 * 1024;
        if (lst.size > maxB) throw new AppError('LIMIT_EXCEEDED', '文件超过允许大小上限');
        sizeBytes = lst.size;
      } else {
        if (!lst.isDirectory()) throw new AppError('INVALID_ARGUMENT', '所选路径不是目录');
      }
      const real = fs.realpathSync.native(resolved);
      const lstReal = fs.statSync(real);
      if (input.kind === 'FILE' && !lstReal.isFile()) throw new AppError('INVALID_ARGUMENT', '目标不是普通文件');
      displayName = path.basename(real);
      this.storeEntry(input, real, displayName, sizeBytes);
      const entry = [...this.tokens.values()].at(-1)!;
      return { token: entry.token, displayName, sizeBytes, expiresAt: new Date(entry.expiresAt).toISOString() };
    }

    // Save target: parent directory must exist and target must not be a directory/symlink.
    const parent = path.dirname(resolved);
    const parentStat = fs.statSync(parent);
    if (!parentStat.isDirectory()) throw new AppError('INVALID_ARGUMENT', '保存目录不存在');
    if (fs.existsSync(resolved)) {
      const lst = fs.lstatSync(resolved);
      if (lst.isDirectory() || lst.isSymbolicLink()) throw new AppError('INVALID_ARGUMENT', '保存目标必须是普通文件路径');
    }
    displayName = path.basename(resolved);
    this.storeEntry(input, resolved, displayName, 0);
    const entry = [...this.tokens.values()].at(-1)!;
    return { token: entry.token, displayName, sizeBytes: 0, expiresAt: new Date(entry.expiresAt).toISOString() };
  }

  private storeEntry(input: IssueTokenInput, fullPath: string, displayName: string, _sizeBytes: number): void {
    const token = crypto.randomBytes(24).toString('base64url');
    const now = this.now();
    this.tokens.set(token, {
      token,
      kind: input.kind,
      realPath: fullPath,
      displayName,
      ownerWebContentsId: input.ownerWebContentsId,
      workspaceId: input.workspaceId,
      createdAt: now,
      expiresAt: now + (input.ttlMs ?? 30 * 60 * 1000),
      maxBytes: input.maxBytes,
      expectedExtension: input.expectedExtension
    });
    if (this.tokens.size > 5000) this.purgeExpired(true);
  }

  resolve(token: string, expectedKind: TokenKind | TokenKind[], ctx: { ownerWebContentsId: number; workspaceId: string }): { realPath: string; displayName: string; sizeBytes: number } {
    const entry = this.tokens.get(token);
    if (!entry) throw new AppError('NOT_AUTHORIZED', '文件/保存令牌无效或已过期，请重新选择');
    if (entry.expiresAt <= this.now()) {
      this.tokens.delete(token);
      throw new AppError('NOT_AUTHORIZED', '文件/保存令牌已过期，请重新选择');
    }
    const kinds = Array.isArray(expectedKind) ? expectedKind : [expectedKind];
    if (!kinds.includes(entry.kind)) throw new AppError('NOT_AUTHORIZED', '令牌用途与当前操作不匹配');
    if (entry.ownerWebContentsId !== ctx.ownerWebContentsId) throw new AppError('NOT_AUTHORIZED', '令牌不属于当前窗口会话');
    if (entry.workspaceId !== ctx.workspaceId) throw new AppError('NOT_AUTHORIZED', '令牌不属于当前工作区');

    if (entry.kind !== 'SAVE') {
      const lst = fs.lstatSync(entry.realPath);
      if (lst.isSymbolicLink()) throw new AppError('NOT_AUTHORIZED', '目标已变为符号链接，拒绝读取');
      const real = fs.realpathSync.native(entry.realPath);
      if (path.resolve(real) !== path.resolve(entry.realPath)) throw new AppError('NOT_AUTHORIZED', '目标真实路径已改变，请重新选择');
      if (entry.kind === 'FILE') {
        if (!lst.isFile()) throw new AppError('INVALID_ARGUMENT', '目标文件已不存在');
        if (entry.maxBytes && lst.size > entry.maxBytes) throw new AppError('LIMIT_EXCEEDED', '文件体积在确认后超限');
        return { realPath: real, displayName: entry.displayName, sizeBytes: lst.size };
      }
      if (!lst.isDirectory()) throw new AppError('INVALID_ARGUMENT', '目标目录已不存在');
      return { realPath: real, displayName: entry.displayName, sizeBytes: 0 };
    }
    return { realPath: entry.realPath, displayName: entry.displayName, sizeBytes: 0 };
  }

  consume(token: string): void {
    this.tokens.delete(token);
  }

  clearOwner(ownerWebContentsId: number): void {
    for (const [k, v] of this.tokens) if (v.ownerWebContentsId === ownerWebContentsId) this.tokens.delete(k);
  }

  purgeExpired(all = false): void {
    const t = this.now();
    for (const [k, v] of this.tokens) if (all || v.expiresAt <= t) this.tokens.delete(k);
  }

  get size(): number { return this.tokens.size; }
}
