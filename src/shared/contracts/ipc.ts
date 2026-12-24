import { z } from 'zod';
import { idSchema, isoDateSchema, writeGuardSchema, reasonGuardSchema } from './common';
import {
  HistoryDashboardInputSchema,
  HistoryExamListInputSchema,
  HistoryExamOverviewInputSchema,
  HistoryStudentTimelineInputSchema,
  HistoryCompareInputSchema,
  HistoryQuestionAnalysisInputSchema
} from '../history-domain';

export const IPC_EVENT_CHANNELS = ['imports:job', 'system:revisionChanged', 'ai:runEvent', 'backup:job'] as const;
export type IpcEventChannel = (typeof IPC_EVENT_CHANNELS)[number];

const str = (max = 200) => z.string().max(max);
const reqStr = (max = 200) => z.string().trim().min(1).max(max);
const int = () => z.number().int();
const pageShape = { page: z.number().int().min(1).max(100000).optional(), pageSize: z.number().int().min(1).max(200).optional(), sort: str(64).optional() };
const scopeTypeSchema = z.enum(['CLASS', 'SCHOOL', 'DISTRICT', 'CITY', 'PROVINCE', 'OTHER']);
const scoreBasisSchema = z.enum(['RAW', 'ASSIGNED', 'SOURCE_COMPOSITE', 'CALCULATED_RAW', 'CALCULATED_ASSIGNED', 'OTHER']);
const valueStatusSchema = z.enum(['VALID', 'ABSENT', 'NOT_SELECTED', 'NOT_SCANNED', 'MISSING', 'PENDING']);
const guard = writeGuardSchema;
const rguard = reasonGuardSchema;
const rec = () => z.record(z.string().max(80), z.unknown());

const analysisScopeSchema = z.object({
  workspaceId: str(80).optional(),
  examIds: z.array(idSchema).max(500),
  studentIds: z.array(idSchema).max(2000).optional(),
  classIds: z.array(idSchema).max(100).optional(),
  subjectCodes: z.array(str(40)).max(50).optional(),
  metricCodes: z.array(str(80)).max(100).optional(),
  scoreBasis: str(40).optional(),
  cohort: z.object({
    scopeType: scopeTypeSchema,
    populationKeys: z.array(str(120)).max(50).optional(),
    selectionGroup: str(40).optional()
  }).strict().nullable().optional(),
  populationMode: z.enum(['EXAM_PARTICIPANTS', 'COMMON_STUDENTS', 'CURRENT_ROSTER']),
  includeArchived: z.boolean().optional(),
  startDate: isoDateSchema.optional(),
  endDate: isoDateSchema.optional()
}).strict();

const identifierInput = z.object({
  kind: z.enum(['STUDENT_NO', 'CANDIDATE_NO', 'ADMISSION_NO', 'OTHER']),
  value: reqStr(80),
  issuer: str(80).optional(),
  verified: z.boolean().optional(),
  validFrom: isoDateSchema.nullable().optional(),
  validTo: isoDateSchema.nullable().optional(),
  examId: idSchema.nullable().optional()
}).strict();

const fieldBindingSchema = z.object({
  columnIndex: int().min(0).max(511),
  headerPath: z.array(str(200)).max(10),
  target: z.enum(['student.name', 'student.identifier', 'score', 'rank', 'question', 'groupStat', 'questionScore', 'wrongList', 'selectionGroup', 'classLabel', 'status']),
  semantic: z.record(z.string().max(40), str(200)),
  required: z.boolean()
}).strict();

const confirmedMappingSchema = z.object({
  schemaVersion: z.literal(1),
  adapterId: reqStr(40),
  adapterVersion: reqStr(20),
  ruleId: str(80).optional(),
  ruleVersion: int().min(1).optional(),
  fileKind: str(40),
  sheetSelectors: z.array(z.object({
    sheetName: reqStr(200),
    purpose: z.enum(['ROSTER', 'SCORES', 'RANKS', 'QUESTION_STATS', 'GROUP_STATS', 'UNKNOWN']).optional(),
    range: str(40).optional(),
    headerRows: z.array(int().min(0)).max(20).optional(),
    bodyStart: int().min(0).optional(),
    bodyEnd: int().min(0).optional()
  }).strict()).max(50),
  headerRows: z.array(int().min(0)).max(20),
  bindings: z.array(fieldBindingSchema).max(600),
  options: z.object({
    headerRows: z.array(int().min(0)).max(20).optional(),
    scoreBasisDefault: z.enum(['RAW', 'ASSIGNED', 'SOURCE_COMPOSITE', 'OTHER']).optional(),
    statusDictionary: z.record(z.string().max(40), valueStatusSchema).optional(),
    maxScores: z.record(z.string().max(40), z.number().finite().min(0)).optional(),
    listSemantics: z.enum(['ALL_SUB_FULL_SCORE_STUDENTS_LISTED', 'ZERO_ONLY', 'UNKNOWN']).optional(),
    confirmedEffectiveSetSource: z.enum(['EXAM_SUBJECT_VALID_SCORES', 'IMPORT_PARTICIPANTS', 'EXPLICIT_LIST']).optional(),
    allowPartial: z.boolean().optional(),
    extra: z.record(z.string().max(40), z.unknown()).optional()
  }).strict()
}).strict();

const pageContextSchema = z.object({
  pageId: z.enum(['dashboard', 'student-list', 'student-detail', 'exam-list', 'exam-detail', 'compare', 'class-analysis', 'question-analysis', 'knowledge', 'followup', 'data', 'reports', 'settings']),
  workspaceId: idSchema,
  studentId: idSchema.optional(),
  classId: idSchema.optional(),
  examId: idSchema.optional(),
  baselineExamId: idSchema.optional(),
  subjectCode: str(40).optional(),
  metricCode: str(80).optional(),
  populationKey: str(120).optional(),
  rankScope: scopeTypeSchema.optional(),
  dateRange: z.object({ start: isoDateSchema, end: isoDateSchema }).strict().optional(),
  viewId: str(80).optional(),
  selectedEntityIds: z.array(idSchema).max(100).optional(),
  filters: z.record(z.string().max(60), z.union([str(200), z.array(str(100)).max(50), z.boolean()])),
  dataRevision: int().min(0),
  capturedAt: str(40)
}).strict();

const aiRequestSchema = z.object({
  sessionId: idSchema,
  clientRequestId: idSchema,
  userText: str(4000).refine((s) => s.trim().length > 0, '问题不能为空'),
  contextSnapshot: pageContextSchema,
  scopeSelection: z.enum(['PAGE', 'STUDENT', 'EXAM', 'CLASS', 'SPECIFIED', 'WORKSPACE']),
  scopeMode: z.enum(['FOLLOW_PAGE', 'PINNED', 'EXPLICIT_QUERY']).optional(),
  pinnedIds: z.array(idSchema).max(20).optional(),
  dataRevision: int().min(0),
  providerProfileId: idSchema,
  egressConsentId: str(120).optional(),
  allowLocalDeterministic: z.boolean().optional()
}).strict();

const resolutionItem = z.object({
  candidateId: str(120).optional(),
  group: str(80).optional(),
  action: reqStr(40),
  studentId: idSchema.optional(),
  scoreBasis: z.enum(['RAW', 'ASSIGNED', 'SOURCE_COMPOSITE', 'OTHER']).optional(),
  effectiveStudentIds: z.array(idSchema).max(500).optional(),
  reason: str(300).optional()
}).strict();


export interface IpcRouteSpec {
  channel: string;
  input: z.ZodTypeAny;
  /** Where the operation runs: service-worker business service or main process native/AI/backup service. */
  executor: 'worker' | 'main';
  /** Optional override of the worker operation name when channel differs. */
  workerOp?: string;
  summary: string;
}

function w(channel: string, input: z.ZodTypeAny, summary: string, workerOp?: string): IpcRouteSpec {
  return { channel, input, executor: 'worker', summary, ...(workerOp ? { workerOp } : {}) };
}
function m(channel: string, input: z.ZodTypeAny, summary: string): IpcRouteSpec {
  return { channel, input, executor: 'main', summary };
}

export const IPC_ROUTES: IpcRouteSpec[] = [
  // System / settings / backup / access control
  m('system.initialize', z.object({}).strict(), '初始化工作区、schema、revision 与 AI 状态'),
  w('system.getSettings', z.object({}).strict(), '读取脱敏安全设置', 'settings.getSafeSettings'),
  w('system.updateSettings', z.object({ settings: rec(), guard, reason: str(300).optional() }).strict(), '更新白名单设置', 'settings.updateSafeSettings'),
  w('system.getStorageSummary', z.object({}).strict(), '读取数据统计与存储摘要', 'settings.getStorageSummary'),
  m('system.getStorageInfo', z.object({}).strict(), '获取本地数据目录/磁盘/备份状态（仅本机显示）'),
  m('system.selectSavePath', z.object({ kind: z.enum(['REPORT', 'BACKUP', 'ISSUES', 'DIAGNOSTICS', 'TEMPLATE']), suggestedName: str(160), format: z.enum(['XLSX', 'CSV', 'HTML', 'PDF']).optional() }).strict(), '系统保存对话框并颁发 saveToken'),
  m('system.selectBackupFile', z.object({}).strict(), '系统选择备份文件并颁发 fileToken'),
  m('system.backupPreview', z.object({ options: z.object({ includeConversations: z.boolean().default(false), includeReports: z.boolean().default(false), encrypted: z.boolean().default(false), hasPassphrase: z.boolean().default(false) }).strict() }).strict(), '备份范围、大小与风险预览'),
  m('system.backupCreate', z.object({ saveToken: idSchema, options: z.object({ includeConversations: z.boolean().default(false), includeReports: z.boolean().default(false), passphrase: str(200).optional() }).strict(), confirmUnencrypted: z.boolean().optional(), guard }).strict(), '创建一致性备份并完整校验'),
  m('system.restorePreview', z.object({ fileToken: idSchema, passphrase: str(200).optional() }).strict(), '备份预检、Zip Slip/哈希/DB校验'),
  m('system.restore', z.object({ previewToken: idSchema, mode: z.enum(['NEW_WORKSPACE', 'OVERWRITE_CURRENT']), confirmText: str(80), guard: rguard }).strict(), '恢复到独立工作区或确认覆盖'),
  m('system.cleanupStorage', z.object({ previewOnly: z.boolean().default(true), olderThanHours: z.number().finite().min(0).max(8760).default(24), confirm: z.boolean().default(false), guard: writeGuardSchema.optional() }).strict(), '预览或清理孤儿 staging/未引用对象'),
  m('system.getAccessLockStatus', z.object({}).strict(), '查询应用访问锁状态'),
  m('system.setupAccessLock', z.object({ password: str(200), confirmPassword: str(200) }).strict(), '设置本地访问口令'),
  m('system.unlockApp', z.object({ password: str(200) }).strict(), '解锁应用会话'),
  m('system.lockApp', z.object({}).strict(), '立即锁定应用会话'),
  m('system.changeAccessPassword', z.object({ oldPassword: str(200), newPassword: str(200) }).strict(), '修改访问口令'),
  m('system.disableAccessLock', z.object({ password: str(200) }).strict(), '关闭访问口令保护'),
  m('system.runScheduledBackupNow', z.object({ guard }).strict(), '立即触发一次定期备份策略'),
  m('system.listBackups', z.object({}).strict(), '列出备份清单与最近状态'),
  m('system.getDiagnostics', z.object({ maxLines: int().min(10).max(500).default(200) }).strict(), '读取已脱敏的运行诊断日志尾部'),
  m('system.getAboutInfo', z.object({}).strict(), '读取版本、build id、提交、运行模式与本地数据路径（关于/诊断）'),

  // Classes and subjects
  w('classes.list', z.object({ filter: z.object({ search: str(80).optional(), status: z.enum(['ACTIVE', 'ARCHIVED', 'ALL']).optional(), academicYear: str(30).optional(), grade: str(30).optional() }).strict().optional(), ...pageShape, includeArchived: z.boolean().optional() }).strict(), '班级列表', 'classes.list'),
  w('classes.create', z.object({ data: z.object({ schoolName: reqStr(100), academicYear: reqStr(30), grade: reqStr(30), classCode: reqStr(20), name: str(80).optional(), selectionGroup: str(40).nullable().optional() }).strict(), guard }).strict(), '创建班级', 'classes.create'),
  w('classes.update', z.object({ id: idSchema, patch: z.object({ schoolName: reqStr(100).optional(), academicYear: str(30).optional(), grade: str(30).optional(), classCode: str(20).optional(), name: str(80).optional(), selectionGroup: str(40).nullable().optional() }).strict(), guard: rguard }).strict(), '编辑班级（不改历史快照）', 'classes.update'),
  w('classes.archive', z.object({ id: idSchema, guard: rguard }).strict(), '归档班级', 'classes.archive'),
  w('classes.listSubjects', z.object({ includeInactive: z.boolean().optional() }).strict(), '学科字典', 'classes.listSubjects'),
  w('classes.saveSubject', z.object({ data: z.object({ id: idSchema.optional(), code: reqStr(30), displayName: reqStr(30), group: str(40).optional(), isActive: z.boolean().optional() }).strict(), guard }).strict(), '扩展或启停学科', 'classes.saveSubject'),

  // Students
  w('students.list', z.object({ filter: z.object({ search: str(80).optional(), classId: idSchema.optional(), status: z.enum(['ACTIVE', 'ARCHIVED', 'MERGED', 'ALL']).optional(), selectionGroup: str(40).optional(), identifier: str(80).optional() }).strict().optional(), ...pageShape }).strict(), '学生分页检索', 'students.list'),
  w('students.get', z.object({ studentId: idSchema }).strict(), '学生档案详情', 'students.get'),
  w('students.create', z.object({ data: z.object({ displayName: reqStr(50), gender: str(10).nullable().optional(), identifiers: z.array(identifierInput).max(20).optional(), classId: idSchema.nullable().optional(), fromDate: isoDateSchema.nullable().optional(), selectionGroup: str(40).nullable().optional() }).strict(), guard }).strict(), '手动建档', 'students.create'),
  w('students.update', z.object({ id: idSchema, patch: z.object({ displayName: str(50).optional(), gender: str(10).nullable().optional(), identifiers: z.array(identifierInput).max(20).optional(), replaceIdentifiers: z.boolean().optional() }).strict(), guard: rguard }).strict(), '编辑学生档案', 'students.update'),
  w('students.archive', z.object({ id: idSchema, guard: rguard }).strict(), '归档学生（保留历史）', 'students.archive'),
  w('students.memberships.set', z.object({ studentId: idSchema, classId: idSchema, fromDate: isoDateSchema, toDate: isoDateSchema.nullable().optional(), selectionGroup: str(40).nullable().optional(), isPrimary: z.boolean().optional(), closePrevious: z.boolean().optional(), guard: rguard }).strict(), '设置历史班级/选科归属', 'students.setMembership'),
  w('students.previewMerge', z.object({ ids: z.array(idSchema).min(2).max(5) }).strict(), '学生合并影响预览', 'students.previewMerge'),
  w('students.commitMerge', z.object({ mergeToken: idSchema, primaryStudentId: idSchema, conflictPolicy: z.enum(['ABORT', 'KEEP_TARGET', 'KEEP_SECONDARY']).optional(), guard: rguard }).strict(), '确认合并学生身份', 'students.commitMerge'),
  w('students.unmergeStudent', z.object({ mergeRecordId: idSchema, guard: rguard }).strict(), '按审计拆解错误合并', 'students.unmergeStudent'),
  w('students.reassignParticipant', z.object({ participantId: idSchema, targetStudentId: idSchema, guard: rguard }).strict(), '修复考试参与归属', 'students.reassignParticipantStudent'),
  w('students.reassignIdentifier', z.object({ identifierId: idSchema, targetStudentId: idSchema, verified: z.boolean(), guard: rguard }).strict(), '修复身份编号归属', 'students.reassignIdentifier'),
  w('students.notes.add', z.object({ studentId: idSchema, kind: str(30).optional(), text: reqStr(2000), authorLabel: str(40).optional(), guard }).strict(), '添加教师备注/目标', 'students.addStudentNote'),
  w('students.notes.delete', z.object({ studentId: idSchema, noteId: idSchema, guard: rguard }).strict(), '删除教师备注', 'students.deleteStudentNote'),

  // Exams
  w('exams.list', z.object({ filter: z.object({ search: str(80).optional(), status: z.enum(['DRAFT', 'ACTIVE', 'ARCHIVED', 'ALL']).optional(), examType: str(40).optional(), dateFrom: isoDateSchema.optional(), dateTo: isoDateSchema.optional(), includeArchived: z.boolean().optional() }).strict().optional(), ...pageShape }).strict(), '考试列表（按考期排序）', 'exams.list'),
  w('exams.get', z.object({ examId: idSchema }).strict(), '考试详情与口径', 'exams.get'),
  w('exams.create', z.object({ data: z.object({
    name: reqStr(160), examDate: isoDateSchema, dateEnd: isoDateSchema.nullable().optional(), academicTerm: str(40).nullable().optional(), examType: str(40).optional(), organizer: str(80).nullable().optional(), memo: str(500).nullable().optional(), status: z.enum(['DRAFT', 'ACTIVE']).optional(),
    subjects: z.array(z.object({ subjectCode: reqStr(30), maxRawU: int().positive().nullable().optional(), paperName: str(80).nullable().optional() }).strict()).max(30).optional(),
    metrics: z.array(z.object({ metricCode: reqStr(80), kind: z.enum(['SUBJECT', 'TOTAL', 'COMBINATION']).optional(), scoreBasis: scoreBasisSchema, maxU: int().positive().nullable().optional(), examSubjectId: idSchema.nullable().optional(), subjectCode: str(30).nullable().optional(), displayName: reqStr(80), definition: rec().optional() }).strict()).max(100).optional(),
    cohorts: z.array(z.object({ scopeType: scopeTypeSchema, scopeLabel: reqStr(80), populationKey: reqStr(120), stream: str(30).nullable().optional(), selectionGroup: str(40).nullable().optional(), rankPolicy: str(40).optional() }).strict()).max(30).optional()
  }).strict(), guard }).strict(), '创建考试与口径', 'exams.create'),
  w('exams.update', z.object({ examId: idSchema, patch: z.object({ name: str(160).optional(), examDate: isoDateSchema.optional(), dateEnd: isoDateSchema.nullable().optional(), academicTerm: str(40).nullable().optional(), examType: str(40).optional(), organizer: str(80).nullable().optional(), memo: str(500).nullable().optional(), status: z.enum(['DRAFT', 'ACTIVE']).optional() }).strict(), guard: rguard }).strict(), '编辑考试元信息', 'exams.update'),
  w('exams.archive', z.object({ examId: idSchema, guard: rguard }).strict(), '归档考试', 'exams.archive'),
  w('exams.configure', z.object({ examId: idSchema, subjects: z.array(rec()).max(30).optional(), metrics: z.array(rec()).max(100).optional(), cohorts: z.array(rec()).max(30).optional(), previewOnly: z.boolean().optional(), guard: z.object({ expectedRevision: int().min(0), reason: str(500).optional() }).strict() }).strict(), '配置满分/指标/群体与影响预览', 'exams.configure'),
  w('exams.coverage', z.object({ examId: idSchema }).strict(), '考试数据覆盖实时计算', 'exams.getExamCoverage'),
  w('exams.attachments.list', z.object({ examId: idSchema, examSubjectId: idSchema.optional() }).strict(), '考试附件列表', 'exams.listExamAttachments'),
  m('exams.attachments.add', z.object({ examId: idSchema, examSubjectId: idSchema.optional(), fileToken: idSchema, kind: z.enum(['PAPER', 'ANSWER', 'STATISTICS', 'OTHER']), locatorNote: str(300).optional(), guard }).strict(), '关联本地试卷/答案附件（fileToken）'),
  w('exams.attachments.extractText', z.object({ attachmentId: idSchema, maxChars: int().min(100).max(100000).optional() }).strict(), '受限提取附件文本', 'exams.extractAttachmentText'),
  w('exams.selectAttachmentFile', z.object({}).strict(), '系统选择试卷/答案附件并颁发 fileToken'),
  w('exams.saveQuestionText', z.object({ questionId: idSchema, excerpt: str(20000).nullable().optional(), answerExcerpt: str(20000).nullable().optional(), sourceAttachmentId: idSchema.nullable().optional(), locator: str(300).nullable().optional(), status: z.enum(['DRAFT', 'CONFIRMED', 'ARCHIVED']).optional(), guard }).strict(), '保存题干与答案片段', 'knowledge.saveQuestionText'),

  // Imports
  m('imports.selectFiles', z.object({}).strict(), '系统多选 Excel/CSV 并颁发 fileToken'),
  m('imports.selectDirectory', z.object({}).strict(), '系统选择目录并颁发 dirToken'),
  m('imports.authorizeDropped', z.object({ paths: z.array(str(1024)).min(1).max(200) }).strict(), '拖入文件经安全校验后颁发 fileToken'),
  m('imports.discover', z.object({ sourceTokens: z.array(idSchema).min(1).max(200), targetExamId: idSchema.optional(), rosterClassId: idSchema.optional(), kindHint: z.enum(['ROSTER', 'EXAM', 'MANUAL']).optional() }).strict(), '发现目录/文件并启动识别暂存'),
  w('imports.setTarget', z.object({ jobId: idSchema, targetExamId: idSchema.optional(), targetClassId: idSchema.optional(), rosterClassId: idSchema.optional() }).strict(), '设置导入目标考试/班级', 'imports.setImportTarget'),
  w('imports.start', z.object({ jobId: idSchema, confirmedMapping: confirmedMappingSchema.optional() }).strict(), '启动解析校验作业', 'imports.startImportJob'),
  w('imports.getState', z.object({ jobId: idSchema }).strict(), '查询导入作业状态（断线恢复）', 'imports.getImportJobState'),
  w('imports.getPage', z.object({ jobId: idSchema, kind: z.enum(['files', 'roster', 'participants', 'scores', 'ranks', 'questions', 'questionScores', 'groupStats', 'issues', 'unresolved', 'previewRows']), page: z.number().int().min(1).optional(), pageSize: z.number().int().min(1).max(1000).optional() }).strict(), '分页读取导入候选/异常', 'imports.getImportPage'),
  w('imports.saveRule', z.object({ jobId: idSchema, mapping: confirmedMappingSchema, ruleName: reqStr(80) }).strict(), '保存映射规则新版本', 'imports.saveImportRule'),
  w('imports.applyMapping', z.object({ jobId: idSchema, fileId: idSchema.optional(), mapping: confirmedMappingSchema, ruleId: idSchema.optional(), allowChangedFingerprint: z.boolean().optional() }).strict(), '应用映射并重新校验', 'imports.applyImportMapping'),
  w('imports.resolve', z.object({ jobId: idSchema, resolutions: z.array(resolutionItem).min(1).max(2000) }).strict(), '确认身份/口径/冲突处理决定', 'imports.resolveImportCandidates'),
  w('imports.paste', z.object({ target: z.object({ kind: z.enum(['ROSTER', 'EXAM', 'SCORES']), examId: idSchema.optional(), classId: idSchema.optional() }).strict(), mapping: confirmedMappingSchema, text: str(2_000_000) }).strict(), '批量粘贴进入统一候选预览流程', 'imports.pasteImport'),
  w('imports.preview', z.object({ jobId: idSchema }).strict(), '生成预览与绑定 previewToken', 'imports.previewImport'),
  w('imports.commit', z.object({ jobId: idSchema, previewToken: idSchema, expectedRevision: int().min(0), confirmation: z.literal(true) }).strict(), '确认原子提交导入', 'imports.commitImport'),
  w('imports.cancel', z.object({ jobId: idSchema }).strict(), '取消导入（提交事务中不强杀）', 'imports.cancelImportJob'),
  w('imports.listBatches', z.object({ filter: z.object({ state: str(30).optional(), kind: str(30).optional(), examId: idSchema.optional() }).strict().optional(), ...pageShape }).strict(), '导入历史批次', 'imports.listImportBatches'),
  w('imports.getBatch', z.object({ batchId: idSchema }).strict(), '批次详情/来源/变更审计', 'imports.getImportBatch'),
  w('imports.previewUndo', z.object({ batchId: idSchema }).strict(), '撤回依赖与影响预览', 'imports.previewImportUndo'),
  w('imports.commitUndo', z.object({ undoToken: idSchema, guard: rguard }).strict(), '确认执行逆向撤回（拒绝盲撤）', 'imports.commitImportUndo'),
  w('imports.listRules', z.object({ ...pageShape }).strict(), '导入映射规则列表', 'imports.listImportRules'),
  w('imports.archiveRule', z.object({ ruleId: idSchema, guard: rguard }).strict(), '停用映射规则（保留历史版本）', 'imports.archiveImportRule'),
  m('imports.exportIssues', z.object({ batchId: idSchema, saveToken: idSchema }).strict(), '导出导入差异/异常报告'),
  m('imports.exportTemplate', z.object({ saveToken: idSchema, templateKind: z.enum(['SCORES', 'ROSTER', 'QUESTIONS']) }).strict(), '导出导入模板（Excel 模板与填写说明）'),

  // Analysis
  w('analysis.dashboard', z.object({ scope: analysisScopeSchema, classId: idSchema.optional(), examId: idSchema.optional() }).strict(), '班主任工作台聚合', 'analysis.getDashboard'),
  w('analysis.studentProfile', z.object({ studentId: idSchema, scope: analysisScopeSchema.partial().optional() }).strict(), '学生成长档案', 'analysis.getStudentProfile'),
  w('analysis.studentTrend', z.object({ studentId: idSchema, scope: analysisScopeSchema, metricCode: str(80).optional(), metricKind: z.enum(['POINTS', 'SCORE_RATE', 'RANK']).optional(), rankScope: scopeTypeSchema.optional() }).strict(), '学生指标趋势', 'analysis.getStudentTrend'),
  w('analysis.compare', z.object({ baselineExamId: idSchema, currentExamId: idSchema, scope: analysisScopeSchema, metricKeys: z.array(str(120)).max(40).optional(), page: z.number().int().min(1).optional(), pageSize: z.number().int().min(1).max(200).optional(), sort: str(120).optional(), directionFilter: z.enum(['IMPROVE', 'DECLINE', 'FLAT', 'ALL']).optional(), rankScope: scopeTypeSchema.optional() }).strict(), '全班进退步对比矩阵', 'analysis.compareExams'),
  w('analysis.classStats', z.object({ scope: analysisScopeSchema, metrics: z.array(str(120)).max(40).optional(), thresholds: z.object({ pass: z.number().min(0).max(100).optional(), excellent: z.number().min(0).max(100).optional(), low: z.number().min(0).max(100).optional() }).strict().optional() }).strict(), '班级学情统计分布', 'analysis.getClassStats'),
  w('analysis.classTrend', z.object({ scope: analysisScopeSchema, metricCode: str(80).optional(), rankScope: scopeTypeSchema.optional() }).strict(), '班级时间趋势', 'analysis.getClassTrend'),
  w('analysis.cohortCompare', z.object({ scope: analysisScopeSchema, metrics: z.array(str(120)).max(40).optional() }).strict(), '班校同口径对比', 'analysis.getCohortComparison'),
  w('analysis.attention', z.object({ scope: analysisScopeSchema, ruleIds: z.array(str(60)).max(20).optional(), page: z.number().int().min(1).optional(), pageSize: z.number().int().min(1).max(200).optional(), includeExcluded: z.boolean().optional() }).strict(), '关注信号列表', 'analysis.getAttentionList'),
  w('analysis.saveAttentionRules', z.object({ rules: z.array(rec()).max(30), guard, reason: str(300).optional() }).strict(), '保存关注阈值规则'),
  w('analysis.getAttentionRules', z.object({}).strict(), '读取当前关注规则', 'analysis.getAttentionRules'),
  w('questions.heatmap', z.object({ scope: analysisScopeSchema, subjectCode: reqStr(30), studentId: idSchema.optional(), classId: idSchema.optional(), tagIds: z.array(idSchema).max(30).optional() }).strict(), '题型/学生热力矩阵', 'questions.getQuestionHeatmap'),
  w('analysis.setAttentionOverride', z.object({ studentId: idSchema, ruleId: str(60), mode: z.enum(['EXCLUDE', 'INCLUDE', 'RESET']), reason: reqStr(300), guard }).strict(), '人工纳入/排除/恢复关注信号', 'analysis.setAttentionOverride'),
  w('analysis.source', z.object({ sourceRefId: idSchema }).strict(), '来源单元格与推断链查询', 'analysis.getSourceEvidence'),
  w('analysis.dataQuality', z.object({ examId: idSchema, subjectCode: str(30).optional() }).strict(), '考试数据质量服务', 'analysis.getDataQuality'),
  // V2 history-only façade (rejects non-history metrics/workspace/class references at worker boundary)
  w('analysis.historyDashboard', HistoryDashboardInputSchema, '历史今日工作台（仅历史数据，不回落总分/其它科）', 'analysis.historyDashboard'),
  w('analysis.historyExamList', HistoryExamListInputSchema, '历史考试列表（含历史满分/有效人数/逐题状态）', 'analysis.historyExamList'),
  w('analysis.historyExamOverview', HistoryExamOverviewInputSchema, '单场历史考试概况与可比变化', 'analysis.historyExamOverview'),
  w('analysis.historyStudentTimeline', HistoryStudentTimelineInputSchema, '学生历史成绩与诊断时间线', 'analysis.historyStudentTimeline'),
  w('analysis.historyStudents', z.object({ classId: idSchema.optional(), search: str(80).optional(), reviewOnly: z.boolean().optional(), page: z.number().int().min(1).optional(), pageSize: z.number().int().min(1).max(100).optional() }).strict(), '历史学生列表（最近历史成绩/变化/排名/待复核/跟进）', 'analysis.historyStudents'),
  w('analysis.historyCompare', HistoryCompareInputSchema, '历史同口径共同学生进退步对比', 'analysis.historyCompare'),
  w('analysis.getHistoryAttentionRules', z.object({}).strict(), '读取历史关注规则（含旧非历史规则只读隔离信息）', 'analysis.getHistoryAttentionRules'),
  w('analysis.saveHistoryAttentionRules', z.object({ rules: z.array(rec()).max(30), guard, reason: str(300).optional() }).strict(), '保存历史关注规则（不改写旧规则）', 'analysis.saveHistoryAttentionRules'),
  w('questions.historyAnalysis', HistoryQuestionAnalysisInputSchema, '历史逐题/题型分析（固定 subjectCode=history）', 'questions.historyAnalysis'),

  // Questions / item & type
  w('questions.list', z.object({ examId: idSchema, subjectCode: str(30).optional(), examSubjectId: idSchema.optional(), nodeKind: z.enum(['LEAF', 'GROUP', 'PAPER_SUMMARY', 'ALL']).optional(), includeSummaries: z.boolean().optional(), ...pageShape }).strict(), '题目结构列表', 'questions.listQuestions'),
  w('questions.detail', z.object({ questionId: idSchema }).strict(), '小题详情与统计', 'questions.getQuestionDetail'),
  w('questions.analysis', z.object({ examId: idSchema, subjectCode: str(30).optional(), examSubjectId: idSchema.optional(), classId: idSchema.optional(), studentId: idSchema.optional(), typeTagId: idSchema.optional(), typeCode: str(40).optional(), sectionKey: str(40).optional(), page: z.number().int().min(1).optional(), pageSize: z.number().int().min(1).max(200).optional(), studentAggregateThresholdU: int().min(0).optional() }).strict(), '逐题诊断与核对', 'questions.getQuestionAnalysis'),
  w('questions.setType', z.object({ questionId: idSchema, tagId: idSchema, guard }).strict(), '设置唯一确认主题型', 'questions.setQuestionType'),
  w('questions.typeTrend', z.object({ scope: analysisScopeSchema, subjectCode: reqStr(30), tagIds: z.array(idSchema).max(30).optional(), studentId: idSchema.optional(), classId: idSchema.optional() }).strict(), '题型跨考试表现', 'questions.getTypeTrend'),
  w('questions.reconcile', z.object({ examSubjectId: idSchema, state: str(30).optional(), ...pageShape }).strict(), '逐题合计对账列表', 'questions.getQuestionReconcileList'),

  // Knowledge & curriculum (P1)
  w('knowledge.catalog', z.object({ subjectCode: str(30).optional(), namespace: z.enum(['QUESTION_TYPE', 'KNOWLEDGE', 'SKILL']).optional(), taxonomyVersion: str(30).optional(), includeInactive: z.boolean().optional() }).strict(), '题型/知识/能力标签字典与树', 'knowledge.getTagCatalog'),
  w('knowledge.upsertTag', z.object({ data: z.object({ id: idSchema.optional(), subjectCode: reqStr(30), namespace: z.enum(['QUESTION_TYPE', 'KNOWLEDGE', 'SKILL']), code: reqStr(60), label: reqStr(80), parentId: idSchema.nullable().optional(), taxonomyVersion: str(30).optional() }).strict(), guard }).strict(), '维护标签树节点', 'knowledge.upsertTag'),
  w('knowledge.archiveTag', z.object({ tagId: idSchema, guard: rguard }).strict(), '归档标签节点', 'knowledge.archiveTag'),
  w('knowledge.map', z.object({ questionId: idSchema, tagIds: z.array(idSchema).min(1).max(20), status: z.enum(['PROPOSED', 'CONFIRMED']).optional(), origin: z.enum(['MANUAL', 'TEMPLATE', 'AI']).optional(), role: z.enum(['PRIMARY', 'SECONDARY']).optional(), note: str(300).optional(), guard }).strict(), '映射题目标签', 'knowledge.mapQuestionTags'),
  w('knowledge.confirm', z.object({ questionId: idSchema, tagId: idSchema, decision: z.enum(['CONFIRM', 'REJECT']), guard }).strict(), '确认或拒绝标签建议', 'knowledge.confirmQuestionTag'),
  w('knowledge.trend', z.object({ scope: analysisScopeSchema, tagIds: z.array(idSchema).min(1).max(30), studentId: idSchema.optional(), classId: idSchema.optional(), minItems: z.number().int().min(1).max(100).optional(), minExams: z.number().int().min(1).max(20).optional() }).strict(), '知识点统计覆盖与趋势', 'knowledge.getKnowledgeTrend'),
  m('knowledge.suggestTags', z.object({ questionId: idSchema, profileId: idSchema, egressConsentId: str(120).optional() }).strict(), 'AI 建议知识点标签（仅写 PROPOSED）'),
  w('knowledge.curriculumPreview', z.object({ subjectCode: reqStr(30), namespace: z.enum(['KNOWLEDGE', 'SKILL']).optional(), curriculum: str(80).optional(), textbookVersion: str(80).optional(), version: reqStr(40), sourceLabel: reqStr(120), tree: z.array(z.object({ code: reqStr(60), label: reqStr(80), parentCode: str(60).nullable().optional(), description: str(200).optional() }).strict()).min(1).max(10000) }).strict(), '课程体系导入差异预览', 'knowledge.previewCurriculumImport'),
  w('knowledge.curriculumCommit', z.object({ previewToken: idSchema, mode: z.enum(['CREATE_TAGS_DRAFT', 'REGISTER_PACKAGE_ONLY']).optional(), guard: rguard }).strict(), '确认导入课程体系新版本', 'knowledge.commitCurriculumImport'),

  // Followups
  w('followups.list', z.object({ studentId: idSchema.optional(), classId: idSchema.optional(), state: z.enum(['OPEN', 'REVIEW', 'RESOLVED', 'ARCHIVED', 'ALL', 'ACTIVE']).optional(), includeArchived: z.boolean().optional(), overdueOnly: z.boolean().optional(), ...pageShape }).strict(), '教学跟进列表与待复查筛选', 'followups.listFollowups'),
  w('followups.create', z.object({ data: z.object({ studentId: idSchema, classId: idSchema.nullable().optional(), examId: idSchema.nullable().optional(), metricRef: reqStr(120), tagId: idSchema.nullable().optional(), reason: reqStr(1000), evidenceRefIds: z.array(idSchema).max(50).optional(), target: rec().optional(), ownerLabel: str(40).optional(), source: z.enum(['MANUAL', 'ATTENTION_SIGNAL', 'AI_DRAFT_CONFIRMED']).optional() }).strict(), guard }).strict(), '创建教师关注与阶段目标', 'followups.createFollowup'),
  w('followups.addEntry', z.object({ followupId: idSchema, kind: z.enum(['OBSERVATION', 'ACTION', 'REVIEW']), text: reqStr(2000), comparisonRef: rec().optional(), entryDate: isoDateSchema.optional(), authorLabel: str(40).optional(), guard }).strict(), '追加指导/观察/复查记录', 'followups.addFollowupEntry'),
  w('followups.updateState', z.object({ followupId: idSchema, state: z.enum(['OPEN', 'REVIEW', 'RESOLVED', 'ARCHIVED']), note: str(1000).optional(), guard: rguard }).strict(), '教师确认跟进状态', 'followups.updateFollowupState'),
  w('followups.review', z.object({ followupId: idSchema, currentExamId: idSchema.optional() }).strict(), '复查目标指标可比变化预览', 'followups.reviewFollowup'),

  // Reports
  m('reports.preview', z.object({ reportType: z.enum(['COMPARE', 'STUDENT', 'CLASS', 'SUBJECT', 'QUESTION_ISSUES', 'FOLLOWUP_SUMMARY']), scope: analysisScopeSchema, fieldSelection: z.object({ includeName: z.boolean().optional(), includeIdentifiers: z.boolean().optional(), fields: z.array(str(80)).max(50).optional(), format: z.enum(['XLSX', 'CSV', 'HTML', 'PDF']).optional() }).strict().optional(), studentIds: z.array(idSchema).max(500).optional(), directionFilter: z.enum(['IMPROVE', 'DECLINE', 'FLAT', 'ALL']).optional(), metricKeys: z.array(str(120)).max(40).optional(), sort: str(80).optional(), rankScope: scopeTypeSchema.optional() }).strict(), '生成报告快照预览'),
  m('reports.export', z.object({ snapshotId: idSchema, saveToken: idSchema, confirmation: z.literal(true), format: z.enum(['XLSX', 'CSV', 'HTML', 'PDF']).optional() }).strict(), '导出报告快照到安全目标'),
  w('reports.history', z.object({ ...pageShape }).strict(), '历史报告版本记录', 'reports.listReportHistory'),

  // AI (Main AI Manager)
  m('ai.listProfiles', z.object({}).strict(), 'AI 模型配置列表（掩码凭据）'),
  m('ai.saveProfile', z.object({ profile: rec(), apiKey: str(500).optional(), persistCredential: z.boolean().optional() }).strict(), '保存模型配置与凭据'),
  m('ai.deleteProfile', z.object({ profileId: idSchema }).strict(), '删除模型配置'),
  m('ai.test', z.object({ profileId: idSchema.optional(), profile: rec().optional(), apiKey: str(500).optional() }).strict(), '测试模型连接与能力探测'),
  m('ai.setEnabled', z.object({ enabled: z.boolean() }).strict(), '启用或禁用 AI 助手'),
  m('ai.getRuntimeEngine', z.object({}).strict(), '读取 AI 运行时引擎（langchain 默认 / legacy 显式回滚）'),
  m('ai.setRuntimeEngine', z.object({ engine: z.enum(['langchain', 'legacy']) }).strict(), '切换 AI 运行时引擎（不并行运行两套工具循环）'),
  m('ai.startExamAnalysisTask', z.object({ examId: idSchema, baselineExamId: idSchema.nullable().optional(), classId: idSchema.nullable().optional(), title: str(160).optional(), dataRevision: z.number().int().min(0).optional() }).strict(), '启动历史考试讲评诊断 Graph（LangGraph，可回退持久化）'),
  m('ai.startFollowupReviewTask', z.object({ studentId: idSchema.nullable().optional(), classId: idSchema.nullable().optional(), examId: idSchema.nullable().optional(), title: str(160).optional(), dataRevision: z.number().int().min(0).optional() }).strict(), '启动上次跟进复查诊断 Graph'),
  m('ai.resumeDiagnosticTask', z.object({ taskId: idSchema, decision: z.enum(['APPROVED', 'REJECTED']), note: str(500).optional(), editedBody: str(20000).optional(), createFollowup: z.boolean().optional() }).strict(), '教师审核/确认或拒绝对话诊断草稿（revision 校验，幂等）'),
  m('ai.getDiagnosticTask', z.object({ taskId: idSchema }).strict(), '读取诊断任务状态/步骤/事实/草稿'),
  m('ai.listDiagnosticTasks', z.object({ limit: z.number().int().min(1).max(100).optional() }).strict(), '列出本地诊断任务'),
  m('ai.cancelDiagnosticTask', z.object({ taskId: idSchema }).strict(), '取消诊断任务'),
  m('ai.clearDiagnosticTasks', z.object({}).strict(), '清理本地诊断任务与 checkpoint'),
  m('ai.getStatus', z.object({}).strict(), 'AI 运行状态'),
  m('ai.openSession', z.object({ context: pageContextSchema, sessionId: idSchema.optional(), scopeMode: str(30).optional() }).strict(), '打开/创建 AI 会话'),
  m('ai.listSessions', z.object({ search: str(100).optional(), limit: z.number().int().min(1).max(200).optional() }).strict(), '搜索本地会话历史'),
  m('ai.renameSession', z.object({ sessionId: idSchema, title: reqStr(80) }).strict(), '命名会话'),
  m('ai.listMessages', z.object({ sessionId: idSchema, page: z.number().int().min(1).optional(), pageSize: z.number().int().min(1).max(200).optional() }).strict(), '读取会话消息'),
  m('ai.send', aiRequestSchema, '发送问题（异步流式事件返回结果）'),
  m('ai.resolveClarification', z.object({ runId: idSchema.optional(), clarificationToken: idSchema, selectedAlias: str(80) }).strict(), '确认澄清对象'),
  m('ai.authorize', z.object({ consentToken: idSchema, decision: z.enum(['APPROVE', 'REJECT']), categories: z.array(str(40)).max(10).optional(), rememberForSession: z.boolean().optional() }).strict(), '批准或拒绝 AI 出站范围'),
  m('ai.cancel', z.object({ runId: idSchema }).strict(), '取消 AI 运行'),
  m('ai.getEvidence', z.object({ runId: idSchema.optional(), evidenceId: idSchema }).strict(), '查询证据明细与来源（本地持久化核验）'),
  m('ai.clearHistory', z.object({ sessionId: idSchema.optional(), scope: z.enum(['SESSION', 'ALL']).optional(), confirm: z.boolean(), guard: guard.optional() }).strict(), '确认清理 AI 会话历史'),
  m('ai.createDraft', z.object({ kind: z.enum(['REPORT', 'FOLLOWUP']), sessionId: idSchema.optional(), title: str(120).optional(), instructions: str(2000).optional(), evidenceIds: z.array(idSchema).max(50).optional(), profileId: idSchema.optional(), useModel: z.boolean().optional() }).strict(), '生成可编辑 AI 报告/跟进草稿'),
  m('ai.editDraft', z.object({ draftId: idSchema, body: reqStr(20000) }).strict(), '教师编辑草稿'),
  m('ai.listDrafts', z.object({ sessionId: idSchema.optional(), state: str(30).optional() }).strict(), '列出本地草稿'),
  m('ai.confirmDraft', z.object({ draftId: idSchema }).strict(), '标记草稿已确认（仍需正式业务保存）'),
  m('ai.discardDraft', z.object({ draftId: idSchema }).strict(), '放弃草稿（不改业务事实）')
];

// Fix worker route that needed main dialog: exams.selectAttachmentFile handled in main.
for (const r of IPC_ROUTES) if (r.channel === 'exams.selectAttachmentFile') r.executor = 'main';
// Fix system.selectSavePath etc already main; exams.saveQuestionText worker is fine.

// Special worker ops for settings-based routes (handled by router mapping below).
export const WORKER_OP_MAP: Record<string, string> = {
  'system.getSettings': 'settings.getSafeSettings',
  'system.updateSettings': 'settings.updateSafeSettings',
  'system.getStorageSummary': 'settings.getStorageSummary'
};

export const ROUTE_MAP: ReadonlyMap<string, IpcRouteSpec> = new Map(IPC_ROUTES.map((r) => [r.channel, r]));

export function getRouteSpec(channel: string): IpcRouteSpec | undefined {
  return ROUTE_MAP.get(channel);
}
