import type { Result, Issue } from './common';
import type { AIRunEvent } from './ai';
import type { JobEvent } from '../protocols/worker';

/** Generic whitelisted method signature: every method returns the standard Result<T> envelope. */
export type ApiCall<T = any, P = any> = (input?: P) => Promise<Result<T>>;

export interface StudyApi {
  system: {
    initialize: ApiCall; getSettings: ApiCall; updateSettings: ApiCall; getStorageSummary: ApiCall; getStorageInfo: ApiCall;
    selectSavePath: ApiCall; selectBackupFile: ApiCall; backupPreview: ApiCall; backupCreate: ApiCall;
    restorePreview: ApiCall; restore: ApiCall; cleanupStorage: ApiCall;
    getAccessLockStatus: ApiCall; setupAccessLock: ApiCall; unlockApp: ApiCall; lockApp: ApiCall;
    changeAccessPassword: ApiCall; disableAccessLock: ApiCall; runScheduledBackupNow: ApiCall; listBackups: ApiCall; getDiagnostics: ApiCall; getAboutInfo: ApiCall;
  };
  classes: { list: ApiCall; create: ApiCall; update: ApiCall; archive: ApiCall; listSubjects: ApiCall; saveSubject: ApiCall };
  students: {
    list: ApiCall; get: ApiCall; create: ApiCall; update: ApiCall; archive: ApiCall;
    memberships: { set: ApiCall };
    previewMerge: ApiCall; commitMerge: ApiCall; unmergeStudent: ApiCall;
    reassignParticipant: ApiCall; reassignIdentifier: ApiCall;
    notes: { add: ApiCall; delete: ApiCall };
  };
  exams: {
    list: ApiCall; get: ApiCall; create: ApiCall; update: ApiCall; archive: ApiCall; configure: ApiCall; coverage: ApiCall;
    attachments: { list: ApiCall; add: ApiCall; extractText: ApiCall };
    selectAttachmentFile: ApiCall; saveQuestionText: ApiCall;
  };
  imports: {
    selectFiles: ApiCall; selectDirectory: ApiCall;
    authorizeDroppedFiles(files: File[]): Promise<Result<any>>;
    authorizeDroppedPaths: ApiCall;
    discover: ApiCall; setTarget: ApiCall; start: ApiCall; parse: ApiCall; getState: ApiCall; getPage: ApiCall;
    saveRule: ApiCall; applyMapping: ApiCall; resolve: ApiCall; paste: ApiCall; preview: ApiCall; commit: ApiCall; cancel: ApiCall;
    listBatches: ApiCall; getBatch: ApiCall; previewUndo: ApiCall; commitUndo: ApiCall;
    listRules: ApiCall; archiveRule: ApiCall; exportIssues: ApiCall; exportTemplate: ApiCall;
  };
  analysis: {
    dashboard: ApiCall; studentProfile: ApiCall; studentTrend: ApiCall; compare: ApiCall;
    classStats: ApiCall; classTrend: ApiCall; cohortCompare: ApiCall;
    attention: ApiCall; getAttentionRules: ApiCall; saveAttentionRules: ApiCall; setAttentionOverride: ApiCall;
    source: ApiCall; dataQuality: ApiCall;
    historyDashboard: ApiCall; historyExamList: ApiCall; historyExamOverview: ApiCall; historyStudentTimeline: ApiCall; historyStudents: ApiCall;
    historyCompare: ApiCall; getHistoryAttentionRules: ApiCall; saveHistoryAttentionRules: ApiCall;
  };
  questions: { list: ApiCall; detail: ApiCall; analysis: ApiCall; historyAnalysis: ApiCall; setType: ApiCall; typeTrend: ApiCall; reconcile: ApiCall; heatmap: ApiCall };
  knowledge: {
    catalog: ApiCall; upsertTag: ApiCall; archiveTag: ApiCall; map: ApiCall; confirm: ApiCall; trend: ApiCall;
    suggestTags: ApiCall; curriculumPreview: ApiCall; curriculumCommit: ApiCall;
  };
  followups: { list: ApiCall; create: ApiCall; addEntry: ApiCall; updateState: ApiCall; review: ApiCall };
  reports: { preview: ApiCall; export: ApiCall; history: ApiCall };
  ai: {
    listProfiles: ApiCall; saveProfile: ApiCall; deleteProfile: ApiCall; test: ApiCall; setEnabled: ApiCall; getStatus: ApiCall;
    getRuntimeEngine: ApiCall; setRuntimeEngine: ApiCall;
    startExamAnalysisTask: ApiCall; startFollowupReviewTask: ApiCall; resumeDiagnosticTask: ApiCall;
    getDiagnosticTask: ApiCall; listDiagnosticTasks: ApiCall; cancelDiagnosticTask: ApiCall; clearDiagnosticTasks: ApiCall;
    openSession: ApiCall; listSessions: ApiCall; renameSession: ApiCall; listMessages: ApiCall;
    send: ApiCall; resolveClarification: ApiCall; authorize: ApiCall; cancel: ApiCall; getEvidence: ApiCall; clearHistory: ApiCall;
    createDraft: ApiCall; editDraft: ApiCall; listDrafts: ApiCall; confirmDraft: ApiCall; discardDraft: ApiCall;
  };
  events: {
    onImportJob(cb: (payload: JobEvent & Record<string, unknown>) => void): () => void;
    onRevisionChanged(cb: (payload: { dataRevision: number; reason?: string } & Record<string, unknown>) => void): () => void;
    onAIRunEvent(cb: (payload: AIRunEvent) => void): () => void;
    onBackupJob(cb: (payload: Record<string, unknown>) => void): () => void;
  };
}

declare global {
  interface Window { studyAPI: StudyApi }
}

export type { Result, Issue };
