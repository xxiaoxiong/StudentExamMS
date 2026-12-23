import type { MetricKind, ScopeType, ValueStatus } from './domain';

export interface AnalysisScope {
  workspaceId?: string;
  examIds: string[];
  studentIds?: string[];
  classIds?: string[];
  subjectCodes?: string[];
  metricCodes?: string[];
  scoreBasis?: string;
  cohort?: { scopeType: ScopeType; populationKeys?: string[]; selectionGroup?: string } | null;
  populationMode: 'EXAM_PARTICIPANTS' | 'COMMON_STUDENTS' | 'CURRENT_ROSTER';
  includeArchived?: boolean;
  startDate?: string;
  endDate?: string;
}

export interface MetricValue {
  metric: MetricKind;
  value: number | null;
  unit: 'point' | 'percent' | 'rank' | 'pp' | 'count';
  precision: number;
  state: 'VALID' | 'MISSING' | 'NOT_COMPARABLE' | 'INSUFFICIENT' | 'UNVERIFIED';
  validCount?: number;
  expectedCount?: number;
  sourceRefIds: string[];
  numerator?: number;
  denominator?: number;
  reasons: string[];
}

export interface ComparisonResult {
  base: MetricValue;
  current: MetricValue;
  delta: number | null;
  unit: string;
  direction: 'IMPROVE' | 'DECLINE' | 'FLAT' | 'UNKNOWN';
  comparability: 'COMPARABLE' | 'CAUTION' | 'NOT_COMPARABLE';
  reasons: string[];
  ruleVersion: string;
  dataRevision: number;
}

export interface AttentionRule {
  id: string;
  name: string;
  enabled: boolean;
  metricFamily: 'RANK' | 'SCORE_RATE' | 'POINTS' | 'ITEM_RATE';
  baselineSelector: 'PREVIOUS_COMPARABLE' | 'ALL_PREVIOUS' | 'FIRST_BASELINE';
  threshold: number;
  direction: 'DECLINE' | 'BELOW';
  minComparables: number;
  requireComparable: boolean;
  rankScope?: ScopeType;
  scoreBasis?: string;
  subjectCode?: string;
  tagId?: string;
}

export interface AttentionSignal {
  studentId: string;
  studentName?: string;
  ruleId: string;
  ruleName?: string;
  examIds: string[];
  metricKey: string;
  severity: 'REVIEW';
  measuredValues: MetricValue[];
  explanation: string;
  dataRevision: number;
  evidenceIds: string[];
  sourceRefIds?: string[];
  metricFamily?: string;
  tagId?: string;
  overrideMode?: 'INCLUDE' | 'EXCLUDE';
  overrideReason?: string;
}

export interface TrendPoint {
  examId: string;
  examName: string;
  examDate: string;
  metricCode: string;
  scoreBasis?: string;
  pointsU: number | null;
  maxU: number | null;
  valueStatus: ValueStatus;
  rank: number | null;
  rankScope?: ScopeType;
  rankCohortId?: string;
  validCount?: number | null;
  scoreRate: number | null;
  sourceRefId?: string | null;
}

export interface DashboardDTO {
  workspaceId: string;
  dataRevision: number;
  generatedAt: string;
  classId: string | null;
  latestExamId: string | null;
  baselineExamId: string | null;
  cards: Array<{ key: string; label: string; value: number | string | null; unit?: string; hint: string; status: 'OK' | 'EMPTY' | 'WARN'; drillDown?: string }>;
  trend: Array<{ examId: string; examName: string; examDate: string; meanRate: number | null; meanPoints: number | null; validCount: number }>;
  attention: { total: number; items: AttentionSignal[]; distinctStudentCount?: number };
  coverage: { overallPercent: number | null; complete: number; partial: number; missing: number };
  hasData: boolean;
}

export interface StudentProfileDTO {
  studentId: string;
  displayName: string;
  dataRevision: number;
  metricVersion: string;
  memberships: Array<{ classId: string; className: string; fromDate: string; toDate: string | null }>;
  records: Array<{
    examId: string; examName: string; examDate: string; historicalClassId: string | null; classLabel: string | null; selectionGroup: string | null;
    participationState: string;
    scores: Array<{
      metricId: string; metricCode: string; displayName: string; kind: string; subjectCode?: string | null;
      scoreBasis: string; maxU: number | null; pointsU: number | null; valueStatus: ValueStatus; quality: string;
      scoreRate: number | null; sourceRefId: string | null;
      ranks: Array<{ cohortId: string; scopeType: ScopeType; scopeLabel: string; populationKey: string; rankValue: number | null; status: string; validCount: number | null; countBasis: string; sourceRefId: string | null }>;
    }>;
  }>;
  followups: Array<{ id: string; state: string; reason: string; target: Record<string, unknown> }>;
}

export interface CompareMatrixRow {
  studentId: string;
  studentName: string;
  classId?: string | null;
  className?: string | null;
  participationBase: boolean;
  participationCurrent: boolean;
  baseStatus?: ValueStatus | 'ABSENT_IN_EXAM';
  currentStatus?: ValueStatus | 'ABSENT_IN_EXAM';
  metrics: Record<string, {
    baseValue: number | null;
    currentValue: number | null;
    delta: number | null;
    unit: string;
    direction: 'IMPROVE' | 'DECLINE' | 'FLAT' | 'UNKNOWN';
    comparability: 'COMPARABLE' | 'CAUTION' | 'NOT_COMPARABLE';
    reasons: string[];
    sourceRefIds: string[];
  }>;
}

export interface CompareMatrixDTO {
  baselineExamId: string;
  currentExamId: string;
  baselineExamName: string;
  currentExamName: string;
  metricKeys: string[];
  populationMode: string;
  dataRevision: number;
  metricVersion: string;
  commonStudentCount: number;
  baseOnlyCount: number;
  currentOnlyCount: number;
  items: CompareMatrixRow[];
  total: number;
  page: number;
  pageSize: number;
}

export interface ClassStatsDTO {
  classId: string | null;
  examId: string | null;
  dataRevision: number;
  metricVersion: string;
  populationMode: string;
  memberChanges?: { commonCount: number; currentOnlyCount: number; previousOnlyCount: number };
  items: Array<{
    metricId: string; metricCode: string; displayName: string; subjectCode?: string | null; maxU: number | null; scoreBasis: string;
    validCount: number; knownAbsentCount: number; meanU: number | null; minU: number | null; maxValueU: number | null; meanScoreRate: number | null;
    stddevU: number | null; passRate: number | null; excellentRate: number | null; lowRate: number | null;
    histogram: Array<{ label: string; minU: number; maxU: number; count: number }>;
    quantiles?: { q1: number; median: number; q3: number } | null;
  }>;
  trend?: Array<{ examId: string; examName: string; examDate: string; metricCode: string; meanU: number | null; validCount: number }>;
}

export interface TypeTrendItem {
  examId: string;
  examName: string;
  examDate: string;
  tagId: string;
  tagCode: string;
  tagLabel: string;
  observedScoreU: number;
  observedMaxU: number;
  rate: number | null;
  lossU: number;
  validItemCount: number;
  expectedItemCount: number | null;
  coverage: number | null;
  comparable: boolean;
  reasons: string[];
  sourceRefIds: string[];
}
