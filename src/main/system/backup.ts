import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import archiver from 'archiver';
import unzipper from 'unzipper';
import Database from 'better-sqlite3';
import { AppError } from '../../shared/contracts/common';
import { objectAbsolutePath, sha256File, collectReferencedObjectHashes } from '../../service-worker/files/object-store';

export interface StudyBackupManifest {
  format_version: 1;
  app_version: string;
  schema_version: number;
  workspaceId: string;
  dataRevision: number;
  snapshotRevision: number;
  createdAt: string;
  coverageCounts: Record<string, number>;
  includedKinds: string[];
  excludedKinds: string[];
  fileHashes: Record<string, string>;
  storedHashes: Record<string, string>;
  includesAiConversations: boolean;
  includesReports: boolean;
  encrypted: boolean;
  encryption?: {
    algo: 'AES-256-GCM';
    kdf: 'scrypt';
    salt: string;
    N: 16384;
    r: 8;
    p: 1;
  };
}

const BUSINESS_COUNT_TABLES: Record<string, string> = {
  students: 'student',
  classes: 'class',
  subjects: 'subject',
  exams: 'exam',
  examSubjects: 'exam_subject',
  participants: 'participant',
  scoreMetrics: 'score_metric',
  scoreFacts: 'score_fact',
  rankFacts: 'rank_fact',
  rules: 'import_rule',
  importBatches: 'import_batch',
  importFiles: 'import_file',
  files: 'file_object',
  examAttachments: 'exam_attachment',
  sourceRefs: 'source_ref',
  followups: 'followup',
  followupEntries: 'followup_entry',
  reports: 'report_record'
};

const SECRET_KEY_RE = /secret|password|passwd|apikey|api_key|credential|token/i;
const SECRET_KEY_SQL = `(LOWER(key) LIKE '%secret%' OR LOWER(key) LIKE '%password%' OR LOWER(key) LIKE '%passwd%' OR LOWER(key) LIKE '%apikey%' OR LOWER(key) LIKE '%api_key%' OR LOWER(key) LIKE '%credential%' OR LOWER(key) LIKE '%token%')`;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
const OBJECT_REL_RE = /^objects\/sha256\/[0-9a-f]{2}\/[0-9a-f]{64}$/;
const REPORT_REL_RE = /^optional\/reports\/[A-Za-z0-9._-]{1,100}$/;
const WORKSPACE_ID_RE = /^[a-zA-Z0-9-]{8,64}$/;

const DEFAULT_MAX_UNCOMPRESSED_BYTES = 2 * 1024 * 1024 * 1024;
const MAX_SINGLE_ENTRY_BYTES = 512 * 1024 * 1024;
const DEFAULT_MAX_COMPRESSION_RATIO = 200;
const RATIO_CHECK_THRESHOLD_BYTES = 10 * 1024 * 1024;
const MAX_ZIP_ENTRIES = 20000;
const METADATA_MAX_BYTES = 64 * 1024 * 1024;
const PREVIEW_TTL_MS = 30 * 60 * 1000;
const PREVIEW_MAX_COUNT = 20;

interface PreviewRecord {
  isoDir: string;
  manifest: StudyBackupManifest;
  createdAt: number;
  expiresAt: number;
  dbHash: string;
}

const previewStore = new Map<string, PreviewRecord>();

function sha256Buffer(buf: Buffer): string {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function assertNonUnc(p: string): void {
  if (typeof p !== 'string' || !p.trim()) throw new AppError('INVALID_ARGUMENT', '路径不能为空');
  if (p.startsWith('\\\\') || p.startsWith('//') || path.win32.parse(p).root.startsWith('\\\\')) {
    throw new AppError('IO_ERROR', '禁止在网络共享路径执行备份或恢复操作');
  }
}

function safeRmDir(dir: string): void {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  } catch {
    // Best-effort cleanup.
  }
}

function atomicWriteJson(filePath: string, value: unknown): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = path.join(path.dirname(filePath), `.${path.basename(filePath)}.tmp-${process.pid}-${crypto.randomUUID()}`);
  try {
    fs.writeFileSync(tmp, JSON.stringify(value, null, 2), { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, filePath);
  } finally {
    if (fs.existsSync(tmp)) fs.rmSync(tmp, { force: true });
  }
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

function isShortStringMap(v: unknown, valueRe: RegExp): v is Record<string, string> {
  if (!isPlainObject(v)) return false;
  for (const [k, val] of Object.entries(v)) {
    if (typeof val !== 'string' || !valueRe.test(val) || k.length > 512) return false;
  }
  return true;
}

function resolveInside(baseDir: string, relativePosixPath: string): string {
  const base = path.resolve(baseDir);
  const dest = path.resolve(base, ...relativePosixPath.split('/'));
  const rel = path.relative(base, dest);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel) || !dest.startsWith(base + path.sep)) {
    throw new AppError('BACKUP_INVALID', '备份条目路径越界，拒绝解包');
  }
  return dest;
}

function assertSafeEntryName(name: string): void {
  if (typeof name !== 'string' || !name || name.includes('\0') || name.includes('\\') || name.startsWith('/') || /^[A-Za-z]:/.test(name)) {
    throw new AppError('BACKUP_INVALID', '备份包含非法条目路径');
  }
  const segments = name.split('/');
  for (const seg of segments) {
    if (seg === '' || seg === '.' || seg === '..') {
      throw new AppError('BACKUP_INVALID', '备份包含路径穿越或非规范路径段');
    }
  }
  const allowed = name === 'manifest.json' || name === 'checksums.json' || name === 'preferences.json'
    || name === 'database/academic.sqlite'
    || OBJECT_REL_RE.test(name)
    || (REPORT_REL_RE.test(name) && !path.posix.basename(name).includes('..'));
  if (!allowed) {
    throw new AppError('BACKUP_INVALID', '备份包含白名单之外的条目');
  }
}

function deriveBackupKey(passphrase: string, saltHex: string): Buffer {
  return crypto.scryptSync(passphrase, Buffer.from(saltHex, 'hex'), 32, {
    N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024
  });
}

function encryptEntryBytes(plain: Buffer, key: Buffer): Buffer {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const ct = Buffer.concat([cipher.update(plain), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([iv, tag, ct]);
}

function decryptEntryBytes(stored: Buffer, key: Buffer): Buffer {
  if (stored.length < 28) throw new AppError('BACKUP_INVALID', '加密备份条目长度不合法');
  const iv = stored.subarray(0, 12);
  const tag = stored.subarray(12, 28);
  const ct = stored.subarray(28);
  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ct), decipher.final()]);
  } catch {
    throw new AppError('BACKUP_INVALID', '备份口令错误或备份数据已被篡改');
  }
}

function validateEncryptionParams(manifest: StudyBackupManifest): void {
  const enc = manifest.encryption;
  if (!enc || enc.algo !== 'AES-256-GCM' || enc.kdf !== 'scrypt'
    || enc.N !== 16384 || enc.r !== 8 || enc.p !== 1
    || typeof enc.salt !== 'string' || !/^[0-9a-fA-F]{32}$/.test(enc.salt)) {
    throw new AppError('BACKUP_INVALID', '备份加密算法或 KDF 参数不在安全白名单内');
  }
}

function readEntryBytesSafely(entry: unzipper.File, byteCap: number): Promise<Buffer> {
  return new Promise<Buffer>((resolve, reject) => {
    let settled = false;
    const chunks: Buffer[] = [];
    let total = 0;
    let stream: (NodeJS.ReadableStream & { destroy?: (err?: Error) => void });
    try {
      stream = entry.stream();
    } catch (e) {
      reject(e);
      return;
    }
    const fail = (err: unknown): void => {
      if (settled) return;
      settled = true;
      try { stream.destroy?.(); } catch { /* ignore */ }
      reject(err instanceof Error ? err : new Error(String(err)));
    };
    stream.on('data', (chunk: Buffer | string) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.length;
      if (total > byteCap) {
        fail(new AppError('BACKUP_INVALID', '备份条目实际展开字节超出声明大小'));
        return;
      }
      chunks.push(buf);
    });
    stream.on('error', (e: Error) => fail(e));
    stream.on('end', () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks, total));
    });
  });
}

async function readEntryExact(entry: unzipper.File, cap: number): Promise<Buffer> {
  const declared = entry.uncompressedSize;
  if (!Number.isSafeInteger(declared) || declared < 0 || declared > cap) {
    throw new AppError('BACKUP_INVALID', '备份条目声明大小超出限制');
  }
  let buf: Buffer;
  try {
    buf = await readEntryBytesSafely(entry, declared);
  } catch (err) {
    if (err instanceof AppError) throw err;
    throw new AppError('BACKUP_INVALID', '备份条目解压读取失败', { cause: err });
  }
  if (buf.length !== declared) {
    throw new AppError('BACKUP_INVALID', '备份条目实际字节数与声明不一致');
  }
  return buf;
}

interface ZipEntrySet {
  byName: Map<string, unzipper.File>;
  names: string[];
}

async function openZipChecked(
  filePath: string,
  limits?: { maxUncompressedBytes?: number; maxCompressionRatio?: number; maxSingleEntryBytes?: number }
): Promise<ZipEntrySet> {
  let zip: unzipper.CentralDirectory;
  try {
    zip = await unzipper.Open.file(filePath);
  } catch (err) {
    throw new AppError('BACKUP_INVALID', '备份容器损坏或不是有效的 ZIP 文件', { cause: err });
  }
  const files = zip.files || [];
  if (files.length === 0 || files.length > MAX_ZIP_ENTRIES) {
    throw new AppError('BACKUP_INVALID', '备份条目数量为空或超出上限');
  }
  const maxUncompressed = limits?.maxUncompressedBytes ?? DEFAULT_MAX_UNCOMPRESSED_BYTES;
  const maxRatio = limits?.maxCompressionRatio ?? DEFAULT_MAX_COMPRESSION_RATIO;
  const maxSingle = limits?.maxSingleEntryBytes ?? MAX_SINGLE_ENTRY_BYTES;

  const byName = new Map<string, unzipper.File>();
  const names: string[] = [];
  let totalUncompressed = 0;

  for (const f of files) {
    const name = f.path;
    if (byName.has(name)) {
      throw new AppError('BACKUP_INVALID', '备份包含重复的条目名称');
    }
    assertSafeEntryName(name);

    const extAttr = typeof f.externalFileAttributes === 'number' ? f.externalFileAttributes : 0;
    const unixMode = (extAttr >>> 16) & 0xffff;
    if ((unixMode & 0o170000) === 0o120000 || f.type === 'Directory' || (f.flags & 0x01) !== 0) {
      throw new AppError('BACKUP_INVALID', '备份包含符号链接、目录项或 ZIP 层加密条目');
    }

    const uSize = f.uncompressedSize;
    const cSize = f.compressedSize;
    if (!Number.isSafeInteger(uSize) || uSize < 0 || !Number.isSafeInteger(cSize) || cSize < 0) {
      throw new AppError('BACKUP_INVALID', '备份条目大小字段不合法');
    }
    if (uSize > maxSingle) {
      throw new AppError('BACKUP_INVALID', '备份单条目大小超过上限');
    }
    totalUncompressed += uSize;
    if (!Number.isSafeInteger(totalUncompressed) || totalUncompressed > maxUncompressed) {
      throw new AppError('BACKUP_INVALID', '备份解压后总大小超过上限');
    }
    if (uSize > RATIO_CHECK_THRESHOLD_BYTES) {
      const ratio = cSize > 0 ? uSize / cSize : Number.POSITIVE_INFINITY;
      if (ratio > maxRatio) {
        throw new AppError('BACKUP_INVALID', '备份条目压缩比异常，疑似压缩炸弹');
      }
    }
    if ((name === 'manifest.json' || name === 'checksums.json') && uSize > METADATA_MAX_BYTES) {
      throw new AppError('BACKUP_INVALID', '备份元数据文件过大');
    }
    byName.set(name, f);
    names.push(name);
  }

  for (const required of ['manifest.json', 'checksums.json', 'database/academic.sqlite']) {
    if (!byName.has(required)) throw new AppError('BACKUP_INVALID', `备份缺少必需条目：${required}`);
  }
  return { byName, names };
}

function validateManifestFields(m: unknown, supportedSchemaVersion: number): StudyBackupManifest {
  if (!isPlainObject(m)) throw new AppError('BACKUP_INVALID', 'manifest 不是有效对象');
  if (m.format_version !== 1) throw new AppError('BACKUP_INVALID', '备份 format_version 不受支持');
  if (typeof m.app_version !== 'string' || !m.app_version || m.app_version.length > 100) {
    throw new AppError('BACKUP_INVALID', 'manifest 缺少 app_version');
  }
  if (!Number.isInteger(m.schema_version) || (m.schema_version as number) < 1 || (m.schema_version as number) > supportedSchemaVersion) {
    throw new AppError('BACKUP_INVALID', '备份 schema 版本不受当前应用支持');
  }
  if (typeof m.workspaceId !== 'string' || !m.workspaceId || m.workspaceId.length > 128) {
    throw new AppError('BACKUP_INVALID', 'manifest 缺少 workspaceId');
  }
  if (!Number.isSafeInteger(m.dataRevision) || (m.dataRevision as number) < 0) {
    throw new AppError('BACKUP_INVALID', 'manifest dataRevision 不合法');
  }
  if (!Number.isSafeInteger(m.snapshotRevision) || (m.snapshotRevision as number) < 0) {
    throw new AppError('BACKUP_INVALID', 'manifest snapshotRevision 不合法');
  }
  if (typeof m.createdAt !== 'string' || !m.createdAt) {
    throw new AppError('BACKUP_INVALID', 'manifest createdAt 不合法');
  }
  if (!isPlainObject(m.coverageCounts) || Object.keys(m.coverageCounts).length === 0) {
    throw new AppError('BACKUP_INVALID', 'manifest coverageCounts 缺失');
  }
  for (const [k, v] of Object.entries(m.coverageCounts)) {
    if (!(k in BUSINESS_COUNT_TABLES) || typeof v !== 'number' || !Number.isSafeInteger(v) || v < 0) {
      throw new AppError('BACKUP_INVALID', 'manifest coverageCounts 包含非法字段或计数');
    }
  }
  if (!Array.isArray(m.includedKinds) || !Array.isArray(m.excludedKinds)) {
    throw new AppError('BACKUP_INVALID', 'manifest includedKinds/excludedKinds 不合法');
  }
  if (!isShortStringMap(m.fileHashes, SHA256_HEX_RE) || !isShortStringMap(m.storedHashes, SHA256_HEX_RE)) {
    throw new AppError('BACKUP_INVALID', 'manifest 哈希映射缺失或格式错误');
  }
  if (typeof m.includesAiConversations !== 'boolean' || typeof m.includesReports !== 'boolean' || typeof m.encrypted !== 'boolean') {
    throw new AppError('BACKUP_INVALID', 'manifest 布尔标志字段不合法');
  }
  return m as unknown as StudyBackupManifest;
}

function setsEqual(a: Iterable<string>, b: Iterable<string>): boolean {
  const sa = new Set(a);
  const sb = new Set(b);
  if (sa.size !== sb.size) return false;
  for (const x of sa) if (!sb.has(x)) return false;
  return true;
}

interface ParsedBackupMeta {
  manifest: StudyBackupManifest;
  checksums: Record<string, string>;
  manifestBytes: Buffer;
  key: Buffer | null;
  payloadNames: string[];
}

async function readAndVerifyZipMetadata(
  zipSet: ZipEntrySet,
  opts: {
    supportedSchemaVersion: number;
    passphrase?: string;
    memoryKey?: Buffer | null;
  }
): Promise<ParsedBackupMeta> {
  const { byName, names } = zipSet;
  const manifestBytes = await readEntryExact(byName.get('manifest.json')!, METADATA_MAX_BYTES);
  const checksumsBytes = await readEntryExact(byName.get('checksums.json')!, METADATA_MAX_BYTES);

  let rawManifest: unknown;
  let rawChecksums: unknown;
  try {
    rawManifest = JSON.parse(manifestBytes.toString('utf8'));
    rawChecksums = JSON.parse(checksumsBytes.toString('utf8'));
  } catch {
    throw new AppError('BACKUP_INVALID', 'manifest 或 checksums 不是有效 JSON');
  }

  const manifest = validateManifestFields(rawManifest, opts.supportedSchemaVersion);
  if (!isShortStringMap(rawChecksums, SHA256_HEX_RE)) {
    throw new AppError('BACKUP_INVALID', 'checksums.json 格式不合法');
  }
  const checksums = rawChecksums as Record<string, string>;

  const nonChecksumNames = names.filter((n) => n !== 'checksums.json');
  if (!setsEqual(Object.keys(checksums), nonChecksumNames)) {
    throw new AppError('BACKUP_INVALID', 'checksums.json 未完整覆盖所有非校验文件');
  }
  if (checksums['manifest.json'] !== sha256Buffer(manifestBytes)) {
    throw new AppError('BACKUP_INVALID', 'manifest.json 校验哈希不一致');
  }

  const payloadNames = names.filter((n) => n !== 'manifest.json' && n !== 'checksums.json');
  if (!setsEqual(Object.keys(manifest.fileHashes), payloadNames)
    || !setsEqual(Object.keys(manifest.storedHashes), payloadNames)) {
    throw new AppError('BACKUP_INVALID', 'manifest 哈希清单与实际条目集合不一致');
  }
  for (const n of payloadNames) {
    if (manifest.storedHashes[n] !== checksums[n]) {
      throw new AppError('BACKUP_INVALID', 'manifest storedHashes 与 checksums 不一致');
    }
  }

  let key: Buffer | null = null;
  if (manifest.encrypted) {
    validateEncryptionParams(manifest);
    if (opts.memoryKey !== undefined) {
      if (!opts.memoryKey) throw new AppError('BACKUP_INVALID', '缺少备份解密密钥');
      key = opts.memoryKey;
    } else {
      if (!opts.passphrase) {
        throw new AppError('BACKUP_INVALID', '备份已加密，请提供备份口令');
      }
      key = deriveBackupKey(opts.passphrase, manifest.encryption!.salt);
    }
  }
  return { manifest, checksums, manifestBytes, key, payloadNames };
}

async function readAndVerifyPlainEntry(
  entry: unzipper.File,
  name: string,
  meta: ParsedBackupMeta
): Promise<Buffer> {
  const stored = await readEntryExact(entry, MAX_SINGLE_ENTRY_BYTES);
  if (meta.checksums[name] !== sha256Buffer(stored)) {
    throw new AppError('BACKUP_INVALID', '备份条目存储哈希与 checksums 不匹配');
  }
  const isPayload = name !== 'manifest.json' && name !== 'checksums.json';
  const plain = meta.manifest.encrypted && isPayload ? decryptEntryBytes(stored, meta.key!) : stored;
  if (isPayload && meta.manifest.fileHashes[name] !== sha256Buffer(plain)) {
    throw new AppError('BACKUP_INVALID', '备份条目明文哈希与 manifest.fileHashes 不匹配');
  }
  return plain;
}

function computeCoverageCounts(db: Database.Database): Record<string, number> {
  const out: Record<string, number> = {};
  for (const [key, table] of Object.entries(BUSINESS_COUNT_TABLES)) {
    const row = db.prepare(`SELECT COUNT(*) AS c FROM "${table}"`).get() as { c: number };
    out[key] = Number(row.c);
  }
  return out;
}

function assertDbHealthy(db: Database.Database): void {
  const integrity = db.pragma('integrity_check') as Array<{ integrity_check: string }>;
  if (!Array.isArray(integrity) || integrity.length !== 1 || integrity[0]?.integrity_check !== 'ok') {
    throw new AppError('BACKUP_INVALID', '数据库 integrity_check 未通过');
  }
  const fk = db.pragma('foreign_key_check') as unknown[];
  if (!Array.isArray(fk) || fk.length !== 0) {
    throw new AppError('BACKUP_INVALID', '数据库 foreign_key_check 未通过');
  }
}

function assertNoSecretSettings(db: Database.Database): void {
  const rows = db.prepare('SELECT key FROM app_setting').all() as Array<{ key: string }>;
  for (const r of rows) {
    if (SECRET_KEY_RE.test(String(r.key))) {
      throw new AppError('BACKUP_INVALID', '备份数据库仍包含密钥类配置项');
    }
  }
}

function verifyDatabaseFileReadonly(dbPath: string): Record<string, number> {
  let db: Database.Database | null = null;
  try {
    db = new Database(dbPath, { readonly: true, fileMustExist: true });
    db.pragma('foreign_keys = ON');
    assertDbHealthy(db);
    assertNoSecretSettings(db);
    return computeCoverageCounts(db);
  } catch (err) {
    if (err instanceof AppError) throw err;
    throw new AppError('BACKUP_INVALID', '备份内数据库损坏或无法读取', { cause: err });
  } finally {
    if (db) { try { db.close(); } catch { /* ignore */ } }
  }
}

function buildZipFile(outPath: string, items: Array<{ name: string; data: Buffer }>): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const output = fs.createWriteStream(outPath, { mode: 0o600 });
    const archive = archiver('zip', { zlib: { level: 6 } });
    let done = false;
    const finish = (err?: unknown): void => {
      if (done) return;
      done = true;
      if (err) reject(err); else resolve();
    };
    output.on('close', () => finish());
    output.on('error', (err) => finish(err));
    archive.on('error', (err) => { output.destroy(); finish(err); });
    archive.on('warning', (err) => { output.destroy(); finish(err); });
    archive.pipe(output);
    for (const item of items) {
      archive.append(item.data, { name: item.name, mode: 0o600 });
    }
    Promise.resolve(archive.finalize()).catch((err) => finish(err));
  });
}

export async function createStudyBackup(params: {
  workspaceDir: string;
  targetPath: string;
  appVersion: string;
  schemaVersion: number;
  workspaceId: string;
  options?: { includeConversations?: boolean; includeReports?: boolean; passphrase?: string };
  allowOverwrite?: boolean;
  createOnlineSnapshot: (destSqlitePath: string) => Promise<{ dataRevision: number } | void>;
  signal?: AbortSignal;
  testHooks?: { failBeforeRename?: boolean; corruptTempAfterBuild?: boolean };
}): Promise<{ manifest: StudyBackupManifest; sha256: string; sizeBytes: number; targetPath: string; verified: true; warnings: string[] }> {
  const warnings: string[] = [];
  const rawTarget = params.targetPath.endsWith('.studybackup') ? params.targetPath : `${params.targetPath}.studybackup`;
  const targetPath = path.resolve(rawTarget);
  const targetDir = path.dirname(targetPath);
  assertNonUnc(targetDir);
  fs.mkdirSync(targetDir, { recursive: true });

  if (params.allowOverwrite === false && fs.existsSync(targetPath)) {
    throw new AppError('CONFLICT', '目标备份文件已存在且未允许覆盖');
  }

  const includeConversations = params.options?.includeConversations === true;
  const includeReports = params.options?.includeReports === true;
  const passphrase = params.options?.passphrase;
  const useEncryption = typeof passphrase === 'string' && passphrase.length > 0;
  if (useEncryption && passphrase!.length < 8) {
    throw new AppError('INVALID_ARGUMENT', '备份口令长度至少为8个字符');
  }

  const throwIfAborted = (): void => {
    if (params.signal?.aborted) throw new AppError('CANCELLED', '备份操作已取消');
  };
  throwIfAborted();

  const tmpDir = path.join(targetDir, `.st-backup-tmp-${crypto.randomUUID()}`);
  fs.mkdirSync(tmpDir, { recursive: true });

  try {
    const rawPath = path.join(tmpDir, 'snapshot-raw.sqlite');
    const snapRet = await params.createOnlineSnapshot(rawPath);
    throwIfAborted();
    if (!fs.existsSync(rawPath)) throw new AppError('IO_ERROR', '在线快照未生成数据库文件');

    const rawDb = new Database(rawPath);
    let dataRevisionFromDb = 0;
    try {
      rawDb.pragma('foreign_keys = ON');
      rawDb.pragma('busy_timeout = 5000');
      rawDb.pragma('secure_delete = ON');
      const metaRow = rawDb.prepare('SELECT data_revision FROM workspace_meta LIMIT 1').get() as { data_revision: number } | undefined;
      if (metaRow) dataRevisionFromDb = Number(metaRow.data_revision) || 0;

      const trim = rawDb.transaction(() => {
        if (!includeConversations) {
          rawDb.exec('DELETE FROM ai_draft');
          rawDb.exec('DELETE FROM ai_message');
          rawDb.exec('DELETE FROM ai_evidence');
          rawDb.exec('DELETE FROM ai_session');
          rawDb.exec(`DELETE FROM app_setting WHERE LOWER(key) LIKE '%session%'`);
        }
        rawDb.exec(`DELETE FROM app_setting WHERE ${SECRET_KEY_SQL}`);
        if (!includeReports) {
          rawDb.exec('DELETE FROM report_record');
        }
      });
      trim();
      assertDbHealthy(rawDb);
      rawDb.pragma('secure_delete = ON');
    } finally {
      rawDb.close();
    }
    throwIfAborted();

    const finalDbPath = path.join(tmpDir, 'final', 'database', 'academic.sqlite');
    fs.mkdirSync(path.dirname(finalDbPath), { recursive: true });
    const vacDb = new Database(rawPath);
    try {
      vacDb.exec(`VACUUM INTO '${finalDbPath.replace(/'/g, "''")}'`);
    } finally {
      vacDb.close();
    }
    for (const suffix of ['', '-wal', '-shm', '-journal']) {
      try { fs.rmSync(rawPath + suffix, { force: true }); } catch { /* ignore */ }
    }
    if (!fs.existsSync(finalDbPath)) {
      throw new AppError('BACKUP_INVALID', 'VACUUM INTO 未生成全新紧缩数据库文件');
    }
    throwIfAborted();

    const reportFiles = new Map<string, string>();
    let coverageCounts: Record<string, number> = {};
    const refHashes = new Set<string>();

    const finalDb = new Database(finalDbPath, { readonly: true, fileMustExist: true });
    try {
      finalDb.pragma('foreign_keys = ON');
      assertDbHealthy(finalDb);
      assertNoSecretSettings(finalDb);
      coverageCounts = computeCoverageCounts(finalDb);
      for (const h of collectReferencedObjectHashes(finalDb)) refHashes.add(h);

      if (includeReports) {
        const rows = finalDb.prepare('SELECT file_ref_nullable FROM report_record WHERE file_ref_nullable IS NOT NULL').all() as Array<{ file_ref_nullable: string | null }>;
        const reportsRoot = path.resolve(params.workspaceDir, 'reports');
        for (const row of rows) {
          const ref = row.file_ref_nullable;
          if (!ref || typeof ref !== 'string') continue;
          const candidates = path.isAbsolute(ref)
            ? [path.resolve(ref)]
            : [path.resolve(params.workspaceDir, ref), path.resolve(reportsRoot, ref)];
          let chosen: string | null = null;
          for (const c of candidates) {
            if (!c.startsWith(reportsRoot + path.sep)) continue;
            try {
              const lst = fs.lstatSync(c);
              if (lst.isFile() && !lst.isSymbolicLink()) { chosen = c; break; }
            } catch { /* try next candidate */ }
          }
          if (!chosen) {
            warnings.push('部分报告记录引用的文件不在工作区 reports 目录内，未纳入备份');
            continue;
          }
          const base = path.basename(chosen);
          if (!/^[A-Za-z0-9._-]{1,100}$/.test(base) || base.includes('..')) {
            warnings.push('部分报告文件名不安全，未纳入备份');
            continue;
          }
          if (!reportFiles.has(base)) reportFiles.set(base, chosen);
        }
      }
    } finally {
      finalDb.close();
    }

    const plainEntries = new Map<string, Buffer>();
    plainEntries.set('database/academic.sqlite', fs.readFileSync(finalDbPath));
    const preferences = {
      formatVersion: 1,
      note: '非敏感工作区偏好说明；导入规则已保存在数据库内。AI 凭据与密钥永不纳入备份。',
      includesAiConversations: includeConversations,
      includesReports: includeReports
    };
    plainEntries.set('preferences.json', Buffer.from(JSON.stringify(preferences, null, 2), 'utf8'));

    for (const h of Array.from(refHashes).sort()) {
      if (!SHA256_HEX_RE.test(h)) {
        throw new AppError('BACKUP_INVALID', '数据库引用了非法格式的对象哈希');
      }
      const src = objectAbsolutePath(params.workspaceDir, h);
      let lst: fs.Stats;
      try {
        lst = fs.lstatSync(src);
      } catch {
        throw new AppError('BACKUP_INVALID', '备份缺少被引用的对象文件，已中止备份');
      }
      if (!lst.isFile() || lst.isSymbolicLink()) {
        throw new AppError('BACKUP_INVALID', '引用的对象文件不是普通文件，已中止备份');
      }
      const buf = fs.readFileSync(src);
      if (sha256Buffer(buf) !== h || sha256File(src) !== h) {
        throw new AppError('BACKUP_INVALID', '引用对象文件 SHA-256 校验不一致，已中止备份');
      }
      plainEntries.set(`objects/sha256/${h.slice(0, 2)}/${h}`, buf);
    }

    for (const [base, full] of Array.from(reportFiles.entries()).sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
      plainEntries.set(`optional/reports/${base}`, fs.readFileSync(full));
    }

    const sortedNames = Array.from(plainEntries.keys()).sort();
    const fileHashes: Record<string, string> = {};
    const storedHashes: Record<string, string> = {};
    const storedBuffers = new Map<string, Buffer>();

    const salt = useEncryption ? crypto.randomBytes(16) : null;
    const key = salt ? deriveBackupKey(passphrase!, salt.toString('hex')) : null;

    for (const name of sortedNames) {
      const plain = plainEntries.get(name)!;
      fileHashes[name] = sha256Buffer(plain);
      const stored = key ? encryptEntryBytes(plain, key) : plain;
      storedBuffers.set(name, stored);
      storedHashes[name] = sha256Buffer(stored);
    }

    const includedKinds = ['BUSINESS_DATA', 'SCORES', 'RULES', 'FOLLOWUPS', 'REFERENCED_OBJECTS', 'PREFERENCES'];
    if (includeConversations) includedKinds.push('AI_CONVERSATIONS');
    if (includeReports) includedKinds.push('REPORTS');

    const excludedKinds = ['AI_CREDENTIALS'];
    if (!includeConversations) excludedKinds.push('AI_CONVERSATIONS');
    if (!includeReports) excludedKinds.push('REPORTS');

    const dataRevision = snapRet && typeof snapRet.dataRevision === 'number' ? snapRet.dataRevision : dataRevisionFromDb;
    const manifest: StudyBackupManifest = {
      format_version: 1,
      app_version: params.appVersion,
      schema_version: params.schemaVersion,
      workspaceId: params.workspaceId,
      dataRevision,
      snapshotRevision: dataRevisionFromDb,
      createdAt: new Date().toISOString(),
      coverageCounts,
      includedKinds,
      excludedKinds,
      fileHashes,
      storedHashes,
      includesAiConversations: includeConversations,
      includesReports: includeReports,
      encrypted: useEncryption,
      ...(salt ? { encryption: { algo: 'AES-256-GCM', kdf: 'scrypt', salt: salt.toString('hex'), N: 16384, r: 8, p: 1 } } : {})
    };

    const manifestBytes = Buffer.from(JSON.stringify(manifest, null, 2), 'utf8');
    const checksums: Record<string, string> = { 'manifest.json': sha256Buffer(manifestBytes) };
    for (const name of sortedNames) checksums[name] = storedHashes[name];
    const checksumsBytes = Buffer.from(JSON.stringify(checksums, null, 2), 'utf8');

    if (!useEncryption) warnings.push('本次备份未加密，包内可能包含学生敏感数据，请妥善保管备份文件');
    if (!includeConversations) warnings.push('已排除 AI 会话历史/草稿及会话配置，且始终排除密钥凭据');
    else warnings.push('本次备份包含 AI 会话历史，但已排除全部密钥凭据');
    if (!includeReports) warnings.push('本次备份未包含本地报告文件');

    const zipItems: Array<{ name: string; data: Buffer }> = [
      { name: 'manifest.json', data: manifestBytes },
      { name: 'checksums.json', data: checksumsBytes },
      ...sortedNames.map((name) => ({ name, data: storedBuffers.get(name)! }))
    ];

    const tmpZipPath = path.join(tmpDir, 'package.studybackup');
    await buildZipFile(tmpZipPath, zipItems);
    throwIfAborted();

    if (params.testHooks?.corruptTempAfterBuild) {
      const sz = fs.statSync(tmpZipPath).size;
      fs.truncateSync(tmpZipPath, Math.max(1, Math.floor(sz / 2)));
    }

    // Full read-back verification of the temporary ZIP before touching targetPath.
    const zipSet = await openZipChecked(tmpZipPath, {
      maxUncompressedBytes: 64 * 1024 * 1024 * 1024,
      maxCompressionRatio: Number.MAX_SAFE_INTEGER,
      maxSingleEntryBytes: 16 * 1024 * 1024 * 1024
    });
    const meta = await readAndVerifyZipMetadata(zipSet, {
      supportedSchemaVersion: Math.max(params.schemaVersion, 2),
      memoryKey: key
    });
    if (meta.manifestBytes.toString('utf8') !== manifestBytes.toString('utf8')) {
      throw new AppError('BACKUP_INVALID', '读回 manifest 与生成时不一致');
    }
    if (!setsEqual(zipSet.names, ['manifest.json', 'checksums.json', ...sortedNames])) {
      throw new AppError('BACKUP_INVALID', '读回 ZIP 条目集合与预期不一致');
    }
    for (const name of zipSet.names) {
      if (name === 'checksums.json') continue;
      const plain = await readAndVerifyPlainEntry(zipSet.byName.get(name)!, name, meta);
      if (name === 'database/academic.sqlite') {
        const verifyDir = path.join(tmpDir, 'verify');
        fs.mkdirSync(verifyDir, { recursive: true });
        const verifyDbPath = path.join(verifyDir, 'academic.sqlite');
        fs.writeFileSync(verifyDbPath, plain, { mode: 0o600 });
        const counts = verifyDatabaseFileReadonly(verifyDbPath);
        if (JSON.stringify(counts) !== JSON.stringify(manifest.coverageCounts)) {
          throw new AppError('BACKUP_INVALID', '读回数据库业务计数与 coverageCounts 不一致');
        }
        if (!manifest.includesAiConversations) {
          const vdb = new Database(verifyDbPath, { readonly: true, fileMustExist: true });
          try {
            for (const t of ['ai_session', 'ai_message', 'ai_evidence', 'ai_draft']) {
              const r = vdb.prepare(`SELECT COUNT(*) AS c FROM "${t}"`).get() as { c: number };
              if (Number(r.c) !== 0) throw new AppError('BACKUP_INVALID', '排除会话后备份仍包含 AI 会话数据');
            }
          } finally {
            vdb.close();
          }
        }
      }
    }
    throwIfAborted();

    if (params.testHooks?.failBeforeRename) {
      throw new AppError('IO_ERROR', '测试注入：在替换目标备份文件前失败');
    }

    fs.renameSync(tmpZipPath, targetPath);
    const finalStat = fs.statSync(targetPath);
    if (!finalStat.isFile() || finalStat.size <= 0) {
      throw new AppError('IO_ERROR', '目标备份文件写入异常');
    }
    return {
      manifest,
      sha256: sha256File(targetPath),
      sizeBytes: finalStat.size,
      targetPath,
      verified: true,
      warnings
    };
  } finally {
    safeRmDir(tmpDir);
  }
}

function prunePreviews(nowMs: number): void {
  for (const [token, rec] of Array.from(previewStore.entries())) {
    if (nowMs >= rec.expiresAt) {
      previewStore.delete(token);
      safeRmDir(rec.isoDir);
    }
  }
  while (previewStore.size >= PREVIEW_MAX_COUNT) {
    const oldestKey = previewStore.keys().next().value as string | undefined;
    if (!oldestKey) break;
    const rec = previewStore.get(oldestKey);
    previewStore.delete(oldestKey);
    if (rec) safeRmDir(rec.isoDir);
  }
}

export async function previewStudyBackup(filePath: string, options?: {
  passphrase?: string;
  supportedSchemaVersion?: number;
  maxUncompressedBytes?: number;
  maxCompressionRatio?: number;
  isolatedRootDir?: string;
  now?: () => number;
}): Promise<{ previewToken: string; manifest: StudyBackupManifest; actualCounts: Record<string, number>; warnings: string[]; sizeBytes: number; expiresAt: string }> {
  let isoDir: string | null = null;
  try {
    const lst = fs.lstatSync(filePath);
    if (lst.isSymbolicLink() || !lst.isFile()) {
      throw new AppError('BACKUP_INVALID', '备份文件必须是非符号链接的普通文件');
    }
    const zipSet = await openZipChecked(filePath, {
      maxUncompressedBytes: options?.maxUncompressedBytes ?? DEFAULT_MAX_UNCOMPRESSED_BYTES,
      maxCompressionRatio: options?.maxCompressionRatio ?? DEFAULT_MAX_COMPRESSION_RATIO,
      maxSingleEntryBytes: MAX_SINGLE_ENTRY_BYTES
    });
    const meta = await readAndVerifyZipMetadata(zipSet, {
      supportedSchemaVersion: options?.supportedSchemaVersion ?? 2,
      passphrase: options?.passphrase
    });

    const isolatedRoot = path.resolve(options?.isolatedRootDir ?? os.tmpdir());
    assertNonUnc(isolatedRoot);
    fs.mkdirSync(isolatedRoot, { recursive: true });
    isoDir = path.join(isolatedRoot, `st-restore-${crypto.randomUUID()}`);
    fs.mkdirSync(isoDir, { mode: 0o700 });
    try { fs.chmodSync(isoDir, 0o700); } catch { /* ignore */ }

    const writeVerified = (name: string, buf: Buffer): string => {
      const dest = resolveInside(isoDir!, name);
      fs.mkdirSync(path.dirname(dest), { recursive: true, mode: 0o700 });
      fs.writeFileSync(dest, buf, { mode: 0o600 });
      return dest;
    };

    writeVerified('manifest.json', meta.manifestBytes);
    for (const name of meta.payloadNames) {
      const plain = await readAndVerifyPlainEntry(zipSet.byName.get(name)!, name, meta);
      writeVerified(name, plain);
    }
    writeVerified('checksums.json', await readEntryExact(zipSet.byName.get('checksums.json')!, METADATA_MAX_BYTES));

    const dbPath = resolveInside(isoDir, 'database/academic.sqlite');
    let actualCounts: Record<string, number>;
    let refHashes: Set<string>;
    let db: Database.Database | null = null;
    try {
      db = new Database(dbPath, { readonly: true, fileMustExist: true });
      db.pragma('foreign_keys = ON');
      assertDbHealthy(db);
      assertNoSecretSettings(db);
      actualCounts = computeCoverageCounts(db);
      refHashes = collectReferencedObjectHashes(db);
    } catch (err) {
      if (err instanceof AppError) throw err;
      throw new AppError('BACKUP_INVALID', '备份内数据库无法打开或校验失败', { cause: err });
    } finally {
      if (db) { try { db.close(); } catch { /* ignore */ } }
    }

    for (const [k, expected] of Object.entries(meta.manifest.coverageCounts)) {
      if (actualCounts[k] !== expected) {
        throw new AppError('BACKUP_INVALID', `备份业务计数与声明不一致：${k}`);
      }
    }

    for (const h of refHashes) {
      if (!SHA256_HEX_RE.test(h)) {
        throw new AppError('BACKUP_INVALID', '引用对象哈希格式非法');
      }
      const objPath = objectAbsolutePath(isoDir, h);
      let objStat: fs.Stats;
      try { objStat = fs.lstatSync(objPath); } catch {
        throw new AppError('BACKUP_INVALID', '备份缺少被引用的对象文件');
      }
      if (!objStat.isFile() || objStat.isSymbolicLink() || sha256File(objPath) !== h) {
        throw new AppError('BACKUP_INVALID', '备份引用对象缺失或哈希不匹配');
      }
    }

    const sizeBytes = fs.statSync(filePath).size;
    const dbHash = sha256File(dbPath);
    const nowMs = options?.now ? options.now() : Date.now();
    prunePreviews(nowMs);
    const expiresAtMs = nowMs + PREVIEW_TTL_MS;
    const previewToken = crypto.randomUUID();
    previewStore.set(previewToken, {
      isoDir,
      manifest: meta.manifest,
      createdAt: nowMs,
      expiresAt: expiresAtMs,
      dbHash
    });
    isoDir = null; // Ownership transferred to previewStore.

    const warnings: string[] = [];
    if (!meta.manifest.encrypted) warnings.push('该备份未加密，内容可被直接读取，请妥善保管');
    if (!meta.manifest.includesAiConversations) warnings.push('该备份不包含 AI 会话历史');
    if (!meta.manifest.includesReports) warnings.push('该备份不包含本地报告文件');
    warnings.push('恢复后请按需重新配置 AI 凭据');

    return {
      previewToken,
      manifest: meta.manifest,
      actualCounts,
      warnings,
      sizeBytes,
      expiresAt: new Date(expiresAtMs).toISOString()
    };
  } catch (err) {
    if (isoDir) safeRmDir(isoDir);
    if (err instanceof AppError) throw err;
    throw new AppError('BACKUP_INVALID', '备份预览校验失败', { cause: err });
  }
}

export function getRestorePreviewContext(previewToken: string): { isoDir: string; manifest: StudyBackupManifest; expiresAt: number } | null {
  const rec = previewStore.get(previewToken);
  if (!rec) return null;
  if (Date.now() >= rec.expiresAt) {
    previewStore.delete(previewToken);
    safeRmDir(rec.isoDir);
    return null;
  }
  return { isoDir: rec.isoDir, manifest: rec.manifest, expiresAt: rec.expiresAt };
}

function requirePreviewForRestore(previewToken: string, nowMs: number): PreviewRecord {
  const rec = previewStore.get(previewToken);
  if (!rec) {
    throw new AppError('BACKUP_INVALID', '恢复预览令牌不存在或已失效，请重新预览备份');
  }
  if (nowMs >= rec.expiresAt) {
    previewStore.delete(previewToken);
    safeRmDir(rec.isoDir);
    throw new AppError('BACKUP_INVALID', '恢复预览已过期，请重新预览备份');
  }
  const dbPath = path.join(rec.isoDir, 'database', 'academic.sqlite');
  if (!fs.existsSync(dbPath) || sha256File(dbPath) !== rec.dbHash) {
    throw new AppError('BACKUP_INVALID', '隔离区备份快照在预览后发生变化，拒绝恢复');
  }
  return rec;
}

function populateWorkspaceDirFromIso(isoDir: string, destDir: string): Record<string, number> {
  fs.mkdirSync(destDir, { recursive: true });
  fs.copyFileSync(path.join(isoDir, 'database', 'academic.sqlite'), path.join(destDir, 'academic.sqlite'));
  const objectsRoot = path.join(isoDir, 'objects', 'sha256');
  if (fs.existsSync(objectsRoot)) {
    for (const bucket of fs.readdirSync(objectsRoot)) {
      if (!/^[0-9a-f]{2}$/.test(bucket)) continue;
      const bucketDir = path.join(objectsRoot, bucket);
      if (!fs.statSync(bucketDir).isDirectory()) continue;
      for (const hash of fs.readdirSync(bucketDir)) {
        if (!SHA256_HEX_RE.test(hash)) continue;
        const rel = `objects/sha256/${bucket}/${hash}`;
        const dest = resolveInside(destDir, rel);
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.copyFileSync(path.join(bucketDir, hash), dest);
      }
    }
  }
  for (const sub of ['staging', 'logs', 'backups', 'reports', 'restore', 'objects/sha256']) {
    fs.mkdirSync(path.join(destDir, sub), { recursive: true });
  }
  return verifyDatabaseFileReadonly(path.join(destDir, 'academic.sqlite'));
}

export async function executeRestoreToNewWorkspace(
  previewToken: string,
  targetWorkspacesDir: string,
  options?: { targetWorkspaceId?: string; now?: () => number }
): Promise<{ workspaceId: string; workspaceDir: string; dbPath: string; counts: Record<string, number>; verified: boolean }> {
  const nowMs = options?.now ? options.now() : Date.now();
  const rec = requirePreviewForRestore(previewToken, nowMs);
  assertNonUnc(targetWorkspacesDir);
  const resolvedRoot = path.resolve(targetWorkspacesDir);
  fs.mkdirSync(resolvedRoot, { recursive: true });

  const workspaceId = options?.targetWorkspaceId ?? crypto.randomUUID();
  if (!WORKSPACE_ID_RE.test(workspaceId)) {
    throw new AppError('INVALID_ARGUMENT', '目标工作区 ID 格式不合法');
  }
  const targetDir = path.join(resolvedRoot, workspaceId);
  if (!path.resolve(targetDir).startsWith(resolvedRoot + path.sep)) {
    throw new AppError('INVALID_ARGUMENT', '目标工作区路径越界');
  }
  if (fs.existsSync(targetDir)) {
    throw new AppError('CONFLICT', '目标工作区目录已存在');
  }

  const stagingDir = path.join(resolvedRoot, `.staging-${crypto.randomUUID()}`);
  fs.mkdirSync(stagingDir, { recursive: false });
  try {
    const counts = populateWorkspaceDirFromIso(rec.isoDir, stagingDir);
    // Restored workspace is an independent workspace with its own workspaceId: align workspace_meta.workspace_id
    // in the staged SQLite BEFORE atomic rename so DatabaseManager.getMeta()/getDataRevision() find the row under the new ID.
    const stagedDbPath = path.join(stagingDir, 'academic.sqlite');
    const stagedDb = new Database(stagedDbPath);
    try {
      stagedDb.prepare('UPDATE workspace_meta SET workspace_id=?').run(workspaceId);
      stagedDb.pragma('wal_checkpoint(TRUNCATE)');
      const metaRow = stagedDb.prepare('SELECT workspace_id, schema_version, data_revision FROM workspace_meta LIMIT 1').get() as { workspace_id: string } | undefined;
      if (!metaRow || metaRow.workspace_id !== workspaceId) throw new AppError('BACKUP_INVALID', '恢复后工作区元数据 workspace_id 对齐失败');
      const fkCheck = stagedDb.pragma('foreign_key_check') as unknown[];
      if (fkCheck.length > 0) throw new AppError('BACKUP_INVALID', '恢复后数据库外键校验失败');
    } finally {
      stagedDb.close();
    }
    fs.rmSync(`${stagedDbPath}-wal`, { force: true });
    fs.rmSync(`${stagedDbPath}-shm`, { force: true });
    fs.renameSync(stagingDir, targetDir);
    const dbPath = path.join(targetDir, 'academic.sqlite');
    return { workspaceId, workspaceDir: targetDir, dbPath, counts, verified: true };
  } finally {
    if (fs.existsSync(stagingDir)) safeRmDir(stagingDir);
  }
}

export async function executeRestoreOverwriteCurrent(
  previewToken: string,
  options: {
    currentWorkspaceDir: string;
    journalPath: string;
    confirmOverwrite: boolean;
    beforeOverwriteBackup: () => Promise<{ verified: boolean; targetPath: string }>;
    closeCurrentDb: () => Promise<void> | void;
    reopenDb: (dbPath: string) => Promise<void> | void;
    onMaintenance?: (entering: boolean) => void;
    testHooks?: { failAfterOldRenamed?: boolean; failReopenNew?: boolean };
  }
): Promise<{ switched: boolean; workspaceDir: string; oldPreservedDir?: string; counts: Record<string, number> }> {
  if (options.confirmOverwrite !== true) {
    throw new AppError('INVALID_ARGUMENT', '覆盖当前工作区必须显式确认');
  }
  const rec = requirePreviewForRestore(previewToken, Date.now());
  const currentDir = path.resolve(options.currentWorkspaceDir);
  const parentDir = path.dirname(currentDir);
  assertNonUnc(parentDir);
  if (!fs.existsSync(path.join(currentDir, 'academic.sqlite'))) {
    throw new AppError('IO_ERROR', '当前工作区数据库不存在，拒绝覆盖恢复');
  }

  const preBackup = await options.beforeOverwriteBackup();
  if (!preBackup || preBackup.verified !== true || typeof preBackup.targetPath !== 'string') {
    throw new AppError('BACKUP_INVALID', '覆盖前备份未通过完整性验证，已取消覆盖且未改动当前库');
  }

  const counts = verifyDatabaseFileReadonly(path.join(rec.isoDir, 'database', 'academic.sqlite'));
  const preparedDir = path.join(parentDir, `.prepared-restore-${crypto.randomUUID()}`);
  populateWorkspaceDirFromIso(rec.isoDir, preparedDir);

  let oldDir = `${currentDir}.old-${Date.now()}`;
  let bump = 0;
  while (fs.existsSync(oldDir)) {
    bump += 1;
    oldDir = `${currentDir}.old-${Date.now()}-${bump}`;
  }

  const journalBase = {
    version: 1,
    currentDir,
    oldDir,
    preparedDir,
    startedAt: new Date().toISOString()
  };
  const writeJournal = (state: string): void => {
    atomicWriteJson(options.journalPath, { ...journalBase, state });
  };

  let maintenanceEntered = false;
  let dbClosed = false;
  let committed = false;

  try {
    writeJournal('PREPARING');
    options.onMaintenance?.(true);
    maintenanceEntered = true;
    await options.closeCurrentDb();
    dbClosed = true;

    writeJournal('OLD_RENAMING');
    fs.renameSync(currentDir, oldDir);

    writeJournal('NEW_RENAMING');
    if (options.testHooks?.failAfterOldRenamed) {
      throw new Error('模拟故障：旧目录已重命名后中断');
    }
    fs.renameSync(preparedDir, currentDir);

    writeJournal('REOPENING');
    if (options.testHooks?.failReopenNew) {
      throw new Error('模拟故障：新库重开前中断');
    }
    await options.reopenDb(path.join(currentDir, 'academic.sqlite'));

    writeJournal('COMMITTED');
    fs.rmSync(options.journalPath, { force: true });
    committed = true;
    if (maintenanceEntered) {
      try { options.onMaintenance?.(false); } catch { /* ignore */ }
      maintenanceEntered = false;
    }
    return { switched: true, workspaceDir: currentDir, oldPreservedDir: oldDir, counts };
  } catch (err) {
    if (committed) throw err;
    try {
      if (fs.existsSync(oldDir)) {
        if (fs.existsSync(currentDir)) {
          const failedDir = `${currentDir}.failed-restore-${Date.now()}`;
          fs.renameSync(currentDir, failedDir);
        }
        if (!fs.existsSync(currentDir)) {
          fs.renameSync(oldDir, currentDir);
        }
      }
      if (fs.existsSync(preparedDir)) {
        safeRmDir(preparedDir);
      }
    } catch (rollbackFsErr) {
      try { writeJournal('ROLLBACK_FAILED'); } catch { /* ignore */ }
      throw new AppError('IO_ERROR', '恢复失败且目录回滚异常，请保持维护模式并检查恢复日志', { cause: rollbackFsErr });
    }

    let reopenOk = true;
    let reopenMsg = '';
    if (dbClosed) {
      if (fs.existsSync(path.join(currentDir, 'academic.sqlite'))) {
        try {
          await options.reopenDb(path.join(currentDir, 'academic.sqlite'));
        } catch (reopenErr) {
          reopenOk = false;
          reopenMsg = reopenErr instanceof Error ? reopenErr.message : String(reopenErr);
        }
      } else {
        reopenOk = false;
        reopenMsg = '回滚后原数据库文件缺失';
      }
    }

    try { writeJournal('ROLLED_BACK'); } catch { /* ignore */ }
    try { fs.rmSync(options.journalPath, { force: true }); } catch { /* ignore */ }

    if (!reopenOk) {
      throw new AppError('IO_ERROR', `恢复失败且原数据库重开失败，保持维护模式：${reopenMsg}`, { cause: err });
    }
    if (maintenanceEntered) {
      try { options.onMaintenance?.(false); } catch { /* ignore */ }
      maintenanceEntered = false;
    }
    throw err;
  } finally {
    if (!committed && fs.existsSync(preparedDir)) safeRmDir(preparedDir);
  }
}

export async function recoverRestoreJournal(journalPath: string): Promise<{
  recovered: boolean;
  action?: 'ROLLED_BACK_TO_OLD' | 'CLEANED_COMMITTED' | 'NONE';
  detail?: string;
}> {
  if (!fs.existsSync(journalPath)) return { recovered: false, action: 'NONE' };

  let j: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(journalPath, 'utf8'));
    if (!isPlainObject(parsed)) throw new Error('journal must be an object');
    j = parsed;
  } catch {
    const corruptPath = `${journalPath}.corrupt-${Date.now()}`;
    try { fs.renameSync(journalPath, corruptPath); } catch { /* ignore */ }
    return { recovered: false, action: 'NONE', detail: '恢复日志 JSON 损坏，已改名备份，未自动修改工作区目录' };
  }

  const currentDir = typeof j.currentDir === 'string' && j.currentDir ? path.resolve(j.currentDir) : '';
  const oldDir = typeof j.oldDir === 'string' && j.oldDir ? path.resolve(j.oldDir) : '';
  const state = typeof j.state === 'string' ? j.state : '';

  if (!currentDir) {
    try { fs.rmSync(journalPath, { force: true }); } catch { /* ignore */ }
    return { recovered: false, action: 'NONE', detail: '恢复日志缺少 currentDir，已清理无效日志' };
  }

  try {
    if (state === 'COMMITTED' && fs.existsSync(path.join(currentDir, 'academic.sqlite'))) {
      fs.rmSync(journalPath, { force: true });
      return { recovered: true, action: 'CLEANED_COMMITTED', detail: '已确认新工作区数据库存在，清理恢复日志' };
    }

    if (oldDir && fs.existsSync(oldDir) && fs.statSync(oldDir).isDirectory()) {
      if (fs.existsSync(currentDir)) {
        const crashDir = `${currentDir}.crash-interrupted-${Date.now()}`;
        fs.renameSync(currentDir, crashDir);
      }
      fs.renameSync(oldDir, currentDir);
      fs.rmSync(journalPath, { force: true });
      return { recovered: true, action: 'ROLLED_BACK_TO_OLD', detail: '已将中断前的原工作区目录恢复回当前路径' };
    }

    if (fs.existsSync(path.join(currentDir, 'academic.sqlite'))) {
      fs.rmSync(journalPath, { force: true });
      return { recovered: false, action: 'NONE', detail: '当前工作区数据库完好，已保留并清理恢复日志' };
    }

    fs.rmSync(journalPath, { force: true });
    return { recovered: false, action: 'NONE', detail: '未找到可回退旧目录，已清理残留恢复日志' };
  } catch (err) {
    return {
      recovered: false,
      action: 'NONE',
      detail: `恢复日志处理未完成：${err instanceof Error ? err.message : String(err)}`
    };
  }
}
