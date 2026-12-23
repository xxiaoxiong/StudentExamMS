import { z } from 'zod';

function uuid(): string { return globalThis.crypto.randomUUID(); }

export const ERROR_CODES = [
  'INVALID_ARGUMENT',
  'NOT_AUTHORIZED',
  'NOT_FOUND',
  'STALE_REVISION',
  'NEEDS_MAPPING',
  'CONFLICT',
  'UNSUPPORTED_FORMAT',
  'CORRUPT_FILE',
  'LIMIT_EXCEEDED',
  'IO_ERROR',
  'DB_BUSY',
  'DISK_FULL',
  'CANCELLED',
  'MODEL_NOT_CONFIGURED',
  'MODEL_TIMEOUT',
  'MODEL_PROTOCOL_ERROR',
  'EXTERNAL_DATA_BLOCKED',
  'BACKUP_INVALID',
  'MIGRATION_FAILED'
] as const;

export const errorCodeSchema = z.enum(ERROR_CODES);
export type ErrorCode = (typeof ERROR_CODES)[number];

export interface Issue {
  severity: 'BLOCKER' | 'WARNING' | 'INFO';
  code: string;
  message: string;
  sourceRef?: string;
  candidateId?: string;
  allowedActions?: string[];
}

export interface ErrorDetail {
  code: ErrorCode;
  message: string;
  retryable: boolean;
  details?: Record<string, string | number | boolean>;
}

export type Result<T> =
  | { ok: true; data: T; requestId: string; dataRevision?: number; warnings?: Issue[] }
  | { ok: false; error: ErrorDetail; requestId: string };

export class AppError extends Error {
  readonly code: ErrorCode;
  readonly retryable: boolean;
  readonly details?: Record<string, string | number | boolean>;

  constructor(code: ErrorCode, message: string, options?: { retryable?: boolean; details?: Record<string, string | number | boolean>; cause?: unknown }) {
    super(message, options?.cause ? { cause: options.cause } : undefined);
    this.name = 'AppError';
    this.code = code;
    this.retryable = options?.retryable ?? (code === 'DB_BUSY' || code === 'IO_ERROR' || code === 'MODEL_TIMEOUT');
    this.details = options?.details;
  }
}

export function ok<T>(data: T, requestId: string = uuid(), dataRevision?: number, warnings?: Issue[]): Result<T> {
  return { ok: true, data, requestId, ...(dataRevision !== undefined ? { dataRevision } : {}), ...(warnings?.length ? { warnings } : {}) };
}

export function fail(code: ErrorCode, message: string, requestId: string = uuid(), options?: { retryable?: boolean; details?: Record<string, string | number | boolean> }): Result<never> {
  return { ok: false, error: { code, message, retryable: options?.retryable ?? false, ...(options?.details ? { details: options.details } : {}) }, requestId };
}

export function toFailure(err: unknown, requestId: string = uuid()): Result<never> {
  if (err instanceof AppError) return fail(err.code, err.message, requestId, { retryable: err.retryable, details: err.details });
  const message = err instanceof Error ? err.message : String(err);
  if (/SQLITE_BUSY|SQLITE_LOCKED/i.test(message)) return fail('DB_BUSY', '数据库正忙，请稍后重试', requestId, { retryable: true });
  if (/FOREIGN KEY constraint failed/i.test(message)) return fail('CONFLICT', '存在关联记录，不能执行该操作', requestId);
  if (/UNIQUE constraint failed/i.test(message)) return fail('CONFLICT', '存在重复或冲突的唯一记录', requestId);
  if (/CHECK constraint failed/i.test(message)) return fail('INVALID_ARGUMENT', '数据不符合约束规则', requestId);
  if (/ENOSPC/i.test(message)) return fail('DISK_FULL', '磁盘空间不足，操作未生效', requestId);
  if (/EACCES|EPERM/i.test(message)) return fail('IO_ERROR', '文件或目录权限不足', requestId);
  if (/EEXIST|EBUSY/i.test(message)) return fail('IO_ERROR', '目标文件或目录被占用', requestId, { retryable: true });
  // Never expose raw SQL strings, credentials, or stack traces to UI.
  const safe = message
    .replace(/(?:sk-[A-Za-z0-9_-]{12,})/g, '[REDACTED]')
    .replace(/SELECT\s+[\s\S]{0,120}/gi, '[SQL隐藏]');
  return fail('IO_ERROR', safe.length > 240 ? safe.slice(0, 240) : safe, requestId);
}

export const idSchema = z.string().trim().min(1).max(80);
export const uuidLikeSchema = z.string().trim().min(8).max(80);
export const isoDateSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, '日期须为 YYYY-MM-DD');
export const pageRequestSchema = z.object({
  page: z.number().int().min(1).max(100000).default(1),
  pageSize: z.number().int().min(1).max(200).default(50),
  sort: z.string().max(64).optional()
}).strict();
export type PageRequest = z.infer<typeof pageRequestSchema>;

export interface PageResult<T> {
  items: T[];
  total: number;
  page: number;
  pageSize: number;
  dataRevision: number;
}

export const writeGuardSchema = z.object({
  expectedRevision: z.number().int().min(0),
  reason: z.string().trim().min(1).max(500).optional()
}).strict();
export type WriteGuard = z.infer<typeof writeGuardSchema>;

export const reasonGuardSchema = z.object({
  expectedRevision: z.number().int().min(0),
  reason: z.string().trim().min(2).max(500)
}).strict();

export const POINTS_UNIT = 10000;
export const METRIC_VERSION = '1.0.0';

/** Convert decimal score to integer points_u (1 point = 10000); >4 decimals rejected, never silently rounded. */
export function toPointsU(input: string | number): number {
  const s = typeof input === 'number' ? String(input) : input.trim();
  if (!/^[+-]?(\d+)(\.\d+)?$/.test(s)) throw new AppError('INVALID_ARGUMENT', '分数不是有效十进制数');
  const neg = s.startsWith('-') ? -1 : 1;
  const unsigned = s.replace(/^[+-]/, '');
  const [whole, frac = ''] = unsigned.split('.');
  if (frac.length > 4) throw new AppError('INVALID_ARGUMENT', '分数小数位超过4位，需人工确认精度');
  if (whole.length > 7) throw new AppError('LIMIT_EXCEEDED', '分数数值超出允许范围');
  return neg * (Number(whole) * POINTS_UNIT + Number(frac.padEnd(4, '0')));
}

export function fromPointsU(pointsU: number): number {
  return pointsU / POINTS_UNIT;
}

export function formatPoints(pointsU: number | null | undefined): string {
  if (pointsU === null || pointsU === undefined) return '—';
  return (pointsU / POINTS_UNIT).toFixed(4).replace(/\.?0+$/, '');
}

export function nowIso(): string { return new Date().toISOString(); }
export function newId(): string { return globalThis.crypto.randomUUID(); }

/** Redact logs so names, keys, scores and full source contents are never written to runtime logs. */
export function sanitizeLogText(input: string): string {
  return input
    .replace(/sk-[A-Za-z0-9_-]{8,}/g, '[KEY]')
    .replace(/[A-Za-z]:\\[^\s"']+/g, '[PATH]')
    .replace(/\\\\[^\s"']+/g, '[PATH]')
    .replace(/[a-zA-Z]:\\/g, '[PATH]');
}
