import path from 'node:path';
import { AppError } from '../shared/contracts/common';
import type {
  ConfirmedMapping,
  ImportAdapter,
  ImportTarget,
  MappingDraft,
  NormalizedSheet,
  ParseResult,
  ProbeResult,
  WorkbookSummary
} from '../shared/contracts/import';
import { readWorkbookSecure } from './workbook/reader';
import { buildWorkbookSummary, normalizeSheet } from './workbook/normalize';
import { getAdapterRegistry, pickAutoAdapter, probeAdapters, suggestAllMappings, findAdapterById } from './adapters/registry';
import { GENERIC_ADAPTER_ID } from './adapters/generic';
import type { ParserWorkbookSummary } from './types';

export type ApiWorkbookSummary = ParserWorkbookSummary & {
  probes?: ProbeResult[];
  mappingDrafts?: MappingDraft[];
};

export { normalizeSheet, probeAdapters, getAdapterRegistry, suggestAllMappings };
export { parseTextMatrixToCandidates, suggestGenericBindings } from './adapters/generic';
export {
  parseNonFullScoreList,
  reconstructFromNonFullLists,
  runListReconstructionWithSummary
} from './domain/reconstruct-summary';
export type { ReconstructSummaryResult } from './domain/reconstruct-summary';

function annotateProbe(summary: ApiWorkbookSummary): void {
  const probes = probeAdapters(summary);
  const auto = pickAutoAdapter(probes);
  const top = probes[0];
  summary.probedAdapterId = auto ? auto.adapterId : (top ? top.adapterId : GENERIC_ADAPTER_ID);
  summary.probedConfidence = auto ? auto.confidence : (top ? top.confidence : 0);
  summary.probes = probes;
  summary.mappingDrafts = suggestAllMappings(summary, summary.regions);
}

function safeDisplayName(filePath: string, override?: unknown, fallback?: string): string {
  if (typeof override === 'string' && override.trim()) return path.basename(override.trim());
  return path.basename(filePath || fallback || 'workbook');
}

function normalizeMapping(input: Partial<ConfirmedMapping> | undefined, adapter: ImportAdapter, format: string): ConfirmedMapping {
  const m = input || {};
  return {
    schemaVersion: 1,
    adapterId: typeof m.adapterId === 'string' && m.adapterId ? m.adapterId : adapter.id,
    adapterVersion: m.adapterVersion || adapter.version,
    ...(m.ruleId !== undefined ? { ruleId: m.ruleId } : {}),
    ...(m.ruleVersion !== undefined ? { ruleVersion: m.ruleVersion } : {}),
    fileKind: m.fileKind || format,
    sheetSelectors: Array.isArray(m.sheetSelectors) ? m.sheetSelectors : [],
    headerRows: Array.isArray(m.headerRows) ? [...m.headerRows] : [],
    bindings: Array.isArray(m.bindings) ? m.bindings : [],
    options: m.options && typeof m.options === 'object' ? m.options : {}
  };
}

function defaultMappingForAdapter(adapter: ImportAdapter, summary: ParserWorkbookSummary): ConfirmedMapping {
  const drafts = adapter.suggestMappings(summary.regions || [], summary);
  if (drafts.length) return normalizeMapping(drafts[0].mapping, adapter, summary.format);
  const preferredPurpose = adapter.id === 'roster.v1' ? 'ROSTER' : adapter.id === 'exam.history-analysis.v1' ? 'QUESTION_STATS' : 'SCORES';
  const firstRegion = (summary.regions || []).find((r) => r.purpose === preferredPurpose) || summary.regions?.[0];
  return normalizeMapping({
    adapterId: adapter.id,
    sheetSelectors: firstRegion ? [{ sheetName: firstRegion.sheetName, purpose: firstRegion.purpose }] : [],
    headerRows: firstRegion ? firstRegion.headerRows : []
  }, adapter, summary.format);
}

export function readAndNormalizeWorkbook(filePath: string): { summary: WorkbookSummary; normalized: NormalizedSheet[] } {
  const data = readWorkbookSecure(filePath);
  const summary: ApiWorkbookSummary = buildWorkbookSummary({
    fileName: data.fileName,
    fileSha256: data.fileSha256,
    format: data.format,
    normalized: data.normalized
  });
  annotateProbe(summary);
  return { summary, normalized: data.normalized };
}

export function parseWorkbookWithAdapter(
  adapterId: string,
  normalizedSheets: NormalizedSheet[],
  target: ImportTarget,
  mapping?: ConfirmedMapping,
  fileSha256 = ''
): ParseResult {
  const adapter = findAdapterById(adapterId);
  if (!adapter) throw new AppError('NEEDS_MAPPING', `未注册的解析适配器：${adapterId}`);
  const enriched = (normalizedSheets || []).map((ns) => {
    const meta = ns as Partial<import('./types').NormalizedSheetMeta>;
    return meta.regions ? (ns as import('./types').NormalizedSheetMeta) : normalizeSheet(ns);
  });
  const summary: ApiWorkbookSummary = buildWorkbookSummary({
    fileName: 'normalized-workbook',
    ...(fileSha256 ? { fileSha256 } : {}),
    format: 'XLSX',
    normalized: enriched
  });
  annotateProbe(summary);
  const effectiveMapping = mapping ? normalizeMapping(mapping, adapter, summary.format) : defaultMappingForAdapter(adapter, summary);
  return adapter.parse({
    workbook: summary,
    normalized: enriched,
    target,
    mapping: effectiveMapping,
    fileSha256
  });
}

function validateTarget(raw: unknown): ImportTarget {
  if (!raw || typeof raw !== 'object') {
    throw new AppError('INVALID_ARGUMENT', 'parseWorkbook 缺少导入目标 target');
  }
  const t = raw as Partial<ImportTarget>;
  if (t.kind !== 'ROSTER' && t.kind !== 'EXAM') {
    throw new AppError('INVALID_ARGUMENT', 'target.kind 必须为 ROSTER 或 EXAM');
  }
  return t as ImportTarget;
}

export async function handleParserRequest(op: string, payload: Record<string, unknown>): Promise<unknown> {
  const body: Record<string, unknown> = payload && typeof payload === 'object' ? payload : {};

  if (op === 'inspectWorkbook' || op === 'readWorkbook') {
    if (typeof body.filePath !== 'string' || !body.filePath) throw new AppError('INVALID_ARGUMENT', '缺少文件路径 filePath');
    const data = readWorkbookSecure(body.filePath, body);
    const summary: ApiWorkbookSummary = buildWorkbookSummary({
      fileName: safeDisplayName(body.filePath, body.fileName, data.fileName),
      fileSha256: data.fileSha256,
      format: data.format,
      normalized: data.normalized
    });
    annotateProbe(summary);
    return summary;
  }

  if (op === 'parseWorkbook') {
    if (typeof body.filePath !== 'string' || !body.filePath) throw new AppError('INVALID_ARGUMENT', '缺少文件路径 filePath');
    const target = validateTarget(body.target);
    const data = readWorkbookSecure(body.filePath, body);
    const summary: ApiWorkbookSummary = buildWorkbookSummary({
      fileName: safeDisplayName(body.filePath, body.fileName, data.fileName),
      fileSha256: data.fileSha256,
      format: data.format,
      normalized: data.normalized
    });
    annotateProbe(summary);

    let adapter: ImportAdapter | undefined;
    let effectiveMapping: ConfirmedMapping;

    if (body.mapping !== undefined && body.mapping !== null) {
      if (typeof body.mapping !== 'object') throw new AppError('INVALID_ARGUMENT', 'mapping 必须为对象');
      const rawMapping = body.mapping as Partial<ConfirmedMapping>;
      adapter = findAdapterById(rawMapping.adapterId);
      if (!adapter) throw new AppError('NEEDS_MAPPING', `未注册的映射适配器：${rawMapping.adapterId || '(空)'}`);
      effectiveMapping = normalizeMapping(rawMapping, adapter, summary.format);
    } else {
      const probes = summary.probes || [];
      const auto = pickAutoAdapter(probes);
      if (!auto) {
        throw new AppError('NEEDS_MAPPING', '无法高置信唯一识别表格格式（需置信度 ≥0.65 且无接近候选），请先确认字段映射');
      }
      adapter = findAdapterById(auto.adapterId);
      if (!adapter) throw new AppError('NEEDS_MAPPING', '未找到匹配适配器，请手动映射');
      effectiveMapping = defaultMappingForAdapter(adapter, summary);
      // Ensure sheetSelectors match what the adapter actually parses by default.
      if (!effectiveMapping.sheetSelectors.length) {
        effectiveMapping = normalizeMapping({
          ...effectiveMapping,
          sheetSelectors: (summary.regions || [])
            .filter((r) => adapter!.id === 'roster.v1' ? r.purpose === 'ROSTER' : adapter!.id === 'exam.history-analysis.v1' ? (r.purpose === 'QUESTION_STATS' || r.purpose === 'GROUP_STATS') : r.purpose === 'SCORES')
            .map((r) => ({ sheetName: r.sheetName, purpose: r.purpose, headerRows: r.headerRows, bodyStart: r.bodyStart, bodyEnd: r.bodyEnd, range: r.range }))
        }, adapter, summary.format);
      }
    }

    const parseResult = adapter.parse({
      workbook: summary,
      normalized: data.normalized,
      target,
      mapping: effectiveMapping,
      fileSha256: data.fileSha256
    });

    // Summary intentionally omits full `normalized` cells maps; parseResult carries candidates + locators only.
    return { summary, parseResult };
  }

  throw new AppError('INVALID_ARGUMENT', `不支持的解析操作：${String(op)}`);
}
