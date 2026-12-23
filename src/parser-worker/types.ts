import type {
  FieldBinding,
  NormalizedSheet,
  SheetRegion,
  WorkbookSummary
} from '../shared/contracts/import';

/**
 * Region-local preview rows, pure metadata only (never full cell maps).
 * rows order: headerRows (in order) -> first 5 body rows -> last body row (if distinct) -> first tail note row (if any).
 * Row arrays are aligned to absolute 0-based column indices starting at colOffset (always 0).
 */
export interface RegionPreview {
  sheetName: string;
  range: string;
  title?: string;
  purpose: SheetRegion['purpose'];
  headerRows: number[];
  bodyStart: number;
  bodyEnd: number;
  colOffset: number;
  /** Number of leading entries in `rows` that are header rows (equals headerRows.length). */
  headerRowCount: number;
  headerPaths: string[][];
  rows: string[][];
}

export interface FormulaPreviewItem {
  sheetName: string;
  cell: string;
  formula: string;
  hasCachedValue: boolean;
}

export interface FormulaPreviewSummary {
  withCacheCount: number;
  withoutCacheCount: number;
  samples: FormulaPreviewItem[];
}

export type ParserWorkbookSummary = Omit<WorkbookSummary, 'sheets'> & {
  sheets: WorkbookSummary['sheets'];
  regionPreviews?: RegionPreview[];
  sampleRows?: Array<{ rowNumber: number; values: Record<string, string | number | null> }>;
  formulaSummary?: FormulaPreviewSummary;
};

/** NormalizedSheet enriched with per-sheet structural metadata (all JSON-serializable). */
export interface NormalizedSheetMeta extends NormalizedSheet {
  /** 0-based minimum non-empty row / column coordinates. */
  minRow: number;
  minCol: number;
  /** Columns for the first (primary) detected region; use buildColumnsForRegion for other regions. */
  columns: import('../shared/contracts/import').NormalizedColumn[];
  headerPaths: string[][];
  regions: SheetRegion[];
  /** 0-based tail note rows belonging to each region range (parallel to regions by index is not guaranteed; helper re-derives). */
  tailRows?: number[];
  formulaCells: Array<{ address: string; row: number; col: number; formula: string; hasCachedValue: boolean }>;
}

export interface ParserLimits {
  maxFileBytes: number;
  maxRows: number;
  maxCols: number;
  maxCells: number;
}

export const DEFAULT_PARSER_LIMITS: ParserLimits = {
  maxFileBytes: 50 * 1024 * 1024,
  maxRows: 100_000,
  maxCols: 512,
  maxCells: 2_000_000
};

export interface SuggestedFieldBinding extends FieldBinding {
  confidence: number;
  matchLevel: 'EXACT' | 'LIKELY' | 'UNKNOWN';
}
