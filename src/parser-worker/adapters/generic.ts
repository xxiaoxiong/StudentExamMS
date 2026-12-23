import * as XLSX from 'xlsx';
import { AppError } from '../../shared/contracts/common';
import type {
  ConfirmedMapping,
  FieldBinding,
  GroupStatCandidate,
  QuestionCandidate,
  QuestionScoreCandidate,
  ImportAdapter,
  ImportTarget,
  MappingDraft,
  NormalizedColumn,
  NormalizedSheet,
  ParseInput,
  ParseResult,
  ProbeResult,
  RankCandidate,
  ScoreCandidate,
  SheetRegion,
  SourceLocator,
  WorkbookSummary
} from '../../shared/contracts/import';
import { buildColumnsForRegion, buildWorkbookSummary, normalizeSheet, sheetCell, validBodyRows } from '../workbook/normalize';
import {
  cleanText,
  compactText,
  identifierText,
  isNameHeader,
  isRankSubheader,
  mergedStatusDictionary,
  normalizeMaxU,
  resolveScopeType,
  resolveStream,
  resolveSubjectFromHeader,
  subjectMaxU
} from '../workbook/semantics';
import { computeParticipantState, evaluateRankCell, evaluateScoreCell } from '../validation/score-validation';
import type { SuggestedFieldBinding } from '../types';
import {
  baseProbe,
  makeCandidateId,
  makeConfirmedMappingDraft,
  mappingDraft,
  ParseContext,
  rowStatusOverrideFromBindings,
  selectSheetRegionPairs,
  type ResolvedMetricColumn
} from './common';
import { ADAPTER_VERSION } from './roster';

export const GENERIC_ADAPTER_ID = 'mapped.generic.v1';

const SCORE_BASES = new Set(['RAW', 'ASSIGNED', 'SOURCE_COMPOSITE', 'CALCULATED_RAW', 'CALCULATED_ASSIGNED', 'OTHER']);

export function probeGeneric(_wb: WorkbookSummary): ProbeResult {
  return baseProbe(GENERIC_ADAPTER_ID, false, 0.15, ['通用映射适配器从不自动猜测套用，仅在用户确认字段绑定后运行']);
}

export function suggestGenericBindings(columns: NormalizedColumn[]): SuggestedFieldBinding[] {
  const out: SuggestedFieldBinding[] = [];
  const seen = new Set<string>();

  for (const col of columns) {
    const leaf = cleanText(col.headerPath[col.headerPath.length - 1] || '');
    const norm = compactText(leaf);
    if (!norm) continue;
    const base = {
      columnIndex: col.columnIndex,
      headerPath: col.headerPath.length ? col.headerPath : [leaf],
      required: false
    };

    if (isNameHeader(norm)) {
      if (seen.has('student.name')) continue;
      seen.add('student.name');
      out.push({ ...base, target: 'student.name', semantic: {}, required: true, confidence: 0.8, matchLevel: 'EXACT' });
      continue;
    }
    if (norm === '名字' && !seen.has('student.name')) {
      seen.add('student.name');
      out.push({ ...base, target: 'student.name', semantic: {}, required: true, confidence: 0.6, matchLevel: 'LIKELY' });
      continue;
    }

    if (['考生号', '考号', '考生编号', '校内考号', '学生考号'].includes(norm)) {
      if (!seen.has('candidateNo')) {
        seen.add('candidateNo');
        out.push({ ...base, target: 'student.identifier', semantic: { kind: 'CANDIDATE_NO' }, confidence: norm === '考号' || norm === '考生号' ? 0.8 : 0.7, matchLevel: norm === '考生号' || norm === '考号' ? 'EXACT' : 'LIKELY' });
      }
      continue;
    }
    if (['准考证号', '准考证编号', '准考证'].includes(norm)) {
      if (!seen.has('admissionNo')) {
        seen.add('admissionNo');
        out.push({ ...base, target: 'student.identifier', semantic: { kind: 'ADMISSION_NO' }, confidence: 0.8, matchLevel: 'EXACT' });
      }
      continue;
    }
    if (['学号', '学校学号', '学籍号', '校内编号'].includes(norm)) {
      if (!seen.has('studentNo')) {
        seen.add('studentNo');
        out.push({ ...base, target: 'student.identifier', semantic: { kind: 'STUDENT_NO' }, confidence: 0.75, matchLevel: norm === '学号' ? 'EXACT' : 'LIKELY' });
      }
      continue;
    }
    if (norm === '编号' && !seen.has('studentNo')) {
      seen.add('studentNo');
      out.push({ ...base, target: 'student.identifier', semantic: { kind: 'STUDENT_NO' }, confidence: 0.5, matchLevel: 'LIKELY' });
      continue;
    }

    if (['行政班', '班级', '班别', '班级名称'].includes(norm) && !seen.has('classLabel')) {
      seen.add('classLabel');
      out.push({ ...base, target: 'classLabel', semantic: {}, confidence: norm === '行政班' || norm === '班级' ? 0.78 : 0.65, matchLevel: norm === '行政班' || norm === '班级' ? 'EXACT' : 'LIKELY' });
      continue;
    }
    if (['选科组合', '选科', '科目组合'].includes(norm) && !seen.has('selectionGroup')) {
      seen.add('selectionGroup');
      out.push({ ...base, target: 'selectionGroup', semantic: {}, confidence: 0.75, matchLevel: 'EXACT' });
      continue;
    }
    if (['缺考标记', '状态', '状态说明', '考试状态'].includes(norm) && !seen.has('status')) {
      seen.add('status');
      out.push({ ...base, target: 'status', semantic: { statusColumn: 'true' }, confidence: 0.65, matchLevel: norm === '状态' ? 'EXACT' : 'LIKELY' });
      continue;
    }
    if (isRankSubheader(norm)) {
      const scopeType = resolveScopeType(norm);
      out.push({ ...base, target: 'rank', semantic: { scopeType, scopeLabel: leaf }, confidence: 0.7, matchLevel: 'LIKELY' });
      continue;
    }
    const subject = resolveSubjectFromHeader(leaf);
    if (subject) {
      out.push({
        ...base,
        target: 'score',
        semantic: { subjectCode: subject, kind: 'SUBJECT', metricCode: `subject:${subject}:raw` },
        confidence: col.headerPath.length && norm !== compactText(col.headerPath[0]) ? 0.75 : 0.8,
        matchLevel: 'EXACT'
      });
      continue;
    }
    if (['总分', '总分成绩', '总成绩'].includes(norm)) {
      out.push({ ...base, target: 'score', semantic: { kind: 'TOTAL', metricCode: 'total:source:general' }, confidence: 0.75, matchLevel: norm === '总分' ? 'EXACT' : 'LIKELY' });
    }
  }
  return out;
}

export function suggestGenericMappings(regions: SheetRegion[], wb?: WorkbookSummary): MappingDraft[] {
  if (!regions.length) return [];
  const primary = regions[0];
  let columns: NormalizedColumn[] = [];
  if (wb) {
    const rp = (wb as import('../types').ParserWorkbookSummary).regionPreviews?.find((p) => p.sheetName === primary.sheetName && p.headerRows.join(',') === primary.headerRows.join(','));
    const hps = rp?.headerPaths || (rp?.rows[0] || []).map((t) => (cleanText(t) ? [cleanText(t)] : []));
    columns = hps.map((hp, i): NormalizedColumn => ({
      columnIndex: i,
      columnLetter: XLSX.utils.encode_col(i),
      headerPath: hp,
      samples: [],
      confidence: 'EXACT',
      sourceCells: []
    })).filter((c) => c.headerPath.length > 0);
  }
  const suggested = suggestGenericBindings(columns);
  const avg = suggested.length ? suggested.reduce((a, b) => a + b.confidence, 0) / suggested.length : 0.4;
  const confidence = Math.max(0.4, Math.min(0.8, Math.round(avg * 100) / 100));
  const options: ConfirmedMapping['options'] = {
    statusDictionary: { 是: 'ABSENT', 缺考: 'ABSENT', 未扫描: 'NOT_SCANNED', 未选考: 'NOT_SELECTED' }
  };
  const bindings: FieldBinding[] = suggested.map((s) => ({
    ...s,
    confidence: Math.max(0.4, Math.min(0.8, s.confidence))
  }));
  return [
    mappingDraft(
      GENERIC_ADAPTER_ID,
      confidence,
      '通用字段映射建议草稿（确认后方可解析）',
      makeConfirmedMappingDraft(GENERIC_ADAPTER_ID, ADAPTER_VERSION, wb?.format || 'XLSX', [primary], bindings, options),
      [
        '本建议由表头别名自动生成，用户确认前不会用于解析或落库',
        ...(suggested.some((s) => s.matchLevel === 'LIKELY') ? ['部分字段为推测匹配（LIKELY），请核对编号、科目与排名含义'] : [])
      ]
    )
  ];
}

function bindingLabel(binding: FieldBinding, col?: NormalizedColumn): string {
  if (binding.headerPath && binding.headerPath.length) return cleanText(binding.headerPath[binding.headerPath.length - 1]);
  return col && col.headerPath.length ? cleanText(col.headerPath[col.headerPath.length - 1]) : '';
}

function resolveGenericScore(binding: FieldBinding, col: NormalizedColumn | undefined, input: ParseInput): ResolvedMetricColumn {
  const sem = binding.semantic || {};
  const label = bindingLabel(binding, col);
  const subjectCode = sem.subjectCode || (sem.metricCode ? ( /^subject:([a-zA-Z0-9_]+):/.exec(sem.metricCode)?.[1] ) : undefined) || resolveSubjectFromHeader(label);
  const kind: ScoreCandidate['kind'] = sem.kind === 'TOTAL' || sem.kind === 'COMBINATION' || sem.kind === 'SUBJECT'
    ? sem.kind
    : (subjectCode && !sem.metricCode?.startsWith('total:') ? 'SUBJECT' : 'TOTAL');
  const rawBasis = sem.scoreBasis || input.mapping.options?.scoreBasisDefault || 'OTHER';
  const scoreBasis = (SCORE_BASES.has(rawBasis) ? rawBasis : 'OTHER') as ScoreCandidate['scoreBasis'];
  const metricCode = sem.metricCode || (subjectCode ? `subject:${subjectCode}:${scoreBasis === 'ASSIGNED' ? 'assigned' : 'raw'}` : (kind === 'TOTAL' ? 'total:source:general' : 'metric:custom'));
  const maxU = kind === 'SUBJECT'
    ? subjectMaxU(subjectCode, input.mapping.options, sem.maxScore)
    : (sem.maxScore ? normalizeMaxU(sem.maxScore) : normalizeMaxU(input.mapping.options?.maxScores?.[metricCode]));
  return {
    descriptor: {
      metricCode,
      metricLabel: sem.metricLabel || label || metricCode,
      kind,
      ...(subjectCode ? { subjectCode } : {}),
      scoreBasis,
      needsBasisConfirmation: sem.needsBasisConfirmation === 'true' || (scoreBasis === 'OTHER' && sem.needsBasisConfirmation !== 'false')
    },
    maxU
  };
}

function associateRankMetric(binding: FieldBinding, col: NormalizedColumn | undefined, scoreMetrics: Array<{ columnIndex: number; metricCode: string }>, _mapping: ConfirmedMapping): string {
  if (binding.semantic?.metricCode) return binding.semantic.metricCode;
  const hp = binding.headerPath && binding.headerPath.length ? binding.headerPath : (col?.headerPath || []);
  if (hp.length >= 2) {
    const parent = cleanText(hp[hp.length - 2]);
    const subj = resolveSubjectFromHeader(parent);
    if (subj) return `subject:${subj}:raw`;
    if (parent.includes('总分')) return 'total:source:general';
  }
  if (scoreMetrics.length === 1) return scoreMetrics[0].metricCode;
  if (scoreMetrics.length > 1) {
    let best = scoreMetrics[0];
    let bestDist = Infinity;
    for (const sm of scoreMetrics) {
      const d = Math.abs(sm.columnIndex - binding.columnIndex) + (sm.columnIndex > binding.columnIndex ? 0.1 : 0);
      if (d < bestDist) {
        bestDist = d;
        best = sm;
      }
    }
    return best.metricCode;
  }
  return 'total:source:general';
}

export function parseGeneric(input: ParseInput): ParseResult {
  const bindings = input.mapping?.bindings || [];
  const nameBinding = bindings.find((b) => b.target === 'student.name');
  const scoreBindings = bindings.filter((b) => b.target === 'score');
  const groupStatBindings = bindings.filter((b) => b.target === 'groupStat');
  const questionBindings = bindings.filter((b) => b.target === 'question');
  const questionScoreBindings = bindings.filter((b) => b.target === 'questionScore');
  const qItemBindings = [...questionBindings, ...questionScoreBindings];
  const isRosterTarget = input.target?.kind === 'ROSTER';

  if (questionScoreBindings.length && !nameBinding) {
    throw new AppError('NEEDS_MAPPING', 'questionScore 通用映射必须绑定 student.name 以锚定学生身份');
  }
  for (const qb of qItemBindings) {
    const sem = qb.semantic || {};
    if (!String(sem.questionExternalCode || '').trim() || !String(sem.subjectCode || '').trim()) {
      throw new AppError('NEEDS_MAPPING', `通用映射的 ${qb.target} 绑定（列 ${qb.columnIndex}）必须明确提供 semantic.questionExternalCode 与 semantic.subjectCode，禁止静默丢弃`);
    }
  }
  const questionItemsInfo = qItemBindings.map((gb, idx) => {
    const sem = gb.semantic || {};
    return {
      binding: gb,
      isScoreBinding: gb.target === 'questionScore',
      externalCode: String(sem.questionExternalCode).trim(),
      subjectCode: String(sem.subjectCode).trim(),
      maxU: sem.maxScore ? normalizeMaxU(sem.maxScore) : null,
      displayOrder: Number(sem.displayOrder || idx + 1)
    };
  });
  const emittedQuestionKeys = new Set<string>();

  if (isRosterTarget && !nameBinding) throw new AppError('NEEDS_MAPPING', '通用映射缺少 student.name（姓名）绑定');
  if (!isRosterTarget && !nameBinding && groupStatBindings.length === 0) {
    throw new AppError('NEEDS_MAPPING', '通用映射缺少 student.name（姓名）绑定（纯群体统计请绑定 groupStat）');
  }
  if (!isRosterTarget && scoreBindings.length === 0 && groupStatBindings.length === 0 && questionScoreBindings.length === 0) {
    throw new AppError('NEEDS_MAPPING', '通用映射未绑定任何 score（分数）、questionScore（逐题分）或 groupStat（群体统计）列，禁止提交未映射必需字段的解析');
  }

  const pairs = selectSheetRegionPairs(input, () => true);
  if (!pairs.length) throw new AppError('NEEDS_MAPPING', '通用映射未选中任何有效区域或工作表');

  const regions = pairs.map((p) => p.region);
  const ctx = new ParseContext(GENERIC_ADAPTER_ID, regions);
  const statusDict = mergedStatusDictionary(input.mapping.options);
  const idBindings = bindings.filter((b) => b.target === 'student.identifier');
  const statusBindings = bindings.filter((b) => b.target === 'status');
  const rankBindings = bindings.filter((b) => b.target === 'rank');
  const classBinding = bindings.find((b) => b.target === 'classLabel');
  const selectionBinding = bindings.find((b) => b.target === 'selectionGroup');

  const basisWarned = new Set<string>();

  pairs.forEach(({ sheet, region, columns }, pairIdx) => {
    const colByIndex = new Map(columns.map((c) => [c.columnIndex, c]));
    const bodyRows = validBodyRows(sheet, region, columns);
    const scoreMetricsInfo = scoreBindings.map((sb) => {
      const col = colByIndex.get(sb.columnIndex);
      const metric = resolveGenericScore(sb, col, input);
      return { binding: sb, metric, col };
    });
    const scoreMetricsAssoc = scoreMetricsInfo.map((x) => ({ columnIndex: x.binding.columnIndex, metricCode: x.metric.descriptor.metricCode }));

    const allBlankByScoreCol = new Map<number, boolean>();
    for (const sb of scoreBindings) {
      allBlankByScoreCol.set(sb.columnIndex, bodyRows.every((r) => cleanText(sheetCell(sheet, r, sb.columnIndex)?.raw ?? '') === ''));
    }

    const studentNoBinding = idBindings.find((b) => b.semantic?.kind === 'STUDENT_NO');
    const studentNoFreq = new Map<string, number>();
    if (studentNoBinding) {
      for (const r of bodyRows) {
        const c = sheetCell(sheet, r, studentNoBinding.columnIndex);
        const v = identifierText(c?.raw, c?.display).value;
        if (v) studentNoFreq.set(v, (studentNoFreq.get(v) || 0) + 1);
      }
    }

    for (const r of bodyRows) {
      if (!nameBinding) continue;
      const nameCell = sheetCell(sheet, r, nameBinding.columnIndex);
      const name = cleanText(nameCell?.raw);
      if (!name) {
        const loc = ctx.locatorForCell(sheet, r, nameBinding.columnIndex, '通用映射姓名缺失');
        ctx.addIssue({ severity: 'BLOCKER', code: 'MISSING_STUDENT_NAME', message: '必填姓名缺失，该行未生成参与者候选' }, loc);
        continue;
      }
      const leafName = bindingLabel(nameBinding, colByIndex.get(nameBinding.columnIndex));
      if (isNameHeader(name) && compactText(name) === compactText(leafName)) continue;

      const participantCandidateId = makeCandidateId('part', [sheet.sheetName, r]);
      let candidateNo: string | null = null;
      let admissionNo: string | null = null;
      let studentNo: string | null = null;
      let anyNumericId = false;
      const otherIds: Array<{ kind: string; value: string }> = [];

      for (const ib of idBindings) {
        const c = sheetCell(sheet, r, ib.columnIndex);
        const info = identifierText(c?.raw, c?.display);
        if (!info.value) continue;
        const kind = ib.semantic?.kind || 'STUDENT_NO';
        if (kind === 'CANDIDATE_NO' && !candidateNo) candidateNo = info.value;
        else if (kind === 'ADMISSION_NO' && !admissionNo) admissionNo = info.value;
        else if (kind === 'STUDENT_NO' && !studentNo) studentNo = info.value;
        else otherIds.push({ kind, value: info.value });
        if (info.numericSource) anyNumericId = true;
      }

      const classLabel = classBinding ? cleanText(sheetCell(sheet, r, classBinding.columnIndex)?.raw) || null : null;
      const selectionGroup = selectionBinding ? cleanText(sheetCell(sheet, r, selectionBinding.columnIndex)?.raw) || null : null;
      const rowOverride = rowStatusOverrideFromBindings(sheet, r, statusBindings, statusDict);

      const rowScores: ScoreCandidate[] = [];
      for (const { binding: sb, metric } of scoreMetricsInfo) {
        const cell = sheetCell(sheet, r, sb.columnIndex);
        const subjectCode = metric.descriptor.kind === 'SUBJECT' ? metric.descriptor.subjectCode : undefined;
        const evalOut = evaluateScoreCell({
          cell,
          maxU: metric.maxU,
          ...(subjectCode ? { subjectCode } : {}),
          selectionGroup,
          columnAllBlank: Boolean(allBlankByScoreCol.get(sb.columnIndex)),
          statusDict,
          rowStatusOverride: rowOverride ? { status: rowOverride.status, rawText: rowOverride.rawText } : null
        });
        const loc = ctx.locatorForCell(sheet, r, sb.columnIndex, metric.descriptor.metricLabel, {
          headerPath: sb.headerPath,
          metricCode: metric.descriptor.metricCode,
          manualTextPaste: false
        });
        const candidateId = makeCandidateId('score', [sheet.sheetName, r, sb.columnIndex]);
        const rawText = cell?.type === 'formula'
          ? (cell.raw !== null ? String(cell.raw) : `=${cell.formula || ''}`)
          : (cell && cell.raw !== null && cell.raw !== undefined ? String(cell.raw) : '');
        const sc: ScoreCandidate = {
          candidateId,
          sourceLocator: loc,
          rawText,
          confidence: 0.95,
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
        rowScores.push(sc);
        ctx.addEvalIssues(evalOut.issues, loc, candidateId);
        for (const w of evalOut.warnings) ctx.addWarning(w);
        if (metric.descriptor.needsBasisConfirmation) {
          const key = `gbasis:${metric.descriptor.metricCode}`;
          if (!basisWarned.has(key)) {
            basisWarned.add(key);
            ctx.addIssue({ severity: 'WARNING', code: 'SCORE_BASIS_UNCONFIRMED', message: '单科列计分口径（原始/赋分）待确认' }, loc);
          }
        }
      }

      const participantState = computeParticipantState(rowScores);
      const unverified = anyNumericId || Boolean(studentNo && (studentNoFreq.get(studentNo) || 0) > 1);

      if (isRosterTarget) {
        const identifiers: Array<{ kind: 'STUDENT_NO' | 'CANDIDATE_NO' | 'ADMISSION_NO' | 'OTHER'; value: string }> = [];
        for (const ib of idBindings) {
          const c = sheetCell(sheet, r, ib.columnIndex);
          const info = identifierText(c?.raw, c?.display);
          if (!info.value) continue;
          const kind = ib.semantic?.kind || 'STUDENT_NO';
          const normKind = kind === 'CANDIDATE_NO' || kind === 'ADMISSION_NO' || kind === 'STUDENT_NO' ? kind : 'OTHER';
          identifiers.push({ kind: normKind, value: info.value });
        }
        ctx.result.roster.push({
          candidateId: makeCandidateId('roster', [sheet.sheetName, r]),
          sourceLocator: ctx.locatorForCell(sheet, r, nameBinding.columnIndex, '通用映射姓名'),
          rawText: cleanText(nameCell?.raw ?? name),
          confidence: 0.92,
          name,
          ...(classLabel ? { classLabel } : {}),
          ...(selectionGroup ? { selectionGroup } : {}),
          identifiers,
          sourceKind: 'DIRECT_CELL'
        });
      } else {
        ctx.result.participants.push({
          candidateId: participantCandidateId,
          sourceLocator: ctx.locatorForCell(sheet, r, nameBinding.columnIndex, '通用映射姓名'),
          rawText: cleanText(nameCell?.raw ?? name),
          confidence: 0.95,
          name,
          candidateNo,
          admissionNo,
          studentNo,
          classLabel,
          selectionGroup,
          participantState,
          identifiersUnverified: unverified,
          ...(otherIds.length ? {} : {})
        });
      }
      ctx.result.scores.push(...rowScores);

      for (const rb of rankBindings) {
        const col = colByIndex.get(rb.columnIndex);
        const leaf = bindingLabel(rb, col);
        const scopeType = rb.semantic?.scopeType ? resolveScopeType(rb.semantic.scopeType) : resolveScopeType(leaf);
        const scopeLabel = rb.semantic?.scopeLabel || leaf;
        const metricCode = associateRankMetric(rb, col, scoreMetricsAssoc, input.mapping);
        const cell = sheetCell(sheet, r, rb.columnIndex);
        const evalOut = evaluateRankCell(cell);
        const stream = resolveStream(scopeLabel, selectionGroup);
        const populationKey = rb.semantic?.populationKey || `${scopeType}:${stream || 'ALL'}:${scopeLabel}`;
        const loc = ctx.locatorForCell(sheet, r, rb.columnIndex, scopeLabel, { metricCode, scopeType, populationKey });
        const candidateId = makeCandidateId('rank', [sheet.sheetName, r, rb.columnIndex]);
        const rk: RankCandidate = {
          candidateId,
          sourceLocator: loc,
          rawText: cell && cell.raw !== null && cell.raw !== undefined ? String(cell.raw) : '',
          confidence: 0.92,
          participantCandidateId: isRosterTarget ? makeCandidateId('roster', [sheet.sheetName, r]) : participantCandidateId,
          studentName: name,
          metricCode,
          scopeType,
          scopeLabel,
          populationKey,
          rankValue: evalOut.rankValue,
          status: evalOut.status,
          stream,
          rawLabel: leaf || scopeLabel
        };
        ctx.result.ranks.push(rk);
        ctx.addEvalIssues(evalOut.issues, loc, candidateId);
        for (const w of evalOut.warnings) ctx.addWarning(w);
      }

      if (rowOverride && statusBindings[0]) {
        ctx.addIssue(
          { severity: 'INFO', code: 'STATUS_DICTIONARY_APPLIED', message: `状态列文本「${rowOverride.rawText}」按状态字典映射为 ${rowOverride.status}`, candidateId: participantCandidateId },
          ctx.locatorForCell(sheet, r, rowOverride.columnIndex, '状态转换列')
        );
      }
    }

    // Column-bound question definitions and explicit per-student question scores (never silently dropped).
    if (questionItemsInfo.length) {
      const hRow = region.headerRows[region.headerRows.length - 1] ?? 0;
      for (const qi of questionItemsInfo) {
        const qKey = `${qi.subjectCode}|${qi.externalCode}`;
        if (!emittedQuestionKeys.has(qKey)) {
          emittedQuestionKeys.add(qKey);
          const qloc = ctx.locatorForCell(sheet, hRow, qi.binding.columnIndex, `题号 ${qi.externalCode} 映射`, { headerPath: qi.binding.headerPath, metricCode: `q:${qi.externalCode}` });
          const qc: QuestionCandidate = {
            candidateId: makeCandidateId('qdef', [qi.subjectCode, qi.externalCode]),
            sourceLocator: qloc,
            rawText: qi.externalCode,
            confidence: 0.95,
            subjectCode: qi.subjectCode,
            externalCode: qi.externalCode,
            displayNumber: qi.binding.semantic?.displayNumber || qi.externalCode,
            parentExternalCode: qi.binding.semantic?.parentExternalCode || null,
            nodeKind: 'LEAF',
            sectionKey: qi.binding.semantic?.sectionKey || null,
            maxU: qi.maxU,
            countInTotal: qi.binding.semantic?.countInTotal !== 'false',
            displayOrder: qi.displayOrder,
            answer: qi.binding.semantic?.answer || null
          };
          ctx.result.questions.push(qc);
        }
      }
      if (nameBinding) {
        for (const r of bodyRows) {
          const stuName = cleanText(sheetCell(sheet, r, nameBinding.columnIndex)?.raw);
          if (!stuName) continue;
          const selGroup = selectionBinding ? cleanText(sheetCell(sheet, r, selectionBinding.columnIndex)?.raw) || null : null;
          const rOverride = rowStatusOverrideFromBindings(sheet, r, statusBindings, statusDict);
          for (const qi of questionItemsInfo) {
            if (!qi.isScoreBinding) continue;
            const cell = sheetCell(sheet, r, qi.binding.columnIndex);
            const col = colByIndex.get(qi.binding.columnIndex);
            const rawCellText = cleanText(cell?.raw ?? '');
            if (rawCellText !== '' && bindingLabel(qi.binding, col) && compactText(rawCellText) === compactText(bindingLabel(qi.binding, col))) continue;
            const evalOut = evaluateScoreCell({
              cell,
              maxU: qi.maxU,
              subjectCode: qi.subjectCode,
              selectionGroup: selGroup,
              columnAllBlank: false,
              statusDict,
              rowStatusOverride: rOverride ? { status: rOverride.status, rawText: rOverride.rawText } : null
            });
            const loc = ctx.locatorForCell(sheet, r, qi.binding.columnIndex, `逐题分 ${qi.externalCode}`, {
              headerPath: qi.binding.headerPath,
              metricCode: `question:${qi.subjectCode}:${qi.externalCode}`
            });
            const rawText = cell?.type === 'formula'
              ? (cell.raw !== null ? String(cell.raw) : `=${cell.formula || ''}`)
              : (cell && cell.raw !== null && cell.raw !== undefined ? String(cell.raw) : '');
            const qs: QuestionScoreCandidate = {
              candidateId: makeCandidateId('qscore', [sheet.sheetName, r, qi.binding.columnIndex]),
              sourceLocator: loc,
              rawText,
              confidence: 0.95,
              participantCandidateId: makeCandidateId('part', [sheet.sheetName, r]),
              studentName: stuName,
              questionExternalCode: qi.externalCode,
              pointsU: evalOut.pointsU,
              status: evalOut.valueStatus,
              origin: 'IMPORTED',
              quality: 'UNVERIFIED'
            };
            ctx.result.questionScores.push(qs);
          }
        }
      }
    }

    // Aggregate group statistics bindings (never create personal candidates or personal score facts).
    if (groupStatBindings.length) {
      const groupStatCols = new Set(groupStatBindings.map((b) => b.columnIndex));
      for (const r of bodyRows) {
        for (const gb of groupStatBindings) {
          const col = colByIndex.get(gb.columnIndex);
          const cell = sheetCell(sheet, r, gb.columnIndex);
          const rawText = cleanText(cell?.raw ?? cell?.display ?? '');
          if (rawText === '') continue; // 空白单元格不是 0，跳过

          const sem = gb.semantic || {};
          let cohortLabel = '';
          if (sem.cohortLabelColumn !== undefined && sem.cohortLabelColumn !== '' && Number.isInteger(Number(sem.cohortLabelColumn))) {
            cohortLabel = cleanText(sheetCell(sheet, r, Number(sem.cohortLabelColumn))?.raw ?? '');
          }
          if (!cohortLabel && sem.cohortLabel) cohortLabel = cleanText(sem.cohortLabel);
          if (!cohortLabel) {
            for (const ci of columns.map((c) => c.columnIndex)) {
              if (groupStatCols.has(ci)) continue;
              const v = cleanText(sheetCell(sheet, r, ci)?.raw ?? '');
              if (v && !/^-?\d+(?:\.\d+)?$/.test(v)) { cohortLabel = v; break; }
            }
          }
          const label = bindingLabel(gb, col);
          if (!cohortLabel) cohortLabel = region.title || label || '群体统计';

          const labelScope = resolveScopeType(cohortLabel);
          const titleScope = resolveScopeType(region.title || '');
          const cohortScope = sem.cohortScope
            ? resolveScopeType(sem.cohortScope)
            : labelScope !== 'OTHER'
              ? labelScope
              : /中学|小学|高中/.test(cohortLabel)
                ? 'SCHOOL'
                : titleScope !== 'OTHER' ? titleScope : 'SCHOOL';

          const isPercentText = rawText.includes('%');
          let numVal: number | null = null;
          const cleanedNum = rawText.replace(/,/g, '').replace(/[%分人]/g, '').trim();
          const parsedNum = typeof cell?.raw === 'number' ? cell.raw : Number(cleanedNum);
          if (Number.isFinite(parsedNum) && cleanedNum !== '') numVal = parsedNum;

          const semKindRaw = (sem.metricKind || '').trim();
          const kindFromLabel = (txt: string): string => {
            if (/及格率/.test(txt)) return 'PASS_RATE';
            if (/优秀率/.test(txt)) return 'EXCELLENT_RATE';
            if (/低分率/.test(txt)) return 'LOW_RATE';
            if (/得分率|得分占比/.test(txt)) return 'SCORE_RATE';
            if (/标准差/.test(txt)) return 'STDDEV';
            if (/实考人数|有效人数|人数/.test(txt)) return 'VALID_COUNT';
            if (/难度/.test(txt)) return 'DIFFICULTY';
            return 'MEAN';
          };
          const metricKind = semKindRaw
            ? (/^[A-Za-z_]+$/.test(semKindRaw) ? semKindRaw.toUpperCase() : kindFromLabel(semKindRaw))
            : kindFromLabel(label);

          const explicitUnit = (sem.unit || '').trim();
          let unit = 'point';
          if (explicitUnit && ['point_u', 'point', 'ratio', 'DIFFICULTY'].includes(explicitUnit)) {
            unit = explicitUnit;
          } else if (metricKind === 'DIFFICULTY') {
            unit = 'DIFFICULTY';
          } else if (metricKind.includes('RATE') || isPercentText) {
            unit = 'ratio';
            if (numVal !== null && isPercentText && Math.abs(numVal) > 1) numVal = numVal / 100;
          } else if (metricKind === 'VALID_COUNT' || metricKind === 'STDDEV') {
            unit = metricKind === 'VALID_COUNT' ? 'count' : 'point';
          }

          let validCount: number | null = null;
          if (sem.validCountColumn !== undefined && sem.validCountColumn !== '' && Number.isInteger(Number(sem.validCountColumn))) {
            const vcRaw = cleanText(sheetCell(sheet, r, Number(sem.validCountColumn))?.raw ?? '');
            const vn = Number(vcRaw);
            if (vcRaw !== '' && Number.isFinite(vn)) validCount = Math.trunc(vn);
          } else if (sem.validCount !== undefined && sem.validCount !== '' && Number.isFinite(Number(sem.validCount))) {
            validCount = Math.trunc(Number(sem.validCount));
          }

          const subjectCode = sem.subjectCode || resolveSubjectFromHeader(label) || (region.title ? resolveSubjectFromHeader(region.title) : undefined);
          let questionExternalCode: string | null = sem.questionExternalCode ? String(sem.questionExternalCode) : null;
          if (sem.questionCodeColumn !== undefined && sem.questionCodeColumn !== '' && Number.isInteger(Number(sem.questionCodeColumn))) {
            const qv = cleanText(sheetCell(sheet, r, Number(sem.questionCodeColumn))?.raw ?? '');
            if (qv) questionExternalCode = qv;
          }

          const metricCode = sem.metricCode || (subjectCode && metricKind === 'MEAN' ? `subject:${subjectCode}:raw` : null);
          const populationKey = sem.populationKey || `${cohortScope}:${cohortLabel}`;
          const loc = ctx.locatorForCell(sheet, r, gb.columnIndex, `群体统计 ${cohortLabel} ${metricKind}`, {
            headerPath: gb.headerPath, cohortScope, populationKey, metricKind
          });
          if (numVal === null) {
            ctx.addIssue({ severity: 'WARNING', code: 'GROUP_STAT_NON_NUMERIC', message: `群体统计单元格「${rawText}」非数值，valueNum 留空不补 0` }, loc);
          }
          if (!subjectCode) {
            ctx.addIssue({ severity: 'WARNING', code: 'GROUP_STAT_SUBJECT_UNCONFIRMED', message: '群体统计学科代码未识别，可在映射 semantic.subjectCode 中明确指定' }, loc);
          }

          const g: GroupStatCandidate = {
            candidateId: makeCandidateId('gs', [sheet.sheetName, r, gb.columnIndex, cohortScope, cohortLabel, metricKind]),
            sourceLocator: loc,
            rawText,
            confidence: 0.92,
            ...(subjectCode ? { subjectCode } : {}),
            questionExternalCode,
            metricCode,
            cohortScope,
            cohortLabel,
            populationKey,
            metricKind,
            valueNum: numVal,
            unit,
            validCount,
            ...(sem.threshold ? { threshold: sem.threshold } : {})
          };
          ctx.result.groupStats.push(g);
        }
      }
    }

    if (pairIdx === 0) {
      ctx.result.sheetName = sheet.sheetName;
      ctx.result.headerPaths = columns.map((c) => c.headerPath);
      ctx.setSignature(GENERIC_ADAPTER_ID, ADAPTER_VERSION, region, columns);
    }
    ctx.addFormulaSummaryWarnings(sheet);
  });

  // Avoid per-student INFO noise for status dictionary: deduplicate STATUS_DICTIONARY_APPLIED to per status text+code.
  ctx.result.issues = dedupeStatusIssues(ctx.result.issues);
  return ctx.finalize();
}

function dedupeStatusIssues(issues: ParseResult['issues']): ParseResult['issues'] {
  const seen = new Set<string>();
  const out: ParseResult['issues'] = [];
  for (const issue of issues) {
    if (issue.code === 'STATUS_DICTIONARY_APPLIED') {
      if (seen.has(issue.message)) continue;
      seen.add(issue.message);
      const clean: ParseResult['issues'][number] = { severity: issue.severity, code: issue.code, message: issue.message, ...(issue.sourceRef ? { sourceRef: issue.sourceRef } : {}) };
      out.push(clean);
    } else {
      out.push(issue);
    }
  }
  return out;
}

function parseDelimitedMatrix(text: string): { rows: string[][]; delimiter: string } {
  const clean = text.replace(/^\uFEFF/, '');
  // Choose delimiter from the first non-empty line segment.
  const firstLineEnd = clean.indexOf('\n') === -1 ? clean.length : clean.indexOf('\n');
  const firstLine = clean.slice(0, firstLineEnd);
  const tabs = (firstLine.match(/\t/g) || []).length;
  const commas = (firstLine.match(/,/g) || []).length;
  const semis = (firstLine.match(/;/g) || []).length;
  const delimiter = tabs >= commas && tabs >= semis && tabs > 0 ? '\t' : semis > commas ? ';' : ',';

  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;
  for (let i = 0; i < clean.length; i++) {
    const ch = clean[i];
    if (inQuotes) {
      if (ch === '"') {
        if (clean[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += ch;
      }
      continue;
    }
    if (ch === '"' && field === '') {
      inQuotes = true;
    } else if (ch === delimiter) {
      row.push(field);
      field = '';
    } else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && clean[i + 1] === '\n') i++;
      row.push(field);
      rows.push(row);
      row = [];
      field = '';
    } else {
      field += ch;
    }
  }
  if (field !== '' || row.length > 0) {
    row.push(field);
    rows.push(row);
  }
  // Drop completely empty trailing lines.
  while (rows.length && rows[rows.length - 1].every((c) => c.trim() === '')) rows.pop();
  return { rows, delimiter };
}

export function parseTextMatrixToCandidates(text: string, target: ImportTarget, mapping: ConfirmedMapping): ParseResult {
  if (typeof text !== 'string' || !text.trim()) {
    throw new AppError('INVALID_ARGUMENT', '粘贴文本为空');
  }
  const { rows } = parseDelimitedMatrix(text);
  if (!rows.length) throw new AppError('INVALID_ARGUMENT', '粘贴文本未解析到有效行');

  let maxCols = 0;
  for (const r of rows) if (r.length > maxCols) maxCols = r.length;
  if (rows.length > 100_000 || maxCols > 512) {
    throw new AppError('LIMIT_EXCEEDED', '粘贴文本行列数超过解析安全上限');
  }

  const cells: NormalizedSheet['cells'] = {};
  const rawRows: NormalizedSheet['rows'] = {};
  for (let r = 0; r < rows.length; r++) {
    for (let c = 0; c < rows[r].length; c++) {
      const val = rows[r][c];
      const address = XLSX.utils.encode_cell({ r, c });
      cells[`${r}:${c}`] = { address, row: r, col: c, type: 'text', raw: val, display: val };
      if (!rawRows[r]) rawRows[r] = {};
      rawRows[r][c] = val;
    }
  }

  const baseSheet: NormalizedSheet = {
    sheetName: mapping.sheetSelectors[0]?.sheetName || 'MANUAL_PASTE',
    declaredRef: null,
    actualRange: XLSX.utils.encode_range({ s: { r: 0, c: 0 }, e: { r: rows.length - 1, c: Math.max(0, maxCols - 1) } }),
    maxRow: rows.length - 1,
    maxCol: Math.max(0, maxCols - 1),
    physicalCellCount: Object.keys(cells).length,
    merges: [],
    cells,
    rows: rawRows,
    numericRows: {},
    formulaWithoutCache: []
  };
  const enriched = normalizeSheet(baseSheet, { maxRows: 100_000, maxCols: 512, maxCells: 2_000_000 });

  const sel = mapping.sheetSelectors[0];
  const headerRows = mapping.headerRows?.length
    ? [...mapping.headerRows]
    : sel?.headerRows?.length
      ? [...sel.headerRows]
      : enriched.regions[0]?.headerRows?.length
        ? [...enriched.regions[0].headerRows]
        : [0];
  const lastH = headerRows[headerRows.length - 1];
  const bodyStart = sel?.bodyStart ?? lastH + 1;
  const bodyEnd = sel?.bodyEnd ?? rows.length - 1;
  const region: SheetRegion = {
    sheetName: enriched.sheetName,
    range: XLSX.utils.encode_range({ s: { r: headerRows[0], c: 0 }, e: { r: Math.max(lastH, bodyEnd), c: Math.max(0, maxCols - 1) } }),
    headerRows,
    bodyStart,
    bodyEnd,
    purpose: sel?.purpose || enriched.regions[0]?.purpose || 'SCORES'
  };
  enriched.regions = [region];
  enriched.columns = buildColumnsForRegion(enriched, region);
  enriched.headerPaths = enriched.columns.map((c) => c.headerPath);

  const summary = buildWorkbookSummary({
    fileName: 'manual-paste',
    format: 'CSV',
    normalized: [enriched]
  });
  summary.regions = [region];

  const effectiveMapping: ConfirmedMapping = {
    ...mapping,
    adapterId: GENERIC_ADAPTER_ID,
    headerRows,
    sheetSelectors: [{
      sheetName: region.sheetName,
      purpose: region.purpose,
      range: region.range,
      headerRows,
      bodyStart,
      bodyEnd
    }]
  };

  const result = parseGeneric({
    workbook: summary,
    normalized: [enriched],
    target,
    mapping: effectiveMapping,
    fileSha256: ''
  });

  // Mark all provenance as MANUAL for pasted text per SDD 5.6.
  const seenLocs = new Map<string, SourceLocator>();
  const markManual = (loc: SourceLocator) => {
    loc.sourceKind = 'MANUAL';
    loc.locator = { ...loc.locator, origin: 'MANUAL', ...(loc.rowNumber !== null ? { lineNumber: loc.rowNumber } : {}) };
    if (!seenLocs.has(loc.id)) seenLocs.set(loc.id, loc);
  };
  for (const list of [result.roster, result.participants, result.scores, result.ranks, result.questions, result.questionScores, result.groupStats]) {
    for (const item of list) {
      markManual(item.sourceLocator);
      if ('sourceKind' in item) (item as { sourceKind?: string }).sourceKind = 'MANUAL';
    }
  }
  for (const loc of result.sourceRefs) markManual(loc);
  result.sourceRefs = [...seenLocs.values()];
  return result;
}

export const genericAdapter: ImportAdapter = {
  id: GENERIC_ADAPTER_ID,
  version: ADAPTER_VERSION,
  probe: probeGeneric,
  suggestMappings: suggestGenericMappings,
  parse: parseGeneric
};

