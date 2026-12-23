import { AppError, toPointsU, type Issue } from '../../shared/contracts/common';
import { DEFAULT_SUBJECT_MAX_U, type ScopeType, type ValueStatus } from '../../shared/contracts/domain';
import type {
  ConfirmedMapping, FieldBinding, ParticipantCandidate, QuestionCandidate, QuestionScoreCandidate,
  RankCandidate, RosterCandidate, ScoreCandidate, SourceLocator
} from '../../shared/contracts/import';
import { ADAPTER_WHITELIST, SCORE_BASES, SCOPE_TYPES, emptyCandidates, type FileCandidates } from './import-types';

const BINDING_TARGETS = new Set([
  'student.name', 'student.identifier', 'score', 'rank', 'question', 'groupStat',
  'questionScore', 'wrongList', 'selectionGroup', 'classLabel', 'status'
]);

const DEFAULT_STATUS_DICTIONARY: Record<string, ValueStatus> = {
  '缺考': 'ABSENT',
  '未考': 'ABSENT',
  '未参加考试': 'ABSENT',
  '未选考': 'NOT_SELECTED',
  '未扫描': 'NOT_SCANNED'
};

const SUBJECT_SINGLE_CHAR: Record<string, string> = {
  physics: '物', chemistry: '化', biology: '生', history: '史', geography: '地', politics: '政'
};

export function validateImportMapping(input: unknown, options?: { genericRequiresScore?: boolean }): ConfirmedMapping {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new AppError('INVALID_ARGUMENT', '映射规则必须是对象');
  }
  const m = input as Partial<ConfirmedMapping>;
  if (m.schemaVersion !== 1) throw new AppError('INVALID_ARGUMENT', '映射规则 schemaVersion 必须为 1');
  if (typeof m.adapterId !== 'string' || !ADAPTER_WHITELIST.has(m.adapterId)) {
    throw new AppError('INVALID_ARGUMENT', `不支持的映射适配器 adapterId：${String(m.adapterId)}`);
  }
  if (!Array.isArray(m.bindings) || m.bindings.length > 600) {
    throw new AppError('INVALID_ARGUMENT', '映射 bindings 必须是长度不超过 600 的数组');
  }
  if (!Array.isArray(m.sheetSelectors) || !Array.isArray(m.headerRows) || !m.options || typeof m.options !== 'object') {
    throw new AppError('INVALID_ARGUMENT', '映射 sheetSelectors/headerRows/options 结构不完整');
  }
  for (const b of m.bindings) {
    if (!b || typeof b !== 'object' || !Number.isInteger(b.columnIndex) || b.columnIndex < 0 || b.columnIndex > 511) {
      throw new AppError('INVALID_ARGUMENT', '字段绑定的 columnIndex 必须是 0..511 的整数');
    }
    if (!BINDING_TARGETS.has(b.target) || !Array.isArray(b.headerPath) || !b.semantic || typeof b.semantic !== 'object') {
      throw new AppError('INVALID_ARGUMENT', '字段绑定 target/headerPath/semantic 不合法');
    }
  }
  if (m.adapterId === 'mapped.generic.v1') {
    const hasName = m.bindings.some((b) => b.target === 'student.name');
    const hasScore = m.bindings.some((b) => b.target === 'score');
    const hasGroupStat = m.bindings.some((b) => b.target === 'groupStat');
    const hasQuestionScore = m.bindings.some((b) => b.target === 'questionScore');
    const genericRequiresScore = options?.genericRequiresScore ?? true;
    // Pure aggregate group-stat mappings (no student.name) are allowed and never produce personal score/participant rows.
    const pureGroupStatOnly = hasGroupStat && !hasName;
    if (!pureGroupStatOnly && (!hasName || (genericRequiresScore && !hasScore && !hasQuestionScore))) {
      throw new AppError('INVALID_ARGUMENT', genericRequiresScore
        ? '通用映射（mapped.generic.v1）必须包含 student.name 与 score 字段绑定（纯群体统计映射需绑定 groupStat）'
        : '通用映射（mapped.generic.v1）必须包含 student.name 字段绑定');
    }
    for (const b of m.bindings) {
      if (b.target === 'questionScore' || b.target === 'question') {
        const sem = (b.semantic || {}) as Record<string, unknown>;
        if (!String(sem.questionExternalCode || '').trim() || !String(sem.subjectCode || '').trim()) {
          throw new AppError('INVALID_ARGUMENT', `通用映射的 ${b.target} 绑定必须明确提供 semantic.questionExternalCode 与 semantic.subjectCode（列 ${b.columnIndex}），禁止静默丢弃或盲猜学科`);
        }
      }
      if (b.target === 'questionScore' && !hasName) {
        throw new AppError('INVALID_ARGUMENT', '通用映射的 questionScore 绑定必须同时绑定 student.name 以锚定学生身份');
      }
    }
  }
  return m as ConfirmedMapping;
}

export function colLetter(index: number): string {
  let n = index + 1;
  let out = '';
  while (n > 0) {
    const r = (n - 1) % 26;
    out = String.fromCharCode(65 + r) + out;
    n = Math.floor((n - 1) / 26);
  }
  return out;
}

export interface ParsedTextMatrix {
  rows: string[][];
  rowNumbers: number[];
  delimiter: string;
}

/**
 * RFC4180-style delimited text parser preserving every character as string (never numeric coercion,
 * so '00123' keeps leading zeros). Supports tabs or commas, double-quoted fields and "" escapes.
 */
export function parsePasteMatrix(text: string): ParsedTextMatrix {
  if (typeof text !== 'string' || !text.trim()) throw new AppError('INVALID_ARGUMENT', '粘贴内容为空');
  const clean = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  if (clean.length > 2_000_000) throw new AppError('LIMIT_EXCEEDED', '粘贴文本长度超过上限');

  // Detect delimiter on first logical record outside quotes.
  let delimiter = ',';
  {
    let inQ = false;
    let tabs = 0, commas = 0;
    for (let i = 0; i < clean.length; i++) {
      const ch = clean[i];
      if (ch === '"') {
        if (inQ && clean[i + 1] === '"') { i++; continue; }
        inQ = !inQ;
        continue;
      }
      if (!inQ && (ch === '\n' || ch === '\r')) break;
      if (!inQ && ch === '\t') tabs++;
      if (!inQ && ch === ',') commas++;
    }
    delimiter = tabs > 0 && tabs >= commas ? '\t' : ',';
  }

  const rawRows: Array<{ cells: string[]; line: number }> = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;
  let fieldStarted = false;
  let line = 1;
  let recordStartLine = 1;

  const pushRow = () => {
    row.push(field);
    rawRows.push({ cells: row, line: recordStartLine });
    row = [];
    field = '';
    fieldStarted = false;
  };

  for (let i = 0; i < clean.length; i++) {
    const ch = clean[i];
    if (inQuotes) {
      if (ch === '"') {
        if (clean[i + 1] === '"') { field += '"'; i++; }
        else inQuotes = false;
      } else {
        if (ch === '\n') line++;
        else if (ch === '\r' && clean[i + 1] !== '\n') line++;
        field += ch;
      }
      continue;
    }
    if (ch === '"' && !fieldStarted) {
      inQuotes = true;
      fieldStarted = true;
      continue;
    }
    if (ch === delimiter) {
      row.push(field);
      field = '';
      fieldStarted = false;
      continue;
    }
    if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && clean[i + 1] === '\n') i++;
      pushRow();
      line++;
      recordStartLine = line;
      continue;
    }
    field += ch;
    fieldStarted = true;
  }
  if (fieldStarted || field !== '' || row.length > 0) {
    pushRow();
  }

  // Drop trailing all-blank records only (interior blank rows are skipped later without losing line numbers).
  while (rawRows.length && rawRows[rawRows.length - 1].cells.every((c) => c.trim() === '')) rawRows.pop();
  if (!rawRows.length) throw new AppError('INVALID_ARGUMENT', '未解析到任何非空行');
  if (rawRows.length > 100_000) throw new AppError('LIMIT_EXCEEDED', '粘贴行数超过 100000 上限');
  for (const r of rawRows) if (r.cells.length > 512) throw new AppError('LIMIT_EXCEEDED', '粘贴列数超过 512 上限');

  return {
    rows: rawRows.map((r) => r.cells),
    rowNumbers: rawRows.map((r) => r.line),
    delimiter
  };
}

function normalizeMaxScoreU(v: unknown): number | null {
  if (v === null || v === undefined || String(v).trim() === '') return null;
  const n = Number(String(v).trim());
  if (!Number.isFinite(n) || n <= 0) return null;
  return n < 10000 ? Math.round(n * 10000) : Math.round(n);
}

function subjectExcludedBySelection(subjectCode: string | undefined, selectionGroup: string | null): boolean {
  if (!subjectCode || !selectionGroup) return false;
  const sg = selectionGroup.replace(/\s+/g, '');
  if (!sg || sg.length > 6) return false;
  const ch = SUBJECT_SINGLE_CHAR[subjectCode];
  if (!ch) return false;
  // Only apply when group looks like a Chinese subject combination (e.g. 物化生 / 史政地).
  if (!/^[物化生史地政技]+$/.test(sg)) return false;
  return !sg.includes(ch);
}

function makePasteLocator(rowNumber: number, columnIndex: number, b: FieldBinding | undefined, description: string): SourceLocator {
  const letter = colLetter(columnIndex);
  return {
    id: `manual:${rowNumber}:${columnIndex}:${b?.target || 'x'}`,
    sheetName: '批量粘贴',
    cellRange: `${letter}${rowNumber}`,
    rowNumber,
    columnLabel: letter,
    sourceKind: 'MANUAL',
    locator: {
      row: rowNumber - 1,
      rowNumber,
      col: columnIndex,
      column: columnIndex + 1,
      columnLetter: letter,
      manualPaste: true,
      ...(b ? { headerPath: b.headerPath } : {})
    },
    description
  };
}

export function buildPasteCandidates(
  text: string,
  target: { kind: 'ROSTER' | 'EXAM' | 'SCORES'; examId?: string; classId?: string },
  mapping: ConfirmedMapping
): { candidates: FileCandidates; rowCount: number } {
  const { rows, rowNumbers } = parsePasteMatrix(text);
  const headerRows = mapping.headerRows?.length
    ? mapping.headerRows
    : mapping.sheetSelectors?.[0]?.headerRows?.length
      ? mapping.sheetSelectors[0].headerRows!
      : [0];
  const lastHeaderRow = Math.max(...headerRows);
  const sel = mapping.sheetSelectors?.[0];
  const bodyStart = sel?.bodyStart !== undefined ? sel.bodyStart : lastHeaderRow + 1;
  const bodyEnd = sel?.bodyEnd !== undefined ? sel.bodyEnd : rows.length - 1;

  const bindings = mapping.bindings || [];
  const nameBinding = bindings.find((b) => b.target === 'student.name');
  if (!nameBinding) throw new AppError('NEEDS_MAPPING', '粘贴映射缺少 student.name（姓名）绑定');
  const idBindings = bindings.filter((b) => b.target === 'student.identifier');
  const scoreBindings = bindings.filter((b) => b.target === 'score');
  const rankBindings = bindings.filter((b) => b.target === 'rank');
  const classBinding = bindings.find((b) => b.target === 'classLabel');
  const selectionBinding = bindings.find((b) => b.target === 'selectionGroup');
  const statusBindings = bindings.filter((b) => b.target === 'status');
  const questionBindings = bindings.filter((b) => b.target === 'question');
  const questionScoreBindings = bindings.filter((b) => b.target === 'questionScore');
  const statusDict: Record<string, ValueStatus> = { ...DEFAULT_STATUS_DICTIONARY, ...(mapping.options?.statusDictionary || {}) };

  const out = emptyCandidates();
  const issues: Issue[] = [];
  const locatorMap = new Map<string, SourceLocator>();
  const registerLoc = (loc: SourceLocator) => { if (!locatorMap.has(loc.id)) locatorMap.set(loc.id, loc); return loc; };

  // Emit question metadata and per-student question scores; never silently drop validated bindings.
  const qItemBindings = [...questionBindings, ...questionScoreBindings];
  for (const qb of qItemBindings) {
    const sem = qb.semantic || {};
    if (!String(sem.questionExternalCode || '').trim() || !String(sem.subjectCode || '').trim()) {
      throw new AppError('INVALID_ARGUMENT', `粘贴映射的 ${qb.target} 绑定（列 ${qb.columnIndex}）必须明确提供 semantic.questionExternalCode 与 semantic.subjectCode`);
    }
  }
  const emittedQuestionKeys = new Set<string>();
  let questionOrder = 0;
  const headerRowNumber = rowNumbers[headerRows[0]] || 1;
  for (const qb of qItemBindings) {
    const sem = qb.semantic || {};
    const subjectCode = String(sem.subjectCode).trim();
    const externalCode = String(sem.questionExternalCode).trim();
    const key = `${subjectCode}|${externalCode}`;
    if (emittedQuestionKeys.has(key)) continue;
    emittedQuestionKeys.add(key);
    questionOrder += 1;
    const nodeKind = sem.nodeKind === 'GROUP' || sem.nodeKind === 'PAPER_SUMMARY' ? sem.nodeKind : 'LEAF';
    const loc = registerLoc(makePasteLocator(headerRowNumber, qb.columnIndex, questionBindings[0] || qb, `题目表头 ${externalCode}`));
    const qc: QuestionCandidate = {
      candidateId: `question_${questionOrder}_${externalCode}`,
      sourceLocator: loc,
      rawText: externalCode,
      confidence: 1,
      subjectCode,
      externalCode,
      displayNumber: sem.displayNumber || externalCode,
      parentExternalCode: sem.parentExternalCode || null,
      nodeKind,
      sectionKey: sem.sectionKey || null,
      maxU: normalizeMaxScoreU(sem.maxScore),
      countInTotal: sem.countInTotal !== 'false' && nodeKind !== 'PAPER_SUMMARY',
      displayOrder: Number(sem.displayOrder || questionOrder),
      answer: sem.answer || null
    };
    out.questions.push(qc);
  }

  const studentNoFreq = new Map<string, number>();
  const bodyIndices: number[] = [];
  for (let r = bodyStart; r <= Math.min(bodyEnd, rows.length - 1); r++) {
    if (headerRows.includes(r)) continue;
    const cells = rows[r];
    if (!cells || cells.every((c) => c.trim() === '')) continue;
    bodyIndices.push(r);
    for (const ib of idBindings) {
      if ((ib.semantic?.kind || 'STUDENT_NO') === 'STUDENT_NO') {
        const v = (cells[ib.columnIndex] ?? '').trim();
        if (v) studentNoFreq.set(v, (studentNoFreq.get(v) || 0) + 1);
      }
    }
  }

  const isRoster = target.kind === 'ROSTER';
  for (const r of bodyIndices) {
    const cells = rows[r];
    const lineNo = rowNumbers[r];
    const nameRaw = cells[nameBinding.columnIndex] ?? '';
    const name = nameRaw.trim();
    if (!name) {
      const loc = registerLoc(makePasteLocator(lineNo, nameBinding.columnIndex, nameBinding, '学生姓名'));
      issues.push({ severity: 'BLOCKER', code: 'MISSING_STUDENT_NAME', message: '粘贴行缺少必填姓名，未生成身份候选', sourceRef: loc.id });
      continue;
    }

    const classLabel = classBinding ? (cells[classBinding.columnIndex] ?? '').trim() || null : null;
    const selectionGroup = selectionBinding ? (cells[selectionBinding.columnIndex] ?? '').trim() || null : null;

    let rowStatusOverride: ValueStatus | null = null;
    let statusHint: string | undefined;
    for (const sb of statusBindings) {
      const txt = (cells[sb.columnIndex] ?? '').trim();
      if (!txt) continue;
      const mapped = statusDict[txt];
      if (mapped && mapped !== 'VALID') {
        rowStatusOverride = mapped;
        statusHint = txt;
        break;
      }
    }

    const identifiers: Array<{ kind: 'STUDENT_NO' | 'CANDIDATE_NO' | 'ADMISSION_NO' | 'OTHER'; value: string }> = [];
    let candidateNo: string | null = null;
    let admissionNo: string | null = null;
    let studentNo: string | null = null;
    for (const ib of idBindings) {
      const rawVal = cells[ib.columnIndex] ?? '';
      const v = rawVal.trim(); // preserve leading zeros like 00123
      if (!v) continue;
      const kindRaw = ib.semantic?.kind || 'STUDENT_NO';
      const kind = kindRaw === 'CANDIDATE_NO' || kindRaw === 'ADMISSION_NO' || kindRaw === 'STUDENT_NO' ? kindRaw : 'OTHER';
      registerLoc(makePasteLocator(lineNo, ib.columnIndex, ib, String(ib.headerPath?.join('/') || '编号')));
      identifiers.push({ kind, value: v });
      if (kind === 'CANDIDATE_NO' && !candidateNo) candidateNo = v;
      else if (kind === 'ADMISSION_NO' && !admissionNo) admissionNo = v;
      else if (kind === 'STUDENT_NO' && !studentNo) studentNo = v;
    }

    const anchorCandidateId = isRoster ? `roster_${lineNo}` : `part_${lineNo}`;
    const rowScores: ScoreCandidate[] = [];

    if (isRoster) {
      const loc = registerLoc(makePasteLocator(lineNo, nameBinding.columnIndex, nameBinding, '粘贴花名册姓名'));
      const rc: RosterCandidate = {
        candidateId: anchorCandidateId,
        sourceLocator: loc,
        rawText: nameRaw,
        confidence: 1,
        name,
        ...(classLabel ? { classLabel } : {}),
        ...(selectionGroup ? { selectionGroup } : {}),
        identifiers,
        sourceKind: 'MANUAL'
      };
      out.roster.push(rc);
    } else {
      for (const sb of scoreBindings) {
        const cellText = cells[sb.columnIndex] ?? '';
        const t = cellText.trim();
        const sem = sb.semantic || {};
        const subjectCode = sem.subjectCode || undefined;
        const kind = (sem.kind === 'TOTAL' || sem.kind === 'COMBINATION' || sem.kind === 'SUBJECT')
          ? sem.kind
          : (subjectCode ? 'SUBJECT' : 'TOTAL');
        const scoreBasisRaw = sem.scoreBasis || mapping.options?.scoreBasisDefault || 'OTHER';
        const scoreBasis = (SCORE_BASES.has(scoreBasisRaw) ? scoreBasisRaw : 'OTHER') as ScoreCandidate['scoreBasis'];
        const metricCode = sem.metricCode || (subjectCode ? `subject:${subjectCode}:${scoreBasis === 'ASSIGNED' ? 'assigned' : scoreBasis === 'RAW' ? 'raw' : 'other'}` : 'total:source:general');
        const metricLabel = sem.metricLabel || sb.headerPath?.[sb.headerPath.length - 1] || metricCode;
        const maxU = kind === 'SUBJECT'
          ? (normalizeMaxScoreU(sem.maxScore) ?? normalizeMaxScoreU(mapping.options?.maxScores?.[subjectCode || '']) ?? DEFAULT_SUBJECT_MAX_U[subjectCode || ''] ?? null)
          : (normalizeMaxScoreU(sem.maxScore) ?? normalizeMaxScoreU(mapping.options?.maxScores?.[metricCode]) ?? null);

        let valueStatus: ValueStatus = 'VALID';
        let pointsU: number | null = null;
        let scoreStatusHint: string | undefined;
        const loc = registerLoc(makePasteLocator(lineNo, sb.columnIndex, sb, metricLabel));
        const candidateId = `score_${lineNo}_${sb.columnIndex}`;

        if (rowStatusOverride) {
          valueStatus = rowStatusOverride;
          scoreStatusHint = statusHint;
        } else if (t === '') {
          valueStatus = subjectExcludedBySelection(subjectCode, selectionGroup) ? 'NOT_SELECTED' : 'MISSING';
        } else if (statusDict[t] && statusDict[t] !== 'VALID') {
          valueStatus = statusDict[t];
          statusHint = t;
        } else {
          try {
            pointsU = toPointsU(t);
            valueStatus = 'VALID';
          } catch (err) {
            const isPrecision = /4位|精度/.test(err instanceof Error ? err.message : '');
            valueStatus = 'PENDING';
            pointsU = null;
            issues.push({
              severity: 'BLOCKER',
              code: isPrecision ? 'SCORE_PRECISION_INVALID' : 'SCORE_NON_NUMERIC',
              message: isPrecision ? '粘贴分数小数位超过4位，拒绝四舍五入' : '粘贴分数不是有效数值或已知状态文本',
              sourceRef: loc.id,
              candidateId
            });
          }
        }

        const sc: ScoreCandidate = {
          candidateId,
          sourceLocator: loc,
          rawText: cellText,
          confidence: 1,
          participantCandidateId: anchorCandidateId,
          studentName: name,
          metricCode,
          metricLabel,
          kind,
          ...(subjectCode ? { subjectCode } : {}),
          scoreBasis,
          maxU,
          pointsU,
          valueStatus,
          ...(scoreStatusHint ? { statusHint: scoreStatusHint } : {}),
          ...(scoreBasis === 'OTHER' && valueStatus === 'VALID' ? { needsBasisConfirmation: true } : {})
        };
        rowScores.push(sc);
        out.scores.push(sc);
      }

      const rowQScores: QuestionScoreCandidate[] = [];
      for (const qb of questionScoreBindings) {
        const cellText = cells[qb.columnIndex] ?? '';
        const t = cellText.trim();
        const sem = qb.semantic || {};
        const subjectCode = String(sem.subjectCode || '').trim();
        const externalCode = String(sem.questionExternalCode || '').trim();
        let valueStatus: ValueStatus = 'VALID';
        let pointsU: number | null = null;
        const loc = registerLoc(makePasteLocator(lineNo, qb.columnIndex, qb, `逐题分 ${externalCode}`));
        const candidateId = `qscore_${lineNo}_${qb.columnIndex}`;

        if (rowStatusOverride) {
          valueStatus = rowStatusOverride;
        } else if (t === '') {
          valueStatus = subjectExcludedBySelection(subjectCode, selectionGroup) ? 'NOT_SELECTED' : 'MISSING';
        } else if (statusDict[t] && statusDict[t] !== 'VALID') {
          valueStatus = statusDict[t];
        } else {
          try {
            pointsU = toPointsU(t);
            valueStatus = 'VALID';
          } catch (err) {
            const isPrecision = /4位|精度/.test(err instanceof Error ? err.message : '');
            valueStatus = 'PENDING';
            pointsU = null;
            issues.push({
              severity: 'BLOCKER',
              code: isPrecision ? 'SCORE_PRECISION_INVALID' : 'SCORE_NON_NUMERIC',
              message: isPrecision ? `粘贴逐题分（${externalCode}）小数位超过4位，拒绝四舍五入` : `粘贴逐题分（${externalCode}）不是有效数值或已知状态文本`,
              sourceRef: loc.id,
              candidateId
            });
          }
        }

        const qs: QuestionScoreCandidate = {
          candidateId,
          sourceLocator: loc,
          rawText: cellText,
          confidence: 1,
          participantCandidateId: anchorCandidateId,
          studentName: name,
          questionExternalCode: externalCode,
          pointsU,
          status: valueStatus,
          origin: 'IMPORTED',
          quality: 'UNVERIFIED'
        };
        rowQScores.push(qs);
        out.questionScores.push(qs);
      }

      let participantState: ParticipantCandidate['participantState'] = 'PARTICIPATING';
      const statusesAll = [...rowScores.map((s) => s.valueStatus), ...rowQScores.map((q) => q.status)];
      if (statusesAll.length && statusesAll.every((s) => s === 'ABSENT')) participantState = 'ABSENT';
      else if (rowScores.some((s) => s.valueStatus === 'VALID')) participantState = 'PARTICIPATING';
      else if (rowStatusOverride === 'ABSENT') participantState = 'ABSENT';
      else if (!rowScores.length && rowStatusOverride) participantState = 'UNKNOWN';
      else if (rowScores.length && rowScores.every((s) => s.valueStatus === 'NOT_SELECTED')) participantState = 'UNKNOWN';

      const nameLoc = registerLoc(makePasteLocator(lineNo, nameBinding.columnIndex, nameBinding, '粘贴成绩姓名'));
      out.participants.push({
        candidateId: anchorCandidateId,
        sourceLocator: nameLoc,
        rawText: nameRaw,
        confidence: 1,
        name,
        candidateNo,
        admissionNo,
        studentNo,
        ...(classLabel ? { classLabel } : {}),
        ...(selectionGroup ? { selectionGroup } : {}),
        participantState,
        identifiersUnverified: studentNo ? (studentNoFreq.get(studentNo) || 0) > 1 : false
      });

      for (const rb of rankBindings) {
        const cellText = cells[rb.columnIndex] ?? '';
        const t = cellText.trim();
        const sem = rb.semantic || {};
        const scopeType = (SCOPE_TYPES.has(sem.scopeType) ? sem.scopeType : 'SCHOOL') as ScopeType;
        const scopeLabel = sem.scopeLabel || rb.headerPath?.[rb.headerPath.length - 1] || scopeType;
        let metricCode = sem.metricCode || '';
        if (!metricCode) {
          metricCode = scoreBindings.length === 1
            ? (scoreBindings[0].semantic?.metricCode || `subject:${scoreBindings[0].semantic?.subjectCode || ''}:raw`)
            : (scoreBindings[0]?.semantic?.metricCode || 'total:source:general');
        }
        const populationKey = sem.populationKey || `${scopeType}:${scopeLabel}`;
        const loc = registerLoc(makePasteLocator(lineNo, rb.columnIndex, rb, scopeLabel));
        let status: RankCandidate['status'] = 'VALID';
        let rankValue: number | null = null;
        if (t === '' || statusDict[t]) {
          status = 'MISSING';
          rankValue = null;
        } else if (/^\d+$/.test(t) && Number(t) >= 1) {
          status = 'VALID';
          rankValue = Number(t);
        } else {
          status = 'VALID';
          rankValue = 0; // invalid rank value -> caught by validation with locator
        }
        out.ranks.push({
          candidateId: `rank_${lineNo}_${rb.columnIndex}`,
          sourceLocator: loc,
          rawText: cellText,
          confidence: 1,
          participantCandidateId: anchorCandidateId,
          studentName: name,
          metricCode,
          scopeType,
          scopeLabel,
          populationKey,
          rankValue,
          status,
          rawLabel: scopeLabel
        });
      }
    }
  }

  out.sourceRefs = [...locatorMap.values()];
  out.parseIssues = issues;
  return { candidates: out, rowCount: bodyIndices.length };
}
