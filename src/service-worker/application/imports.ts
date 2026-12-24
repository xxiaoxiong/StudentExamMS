import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { createRequire } from 'node:module';
import { AppError, newId, nowIso, type PageResult } from '../../shared/contracts/common';
import { IMPORT_TEMPLATES, templateHeaders, type ImportTemplateKind } from '../../shared/import-templates';
import type {
  ConfirmedMapping, ImportPhase, ImportPreview, JobState, MappingDraft,
  ParseResult, PreviewRow, SourceLocator
} from '../../shared/contracts/import';
import { computeFormatFingerprint } from '../../shared/protocols/fingerprint';
import { escapeSpreadsheetText } from '../../shared/protocols/export-safety';
import { discoverSupportedFiles } from '../files/discovery';
import { stageObjectFile } from '../files/object-store';
import { jobSourcesDir, stageFileForParser } from '../files/staging';
import { notifyMutation, type ServiceContext } from './context';
import {
  KNOWN_AUTO_ADAPTERS, TERMINAL_JOB_PHASES, WAITABLE_DONE_PHASES,
  emptyCandidates, errorAppCode, safeErrorText, scopeKey, redactStudentNames,
  type FileCandidates, type InternalFile, type InternalJob, type PersonGroup
} from './import-types';
import {
  emitJobProgress, getJobForContext, getJobFromMemoryOrSnapshot, getTestHooks,
  invalidateJobTokens, jobStateFromSnapshot, jobsById, persistJob,
  previewTokens, setTestHooks, toJobState, collectStudentNamesForRedaction
} from './import-runtime';
import { computeCandidateDigest, runValidation } from './import-validation';
import { buildPasteCandidates, validateImportMapping } from './import-paste';
import { commitJobTransaction } from './import-commit';
import { commitUndoForToken, previewUndoForBatch } from './import-undo';

export { recoverInterruptedImports } from '../files/staging';
export { discoverSupportedFiles } from '../files/discovery';

const requireLocal = createRequire(__filename);
const XLSX = requireLocal('xlsx') as typeof import('xlsx');

const backgroundRuns = new Map<string, Promise<void>>();

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function cmpStr(a: string, b: string): number { return a < b ? -1 : a > b ? 1 : 0; }

function redactFileWarning(text: string): string {
  return text
    .replace(/[A-Za-z]:\\[^\s"']+/g, '[文件路径]')
    .replace(/\\\\[^\s"']+/g, '[文件路径]')
    .slice(0, 240);
}

function parserTargetForJob(job: InternalJob) {
  const kind: 'ROSTER' | 'EXAM' = job.kindHint === 'ROSTER' ? 'ROSTER' : 'EXAM';
  return {
    kind,
    ...(job.targetExamId ? { examId: job.targetExamId } : {}),
    ...(job.targetClassId ? { classId: job.targetClassId } : {}),
    ...(job.rosterClassId ? { rosterClassId: job.rosterClassId } : {}),
    ...(job.subjectCode ? { subjectCode: job.subjectCode } : {})
  };
}

function isPlainObj(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

function normalizeInspectResponse(raw: unknown) {
  const obj: Record<string, unknown> = isPlainObj(raw) ? raw : {};
  const summary = isPlainObj(obj.summary) ? obj.summary
    : isPlainObj(obj.workbook) ? obj.workbook
      : Array.isArray(obj.sheets) ? obj : null;

  const probes: Array<{ adapterId: string; confidence: number; matched?: boolean }> = [];
  const pushProbe = (p: unknown) => {
    if (!isPlainObj(p) || typeof p.adapterId !== 'string' || !p.adapterId) return;
    const confidence = typeof p.confidence === 'number' ? p.confidence : (typeof p.score === 'number' ? p.score : 0);
    if (p.matched === false && confidence === 0) return;
    probes.push({ adapterId: p.adapterId, confidence, ...(typeof p.matched === 'boolean' ? { matched: p.matched } : {}) });
  };
  pushProbe(obj.probe);
  if (Array.isArray(obj.probes)) obj.probes.forEach(pushProbe);
  if (Array.isArray(obj.adapterProbes)) obj.adapterProbes.forEach(pushProbe);
  if (Array.isArray(obj.adapters)) obj.adapters.forEach(pushProbe);
  if (typeof obj.adapterId === 'string') pushProbe({ adapterId: obj.adapterId, confidence: obj.confidence ?? obj.adapterConfidence ?? 0 });
  if (isPlainObj(obj.matched)) pushProbe(obj.matched);
  if (summary && typeof summary.probedAdapterId === 'string') {
    pushProbe({ adapterId: summary.probedAdapterId, confidence: summary.probedConfidence ?? 0 });
  }

  const rawDrafts = Array.isArray(obj.mappingDrafts) ? obj.mappingDrafts
    : Array.isArray(obj.drafts) ? obj.drafts
      : Array.isArray(obj.suggestedMappings) ? obj.suggestedMappings : [];
  const mappingDrafts: MappingDraft[] = [];
  for (const d of rawDrafts) {
    if (!isPlainObj(d)) continue;
    const mp = isPlainObj(d.mapping) ? d.mapping as unknown as ConfirmedMapping : (isPlainObj(d) && Array.isArray(d.bindings) ? d as unknown as ConfirmedMapping : null);
    if (!mp || typeof mp.adapterId !== 'string') continue;
    mappingDrafts.push({
      adapterId: String(d.adapterId || mp.adapterId),
      confidence: typeof d.confidence === 'number' ? d.confidence : 0.5,
      label: String(d.label || d.title || d.name || mp.adapterId),
      mapping: structuredClone(mp),
      warnings: Array.isArray(d.warnings) ? d.warnings.map((w) => String(w)).slice(0, 20) : []
    });
  }

  probes.sort((a, b) => b.confidence - a.confidence);
  let adapterId = probes[0]?.adapterId;
  let confidence = probes[0]?.confidence ?? 0;
  if (!adapterId && summary && typeof summary.probedAdapterId === 'string') {
    adapterId = summary.probedAdapterId;
    confidence = typeof summary.probedConfidence === 'number' ? summary.probedConfidence : 0;
  }
  if (!adapterId && mappingDrafts[0]) {
    adapterId = mappingDrafts[0].adapterId;
    confidence = mappingDrafts[0].confidence;
  }

  const rpList: unknown[] = Array.isArray(obj.regionPreviews) ? obj.regionPreviews
    : summary && Array.isArray(summary.regionPreviews) ? summary.regionPreviews : [];
  let headerPaths: string[][] | undefined;
  const candidateHP = obj.headerPaths || summary?.headerPaths || (isPlainObj(rpList[0]) ? rpList[0].headerPaths : undefined);
  if (Array.isArray(candidateHP)) {
    headerPaths = candidateHP.filter((x): x is string[] => Array.isArray(x)).map((x) => x.map((s) => String(s)));
  }

  const regionsRaw = Array.isArray(obj.regions) ? obj.regions
    : summary && Array.isArray(summary.regions) ? summary.regions
      : Array.isArray(obj.sheetRegions) ? obj.sheetRegions : [];
  const regionsSummary = regionsRaw.filter(isPlainObj).map((r) => ({
    sheetName: String(r.sheetName || ''),
    purpose: String(r.purpose || 'UNKNOWN'),
    range: String(r.range || '')
  })).filter((r) => r.sheetName);

  const regionPurpose = regionsSummary[0]?.purpose || mappingDrafts[0]?.mapping.sheetSelectors?.[0]?.purpose || 'SCORES';
  const headerLevels = mappingDrafts[0]?.mapping.headerRows?.length || (Array.isArray(obj.headerRows) ? obj.headerRows.length : 0) || 1;

  const sheetSummary = {
    adapterId: adapterId || null,
    confidence,
    sheetCount: summary && Array.isArray(summary.sheets) ? summary.sheets.length : regionsSummary.length,
    regions: regionsSummary,
    format: summary && typeof summary.format === 'string' ? summary.format : undefined
  };

  return { adapterId, confidence, headerPaths, headerLevels, regionPurpose, mappingDrafts, regionsSummary, sheetSummary };
}

function makeFallbackGenericDraft(headerLevels = 1, regionPurpose = 'SCORES'): MappingDraft {
  return {
    adapterId: 'mapped.generic.v1',
    confidence: 0.1,
    label: '通用字段映射（需人工确认姓名/编号/分数列绑定）',
    warnings: ['未识别到高置信专用格式，请手动绑定字段并预览确认，或保存为可复用规则'],
    mapping: {
      schemaVersion: 1,
      adapterId: 'mapped.generic.v1',
      adapterVersion: '1.0.0',
      fileKind: 'xlsx',
      sheetSelectors: [{ sheetName: '', purpose: (regionPurpose || 'UNKNOWN') as never }],
      headerRows: Array.from({ length: headerLevels }, (_, i) => i),
      bindings: [],
      options: {}
    }
  };
}

function normalizeParseResult(raw: unknown): ParseResult {
  const obj: Record<string, unknown> = isPlainObj(raw) ? raw : {};
  let candidate: Record<string, unknown> = obj;
  const looksLikeResult = (x: Record<string, unknown>) =>
    Array.isArray(x.scores) || Array.isArray(x.roster) || Array.isArray(x.participants) || Array.isArray(x.questions) || Array.isArray(x.questionScores) || typeof x.adapterId === 'string';
  if (!looksLikeResult(obj)) {
    for (const k of ['result', 'parseResult', 'data', 'value']) {
      if (isPlainObj(obj[k]) && looksLikeResult(obj[k] as Record<string, unknown>)) {
        candidate = obj[k] as Record<string, unknown>;
        break;
      }
    }
  }
  const arr = <T,>(v: unknown): T[] => (Array.isArray(v) ? structuredClone(v) as T[] : []);
  const pr: ParseResult = {
    adapterId: typeof candidate.adapterId === 'string' ? candidate.adapterId : 'mapped.generic.v1',
    regions: arr(candidate.regions),
    roster: arr(candidate.roster),
    participants: arr(candidate.participants),
    scores: arr(candidate.scores),
    ranks: arr(candidate.ranks),
    questions: arr(candidate.questions),
    questionScores: arr(candidate.questionScores),
    groupStats: arr(candidate.groupStats),
    issues: arr(candidate.issues),
    sourceRefs: arr(candidate.sourceRefs),
    ...(Array.isArray(candidate.warnings) ? { warnings: candidate.warnings.map(String) } : {}),
    ...(typeof candidate.headerSignature === 'string' ? { headerSignature: candidate.headerSignature } : {}),
    ...(Array.isArray(candidate.historyRawLists) ? { historyRawLists: structuredClone(candidate.historyRawLists) } : {}),
    ...(typeof candidate.sheetName === 'string' ? { sheetName: candidate.sheetName } : {}),
    ...(Array.isArray(candidate.headerPaths) ? { headerPaths: structuredClone(candidate.headerPaths) } : {}),
    ...(Array.isArray(candidate.reconciles) ? { reconciles: structuredClone(candidate.reconciles) } : {})
  };
  return pr;
}

function applyParseToFile(f: InternalFile, pr: ParseResult): void {
  const candidates: FileCandidates = {
    roster: pr.roster || [],
    participants: pr.participants || [],
    scores: pr.scores || [],
    ranks: pr.ranks || [],
    questions: pr.questions || [],
    questionScores: pr.questionScores || [],
    groupStats: pr.groupStats || [],
    historyRawLists: pr.historyRawLists || [],
    sourceRefs: [],
    parseIssues: pr.issues || [],
    reconciles: pr.reconciles || []
  };

  const locMap = new Map<string, SourceLocator>();
  for (const l of pr.sourceRefs || []) if (l && l.id) locMap.set(l.id, { ...l, importFileId: f.fileId });
  const addCandidateLoc = (item: { sourceLocator?: SourceLocator }) => {
    const l = item.sourceLocator;
    if (l && l.id) {
      const copy = { ...l, importFileId: f.fileId };
      if (!locMap.has(l.id)) locMap.set(l.id, copy);
      item.sourceLocator = copy;
    }
  };
  for (const list of [candidates.roster, candidates.participants, candidates.scores, candidates.ranks, candidates.questions, candidates.questionScores, candidates.groupStats]) {
    for (const item of list) addCandidateLoc(item);
  }
  for (const item of candidates.historyRawLists) {
    if (item.sourceRefId && !locMap.has(item.sourceRefId)) {
      locMap.set(item.sourceRefId, {
        id: item.sourceRefId, importFileId: f.fileId, sheetName: pr.sheetName || null,
        cellRange: null, rowNumber: item.rowNumber || null, columnLabel: item.listHeader || '答错名单',
        sourceKind: 'DIRECT_CELL', locator: { rowNumber: item.rowNumber, externalCode: item.externalCode },
        description: `题 ${item.externalCode} 名单`
      });
    }
  }
  candidates.sourceRefs = [...locMap.values()];
  f.candidates = candidates;
  f.parseWarnings = pr.warnings || [];
  if (pr.adapterId) f.adapterId = pr.adapterId;
  if (pr.headerPaths && pr.headerPaths.length) f.headerPaths = pr.headerPaths;
  if (pr.regions && pr.regions.length) {
    f.regionsSummary = pr.regions.map((r) => ({ sheetName: r.sheetName, purpose: r.purpose, range: r.range }));
    const primary = pr.regions.find((r) => r.sheetName === pr.sheetName) || pr.regions[0];
    f.regionPurpose = primary.purpose;
    f.headerLevels = primary.headerRows.length || f.headerLevels || 1;
  }

  const hp = f.headerPaths?.length ? f.headerPaths : (f.mapping?.bindings.map((b) => b.headerPath) || []);
  f.fingerprint = pr.headerSignature || computeFormatFingerprint({
    headerPaths: hp,
    headerLevels: f.headerLevels || f.mapping?.headerRows?.length || 1,
    regionPurpose: f.regionPurpose || f.mapping?.sheetSelectors?.[0]?.purpose || 'SCORES',
    adapterId: f.adapterId || 'mapped.generic.v1',
    adapterVersion: f.adapterVersion || f.mapping?.adapterVersion || '1.0.0'
  });
  f.sheetSummary = {
    adapterId: f.adapterId || null,
    regions: f.regionsSummary || [],
    historyLeafLists: candidates.historyRawLists.length
  };
  if (f.isPaste) f.kind = f.pasteTarget?.kind === 'ROSTER' ? 'ROSTER' : 'paste';
  else if (candidates.roster.length > 0 && candidates.scores.length === 0 && candidates.participants.length === 0) f.kind = 'ROSTER';
  else if (f.adapterId === 'exam.history-analysis.v1' || (candidates.questions.length > 0 && candidates.scores.length === 0 && candidates.participants.length === 0)) f.kind = 'QUESTION_STATS';
  else f.kind = 'EXAM';
  f.state = 'PARSED';
}

async function callParseFile(ctx: ServiceContext, job: InternalJob, f: InternalFile, mapping?: ConfirmedMapping): Promise<void> {
  const m = mapping || f.mapping;
  if (f.isPaste) {
    if (!m || !f.pasteTarget) throw new AppError('NEEDS_MAPPING', '粘贴来源缺少映射');
    const built = buildPasteCandidates(f.pasteText || '', f.pasteTarget, m);
    const pseudoPr: ParseResult = {
      adapterId: m.adapterId,
      regions: [],
      roster: built.candidates.roster,
      participants: built.candidates.participants,
      scores: built.candidates.scores,
      ranks: built.candidates.ranks,
      questions: built.candidates.questions,
      questionScores: built.candidates.questionScores,
      groupStats: built.candidates.groupStats,
      issues: built.candidates.parseIssues,
      sourceRefs: built.candidates.sourceRefs,
      headerPaths: m.bindings.map((b) => b.headerPath)
    };
    applyParseToFile(f, pseudoPr);
    f.kind = f.pasteTarget.kind === 'ROSTER' ? 'ROSTER' : 'paste';
    return;
  }
  if (!ctx.parser) throw new AppError('IO_ERROR', '解析服务未连接，无法调用 parser-worker');
  const raw = await ctx.parser.call('parseWorkbook', {
    filePath: f.staged.stagedPath,
    fileName: f.displayName,
    fileSha256: f.sha256,
    target: parserTargetForJob(job),
    ...(m?.adapterId || f.adapterId ? { adapterId: m?.adapterId || f.adapterId } : {}),
    ...(m ? { mapping: m, confirmedMapping: m } : {})
  }, { timeoutMs: 60000, signal: job.abortController.signal });

  if (job.cancelRequested) return;
  const pr = normalizeParseResult(raw);
  applyParseToFile(f, pr);
  f.adapterVersion = m?.adapterVersion || f.adapterVersion || '1.0.0';
}

function createEmptyJob(ctx: ServiceContext, jobId: string, input: {
  kindHint: 'ROSTER' | 'EXAM' | 'MANUAL';
  explicitKindHint: boolean;
  targetExamId?: string | null;
  targetClassId?: string | null;
  rosterClassId?: string | null;
  subjectCode?: string | null;
}): InternalJob {
  const ts = nowIso();
  const job: InternalJob = {
    jobId,
    workspaceDir: ctx.workspaceDir,
    dbm: ctx.dbm,
    kindHint: input.kindHint,
    explicitKindHint: input.explicitKindHint,
    targetExamId: input.targetExamId || null,
    targetClassId: input.targetClassId || null,
    rosterClassId: input.rosterClassId || null,
    subjectCode: input.subjectCode || null,
    phase: 'DISCOVERING',
    seq: 0,
    baseRevision: ctx.dbm.getDataRevision(),
    message: '正在发现与暂存导入文件',
    cancelRequested: false,
    createdAt: ts,
    updatedAt: ts,
    abortController: new AbortController(),
    files: [],
    mappingDrafts: [],
    identityDecisions: new Map(),
    basisDecisions: new Map(),
    conflictDecisions: new Map(),
    scoreSkips: new Set(),
    skipDerivedQuestions: false,
    resolutionLog: [],
    lastPersistedFpWarnings: [],
    persons: [],
    personByKey: new Map(),
    scoreEntries: [],
    rankEntries: [],
    explicitQuestionScores: [],
    derivedQuestionScores: [],
    derivedReconciles: [],
    questions: [],
    groupStats: [],
    internalIssues: [],
    issues: [],
    candidateCounts: {},
    previewRows: [],
    proposedCounts: { insert: 0, update: 0, unchanged: 0, skip: 0 },
    affectedStudentCount: 0,
    targetExamRequired: false
  };
  jobsById.set(jobId, job);
  return job;
}

// 1. discoverImports
export async function discoverImports(
  ctx: ServiceContext,
  input: { sourcePaths: string[]; targetExamId?: string | null; rosterClassId?: string | null; kindHint?: 'ROSTER' | 'EXAM' | 'MANUAL' }
): Promise<{ jobId: string; state: JobState }> {
  if (!input || !Array.isArray(input.sourcePaths) || !input.sourcePaths.length) {
    throw new AppError('INVALID_ARGUMENT', 'discoverImports 需要非空 sourcePaths 数组');
  }
  const kindHint = input.kindHint || 'EXAM';
  const job = createEmptyJob(ctx, newId(), {
    kindHint,
    explicitKindHint: Boolean(input.kindHint),
    targetExamId: input.targetExamId || null,
    rosterClassId: input.rosterClassId || null,
    targetClassId: input.rosterClassId || null
  });
  job.phase = 'DISCOVERING';
  emitJobProgress(ctx, job);
  persistJob(job);

  try {
    const discovered = discoverSupportedFiles(input.sourcePaths);
    if (!discovered.files.length) {
      job.phase = 'FAILED';
      job.message = `未发现可导入的 .xlsx/.xls/.csv 文件（跳过 ${discovered.skipped.length} 个符号链接/隐藏/临时/不支持项）`;
      job.updatedAt = nowIso();
      emitJobProgress(ctx, job, { terminal: true });
      persistJob(job);
      return { jobId: job.jobId, state: toJobState(job) };
    }

    if (!ctx.parser) throw new AppError('IO_ERROR', '解析服务未连接（ctx.parser 为空），无法导入文件');

    job.phase = 'PARSING';
    job.total = discovered.files.length;
    job.processed = 0;
    job.message = '正在暂存并识别工作簿格式';
    emitJobProgress(ctx, job);
    persistJob(job);

    const draftMap = new Map<string, MappingDraft>();

    for (let i = 0; i < discovered.files.length; i++) {
      if (job.cancelRequested) {
        job.phase = 'CANCELLED';
        job.message = '导入在发现/解析阶段被取消';
        job.updatedAt = nowIso();
        emitJobProgress(ctx, job, { terminal: true });
        persistJob(job);
        return { jobId: job.jobId, state: toJobState(job) };
      }
      const df = discovered.files[i];
      const fileId = newId();
      job.currentDisplayName = df.displayName;
      emitJobProgress(ctx, job);

      let staged;
      try {
        staged = stageFileForParser(ctx.workspaceDir, job.jobId, fileId, df.sourcePath, (dir, src) => stageObjectFile(dir, src));
      } catch (err) {
        const fe: InternalFile = {
          fileId, displayName: df.displayName, sizeBytes: df.sizeBytes, sha256: '',
          kind: 'EXAM', staged: { sha256: '', sizeBytes: df.sizeBytes, mime: 'application/octet-stream', stagedPath: '', relativePath: '', originalName: df.displayName },
          state: 'FAILED', warning: redactFileWarning(safeErrorText(err)), sheetSummary: {}, candidates: emptyCandidates()
        };
        job.files.push(fe);
        job.processed = i + 1;
        continue;
      }

      const f: InternalFile = {
        fileId,
        displayName: df.displayName,
        sizeBytes: staged.sizeBytes,
        sha256: staged.sha256,
        kind: input.kindHint === 'ROSTER' ? 'ROSTER' : 'EXAM',
        staged,
        state: 'PARSING',
        sheetSummary: {},
        candidates: emptyCandidates()
      };
      job.files.push(f);

      try {
        const inspectRaw = await ctx.parser.call('inspectWorkbook', {
          filePath: f.staged.stagedPath,
          fileName: f.displayName,
          fileSha256: f.sha256
        }, { timeoutMs: 60000, signal: job.abortController.signal });

        if (job.cancelRequested) {
          job.phase = 'CANCELLED';
          job.message = '导入已取消';
          persistJob(job);
          return { jobId: job.jobId, state: toJobState(job) };
        }

        const ins = normalizeInspectResponse(inspectRaw);
        f.adapterConfidence = ins.confidence;
        f.headerPaths = ins.headerPaths;
        f.headerLevels = ins.headerLevels;
        f.regionPurpose = ins.regionPurpose;
        f.regionsSummary = ins.regionsSummary;
        f.sheetSummary = ins.sheetSummary;
        f.fingerprint = computeFormatFingerprint({
          headerPaths: f.headerPaths || [],
          headerLevels: f.headerLevels || 1,
          regionPurpose: f.regionPurpose || 'SCORES',
          adapterId: ins.adapterId || 'mapped.generic.v1',
          adapterVersion: '1.0.0'
        });
        for (const d of ins.mappingDrafts) {
          const prev = draftMap.get(d.adapterId);
          if (!prev || d.confidence > prev.confidence) draftMap.set(d.adapterId, d);
        }

        const isKnown = Boolean(ins.adapterId) && (KNOWN_AUTO_ADAPTERS as readonly string[]).includes(ins.adapterId!) && ins.confidence >= 0.8;
        if (isKnown && ins.adapterId) {
          f.adapterId = ins.adapterId;
          f.adapterVersion = '1.0.0';
          try {
            const matchedDraft = ins.mappingDrafts.find((d) => d.adapterId === ins.adapterId);
            const initialMapping = matchedDraft
              ? { ...structuredClone(matchedDraft.mapping), adapterId: ins.adapterId }
              : undefined;
            await callParseFile(ctx, job, f, initialMapping);
            f.state = 'PARSED';
          } catch (parseErr) {
            if (job.cancelRequested) {
              job.phase = 'CANCELLED';
              job.message = '导入已取消';
              persistJob(job);
              return { jobId: job.jobId, state: toJobState(job) };
            }
            if (errorAppCode(parseErr) === 'NEEDS_MAPPING') {
              f.state = 'NEEDS_MAPPING';
              f.warning = '专用适配器未能自动完成解析，请人工确认字段映射或跳过该文件';
              if (!ins.mappingDrafts.length) {
                for (const d of [makeFallbackGenericDraft(f.headerLevels || 1, f.regionPurpose || 'SCORES')]) {
                  if (!draftMap.has(d.adapterId)) draftMap.set(d.adapterId, d);
                }
              }
            } else {
              f.state = 'FAILED';
              f.warning = redactFileWarning(safeErrorText(parseErr));
            }
          }
        } else {
          f.adapterId = ins.adapterId || undefined;
          f.state = 'NEEDS_MAPPING';
          f.warning = ins.adapterId
            ? `格式匹配置信度 ${ins.confidence.toFixed(2)} 不足 0.80，需人工确认映射后解析`
            : '未识别为已知表格格式，请通过通用映射绑定字段或明确跳过该文件';
          if (!ins.mappingDrafts.length) {
            const gen = makeFallbackGenericDraft(f.headerLevels || 1, f.regionPurpose || 'SCORES');
            if (!draftMap.has(gen.adapterId)) draftMap.set(gen.adapterId, gen);
          }
        }
      } catch (err) {
        if (job.cancelRequested) {
          job.phase = 'CANCELLED';
          job.message = '导入已取消';
          persistJob(job);
          return { jobId: job.jobId, state: toJobState(job) };
        }
        f.state = 'FAILED';
        f.warning = redactFileWarning(safeErrorText(err));
      }

      job.processed = i + 1;
      job.updatedAt = nowIso();
      emitJobProgress(ctx, job);
    }

    job.mappingDrafts = [...draftMap.values()].sort((a, b) => b.confidence - a.confidence || cmpStr(a.adapterId, b.adapterId));
    if (job.files.some((f) => f.state === 'NEEDS_MAPPING') && !draftMap.has('mapped.generic.v1')) {
      job.mappingDrafts.push(makeFallbackGenericDraft(1, 'SCORES'));
    }

    if (!job.explicitKindHint) {
      const rosterOnly = job.files.some((f) => f.state === 'PARSED' && f.candidates.roster.length > 0)
        && !job.files.some((f) => f.state === 'PARSED' && (f.candidates.scores.length > 0 || f.candidates.participants.length > 0));
      if (rosterOnly) job.kindHint = 'ROSTER';
      else job.kindHint = 'EXAM';
    }

    job.baseRevision = ctx.dbm.getDataRevision();
    job.phase = 'VALIDATING';
    runValidation(ctx, job);
    job.updatedAt = nowIso();
    emitJobProgress(ctx, job);
    persistJob(job);
    return { jobId: job.jobId, state: toJobState(job) };
  } catch (err) {
    if (job.phase !== 'CANCELLED') {
      job.phase = 'FAILED';
      job.message = redactStudentNames(safeErrorText(err), collectStudentNamesForRedaction(job));
      job.updatedAt = nowIso();
      emitJobProgress(ctx, job, { terminal: true });
      persistJob(job);
    }
    throw err instanceof AppError ? err : new AppError('IO_ERROR', '文件发现或暂存失败', { cause: err });
  }
}

// 2. setImportTarget
export function setImportTarget(
  ctx: ServiceContext,
  input: { jobId: string; targetExamId?: string; targetClassId?: string; rosterClassId?: string }
): JobState {
  const job = getJobForContext(ctx, input.jobId);
  if (job.phase === 'COMMITTING' || job.phase === 'COMMITTED') {
    throw new AppError('CONFLICT', '作业正在提交或已提交，不能修改目标');
  }
  const examChanged = input.targetExamId !== undefined && (input.targetExamId || null) !== job.targetExamId;
  if (input.targetExamId !== undefined) job.targetExamId = input.targetExamId || null;
  if (input.targetClassId !== undefined) job.targetClassId = input.targetClassId || null;
  if (input.rosterClassId !== undefined) job.rosterClassId = input.rosterClassId || null;
  if (examChanged) job.conflictDecisions.clear();

  invalidateJobTokens(job.jobId);
  job.baseRevision = ctx.dbm.getDataRevision();
  if (job.phase !== 'CANCELLED') {
    job.phase = 'VALIDATING';
    runValidation(ctx, job);
  }
  job.message = job.phase === 'CANCELLED' ? job.message : `目标已更新，重新校验完成（phase=${job.phase}）`;
  job.updatedAt = nowIso();
  persistJob(job);
  emitJobProgress(ctx, job);
  return toJobState(job);
}

async function runBackgroundParse(ctx: ServiceContext, job: InternalJob, targetFileIds: string[] | null): Promise<void> {
  try {
    const targets = job.files.filter((f) => f.state !== 'SKIPPED' && (!targetFileIds || targetFileIds.includes(f.fileId)));
    job.total = targets.length;
    job.processed = 0;
    for (const f of targets) {
      if (job.cancelRequested) return;
      job.currentDisplayName = f.displayName;
      try {
        await callParseFile(ctx, job, f, f.mapping);
        if (job.cancelRequested) return;
        f.state = 'PARSED';
        f.warning = undefined;
      } catch (err) {
        if (job.cancelRequested) return;
        if (errorAppCode(err) === 'NEEDS_MAPPING') {
          f.state = 'NEEDS_MAPPING';
          f.warning = redactFileWarning(safeErrorText(err));
        } else {
          f.state = 'FAILED';
          f.warning = redactFileWarning(safeErrorText(err));
        }
      }
      job.processed = (job.processed || 0) + 1;
      job.updatedAt = nowIso();
      emitJobProgress(ctx, job);
    }
    if (job.cancelRequested) {
      job.phase = 'CANCELLED';
      job.message = '导入已取消';
    } else {
      job.baseRevision = ctx.dbm.getDataRevision();
      job.phase = 'VALIDATING';
      runValidation(ctx, job);
    }
    job.updatedAt = nowIso();
    persistJob(job);
    emitJobProgress(ctx, job);
  } catch (err) {
    job.phase = job.cancelRequested ? 'CANCELLED' : 'FAILED';
    job.message = redactStudentNames(safeErrorText(err), collectStudentNamesForRedaction(job));
    job.updatedAt = nowIso();
    persistJob(job);
    emitJobProgress(ctx, job, { terminal: true });
  } finally {
    backgroundRuns.delete(job.jobId);
  }
}

// 3. startImportJob & parseImportJob alias
export function startImportJob(
  ctx: ServiceContext,
  input: { jobId: string; confirmedMapping?: ConfirmedMapping }
): { jobId: string; phase: ImportPhase } {
  const job = getJobForContext(ctx, input.jobId);
  if (job.phase === 'COMMITTING' || job.phase === 'COMMITTED') {
    throw new AppError('CONFLICT', '作业正在提交或已完成，不能重新解析');
  }

  let targetedIds: string[] | null = null;
  if (input.confirmedMapping) {
    const m = validateImportMapping(input.confirmedMapping);
    const needsMapping = job.files.filter((f) => f.state === 'NEEDS_MAPPING');
    const targetFiles = needsMapping.length
      ? needsMapping
      : job.files.filter((f) => f.state !== 'SKIPPED');
    for (const f of targetFiles) f.mapping = structuredClone(m);
    targetedIds = targetFiles.map((f) => f.fileId);
  }

  try { job.abortController.abort(); } catch { /* ignore */ }
  job.abortController = new AbortController();
  job.cancelRequested = false;
  job.phase = 'PARSING';
  job.message = '正在按映射重新解析与校验';
  job.baseRevision = ctx.dbm.getDataRevision();
  invalidateJobTokens(job.jobId);
  emitJobProgress(ctx, job);
  persistJob(job);

  const p = runBackgroundParse(ctx, job, targetedIds);
  backgroundRuns.set(job.jobId, p);
  return { jobId: job.jobId, phase: job.phase };
}

export function parseImportJob(
  ctx: ServiceContext,
  input: { jobId: string; confirmedMapping?: ConfirmedMapping }
): { jobId: string; phase: ImportPhase } {
  return startImportJob(ctx, input);
}

// 4. waitForImportJob
export async function waitForImportJob(ctx: ServiceContext, jobId: string, timeoutMs = 120_000): Promise<JobState> {
  const start = Date.now();
  for (;;) {
    const { job, snapshot } = getJobFromMemoryOrSnapshot(ctx, jobId);
    if (job && job.dbm === ctx.dbm && WAITABLE_DONE_PHASES.has(job.phase)) return toJobState(job);
    if (!job && snapshot && WAITABLE_DONE_PHASES.has(snapshot.phase)) return jobStateFromSnapshot(snapshot);
    if (Date.now() - start > timeoutMs) throw new AppError('LIMIT_EXCEEDED', `等待导入作业 ${jobId} 达到稳定阶段超时`);
    const pending = backgroundRuns.get(jobId);
    if (pending) await Promise.race([pending, sleep(40)]);
    else await sleep(40);
  }
}

// 5. getImportJobState
export function getImportJobState(ctx: ServiceContext, input: { jobId: string }): JobState {
  if (!input || typeof input.jobId !== 'string') throw new AppError('INVALID_ARGUMENT', '缺少 jobId');
  const { job, snapshot } = getJobFromMemoryOrSnapshot(ctx, input.jobId);
  if (job && job.dbm === ctx.dbm) return toJobState(job);
  if (snapshot) return jobStateFromSnapshot(snapshot);
  throw new AppError('NOT_FOUND', '导入作业不存在');
}

// 6. getImportPage
export function getImportPage(
  ctx: ServiceContext,
  input: {
    jobId: string;
    kind: 'files' | 'roster' | 'participants' | 'scores' | 'ranks' | 'questions' | 'questionScores' | 'groupStats' | 'issues' | 'unresolved' | 'previewRows';
    page?: number;
    pageSize?: number;
  }
): { items: Record<string, unknown>[]; total: number; page: number; pageSize: number; dataRevision: number } {
  const page = Math.max(1, Math.floor(input.page || 1));
  const pageSize = Math.min(1000, Math.max(1, Math.floor(input.pageSize || 50)));
  const { job, snapshot } = getJobFromMemoryOrSnapshot(ctx, input.jobId);
  if (!job || job.dbm !== ctx.dbm) {
    if (snapshot && input.kind === 'files') {
      const all = snapshot.files as unknown as Record<string, unknown>[];
      return { items: all.slice((page - 1) * pageSize, page * pageSize), total: all.length, page, pageSize, dataRevision: ctx.dbm.getDataRevision() };
    }
    throw new AppError('NOT_FOUND', '导入作业不存在或内存候选已释放');
  }

  const activeFiles = job.files.filter((f) => f.state === 'PARSED');
  const tag = (f: InternalFile, c: unknown) => ({ ...(structuredClone(c) as Record<string, unknown>), fileId: f.fileId, fileName: f.displayName });

  let all: Record<string, unknown>[] = [];
  switch (input.kind) {
    case 'files':
      all = job.files.map((f) => ({
        fileId: f.fileId, displayName: f.displayName, sizeBytes: f.sizeBytes, sha256: f.sha256,
        adapterId: f.adapterId || null, adapterConfidence: f.adapterConfidence ?? null,
        state: f.state, warning: f.warning || null, kind: f.kind, fingerprint: f.fingerprint || null
      }));
      break;
    case 'roster':
      all = activeFiles.flatMap((f) => f.candidates.roster.map((c) => tag(f, c)));
      break;
    case 'participants':
      all = activeFiles.flatMap((f) => f.candidates.participants.map((c) => tag(f, c)));
      break;
    case 'scores':
      all = activeFiles.flatMap((f) => f.candidates.scores.map((c) => tag(f, c)));
      break;
    case 'ranks':
      all = activeFiles.flatMap((f) => f.candidates.ranks.map((c) => tag(f, c)));
      break;
    case 'questions':
      all = job.questions.length
        ? job.questions.map((q) => ({ ...tag(q.file, q.candidate), subjectCode: q.subjectCode }))
        : activeFiles.flatMap((f) => f.candidates.questions.map((c) => tag(f, c)));
      break;
    case 'questionScores': {
      const explicit = job.explicitQuestionScores.map((qs) => ({
        candidateId: qs.candidate.candidateId, kind: 'EXPLICIT', fileId: qs.file.fileId,
        studentName: qs.candidate.studentName, questionExternalCode: qs.candidate.questionExternalCode,
        externalCode: qs.candidate.questionExternalCode, pointsU: qs.pointsU, status: qs.status,
        origin: qs.candidate.origin, skipped: qs.skipped, sourceLocator: qs.candidate.sourceLocator
      }));
      const derived = job.derivedQuestionScores.map((d, idx) => ({
        candidateId: `derived_${idx}`, kind: d.ruleDerived ? 'RULE_DERIVED' : 'LIST_EXPLICIT', ruleDerived: d.ruleDerived,
        studentId: d.studentKey, externalCode: d.externalCode, questionExternalCode: d.externalCode,
        subjectCode: d.subjectCode, pointsU: d.pointsU, status: d.status, origin: d.origin, quality: d.quality, listSourceRefId: d.listSourceRefId
      }));
      all = [...explicit, ...derived];
      break;
    }
    case 'groupStats':
      all = activeFiles.flatMap((f) => f.candidates.groupStats.map((c) => tag(f, c)));
      break;
    case 'issues': {
      const locMap = new Map<string, SourceLocator>();
      for (const f of activeFiles) for (const l of f.candidates.sourceRefs) locMap.set(`${f.fileId}|${l.id}`, l);
      all = job.internalIssues.map((ii) => {
        const loc = ii.locator || (ii.fileId && ii.issue.sourceRef ? locMap.get(`${ii.fileId}|${ii.issue.sourceRef}`) : undefined) || null;
        const file = ii.fileId ? job.files.find((f) => f.fileId === ii.fileId) : undefined;
        const locatorObj = loc ? {
          sheetName: loc.sheetName, rowNumber: loc.rowNumber, columnLabel: loc.columnLabel, cellRange: loc.cellRange,
          ...(loc.locator && typeof loc.locator.row === 'number' ? { row: loc.locator.row } : {}),
          ...(loc.locator && typeof loc.locator.col === 'number' ? { col: loc.locator.col } : {})
        } : { sheetName: null, rowNumber: null, columnLabel: null, cellRange: null };
        return {
          severity: ii.issue.severity, code: ii.issue.code, message: ii.issue.message,
          candidateId: ii.issue.candidateId || null, sourceRef: ii.issue.sourceRef || null,
          allowedActions: ii.issue.allowedActions || [],
          fileId: ii.fileId || null, fileName: file?.displayName || null,
          sheetName: locatorObj.sheetName, rowNumber: locatorObj.rowNumber, columnLabel: locatorObj.columnLabel,
          cellRange: locatorObj.cellRange, sourceLocator: locatorObj, locator: ii.locator?.locator || {},
          locationText: [locatorObj.sheetName, locatorObj.cellRange, locatorObj.rowNumber ? `第${locatorObj.rowNumber}行` : ''].filter(Boolean).join(' ')
        };
      });
      break;
    }
    case 'unresolved':
      all = job.persons.filter((g) => g.identityState === 'PENDING').map((g) => ({
        candidateId: g.repCandidateId,
        personKey: g.personKey,
        name: g.displayName,
        displayName: g.displayName,
        classLabel: g.classLabel,
        candidateIds: g.anchorCandidateIds,
        suggestedAction: g.match.suggestedAction,
        suggestedStudentIds: g.match.candidates.map((c) => c.studentId),
        studentIds: g.match.candidates.map((c) => c.studentId),
        labels: g.match.candidates.map((c) => `${c.displayName} (${c.studentId.slice(0, 8)})`),
        candidates: g.match.candidates.map((c) => ({
          studentId: c.studentId, displayName: c.displayName, confidence: c.confidence,
          verifiedMatch: c.verifiedMatch, ambiguous: c.ambiguous, matchReasons: c.matchReasons
        })),
        ambiguous: g.ambiguityFlag,
        hasBlockingConflict: g.match.hasBlockingConflict,
        reasons: g.match.reasons
      }));
      break;
    case 'previewRows':
      all = job.previewRows as unknown as Record<string, unknown>[];
      break;
    default:
      throw new AppError('INVALID_ARGUMENT', `不支持的导入分页类型：${String(input.kind)}`);
  }

  return {
    items: all.slice((page - 1) * pageSize, page * pageSize),
    total: all.length,
    page,
    pageSize,
    dataRevision: ctx.dbm.getDataRevision()
  };
}

function fileFormatFingerprintParams(file: InternalFile | undefined, adapterId: string, adapterVersion: string, mapping: ConfirmedMapping) {
  return {
    headerLevels: file?.headerLevels || mapping.headerRows?.length || 1,
    regionPurpose: file?.regionPurpose || mapping.sheetSelectors?.[0]?.purpose || 'SCORES',
    adapterId,
    adapterVersion
  };
}

function fingerprintForFileWithParams(file: InternalFile, params: { headerLevels: number; regionPurpose: string; adapterId: string; adapterVersion: string }): string {
  const headerPaths = file.headerPaths?.length
    ? file.headerPaths
    : (file.mapping?.bindings.map((b) => b.headerPath) || []);
  return computeFormatFingerprint({ headerPaths, ...params });
}

// 7. saveImportRule
export function saveImportRule(
  ctx: ServiceContext,
  input: { jobId: string; mapping: ConfirmedMapping; ruleName: string }
): { ruleId: string; version: number; fingerprint: string; dataRevision: number } {
  const job = getJobForContext(ctx, input.jobId);
  const m = validateImportMapping(input.mapping);
  const ruleName = typeof input.ruleName === 'string' ? input.ruleName.trim() : '';
  if (!ruleName || ruleName.length > 80) throw new AppError('INVALID_ARGUMENT', 'ruleName 长度须为 1..80 个字符');

  const repFile = job.files.find((f) => (f.adapterId || f.mapping?.adapterId) === m.adapterId && f.headerPaths?.length)
    || job.files.find((f) => f.headerPaths?.length)
    || job.files[0];
  const params = fileFormatFingerprintParams(repFile, m.adapterId, m.adapterVersion || '1.0.0', m);
  const headerPaths = repFile?.headerPaths?.length
    ? repFile.headerPaths
    : Array.from(new Map(m.bindings.map((b) => [JSON.stringify(b.headerPath), b.headerPath])).values());
  const fingerprint = computeFormatFingerprint({ headerPaths, ...params });

  const ruleId = newId();
  const res = ctx.dbm.transact(null, 'MANUAL', `保存导入映射规则「${ruleName}」`, (tx) => {
    const v = (tx.db.prepare('SELECT COALESCE(MAX(version),0) AS v FROM import_rule WHERE fingerprint_schema=?').get(fingerprint) as { v: number }).v;
    const version = v + 1;
    const ts = nowIso();
    const ruleJson = JSON.stringify({
      mapping: { ...m, ruleId, ruleVersion: version },
      fingerprint,
      ruleName,
      fpParams: params
    });
    const row = {
      id: ruleId, kind: m.fileKind || 'EXAM', name: ruleName, fingerprint_schema: fingerprint,
      rule_json: ruleJson, version, adapter_version: m.adapterVersion || '1.0.0', active: 1,
      created_at: ts, updated_at: ts, revision: tx.nextRevision
    };
    tx.insertRow('import_rule', row);
    const after = tx.db.prepare('SELECT * FROM import_rule WHERE id=?').get(ruleId) as Record<string, unknown>;
    tx.record({ entityType: 'import_rule', entityId: ruleId, operation: 'INSERT', before: null, after, beforeRevision: null });
    return { version };
  });

  notifyMutation(ctx, res.dataRevision, 'import_rule');
  return { ruleId, version: res.result.version, fingerprint, dataRevision: res.dataRevision };
}

function findScoreOrRankCandidatesById(job: InternalJob, candidateId: string) {
  const active = job.files.filter((f) => f.state === 'PARSED');
  const out: Array<{ file: InternalFile; kind: 'score' | 'rank'; score?: import('../../shared/contracts/import').ScoreCandidate; rank?: import('../../shared/contracts/import').RankCandidate }> = [];
  for (const f of active) {
    for (const s of f.candidates.scores) {
      if (s.candidateId === candidateId || scopeKey(f.fileId, s.candidateId) === candidateId) out.push({ file: f, kind: 'score', score: s });
    }
    for (const r of f.candidates.ranks) {
      if (r.candidateId === candidateId || scopeKey(f.fileId, r.candidateId) === candidateId) out.push({ file: f, kind: 'rank', rank: r });
    }
  }
  return out;
}

function findPersonGroupByCandidateId(job: InternalJob, candidateId: string): PersonGroup | undefined {
  const byAnchor = job.persons.find((g) => g.repCandidateId === candidateId || g.anchorCandidateIds.includes(candidateId));
  if (byAnchor) return byAnchor;
  return job.persons.find((g) => g.allCandidateIds.includes(candidateId));
}

// 8. applyImportMapping
export async function applyImportMapping(
  ctx: ServiceContext,
  input: { jobId: string; fileId?: string; mapping: ConfirmedMapping; ruleId?: string; allowChangedFingerprint?: boolean }
): Promise<JobState> {
  const job = getJobForContext(ctx, input.jobId);
  if (job.phase === 'COMMITTING' || job.phase === 'COMMITTED') throw new AppError('CONFLICT', '作业正在提交或已提交，不能修改映射');
  const m = validateImportMapping(input.mapping);

  let targetFiles: InternalFile[];
  if (input.fileId) {
    const f = job.files.find((x) => x.fileId === input.fileId);
    if (!f) throw new AppError('NOT_FOUND', '指定的文件不属于该导入作业');
    targetFiles = [f];
  } else {
    const nm = job.files.filter((f) => f.state === 'NEEDS_MAPPING');
    targetFiles = nm.length ? nm : job.files.filter((f) => f.state !== 'SKIPPED');
  }
  if (!targetFiles.length) return toJobState(job);

  const ruleId = input.ruleId || m.ruleId;
  let ruleRow: { id: string; version: number; fingerprint_schema: string; rule_json: string; adapter_version: string } | undefined;
  if (ruleId) {
    ruleRow = ctx.dbm.db.prepare('SELECT id, version, fingerprint_schema, rule_json, adapter_version FROM import_rule WHERE id=?').get(ruleId) as typeof ruleRow;
    if (input.ruleId && !ruleRow) throw new AppError('NOT_FOUND', '指定的映射规则 ruleId 不存在');
  }

  const changedFiles: string[] = [];
  if (ruleRow) {
    let fpParams: { headerLevels: number; regionPurpose: string; adapterId: string; adapterVersion: string } = {
      headerLevels: m.headerRows?.length || 1, regionPurpose: m.sheetSelectors?.[0]?.purpose || 'SCORES',
      adapterId: m.adapterId, adapterVersion: m.adapterVersion || ruleRow.adapter_version || '1.0.0'
    };
    try {
      const parsed = JSON.parse(ruleRow.rule_json) as { fpParams?: typeof fpParams };
      if (parsed && parsed.fpParams) fpParams = parsed.fpParams;
    } catch { /* use fallback params */ }

    for (const tf of targetFiles) {
      const tfFp = fingerprintForFileWithParams(tf, fpParams);
      if (tfFp !== ruleRow.fingerprint_schema && !input.allowChangedFingerprint) {
        const warn = `规则「${ruleRow.id.slice(0, 8)}」保存时的表头格式指纹与文件「${tf.displayName}」当前格式不一致（文件格式可能已变化）。已拒绝静默错配；确认字段仍正确时请设置 allowChangedFingerprint=true 重新应用`;
        job.lastPersistedFpWarnings = [warn];
        for (const f of targetFiles) f.warning = warn;
        job.message = warn;
        job.updatedAt = nowIso();
        invalidateJobTokens(job.jobId);
        runValidation(ctx, job);
        persistJob(job);
        emitJobProgress(ctx, job);
        return toJobState(job);
      }
      if (tfFp !== ruleRow.fingerprint_schema && input.allowChangedFingerprint) {
        tf.ruleWarning = `规则格式指纹已变化，用户已通过 allowChangedFingerprint 明确确认套用（文件 ${tf.displayName}）`;
        changedFiles.push(tf.fileId);
      }
    }
  }

  job.lastPersistedFpWarnings = [];
  for (const f of targetFiles) {
    const oldCandidateIds = new Set<string>();
    for (const list of [f.candidates.scores, f.candidates.ranks, f.candidates.roster, f.candidates.participants]) {
      for (const c of list) oldCandidateIds.add(c.candidateId);
    }

    f.mapping = {
      ...structuredClone(m),
      ...(ruleRow ? { ruleId: ruleRow.id, ruleVersion: ruleRow.version } : {})
    };
    f.adapterId = m.adapterId;
    f.adapterVersion = m.adapterVersion;
    if (!changedFiles.includes(f.fileId)) f.ruleWarning = undefined;
    if (!changedFiles.includes(f.fileId) && !f.ruleWarning) f.warning = undefined;

    try {
      await callParseFile(ctx, job, f, f.mapping);
      f.state = 'PARSED';
      if (!f.ruleWarning) f.warning = undefined;

      // Clear stale conflict decisions / score skips belonging to removed candidates of this file.
      const newCandidateIds = new Set<string>();
      for (const ff of job.files) {
        for (const list of [ff.candidates.scores, ff.candidates.ranks]) for (const c of list) newCandidateIds.add(c.candidateId);
      }
      for (const cid of oldCandidateIds) {
        if (newCandidateIds.has(cid)) continue;
        job.conflictDecisions.delete(cid);
        job.conflictDecisions.delete(scopeKey(f.fileId, cid));
        job.scoreSkips.delete(cid);
        job.scoreSkips.delete(scopeKey(f.fileId, cid));
      }
    } catch (err) {
      if (job.cancelRequested) {
        job.phase = 'CANCELLED';
        persistJob(job);
        return toJobState(job);
      }
      f.state = errorAppCode(err) === 'NEEDS_MAPPING' ? 'NEEDS_MAPPING' : 'FAILED';
      f.warning = redactFileWarning(safeErrorText(err));
    }
  }

  job.baseRevision = ctx.dbm.getDataRevision();
  job.phase = 'VALIDATING';
  invalidateJobTokens(job.jobId);
  runValidation(ctx, job);
  job.updatedAt = nowIso();
  persistJob(job);
  emitJobProgress(ctx, job);
  return toJobState(job);
}

// 9. resolveImportCandidates
export function resolveImportCandidates(
  ctx: ServiceContext,
  input: {
    jobId: string;
    resolutions: Array<{
      candidateId?: string; group?: string; action: string; studentId?: string;
      scoreBasis?: 'RAW' | 'ASSIGNED' | 'SOURCE_COMPOSITE' | 'OTHER';
      effectiveStudentIds?: string[]; reason?: string;
    }>;
  }
): { resolvedCount: number; remainingBlockers: number; phase: ImportPhase } {
  const job = getJobForContext(ctx, input.jobId);
  if (job.phase === 'COMMITTING' || job.phase === 'COMMITTED') throw new AppError('CONFLICT', '作业正在提交或已提交，不能修改决定');
  if (!Array.isArray(input?.resolutions) || !input.resolutions.length) {
    throw new AppError('INVALID_ARGUMENT', 'resolutions 不能为空');
  }

  const logResolve = (code: string, message: string, resolution: string) => {
    job.resolutionLog.push({ code, message, resolution });
  };

  let resolvedCount = 0;
  for (const r of input.resolutions) {
    if (!r || typeof r.action !== 'string' || !r.action.trim()) {
      throw new AppError('INVALID_ARGUMENT', '每条 resolution 必须包含 action');
    }
    const action = r.action;
    const cid = r.candidateId ? String(r.candidateId) : '';
    const group = r.group ? String(r.group) : '';
    const reasonSuffix = r.reason ? `；理由：${r.reason.slice(0, 120)}` : '';

    // Skip file (candidateId = fileId or group = 'file:<fileId>').
    if (action === 'skipFile' || (group.startsWith('file:') && (action === 'skip' || action === 'skipFile'))) {
      const rawFid = cid || group.slice(5);
      const fid = rawFid.startsWith('file:') ? rawFid.slice(5) : rawFid;
      const f = job.files.find((x) => x.fileId === fid) || job.files.find((x) => x.displayName === fid);
      if (!f) throw new AppError('NOT_FOUND', '未找到要跳过的文件');
      f.state = 'SKIPPED';
      f.skipReason = r.reason || '教师明确跳过';
      resolvedCount++;
      logResolve('FILE_MAPPING_REQUIRED', '文件已由教师明确跳过，不参与本次导入提交', `skipFile (${f.state})${reasonSuffix}`);
      continue;
    }

    if (action === 'confirmBasis') {
      const basis = r.scoreBasis || 'OTHER';
      if (!['RAW', 'ASSIGNED', 'SOURCE_COMPOSITE', 'OTHER'].includes(basis)) {
        throw new AppError('INVALID_ARGUMENT', 'confirmBasis 的 scoreBasis 仅支持 RAW/ASSIGNED/SOURCE_COMPOSITE/OTHER');
      }
      const metricCodes = new Set<string>();
      if (group === 'ALL_OTHER_BASIS') {
        for (const f of job.files) {
          if (f.state !== 'PARSED') continue;
          for (const s of f.candidates.scores) {
            if (s.scoreBasis === 'OTHER' || s.needsBasisConfirmation) metricCodes.add(s.metricCode);
          }
        }
      } else if (cid.startsWith('metric:')) {
        metricCodes.add(cid.slice(7));
      } else if (cid) {
        const matches = findScoreOrRankCandidatesById(job, cid);
        for (const m of matches) if (m.score) metricCodes.add(m.score.metricCode);
      }
      if (!metricCodes.size && group !== 'ALL_OTHER_BASIS') throw new AppError('INVALID_ARGUMENT', 'confirmBasis 未找到对应的指标');
      for (const mc of metricCodes) {
        job.basisDecisions.set(mc, { basis, ...(r.reason ? { reason: r.reason } : {}) });
        logResolve('BASIS_CONFIRMATION_REQUIRED', `指标 ${mc} 计分口径已人工确认`, `确认口径 ${basis}${reasonSuffix}`);
      }
      resolvedCount += metricCodes.size;
      continue;
    }

    if (action === 'confirmEffectiveSet') {
      job.effectiveSetDecision = {
        studentIds: Array.isArray(r.effectiveStudentIds) ? r.effectiveStudentIds : [],
        confirmed: true,
        ...(r.reason ? { reason: r.reason } : {})
      };
      resolvedCount++;
      logResolve('EFFECTIVE_SET_UNCONFIRMED', '实考学生集合 S 已由教师明确确认', `confirmEffectiveSet${reasonSuffix}`);
      continue;
    }

    if (action === 'skipDerivedQuestions') {
      job.skipDerivedQuestions = true;
      resolvedCount++;
      logResolve('QUESTION_RECONSTRUCTION_UNVERIFIED', '教师明确放弃按名单推断逐题分，仅保留已核实结构与统计', `skipDerivedQuestions${reasonSuffix}`);
      continue;
    }

    if (group === 'ALL_SINGLE_CANDIDATE_NAMES' && action === 'link') {
      for (const g of job.persons) {
        if (g.identityState !== 'PENDING') continue;
        const nonAmbiguous = !g.ambiguityFlag && !g.ambiguousInSource && !g.match.hasBlockingConflict;
        const single = g.match.candidates.length === 1;
        if (nonAmbiguous && single) {
          const sid = g.match.candidates[0].studentId;
          job.identityDecisions.set(g.personKey, { action: 'link', studentId: sid, reason: r.reason || '批量关联唯一非冲突同名候选' });
          resolvedCount++;
          logResolve('IDENTITY_CONFIRMATION_REQUIRED', '姓名候选经批量规则关联到唯一非冲突学生档案', `link 到已确认唯一同名档案${reasonSuffix}`);
        }
      }
      continue;
    }

    if (group === 'ALL_NEW_PEOPLE' && action === 'create') {
      for (const g of job.persons) {
        if (g.identityState !== 'PENDING') continue;
        if (g.match.suggestedAction === 'NEW' && !g.match.hasBlockingConflict && !g.ambiguousInSource) {
          job.identityDecisions.set(g.personKey, { action: 'create', reason: r.reason || '批量确认新建身份' });
          resolvedCount++;
          logResolve('IDENTITY_CONFIRMATION_REQUIRED', '未匹配的新身份经批量确认新建学生档案', `create 新建档案${reasonSuffix}`);
        }
      }
      continue;
    }

    if (!cid) {
      throw new AppError('INVALID_ARGUMENT', `action=${action} 需要 candidateId 或受支持的 group 参数`);
    }

    if (action === 'useExisting' || action === 'useNew') {
      const matches = findScoreOrRankCandidatesById(job, cid);
      if (!matches.length) throw new AppError('NOT_FOUND', '未找到冲突处理对应的分数或排名候选');
      for (const m of matches) {
        const sc = m.score || m.rank!;
        job.conflictDecisions.set(sc.candidateId, { action, ...(r.reason ? { reason: r.reason } : {}) });
        job.conflictDecisions.set(scopeKey(m.file.fileId, sc.candidateId), { action, ...(r.reason ? { reason: r.reason } : {}) });
      }
      resolvedCount++;
      logResolve('SCORE_CONFLICT', '成绩/排名来源冲突已人工裁决', `${action === 'useNew' ? '采用新值(useNew)' : '保留已有值(useExisting)'}${reasonSuffix}`);
      continue;
    }

    if (action === 'skip') {
      const anchorGroup = job.persons.find((g) => g.repCandidateId === cid || g.anchorCandidateIds.includes(cid));
      if (anchorGroup) {
        job.identityDecisions.set(anchorGroup.personKey, { action: 'skip', ...(r.reason ? { reason: r.reason } : {}) });
        resolvedCount++;
        logResolve('IDENTITY_CONFIRMATION_REQUIRED', '身份/候选记录已由教师明确跳过', `skip 跳过该身份及其本次候选记录${reasonSuffix}`);
        continue;
      }
      const matches = findScoreOrRankCandidatesById(job, cid);
      if (matches.length) {
        for (const m of matches) {
          const sc = m.score || m.rank!;
          job.scoreSkips.add(sc.candidateId);
          job.scoreSkips.add(scopeKey(m.file.fileId, sc.candidateId));
          job.conflictDecisions.set(sc.candidateId, { action: 'skip', ...(r.reason ? { reason: r.reason } : {}) });
        }
        resolvedCount++;
        logResolve('SCORE_CONFLICT', '指定分数/排名候选已跳过，不写入本次冲突数据', `skip 跳过该候选${reasonSuffix}`);
        continue;
      }
      const fallbackGroup = findPersonGroupByCandidateId(job, cid);
      if (fallbackGroup) {
        job.identityDecisions.set(fallbackGroup.personKey, { action: 'skip', ...(r.reason ? { reason: r.reason } : {}) });
        resolvedCount++;
        logResolve('IDENTITY_CONFIRMATION_REQUIRED', '候选记录已跳过', `skip${reasonSuffix}`);
        continue;
      }
      throw new AppError('NOT_FOUND', '未找到 skip 对应的候选');
    }

    if (action === 'create' || action === 'link') {
      const g = findPersonGroupByCandidateId(job, cid);
      if (!g) throw new AppError('NOT_FOUND', '未找到身份决策对应的人员/参与者候选');
      if (action === 'link') {
        if (!r.studentId || typeof r.studentId !== 'string') throw new AppError('INVALID_ARGUMENT', 'link 操作必须指定 studentId');
        const stu = ctx.dbm.db.prepare('SELECT id, status FROM student WHERE id=?').get(r.studentId) as { id: string; status: string } | undefined;
        if (!stu) throw new AppError('NOT_FOUND', '指定的 studentId 档案不存在');
        if (stu.status !== 'ACTIVE') throw new AppError('CONFLICT', '目标学生档案已归档或合并，不能关联');
      }
      job.identityDecisions.set(g.personKey, {
        action,
        ...(r.studentId ? { studentId: r.studentId } : {}),
        ...(r.reason ? { reason: r.reason } : {})
      });
      resolvedCount++;
      logResolve('IDENTITY_CONFIRMATION_REQUIRED', '人员身份已由教师明确确认', `${action === 'create' ? '新建档案(create)' : '关联已有档案(link)'}${reasonSuffix}`);
      continue;
    }

    throw new AppError('INVALID_ARGUMENT', `不支持的 resolution action：${action}`);
  }

  invalidateJobTokens(job.jobId);
  job.baseRevision = ctx.dbm.getDataRevision();
  job.phase = 'VALIDATING';
  runValidation(ctx, job);
  job.updatedAt = nowIso();
  persistJob(job);
  emitJobProgress(ctx, job);

  return {
    resolvedCount,
    remainingBlockers: job.issues.filter((i) => i.severity === 'BLOCKER').length,
    phase: job.phase
  };
}

// 10. previewImport
export function previewImport(ctx: ServiceContext, input: { jobId: string }): ImportPreview {
  const job = getJobForContext(ctx, input.jobId);
  if (job.phase === 'COMMITTING' || job.phase === 'COMMITTED' || job.phase === 'CANCELLED' || job.phase === 'FAILED') {
    throw new AppError('CONFLICT', `作业当前状态（${job.phase}）不可生成预览`);
  }

  job.baseRevision = ctx.dbm.getDataRevision();
  runValidation(ctx, job);

  // Refreshing preview invalidates every earlier token for this job.
  invalidateJobTokens(job.jobId);
  const token = newId();
  const expiresAtMs = Date.now() + 10 * 60 * 1000;
  previewTokens.set(token, {
    token, jobId: job.jobId, db: ctx.dbm.db, baseRevision: job.baseRevision,
    candidateDigest: computeCandidateDigest(job, job.baseRevision), expiresAt: expiresAtMs, used: false
  });
  job.lastPreviewToken = token;
  job.updatedAt = nowIso();

  const issueCounts = {
    blocker: job.issues.filter((i) => i.severity === 'BLOCKER').length,
    warning: job.issues.filter((i) => i.severity === 'WARNING').length,
    info: job.issues.filter((i) => i.severity === 'INFO').length
  };
  const unmappedCount = job.files.filter((f) => f.state === 'NEEDS_MAPPING').length;
  const resolutionsRequired = issueCounts.blocker > 0 || unmappedCount > 0 || (job.targetExamRequired && !job.targetExamId);

  const priority = (r: PreviewRow): number => {
    if (r.issues.some((i) => i.severity === 'BLOCKER')) return 0;
    if (r.issues.some((i) => i.severity === 'WARNING')) return 1;
    if (r.action === 'UPDATE' || r.action === 'INSERT') return 2;
    if (r.action === 'UNCHANGED') return 3;
    return 4;
  };
  const sampleRows = [...job.previewRows]
    .map((row, idx) => ({ row, idx }))
    .sort((a, b) => priority(a.row) - priority(b.row) || a.idx - b.idx)
    .slice(0, 100)
    .map((x) => x.row);

  const preview: ImportPreview = {
    jobId: job.jobId,
    baseRevision: job.baseRevision,
    previewToken: token,
    fileCount: job.files.filter((f) => f.state === 'PARSED').length,
    candidateCounts: { ...job.candidateCounts },
    proposedChanges: { ...job.proposedCounts },
    issueCounts,
    affectedExamIds: job.targetExamId ? [job.targetExamId] : [],
    affectedStudentCount: job.affectedStudentCount,
    coverage: {
      targetExamId: job.targetExamId,
      targetClassId: job.targetClassId,
      rosterClassId: job.rosterClassId,
      participantCandidates: job.candidateCounts.participants || 0,
      questionScoresExplicit: job.explicitQuestionScores.filter((q) => !q.skipped).length,
      questionScoresDerived: job.derivedQuestionScores.length,
      historyContext: job.historyContext || null,
      files: job.files.map((f) => ({
        fileId: f.fileId, displayName: f.displayName, state: f.state,
        adapterId: f.adapterId || null, candidateCount: f.candidates.scores.length + f.candidates.roster.length + f.candidates.participants.length
      }))
    },
    resolutionsRequired,
    sampleRows,
    expiresAt: new Date(expiresAtMs).toISOString()
  };

  persistJob(job);
  emitJobProgress(ctx, job, { terminal: false, message: '预览已生成，可查看影响并确认提交' });
  return preview;
}

// 11. commitImport
export function commitImport(
  ctx: ServiceContext,
  input: { jobId: string; previewToken: string; expectedRevision: number; confirmation: boolean }
): { batchId: string; counts: { insert: number; update: number; unchanged: number; skip: number }; dataRevision: number; revision: number; unchanged?: number; warnings?: string[] } {
  const job = getJobForContext(ctx, input.jobId);
  if (input.confirmation !== true) throw new AppError('INVALID_ARGUMENT', 'commitImport 必须显式设置 confirmation=true');
  if (job.phase === 'COMMITTING' || job.phase === 'COMMITTED') {
    throw new AppError('CONFLICT', job.phase === 'COMMITTED' ? '该作业已提交，请勿重复提交' : '该作业正在提交中');
  }

  const staleFail: (msg: string) => never = (msg) => {
    invalidateJobTokens(job.jobId);
    if (!TERMINAL_JOB_PHASES.has(job.phase)) {
      job.phase = 'VALIDATING';
      job.message = msg;
      job.updatedAt = nowIso();
      persistJob(job);
      emitJobProgress(ctx, job);
    }
    throw new AppError('STALE_REVISION', msg);
  };

  const rec = input.previewToken ? previewTokens.get(input.previewToken) : undefined;
  if (!rec || rec.used || rec.jobId !== job.jobId || rec.db !== ctx.dbm.db || job.lastPreviewToken !== input.previewToken) {
    staleFail('预览令牌无效或已被刷新/消费，请重新调用 previewImport');
  }
  if (Date.now() > rec.expiresAt) {
    staleFail('预览令牌已过期，请重新调用 previewImport');
  }

  const currentRevision = ctx.dbm.getDataRevision();
  if (input.expectedRevision !== rec.baseRevision || input.expectedRevision !== job.baseRevision || currentRevision !== job.baseRevision) {
    staleFail('数据版本 revision 已变化（外部写入或版本不一致），旧预览已失效，请重新预览');
  }

  // Re-run validation against current DB state and verify candidate digest unchanged.
  runValidation(ctx, job);
  const digest = computeCandidateDigest(job, job.baseRevision);
  if (digest !== rec.candidateDigest) {
    staleFail('候选或确认决定已变化，预览令牌失效，请重新预览');
  }

  const blockers = job.issues.filter((i) => i.severity === 'BLOCKER').length;
  if (blockers > 0 || job.files.some((f) => f.state === 'NEEDS_MAPPING')) {
    throw new AppError('CONFLICT', `存在 ${blockers} 个未解决阻断问题或未确认映射文件，禁止提交`);
  }
  if (job.phase !== 'READY') {
    throw new AppError('CONFLICT', `当前阶段 ${job.phase} 不可提交`);
  }
  if (job.targetExamRequired) {
    if (!job.targetExamId || !ctx.dbm.db.prepare('SELECT 1 FROM exam WHERE id=?').get(job.targetExamId)) {
      throw new AppError('CONFLICT', '未指定有效的目标考试，禁止提交考试数据');
    }
  }

  job.phase = 'COMMITTING';
  job.message = '正在执行原子事务提交，请勿取消';
  job.updatedAt = nowIso();
  persistJob(job);
  emitJobProgress(ctx, job, { terminal: false });

  try {
    const { commitResult } = commitJobTransaction(ctx, job, getTestHooks(ctx.dbm));
    rec.used = true;
    invalidateJobTokens(job.jobId);
    job.phase = 'COMMITTED';
    job.commitResult = commitResult;
    job.batchId = commitResult.batchId;
    job.baseRevision = commitResult.dataRevision;
    job.message = '导入已原子提交并生成完整来源与审计记录';
    job.updatedAt = nowIso();
    persistJob(job);
    emitJobProgress(ctx, job, { state: 'COMMITTED', terminal: true, message: job.message });
    notifyMutation(ctx, commitResult.dataRevision, 'import');

    return {
      batchId: commitResult.batchId,
      counts: commitResult.counts,
      dataRevision: commitResult.dataRevision,
      revision: commitResult.revision,
      unchanged: commitResult.unchanged,
      ...(commitResult.warnings ? { warnings: commitResult.warnings } : {})
    };
  } catch (err) {
    const names = collectStudentNamesForRedaction(job);
    job.phase = 'FAILED';
    job.message = redactStudentNames(err instanceof AppError ? err.message : '导入提交异常，事务已整体回滚', names);
    job.updatedAt = nowIso();
    invalidateJobTokens(job.jobId);
    persistJob(job);
    emitJobProgress(ctx, job, { state: 'FAILED', terminal: true, message: job.message });

    if (err instanceof AppError) throw err;
    const msg = safeErrorText(err);
    if (/SQLITE_CONSTRAINT|UNIQUE constraint|FOREIGN KEY constraint|CHECK constraint|trigger/i.test(msg)) {
      throw new AppError('CONFLICT', '提交触发数据库约束冲突，已整体回滚，旧数据未改变', { cause: err });
    }
    throw new AppError('IO_ERROR', '导入提交失败，数据库事务已整体回滚', { cause: err });
  }
}

// 12. cancelImportJob
export function cancelImportJob(ctx: ServiceContext, input: { jobId: string }): { jobId: string; state: ImportPhase; cancelled: boolean; message: string } {
  const { job, snapshot } = getJobFromMemoryOrSnapshot(ctx, input.jobId);
  if (!job || job.dbm !== ctx.dbm) {
    if (snapshot) {
      const nextState: ImportPhase = snapshot.phase === 'COMMITTING' || snapshot.phase === 'COMMITTED' ? snapshot.phase : 'CANCELLED';
      return { jobId: input.jobId, state: nextState, cancelled: nextState === 'CANCELLED', message: '作业不在内存中（仅只读快照）' };
    }
    throw new AppError('NOT_FOUND', '导入作业不存在');
  }

  if (job.phase === 'COMMITTING' || job.phase === 'COMMITTED' || job.phase === 'REVERTED') {
    return { jobId: job.jobId, state: job.phase, cancelled: false, message: '提交进行中或已完成，不能取消事务或撤销已提交数据（如需回退请使用撤回）' };
  }
  if (job.phase === 'CANCELLED') {
    return { jobId: job.jobId, state: 'CANCELLED', cancelled: true, message: '作业此前已取消' };
  }

  job.cancelRequested = true;
  try { job.abortController.abort(); } catch { /* ignore */ }
  job.phase = 'CANCELLED';
  job.message = '导入已取消，未提交的数据不会写入数据库';
  job.updatedAt = nowIso();
  invalidateJobTokens(job.jobId);
  persistJob(job);
  emitJobProgress(ctx, job, { state: 'CANCELLED', terminal: true, message: job.message });
  return { jobId: job.jobId, state: 'CANCELLED', cancelled: true, message: job.message };
}

// 13. previewImportUndo
export function previewImportUndo(
  ctx: ServiceContext,
  input: { batchId: string }
): {
  undoToken: string | null; batchId: string; canUndo: boolean; affectedCount: number;
  dependencies: Array<{ entityType: string; entityId: string; reason: string; currentRevision?: number; expectedRevision?: number }>;
  warnings: string[]; expiresAt: string | null; baseRevision: number; summary: string;
} {
  return previewUndoForBatch(ctx, input);
}

// 14. commitImportUndo
export function commitImportUndo(
  ctx: ServiceContext,
  input: { undoToken: string; guard: { expectedRevision: number; reason: string } }
): { batchId: string; dataRevision: number; revision: number; restoredCount: number; archivedCount: number; undoChangeSetId: string | null } {
  return commitUndoForToken(ctx, input);
}

// 15. listImportBatches
export function listImportBatches(
  ctx: ServiceContext,
  input?: { filter?: { state?: string; kind?: string; examId?: string }; page?: number; pageSize?: number }
): PageResult<Record<string, unknown>> {
  const page = Math.max(1, Math.floor(input?.page || 1));
  const pageSize = Math.min(200, Math.max(1, Math.floor(input?.pageSize || 50)));
  const conds: string[] = [];
  const params: unknown[] = [];
  if (input?.filter?.state) { conds.push('state = ?'); params.push(input.filter.state); }
  if (input?.filter?.kind) { conds.push('kind = ?'); params.push(input.filter.kind); }
  if (input?.filter?.examId) { conds.push('exam_id = ?'); params.push(input.filter.examId); }
  const where = conds.length ? `WHERE ${conds.join(' AND ')}` : '';

  const total = (ctx.dbm.db.prepare(`SELECT COUNT(*) AS c FROM import_batch ${where}`).get(...params) as { c: number }).c;
  const rows = ctx.dbm.db.prepare(`SELECT * FROM import_batch ${where} ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`)
    .all(...params, pageSize, (page - 1) * pageSize) as Array<Record<string, unknown>>;

  const items = rows.map((r) => {
    let counts: Record<string, unknown> = {};
    let rules: Record<string, unknown> = {};
    try { counts = JSON.parse(String(r.counts_json || '{}')); } catch { /* ignore */ }
    try { rules = JSON.parse(String(r.rule_versions_json || '{}')); } catch { /* ignore */ }
    return {
      id: r.id, batchId: r.id, examId: r.exam_id, kind: r.kind, state: r.state,
      jobFingerprint: r.job_fingerprint, baseRevision: r.base_revision, commitRevision: r.commit_revision,
      counts, ruleVersions: rules, revertedBy: r.reverted_by, finishedAt: r.finished_at,
      createdAt: r.created_at, updatedAt: r.updated_at, revision: r.revision
    };
  });
  return { items, total, page, pageSize, dataRevision: ctx.dbm.getDataRevision() };
}

// 16. getImportBatch
export function getImportBatch(ctx: ServiceContext, input: { batchId: string }): Record<string, unknown> {
  const db = ctx.dbm.db;
  const b = db.prepare('SELECT * FROM import_batch WHERE id=?').get(input?.batchId) as Record<string, unknown> | undefined;
  if (!b) throw new AppError('NOT_FOUND', '导入批次不存在');

  let manifest: Record<string, unknown> = {};
  let ruleVersions: Record<string, unknown> = {};
  let counts: Record<string, unknown> = {};
  try { manifest = JSON.parse(String(b.manifest_json || '{}')); } catch { /* ignore */ }
  try { ruleVersions = JSON.parse(String(b.rule_versions_json || '{}')); } catch { /* ignore */ }
  try { counts = JSON.parse(String(b.counts_json || '{}')); } catch { /* ignore */ }

  const files = db.prepare(`
    SELECT f.id, f.display_name, f.original_relpath, f.sha256, f.kind, f.sheet_summary, f.status, o.size_bytes
    FROM import_file f LEFT JOIN file_object o ON o.sha256 = f.sha256
    WHERE f.batch_id=? ORDER BY f.created_at, f.id
  `).all(input.batchId) as Array<Record<string, unknown>>;

  const issueTotal = (db.prepare('SELECT COUNT(*) AS c FROM import_issue WHERE batch_id=?').get(input.batchId) as { c: number }).c;
  const issues = db.prepare('SELECT * FROM import_issue WHERE batch_id=? ORDER BY created_at, id LIMIT 200').all(input.batchId) as Array<Record<string, unknown>>;

  const changeRows = db.prepare(`
    SELECT ci.* FROM change_item ci JOIN change_set cs ON cs.id=ci.change_set_id
    WHERE cs.batch_id=? AND cs.kind='IMPORT' ORDER BY ci.after_revision, ci.rowid
  `).all(input.batchId) as Array<Record<string, unknown>>;

  const byEntity: Record<string, { insert: number; update: number; archive: number }> = {};
  let insertTotal = 0, updateTotal = 0, archiveTotal = 0;
  for (const cr of changeRows) {
    const et = String(cr.entity_type);
    const entry = byEntity[et] || { insert: 0, update: 0, archive: 0 };
    if (cr.operation === 'INSERT') { entry.insert++; insertTotal++; }
    else if (cr.operation === 'UPDATE') { entry.update++; updateTotal++; }
    else { entry.archive++; archiveTotal++; }
    byEntity[et] = entry;
  }

  const safeChange = (cr: Record<string, unknown>) => ({
    id: cr.id, entityType: cr.entity_type, entityId: cr.entity_id, operation: cr.operation,
    before: safeJsonParse(cr.before_json), after: safeJsonParse(cr.after_json),
    beforeRevision: cr.before_revision, afterRevision: cr.after_revision, createdAt: cr.created_at
  });

  const sourceTotal = (db.prepare('SELECT COUNT(*) AS c FROM source_ref WHERE import_file_id IN (SELECT id FROM import_file WHERE batch_id=?)').get(input.batchId) as { c: number }).c;
  const sources = db.prepare(`
    SELECT sr.*, f.display_name AS file_display_name FROM source_ref sr JOIN import_file f ON f.id=sr.import_file_id
    WHERE f.batch_id=? ORDER BY sr.created_at, sr.id LIMIT 200
  `).all(input.batchId) as Array<Record<string, unknown>>;

  const ruleIds = Object.values(ruleVersions)
    .map((v) => (v && typeof v === 'object' ? (v as Record<string, unknown>).id : null))
    .filter((x): x is string => typeof x === 'string' && Boolean(x));
  const rules: Record<string, unknown>[] = Object.entries(ruleVersions).map(([k, v]) => ({ key: k, ...(v && typeof v === 'object' ? v as Record<string, unknown> : { value: v }) }));
  for (const rid of ruleIds.slice(0, 20)) {
    const rr = db.prepare('SELECT id, name, version, active, adapter_version FROM import_rule WHERE id=?').get(rid) as Record<string, unknown> | undefined;
    const found = rules.find((x) => x.id === rid);
    if (rr && found) { found.name = rr.name; found.active = rr.active; }
  }

  return {
    id: b.id,
    batchId: b.id,
    examId: b.exam_id,
    kind: b.kind,
    state: b.state,
    jobFingerprint: b.job_fingerprint,
    baseRevision: b.base_revision,
    commitRevision: b.commit_revision,
    counts,
    ruleVersions,
    manifest,
    finishedAt: b.finished_at,
    revertedBy: b.reverted_by,
    createdAt: b.created_at,
    updatedAt: b.updated_at,
    revision: b.revision,
    files: files.map((f) => ({
      id: f.id, fileId: f.id, displayName: f.display_name, display_name: f.display_name,
      originalRelpath: f.original_relpath, sha256: f.sha256, kind: f.kind, status: f.status,
      sizeBytes: f.size_bytes, sheetSummary: safeJsonParse(f.sheet_summary) || {}
    })),
    skippedFiles: manifest.skippedFiles || [],
    rules,
    issues: issues.map((i) => ({
      id: i.id, code: i.code, severity: i.severity, message: i.message,
      candidateLocator: i.candidate_locator, resolution: i.resolution, resolvedAt: i.resolved_at, sourceRefId: i.source_ref_id
    })),
    issueTotal,
    changeSummary: {
      total: changeRows.length, insert: insertTotal, update: updateTotal, archive: archiveTotal, byEntity
    },
    sampleChanges: changeRows.slice(0, 100).map(safeChange),
    changeItems: changeRows.slice(0, 200).map(safeChange),
    sources: sources.map((s) => ({
      id: s.id, importFileId: s.import_file_id, fileDisplayName: s.file_display_name,
      sheetName: s.sheet_name, cellRange: s.cell_range, rowNumber: s.row_number, columnLabel: s.column_label,
      sourceKind: s.source_kind, locator: safeJsonParse(s.locator_json) || {}, description: s.description
    })),
    sourceTotal
  };
}

function safeJsonParse(text: unknown): unknown {
  if (text === null || text === undefined) return null;
  if (typeof text !== 'string') return text;
  try { return JSON.parse(text); } catch { return null; }
}

// 17. listImportRules
export function listImportRules(ctx: ServiceContext, input?: { page?: number; pageSize?: number }): PageResult<Record<string, unknown>> {
  const page = Math.max(1, Math.floor(input?.page || 1));
  const pageSize = Math.min(200, Math.max(1, Math.floor(input?.pageSize || 50)));
  const total = (ctx.dbm.db.prepare('SELECT COUNT(*) AS c FROM import_rule').get() as { c: number }).c;
  const rows = ctx.dbm.db.prepare('SELECT * FROM import_rule ORDER BY fingerprint_schema ASC, version DESC LIMIT ? OFFSET ?')
    .all(pageSize, (page - 1) * pageSize) as Array<Record<string, unknown>>;
  const items = rows.map((r) => {
    const parsed = (safeJsonParse(r.rule_json) || {}) as Record<string, unknown>;
    const mapping = isPlainObj(parsed.mapping) ? parsed.mapping : null;
    return {
      id: r.id, ruleId: r.id, name: r.name, kind: r.kind,
      fingerprint: r.fingerprint_schema, fingerprintSchema: r.fingerprint_schema,
      version: r.version, adapterVersion: r.adapter_version, active: Number(r.active) === 1,
      mapping, ruleJson: parsed, createdAt: r.created_at, updatedAt: r.updated_at, revision: r.revision
    };
  });
  return { items, total, page, pageSize, dataRevision: ctx.dbm.getDataRevision() };
}

// 18. archiveImportRule
export function archiveImportRule(ctx: ServiceContext, input: { ruleId: string; guard: { expectedRevision: number; reason?: string } }): { dataRevision: number } {
  if (!input?.ruleId) throw new AppError('INVALID_ARGUMENT', '缺少 ruleId');
  const existing = ctx.dbm.db.prepare('SELECT id, active FROM import_rule WHERE id=?').get(input.ruleId) as { id: string; active: number } | undefined;
  if (!existing) throw new AppError('NOT_FOUND', '映射规则不存在');

  const res = ctx.dbm.transact(input.guard?.expectedRevision ?? null, 'MANUAL', input.guard?.reason || '停用导入映射规则', (tx) => {
    const before = tx.db.prepare('SELECT * FROM import_rule WHERE id=?').get(input.ruleId) as Record<string, unknown>;
    const ts = nowIso();
    tx.updateRow('import_rule', input.ruleId, { active: 0, updated_at: ts, revision: tx.nextRevision });
    const after = tx.db.prepare('SELECT * FROM import_rule WHERE id=?').get(input.ruleId) as Record<string, unknown>;
    tx.record({ entityType: 'import_rule', entityId: input.ruleId, operation: 'ARCHIVE', before, after, beforeRevision: (before.revision as number) ?? null });
    return true;
  });
  if (res.changed) notifyMutation(ctx, res.dataRevision, 'import_rule');
  return { dataRevision: res.dataRevision };
}

// 19. getImportIssuesForExport
export function getImportIssuesForExport(ctx: ServiceContext, input: { batchId: string }): Array<Record<string, unknown>> {
  const db = ctx.dbm.db;
  if (!db.prepare('SELECT 1 FROM import_batch WHERE id=?').get(input?.batchId)) {
    throw new AppError('NOT_FOUND', '导入批次不存在');
  }
  const rows = db.prepare(`
    SELECT i.*, f.display_name AS file_name
    FROM import_issue i
    LEFT JOIN source_ref sr ON sr.id = i.source_ref_id
    LEFT JOIN import_file f ON f.id = sr.import_file_id
    WHERE i.batch_id=?
    ORDER BY i.created_at, i.id
  `).all(input.batchId) as Array<Record<string, unknown>>;

  const levelLabel = (s: unknown) => s === 'BLOCKER' ? '阻断' : s === 'WARNING' ? '警告' : '提示';
  return rows.map((r) => ({
    '文件': escapeSpreadsheetText(String(r.file_name || '多个文件/汇总')),
    '位置': escapeSpreadsheetText(String(r.candidate_locator || '')),
    '级别': levelLabel(r.severity),
    '代码': escapeSpreadsheetText(String(r.code || '')),
    '问题说明': escapeSpreadsheetText(String(r.message || '')),
    '处理结果': escapeSpreadsheetText(String(r.resolution || (r.severity === 'BLOCKER' ? '阻断未决' : '已记录保留')))
  }));
}

// 19b. exportImportTemplate
/**
 * Write a standard .xlsx import template (header-only data sheet + 填写说明 sheet) to a
 * user-chosen path. The data sheet contains no sample rows, so importing an untouched
 * template can never create fake students; examples live only in the 填写说明 sheet.
 */
export function exportImportTemplate(
  ctx: ServiceContext,
  input: { targetPath: string; templateKind: ImportTemplateKind }
): { saved: true; displayName: string; sizeBytes: number; sha256: string } {
  void ctx;
  const rawKind = input?.templateKind;
  const kind: ImportTemplateKind = rawKind === 'ROSTER' ? 'ROSTER' : rawKind === 'QUESTIONS' ? 'QUESTIONS' : 'SCORES';
  const spec = IMPORT_TEMPLATES[kind];
  const headers = templateHeaders(kind);
  const targetPath = String(input?.targetPath || '');
  if (!targetPath) throw new AppError('INVALID_ARGUMENT', '缺少模板保存路径');

  const wsData = XLSX.utils.aoa_to_sheet([headers]);
  headers.forEach((h, ci) => { wsData[XLSX.utils.encode_cell({ r: 0, c: ci })] = { t: 's', v: h }; });
  wsData['!ref'] = XLSX.utils.encode_range({ s: { r: 0, c: 0 }, e: { r: 0, c: Math.max(headers.length - 1, 0) } });
  wsData['!cols'] = headers.map((h) => ({ wch: Math.max(12, h.length * 2 + 4) }));

  const guideRows: unknown[][] = [];
  guideRows.push(['填写步骤', '']);
  spec.steps.forEach((s, i) => guideRows.push([`步骤${i + 1}`, s]));
  guideRows.push(['', '']);
  guideRows.push(['各列填写说明', '']);
  guideRows.push(['列名（请勿改动）', '是否必填', '填写说明', '示例']);
  spec.columns.forEach((c) => guideRows.push([c.header, c.required ? '必填' : '选填', c.description, c.example]));
  guideRows.push(['', '']);
  guideRows.push(['注意事项', '']);
  spec.notes.forEach((n, i) => guideRows.push([`提示${i + 1}`, n]));

  const wsGuide = XLSX.utils.aoa_to_sheet([]);
  let maxCols = 1;
  guideRows.forEach((row, ri) => {
    maxCols = Math.max(maxCols, row.length);
    row.forEach((val, ci) => { wsGuide[XLSX.utils.encode_cell({ r: ri, c: ci })] = { t: 's', v: String(val ?? '') }; });
  });
  wsGuide['!ref'] = XLSX.utils.encode_range({ s: { r: 0, c: 0 }, e: { r: Math.max(guideRows.length - 1, 0), c: Math.max(maxCols - 1, 0) } });
  wsGuide['!cols'] = [{ wch: 18 }, { wch: 12 }, { wch: 70 }, { wch: 24 }];

  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, wsData, spec.dataSheetName);
  XLSX.utils.book_append_sheet(wb, wsGuide, '填写说明');
  const bytes = XLSX.write(wb, { type: 'buffer', bookType: 'xlsx', compression: true }) as Buffer;

  const dir = path.dirname(targetPath);
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) throw new AppError('INVALID_ARGUMENT', '导出目标目录不存在');
  if (fs.existsSync(targetPath) && fs.lstatSync(targetPath).isDirectory()) throw new AppError('INVALID_ARGUMENT', '导出目标路径是目录而非文件');
  const tmp = path.join(dir, `.st-template-${newId()}.tmp`);
  try {
    const fd = fs.openSync(tmp, 'wx', 0o600);
    try { fs.writeFileSync(fd, bytes); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    // Verify the temp file BEFORE atomic rename so a bad template can never replace an existing good file.
    const readBack = XLSX.read(fs.readFileSync(tmp), { type: 'buffer' });
    if (readBack.SheetNames[0] !== spec.dataSheetName || readBack.SheetNames[1] !== '填写说明') {
      throw new AppError('IO_ERROR', '模板读回校验失败：工作表不完整');
    }
    const headRow = (XLSX.utils.sheet_to_json(readBack.Sheets[readBack.SheetNames[0]], { header: 1, raw: false })[0] || []) as unknown[];
    if (headers.some((h, i) => String(headRow[i] ?? '') !== h)) throw new AppError('IO_ERROR', '模板读回校验失败：表头不一致');
    fs.renameSync(tmp, targetPath);
  } catch (err) {
    try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
    if (err instanceof AppError) throw err;
    throw new AppError('IO_ERROR', '模板文件写入失败，已有文件未被破坏');
  }
  const finalBuf = fs.readFileSync(targetPath);
  return {
    saved: true,
    displayName: path.basename(targetPath),
    sizeBytes: finalBuf.length,
    sha256: crypto.createHash('sha256').update(finalBuf).digest('hex')
  };
}

// 20. setImportTestHooks (test-only; never routed through Main IPC)
export function setImportTestHooks(ctx: ServiceContext, hooks: { beforeCommit?: (stage: string) => void } | null): void {
  setTestHooks(ctx, hooks);
}

// 21. pasteImport
export function pasteImport(
  ctx: ServiceContext,
  input: { target: { kind: 'ROSTER' | 'EXAM' | 'SCORES'; examId?: string; classId?: string }; mapping: ConfirmedMapping; text: string }
): { jobId: string; rowCount: number; state: JobState } {
  if (!input?.target || !['ROSTER', 'EXAM', 'SCORES'].includes(input.target.kind)) {
    throw new AppError('INVALID_ARGUMENT', 'pasteImport target.kind 必须是 ROSTER/EXAM/SCORES');
  }
  const m = validateImportMapping(input.mapping, { genericRequiresScore: input.target.kind !== 'ROSTER' });
  const built = buildPasteCandidates(input.text, input.target, m);

  const jobId = newId();
  // Write a real .csv staging source file and stage via object-store (sha256 + immutable staged copy).
  const srcDir = jobSourcesDir(ctx.workspaceDir, jobId);
  fs.mkdirSync(srcDir, { recursive: true });
  const csvPath = path.join(srcDir, 'manual-paste-source.csv');
  fs.writeFileSync(csvPath, input.text.replace(/^\uFEFF/, ''), { encoding: 'utf8', mode: 0o600 });
  const st = stageObjectFile(ctx.workspaceDir, csvPath);

  const job = createEmptyJob(ctx, jobId, {
    kindHint: 'MANUAL',
    explicitKindHint: true,
    targetExamId: input.target.examId || null,
    targetClassId: input.target.classId || null,
    rosterClassId: input.target.classId || null
  });

  const f: InternalFile = {
    fileId: newId(),
    displayName: '批量粘贴.csv',
    sizeBytes: st.sizeBytes,
    sha256: st.sha256,
    kind: input.target.kind === 'ROSTER' ? 'ROSTER' : 'paste',
    staged: st,
    adapterId: m.adapterId,
    adapterVersion: m.adapterVersion,
    adapterConfidence: 1,
    state: 'PARSED',
    mapping: structuredClone(m),
    isPaste: true,
    pasteText: input.text,
    pasteTarget: structuredClone(input.target),
    sheetSummary: { source: 'MANUAL', sheetName: '批量粘贴', rowCount: built.rowCount },
    headerPaths: m.bindings.map((b) => b.headerPath),
    headerLevels: m.headerRows?.length || 1,
    regionPurpose: m.sheetSelectors?.[0]?.purpose || (input.target.kind === 'ROSTER' ? 'ROSTER' : 'SCORES'),
    candidates: built.candidates
  };
  f.fingerprint = computeFormatFingerprint({
    headerPaths: f.headerPaths || [], headerLevels: f.headerLevels || 1, regionPurpose: f.regionPurpose || 'SCORES',
    adapterId: m.adapterId, adapterVersion: m.adapterVersion || '1.0.0'
  });
  job.files.push(f);
  job.total = 1;
  job.processed = 1;
  job.phase = 'VALIDATING';
  job.baseRevision = ctx.dbm.getDataRevision();
  runValidation(ctx, job);
  job.updatedAt = nowIso();
  persistJob(job);
  emitJobProgress(ctx, job);

  return { jobId: job.jobId, rowCount: built.rowCount, state: toJobState(job) };
}
