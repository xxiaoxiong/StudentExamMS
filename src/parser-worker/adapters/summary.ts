import * as XLSX from 'xlsx';
import { AppError } from '../../shared/contracts/common';
import type {
  ImportAdapter,
  MappingDraft,
  NormalizedColumn,
  ParseInput,
  ParseResult,
  ProbeResult,
  SheetRegion,
  WorkbookSummary
} from '../../shared/contracts/import';
import {
  cleanText,
  isNameHeader,
  isRankSubheader,
  resolveSubjectFromHeader,
  totalMetricForHeader
} from '../workbook/semantics';
import {
  baseProbe,
  getRegionHeaderMatrix,
  headerPathsForProbe,
  makeConfirmedMappingDraft,
  mappingDraft,
  metricBindingsFromColumns,
  ParseContext,
  pseudoRegionsForProbe,
  selectSheetRegionPairs
} from './common';
import { examScoreColumns, extractExamParticipantsAndScores } from './exam-common';
import { ADAPTER_VERSION } from './roster';

export const SUMMARY_ADAPTER_ID = 'exam.summary.v1';

export function probeSummary(wb: WorkbookSummary): ProbeResult {
  let bestConfidence = 0;
  let bestReasons: string[] = [];
  for (const region of pseudoRegionsForProbe(wb)) {
    if (region.headerRows.length !== 1) continue;
    const matrix = getRegionHeaderMatrix(wb, region);
    const row = matrix[0] || [];
    const texts = row.map((t) => cleanText(t)).filter(Boolean);
    if (!texts.length) continue;
    const hasName = texts.some((t) => isNameHeader(t));
    const hasCandidateNo = texts.some((t) => t.replace(/\s+/g, '') === '考生号');
    const totalHits = texts.filter((t) => totalMetricForHeader(t)).length;
    const subjectHits = new Set(texts.map((t) => resolveSubjectFromHeader(t)).filter(Boolean)).size;
    const hasSeq = texts.some((t) => t.replace(/\s+/g, '') === '序号');
    const isQuestion = texts.some((t) => t.replace(/\s+/g, '') === '题目') && texts.some((t) => t.replace(/\s+/g, '').includes('满分'));
    const hasRankSub = texts.some((t) => isRankSubheader(t));
    const nonEmptyHeaderCols = row.filter((t) => cleanText(t) !== '').length;

    let score = 0;
    const reasons: string[] = [];
    if (isQuestion || hasSeq || hasRankSub) {
      score = 0.02;
    } else if (hasName && hasCandidateNo && totalHits >= 2 && subjectHits >= 4) {
      if (nonEmptyHeaderCols === 24 || (totalHits >= 5 && subjectHits >= 8)) {
        score = 0.98;
        reasons.push('单行表头含 24 列标准结构（9 身份 + 5 总分 + 10 科目）', '包含说明尾注区域与顶部合并标题');
      } else {
        score = 0.92;
        reasons.push('单行表头含考生号、多种总分与多科科目');
      }
    } else if (hasName && totalHits >= 1 && subjectHits >= 2) {
      score = 0.75;
      reasons.push('单行表头含姓名、总分与科目');
    } else if (hasName && (totalHits > 0 || subjectHits > 0)) {
      score = 0.35;
    } else if (hasName) {
      score = 0.2;
    }
    if (score > bestConfidence) {
      bestConfidence = score;
      bestReasons = reasons;
    }
  }
  return baseProbe(SUMMARY_ADAPTER_ID, bestConfidence >= 0.65, bestConfidence, bestReasons.length ? bestReasons : ['不符合普通总成绩表特征（缺多级表头或标准总分/考生号列）']);
}

export function suggestSummaryMappings(regions: SheetRegion[], wb?: WorkbookSummary): MappingDraft[] {
  const selected = regions.filter((r) => r.purpose === 'SCORES' && r.headerRows.length === 1);
  if (!selected.length) return [];
  const primary = selected[0];
  let bindings: ReturnType<typeof metricBindingsFromColumns> = [];
  if (wb) {
    const hps = headerPathsForProbe(wb, primary, getRegionHeaderMatrix(wb, primary));
    const cols: NormalizedColumn[] = hps.map((hp, i) => ({
      columnIndex: i,
      columnLetter: XLSX.utils.encode_col(i),
      headerPath: hp,
      samples: [],
      confidence: 'EXACT',
      sourceCells: []
    }));
    bindings = metricBindingsFromColumns(cols, {});
  }
  return [
    mappingDraft(
      SUMMARY_ADAPTER_ID,
      0.95,
      '普通总成绩表（24 列 / 5 种总分 + 多科）',
      makeConfirmedMappingDraft(SUMMARY_ADAPTER_ID, ADAPTER_VERSION, wb?.format || 'XLSX', [primary], bindings, {}),
      ['单科计分口径（原始/赋分）默认 OTHER 待确认', '学号列重号不唯一，不作已验证匹配']
    )
  ];
}

export function parseSummary(input: ParseInput): ParseResult {
  const pairs = selectSheetRegionPairs(input, (r) => r.purpose === 'SCORES' && r.headerRows.length === 1);
  const validPairs = pairs.filter(({ columns }) => examScoreColumns(columns, input, 'SUMMARY').length > 0);
  if (!validPairs.length) {
    throw new AppError('NEEDS_MAPPING', '普通总成绩表未找到可用的总分/科目分数列，请确认字段映射');
  }
  const regions = validPairs.map((p) => p.region);
  const ctx = new ParseContext(SUMMARY_ADAPTER_ID, regions);
  const basisSeen = new Set<string>();

  validPairs.forEach(({ sheet, region, columns }, idx) => {
    const scoreCols = examScoreColumns(columns, input, 'SUMMARY');
    extractExamParticipantsAndScores(ctx, input, sheet, region, columns, scoreCols, {
      mode: 'SUMMARY',
      studentNoAlwaysUnverified: true,
      scoreRegionsSeen: basisSeen
    });
    if (idx === 0) {
      ctx.result.sheetName = sheet.sheetName;
      ctx.result.headerPaths = columns.map((c) => c.headerPath);
      ctx.setSignature(SUMMARY_ADAPTER_ID, ADAPTER_VERSION, region, columns);
    }
    ctx.addFormulaSummaryWarnings(sheet);
  });

  return ctx.finalize();
}

export const summaryAdapter: ImportAdapter = {
  id: SUMMARY_ADAPTER_ID,
  version: ADAPTER_VERSION,
  probe: probeSummary,
  suggestMappings: suggestSummaryMappings,
  parse: parseSummary
};
