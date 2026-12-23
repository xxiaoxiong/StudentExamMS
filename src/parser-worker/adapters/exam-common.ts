import type {
  NormalizedColumn,
  NormalizedSheet,
  ParseInput,
  ParticipantCandidate,
  ScoreCandidate,
  SheetRegion,
  SourceLocator
} from '../../shared/contracts/import';
import { sheetCell, validBodyRows } from '../workbook/normalize';
import { cleanText, identifierText, isRankSubheader, isNameHeader, mergedStatusDictionary } from '../workbook/semantics';
import { evaluateScoreCell, computeParticipantState } from '../validation/score-validation';
import {
  bindingAt,
  bindingList,
  columnAllBlankMap,
  findIdentityColumns,
  leafHeader,
  makeCandidateId,
  ParseContext,
  resolveScoreColumnMetric,
  rowStatusOverrideFromBindings,
  type ResolvedMetricColumn
} from './common';

export interface ExtractedExamData {
  scoreColumns: Array<{ col: NormalizedColumn; metric: ResolvedMetricColumn }>;
}

export function examScoreColumns(columns: NormalizedColumn[], input: ParseInput, mode: 'SUMMARY' | 'RANKED'): Array<{ col: NormalizedColumn; metric: ResolvedMetricColumn }> {
  const hasUserScoreBindings = bindingList(input).some((b) => b.target === 'score');
  const out: Array<{ col: NormalizedColumn; metric: ResolvedMetricColumn }> = [];
  for (const col of columns) {
    const leaf = leafHeader(col);
    if (isRankSubheader(leaf)) continue;
    if (hasUserScoreBindings) {
      if (!bindingAt(input.mapping, col.columnIndex, 'score')) continue;
      const metric = resolveScoreColumnMetric(col, input);
      if (metric) out.push({ col, metric });
      continue;
    }
    if (mode === 'RANKED' && leaf !== '分数' && leaf !== '成绩') continue;
    const metric = resolveScoreColumnMetric(col, input);
    if (metric) out.push({ col, metric });
  }
  return out;
}

export function extractExamParticipantsAndScores(
  ctx: ParseContext,
  input: ParseInput,
  sheet: NormalizedSheet,
  region: SheetRegion,
  columns: NormalizedColumn[],
  scoreCols: Array<{ col: NormalizedColumn; metric: ResolvedMetricColumn }>,
  options: { mode: 'SUMMARY' | 'RANKED'; studentNoAlwaysUnverified: boolean; scoreRegionsSeen: Set<string> }
): void {
  const idCols = findIdentityColumns(columns, input.mapping);
  if (!idCols.name) return;
  const nameCol = idCols.name;
  const bodyRows = validBodyRows(sheet, region, columns);
  const statusDict = mergedStatusDictionary(input.mapping.options);
  const statusBindings = input.mapping?.bindings?.filter((b) => b.target === 'status') || [];

  const subjectCols = scoreCols
    .filter((x) => x.metric.descriptor.kind === 'SUBJECT' && x.metric.descriptor.subjectCode)
    .map((x) => ({ col: x.col, subjectCode: x.metric.descriptor.subjectCode }));
  const allBlankMap = columnAllBlankMap(sheet, region, subjectCols);

  const studentNoCounts = new Map<string, number>();
  for (const r of bodyRows) {
    if (idCols.studentNo) {
      const info = identifierText(sheetCell(sheet, r, idCols.studentNo.columnIndex)?.raw, sheetCell(sheet, r, idCols.studentNo.columnIndex)?.display).value;
      if (info) studentNoCounts.set(info, (studentNoCounts.get(info) || 0) + 1);
    }
  }
  if (idCols.studentNo && (options.studentNoAlwaysUnverified || [...studentNoCounts.values()].some((n) => n > 1))) {
    const headerLoc = ctx.locatorForCell(sheet, region.headerRows[0], idCols.studentNo.columnIndex, '学号列表头', { headerPath: idCols.studentNo.headerPath });
    const hasDuplicate = [...studentNoCounts.values()].some((n) => n > 1);
    ctx.addIssue(
      hasDuplicate
        ? { severity: 'WARNING', code: 'STUDENT_NO_UNVERIFIED_DUPLICATES', message: '来源学号存在重号，已标记 identifiersUnverified，仅作辅助提示，不作已验证身份匹配' }
        : { severity: 'INFO', code: 'STUDENT_NO_UNVERIFIED', message: '学号未核验，identifiersUnverified 已置为 true，仅作辅助提示' },
      headerLoc
    );
  }

  const basisWarned = options.scoreRegionsSeen;
  for (const r of bodyRows) {
    const nameCell = sheetCell(sheet, r, nameCol.columnIndex);
    const name = cleanText(nameCell?.raw);
    if (!name) {
      const loc = ctx.locatorForCell(sheet, r, nameCol.columnIndex, '姓名缺失');
      ctx.addIssue({ severity: 'BLOCKER', code: 'MISSING_STUDENT_NAME', message: '成绩行必填姓名缺失，未生成参与者候选' }, loc);
      continue;
    }
    if (isNameHeader(name)) {
      const loc = ctx.locatorForCell(sheet, r, nameCol.columnIndex, '重复表头残留');
      ctx.addIssue({ severity: 'INFO', code: 'REPEATED_HEADER_SKIPPED', message: '跳过重复出现的表头行，不作为学生候选' }, loc);
      continue;
    }

    const participantCandidateId = makeCandidateId('part', [sheet.sheetName, r]);
    const idValue = (col?: NormalizedColumn): { value: string | null; numericSource: boolean } => {
      if (!col) return { value: null, numericSource: false };
      const cell = sheetCell(sheet, r, col.columnIndex);
      return identifierText(cell?.raw, cell?.display);
    };
    const textField = (col?: NormalizedColumn): string | null => {
      if (!col) return null;
      const s = cleanText(sheetCell(sheet, r, col.columnIndex)?.raw);
      return s || null;
    };

    const candInfo = idValue(idCols.candidateNo);
    const admInfo = idValue(idCols.admissionNo);
    const stuInfo = idValue(idCols.studentNo);
    const selectionGroup = textField(idCols.selectionGroup);

    const rowOverride = rowStatusOverrideFromBindings(sheet, r, statusBindings, statusDict);
    const rowScores: ScoreCandidate[] = [];
    let firstTotalLoc: SourceLocator | null = null;

    for (const { col, metric } of scoreCols) {
      const cell = sheetCell(sheet, r, col.columnIndex);
      const subjectCode = metric.descriptor.kind === 'SUBJECT' ? metric.descriptor.subjectCode : undefined;
      const evalOut = evaluateScoreCell({
        cell,
        maxU: metric.maxU,
        ...(subjectCode ? { subjectCode } : {}),
        selectionGroup,
        columnAllBlank: Boolean(allBlankMap[col.columnIndex]),
        statusDict,
        rowStatusOverride: rowOverride ? { status: rowOverride.status, rawText: rowOverride.rawText } : null
      });
      const loc = ctx.locatorForCell(sheet, r, col.columnIndex, metric.descriptor.metricLabel, {
        headerPath: col.headerPath,
        metricCode: metric.descriptor.metricCode,
        rowNumber: r + 1
      });
      if (metric.descriptor.kind === 'TOTAL' && !firstTotalLoc) firstTotalLoc = loc;
      const candidateId = makeCandidateId('score', [sheet.sheetName, r, col.columnIndex]);
      const rawText = cell?.type === 'formula'
        ? (cell.raw !== null ? String(cell.raw) : `=${cell.formula || ''}`)
        : (cell && cell.raw !== null && cell.raw !== undefined ? String(cell.raw) : '');
      const scoreCand: ScoreCandidate = {
        candidateId,
        sourceLocator: loc,
        rawText,
        confidence: 0.98,
        participantCandidateId,
        studentName: name,
        metricCode: metric.descriptor.metricCode,
        metricLabel: metric.descriptor.metricLabel,
        kind: metric.descriptor.kind,
        ...(subjectCode ? { subjectCode } : {}),
        scoreBasis: metric.descriptor.scoreBasis,
        maxU: metric.maxU,
        pointsU: evalOut.pointsU,
        valueStatus: evalOut.valueStatus,
        ...(evalOut.statusHint ? { statusHint: evalOut.statusHint } : {}),
        ...(metric.descriptor.needsBasisConfirmation ? { needsBasisConfirmation: true } : {})
      };
      rowScores.push(scoreCand);
      ctx.addEvalIssues(evalOut.issues, loc, candidateId);
      for (const w of evalOut.warnings) ctx.addWarning(w);

      if (metric.descriptor.needsBasisConfirmation && subjectCode) {
        const basisKey = `basis:${metric.descriptor.metricCode}`;
        if (!basisWarned.has(basisKey)) {
          basisWarned.add(basisKey);
          ctx.addIssue(
            { severity: 'WARNING', code: 'SCORE_BASIS_UNCONFIRMED', message: '单科列计分口径（原始/赋分）待确认' },
            ctx.locatorForCell(sheet, region.headerRows[0], col.columnIndex, '单科表头计分口径')
          );
        }
      }
    }

    const participantState = computeParticipantState(rowScores);
    const participant: ParticipantCandidate = {
      candidateId: participantCandidateId,
      sourceLocator: ctx.locatorForCell(sheet, r, nameCol.columnIndex, '考生姓名', { rowNumber: r + 1 }),
      rawText: cleanText(nameCell?.raw ?? name),
      confidence: 0.98,
      name,
      candidateNo: candInfo.value,
      admissionNo: admInfo.value,
      studentNo: stuInfo.value,
      schoolName: textField(idCols.schoolName),
      classLabel: textField(idCols.classLabel),
      selectionGroup,
      participantState,
      identifiersUnverified: options.studentNoAlwaysUnverified || stuInfo.numericSource || candInfo.numericSource || admInfo.numericSource
    };
    ctx.result.participants.push(participant);
    ctx.result.scores.push(...rowScores);

    const hasTotalValue = rowScores.some((s) => s.kind === 'TOTAL' && s.valueStatus === 'VALID' && s.pointsU !== null);
    const hasAbsentSubject = rowScores.some((s) => s.kind === 'SUBJECT' && s.valueStatus === 'ABSENT');
    if (hasTotalValue && hasAbsentSubject) {
      ctx.addIssue(
        { severity: 'WARNING', code: 'TOTAL_WITH_ABSENT_SUBJECT', message: '来源总分有值但部分单科缺考，保留来源总分事实，不自行重算或覆盖', candidateId: participantCandidateId },
        firstTotalLoc || participant.sourceLocator
      );
    }
    if (candInfo.numericSource || stuInfo.numericSource || admInfo.numericSource) {
      const key = `numeric-id:${sheet.sheetName}`;
      if (!basisWarned.has(key)) {
        basisWarned.add(key);
        ctx.addIssue({ severity: 'WARNING', code: 'NUMERIC_IDENTIFIER_FORMAT', message: '存在数值型编号，转字符串后已标记未核验，原表前导 0 可能丢失' }, participant.sourceLocator);
      }
    }
  }
}
