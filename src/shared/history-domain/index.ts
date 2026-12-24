import { z } from 'zod';

/**
 * V2 历史单科领域契约：历史教师专用版唯一默认学科与指标口径。
 * 任何业务层不得静默 fallback 到 total:* 或其他学科。
 */
export const HISTORY_SUBJECT = 'history' as const;
export const HISTORY_SUBJECT_NAME = '历史' as const;
export const HISTORY_RAW_METRIC = 'subject:history:raw' as const;
export const HISTORY_ASSIGNED_METRIC = 'subject:history:assigned' as const;
export const HISTORY_OTHER_METRIC = 'subject:history:other' as const;
export const HISTORY_SCORE_RATE_KEY = 'subject:history:raw:SCORE_RATE' as const;
export const HISTORY_POINTS_KEY = 'subject:history:raw:POINTS' as const;
export const HISTORY_RANK_KEY = 'subject:history:raw:RANK' as const;

export const HISTORY_METRIC_BASES = [HISTORY_RAW_METRIC, HISTORY_ASSIGNED_METRIC, HISTORY_OTHER_METRIC] as const;

export type HistoryMetricMode = 'RAW' | 'SCORE_RATE' | 'RANK' | 'POINTS';
export type HistoryScoreBasis = 'RAW' | 'ASSIGNED' | 'SOURCE_COMPOSITE' | 'OTHER';
export type HistoryPopulationMode = 'EXAM_PARTICIPANTS' | 'COMMON_STUDENTS' | 'CURRENT_ROSTER';
export type HistoryRankScope = 'CLASS' | 'SCHOOL' | 'DISTRICT' | 'CITY' | 'PROVINCE' | 'OTHER';

const idLike = z.string().trim().min(1).max(80);
const historyMetricPattern = /^subject:history:(raw|assigned|other|source)(:(POINTS|SCORE_RATE|RANK))?$/;

export function isHistoryMetricCode(code: unknown): boolean {
  return typeof code === 'string' && historyMetricPattern.test(code.trim());
}

export function historyMetricBase(code: string): string {
  return String(code || '').replace(/:(POINTS|SCORE_RATE|RANK)$/, '');
}

export function historyMetricKey(base: string, mode: 'POINTS' | 'SCORE_RATE' | 'RANK'): string {
  const b = historyMetricBase(base);
  if (!isHistoryMetricCode(b)) throw new Error(`非历史指标：${base}`);
  return `${b}:${mode}`;
}

export const HistoryScopeSchema = z.object({
  workspaceId: z.string().trim().min(1).max(80).optional(),
  classIds: z.array(idLike).max(5).optional(),
  examId: idLike.nullable().optional(),
  baselineExamId: idLike.nullable().optional(),
  studentId: idLike.optional(),
  metricCode: z.string().trim().max(100).refine((v) => isHistoryMetricCode(v), '仅接受历史学科指标（subject:history:*）').default(HISTORY_RAW_METRIC),
  scoreBasis: z.enum(['RAW', 'ASSIGNED', 'SOURCE_COMPOSITE', 'OTHER']).optional(),
  rankScope: z.enum(['CLASS', 'SCHOOL', 'DISTRICT', 'CITY', 'PROVINCE', 'OTHER']).optional(),
  populationMode: z.enum(['EXAM_PARTICIPANTS', 'COMMON_STUDENTS', 'CURRENT_ROSTER']).default('EXAM_PARTICIPANTS'),
  dataRevision: z.number().int().min(0).optional()
}).strict();

export type HistoryScope = z.infer<typeof HistoryScopeSchema>;

/** 渲染端可提交的宽松版本：未显式提供范围时由服务端解析当前工作区/班级。 */
export const HistoryScopeInputSchema = z.object({
  workspaceId: z.string().trim().min(1).max(80).optional(),
  classIds: z.array(idLike).max(5).optional(),
  examId: idLike.nullable().optional(),
  baselineExamId: idLike.nullable().optional(),
  studentId: idLike.optional(),
  metricCode: z.string().trim().max(100).refine((v) => isHistoryMetricCode(v), '仅接受历史学科指标（subject:history:*）').optional(),
  scoreBasis: z.enum(['RAW', 'ASSIGNED', 'SOURCE_COMPOSITE', 'OTHER']).optional(),
  rankScope: z.enum(['CLASS', 'SCHOOL', 'DISTRICT', 'CITY', 'PROVINCE', 'OTHER']).optional(),
  populationMode: z.enum(['EXAM_PARTICIPANTS', 'COMMON_STUDENTS', 'CURRENT_ROSTER']).optional(),
  dataRevision: z.number().int().min(0).optional()
}).strict();

export const HistoryDashboardInputSchema = z.object({ scope: HistoryScopeInputSchema }).strict();
export const HistoryExamListInputSchema = z.object({
  classId: idLike.optional(),
  includeArchived: z.boolean().optional(),
  search: z.string().trim().max(80).optional()
}).strict();
export const HistoryExamOverviewInputSchema = z.object({
  examId: idLike,
  classId: idLike.optional(),
  baselineExamId: idLike.nullable().optional()
}).strict();
export const HistoryStudentTimelineInputSchema = z.object({
  studentId: idLike,
  classId: idLike.optional(),
  examId: idLike.optional()
}).strict();
export const HistoryCompareInputSchema = z.object({
  baselineExamId: idLike,
  currentExamId: idLike,
  classId: idLike.optional(),
  populationMode: z.enum(['EXAM_PARTICIPANTS', 'COMMON_STUDENTS']).optional(),
  directionFilter: z.enum(['IMPROVE', 'DECLINE', 'FLAT', 'ALL']).optional(),
  page: z.number().int().min(1).max(100000).optional(),
  pageSize: z.number().int().min(1).max(200).optional(),
  sort: z.string().trim().max(120).optional(),
  rankScope: z.enum(['CLASS', 'SCHOOL', 'DISTRICT', 'CITY', 'PROVINCE', 'OTHER']).optional()
}).strict();
export const HistoryQuestionAnalysisInputSchema = z.object({
  examId: idLike,
  classId: idLike.optional(),
  studentId: idLike.optional(),
  typeTagId: idLike.optional(),
  typeCode: z.string().trim().max(40).optional(),
  page: z.number().int().min(1).max(100000).optional(),
  pageSize: z.number().int().min(1).max(200).optional()
}).strict();

export interface HistoryScopeIssue {
  code: 'WORKSPACE_MISMATCH' | 'NON_HISTORY_METRIC' | 'MISSING_CLASS' | 'MISSING_EXAM' | 'MISSING_STUDENT';
  message: string;
}

/**
 * Pure validator for use by both renderer guards and service-worker façade.
 * `exists` callbacks allow service layer to reject cross-workspace/class references.
 */
export function validateHistoryScope(
  scope: unknown,
  ctx?: { workspaceId?: string; classExists?: (id: string) => boolean; examExists?: (id: string) => boolean; studentExists?: (id: string) => boolean }
): { ok: boolean; scope?: HistoryScope; issues: HistoryScopeIssue[] } {
  const parsed = HistoryScopeSchema.safeParse(scope || {});
  if (!parsed.success) {
    return {
      ok: false,
      issues: [{ code: 'NON_HISTORY_METRIC', message: parsed.error.issues.map((i) => i.message).join('；') || '历史范围参数不合法' }]
    };
  }
  const issues: HistoryScopeIssue[] = [];
  const s = parsed.data;
  if (s.workspaceId && ctx?.workspaceId && s.workspaceId !== ctx.workspaceId) {
    issues.push({ code: 'WORKSPACE_MISMATCH', message: '范围引用了其它工作区，已拒绝' });
  }
  for (const cid of s.classIds || []) {
    if (ctx?.classExists && !ctx.classExists(cid)) issues.push({ code: 'MISSING_CLASS', message: `班级不存在或不可访问：${cid}` });
  }
  if (s.examId && ctx?.examExists && !ctx.examExists(s.examId)) issues.push({ code: 'MISSING_EXAM', message: `考试不存在或不可访问：${s.examId}` });
  if (s.baselineExamId && ctx?.examExists && !ctx.examExists(s.baselineExamId)) issues.push({ code: 'MISSING_EXAM', message: `基线考试不存在或不可访问：${s.baselineExamId}` });
  if (s.studentId && ctx?.studentExists && !ctx.studentExists(s.studentId)) issues.push({ code: 'MISSING_STUDENT', message: '学生不存在或不可访问' });
  return { ok: issues.length === 0, scope: s, issues };
}

export interface HistoryExamSummary {
  id: string;
  name: string;
  examDate: string;
  examType: string;
  status: string;
  hasHistorySubject: boolean;
  hasHistoryScores: boolean;
  metricCode: string | null;
  metricBasis: string | null;
  maxU: number | null;
  maxPoints: number | null;
  maxConfirmed: boolean;
  validCount: number;
  absentCount: number;
  participantCount: number;
  expectedCount: number;
  unknownCount: number;
  questionStatus: 'NONE' | 'PARTIAL' | 'COMPLETE';
  questionCount: number;
  rankAvailable: boolean;
  revision: number;
}

export interface HistoryDashboardTodo {
  kind: 'REVIEW_SIGNAL' | 'MAX_UNCONFIRMED' | 'MISSING_QUESTIONS' | 'CONFIRM_DATA' | 'NO_COMPARISON_BASELINE';
  title: string;
  detail: string;
  count?: number;
  targetExamId?: string;
  targetStudentId?: string;
  targetRoute?: string;
  severity: 'INFO' | 'WARN';
}

export interface HistoryDashboardDTO {
  workspaceId: string;
  dataRevision: number;
  generatedAt: string;
  hasData: boolean;
  reason?: 'NO_CLASS' | 'NO_HISTORY_DATA' | 'NO_HISTORY_SCORES' | 'EXAM_NO_HISTORY';
  scope: {
    subject: 'history';
    subjectName: string;
    classId: string | null;
    className: string;
    classIds: string[];
    examId: string | null;
    examName: string | null;
    examDate: string | null;
    metricCode: string | null;
    metricBasis: string | null;
    maxU: number | null;
    maxPoints: number | null;
    maxConfirmed: boolean;
    populationMode: string;
  };
  metrics: {
    validCount: number;
    expectedCount: number;
    absentCount: number;
    unknownCount: number;
    notSelectedCount: number;
    meanPoints: number | null;
    meanScoreRate: number | null;
    maxPoints: number | null;
    maxStatus: 'CONFIRMED' | 'UNKNOWN';
    baselineExamId: string | null;
    baselineExamName: string | null;
    deltaRate: number | null;
    deltaUnit: 'pp';
    comparisonAvailable: boolean;
    comparisonReason: string | null;
    improveCount: number | null;
    declineCount: number | null;
    flatCount: number | null;
    comparableCount: number | null;
    notComparableCount: number | null;
    reviewCount: number;
  };
  attendee: { validCount: number; expectedCount: number };
  trend: Array<{ examId: string; examName: string; examDate: string; meanRate: number | null; meanPoints: number | null; validCount: number; maxPoints: number | null; maxConfirmed: boolean }>;
  practice: {
    questionCount: number;
    questionStatus: 'NONE' | 'PARTIAL' | 'COMPLETE';
    confirmedTypeTags: number;
    confirmedKnowledgeTags: number;
    rankAvailable: boolean;
    coverage: { score: { available: number; expected: number; complete: boolean }; rank: { available: number; expected: number; status: 'NONE' | 'PARTIAL' | 'COMPLETE' }; questions: { status: 'NONE' | 'PARTIAL' | 'COMPLETE' }; tags: { confirmedType: number; confirmedKnowledge: number; proposed: number } };
  };
  attention: { activeTotal: number; distinctStudentCount: number; items: Array<Record<string, unknown>> };
  todos: HistoryDashboardTodo[];
  recentExams: HistoryExamSummary[];
}

export interface HistoryExamOverviewDTO {
  examId: string;
  examName: string;
  examDate: string;
  classId: string | null;
  className: string;
  hasHistory: boolean;
  reason?: 'NO_HISTORY_SUBJECT' | 'NO_HISTORY_SCORES';
  dataRevision: number;
  metric: {
    metricCode: string | null;
    displayName: string | null;
    scoreBasis: string | null;
    maxU: number | null;
    maxPoints: number | null;
    maxConfirmed: boolean;
    meanPoints: number | null;
    meanScoreRate: number | null;
    validCount: number;
    absentCount: number;
    notSelectedCount: number;
    unknownCount: number;
    expectedCount: number;
    histogram: Array<{ label: string; count: number; minU: number; maxU: number }>;
    thresholds: Record<string, unknown>;
  };
  comparison: {
    available: boolean;
    reason: string | null;
    baselineExamId: string | null;
    baselineExamName: string | null;
    baselineExamDate: string | null;
    metricKey: string | null;
    populationMode: 'COMMON_STUDENTS';
    commonStudentCount: number;
    baseOnlyCount: number;
    currentOnlyCount: number;
    improveCount: number;
    declineCount: number;
    flatCount: number;
    comparableCount: number;
    notComparableCount: number;
    deltaRate: number | null;
    deltaPoints: number | null;
  };
  cohorts: Array<Record<string, unknown>>;
  practice: HistoryDashboardDTO['practice'];
  todos: HistoryDashboardTodo[];
}

export interface HistoryTimelineRecord {
  examId: string;
  examName: string;
  examDate: string;
  historicalClassId: string | null;
  participationState: string;
  metricCode: string | null;
  metricBasis: string | null;
  pointsU: number | null;
  points: number | null;
  maxU: number | null;
  maxPoints: number | null;
  maxConfirmed: boolean;
  valueStatus: string;
  scoreRate: number | null;
  rank: number | null;
  rankScope: string | null;
  rankCohortLabel: string | null;
  rankPopulationN: number | null;
  sourceRefId: string | null;
  quality: string | null;
}

export interface HistoryStudentTimelineDTO {
  studentId: string;
  displayName: string;
  currentClassId: string | null;
  currentClassName: string | null;
  dataRevision: number;
  records: HistoryTimelineRecord[];
  latest: HistoryTimelineRecord | null;
  previousComparable: HistoryTimelineRecord | null;
  deltaRate: number | null;
  deltaPoints: number | null;
  comparisonReason: string | null;
  followups: Array<{ id: string; state: string; reason: string; metricRef: string; target: Record<string, unknown> }>;
  warnings: string[];
}

export interface HistoryCompareResult {
  comparable: boolean;
  reasons: string[];
  baselineExamId: string;
  currentExamId: string;
  classId: string | null;
  metricKey: string | null;
  metricBase: string | null;
  populationMode: string;
  commonStudentCount: number;
  baseOnlyCount: number;
  currentOnlyCount: number;
  improveCount: number;
  declineCount: number;
  flatCount: number;
  comparableCount: number;
  notComparableCount: number;
  items: Array<Record<string, unknown>>;
  total: number;
  page: number;
  pageSize: number;
  dataRevision: number;
}
