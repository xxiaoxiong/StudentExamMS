export {
  handleParserRequest,
  readAndNormalizeWorkbook,
  normalizeSheet,
  probeAdapters,
  getAdapterRegistry,
  suggestAllMappings,
  parseWorkbookWithAdapter,
  parseTextMatrixToCandidates,
  suggestGenericBindings,
  parseNonFullScoreList,
  reconstructFromNonFullLists,
  runListReconstructionWithSummary
} from './api';
export type { ApiWorkbookSummary, ReconstructSummaryResult } from './api';

export { readWorkbookSecure, formatForPath } from './workbook/reader';
export { computePhysicalBounds, detectRegions, buildColumnsForRegion, buildHeaderPath, isSkippableBodyRow, buildWorkbookSummary, validBodyRows } from './workbook/normalize';
export { rosterAdapter } from './adapters/roster';
export { summaryAdapter } from './adapters/summary';
export { rankedSummaryAdapter } from './adapters/ranked-summary';
export { historyAnalysisAdapter } from './adapters/history-analysis';
export { genericAdapter } from './adapters/generic';
export { findAdapterById, pickAutoAdapter } from './adapters/registry';
