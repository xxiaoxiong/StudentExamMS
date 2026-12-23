export type ScopeType = 'CLASS' | 'SCHOOL' | 'DISTRICT' | 'CITY' | 'PROVINCE' | 'OTHER';
export type ScoreBasis = 'RAW' | 'ASSIGNED' | 'SOURCE_COMPOSITE' | 'CALCULATED_RAW' | 'CALCULATED_ASSIGNED' | 'OTHER';
export type ValueStatus = 'VALID' | 'ABSENT' | 'NOT_SELECTED' | 'NOT_SCANNED' | 'MISSING' | 'PENDING';
export type ParticipationState = 'PARTICIPATING' | 'ABSENT' | 'NOT_SELECTED' | 'UNKNOWN';
export type MetricKind = 'POINTS' | 'SCORE_RATE' | 'RANK' | 'RANK_SHARE' | 'MEAN' | 'MEAN_GAP' | 'PASS_RATE' | 'EXCELLENT_RATE' | 'LOW_RATE' | 'STDDEV' | 'QUESTION_LOSS' | 'ITEM_RATE';

export interface ClassDto {
  id: string;
  schoolName: string;
  academicYear: string;
  grade: string;
  classCode: string;
  name: string;
  selectionGroup: string | null;
  status: 'ACTIVE' | 'ARCHIVED';
  memberCount?: number;
  revision: number;
}

export interface SubjectDto {
  id: string;
  code: string;
  displayName: string;
  group: string;
  isActive: boolean;
}

export interface StudentIdentifierDto {
  id: string;
  studentId: string;
  issuer: string;
  kind: 'STUDENT_NO' | 'CANDIDATE_NO' | 'ADMISSION_NO' | 'OTHER';
  valueText: string;
  validFrom: string | null;
  validTo: string | null;
  examId: string | null;
  verified: boolean;
  sourceRefId?: string | null;
}

export interface MembershipDto {
  id: string;
  studentId: string;
  classId: string;
  className?: string;
  fromDate: string;
  toDate: string | null;
  selectionGroup: string | null;
  status: string;
  isPrimary?: boolean;
  sourceRefId?: string | null;
}

export interface StudentNoteDto {
  id: string;
  studentId: string;
  kind: string;
  text: string;
  authorLabel: string;
  createdAt: string;
}

export interface StudentDto {
  id: string;
  displayName: string;
  gender: string | null;
  status: 'ACTIVE' | 'ARCHIVED' | 'MERGED';
  mergedIntoId: string | null;
  identifiers?: StudentIdentifierDto[];
  memberships?: MembershipDto[];
  notes?: StudentNoteDto[];
  currentClassId?: string | null;
  currentClassName?: string | null;
  examCount?: number;
  followupCount?: number;
  revision: number;
}

export interface ExamDto {
  id: string;
  name: string;
  examDate: string;
  dateEnd: string | null;
  academicTerm: string | null;
  examType: string;
  organizer: string | null;
  status: 'DRAFT' | 'ACTIVE' | 'ARCHIVED';
  memo: string | null;
  revision: number;
  subjects?: ExamSubjectDto[];
  metrics?: ScoreMetricDto[];
  cohorts?: ExamCohortDto[];
}

export interface ExamSubjectDto {
  id: string;
  examId: string;
  subjectCode: string;
  subjectName?: string;
  maxRawU: number | null;
  paperName: string | null;
  status: string;
}

export interface ScoreMetricDto {
  id: string;
  examId: string;
  examSubjectId: string | null;
  metricCode: string;
  kind: 'SUBJECT' | 'TOTAL' | 'COMBINATION';
  scoreBasis: ScoreBasis;
  maxU: number | null;
  definition: Record<string, unknown>;
  displayName: string;
}

export interface ExamCohortDto {
  id: string;
  examId: string;
  scopeType: ScopeType;
  scopeLabel: string;
  populationKey: string;
  stream: string | null;
  selectionGroup: string | null;
  rankPolicy: string;
  entityRef: string | null;
}

export interface MetricPopulationDto {
  id: string;
  metricId: string;
  cohortId: string;
  validCount: number | null;
  countBasis: 'SOURCE' | 'COMPUTED_COMPLETE' | 'UNKNOWN';
  sourceRefId?: string | null;
}

export interface SourceRefDto {
  id: string;
  importFileId: string | null;
  fileDisplayName?: string | null;
  fileSha256?: string | null;
  sheetName: string | null;
  cellRange: string | null;
  rowNumber: number | null;
  columnLabel: string | null;
  sourceKind: 'DIRECT_CELL' | 'RULE_DERIVED' | 'MANUAL' | 'COMPUTED';
  locator: Record<string, unknown>;
  description: string | null;
  links?: Array<{ direction: 'parent' | 'child'; relation: string; ref: SourceRefDto }>;
}

export interface CoverageItem {
  key: string;
  label: string;
  kind: 'SCORE' | 'RANK' | 'QUESTION' | 'TAG' | 'ROSTER';
  subjectCode?: string;
  metricCode?: string;
  scopeType?: ScopeType;
  expectedCount: number | null;
  availableCount: number;
  knownMissing: number;
  notSelected?: number;
  unverifiedCount: number;
  verificationStatus: 'COMPLETE' | 'PARTIAL' | 'MISSING' | 'UNVERIFIED' | 'NOT_AVAILABLE';
}

export interface CoverageSummary {
  examId: string;
  expectedParticipants: number | null;
  participantRecords: number;
  matchedStudents: number;
  effectiveParticipants: number;
  knownAbsent: number;
  unknownNotInTable: number | null;
  items: CoverageItem[];
  summary: { complete: number; partial: number; missing: number; unverified: number };
  dataRevision: number;
}

export interface QuestionDto {
  id: string;
  examSubjectId: string;
  subjectCode?: string;
  externalCode: string;
  displayNumber: string;
  parentId: string | null;
  nodeKind: 'LEAF' | 'GROUP' | 'PAPER_SUMMARY';
  sectionKey: string | null;
  maxU: number | null;
  countInTotal: boolean;
  displayOrder: number;
  sourceRefId: string | null;
  tags?: QuestionTagDto[];
}

export interface TagDto {
  id: string;
  subjectCode: string;
  namespace: 'QUESTION_TYPE' | 'KNOWLEDGE' | 'SKILL';
  code: string;
  label: string;
  parentId: string | null;
  taxonomyVersion: string;
  active: boolean;
}

export interface QuestionTagDto {
  id: string;
  questionId: string;
  tagId: string;
  role: 'PRIMARY' | 'SECONDARY';
  status: 'PROPOSED' | 'CONFIRMED' | 'REJECTED';
  origin: 'MANUAL' | 'TEMPLATE' | 'AI';
  label?: string;
  code?: string;
  namespace?: string;
}

export interface QuestionScoreDto {
  id: string;
  participantId: string;
  studentId?: string;
  studentName?: string;
  questionId: string;
  pointsU: number | null;
  status: ValueStatus;
  origin: 'IMPORTED' | 'RECONSTRUCTED' | 'MANUAL' | 'COMPUTED';
  quality: 'VERIFIED' | 'UNVERIFIED' | 'CONFLICT';
  sourceRefId: string | null;
}

export interface FollowupDto {
  id: string;
  studentId: string;
  studentName?: string;
  classId: string | null;
  examId: string | null;
  metricRef: string;
  tagId: string | null;
  reason: string;
  evidenceRefIds: string[];
  target: Record<string, unknown>;
  ownerLabel: string;
  state: 'OPEN' | 'REVIEW' | 'RESOLVED' | 'ARCHIVED';
  createdAt: string;
  updatedAt: string;
  revision: number;
  entries?: FollowupEntryDto[];
  reviewPreview?: unknown;
}

export interface FollowupEntryDto {
  id: string;
  followupId: string;
  entryDate: string;
  kind: 'OBSERVATION' | 'ACTION' | 'REVIEW';
  text: string;
  comparisonRef: Record<string, unknown>;
  authorLabel: string;
  createdAt: string;
}

export const SUBJECT_ALIASES: Record<string, string> = {
  '语文': 'chinese', '数学': 'math', '英语': 'english', '外语': 'english', '政治': 'politics', '思想政治': 'politics',
  '历史': 'history', '地理': 'geography', '物理': 'physics', '化学': 'chemistry', '生物': 'biology', '生物学科': 'biology',
  '日语': 'japanese', '俄语': 'russian', '技术': 'technology'
};

export const SUBJECT_DISPLAY_NAMES: Record<string, string> = {
  chinese: '语文', math: '数学', english: '英语', politics: '政治', history: '历史', geography: '地理',
  physics: '物理', chemistry: '化学', biology: '生物', japanese: '日语', russian: '俄语', technology: '技术'
};

export const SUBJECT_DEFAULTS: Array<{ code: string; displayName: string; group: string; maxU: number }> = [
  { code: 'chinese', displayName: '语文', group: '统考', maxU: 150 * 10000 },
  { code: 'math', displayName: '数学', group: '统考', maxU: 150 * 10000 },
  { code: 'english', displayName: '英语', group: '统考', maxU: 150 * 10000 },
  { code: 'politics', displayName: '政治', group: '选考', maxU: 100 * 10000 },
  { code: 'history', displayName: '历史', group: '选考', maxU: 100 * 10000 },
  { code: 'geography', displayName: '地理', group: '选考', maxU: 100 * 10000 },
  { code: 'physics', displayName: '物理', group: '选考', maxU: 100 * 10000 },
  { code: 'chemistry', displayName: '化学', group: '选考', maxU: 100 * 10000 },
  { code: 'biology', displayName: '生物', group: '选考', maxU: 100 * 10000 },
  { code: 'japanese', displayName: '日语', group: '外语选考', maxU: 150 * 10000 },
  { code: 'russian', displayName: '俄语', group: '外语选考', maxU: 150 * 10000 },
  { code: 'technology', displayName: '技术', group: '扩展选科', maxU: 100 * 10000 }
];

export const DEFAULT_SUBJECT_MAX_U: Record<string, number> = Object.fromEntries(SUBJECT_DEFAULTS.map((s) => [s.code, s.maxU]));

export const SEMANTIC_METRIC_KEYS = [
  'POINTS', 'SCORE_RATE', 'RANK', 'RANK_SHARE', 'MEAN', 'MEAN_GAP', 'PASS_RATE', 'EXCELLENT_RATE', 'LOW_RATE', 'STDDEV', 'ITEM_RATE', 'QUESTION_LOSS'
] as const;

export const TOTAL_COLUMN_METRICS: Record<string, { metricCode: string; label: string; basis: 'RAW' | 'ASSIGNED' | 'SOURCE_COMPOSITE' }> = {
  '总分': { metricCode: 'total:source:general', label: '总分（来源）', basis: 'SOURCE_COMPOSITE' },
  '新高考总分': { metricCode: 'total:source:new_gaokao', label: '新高考总分（来源）', basis: 'SOURCE_COMPOSITE' },
  '新高考语数外总分': { metricCode: 'total:source:chinese_math_foreign', label: '语数外总分（来源）', basis: 'SOURCE_COMPOSITE' },
  '新高考3+1总分': { metricCode: 'total:source:3plus1', label: '3+1总分（来源）', basis: 'SOURCE_COMPOSITE' },
  '新高考原始总分': { metricCode: 'total:source:new_gaokao_raw', label: '新高考原始总分（来源）', basis: 'RAW' }
};
