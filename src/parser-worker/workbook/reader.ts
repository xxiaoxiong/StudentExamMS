import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import * as XLSX from 'xlsx';
import { AppError } from '../../shared/contracts/common';
import { effectiveLimits, normalizeSheet, type NormalizedSheetMeta } from './normalize';

export type WorkbookFormat = 'XLSX' | 'XLS' | 'CSV';

export interface SecureWorkbookData {
  filePath: string;
  fileName: string;
  fileSha256: string;
  sizeBytes: number;
  format: WorkbookFormat;
  normalized: NormalizedSheetMeta[];
}

const ZIP_EOCD_SIG = 0x06054b50;
const ZIP_CD_SIG = 0x02014b50;
const OLE2_MAGIC = Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]);

export function formatForPath(filePath: string): WorkbookFormat {
  const ext = path.extname(filePath).toLowerCase();
  if (ext === '.xlsx') return 'XLSX';
  if (ext === '.xls') return 'XLS';
  if (ext === '.csv') return 'CSV';
  throw new AppError('UNSUPPORTED_FORMAT', '仅支持 .xlsx、.xls、.csv 格式的文件');
}

interface ZipEntryMeta {
  name: string;
  method: number;
  compSize: number;
  uncompSize: number;
  localOffset: number;
}

function inspectZipSafety(buf: Buffer): ZipEntryMeta[] {
  const minPos = Math.max(0, buf.length - 22 - 65_535);
  let eocd = -1;
  for (let pos = buf.length - 22; pos >= minPos; pos--) {
    if (buf.readUInt32LE(pos) === ZIP_EOCD_SIG) {
      const commentLen = buf.readUInt16LE(pos + 20);
      if (pos + 22 + commentLen <= buf.length) {
        eocd = pos;
        break;
      }
    }
  }
  if (eocd < 0) throw new AppError('CORRUPT_FILE', 'xlsx 压缩包结构不完整或已损坏');

  const diskNo = buf.readUInt16LE(eocd + 4);
  const cdDisk = buf.readUInt16LE(eocd + 6);
  if (diskNo !== 0 || cdDisk !== 0) throw new AppError('CORRUPT_FILE', '不支持跨卷分片压缩的工作簿文件');

  let entryCount = buf.readUInt16LE(eocd + 10);
  let cdSize = buf.readUInt32LE(eocd + 12);
  let cdOffset = buf.readUInt32LE(eocd + 16);
  if (entryCount === 0xffff || cdOffset === 0xffffffff) {
    // Zip64: locate Zip64 EOCD locator immediately preceding EOCD.
    const locatorPos = eocd - 20;
    if (locatorPos < 0 || buf.readUInt32LE(locatorPos) !== 0x07064b50) {
      throw new AppError('CORRUPT_FILE', 'Zip64 目录信息缺失');
    }
    const zip64Pos = Number(buf.readBigUInt64LE(locatorPos + 8));
    if (zip64Pos < 0 || zip64Pos + 56 > buf.length || buf.readUInt32LE(zip64Pos) !== 0x06064b50) {
      throw new AppError('CORRUPT_FILE', 'Zip64 目录损坏');
    }
    entryCount = Number(buf.readBigUInt64LE(zip64Pos + 32));
    cdSize = Number(buf.readBigUInt64LE(zip64Pos + 40));
    cdOffset = Number(buf.readBigUInt64LE(zip64Pos + 48));
  }

  if (entryCount <= 0) throw new AppError('CORRUPT_FILE', 'xlsx 压缩包内没有有效条目');
  if (cdOffset < 0 || cdSize <= 0 || cdOffset + cdSize > buf.length) {
    throw new AppError('CORRUPT_FILE', 'xlsx 中央目录越界或损坏');
  }

  let offset = cdOffset;
  let totalUncomp = 0;
  let totalComp = 0;
  const entries: ZipEntryMeta[] = [];
  const MAX_TOTAL_UNCOMP = 1024 * 1024 * 1024;
  for (let i = 0; i < entryCount; i++) {
    if (offset + 46 > buf.length || buf.readUInt32LE(offset) !== ZIP_CD_SIG) {
      throw new AppError('CORRUPT_FILE', 'xlsx 中央目录条目损坏');
    }
    const flags = buf.readUInt16LE(offset + 8);
    const method = buf.readUInt16LE(offset + 10);
    const compSize = buf.readUInt32LE(offset + 20);
    const uncompSize = buf.readUInt32LE(offset + 24);
    const nameLen = buf.readUInt16LE(offset + 28);
    const extraLen = buf.readUInt16LE(offset + 30);
    const commentLen = buf.readUInt16LE(offset + 32);
    if (offset + 46 + nameLen + extraLen + commentLen > buf.length) {
      throw new AppError('CORRUPT_FILE', 'xlsx 条目长度字段异常');
    }
    const name = buf.subarray(offset + 46, offset + 46 + nameLen).toString('utf8');
    if (name.includes('..') || name.startsWith('/') || /^[A-Za-z]:/.test(name)) {
      throw new AppError('CORRUPT_FILE', '压缩包包含非法路径条目');
    }
    if ((flags & 0x1) !== 0 || method === 99) {
      throw new AppError('CORRUPT_FILE', '工作簿已加密或采用不支持的加密方式，不支持密码保护文件');
    }
    if (method !== 0 && method !== 8 && method !== 14 && method !== 93) {
      throw new AppError('CORRUPT_FILE', '工作簿包含不支持的压缩编码');
    }
    const localOffset = buf.readUInt32LE(offset + 42);
    totalComp += compSize;
    totalUncomp += uncompSize;
    if (totalUncomp > MAX_TOTAL_UNCOMP) {
      throw new AppError('LIMIT_EXCEEDED', '压缩包解压后体积超过安全上限');
    }
    entries.push({ name, method, compSize, uncompSize, localOffset });
    offset += 46 + nameLen + extraLen + commentLen;
  }

  if (totalUncomp > 32 * 1024 * 1024 && totalComp > 0 && totalUncomp / totalComp > 200) {
    throw new AppError('LIMIT_EXCEEDED', '压缩包解压比超过安全上限（疑似压缩炸弹）');
  }
  return entries;
}

function inflateEntrySafe(buf: Buffer, entry: ZipEntryMeta | undefined): string | null {
  if (!entry || entry.localOffset < 0 || entry.localOffset + 30 > buf.length) return null;
  if (entry.method !== 0 && entry.method !== 8) return null;
  if (entry.uncompSize > 256 * 1024 * 1024 || entry.compSize > 128 * 1024 * 1024) return null;
  try {
    if (buf.readUInt32LE(entry.localOffset) !== 0x04034b50) return null;
    const nameLen = buf.readUInt16LE(entry.localOffset + 26);
    const extraLen = buf.readUInt16LE(entry.localOffset + 28);
    const start = entry.localOffset + 30 + nameLen + extraLen;
    if (start + entry.compSize > buf.length) return null;
    const slice = buf.subarray(start, start + entry.compSize);
    const out = entry.method === 8
      ? zlib.inflateRawSync(slice, { maxOutputLength: Math.max(1024, entry.uncompSize) })
      : slice;
    return out.toString('utf8');
  } catch {
    return null;
  }
}

function decodeXmlAttr(s: string): string {
  return s.replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
}

/** Extract exact XML <dimension ref="..."> declared by workbook parts (nodim:true overwrites ws['!ref']). */
function readDeclaredDimensionsFromZip(buf: Buffer, entries: ZipEntryMeta[], sheetNames: string[]): Record<string, string | null> {
  const out: Record<string, string | null> = {};
  try {
    const byName = new Map(entries.map((e) => [e.name.replace(/^\/+/, ''), e]));
    const wbXml = inflateEntrySafe(buf, byName.get('xl/workbook.xml'));
    const relsXml = inflateEntrySafe(buf, byName.get('xl/_rels/workbook.xml.rels'));
    const relMap = new Map<string, string>();
    if (relsXml) {
      for (const m of relsXml.matchAll(/<Relationship\b[^>]*>/g)) {
        const tag = m[0];
        const id = /\bId\s*=\s*"([^"]+)"/.exec(tag)?.[1];
        const target = /\bTarget\s*=\s*"([^"]+)"/.exec(tag)?.[1];
        if (id && target) relMap.set(id, target);
      }
    }
    const mappedPaths = new Map<string, string>();
    if (wbXml) {
      for (const m of wbXml.matchAll(/<sheet\b[^>]*>/g)) {
        const tag = m[0];
        const name = /\bname\s*=\s*"([^"]+)"/.exec(tag)?.[1];
        const rid = /\br:id\s*=\s*"([^"]+)"/.exec(tag)?.[1] || /\bId\s*=\s*"([^"]+)"/.exec(tag)?.[1];
        if (!name || !rid) continue;
        const target = relMap.get(rid);
        if (!target) continue;
        const cleanTarget = decodeXmlAttr(target).replace(/\\/g, '/');
        const zipPath = cleanTarget.startsWith('/')
          ? path.posix.normalize(cleanTarget).replace(/^\/+/, '')
          : path.posix.normalize(path.posix.join('xl', cleanTarget));
        mappedPaths.set(decodeXmlAttr(name), zipPath);
      }
    }
    const fallbackFiles = entries
      .filter((e) => /^xl\/worksheets\/sheet\d+\.xml$/.test(e.name))
      .sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
    sheetNames.forEach((sn, idx) => {
      const p = mappedPaths.get(sn) || fallbackFiles[idx]?.name;
      const xml = inflateEntrySafe(buf, p ? byName.get(p) : undefined);
      const dim = xml ? /<dimension\b[^>]*\bref\s*=\s*"([^"]+)"/.exec(xml)?.[1] : undefined;
      out[sn] = dim ?? null;
    });
  } catch {
    for (const sn of sheetNames) out[sn] = null;
  }
  return out;
}

function looksLikeOle2(buf: Buffer): boolean {
  return buf.length >= 8 && buf.subarray(0, 8).equals(OLE2_MAGIC);
}

function looksLikeZip(buf: Buffer): boolean {
  return buf.length >= 4 && buf[0] === 0x50 && buf[1] === 0x4b && (buf[2] === 0x03 || buf[2] === 0x05 || buf[2] === 0x07) && buf[3] === 0x04 || (buf.length >= 4 && buf[0] === 0x50 && buf[1] === 0x4b && buf[2] === 0x05 && buf[3] === 0x06);
}

export function readWorkbookSecure(filePath: string, limitsInput?: Record<string, unknown>): SecureWorkbookData {
  if (typeof filePath !== 'string' || !filePath.trim()) {
    throw new AppError('INVALID_ARGUMENT', '缺少有效的文件路径');
  }
  const format = formatForPath(filePath);
  const limits = effectiveLimits(limitsInput);

  let lst: fs.Stats;
  try {
    lst = fs.lstatSync(filePath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    if (code === 'ENOENT') throw new AppError('NOT_FOUND', '文件不存在或已被移动');
    throw new AppError('IO_ERROR', '无法访问文件，请检查文件权限或路径');
  }
  if (lst.isSymbolicLink()) {
    throw new AppError('NOT_AUTHORIZED', '安全限制：拒绝解析符号链接文件');
  }
  if (!lst.isFile()) {
    throw new AppError('INVALID_ARGUMENT', '目标路径不是普通文件');
  }
  if (lst.size === 0) {
    throw new AppError('UNSUPPORTED_FORMAT', '文件为空，无法解析');
  }
  if (lst.size > limits.maxFileBytes) {
    throw new AppError('LIMIT_EXCEEDED', `文件大小超过允许上限（${Math.round(limits.maxFileBytes / 1024 / 1024 * 100) / 100} MB）`);
  }

  let buf: Buffer;
  try {
    buf = fs.readFileSync(filePath);
  } catch {
    throw new AppError('IO_ERROR', '读取文件内容失败，请检查文件是否被占用');
  }
  if (buf.length === 0) throw new AppError('UNSUPPORTED_FORMAT', '文件为空，无法解析');
  if (buf.length > limits.maxFileBytes) throw new AppError('LIMIT_EXCEEDED', '文件大小超过允许上限');

  const fileSha256 = crypto.createHash('sha256').update(buf).digest('hex');
  const fileName = path.basename(filePath);

  let zipEntries: ZipEntryMeta[] = [];
  if (format === 'CSV') {
    if (looksLikeOle2(buf) || looksLikeZip(buf) || buf.includes(0)) {
      throw new AppError('CORRUPT_FILE', 'CSV 文件包含二进制或非文本内容，格式不符');
    }
  } else if (format === 'XLSX') {
    if (looksLikeOle2(buf)) {
      throw new AppError('CORRUPT_FILE', '工作簿已加密或为不支持的文档格式，不支持密码保护文件');
    }
    if (!buf.subarray(0, 4).equals(Buffer.from([0x50, 0x4b, 0x03, 0x04]))) {
      throw new AppError('CORRUPT_FILE', '文件不是有效的 xlsx 工作簿');
    }
    zipEntries = inspectZipSafety(buf);
  } else if (format === 'XLS') {
    if (!looksLikeOle2(buf) && !(buf.length >= 4 && buf[0] === 0x50 && buf[1] === 0x4b)) {
      throw new AppError('CORRUPT_FILE', '文件不是有效的 xls 工作簿');
    }
    if (looksLikeOle2(buf) && buf.includes(Buffer.from('EncryptionInfo', 'utf16le'))) {
      throw new AppError('CORRUPT_FILE', '工作簿已加密，不支持密码保护文件');
    }
  }

  let wb: XLSX.WorkBook;
  try {
    wb = XLSX.read(buf, {
      type: 'buffer',
      nodim: true,
      raw: true,
      cellFormula: true,
      cellText: true,
      cellNF: true,
      sheetStubs: false
    });
  } catch {
    throw new AppError('CORRUPT_FILE', '工作簿解析失败，文件可能损坏、已加密或不是有效的工作簿格式');
  }

  if (!wb || !Array.isArray(wb.SheetNames) || wb.SheetNames.length === 0) {
    throw new AppError('CORRUPT_FILE', '工作簿不包含任何可读取的工作表');
  }

  const allSheetNames = wb.SheetNames.slice(0, 256);
  // Documentation-only sheets bundled with downloadable templates (e.g. "填写说明") are never data tables.
  const docSheetRe = /^(填写说明|填表说明|填表指南|填写指南|使用说明|导入说明|说明)$/;
  const dataSheetNames = allSheetNames.filter((n) => !docSheetRe.test(String(n).replace(/\s+/g, '')));
  const sheetNames = dataSheetNames.length ? dataSheetNames : allSheetNames;
  const declaredRefs = format === 'XLSX'
    ? readDeclaredDimensionsFromZip(buf, zipEntries, sheetNames)
    : format === 'CSV'
      ? Object.fromEntries(sheetNames.map((s) => [s, null]))
      : {};
  const normalized: NormalizedSheetMeta[] = [];
  for (const sheetName of sheetNames) {
    const ws = wb.Sheets[sheetName];
    if (!ws) continue;
    normalized.push(normalizeSheet(ws, sheetName, {
      ...limits,
      declaredRef: sheetName in declaredRefs ? declaredRefs[sheetName] : undefined
    }));
  }
  if (normalized.length === 0) throw new AppError('CORRUPT_FILE', '工作簿工作表内容无法读取');

  return { filePath, fileName, fileSha256, sizeBytes: buf.length, format, normalized };
}
