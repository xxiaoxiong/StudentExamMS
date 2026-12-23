import * as XLSX from 'xlsx';
import { computeFormatFingerprint } from '../../shared/protocols/fingerprint';
import type { Issue } from '../../shared/contracts/common';
import type { ValueStatus } from '../../shared/contracts/domain';
import type {
  ConfirmedMapping,
  FieldBinding,
  MappingDraft,
  NormalizedColumn,
  NormalizedSheet,
  ParseInput,
  ParseResult,
  ProbeResult,
  SheetRegion,
  SourceLocator,
  WorkbookSummary
} from '../../shared/contracts/import';
import type { RegionPreview, SuggestedFieldBinding } from '../types';
import {
  buildColumnsForRegion,
  detectRegions,
  isSkippableBodyRow,
  nonEmptyColsInRow,
  sheetCell,
  validBodyRows
} from '../workbook/normalize';
import {
  cleanText,
  compactText,
  identifierText,
  isNameHeader,
  isRankSubheader,
  isTailNoteText,
  metricDescriptorForHeader,
  normalizeMaxU,
  resolveIdentityField,
  resolveScopeType,
  resolveSubjectFromHeader,
  resolveStream,
  subjectMaxU,
  totalMetricForHeader,
  type ScoreMetricDescriptor
} from '../workbook/semantics';

export class ParseContext {
  readonly result: ParseResult;
  private readonly sourceMap = new Map<string, SourceLocator>();
  private readonly issueKeys = new Set<string>();
  private readonly warningSet = new Set<string>();
  private locatorSeq = 0;

  constructor(adapterId: string, regions: SheetRegion[], sheetName?: string, headerPaths?: string[][]) {
    this.result = {
      adapterId,
      regions,
      roster: [],
      participants: [],
      scores: [],
      ranks: [],
      questions: [],
      questionScores: [],
      groupStats: [],
      issues: [],
      sourceRefs: [],
      warnings: [],
      ...(sheetName ? { sheetName } : {}),
      ...(headerPaths ? { headerPaths } : {})
    };
  }

  registerLocator(loc: SourceLocator): SourceLocator {
    if (!this.sourceMap.has(loc.id)) this.sourceMap.set(loc.id, loc);
    return loc;
  }

  locator(
    sheetName: string | null,
    r: number | null,
    c: number | null,
    opts?: {
      description?: string;
      sourceKind?: SourceLocator['sourceKind'];
      extra?: Record<string, unknown>;
      keySuffix?: string;
      cellRange?: string | null;
    }
  ): SourceLocator {
    this.locatorSeq++;
    const colLetter = c !== null && c !== undefined ? XLSX.utils.encode_col(c) : null;
    const address = r !== null && r !== undefined && colLetter !== null ? `${colLetter}${r + 1}` : null;
    const id = opts?.keySuffix
      ? `src:${sheetName ?? 'paste'}:${r ?? 'x'}:${c ?? 'x'}:${opts.keySuffix}`
      : address
        ? `src:${sheetName ?? 'paste'}:${address}`
        : `src:derived:${this.locatorSeq}`;
    const sourceKind = opts?.sourceKind || 'DIRECT_CELL';
    const loc: SourceLocator = {
      id,
      sheetName,
      cellRange: opts?.cellRange !== undefined ? opts.cellRange : address,
      rowNumber: r !== null && r !== undefined ? r + 1 : null,
      columnLabel: colLetter,
      sourceKind,
      locator: {
        ...(sheetName !== null ? { sheetName } : {}),
        ...(r !== null && r !== undefined ? { row: r, rowNumber: r + 1 } : {}),
        ...(c !== null && c !== undefined ? { col: c, column: c + 1, columnLetter: colLetter } : {}),
        ...(address ? { cell: address } : {}),
        ...(opts?.extra || {})
      },
      ...(opts?.description ? { description: opts.description } : {})
    };
    return this.registerLocator(loc);
  }

  locatorForCell(sheet: NormalizedSheet, r: number, c: number, description?: string, extra?: Record<string, unknown>): SourceLocator {
    return this.locator(sheet.sheetName, r, c, { ...(description ? { description } : {}), ...(extra ? { extra } : {}) });
  }

  addIssue(issue: Issue, loc?: SourceLocator): void {
    if (loc) this.registerLocator(loc);
    const normalized: Issue = { ...issue, ...(issue.sourceRef || loc ? { sourceRef: issue.sourceRef || loc!.id } : {}) };
    const key = `${normalized.severity}|${normalized.code}|${normalized.sourceRef || ''}`;
    if (this.issueKeys.has(key)) return;
    this.issueKeys.add(key);
    this.result.issues.push(normalized);
  }

  addEvalIssues(items: Array<{ severity: Issue['severity']; code: string; message: string }>, loc: SourceLocator, candidateId?: string): void {
    for (const item of items) {
      this.addIssue({ severity: item.severity, code: item.code, message: item.message, ...(candidateId ? { candidateId } : {}) }, loc);
    }
  }

  addWarning(text: string): void {
    if (this.warningSet.has(text)) return;
    this.warningSet.add(text);
    this.result.warnings = this.result.warnings || [];
    this.result.warnings.push(text);
  }

  addFormulaSummaryWarnings(sheet: NormalizedSheet, limit = 100): void {
    const addresses = sheet.formulaWithoutCache || [];
    let count = 0;
    for (const addr of addresses) {
      if (count >= limit) break;
      const pos = XLSX.utils.decode_cell(addr);
      const cell = sheetCell(sheet, pos.r, pos.c);
      if (!cell || cell.type !== 'formula' || cell.hasCachedValue) continue;
      const loc = this.locatorForCell(sheet, pos.r, pos.c, `无缓存公式 ${addr}`);
      this.addIssue({ severity: 'WARNING', code: 'FORMULA_NO_CACHE', message: '存在无缓存公式单元格，已标记未取值，绝不当作 0 分' }, loc);
      this.addWarning(`工作表存在无缓存公式单元格（如 ${sheet.sheetName}!${addr}），未按 0 分处理`);
      count++;
    }
  }

  finalize(): ParseResult {
    // Ensure every candidate locator is present in sourceRefs and sourceRef points to sourceRefs entries.
    const collect = (items: Array<{ sourceLocator: SourceLocator }>) => {
      for (const item of items) this.registerLocator(item.sourceLocator);
    };
    collect(this.result.roster);
    collect(this.result.participants);
    collect(this.result.scores);
    collect(this.result.ranks);
    collect(this.result.questions);
    collect(this.result.questionScores);
    collect(this.result.groupStats);
    this.result.sourceRefs = [...this.sourceMap.values()];
    if (this.result.warnings && this.result.warnings.length === 0) delete this.result.warnings;
    return this.result;
  }

  setSignature(adapterId: string, adapterVersion: string, region: SheetRegion, columns: NormalizedColumn[]): void {
    this.result.headerSignature = computeFormatFingerprint({
      headerPaths: columns.map((c) => c.headerPath),
      headerLevels: Math.max(1, region.headerRows.length),
      regionPurpose: region.purpose,
      adapterId,
      adapterVersion
    });
  }
}

export function makeCandidateId(prefix: string, parts: Array<string | number>): string {
  return `${prefix}_${parts.map((p) => String(p).replace(/[^\w:-]/g, '_')).join('_')}`;
}

export function bindingList(input: ParseInput): FieldBinding[] {
  return Array.isArray(input.mapping?.bindings) ? input.mapping.bindings : [];
}

export function bindingAt(mapping: ConfirmedMapping, columnIndex: number, target?: FieldBinding['target']): FieldBinding | undefined {
  const list = mapping?.bindings || [];
  return list.find((b) => b.columnIndex === columnIndex && (!target || b.target === target));
}

export function regionsForSheet(sheet: NormalizedSheet): SheetRegion[] {
  const meta = (sheet as Partial<import('../types').NormalizedSheetMeta>).regions;
  if (meta && meta.length) return meta;
  return detectRegions(sheet);
}

export function columnMetaForRegion(sheet: NormalizedSheet, region: SheetRegion): NormalizedColumn[] {
  const meta = sheet as Partial<import('../types').NormalizedSheetMeta>;
  if (meta.columns && region === regionsForSheet(sheet)[0]) {
    // Only trust cached columns when headerRows and range match first region.
    const first = meta.regions![0];
    if (first.headerRows.join(',') === region.headerRows.join(',') && first.range === region.range) return meta.columns;
  }
  return buildColumnsForRegion(sheet, region);
}

export function selectSheetRegionPairs(
  input: ParseInput,
  predicate: (region: SheetRegion, sheet: NormalizedSheet) => boolean
): Array<{ sheet: NormalizedSheet; region: SheetRegion; columns: NormalizedColumn[] }> {
  const sheets = input.normalized || [];
  const selectors = input.mapping?.sheetSelectors || [];
  const out: Array<{ sheet: NormalizedSheet; region: SheetRegion; columns: NormalizedColumn[] }> = [];
  const seen = new Set<string>();

  const pushUnique = (sheet: NormalizedSheet, region: SheetRegion) => {
    const key = `${sheet.sheetName}|${region.headerRows.join(',')}|${region.bodyStart}|${region.bodyEnd}|${region.purpose}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ sheet, region, columns: columnMetaForRegion(sheet, region) });
  };

  if (selectors.length) {
    for (const sel of selectors) {
      const targetSheets = sel.sheetName
        ? sheets.filter((s) => s.sheetName === sel.sheetName)
        : sheets;
      for (const sheet of targetSheets) {
        const all = regionsForSheet(sheet);
        const matched = all.find((reg) => {
          if (sel.purpose && reg.purpose !== sel.purpose) return false;
          if (sel.headerRows && sel.headerRows.length && reg.headerRows.join(',') !== sel.headerRows.join(',')) return false;
          if (sel.bodyStart !== undefined && reg.bodyStart !== sel.bodyStart) return false;
          if (sel.bodyEnd !== undefined && reg.bodyEnd !== sel.bodyEnd) return false;
          return true;
        }) || all.find((reg) => {
          if (sel.purpose && reg.purpose !== sel.purpose && predicate(reg, sheet)) return false;
          if (sel.headerRows && sel.headerRows.length && reg.headerRows.join(',') !== sel.headerRows.join(',')) return false;
          return predicate(reg, sheet) || Boolean(sel.headerRows?.length || sel.bodyStart !== undefined);
        });

        if (matched) {
          const useHeaderRows = sel.headerRows && sel.headerRows.length
            ? [...sel.headerRows]
            : (input.mapping.headerRows && input.mapping.headerRows.length ? [...input.mapping.headerRows] : matched.headerRows);
          const headerChanged = useHeaderRows.join(',') !== matched.headerRows.join(',');
          const nextHeaderRow = useHeaderRows[useHeaderRows.length - 1] + 1;
          const overridden: SheetRegion = {
            ...matched,
            headerRows: useHeaderRows,
            bodyStart: sel.bodyStart ?? (headerChanged ? nextHeaderRow : matched.bodyStart),
            bodyEnd: sel.bodyEnd ?? (headerChanged && matched.bodyEnd < nextHeaderRow ? Math.max(nextHeaderRow, sheet.maxRow) : matched.bodyEnd),
            purpose: sel.purpose ?? matched.purpose,
            ...(sel.range ? { range: sel.range } : {})
          };
          if (predicate(overridden, sheet) || sel.purpose || sel.headerRows?.length) pushUnique(sheet, overridden);
        } else if ((sel.headerRows && sel.headerRows.length) || sel.bodyStart !== undefined || (input.mapping.headerRows && input.mapping.headerRows.length)) {
          const headerRows = (sel.headerRows && sel.headerRows.length) ? sel.headerRows : (input.mapping.headerRows?.length ? input.mapping.headerRows : [0]);
          const lastH = headerRows[headerRows.length - 1];
          const bodyStart = sel.bodyStart ?? lastH + 1;
          const bodyEnd = sel.bodyEnd ?? Math.min(sheet.maxRow, bodyStart + 1000);
          const range = sel.range || XLSX.utils.encode_range({
            s: { r: headerRows[0], c: 0 },
            e: { r: Math.max(lastH, bodyEnd), c: Math.min(sheet.maxCol, 511) }
          });
          pushUnique(sheet, {
            sheetName: sheet.sheetName,
            range,
            headerRows,
            bodyStart,
            bodyEnd,
            purpose: sel.purpose || 'UNKNOWN'
          });
        }
      }
    }
    return out;
  }

  for (const sheet of sheets) {
    for (const region of regionsForSheet(sheet)) {
      const headerRows = input.mapping.headerRows?.length ? [...input.mapping.headerRows] : region.headerRows;
      const changed = headerRows.join(',') !== region.headerRows.join(',');
      const lastH = headerRows[headerRows.length - 1];
      const overridden: SheetRegion = changed
        ? {
            ...region,
            headerRows,
            bodyStart: lastH + 1,
            bodyEnd: Math.max(lastH, region.bodyEnd)
          }
        : region;
      if (predicate(overridden, sheet)) pushUnique(sheet, overridden);
    }
  }
  return out;
}

export function getRegionHeaderMatrix(wb: WorkbookSummary, region: SheetRegion): string[][] {
  const rpList = (wb as import('../types').ParserWorkbookSummary).regionPreviews;
  if (rpList && rpList.length) {
    const exact = rpList.find((p) =>
      p.sheetName === region.sheetName
      && p.headerRows.join(',') === region.headerRows.join(',')
      && p.bodyStart === region.bodyStart
    ) || rpList.find((p) => p.sheetName === region.sheetName && p.headerRows.join(',') === region.headerRows.join(','));
    if (exact) {
      const n = region.headerRows.length || exact.headerRowCount;
      return exact.rows.slice(0, Math.max(1, n));
    }
  }
  const sheet = wb.sheets?.find((s) => s.name === region.sheetName);
  const preview = sheet?.headerPreview || [];
  if (!preview.length) return [];
  const n = Math.max(1, region.headerRows?.length || 1);
  if (n > 1) {
    for (let i = 0; i + n <= preview.length; i++) {
      const windowRows = preview.slice(i, i + n);
      const subHits = windowRows[windowRows.length - 1].filter((t) => cleanText(t) === '分数' || isRankSubheader(t)).length;
      if (subHits >= 2) return windowRows;
    }
  }
  let bestIdx = 0;
  let bestScore = -1;
  for (let i = 0; i < preview.length; i++) {
    let s = 0;
    for (const raw of preview[i]) {
      const t = compactText(raw);
      if (!t) continue;
      if (isNameHeader(t)) s += 8;
      if (['序号', '性别', '考生号', '题目', '满分值', '名称', '总分', '学校'].includes(t)) s += 5;
      if (totalMetricForHeader(t)) s += 4;
      if (resolveIdentityField(t)) s += 3;
      if (resolveSubjectFromHeader(t)) s += 2;
    }
    if (s > bestScore) {
      bestScore = s;
      bestIdx = i;
    }
  }
  if (n === 1) return [preview[bestIdx] || []];
  const start = Math.max(0, Math.min(bestIdx - (n - 1), preview.length - n));
  return preview.slice(start, start + n);
}

export function headerPathsForProbe(wb: WorkbookSummary, region: SheetRegion, matrix?: string[][]): string[][] {
  const rpList = (wb as import('../types').ParserWorkbookSummary).regionPreviews;
  if (rpList) {
    const exact = rpList.find((p) =>
      p.sheetName === region.sheetName
      && p.headerRows.join(',') === region.headerRows.join(',')
      && p.bodyStart === region.bodyStart
    );
    if (exact && exact.headerPaths.length) return exact.headerPaths;
  }
  const rows = matrix || getRegionHeaderMatrix(wb, region);
  const width = rows.reduce((m, r) => Math.max(m, r.length), 0);
  const out: string[][] = [];
  for (let c = 0; c < width; c++) {
    const path: string[] = [];
    for (const r of rows) {
      const t = cleanText(r[c]);
      if (t && path[path.length - 1] !== t) path.push(t);
    }
    out.push(path);
  }
  return out;
}

function previewHeaderScore(row: string[]): number {
  const texts = row.map((t) => cleanText(t)).filter(Boolean);
  const compact = texts.map(compactText);
  if (compact.includes('题目') && (compact.includes('满分值') || compact.includes('满分'))) return 100;
  const hasName = texts.some((t) => isNameHeader(t));
  const totalHits = texts.filter((t) => totalMetricForHeader(t)).length;
  const subjHits = new Set(texts.map((t) => resolveSubjectFromHeader(t)).filter(Boolean)).size;
  if (hasName && compact.includes('序号')) return 92;
  if (hasName && (totalHits >= 1 || subjHits >= 2 || compact.includes('考生号'))) return 88;
  if (hasName) return 70;
  return 0;
}

function purposeFromPreviewHeader(row: string[], title?: string): SheetRegion['purpose'] {
  const compact = row.map(compactText);
  if (compact.includes('题目') && compact.includes('满分值')) {
    const t = cleanText(title);
    if (!compact.includes('答错名单') || ((t.includes('中学') || t.includes('学校') || t.includes('全部考生')) && !t.includes('班级'))) return 'GROUP_STATS';
    return 'QUESTION_STATS';
  }
  if (compact.includes('序号') && row.some(isNameHeader) && !compact.includes('总分')) return 'ROSTER';
  if (row.some(isNameHeader) && (compact.includes('总分') || row.some((t) => resolveSubjectFromHeader(t)))) return 'SCORES';
  return 'UNKNOWN';
}

export function pseudoRegionsForProbe(wb: WorkbookSummary): SheetRegion[] {
  if (wb.regions && wb.regions.length) return wb.regions;
  const out: SheetRegion[] = [];
  for (const s of wb.sheets || []) {
    const preview = s.headerPreview || [];
    if (!preview.length) continue;
    let hi = 0;
    let bestScore = -1;
    for (let i = 0; i < preview.length; i++) {
      const sc = previewHeaderScore(preview[i]);
      if (sc > bestScore) {
        bestScore = sc;
        hi = i;
      }
    }
    const headerIdxs = [hi];
    if (hi + 1 < preview.length) {
      const nextRow = preview[hi + 1] || [];
      const subTokens = nextRow.filter((t) => cleanText(t) === '分数' || isRankSubheader(t)).length;
      const curSubTokens = preview[hi].filter((t) => cleanText(t) === '分数' || isRankSubheader(t)).length;
      const parentTokens = preview[hi].filter((t) => cleanText(t) !== '').length;
      if (subTokens >= 2 && curSubTokens === 0 && parentTokens >= 3) headerIdxs.push(hi + 1);
    }
    const firstHeaderRow = preview[hi] || [];
    out.push({
      sheetName: s.name,
      range: XLSX.utils.encode_range({ s: { r: hi, c: 0 }, e: { r: Math.min(preview.length - 1, hi + 10), c: Math.max(0, firstHeaderRow.length - 1) } }),
      headerRows: headerIdxs,
      bodyStart: headerIdxs[headerIdxs.length - 1] + 1,
      bodyEnd: Math.min(preview.length - 1, hi + 6),
      purpose: purposeFromPreviewHeader(firstHeaderRow)
    });

    // Additional header blocks present in headerPreview (e.g. school group stats section).
    for (let i = hi + headerIdxs.length; i < preview.length; i++) {
      const sc = previewHeaderScore(preview[i]);
      if (sc >= 88 && i !== hi && !(i === hi + 1 && headerIdxs.length === 2)) {
        const row = preview[i];
        out.push({
          sheetName: s.name,
          range: XLSX.utils.encode_range({ s: { r: i, c: 0 }, e: { r: Math.min(preview.length - 1, i + 6), c: Math.max(0, row.length - 1) } }),
          headerRows: [i],
          bodyStart: i + 1,
          bodyEnd: Math.min(preview.length - 1, i + 6),
          purpose: purposeFromPreviewHeader(row, '学校')
        });
      }
    }
  }
  return out;
}

export function leafHeader(col: NormalizedColumn): string {
  return col.headerPath.length ? cleanText(col.headerPath[col.headerPath.length - 1]) : '';
}

export function metricSourceLabel(col: NormalizedColumn): string {
  const leaf = leafHeader(col);
  const parent = col.headerPath.length >= 2 ? cleanText(col.headerPath[col.headerPath.length - 2]) : '';
  if ((leaf === '分数' || leaf === '成绩') && parent) return parent;
  return leaf;
}

export interface ResolvedMetricColumn {
  descriptor: ScoreMetricDescriptor;
  maxU: number | null;
}

export function resolveScoreColumnMetric(col: NormalizedColumn, input: ParseInput): ResolvedMetricColumn | undefined {
  const label = metricSourceLabel(col);
  const b = bindingAt(input.mapping, col.columnIndex, 'score');
  const overrideBasis = b?.semantic?.scoreBasis || undefined;
  const base = metricDescriptorForHeader(label, input.mapping.options, {
    ...(overrideBasis ? { scoreBasis: overrideBasis } : {}),
    ...(b?.semantic?.kind && ['SUBJECT', 'TOTAL', 'COMBINATION'].includes(b.semantic.kind) ? { kind: b.semantic.kind } : {})
  });
  const customMetricCode = b?.semantic?.metricCode;
  let metricCode = base?.metricCode;
  if (customMetricCode && base?.subjectCode) {
    const autoPattern = `subject:${base.subjectCode}:raw`;
    const autoAssigned = `subject:${base.subjectCode}:assigned`;
    if (customMetricCode !== autoPattern && customMetricCode !== autoAssigned) metricCode = customMetricCode;
  } else if (customMetricCode) {
    metricCode = customMetricCode;
  }
  const customKind = b?.semantic?.kind;
  const kind: ScoreMetricDescriptor['kind'] = customKind === 'TOTAL' || customKind === 'COMBINATION' || customKind === 'SUBJECT'
    ? customKind
    : (base?.kind || (metricCode && metricCode.startsWith('total:') ? 'TOTAL' : 'SUBJECT'));

  if (!base && !customMetricCode && !b?.semantic?.subjectCode) return undefined;

  const subjectCode = b?.semantic?.subjectCode || base?.subjectCode || (metricCode ? subjectCodeFromMetricCode(metricCode) : undefined);
  const scoreBasis: ScoreMetricDescriptor['scoreBasis'] = overrideBasis
    ? (overrideBasis as ScoreMetricDescriptor['scoreBasis'])
    : (kind === 'SUBJECT' ? (input.mapping.options?.scoreBasisDefault || base?.scoreBasis || 'OTHER') : (base?.scoreBasis || 'OTHER'));
  const finalMetricCode = metricCode || (subjectCode ? (scoreBasis === 'ASSIGNED' ? `subject:${subjectCode}:assigned` : `subject:${subjectCode}:raw`) : 'metric:custom');
  const maxU = kind === 'SUBJECT'
    ? subjectMaxU(subjectCode, input.mapping.options, b?.semantic?.maxScore)
    : (normalizeMaxU(input.mapping.options?.maxScores?.[finalMetricCode]) ?? (b?.semantic?.maxScore ? normalizeMaxU(b.semantic.maxScore) : null));

  return {
    descriptor: {
      metricCode: finalMetricCode,
      metricLabel: b?.semantic?.metricLabel || cleanText(label) || finalMetricCode,
      kind,
      ...(subjectCode ? { subjectCode } : {}),
      scoreBasis,
      needsBasisConfirmation: scoreBasis === 'OTHER' || b?.semantic?.needsBasisConfirmation === 'true'
    },
    maxU
  };
}

export function subjectCodeFromMetricCode(metricCode: string): string | undefined {
  const m = /^subject:([a-zA-Z0-9_]+):/.exec(metricCode);
  return m ? m[1] : undefined;
}

export function makeConfirmedMappingDraft(
  adapterId: string,
  adapterVersion: string,
  fileKind: string,
  regions: SheetRegion[],
  bindings: FieldBinding[],
  options: ConfirmedMapping['options'] = {}
): ConfirmedMapping {
  const primary = regions[0];
  return {
    schemaVersion: 1,
    adapterId,
    adapterVersion,
    fileKind,
    sheetSelectors: regions.map((r) => ({
      sheetName: r.sheetName,
      purpose: r.purpose,
      range: r.range,
      headerRows: [...r.headerRows],
      bodyStart: r.bodyStart,
      bodyEnd: r.bodyEnd
    })),
    headerRows: primary ? [...primary.headerRows] : [],
    bindings,
    options
  };
}

export interface IdentityColumns {
  name?: NormalizedColumn;
  candidateNo?: NormalizedColumn;
  admissionNo?: NormalizedColumn;
  studentNo?: NormalizedColumn;
  classLabel?: NormalizedColumn;
  selectionGroup?: NormalizedColumn;
  schoolName?: NormalizedColumn;
  sequenceNo?: NormalizedColumn;
  gender?: NormalizedColumn;
}

export function findIdentityColumns(columns: NormalizedColumn[], mapping?: ConfirmedMapping): IdentityColumns {
  const out: IdentityColumns = {};
  const colByIndex = new Map(columns.map((c) => [c.columnIndex, c]));
  for (const b of mapping?.bindings || []) {
    const col = colByIndex.get(b.columnIndex);
    if (!col) continue;
    if (b.target === 'student.name' && !out.name) out.name = col;
    else if (b.target === 'classLabel' && !out.classLabel) out.classLabel = col;
    else if (b.target === 'selectionGroup' && !out.selectionGroup) out.selectionGroup = col;
    else if (b.target === 'student.identifier' && b.semantic?.kind) {
      const k = b.semantic.kind;
      if (k === 'CANDIDATE_NO' && !out.candidateNo) out.candidateNo = col;
      else if (k === 'ADMISSION_NO' && !out.admissionNo) out.admissionNo = col;
      else if (k === 'STUDENT_NO' && !out.studentNo) out.studentNo = col;
    }
  }
  for (const col of columns) {
    const f = resolveIdentityField(leafHeader(col));
    if (!f) continue;
    if (f === 'sequenceNo' || f === 'gender' || f === 'schoolName' || f === 'candidateNo' || f === 'admissionNo' || f === 'studentNo' || f === 'classLabel' || f === 'selectionGroup') {
      if (!out[f]) out[f] = col;
    } else if (f === 'name' && !out.name) {
      out.name = col;
    }
  }
  return out;
}

export function rowStatusOverrideFromBindings(
  sheet: NormalizedSheet,
  r: number,
  statusBindings: FieldBinding[],
  statusDict: Record<string, ValueStatus>
): { status: ValueStatus; rawText: string; columnIndex: number } | null {
  for (const b of statusBindings) {
    const cell = sheetCell(sheet, r, b.columnIndex);
    const text = cleanText(cell?.raw ?? '');
    if (!text) continue;
    const mapped = statusDict[text];
    if (mapped) return { status: mapped, rawText: text, columnIndex: b.columnIndex };
  }
  return null;
}

export function metricBindingsFromColumns(columns: NormalizedColumn[], mappingOptions?: ConfirmedMapping['options']): FieldBinding[] {
  const out: FieldBinding[] = [];
  let nameAdded = false;
  for (const col of columns) {
    const leaf = leafHeader(col);
    if (!leaf && col.headerPath.length === 0) continue;
    const id = resolveIdentityField(leaf);
    if (id === 'name' && !nameAdded) {
      nameAdded = true;
      out.push({ columnIndex: col.columnIndex, headerPath: col.headerPath, target: 'student.name', semantic: {}, required: true });
      continue;
    }
    if (id === 'candidateNo') {
      out.push({ columnIndex: col.columnIndex, headerPath: col.headerPath, target: 'student.identifier', semantic: { kind: 'CANDIDATE_NO' }, required: false });
      continue;
    }
    if (id === 'admissionNo') {
      out.push({ columnIndex: col.columnIndex, headerPath: col.headerPath, target: 'student.identifier', semantic: { kind: 'ADMISSION_NO' }, required: false });
      continue;
    }
    if (id === 'studentNo') {
      out.push({ columnIndex: col.columnIndex, headerPath: col.headerPath, target: 'student.identifier', semantic: { kind: 'STUDENT_NO' }, required: false });
      continue;
    }
    if (id === 'classLabel') {
      out.push({ columnIndex: col.columnIndex, headerPath: col.headerPath, target: 'classLabel', semantic: {}, required: false });
      continue;
    }
    if (id === 'selectionGroup') {
      out.push({ columnIndex: col.columnIndex, headerPath: col.headerPath, target: 'selectionGroup', semantic: {}, required: false });
      continue;
    }
    if (isRankSubheader(leaf)) {
      const parent = col.headerPath.length >= 2 ? col.headerPath[col.headerPath.length - 2] : '';
      const parentMetric = parent ? metricDescriptorForHeader(parent, mappingOptions) : undefined;
      const scopeType = resolveScopeType(leaf);
      out.push({
        columnIndex: col.columnIndex,
        headerPath: col.headerPath,
        target: 'rank',
        semantic: { scopeType, scopeLabel: leaf, ...(parentMetric ? { metricCode: parentMetric.metricCode } : {}) },
        required: false
      });
      continue;
    }
    const metricLabel = metricSourceLabel(col);
    const desc = metricDescriptorForHeader(metricLabel, mappingOptions);
    if (desc) {
      out.push({
        columnIndex: col.columnIndex,
        headerPath: col.headerPath,
        target: 'score',
        semantic: {
          metricCode: desc.metricCode,
          kind: desc.kind,
          ...(desc.subjectCode ? { subjectCode: desc.subjectCode } : {}),
          ...(desc.scoreBasis !== 'OTHER' ? { scoreBasis: desc.scoreBasis } : {})
        },
        required: false
      });
    }
  }
  return out;
}

export function isRepeatedOrNoteRow(sheet: NormalizedSheet, r: number, region: SheetRegion, columns?: NormalizedColumn[]): { skip: boolean; reason?: string } {
  const res = isSkippableBodyRow(sheet, r, region, columns);
  if (res.skip && res.reason === 'REPEATED_HEADER') return { skip: true, reason: 'REPEATED_HEADER' };
  if (res.skip && res.reason === 'TAIL_NOTE') return { skip: true, reason: 'TAIL_NOTE' };
  if (res.skip) return { skip: true, reason: res.reason || 'BLANK' };
  return { skip: false };
}

export function bodyRowBounds(sheet: NormalizedSheet, region: SheetRegion): number[] {
  return validBodyRows(sheet, region);
}

export function columnAllBlankMap(sheet: NormalizedSheet, region: SheetRegion, subjectCols: Array<{ col: NormalizedColumn; subjectCode?: string }>): Record<number, boolean> {
  const body = validBodyRows(sheet, region);
  const out: Record<number, boolean> = {};
  for (const { col } of subjectCols) {
    out[col.columnIndex] = body.every((r) => cleanText(sheetCell(sheet, r, col.columnIndex)?.raw ?? '') === '');
  }
  return out;
}

export function streamForScope(leafLabel: string, selectionGroup?: string | null): string | null {
  return resolveStream(leafLabel, selectionGroup);
}

export function compactIdentityValue(raw: unknown, display?: string | null): string | null {
  return identifierText(raw, display).value;
}

export function genericHeaderMatch(headerText: string): SuggestedFieldBinding['matchLevel'] {
  const t = compactText(headerText);
  if (!t) return 'UNKNOWN';
  if (isNameHeader(t) || ['序号', '性别', '考生号', '准考证号', '准考证编号', '学号', '选科组合', '行政班', '班级'].includes(t)) return 'EXACT';
  if (resolveSubjectFromHeader(t) || totalMetricForHeader(t)) return 'EXACT';
  if (['校内考号', '学生考号', '编号', '名字', '姓名全称', '班级名称', '选科', '状态', '状态说明', '缺考标记'].some((a) => t.includes(a))) return 'LIKELY';
  return 'UNKNOWN';
}

export function isNonEmptyHeaderText(t: string): boolean {
  return t !== '' && !isTailNoteText(t);
}

export function reasonList(...items: string[]): string[] {
  return items.filter(Boolean);
}

export function baseProbe(adapterId: string, matched: boolean, confidence: number, reasons: string[]): ProbeResult {
  return { adapterId, matched, confidence: Math.round(Math.max(0, Math.min(1, confidence)) * 100) / 100, reasons: reasonList(...reasons) };
}

export function regionPreviewByRegion(wb: WorkbookSummary, region: SheetRegion): RegionPreview | undefined {
  const list = (wb as import('../types').ParserWorkbookSummary).regionPreviews;
  return list?.find((p) => p.sheetName === region.sheetName && p.headerRows.join(',') === region.headerRows.join(',') && p.bodyStart === region.bodyStart);
}

export function nonEmptyColumnCount(region: SheetRegion, matrix: string[][], headerPaths: string[][]): number {
  const width = matrix.reduce((m, r) => Math.max(m, r.length), headerPaths.length);
  return width;
}

export function nonEmptyHeaderCells(sheet: NormalizedSheet, region: SheetRegion): number {
  let n = 0;
  for (const r of region.headerRows) n += nonEmptyColsInRow(sheet, r).length;
  return n;
}

export function mappingDraft(
  adapterId: string,
  confidence: number,
  label: string,
  mapping: ConfirmedMapping,
  warnings: string[]
): MappingDraft {
  return { adapterId, confidence, label, mapping, warnings };
}
