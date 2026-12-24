import * as XLSX from 'xlsx';
import { AppError } from '../../shared/contracts/common';
import type {
  MergeSpan,
  NormalizedColumn,
  NormalizedSheet,
  RawCell,
  SheetRegion
} from '../../shared/contracts/import';
import { DEFAULT_PARSER_LIMITS, type NormalizedSheetMeta, type ParserLimits, type RegionPreview, type ParserWorkbookSummary } from '../types';
export type { NormalizedSheetMeta } from '../types';
import {
  cleanText,
  compactText,
  isNameHeader,
  isRankSubheader,
  isTailNoteText,
  resolveIdentityField,
  resolveSubjectFromHeader,
  totalMetricForHeader
} from './semantics';

export interface NormalizeSheetOptions {
  maxRows?: number;
  maxCols?: number;
  maxCells?: number;
  /** Explicit declared range override (e.g. raw XML dimension ref before nodim overwrote !ref); null clears it. */
  declaredRef?: string | null;
}

export function effectiveLimits(opts?: NormalizeSheetOptions | Partial<ParserLimits> | Record<string, unknown>): ParserLimits {
  const src = (opts || {}) as Record<string, unknown>;
  const nested = (src.options && typeof src.options === 'object' ? src.options : {}) as Record<string, unknown>;
  const pick = (key: keyof ParserLimits, hard: number): number => {
    const raw = src[key] ?? nested[key];
    const n = typeof raw === 'number' && Number.isFinite(raw) ? Math.floor(raw) : hard;
    return Math.max(1, Math.min(hard, n));
  };
  return {
    maxFileBytes: pick('maxFileBytes', DEFAULT_PARSER_LIMITS.maxFileBytes),
    maxRows: pick('maxRows', DEFAULT_PARSER_LIMITS.maxRows),
    maxCols: pick('maxCols', DEFAULT_PARSER_LIMITS.maxCols),
    maxCells: pick('maxCells', DEFAULT_PARSER_LIMITS.maxCells)
  };
}

export interface PhysicalBounds {
  minR: number;
  maxR: number;
  minC: number;
  maxC: number;
  count: number;
  keys: string[];
}

/** Recompute physical range strictly from actual cell keys; never trust ws['!ref']. */
export function computePhysicalBounds(ws: Record<string, unknown>): PhysicalBounds {
  const keys = Object.keys(ws).filter((k) => /^[A-Z]+[0-9]+$/.test(k));
  let minR = Infinity;
  let maxR = -1;
  let minC = Infinity;
  let maxC = -1;
  for (const key of keys) {
    const pos = XLSX.utils.decode_cell(key);
    if (pos.r < minR) minR = pos.r;
    if (pos.r > maxR) maxR = pos.r;
    if (pos.c < minC) minC = pos.c;
    if (pos.c > maxC) maxC = pos.c;
  }
  if (!keys.length) return { minR: 0, maxR: 0, minC: 0, maxC: 0, count: 0, keys };
  return { minR, maxR, minC, maxC, count: keys.length, keys };
}

export function sanitizeMerges(input: unknown, maxRow: number, maxCol: number): MergeSpan[] {
  if (!Array.isArray(input)) return [];
  const out: MergeSpan[] = [];
  for (const m of input.slice(0, 10000)) {
    if (!m || typeof m !== 'object') continue;
    const mm = m as MergeSpan;
    const sr = Math.floor(Number(mm.s?.r));
    const sc = Math.floor(Number(mm.s?.c));
    const er = Math.floor(Number(mm.e?.r));
    const ec = Math.floor(Number(mm.e?.c));
    if (![sr, sc, er, ec].every(Number.isFinite)) continue;
    if (sr < 0 || sc < 0 || er < sr || ec < sc) continue;
    if (sr > maxRow || sc > maxCol) continue;
    if ((er - sr + 1) * (ec - sc + 1) > 2_000_000) continue;
    out.push({ s: { r: sr, c: sc }, e: { r: Math.min(er, maxRow), c: Math.min(ec, maxCol) } });
  }
  return out;
}

function normalizeCell(cell: XLSX.CellObject | undefined, r: number, c: number, address: string): RawCell {
  if (!cell || cell.t === 'z') {
    return { address, row: r, col: c, type: 'blank', raw: null, display: '' };
  }
  const hasFormula = typeof cell.f === 'string' && cell.f.length > 0;
  if (hasFormula) {
    const hasCachedValue = cell.v !== undefined && cell.v !== null;
    let raw: string | number | boolean | null = null;
    if (hasCachedValue) {
      if (typeof cell.v === 'number') raw = Number.isFinite(cell.v) ? cell.v : null;
      else if (typeof cell.v === 'boolean') raw = cell.v;
      else raw = cleanText(cell.v);
    }
    const display = hasCachedValue
      ? cleanText(cell.w !== undefined ? cell.w : raw)
      : '';
    return {
      address,
      row: r,
      col: c,
      type: 'formula',
      raw,
      display,
      formula: String(cell.f),
      hasCachedValue
    };
  }
  switch (cell.t) {
    case 'n': {
      const raw = typeof cell.v === 'number' && Number.isFinite(cell.v) ? cell.v : null;
      return { address, row: r, col: c, type: raw === null ? 'blank' : 'number', raw, display: raw === null ? '' : cleanText(cell.w !== undefined ? cell.w : String(raw)) };
    }
    case 'b':
      return { address, row: r, col: c, type: 'boolean', raw: Boolean(cell.v), display: cleanText(cell.w !== undefined ? cell.w : String(Boolean(cell.v))) };
    case 'd': {
      const raw = cell.v instanceof Date ? cell.v.toISOString() : cleanText(cell.v);
      return { address, row: r, col: c, type: 'date', raw, display: cleanText(cell.w ?? raw) };
    }
    case 'e': {
      const raw = cleanText(cell.v ?? cell.w ?? '');
      return { address, row: r, col: c, type: 'error', raw, display: raw };
    }
    case 's':
    default: {
      const raw = typeof cell.v === 'string' ? cell.v.replace(/^\uFEFF/, '') : cleanText(cell.v);
      return { address, row: r, col: c, type: 'text', raw, display: cleanText(cell.w !== undefined ? cell.w : raw) };
    }
  }
}

export function sheetCell(sheet: Pick<NormalizedSheet, 'cells'>, r: number, c: number): RawCell | undefined {
  return sheet.cells[`${r}:${c}`];
}

export function cellValueText(cell: RawCell | undefined): string {
  if (!cell || cell.raw === null || cell.raw === undefined) return '';
  return String(cell.raw).replace(/^\uFEFF/, '').trim();
}

export function cellDisplayText(cell: RawCell | undefined): string {
  if (!cell) return '';
  if (cell.display) return cell.display.trim();
  return cellValueText(cell);
}

function isNonBlankCell(cell: RawCell | undefined): boolean {
  if (!cell) return false;
  if (cell.raw !== null && cell.raw !== undefined && String(cell.raw).trim() !== '') return true;
  return false;
}

export function nonEmptyColsInRow(sheet: NormalizedSheet, r: number, minC = 0, maxC = Number.POSITIVE_INFINITY): number[] {
  const row = sheet.rows[r];
  if (!row) return [];
  const out: number[] = [];
  for (const key of Object.keys(row)) {
    const c = Number(key);
    if (c < minC || c > maxC) continue;
    if (isNonBlankCell(sheetCell(sheet, r, c))) out.push(c);
  }
  return out.sort((a, b) => a - b);
}

export function findMergeAt(merges: MergeSpan[], r: number, c: number): MergeSpan | undefined {
  for (const m of merges) {
    if (m.s.r <= r && r <= m.e.r && m.s.c <= c && c <= m.e.c) return m;
  }
  return undefined;
}

export interface HeaderPathResult {
  path: string[];
  sourceCells: string[];
}

/**
 * Build headerPath only from non-empty cells on headerRows and merge rectangles covering those cells.
 * Vertical merges emit their anchor once (never duplicate ['学校','学校']); no whole-sheet forward-fill.
 */
export function buildHeaderPath(
  sheet: Pick<NormalizedSheet, 'cells' | 'merges'>,
  c: number,
  headerRows: number[]
): HeaderPathResult {
  const rows = [...headerRows].sort((a, b) => a - b);
  const rowSet = new Set(rows);
  const segments: string[] = [];
  const sourceCells: string[] = [];
  for (const r of rows) {
    let text = cellValueText(sheetCell(sheet, r, c));
    let srcR = r;
    let srcC = c;
    if (!text) {
      const m = findMergeAt(sheet.merges, r, c);
      if (m && rowSet.has(m.s.r)) {
        const anchorText = cellValueText(sheetCell(sheet, m.s.r, m.s.c));
        if (anchorText) {
          text = anchorText;
          srcR = m.s.r;
          srcC = m.s.c;
        }
      }
    }
    if (text && segments[segments.length - 1] !== text) {
      segments.push(text);
      sourceCells.push(XLSX.utils.encode_cell({ r: srcR, c: srcC }));
    }
  }
  return { path: segments, sourceCells };
}

export interface RegionMeta extends SheetRegion {
  tailRows?: number[];
}

export interface SkippableCheck {
  skip: boolean;
  reason?: 'BLANK' | 'REPEATED_HEADER' | 'TAIL_NOTE';
}

export function isTailNoteRow(sheet: NormalizedSheet, r: number, minC = 0, maxC = Number.POSITIVE_INFINITY): boolean {
  const cols = nonEmptyColsInRow(sheet, r, minC, maxC);
  if (!cols.length) return false;
  const first = cellValueText(sheetCell(sheet, r, cols[0]));
  if (isTailNoteText(first)) return true;
  if (/^\d+\s*[：:]/.test(first)) return true;
  const m = findMergeAt(sheet.merges, r, cols[0]);
  if (cols.length === 1 && m && m.e.c - m.s.c >= 5 && /尾注|备注|说明|本表数据/.test(first)) return true;
  return false;
}

export function isSkippableBodyRow(
  sheet: NormalizedSheet,
  r: number,
  region: SheetRegion,
  columns?: NormalizedColumn[]
): SkippableCheck {
  if (r < region.bodyStart || r > region.bodyEnd) return { skip: true };
  const range = XLSX.utils.decode_range(region.range);
  const minC = range.s.c;
  const maxC = range.e.c;
  const cols = nonEmptyColsInRow(sheet, r, minC, maxC);
  if (!cols.length) return { skip: true, reason: 'BLANK' };
  if (isTailNoteRow(sheet, r, minC, maxC)) return { skip: true, reason: 'TAIL_NOTE' };

  const colsMeta = columns || buildColumnsForRegion(sheet, region);
  const colByIndex = new Map(colsMeta.map((col) => [col.columnIndex, col]));
  let sameHeaderMatches = 0;
  let hasNameHeaderInNameCol = false;
  for (const c of cols) {
    const text = compactText(cellValueText(sheetCell(sheet, r, c)));
    const col = colByIndex.get(c);
    const expected = compactText(col?.headerPath[col.headerPath.length - 1] || '');
    if (expected && text === expected) {
      sameHeaderMatches++;
      if (isNameHeader(text)) hasNameHeaderInNameCol = true;
    }
  }
  if (hasNameHeaderInNameCol && sameHeaderMatches >= Math.max(1, Math.ceil(cols.length * 0.5))) {
    return { skip: true, reason: 'REPEATED_HEADER' };
  }
  if (sameHeaderMatches >= Math.max(2, Math.ceil(cols.length * 0.6))) {
    return { skip: true, reason: 'REPEATED_HEADER' };
  }
  return { skip: false };
}

function headerRowScore(sheet: NormalizedSheet, r: number): number {
  const cols = nonEmptyColsInRow(sheet, r);
  if (!cols.length) return 0;
  const texts = cols.map((c) => cleanText(cellValueText(sheetCell(sheet, r, c)))).filter(Boolean);
  const hasQuestion = texts.some((t) => compactText(t) === '题目')
    && texts.some((t) => compactText(t) === '满分值' || compactText(t) === '满分');
  if (hasQuestion) return 100;
  const nameCount = texts.filter(isNameHeader).length;
  const hasSeq = texts.some((t) => compactText(t) === '序号');
  const hasExamId = texts.some((t) => ['考生号', '准考证号', '学号', '考号'].includes(compactText(t)));
  const totalHits = texts.filter((t) => totalMetricForHeader(t)).length;
  const subjectHits = new Set(texts.map((t) => resolveSubjectFromHeader(t)).filter(Boolean)).size;
  if (nameCount > 0 && hasSeq) return 92;
  if (nameCount > 0 && (hasExamId || totalHits >= 1 || subjectHits >= 2)) {
    return 88 + Math.min(totalHits, 3) + Math.min(subjectHits, 3);
  }
  if (nameCount > 0) return 70;
  // Generic label row (unknown layouts) must have >=2 text labels and a following non-empty row.
  const numericCells = cols.filter((c) => {
    const v = sheetCell(sheet, r, c)?.raw;
    return typeof v === 'number';
  }).length;
  // Absent/status-only data rows (e.g. only text name + status, empty score cells) must not be misread as a new header.
  const looksLikeDataRow = texts.some((t) => /^\d{2,}$/.test(t) || /^(缺考|未考|未选考|未扫描|待补)$/.test(t));
  if (!looksLikeDataRow && numericCells === 0 && texts.length >= 2 && isTailNoteText(texts[0]) === false) {
    const next = nonEmptyColsInRow(sheet, r + 1);
    if (next.length >= 2) return 45 + Math.min(texts.length, 10);
  }
  return 0;
}

function isTitleRowForSheet(sheet: NormalizedSheet, r: number): boolean {
  const cols = nonEmptyColsInRow(sheet, r);
  if (cols.length !== 1) return false;
  if (isTailNoteRow(sheet, r)) return false;
  const m = findMergeAt(sheet.merges, r, cols[0]);
  if (m && m.e.r === r && m.e.c - m.s.c >= 2) return true;
  const text = cellValueText(sheetCell(sheet, r, cols[0]));
  if (cols[0] === 0 && headerRowScore(sheet, r + 1) >= 45) return true;
  if (/学科分析|花名册|名单|成绩总表/.test(text) && (headerRowScore(sheet, r + 1) >= 45 || headerRowScore(sheet, r + 2) >= 45)) {
    return true;
  }
  return false;
}

function isMultiHeaderContinuation(sheet: NormalizedSheet, parentRow: number, childRow: number): boolean {
  if (childRow !== parentRow + 1) return false;
  if (isTailNoteRow(sheet, childRow) || isTitleRowForSheet(sheet, childRow)) return false;
  const cols = nonEmptyColsInRow(sheet, childRow);
  if (cols.length < 2) return false;
  const hasHorizontal = sheet.merges.some((m) => m.s.r === parentRow && m.e.r === parentRow && m.e.c > m.s.c);
  const hasVertical = sheet.merges.some((m) => m.s.r === parentRow && m.e.r >= childRow);
  if (!hasHorizontal && !hasVertical) return false;
  let subTokens = 0;
  for (const c of cols) {
    const t = cleanText(cellValueText(sheetCell(sheet, childRow, c)));
    if (t === '分数' || t === '成绩' || isRankSubheader(t)) subTokens++;
  }
  return subTokens >= 2;
}

function collectHeaderRows(sheet: NormalizedSheet, startRow: number): number[] {
  const rows = [startRow];
  while (rows.length < 4 && isMultiHeaderContinuation(sheet, rows[0], rows[rows.length - 1] + 1)) {
    rows.push(rows[rows.length - 1] + 1);
  }
  return rows;
}

function classifyRegionPurpose(
  sheet: NormalizedSheet,
  headerRows: number[],
  title: string | undefined,
  existing: SheetRegion[]
): SheetRegion['purpose'] {
  const texts: string[] = [];
  for (const r of headerRows) {
    for (const c of nonEmptyColsInRow(sheet, r)) texts.push(cleanText(cellValueText(sheetCell(sheet, r, c))));
  }
  const compact = texts.map(compactText);
  if (compact.includes('题目') && (compact.includes('满分值') || compact.includes('满分'))) {
    const hasWrongList = compact.includes('答错名单');
    const t = cleanText(title);
    const schoolTitle = (t.includes('中学') || t.includes('学校') || t.includes('全校') || t.includes('全部考生')) && !t.includes('班级');
    const hasPriorQuestionRegion = existing.some((reg) => reg.purpose === 'QUESTION_STATS' || reg.purpose === 'GROUP_STATS');
    if (!hasWrongList || schoolTitle || (hasPriorQuestionRegion && !t.includes('班级'))) return 'GROUP_STATS';
    return 'QUESTION_STATS';
  }
  const totalHits = texts.filter((t) => totalMetricForHeader(t)).length;
  const subjectHits = new Set(texts.map((t) => resolveSubjectFromHeader(t)).filter(Boolean)).size;
  if (compact.includes('序号') && compact.some((t) => isNameHeader(t)) && totalHits === 0 && subjectHits === 0) return 'ROSTER';
  if (compact.some((t) => isNameHeader(t)) && (totalHits > 0 || subjectHits >= 1 || compact.includes('考生号'))) return 'SCORES';
  if (texts.some(isRankSubheader)) return 'RANKS';
  return 'UNKNOWN';
}

function buildRangeString(sheet: NormalizedSheet, headerRows: number[], bodyEnd: number): string {
  let minC = sheet.maxCol;
  let maxC = 0;
  let found = false;
  const scanRows = [...headerRows, ...(bodyEnd >= headerRows[headerRows.length - 1] + 1 ? [bodyEnd] : [])];
  const lastHeader = headerRows[headerRows.length - 1];
  const endRow = Math.max(bodyEnd, lastHeader);
  for (const r of scanRows) {
    if (r < headerRows[0] || r > endRow) continue;
    for (const c of nonEmptyColsInRow(sheet, r)) {
      found = true;
      if (c < minC) minC = c;
      if (c > maxC) maxC = c;
    }
  }
  if (!found) {
    minC = 0;
    maxC = Math.min(Math.max(0, sheet.maxCol), 15);
  }
  // Include header merge coverage width so group headers' full span is represented in region range.
  for (const m of sheet.merges) {
    if (m.s.r >= headerRows[0] && m.e.r <= lastHeader && m.s.c <= maxC) {
      if (m.e.c > maxC) maxC = Math.min(m.e.c, 511);
    }
  }
  return XLSX.utils.encode_range({ s: { r: headerRows[0], c: minC }, e: { r: endRow, c: maxC } });
}

function finalizeRegionBuilder(
  sheet: NormalizedSheet,
  b: {
    headerRows: number[];
    titleRow?: number;
    dataRows: number[];
    tailRows: number[];
  },
  existing: SheetRegion[]
): RegionMeta {
  const firstHeader = b.headerRows[0];
  const lastHeader = b.headerRows[b.headerRows.length - 1];
  const bodyStart = lastHeader + 1;
  const firstTail = b.tailRows.length ? b.tailRows[0] : Infinity;
  const candidates = b.dataRows.filter((r) => r < firstTail);
  let bodyEnd = candidates.length ? Math.max(...candidates) : lastHeader;
  const tempRange = buildRangeString(sheet, b.headerRows, bodyEnd);
  let region: RegionMeta = {
    sheetName: sheet.sheetName,
    range: tempRange,
    title: b.titleRow !== undefined ? cleanText(cellValueText(sheetCell(sheet, b.titleRow, nonEmptyColsInRow(sheet, b.titleRow)[0] || 0))) : undefined,
    headerRows: [...b.headerRows],
    bodyStart,
    bodyEnd,
    purpose: 'UNKNOWN',
    tailRows: [...b.tailRows]
  };
  if (bodyEnd >= bodyStart) {
    const nonSkipped = candidates.filter((r) => r >= bodyStart && !isSkippableBodyRow(sheet, r, region).skip);
    if (nonSkipped.length) bodyEnd = Math.max(...nonSkipped);
    else bodyEnd = lastHeader;
    region = { ...region, bodyEnd };
  }
  region.purpose = classifyRegionPurpose(sheet, b.headerRows, region.title, existing);
  region.range = buildRangeString(sheet, b.headerRows, Math.max(bodyEnd, firstHeader === lastHeader ? lastHeader : bodyEnd));
  if (!region.title) delete region.title;
  return region;
}

export function detectRegions(sheet: NormalizedSheet): RegionMeta[] {
  if (sheet.maxRow === 0 && nonEmptyColsInRow(sheet, 0).length === 0) {
    // Check if sheet is completely empty.
    if (Object.keys(sheet.cells).length === 0) return [];
  }
  const nonEmptyRows: number[] = [];
  const seenRows = new Set<number>();
  for (const key of Object.keys(sheet.cells)) {
    const cell = sheet.cells[key];
    if (cell && isNonBlankCell(cell) && !seenRows.has(cell.row)) {
      seenRows.add(cell.row);
      nonEmptyRows.push(cell.row);
    }
  }
  nonEmptyRows.sort((a, b) => a - b);
  if (!nonEmptyRows.length) return [];

  type Builder = { headerRows: number[]; titleRow?: number; dataRows: number[]; tailRows: number[] };
  let current: Builder | null = null;
  let pendingTitleRow: number | undefined;
  let inTail = false;
  const finished: RegionMeta[] = [];

  const closeCurrent = () => {
    if (!current) return;
    if (current.headerRows.length) {
      const reg = finalizeRegionBuilder(sheet, current, finished);
      finished.push(reg);
    }
    current = null;
    inTail = false;
  };

  for (let i = 0; i < nonEmptyRows.length; i++) {
    const r = nonEmptyRows[i];
    const prevRow = i > 0 ? nonEmptyRows[i - 1] : -10;
    if (isTailNoteRow(sheet, r)) {
      if (current && current.headerRows.length) {
        current.tailRows.push(r);
        inTail = true;
      }
      continue;
    }
    if (isTitleRowForSheet(sheet, r)) {
      if (current) closeCurrent();
      pendingTitleRow = r;
      continue;
    }
    const score = headerRowScore(sheet, r);
    if (score >= 45) {
      const hRows = collectHeaderRows(sheet, r);
      if (!current) {
        const titleRow = pendingTitleRow !== undefined && r - pendingTitleRow <= 2 && prevRow <= r - 1 ? pendingTitleRow : undefined;
        current = { headerRows: hRows, titleRow, dataRows: [], tailRows: [] };
        pendingTitleRow = undefined;
        i = Math.max(i, nonEmptyRows.indexOf(hRows[hRows.length - 1]));
        continue;
      }
      const lastH = current.headerRows[current.headerRows.length - 1];
      if (!inTail && !current.dataRows.length && r > lastH && r - lastH <= 2) {
        // Extra header level directly beneath current header rows.
        current.headerRows = [...current.headerRows, ...hRows.filter((x) => x > lastH)].sort((a, b) => a - b);
        i = Math.max(i, nonEmptyRows.indexOf(current.headerRows[current.headerRows.length - 1]));
        continue;
      }
      const currentReg = finalizeRegionBuilder(sheet, current, finished);
      const gap = r - prevRow;
      if (inTail || gap > 1 || !regionHeaderSimilarity(sheet, currentReg.headerRows, hRows)) {
        closeCurrent();
        current = { headerRows: hRows, titleRow: undefined, dataRows: [], tailRows: [] };
        pendingTitleRow = undefined;
        i = Math.max(i, nonEmptyRows.indexOf(hRows[hRows.length - 1]));
      } else {
        // Repeated header row inside the same table body; keep in span but skip when emitting candidates.
        current.dataRows.push(r);
      }
      continue;
    }

    if (!current) continue;
    if (inTail) {
      current.tailRows.push(r);
      continue;
    }
    if (r - prevRow > 1 && current.dataRows.length > 0) {
      // Blank row separator ends current table body; look ahead for a header to start a new region.
      const nextIsHeader = headerRowScore(sheet, r) >= 45;
      if (!nextIsHeader) {
        closeCurrent();
        continue;
      }
    }
    current.dataRows.push(r);
  }
  closeCurrent();
  return finished;
}

function regionHeaderSimilarity(sheet: NormalizedSheet, aRows: number[], bRows: number[]): boolean {
  const getLabels = (rows: number[]) => {
    const set = new Set<string>();
    for (const r of rows) {
      for (const c of nonEmptyColsInRow(sheet, r)) set.add(compactText(cellValueText(sheetCell(sheet, r, c))));
    }
    return set;
  };
  const a = getLabels(aRows);
  const b = getLabels(bRows);
  if (!a.size || !b.size) return false;
  let inter = 0;
  for (const x of b) if (a.has(x)) inter++;
  return inter / Math.max(a.size, b.size) >= 0.6;
}

export function buildColumnsForRegion(sheet: NormalizedSheet, region: SheetRegion): NormalizedColumn[] {
  const range = XLSX.utils.decode_range(region.range);
  const minC = Math.max(0, range.s.c);
  const maxC = Math.min(sheet.maxCol, Math.max(range.e.c, minC), 511);
  const out: NormalizedColumn[] = [];
  const sampleRows: number[] = [];
  for (let r = region.bodyStart; r <= region.bodyEnd && sampleRows.length < 12; r++) {
    if (!nonEmptyColsInRow(sheet, r, minC, maxC).length) continue;
    if (isTailNoteRow(sheet, r, minC, maxC)) break;
    sampleRows.push(r);
  }
  for (let c = minC; c <= maxC; c++) {
    const hp = buildHeaderPath(sheet, c, region.headerRows);
    const samples: string[] = [];
    for (const r of sampleRows) {
      const text = cellDisplayText(sheetCell(sheet, r, c));
      if (text !== '' && !samples.includes(text)) samples.push(text);
      if (samples.length >= 5) break;
    }
    const leaf = hp.path[hp.path.length - 1] || '';
    const semanticKey = semanticKeyForHeaderPath(hp.path);
    const confidence: NormalizedColumn['confidence'] = hp.path.length
      ? (semanticKey || resolveIdentityField(leaf) || totalMetricForHeader(leaf) ? 'EXACT' : 'LIKELY')
      : 'UNKNOWN';
    out.push({
      columnIndex: c,
      columnLetter: XLSX.utils.encode_col(c),
      headerPath: hp.path,
      ...(semanticKey ? { semanticKey } : {}),
      samples,
      confidence,
      sourceCells: hp.sourceCells
    });
  }
  return out;
}

export function semanticKeyForHeaderPath(headerPath: string[]): string | undefined {
  if (!headerPath.length) return undefined;
  const leaf = headerPath[headerPath.length - 1];
  const parent = headerPath.length >= 2 ? headerPath[headerPath.length - 2] : '';
  const id = resolveIdentityField(leaf);
  if (id === 'name' || id === 'classLabel' || id === 'selectionGroup' || id === 'schoolName' || id === 'gender' || id === 'sequenceNo') return id;
  if (id === 'candidateNo') return 'identifier:CANDIDATE_NO';
  if (id === 'admissionNo') return 'identifier:ADMISSION_NO';
  if (id === 'studentNo') return 'identifier:STUDENT_NO';
  const metricLabel = (leaf === '分数' || leaf === '成绩') && parent ? parent : leaf;
  const total = totalMetricForHeader(metricLabel);
  if (total) return `score:${leaf === '分数' ? 'score' : total}`;
  const subject = resolveSubjectFromHeader(metricLabel);
  if (subject) {
    if (isRankSubheader(leaf)) return `rank:${subject}`;
    return `score:${subject}`;
  }
  if (isRankSubheader(leaf)) return 'rank:unknown';
  return undefined;
}

export function validBodyRows(sheet: NormalizedSheet, region: SheetRegion, columns?: NormalizedColumn[]): number[] {
  if (region.bodyEnd < region.bodyStart) return [];
  const out: number[] = [];
  for (let r = region.bodyStart; r <= region.bodyEnd; r++) {
    if (!isSkippableBodyRow(sheet, r, region, columns).skip) out.push(r);
  }
  return out;
}

function previewRowStrings(sheet: NormalizedSheet, r: number, maxCol: number): string[] {
  const arr: string[] = [];
  for (let c = 0; c <= maxCol; c++) arr.push(cellDisplayText(sheetCell(sheet, r, c)));
  return arr;
}

export interface BuildSummaryInput {
  fileName: string;
  fileSha256?: string;
  format: 'XLSX' | 'XLS' | 'CSV';
  normalized: NormalizedSheet[];
}

export function buildWorkbookSummary(input: BuildSummaryInput): ParserWorkbookSummary {
  const sheets: ParserWorkbookSummary['sheets'] = [];
  const regions: SheetRegion[] = [];
  const regionPreviews: RegionPreview[] = [];
  const formulaSamples: NonNullable<ParserWorkbookSummary['formulaSummary']>['samples'] = [];
  let withCacheCount = 0;
  let withoutCacheCount = 0;

  for (const ns of input.normalized) {
    const nsMeta = ns as NormalizedSheetMeta;
    const nsRegions = nsMeta.regions?.length ? nsMeta.regions : detectRegions(ns);
    regions.push(...nsRegions);
    const sheetPreview: string[][] = [];

    for (const reg of nsRegions) {
      const regMeta = reg as RegionMeta;
      const colsMeta = buildColumnsForRegion(ns, reg);
      const bodyValid = validBodyRows(ns, reg, colsMeta);
      const sampleRows: number[] = [];
      for (const r of bodyValid.slice(0, 5)) sampleRows.push(r);
      const lastBody = bodyValid[bodyValid.length - 1];
      if (lastBody !== undefined && bodyValid.length > 5 && !sampleRows.includes(lastBody)) sampleRows.push(lastBody);
      const tailRow = regMeta.tailRows?.[0];

      let maxPreviewCol = 0;
      const checkRows = [...reg.headerRows, ...sampleRows, ...(tailRow !== undefined ? [tailRow] : [])];
      for (const r of checkRows) {
        const cols = nonEmptyColsInRow(ns, r);
        for (const c of cols) if (c > maxPreviewCol) maxPreviewCol = c;
      }
      maxPreviewCol = Math.min(Math.max(maxPreviewCol, colsMeta.length ? colsMeta[colsMeta.length - 1].columnIndex : 0), 511);
      const rows: string[][] = [];
      for (const r of reg.headerRows) rows.push(previewRowStrings(ns, r, maxPreviewCol));
      for (const r of sampleRows) rows.push(previewRowStrings(ns, r, maxPreviewCol));
      if (tailRow !== undefined) rows.push(previewRowStrings(ns, tailRow, maxPreviewCol));

      regionPreviews.push({
        sheetName: reg.sheetName,
        range: reg.range,
        ...(reg.title ? { title: reg.title } : {}),
        purpose: reg.purpose,
        headerRows: [...reg.headerRows],
        bodyStart: reg.bodyStart,
        bodyEnd: reg.bodyEnd,
        colOffset: 0,
        headerRowCount: reg.headerRows.length,
        headerPaths: colsMeta.map((c) => c.headerPath),
        rows
      });
      for (const rowArr of rows) sheetPreview.push(rowArr);
    }

    // Include trailing non-region rows (e.g. tail notes not attached to a region) in preview tail if tiny sheet.
    if (!nsRegions.length && Object.keys(ns.cells).length > 0) {
      const maxR = Math.min(ns.maxRow, 10);
      for (let r = 0; r <= maxR; r++) {
        if (nonEmptyColsInRow(ns, r).length) sheetPreview.push(previewRowStrings(ns, r, Math.min(ns.maxCol, 511)));
      }
    }

    sheets.push({
      name: ns.sheetName,
      declaredRef: ns.declaredRef,
      actualRange: ns.actualRange,
      maxRow: ns.maxRow,
      maxCol: ns.maxCol,
      physicalCellCount: ns.physicalCellCount,
      merges: ns.merges.slice(0, 1000),
      headerPreview: sheetPreview
    });

    for (const fc of nsMeta.formulaCells || []) {
      if (fc.hasCachedValue) withCacheCount++;
      else withoutCacheCount++;
      if (formulaSamples.length < 100) {
        formulaSamples.push({
          sheetName: ns.sheetName,
          cell: fc.address,
          formula: fc.formula,
          hasCachedValue: fc.hasCachedValue
        });
      }
    }
  }

  const sampleRowsOut: NonNullable<ParserWorkbookSummary['sampleRows']> = [];
  const firstRegionSheet = regions.length ? input.normalized.find((n) => n.sheetName === regions[0].sheetName) : undefined;
  if (firstRegionSheet) {
    const reg = regions[0];
    const colsMeta = buildColumnsForRegion(firstRegionSheet, reg);
    const rows = validBodyRows(firstRegionSheet, reg, colsMeta).slice(0, 20);
    for (const r of rows) {
      const values: Record<string, string | number | null> = {};
      for (const col of colsMeta) {
        const cell = sheetCell(firstRegionSheet, r, col.columnIndex);
        let v: string | number | null = null;
        if (cell && typeof cell.raw === 'number') v = cell.raw;
        else if (cell && cell.raw !== null && cell.raw !== undefined) v = String(cell.raw);
        let key = col.headerPath.join(' / ') || col.columnLetter;
        if (Object.prototype.hasOwnProperty.call(values, key)) key = `${key}(${col.columnLetter})`;
        values[key] = v;
      }
      sampleRowsOut.push({ rowNumber: r + 1, values });
    }
  }

  return {
    fileName: input.fileName,
    ...(input.fileSha256 ? { fileSha256: input.fileSha256 } : {}),
    format: input.format,
    sheets,
    regions,
    regionPreviews,
    sampleRows: sampleRowsOut,
    formulaSummary: { withCacheCount, withoutCacheCount, samples: formulaSamples }
  };
}

function isNormalizedSheetLike(input: unknown): input is NormalizedSheet {
  return !!input && typeof input === 'object' && 'cells' in (input as Record<string, unknown>) && 'actualRange' in (input as Record<string, unknown>);
}

function enrichExistingNormalized(ns: NormalizedSheet, opts?: NormalizeSheetOptions): NormalizedSheetMeta {
  const limits = effectiveLimits(opts);
  const cellEntries = Object.values(ns.cells || {});
  const nonEmptyCount = cellEntries.filter(isNonBlankCell).length;
  if (cellEntries.length > limits.maxCells || nonEmptyCount > limits.maxCells) {
    throw new AppError('LIMIT_EXCEEDED', `工作表非空单元格数量超过上限（${limits.maxCells}）`);
  }
  const meta: NormalizedSheetMeta = {
    ...ns,
    rows: ns.rows || {},
    numericRows: ns.numericRows || {},
    formulaWithoutCache: ns.formulaWithoutCache || [],
    minRow: (ns as Partial<NormalizedSheetMeta>).minRow ?? 0,
    minCol: (ns as Partial<NormalizedSheetMeta>).minCol ?? 0,
    columns: [],
    headerPaths: [],
    regions: [],
    formulaCells: (ns as Partial<NormalizedSheetMeta>).formulaCells || []
  };
  if (!meta.formulaCells.length && meta.cells) {
    for (const c of Object.values(meta.cells)) {
      if (c.formula !== undefined) {
        meta.formulaCells.push({ address: c.address, row: c.row, col: c.col, formula: c.formula, hasCachedValue: Boolean(c.hasCachedValue) });
      }
    }
  }
  meta.regions = detectRegions(meta);
  meta.columns = meta.regions.length ? buildColumnsForRegion(meta, meta.regions[0]) : [];
  meta.headerPaths = meta.columns.map((c) => c.headerPath);
  return meta;
}

/**
 * Normalize a SheetJS worksheet (or enrich an existing NormalizedSheet).
 * maxRow/maxCol and all region indices are 0-based; RawCell.row/col are 0-based.
 */
export function normalizeSheet(
  input: XLSX.WorkSheet | NormalizedSheet,
  sheetNameOrOptions?: string | NormalizeSheetOptions,
  maybeOptions?: NormalizeSheetOptions
): NormalizedSheetMeta {
  if (isNormalizedSheetLike(input)) {
    const opts = (typeof sheetNameOrOptions === 'object' ? sheetNameOrOptions : maybeOptions) as NormalizeSheetOptions | undefined;
    return enrichExistingNormalized(input, opts);
  }
  const ws = input as XLSX.WorkSheet;
  const sheetName = (typeof sheetNameOrOptions === 'string' ? sheetNameOrOptions : undefined) || 'Sheet1';
  const opts = (typeof sheetNameOrOptions === 'object' ? sheetNameOrOptions : maybeOptions) || {};
  const limits = effectiveLimits(opts);
  const bounds = computePhysicalBounds(ws as unknown as Record<string, unknown>);

  const rowSpan = bounds.count ? bounds.maxR - bounds.minR + 1 : 0;
  if (rowSpan > limits.maxRows || (bounds.count > 0 && bounds.maxR + 1 > limits.maxRows)) {
    throw new AppError('LIMIT_EXCEEDED', `工作表物理行范围超过上限（${limits.maxRows} 行）`);
  }
  const colSpan = bounds.count ? bounds.maxC - bounds.minC + 1 : 0;
  if (colSpan > limits.maxCols || (bounds.count > 0 && bounds.maxC + 1 > limits.maxCols)) {
    throw new AppError('LIMIT_EXCEEDED', `工作表逻辑列范围超过上限（${limits.maxCols} 列）`);
  }
  if (bounds.count > limits.maxCells) {
    throw new AppError('LIMIT_EXCEEDED', `工作表物理单元格数量超过上限（${limits.maxCells}）`);
  }

  const cells: Record<string, RawCell> = {};
  const rows: Record<number, Record<number, string | number | boolean | null>> = {};
  const numericRows: Record<number, Record<number, number>> = {};
  const formulaWithoutCache: string[] = [];
  const formulaCells: NormalizedSheetMeta['formulaCells'] = [];
  let nonEmptyCount = 0;

  for (const key of bounds.keys) {
    const pos = XLSX.utils.decode_cell(key);
    const rawCell = (ws as unknown as Record<string, XLSX.CellObject | undefined>)[key];
    const address = XLSX.utils.encode_cell({ r: pos.r, c: pos.c });
    const rc = normalizeCell(rawCell, pos.r, pos.c, address);
    cells[`${pos.r}:${pos.c}`] = rc;
    if (isNonBlankCell(rc)) nonEmptyCount++;
    if (!rows[pos.r]) rows[pos.r] = {};
    rows[pos.r][pos.c] = rc.raw;
    if (typeof rc.raw === 'number' && (rc.type === 'number' || (rc.type === 'formula' && rc.hasCachedValue))) {
      if (!numericRows[pos.r]) numericRows[pos.r] = {};
      numericRows[pos.r][pos.c] = rc.raw;
    }
    if (rc.type === 'formula' && rc.formula !== undefined) {
      formulaCells.push({ address, row: pos.r, col: pos.c, formula: rc.formula, hasCachedValue: Boolean(rc.hasCachedValue) });
      if (!rc.hasCachedValue) formulaWithoutCache.push(address);
    }
  }

  if (nonEmptyCount > limits.maxCells) {
    throw new AppError('LIMIT_EXCEEDED', `工作表非空单元格数量超过上限（${limits.maxCells}）`);
  }

  const maxRow = bounds.count ? bounds.maxR : 0;
  const maxCol = bounds.count ? bounds.maxC : 0;
  const merges = sanitizeMerges((ws as unknown as Record<string, unknown>)['!merges'], maxRow, maxCol);
  const declaredRef = opts.declaredRef !== undefined
    ? opts.declaredRef
    : (typeof (ws as unknown as Record<string, unknown>)['!ref'] === 'string'
      ? ((ws as unknown as Record<string, unknown>)['!ref'] as string)
      : null);
  const actualRange = bounds.count
    ? XLSX.utils.encode_range({ s: { r: bounds.minR, c: bounds.minC }, e: { r: bounds.maxR, c: bounds.maxC } })
    : 'A1';

  const meta: NormalizedSheetMeta = {
    sheetName,
    declaredRef,
    actualRange,
    maxRow,
    maxCol,
    minRow: bounds.minR,
    minCol: bounds.minC,
    physicalCellCount: bounds.count,
    merges,
    cells,
    rows,
    numericRows,
    formulaWithoutCache,
    formulaCells,
    columns: [],
    headerPaths: [],
    regions: []
  };
  meta.regions = detectRegions(meta);
  meta.columns = meta.regions.length ? buildColumnsForRegion(meta, meta.regions[0]) : [];
  meta.headerPaths = meta.columns.map((c) => c.headerPath);
  return meta;
}
