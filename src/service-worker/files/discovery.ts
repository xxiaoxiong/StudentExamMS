import fs from 'node:fs';
import path from 'node:path';
import { AppError } from '../../shared/contracts/common';

export interface DiscoveryOptions {
  maxFileBytes?: number;
  maxFiles?: number;
  maxTotalBytes?: number;
  maxDepth?: number;
}

export interface DiscoveredFile {
  sourcePath: string;
  displayName: string;
  sizeBytes: number;
  ext: string;
}

export interface SkippedDiscoveryItem {
  path: string;
  displayName: string;
  reason: 'SYMLINK' | 'HIDDEN' | 'TEMP_FILE' | 'UNSUPPORTED_FORMAT' | 'LOOP' | 'NOT_FOUND' | 'DUPLICATE';
}

export interface DiscoveryResult {
  files: DiscoveredFile[];
  skipped: SkippedDiscoveryItem[];
}

const DEFAULT_MAX_FILE_BYTES = 50 * 1024 * 1024;
const DEFAULT_MAX_FILES = 1000;
const DEFAULT_MAX_TOTAL_BYTES = 500 * 1024 * 1024;
const DEFAULT_MAX_DEPTH = 20;
const SUPPORTED_EXTS = new Set(['.xlsx', '.xls', '.csv']);

function tightenLimit(defaultValue: number, requested?: number): number {
  if (typeof requested !== 'number' || !Number.isFinite(requested) || requested <= 0) return defaultValue;
  return Math.min(defaultValue, Math.floor(requested));
}

function cmpStr(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * Recursively discover .xlsx/.xls/.csv files with strict symlink/reparse-point refusal,
 * loop protection via realpath, hidden/temp exclusion and tightening-only limits.
 */
export function discoverSupportedFiles(sourcePaths: string[], options?: DiscoveryOptions): DiscoveryResult {
  if (!Array.isArray(sourcePaths) || sourcePaths.length === 0) {
    throw new AppError('INVALID_ARGUMENT', '至少提供一个文件或目录路径');
  }
  const maxFileBytes = tightenLimit(DEFAULT_MAX_FILE_BYTES, options?.maxFileBytes);
  const maxFiles = tightenLimit(DEFAULT_MAX_FILES, options?.maxFiles);
  const maxTotalBytes = tightenLimit(DEFAULT_MAX_TOTAL_BYTES, options?.maxTotalBytes);
  const maxDepth = tightenLimit(DEFAULT_MAX_DEPTH, options?.maxDepth);

  const files: DiscoveredFile[] = [];
  const skipped: SkippedDiscoveryItem[] = [];
  const visitedRealDirs = new Set<string>();
  const seenRealFiles = new Set<string>();
  let totalBytes = 0;

  const addFile = (fullPath: string, lst: fs.Stats): void => {
    const name = path.basename(fullPath);
    if (name.startsWith('.')) {
      skipped.push({ path: fullPath, displayName: name, reason: 'HIDDEN' });
      return;
    }
    if (name.startsWith('~$')) {
      skipped.push({ path: fullPath, displayName: name, reason: 'TEMP_FILE' });
      return;
    }
    const ext = path.extname(name).toLowerCase();
    if (!SUPPORTED_EXTS.has(ext)) {
      skipped.push({ path: fullPath, displayName: name, reason: 'UNSUPPORTED_FORMAT' });
      return;
    }
    if (lst.size > maxFileBytes) {
      throw new AppError('LIMIT_EXCEEDED', `单文件超过体积上限（${maxFileBytes} 字节）`);
    }
    let real: string;
    try {
      real = fs.realpathSync(fullPath);
    } catch {
      skipped.push({ path: fullPath, displayName: name, reason: 'NOT_FOUND' });
      return;
    }
    if (seenRealFiles.has(real)) {
      skipped.push({ path: fullPath, displayName: name, reason: 'DUPLICATE' });
      return;
    }
    seenRealFiles.add(real);
    totalBytes += lst.size;
    if (files.length + 1 > maxFiles) {
      throw new AppError('LIMIT_EXCEEDED', `文件数量超过上限（${maxFiles} 个）`);
    }
    if (totalBytes > maxTotalBytes) {
      throw new AppError('LIMIT_EXCEEDED', `导入总大小超过上限（${maxTotalBytes} 字节）`);
    }
    files.push({ sourcePath: fullPath, displayName: name, sizeBytes: lst.size, ext });
  };

  const walk = (current: string, depth: number, isRoot: boolean): void => {
    let lst: fs.Stats;
    try {
      lst = fs.lstatSync(current);
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
        if (isRoot) throw new AppError('NOT_FOUND', '指定的导入路径不存在');
        skipped.push({ path: current, displayName: path.basename(current), reason: 'NOT_FOUND' });
        return;
      }
      throw new AppError('IO_ERROR', '无法访问导入路径，请检查权限');
    }

    const name = path.basename(current);
    if (lst.isSymbolicLink()) {
      skipped.push({ path: current, displayName: name || current, reason: 'SYMLINK' });
      return;
    }

    if (lst.isDirectory()) {
      if (!isRoot && (name.startsWith('.') || name.startsWith('~$'))) {
        skipped.push({ path: current, displayName: name, reason: name.startsWith('.') ? 'HIDDEN' : 'TEMP_FILE' });
        return;
      }
      if (depth > maxDepth) {
        throw new AppError('LIMIT_EXCEEDED', `目录嵌套深度超过上限（${maxDepth} 层）`);
      }
      let realDir: string;
      try {
        realDir = fs.realpathSync(current);
      } catch {
        throw new AppError('IO_ERROR', '无法解析目录真实路径');
      }
      if (visitedRealDirs.has(realDir)) {
        skipped.push({ path: current, displayName: name || current, reason: 'LOOP' });
        return;
      }
      visitedRealDirs.add(realDir);

      let entries: string[];
      try {
        entries = fs.readdirSync(current);
      } catch {
        throw new AppError('IO_ERROR', '无法读取目录内容');
      }
      entries.sort(cmpStr);
      for (const entry of entries) {
        walk(path.join(current, entry), depth + 1, false);
      }
      return;
    }

    if (lst.isFile()) {
      addFile(current, lst);
      return;
    }

    skipped.push({ path: current, displayName: name || current, reason: 'UNSUPPORTED_FORMAT' });
  };

  for (const raw of sourcePaths) {
    if (typeof raw !== 'string' || !raw.trim()) throw new AppError('INVALID_ARGUMENT', '导入路径必须是非空字符串');
    walk(path.resolve(raw), 0, true);
  }

  files.sort((a, b) => cmpStr(a.sourcePath, b.sourcePath));
  skipped.sort((a, b) => cmpStr(a.path, b.path));
  return { files, skipped };
}
