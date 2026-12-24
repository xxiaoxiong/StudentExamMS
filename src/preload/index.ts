import { contextBridge, ipcRenderer, webUtils } from 'electron';
import type { StudyApi } from '../shared/contracts/desktop-api';

/**
 * Explicit per-method whitelist bridge. Never exposes ipcRenderer, raw invoke/send,
 * arbitrary SQL, filesystem read/write, shell execution or eval.
 */
const inv = (channel: string) => (input?: unknown) => ipcRenderer.invoke(channel, input ?? {});

function subscribe(channel: string, cb: (payload: never) => void): () => void {
  const listener = (_event: unknown, payload: never) => { cb(payload); };
  ipcRenderer.on(channel, listener as never);
  return () => { ipcRenderer.removeListener(channel, listener as never); };
}

const studyAPI: StudyApi = {
  system: {
    initialize: inv('system.initialize'),
    getSettings: inv('system.getSettings'),
    updateSettings: inv('system.updateSettings'),
    getStorageSummary: inv('system.getStorageSummary'),
    getStorageInfo: inv('system.getStorageInfo'),
    selectSavePath: inv('system.selectSavePath'),
    selectBackupFile: inv('system.selectBackupFile'),
    backupPreview: inv('system.backupPreview'),
    backupCreate: inv('system.backupCreate'),
    restorePreview: inv('system.restorePreview'),
    restore: inv('system.restore'),
    cleanupStorage: inv('system.cleanupStorage'),
    getAccessLockStatus: inv('system.getAccessLockStatus'),
    setupAccessLock: inv('system.setupAccessLock'),
    unlockApp: inv('system.unlockApp'),
    lockApp: inv('system.lockApp'),
    changeAccessPassword: inv('system.changeAccessPassword'),
    disableAccessLock: inv('system.disableAccessLock'),
    runScheduledBackupNow: inv('system.runScheduledBackupNow'),
    listBackups: inv('system.listBackups'),
    getDiagnostics: inv('system.getDiagnostics'),
    getAboutInfo: inv('system.getAboutInfo')
  },
  classes: {
    list: inv('classes.list'), create: inv('classes.create'), update: inv('classes.update'),
    archive: inv('classes.archive'), listSubjects: inv('classes.listSubjects'), saveSubject: inv('classes.saveSubject')
  },
  students: {
    list: inv('students.list'), get: inv('students.get'), create: inv('students.create'), update: inv('students.update'), archive: inv('students.archive'),
    memberships: { set: inv('students.memberships.set') },
    previewMerge: inv('students.previewMerge'), commitMerge: inv('students.commitMerge'), unmergeStudent: inv('students.unmergeStudent'),
    reassignParticipant: inv('students.reassignParticipant'), reassignIdentifier: inv('students.reassignIdentifier'),
    notes: { add: inv('students.notes.add'), delete: inv('students.notes.delete') }
  },
  exams: {
    list: inv('exams.list'), get: inv('exams.get'), create: inv('exams.create'), update: inv('exams.update'),
    archive: inv('exams.archive'), configure: inv('exams.configure'), coverage: inv('exams.coverage'),
    attachments: {
      list: inv('exams.attachments.list'), add: inv('exams.attachments.add'), extractText: inv('exams.attachments.extractText')
    },
    selectAttachmentFile: inv('exams.selectAttachmentFile'),
    saveQuestionText: inv('exams.saveQuestionText')
  },
  imports: {
    selectFiles: inv('imports.selectFiles'),
    selectDirectory: inv('imports.selectDirectory'),
    authorizeDroppedFiles: async (files: File[]) => {
      const paths = (files || []).map((f) => webUtils.getPathForFile(f)).filter(Boolean);
      if (!paths.length) return { ok: false, error: { code: 'INVALID_ARGUMENT', message: '未获取到拖入文件路径', retryable: false }, requestId: crypto.randomUUID() };
      return ipcRenderer.invoke('imports.authorizeDropped', { paths });
    },
    authorizeDroppedPaths: inv('imports.authorizeDropped'),
    discover: inv('imports.discover'), setTarget: inv('imports.setTarget'),
    start: inv('imports.start'), parse: inv('imports.start'), getState: inv('imports.getState'), getPage: inv('imports.getPage'),
    saveRule: inv('imports.saveRule'), applyMapping: inv('imports.applyMapping'), resolve: inv('imports.resolve'),
    paste: inv('imports.paste'), preview: inv('imports.preview'), commit: inv('imports.commit'), cancel: inv('imports.cancel'),
    listBatches: inv('imports.listBatches'), getBatch: inv('imports.getBatch'),
    previewUndo: inv('imports.previewUndo'), commitUndo: inv('imports.commitUndo'),
    listRules: inv('imports.listRules'), archiveRule: inv('imports.archiveRule'), exportIssues: inv('imports.exportIssues'),
    exportTemplate: inv('imports.exportTemplate')
  },
  analysis: {
    dashboard: inv('analysis.dashboard'), studentProfile: inv('analysis.studentProfile'), studentTrend: inv('analysis.studentTrend'),
    compare: inv('analysis.compare'), classStats: inv('analysis.classStats'), classTrend: inv('analysis.classTrend'), cohortCompare: inv('analysis.cohortCompare'),
    attention: inv('analysis.attention'), getAttentionRules: inv('analysis.getAttentionRules'), saveAttentionRules: inv('analysis.saveAttentionRules'),
    setAttentionOverride: inv('analysis.setAttentionOverride'), source: inv('analysis.source'), dataQuality: inv('analysis.dataQuality'),
    historyDashboard: inv('analysis.historyDashboard'), historyExamList: inv('analysis.historyExamList'),
    historyExamOverview: inv('analysis.historyExamOverview'), historyStudentTimeline: inv('analysis.historyStudentTimeline'), historyStudents: inv('analysis.historyStudents'),
    historyCompare: inv('analysis.historyCompare'), getHistoryAttentionRules: inv('analysis.getHistoryAttentionRules'),
    saveHistoryAttentionRules: inv('analysis.saveHistoryAttentionRules')
  },
  questions: {
    list: inv('questions.list'), detail: inv('questions.detail'), analysis: inv('questions.analysis'), historyAnalysis: inv('questions.historyAnalysis'),
    setType: inv('questions.setType'), typeTrend: inv('questions.typeTrend'), reconcile: inv('questions.reconcile'), heatmap: inv('questions.heatmap')
  },
  knowledge: {
    catalog: inv('knowledge.catalog'), upsertTag: inv('knowledge.upsertTag'), archiveTag: inv('knowledge.archiveTag'),
    map: inv('knowledge.map'), confirm: inv('knowledge.confirm'), trend: inv('knowledge.trend'),
    suggestTags: inv('knowledge.suggestTags'), curriculumPreview: inv('knowledge.curriculumPreview'), curriculumCommit: inv('knowledge.curriculumCommit')
  },
  followups: {
    list: inv('followups.list'), create: inv('followups.create'), addEntry: inv('followups.addEntry'),
    updateState: inv('followups.updateState'), review: inv('followups.review')
  },
  reports: { preview: inv('reports.preview'), export: inv('reports.export'), history: inv('reports.history') },
  ai: {
    listProfiles: inv('ai.listProfiles'), saveProfile: inv('ai.saveProfile'), deleteProfile: inv('ai.deleteProfile'),
    test: inv('ai.test'), setEnabled: inv('ai.setEnabled'), getStatus: inv('ai.getStatus'),
    getRuntimeEngine: inv('ai.getRuntimeEngine'), setRuntimeEngine: inv('ai.setRuntimeEngine'),
    startExamAnalysisTask: inv('ai.startExamAnalysisTask'), startFollowupReviewTask: inv('ai.startFollowupReviewTask'),
    resumeDiagnosticTask: inv('ai.resumeDiagnosticTask'), getDiagnosticTask: inv('ai.getDiagnosticTask'),
    listDiagnosticTasks: inv('ai.listDiagnosticTasks'), cancelDiagnosticTask: inv('ai.cancelDiagnosticTask'),
    clearDiagnosticTasks: inv('ai.clearDiagnosticTasks'),
    openSession: inv('ai.openSession'), listSessions: inv('ai.listSessions'), renameSession: inv('ai.renameSession'), listMessages: inv('ai.listMessages'),
    send: inv('ai.send'), resolveClarification: inv('ai.resolveClarification'), authorize: inv('ai.authorize'),
    cancel: inv('ai.cancel'), getEvidence: inv('ai.getEvidence'), clearHistory: inv('ai.clearHistory'),
    createDraft: inv('ai.createDraft'), editDraft: inv('ai.editDraft'), listDrafts: inv('ai.listDrafts'),
    confirmDraft: inv('ai.confirmDraft'), discardDraft: inv('ai.discardDraft')
  },
  events: {
    onImportJob: (cb) => subscribe('imports:job', cb as (p: never) => void),
    onRevisionChanged: (cb) => subscribe('system:revisionChanged', cb as (p: never) => void),
    onAIRunEvent: (cb) => subscribe('ai:runEvent', cb as (p: never) => void),
    onBackupJob: (cb) => subscribe('backup:job', cb as (p: never) => void)
  }
};

contextBridge.exposeInMainWorld('studyAPI', studyAPI);
