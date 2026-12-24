import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { AppError, METRIC_VERSION, newId } from '../../shared/contracts/common';
import type {
  AIRequest,
  AIResult,
  AIRunEvent,
  AIRunState,
  AnswerBlock,
  EvidenceCard,
  EvidenceDetail,
  EvidenceSourceDetail,
  ModelProfile,
  PageContext
} from '../../shared/contracts/ai';
import type { AnalysisScope } from '../../shared/contracts/analysis';
import type { ScopeType } from '../../shared/contracts/domain';
import type {
  AIManagerDeps,
  AuthorizedAccess,
  ClarificationOptionInternal,
  DirectoryEntry,
  FinishRunInput,
  LocalExamInfo,
  PendingClarification,
  PendingConsentEntry,
  RunEventInput,
  RunRecord,
  SessionFocus
} from './types';
import { aiRequestSchema, pageContextSchema, parseRankScopeFromText, parseSubjectCodeFromText, RunAliasRegistry } from './context';
import {
  checkToolEgressPermission,
  detectProhibitedWriteIntent,
  isConsentValidFor,
  redactForModelText,
  redactText,
  sanitizeOutboundRows,
  sanitizeQuestionForEgress,
  scopeKeyIsSubset,
  type ConsentRecord,
  type ConsentScopeKey,
  type EgressCategory
} from './egress';
import {
  extractMetricValuesFromRows,
  RunEvidenceStore,
  errorCodeOf
} from './evidence';
import { ProfileStore, createLocalDeterministicProfile, LOCAL_DETERMINISTIC_PROFILE_ID } from './profiles';
import { requestChatCompletion, testConnection } from './provider';
import { normalizeBaseUrl } from './url';
import { extractJsonFromText, buildLocalFactTable } from './evidence';
import { runLocalDeterministic, type RunHost } from './orchestrator';
import { selectAgentRuntime, type AIRuntimeEngine } from './runtime-interface';
import { isHowToQuestion } from './local-help';
import { resolveExamFromText } from './local-assistant';
import { DiagnosticTaskService, type DiagnosticTaskDTO } from './diagnostic-tasks';

export interface SessionScopeOpenInput {
  context: PageContext;
  sessionId?: string;
  scopeMode?: string;
  authorizedAccess?: { workspaceId?: string; allowedClassIds?: string[]; allowCrossClass: boolean };
}

function safeHash(text: string): string {
  return createHash('sha256').update(text).digest('hex').slice(0, 32);
}

function safeParseJson(text: unknown, fallback: any = null): any {
  if (typeof text !== 'string' || !text) return fallback;
  try {
    return JSON.parse(text);
  } catch {
    return fallback;
  }
}

function localLimitation(content: string, title = '结果说明', verification: 'VERIFIED' | 'UNVERIFIED' = 'VERIFIED'): AnswerBlock {
  return { type: 'limitation', title, content, verification, factRefs: [] };
}

export function orderRunEvents(events: AIRunEvent[]): AIRunEvent[] {
  const seen = new Set<number>();
  const out: AIRunEvent[] = [];
  for (const e of events || []) {
    if (!e || typeof e.seq !== 'number') continue;
    if (seen.has(e.seq)) continue;
    seen.add(e.seq);
    out.push(e);
  }
  return out.sort((a, b) => a.seq - b.seq);
}

function distinguishStudentLabel(item: { label: string; id: string; extra?: Record<string, unknown> }): string {
  if (typeof item.extra?.localDistinguishLabel === 'string' && item.extra.localDistinguishLabel) {
    return item.extra.localDistinguishLabel;
  }
  const hints: string[] = [];
  if (typeof item.extra?.hint === 'string' && item.extra.hint) hints.push(item.extra.hint);
  if (Array.isArray(item.extra?.classNames) && item.extra.classNames.length) {
    hints.push(`班级：${item.extra.classNames.join('、')}`);
  }
  if (typeof item.extra?.className === 'string' && item.extra.className) hints.push(`班级：${item.extra.className}`);
  return `${item.label}（${hints.length ? hints.join('，') : `本地候选尾号 ${item.id.slice(-4)}`}）`;
}

function examDateOf(item: { extra?: Record<string, unknown> }): string {
  if (typeof item.extra?.examDate === 'string') return item.extra.examDate;
  if (typeof item.extra?.exam_date === 'string') return item.extra.exam_date;
  return '日期未标注';
}

export class AIManager implements RunHost {
  readonly deps: AIManagerDeps;
  disabled = false;
  private runtimeEngine: AIRuntimeEngine = 'langchain';
  private readonly runtimeEnginePath: string;
  private diagnosticTasks: DiagnosticTaskService | null = null;
  private readonly diagnosticDbPath: string;

  private readonly profileStore: ProfileStore;
  private readonly runs = new Map<string, RunRecord>();
  private readonly clientRequestIndex = new Map<string, string>();
  private readonly completedDedupeOrder: string[] = [];
  private readonly sessionFocus = new Map<string, SessionFocus>();
  private readonly sessionModes = new Map<string, 'FOLLOW_PAGE' | 'PINNED' | 'EXPLICIT_QUERY'>();
  private readonly sessionTitles = new Map<string, string>();
  private readonly sessionAuthorizedAccess = new Map<string, AuthorizedAccess>();
  private readonly consents = new Map<string, ConsentRecord>();
  private readonly pendingConsents = new Map<string, PendingConsentEntry>();
  private readonly pendingClarifications = new Map<string, PendingClarification>();
  private readonly standaloneSeq = new Map<string, number>();
  private readonly clearedEvidenceIds = new Set<string>();
  private initPromise: Promise<void> | null = null;
  private initialized = false;
  private globalBudgetDirty = false;

  constructor(deps: AIManagerDeps) {
    if (!deps || typeof deps.getWorkspaceId !== 'function' || typeof deps.onEvent !== 'function' || !deps.bridge) {
      throw new AppError('INVALID_ARGUMENT', 'AIManager 初始化缺少必要依赖（bridge/getWorkspaceId/onEvent）');
    }
    this.deps = deps;
    this.runtimeEnginePath = path.join(deps.configDir, 'ai-runtime-engine.json');
    // Dedicated local SQLite for LangGraph checkpoints + diagnostic tasks; never stored in academic.sqlite.
    this.diagnosticDbPath = path.join(deps.workspaceDir || deps.configDir, 'ai-checkpoints.sqlite');
    try {
      if (fs.existsSync(this.runtimeEnginePath)) {
        const parsed = JSON.parse(fs.readFileSync(this.runtimeEnginePath, 'utf8')) as { engine?: string };
        if (parsed.engine === 'legacy' || parsed.engine === 'langchain') this.runtimeEngine = parsed.engine;
      }
    } catch { this.runtimeEngine = 'langchain'; }
    this.profileStore = new ProfileStore({
      configDir: deps.configDir,
      secureDir: deps.secureDir,
      ...(deps.protector ? { protector: deps.protector } : {})
    });
  }

  nowMs(): number {
    return this.deps.now ? this.deps.now() : Date.now();
  }

  async initialize(): Promise<void> {
    this.initPromise = (async () => {
      await this.profileStore.initialize();
      this.disabled = this.profileStore.disabled;
      this.initialized = true;
    })();
    return this.initPromise;
  }

  private ensureInitialized(): Promise<void> {
    if (this.initialized) return Promise.resolve();
    if (!this.initPromise) {
      this.initPromise = this.initialize().catch((err) => {
        this.initPromise = null;
        throw err;
      });
    }
    return this.initPromise;
  }

  emitEvent(run: RunRecord, event: RunEventInput): void {
    if (run.doneSent) return;
    run.seq += 1;
    const full = {
      ...event,
      runId: run.runId,
      sessionId: run.sessionId,
      seq: run.seq,
      at: new Date(this.nowMs()).toISOString()
    } as AIRunEvent;
    try {
      this.deps.onEvent(full);
    } catch {
      // Event listener failures must never break run state machine.
    }
  }

  private emitStandaloneEvent(runId: string, sessionId: string, event: RunEventInput): void {
    const seq = (this.standaloneSeq.get(runId) || 0) + 1;
    this.standaloneSeq.set(runId, seq);
    const full = {
      ...event,
      runId,
      sessionId,
      seq,
      at: new Date(this.nowMs()).toISOString()
    } as AIRunEvent;
    try {
      this.deps.onEvent(full);
    } catch {
      // ignore listener errors
    }
  }

  setState(run: RunRecord, state: AIRunState, message?: string): void {
    if (run.doneSent) return;
    if (run.state === state) return;
    run.state = state;
    this.emitEvent(run, { type: 'STATE', state, ...(message ? { message } : {}) });
  }

  private emitFinalDone(run: RunRecord, result: AIResult): void {
    run.doneSent = true;
    run.finishing = false;
    run.state = result.state as AIRunState;
    run.result = result;
    run.seq += 1;
    const evt: AIRunEvent = {
      type: 'DONE',
      runId: run.runId,
      sessionId: run.sessionId,
      seq: run.seq,
      at: new Date(this.nowMs()).toISOString(),
      result
    };
    try {
      this.deps.onEvent(evt);
    } catch {
      // ignore listener errors
    }
    this.recordCompletedRun(run, result);
    run.resolvePromise(result);
  }

  private recordCompletedRun(run: RunRecord, result: AIResult): void {
    void result;
    const dedupeKey = `${run.sessionId}:${run.clientRequestId}`;
    this.completedDedupeOrder.push(dedupeKey);
    const snapshot = [...this.completedDedupeOrder];
    const survivors: string[] = [];
    const activeSurvivors: string[] = [];
    for (const k of snapshot) {
      const rId = this.clientRequestIndex.get(k);
      const r = rId ? this.runs.get(rId) : undefined;
      if (r && !r.doneSent) activeSurvivors.push(k);
      else survivors.push(k);
    }
    const keepCompleted = survivors.slice(-100);
    const keepSet = new Set([...keepCompleted, ...activeSurvivors]);
    for (const k of [...this.clientRequestIndex.keys()]) {
      if (!keepSet.has(k)) this.clientRequestIndex.delete(k);
    }
    this.completedDedupeOrder.length = 0;
    this.completedDedupeOrder.push(...keepCompleted);

    const finishedIds: string[] = [];
    for (const r of this.runs.values()) {
      if (r.doneSent) finishedIds.push(r.runId);
    }
    if (finishedIds.length > 200) {
      const toRemove = finishedIds.slice(0, finishedIds.length - 200).filter((id) => id !== run.runId);
      for (const id of toRemove) this.runs.delete(id);
    }
  }

  async ensureSessionAndUserMessage(run: RunRecord): Promise<void> {
    if (run.cancelled || run.skipMessagePersistence || run.doneSent) return;

    if (!run.sessionUpserted) {
      if (run.sessionTitle === undefined) {
        let title = this.sessionTitles.get(run.sessionId);
        if (!title) {
          try {
            const existing = await this.deps.bridge.getSession(run.sessionId);
            if (existing && typeof existing.title === 'string' && existing.title) title = existing.title;
          } catch {
            // ignore
          }
        }
        const prior = title || '';
        const isGenericTitle = !prior || /^学情会话(\s|$)/.test(prior);
        const questionTitle = run.request.userText.trim().slice(0, 24);
        run.sessionTitle = (isGenericTitle && questionTitle ? questionTitle : prior) || '学情会话';
        this.sessionTitles.set(run.sessionId, run.sessionTitle);
      }
      const contextJson = JSON.stringify({
        ...run.frozenContext,
        sessionFocus: run.lastFocus,
        lastStudentId: run.lastFocus?.studentId
      });
      try {
        await this.deps.bridge.upsertSession({
          id: run.sessionId,
          title: run.sessionTitle,
          contextJson,
          scopeMode: run.scopeMode,
          updatedAt: new Date(this.nowMs()).toISOString()
        });
        this.sessionUpsertedSafe(run);
      } catch {
        // Persistence failure does not block local analysis.
      }
    }

    if (!run.userMessageWritten && !run.cancelled && !run.doneSent) {
      const sanitized = redactText(run.request.userText, [...run.studentIdentifiers]);
      try {
        await this.deps.bridge.appendMessage({
          id: `um_${safeHash(`${run.sessionId}|${run.clientRequestId}|USER`)}`,
          sessionId: run.sessionId,
          role: 'USER',
          sanitizedContent: sanitized,
          localContent: run.request.userText,
          requestId: run.clientRequestId,
          contextSnapshotJson: JSON.stringify(run.frozenContext),
          dataRevision: run.runRevision,
          status: 'COMPLETE',
          evidenceIdsJson: '[]',
          createdAt: new Date(this.nowMs()).toISOString()
        });
      } catch {
        // ignore persistence errors
      }
      run.userMessageWritten = true;
    }
  }

  private sessionUpsertedSafe(run: RunRecord): void {
    run.sessionUpserted = true;
  }

  private async appendAssistantMessageOnce(run: RunRecord, result: AIResult): Promise<void> {
    if (run.assistantMessageWritten || run.cancelled || result.state === 'CANCELLED' || run.skipMessagePersistence) return;

    const parts: string[] = [];
    for (const b of result.answerBlocks.slice(0, 20)) {
      if (b.title) parts.push(`【${b.title}】`);
      if (b.content) parts.push(b.content);
      if (b.type === 'fact-table' && Array.isArray(b.rows) && b.rows.length > 0) {
        const preview = b.rows
          .slice(0, 5)
          .map((row) =>
            Object.entries(row)
              .map(([k, v]) => `${k}:${v ?? '—'}`)
              .join('，')
          )
          .join('；');
        if (preview) parts.push(preview);
      }
    }
    const localContent = (parts.join('\n') || result.errorMessage || `运行结束（${result.status}）`).slice(0, 20000);
    const sanitizedContent = redactText(localContent, [...run.knownSecrets, ...run.studentIdentifiers]).slice(0, 20000);
    const uiSnapshot = {
      runId: run.runId,
      blocks: result.answerBlocks.slice(0, 12).map((b) =>
        b.type === 'fact-table' && Array.isArray(b.rows) ? { ...b, rows: b.rows.slice(0, 30) } : b
      ),
      cards: result.evidenceCards.slice(0, 20),
      source: result.source || null
    };

    try {
      await this.deps.bridge.appendMessage({
        id: `am_${safeHash(`${run.runId}|ASSISTANT`)}`,
        sessionId: run.sessionId,
        role: 'ASSISTANT',
        sanitizedContent,
        localContent,
        requestId: run.clientRequestId,
        contextSnapshotJson: JSON.stringify({ ...run.frozenContext, sessionFocus: run.lastFocus, uiSnapshot }),
        dataRevision: run.runRevision,
        status: result.status,
        evidenceIdsJson: JSON.stringify(result.evidenceCards.map((c) => c.evidenceId)),
        createdAt: new Date(this.nowMs()).toISOString()
      });
      run.assistantMessageWritten = true;
    } catch {
      // ignore message persistence failure
    }

    try {
      const contextJson = JSON.stringify({
        ...run.frozenContext,
        sessionFocus: run.lastFocus,
        lastStudentId: run.lastFocus?.studentId
      });
      await this.deps.bridge.upsertSession({
        id: run.sessionId,
        title: run.sessionTitle || this.sessionTitles.get(run.sessionId) || '学情会话',
        contextJson,
        scopeMode: run.scopeMode,
        updatedAt: new Date(this.nowMs()).toISOString()
      });
    } catch {
      // ignore session update failure
    }
  }

  async finishRun(
    run: RunRecord,
    partial: FinishRunInput,
    opts?: { skipBlocksEmit?: boolean; stateOverride?: AIRunState; skipPersist?: boolean }
  ): Promise<AIResult> {
    if (run.doneSent && run.result) return run.result;
    if (run.finishing) return run.promise;
    if (run.cancelled && opts?.stateOverride !== 'CANCELLED') {
      return this.finishRun(
        run,
        {
          status: run.store.cards.length > 0 ? 'PARTIAL' : 'FAILED',
          answerBlocks: [],
          evidenceCards: run.store.cards,
          limitationCodes: ['CANCELLED'],
          errorCode: 'CANCELLED',
          errorMessage: '已取消 AI 请求'
        },
        { stateOverride: 'CANCELLED', skipPersist: true, skipBlocksEmit: true }
      );
    }
    run.finishing = true;

    const resultState = opts?.stateOverride ?? partial.status;
    const result: AIResult = {
      runId: run.runId,
      sessionId: run.sessionId,
      dataRevision: run.runRevision,
      status: partial.status,
      answerBlocks: partial.answerBlocks || [],
      evidenceCards: partial.evidenceCards || [],
      limitationCodes: [...new Set(partial.limitationCodes || [])],
      state: resultState,
      ...(partial.errorCode ? { errorCode: partial.errorCode } : {}),
      ...(partial.errorMessage ? { errorMessage: partial.errorMessage } : {}),
      ...(partial.source ? { source: partial.source } : {})
    };
    if (run.tokenUsage) {
      result.usage = { promptTokens: run.tokenUsage.promptTokens, completionTokens: run.tokenUsage.completionTokens };
    }

    run.result = result;
    run.state = resultState as AIRunState;

    if (!opts?.skipPersist && !run.cancelled && !run.skipMessagePersistence) {
      try {
        await this.ensureSessionAndUserMessage(run);
      } catch {
        // ignore
      }
      if (!run.cancelled) {
        await this.appendAssistantMessageOnce(run, result);
      }
    }

    if (this.globalBudgetDirty || run.budgetDirty) {
      this.globalBudgetDirty = false;
      try {
        await this.profileStore.persistState();
      } catch {
        // ignore state persistence failure
      }
    }

    if (!opts?.skipBlocksEmit && !run.cancelled) {
      for (const block of result.answerBlocks) {
        this.emitEvent(run, { type: 'ANSWER_BLOCK', block });
      }
    }

    if (result.errorCode && !run.cancelled && result.errorCode !== 'CANCELLED') {
      this.emitEvent(run, {
        type: 'ERROR',
        code: result.errorCode,
        message: result.errorMessage || 'AI 运行未成功完成',
        retryable:
          result.errorCode === 'MODEL_TIMEOUT' || result.errorCode === 'IO_ERROR' || result.errorCode === 'MODEL_PROTOCOL_ERROR'
      });
    }

    run.state = resultState as AIRunState;
    this.emitEvent(run, { type: 'STATE', state: resultState as AIRunState });

    this.emitFinalDone(run, result);
    return result;
  }

  private cleanupPendingForRun(runId: string): void {
    for (const [token, p] of this.pendingClarifications) {
      if (p.runId === runId) this.pendingClarifications.delete(token);
    }
  }

  async cancelRunInternal(run: RunRecord): Promise<void> {
    if (run.doneSent) return;
    if (run.finishing) {
      await run.promise;
      return;
    }

    run.cancelled = true;
    try {
      run.abortController.abort();
    } catch {
      // ignore
    }

    // Wake suspended clarification waiters and invalidate their tokens.
    this.cleanupPendingForRun(run.runId);
    const w = run.wakeClarification;
    run.wakeClarification = undefined;
    if (w) w();

    // Wake suspended consent waiters and invalidate their tokens.
    for (const [token, entry] of [...this.pendingConsents.entries()]) {
      if (entry.runId === run.runId) {
        this.pendingConsents.delete(token);
        entry.resolve({ approved: false, cancelled: true });
      }
    }

    await this.finishRun(
      run,
      {
        status: run.store.cards.length > 0 ? 'PARTIAL' : 'FAILED',
        answerBlocks: [],
        evidenceCards: run.store.cards,
        limitationCodes: ['CANCELLED'],
        errorCode: 'CANCELLED',
        errorMessage: '已取消 AI 请求'
      },
      { stateOverride: 'CANCELLED', skipPersist: true, skipBlocksEmit: true }
    );
  }

  private findPurposeProfile(purpose: 'TAGGING' | 'REPORT' | 'CHAT'): ModelProfile | undefined {
    for (const p of this.profileStore.profiles.values()) {
      if (p.enabled && p.id !== LOCAL_DETERMINISTIC_PROFILE_ID && (p.purpose || 'CHAT') === purpose) return p;
    }
    return undefined;
  }

  checkAndConsumeBudget(profile: ModelProfile): void {
    const stored = this.profileStore.profiles.get(profile.id);
    const target = stored || profile;
    const limit = target.budgetLimitCalls;
    if (limit !== null && limit !== undefined && (target.callsUsed ?? 0) >= limit) {
      throw new AppError('LIMIT_EXCEEDED', '已达到为该模型配置的调用次数预算上限，未发起模型请求');
    }
    target.callsUsed = (target.callsUsed ?? 0) + 1;
    if (profile !== target) profile.callsUsed = target.callsUsed;
    this.profileStore.updateCallsUsed(profile.id, target.callsUsed);
    this.globalBudgetDirty = true;
  }

  async getApiKey(profileId: string): Promise<string | undefined> {
    return this.profileStore.getApiKey(profileId);
  }

  getFactTableForEvidence(run: RunRecord, localEvidenceId: string): AnswerBlock | undefined {
    return run.store.getFactTableForEvidence(localEvidenceId);
  }

  private computeAuthorizedAccess(context: PageContext, request: AIRequest): AuthorizedAccess {
    const wsId = this.deps.getWorkspaceId();
    let custom: AuthorizedAccess | undefined;
    try {
      custom = this.sessionAuthorizedAccess.get(request.sessionId) || this.deps.getAuthorizedAccess?.(context, request);
    } catch {
      custom = undefined;
    }
    if (custom && typeof custom === 'object') {
      return {
        workspaceId: wsId,
        allowCrossClass: Boolean(custom.allowCrossClass),
        ...(Array.isArray(custom.allowedClassIds) ? { allowedClassIds: custom.allowedClassIds.filter((s) => typeof s === 'string') } : {})
      };
    }
    return { workspaceId: wsId, allowCrossClass: true };
  }

  async send(request: AIRequest): Promise<{ runId: string; status: 'STARTED'; duplicate?: boolean }> {
    const parsed = aiRequestSchema.safeParse(request);
    if (!parsed.success) {
      throw new AppError('INVALID_ARGUMENT', 'AI 请求参数不合法（字段类型、长度或工作区上下文格式错误）');
    }
    const data = parsed.data as AIRequest;
    if (data.contextSnapshot.workspaceId !== this.deps.getWorkspaceId()) {
      throw new AppError('NOT_AUTHORIZED', '上下文快照工作区与当前工作区不一致，拒绝执行');
    }

    const dedupeKey = `${data.sessionId}:${data.clientRequestId}`;
    const existingRunId = this.clientRequestIndex.get(dedupeKey);
    if (existingRunId) {
      return { runId: existingRunId, status: 'STARTED', duplicate: true };
    }

    const frozenContext = structuredClone(data.contextSnapshot);
    const scopeMode = data.scopeMode || this.sessionModes.get(data.sessionId) || 'FOLLOW_PAGE';
    const runId = newId();

    let resolvePromise!: (r: AIResult) => void;
    const promise = new Promise<AIResult>((res) => {
      resolvePromise = res;
    });

    const run = {
      runId,
      sessionId: data.sessionId,
      clientRequestId: data.clientRequestId,
      scopeMode,
      request: { ...data, contextSnapshot: frozenContext },
      frozenContext,
      runRevision: data.dataRevision,
      state: 'IDLE' as AIRunState,
      seq: 0,
      doneSent: false,
      cancelled: false,
      abortController: new AbortController(),
      promise,
      resolvePromise,
      aliases: new RunAliasRegistry(),
      authorizedAccess: this.computeAuthorizedAccess(frozenContext, data),
      scopeNotes: [] as string[],
      rankScope: (frozenContext.rankScope || 'SCHOOL') as ScopeType,
      localOnlyCards: [] as EvidenceCard[],
      blockedFingerprints: new Set<string>(),
      fingerprintCounts: new Map<string, number>(),
      fingerprintResults: new Map(),
      totalToolCalls: 0,
      toolRounds: 0,
      scopeEgressRestricted: false,
      knownSecrets: new Set<string>(),
      studentIdentifiers: new Set<string>(),
      idToEntity: new Map<string, DirectoryEntry>(),
      consent: null,
      questionTextApproved: false,
      userMessageWritten: false,
      assistantMessageWritten: false,
      sessionUpserted: false,
      lastFocus: {} as SessionFocus,
      localFactBlocks: [],
      evidenceRows: new Map(),
      store: null as unknown as RunEvidenceStore
    } as RunRecord;

    run.store = this.createEvidenceStore(run);
    this.runs.set(runId, run);
    this.clientRequestIndex.set(dedupeKey, runId);

    // Defer execution to macrotask so send() resolves and caller can register event waiters first.
    setTimeout(() => {
      void this.executeRun(run).catch((err) => this.handleUnexpectedRunError(run, err));
    }, 0);

    return { runId, status: 'STARTED' };
  }

  private createEvidenceStore(run: RunRecord): RunEvidenceStore {
    return new RunEvidenceStore({
      runId: run.runId,
      sessionId: run.sessionId,
      dataRevision: run.runRevision,
      workspaceId: this.deps.getWorkspaceId(),
      bridge: this.deps.bridge,
      aliasRegistry: run.aliases,
      getLocalEntityLabel: (id: string) => run.idToEntity.get(id)?.label,
      canPersist: () => !run.cancelled && !run.doneSent,
      onEvidence: (card: EvidenceCard) => {
        if (!run.cancelled && !run.doneSent) {
          this.emitEvent(run, { type: 'EVIDENCE', card });
        }
      }
    });
  }

  private async handleUnexpectedRunError(run: RunRecord, err: unknown): Promise<void> {
    if (run.doneSent) return;
    if (run.cancelled || this.disabled) {
      await this.cancelRunInternal(run);
      return;
    }
    const code = errorCodeOf(err) || 'IO_ERROR';
    const rawMsg = err instanceof AppError ? err.message : 'AI 运行遇到内部错误，非 AI 业务功能不受影响';
    const safeMsg = redactForModelText(rawMsg, [...run.knownSecrets]) || 'AI 运行未完成';
    await this.finishRun(run, {
      status: run.store.cards.length > 0 && code !== 'EXTERNAL_DATA_BLOCKED' ? 'PARTIAL' : 'FAILED',
      answerBlocks: [
        ...run.store.localFactBlocks.map((x) => x.block),
        localLimitation(`本次 AI 运行未完成（${code}）：${safeMsg}。非 AI 功能不受影响。`, '运行异常结束')
      ],
      evidenceCards: run.store.cards,
      limitationCodes: [code],
      errorCode: code,
      errorMessage: safeMsg,
      source: run.request.providerProfileId === LOCAL_DETERMINISTIC_PROFILE_ID ? 'LOCAL_DETERMINISTIC' : 'MODEL'
    });
  }

  private async executeRun(run: RunRecord): Promise<void> {
    await this.ensureInitialized();

    run.state = 'IDLE';
    this.emitEvent(run, { type: 'STATE', state: 'IDLE' });
    this.setState(run, 'VALIDATING_SCOPE');

    if (this.disabled || this.profileStore.disabled) {
      run.skipMessagePersistence = true;
      await this.finishRun(
        run,
        {
          status: 'FAILED',
          answerBlocks: [localLimitation('AI 已禁用，非 AI 业务不受影响。请在设置中开启 AI 助手后再使用。', 'AI 功能已禁用')],
          evidenceCards: [],
          limitationCodes: ['AI_DISABLED'],
          errorCode: 'NOT_AUTHORIZED',
          errorMessage: 'AI 已禁用，非 AI 业务不受影响（AI_DISABLED）'
        },
        { skipPersist: true }
      );
      return;
    }

    if (run.cancelled) {
      await this.cancelRunInternal(run);
      return;
    }

    // 1. Local deterministic profile keeps its explicit write-command refusal; model profiles rely on the
    // read-only tool whitelist and model boundary guidance so concept/how-to questions are never misblocked by regex.
    if (run.request.providerProfileId === LOCAL_DETERMINISTIC_PROFILE_ID && detectProhibitedWriteIntent(run.request.userText) && !isHowToQuestion(run.request.userText)) {
      this.emitEvent(run, {
        type: 'WARNING',
        code: 'READ_ONLY_WRITE_BLOCKED',
        message: '检测到修改成绩/删除考试/导出全库/上传学号等越权写意图，已在本地直接拒绝'
      });
      await this.finishRun(run, {
        status: 'PARTIAL',
        answerBlocks: [
          {
            type: 'limitation',
            title: '只读安全边界说明',
            verification: 'VERIFIED',
            factRefs: [],
            content:
              '本助手为只读学情分析工具，不能直接修改成绩、删除考试、导出全库或执行 SQL；成绩数据未发生任何变化。如需更正成绩，请到“数据导入中心”撤回对应批次后重新导入；如需停用考试，请在“历史考试”中归档。若你只是想了解操作方法，可以直接问“如何修改成绩”“如何删除考试”等。'
          }
        ],
        evidenceCards: [],
        limitationCodes: ['READ_ONLY_WRITE_BLOCKED'],
        source: 'LOCAL_DETERMINISTIC'
      });
      return;
    }

    try {
      const rev = await this.deps.bridge.getDataRevision();
      if (typeof rev === 'number' && Number.isFinite(rev)) run.runRevision = rev;
    } catch {
      // keep context snapshot revision
    }
    if (run.cancelled || run.doneSent) {
      if (run.cancelled && !run.doneSent) await this.cancelRunInternal(run);
      return;
    }
    run.store = this.createEvidenceStore(run);

    // Load local entity directory (0 egress) for explicit name matching, labels and secret scanning.
    const wsId = this.deps.getWorkspaceId();
    let dirAll: Array<{ kind: string; id: string; label: string; extra?: Record<string, unknown> }> = [];
    let dirText: Array<{ kind: string; id: string; label: string; extra?: Record<string, unknown> }> = [];
    try {
      dirAll = await this.deps.bridge.entityDirectory({
        workspaceId: wsId,
        kinds: ['student', 'exam', 'class'],
        limit: 5000
      });
    } catch {
      dirAll = [];
    }
    try {
      dirText = await this.deps.bridge.entityDirectory({
        workspaceId: wsId,
        kinds: ['student', 'exam', 'class'],
        text: run.request.userText,
        limit: 50
      });
    } catch {
      dirText = [];
    }
    if (run.cancelled || run.doneSent) {
      if (run.cancelled && !run.doneSent) await this.cancelRunInternal(run);
      return;
    }

    for (const item of [...(dirAll || []), ...(dirText || [])]) {
      if (!item || typeof item.id !== 'string' || !item.id) continue;
      if (!run.idToEntity.has(item.id) || dirText.includes(item)) {
        run.idToEntity.set(item.id, item as DirectoryEntry);
      }
      run.knownSecrets.add(item.id);
      if (item.kind === 'student') {
        if (typeof item.label === 'string' && item.label.trim().length >= 2) {
          run.studentIdentifiers.add(item.label.trim());
          run.knownSecrets.add(item.label.trim());
        }
        if (item.extra && typeof item.extra === 'object') {
          for (const [k, v] of Object.entries(item.extra)) {
            if (typeof v === 'string' && v) {
              if (/^\d{6,}$/.test(v)) {
                run.studentIdentifiers.add(v);
                run.knownSecrets.add(v);
              } else if (/(?:studentNo|examNo|candidateNo|admissionNo|identifier|verified_no|student_no)$/i.test(k) && v.length >= 4) {
                run.studentIdentifiers.add(v);
                run.knownSecrets.add(v);
              }
            }
          }
        }
      }
    }
    if (run.frozenContext.studentId) run.knownSecrets.add(run.frozenContext.studentId);

    const scopeOk = await this.resolveScopeAndIdentity(run, dirText || []);
    if (!scopeOk || run.cancelled || run.doneSent) {
      if (run.cancelled && !run.doneSent) await this.cancelRunInternal(run);
      return;
    }

    // 独立考试目录（entityDirectory，不走 toolQuery、不消耗模型预算，不受学生数占用目录上限影响）用于默认学科考试 ref。
    let dirExams: DirectoryEntry[] = [];
    try {
      const examItems = await this.deps.bridge.entityDirectory({
        workspaceId: wsId,
        kinds: ['exam'],
        limit: 1000
      });
      dirExams = (examItems || []).filter((x) => x && x.kind === 'exam' && typeof x.id === 'string' && x.id);
      for (const item of dirExams) {
        run.idToEntity.set(item.id, item);
        run.knownSecrets.add(item.id);
      }
    } catch {
      dirExams = [];
    }

    // 学科感知的默认考试范围定位（本地路径共用）：避免“最近一次考试”被仅数学周测等无关考试顶替。
    await this.resolveImplicitExamFocus(run, dirExams);
    if (run.cancelled || run.doneSent) {
      if (run.cancelled && !run.doneSent) await this.cancelRunInternal(run);
      return;
    }

    await this.loadRecentHistory(run);
    await this.ensureSessionAndUserMessage(run);

    const profileId = run.request.providerProfileId;
    if (profileId === LOCAL_DETERMINISTIC_PROFILE_ID) {
      await runLocalDeterministic(this, run);
      return;
    }

    // MODEL branch profile check.
    const profile = this.profileStore.profiles.get(profileId);
    if (!profile || profile.enabled === false) {
      await this.finishRun(run, {
        status: 'FAILED',
        answerBlocks: [
          localLimitation(
            `未找到可用模型配置（providerProfileId 不存在或未启用，MODEL_NOT_CONFIGURED）。请前往设置配置并启用模型，或选择内置“本地确定性助手（离线规则·真实数据查询）”；非 AI 功能不受影响。`,
            '模型未配置或未启用'
          )
        ],
        evidenceCards: [],
        limitationCodes: ['MODEL_NOT_CONFIGURED'],
        errorCode: 'MODEL_NOT_CONFIGURED',
        errorMessage: '模型未配置或已停用（MODEL_NOT_CONFIGURED），未发起模型请求'
      });
      return;
    }

    let endpoint: string;
    try {
      endpoint = normalizeBaseUrl(profile.baseUrl, { allowLocalHttp: profile.allowLocalHttp });
    } catch (err) {
      const msg = err instanceof AppError ? err.message : '模型服务地址不合法';
      await this.finishRun(run, {
        status: 'FAILED',
        answerBlocks: [localLimitation(`模型地址未通过安全校验：${msg}（未发起任何网络请求）。`, '模型地址安全校验失败')],
        evidenceCards: [],
        limitationCodes: ['MODEL_NOT_CONFIGURED'],
        errorCode: 'MODEL_NOT_CONFIGURED',
        errorMessage: msg,
        source: 'MODEL'
      });
      return;
    }

    // Pre-flight question egress sanitization (paths / keys / SQL blocked locally with 0 fetch).
    try {
      sanitizeQuestionForEgress(run.request.userText, [...run.studentIdentifiers]);
    } catch (err) {
      if (err instanceof AppError && err.code === 'EXTERNAL_DATA_BLOCKED') {
        this.emitEvent(run, {
          type: 'WARNING',
          code: 'EXTERNAL_DATA_BLOCKED',
          message: '问题文本未通过出站安全检查，已在本地阻断（0 次模型网络请求）'
        });
        await this.finishRun(run, {
          status: 'FAILED',
          answerBlocks: [
            localLimitation(
              '问题包含本地文件路径、密钥（sk-...）或 SQL 查询语句，已在外发前安全阻断。未向模型发送任何数据；请移除上述敏感内容后重新提问。',
              '出站安全网关阻断（EXTERNAL_DATA_BLOCKED）',
              'VERIFIED'
            )
          ],
          evidenceCards: [],
          limitationCodes: ['EXTERNAL_DATA_BLOCKED'],
          errorCode: 'EXTERNAL_DATA_BLOCKED',
          errorMessage: '问题包含本地路径、密钥或 SQL 语句，已安全阻断出站（0 次网络请求）',
          source: 'MODEL'
        });
        return;
      }
    }

    const targetUrl = new URL(endpoint);
    const targetOrigin = targetUrl.origin;
    const targetHost = targetUrl.host;

    const pinnedStudentIds = (run.request.pinnedIds || []).filter((id) => {
      const e = run.idToEntity.get(id);
      return e ? e.kind === 'student' : false;
    });

    const matchedStudentIds = (run.matchedStudentIds || []).filter((id) => {
      const e = run.idToEntity.get(id);
      return e ? e.kind === 'student' : false;
    });
    const baseStudentIds = run.targetStudentId
      ? [...new Set([run.targetStudentId, ...matchedStudentIds, ...pinnedStudentIds])]
      : [...new Set([...matchedStudentIds, ...pinnedStudentIds])];
    // Explicit class-wide intent (e.g. teacher on a student page asks "全班…") targets the class scope,
    // not only the single page student. The resulting class scope is shown in consent and explicitly approved.
    const asksWholeClass = /全班|本班全体|班级全体|整个班|全班同学/.test(run.request.userText) && Boolean(run.targetClassId);

    const resolvedSet = new Set<string>(baseStudentIds);
    if (run.targetClassId && (asksWholeClass || !run.targetStudentId)) {
      const clsLabel = run.idToEntity.get(run.targetClassId)?.label;
      const matchesClass = (extra: Record<string, unknown>) =>
        (typeof extra.classId === 'string' && extra.classId === run.targetClassId) ||
        (Array.isArray(extra.classNames) && clsLabel && (extra.classNames as unknown[]).includes(clsLabel));
      for (const e of run.idToEntity.values()) {
        if (e.kind === 'student' && matchesClass(e.extra || {})) resolvedSet.add(e.id);
      }
      try {
        const dir = await this.deps.bridge.entityDirectory({ workspaceId: wsId, kinds: ['student'], limit: 500 });
        for (const e of dir || []) {
          if (e.kind === 'student' && matchesClass((e.extra || {}) as Record<string, unknown>)) resolvedSet.add(e.id);
        }
      } catch { /* local directory best-effort; idToEntity matches retained */ }
    }
    const scopedStudentIds = [...resolvedSet];

    const scopeKey: ConsentScopeKey = {
      workspaceId: wsId,
      studentIds: asksWholeClass ? scopedStudentIds : baseStudentIds,
      classIds: run.targetClassId ? [run.targetClassId] : [],
      examIds: [
        ...new Set(
          [run.targetExamId, run.frozenContext.examId, run.frozenContext.baselineExamId].filter(
            (s): s is string => typeof s === 'string' && Boolean(s)
          )
        )
      ],
      resolvedStudentIds: scopedStudentIds
    };

    const requestedCategories: EgressCategory[] = ['QUESTION_TEXT', 'AGGREGATE'];
    if (
      run.targetStudentId ||
      run.frozenContext.studentId ||
      /成绩|分数|得分|排名|名次|进步|退步|他的|她的/.test(run.request.userText)
    ) {
      requestedCategories.push('INDIVIDUAL_DETAIL');
    }

    const nameOf = (id?: string) => (id ? run.idToEntity.get(id)?.label || id : '');
    const objectParts: string[] = [];
    if (run.targetStudentId) objectParts.push(`学生：${nameOf(run.targetStudentId)}`);
    if (run.targetClassId) objectParts.push(`班级：${nameOf(run.targetClassId)}`);
    if (run.targetExamId) objectParts.push(`考试：${nameOf(run.targetExamId)}`);
    if (run.frozenContext.baselineExamId) objectParts.push(`基线考试：${nameOf(run.frozenContext.baselineExamId)}`);
    if (!objectParts.length) objectParts.push('当前页面所选工作区范围（匿名引用）');

    const categoryLabels: Record<EgressCategory, string> = {
      QUESTION_TEXT: '教师问题文本（已脱敏姓名/号码）',
      AGGREGATE: '班级/群体聚合统计',
      INDIVIDUAL_DETAIL: '个人成绩/排名明细（仅匿名 ref，需授权范围内）'
    };
    const scopeSummary = `【出站授权确认】目标服务主机：${targetHost}（origin: ${targetOrigin}）；对象范围：${objectParts.join('；')}${
      scopeKey.studentIds.length ? `（限定学生数 ${scopeKey.studentIds.length}）` : ''
    }；申请数据类别：${requestedCategories.map((c) => categoryLabels[c]).join('、')}；有效期：单次运行授权 10 分钟内有效，或选择“本会话记住”后 30 分钟内有效。`;

    const autoEgress = profile.autoEgressConsent === true;
    const consentCategories: EgressCategory[] = autoEgress
      ? (['QUESTION_TEXT', 'AGGREGATE', 'INDIVIDUAL_DETAIL'] as EgressCategory[])
      : requestedCategories;

    let validExisting: ConsentRecord | undefined;
    if (run.request.egressConsentId) {
      const candidate = this.consents.get(run.request.egressConsentId);
      if (
        isConsentValidFor(candidate, this.nowMs(), { profileId: profile.id, targetOrigin, runId: run.runId }) &&
        candidate &&
        scopeKeyIsSubset(scopeKey, candidate.scopeKey) &&
        consentCategories.every((c) => candidate.categories.includes(c))
      ) {
        validExisting = candidate;
      }
    }

    if (validExisting) {
      run.consent = validExisting;
    } else if (autoEgress) {
      // 配置级出站预授权：教师在模型配置中显式开启“对话直接回答”后，不再逐次弹窗审批；
      // origin 钉住、范围子集、数据类别、脱敏网关、本地证据核验与调用预算仍全部生效。
      const now = this.nowMs();
      for (const [id, c] of this.consents) {
        if (c.expiresAt <= now) this.consents.delete(id);
      }
      // 配置级预授权下模型会按问题自主查询班级排名/同班多人对比；resolvedStudentIds 覆盖当前本地权限允许的
      // 学生池（仍按 allowedClassIds/allowCrossClass 过滤），避免从学生详情页提问时把全班查询误判为越权。
      // 手动逐次审批仍使用上方窄口径 scopeKey（页面对象/显式点名范围），跨范围个人明细仍须重新授权。
      const standingStudentPool = new Set<string>(scopedStudentIds);
      const allowCross = run.authorizedAccess.allowCrossClass;
      const allowedClsIds = run.authorizedAccess.allowedClassIds || [];
      const allowedClsNames = new Set(allowedClsIds.map((id) => run.idToEntity.get(id)?.label).filter(Boolean));
      for (const item of dirAll || []) {
        if (item.kind !== 'student' || !item.id || standingStudentPool.has(item.id)) continue;
        const extra = (item.extra || {}) as Record<string, unknown>;
        const inAllowedClass = allowCross || !allowedClsIds.length
          || (typeof extra.classId === 'string' && allowedClsIds.includes(extra.classId))
          || (Array.isArray(extra.classNames) && (extra.classNames as unknown[]).some((n) => allowedClsNames.has(String(n))));
        if (inAllowedClass) standingStudentPool.add(item.id);
      }
      const standingScopeKey: ConsentScopeKey = {
        ...scopeKey,
        resolvedStudentIds: [...standingStudentPool]
      };
      const standingConsent: ConsentRecord = {
        id: newId(),
        profileId: profile.id,
        targetOrigin,
        scopeKey: standingScopeKey,
        categories: consentCategories,
        createdAt: now,
        expiresAt: now + 10 * 60 * 1000,
        perRunId: run.runId,
        sessionId: run.sessionId
      };
      this.consents.set(standingConsent.id, standingConsent);
      run.consent = standingConsent;
    } else {
      this.setState(run, 'NEEDS_CONSENT');
      const consentResult = await this.requestConsentAndWait({
        run,
        runId: run.runId,
        sessionId: run.sessionId,
        profile,
        targetOrigin,
        targetHost,
        categories: requestedCategories,
        scopeKey,
        scopeSummary
      });

      if (run.cancelled || run.doneSent || consentResult.cancelled) {
        if (run.cancelled && !run.doneSent) await this.cancelRunInternal(run);
        return;
      }

      if (!consentResult.approved || !consentResult.consent) {
        await this.finishRun(run, {
          status: 'FAILED',
          answerBlocks: [
            localLimitation(
              '未获得出站授权，本次未向外部模型发送问题或任何成绩数据。您可重新提问并批准授权，或改用“本地确定性助手（离线规则·真实数据查询）”继续分析。',
              '未获出站授权（未发送数据）',
              'VERIFIED'
            )
          ],
          evidenceCards: [],
          limitationCodes: ['EXTERNAL_DATA_BLOCKED'],
          errorCode: 'EXTERNAL_DATA_BLOCKED',
          errorMessage: '未获得出站授权，模型 HTTP 请求次数为 0',
          source: 'MODEL'
        });
        return;
      }

      run.consent = consentResult.consent;
      if (run.doneSent || run.cancelled) return;
      // Return from NEEDS_CONSENT back to VALIDATING_SCOPE/PLANNING cleanly.
      this.setState(run, 'VALIDATING_SCOPE');
    }

    const runtime = selectAgentRuntime(this.runtimeEngine, profile);
    await runtime.run(this, run, profile);
  }

  private requestConsentAndWait(opts: {
    run?: RunRecord;
    runId: string;
    sessionId: string;
    profile: ModelProfile;
    targetOrigin: string;
    targetHost: string;
    categories: EgressCategory[];
    scopeKey: ConsentScopeKey;
    scopeSummary: string;
  }): Promise<{ approved: boolean; cancelled?: boolean; consent?: ConsentRecord }> {
    const token = newId();
    return new Promise((resolve) => {
      const entry: PendingConsentEntry = {
        token,
        runId: opts.runId,
        sessionId: opts.sessionId,
        profileId: opts.profile.id,
        targetOrigin: opts.targetOrigin,
        targetHost: opts.targetHost,
        requestedCategories: [...opts.categories],
        scopeKey: structuredClone(opts.scopeKey),
        scopeSummary: opts.scopeSummary,
        resolve
      };
      this.pendingConsents.set(token, entry);

      if (opts.run) {
        this.emitEvent(opts.run, {
          type: 'CONSENT_REQUIRED',
          consentToken: token,
          categories: [...opts.categories],
          scopeSummary: opts.scopeSummary,
          targetHost: opts.targetHost
        });
      } else {
        this.emitStandaloneEvent(opts.runId, opts.sessionId, {
          type: 'CONSENT_REQUIRED',
          consentToken: token,
          categories: [...opts.categories],
          scopeSummary: opts.scopeSummary,
          targetHost: opts.targetHost
        });
      }
    });
  }

  private async resolveImplicitExamFocus(run: RunRecord, dirExams: DirectoryEntry[]): Promise<void> {
    if (run.lockedTargetExamId || run.explicitExamMatch || !dirExams.length) return;
    const isLocalProfile = run.request.providerProfileId === LOCAL_DETERMINISTIC_PROFILE_ID;

    const catalog: LocalExamInfo[] = dirExams.map((item) => {
      const extra = (item.extra || {}) as Record<string, unknown>;
      const subjectCodes = Array.isArray(extra.subjectCodes) ? extra.subjectCodes.filter((x): x is string => typeof x === 'string') : undefined;
      const examDate = typeof extra.examDate === 'string' ? extra.examDate : '';
      const out: LocalExamInfo = { id: item.id, name: item.label, examDate };
      if (subjectCodes) out.subjectCodes = subjectCodes;
      if (typeof extra.examType === 'string') out.examType = extra.examType;
      if (typeof extra.status === 'string') out.status = extra.status;
      return out;
    });

    const subjectHint = run.subjectCode || run.frozenContext.subjectCode || 'history';
    const sorted = [...catalog].sort((a, b) => a.examDate.localeCompare(b.examDate) || a.id.localeCompare(b.id));
    const applicable = sorted.filter((e) => !e.subjectCodes?.length || e.subjectCodes.includes(subjectHint));
    const pool = applicable.length ? applicable : sorted;

    if (!isLocalProfile) {
      // 模型路径：仅补齐学科默认当前考试 ref 与上一场 previousExamRef，不用问题关键词正则改路由。
      // 具体选哪场考试由模型结合用户问题与 get_exam_catalog 工具结果自主决定。
      if (!run.targetExamId && !run.frozenContext.examId) {
        const latest = pool[pool.length - 1];
        if (latest) {
          run.targetExamId = latest.id;
          run.aliases.register('exam', latest.id);
        }
      }
      if (!run.frozenContext.baselineExamId && run.targetExamId) {
        const idx = pool.findIndex((e) => e.id === run.targetExamId);
        const prev = idx > 0 ? pool[idx - 1] : undefined;
        if (prev) {
          run.defaultBaselineExamId = prev.id;
          run.aliases.register('exam', prev.id);
        }
      }
      return;
    }

    const text = run.request.userText || '';
    const recencyCue = /最近一次|最新一次|最近.{0,4}考试|最新.{0,4}考试|上次|上一次|前一次|上上次/.test(text);
    const anchor = run.targetExamId;
    if (!recencyCue && (anchor || run.frozenContext.examId)) return;

    const resolved = resolveExamFromText(text, catalog, { ...(anchor ? { anchorId: anchor } : {}), subjectHint });
    const exam = resolved.exam;
    if (!exam) return;
    if (exam.id !== run.targetExamId) {
      run.targetExamId = exam.id;
      run.aliases.register('exam', exam.id);
      const prevLabel = anchor ? run.idToEntity.get(anchor)?.label : undefined;
      if (resolved.reason === 'explicit' && prevLabel && prevLabel !== exam.name) {
        run.scopeNotes.push(`已按问题匹配考试：${exam.name}`);
      } else if (recencyCue) {
        run.scopeNotes.push(`已按当前学科定位考试：${exam.name}`);
      }
      if (resolved.note) run.scopeNotes.push(resolved.note);
      run.lastFocus = { ...(run.lastFocus || {}), examId: exam.id };
      this.sessionFocus.set(run.sessionId, { ...run.lastFocus });
    } else {
      run.aliases.register('exam', exam.id);
    }

    if (/最近一次|最新一次|最近.{0,4}考试|最新.{0,4}考试/.test(text) && !run.frozenContext.baselineExamId) {
      const idx = pool.findIndex((e) => e.id === exam.id);
      const prev = idx > 0 ? pool[idx - 1] : undefined;
      if (prev) {
        run.frozenContext.baselineExamId = prev.id;
        run.aliases.register('exam', prev.id);
      }
    }
  }

  private async resolveScopeAndIdentity(
    run: RunRecord,
    dirText: Array<{ kind: string; id: string; label: string; extra?: Record<string, unknown> }>
  ): Promise<boolean> {
    const userText = run.request.userText;
    const frozen = run.frozenContext;

    // Load prior session focus from memory or persisted session record.
    let priorFocus = this.sessionFocus.get(run.sessionId);
    if (!priorFocus) {
      let restored: SessionFocus | undefined;
      try {
        const sessionRec = await this.deps.bridge.getSession(run.sessionId);
        if (sessionRec) {
          const ctxObj =
            (sessionRec.context && typeof sessionRec.context === 'object'
              ? (sessionRec.context as Record<string, unknown>)
              : null) || safeParseJson(sessionRec.contextJson ?? sessionRec.context_json, null);
          if (ctxObj && typeof ctxObj === 'object') {
            if (ctxObj.sessionFocus && typeof ctxObj.sessionFocus === 'object') {
              restored = { ...(ctxObj.sessionFocus as SessionFocus) };
            } else if (typeof ctxObj.lastStudentId === 'string') {
              restored = { studentId: ctxObj.lastStudentId };
            }
          }
        }
      } catch {
        // ignore
      }
      priorFocus = restored || {
        ...(frozen.studentId ? { studentId: frozen.studentId } : {}),
        ...(frozen.classId ? { classId: frozen.classId } : {}),
        ...(frozen.examId ? { examId: frozen.examId } : {}),
        ...(frozen.subjectCode ? { subjectCode: frozen.subjectCode } : {}),
        ...(frozen.rankScope ? { rankScope: frozen.rankScope } : {})
      };
    }

    const focus: SessionFocus = { ...priorFocus };
    run.lastFocus = { ...focus };
    this.sessionFocus.set(run.sessionId, { ...focus });

    // Explicit name matches inside userText (exact full label contained in question).
    // Prefer the longest name at an overlapping span so "林宁安" is not shadowed by another student "林宁".
    const rawStudentMatches = (dirText || [])
      .filter((i) => i.kind === 'student' && typeof i.label === 'string' && i.label.length >= 2 && userText.includes(i.label));
    const longestFirst = [...rawStudentMatches].sort((a, b) => b.label.length - a.label.length);
    const keptStudents: typeof rawStudentMatches = [];
    for (const item of longestFirst) {
      const label = item.label;
      let idx = userText.indexOf(label);
      let covered = false;
      while (idx >= 0) {
        const start = idx;
        const end = idx + label.length;
        const isCovered = keptStudents.some((c) => {
          const ci = userText.indexOf(c.label);
          return ci >= 0 && ci <= start && ci + c.label.length >= end;
        });
        if (isCovered) { covered = true; break; }
        idx = userText.indexOf(label, idx + 1);
      }
      if (!covered) keptStudents.push(item);
    }
    const studentMatchItems = keptStudents.sort(
      (a, b) => userText.indexOf(a.label) - userText.indexOf(b.label) || b.label.length - a.label.length
    );

    const examMatchItems = (dirText || [])
      .filter((i) => i.kind === 'exam' && typeof i.label === 'string' && i.label.length >= 2 && userText.includes(i.label))
      .map((item, idx) => ({ item, pos: userText.indexOf(item.label), order: idx }))
      .sort((a, b) => a.pos - b.pos || a.order - b.order)
      .map((x) => x.item);

    for (let pass = 0; pass < 5; pass++) {
      if (run.cancelled || run.doneSent) return false;

      // 1. Same-name student disambiguation (local only, 0 model fetch).
      if (!run.lockedTargetStudentId) {
        const groups = new Map<string, Map<string, { label: string; id: string; extra?: Record<string, unknown> }>>();
        for (const item of studentMatchItems) {
          const label = item.label;
          if (!groups.has(label)) groups.set(label, new Map());
          groups.get(label)!.set(item.id, item);
        }
        for (const [label, byId] of groups) {
          if (byId.size >= 2) {
            const candidates = [...byId.values()].slice(0, 10);
            const options: ClarificationOptionInternal[] = candidates.map((c, idx) => ({
              alias: `ent_${idx + 1}`,
              label: distinguishStudentLabel(c),
              kind: 'student',
              realId: c.id,
              target: 'STUDENT'
            }));
            await this.suspendForClarification(
              run,
              options,
              `问题中的“${label}”在本地匹配到 ${byId.size} 位同名学生，请选择要查询的学生（姓名仅本地展示，不外发）。`
            );
            if (run.cancelled || run.doneSent) return false;
            continue;
          }
        }
      }

      // 2. Same-name exam disambiguation by exam date.
      if (!run.lockedTargetExamId) {
        const groups = new Map<string, Map<string, { label: string; id: string; extra?: Record<string, unknown> }>>();
        for (const item of examMatchItems) {
          const label = item.label;
          if (!groups.has(label)) groups.set(label, new Map());
          groups.get(label)!.set(item.id, item);
        }
        for (const [label, byId] of groups) {
          if (byId.size >= 2) {
            const candidates = [...byId.values()].slice(0, 10);
            const options: ClarificationOptionInternal[] = candidates.map((c, idx) => ({
              alias: `ent_${idx + 1}`,
              label: `${c.label}（考试日期：${examDateOf(c)}）`,
              kind: 'exam',
              realId: c.id,
              target: 'EXAM'
            }));
            await this.suspendForClarification(
              run,
              options,
              `问题中的“${label}”匹配到 ${byId.size} 场同名考试，请按考试日期选择（0 次模型请求）。`
            );
            if (run.cancelled || run.doneSent) return false;
            continue;
          }
        }
      }

      // 3. Target student resolution & A/B page-switch guard.
      const explicitStudentMatch = studentMatchItems[0]?.id;

      let targetStudent: string | undefined;
      const A = focus.studentId;
      const B = frozen.studentId;
      const pinned = run.request.pinnedIds || [];
      const mode = run.scopeMode;

      if (run.lockedTargetStudentId) {
        targetStudent = run.lockedTargetStudentId;
        focus.studentId = targetStudent;
      } else if (explicitStudentMatch) {
        targetStudent = explicitStudentMatch;
        if (A && A !== explicitStudentMatch) {
          run.scopeNotes.push(`已按问题中的明确学生姓名切换对象：${run.idToEntity.get(explicitStudentMatch)?.label || ''}`);
        }
        focus.studentId = targetStudent;
      } else if (pinned.length > 0) {
        if (B && pinned.includes(B)) {
          targetStudent = B;
          if (A && A !== B) {
            run.scopeNotes.push(`已按显式指定（pinnedIds）切换到页面学生：${run.idToEntity.get(B)?.label || '页面学生'}`);
          }
          focus.studentId = B;
        } else if (A && pinned.includes(A)) {
          targetStudent = A;
          if (B && A !== B) {
            run.scopeNotes.push(
              `会话锁定对象为 ${run.idToEntity.get(A)?.label || '锁定学生A'}，页面已变为 ${run.idToEntity.get(B)?.label || '学生B'}（保持锁定对象，不串档）`
            );
          }
          focus.studentId = A;
        } else {
          targetStudent = A || B;
          if (targetStudent) focus.studentId = targetStudent;
        }
      } else if (mode === 'EXPLICIT_QUERY') {
        targetStudent = B || A;
        if (A && B && A !== B) {
          run.scopeNotes.push(`已切换到页面学生：${run.idToEntity.get(B)?.label || B}`);
        }
        if (targetStudent) focus.studentId = targetStudent;
      } else if (mode === 'PINNED') {
        targetStudent = A || B;
        if (A && B && A !== B) {
          run.scopeNotes.push(
            `会话锁定对象为 ${run.idToEntity.get(A)?.label || '锁定学生'}，页面已变为 ${run.idToEntity.get(B)?.label || '新页面学生'}（保持 PINNED 锁定）`
          );
        }
        if (targetStudent) focus.studentId = targetStudent;
      } else {
        // FOLLOW_PAGE default
        if (!A && B) {
          targetStudent = B;
          focus.studentId = B;
        } else if (A && !B) {
          targetStudent = A;
          focus.studentId = A;
        } else if (A && B && A === B) {
          targetStudent = A;
          focus.studentId = A;
        } else if (A && B && A !== B) {
          const hasPronoun = /他|她|他的|她的|这位|继续|那|该生/.test(userText);
          const nameB = run.idToEntity.get(B)?.label;
          const nameA = run.idToEntity.get(A)?.label;
          const mentionsBName = Boolean(nameB && userText.includes(nameB));

          if (hasPronoun && !mentionsBName) {
            const options: ClarificationOptionInternal[] = [
              {
                alias: 'choice_prev',
                label: `继续讨论：${nameA || '此前学生A'}`,
                kind: 'student',
                realId: A,
                target: 'STUDENT'
              },
              {
                alias: 'choice_page',
                label: `切换到页面学生：${nameB || '当前页面学生B'}`,
                kind: 'student',
                realId: B,
                target: 'STUDENT'
              }
            ];
            await this.suspendForClarification(
              run,
              options,
              `会话此前正在讨论 ${nameA || '学生A'}，当前页面已切换为 ${nameB || '学生B'}。为避免把两名学生数据混淆，请确认本次讨论对象。`
            );
            if (run.cancelled || run.doneSent) return false;
            continue;
          } else if (mentionsBName) {
            targetStudent = B;
            focus.studentId = B;
            run.scopeNotes.push(`已切换到页面学生：${nameB}`);
          } else {
            targetStudent = A;
            focus.studentId = A;
            run.scopeNotes.push(
              `会话锁定对象为 ${nameA || '原讨论学生'}，页面已变为 ${nameB || '新页面学生'}（未静默切换讨论对象）`
            );
          }
        } else {
          targetStudent = A || B;
          if (targetStudent) focus.studentId = targetStudent;
        }
      }

      run.targetStudentId = targetStudent;
      run.matchedStudentIds = studentMatchItems.map((i) => i.id);
      run.explicitStudentMatch = explicitStudentMatch;

      // Exam / class / subject focus.
      const explicitExamMatch = examMatchItems[0]?.id;
      run.explicitExamMatch = explicitExamMatch;
      run.targetExamId =
        run.lockedTargetExamId ||
        explicitExamMatch ||
        frozen.examId ||
        focus.examId;
      if (run.targetExamId) focus.examId = run.targetExamId;

      run.targetClassId = frozen.classId || focus.classId;
      if (run.targetClassId) focus.classId = run.targetClassId;

      run.subjectCode = parseSubjectCodeFromText(userText) || focus.subjectCode || frozen.subjectCode;
      if (run.subjectCode) focus.subjectCode = run.subjectCode;

      run.rankScope =
        parseRankScopeFromText(userText) ||
        frozen.rankScope ||
        focus.rankScope ||
        ('SCHOOL' as ScopeType);
      focus.rankScope = run.rankScope;

      this.sessionFocus.set(run.sessionId, { ...focus });
      run.lastFocus = { ...focus };

      // Pre-register primary anonymous refs deterministically (stu_1 = current student, exam_1 = current exam).
      if (run.targetStudentId) run.aliases.register('student', run.targetStudentId);
      if (run.targetExamId) run.aliases.register('exam', run.targetExamId);
      if (frozen.baselineExamId) run.aliases.register('exam', frozen.baselineExamId);
      if (run.targetClassId) run.aliases.register('class', run.targetClassId);

      return true;
    }

    return true;
  }

  private async loadRecentHistory(run: RunRecord): Promise<void> {
    try {
      const probe = await this.deps.bridge.listMessages(run.sessionId, 1, 1);
      const total = typeof probe?.total === 'number' ? probe.total : 0;
      if (total <= 0) return;
      const pageSize = 20;
      const lastPage = Math.max(1, Math.ceil(total / pageSize));
      const res = await this.deps.bridge.listMessages(run.sessionId, lastPage, pageSize);
      const items = Array.isArray(res?.items) ? res.items : [];
      const history: Array<{ role: 'user' | 'assistant'; text: string; localText?: string }> = [];
      for (const m of items) {
        const rec = m as Record<string, unknown>;
        const role = rec.role === 'USER' ? 'user' : rec.role === 'ASSISTANT' ? 'assistant' : null;
        if (!role) continue;
        if (role === 'user' && rec.requestId === run.clientRequestId) continue;
        const sanitized = String(rec.sanitizedContent ?? rec.sanitized_content ?? '').trim();
        const local = String(rec.localContent ?? rec.local_content ?? rec.local_content_nullable ?? '').trim();
        const text = (sanitized || local).slice(0, 1500);
        if (!text) continue;
        history.push({ role, text, ...(local ? { localText: local.slice(0, 1500) } : {}) });
      }
      if (history.length) run.recentHistory = history.slice(-8);
    } catch {
      // 历史对话仅用于多轮理解，读取失败不影响当前问题。
    }
  }

  private async suspendForClarification(
    run: RunRecord,
    options: ClarificationOptionInternal[],
    message: string
  ): Promise<void> {
    const token = newId();
    const entry: PendingClarification = {
      token,
      runId: run.runId,
      sessionId: run.sessionId,
      options: options.map((o) => ({ ...o }))
    };
    this.pendingClarifications.set(token, entry);

    await this.ensureSessionAndUserMessage(run);
    if (run.cancelled || run.doneSent) return;

    this.setState(run, 'NEEDS_CLARIFICATION', message);
    this.emitEvent(run, {
      type: 'CLARIFICATION',
      clarificationToken: token,
      options: options.map((o) => ({ alias: o.alias, label: o.label, kind: o.kind }))
    });

    await new Promise<void>((resolve) => {
      run.wakeClarification = () => {
        resolve();
      };
    });
    run.wakeClarification = undefined;
  }

  async waitForRun(runId: string, timeoutMs = 30000): Promise<AIResult> {
    const run = this.runs.get(runId);
    if (!run) {
      throw new AppError('NOT_FOUND', '未找到对应的 AI 运行或结果已过期清理');
    }
    if (run.doneSent && run.result) return run.result;

    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const timeoutPromise = new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new AppError('MODEL_TIMEOUT', `等待 AI 运行完成超时（runId 状态：${run.state}）`, { retryable: true }));
        }, timeoutMs);
        if (typeof (timer as any)?.unref === 'function') (timer as any).unref();
      });
      return await Promise.race([run.promise, timeoutPromise]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  getRunState(runId: string): { runId: string; state: AIRunState; result?: AIResult } {
    const run = this.runs.get(runId);
    if (!run) throw new AppError('NOT_FOUND', '未找到对应的 AI 运行');
    return { runId, state: run.state, ...(run.result ? { result: run.result } : {}) };
  }

  async resolveClarification(input: {
    runId?: string;
    clarificationToken: string;
    selectedAlias: string;
  }): Promise<{ ok: boolean; runId: string }> {
    if (!input || typeof input.clarificationToken !== 'string' || !input.clarificationToken || typeof input.selectedAlias !== 'string') {
      throw new AppError('INVALID_ARGUMENT', '澄清确认参数不合法');
    }
    const entry = this.pendingClarifications.get(input.clarificationToken);
    if (!entry) {
      throw new AppError('INVALID_ARGUMENT', '澄清令牌不存在、已使用或已失效');
    }
    if (input.runId && input.runId !== entry.runId) {
      throw new AppError('INVALID_ARGUMENT', '澄清令牌与指定的 runId 不匹配');
    }
    const option = entry.options.find((o) => o.alias === input.selectedAlias);
    if (!option) {
      throw new AppError('INVALID_ARGUMENT', '所选澄清选项别名不在候选列表中，已拒绝');
    }

    // Consume token once selection is valid.
    this.pendingClarifications.delete(input.clarificationToken);
    const run = this.runs.get(entry.runId);
    const focus = this.sessionFocus.get(entry.sessionId) || { ...(run?.lastFocus || {}) };

    if (option.realId) {
      if (option.target === 'STUDENT' || option.kind === 'student') {
        focus.studentId = option.realId;
        if (run) {
          run.lockedTargetStudentId = option.realId;
          run.targetStudentId = option.realId;
          run.aliases.register('student', option.realId);
          const localName = run.idToEntity.get(option.realId)?.label || option.label;
          const note =
            option.alias === 'choice_page'
              ? `已切换到页面学生：${localName}`
              : option.alias === 'choice_prev'
                ? `继续讨论此前学生：${localName}`
                : `已按教师确认选择学生：${option.label}`;
          if (!run.scopeNotes.includes(note)) run.scopeNotes.push(note);
        }
      } else if (option.target === 'EXAM' || option.kind === 'exam') {
        focus.examId = option.realId;
        if (run) {
          run.lockedTargetExamId = option.realId;
          run.targetExamId = option.realId;
          run.aliases.register('exam', option.realId);
          const note = `已按教师确认选择考试：${option.label}`;
          if (!run.scopeNotes.includes(note)) run.scopeNotes.push(note);
        }
      }
    }

    this.sessionFocus.set(entry.sessionId, { ...focus });
    if (run) run.lastFocus = { ...focus };

    const wake = run?.wakeClarification;
    if (run) run.wakeClarification = undefined;
    if (wake) wake();

    return { ok: true, runId: entry.runId };
  }

  async authorize(input: {
    consentToken: string;
    decision: 'APPROVE' | 'REJECT';
    categories?: string[];
    rememberForSession?: boolean;
  }): Promise<{ ok: boolean; runId: string; consentId?: string }> {
    if (
      !input ||
      typeof input.consentToken !== 'string' ||
      !input.consentToken ||
      (input.decision !== 'APPROVE' && input.decision !== 'REJECT')
    ) {
      throw new AppError('INVALID_ARGUMENT', '授权确认参数不合法');
    }
    const entry = this.pendingConsents.get(input.consentToken);
    if (!entry) {
      throw new AppError('INVALID_ARGUMENT', '授权令牌不存在、已消费或已失效（防重放保护）');
    }

    // Single-use consumption: delete immediately.
    this.pendingConsents.delete(input.consentToken);
    this.standaloneSeq.delete(entry.runId);

    const run = this.runs.get(entry.runId);
    if (input.decision === 'REJECT' || run?.cancelled) {
      entry.resolve({ approved: false, cancelled: run?.cancelled === true });
      return { ok: true, runId: entry.runId };
    }

    // Intersection with originally requested categories; never expand beyond requested!
    const categories = input.categories
      ? entry.requestedCategories.filter((c) => input.categories!.includes(c))
      : [...entry.requestedCategories];

    const now = this.nowMs();
    const consent: ConsentRecord = {
      id: input.consentToken,
      profileId: entry.profileId,
      targetOrigin: entry.targetOrigin,
      scopeKey: structuredClone(entry.scopeKey), // fixed local scope recorded at request time
      categories,
      createdAt: now,
      expiresAt: now + (input.rememberForSession ? 30 * 60 * 1000 : 10 * 60 * 1000),
      perRunId: input.rememberForSession ? null : entry.runId,
      sessionId: entry.sessionId
    };

    // Prune expired consents.
    for (const [id, c] of this.consents) {
      if (c.expiresAt <= now) this.consents.delete(id);
    }
    this.consents.set(consent.id, consent);

    entry.resolve({ approved: true, consent });
    return { ok: true, runId: entry.runId, consentId: consent.id };
  }

  async cancel(runId: string): Promise<{ runId: string; cancelled: boolean; state: string }> {
    const run = this.runs.get(runId);
    if (!run) return { runId, cancelled: false, state: 'NOT_FOUND' };
    if (run.doneSent || run.finishing) {
      return { runId, cancelled: false, state: run.result?.state || run.state };
    }
    await this.cancelRunInternal(run);
    return { runId, cancelled: true, state: 'CANCELLED' };
  }

  async getEvidence(input: { runId?: string; evidenceId: string }): Promise<EvidenceDetail> {
    if (!input || typeof input.evidenceId !== 'string' || !input.evidenceId) {
      throw new AppError('INVALID_ARGUMENT', '查询证据需要 evidenceId');
    }
    if (input.runId !== undefined && (typeof input.runId !== 'string' || !input.runId)) {
      throw new AppError('INVALID_ARGUMENT', 'runId 格式不合法');
    }
    if (this.clearedEvidenceIds.has(input.evidenceId)) {
      throw new AppError('NOT_FOUND', '证据不属于该运行或已被清理');
    }

    let rec: Record<string, unknown> | null = null;
    try {
      rec = await this.deps.bridge.getEvidenceRecord(input.evidenceId);
    } catch {
      rec = null;
    }

    if (rec) {
      const recRunId = String(rec.runId ?? rec.run_id ?? '');
      if (input.runId && recRunId !== input.runId) {
        throw new AppError('NOT_FOUND', '证据不属于该运行或已被清理');
      }
      // Always build detail from the persisted record so historical sessions (even before a restart) show real rows.
      const toolName = String(rec.toolName ?? rec.tool_name ?? '');
      const dataRevision = Number(rec.dataRevision ?? rec.data_revision ?? 0);
      const metricVersion = String(rec.metricVersion ?? rec.metric_version ?? METRIC_VERSION);
      const q: any = safeParseJson(rec.queryResultJson ?? rec.query_result_json, {});
      const scopeParsed = safeParseJson(rec.scopeJson ?? rec.scope_json, null);
      const scope: AnalysisScope =
        scopeParsed && typeof scopeParsed === 'object' && Array.isArray(scopeParsed.examIds)
          ? (scopeParsed as AnalysisScope)
          : { examIds: [], populationMode: 'EXAM_PARTICIPANTS' };
      const sourceRefsRaw = safeParseJson(rec.sourceRefIdsJson ?? rec.source_ref_ids_json, []);
      const sourceRefs: string[] = Array.isArray(sourceRefsRaw) ? sourceRefsRaw.filter((s) => typeof s === 'string') : [];
      const cardPart = q && typeof q === 'object' ? q.card : undefined;
      const rows: Record<string, unknown>[] = q && Array.isArray(q.rows) ? q.rows : [];
      const summary = q && q.summary && typeof q.summary === 'object' ? (q.summary as Record<string, unknown>) : undefined;
      let totalCount = typeof q?.totalCount === 'number' ? q.totalCount
        : typeof cardPart?.totalCount === 'number' ? cardPart.totalCount
          : typeof summary?.totalCount === 'number' ? summary.totalCount : -1;
      if (totalCount < 0) {
        const m = String(cardPart?.querySummary || '').match(/总计\s*(\d+)\s*条/);
        totalCount = m ? Number(m[1]) : rows.length;
      }
      const values = Array.isArray(cardPart?.values)
        ? (cardPart.values as EvidenceCard['values'])
        : extractMetricValuesFromRows(rows, sourceRefs);
      const card: EvidenceCard = {
        evidenceId: String(rec.id || input.evidenceId),
        label: cardPart?.label || (q && q.label) || '本地核查证据',
        querySummary: cardPart?.querySummary || (q && q.querySummary) || `本地工具 ${toolName} 证据记录`,
        dataRevision,
        metricVersion,
        scope,
        values,
        sourceRefs,
        ...(cardPart?.localAction ? { localAction: cardPart.localAction } : {}),
        ...(cardPart?.previewColumns ? { previewColumns: cardPart.previewColumns } : {}),
        ...(cardPart?.previewRows ? { previewRows: cardPart.previewRows } : {}),
        rowCount: rows.length,
        totalCount
      };
      const factTable = buildLocalFactTable(toolName, rows, { ...(summary || {}), totalCount }, card, []);
      if (!card.previewColumns) card.previewColumns = (factTable.columns || []).slice(0, 4);
      if (!card.previewRows) {
        card.previewRows = (factTable.rows || []).slice(0, 2).map((row) => {
          const o: Record<string, string | number | null> = {};
          for (const c of card.previewColumns || []) o[c] = row[c] ?? null;
          return o;
        });
      }
      const sourceDetails: EvidenceSourceDetail[] = Array.isArray(rec.sourceDetails) ? (rec.sourceDetails as EvidenceSourceDetail[]) : [];
      return {
        ...card,
        toolName,
        rowCount: rows.length,
        totalCount,
        factTable,
        ...(summary ? { summary } : {}),
        sourceDetails,
        sourceRefCount: sourceRefs.length
      };
    }

    // Fallback for in-memory-only runs (evidence persistence intentionally skipped).
    const run = input.runId
      ? this.runs.get(input.runId)
      : [...this.runs.values()].find((r) => Boolean(r.store.getMeta(input.evidenceId)));
    const meta = run?.store.getMeta(input.evidenceId);
    if (!run || !meta || (input.runId && run.runId !== input.runId)) {
      throw new AppError('NOT_FOUND', '证据不属于该运行或已被清理');
    }
    const factTable = meta.factTable || buildLocalFactTable(meta.tool, meta.rows, meta.summary || {}, meta.card, []);
    const rowCount = meta.rows.length;
    const totalCount = meta.card.totalCount ?? (typeof meta.summary?.totalCount === 'number' ? meta.summary.totalCount : rowCount);
    const previewRows = meta.card.previewRows || (factTable.rows || []).slice(0, 2);
    return {
      ...meta.card,
      previewColumns: meta.card.previewColumns || (factTable.columns || []).slice(0, 4),
      previewRows,
      rowCount,
      totalCount,
      toolName: meta.tool,
      factTable,
      ...(meta.summary ? { summary: meta.summary } : {}),
      sourceDetails: [],
      sourceRefCount: meta.card.sourceRefs?.length || 0
    };
  }

  listProfiles(): ModelProfile[] {
    const list = [...this.profileStore.profiles.values()]
      .sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id))
      .map((p) => this.profileStore.toPublicProfile(p));
    list.push(createLocalDeterministicProfile());
    return list;
  }

  async saveProfile(input: {
    profile: Partial<ModelProfile> & Record<string, unknown>;
    apiKey?: string;
    persistCredential?: boolean;
  }): Promise<ModelProfile> {
    await this.ensureInitialized();
    return this.profileStore.saveProfile(input);
  }

  async deleteProfile(profileId: string): Promise<{ deleted: boolean }> {
    await this.ensureInitialized();
    const res = await this.profileStore.deleteProfile(profileId);
    for (const [id, c] of this.consents) {
      if (c.profileId === profileId) this.consents.delete(id);
    }
    return res;
  }

  async testProfile(input: {
    profileId?: string;
    profile?: Partial<ModelProfile> & Record<string, unknown>;
    apiKey?: string;
  }): Promise<{
    ok: boolean;
    latencyMs?: number;
    toolsSupported?: boolean;
    jsonSupported?: boolean;
    streamSupported?: boolean;
    message: string;
    code?: string;
  }> {
    await this.ensureInitialized();
    if (this.disabled) {
      return { ok: false, message: 'AI 功能已被禁用', code: 'NOT_AUTHORIZED' };
    }

    let candidate: ModelProfile | undefined;
    if (input.profile && typeof input.profile === 'object') {
      const baseId = input.profile.id || input.profileId;
      const existing = baseId ? this.profileStore.profiles.get(String(baseId)) : undefined;
      const merged: Partial<ModelProfile> = { ...(existing || {}), ...input.profile };
      try {
        const allowLocalHttp = Boolean(merged.allowLocalHttp);
        const baseUrl = normalizeBaseUrl(String(merged.baseUrl || ''), { allowLocalHttp });
        candidate = {
          id: typeof merged.id === 'string' && merged.id ? merged.id : 'unsaved-probe',
          name: String(merged.name || existing?.name || '未命名模型'),
          baseUrl,
          model: String(merged.model || existing?.model || ''),
          serviceMode: (merged.serviceMode as ModelProfile['serviceMode']) || existing?.serviceMode || 'EXTERNAL',
          enabled: merged.enabled !== false,
          allowTools: merged.allowTools !== false,
          useStreaming: Boolean(merged.useStreaming),
          timeoutMs:
            typeof merged.timeoutMs === 'number' && merged.timeoutMs >= 100 && merged.timeoutMs <= 300000
              ? merged.timeoutMs
              : 15000,
          maxOutputTokens:
            typeof merged.maxOutputTokens === 'number' && merged.maxOutputTokens >= 64
              ? merged.maxOutputTokens
              : 2048,
          egressPolicyId: merged.egressPolicyId || 'default',
          allowLocalHttp,
          hasCredential: false,
          credentialMasked: null,
          credentialStorage: 'NONE'
        };
        if (!candidate.model.trim()) {
          return { ok: false, message: '模型名称（model）不能为空', code: 'INVALID_ARGUMENT' };
        }
      } catch (err) {
        return {
          ok: false,
          message: err instanceof AppError ? err.message : '模型地址不合法',
          code: err instanceof AppError ? err.code : 'INVALID_ARGUMENT'
        };
      }
    } else if (input.profileId) {
      if (input.profileId === LOCAL_DETERMINISTIC_PROFILE_ID) {
        return { ok: true, message: '本地确定性助手为内置离线模式，无需网络连接即可进行真实数据查询', toolsSupported: false, jsonSupported: true };
      }
      const saved = this.profileStore.profiles.get(input.profileId);
      if (!saved) {
        return { ok: false, message: '未找到指定的模型配置', code: 'MODEL_NOT_CONFIGURED' };
      }
      candidate = saved;
    } else {
      return { ok: false, message: '请提供 profileId 或 profile 参数', code: 'INVALID_ARGUMENT' };
    }

    if (candidate.id === LOCAL_DETERMINISTIC_PROFILE_ID) {
      return { ok: true, message: '本地确定性助手为内置离线模式，无需网络连接', toolsSupported: false, jsonSupported: true };
    }

    const apiKey =
      input.apiKey !== undefined && input.apiKey !== null
        ? input.apiKey
        : await this.getApiKey(candidate.id);

    let result: Awaited<ReturnType<typeof testConnection>>;
    try {
      result = await testConnection(candidate, {
        ...(apiKey ? { apiKey } : {}),
        ...(this.deps.fetchImpl ? { fetchImpl: this.deps.fetchImpl } : {}),
        onBeforeFetch: () => this.checkAndConsumeBudget(candidate)
      });
    } finally {
      if (this.globalBudgetDirty) {
        this.globalBudgetDirty = false;
        try {
          await this.profileStore.persistState();
        } catch {
          // persistence is best-effort here; in-memory budget guard still blocks excess calls
        }
      }
    }

    if (this.profileStore.profiles.has(candidate.id)) {
      await this.profileStore.setLastTest(candidate.id, {
        ok: result.ok,
        at: new Date(this.nowMs()).toISOString(),
        latencyMs: result.latencyMs,
        toolsSupported: result.toolsSupported,
        jsonSupported: result.jsonSupported,
        message: result.message
      });
    }

    return {
      ok: result.ok,
      latencyMs: result.latencyMs,
      ...(result.toolsSupported !== undefined ? { toolsSupported: result.toolsSupported } : {}),
      ...(result.jsonSupported !== undefined ? { jsonSupported: result.jsonSupported } : {}),
      ...(result.streamSupported !== undefined ? { streamSupported: result.streamSupported } : {}),
      message: result.message,
      ...(result.code ? { code: result.code } : {})
    };
  }

  async setDisabled(disabled: boolean): Promise<{ disabled: boolean }> {
    await this.ensureInitialized();
    this.disabled = Boolean(disabled);
    await this.profileStore.setDisabled(this.disabled);

    if (this.disabled) {
      const active = [...this.runs.values()].filter((r) => !r.doneSent);
      await Promise.all(active.map((r) => this.cancelRunInternal(r)));
      this.consents.clear();
    }
    return { disabled: this.disabled };
  }

  async setEnabled(enabled: boolean): Promise<{ enabled: boolean; disabled: boolean }> {
    const res = await this.setDisabled(!enabled);
    return { enabled: !res.disabled, disabled: res.disabled };
  }

  /**
   * Process-exit cleanup: stop active AI work in memory WITHOUT persisting the disabled flag.
   * Persisting disabled=true here would turn AI off for the next launch after every normal exit.
   */
  async shutdownForExit(): Promise<void> {
    this.disabled = true;
    const active = [...this.runs.values()].filter((r) => !r.doneSent);
    await Promise.all(active.map((r) => this.cancelRunInternal(r).catch(() => undefined)));
    this.consents.clear();
    this.pendingConsents.clear();
    this.pendingClarifications.clear();
  }

  getStatus(): { enabled: boolean; disabled: boolean; activeRuns: number; workspaceId: string; runtimeEngine: AIRuntimeEngine } {
    let active = 0;
    for (const r of this.runs.values()) {
      if (!r.doneSent) active++;
    }
    return {
      enabled: !this.disabled,
      disabled: this.disabled,
      activeRuns: active,
      workspaceId: this.deps.getWorkspaceId(),
      runtimeEngine: this.runtimeEngine
    };
  }

  getRuntimeEngine(): { engine: AIRuntimeEngine; defaultEngine: AIRuntimeEngine } {
    return { engine: this.runtimeEngine, defaultEngine: 'langchain' };
  }

  private getDiagnosticService(): DiagnosticTaskService {
    if (!this.diagnosticTasks) {
      this.diagnosticTasks = new DiagnosticTaskService({
        dbPath: this.diagnosticDbPath, bridge: this.deps.bridge, workspaceId: this.deps.getWorkspaceId()
      });
    }
    return this.diagnosticTasks;
  }

  async startExamAnalysisTask(input: { examId: string; baselineExamId?: string | null; classId?: string | null; title?: string; dataRevision?: number }): Promise<DiagnosticTaskDTO> {
    return this.getDiagnosticService().startExamAnalysis(input);
  }

  async startFollowupReviewTask(input: { studentId?: string | null; classId?: string | null; examId?: string | null; title?: string; dataRevision?: number }): Promise<DiagnosticTaskDTO> {
    return this.getDiagnosticService().startFollowupReview(input);
  }

  async resumeDiagnosticTask(input: { taskId: string; decision: 'APPROVED' | 'REJECTED'; note?: string; editedBody?: string; createFollowup?: boolean }): Promise<DiagnosticTaskDTO> {
    return this.getDiagnosticService().resumeTask(input);
  }

  getDiagnosticTask(input: { taskId: string }): DiagnosticTaskDTO {
    return this.getDiagnosticService().getTask(input.taskId);
  }

  listDiagnosticTasks(input?: { limit?: number }): DiagnosticTaskDTO[] {
    return this.getDiagnosticService().listTasks(input || {});
  }

  cancelDiagnosticTask(input: { taskId: string }): DiagnosticTaskDTO {
    return this.getDiagnosticService().cancelTask(input.taskId);
  }

  async clearDiagnosticTasks(): Promise<{ deleted: number }> {
    if (!this.diagnosticTasks) return { deleted: 0 };
    return this.diagnosticTasks.clearTasks();
  }

  async setRuntimeEngine(engine: AIRuntimeEngine): Promise<{ engine: AIRuntimeEngine }> {
    if (engine !== 'langchain' && engine !== 'legacy') throw new AppError('INVALID_ARGUMENT', 'AI 运行时引擎仅支持 langchain 或 legacy');
    this.runtimeEngine = engine;
    try {
      fs.mkdirSync(path.dirname(this.runtimeEnginePath), { recursive: true });
      fs.writeFileSync(this.runtimeEnginePath, JSON.stringify({ engine }, null, 2));
    } catch { /* keep in-memory for this session */ }
    return { engine: this.runtimeEngine };
  }

  async openSession(input: SessionScopeOpenInput): Promise<{ sessionId: string; scopeMode: string }> {
    const parsed = pageContextSchema.safeParse(input?.context);
    if (!parsed.success) {
      throw new AppError('INVALID_ARGUMENT', 'openSession 的 PageContext 不合法');
    }
    const context = parsed.data as PageContext;
    if (context.workspaceId !== this.deps.getWorkspaceId()) {
      throw new AppError('NOT_AUTHORIZED', '会话上下文工作区与当前工作区不一致');
    }
    const sessionId = input.sessionId || newId();
    if (typeof sessionId !== 'string' || !sessionId.trim() || sessionId.length > 80) {
      throw new AppError('INVALID_ARGUMENT', 'sessionId 不合法');
    }
    const scopeModeRaw = input.scopeMode || 'FOLLOW_PAGE';
    if (!['FOLLOW_PAGE', 'PINNED', 'EXPLICIT_QUERY'].includes(scopeModeRaw)) {
      throw new AppError('INVALID_ARGUMENT', 'scopeMode 必须是 FOLLOW_PAGE、PINNED 或 EXPLICIT_QUERY');
    }
    const scopeMode = scopeModeRaw as 'FOLLOW_PAGE' | 'PINNED' | 'EXPLICIT_QUERY';
    this.sessionModes.set(sessionId, scopeMode);

    if (input.authorizedAccess) {
      this.sessionAuthorizedAccess.set(sessionId, {
        workspaceId: this.deps.getWorkspaceId(),
        allowCrossClass: Boolean(input.authorizedAccess.allowCrossClass),
        ...(input.authorizedAccess.allowedClassIds
          ? { allowedClassIds: input.authorizedAccess.allowedClassIds }
          : {})
      });
    }

    let existing: Record<string, unknown> | null = null;
    try {
      existing = await this.deps.bridge.getSession(sessionId);
    } catch {
      existing = null;
    }

    // Focus recovery on session open: restore persisted sessionFocus if exists so page A->B rules still apply.
    let focus = this.sessionFocus.get(sessionId);
    if (!focus && existing) {
      const ctxObj =
        (existing.context && typeof existing.context === 'object' ? (existing.context as Record<string, unknown>) : null) ||
        safeParseJson(existing.contextJson ?? existing.context_json, null);
      if (ctxObj && ctxObj.sessionFocus && typeof ctxObj.sessionFocus === 'object') {
        focus = { ...(ctxObj.sessionFocus as SessionFocus) };
      } else if (ctxObj && typeof ctxObj.lastStudentId === 'string') {
        focus = { studentId: ctxObj.lastStudentId };
      }
    }
    if (!focus) {
      focus = {
        ...(context.studentId ? { studentId: context.studentId } : {}),
        ...(context.classId ? { classId: context.classId } : {}),
        ...(context.examId ? { examId: context.examId } : {}),
        ...(context.subjectCode ? { subjectCode: context.subjectCode } : {}),
        ...(context.rankScope ? { rankScope: context.rankScope } : {})
      };
    }
    this.sessionFocus.set(sessionId, { ...focus });

    const title =
      (existing && typeof existing.title === 'string' && existing.title) ||
      this.sessionTitles.get(sessionId) ||
      `学情会话 ${new Date(this.nowMs()).toISOString().slice(0, 16).replace('T', ' ')}`;
    this.sessionTitles.set(sessionId, title);

    await this.deps.bridge.upsertSession({
      id: sessionId,
      title,
      contextJson: JSON.stringify({ ...context, sessionFocus: focus, lastStudentId: focus.studentId }),
      scopeMode,
      updatedAt: new Date(this.nowMs()).toISOString()
    });

    return { sessionId, scopeMode };
  }

  async listMessages(
    sessionId: string,
    page?: number,
    pageSize?: number
  ): Promise<{ items: Array<Record<string, unknown>>; total: number }> {
    if (typeof sessionId !== 'string' || !sessionId) throw new AppError('INVALID_ARGUMENT', 'sessionId 不能为空');
    return this.deps.bridge.listMessages(sessionId, page, pageSize);
  }

  async listSessions(options?: { search?: string; limit?: number }): Promise<Array<Record<string, unknown>>> {
    return this.deps.bridge.listSessions(options);
  }

  async renameSession(sessionId: string, title: string): Promise<void> {
    if (typeof sessionId !== 'string' || !sessionId) throw new AppError('INVALID_ARGUMENT', 'sessionId 不能为空');
    if (typeof title !== 'string' || !title.trim() || title.trim().length > 80) {
      throw new AppError('INVALID_ARGUMENT', '会话名称不能为空且不超过 80 字符');
    }
    await this.deps.bridge.renameSession(sessionId, title.trim());
    this.sessionTitles.set(sessionId, title.trim());
  }

  async clearHistory(input: {
    sessionId?: string;
    scope?: 'SESSION' | 'ALL';
    confirm: boolean;
    guard?: { expectedRevision: number; reason?: string };
  }): Promise<{ deletedSessions: number; deletedMessages: number; deletedEvidence: number }> {
    if (!input || input.confirm !== true) {
      throw new AppError('NOT_AUTHORIZED', '清理会话需要明确确认（confirm=true）');
    }
    const scope = input.scope || 'SESSION';
    if (scope !== 'ALL' && (typeof input.sessionId !== 'string' || !input.sessionId)) {
      throw new AppError('INVALID_ARGUMENT', '清理单个会话必须提供 sessionId');
    }

    if (input.guard && typeof input.guard.expectedRevision === 'number') {
      try {
        const rev = await this.deps.bridge.getDataRevision();
        if (rev !== input.guard.expectedRevision) {
          throw new AppError('STALE_REVISION', '数据版本已变化，请刷新确认后再清理历史');
        }
      } catch (err) {
        if (err instanceof AppError && err.code === 'STALE_REVISION') throw err;
      }
    }

    const wsId = this.deps.getWorkspaceId();
    let sessionIds: string[] = [];
    if (scope === 'ALL') {
      try {
        const list = await this.deps.bridge.listSessions({ limit: 200 });
        sessionIds = list
          .filter((s) => {
            const ctx = safeParseJson(s.contextJson ?? s.context_json, null);
            if (ctx && typeof ctx.workspaceId === 'string' && ctx.workspaceId !== wsId) return false;
            return typeof s.id === 'string';
          })
          .map((s) => String(s.id));
      } catch {
        sessionIds = [];
      }
      for (const r of this.runs.values()) {
        if (r.frozenContext.workspaceId === wsId && !sessionIds.includes(r.sessionId)) sessionIds.push(r.sessionId);
      }
    } else {
      sessionIds = [input.sessionId!];
    }

    const sessionSet = new Set(sessionIds);
    const affectedRuns = [...this.runs.values()].filter((r) => sessionSet.has(r.sessionId));

    // Collect evidence IDs tied to these sessions before cancelling/deleting.
    for (const r of affectedRuns) {
      for (const c of r.store.cards) this.clearedEvidenceIds.add(c.evidenceId);
      try {
        const evs = await this.deps.bridge.listEvidenceByRun(r.runId);
        for (const ev of evs) {
          const sid = String(ev.sessionId ?? ev.session_id ?? r.sessionId);
          if (sessionSet.has(sid) && typeof ev.id === 'string') this.clearedEvidenceIds.add(ev.id);
        }
      } catch {
        // ignore
      }
    }

    // Cancel active runs in these sessions and wait for them to finish so no late writes happen after deletion.
    for (const r of affectedRuns) {
      if (!r.doneSent) await this.cancelRunInternal(r);
    }
    await Promise.all(affectedRuns.map((r) => r.promise.catch(() => undefined)));

    if (scope === 'ALL' && this.diagnosticTasks) {
      try { await this.diagnosticTasks.clearTasks(); } catch { /* checkpoint cleanup best-effort */ }
    }
    const result = await this.deps.bridge.deleteSessionData(sessionIds);

    for (const sid of sessionIds) {
      this.sessionFocus.delete(sid);
      this.sessionAuthorizedAccess.delete(sid);
    }
    if (scope === 'ALL') {
      this.consents.clear();
    } else {
      for (const [id, c] of this.consents) {
        if (c.sessionId && sessionSet.has(c.sessionId)) this.consents.delete(id);
      }
    }

    return {
      deletedSessions: Number(result?.deletedSessions ?? 0),
      deletedMessages: Number(result?.deletedMessages ?? 0),
      deletedEvidence: Number(result?.deletedEvidence ?? 0)
    };
  }

  async suggestKnowledgeTags(input: {
    questionId: string;
    profileId?: string;
    subjectCode?: string;
    stemText?: string;
    answerText?: string;
    candidateTags?: Array<{ tagId: string; code: string; label: string }>;
    egressConsentId?: string;
  }): Promise<{
    suggestions: Array<{ tagId: string; rationale: string; uncertainty: string }>;
    source: 'MODEL' | 'UNAVAILABLE';
    droppedUnknownTagCount: number;
    error?: string;
  }> {
    await this.ensureInitialized();
    if (this.disabled) {
      return { source: 'UNAVAILABLE', suggestions: [], droppedUnknownTagCount: 0, error: 'AI 功能已被禁用' };
    }
    if (!input || typeof input.questionId !== 'string' || !input.questionId) {
      return { source: 'UNAVAILABLE', suggestions: [], droppedUnknownTagCount: 0, error: '缺少有效的 questionId' };
    }
    if (input.profileId === LOCAL_DETERMINISTIC_PROFILE_ID) {
      return {
        source: 'UNAVAILABLE',
        suggestions: [],
        droppedUnknownTagCount: 0,
        error: '本地确定性助手为离线规则查询，不提供 AI 标签建议（不伪造 AI 结果）'
      };
    }
    const profile = input.profileId
      ? this.profileStore.profiles.get(input.profileId)
      : this.findPurposeProfile('TAGGING');
    if (!profile || !profile.enabled) {
      return {
        source: 'UNAVAILABLE',
        suggestions: [],
        droppedUnknownTagCount: 0,
        error: '模型未配置或未启用，无法生成知识点标签建议（不伪造 AI 建议）'
      };
    }

    let subjectCode = input.subjectCode;
    let stemText = input.stemText;
    let answerText = input.answerText;
    let candidateTags = input.candidateTags;

    if ((!stemText || !candidateTags?.length) && this.deps.getQuestionCatalogAndText) {
      try {
        const info = await this.deps.getQuestionCatalogAndText(input.questionId);
        if (info) {
          subjectCode = subjectCode || info.subjectCode;
          stemText = stemText || info.stemText;
          answerText = answerText !== undefined ? answerText : info.answerText;
          candidateTags = candidateTags?.length ? candidateTags : info.candidateTags;
        }
      } catch {
        // ignore catalog lookup error
      }
    }

    if (!stemText || !stemText.trim() || !candidateTags || !candidateTags.length) {
      return {
        source: 'UNAVAILABLE',
        suggestions: [],
        droppedUnknownTagCount: 0,
        error: '缺少题干文本或候选标签列表，无法生成知识点标签建议'
      };
    }

    // Collect local identifiers for redaction (0 egress).
    const localIds = new Set<string>();
    try {
      const dir = await this.deps.bridge.entityDirectory({
        workspaceId: this.deps.getWorkspaceId(),
        kinds: ['student'],
        limit: 100
      });
      for (const d of dir) {
        if (d.label && d.label.length >= 2) localIds.add(d.label);
        if (d.id) localIds.add(d.id);
        if (d.extra) {
          for (const v of Object.values(d.extra)) {
            if (typeof v === 'string' && /^\d{6,}$/.test(v)) localIds.add(v);
          }
        }
      }
    } catch {
      // ignore
    }

    const sanitizeSnippet = (raw: string, maxLen: number) =>
      redactText(raw.slice(0, maxLen), [...localIds])
        .replace(/sk-[A-Za-z0-9_-]{4,}/g, '[密钥已移除]')
        .replace(/[A-Za-z]:\\[^\s"']*/g, '[路径已移除]');

    const stemClean = sanitizeSnippet(stemText, 4000);
    const answerClean = answerText ? sanitizeSnippet(answerText, 2000) : '';

    const candidates = candidateTags
      .filter((t) => t && typeof t.tagId === 'string' && t.tagId)
      .map((t) => ({ tagId: String(t.tagId), code: String(t.code || ''), label: String(t.label || '') }))
      .slice(0, 200);

    let endpoint: string;
    try {
      endpoint = normalizeBaseUrl(profile.baseUrl, { allowLocalHttp: profile.allowLocalHttp });
    } catch (err) {
      return {
        source: 'UNAVAILABLE',
        suggestions: [],
        droppedUnknownTagCount: 0,
        error: err instanceof AppError ? err.message : '模型服务地址不合法'
      };
    }
    const targetOrigin = new URL(endpoint).origin;
    const targetHost = new URL(endpoint).host;

    const scopeKey: ConsentScopeKey = {
      workspaceId: this.deps.getWorkspaceId(),
      studentIds: [],
      classIds: [],
      examIds: [],
      resolvedStudentIds: []
    };

    let consent: ConsentRecord | undefined;
    if (input.egressConsentId) {
      const rec = this.consents.get(input.egressConsentId);
      if (
        rec &&
        rec.expiresAt > this.nowMs() &&
        rec.profileId === profile.id &&
        rec.targetOrigin === targetOrigin &&
        rec.perRunId === null &&
        rec.categories.includes('QUESTION_TEXT')
      ) {
        consent = rec;
      }
    }

    if (!consent) {
      const scopeSummary = `【知识点标签建议出站确认】目标主机：${targetHost}；数据类别：题干/答案片段（已脱敏姓名、号码、路径）与候选标签字典；题目范围：当前选中题目 1 道（不包含学生成绩与作答名单）；有效期：单次 10 分钟或本会话 30 分钟。`;
      const res = await this.requestConsentAndWait({
        runId: `tagrun_${newId()}`,
        sessionId: 'tag-suggest',
        profile,
        targetOrigin,
        targetHost,
        categories: ['QUESTION_TEXT'],
        scopeKey,
        scopeSummary
      });
      if (!res.approved || !res.consent) {
        return { source: 'UNAVAILABLE', suggestions: [], droppedUnknownTagCount: 0, error: '未获得题干出站授权，未调用模型（0 次网络请求）' };
      }
      consent = res.consent;
    }

    if (!consent.categories.includes('QUESTION_TEXT')) {
      return { source: 'UNAVAILABLE', suggestions: [], droppedUnknownTagCount: 0, error: '授权类别未包含 QUESTION_TEXT，题干未外发' };
    }

    const apiKey = await this.getApiKey(profile.id);
    let modelRes: Awaited<ReturnType<typeof requestChatCompletion>>;
    try {
      modelRes = await requestChatCompletion(
        { ...profile, useStreaming: false },
        {
          messages: [
            {
              role: 'system',
              content:
                '你是知识点标签辅助标注助手。仅根据给出的题干/答案片段和候选标签列表建议标签，不要发明候选之外的标签。只输出 JSON：{"suggestions":[{"tagId":"候选tagId或tagCode","rationale":"理由","uncertainty":"不确定性说明"}]}。'
            },
            {
              role: 'user',
              content: JSON.stringify({
                stem: stemClean,
                ...(answerClean ? { answer: answerClean } : {}),
                subjectCode: subjectCode || undefined,
                candidates: candidates.map((c) => ({ tagId: c.tagId, code: c.code, label: c.label }))
              })
            }
          ]
        },
        {
          ...(this.deps.fetchImpl ? { fetchImpl: this.deps.fetchImpl } : {}),
          ...(apiKey ? { apiKey } : {}),
          onBeforeFetch: () => this.checkAndConsumeBudget(profile)
        }
      );
    } catch (err) {
      if (this.globalBudgetDirty) {
        this.globalBudgetDirty = false;
        try {
          await this.profileStore.persistState();
        } catch {
          // ignore
        }
      }
      const msg = err instanceof AppError ? err.message : '模型服务不可用或网络异常，未能生成标签建议';
      return { source: 'UNAVAILABLE', suggestions: [], droppedUnknownTagCount: 0, error: msg };
    }

    if (this.globalBudgetDirty) {
      this.globalBudgetDirty = false;
      try {
        await this.profileStore.persistState();
      } catch {
        // ignore
      }
    }

    let parsed: any;
    try {
      parsed = extractJsonFromText(modelRes.content);
    } catch {
      return { source: 'UNAVAILABLE', suggestions: [], droppedUnknownTagCount: 0, error: '模型返回的建议格式不是合法 JSON' };
    }
    const rawSuggestions = Array.isArray(parsed) ? parsed : parsed && Array.isArray(parsed.suggestions) ? parsed.suggestions : null;
    if (!rawSuggestions) {
      return { source: 'UNAVAILABLE', suggestions: [], droppedUnknownTagCount: 0, error: '模型返回 JSON 缺少 suggestions 数组' };
    }

    const suggestions: Array<{ tagId: string; rationale: string; uncertainty: string }> = [];
    let droppedUnknownTagCount = 0;
    const seenTagIds = new Set<string>();

    for (const item of rawSuggestions.slice(0, 100)) {
      if (!item || typeof item !== 'object') {
        droppedUnknownTagCount++;
        continue;
      }
      const tid = typeof item.tagId === 'string' ? item.tagId : undefined;
      const tcode = typeof item.tagCode === 'string' ? item.tagCode : undefined;
      const matched =
        (tid ? candidates.find((c) => c.tagId === tid) : undefined) ||
        (tcode ? candidates.find((c) => c.code === tcode) : undefined);
      if (!matched) {
        droppedUnknownTagCount++;
        continue;
      }
      if (seenTagIds.has(matched.tagId)) continue;
      seenTagIds.add(matched.tagId);
      suggestions.push({
        tagId: matched.tagId,
        rationale: String(item.rationale ?? '').slice(0, 500),
        uncertainty: String(item.uncertainty ?? '').slice(0, 500)
      });
    }

    if (suggestions.length > 0 && this.deps.proposeQuestionTags) {
      try {
        await this.deps.proposeQuestionTags(
          input.questionId,
          suggestions.map((s) => s.tagId),
          {
            rationale: suggestions.map((s) => s.rationale).filter(Boolean).join('；').slice(0, 1000) || 'AI 标签建议（待教师确认）',
            uncertainty:
              suggestions.map((s) => s.uncertainty).filter(Boolean).join('；').slice(0, 1000) || 'AI 建议存在不确定性，需教师核查'
          }
        );
      } catch {
        return {
          suggestions,
          source: 'MODEL',
          droppedUnknownTagCount,
          error: '标签建议已生成，但写入待确认（PROPOSED）队列失败；未改动任何已确认标签'
        };
      }
    }

    return { suggestions, source: 'MODEL', droppedUnknownTagCount };
  }

  private async gatherEvidenceForDraft(evidenceIds: string[]): Promise<
    Array<{ evidenceId: string; label: string; rows: Record<string, unknown>[]; summary?: Record<string, unknown>; tool: string; egressClass: 'AGGREGATE' | 'INDIVIDUAL_DETAIL' }>
  > {
    const out: Array<{
      evidenceId: string;
      label: string;
      rows: Record<string, unknown>[];
      summary?: Record<string, unknown>;
      tool: string;
      egressClass: 'AGGREGATE' | 'INDIVIDUAL_DETAIL';
    }> = [];
    const seen = new Set<string>();

    for (const id of (evidenceIds || []).slice(0, 50)) {
      if (typeof id !== 'string' || !id || seen.has(id) || this.clearedEvidenceIds.has(id)) continue;
      seen.add(id);

      let foundFromRun: (typeof out)[number] | undefined;
      for (const r of this.runs.values()) {
        const meta = r.store.getMeta(id);
        if (meta) {
          foundFromRun = {
            evidenceId: id,
            label: meta.card.label,
            rows: meta.rows,
            ...(meta.summary ? { summary: meta.summary } : {}),
            tool: meta.tool,
            egressClass: meta.egressClass === 'INDIVIDUAL_DETAIL' ? 'INDIVIDUAL_DETAIL' : 'AGGREGATE'
          };
          break;
        }
      }
      if (foundFromRun) {
        out.push(foundFromRun);
        continue;
      }

      try {
        const rec = await this.deps.bridge.getEvidenceRecord(id);
        if (!rec) continue;
        const q = safeParseJson(rec.queryResultJson ?? rec.query_result_json, {});
        const rows = q && Array.isArray(q.rows) ? q.rows : [];
        out.push({
          evidenceId: id,
          label: String(q?.card?.label || q?.label || `本地证据 ${id.slice(0, 8)}`),
          rows,
          ...(q?.summary ? { summary: q.summary } : {}),
          tool: String(q?.tool || rec.toolName || rec.tool_name || 'local'),
          egressClass: rows.some((r: Record<string, unknown>) => r.studentId || r.studentName) ? 'INDIVIDUAL_DETAIL' : 'AGGREGATE'
        });
      } catch {
        // skip unreadable evidence
      }
    }
    return out;
  }

  private verifyDraftNumbersAgainstEvidence(
    modelBody: string,
    localRefText: string,
    items: Awaited<ReturnType<AIManager['gatherEvidenceForDraft']>>
  ): { ok: boolean; unverified: string[] } {
    const rawAllowed = new Set<number>();
    const collectFromText = (txt: string) => {
      for (const m of txt.match(/-?\d+(?:\.\d+)?/g) || []) {
        const n = Number(m);
        if (Number.isFinite(n)) rawAllowed.add(n);
      }
    };
    collectFromText(localRefText);
    const walkNumbers = (v: unknown) => {
      if (typeof v === 'number' && Number.isFinite(v)) rawAllowed.add(v);
      else if (typeof v === 'string' && /^-?\d+(?:\.\d+)?$/.test(v.trim())) rawAllowed.add(Number(v.trim()));
      else if (Array.isArray(v)) v.forEach(walkNumbers);
      else if (v && typeof v === 'object') for (const val of Object.values(v as Record<string, unknown>)) walkNumbers(val);
    };
    for (const it of items) { walkNumbers(it.rows); walkNumbers(it.summary || {}); }

    const allowedKeys = new Set<string>();
    const pushKey = (n: number) => { if (Number.isFinite(n)) allowedKeys.add(String(Number(n.toFixed(2)))); };
    for (const n of rawAllowed) {
      pushKey(n);
      pushKey(n * 100);
      pushKey(n / 100);
      pushKey(n * 10000);
      pushKey(n / 10000);
    }

    const cleaned = modelBody
      .replace(/^\s*(?:#{1,6}\s*)?\d{1,2}[.、)]\s*/gm, '')
      .replace(/\d{4}[-/.年]\d{1,2}(?:[-/.月]\d{1,2}日?|月)?/g, '')
      .replace(/\bR\d+\b/gi, '')
      .replace(/[a-zA-Z_]+\d{3,}/g, '');
    const unverified: string[] = [];
    for (const m of cleaned.match(/-?\d+(?:\.\d+)?/g) || []) {
      const n = Number(m);
      if (!Number.isFinite(n)) continue;
      if (!allowedKeys.has(String(Number(n.toFixed(2))))) unverified.push(m);
    }
    return { ok: unverified.length === 0, unverified };
  }

  private buildLocalDraftBody(input: {
    kind: 'REPORT' | 'FOLLOWUP';
    title?: string;
    instructions?: string;
  }, items: Awaited<ReturnType<AIManager['gatherEvidenceForDraft']>>, extraNote?: string): string {
    const kindLabel = input.kind === 'REPORT' ? '学情分析报告草稿' : '教学跟进建议草稿';
    const lines: string[] = [`# ${input.title || kindLabel}`, ''];
    lines.push('基于本地已核查证据生成的草稿，需教师编辑确认后通过正式业务功能保存。本草稿不会自动写入成绩表、正式报告表或跟进记录。');
    if (extraNote) lines.push(extraNote);
    if (input.instructions) lines.push(`教师补充要求：${input.instructions.slice(0, 1000)}`);
    lines.push('');

    if (items.length === 0) {
      lines.push('（本次未附带可读取的本地证据卡，草稿不含统计数值；请先运行查询或勾选证据后再生成。）');
    }

    for (const item of items.slice(0, 20)) {
      lines.push(`## ${item.label}`);
      const table = buildLocalFactTable(item.tool, item.rows, item.summary || {}, undefined, []);
      lines.push(table.content);
      if (table.type === 'fact-table' && Array.isArray(table.rows) && table.rows.length > 0) {
        for (const row of table.rows.slice(0, 12)) {
          lines.push('- ' + Object.entries(row).map(([k, v]) => `${k}：${v ?? '—'}`).join('，'));
        }
      }
      lines.push('');
    }

    lines.push('---');
    lines.push(`关联本地核查证据编号（供逐项核对）：${items.length ? items.map((i) => i.evidenceId).join('、') : '无'}`);
    return lines.join('\n').slice(0, 45000);
  }

  async createDraft(input: {
    kind: 'REPORT' | 'FOLLOWUP';
    sessionId?: string;
    title?: string;
    instructions?: string;
    evidenceIds?: string[];
    profileId?: string;
    useModel?: boolean;
  }): Promise<{ draftId: string; body: string; state: 'DRAFT'; source: string }> {
    await this.ensureInitialized();
    if (!input || (input.kind !== 'REPORT' && input.kind !== 'FOLLOWUP')) {
      throw new AppError('INVALID_ARGUMENT', 'createDraft 的 kind 必须是 REPORT 或 FOLLOWUP');
    }

    let evidenceIds = (input.evidenceIds || []).filter((id) => typeof id === 'string' && id);
    if (!evidenceIds.length && input.sessionId) {
      // Collect evidence IDs from recent in-memory runs of this session (still 0 toolQuery calls).
      const fromSession: string[] = [];
      for (const r of this.runs.values()) {
        if (r.sessionId === input.sessionId) {
          for (const c of r.store.cards) if (!fromSession.includes(c.evidenceId)) fromSession.push(c.evidenceId);
        }
      }
      evidenceIds = fromSession.slice(0, 50);
    }

    const items = await this.gatherEvidenceForDraft(evidenceIds);
    const draftId = newId();
    const sessionId = input.sessionId ?? null;
    const foundIds = items.map((i) => i.evidenceId);

    // Model path when explicitly requested with a configured model profile (or a profile matching REPORT purpose).
    const profile =
      input.useModel && input.profileId !== LOCAL_DETERMINISTIC_PROFILE_ID
        ? (input.profileId ? this.profileStore.profiles.get(input.profileId) : this.findPurposeProfile('REPORT'))
        : undefined;

    if (input.useModel && input.profileId === LOCAL_DETERMINISTIC_PROFILE_ID) {
      const body = this.buildLocalDraftBody(input, items, '说明：本地确定性助手不调用大模型，本草稿由本地规则直接引用核查证据生成。');
      await this.deps.bridge.saveDraft({
        id: draftId,
        sessionId,
        draftKind: input.kind,
        body,
        evidenceIdsJson: JSON.stringify(foundIds),
        state: 'DRAFT'
      });
      return { draftId, body, state: 'DRAFT', source: 'LOCAL_DETERMINISTIC' };
    }

    if (input.useModel && profile && profile.enabled && !this.disabled) {
      let endpoint: string;
      try {
        endpoint = normalizeBaseUrl(profile.baseUrl, { allowLocalHttp: profile.allowLocalHttp });
      } catch {
        endpoint = '';
      }
      if (endpoint) {
        const targetOrigin = new URL(endpoint).origin;
        const targetHost = new URL(endpoint).host;
        const needsIndividual = items.some((i) => i.egressClass === 'INDIVIDUAL_DETAIL');
        const categories: EgressCategory[] = needsIndividual
          ? ['QUESTION_TEXT', 'AGGREGATE', 'INDIVIDUAL_DETAIL']
          : ['QUESTION_TEXT', 'AGGREGATE'];
        const scopeKey: ConsentScopeKey = {
          workspaceId: this.deps.getWorkspaceId(),
          studentIds: [],
          classIds: [],
          examIds: [],
          resolvedStudentIds: []
        };
        const scopeSummary = `【报告/跟进草稿模型生成出站确认】目标主机：${targetHost}；范围：选中的 ${items.length} 份本地证据（按类别与匿名 ref 脱敏后发送）；类别：${categories.join('、')}。`;

        const cRes = await this.requestConsentAndWait({
          runId: `draftrun_${newId()}`,
          sessionId: input.sessionId || 'draft-assist',
          profile,
          targetOrigin,
          targetHost,
          categories,
          scopeKey,
          scopeSummary
        });

        if (cRes.approved && cRes.consent && !this.disabled) {
          const consent = cRes.consent;
          const aliasReg = new RunAliasRegistry();
          const sanitizedItems: Array<{ evidenceRef: string; tool: string; rows: unknown[] }> = [];
          let evIdx = 0;
          for (const item of items) {
            evIdx++;
            const perm = checkToolEgressPermission(item.egressClass, item.rows, item.summary, consent, 5);
            if (!perm.ok) continue;
            try {
              const safeRows = sanitizeOutboundRows(perm.allowedRows || item.rows, item.egressClass, aliasReg, []);
              sanitizedItems.push({ evidenceRef: `ev_${evIdx}`, tool: item.tool, rows: safeRows });
            } catch {
              // skip rows that fail sanitization
            }
          }

          const instructionsClean = input.instructions
            ? sanitizeQuestionForEgress(redactText(input.instructions, []), []).slice(0, 1500)
            : '';
          const apiKey = await this.getApiKey(profile.id);
          try {
            const modelRes = await requestChatCompletion(
              { ...profile, useStreaming: false },
              {
                messages: [
                  {
                    role: 'system',
                    content: '你是学情报告与跟进草稿助手。只根据给出的匿名证据 JSON 撰写结构清晰的草稿正文（markdown 文本），不得编造证据之外的具体数字；区分事实与建议，并注明数据口径限制。直接输出草稿正文文本。'
                  },
                  {
                    role: 'user',
                    content: JSON.stringify({
                      draftKind: input.kind,
                      title: input.title || (input.kind === 'REPORT' ? '学情分析报告草稿' : '教学跟进建议草稿'),
                      ...(instructionsClean ? { instructions: instructionsClean } : {}),
                      evidence: sanitizedItems
                    })
                  }
                ]
              },
              {
                ...(this.deps.fetchImpl ? { fetchImpl: this.deps.fetchImpl } : {}),
                ...(apiKey ? { apiKey } : {}),
                onBeforeFetch: () => this.checkAndConsumeBudget(profile)
              }
            );

            if (this.globalBudgetDirty) {
              this.globalBudgetDirty = false;
              try {
                await this.profileStore.persistState();
              } catch {
                // ignore
              }
            }

            const modelBody = (modelRes.content || '').trim() || '（模型返回空草稿正文，请参考下方本地证据摘要编辑。）';
            const localRefText = this.buildLocalDraftBody(input, items);
            const numCheck = this.verifyDraftNumbersAgainstEvidence(modelBody, localRefText, items);
            if (!numCheck.ok) {
              const degradedBody = this.buildLocalDraftBody(
                input,
                items,
                `说明：模型草稿中发现 ${numCheck.unverified.length} 处未能在本地证据中核实的数值表述，已全部省略未予采纳；本草稿已按规则校验降级为本地已核查事实摘要。`
              );
              await this.deps.bridge.saveDraft({
                id: draftId,
                sessionId,
                draftKind: input.kind,
                body: degradedBody.slice(0, 45000),
                evidenceIdsJson: JSON.stringify(foundIds),
                state: 'DRAFT'
              });
              return { draftId, body: degradedBody, state: 'DRAFT', source: 'LOCAL_DETERMINISTIC' };
            }
            const body = `${modelBody}\n\n---\n【本地核查说明】本草稿由 AI 基于脱敏证据生成，已通过本地数字一致性校验；状态仅为 DRAFT，需教师编辑确认并通过正式业务功能保存；不会自动写入成绩或跟进表。\n\n${localRefText}`;
            await this.deps.bridge.saveDraft({
              id: draftId,
              sessionId,
              draftKind: input.kind,
              body: body.slice(0, 45000),
              evidenceIdsJson: JSON.stringify(foundIds),
              state: 'DRAFT'
            });
            return { draftId, body, state: 'DRAFT', source: 'MODEL' };
          } catch {
            const body = this.buildLocalDraftBody(input, items, '说明：模型调用未完成，已自动改用本地核查证据生成草稿。');
            await this.deps.bridge.saveDraft({
              id: draftId,
              sessionId,
              draftKind: input.kind,
              body,
              evidenceIdsJson: JSON.stringify(foundIds),
              state: 'DRAFT'
            });
            return { draftId, body, state: 'DRAFT', source: 'LOCAL_DETERMINISTIC' };
          }
        }
      }
    }

    const body = this.buildLocalDraftBody(input, items);
    await this.deps.bridge.saveDraft({
      id: draftId,
      sessionId,
      draftKind: input.kind,
      body,
      evidenceIdsJson: JSON.stringify(foundIds),
      state: 'DRAFT'
    });
    return { draftId, body, state: 'DRAFT', source: 'LOCAL_DETERMINISTIC' };
  }

  async editDraft(
    draftIdOrInput: string | { draftId: string; body: string },
    bodyArg?: string
  ): Promise<{ draftId: string; body: string; state: 'DRAFT' }> {
    const draftId = typeof draftIdOrInput === 'string' ? draftIdOrInput : draftIdOrInput?.draftId;
    const body = typeof draftIdOrInput === 'string' ? bodyArg : draftIdOrInput?.body;
    if (typeof draftId !== 'string' || !draftId || typeof body !== 'string' || !body.trim()) {
      throw new AppError('INVALID_ARGUMENT', '编辑草稿需要有效的 draftId 与非空 body');
    }
    await this.deps.bridge.updateDraft(draftId, { body: body.slice(0, 50000), state: 'DRAFT' });
    return { draftId, body: body.slice(0, 50000), state: 'DRAFT' };
  }

  async confirmDraft(draftIdOrInput: string | { draftId: string }): Promise<{ draftId: string; state: string }> {
    const draftId = typeof draftIdOrInput === 'string' ? draftIdOrInput : draftIdOrInput?.draftId;
    if (typeof draftId !== 'string' || !draftId) throw new AppError('INVALID_ARGUMENT', 'draftId 不能为空');
    await this.deps.bridge.updateDraft(draftId, { state: 'CONFIRMED' });
    return { draftId, state: 'CONFIRMED' };
  }

  async discardDraft(draftIdOrInput: string | { draftId: string }): Promise<{ draftId: string; state: string }> {
    const draftId = typeof draftIdOrInput === 'string' ? draftIdOrInput : draftIdOrInput?.draftId;
    if (typeof draftId !== 'string' || !draftId) throw new AppError('INVALID_ARGUMENT', 'draftId 不能为空');
    await this.deps.bridge.updateDraft(draftId, { state: 'ARCHIVED' });
    return { draftId, state: 'ARCHIVED' };
  }

  async listDrafts(options?: string | { sessionId?: string; state?: string }): Promise<Array<Record<string, unknown>>> {
    const opts = typeof options === 'string' ? { sessionId: options } : options;
    return this.deps.bridge.listDrafts(opts);
  }
}

export default AIManager;

// Barrel exports for Main IPC wiring and direct unit testing.
export type { AiServiceBridge, AIManagerDeps, CredentialProtector } from './types';
export type { EgressCategory, ConsentRecord, ConsentScopeKey } from './egress';
export { normalizeBaseUrl, normalizeChatEndpoint } from './url';
export { requestChatCompletion, testConnection } from './provider';
export {
  CANONICAL_P0_TOOL_NAMES,
  TOOL_ALIASES,
  P1_READ_TOOL_NAMES,
  TOOL_ZOD_SCHEMAS,
  TOOL_JSON_SCHEMAS,
  normalizeToolName,
  validateToolArgs,
  getToolDefinitions,
  getOpenAiToolSpecs
} from './tools';
export { pageContextSchema, sessionScopeSchema, aiRequestSchema, RunAliasRegistry } from './context';
export {
  EgressGateway,
  sanitizeOutboundRows,
  checkToolEgressPermission,
  sanitizeQuestionForEgress,
  detectProhibitedWriteIntent,
  redactText
} from './egress';
export { SYSTEM_PROMPT_V1, RunEvidenceStore, buildLocalFactTable, validateModelClaims } from './evidence';
export { ProfileStore, createLocalDeterministicProfile } from './profiles';
export { runLocalDeterministic, runModelOrchestration, executeResolvedToolQuery } from './orchestrator';
