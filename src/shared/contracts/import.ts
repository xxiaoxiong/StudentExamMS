import type { Issue, ValueStatus } from './common-domain-bridge';
import type { ScopeType } from './domain';

export interface RawCell {
  address: string;
  row: number;
  col: number;
  type: 'number' | 'text' | 'blank' | 'boolean' | 'date' | 'error' | 'formula';
  raw: string | number | boolean | null;
  display: string;
  formula?: string;
  hasCachedValue?: boolean;
}

export interface SheetRegion {
  sheetName: string;
  range: string;
  title?: string;
  headerRows: number[];
  bodyStart: number;
  bodyEnd: number;
  purpose: 'ROSTER' | 'SCORES' | 'RANKS' | 'QUESTION_STATS' | 'GROUP_STATS' | 'UNKNOWN';
}

export interface NormalizedColumn {
  columnIndex: number;
  columnLetter: string;
  headerPath: string[];
  semanticKey?: string;
  samples: string[];
  confidence: 'EXACT' | 'LIKELY' | 'UNKNOWN';
  sourceCells: string[];
}

export interface MergeSpan { s: { r: number; c: number }; e: { r: number; c: number } }

export interface NormalizedSheet {
  sheetName: string;
  declaredRef: string | null;
  actualRange: string;
  maxRow: number;
  maxCol: number;
  physicalCellCount: number;
  merges: MergeSpan[];
  /** Cells keyed by "row:col" (0-based) so sparse layouts stay serializable without transmitting giant arrays. */
  cells: Record<string, RawCell>;
  rows: Record<number, Record<number, string | number | boolean | null>>;
  numericRows: Record<number, Record<number, number>>;
  formulaWithoutCache: string[];
}

export interface WorkbookSummary {
  fileName: string;
  fileSha256?: string;
  format: 'XLSX' | 'XLS' | 'CSV';
  sheets: Array<{ name: string; declaredRef: string | null; actualRange: string; maxRow: number; maxCol: number; physicalCellCount: number; merges: MergeSpan[]; headerPreview: string[][] }>;
  normalized?: NormalizedSheet[];
  probedAdapterId?: string;
  probedConfidence?: number;
  regions?: SheetRegion[];
}

export interface ImportTarget {
  kind: 'ROSTER' | 'EXAM';
  workspaceId?: string;
  examId?: string;
  examDate?: string;
  classId?: string;
  rosterClassId?: string;
  subjectCode?: string;
}

export interface FieldBinding {
  columnIndex: number;
  headerPath: string[];
  target: 'student.name' | 'student.identifier' | 'score' | 'rank' | 'question' | 'groupStat' | 'questionScore' | 'wrongList' | 'selectionGroup' | 'classLabel' | 'status';
  semantic: Record<string, string>;
  required: boolean;
}

export interface RegionSelector {
  sheetName: string;
  purpose?: SheetRegion['purpose'];
  range?: string;
  headerRows?: number[];
  bodyStart?: number;
  bodyEnd?: number;
}

export interface MappingOptions {
  headerRows?: number[];
  scoreBasisDefault?: 'RAW' | 'ASSIGNED' | 'SOURCE_COMPOSITE' | 'OTHER';
  statusDictionary?: Record<string, ValueStatus>;
  maxScores?: Record<string, number>;
  listSemantics?: 'ALL_SUB_FULL_SCORE_STUDENTS_LISTED' | 'ZERO_ONLY' | 'UNKNOWN';
  confirmedEffectiveSetSource?: 'EXAM_SUBJECT_VALID_SCORES' | 'IMPORT_PARTICIPANTS' | 'EXPLICIT_LIST';
  allowPartial?: boolean;
  extra?: Record<string, unknown>;
}

export interface ConfirmedMapping {
  schemaVersion: 1;
  adapterId: string;
  adapterVersion: string;
  ruleId?: string;
  ruleVersion?: number;
  fileKind: string;
  sheetSelectors: RegionSelector[];
  headerRows: number[];
  bindings: FieldBinding[];
  options: MappingOptions;
}

export interface MappingDraft {
  adapterId: string;
  confidence: number;
  label: string;
  mapping: ConfirmedMapping;
  warnings: string[];
}

export interface SourceLocator {
  id: string;
  importFileId?: string;
  sheetName: string | null;
  cellRange: string | null;
  rowNumber: number | null;
  columnLabel: string | null;
  sourceKind: 'DIRECT_CELL' | 'RULE_DERIVED' | 'MANUAL' | 'COMPUTED';
  locator: Record<string, unknown>;
  description?: string;
}

interface CandidateBase {
  candidateId: string;
  sourceLocator: SourceLocator;
  rawText: string;
  confidence: number;
}

export interface RosterCandidate extends CandidateBase {
  name: string;
  sequenceNo?: string | null;
  gender?: string | null;
  identifiers?: Array<{ kind: 'STUDENT_NO' | 'CANDIDATE_NO' | 'ADMISSION_NO' | 'OTHER'; value: string; issuer?: string }>;
  selectionGroup?: string | null;
  classLabel?: string | null;
  sourceKind?: 'DIRECT_CELL' | 'MANUAL';
}

export interface ParticipantCandidate extends CandidateBase {
  name: string;
  candidateNo?: string | null;
  admissionNo?: string | null;
  studentNo?: string | null;
  schoolName?: string | null;
  classLabel?: string | null;
  selectionGroup?: string | null;
  participantState: 'PARTICIPATING' | 'ABSENT' | 'UNKNOWN';
  identifiersUnverified?: boolean;
}

export interface ScoreCandidate extends CandidateBase {
  participantCandidateId: string;
  studentName: string;
  metricCode: string;
  metricLabel: string;
  kind: 'SUBJECT' | 'TOTAL' | 'COMBINATION';
  subjectCode?: string;
  scoreBasis: 'RAW' | 'ASSIGNED' | 'SOURCE_COMPOSITE' | 'CALCULATED_RAW' | 'CALCULATED_ASSIGNED' | 'OTHER';
  maxU: number | null;
  pointsU: number | null;
  valueStatus: ValueStatus;
  statusHint?: string;
  needsBasisConfirmation?: boolean;
}

export interface RankCandidate extends CandidateBase {
  participantCandidateId: string;
  studentName: string;
  metricCode: string;
  scopeType: ScopeType;
  scopeLabel: string;
  populationKey: string;
  rankValue: number | null;
  status: 'VALID' | 'MISSING' | 'NOT_APPLICABLE';
  stream?: string | null;
  rawLabel: string;
}

export interface QuestionCandidate extends CandidateBase {
  subjectCode: string;
  externalCode: string;
  displayNumber: string;
  parentExternalCode?: string | null;
  nodeKind: 'LEAF' | 'GROUP' | 'PAPER_SUMMARY';
  sectionKey?: string | null;
  maxU: number | null;
  countInTotal: boolean;
  displayOrder: number;
  answer?: string | null;
}

export interface QuestionScoreCandidate extends CandidateBase {
  participantCandidateId: string;
  studentName: string;
  questionExternalCode: string;
  pointsU: number | null;
  status: ValueStatus;
  origin: 'IMPORTED' | 'RECONSTRUCTED' | 'MANUAL';
  quality: 'VERIFIED' | 'UNVERIFIED' | 'CONFLICT';
  derivation?: { rule: string; fullMarkU: number; listSourceRefId: string; participantSetSourceRefId: string };
}

export interface GroupStatCandidate extends CandidateBase {
  subjectCode?: string;
  questionExternalCode?: string | null;
  metricCode?: string | null;
  cohortScope: ScopeType;
  cohortLabel: string;
  populationKey: string;
  metricKind: string;
  valueNum: number | null;
  unit: string;
  validCount: number | null;
  optionStats?: Record<string, number>;
  threshold?: string;
}

export interface ReconcileCandidate {
  participantCandidateId: string;
  studentName: string;
  subjectCode: string;
  leafSumU: number;
  officialRawU: number | null;
  deltaU: number | null;
  state: 'MATCH' | 'MISMATCH' | 'INCOMPLETE' | 'UNCOMPARABLE';
  message: string;
}

export interface ParseResult {
  adapterId: string;
  regions: SheetRegion[];
  roster: RosterCandidate[];
  participants: ParticipantCandidate[];
  scores: ScoreCandidate[];
  ranks: RankCandidate[];
  questions: QuestionCandidate[];
  questionScores: QuestionScoreCandidate[];
  groupStats: GroupStatCandidate[];
  reconciles?: ReconcileCandidate[];
  issues: Issue[];
  sourceRefs: SourceLocator[];
  warnings?: string[];
  headerSignature?: string;
  historyRawLists?: Array<{ externalCode: string; maxU: number | null; listText: string; sourceRefId: string; rowNumber: number; listHeader?: string }>;
  sheetName?: string;
  headerPaths?: string[][];
}

export interface ProbeResult {
  adapterId: string;
  matched: boolean;
  confidence: number;
  reasons: string[];
}

export interface AdapterContext {
  fileSha256: string;
  fileToken?: string;
  target: ImportTarget;
}

export interface ParseInput {
  workbook: WorkbookSummary;
  normalized: NormalizedSheet[];
  target: ImportTarget;
  mapping: ConfirmedMapping;
  fileSha256: string;
}

export interface ImportAdapter {
  readonly id: string;
  readonly version: string;
  probe(wb: WorkbookSummary): ProbeResult;
  suggestMappings(regions: SheetRegion[], wb?: WorkbookSummary): MappingDraft[];
  parse(input: ParseInput): ParseResult;
}

export interface PreviewRow {
  candidateId: string;
  kind: string;
  label: string;
  display: Record<string, unknown>;
  action: 'INSERT' | 'UPDATE' | 'UNCHANGED' | 'SKIP';
  status: string;
  issues: Issue[];
}

export interface ImportPreview {
  jobId: string;
  baseRevision: number;
  previewToken: string;
  fileCount: number;
  candidateCounts: Record<string, number>;
  proposedChanges: { insert: number; update: number; unchanged: number; skip: number };
  issueCounts: { blocker: number; warning: number; info: number };
  affectedExamIds: string[];
  affectedStudentCount: number;
  coverage: Record<string, unknown>;
  resolutionsRequired: boolean;
  sampleRows: PreviewRow[];
  expiresAt: string;
}

export type ImportPhase = 'DISCOVERING' | 'PARSING' | 'NEEDS_MAPPING' | 'VALIDATING' | 'NEEDS_RESOLUTION' | 'READY' | 'COMMITTING' | 'COMMITTED' | 'REVERTED' | 'CANCELLED' | 'FAILED';

export interface JobState {
  jobId: string;
  phase: ImportPhase;
  seq: number;
  processed?: number;
  total?: number;
  currentDisplayName?: string;
  baseRevision: number;
  issues: Issue[];
  issueCount?: number;
  message: string;
  terminal: boolean;
  cancelRequested: boolean;
  files: Array<{ fileId: string; displayName: string; sizeBytes: number; sha256: string; adapterId?: string; adapterConfidence?: number; state: string; warning?: string }>;
  mappingDrafts?: MappingDraft[];
  candidateCounts: Record<string, number>;
  updatedAt: string;
}
