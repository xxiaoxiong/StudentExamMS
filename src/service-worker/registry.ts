import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AppError, newId } from '../shared/contracts/common';
import { collectReferencedObjectHashes } from './files/object-store';
import type { ServiceContext } from './application/context';
import * as classesMod from './application/classes';
import * as studentsMod from './application/students';
import * as examsMod from './application/exams';
import * as followupsMod from './application/followups';
import * as settingsMod from './application/settings';
import * as analysisMod from './application/analysis';
import * as historyMod from './application/history-analysis';
import * as questionsMod from './application/questions';
import * as knowledgeMod from './application/knowledge';
import * as reportsMod from './application/reports';
import * as aiStore from './application/ai-store';

type AnyFn = (ctx: ServiceContext, payload: any) => unknown;
type Loader = () => Promise<Record<string, unknown>>;

const loadImports: Loader = () => import('./application/imports') as unknown as Promise<Record<string, unknown>>;

async function callLoaded(loader: Loader, fnName: string, ctx: ServiceContext, payload: unknown): Promise<unknown> {
  const mod = await loader();
  const fn = mod[fnName] as AnyFn | undefined;
  if (typeof fn !== 'function') throw new AppError('IO_ERROR', `服务方法暂不可用：${fnName}`);
  return fn(ctx, payload);
}

export interface HostInternalBridge {
  requestShutdown: () => void;
}

export type ServiceHandler = (ctx: ServiceContext, payload: any, host: HostInternalBridge) => Promise<unknown> | unknown;

async function importCall(fnName: string, ctx: ServiceContext, payload: unknown): Promise<unknown> {
  return callLoaded(loadImports, fnName, ctx, payload);
}

function adaptGuardPayload(p: Record<string, unknown>): Record<string, unknown> {
  const guard = (p.guard || {}) as { expectedRevision?: number; reason?: string };
  const out = { ...p };
  if (out.expectedRevision === undefined && guard.expectedRevision !== undefined) out.expectedRevision = guard.expectedRevision;
  if (out.reason === undefined && guard.reason !== undefined) out.reason = guard.reason;
  return out;
}

export const WORKER_HANDLERS: Record<string, ServiceHandler> = {
  // Host / lifecycle internal
  'system.initializeInternal': (ctx) => {
    const db = ctx.dbm.db;
    const count = (t: string) => (db.prepare(`SELECT COUNT(*) c FROM "${t}"`).get() as { c: number }).c;
    return {
      workspaceId: ctx.dbm.workspaceId,
      schemaVersion: ctx.dbm.getSchemaVersion(),
      dataRevision: ctx.dbm.getDataRevision(),
      metricVersion: ctx.dbm.getMeta().metricVersion,
      maintenanceMode: ctx.dbm.maintenanceMode,
      counts: { students: count('student'), classes: count('class'), exams: count('exam'), scoreFacts: count('score_fact'), batches: count('import_batch') }
    };
  },
  'system.meta': (ctx) => ctx.dbm.getMeta(),
  'system.shutdown': (_ctx, _p, host) => { host.requestShutdown(); return { closing: true }; },

  'system.onlineBackup': async (ctx, p) => {
    const destRaw = String(p?.destPath || '');
    if (!destRaw) throw new AppError('INVALID_ARGUMENT', '缺少在线快照目标路径');
    const dest = path.resolve(destRaw);
    const tmpRoot = path.resolve(os.tmpdir()) + path.sep;
    const wsBackupRoot = path.resolve(ctx.workspaceDir, 'backups') + path.sep;
    if (!dest.startsWith(tmpRoot) && !dest.startsWith(wsBackupRoot)) {
      throw new AppError('NOT_AUTHORIZED', '在线快照目标必须位于本地临时目录或工作区备份目录');
    }
    if (!dest.toLowerCase().endsWith('.sqlite')) throw new AppError('INVALID_ARGUMENT', '快照文件须以 .sqlite 结尾');
    if (path.resolve(ctx.dbm.dbPath) === dest) throw new AppError('NOT_AUTHORIZED', '禁止覆盖活动数据库');
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    if (fs.existsSync(dest)) fs.rmSync(dest, { force: true });
    await ctx.dbm.db.backup(dest);
    return { dataRevision: ctx.dbm.getDataRevision(), destPath: dest };
  },

  'system.storageCleanup': (ctx, p) => {
    const olderThanMs = Math.max(0, Number(p.olderThanHours ?? 24)) * 3600 * 1000;
    const now = Date.now();
    const db = ctx.dbm.db;
    const referenced = collectReferencedObjectHashes(db);
    // Inspect unreferenced objects and old terminal staging dirs without touching active jobs or referenced objects.
    const baseObjects = path.join(ctx.workspaceDir, 'objects', 'sha256');
    const orphanHashes: string[] = [];
    let orphanBytes = 0;
    if (fs.existsSync(baseObjects)) {
      for (const bucket of fs.readdirSync(baseObjects)) {
        if (!/^[0-9a-f]{2}$/.test(bucket)) continue;
        for (const h of fs.readdirSync(path.join(baseObjects, bucket))) {
          if (!/^[0-9a-f]{64}$/.test(h) || referenced.has(h)) continue;
          const st = fs.statSync(path.join(baseObjects, bucket, h));
          if (now - st.mtimeMs >= olderThanMs) { orphanHashes.push(h); orphanBytes += st.size; }
        }
      }
    }
    const stagingRoot = path.join(ctx.workspaceDir, 'staging');
    const oldStagingDirs: string[] = [];
    let stagingBytes = 0;
    const walkSize = (d: string): number => fs.readdirSync(d).reduce((sum, f) => {
      const fp = path.join(d, f);
      const s = fs.statSync(fp);
      return sum + (s.isDirectory() ? walkSize(fp) : s.size);
    }, 0);
    const isOldTerminalJobDir = (dir: string): boolean => {
      if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) return false;
      let terminal = false;
      try {
        const jf = JSON.parse(fs.readFileSync(path.join(dir, 'job.json'), 'utf8')) as { phase?: string };
        terminal = ['COMMITTED', 'REVERTED', 'CANCELLED', 'FAILED'].includes(String(jf.phase || ''));
      } catch { terminal = false; }
      if (!terminal) return false;
      const st = fs.statSync(dir);
      return now - st.mtimeMs >= olderThanMs;
    };
    if (fs.existsSync(stagingRoot)) {
      // Legacy direct staging/<jobDir> plus real production staging/imports/<jobId>.
      for (const name of fs.readdirSync(stagingRoot)) {
        if (name === 'objects' || name === 'imports') continue;
        const dir = path.join(stagingRoot, name);
        if (!isOldTerminalJobDir(dir)) continue;
        oldStagingDirs.push(dir);
        stagingBytes += walkSize(dir);
      }
      const importsRoot = path.join(stagingRoot, 'imports');
      if (fs.existsSync(importsRoot) && fs.statSync(importsRoot).isDirectory()) {
        for (const jobId of fs.readdirSync(importsRoot)) {
          const dir = path.join(importsRoot, jobId);
          if (!isOldTerminalJobDir(dir)) continue;
          oldStagingDirs.push(dir);
          stagingBytes += walkSize(dir);
        }
      }
    }
    if (p.previewOnly !== false || p.confirm !== true) {
      return {
        previewOnly: true, orphanObjectCount: orphanHashes.length, orphanObjectBytes: orphanBytes,
        oldStagingJobCount: oldStagingDirs.length, stagingBytes,
        impact: '仅清理无数据库引用的哈希对象和已结束超过保留时间的暂存目录；被引用原件、有效成绩、来源审计和未完成任务一律保留。'
      };
    }
    const guardRev = p.guard?.expectedRevision ?? ctx.dbm.getDataRevision();
    const txRes = ctx.dbm.transact(guardRev, 'OTHER', p.guard?.reason || '存储清理', (tc) => {
      let removedObj = 0;
      for (const h of orphanHashes) {
        const fp = path.join(ctx.workspaceDir, 'objects', 'sha256', h.slice(0, 2), h);
        if (!collectReferencedObjectHashes(tc.db).has(h) && fs.existsSync(fp)) {
          fs.rmSync(fp, { force: true });
          tc.db.prepare('DELETE FROM file_object WHERE sha256=?').run(h);
          removedObj++;
        }
      }
      if (removedObj > 0) tc.record({ entityType: 'file_object', entityId: `cleanup-${removedObj}`, operation: 'ARCHIVE', before: { count: removedObj }, after: { cleaned: true } });
      return removedObj;
    });
    let removedStaging = 0;
    for (const d of oldStagingDirs) {
      // Re-check at deletion time that the job directory did not become active again since preview.
      if (!fs.existsSync(d) || now - fs.statSync(d).mtimeMs < olderThanMs) continue;
      try {
        const jf = JSON.parse(fs.readFileSync(path.join(d, 'job.json'), 'utf8')) as { phase?: string };
        if (!['COMMITTED', 'REVERTED', 'CANCELLED', 'FAILED'].includes(String(jf.phase || ''))) continue;
      } catch { continue; }
      fs.rmSync(d, { recursive: true, force: true });
      removedStaging++;
    }
    return { previewOnly: false, removedObjectCount: txRes.result, removedObjectBytes: orphanBytes, removedStagingCount: removedStaging, stagingBytes, dataRevision: txRes.dataRevision };
  },

  // Classes
  'classes.list': (ctx, p) => classesMod.listClasses(ctx, p),
  'classes.create': (ctx, p) => classesMod.createClass(ctx, p),
  'classes.update': (ctx, p) => classesMod.updateClass(ctx, p),
  'classes.archive': (ctx, p) => classesMod.archiveClass(ctx, p),
  'classes.listSubjects': (ctx, p) => classesMod.listSubjects(ctx, p),
  'classes.saveSubject': (ctx, p) => classesMod.saveSubject(ctx, p),

  // Students
  'students.list': (ctx, p) => studentsMod.listStudents(ctx, p),
  'students.get': (ctx, p) => studentsMod.getStudent(ctx, p),
  'students.create': (ctx, p) => studentsMod.createStudent(ctx, p),
  'students.update': (ctx, p) => studentsMod.updateStudent(ctx, p),
  'students.archive': (ctx, p) => studentsMod.archiveStudent(ctx, p),
  'students.setMembership': (ctx, p) => studentsMod.setMembership(ctx, p),
  'students.previewMerge': (ctx, p) => studentsMod.previewMerge(ctx, p),
  'students.commitMerge': (ctx, p) => studentsMod.commitMerge(ctx, p),
  'students.unmergeStudent': (ctx, p) => studentsMod.unmergeStudent(ctx, p),
  'students.reassignParticipantStudent': (ctx, p) => studentsMod.reassignParticipantStudent(ctx, p),
  'students.reassignIdentifier': (ctx, p) => studentsMod.reassignIdentifier(ctx, p),
  'students.addStudentNote': (ctx, p) => studentsMod.addStudentNote(ctx, p),
  'students.deleteStudentNote': (ctx, p) => studentsMod.deleteStudentNote(ctx, p),

  // Exams
  'exams.list': (ctx, p) => examsMod.listExams(ctx, p),
  'exams.get': (ctx, p) => examsMod.getExam(ctx, p),
  'exams.create': (ctx, p) => examsMod.createExam(ctx, p),
  'exams.update': (ctx, p) => examsMod.updateExam(ctx, p),
  'exams.archive': (ctx, p) => examsMod.archiveExam(ctx, p),
  'exams.configure': (ctx, p) => examsMod.configureExam(ctx, p),
  'exams.getExamCoverage': (ctx, p) => examsMod.getExamCoverage(ctx, p),
  'exams.addExamAttachment': (ctx, p) => examsMod.addExamAttachment(ctx, p),
  'exams.listExamAttachments': (ctx, p) => examsMod.listExamAttachments(ctx, p),
  'exams.extractAttachmentText': (ctx, p) => examsMod.extractAttachmentText(ctx, p),

  // Settings
  'settings.getSafeSettings': (ctx) => settingsMod.getSafeSettings(ctx),
  'settings.updateSafeSettings': (ctx, p) => settingsMod.updateSafeSettings(ctx, p),
  'settings.getStorageSummary': (ctx) => settingsMod.getStorageSummary(ctx),

  // Imports (mapped dynamically to module exports)
  'imports.discoverInternal': (ctx, p) => importCall('discoverImports', ctx, p),
  'imports.discover': (ctx, p) => importCall('discoverImports', ctx, p),
  'imports.setImportTarget': (ctx, p) => importCall('setImportTarget', ctx, p),
  'imports.startImportJob': (ctx, p) => importCall('startImportJob', ctx, p),
  'imports.getImportJobState': (ctx, p) => importCall('getImportJobState', ctx, p),
  'imports.getImportPage': (ctx, p) => importCall('getImportPage', ctx, p),
  'imports.saveImportRule': (ctx, p) => importCall('saveImportRule', ctx, p),
  'imports.applyImportMapping': (ctx, p) => importCall('applyImportMapping', ctx, p),
  'imports.resolveImportCandidates': (ctx, p) => importCall('resolveImportCandidates', ctx, p),
  'imports.pasteImport': (ctx, p) => importCall('pasteImport', ctx, p),
  'imports.previewImport': (ctx, p) => importCall('previewImport', ctx, p),
  'imports.commitImport': (ctx, p) => importCall('commitImport', ctx, p),
  'imports.cancelImportJob': (ctx, p) => importCall('cancelImportJob', ctx, p),
  'imports.listBatches': (ctx, p) => importCall('listImportBatches', ctx, p),
  'imports.listImportBatches': (ctx, p) => importCall('listImportBatches', ctx, p),
  'imports.getBatch': (ctx, p) => importCall('getImportBatch', ctx, p),
  'imports.previewImportUndo': (ctx, p) => importCall('previewImportUndo', ctx, p),
  'imports.commitImportUndo': (ctx, p) => importCall('commitImportUndo', ctx, p),
  'imports.listImportRules': (ctx, p) => importCall('listImportRules', ctx, p),
  'imports.archiveImportRule': (ctx, p) => importCall('archiveImportRule', ctx, p),
  'imports.getImportIssuesForExport': (ctx, p) => importCall('getImportIssuesForExport', ctx, p),
  'imports.getIssuesForExport': (ctx, p) => importCall('getImportIssuesForExport', ctx, p),
  'imports.exportTemplate': (ctx, p) => importCall('exportImportTemplate', ctx, p),

  // Analysis
  'analysis.getDashboard': (ctx, p) => analysisMod.getDashboard(ctx, p),
  'analysis.getStudentProfile': (ctx, p) => analysisMod.getStudentProfile(ctx, p),
  'analysis.getStudentTrend': (ctx, p) => analysisMod.getStudentTrend(ctx, p),
  'analysis.compareExams': (ctx, p) => analysisMod.compareExams(ctx, p),
  'analysis.getClassStats': (ctx, p) => analysisMod.getClassStats(ctx, p),
  'analysis.getClassTrend': (ctx, p) => analysisMod.getClassTrend(ctx, p),
  'analysis.getCohortComparison': (ctx, p) => analysisMod.getCohortComparison(ctx, p),
  'analysis.getAttentionList': (ctx, p) => analysisMod.getAttentionList(ctx, p),
  'analysis.saveAttentionRules': (ctx, p) => analysisMod.setAttentionRules(ctx, { rules: p.rules as never, guard: p.guard }),
  'analysis.getAttentionRules': (ctx) => ({ items: analysisMod.getAttentionRules(ctx), dataRevision: ctx.dbm.getDataRevision() }),
  'analysis.setAttentionOverride': (ctx, p) => analysisMod.setAttentionOverride(ctx, p),
  'analysis.getSourceEvidence': (ctx, p) => analysisMod.getSourceEvidence(ctx, p),
  'analysis.getDataQuality': (ctx, p) => analysisMod.getDataQuality(ctx, p),
  // V2 history-only façade
  'analysis.historyDashboard': (ctx, p) => historyMod.historyDashboard(ctx, p),
  'analysis.historyExamList': (ctx, p) => historyMod.historyExamList(ctx, p),
  'analysis.historyExamOverview': (ctx, p) => historyMod.historyExamOverview(ctx, p),
  'analysis.historyStudentTimeline': (ctx, p) => historyMod.historyStudentTimeline(ctx, p),
  'analysis.historyStudents': (ctx, p) => historyMod.historyStudents(ctx, p),
  'analysis.historyCompare': (ctx, p) => historyMod.historyCompare(ctx, p),
  'analysis.getHistoryAttentionRules': (ctx) => historyMod.getHistoryAttentionRulesPayload(ctx),
  'analysis.saveHistoryAttentionRules': (ctx, p) => historyMod.setHistoryAttentionRules(ctx, p),
  'questions.historyAnalysis': (ctx, p) => historyMod.historyQuestions(ctx, p),

  // Questions
  'questions.listQuestions': (ctx, p) => questionsMod.listQuestions(ctx, p),
  'questions.getQuestionDetail': (ctx, p) => questionsMod.getQuestionDetail(ctx, p),
  'questions.getQuestionAnalysis': (ctx, p) => questionsMod.getQuestionAnalysis(ctx, p),
  'questions.setQuestionType': (ctx, p) => questionsMod.setQuestionType(ctx, adaptGuardPayload(p) as never),
  'questions.getTypeTrend': (ctx, p) => questionsMod.getTypeTrend(ctx, p),
  'questions.getQuestionReconcileList': (ctx, p) => questionsMod.getQuestionReconcileList(ctx, p),
  'questions.getQuestionHeatmap': (ctx, p) => questionsMod.getQuestionHeatmap(ctx, p),

  // Knowledge
  'knowledge.getTagCatalog': (ctx, p) => knowledgeMod.getTagCatalog(ctx, p),
  'knowledge.upsertTag': (ctx, p) => knowledgeMod.upsertTag(ctx, p),
  'knowledge.archiveTag': (ctx, p) => knowledgeMod.archiveTag(ctx, p),
  'knowledge.mapQuestionTags': (ctx, p) => knowledgeMod.mapQuestionTags(ctx, p),
  'knowledge.confirmQuestionTag': (ctx, p) => knowledgeMod.confirmQuestionTag(ctx, p),
  'knowledge.getKnowledgeTrend': (ctx, p) => knowledgeMod.getKnowledgeTrend(ctx, p),
  'knowledge.saveQuestionText': (ctx, p) => knowledgeMod.saveQuestionText(ctx, p),
  'knowledge.getQuestionText': (ctx, p) => knowledgeMod.getQuestionText(ctx, p),
  'knowledge.previewCurriculumImport': (ctx, p) => knowledgeMod.previewCurriculumImport(ctx, p),
  'knowledge.commitCurriculumImport': (ctx, p) => knowledgeMod.commitCurriculumImport(ctx, p),
  'knowledge.getTaggingContext': (ctx, p) => {
    const q = ctx.dbm.db.prepare('SELECT q.id, q.display_number, q.external_code, es.subject_code FROM question q JOIN exam_subject es ON es.id=q.exam_subject_id WHERE q.id=?').get(String(p.questionId)) as { id: string; display_number: string; external_code: string; subject_code: string } | undefined;
    if (!q) throw new AppError('NOT_FOUND', '题目不存在');
    const t = ctx.dbm.db.prepare('SELECT excerpt, answer_excerpt, locator FROM question_text WHERE question_id=?').get(q.id) as { excerpt: string | null; answer_excerpt: string | null; locator: string | null } | undefined;
    const candidateTags = ctx.dbm.db.prepare("SELECT id AS tagId, code, label FROM tag WHERE subject_code=? AND namespace='KNOWLEDGE' AND active=1 ORDER BY code LIMIT 200").all(q.subject_code);
    const existingTags = ctx.dbm.db.prepare('SELECT tag_id AS tagId, status FROM question_tag WHERE question_id=? AND active=1').all(q.id);
    return {
      subjectCode: q.subject_code,
      stemText: (t?.excerpt || `题号 ${q.display_number}（题干未录入时请先在知识点页录入题干片段）`).slice(0, 3800),
      answerText: (t?.answer_excerpt || '').slice(0, 2000) || undefined,
      candidateTags,
      existingTags
    };
  },

  // Followups
  'followups.listFollowups': (ctx, p) => followupsMod.listFollowups(ctx, p),
  'followups.createFollowup': (ctx, p) => followupsMod.createFollowup(ctx, p),
  'followups.addFollowupEntry': (ctx, p) => followupsMod.addFollowupEntry(ctx, p),
  'followups.updateFollowupState': (ctx, p) => followupsMod.updateFollowupState(ctx, p),
  'followups.reviewFollowup': (ctx, p) => followupsMod.reviewFollowup(ctx, p),

  // Reports
  'reports.previewReport': (ctx, p) => reportsMod.previewReport(ctx, p),
  'reports.exportReport': (ctx, p) => reportsMod.exportReport(ctx, p),
  'reports.getReportPdfHtml': (ctx, p) => reportsMod.getReportPdfHtml(ctx, String(p.snapshotId)),
  'reports.finalizePdfReportExport': (ctx, p) => reportsMod.finalizePdfReportExport(ctx, { snapshotId: String(p.snapshotId), targetPath: String(p.targetPath), pdfBytes: Buffer.from(p.pdfBase64, 'base64') }),
  'reports.exportGenericTable': (ctx, p) => reportsMod.exportGenericTable(ctx, p),
  'reports.listReportHistory': (ctx, p) => reportsMod.listReportHistory(ctx, p),

  // AI bridge internal calls (never exposed to renderer preload directly)
  'ai.getDataRevision': (ctx) => aiStore.bridgeGetDataRevision(ctx),
  'ai.toolQuery': (ctx, p) => aiStore.bridgeToolQuery(ctx, { canonicalTool: String(p.canonicalTool || p.tool), resolvedArgs: p.resolvedArgs || p.args || {}, injected: p.injected }),
  'ai.entityDirectory': (ctx, p) => aiStore.bridgeEntityDirectory(ctx, { query: p.query || p }),
  'ai.persistEvidence': (ctx, p) => aiStore.bridgePersistEvidence(ctx, { record: p.record || p }),
  'ai.getEvidenceRecord': (ctx, p) => aiStore.bridgeGetEvidenceRecord(ctx, { id: p.id }),
  'ai.listEvidenceByRun': (ctx, p) => aiStore.bridgeListEvidenceByRun(ctx, { runId: p.runId }),
  'ai.upsertSession': (ctx, p) => aiStore.bridgeUpsertSession(ctx, { record: p.record || p }),
  'ai.getSession': (ctx, p) => aiStore.bridgeGetSession(ctx, { id: p.id }),
  'ai.appendMessage': (ctx, p) => aiStore.bridgeAppendMessage(ctx, { record: p.record || p }),
  'ai.listMessages': (ctx, p) => aiStore.bridgeListMessages(ctx, p),
  'ai.listSessions': (ctx, p) => aiStore.bridgeListSessions(ctx, p),
  'ai.renameSession': (ctx, p) => aiStore.bridgeRenameSession(ctx, p),
  'ai.deleteSessionData': (ctx, p) => aiStore.bridgeDeleteSessionData(ctx, { sessionIds: p.sessionIds || [] }),
  'ai.saveDraft': (ctx, p) => aiStore.bridgeSaveDraft(ctx, { record: p.record || p }),
  'ai.updateDraft': (ctx, p) => aiStore.bridgeUpdateDraft(ctx, { id: p.id, patch: p.patch || { body: p.body, state: p.state } }),
  'ai.listDrafts': (ctx, p) => aiStore.bridgeListDrafts(ctx, p)
};

// Accept public IPC channel names as aliases to their canonical internal workerOp keys (defensive consistency).
const CHANNEL_TO_WORKER_OP_ALIAS: Record<string, string> = {
  'students.memberships.set': 'students.setMembership',
  'followups.list': 'followups.listFollowups',
  'followups.create': 'followups.createFollowup',
  'followups.addEntry': 'followups.addFollowupEntry',
  'followups.updateState': 'followups.updateFollowupState',
  'followups.review': 'followups.reviewFollowup',
  'analysis.studentProfile': 'analysis.getStudentProfile',
  'analysis.studentTrend': 'analysis.getStudentTrend',
  'analysis.compare': 'analysis.compareExams',
  'analysis.classStats': 'analysis.getClassStats',
  'analysis.classTrend': 'analysis.getClassTrend',
  'analysis.cohortCompare': 'analysis.getCohortComparison',
  'analysis.attention': 'analysis.getAttentionList',
  'analysis.source': 'analysis.getSourceEvidence',
  'analysis.dataQuality': 'analysis.getDataQuality',
  'questions.list': 'questions.listQuestions',
  'questions.detail': 'questions.getQuestionDetail',
  'questions.analysis': 'questions.getQuestionAnalysis',
  'questions.setType': 'questions.setQuestionType',
  'questions.typeTrend': 'questions.getTypeTrend',
  'questions.reconcile': 'questions.getQuestionReconcileList',
  'questions.heatmap': 'questions.getQuestionHeatmap',
  'knowledge.catalog': 'knowledge.getTagCatalog',
  'knowledge.map': 'knowledge.mapQuestionTags',
  'knowledge.confirm': 'knowledge.confirmQuestionTag',
  'knowledge.trend': 'knowledge.getKnowledgeTrend',
  'exams.coverage': 'exams.getExamCoverage',
  'imports.getState': 'imports.getImportJobState',
  'imports.getPage': 'imports.getImportPage',
  'imports.resolve': 'imports.resolveImportCandidates',
  'imports.preview': 'imports.previewImport',
  'imports.commit': 'imports.commitImport',
  'imports.cancel': 'imports.cancelImportJob',
  'imports.previewUndo': 'imports.previewImportUndo',
  'imports.commitUndo': 'imports.commitImportUndo',
  'imports.paste': 'imports.pasteImport',
  'reports.preview': 'reports.previewReport',
  'reports.export': 'reports.exportReport'
};
for (const [alias, target] of Object.entries(CHANNEL_TO_WORKER_OP_ALIAS)) {
  if (!WORKER_HANDLERS[alias] && WORKER_HANDLERS[target]) WORKER_HANDLERS[alias] = WORKER_HANDLERS[target];
}

export async function dispatchServiceOp(ctx: ServiceContext, op: string, payload: unknown, host: HostInternalBridge): Promise<unknown> {
  const handler = WORKER_HANDLERS[op];
  if (!handler) throw new AppError('INVALID_ARGUMENT', `未授权的 worker 操作：${op.slice(0, 40)}`);
  return handler(ctx, payload ?? {}, host);
}

export async function runStartupMaintenance(ctx: ServiceContext): Promise<{ interruptedJobs: string[] }> {
  const marked: string[] = [];
  try {
    const mod = await loadImports();
    const fn = mod.recoverInterruptedImports as ((dir: string) => Promise<{ markedFailed?: string[] }>) | undefined;
    if (typeof fn === 'function') {
      const r = await fn(ctx.workspaceDir);
      marked.push(...(r?.markedFailed || []));
    }
  } catch {
    // Staging recovery must never prevent opening valid committed SQLite data.
  }
  try { classesMod.ensureDefaultSubjects(ctx); } catch { /* non-fatal, retried on list */ }
  return { interruptedJobs: marked };
}

export { newId };
