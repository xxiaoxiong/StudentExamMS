import type { AnalysisScope, MetricValue } from './analysis';
import type { ScopeType } from './domain';

export interface PageContext {
  pageId: 'dashboard' | 'student-list' | 'student-detail' | 'exam-list' | 'exam-detail' | 'compare' | 'class-analysis' | 'question-analysis' | 'knowledge' | 'followup' | 'data' | 'reports' | 'settings';
  workspaceId: string;
  studentId?: string;
  classId?: string;
  examId?: string;
  baselineExamId?: string;
  subjectCode?: string;
  metricCode?: string;
  populationKey?: string;
  rankScope?: ScopeType;
  dateRange?: { start: string; end: string };
  viewId?: string;
  selectedEntityIds?: string[];
  filters: Record<string, string | string[] | boolean>;
  dataRevision: number;
  capturedAt: string;
}

export interface SessionScope {
  mode: 'FOLLOW_PAGE' | 'PINNED' | 'EXPLICIT_QUERY';
  authorizedAccess: { workspaceId: string; allowedClassIds?: string[]; allowCrossClass: boolean };
  requestedScope: 'PAGE' | 'STUDENT' | 'EXAM' | 'CLASS' | 'SPECIFIED' | 'WORKSPACE';
  context: PageContext;
  pinnedEntityIds?: string[];
}

export interface AIRequest {
  sessionId: string;
  clientRequestId: string;
  userText: string;
  contextSnapshot: PageContext;
  scopeSelection: SessionScope['requestedScope'];
  scopeMode?: SessionScope['mode'];
  pinnedIds?: string[];
  dataRevision: number;
  providerProfileId: string;
  egressConsentId?: string;
  allowLocalDeterministic?: boolean;
}

export type AnswerBlock =
  | { type: 'fact-table'; title?: string; content: string; factRefs: string[]; verification: 'VERIFIED' | 'INTERPRETATION' | 'UNVERIFIED'; columns?: string[]; rows?: Array<Record<string, string | number | null>> }
  | { type: 'narrative'; title?: string; content: string; factRefs: string[]; verification: 'VERIFIED' | 'INTERPRETATION' | 'UNVERIFIED' }
  | { type: 'suggestion'; title?: string; content: string; factRefs: string[]; verification: 'INTERPRETATION' }
  | { type: 'clarification'; title?: string; content: string; factRefs: string[]; verification: 'VERIFIED'; options?: Array<{ alias: string; label: string; kind: string }> }
  | { type: 'limitation'; title?: string; content: string; factRefs: string[]; verification: 'VERIFIED' | 'UNVERIFIED' };

export interface EvidenceCard {
  evidenceId: string;
  label: string;
  querySummary: string;
  dataRevision: number;
  metricVersion: string;
  scope: AnalysisScope;
  values: MetricValue[];
  sourceRefs: string[];
  localAction?: { kind: 'OPEN_STUDENT' | 'OPEN_EXAM' | 'OPEN_COMPARE' | 'OPEN_QUESTION' | 'OPEN_SOURCE'; entityId: string };
  /** Compact, labelled rows for card preview (avoids context-free bare numbers). */
  previewColumns?: string[];
  previewRows?: Array<Record<string, string | number | null>>;
  rowCount?: number;
  totalCount?: number;
}

export interface EvidenceSourceDetail {
  id: string;
  fileDisplayName: string | null;
  sheetName: string | null;
  cellRange: string | null;
  rowNumber: number | null;
  columnLabel: string | null;
  sourceKind: string | null;
  description: string | null;
}

export interface EvidenceDetail extends EvidenceCard {
  toolName: string;
  rowCount: number;
  totalCount: number;
  factTable: Extract<AnswerBlock, { type: 'fact-table' }> | null;
  summary?: Record<string, unknown>;
  sourceDetails: EvidenceSourceDetail[];
  sourceRefCount: number;
}

export interface AIResult {
  runId: string;
  sessionId: string;
  /** Only populated when the provider actually reported token usage; never synthesized. */
  usage?: { promptTokens: number; completionTokens: number };
  dataRevision: number;
  status: 'COMPLETE' | 'PARTIAL' | 'CLARIFICATION' | 'FAILED';
  answerBlocks: AnswerBlock[];
  evidenceCards: EvidenceCard[];
  limitationCodes: string[];
  state: string;
  errorCode?: string;
  errorMessage?: string;
  source?: 'MODEL' | 'LOCAL_DETERMINISTIC';
}

export type AIRunState = 'IDLE' | 'VALIDATING_SCOPE' | 'NEEDS_CLARIFICATION' | 'NEEDS_CONSENT' | 'PLANNING' | 'QUERYING' | 'INTERPRETING' | 'VALIDATING_ANSWER' | 'COMPLETE' | 'PARTIAL' | 'CANCELLED' | 'FAILED';

type EventBase = { runId: string; sessionId: string; seq: number; at: string };
export type AIRunEvent =
  | (EventBase & { type: 'STATE'; state: AIRunState; message?: string })
  | (EventBase & { type: 'CLARIFICATION'; clarificationToken: string; options: Array<{ alias: string; label: string; kind: string }> })
  | (EventBase & { type: 'CONSENT_REQUIRED'; consentToken: string; categories: string[]; scopeSummary: string; targetHost: string })
  | (EventBase & { type: 'TOOL_PROGRESS'; tool: string; callIndex: number; state: string; message: string })
  | (EventBase & { type: 'EVIDENCE'; card: EvidenceCard })
  | (EventBase & { type: 'ANSWER_BLOCK'; block: AnswerBlock })
  | (EventBase & { type: 'WARNING'; code: string; message: string })
  | (EventBase & { type: 'ERROR'; code: string; message: string; retryable: boolean })
  | (EventBase & { type: 'DONE'; result: AIResult });

export interface ToolExecutionResult {
  tool: string;
  callId: string;
  state: 'OK' | 'NO_DATA' | 'NEEDS_CLARIFICATION' | 'NOT_COMPARABLE' | 'SCOPE_DENIED' | 'STALE_REVISION' | 'INVALID_ARGS';
  factRefs: string[];
  rows: Record<string, unknown>[];
  warnings: string[];
  scopeSummary: string;
  dataRevision: number;
  metricVersion: string;
  truncated: boolean;
  totalCount?: number;
  summary?: Record<string, unknown>;
  evidenceId?: string;
  egressClass?: 'AGGREGATE' | 'INDIVIDUAL_DETAIL' | 'LOCAL_ONLY';
}

export interface ModelProfile {
  id: string;
  name: string;
  baseUrl: string;
  model: string;
  serviceMode: 'LOCAL_APPROVED' | 'INTRANET_APPROVED' | 'EXTERNAL';
  enabled: boolean;
  allowTools: boolean;
  useStreaming: boolean;
  timeoutMs: number;
  maxOutputTokens: number;
  contextLimit?: number;
  egressPolicyId: string;
  allowLocalHttp?: boolean;
  /** 模型配置级出站预授权：开启后对话直接回答，不再每次弹窗审批（仍受脱敏、匿名 ref、范围与预算约束）。 */
  autoEgressConsent?: boolean;
  hasCredential: boolean;
  credentialMasked: string | null;
  credentialStorage: 'DPAPI' | 'SESSION_ONLY' | 'NONE';
  budgetLimitCalls?: number | null;
  callsUsed?: number;
  purpose?: 'CHAT' | 'TAGGING' | 'REPORT';
  lastTest?: { ok: boolean; at: string; latencyMs?: number; toolsSupported?: boolean; jsonSupported?: boolean; message: string } | null;
}

export type AIClaim =
  | { kind: 'FACT'; factRef: string; template: string }
  | { kind: 'INTERPRETATION'; evidenceIds: string[]; text: string }
  | { kind: 'LIMITATION'; evidenceIds: string[]; text: string };
