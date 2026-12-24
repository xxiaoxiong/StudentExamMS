import type {
  AIRequest,
  AIResult,
  AIRunEvent,
  AIRunState,
  EvidenceCard,
  ModelProfile,
  PageContext
} from '../../shared/contracts/ai';
import type { ConsentRecord, EgressCategory } from './egress';
import type { RunAliasRegistry } from './context';
import type { RunEvidenceStore } from './evidence';

export interface CredentialProtector {
  isAvailable(): boolean;
  encrypt(plain: string): Promise<string>;
  decrypt(cipher: string): Promise<string>;
}

export interface AiServiceBridge {
  getDataRevision(): Promise<number>;
  toolQuery(
    canonicalToolName: string,
    resolvedArgs: Record<string, unknown>,
    injected: {
      workspaceId: string;
      allowedClassIds?: string[];
      allowCrossClass: boolean;
      dataRevision: number;
      maxRows: number;
    }
  ): Promise<{
    rows: Record<string, unknown>[];
    summary?: Record<string, unknown>;
    warnings: string[];
    totalCount: number;
    sourceRefIds: string[];
    egressClass: 'AGGREGATE' | 'INDIVIDUAL_DETAIL' | 'LOCAL_ONLY';
    state: 'OK' | 'NO_DATA' | 'NOT_COMPARABLE';
  }>;
  entityDirectory(query: {
    workspaceId: string;
    kinds: Array<'student' | 'exam' | 'class' | 'subject'>;
    text?: string;
    limit?: number;
  }): Promise<Array<{ kind: string; id: string; label: string; extra?: Record<string, unknown> }>>;
  persistEvidence(record: {
    id: string;
    runId: string;
    sessionId: string;
    dataRevision: number;
    metricVersion: string;
    toolName: string;
    scopeJson: string;
    queryResultJson: string;
    sourceRefIdsJson: string;
    createdAt: string;
  }): Promise<void>;
  getEvidenceRecord(id: string): Promise<Record<string, unknown> | null>;
  listEvidenceByRun(runId: string): Promise<Array<Record<string, unknown>>>;
  upsertSession(record: {
    id: string;
    title: string;
    contextJson: string;
    scopeMode: string;
    updatedAt: string;
  }): Promise<void>;
  getSession(id: string): Promise<Record<string, unknown> | null>;
  appendMessage(record: {
    id: string;
    sessionId: string;
    role: 'USER' | 'ASSISTANT';
    sanitizedContent: string;
    localContent: string | null;
    requestId: string;
    contextSnapshotJson: string;
    dataRevision: number | null;
    status: string;
    evidenceIdsJson: string;
    createdAt: string;
  }): Promise<void>;
  listMessages(
    sessionId: string,
    page?: number,
    pageSize?: number
  ): Promise<{ items: Array<Record<string, unknown>>; total: number }>;
  listSessions(options?: { search?: string; limit?: number }): Promise<Array<Record<string, unknown>>>;
  renameSession(sessionId: string, title: string): Promise<void>;
  deleteSessionData(
    sessionIds: string[]
  ): Promise<{ deletedSessions: number; deletedMessages: number; deletedEvidence: number }>;
  saveDraft(record: {
    id: string;
    sessionId: string | null;
    draftKind: 'REPORT' | 'FOLLOWUP';
    body: string;
    evidenceIdsJson: string;
    state: string;
  }): Promise<void>;
  updateDraft(
    id: string,
    patch: { body?: string; state?: 'DRAFT' | 'CONFIRMED' | 'ARCHIVED' }
  ): Promise<void>;
  listDrafts(options?: { sessionId?: string; state?: string }): Promise<Array<Record<string, unknown>>>;
  /** Teacher-approved diagnostic draft to formal followup (revision checked, idempotent via task state). */
  createConfirmedFollowup?(input: {
    studentId: string; classId: string | null; examId: string | null; baselineExamId: string | null;
    metricRef: string; reason: string; source: 'AI_DRAFT_CONFIRMED'; idempotencyKey: string;
  }): Promise<{ id: string; dataRevision: number }>;
}

export interface QuestionCatalogInfo {
  subjectCode?: string;
  stemText?: string;
  answerText?: string;
  candidateTags?: Array<{ tagId: string; code: string; label: string }>;
}

export interface AuthorizedAccess {
  workspaceId: string;
  allowedClassIds?: string[];
  allowCrossClass: boolean;
}

export interface AIManagerDeps {
  configDir: string;
  secureDir: string;
  workspaceDir?: string;
  protector?: CredentialProtector;
  bridge: AiServiceBridge;
  getWorkspaceId: () => string;
  onEvent: (event: AIRunEvent) => void;
  fetchImpl?: typeof fetch;
  now?: () => number;
  proposeQuestionTags?: (
    questionId: string,
    tagIds: string[],
    meta: { rationale: string; uncertainty: string }
  ) => Promise<void>;
  getQuestionCatalogAndText?: (questionId: string) => Promise<QuestionCatalogInfo | null> | QuestionCatalogInfo | null;
  getAuthorizedAccess?: (context: PageContext, request?: AIRequest) => AuthorizedAccess;
}

export interface SessionFocus {
  studentId?: string;
  classId?: string;
  examId?: string;
  subjectCode?: string;
  rankScope?: PageContext['rankScope'];
}

export interface DirectoryEntry {
  kind: string;
  id: string;
  label: string;
  extra?: Record<string, unknown>;
}

export interface ClarificationOptionInternal {
  alias: string;
  label: string;
  kind: string;
  realId?: string;
  target?: 'STUDENT' | 'EXAM' | 'CLASS';
}

export interface PendingClarification {
  token: string;
  runId: string;
  sessionId: string;
  options: ClarificationOptionInternal[];
}

export interface PendingConsentEntry {
  token: string;
  runId: string;
  sessionId: string;
  profileId: string;
  targetOrigin: string;
  targetHost: string;
  requestedCategories: EgressCategory[];
  scopeKey: ConsentRecord['scopeKey'];
  scopeSummary: string;
  resolve: (result: { approved: boolean; cancelled?: boolean; consent?: ConsentRecord }) => void;
}

export interface LocalPlanResult {
  blocks: import('../../shared/contracts/ai').AnswerBlock[];
  status: AIResult['status'];
  limitationCodes: string[];
}

export interface LocalExamInfo {
  id: string;
  name: string;
  examDate: string;
  examType?: string;
  status?: string;
  subjectCodes?: string[];
  participantCount?: number;
}

export interface LocalToolOutcome {
  ok: boolean;
  stale?: boolean;
  canonicalTool: string;
  callId: string;
  state: 'OK' | 'NO_DATA' | 'NEEDS_CLARIFICATION' | 'NOT_COMPARABLE' | 'SCOPE_DENIED' | 'STALE_REVISION' | 'INVALID_ARGS';
  localRows: Record<string, unknown>[];
  summary?: Record<string, unknown>;
  warnings: string[];
  totalCount: number;
  truncated: boolean;
  egressClass: 'AGGREGATE' | 'INDIVIDUAL_DETAIL' | 'LOCAL_ONLY';
  modelEvId?: string;
  localEvidenceId?: string;
  factRefs: string[];
  rowFactRefs?: string[];
  summaryFactRef?: string;
  evidenceIdLocal?: string;
  egressAllowed: boolean;
  smallGroupFiltered?: boolean;
  message?: string;
  scopeSummary: string;
  dataRevision: number;
  metricVersion: string;
  executedOnBridge: boolean;
  fingerprint?: string;
  resolvedArgs?: Record<string, unknown>;
  evidenceMetaId?: string;
  cancelled?: boolean;
}

export interface ModelChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | null;
  tool_calls?: Array<{ id: string; type: 'function'; function: { name: string; arguments: string } }>;
  tool_call_id?: string;
  name?: string;
}

export interface RunRecord {
  runId: string;
  sessionId: string;
  tokenUsage?: { promptTokens: number; completionTokens: number } | null;
  clientRequestId: string;
  scopeMode: 'FOLLOW_PAGE' | 'PINNED' | 'EXPLICIT_QUERY';
  request: AIRequest;
  frozenContext: PageContext;
  runRevision: number;
  state: AIRunState;
  seq: number;
  doneSent: boolean;
  cancelled: boolean;
  abortController: AbortController;
  promise: Promise<AIResult>;
  resolvePromise: (r: AIResult) => void;
  store: RunEvidenceStore;
  aliases: RunAliasRegistry;
  authorizedAccess: AuthorizedAccess;
  scopeNotes: string[];
  targetStudentId?: string;
  targetExamId?: string;
  targetClassId?: string;
  subjectCode?: string;
  rankScope: NonNullable<PageContext['rankScope']>;
  lockedTargetStudentId?: string;
  lockedTargetExamId?: string;
  explicitStudentMatch?: string;
  explicitExamMatch?: string;
  matchedStudentIds?: string[];
  defaultBaselineExamId?: string;
  localOnlyCards: EvidenceCard[];
  blockedFingerprints: Set<string>;
  fingerprintCounts: Map<string, number>;
  fingerprintResults: Map<string, LocalToolOutcome>;
  /** 已向教师提示过的重复调用指纹，避免同一运行内重复刷屏同样的说明。 */
  duplicateWarned?: Set<string>;
  totalToolCalls: number;
  toolRounds: number;
  scopeEgressRestricted: boolean;
  knownSecrets: Set<string>;
  studentIdentifiers: Set<string>;
  idToEntity: Map<string, DirectoryEntry>;
  consent: ConsentRecord | null;
  questionTextApproved: boolean;
  userMessageWritten: boolean;
  assistantMessageWritten: boolean;
  sessionUpserted: boolean;
  sessionTitle?: string;
  lastFocus: SessionFocus;
  /** 本会话此前最近的对话（已脱敏），用于多轮追问与“总结下”等指令。 */
  recentHistory?: Array<{ role: 'user' | 'assistant'; text: string; localText?: string }>;
  wakeClarification?: () => void;
  localFactBlocks: Array<{ evidenceId: string; block: import('../../shared/contracts/ai').AnswerBlock }>;
  evidenceRows: Map<string, { tool: string; rows: Record<string, unknown>[]; summary?: Record<string, unknown> }>;
  result?: AIResult;
  finishing?: boolean;
  budgetDirty?: boolean;
  skipMessagePersistence?: boolean;
}

export type RunEventInput<T = AIRunEvent> = T extends AIRunEvent
  ? Omit<T, 'runId' | 'sessionId' | 'seq' | 'at'>
  : never;

export interface FinishRunInput {
  status: AIResult['status'];
  answerBlocks?: import('../../shared/contracts/ai').AnswerBlock[];
  evidenceCards?: EvidenceCard[];
  limitationCodes?: string[];
  errorCode?: string;
  errorMessage?: string;
  source?: AIResult['source'];
}

export type { AIRequest, AIResult, AIRunEvent, AIRunState, EvidenceCard, ModelProfile, PageContext };
