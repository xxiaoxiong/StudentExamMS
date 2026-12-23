import type Database from 'better-sqlite3';
import type { AppError, Issue } from '../../shared/contracts/common';
import type {
  ConfirmedMapping, GroupStatCandidate, ImportPhase, MappingDraft, ParticipantCandidate,
  QuestionCandidate, QuestionScoreCandidate, RankCandidate, RosterCandidate, ScoreCandidate,
  SourceLocator
} from '../../shared/contracts/import';
import type { ScopeType, ValueStatus } from '../../shared/contracts/domain';
import type { StagedObject } from '../files/object-store';
import type { DatabaseManager } from '../database/connection';

export const KNOWN_AUTO_ADAPTERS = ['roster.v1', 'exam.summary.v1', 'exam.ranked-summary.v1', 'exam.history-analysis.v1'] as const;
export const ADAPTER_WHITELIST = new Set<string>([...KNOWN_AUTO_ADAPTERS, 'mapped.generic.v1']);
export const SCORE_BASES = new Set(['RAW', 'ASSIGNED', 'SOURCE_COMPOSITE', 'CALCULATED_RAW', 'CALCULATED_ASSIGNED', 'OTHER']);
export const VALUE_STATUSES = new Set(['VALID', 'ABSENT', 'NOT_SELECTED', 'NOT_SCANNED', 'MISSING', 'PENDING']);
export const SCOPE_TYPES = new Set(['CLASS', 'SCHOOL', 'DISTRICT', 'CITY', 'PROVINCE', 'OTHER']);
export const TERMINAL_JOB_PHASES = new Set<ImportPhase>(['COMMITTED', 'FAILED', 'CANCELLED', 'REVERTED']);
export const WAITABLE_DONE_PHASES = new Set<ImportPhase>(['NEEDS_MAPPING', 'READY', 'NEEDS_RESOLUTION', 'COMMITTED', 'FAILED', 'CANCELLED']);

export interface FileCandidates {
  roster: RosterCandidate[];
  participants: ParticipantCandidate[];
  scores: ScoreCandidate[];
  ranks: RankCandidate[];
  questions: QuestionCandidate[];
  questionScores: QuestionScoreCandidate[];
  groupStats: GroupStatCandidate[];
  historyRawLists: NonNullable<import('../../shared/contracts/import').ParseResult['historyRawLists']>;
  sourceRefs: SourceLocator[];
  parseIssues: Issue[];
  reconciles: import('../../shared/contracts/import').ReconcileCandidate[];
}

export interface InternalFile {
  fileId: string;
  displayName: string;
  sizeBytes: number;
  sha256: string;
  kind: string;
  staged: StagedObject;
  adapterId?: string;
  adapterVersion?: string;
  adapterConfidence?: number;
  state: 'PENDING' | 'PARSING' | 'PARSED' | 'NEEDS_MAPPING' | 'SKIPPED' | 'FAILED';
  warning?: string;
  skipReason?: string;
  mapping?: ConfirmedMapping;
  fingerprint?: string;
  headerPaths?: string[][];
  headerLevels?: number;
  regionPurpose?: string;
  sheetSummary: Record<string, unknown>;
  regionsSummary?: Array<{ sheetName: string; purpose: string; range: string }>;
  parseWarnings?: string[];
  candidates: FileCandidates;
  isPaste?: boolean;
  pasteText?: string;
  pasteTarget?: { kind: 'ROSTER' | 'EXAM' | 'SCORES'; examId?: string; classId?: string };
  ruleWarning?: string;
}

export interface IdentityDecision {
  action: 'create' | 'link' | 'skip';
  studentId?: string;
  reason?: string;
}

export interface BasisDecision {
  basis: 'RAW' | 'ASSIGNED' | 'SOURCE_COMPOSITE' | 'OTHER';
  reason?: string;
}

export interface ConflictDecision {
  action: 'useExisting' | 'useNew' | 'skip';
  reason?: string;
}

export interface EffectiveSetDecision {
  studentIds: string[];
  confirmed: boolean;
  reason?: string;
}

export type IdentityState = 'CONFIRMED_EXISTING' | 'CONFIRMED_NEW' | 'PENDING' | 'SKIPPED';

export interface GroupAnchor {
  fileId: string;
  kind: 'ROSTER' | 'PARTICIPANT';
  candidateId: string;
  name: string;
  candidateNo?: string | null;
  admissionNo?: string | null;
  studentNo?: string | null;
  gender?: string | null;
  classLabel?: string | null;
  selectionGroup?: string | null;
  participantState?: string;
  identifiersUnverified?: boolean;
  identifiers?: Array<{ kind: 'STUDENT_NO' | 'CANDIDATE_NO' | 'ADMISSION_NO' | 'OTHER'; value: string; issuer?: string }>;
  locator: SourceLocator;
  rawCandidate: RosterCandidate | ParticipantCandidate;
}

export interface PersonGroup {
  personKey: string;
  repCandidateId: string;
  displayName: string;
  anchors: GroupAnchor[];
  classLabel: string | null;
  classId: string | null;
  selectionGroup: string | null;
  gender: string | null;
  candidateNo: string | null;
  admissionNo: string | null;
  studentNo: string | null;
  ambiguousInSource: boolean;
  hasRoster: boolean;
  hasExamParticipantData: boolean;
  anchorCandidateIds: string[];
  allCandidateIds: string[];
  // Populated by validation
  match: import('./identity-matcher').IdentityMatchResult;
  identityState: IdentityState;
  studentId?: string;
  isNew: boolean;
  ambiguityFlag: boolean;
}

export interface ScorePlanEntry {
  file: InternalFile;
  candidate: ScoreCandidate;
  personKey: string;
  studentKey: string | null; // student UUID when confirmed existing, 'new:'+personKey when confirmed new, null if unresolved/skipped
  studentId: string | null;  // existing DB student id (null for new or unresolved)
  effectiveMetricCode: string;
  effectiveBasis: ScoreCandidate['scoreBasis'];
  basisConfirmed: boolean;
  pointsU: number | null;
  valueStatus: ValueStatus;
  skipped: boolean;
  skipReason?: string;
  action: 'INSERT' | 'UPDATE' | 'UNCHANGED' | 'SKIP';
  conflictAction?: 'useExisting' | 'useNew' | 'skip';
  issues: Issue[];
}

export interface RankPlanEntry {
  file: InternalFile;
  candidate: RankCandidate;
  personKey: string;
  studentId: string | null;
  effectiveMetricCode: string;
  rankValue: number | null;
  status: 'VALID' | 'MISSING' | 'NOT_APPLICABLE';
  skipped: boolean;
  skipReason?: string;
  action: 'INSERT' | 'UPDATE' | 'UNCHANGED' | 'SKIP';
  conflictAction?: 'useExisting' | 'useNew' | 'skip';
  issues: Issue[];
}

export interface ExplicitQuestionScorePlan {
  file: InternalFile;
  candidate: QuestionScoreCandidate;
  personKey: string;
  studentId: string | null;
  pointsU: number | null;
  status: QuestionScoreCandidate['status'];
  skipped: boolean;
}

export interface DerivedQuestionScoreEntry {
  studentKey: string; // existing student UUID or temporary 'new:'+personKey resolved at commit
  subjectCode: string;
  externalCode: string;
  pointsU: number | null;
  status: ValueStatus;
  origin: 'IMPORTED' | 'RECONSTRUCTED';
  quality: 'VERIFIED' | 'UNVERIFIED' | 'CONFLICT';
  ruleDerived: boolean;
  fullMarkU: number | null;
  listSourceRefId: string;
  listFileId: string;
  listRowNumber?: number;
  listCellRange?: string;
}

export interface DerivedReconcileEntry {
  studentKey: string; // existing student UUID or temporary 'new:'+personKey resolved at commit
  participantCandidateId?: string;
  subjectCode: string;
  leafSumU: number | null;
  officialRawU: number | null;
  deltaU: number | null;
  state: 'MATCH' | 'MISMATCH' | 'INCOMPLETE' | 'UNCOMPARABLE';
}

export interface GroupStatPlanEntry {
  file: InternalFile;
  candidate: GroupStatCandidate;
  skipped: boolean;
}

export interface NormalizedQuestionEntry {
  file: InternalFile;
  candidate: QuestionCandidate;
  subjectCode: string;
}

export interface InternalIssue {
  issue: Issue;
  fileId?: string;
  locator?: SourceLocator | null;
}

export interface ResolutionLogItem {
  code: string;
  message: string;
  candidateLocator?: string;
  resolution: string;
}

export interface JobCommitResult {
  batchId: string;
  counts: { insert: number; update: number; unchanged: number; skip: number };
  dataRevision: number;
  revision: number;
  unchanged?: number;
  changeSetId?: string | null;
  warnings?: string[];
}

export interface InternalJob {
  jobId: string;
  workspaceDir: string;
  dbm: DatabaseManager;
  kindHint: 'ROSTER' | 'EXAM' | 'MANUAL';
  explicitKindHint: boolean;
  targetExamId: string | null;
  targetClassId: string | null;
  rosterClassId: string | null;
  subjectCode?: string | null;
  phase: ImportPhase;
  seq: number;
  processed?: number;
  total?: number;
  currentDisplayName?: string;
  baseRevision: number;
  message: string;
  cancelRequested: boolean;
  createdAt: string;
  updatedAt: string;
  abortController: AbortController;
  files: InternalFile[];
  mappingDrafts: MappingDraft[];
  // Decisions
  identityDecisions: Map<string, IdentityDecision>;
  basisDecisions: Map<string, BasisDecision>;
  conflictDecisions: Map<string, ConflictDecision>;
  scoreSkips: Set<string>; // composite `${fileId}|${candidateId}` or raw candidateId
  effectiveSetDecision?: EffectiveSetDecision;
  skipDerivedQuestions: boolean;
  resolutionLog: ResolutionLogItem[];
  lastPersistedFpWarnings: string[];
  // Validation outputs
  persons: PersonGroup[];
  personByKey: Map<string, PersonGroup>;
  scoreEntries: ScorePlanEntry[];
  rankEntries: RankPlanEntry[];
  explicitQuestionScores: ExplicitQuestionScorePlan[];
  derivedQuestionScores: DerivedQuestionScoreEntry[];
  derivedReconciles: DerivedReconcileEntry[];
  questions: NormalizedQuestionEntry[];
  groupStats: GroupStatPlanEntry[];
  internalIssues: InternalIssue[];
  issues: import('../../shared/contracts/common').Issue[];
  candidateCounts: Record<string, number>;
  previewRows: import('../../shared/contracts/import').PreviewRow[];
  proposedCounts: { insert: number; update: number; unchanged: number; skip: number };
  affectedStudentCount: number;
  targetExamRequired: boolean;
  historyContext?: { subjectCode: string; expectedS: number | null; actualS: number; confirmedEffectiveSet: boolean };
  lastPreviewToken?: string;
  commitResult?: JobCommitResult;
  batchId?: string;
}

export interface PreviewTokenRecord {
  token: string;
  jobId: string;
  db: Database.Database;
  baseRevision: number;
  candidateDigest: string;
  expiresAt: number;
  used: boolean;
}

export interface UndoTokenRecord {
  token: string;
  batchId: string;
  db: Database.Database;
  baseRevision: number;
  dependencyDigest: string;
  expiresAt: number;
  used: boolean;
}

export function emptyCandidates(): FileCandidates {
  return {
    roster: [], participants: [], scores: [], ranks: [], questions: [],
    questionScores: [], groupStats: [], historyRawLists: [], sourceRefs: [],
    parseIssues: [], reconciles: []
  };
}

export function normalizePersonName(name: string | null | undefined): string {
  return String(name || '').replace(/\s+/g, '').trim();
}

export function scopeKey(fileId: string, candidateId: string): string {
  return `${fileId}|${candidateId}`;
}

export function formatScoreText(pointsU: number | null | undefined): string {
  if (pointsU === null || pointsU === undefined) return '—';
  return String(pointsU / 10000);
}

export function locatorDisplayText(loc?: SourceLocator | null): string {
  if (!loc) return '未提供单元格定位';
  const sheet = loc.sheetName || '工作表';
  const rowPart = loc.rowNumber !== null && loc.rowNumber !== undefined ? `第${loc.rowNumber}行` : '';
  const colPart = loc.columnLabel ? `列${loc.columnLabel}` : '';
  const cell = loc.cellRange || '';
  return [sheet, cell, rowPart && colPart ? `${rowPart}(${colPart})` : rowPart || colPart].filter(Boolean).join(' ');
}

/** Remove any known student display names from messages before persistence or progress events. */
export function redactStudentNames(text: string, names: Iterable<string>): string {
  let out = String(text || '');
  for (const n of names) {
    const name = (n || '').trim();
    if (name.length >= 2) {
      out = out.split(name).join('[学生]');
      const compact = name.replace(/\s+/g, '');
      if (compact !== name && compact.length >= 2) out = out.split(compact).join('[学生]');
    }
  }
  return out.replace(/[A-Za-z]:\\[^\s"']+/g, '[文件]').slice(0, 500);
}

export function safeErrorText(err: unknown): string {
  if (err instanceof Error && err.message) return err.message;
  return String(err || '未知错误');
}

export function errorAppCode(err: unknown): AppError['code'] | null {
  return err && typeof err === 'object' && 'code' in err && typeof (err as { code: unknown }).code === 'string'
    ? (err as { code: AppError['code'] }).code
    : null;
}

export function isValidScopeType(v: unknown): v is ScopeType {
  return typeof v === 'string' && SCOPE_TYPES.has(v);
}
