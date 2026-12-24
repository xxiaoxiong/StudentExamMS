import { AppError, METRIC_VERSION } from '../../shared/contracts/common';
import type { AIRunState, AIResult, AnswerBlock, ModelProfile } from '../../shared/contracts/ai';
import { SUBJECT_DISPLAY_NAMES } from '../../shared/contracts/domain';
import type { LocalExamInfo, LocalPlanResult, LocalToolOutcome, RunEventInput, RunRecord } from './types';
import type { AIManagerDeps } from './types';
import type { ConsentRecord, EgressCategory } from './egress';
import {
  checkToolEgressPermission,
  redactForModelText,
  redactText,
  sanitizeOutboundRows,
  sanitizeOutboundSummary,
  sanitizeQuestionForEgress
} from './egress';
import {
  isKnownReadTool,
  normalizeToolName,
  getModelOpenAiToolSpecs,
  getModelToolDefinitions,
  validateToolArgs
} from './tools';
import { parseChineseLimit, parseRankScopeFromText, parseSubjectCodeFromText } from './context';
import {
  handleLocalFallback,
  handleLocalPreIntents,
  mentionedExamsByStrongName,
  resolveExamFromText,
  type LocalAssistantDeps
} from './local-assistant';
import {
  buildLocalFactTable,
  errorCodeOf,
  extractJsonFromText
} from './evidence';
import {
  buildModelContextObject,
  buildModelCorrectionPrompt,
  buildModelServiceFallbackBlocks,
  buildModelSystemPrompt,
  buildModelUserPrompt,
  finishUnverifiedModelRun,
  finishValidatedModelRun,
  validateModelFinalAnswer
} from './model-answer';
import { requestChatCompletion } from './provider';

export interface RunHost {
  deps: AIManagerDeps;
  disabled: boolean;
  nowMs(): number;
  emitEvent(run: RunRecord, event: RunEventInput): void;
  setState(run: RunRecord, state: AIRunState, message?: string): void;
  ensureSessionAndUserMessage(run: RunRecord): Promise<void>;
  finishRun(
    run: RunRecord,
    partial: import('./types').FinishRunInput,
    opts?: { skipBlocksEmit?: boolean; stateOverride?: AIRunState; skipPersist?: boolean }
  ): Promise<AIResult>;
  cancelRunInternal(run: RunRecord): Promise<void>;
  checkAndConsumeBudget(profile: ModelProfile): void;
  getApiKey(profileId: string): Promise<string | undefined>;
  getFactTableForEvidence(run: RunRecord, localEvidenceId: string): AnswerBlock | undefined;
  /** Optional local diagnostics summary for the offline retrieval assistant (main-process task store). */
  listDiagnosticTasks?(input?: { limit?: number }): Array<{
    id: string;
    title: string;
    status: string;
    createdAt?: string;
    updatedAt?: string;
    dataRevision?: number;
    error?: string | null;
  }>;
}

const MAX_TOOL_ROUNDS = 8;
const MAX_TOOL_CALLS = 12;

export function stableStringify(value: unknown): string {
  const normalize = (v: unknown): unknown => {
    if (Array.isArray(v)) return v.map(normalize);
    if (v && typeof v === 'object') {
      const out: Record<string, unknown> = {};
      for (const k of Object.keys(v as Record<string, unknown>).sort()) {
        const val = (v as Record<string, unknown>)[k];
        if (val !== undefined) out[k] = normalize(val);
      }
      return out;
    }
    return v === undefined ? null : v;
  };
  return JSON.stringify(normalize(value));
}

function addOpt(target: Record<string, unknown>, key: string, value: unknown): void {
  if (value !== undefined && value !== null) target[key] = value;
}

export function resolveModelArgsForBridge(
  run: RunRecord,
  canonicalTool: string,
  data: Record<string, unknown>
): { ok: true; args: Record<string, unknown> } | { ok: false; message: string } {
  try {
    const aliases = run.aliases;
    const out: Record<string, unknown> = {};
    const reqRef = (val: unknown, kind?: string) => aliases.resolveRef(String(val ?? ''), kind);

    switch (canonicalTool) {
      case 'resolve_entities': {
        out.entityKind = data.entityKind;
        const qa = String(data.queryAlias);
        out.queryAlias = aliases.has(qa) ? aliases.resolveRef(qa) : qa;
        addOpt(out, 'dateRange', data.dateRange);
        break;
      }
      case 'get_exam_catalog': {
        const scopeVal = data.scope;
        if (typeof scopeVal === 'string' && aliases.has(scopeVal)) out.scopeId = aliases.resolveRef(scopeVal);
        else addOpt(out, 'scope', scopeVal);
        addOpt(out, 'dateRange', data.dateRange);
        addOpt(out, 'examType', data.examType);
        break;
      }
      case 'get_student_profile': {
        out.studentId = reqRef(data.studentRef, 'student');
        if (data.examRef !== undefined) out.examId = reqRef(data.examRef, 'exam');
        break;
      }
      case 'get_student_trend': {
        out.studentId = reqRef(data.studentRef, 'student');
        out.metricKey = data.metricKey;
        if (Array.isArray(data.examRefs)) out.examIds = data.examRefs.map((r) => reqRef(r, 'exam'));
        addOpt(out, 'dateRange', data.dateRange);
        addOpt(out, 'rankScope', data.rankScope);
        addOpt(out, 'populationKey', data.populationKey);
        break;
      }
      case 'compare_exams': {
        out.baselineId = reqRef(data.baselineRef, 'exam');
        out.currentId = reqRef(data.currentRef, 'exam');
        out.metricKey = data.metricKey;
        const scopeEntry = aliases.getEntry(String(data.scopeRef));
        const scopeId = reqRef(data.scopeRef);
        out.scopeId = scopeId;
        if (scopeEntry?.kind === 'class') out.classId = scopeId;
        out.populationMode = data.populationMode;
        addOpt(out, 'rankingScope', data.rankingScope);
        out.sortDirection = data.sortDirection;
        out.limit = data.limit;
        break;
      }
      case 'get_class_statistics': {
        out.classId = reqRef(data.classRef, 'class');
        out.examId = reqRef(data.examRef, 'exam');
        out.metricKeys = data.metricKeys;
        out.populationMode = data.populationMode ?? 'EXAM_PARTICIPANTS';
        break;
      }
      case 'compare_cohorts': {
        out.examId = reqRef(data.examRef, 'exam');
        out.metricKey = data.metricKey;
        out.cohortIds = (data.cohortRefs as string[]).map((r) => reqRef(r));
        break;
      }
      case 'get_question_analysis': {
        out.examId = reqRef(data.examRef, 'exam');
        out.subjectCode = data.subjectCode;
        if (data.studentRef !== undefined) out.studentId = reqRef(data.studentRef, 'student');
        if (data.classRef !== undefined) out.classId = reqRef(data.classRef, 'class');
        if (data.typeRef !== undefined) {
          const tr = String(data.typeRef);
          const entry = aliases.getEntry(tr);
          if (entry && entry.kind === 'tag') out.typeTagId = aliases.resolveRef(tr);
          else out.typeRef = tr; // let service resolve by tag id, code or Chinese label (never assume label is code)
        }
        addOpt(out, 'limit', data.limit);
        addOpt(out, 'threshold', data.threshold);
        break;
      }
      case 'get_type_trend': {
        if (data.studentRef !== undefined) out.studentId = reqRef(data.studentRef, 'student');
        if (data.classRef !== undefined) out.classId = reqRef(data.classRef, 'class');
        out.subjectCode = data.subjectCode;
        const tr = String(data.typeRef);
        const entry = aliases.getEntry(tr);
        if (entry && entry.kind === 'tag') out.tagId = aliases.resolveRef(tr);
        else out.typeCode = tr;
        addOpt(out, 'dateRange', data.dateRange);
        if (Array.isArray(data.examRefs)) out.examIds = data.examRefs.map((r) => reqRef(r, 'exam'));
        break;
      }
      case 'get_attention_signals': {
        out.classId = reqRef(data.classRef, 'class');
        out.examId = reqRef(data.examRef, 'exam');
        addOpt(out, 'metricKey', data.metricKey);
        addOpt(out, 'ruleId', data.ruleId);
        addOpt(out, 'limit', data.limit);
        break;
      }
      case 'get_followup_summary': {
        if (data.studentRef !== undefined) out.studentId = reqRef(data.studentRef, 'student');
        if (data.classRef !== undefined) out.classId = reqRef(data.classRef, 'class');
        addOpt(out, 'dateRange', data.dateRange);
        addOpt(out, 'state', data.state);
        break;
      }
      case 'get_data_quality': {
        out.examId = reqRef(data.examRef, 'exam');
        addOpt(out, 'subjectCode', data.subjectCode);
        break;
      }
      case 'get_knowledge_trend': {
        if (Array.isArray(data.tagRefs)) {
          out.tagIds = data.tagRefs.map((r) => (aliases.has(String(r)) ? aliases.resolveRef(String(r)) : String(r)));
        }
        addOpt(out, 'knowledgeCodes', data.knowledgeCodes);
        if (Array.isArray(data.examRefs)) out.examIds = data.examRefs.map((r) => reqRef(r, 'exam'));
        addOpt(out, 'subjectCode', data.subjectCode);
        if (data.studentRef !== undefined) out.studentId = reqRef(data.studentRef, 'student');
        break;
      }
      case 'get_workspace_overview': {
        break;
      }
      case 'list_directory': {
        out.directoryKind = data.directoryKind;
        if (data.classRef !== undefined) out.classId = reqRef(data.classRef, 'class');
        if (data.query !== undefined && String(data.query).trim()) out.text = String(data.query).trim();
        if (out.directoryKind === 'tag') {
          out.subjectCode = data.subjectCode || run.subjectCode || run.frozenContext.subjectCode || 'history';
          addOpt(out, 'namespace', data.namespace);
        }
        addOpt(out, 'limit', data.limit);
        break;
      }
      case 'get_exam_overview': {
        out.examId = data.examRef !== undefined
          ? reqRef(data.examRef, 'exam')
          : (run.targetExamId || run.frozenContext.examId);
        if (!out.examId) throw new AppError('INVALID_ARGUMENT', '缺少考试（examRef）且当前上下文无默认考试，请先调用 get_exam_catalog 获取考试 ref');
        out.classId = data.classRef !== undefined
          ? reqRef(data.classRef, 'class')
          : (run.targetClassId || run.frozenContext.classId);
        if (!out.classId) delete out.classId;
        break;
      }
      case 'get_class_ranking': {
        out.examId = data.examRef !== undefined
          ? reqRef(data.examRef, 'exam')
          : (run.targetExamId || run.frozenContext.examId);
        if (!out.examId) throw new AppError('INVALID_ARGUMENT', '缺少考试（examRef）且当前上下文无默认考试，请先调用 get_exam_catalog 获取考试 ref');
        if (data.classRef !== undefined) out.classId = reqRef(data.classRef, 'class');
        out.subjectCode = data.subjectCode || run.subjectCode || run.frozenContext.subjectCode || 'history';
        addOpt(out, 'metricCode', data.metricCode);
        if (data.order) out.order = String(data.order).toUpperCase();
        addOpt(out, 'limit', data.limit);
        break;
      }
      case 'get_question_catalog': {
        out.examId = data.examRef !== undefined
          ? reqRef(data.examRef, 'exam')
          : (run.targetExamId || run.frozenContext.examId);
        if (!out.examId) throw new AppError('INVALID_ARGUMENT', '缺少考试（examRef）且当前上下文无默认考试，请先调用 get_exam_catalog 获取考试 ref');
        out.subjectCode = data.subjectCode || run.subjectCode || run.frozenContext.subjectCode || 'history';
        if (data.studentRef !== undefined) out.studentId = reqRef(data.studentRef, 'student');
        if (data.classRef !== undefined) out.classId = reqRef(data.classRef, 'class');
        addOpt(out, 'questionCode', data.questionCode);
        addOpt(out, 'text', data.text);
        addOpt(out, 'sectionKey', data.sectionKey);
        if (data.sort) out.sort = String(data.sort).toUpperCase();
        addOpt(out, 'limit', data.limit);
        break;
      }
      case 'list_absentees': {
        out.examId = data.examRef !== undefined
          ? reqRef(data.examRef, 'exam')
          : (run.targetExamId || run.frozenContext.examId);
        if (!out.examId) throw new AppError('INVALID_ARGUMENT', '缺少考试（examRef）且当前上下文无默认考试，请先调用 get_exam_catalog 获取考试 ref');
        const clsId = data.classRef !== undefined
          ? reqRef(data.classRef, 'class')
          : (run.targetClassId || run.frozenContext.classId);
        if (clsId) out.classId = clsId;
        out.subjectCode = data.subjectCode || run.subjectCode || run.frozenContext.subjectCode || 'history';
        if (data.includeZero !== undefined) out.includeZero = data.includeZero;
        break;
      }
      case 'get_followup_records': {
        if (data.studentRef !== undefined) out.studentId = reqRef(data.studentRef, 'student');
        if (data.classRef !== undefined) out.classId = reqRef(data.classRef, 'class');
        if (!out.studentId && !out.classId) {
          if (run.targetStudentId) out.studentId = run.targetStudentId;
          else if (run.targetClassId) out.classId = run.targetClassId;
        }
        addOpt(out, 'state', data.state);
        addOpt(out, 'text', data.text);
        addOpt(out, 'limit', data.limit);
        break;
      }
      case 'search_workspace': {
        out.query = String(data.query || '').trim();
        out.kinds = Array.isArray(data.kinds) && data.kinds.length
          ? data.kinds
          : ['student', 'class', 'exam', 'question', 'tag', 'followup', 'report', 'import_file'];
        out.limit = data.limit ?? 20;
        break;
      }
      case 'get_operation_history': {
        out.recordKind = data.recordKind;
        if (data.examRef !== undefined) out.examId = reqRef(data.examRef, 'exam');
        addOpt(out, 'type', data.type);
        addOpt(out, 'limit', data.limit);
        break;
      }
      default:
        return { ok: false, message: '工具不在只读白名单内' };
    }
    return { ok: true, args: out };
  } catch (err) {
    return {
      ok: false,
      message: err instanceof AppError ? err.message : '匿名引用无效或不属于本次运行，已拒绝'
    };
  }
}

function makeBaseOutcome(
  run: RunRecord,
  canonicalTool: string,
  callId: string,
  partial: Partial<LocalToolOutcome>
): LocalToolOutcome {
  return {
    ok: partial.ok ?? false,
    canonicalTool,
    callId,
    state: partial.state ?? 'INVALID_ARGS',
    localRows: partial.localRows || [],
    ...(partial.summary ? { summary: partial.summary } : {}),
    warnings: partial.warnings || [],
    totalCount: partial.totalCount ?? (partial.localRows ? partial.localRows.length : 0),
    truncated: partial.truncated ?? false,
    egressClass: partial.egressClass || 'AGGREGATE',
    factRefs: partial.factRefs || [],
    egressAllowed: partial.egressAllowed ?? false,
    scopeSummary: partial.scopeSummary || '',
    dataRevision: run.runRevision,
    metricVersion: partial.metricVersion || METRIC_VERSION,
    executedOnBridge: partial.executedOnBridge ?? false,
    ...(partial.message ? { message: partial.message } : {}),
    ...(partial.stale !== undefined ? { stale: partial.stale } : {}),
    ...(partial.localEvidenceId ? { localEvidenceId: partial.localEvidenceId } : {}),
    ...(partial.modelEvId ? { modelEvId: partial.modelEvId } : {}),
    ...(partial.rowFactRefs ? { rowFactRefs: partial.rowFactRefs } : {}),
    ...(partial.summaryFactRef ? { summaryFactRef: partial.summaryFactRef } : {}),
    ...(partial.fingerprint ? { fingerprint: partial.fingerprint } : {}),
    ...(partial.resolvedArgs ? { resolvedArgs: partial.resolvedArgs } : {}),
    ...(partial.cancelled !== undefined ? { cancelled: partial.cancelled } : {})
  };
}

export async function executeResolvedToolQuery(
  host: RunHost,
  run: RunRecord,
  canonicalTool: string,
  resolvedArgs: Record<string, unknown>,
  callId: string,
  opts?: { localMode?: boolean; fingerprint?: string }
): Promise<LocalToolOutcome> {
  const fp = opts?.fingerprint || `${canonicalTool}|${stableStringify(resolvedArgs)}`;

  if (run.cancelled || run.doneSent) {
    return makeBaseOutcome(run, canonicalTool, callId, {
      state: 'SCOPE_DENIED',
      message: '运行已结束或已取消',
      cancelled: true,
      fingerprint: fp
    });
  }

  host.setState(run, 'QUERYING');
  host.emitEvent(run, {
    type: 'TOOL_PROGRESS',
    tool: canonicalTool,
    callIndex: run.totalToolCalls || 1,
    state: 'RUNNING',
    message: '正在执行本地受控只读数据查询'
  });

  const limitNum =
    typeof resolvedArgs.limit === 'number' && Number.isFinite(resolvedArgs.limit)
      ? Math.floor(resolvedArgs.limit)
      : 100;
  const maxRows = Math.min(100, Math.max(1, limitNum));
  const injected: {
    workspaceId: string;
    allowedClassIds?: string[];
    allowCrossClass: boolean;
    dataRevision: number;
    maxRows: number;
  } = {
    workspaceId: run.authorizedAccess.workspaceId,
    allowCrossClass: run.authorizedAccess.allowCrossClass,
    dataRevision: run.runRevision,
    maxRows,
    ...(run.authorizedAccess.allowedClassIds ? { allowedClassIds: [...run.authorizedAccess.allowedClassIds] } : {})
  };

  let bridgeRes: Awaited<ReturnType<AIManagerDeps['bridge']['toolQuery']>>;
  try {
    bridgeRes = await host.deps.bridge.toolQuery(canonicalTool, resolvedArgs, injected);
  } catch (err) {
    const code = errorCodeOf(err) || 'IO_ERROR';
    if (run.cancelled) {
      return makeBaseOutcome(run, canonicalTool, callId, {
        state: 'SCOPE_DENIED',
        message: '已取消',
        cancelled: true,
        fingerprint: fp
      });
    }
    if (code === 'STALE_REVISION') {
      host.emitEvent(run, {
        type: 'WARNING',
        code: 'STALE_REVISION',
        message: '数据版本在分析期间发生变化，已停止后续查询以避免混用统计口径'
      });
      return makeBaseOutcome(run, canonicalTool, callId, {
        state: 'STALE_REVISION',
        stale: true,
        message: '分析期间数据已更新，查询已停止',
        fingerprint: fp,
        resolvedArgs
      });
    }
    if (code === 'NOT_AUTHORIZED') {
      host.emitEvent(run, {
        type: 'WARNING',
        code: 'SCOPE_DENIED',
        message: '一次工具查询超出已授权范围，已在权限层拒绝'
      });
      host.emitEvent(run, {
        type: 'TOOL_PROGRESS',
        tool: canonicalTool,
        callIndex: run.totalToolCalls || 1,
        state: 'SCOPE_DENIED',
        message: '查询超出授权范围，未返回数据'
      });
      return makeBaseOutcome(run, canonicalTool, callId, {
        state: 'SCOPE_DENIED',
        message: '查询超出当前已授权的数据范围',
        warnings: ['请求范围超出已授权班级或数据范围'],
        fingerprint: fp,
        resolvedArgs
      });
    }
    const msg =
      err instanceof Error ? redactForModelText(err.message, [...run.knownSecrets]) : '参数不合法';
    const mappedState = code === 'NOT_FOUND' ? 'NO_DATA' : code === 'INVALID_ARGUMENT' ? 'INVALID_ARGS' : 'NO_DATA';
    return makeBaseOutcome(run, canonicalTool, callId, {
      state: mappedState,
      warnings: [mappedState === 'INVALID_ARGS' ? msg || '工具参数不合法' : '未找到对应记录或本地查询暂不可用'],
      message:
        mappedState === 'INVALID_ARGS'
          ? '查询参数不符合业务约束（如口径、日期范围或对象不匹配），请修正后重试'
          : '所选范围内未找到可用数据或查询暂时不可用',
      fingerprint: fp,
      resolvedArgs
    });
  }

  if (run.cancelled || run.doneSent) {
    return makeBaseOutcome(run, canonicalTool, callId, {
      state: 'SCOPE_DENIED',
      message: '已取消',
      cancelled: true,
      fingerprint: fp
    });
  }

  const localRows = Array.isArray(bridgeRes.rows) ? bridgeRes.rows.map((r) => ({ ...r })) : [];
  const sourceRefIds = Array.isArray(bridgeRes.sourceRefIds) ? bridgeRes.sourceRefIds : [];
  for (const s of sourceRefIds) run.knownSecrets.add(s);

  // Update local label map from tool results so local EvidenceCard / fact tables show real names locally.
  for (const r of localRows) {
    if (typeof r.examId === 'string' && typeof r.name === 'string' && canonicalTool === 'get_exam_catalog') {
      run.idToEntity.set(r.examId, {
        kind: 'exam',
        id: r.examId,
        label: r.name,
        extra: { examDate: r.examDate }
      });
    } else if (typeof r.examId === 'string' && typeof r.examName === 'string' && r.examName && !run.idToEntity.has(r.examId)) {
      run.idToEntity.set(r.examId, {
        kind: 'exam',
        id: r.examId,
        label: r.examName,
        ...(typeof r.examDate === 'string' ? { extra: { examDate: r.examDate } } : {})
      });
    }
    if (typeof r.studentId === 'string' && r.studentId && typeof r.studentName === 'string' && r.studentName) {
      if (!run.idToEntity.has(r.studentId)) run.idToEntity.set(r.studentId, { kind: 'student', id: r.studentId, label: r.studentName });
      run.knownSecrets.add(r.studentId);
      run.studentIdentifiers.add(r.studentName);
      run.knownSecrets.add(r.studentName);
    }
    if (r.kind === 'student' && typeof (r.studentId || r.entityId) === 'string' && typeof r.title === 'string' && r.title) {
      const sid = String(r.studentId || r.entityId);
      if (!run.idToEntity.has(sid)) run.idToEntity.set(sid, { kind: 'student', id: sid, label: r.title });
    }
    if (typeof r.entityKind === 'string' && typeof r.entityId === 'string' && r.entityId && typeof r.label === 'string') {
      if (!run.idToEntity.has(r.entityId)) {
        run.idToEntity.set(r.entityId, { kind: r.entityKind, id: r.entityId, label: r.label });
      }
    }
    if (typeof r.tagId === 'string' && r.tagId && typeof r.label === 'string' && r.label && !run.idToEntity.has(r.tagId)) {
      run.idToEntity.set(r.tagId, { kind: 'tag', id: r.tagId, label: r.label });
    }
    if (typeof r.tagId === 'string' && r.tagId && r.kind === 'tag' && typeof r.title === 'string' && !run.idToEntity.has(r.tagId)) {
      run.idToEntity.set(r.tagId, { kind: 'tag', id: r.tagId, label: r.title });
    }
  }

  const totalCount = typeof bridgeRes.totalCount === 'number' ? bridgeRes.totalCount : localRows.length;
  const truncated =
    typeof (bridgeRes as unknown as { truncated?: unknown }).truncated === 'boolean'
      ? Boolean((bridgeRes as unknown as { truncated: boolean }).truncated)
      : localRows.length < totalCount;
  const warnings = Array.isArray(bridgeRes.warnings) ? bridgeRes.warnings.map(String) : [];
  const egressClass = bridgeRes.egressClass || 'AGGREGATE';
  const state: LocalToolOutcome['state'] =
    bridgeRes.state === 'NO_DATA' ? 'NO_DATA' : bridgeRes.state === 'NOT_COMPARABLE' ? 'NOT_COMPARABLE' : 'OK';

  const recorded = await run.store.recordToolResult({
    toolName: canonicalTool,
    rows: localRows,
    ...(bridgeRes.summary ? { summary: bridgeRes.summary } : {}),
    warnings,
    sourceRefIds,
    totalCount,
    args: resolvedArgs,
    egressClass
  });

  host.emitEvent(run, {
    type: 'TOOL_PROGRESS',
    tool: canonicalTool,
    callIndex: run.totalToolCalls || 1,
    state,
    message: `本地查询完成：返回 ${localRows.length} 条记录`
  });

  return makeBaseOutcome(run, canonicalTool, callId, {
    ok: true,
    state,
    localRows,
    ...(bridgeRes.summary ? { summary: bridgeRes.summary } : {}),
    warnings,
    totalCount,
    truncated,
    egressClass,
    factRefs: recorded.rowFactRefs.slice(0, 60),
    rowFactRefs: recorded.rowFactRefs,
    summaryFactRef: recorded.summaryFactRef,
    modelEvId: recorded.modelEvId,
    localEvidenceId: recorded.card.evidenceId,
    scopeSummary: recorded.card.querySummary,
    metricVersion: METRIC_VERSION,
    executedOnBridge: true,
    fingerprint: fp,
    resolvedArgs
  });
}

function buildLocalOnlyModelPayload(
  run: RunRecord,
  outcome: LocalToolOutcome
): Record<string, unknown> {
  const candidates: Array<Record<string, string>> = [];
  for (const row of outcome.localRows.slice(0, 20)) {
    const kindRaw = String(row.entityKind || row.kind || 'student');
    const id = row.entityId ?? row.id;
    const label = typeof row.label === 'string' ? row.label : undefined;
    if (kindRaw === 'metric') {
      const metricCode = String(row.metricCode || id || '');
      if (metricCode) candidates.push({ kind: 'metric', metricCode });
      continue;
    }
    if (kindRaw === 'subject') {
      const subjectCode = String(row.code || id || '');
      if (subjectCode) candidates.push({ kind: 'subject', subjectCode });
      continue;
    }
    const kind = ['student', 'exam', 'class'].includes(kindRaw) ? kindRaw : '';
    if (kind && typeof id === 'string' && id) {
      const ref = run.aliases.register(kind, id, label);
      candidates.push({ ref, kind });
    }
  }
  if (candidates.length === 0) {
    return {
      tool: outcome.canonicalTool,
      state: 'NO_DATA',
      resolvedRefs: [],
      warnings: ['本地未匹配到候选对象（真实标签不外发）'],
      message: '本地未找到匹配对象，请提示教师补充更完整的名称或限定条件。'
    };
  }
  if (candidates.length === 1) {
    return {
      tool: outcome.canonicalTool,
      state: 'OK',
      resolvedRefs: candidates,
      message: candidates[0].kind === 'metric' || candidates[0].kind === 'subject'
        ? '已返回指标编码或学科代码（code），可直接作为 metricKey/subjectCode 参数使用。'
        : '本地已确认唯一对象并生成匿名引用（真实姓名/ID不外发），后续工具可直接使用该 ref。'
    };
  }
  return {
    tool: outcome.canonicalTool,
    state: 'NEEDS_CLARIFICATION',
    resolvedRefs: candidates.slice(0, 10),
    message: '本地匹配到多个候选对象。为避免身份泄露，姓名不发送给模型；请结合上下文区分或提示教师补充班级、考试日期等限定条件后用 resolve_entities 缩小候选。'
  };
}

// Echoed assistant history still goes over the wire on subsequent rounds: redact known PII/secrets
// (SDD §8.7 不能依赖模型自觉保密) while keeping tool_call arguments valid JSON.
function redactAssistantHistoryForEgress(
  content: string,
  toolCalls: Array<{ parsedArgs?: unknown; parseError?: string }>,
  rawToolCalls: Array<{ id: string; type: 'function'; function: { name: string; arguments: string } }>,
  secrets: string[]
): { content: string | null; tool_calls: typeof rawToolCalls } {
  const cleanValue = (v: unknown, depth: number): unknown => {
    if (depth > 8) return null;
    if (typeof v === 'string') return redactText(v, secrets);
    if (Array.isArray(v)) return v.map((item) => cleanValue(item, depth + 1));
    if (v && typeof v === 'object') {
      const out: Record<string, unknown> = {};
      for (const [k, val] of Object.entries(v as Record<string, unknown>)) {
        out[redactText(k, secrets)] = cleanValue(val, depth + 1);
      }
      return out;
    }
    return v === undefined ? null : v;
  };
  const tool_calls = rawToolCalls.map((raw, i) => {
    const tc = toolCalls[i];
    let argsText = '{}';
    if (tc && tc.parseError === undefined && tc.parsedArgs !== undefined) {
      argsText = JSON.stringify(cleanValue(tc.parsedArgs, 0));
    } else {
      const redacted = redactText(raw.function.arguments || '{}', secrets);
      try {
        JSON.parse(redacted);
        argsText = redacted;
      } catch {
        argsText = JSON.stringify({ redactedInvalidArguments: true });
      }
    }
    return { ...raw, function: { ...raw.function, arguments: argsText } };
  });
  return {
    content: content ? redactForModelText(content, secrets) : null,
    tool_calls
  };
}

function projectRowsForModel(tool: string, rows: Record<string, unknown>[], secrets: string[]): Record<string, unknown>[] {
  const str = (v: unknown) => (v === null || v === undefined ? '' : String(v));
  const redactSnippet = (v: unknown, tail = false) => {
    const raw = str(v);
    const slice = tail ? raw.slice(-520) : raw.slice(0, 450);
    return slice ? redactForModelText(slice, secrets) : '';
  };

  switch (tool) {
    case 'get_exam_catalog':
      return rows.map((r) => ({ ...r, examTitle: r.name }));
    case 'list_directory':
      if (rows.some((r) => r.studentId !== undefined)) {
        return rows.map((r) => ({
          studentId: r.studentId, status: r.status, examCount: r.examCount, activeFollowupCount: r.activeFollowupCount
        }));
      }
      if (rows.some((r) => r.tagId !== undefined)) {
        return rows.map((r) => ({
          tagId: r.tagId, subjectCode: r.subjectCode, namespaceLabel: r.namespaceLabel, code: r.code, label: r.label,
          confirmedQuestionCount: r.confirmedQuestionCount, proposedQuestionCount: r.proposedQuestionCount
        }));
      }
      return rows.map((r) => ({
        classId: r.classId, grade: r.grade, academicYear: r.academicYear, selectionGroup: r.selectionGroup,
        status: r.status, classSize: r.studentCount, examCount: r.examCount
      }));
    case 'get_exam_overview':
      return rows;
    case 'get_class_ranking':
      return rows.map((r) => {
        const out: Record<string, unknown> = { ...r };
        delete out.pointsU;
        delete out.sourceRefId;
        return out;
      });
    case 'get_question_catalog':
      return rows.map((r) => {
        const out: Record<string, unknown> = {
          questionId: r.questionId, displayNumber: r.displayNumber, sectionKey: r.sectionKey,
          maxPoints: r.maxPoints, meanPoints: r.meanPoints, scoreRate: r.scoreRate, lossPoints: r.lossPoints,
          validCount: r.validCount, typeLabel: r.typeLabel, knowledgeLabel: r.knowledgeLabel, stem: r.stem
        };
        if (r.studentId) {
          out.studentId = r.studentId;
          out.studentPoints = r.studentPoints;
          out.studentStatus = r.studentStatus;
          out.studentLossPoints = r.studentLossPoints;
        }
        return out;
      });
    case 'list_absentees':
      return rows.map((r) => ({
        studentId: r.studentId, statusCode: r.statusCode, statusLabel: r.statusLabel, subjectName: r.subjectName
      }));
    case 'get_followup_records':
      return rows.map((r): Record<string, unknown> => {
        const out: Record<string, unknown> = {
          followupId: r.followupId,
          studentId: r.studentId,
          examTitle: str(r.examName),
          state: r.state,
          stateLabel: r.stateLabel,
          targetSummary: str(r.targetSummary),
          entryCount: r.entryCount,
          latestEntryDate: r.latestEntryDate,
          updatedAt: r.updatedAt,
          reasonSummary: redactSnippet(r.reason),
          recentEntries: redactSnippet(r.entriesText, true)
        };
        if (!out.reasonSummary) delete out.reasonSummary;
        if (!out.recentEntries) delete out.recentEntries;
        if (!out.targetSummary) delete out.targetSummary;
        if (!out.examTitle) delete out.examTitle;
        return out;
      });
    case 'search_workspace':
      return rows.map((r) => {
        const kind = str(r.kind);
        if (kind === 'student') return { kind, studentId: r.studentId || r.entityId, snippet: str(r.snippet), hint: str(r.hint) };
        if (kind === 'class') return { kind, classId: r.classId || r.entityId, grade: r.grade, snippet: str(r.snippet), hint: str(r.hint) };
        if (kind === 'exam') return { kind, examId: r.examId || r.entityId, examTitle: str(r.title), snippet: str(r.snippet), hint: str(r.hint) };
        if (kind === 'question') return { kind, questionId: r.questionId || r.entityId, title: str(r.title), snippet: str(r.snippet), hint: str(r.hint) };
        if (kind === 'tag') return { kind, tagId: r.tagId || r.entityId, label: str(r.title), snippet: str(r.snippet), hint: str(r.hint) };
        if (kind === 'followup' || kind === 'followup_entry') {
          return { kind, studentId: r.studentId, statusLabel: str(r.stateLabel), snippet: redactSnippet(r.snippet), hint: str(r.hint) };
        }
        if (kind === 'report') return { kind, title: str(r.title), hint: str(r.hint) };
        if (kind === 'import_file') return { kind, snippet: str(r.snippet), hint: str(r.hint) };
        return { kind, hint: str(r.hint) };
      });
    case 'get_operation_history':
      if (rows.some((r) => r.batchId !== undefined || r.kindLabel !== undefined)) {
        return rows.map((r) => ({
          kindLabel: r.kindLabel, stateLabel: r.stateLabel, examTitle: str(r.examName),
          createdAt: r.createdAt, finishedAt: r.finishedAt, issueCount: r.issueCount,
          blockerCount: r.blockerCount, countsSummary: str(r.countsSummary)
        }));
      }
      return rows.map((r) => ({
        typeLabel: r.typeLabel, statusLabel: r.statusLabel, createdAt: r.createdAt,
        dataRevision: r.dataRevision, filterSummary: str(r.filterSummary)
      }));
    default:
      return rows;
  }
}

function projectSummaryForModel(summary: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
  if (!summary) return undefined;
  const out: Record<string, unknown> = { ...summary };
  if (typeof out.examName === 'string' && out.examName) out.examTitle = out.examName;
  if (typeof out.className === 'string' && out.className) out.classTitle = out.className;
  return out;
}

function buildOutcomePayloadForModel(
  host: RunHost,
  run: RunRecord,
  outcome: LocalToolOutcome,
  opts?: { reused?: boolean }
): { payload: Record<string, unknown>; deniedForEgress: boolean } {
  if (!outcome.ok) {
    return {
      deniedForEgress: false,
      payload: {
        tool: outcome.canonicalTool,
        state: outcome.state,
        warnings: outcome.warnings.map((w) => redactForModelText(w, [...run.knownSecrets])).slice(0, 5),
        message:
          outcome.state === 'SCOPE_DENIED'
            ? '查询超出当前已授权的数据范围，未返回任何数据。'
            : outcome.message || '本地查询未成功返回结果',
        dataRevision: run.runRevision
      }
    };
  }

  if (outcome.egressClass === 'LOCAL_ONLY' || outcome.canonicalTool === 'resolve_entities') {
    return { deniedForEgress: false, payload: buildLocalOnlyModelPayload(run, outcome) };
  }

  const extraStudentIds: string[] = [];
  if (typeof outcome.resolvedArgs?.studentId === 'string') extraStudentIds.push(outcome.resolvedArgs.studentId);

  const perm = checkToolEgressPermission(
    outcome.egressClass,
    outcome.localRows,
    outcome.summary,
    run.consent,
    5,
    extraStudentIds
  );

  if (!perm.ok && perm.code !== 'SMALL_GROUP_WITHHELD') {
    run.scopeEgressRestricted = true;
    if (outcome.localEvidenceId) run.store.markLocalOnly(outcome.localEvidenceId);
    host.emitEvent(run, {
      type: 'WARNING',
      code: 'EGRESS_SCOPE_RESTRICTED',
      message: '部分查询结果超出当前出站授权范围，未发送给模型；本地证据卡已保留'
    });
    return {
      deniedForEgress: true,
      payload: {
        state: 'SCOPE_DENIED',
        message:
          perm.code === 'CATEGORY_DENIED' && outcome.egressClass === 'INDIVIDUAL_DETAIL'
            ? '当前授权仅允许班级聚合，未向模型发送个人成绩明细'
            : '该结果包含未获外发授权的数据类别，已在本地生成证据卡，未发送给模型。'
      }
    };
  }

  const smallGroupFiltered = Boolean(perm.smallGroupFiltered || perm.code === 'SMALL_GROUP_WITHHELD');
  const rowsToSend = perm.allowedRows || outcome.localRows;
  const allowedIndices = perm.allowedIndices;

  if (smallGroupFiltered && rowsToSend.length === 0) {
    return {
      deniedForEgress: false,
      payload: {
        tool: outcome.canonicalTool,
        state: 'NO_DATA',
        rows: [],
        warnings: ['部分小样本群体因隐私最小规模未外发具体统计'],
        note: '小样本群体因隐私最小规模保护未外发',
        dataRevision: run.runRevision
      }
    };
  }

  let sanitizedRows: Record<string, unknown>[];
  let summaryOut: Record<string, unknown> | undefined;
  try {
    sanitizedRows = sanitizeOutboundRows(
      projectRowsForModel(outcome.canonicalTool, rowsToSend, [...run.knownSecrets, ...run.studentIdentifiers]),
      outcome.egressClass,
      run.aliases,
      [...run.knownSecrets]
    ) as Record<string, unknown>[];
    summaryOut = outcome.summary
      ? sanitizeOutboundSummary(projectSummaryForModel(outcome.summary), run.aliases, [...run.knownSecrets], {
          dropCounts: smallGroupFiltered
        })
      : undefined;
  } catch (err) {
    if (err instanceof AppError && err.code === 'EXTERNAL_DATA_BLOCKED') {
      run.scopeEgressRestricted = true;
      if (outcome.localEvidenceId) run.store.markLocalOnly(outcome.localEvidenceId);
      host.emitEvent(run, {
        type: 'WARNING',
        code: 'EXTERNAL_DATA_BLOCKED',
        message: '出站脱敏网关拦截了一次潜在标识泄露风险，结果仅保留在本地证据卡'
      });
      return {
        deniedForEgress: true,
        payload: {
          state: 'SCOPE_DENIED',
          message: '该结果包含未获外发授权的数据类别，已在本地生成证据卡，未发送给模型。'
        }
      };
    }
    throw err;
  }

  const rowFactRefs = outcome.rowFactRefs || [];
  const refs: string[] = [];
  if (Array.isArray(allowedIndices)) {
    for (const idx of allowedIndices) {
      if (rowFactRefs[idx]) refs.push(rowFactRefs[idx]);
    }
  } else {
    refs.push(...rowFactRefs.slice(0, 80));
  }
  if (summaryOut && outcome.summaryFactRef && refs.length < 100) refs.push(outcome.summaryFactRef);
  const modelFactRefs = [...new Set(refs)].slice(0, 100);

  const warningsOut = outcome.warnings.map((w) => redactForModelText(w, [...run.knownSecrets])).filter(Boolean).slice(0, 20);
  if (smallGroupFiltered) warningsOut.push('部分小样本群体因隐私最小规模未外发');

  const scopeSummaryText = [
    outcome.resolvedArgs?.subjectCode ? `科目 ${outcome.resolvedArgs.subjectCode}` : '',
    `返回记录 ${sanitizedRows.length} 条`,
    `数据版本 ${run.runRevision}`
  ]
    .filter(Boolean)
    .join('；');

  const payload: Record<string, unknown> = {
    tool: outcome.canonicalTool,
    state: outcome.state,
    rows: sanitizedRows,
    factRefs: modelFactRefs,
    evidenceId: outcome.modelEvId,
    warnings: warningsOut,
    scopeSummary: scopeSummaryText,
    dataRevision: run.runRevision,
    metricVersion: outcome.metricVersion || METRIC_VERSION,
    truncated: outcome.truncated,
    ...(!smallGroupFiltered ? { totalCount: outcome.totalCount } : {}),
    ...(summaryOut ? { summary: summaryOut } : {}),
    ...(opts?.reused ? { note: '相同参数重复查询，已复用首次查询的本地结果' } : {})
  };

  // Final defense-in-depth check over the entire outbound tool payload before handing to provider.
  const serialized = JSON.stringify(payload);
  for (const secret of run.knownSecrets) {
    if (secret && secret.length >= 2 && serialized.includes(secret)) {
      if (outcome.localEvidenceId) run.store.markLocalOnly(outcome.localEvidenceId);
      run.scopeEgressRestricted = true;
      return {
        deniedForEgress: true,
        payload: {
          state: 'SCOPE_DENIED',
          message: '该结果包含未获外发授权的数据类别，已在本地生成证据卡，未发送给模型。'
        }
      };
    }
  }

  if (outcome.localEvidenceId) run.store.markOutboundEvidence(outcome.localEvidenceId);
  return { payload, deniedForEgress: false };
}

export interface ModelToolHandleResult {
  outboundPayload: Record<string, unknown>;
  canonicalTool: string;
  illegalTool?: boolean;
  invalidArgs?: boolean;
  terminateLoop?: boolean;
  stale?: boolean;
  outcome?: LocalToolOutcome;
}

export async function handleModelToolCall(
  host: RunHost,
  run: RunRecord,
  rawToolName: string,
  rawArgs: unknown,
  callId: string
): Promise<ModelToolHandleResult> {
  const canonical = normalizeToolName(rawToolName);

  if (!canonical || !isKnownReadTool(canonical, true)) {
    host.emitEvent(run, {
      type: 'WARNING',
      code: 'TOOL_NOT_ALLOWED',
      message: '模型请求调用了非白名单工具，已在本地拒绝执行'
    });
    return {
      canonicalTool: canonical || String(rawToolName || '').slice(0, 40),
      illegalTool: true,
      invalidArgs: true,
      outboundPayload: {
        state: 'INVALID_ARGS',
        error: 'TOOL_NOT_ALLOWED',
        message: '工具不在只读白名单内'
      }
    };
  }

  if (run.totalToolCalls >= MAX_TOOL_CALLS) {
    return {
      canonicalTool: canonical,
      terminateLoop: true,
      outboundPayload: {
        state: 'INVALID_ARGS',
        message: `已达到单次运行最大工具调用次数（${MAX_TOOL_CALLS}），未执行该查询，请基于已有结果作答。`
      }
    };
  }

  const validated = validateToolArgs(canonical, rawArgs);
  if (!validated.ok) {
    return {
      canonicalTool: canonical,
      invalidArgs: true,
      outcome: makeBaseOutcome(run, canonical, callId, {
        state: 'INVALID_ARGS',
        message: validated.error,
        warnings: [validated.error]
      }),
      outboundPayload: {
        tool: canonical,
        state: 'INVALID_ARGS',
        message: validated.error
      }
    };
  }

  // Local interception of get_evidence_details (never calls bridge, never crosses run).
  if (canonical === 'get_evidence_details') {
    const ids = (validated.data.evidenceIds as string[]) || [];
    const localIds: string[] = [];
    const modelIds: string[] = [];
    let ignored = 0;
    for (const eid of ids) {
      const lid = run.store.modelEvToLocal.get(eid) || (run.store.localEvidenceIds.has(eid) ? eid : undefined);
      if (lid && run.store.getMeta(lid) && !localIds.includes(lid)) {
        localIds.push(lid);
        const modelId = eid.startsWith('ev_') && run.store.modelEvToLocal.has(eid) ? eid : run.store.getMeta(lid)!.modelEvId;
        modelIds.push(modelId);
      } else {
        ignored++;
      }
    }
    if (localIds.length === 0) {
      return {
        canonicalTool: canonical,
        outboundPayload: {
          tool: canonical,
          state: 'NO_DATA',
          rows: [],
          warnings: ['未找到属于本次运行的指定证据（已拒绝跨会话证据访问）'],
          message: '未找到属于本次运行的指定证据。'
        }
      };
    }
    const metas = localIds.map((id) => run.store.getMeta(id)!);
    const combinedRows = metas.flatMap((m) => m.rows);
    const hasIndividual = metas.some((m) => m.egressClass === 'INDIVIDUAL_DETAIL');
    const egressClass = hasIndividual ? 'INDIVIDUAL_DETAIL' : 'AGGREGATE';
    const perm = checkToolEgressPermission(egressClass, combinedRows, undefined, run.consent, 5);
    if (!perm.ok) {
      run.scopeEgressRestricted = true;
      return {
        canonicalTool: canonical,
        outboundPayload: {
          state: 'SCOPE_DENIED',
          message: '证据内容超出当前出站授权类别，未发送给模型（本地证据卡仍可查看）。'
        }
      };
    }
    try {
      const rows = sanitizeOutboundRows(
        perm.allowedRows || combinedRows,
        egressClass,
        run.aliases,
        [...run.knownSecrets]
      ) as Record<string, unknown>[];
      const factRefs = metas.flatMap((m) => m.rowFactRefs.slice(0, 20)).slice(0, 80);
      return {
        canonicalTool: canonical,
        outboundPayload: {
          tool: canonical,
          state: 'OK',
          evidenceIds: modelIds,
          rows,
          factRefs,
          warnings: ignored > 0 ? [`有 ${ignored} 个证据 ID 不属于本次运行，已忽略`] : [],
          dataRevision: run.runRevision
        }
      };
    } catch {
      return {
        canonicalTool: canonical,
        outboundPayload: { state: 'SCOPE_DENIED', message: '证据内容未通过出站脱敏检查，未外发。' }
      };
    }
  }

  const resolved = resolveModelArgsForBridge(run, canonical, validated.data);
  if (!resolved.ok) {
    return {
      canonicalTool: canonical,
      invalidArgs: true,
      outboundPayload: {
        tool: canonical,
        state: 'INVALID_ARGS',
        message: resolved.message
      }
    };
  }

  if (
    canonical === 'compare_exams' &&
    resolved.args.baselineId === resolved.args.currentId
  ) {
    return {
      canonicalTool: canonical,
      outboundPayload: {
        tool: canonical,
        state: 'INVALID_ARGS',
        warnings: ['基线考试与当前考试不能相同'],
        message: '解析后基线考试与当前考试相同（INVALID_ARGS），请选择不同的两次考试进行比较。'
      }
    };
  }

  const fp = `${canonical}|${stableStringify(resolved.args)}`;

  if (run.blockedFingerprints.has(fp)) {
    return {
      canonicalTool: canonical,
      outboundPayload: {
        state: 'SCOPE_DENIED',
        message: '相同参数的结果此前已因未获外发授权被拦截，本地证据卡已生成，请勿重复请求相同查询。'
      }
    };
  }

  const prevCount = run.fingerprintCounts.get(fp) || 0;
  if (prevCount >= 2) {
    const warned = run.duplicateWarned || (run.duplicateWarned = new Set<string>());
    if (!warned.has(`loop:${fp}`)) {
      warned.add(`loop:${fp}`);
      host.emitEvent(run, {
        type: 'WARNING',
        code: 'DUPLICATE_TOOL_LOOP',
        message: '同一查询已连续重复，已沿用已有结果并停止重复读取'
      });
    }
    return {
      canonicalTool: canonical,
      terminateLoop: true,
      outcome: run.fingerprintResults.get(fp),
      outboundPayload: {
        state: 'STOPPED_DUPLICATE_LOOP',
        message: '相同工具与参数的调用已连续重复，系统已终止工具循环；请直接使用本地已核实事实汇总作答。'
      }
    };
  }

  if (prevCount === 1) {
    const cached = run.fingerprintResults.get(fp);
    run.fingerprintCounts.set(fp, 2);
    if (cached) {
      const warned = run.duplicateWarned || (run.duplicateWarned = new Set<string>());
      if (!warned.has(`dup:${fp}`)) {
        warned.add(`dup:${fp}`);
        host.emitEvent(run, {
          type: 'WARNING',
          code: 'DUPLICATE_TOOL_CALL',
          message: '相同查询已自动复用首次结果，未重复读取数据库'
        });
      }
      const { payload } = buildOutcomePayloadForModel(host, run, cached, { reused: true });
      return {
        canonicalTool: canonical,
        outcome: cached,
        outboundPayload: payload
      };
    }
  }

  const outcome = await executeResolvedToolQuery(host, run, canonical, resolved.args, callId, { fingerprint: fp });
  run.fingerprintCounts.set(fp, Math.max(1, prevCount + 1));
  if (outcome.executedOnBridge || !run.fingerprintResults.has(fp)) {
    run.fingerprintResults.set(fp, outcome);
  }

  if (outcome.cancelled) {
    return { canonicalTool: canonical, outcome, outboundPayload: { state: 'CANCELLED', message: '运行已取消' } };
  }
  if (outcome.stale) {
    return {
      canonicalTool: canonical,
      stale: true,
      outcome,
      outboundPayload: { state: 'STALE_REVISION', message: '数据版本已变化，本次分析停止' }
    };
  }

  const { payload, deniedForEgress } = buildOutcomePayloadForModel(host, run, outcome);
  if (deniedForEgress) {
    run.blockedFingerprints.add(fp);
  }

  return {
    canonicalTool: canonical,
    ...(deniedForEgress ? { invalidArgs: false } : {}),
    outcome,
    outboundPayload: payload
  };
}

function scopeNarrativeBlock(run: RunRecord, localMode: boolean): AnswerBlock {
  const nameOf = (id?: string) => (id ? run.idToEntity.get(id)?.label || undefined : undefined);
  const parts: string[] = [];
  const stuName = nameOf(run.targetStudentId);
  const clsName = nameOf(run.targetClassId);
  const examName = nameOf(run.targetExamId);
  parts.push(`数据版本 ${run.runRevision}`);
  if (stuName || run.targetStudentId) parts.push(`当前学生：${stuName || '已绑定目标学生'}`);
  if (clsName || run.targetClassId) parts.push(`班级：${clsName || '已绑定班级'}`);
  if (examName || run.targetExamId) parts.push(`当前考试：${examName || '已绑定考试'}`);
  if (run.subjectCode) parts.push(`科目：${SUBJECT_DISPLAY_NAMES[run.subjectCode] || run.subjectCode}`);
  if (run.scopeNotes.length) parts.push(run.scopeNotes.join('；'));
  return {
    type: 'narrative',
    title: localMode ? '本地确定性查询范围说明（未联网）' : '本次查询范围与对象说明',
    content: parts.join('。') + '。',
    factRefs: [],
    verification: 'VERIFIED'
  };
}

function limitationBlock(content: string, title = '结果限制说明', verification: 'VERIFIED' | 'UNVERIFIED' = 'VERIFIED'): AnswerBlock {
  return { type: 'limitation', title, content, verification, factRefs: [] };
}

async function finishStaleRun(host: RunHost, run: RunRecord): Promise<AIResult> {
  const localTables = run.store.localFactBlocks.map((x) => x.block).slice(0, 10);
  return host.finishRun(
    run,
    {
      status: 'PARTIAL',
      answerBlocks: [
        limitationBlock(
          '分析期间数据已更新，为避免混用不同版本统计，本次结果已停止。请重新提问以获取最新一致结果。',
          '数据版本已更新（STALE_REVISION）',
          'VERIFIED'
        ),
        ...localTables
      ],
      evidenceCards: run.store.cards,
      limitationCodes: ['STALE_REVISION'],
      errorCode: 'STALE_REVISION',
      errorMessage: '分析期间数据已更新，为避免混用不同版本统计，本次结果已停止。请重新提问以获取最新一致结果。',
      source: run.request.providerProfileId === 'local-deterministic' ? 'LOCAL_DETERMINISTIC' : 'MODEL'
    },
    { skipBlocksEmit: false }
  );
}

export async function runModelOrchestration(
  host: RunHost,
  run: RunRecord,
  profile: ModelProfile
): Promise<void> {
  const apiKey = await host.getApiKey(profile.id);
  if (run.cancelled || run.doneSent || host.disabled) {
    if (run.cancelled && !run.doneSent) await host.cancelRunInternal(run);
    return;
  }

  const contextObj = buildModelContextObject(run);

  let questionTextForModel: string;
  if (run.consent?.categories.includes('QUESTION_TEXT')) {
    try {
      questionTextForModel = sanitizeQuestionForEgress(run.request.userText, [...run.studentIdentifiers]);
      run.questionTextApproved = true;
    } catch {
      questionTextForModel = '请根据当前匿名范围上下文理解教师问题并给出基于证据的回答（原始问题文本未通过出站脱敏，已省略）。';
    }
  } else {
    questionTextForModel = '请根据当前匿名范围上下文，使用只读工具查询真实学情数据并给出基于证据的回答（教师原始问题文本未获外发类别授权已省略）。';
  }

  const systemContent = buildModelSystemPrompt({
    nativeTools: Boolean(profile.allowTools),
    allowTools: Boolean(profile.allowTools),
    ...(profile.allowTools ? {} : { toolSchemasJson: JSON.stringify(getModelToolDefinitions()) })
  });

  const messages: Array<Record<string, any>> = [
    { role: 'system', content: systemContent },
    { role: 'user', content: buildModelUserPrompt(run, questionTextForModel, contextObj) }
  ];

  let answerCorrections = 0;
  let consecutiveInvalidArgs = 0;
  let consecutiveIllegalTools = 0;

  for (let round = 1; round <= MAX_TOOL_ROUNDS; round++) {
    if (run.cancelled || run.doneSent || host.disabled) {
      if (run.cancelled && !run.doneSent) await host.cancelRunInternal(run);
      return;
    }

    run.toolRounds = round;
    if (round === 1 || run.state !== 'PLANNING') host.setState(run, 'PLANNING');

    let modelRes: Awaited<ReturnType<typeof requestChatCompletion>>;
    try {
      modelRes = await requestChatCompletion(
        profile,
        {
          messages,
          ...(profile.allowTools ? { tools: getModelOpenAiToolSpecs() } : {})
        },
        {
          fetchImpl: host.deps.fetchImpl,
          ...(apiKey ? { apiKey } : {}),
          signal: run.abortController.signal,
          onBeforeFetch: () => host.checkAndConsumeBudget(profile)
        }
      );
    } catch (err) {
      if (run.doneSent) return;
      if (run.cancelled || host.disabled || errorCodeOf(err) === 'CANCELLED') {
        await host.cancelRunInternal(run);
        return;
      }
      const code = errorCodeOf(err) || 'IO_ERROR';
      const errObj = err instanceof AppError ? err : null;
      const retryable = errObj ? errObj.retryable : code === 'IO_ERROR' || code === 'MODEL_TIMEOUT';
      const safeMsg =
        errObj?.message || '模型服务调用失败，非 AI 业务功能不受影响';

      if (code === 'LIMIT_EXCEEDED') {
        const localTables = run.store.localFactBlocks.map((x) => x.block);
        await host.finishRun(run, {
          status: 'PARTIAL',
          answerBlocks: [
            ...localTables,
            limitationBlock(
              '已达到为该模型配置的调用次数预算上限，后续模型请求已在本地拦截且未发起网络请求。上方（如有）为已查询到的本地已核实事实，请调整预算配置或改用本地助手。',
              '模型调用预算已达上限（LIMIT_EXCEEDED）',
              'VERIFIED'
            )
          ],
          evidenceCards: run.store.cards,
          limitationCodes: ['LIMIT_EXCEEDED'],
          errorCode: 'LIMIT_EXCEEDED',
          errorMessage: safeMsg,
          source: 'MODEL'
        });
        return;
      }

      const localTables = run.store.localFactBlocks.map((x) => x.block).slice(0, 5);
      let contextTables: AnswerBlock[] = localTables;
      try {
        contextTables = await collectContextVerifiedBlocks(host, run, { maxBlocks: 2 });
      } catch {
        contextTables = localTables;
      }
      await host.finishRun(run, {
        status: run.store.outboundEvidenceIds.size > 0 && code !== 'MODEL_NOT_CONFIGURED' ? 'PARTIAL' : 'FAILED',
        answerBlocks: buildModelServiceFallbackBlocks(
          run,
          contextTables,
          code === 'MODEL_TIMEOUT'
            ? '模型响应超时（MODEL_TIMEOUT），未能获得模型完整解释；以上为本工作区本地真实查询得到的已核查事实（如有）。可稍后重试、更换模型或改用本地检索助手。'
            : `${safeMsg}（错误代码：${code}）；以上为本工作区本地真实查询得到的已核查事实（如有）。非 AI 业务功能不受影响。`,
          '模型服务未能完成回答，已提供本地检索结果'
        ),
        evidenceCards: run.store.cards,
        limitationCodes: [code],
        errorCode: code,
        errorMessage: safeMsg,
        source: 'MODEL'
      });
      void retryable;
      return;
    }

    if (modelRes.usage && (typeof modelRes.usage.promptTokens === 'number' || typeof modelRes.usage.completionTokens === 'number')) {
      if (!run.tokenUsage) run.tokenUsage = { promptTokens: 0, completionTokens: 0 };
      run.tokenUsage.promptTokens += Number(modelRes.usage.promptTokens || 0);
      run.tokenUsage.completionTokens += Number(modelRes.usage.completionTokens || 0);
    }

    if (run.cancelled || run.doneSent) {
      if (run.cancelled && !run.doneSent) await host.cancelRunInternal(run);
      return;
    }
    if (host.disabled) {
      await host.cancelRunInternal(run);
      return;
    }

    const nativeCalls = profile.allowTools ? modelRes.toolCalls : [];
    let planCalls: Array<{ tool: string; args: unknown }> = [];
    let planObjFound = false;
    if (nativeCalls.length === 0 && modelRes.content.trim()) {
      try {
        const parsed = extractJsonFromText(modelRes.content);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          const p = parsed as Record<string, unknown>;
          if (p.intent === 'QUERY' && Array.isArray(p.calls)) {
            planObjFound = true;
            planCalls = p.calls.map((c: any) => ({
              tool: c && typeof c === 'object' ? String(c.tool ?? c.name ?? '') : '',
              args: c && typeof c === 'object' ? (c.args !== undefined ? c.args : (c.arguments ?? {})) : undefined
            }));
          }
        }
      } catch {
        // not a JSON plan
      }
    }

    if (nativeCalls.length > 0 || planObjFound) {
      const isNative = nativeCalls.length > 0;
      if (isNative) {
        const safeHistory = redactAssistantHistoryForEgress(
          modelRes.content || '',
          nativeCalls,
          modelRes.rawToolCalls,
          [...run.knownSecrets, ...run.studentIdentifiers]
        );
        messages.push({
          role: 'assistant',
          content: safeHistory.content,
          tool_calls: safeHistory.tool_calls
        });
      }

      const planResultsForUser: Array<Record<string, unknown>> = [];
      let stopLoopByDuplicateOrLimit = false;
      let staleHit = false;

      const totalNative = isNative ? nativeCalls.length : 0;
      const iterateCount = isNative ? totalNative : planCalls.length;

      for (let idx = 0; idx < iterateCount; idx++) {
        if (run.cancelled || run.doneSent) break;

        if (stopLoopByDuplicateOrLimit || run.totalToolCalls >= MAX_TOOL_CALLS || consecutiveInvalidArgs >= 3 || consecutiveIllegalTools >= 2) {
          const skipPayload = {
            state: 'INVALID_ARGS',
            message: '已达到工具调用限制或系统终止了工具循环，本次调用未执行。'
          };
          if (isNative) {
            messages.push({
              role: 'tool',
              tool_call_id: nativeCalls[idx].id,
              name: nativeCalls[idx].name,
              content: JSON.stringify(skipPayload)
            });
          }
          continue;
        }

        run.totalToolCalls += 1;
        const tc = isNative ? nativeCalls[idx] : null;
        const toolName = isNative ? tc!.name : planCalls[idx].tool;
        const rawArgs = isNative ? tc!.parsedArgs ?? (tc!.parseError ? { __invalidJsonArgs: true } : undefined) : planCalls[idx].args;
        const callId = isNative ? tc!.id : `plan_${round}_${idx + 1}`;

        host.emitEvent(run, {
          type: 'TOOL_PROGRESS',
          tool: normalizeToolName(toolName) || String(toolName || 'unknown').slice(0, 32),
          callIndex: run.totalToolCalls,
          state: 'PLANNED',
          message: '模型请求调用工具，正在进行白名单与参数校验'
        });

        const handled = await handleModelToolCall(host, run, toolName, rawArgs, callId);

        if (isNative) {
          messages.push({
            role: 'tool',
            tool_call_id: tc!.id,
            name: tc!.name,
            content: JSON.stringify(handled.outboundPayload)
          });
        } else {
          planResultsForUser.push({
            tool: handled.canonicalTool,
            result: handled.outboundPayload
          });
        }

        if (handled.stale) {
          staleHit = true;
          // Fill remaining native tool_call responses so API protocol stays well-formed (without executing them).
          if (isNative) {
            for (let j = idx + 1; j < nativeCalls.length; j++) {
              messages.push({
                role: 'tool',
                tool_call_id: nativeCalls[j].id,
                name: nativeCalls[j].name,
                content: JSON.stringify({ state: 'STALE_REVISION', message: '数据版本已变化，未继续执行后续工具' })
              });
            }
          }
          break;
        }

        if (handled.illegalTool) {
          consecutiveIllegalTools++;
          consecutiveInvalidArgs = 0;
        } else {
          consecutiveIllegalTools = 0;
          if (handled.invalidArgs) consecutiveInvalidArgs++;
          else consecutiveInvalidArgs = 0;
        }

        if (handled.terminateLoop) stopLoopByDuplicateOrLimit = true;
      }

      if (run.cancelled || run.doneSent) {
        if (run.cancelled && !run.doneSent) await host.cancelRunInternal(run);
        return;
      }
      if (staleHit) {
        await finishStaleRun(host, run);
        return;
      }
      if (consecutiveInvalidArgs >= 3) {
        await host.finishRun(run, {
          status: run.store.cards.length > 0 ? 'PARTIAL' : 'FAILED',
          answerBlocks: [
            ...run.store.localFactBlocks.map((x) => x.block),
            limitationBlock('模型连续多次输出不合法的工具参数或结构（MODEL_PROTOCOL_ERROR），已停止模型调用。请以本地已核实事实或重新提问为准。', '工具参数协议错误')
          ],
          evidenceCards: run.store.cards,
          limitationCodes: ['MODEL_PROTOCOL_ERROR', 'MODEL_ANSWER_UNVERIFIED'],
          errorCode: 'MODEL_PROTOCOL_ERROR',
          errorMessage: '模型连续多次返回无效工具参数或 JSON 参数解析失败，已停止调用',
          source: 'MODEL'
        });
        return;
      }
      if (consecutiveIllegalTools >= 2 || stopLoopByDuplicateOrLimit) {
        const code = consecutiveIllegalTools >= 2 ? 'TOOL_NOT_ALLOWED' : 'TOOL_LOOP_LIMIT';
        const fallbackBlocks: AnswerBlock[] = [
          ...run.store.localFactBlocks.map((x) => x.block),
          limitationBlock(
            consecutiveIllegalTools >= 2
              ? '模型连续尝试调用只读白名单之外的工具，已被安全策略拦截并终止模型规划（未执行任何写入、SQL 或非法工具）。上方为本地已核实事实（如有）。'
              : '模型重复或超限的工具调用已被本地限制策略终止（未超出最大轮数、总调用数与单次工具条数上限）。请以本地已核实事实表为准。',
            '已终止异常工具调用并安全降级',
            'VERIFIED'
          )
        ];
        await host.finishRun(run, {
          status: 'PARTIAL',
          answerBlocks: fallbackBlocks,
          evidenceCards: run.store.cards,
          limitationCodes: [code, 'MODEL_ANSWER_UNVERIFIED'],
          source: 'MODEL'
        });
        return;
      }

      if (!isNative) {
        messages.push({
          role: 'user',
          content: `以下是工具执行的 JSON 结果：\n${JSON.stringify(planResultsForUser)}\n请基于以上真实工具结果继续：如需补充查询可再次输出 {"intent":"QUERY","calls":[...]}，可以作答时直接输出中文回答正文或 {"answer":"..."}。`
        });
      }
      continue;
    }

    // 模型最终回答（纯文本、{"answer":...} 或 claims JSON 均走同一套证据与数值核验，不再按“是否调用过工具”路由）。
    host.setState(run, 'INTERPRETING');
    host.setState(run, 'VALIDATING_ANSWER');

    const validation = validateModelFinalAnswer(run, modelRes.content);
    if ((validation.hadFabrication || validation.rejected.length > 0) && answerCorrections < 1 && round < MAX_TOOL_ROUNDS) {
      answerCorrections++;
      messages.push({
        role: 'assistant',
        content: redactText(modelRes.content || '', [...run.knownSecrets, ...run.studentIdentifiers, ...run.aliases.allRealIds()])
      });
      messages.push({ role: 'user', content: buildModelCorrectionPrompt(validation) });
      continue;
    }

    if (!validation.hadFabrication && validation.rejected.length === 0 && validation.blocks.length > 0) {
      await finishValidatedModelRun(host, run, validation);
      return;
    }

    let contextTables: AnswerBlock[] = [];
    try {
      contextTables = await collectContextVerifiedBlocks(host, run, { maxBlocks: 2 });
    } catch {
      contextTables = [];
    }
    await finishUnverifiedModelRun(host, run, validation, contextTables);
    return;
  }

  // Round limit exhausted.
  if (run.cancelled || run.doneSent) {
    if (run.cancelled && !run.doneSent) await host.cancelRunInternal(run);
    return;
  }
  let roundContextTables: AnswerBlock[] = [];
  try {
    roundContextTables = await collectContextVerifiedBlocks(host, run, { maxBlocks: 2 });
  } catch {
    roundContextTables = [];
  }
  await host.finishRun(run, {
    status: 'PARTIAL',
    answerBlocks: [
      ...run.store.localFactBlocks.map((x) => x.block).slice(0, 3),
      ...roundContextTables.filter((b) => !run.store.localFactBlocks.some((x) => x.block === b)),
      limitationBlock(
        `模型在最多 ${MAX_TOOL_ROUNDS} 轮内未能形成通过核验的最终回答，已停止继续请求模型。上方为本地真实查询得到的已核查事实（如有），请重新提问或改用本地检索助手。`,
        '工具轮数上限已触发，安全降级'
      )
    ],
    evidenceCards: run.store.cards,
    limitationCodes: ['TOOL_LIMIT_REACHED', 'MODEL_ANSWER_UNVERIFIED'],
    source: 'MODEL'
  });
}

async function resolveStudentClassId(
  host: RunHost,
  run: RunRecord,
  studentId: string | undefined
): Promise<string | undefined> {
  if (run.frozenContext.classId) return run.frozenContext.classId;
  if (run.targetClassId) return run.targetClassId;
  if (!studentId) return undefined;
  const extra = run.idToEntity.get(studentId)?.extra;
  if (extra) {
    for (const k of ['classId', 'currentClassId', 'class_id']) {
      if (typeof extra[k] === 'string' && extra[k]) return extra[k] as string;
    }
  }
  try {
    const profileOutcome = await executeResolvedToolQuery(host, run, 'get_student_profile', { studentId }, `local_cls_${Date.now()}`, {
      localMode: true
    });
    for (const r of profileOutcome.localRows) {
      if (typeof r.historicalClassId === 'string' && r.historicalClassId) return r.historicalClassId;
      if (typeof r.classId === 'string' && r.classId) return r.classId;
    }
  } catch {
    // ignore lookup failure
  }
  return undefined;
}

export async function runLocalDeterministicCore(host: RunHost, run: RunRecord): Promise<LocalPlanResult> {
  const text = run.request.userText.trim();
  let localSeq = 0;
  let catalogCache: LocalExamInfo[] | null = null;

  const callLocal = async (tool: string, args: Record<string, unknown>) => {
    localSeq += 1;
    host.emitEvent(run, {
      type: 'TOOL_PROGRESS',
      tool,
      callIndex: localSeq,
      state: 'RUNNING',
      message: `本地检索助手正在调用只读工具 ${tool}`
    });
    const out = await executeResolvedToolQuery(host, run, tool, args, `local_${localSeq}`, { localMode: true });
    host.emitEvent(run, {
      type: 'TOOL_PROGRESS',
      tool,
      callIndex: localSeq,
      state: out.state,
      message: `本地只读工具 ${tool} 完成（${out.state}）`
    });
    return out;
  };

  const getCatalog = async (): Promise<LocalExamInfo[]> => {
    if (catalogCache) return catalogCache;
    const out = await callLocal('get_exam_catalog', {});
    const list: LocalExamInfo[] = [];
    for (const r of out.localRows) {
      const id = String(r.examId ?? r.id ?? '');
      if (!id) continue;
      const name = String(r.name ?? r.examName ?? id);
      const examDate = String(r.examDate ?? r.exam_date ?? '');
      const subjectCodes = Array.isArray(r.subjectCodes) ? (r.subjectCodes as unknown[]).filter((x): x is string => typeof x === 'string') : undefined;
      list.push({
        id, name, examDate,
        ...(typeof r.examType === 'string' ? { examType: r.examType } : {}),
        ...(typeof r.status === 'string' ? { status: r.status } : {}),
        ...(subjectCodes ? { subjectCodes } : {}),
        ...(typeof r.participantCount === 'number' ? { participantCount: r.participantCount } : {})
      });
      run.idToEntity.set(id, { kind: 'exam', id, label: name, extra: { examDate } });
    }
    list.sort((a, b) => a.examDate.localeCompare(b.examDate) || a.id.localeCompare(b.id));
    catalogCache = list;
    return list;
  };

  const resolveCurrentAndBaseline = async (): Promise<{
    currentId?: string;
    baselineId?: string;
    exams: LocalExamInfo[];
  }> => {
    const exams = await getCatalog();
    const anchorId = run.lockedTargetExamId || run.frozenContext.examId || run.targetExamId;
    const resolved = resolveExamFromText(text, exams, {
      ...(anchorId ? { anchorId } : {}),
      subjectHint: explicitSubject || 'history'
    });
    const currentId = resolved.exam?.id || anchorId || (exams.length ? exams[exams.length - 1].id : undefined);
    if (currentId && run.targetExamId !== currentId && resolved.exam) {
      const prevLabel = run.targetExamId ? run.idToEntity.get(run.targetExamId)?.label : undefined;
      run.targetExamId = currentId;
      if (resolved.reason === 'explicit' && prevLabel !== resolved.exam.name) {
        run.scopeNotes.push(`已按问题匹配考试：${resolved.exam.name}`);
      }
    }
    const subjectOk = (e: LocalExamInfo) => !explicitSubject || !e.subjectCodes || !e.subjectCodes.length || e.subjectCodes.includes(explicitSubject);
    const curExam = currentId ? exams.find((e) => e.id === currentId) : undefined;
    let baselineId: string | undefined = run.frozenContext.baselineExamId;
    if (baselineId && (baselineId === currentId || !subjectOk(exams.find((e) => e.id === baselineId) || { id: '', name: '', examDate: '' }))) {
      baselineId = undefined;
    }
    if (baselineId && curExam) {
      const baseExam = exams.find((e) => e.id === baselineId);
      if (baseExam && baseExam.examDate >= curExam.examDate) baselineId = undefined;
    }
    if (!baselineId && currentId) {
      if (curExam) {
        const before = exams.filter((e) => e.id !== currentId && e.examDate < curExam.examDate && subjectOk(e));
        baselineId = before.length ? before[before.length - 1].id : undefined;
      } else if (exams.length > 1) {
        const others = exams.filter((e) => e.id !== currentId && subjectOk(e));
        baselineId = others.length ? others[others.length - 1].id : undefined;
      }
    }
    if (baselineId && currentId && baselineId === currentId) baselineId = undefined;
    return { currentId, baselineId, exams };
  };

  const limitationCodes: string[] = [];
  const wrap = (blocks: AnswerBlock[], status: AIResult['status'], codes: string[] = []): LocalPlanResult => ({
    blocks,
    status,
    limitationCodes: [...new Set([...limitationCodes, ...codes])]
  });

  const targetStudentId = run.targetStudentId || run.frozenContext.studentId;
  const explicitSubject = parseSubjectCodeFromText(text);
  const subjectCode = explicitSubject || run.subjectCode || run.frozenContext.subjectCode;
  const rankScope = parseRankScopeFromText(text) || run.rankScope || 'SCHOOL';

  const handleScopeError = (out: { state: string; stale?: boolean; message?: string }): LocalPlanResult | null => {
    if (out.stale || out.state === 'STALE_REVISION') {
      return wrap(
        [
          limitationBlock(
            '分析期间数据已更新，为避免混用不同版本统计，本次结果已停止。请重新提问以获取最新一致结果。',
            '数据版本已更新（STALE_REVISION）'
          )
        ],
        'PARTIAL',
        ['STALE_REVISION']
      );
    }
    if (out.state === 'SCOPE_DENIED') {
      return wrap(
        [limitationBlock('查询范围超出当前已授权范围，已在本地权限层拒绝，未返回越权数据。', '范围权限受限')],
        'PARTIAL',
        ['SCOPE_DENIED']
      );
    }
    return null;
  };

  const assistantDeps: LocalAssistantDeps = {
    host, run, text, targetStudentId, explicitSubject, subjectCode, rankScope,
    callLocal, getCatalog, resolveCurrentAndBaseline, wrap, handleScopeError
  };

  // 0. New broad local retrieval intents: help/how-to, overview, lists, search, ranking, question analysis,
  // followups, knowledge, reports/imports, AI activity, student dossier.
  const preResult = await handleLocalPreIntents(assistantDeps);
  if (preResult) return preResult;

  // 1. Threshold question-type analysis (e.g. 全班历史选择题低于3分人数)
  if (/(低于|小于)/.test(text) && /(选择题|客观题|题型|题)/.test(text)) {
    const m = text.match(/(?:低于|小于)\s*(\d+(?:\.\d+)?)\s*分?/);
    const threshold = m ? Number(m[1]) : 3;
    const subj = explicitSubject || run.frozenContext.subjectCode || run.subjectCode || 'history';
    const subjLabel = SUBJECT_DISPLAY_NAMES[subj] || subj;
    const classId = await resolveStudentClassId(host, run, targetStudentId);
    if (!classId) {
      return wrap(
        [limitationBlock('未确定要统计的班级范围（classId）。请先在页面选择班级后再查询全班题型阈值统计。', '缺少班级范围')],
        'PARTIAL',
        ['CLASS_REQUIRED']
      );
    }
    const { currentId } = await resolveCurrentAndBaseline();
    if (!currentId) {
      return wrap([limitationBlock('未找到可统计的考试，请先导入并选择考试。', '缺少考试')], 'PARTIAL', ['EXAM_REQUIRED']);
    }
    if (targetStudentId) run.scopeNotes.push('统计范围已从个人切换为全班口径');
    const out = await callLocal('get_question_analysis', {
      examId: currentId,
      subjectCode: subj,
      classId,
      typeCode: 'objective',
      threshold,
      limit: 100
    });
    const scopeErr = handleScopeError(out);
    if (scopeErr) return scopeErr;

    const table = (out.localEvidenceId && host.getFactTableForEvidence(run, out.localEvidenceId)) || null;
    const scopeDesc = `班级：${run.idToEntity.get(classId)?.label || '所选班级'}；考试：${run.idToEntity.get(currentId)?.label || currentId}；科目：${subjLabel}（${subj}）；题型：选择题/客观题（objective）；阈值：低于 ${threshold} 分（严格小于）`;
    const summaryCount = out.summary?.belowCount;
    if (table) {
      const withScope: AnswerBlock = {
        ...table,
        content: `${scopeDesc}。\n${table.content}${out.warnings.length ? `\n口径说明：${out.warnings.join('；')}` : ''}`
      };
      const status = out.state === 'NO_DATA' && summaryCount === undefined ? 'PARTIAL' : 'COMPLETE';
      return wrap([withScope], status, summaryCount === undefined ? ['NO_DATA'] : []);
    }
    return wrap([limitationBlock(`本地查询未返回有效统计（${scopeDesc}）。`, '题型统计无数据')], 'PARTIAL', ['NO_DATA']);
  }

  // 2. City rank or percentile
  if (text.includes('市排名') || text.includes('百分位')) {
    if (!targetStudentId) {
      return wrap(
        [limitationBlock('查询市排名需要明确目标学生，请先在学生详情页打开学生或在问题中写明学生姓名。', '缺少学生对象')],
        'PARTIAL',
        ['STUDENT_REQUIRED']
      );
    }
    const args: Record<string, unknown> = { studentId: targetStudentId };
    const { currentId: cityExamId } = await resolveCurrentAndBaseline();
    if (cityExamId) args.examId = cityExamId;
    const out = await callLocal('get_student_profile', args);
    const scopeErr = handleScopeError(out);
    if (scopeErr) return scopeErr;

    const existingScopes = new Set<string>();
    const cityRanks: Array<{ row: Record<string, unknown>; rankValue: number; validCount: number | null }> = [];
    for (const r of out.localRows) {
      const ranks = Array.isArray(r.ranks) ? (r.ranks as Array<Record<string, unknown>>) : [];
      for (const rk of ranks) {
        const sc = String(rk.scopeType || '');
        if (sc) existingScopes.add(scopeLabel(rk.scopeType));
        if (sc === 'CITY' && typeof rk.rankValue === 'number' && (rk.status === undefined || rk.status === 'VALID')) {
          cityRanks.push({ row: r, rankValue: rk.rankValue, validCount: typeof rk.validCount === 'number' ? rk.validCount : null });
        }
      }
      if (r.scopeType === 'CITY' && typeof r.rank === 'number') {
        existingScopes.add('市排名(CITY)');
        cityRanks.push({ row: r, rankValue: r.rank, validCount: typeof r.validCount === 'number' ? r.validCount : null });
      }
    }
    const stuName = run.idToEntity.get(targetStudentId)?.label || '该生';
    if (cityRanks.length === 0) {
      const scopesText = existingScopes.size ? [...existingScopes].join('、') : '无（暂未查到任何有效排名范围）';
      return wrap(
        [
          limitationBlock(
            `当前数据库中未查到该生的市排名数据，现有排名范围为：${scopesText}（不会用其他范围替代）。`,
            '市排名数据缺失（不用校排名替代）',
            'VERIFIED'
          )
        ],
        'PARTIAL',
        ['CITY_RANK_UNAVAILABLE']
      );
    }

    const wantsPercentile = text.includes('百分位');
    const rowsOut = cityRanks.map((c) => ({
      学生: stuName,
      考试: String(c.row.examName || c.row.examId || ''),
      市排名: c.rankValue,
      参考人数: c.validCount,
      ...(wantsPercentile
        ? { 百分位说明: c.validCount && c.validCount > 0 ? `${Number(((c.rankValue / c.validCount) * 100).toFixed(1))}%（名次/参考人数换算的相对位置）` : '参考总人数未知，无法计算百分位' }
        : {})
    }));
    const unknownN = cityRanks.some((c) => !c.validCount || c.validCount <= 0);
    const cols = ['学生', '考试', '市排名', '参考人数'];
    if (wantsPercentile) cols.push('百分位说明');
    const content = `已查到 ${stuName} 的市排名真实数据 ${cityRanks.length} 条（来自本地证据，不使用校排名替代）。${unknownN ? '注意：部分排名的参考总人数 N 未知，无法计算百分位，不虚构百分位数值。' : wantsPercentile ? '百分位按 名次 / 参考人数 换算相对位置并标明参考人数。' : ''}`;
    return wrap(
      [
        {
          type: 'fact-table',
          title: '市排名已核查事实表',
          verification: 'VERIFIED',
          columns: cols,
          rows: rowsOut,
          content,
          factRefs: out.factRefs.slice(0, 30)
        }
      ],
      'COMPLETE'
    );
  }

  // 3. Knowledge point / mastery
  if (text.includes('知识点') || text.includes('掌握')) {
    const { currentId } = await resolveCurrentAndBaseline();
    const args: Record<string, unknown> = { minItems: 1, minExams: 1 };
    if (subjectCode) args.subjectCode = subjectCode;
    if (currentId) args.examIds = [currentId];
    if (targetStudentId && /他|她|个人|学生/.test(text) && !/全班/.test(text)) args.studentId = targetStudentId;
    const out = await callLocal('get_knowledge_trend', args);
    const scopeErr = handleScopeError(out);
    if (scopeErr) return scopeErr;

    if (out.state === 'NO_DATA' || out.localRows.length === 0) {
      return wrap(
        [
          limitationBlock(
            `当前缺少已确认的知识点标签或有效覆盖样本，无法给出掌握诊断，请先在知识点页确认标签。${out.warnings.length ? `（本地查询说明：${out.warnings.join('；')}）` : ''}`,
            '缺少已确认知识点标签，不做掌握诊断',
            'VERIFIED'
          )
        ],
        'PARTIAL',
        ['KNOWLEDGE_TAGS_MISSING']
      );
    }
    const table = out.localEvidenceId ? host.getFactTableForEvidence(run, out.localEvidenceId) : undefined;
    if (table) return wrap([table], 'COMPLETE');
    return wrap([limitationBlock('知识点查询无可用结果。', '知识点数据不足')], 'PARTIAL', ['NO_DATA']);
  }

  // 4. Absence / data quality / coverage
  if (/缺考|未选考|覆盖|数据质量/.test(text)) {
    const { currentId, exams } = await resolveCurrentAndBaseline();
    if (!currentId) {
      return wrap(
        [limitationBlock('当前没有可用考试，无法查询缺考或数据质量统计，请先导入考试数据。', '缺少考试数据')],
        'PARTIAL',
        ['EXAM_REQUIRED']
      );
    }
    const curExam = exams.find((e) => e.id === currentId);
    const dqSubject = explicitSubject || (curExam?.subjectCodes?.includes('history') ? 'history' : curExam?.subjectCodes?.[0]);
    const args: Record<string, unknown> = { examId: currentId };
    if (dqSubject) args.subjectCode = dqSubject;
    const out = await callLocal('get_data_quality', args);
    const scopeErr = handleScopeError(out);
    if (scopeErr) return scopeErr;
    const table = out.localEvidenceId ? host.getFactTableForEvidence(run, out.localEvidenceId) : undefined;
    const blocks: AnswerBlock[] = [];
    if (table) {
      blocks.push({ ...table, content: `${table.content}${out.warnings.length ? ` 补充：${out.warnings.join('；')}` : ''}` });
    } else {
      blocks.push(limitationBlock('数据质量查询无数据返回。', '数据质量无数据'));
    }
    const classId = run.frozenContext.classId || run.targetClassId;
    const absOut = await callLocal('local_get_absentees', {
      examId: currentId,
      ...(classId ? { classId } : {}),
      ...(dqSubject ? { subjectCode: dqSubject } : {}),
      includeZero: /零分|真\s*0|0\s*分/.test(text)
    });
    const absErr = handleScopeError(absOut);
    if (absErr) return absErr;
    if (absOut.state === 'OK' && absOut.localRows.length > 0) {
      const absRows = absOut.localRows.map((r) => ({
        学生: String(r.studentName || ''),
        班级: String(r.className || ''),
        状态: String(r.statusLabel || r.statusCode || ''),
        科目: String(r.subjectName || ''),
        说明: String(r.note || '')
      }));
      const absSummary = absOut.summary || {};
      blocks.push({
        type: 'fact-table',
        title: '缺考 / 未选考 / 缺失名单（已核查事实表）',
        content: `共 ${absRows.length} 条异常状态记录：缺考 ${Number(absSummary.absentCount ?? 0)} 人、未选考 ${Number(absSummary.notSelectedCount ?? 0)} 人、未扫描/缺失 ${Number(absSummary.notScannedCount ?? 0) + Number(absSummary.missingCount ?? 0)} 人${Number(absSummary.zeroCount ?? 0) ? `、真 0 分 ${Number(absSummary.zeroCount)} 人` : ''}；有效 ${Number(absSummary.validCount ?? 0)} 人。缺考/未选考不当作 0 分，也不参与均分和进步排名。`,
        factRefs: (absOut.rowFactRefs || absOut.factRefs).slice(0, 60),
        verification: 'VERIFIED',
        columns: ['学生', '班级', '状态', '科目', '说明'],
        rows: absRows
      });
    }
    if (blocks.length === 0) {
      return wrap([limitationBlock('数据质量查询无数据返回。', '数据质量无数据')], 'PARTIAL', ['NO_DATA']);
    }
    return wrap(
      blocks,
      out.state === 'NO_DATA' ? 'PARTIAL' : 'COMPLETE',
      out.state === 'NO_DATA' ? ['NO_DATA'] : []
    );
  }

  // Intent classification for compare vs personal
  const hasClassCompareCue = /进步最多|退步最多|进步.*前|前五|前\s*\d+|前[一二两三四五六七八九十]+|全班.*进步|班级.*进步|最近进步|最近退步/.test(text);
  const isPersonalPronoun = /他|她|他的|她的|该生|这位|个人/.test(text);
  const shortRankFollowup = /^(?:那|他的|她的|再看看|继续)?\s*(?:校|班|市|区|省)?(?:排名|名次)呢?[？?]?$/.test(text);
  const classWideCompare =
    (/进步|退步|进退步|排名.*(?:变化|比较)/.test(text) || (/名次/.test(text) && !shortRankFollowup && !isPersonalPronoun)) &&
    (!isPersonalPronoun || hasClassCompareCue) &&
    !shortRankFollowup;

  // 5. Class-wide improvement/decline comparison
  if (classWideCompare) {
    const { currentId: resolvedCurrentId, baselineId: resolvedBaselineId, exams } = await resolveCurrentAndBaseline();
    const mentionedExams = mentionedExamsByStrongName(text, exams);
    let currentId = resolvedCurrentId;
    let baselineId = resolvedBaselineId;
    if (mentionedExams.length >= 2) {
      baselineId = mentionedExams[0].id;
      currentId = mentionedExams[mentionedExams.length - 1].id;
      run.scopeNotes.push(`已按问题匹配比较考试：${mentionedExams[0].name} → ${mentionedExams[mentionedExams.length - 1].name}`);
    }
    if (!baselineId || !currentId || baselineId === currentId) {
      return wrap(
        [
          limitationBlock(
            `至少需要两次考试才能比较进退步，当前可用 ${exams.length} 次（${exams.map((e) => e.name).join('、') || '暂无考试'}）。请先在系统中导入或选择两次不同的考试后再提问。`,
            '考试次数不足，无法比较进退步',
            'VERIFIED'
          )
        ],
        'PARTIAL',
        ['INSUFFICIENT_EXAMS']
      );
    }
    const sortDirection = /退步|下降|下滑/.test(text) ? 'DECLINE' : 'IMPROVEMENT';
    const limit = parseChineseLimit(text, 5, 1, 20);
    const otherSubjectMentioned = /(总分|数学|语文|英语|物理|化学|生物|政治|地理)/.test(text);
    const subj = explicitSubject || (!otherSubjectMentioned && /成绩|得分率|得分|分数/.test(text) ? (run.subjectCode || 'history') : undefined);
    // V2 history rule: comparing history "成绩/得分" defaults to score rate (same-scale, COMPARABLE);
    // raw score differences remain honest CAUTION and are only selected when 原始分/分数 is explicitly asked.
    const historyScoreRateDefault = subj === 'history' && /成绩|得分率|得分/.test(text) && !/原始分/.test(text);
    const metricKey =
      historyScoreRateDefault
        ? 'subject:history:raw:SCORE_RATE'
        : subj && /分数|成绩|得分/.test(text)
          ? `subject:${subj}:raw:POINTS`
          : subj
            ? `subject:${subj}:raw:RANK`
            : /得分率/.test(text)
              ? 'SCORE_RATE'
              : /分数|成绩|得分/.test(text)
                ? 'POINTS'
                : 'RANK';
    const args: Record<string, unknown> = {
      baselineId,
      currentId,
      metricKey,
      populationMode: 'COMMON_STUDENTS',
      sortDirection,
      limit,
      rankingScope: rankScope
    };
    const compareClassId = run.frozenContext.classId || run.targetClassId;
    if (compareClassId) {
      args.classId = compareClassId;
      args.scopeId = compareClassId;
    }
    const out = await callLocal('compare_exams', args);
    const scopeErr = handleScopeError(out);
    if (scopeErr) return scopeErr;

    const table = out.localEvidenceId ? host.getFactTableForEvidence(run, out.localEvidenceId) : undefined;
    const warnText = out.warnings.filter((w) => w).join('；');
    if (table) {
      const enrichedTable: AnswerBlock = {
        ...table,
        content: `${table.content}${warnText ? ` 边界与可比性说明：${warnText}。` : ''}`
      };
      const status = out.state === 'NOT_COMPARABLE' || out.state === 'NO_DATA' ? 'PARTIAL' : 'COMPLETE';
      return wrap([enrichedTable], status, status === 'PARTIAL' ? ['NOT_COMPARABLE'] : []);
    }
    return wrap([limitationBlock('比较查询未返回可展示结果。', '进退步比较无结果')], 'PARTIAL', ['NO_DATA']);
  }

  // 6. Personal student subject/score/rank/trend
  const personalSubjectCue =
    Boolean(explicitSubject) &&
    !/全班|前五|前\s*\d+|进步最多|退步最多/.test(text);
  const personalFollowupCue =
    shortRankFollowup ||
    /^(?:那|再看看|继续)/.test(text) ||
    (isPersonalPronoun && /成绩|分数|数学|语文|英语|排名|名次|趋势|怎么样|如何/.test(text));
  const personalExplicitCue =
    Boolean(targetStudentId) &&
    /成绩|分数|趋势|排名|名次|怎么样|考得/.test(text) &&
    !/全班|前五|进步最多|退步最多/.test(text);

  if (targetStudentId && (personalSubjectCue || personalFollowupCue || personalExplicitCue || (subjectCode && isPersonalPronoun))) {
    const stuName = run.idToEntity.get(targetStudentId)?.label || '目标学生';
    const wantsRank = /排名|名次/.test(text) && !/数学|语文|英语|物理|化学/.test(text);

    if (/趋势/.test(text) && !shortRankFollowup) {
      const subj = explicitSubject || subjectCode;
      const metricKey = subj ? `subject:${subj}:raw:${wantsRank ? 'RANK' : 'POINTS'}` : wantsRank ? 'RANK' : 'POINTS';
      const args: Record<string, unknown> = { studentId: targetStudentId, metricKey };
      if (wantsRank) args.rankScope = rankScope;
      if (run.frozenContext.dateRange) args.dateRange = run.frozenContext.dateRange;
      const out = await callLocal('get_student_trend', args);
      const scopeErr = handleScopeError(out);
      if (scopeErr) return scopeErr;
      const table = out.localEvidenceId ? host.getFactTableForEvidence(run, out.localEvidenceId) : undefined;
      if (table && out.localRows.length > 0) return wrap([{ ...table, content: `查询对象：${stuName}。\n${table.content}` }], 'COMPLETE');
      return wrap([limitationBlock(`${stuName}在所选范围内暂无该指标的有效趋势数据（可能缺考或未导入），未做估算补值。`, '无趋势数据')], 'PARTIAL', ['NO_DATA']);
    }

    const args: Record<string, unknown> = { studentId: targetStudentId };
    const { currentId: personalExamId } = await resolveCurrentAndBaseline();
    const allExamsCue = /(各次|每次|所有|全部|历次|各场|不同考试)/.test(text);
    if (personalExamId && !allExamsCue) args.examId = personalExamId;
    const out = await callLocal('get_student_profile', args);
    const scopeErr = handleScopeError(out);
    if (scopeErr) return scopeErr;

    const subjForFilter = explicitSubject || (subjectCode && !wantsRank ? subjectCode : undefined);
    const enrichedRows: Array<Record<string, unknown>> = out.localRows.map((r) => ({
      ...r,
      studentName: r.studentName || stuName,
      examName: r.examName || (typeof r.examId === 'string' ? run.idToEntity.get(r.examId)?.label : undefined) || r.examDate || '所选考试'
    }));
    let displayRows = enrichedRows;
    if (subjForFilter && !wantsRank) {
      const subjCN = SUBJECT_DISPLAY_NAMES[subjForFilter] || '';
      displayRows = enrichedRows.filter((r) => {
        const sc = typeof r.subjectCode === 'string' ? r.subjectCode : '';
        const mc = String(r.metricCode || '');
        const ml = String(r.metricLabel || '');
        return sc === subjForFilter || mc.includes(subjForFilter) || (subjCN && ml.includes(subjCN));
      });
    }

    if (displayRows.length > 0) {
      const refs = (out.rowFactRefs || out.factRefs).slice(0, Math.min(displayRows.length, 30));
      const table = buildLocalFactTable('get_student_profile', displayRows, { totalCount: displayRows.length }, undefined, refs);
      const examLabel = personalExamId ? run.idToEntity.get(personalExamId)?.label || '所选考试' : '';
      const examHint = personalExamId && !allExamsCue
        ? `\n当前按考试“${examLabel}”筛选；如需查看全部考试，可问“${stuName}的各次历史成绩”。`
        : '';
      const scopeNote = `${stuName}的本地核实成绩与排名如下（仅展示真实查询值）：`;
      const rankNote =
        wantsRank
          ? '\n' +
            displayRows
              .slice(0, 6)
              .map((r) => {
                const ranks = Array.isArray(r.ranks) ? (r.ranks as Array<Record<string, unknown>>) : [];
                const rk = ranks.find((x) => typeof x.rankValue === 'number') || {};
                const rv = rk.rankValue ?? r.rank;
                const scopeTxt = scopeLabel(rk.scopeType || r.rankScope);
                return rv !== undefined && rv !== null ? `${r.examName || '所选考试'}${scopeTxt}为第 ${rv} 名` : '';
              })
              .filter(Boolean)
              .join('；')
          : '';
      return wrap(
        [
          {
            ...table,
            title: `${stuName}的成绩与排名已核查事实表`,
            content: `${scopeNote}\n${table.content}${rankNote ? `\n排名核实：${rankNote}` : ''}${examHint}`
          }
        ],
        'COMPLETE'
      );
    }

    return wrap(
      [
        limitationBlock(
          `未查到${stuName}在所选范围内的相关学科有效成绩事实（可能缺考、未选考或未导入该科成绩），本地不作补值。`,
          '该生相关学科无有效成绩记录',
          'VERIFIED'
        )
      ],
      'PARTIAL',
      ['NO_DATA']
    );
  }

  // 7. Followup / attention signals
  if (text.includes('跟进') || text.includes('关注')) {
    if (/信号|预警/.test(text)) {
      const classId = await resolveStudentClassId(host, run, targetStudentId);
      const { currentId } = await resolveCurrentAndBaseline();
      if (!classId || !currentId) {
        return wrap([limitationBlock('查询关注信号需要先明确班级与考试，请先在页面选择班级和考试。', '缺少班级或考试')], 'PARTIAL', ['SCOPE_INCOMPLETE']);
      }
      const args: Record<string, unknown> = { classId, examId: currentId, limit: 20 };
      if (/排名|名次/.test(text)) args.metricKey = 'RANK';
      const out = await callLocal('get_attention_signals', args);
      const scopeErr = handleScopeError(out);
      if (scopeErr) return scopeErr;
      const table = out.localEvidenceId ? host.getFactTableForEvidence(run, out.localEvidenceId) : undefined;
      if (table) return wrap([table], 'COMPLETE');
      return wrap([limitationBlock('当前无触发的关注信号。', '无关注信号')], 'COMPLETE');
    }
    const classId = run.frozenContext.classId || run.targetClassId;
    if (!targetStudentId && !classId) {
      return wrap([limitationBlock('查询跟进摘要需要指定学生或班级，请先在页面选择对象。', '缺少跟进范围')], 'PARTIAL', ['SCOPE_INCOMPLETE']);
    }
    const args: Record<string, unknown> = {
      ...(targetStudentId ? { studentId: targetStudentId } : {}),
      ...(classId ? { classId } : {}),
      ...(run.frozenContext.dateRange ? { dateRange: run.frozenContext.dateRange } : {})
    };
    const out = await callLocal('get_followup_summary', args);
    const scopeErr = handleScopeError(out);
    if (scopeErr) return scopeErr;
    const table = out.localEvidenceId ? host.getFactTableForEvidence(run, out.localEvidenceId) : undefined;
    if (table) return wrap([table], 'COMPLETE');
    return wrap([limitationBlock('当前范围内暂无跟进记录。', '跟进记录为空')], 'COMPLETE');
  }

  // 8. Type trend
  if (text.includes('题型') && /趋势|变化/.test(text)) {
    const subj = subjectCode || 'history';
    const classId = targetStudentId ? undefined : await resolveStudentClassId(host, run, targetStudentId);
    const args: Record<string, unknown> = {
      ...(targetStudentId ? { studentId: targetStudentId } : {}),
      ...(classId ? { classId } : {}),
      subjectCode: subj,
      typeCode: /主观/.test(text) ? 'subjective' : 'objective',
      ...(run.frozenContext.dateRange ? { dateRange: run.frozenContext.dateRange } : {})
    };
    const out = await callLocal('get_type_trend', args);
    const scopeErr = handleScopeError(out);
    if (scopeErr) return scopeErr;
    const table = out.localEvidenceId ? host.getFactTableForEvidence(run, out.localEvidenceId) : undefined;
    if (table) return wrap([table], out.state === 'NO_DATA' ? 'PARTIAL' : 'COMPLETE');
    return wrap([limitationBlock('题型趋势查询无可用记录。', '题型趋势无数据')], 'PARTIAL', ['NO_DATA']);
  }

  // 9. Class statistics
  if (/均分|平均分|及格率|班级统计/.test(text)) {
    const classId = await resolveStudentClassId(host, run, targetStudentId);
    const { currentId, exams } = await resolveCurrentAndBaseline();
    if (!classId || !currentId) {
      return wrap([limitationBlock('查询班级统计需要先明确班级和考试。', '缺少班级或考试')], 'PARTIAL', ['SCOPE_INCOMPLETE']);
    }
    const curExam = exams.find((e) => e.id === currentId);
    const metricSubj = explicitSubject || (curExam?.subjectCodes?.includes('history') ? 'history' : curExam?.subjectCodes?.[0]);
    const out = await callLocal('get_class_statistics', {
      classId,
      examId: currentId,
      metricKeys: metricSubj ? [`subject:${metricSubj}:raw`] : ['SCORE_RATE'],
      populationMode: 'EXAM_PARTICIPANTS'
    });
    const scopeErr = handleScopeError(out);
    if (scopeErr) return scopeErr;
    const table = out.localEvidenceId ? host.getFactTableForEvidence(run, out.localEvidenceId) : undefined;
    if (table) {
      let attendanceText = '';
      try {
        const dq = await callLocal('get_data_quality', { examId: currentId, ...(metricSubj ? { subjectCode: metricSubj } : {}) });
        const dqErr = handleScopeError(dq);
        if (dqErr) return dqErr;
        const r0 = dq.localRows[0];
        if (r0) {
          attendanceText = ` 实际参考 ${Number(r0.participantCount ?? 0)} 人，有效成绩 ${Number(r0.effectiveScoreCount ?? 0)} 份，缺考 ${Number(r0.absentCount ?? 0)} 人，未选考 ${Number(r0.notSelectedCount ?? 0)} 人，真 0 分 ${Number(r0.zeroScoreCount ?? 0)} 人。`;
        }
      } catch {
        // attendance supplement is best-effort; keep validated class statistics intact.
      }
      const scopeText = `查询范围：${run.idToEntity.get(classId)?.label || '所选班级'}；考试：${curExam?.name || run.idToEntity.get(currentId)?.label || currentId}；科目：${metricSubj ? SUBJECT_DISPLAY_NAMES[metricSubj] || metricSubj : '默认指标'}。`;
      return wrap(
        [{ ...table, content: `${scopeText}\n${table.content}${attendanceText}${out.warnings.length ? ` 口径说明：${out.warnings.join('；')}` : ''}` }],
        'COMPLETE'
      );
    }
    return wrap([limitationBlock('班级统计无数据。', '班级统计无数据')], 'PARTIAL', ['NO_DATA']);
  }

  // 10. General compare fallback if user mentioned compare keywords not caught above
  if (/比较|对比|名次/.test(text) && !targetStudentId) {
    const { currentId, baselineId } = await resolveCurrentAndBaseline();
    if (baselineId && currentId && baselineId !== currentId) {
      const out = await callLocal('compare_exams', {
        baselineId,
        currentId,
        metricKey: explicitSubject ? `subject:${explicitSubject}:raw:RANK` : 'RANK',
        populationMode: 'COMMON_STUDENTS',
        sortDirection: 'IMPROVEMENT',
        limit: parseChineseLimit(text, 5, 1, 20),
        rankingScope: rankScope
      });
      const table = out.localEvidenceId ? host.getFactTableForEvidence(run, out.localEvidenceId) : undefined;
      if (table) return wrap([table], 'COMPLETE');
    }
  }

  // Fallback: never dead-end; search real records + workspace overview + concrete suggestions.
  return handleLocalFallback(assistantDeps);
}

function scopeLabel(s: unknown): string {
  const map: Record<string, string> = {
    SCHOOL: '校排名',
    CLASS: '班排名',
    CITY: '市排名',
    DISTRICT: '区/县排名',
    PROVINCE: '省排名',
    OTHER: '其他范围排名'
  };
  return typeof s === 'string' && map[s] ? map[s] : '排名';
}

export async function runLocalDeterministic(
  host: RunHost,
  run: RunRecord
): Promise<void> {
  host.setState(run, 'PLANNING');
  host.setState(run, 'QUERYING');
  const result = await runLocalDeterministicCore(host, run);
  if (run.cancelled || run.doneSent) {
    if (run.cancelled && !run.doneSent) await host.cancelRunInternal(run);
    return;
  }

  if (result.limitationCodes.includes('STALE_REVISION')) {
    await finishStaleRun(host, run);
    return;
  }

  host.setState(run, 'INTERPRETING');
  host.setState(run, 'VALIDATING_ANSWER');

  const blocks: AnswerBlock[] = [scopeNarrativeBlock(run, true), ...result.blocks];
  await host.finishRun(run, {
    status: result.status,
    answerBlocks: blocks,
    evidenceCards: run.store.cards,
    limitationCodes: result.limitationCodes,
    source: 'LOCAL_DETERMINISTIC'
  });
}

/**
 * Structured-scope local fallback (never parses question text with regex intents):
 * queries verified facts for the current student / class+exam / catalog context. Used when a model
 * service fails or its answer cannot pass evidence verification so teachers still get real local facts.
 */
export async function collectContextVerifiedBlocks(
  host: RunHost,
  run: RunRecord,
  opts?: { maxBlocks?: number }
): Promise<AnswerBlock[]> {
  if (run.cancelled || run.doneSent) return [];
  const maxBlocks = Math.max(1, Math.min(opts?.maxBlocks ?? 2, 3));
  const subj = run.subjectCode || run.frozenContext.subjectCode || 'history';
  const blocks: AnswerBlock[] = [];
  const seenEvidence = new Set<string>();

  const studentId = run.targetStudentId || run.frozenContext.studentId;
  const examId = run.targetExamId || run.frozenContext.examId;
  const classId = run.targetClassId || run.frozenContext.classId;

  const pushOutcome = (out: LocalToolOutcome) => {
    if (out.stale || out.state === 'SCOPE_DENIED' || !out.localEvidenceId) return;
    if (out.state === 'NO_DATA' && !out.localRows.length) return;
    if (seenEvidence.has(out.localEvidenceId)) return;
    seenEvidence.add(out.localEvidenceId);
    const table = host.getFactTableForEvidence(run, out.localEvidenceId);
    if (!table || table.type !== 'fact-table') return;
    const scopeParts = [
      studentId ? `学生：${run.idToEntity.get(studentId)?.label || '当前学生'}` : '',
      classId ? `班级：${run.idToEntity.get(classId)?.label || '当前班级'}` : '',
      examId ? `考试：${run.idToEntity.get(examId)?.label || '当前考试'}` : ''
    ].filter(Boolean);
    const head = scopeParts.length ? `当前范围（本地检索助手核实）：${scopeParts.join('；')}。\n` : '';
    blocks.push({ ...table, content: `${head}${table.content}` });
  };

  const querySafe = async (tool: string, args: Record<string, unknown>) => {
    try {
      const out = await executeResolvedToolQuery(host, run, tool, args, `ctx_fallback_${run.totalToolCalls}_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`, { localMode: true });
      pushOutcome(out);
    } catch {
      // best-effort fallback query
    }
  };

  if (studentId) {
    await querySafe('get_student_profile', { studentId, ...(examId ? { examId } : {}) });
    if (blocks.length < maxBlocks && examId) {
      await querySafe('local_get_exam_detail', { examId, ...(classId ? { classId } : {}) });
    }
    if (blocks.length < maxBlocks && classId && examId) {
      await querySafe('get_class_statistics', {
        classId,
        examId,
        metricKeys: [`subject:${subj}:raw`],
        populationMode: 'EXAM_PARTICIPANTS'
      });
    }
  } else if (examId) {
    await querySafe('local_get_exam_detail', { examId, ...(classId ? { classId } : {}) });
    if (blocks.length < maxBlocks && classId) {
      await querySafe('get_class_statistics', {
        classId,
        examId,
        metricKeys: [`subject:${subj}:raw`],
        populationMode: 'EXAM_PARTICIPANTS'
      });
    }
    if (blocks.length < maxBlocks) await querySafe('get_exam_catalog', { limit: 10 });
  } else {
    await querySafe('get_exam_catalog', { limit: 10 });
  }

  return blocks.slice(0, maxBlocks);
}

export { type EgressCategory, type ConsentRecord };
