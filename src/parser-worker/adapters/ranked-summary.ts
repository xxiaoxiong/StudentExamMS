import * as XLSX from 'xlsx';
import { AppError } from '../../shared/contracts/common';
import type {
  ImportAdapter,
  MappingDraft,
  NormalizedColumn,
  ParseInput,
  ParseResult,
  ProbeResult,
  RankCandidate,
  SheetRegion,
  WorkbookSummary
} from '../../shared/contracts/import';
import type { ScopeType } from '../../shared/contracts/domain';
import { sheetCell, validBodyRows } from '../workbook/normalize';
import { cleanText, isRankSubheader, metricDescriptorForHeader, resolveScopeType, resolveStream } from '../workbook/semantics';
import { evaluateRankCell } from '../validation/score-validation';
import {
  baseProbe,
  bindingAt,
  getRegionHeaderMatrix,
  headerPathsForProbe,
  leafHeader,
  makeCandidateId,
  makeConfirmedMappingDraft,
  mappingDraft,
  metricBindingsFromColumns,
  ParseContext,
  pseudoRegionsForProbe,
  selectSheetRegionPairs
} from './common';
import { examScoreColumns, extractExamParticipantsAndScores } from './exam-common';
import { ADAPTER_VERSION } from './roster';

export const RANKED_SUMMARY_ADAPTER_ID = 'exam.ranked-summary.v1';

export function probeRankedSummary(wb: WorkbookSummary): ProbeResult {
  let bestConfidence = 0;
  let bestReasons: string[] = [];
  for (const region of pseudoRegionsForProbe(wb)) {
    if (region.headerRows.length < 2) continue;
    const matrix = getRegionHeaderMatrix(wb, region);
    if (matrix.length < 2) continue;
    const parentRow = matrix[0];
    const subRow = matrix[matrix.length - 1];
    const scoreSub = subRow.filter((t) => cleanText(t) === '分数').length;
    const rankSub = subRow.filter((t) => isRankSubheader(t)).length;
    const parentMetrics = parentRow.filter((t) => cleanText(t) !== '').length;
    const headerPaths = headerPathsForProbe(wb, region, matrix);
    const width = Math.max(matrix[0].length, headerPaths.length);

    let score = 0;
    const reasons: string[] = [];
    if (scoreSub >= 3 && rankSub >= 5 && parentMetrics >= 3) {
      if (scoreSub >= 10 || width >= 60) {
        score = 0.99;
        reasons.push(`多级合并表头（${region.headerRows.length} 行表头），${scoreSub} 个分数列 + ${rankSub} 个排名子列`, '横向父级指标合并与纵向身份列合并可完整还原');
      } else {
        score = 0.85;
        reasons.push('多行合并表头含分数与多范围排名子列');
      }
    } else if (scoreSub >= 1 && rankSub >= 2) {
      score = 0.4;
    }
    if (score > bestConfidence) {
      bestConfidence = score;
      bestReasons = reasons;
    }
  }
  return baseProbe(RANKED_SUMMARY_ADAPTER_ID, bestConfidence >= 0.65, bestConfidence, bestReasons.length ? bestReasons : ['不符合含排名多级表头结构']);
}

export function suggestRankedSummaryMappings(regions: SheetRegion[], wb?: WorkbookSummary): MappingDraft[] {
  const selected = regions.filter((r) => (r.purpose === 'SCORES' || r.purpose === 'RANKS') && r.headerRows.length >= 2);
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
      RANKED_SUMMARY_ADAPTER_ID,
      0.97,
      '含排名总成绩表（99 列多级合并表头）',
      makeConfirmedMappingDraft(RANKED_SUMMARY_ADAPTER_ID, ADAPTER_VERSION, wb?.format || 'XLSX', [primary], bindings, {}),
      [
        '分数 metricCode 与普通总成绩表一致，可互补/交叉核对',
        '省市区校班排名按 scopeType + stream + 原标签独立记录（保留 *）',
        '来源未给真实群体人数 N，不从最大名次反推人数'
      ]
    )
  ];
}

function metricCodeForRankColumn(col: NormalizedColumn, scoreCols: Array<{ col: NormalizedColumn; metric: { descriptor: { metricCode: string } } }>, input: ParseInput): string {
  const b = bindingAt(input.mapping, col.columnIndex, 'rank');
  if (b?.semantic?.metricCode) return b.semantic.metricCode;
  const parent = col.headerPath.length >= 2 ? cleanText(col.headerPath[col.headerPath.length - 2]) : '';
  if (parent) {
    const desc = metricDescriptorForHeader(parent, input.mapping.options);
    if (desc) return desc.metricCode;
  }
  let best: { col: NormalizedColumn; metric: { descriptor: { metricCode: string } } } | undefined;
  for (const sc of scoreCols) {
    if (sc.col.columnIndex < col.columnIndex) best = sc;
  }
  if (!best && scoreCols.length) best = scoreCols[0];
  return best ? best.metric.descriptor.metricCode : 'total:source:general';
}

export function parseRankedSummary(input: ParseInput): ParseResult {
  const pairs = selectSheetRegionPairs(input, (r) => (r.purpose === 'SCORES' || r.purpose === 'RANKS') && r.headerRows.length >= 2);
  if (!pairs.length) throw new AppError('NEEDS_MAPPING', '未找到含排名的多行表头区域，请确认映射');

  const regions = pairs.map((p) => p.region);
  const ctx = new ParseContext(RANKED_SUMMARY_ADAPTER_ID, regions);
  const basisSeen = new Set<string>();
  let overlapDetected = false;

  pairs.forEach(({ sheet, region, columns }, pairIdx) => {
    const scoreCols = examScoreColumns(columns, input, 'RANKED');
    extractExamParticipantsAndScores(ctx, input, sheet, region, columns, scoreCols, {
      mode: 'RANKED',
      studentNoAlwaysUnverified: true,
      scoreRegionsSeen: basisSeen
    });

    const participantById = new Map(ctx.result.participants.map((p) => [p.candidateId, p]));
    const hasRankBindings = (input.mapping?.bindings || []).some((b) => b.target === 'rank');
    const rankCols = columns.filter((col) => {
      if (hasRankBindings) return Boolean(bindingAt(input.mapping, col.columnIndex, 'rank'));
      return isRankSubheader(leafHeader(col));
    });

    const bodyRows = validBodyRows(sheet, region, columns);
    for (const r of bodyRows) {
      const participantCandidateId = makeCandidateId('part', [sheet.sheetName, r]);
      const participant = participantById.get(participantCandidateId);
      if (!participant) continue;

      const rowRanksByMetric = new Map<string, Map<ScopeType, RankCandidate>>();
      for (const col of rankCols) {
        const leaf = leafHeader(col);
        const b = bindingAt(input.mapping, col.columnIndex, 'rank');
        const scopeType: ScopeType = (b?.semantic?.scopeType ? resolveScopeType(b.semantic.scopeType) : resolveScopeType(leaf)) as ScopeType;
        const scopeLabel = b?.semantic?.scopeLabel || leaf;
        const metricCode = metricCodeForRankColumn(col, scoreCols, input);
        const cell = sheetCell(sheet, r, col.columnIndex);
        const evalOut = evaluateRankCell(cell);
        const stream = resolveStream(scopeLabel, participant.selectionGroup);
        const populationKey = b?.semantic?.populationKey || `${scopeType}:${stream || 'ALL'}:${scopeLabel}`;
        const loc = ctx.locatorForCell(sheet, r, col.columnIndex, scopeLabel, {
          headerPath: col.headerPath,
          metricCode,
          scopeType,
          populationKey
        });
        const candidateId = makeCandidateId('rank', [sheet.sheetName, r, col.columnIndex]);
        const rawText = cell?.type === 'formula'
          ? (cell.raw !== null ? String(cell.raw) : `=${cell.formula || ''}`)
          : (cell && cell.raw !== null && cell.raw !== undefined ? String(cell.raw) : '');
        const rankCand: RankCandidate = {
          candidateId,
          sourceLocator: loc,
          rawText,
          confidence: 0.97,
          participantCandidateId,
          studentName: participant.name,
          metricCode,
          scopeType,
          scopeLabel,
          populationKey,
          rankValue: evalOut.rankValue,
          status: evalOut.status,
          stream,
          rawLabel: leaf || scopeLabel
        };
        ctx.result.ranks.push(rankCand);
        ctx.addEvalIssues(evalOut.issues, loc, candidateId);
        for (const w of evalOut.warnings) ctx.addWarning(w);

        if (evalOut.status === 'VALID' && evalOut.rankValue !== null) {
          let byScope = rowRanksByMetric.get(metricCode);
          if (!byScope) {
            byScope = new Map<ScopeType, RankCandidate>();
            rowRanksByMetric.set(metricCode, byScope);
          }
          byScope.set(scopeType, rankCand);
        }
      }

      for (const byScope of rowRanksByMetric.values()) {
        const p = byScope.get('PROVINCE');
        const c = byScope.get('CITY');
        const d = byScope.get('DISTRICT');
        if (p && c && d && p.rankValue !== null && p.rankValue === c.rankValue && c.rankValue === d.rankValue) {
          overlapDetected = true;
        }
      }
    }

    if (pairIdx === 0) {
      ctx.result.sheetName = sheet.sheetName;
      ctx.result.headerPaths = columns.map((c) => c.headerPath);
      ctx.setSignature(RANKED_SUMMARY_ADAPTER_ID, ADAPTER_VERSION, region, columns);
    }
    ctx.addFormulaSummaryWarnings(sheet);
  });

  if (overlapDetected) {
    ctx.addIssue({
      severity: 'WARNING',
      code: 'PROVINCE_CITY_DISTRICT_RANK_OVERLAP',
      message: '省、市、区县三列排名存在数值相等：已按各自原标签独立记录为不同 scope，列含义待确认且无真实 N 不可计算百分位'
    });
  }
  ctx.addIssue({
    severity: 'WARNING',
    code: 'POPULATION_SIZE_UNKNOWN',
    message: '排名群体人数 N 未在来源中给出，不从最大名次反推人数，保持 N 未知且不计算百分位'
  });

  return ctx.finalize();
}

export const rankedSummaryAdapter: ImportAdapter = {
  id: RANKED_SUMMARY_ADAPTER_ID,
  version: ADAPTER_VERSION,
  probe: probeRankedSummary,
  suggestMappings: suggestRankedSummaryMappings,
  parse: parseRankedSummary
};
