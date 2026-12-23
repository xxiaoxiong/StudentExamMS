import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import type Database from 'better-sqlite3';
import { AppError, newId } from '../../shared/contracts/common';

export interface StagedObject {
  sha256: string;
  sizeBytes: number;
  mime: string;
  stagedPath: string;
  relativePath: string;
  originalName: string;
}

const MIME_BY_EXT: Record<string, string> = {
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.xls': 'application/vnd.ms-excel',
  '.csv': 'text/csv',
  '.pdf': 'application/pdf',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.txt': 'text/plain',
  '.json': 'application/json'
};

export function sha256Buffer(buf: Buffer): string { return crypto.createHash('sha256').update(buf).digest('hex'); }

export function sha256File(filePath: string): string {
  const hash = crypto.createHash('sha256');
  const fd = fs.openSync(filePath, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    const buf = Buffer.alloc(Math.min(1024 * 1024, Math.max(size, 1)));
    let pos = 0;
    while (pos < size) {
      const n = fs.readSync(fd, buf, 0, Math.min(buf.length, size - pos), pos);
      if (!n) break;
      hash.update(buf.subarray(0, n));
      pos += n;
    }
  } finally { fs.closeSync(fd); }
  return hash.digest('hex');
}

export function relativeObjectPath(sha256: string): string {
  return `objects/sha256/${sha256.slice(0, 2)}/${sha256}`;
}

export function objectAbsolutePath(workspaceDir: string, relativeOrHash: string): string {
  const rel = relativeOrHash.startsWith('objects/') ? relativeOrHash : relativeObjectPath(relativeOrHash);
  const base = path.resolve(workspaceDir, 'objects');
  const full = path.resolve(workspaceDir, rel);
  if (full !== base && !full.startsWith(base + path.sep)) throw new AppError('INVALID_ARGUMENT', '对象存储路径越界');
  return full;
}

export function stageObjectFile(workspaceDir: string, sourcePath: string, options?: { maxBytes?: number }): StagedObject {
  const maxBytes = options?.maxBytes ?? 50 * 1024 * 1024;
  const lst = fs.lstatSync(sourcePath);
  if (lst.isSymbolicLink() || !lst.isFile()) throw new AppError('INVALID_ARGUMENT', '只允许读取普通文件，拒绝符号链接/重解析点');
  if (lst.size > maxBytes) throw new AppError('LIMIT_EXCEEDED', '文件超过单文件体积限制');
  const buf = fs.readFileSync(sourcePath);
  const sha256 = sha256Buffer(buf);
  const ext = path.extname(sourcePath).toLowerCase();
  const mime = MIME_BY_EXT[ext] || 'application/octet-stream';
  const stagingDir = path.join(workspaceDir, 'staging', 'objects');
  fs.mkdirSync(stagingDir, { recursive: true });
  const stagedPath = path.join(stagingDir, `${sha256}-${newId()}.bin`);
  const fd = fs.openSync(stagedPath, 'wx', 0o600);
  try { fs.writeFileSync(fd, buf); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  if (sha256File(stagedPath) !== sha256) {
    fs.rmSync(stagedPath, { force: true });
    throw new AppError('IO_ERROR', '暂存文件哈希校验失败');
  }
  return { sha256, sizeBytes: buf.length, mime, stagedPath, relativePath: relativeObjectPath(sha256), originalName: path.basename(sourcePath) };
}

/** Promote staged bytes to immutable content-addressed store on the same volume before DB reference commit. */
export function promoteObjectToStore(workspaceDir: string, staged: StagedObject): string {
  const target = objectAbsolutePath(workspaceDir, staged.relativePath);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  if (fs.existsSync(target)) {
    if (sha256File(target) !== staged.sha256) throw new AppError('IO_ERROR', '已存在的哈希对象内容不一致');
    return target;
  }
  const tmp = `${target}.tmp-${newId()}`;
  fs.copyFileSync(staged.stagedPath, tmp, fs.constants.COPYFILE_EXCL);
  if (sha256File(tmp) !== staged.sha256) { fs.rmSync(tmp, { force: true }); throw new AppError('IO_ERROR', '对象提升哈希校验失败'); }
  try {
    fs.renameSync(tmp, target);
  } catch (err) {
    if (fs.existsSync(target)) fs.rmSync(tmp, { force: true });
    else throw err;
  }
  return target;
}

export function insertFileObjectMetadata(db: Database.Database, staged: StagedObject, ts: string, revision: number): void {
  db.prepare(`INSERT OR IGNORE INTO file_object(sha256,size_bytes,mime,relative_path,retention_state,created_at,updated_at,revision)
    VALUES(?,?,?,?,'ACTIVE',?,?,?)`).run(staged.sha256, staged.sizeBytes, staged.mime, staged.relativePath, ts, ts, revision);
}

export function collectReferencedObjectHashes(db: Database.Database): Set<string> {
  const rows = db.prepare('SELECT sha256 AS h FROM import_file UNION SELECT object_hash AS h FROM exam_attachment').all() as Array<{ h: string }>;
  return new Set(rows.map((r) => r.h).filter(Boolean));
}

/** Clean only objects that have zero DB references; never delete referenced source files. */
export function cleanupUnreferencedObjects(workspaceDir: string, db: Database.Database, options?: { olderThanMs?: number; removeDbRows?: boolean }): { removedFiles: number; removedBytes: number } {
  const referenced = collectReferencedObjectHashes(db);
  const olderThan = options?.olderThanMs ?? 24 * 60 * 60 * 1000;
  const now = Date.now();
  let removedFiles = 0, removedBytes = 0;
  const base = path.join(workspaceDir, 'objects', 'sha256');
  if (!fs.existsSync(base)) return { removedFiles: 0, removedBytes: 0 };
  for (const bucket of fs.readdirSync(base)) {
    if (!/^[0-9a-f]{2}$/.test(bucket)) continue;
    const dir = path.join(base, bucket);
    for (const name of fs.readdirSync(dir)) {
      if (!/^[0-9a-f]{64}$/.test(name) || referenced.has(name)) continue;
      const full = path.join(dir, name);
      const st = fs.statSync(full);
      if (now - st.mtimeMs < olderThan) continue;
      fs.rmSync(full, { force: true });
      removedFiles++; removedBytes += st.size;
      if (options?.removeDbRows !== false) db.prepare('DELETE FROM file_object WHERE sha256=?').run(name);
    }
  }
  return { removedFiles, removedBytes };
}
