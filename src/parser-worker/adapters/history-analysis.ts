import { AppError, toPointsU } from '../../shared/contracts/common';
import type { ScopeType } from '../../shared/contracts/domain';
import { SUBJECT_ALIASES } from '../../shared/contracts/domain';
import type {
  GroupStatCandidate,
  ImportAdapter,
  MappingDraft,
  NormalizedColumn,
  NormalizedSheet,
  ParseInput,
  ParseResult,
  ProbeResult,
  QuestionCandidate,
  SheetRegion,
  WorkbookSummary
} from '../../shared/contracts/import';
import { parseNonFullScoreList } from '../domain/reconstruct';
import { sheetCell, validBodyRows } from '../workbook/normalize';
import { cleanText, compactText, externalCodeText } from '../workbook/semantics';
import {
  baseProbe,
  getRegionHeaderMatrix,
  leafHeader,
  makeCandidateId,
  makeConfirmedMappingDraft,
  mappingDraft,
  ParseContext,
  pseudoRegionsForProbe,
  selectSheetRegionPairs
} from './common';
import { ADAPTER_VERSION } from './roster';

export const HISTORY_ANALYSIS_ADAPTER_ID = 'exam.history-analysis.v1';
export const RATE_THRESHOLD_META = 'PASS=0.6,EXCELLENT=0.8,LOW=0.3';

export function probeHistoryAnalysis(wb: WorkbookSummary): ProbeResult {
  const regions = pseudoRegionsForProbe(wb);
  const matchedRegions: SheetRegion[] = [];
  for (const region of regions) {
    const matrix = getRegionHeaderMatrix(wb, region);
    if (!matrix.length) continue;
    const row = matrix[0] || [];
    const compact = row.map((t) => compactText(t));
    const hasQuestion = compact.includes('题目');
    const hasMax = compact.includes('满分值') || compact.includes('满分');
    const hasName = compact.includes('名称');
    if (hasQuestion && hasMax && (hasName || compact.includes('实考人数'))) matchedRegions.push(region);
  }

  if (!matchedRegions.length) {
    return baseProbe(HISTORY_ANALYSIS_ADAPTER_ID, false, 0.02, ['未找到包含题目/满分值/名称的题目分析表头']);
  }
  const hasTwoZones = matchedRegions.length >= 2
    || regions.some((r) => r.purpose === 'GROUP_STATS');
  const confidence = hasTwoZones ? 0.99 : 0.97;
  return baseProbe(HISTORY_ANALYSIS_ADAPTER_ID, true, confidence, [
    hasTwoZones ? '识别到紧挨的班级题目统计区与学校群体统计区（无空行分隔）' : '识别到题目统计表头',
    '列含题目/名称/满分值/实考人数及答错名单结构'
  ]);
}

export function suggestHistoryMappings(regions: SheetRegion[], wb?: WorkbookSummary): MappingDraft[] {
  const selected = regions.filter((r) => r.purpose === 'QUESTION_STATS' || r.purpose === 'GROUP_STATS');
  if (!selected.length) return [];
  const bindings: import('../../shared/contracts/import').FieldBinding[] = selected[0] ? [
    { columnIndex: 0, headerPath: ['题目'], target: 'question', semantic: { kind: 'externalCode' }, required: true },
    { columnIndex: 2, headerPath: ['满分值'], target: 'groupStat', semantic: { metricKind: 'MAX_U' }, required: false }
  ] : [];
  return [
    mappingDraft(
      HISTORY_ANALYSIS_ADAPTER_ID,
      0.97,
      '学科分析表（班级题目区 + 学校群体区）',
      makeConfirmedMappingDraft(HISTORY_ANALYSIS_ADAPTER_ID, ADAPTER_VERSION, wb?.format || 'XLSX', selected, bindings, {}),
      [
        '学校区仅产生群体统计（groupStats），绝不产生个人逐题分',
        '答错名单需确认语义为“未满分名单”并确认实考集合 S 后由导入层还原'
      ]
    )
  ];
}

interface HistoryColMap {
  code: number;
  name: number;
  max: number;
  valid?: number;
  std?: number;
  pass?: number;
  excellent?: number;
  min?: number;
  high?: number;
  diff?: number;
  low?: number;
  options: Array<{ letter: string; col: number }>;
  list?: number;
}

function findCol(columns: NormalizedColumn[], labels: string[]): number | undefined {
  const targets = new Set(labels.map(compactText));
  for (const col of columns) {
    const leaf = compactText(leafHeader(col));
    if (targets.has(leaf)) return col.columnIndex;
  }
  return undefined;
}

function buildHistoryColMap(columns: NormalizedColumn[], isSchool: boolean): HistoryColMap {
  const options: Array<{ letter: string; col: number }> = [];
  for (const letter of ['A', 'B', 'C', 'D']) {
    for (const col of columns) {
      if (cleanText(leafHeader(col)) === letter) {
        options.push({ letter, col: col.columnIndex });
        break;
      }
    }
  }
  return {
    code: findCol(columns, ['题目']) ?? 0,
    name: findCol(columns, ['名称', '题名']) ?? 1,
    max: findCol(columns, ['满分值', '满分', '分值']) ?? 2,
    valid: findCol(columns, ['实考人数', '实考人数（人）', '人数']),
    std: findCol(columns, ['标准差']),
    pass: findCol(columns, ['及格率']),
    excellent: findCol(columns, ['优秀率']),
    min: findCol(columns, ['最低分']),
    high: findCol(columns, ['最高分']),
    diff: findCol(columns, ['难度']),
    low: findCol(columns, ['低分率']),
    options,
    // Never bind list column for school regions.
    list: isSchool ? undefined : findCol(columns, ['答错名单'])
  };
}

function rawOf(sheet: NormalizedSheet, r: number, c: number | undefined): string | number | boolean | null {
  if (c === undefined) return null;
  const cell = sheetCell(sheet, r, c);
  return cell ? cell.raw : null;
}

function numOf(sheet: NormalizedSheet, r: number, c: number | undefined): number | null {
  if (c === undefined) return null;
  const raw = rawOf(sheet, r, c);
  if (typeof raw === 'number') return Number.isFinite(raw) ? raw : null;
  if (typeof raw === 'string' && raw.trim() !== '' && /^-?\d+(\.\d+)?$/.test(raw.trim())) return Number(raw.trim());
  return null;
}

interface ParsedHistoryRow {
  rowIndex: number;
  nodeKind: 'LEAF' | 'PAPER_SUMMARY';
  externalCode: string;
  displayNumber: string;
  parentExternalCode: string | null;
  maxU: number;
  sectionKey: string;
  answer: string | null;
  isObjective: boolean;
  optionStats: Record<string, number>;
  optionSources: Record<string, number>;
  listText: string;
  listSourceRefId: string;
  listHeader?: string;
  stats: Array<{ metricKind: string; valueNum: number; unit: string; colIndex: number; threshold?: string }>;
  validCount: number | null;
}

function parseRowsForRegion(
  ctx: ParseContext,
  sheet: NormalizedSheet,
  region: SheetRegion,
  columns: NormalizedColumn[],
  isSchool: boolean
): { rows: ParsedHistoryRow[]; explicitTokens: number; tokenCountReliable: boolean } {
  const cm = buildHistoryColMap(columns, isSchool);
  const bodyRows = validBodyRows(sheet, region, columns);
  const rows: ParsedHistoryRow[] = [];
  let explicitTokens = 0;
  let tokenCountReliable = true;

  for (const r of bodyRows) {
    const aText = cleanText(rawOf(sheet, r, cm.code));
    const bText = cleanText(rawOf(sheet, r, cm.name));
    const maxNum = numOf(sheet, r, cm.max);
    if (!aText && !bText) continue;

    const compactA = aText.replace(/\s+/g, '');
    const isSummaryByLabel =
      compactA.startsWith('客观') || compactA.startsWith('主观') || compactA.includes('全卷')
      || bText.includes('全卷') || /^题目数\s*\d+/.test(bText)
      || (aText !== '' && !/^-?\d+(\.\d+)?$/.test(aText) && compactA.endsWith('分'));

    const validCount = numOf(sheet, r, cm.valid);
    const optionStats: Record<string, number> = {};
    const optionSources: Record<string, number> = {};
    for (const opt of cm.options) {
      const v = numOf(sheet, r, opt.col);
      if (v !== null) {
        optionStats[opt.letter] = v;
        optionSources[opt.letter] = opt.col;
      }
    }

    const stats: ParsedHistoryRow['stats'] = [];
    const pushStat = (metricKind: string, colIndex: number | undefined, unit: string, threshold?: string) => {
      const v = numOf(sheet, r, colIndex);
      if (v === null || colIndex === undefined) return;
      stats.push({ metricKind, valueNum: v, unit, colIndex, ...(threshold !== undefined ? { threshold } : {}) });
    };
    pushStat('DIFFICULTY', cm.diff, 'ratio');
    pushStat('STDEV', cm.std, 'point');
    pushStat('PASS_RATE', cm.pass, 'ratio', RATE_THRESHOLD_META);
    pushStat('EXCELLENT_RATE', cm.excellent, 'ratio', RATE_THRESHOLD_META);
    pushStat('LOW_RATE', cm.low, 'ratio', RATE_THRESHOLD_META);
    pushStat('MIN', cm.min, 'point');
    pushStat('MAX', cm.high, 'point');
    if (validCount !== null && cm.valid !== undefined) {
      stats.push({ metricKind: 'VALID_COUNT', valueNum: validCount, unit: 'count', colIndex: cm.valid });
    }
    for (const opt of cm.options) {
      if (optionStats[opt.letter] !== undefined) {
        stats.push({ metricKind: 'OPTION_RATIO', valueNum: optionStats[opt.letter], unit: 'ratio', colIndex: opt.col, threshold: opt.letter });
      }
    }

    if (isSummaryByLabel || maxNum === null) {
      if (!isSummaryByLabel && maxNum === null) {
        ctx.addIssue(
          { severity: 'BLOCKER', code: 'HISTORY_MAX_UNKNOWN', message: `题目行缺少有效满分值（${aText || bText}），已跳过该行` },
          ctx.locatorForCell(sheet, r, cm.max, '满分值缺失')
        );
        continue;
      }
      const isObj = compactA.includes('客观');
      const isSubj = compactA.includes('主观');
      const extCode = compactA.includes('全卷') ? '全卷' : (isObj ? (aText || '客观分') : isSubj ? (aText || '主观分') : (aText || '汇总'));
      rows.push({
        rowIndex: r,
        nodeKind: 'PAPER_SUMMARY',
        externalCode: extCode,
        displayNumber: bText || aText,
        parentExternalCode: null,
        maxU: maxNum !== null ? toPointsU(String(maxNum)) : 0,
        sectionKey: isObj ? 'OBJECTIVE' : isSubj ? 'SUBJECTIVE' : 'ALL',
        answer: null,
        isObjective: false,
        optionStats,
        optionSources,
        listText: '',
        listSourceRefId: '',
        stats,
        validCount
      });
      continue;
    }

    const externalCode = externalCodeText(rawOf(sheet, r, cm.code)) || aText;
    const isAnswerLetter = /^[A-D](?:[、,，/]\s*[A-D])*$/.test(bText);
    const isObjective = isAnswerLetter || Object.keys(optionStats).length >= 2;
    const displayNumber = isObjective ? externalCode : (bText || externalCode);
    const parentMatch = !isObjective ? /^(\d+)\s*[（(]\s*\d+\s*[）)]/.exec(displayNumber) : null;
    const parentExternalCode = parentMatch ? parentMatch[1] : null;

    let listText = '';
    let listSourceRefId = '';
    let listHeader: string | undefined;
    if (!isSchool) {
      const listColIdx = cm.list;
      if (listColIdx !== undefined) {
        const rawList = rawOf(sheet, r, listColIdx);
        listText = rawList === null || rawList === undefined ? '' : String(rawList);
        listSourceRefId = ctx.locatorForCell(sheet, r, listColIdx, `题 ${externalCode} 答错名单`, { externalCode, rowNumber: r + 1 }).id;
        const listCol = columns.find((c) => c.columnIndex === listColIdx);
        listHeader = listCol && leafHeader(listCol) ? leafHeader(listCol) : '答错名单';
        const parsed = parseNonFullScoreList(listText);
        if (!parsed.complete) {
          tokenCountReliable = false;
          ctx.addIssue(
            { severity: 'BLOCKER', code: 'LIST_PARSE_INCOMPLETE', message: `题 ${externalCode} 答错名单未完整解析：${parsed.error || '未知格式'}，禁止据此推满分` },
            ctx.locatorForCell(sheet, r, listColIdx, '答错名单解析失败')
          );
        } else {
          explicitTokens += parsed.entries.length;
        }
      }
    }

    rows.push({
      rowIndex: r,
      nodeKind: 'LEAF',
      externalCode,
      displayNumber,
      parentExternalCode,
      maxU: toPointsU(String(maxNum)),
      sectionKey: isObjective ? 'OBJECTIVE' : 'SUBJECTIVE',
      answer: isAnswerLetter ? bText : null,
      isObjective,
      optionStats,
      optionSources,
      listText,
      listSourceRefId,
      ...(listHeader ? { listHeader } : {}),
      stats,
      validCount
    });
  }

  return { rows, explicitTokens, tokenCountReliable };
}

function resolveHistorySubject(input: ParseInput, title?: string): string {
  if (input.target.subjectCode) return input.target.subjectCode;
  const t = cleanText(title);
  for (const [alias, code] of Object.entries(SUBJECT_ALIASES)) {
    if (t.includes(alias)) return code;
  }
  return 'history';
}

export function parseHistoryAnalysis(input: ParseInput): ParseResult {
  const pairs = selectSheetRegionPairs(input, (r) => r.purpose === 'QUESTION_STATS' || r.purpose === 'GROUP_STATS');
  if (!pairs.length) throw new AppError('NEEDS_MAPPING', '未找到历史/学科分析表的题目统计区域');

  const classPair = pairs.find((p) => p.region.purpose === 'QUESTION_STATS') || pairs[0];
  const schoolPairs = pairs.filter((p) => p !== classPair);

  const classRegion: SheetRegion = { ...classPair.region, purpose: 'QUESTION_STATS' };
  const schoolRegions: SheetRegion[] = schoolPairs.map((p) => ({ ...p.region, purpose: 'GROUP_STATS' }));
  const allRegions = [classRegion, ...schoolRegions];
  const ctx = new ParseContext(HISTORY_ANALYSIS_ADAPTER_ID, allRegions);

  const classParsed = parseRowsForRegion(ctx, classPair.sheet, classRegion, classPair.columns, false);
  const subjectCode = resolveHistorySubject(input, classRegion.title);

  const leaves = classParsed.rows.filter((row) => row.nodeKind === 'LEAF');
  const classCm = buildHistoryColMap(classPair.columns, false);
  classParsed.rows.forEach((row, order) => {
    const loc = ctx.locatorForCell(classPair.sheet, row.rowIndex, classCm.code, '题目行来源', {
      externalCode: row.externalCode,
      nodeKind: row.nodeKind
    });
    const q: QuestionCandidate = {
      candidateId: makeCandidateId('q', [classPair.sheet.sheetName, row.rowIndex, row.externalCode]),
      sourceLocator: loc,
      rawText: cleanText(rawOf(classPair.sheet, row.rowIndex, classCm.code)),
      confidence: 0.98,
      subjectCode,
      externalCode: row.externalCode,
      displayNumber: row.displayNumber,
      ...(row.parentExternalCode ? { parentExternalCode: row.parentExternalCode } : { parentExternalCode: null }),
      nodeKind: row.nodeKind,
      sectionKey: row.sectionKey,
      maxU: row.maxU,
      countInTotal: row.nodeKind === 'LEAF',
      displayOrder: order + 1,
      answer: row.answer
    };
    ctx.result.questions.push(q);
  });

  ctx.result.historyRawLists = leaves.map((row) => ({
    externalCode: row.externalCode,
    maxU: row.maxU,
    listText: row.listText,
    sourceRefId: row.listSourceRefId,
    rowNumber: row.rowIndex + 1,
    ...(row.listHeader ? { listHeader: row.listHeader } : { listHeader: '答错名单' })
  }));

  const emitGroupStats = (sheet: NormalizedSheet, region: SheetRegion, rows: ParsedHistoryRow[], cohortScope: ScopeType) => {
    const scopeLabelMap: Record<ScopeType, string> = { CLASS: '班级', SCHOOL: '学校', DISTRICT: '区县', CITY: '市', PROVINCE: '省', OTHER: '群体' };
    const cohortLabel = region.title || (cohortScope === 'CLASS' ? '来源班级' : cohortScope === 'SCHOOL' ? '来源学校全体考生' : `来源${scopeLabelMap[cohortScope]}统计`);
    const populationKey = `${cohortScope}:${cohortLabel}`;
    for (const row of rows) {
      const hasOptions = Object.keys(row.optionStats).length > 0;
      for (let si = 0; si < row.stats.length; si++) {
        const st = row.stats[si];
        const loc = ctx.locatorForCell(sheet, row.rowIndex, st.colIndex, `${scopeLabelMap[cohortScope]}统计 ${row.externalCode} ${st.metricKind}`, {
          externalCode: row.externalCode,
          metricKind: st.metricKind,
          cohortScope
        });
        const g: GroupStatCandidate = {
          candidateId: makeCandidateId('gs', [cohortScope, sheet.sheetName, row.rowIndex, si, st.metricKind, st.threshold || '']),
          sourceLocator: loc,
          rawText: cleanText(rawOf(sheet, row.rowIndex, st.colIndex)),
          confidence: 0.98,
          subjectCode,
          questionExternalCode: row.externalCode,
          metricCode: null,
          cohortScope,
          cohortLabel,
          populationKey,
          metricKind: st.metricKind,
          valueNum: st.valueNum,
          unit: st.unit,
          validCount: row.validCount,
          ...(st.threshold !== undefined ? { threshold: st.threshold } : {}),
          ...(hasOptions ? { optionStats: { ...row.optionStats } } : {})
        };
        ctx.result.groupStats.push(g);
      }
    }
  };

  emitGroupStats(classPair.sheet, classRegion, classParsed.rows, 'CLASS');
  const totalExplicitTokens = classParsed.explicitTokens;
  const tokensReliable = classParsed.tokenCountReliable;
  schoolPairs.forEach((sp, idx) => {
    const sRegion = schoolRegions[idx];
    // Aggregate regions parse restricted to GROUP_STATS and never produce personal candidates.
    if (sRegion.purpose !== 'GROUP_STATS') return;
    const parsed = parseRowsForRegion(ctx, sp.sheet, sRegion, sp.columns, true);
    const title = sRegion.title || '';
    // Distinguish non-first aggregate regions by explicit title keywords (区县/市/省); keep SCHOOL default for school/ambiguous titles.
    const isDistrict = (/区县|区|县/.test(title)) && !/学校|校内|校区/.test(title);
    const isCity = (/市/.test(title)) && !/学校|校内|校区/.test(title);
    const isProvince = (/省/.test(title)) && !/学校|校内|校区/.test(title);
    const scope: ScopeType = isDistrict ? 'DISTRICT' : isCity ? 'CITY' : isProvince ? 'PROVINCE' : 'SCHOOL';
    emitGroupStats(sp.sheet, sRegion, parsed.rows, scope);
  });

  // Sanity guard: guarantee zero personal candidates from this adapter (lists are aggregate strings).
  ctx.result.questionScores = [];
  ctx.result.participants = [];
  ctx.result.roster = [];
  ctx.result.scores = [];

  const objectiveLeaves = leaves.filter((l) => l.sectionKey === 'OBJECTIVE');
  const subjectiveLeaves = leaves.filter((l) => l.sectionKey === 'SUBJECTIVE');
  ctx.result.headerPaths = classPair.columns.map((c) => c.headerPath);
  ctx.result.sheetName = classPair.sheet.sheetName;
  ctx.setSignature(HISTORY_ANALYSIS_ADAPTER_ID, ADAPTER_VERSION, classRegion, classPair.columns);
  ctx.addIssue({
    severity: 'INFO',
    code: 'HISTORY_STRUCTURE_SUMMARY',
    message: `识别计分叶题 ${leaves.length} 个（客观 ${objectiveLeaves.length}、主观 ${subjectiveLeaves.length}，满分合计 ${leaves.reduce((a, l) => a + (l.maxU || 0), 0) / 10000} 分）与 3 个不重复计分汇总节点；学校区仅统计群体数据`
  }, ctx.locatorForCell(classPair.sheet, classRegion.headerRows[0], 0, '题目统计表头'));
  ctx.addIssue({
    severity: 'INFO',
    code: 'HISTORY_LIST_TOKEN_SUMMARY',
    message: `${leaves.length} 个计分叶题来源名单显式 token 摘要：${tokensReliable ? totalExplicitTokens : '存在未完整解析名单'} 个；解析阶段不推定满分、不绑定 S，逐人还原由导入层确认实考集合后执行`
  }, ctx.locatorForCell(classPair.sheet, classRegion.headerRows[0], 0, '名单摘要'));

  if (input.mapping?.options?.listSemantics) {
    ctx.addIssue({
      severity: 'INFO',
      code: 'LIST_SEMANTICS_OPTION_RECORDED',
      message: `用户映射记录了名单语义选项 ${input.mapping.options.listSemantics}；仍需导入层确认实考集合 S 与官方分对账后才可提交还原分`
    });
  }

  return ctx.finalize();
}

export const historyAnalysisAdapter: ImportAdapter = {
  id: HISTORY_ANALYSIS_ADAPTER_ID,
  version: ADAPTER_VERSION,
  probe: probeHistoryAnalysis,
  suggestMappings: suggestHistoryMappings,
  parse: parseHistoryAnalysis
};
