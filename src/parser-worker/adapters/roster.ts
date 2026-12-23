import { AppError } from '../../shared/contracts/common';
import type {
  FieldBinding,
  ImportAdapter,
  MappingDraft,
  ParseInput,
  ParseResult,
  ProbeResult,
  SheetRegion,
  WorkbookSummary
} from '../../shared/contracts/import';
import { validBodyRows, sheetCell } from '../workbook/normalize';
import { cleanText, identifierText, isNameHeader, resolveSubjectFromHeader, totalMetricForHeader } from '../workbook/semantics';
import {
  baseProbe,
  bindingList,
  findIdentityColumns,
  getRegionHeaderMatrix,
  headerPathsForProbe,
  leafHeader,
  makeCandidateId,
  makeConfirmedMappingDraft,
  mappingDraft,
  ParseContext,
  pseudoRegionsForProbe,
  selectSheetRegionPairs
} from './common';

export const ROSTER_ADAPTER_ID = 'roster.v1';
export const ADAPTER_VERSION = '1.0.0';

export function probeRoster(wb: WorkbookSummary): ProbeResult {
  let bestConfidence = 0;
  let bestReasons: string[] = [];
  for (const region of pseudoRegionsForProbe(wb)) {
    if (region.headerRows.length !== 1) continue;
    const matrix = getRegionHeaderMatrix(wb, region);
    const texts = matrix.flat().map((t) => cleanText(t)).filter(Boolean);
    const hasSeq = texts.some((t) => t.replace(/\s+/g, '') === '序号');
    const hasGender = texts.some((t) => t.replace(/\s+/g, '') === '性别');
    const hasName = texts.some((t) => isNameHeader(t));
    const hasExamId = texts.some((t) => ['考生号', '准考证号', '学号'].includes(t));
    const hasScores = texts.some((t) => totalMetricForHeader(t) || resolveSubjectFromHeader(t));
    let score = 0;
    const reasons: string[] = [];
    if (hasSeq && hasName && hasGender && !hasScores) {
      score = region.purpose === 'ROSTER' ? 0.98 : 0.95;
      reasons.push('表头含序号、姓名、性别且无成绩/科目列', region.title ? '存在表上方标题行' : '无干扰标题');
      if (!hasExamId) reasons.push('未含考生号/学号列，序号不作学号');
    } else if (hasSeq && hasName && !hasScores) {
      score = 0.8;
      reasons.push('表头含序号、姓名（性别列缺失）');
    } else if (hasName && hasGender && !hasScores && !hasExamId && !hasSeq) {
      score = 0.7;
      reasons.push('表头含姓名与性别');
    }
    if (score > bestConfidence) {
      bestConfidence = score;
      bestReasons = reasons;
    }
  }
  return baseProbe(ROSTER_ADAPTER_ID, bestConfidence >= 0.65, bestConfidence, bestReasons.length ? bestReasons : ['不符合花名册表头特征']);
}

function suggestRosterBindings(regions: SheetRegion[], wb?: WorkbookSummary): { bindings: FieldBinding[]; selected: SheetRegion[] } {
  const selected = regions.filter((r) => r.purpose === 'ROSTER');
  const targetRegions = selected.length ? selected : regions.slice(0, 1);
  const out: FieldBinding[] = [];
  const seenTargets = new Set<string>();
  for (const r of targetRegions) {
    let headerPaths: string[][] = [];
    if (wb) headerPaths = headerPathsForProbe(wb, r, getRegionHeaderMatrix(wb, r));
    for (let i = 0; i < headerPaths.length; i++) {
      const hp = headerPaths[i] || [];
      const leaf = hp[hp.length - 1] || '';
      const common = { columnIndex: i, headerPath: hp };
      if (isNameHeader(leaf) && !seenTargets.has('name')) {
        seenTargets.add('name');
        out.push({ ...common, target: 'student.name', semantic: {}, required: true });
      } else if (leaf === '性别' && !seenTargets.has('gender')) {
        seenTargets.add('gender');
      } else if (leaf === '学号' && !seenTargets.has('studentNo')) {
        seenTargets.add('studentNo');
        out.push({ ...common, target: 'student.identifier', semantic: { kind: 'STUDENT_NO' }, required: false });
      } else if (leaf === '考生号' && !seenTargets.has('candidateNo')) {
        seenTargets.add('candidateNo');
        out.push({ ...common, target: 'student.identifier', semantic: { kind: 'CANDIDATE_NO' }, required: false });
      }
    }
  }
  return { bindings: out, selected: targetRegions };
}

export function suggestRosterMappings(regions: SheetRegion[], wb?: WorkbookSummary): MappingDraft[] {
  const { bindings, selected } = suggestRosterBindings(regions, wb);
  if (!selected.length) return [];
  const fileKind = wb?.format || 'XLSX';
  return [
    mappingDraft(
      ROSTER_ADAPTER_ID,
      0.95,
      '花名册（序号/姓名/性别）',
      makeConfirmedMappingDraft(ROSTER_ADAPTER_ID, ADAPTER_VERSION, fileKind, selected, bindings, {}),
      ['序号仅作为顺序号 sequenceNo，绝不写入学号 studentNo']
    )
  ];
}

export function parseRoster(input: ParseInput): ParseResult {
  const pairs = selectSheetRegionPairs(input, (r) => r.purpose === 'ROSTER');
  if (!pairs.length) throw new AppError('NEEDS_MAPPING', '未找到符合花名册特征的区域，请确认或手动映射');

  const parsedRegions: SheetRegion[] = [];
  const ctx = new ParseContext(ROSTER_ADAPTER_ID, parsedRegions);
  const userBindings = bindingList(input);
  const nameFreq = new Map<string, number>();
  let studentNoNumericNoted = false;

  for (const { sheet, region, columns } of pairs) {
    const idCols = findIdentityColumns(columns, input.mapping);
    if (!idCols.name) {
      throw new AppError('NEEDS_MAPPING', '花名册缺少姓名列，请确认字段映射');
    }
    const isFirstRegion = parsedRegions.length === 0;
    parsedRegions.push(region);
    const nameCol = idCols.name;
    if (isFirstRegion) {
      ctx.result.headerPaths = columns.map((c) => c.headerPath);
      ctx.result.sheetName = sheet.sheetName;
      ctx.setSignature(ROSTER_ADAPTER_ID, ADAPTER_VERSION, region, columns);
    }

    const seqExplicit = userBindings.find((b) => b.semantic?.field === 'sequenceNo');
    const seqCol = seqExplicit
      ? columns.find((c) => c.columnIndex === seqExplicit.columnIndex) || idCols.sequenceNo
      : idCols.sequenceNo;
    const genderCol = idCols.gender;
    const bodyRows = validBodyRows(sheet, region, columns);

    for (const r of bodyRows) {
      const nameCell = sheetCell(sheet, r, nameCol.columnIndex);
      const name = cleanText(nameCell?.raw);
      if (!name) {
        const loc = ctx.locatorForCell(sheet, r, nameCol.columnIndex, '花名册姓名缺失');
        ctx.addIssue({ severity: 'BLOCKER', code: 'MISSING_STUDENT_NAME', message: '数据行姓名缺失，未生成候选' }, loc);
        continue;
      }
      if (isNameHeader(name) && name.replace(/\s+/g, '') === leafHeader(nameCol).replace(/\s+/g, '')) continue;

      const seqRaw = seqCol ? sheetCell(sheet, r, seqCol.columnIndex) : undefined;
      const seqInfo = seqRaw ? identifierText(seqRaw.raw, seqRaw.display) : { value: null };
      const genderCell = genderCol ? sheetCell(sheet, r, genderCol.columnIndex) : undefined;
      const gender = genderCell && cleanText(genderCell.raw) ? cleanText(genderCell.raw) : null;

      const identifiers: Array<{ kind: 'STUDENT_NO' | 'CANDIDATE_NO' | 'ADMISSION_NO' | 'OTHER'; value: string }> = [];
      const pushId = (col: typeof idCols.studentNo, kind: 'STUDENT_NO' | 'CANDIDATE_NO' | 'ADMISSION_NO') => {
        if (!col) return;
        // Never let 序号 column leak into identifiers even if headers were misdetected.
        if (leafHeader(col).replace(/\s+/g, '') === '序号') return;
        const cell = sheetCell(sheet, r, col.columnIndex);
        const info = identifierText(cell?.raw, cell?.display);
        if (!info.value) return;
        identifiers.push({ kind, value: info.value });
        if (kind === 'STUDENT_NO' && info.numericSource && !studentNoNumericNoted) {
          studentNoNumericNoted = true;
          ctx.addIssue({ severity: 'WARNING', code: 'NUMERIC_IDENTIFIER_FORMAT', message: '数值型学号已转为文本，原表可能已丢失前导 0，需人工确认' }, ctx.locatorForCell(sheet, r, col.columnIndex, '数值型学号'));
        }
      };
      pushId(idCols.studentNo, 'STUDENT_NO');
      pushId(idCols.candidateNo, 'CANDIDATE_NO');
      pushId(idCols.admissionNo, 'ADMISSION_NO');

      const loc = ctx.locatorForCell(sheet, r, nameCol.columnIndex, '花名册学生姓名', { sequenceNo: seqInfo.value });
      const candidateId = makeCandidateId('roster', [sheet.sheetName, r]);
      const cand = {
        candidateId,
        sourceLocator: loc,
        rawText: cleanText(nameCell?.raw ?? name),
        confidence: 0.98,
        name,
        sequenceNo: seqInfo.value,
        gender,
        identifiers,
        sourceKind: 'DIRECT_CELL' as const
      };
      ctx.result.roster.push(cand);
      const norm = name.replace(/\s+/g, '');
      nameFreq.set(norm, (nameFreq.get(norm) || 0) + 1);
      if ((nameFreq.get(norm) || 0) > 1) {
        ctx.addIssue({ severity: 'WARNING', code: 'DUPLICATE_ROSTER_NAME', message: '花名册中存在重复姓名，需人工确认是否同名不同人', candidateId }, loc);
      }
    }
    ctx.addFormulaSummaryWarnings(sheet);
  }

  return ctx.finalize();
}

export const rosterAdapter: ImportAdapter = {
  id: ROSTER_ADAPTER_ID,
  version: ADAPTER_VERSION,
  probe: probeRoster,
  suggestMappings: suggestRosterMappings,
  parse: parseRoster
};
