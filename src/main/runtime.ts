import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { BrowserWindow, dialog, ipcMain, session, type IpcMainInvokeEvent } from 'electron';
import { createElectronNetFetch } from './ai/net-fetch-adapter';
import { AppError, toFailure, nowIso } from '../shared/contracts/common';
import { IPC_ROUTES } from '../shared/contracts/ipc';
import { safeFileName } from '../shared/protocols/export-safety';
import { LATEST_SCHEMA_VERSION } from '../service-worker/database/migrations';
import { ServiceWorkerClient } from './workers/client';
import { ResourceTokenStore } from './ipc/tokens';
import { assertTrustedSender, validateIpcPayload } from './ipc/guards';
import { createElectronCredentialProtector } from './system/credentials';
import { renderHtmlToPdf } from './system/pdf';
import { WorkspaceManager } from './system/workspace';

declare const __STUDYTRACK_BUILD_ID__: string | undefined;
declare const __STUDYTRACK_COMMIT__: string | undefined;
declare const __STUDYTRACK_COMMIT_DIRTY__: boolean | undefined;

function runtimeBuildInfo(appVersion: string) {
  return {
    buildId: typeof __STUDYTRACK_BUILD_ID__ === 'string' ? __STUDYTRACK_BUILD_ID__ : `${appVersion}+unknown`,
    commit: typeof __STUDYTRACK_COMMIT__ === 'string' ? __STUDYTRACK_COMMIT__ : 'unknown',
    commitDirty: typeof __STUDYTRACK_COMMIT_DIRTY__ === 'boolean' ? __STUDYTRACK_COMMIT_DIRTY__ : false
  };
}

interface RuntimeAiBridge {
  getDataRevision(): Promise<number>;
  toolQuery(canonicalToolName: string, resolvedArgs: Record<string, unknown>, injected: { workspaceId: string; allowedClassIds?: string[]; allowCrossClass: boolean; dataRevision: number; maxRows: number }): Promise<unknown>;
  entityDirectory(query: Record<string, unknown>): Promise<unknown>;
  persistEvidence(record: Record<string, unknown>): Promise<void>;
  getEvidenceRecord(id: string): Promise<unknown>;
  listEvidenceByRun(runId: string): Promise<unknown>;
  upsertSession(record: Record<string, unknown>): Promise<void>;
  getSession(id: string): Promise<unknown>;
  appendMessage(record: Record<string, unknown>): Promise<void>;
  listMessages(sessionId: string, page?: number, pageSize?: number): Promise<unknown>;
  listSessions(options?: Record<string, unknown>): Promise<unknown>;
  renameSession(sessionId: string, title: string): Promise<void>;
  deleteSessionData(sessionIds: string[]): Promise<unknown>;
  saveDraft(record: Record<string, unknown>): Promise<void>;
  updateDraft(id: string, patch: Record<string, unknown>): Promise<void>;
  listDrafts(options?: Record<string, unknown>): Promise<unknown>;
  createConfirmedFollowup?(input: Record<string, any>): Promise<{ id: string; dataRevision: number }>;
}

type DynamicMod = Record<string, any>;

async function loadMod(relPath: string): Promise<DynamicMod> {
  switch (relPath) {
    case 'backup': return import('./system/backup') as unknown as Promise<DynamicMod>;
    case 'logger': return import('./system/logger') as unknown as Promise<DynamicMod>;
    case 'access': return import('./system/access-control') as unknown as Promise<DynamicMod>;
    case 'scheduler': return import('./system/scheduler') as unknown as Promise<DynamicMod>;
    case 'ai': return import('./ai/index') as unknown as Promise<DynamicMod>;
    default: throw new Error('unknown module');
  }
}

export interface RuntimeOptions {
  userDataDir: string;
  appVersion: string;
  isPackaged: boolean;
  devServerUrl?: string | null;
  getMainWindow: () => BrowserWindow | null;
}

const LOCK_BYPASS_CHANNELS = new Set([
  'system.initialize', 'system.getAccessLockStatus', 'system.setupAccessLock',
  'system.unlockApp', 'system.lockApp'
]);

export class AppRuntime {
  workspaceMgr!: WorkspaceManager;
  workerClient!: ServiceWorkerClient;
  ai: any = null;
  tokens = new ResourceTokenStore();
  logger: any = null;
  access: any = null;
  scheduler: any = null;
  initInfo: any = null;
  currentWorkspaceId = '';
  currentWorkspaceDir = '';
  currentDbPath = '';
  secureDir = '';
  appSettingsCache: Record<string, unknown> = {};
  aiSettingsCache = { enabled: false, intervalHours: 24, retentionCount: 7 };
  private ipcRegistered = false;
  private shuttingDown = false;
  private runOwner = new Map<string, number>();

  constructor(private readonly opts: RuntimeOptions) {}

  get workspaceId(): string { return this.currentWorkspaceId; }

  async init(): Promise<void> {
    const wmMod = { WorkspaceManager };
    this.workspaceMgr = new wmMod.WorkspaceManager(this.opts.userDataDir, { workspaceId: process.env.STUDYTRACK_WORKSPACE_ID });
    this.initInfo = await this.workspaceMgr.initialize();
    this.currentWorkspaceId = this.initInfo.workspaceId;
    this.currentWorkspaceDir = this.initInfo.workspaceDir;
    this.currentDbPath = this.initInfo.dbPath;
    this.secureDir = this.initInfo.secureDir;

    const loggerMod = await loadMod('logger');
    this.logger = loggerMod.createLogger(path.join(this.currentWorkspaceDir, 'logs'));
    this.logger.info('main', 'workspace_init', { version: this.opts.appVersion });

    const accessMod = await loadMod('access');
    this.access = new accessMod.AccessController({ filePath: path.join(this.opts.userDataDir, 'access-lock.json') });

    await this.startWorkerForCurrent();
    await this.startAi();

    const schedulerMod = await loadMod('scheduler');
    this.scheduler = new schedulerMod.BackupScheduler({
      backupDir: path.join(this.currentWorkspaceDir, 'backups'),
      getConfig: () => this.aiSettingsCache,
      createBackup: async (targetPath: string) => {
        const r = await this.createBackupAtPath(targetPath, { includeConversations: false, includeReports: false }, true);
        return { verified: r.verified, sizeBytes: r.sizeBytes, targetPath: r.targetPath };
      },
      onStatus: (status: Record<string, unknown>) => this.broadcast('backup:job', { kind: 'SCHEDULE', ...status })
    });
    this.scheduler.start(60_000);

    try {
      const s = await this.workerClient.call<Record<string, unknown>>('settings.getSafeSettings');
      this.appSettingsCache = s || {};
      const sb = (s?.scheduledBackup || {}) as Record<string, unknown>;
      this.aiSettingsCache = {
        enabled: Boolean(sb.enabled),
        intervalHours: Number(sb.intervalHours) > 0 ? Number(sb.intervalHours) : 24,
        retentionCount: Number(sb.retentionCount) > 0 ? Number(sb.retentionCount) : 7
      };
    } catch { /* defaults already set */ }

    this.registerIpc();
    this.logger.info('main', 'runtime_ready', { version: this.opts.appVersion });
  }

  private startWorkerForCurrent(): Promise<Record<string, unknown>> {
    const onEvent = (event: 'progress' | 'revision' | 'log', payload: Record<string, unknown>) => {
      if (event === 'progress') this.broadcast('imports:job', payload);
      else if (event === 'revision') {
        this.broadcast('system:revisionChanged', { dataRevision: payload.dataRevision, reason: payload.reason });
      } else if (event === 'log') {
        try { this.logger?.info('service-worker', String(payload.code || 'event').slice(0, 40), { count: Number(payload.count) || 0 }); } catch { /* ignore */ }
      }
    };
    this.workerClient = new ServiceWorkerClient({
      dbPath: this.currentDbPath,
      workspaceDir: this.currentWorkspaceDir,
      workspaceId: this.currentWorkspaceId,
      workerScriptPath: process.env.STUDYTRACK_SERVICE_BUNDLE || path.join(__dirname, 'service-worker.js'),
      parserBundlePath: process.env.STUDYTRACK_PARSER_BUNDLE || path.join(__dirname, 'parser-worker.js'),
      onEvent,
      onCrash: (msg) => {
        this.logger?.error('main', 'service_worker_crash', { code: 'WORKER_CRASH' });
        this.broadcast('system:revisionChanged', { dataRevision: -1, reason: 'worker-restarting' });
        void this.workerClient.restart().then(() => {
          this.logger?.info('main', 'service_worker_restarted', {});
        }).catch((e) => {
          this.logger?.error('main', 'service_worker_restart_failed', { code: 'RESTART_FAILED' });
          void e;
        });
        void msg;
      }
    });
    return this.workerClient.start(45_000);
  }

  private async startAi(): Promise<void> {
    const aiMod = await loadMod('ai');
    const worker = this.workerClient;
    const bridge: RuntimeAiBridge = {
      getDataRevision: async () => Number(await worker.call('ai.getDataRevision')),
      toolQuery: async (canonicalToolName: string, resolvedArgs: Record<string, unknown>, injected) =>
        worker.call('ai.toolQuery', { canonicalTool: canonicalToolName, resolvedArgs, injected }, { timeoutMs: 45_000 }),
      entityDirectory: async (query: Record<string, unknown>) => worker.call('ai.entityDirectory', { query }, { timeoutMs: 15_000 }),
      persistEvidence: async (record: Record<string, unknown>) => { await worker.call('ai.persistEvidence', { record }); },
      getEvidenceRecord: async (id: string) => worker.call('ai.getEvidenceRecord', { id }),
      listEvidenceByRun: async (runId: string) => worker.call('ai.listEvidenceByRun', { runId }),
      upsertSession: async (record: Record<string, unknown>) => { await worker.call('ai.upsertSession', { record }); },
      getSession: async (id: string) => worker.call('ai.getSession', { id }),
      appendMessage: async (record: Record<string, unknown>) => { await worker.call('ai.appendMessage', { record }); },
      listMessages: async (sessionId: string, page?: number, pageSize?: number) => worker.call('ai.listMessages', { sessionId, page, pageSize }),
      listSessions: async (options?: Record<string, unknown>) => worker.call('ai.listSessions', options || {}),
      renameSession: async (sessionId: string, title: string) => { await worker.call('ai.renameSession', { sessionId, title }); },
      deleteSessionData: async (sessionIds: string[]) => worker.call('ai.deleteSessionData', { sessionIds }),
      saveDraft: async (record: Record<string, unknown>) => { await worker.call('ai.saveDraft', { record }); },
      updateDraft: async (id: string, patch: Record<string, unknown>) => { await worker.call('ai.updateDraft', { id, patch }); },
      listDrafts: async (options?: Record<string, unknown>) => worker.call('ai.listDrafts', options || {}),
      createConfirmedFollowup: async (input: Record<string, any>) => {
        const expectedRevision = Number(await worker.call('ai.getDataRevision'));
        const res: any = await worker.call('followups.createFollowup', {
          data: {
            studentId: input.studentId,
            classId: input.classId || null,
            examId: input.examId || null,
            metricRef: 'subject:history:raw',
            reason: String(input.reason || '').slice(0, 1000),
            target: {
              kind: 'SCORE_RATE', subjectCode: 'history', metricCode: 'subject:history:raw',
              ...(input.baselineExamId ? { baselineExamId: input.baselineExamId } : {})
            },
            source: 'AI_DRAFT_CONFIRMED'
          },
          guard: { expectedRevision, reason: '教师已审阅确认 AI 复查草稿并转为正式教学跟进' }
        });
        return { id: String(res?.item?.id || res?.id || ''), dataRevision: Number(res?.dataRevision ?? expectedRevision + 1) };
      }
    };

    this.ai = new aiMod.AIManager({
      configDir: path.join(this.opts.userDataDir, 'ai'),
      secureDir: this.secureDir,
      workspaceDir: this.currentWorkspaceDir,
      protector: createElectronCredentialProtector(),
      bridge,
      getWorkspaceId: () => this.currentWorkspaceId,
      // Dedicated Main-only egress session: defaultSession blocks non-file URLs for renderer safety,
      // while this session uses Chromium's network stack (Windows system proxy / PAC / TLS) and is
      // reachable only from Main's consent- and origin-pinned AIManager.
      fetchImpl: (() => {
        const aiEgressSession = session.fromPartition('ai-egress');
        aiEgressSession.setPermissionRequestHandler((_wc, _permission, callback) => callback(false));
        return createElectronNetFetch(aiEgressSession);
      })(),
      onEvent: (event: Record<string, unknown>) => {
        const runId = String(event.runId || '');
        const ownerId = this.runOwner.get(runId);
        const win = this.opts.getMainWindow();
        if (win && !win.isDestroyed() && (!ownerId || ownerId === win.webContents.id)) {
          win.webContents.send('ai:runEvent', event);
        }
        if (event.type === 'DONE' && runId) this.runOwner.delete(runId);
      }
      // proposeQuestionTags intentionally omitted: Main persists AI suggestions itself via official PROPOSED service after filtering CONFIRMED tags.
    });
    await this.ai.initialize();
  }

  private broadcast(channel: string, payload: unknown): void {
    const win = this.opts.getMainWindow();
    if (win && !win.isDestroyed()) win.webContents.send(channel, payload);
  }

  private callAi(method: string, ...args: unknown[]): Promise<any> {
    const fn = this.ai?.[method];
    if (typeof fn !== 'function') throw new AppError('IO_ERROR', `AI 服务方法不可用：${method}`);
    return Promise.resolve(fn.apply(this.ai, args));
  }

  private async createBackupAtPath(targetPath: string, opts: { includeConversations?: boolean; includeReports?: boolean; passphrase?: string }, unencryptedConfirmed: boolean) {
    if (!opts.passphrase && !unencryptedConfirmed) {
      throw new AppError('NOT_AUTHORIZED', '未加密备份包含明文业务数据，需确认风险或设置备份口令');
    }
    const backupMod = await loadMod('backup');
    const result = await backupMod.createStudyBackup({
      workspaceDir: this.currentWorkspaceDir,
      targetPath,
      appVersion: this.opts.appVersion,
      schemaVersion: LATEST_SCHEMA_VERSION,
      workspaceId: this.currentWorkspaceId,
      options: { includeConversations: Boolean(opts.includeConversations), includeReports: Boolean(opts.includeReports), passphrase: opts.passphrase },
      createOnlineSnapshot: async (destSqlitePath: string) => {
        // Service worker writes a consistent SQLite Online Backup API snapshot into workspace backups staging,
        // then Main moves that closed snapshot file to the packager's temp path (works across drives).
        const snapDir = path.join(this.currentWorkspaceDir, 'backups', '.online-snapshots');
        fs.mkdirSync(snapDir, { recursive: true });
        const snapPath = path.join(snapDir, `snap-${crypto.randomUUID()}.sqlite`);
        try {
          await this.workerClient.call('system.onlineBackup', { destPath: snapPath }, { timeoutMs: 180_000 });
          fs.mkdirSync(path.dirname(destSqlitePath), { recursive: true });
          fs.copyFileSync(snapPath, destSqlitePath);
          const dataRevision = (await this.workerClient.call('ai.getDataRevision')) as number;
          return { dataRevision };
        } finally {
          try { fs.rmSync(snapPath, { force: true }); } catch { /* ignore */ }
        }
      }
    });
    try { this.workspaceMgr.writeAppSettingPatch({ lastBackupAt: nowIso() }); } catch { /* non-critical */ }
    return result;
  }

  private async switchToRestoredWorkspace(workspaceId: string, workspaceDir: string, dbPath: string): Promise<void> {
    const prev = { mgr: this.workspaceMgr, id: this.currentWorkspaceId, dir: this.currentWorkspaceDir, dbPath: this.currentDbPath };
    await this.workerClient.stop(true);
    try {
      try { prev.mgr.release(); } catch { /* ignore */ }
      const nextMgr = new WorkspaceManager(this.opts.userDataDir, { workspaceId });
      await nextMgr.initialize();
      this.workspaceMgr = nextMgr;
      this.currentWorkspaceId = workspaceId;
      this.currentWorkspaceDir = workspaceDir;
      this.currentDbPath = dbPath;
      this.secureDir = path.join(this.opts.userDataDir, 'secure');
      await nextMgr.writeAppSettingPatch?.({ currentWorkspaceId: workspaceId });
      await this.startWorkerForCurrent();
      this.broadcast('system:revisionChanged', { dataRevision: 0, reason: 'workspace-restored' });
    } catch (err) {
      // Roll back to previous intact workspace using explicit previous workspaceId.
      try { await this.workerClient.stop(true); } catch { /* ignore */ }
      const rollbackMgr = new WorkspaceManager(this.opts.userDataDir, { workspaceId: prev.id });
      try { await rollbackMgr.initialize(); } catch { /* report original error below if unrecoverable */ }
      this.workspaceMgr = rollbackMgr;
      this.currentWorkspaceId = prev.id;
      this.currentWorkspaceDir = prev.dir;
      this.currentDbPath = prev.dbPath;
      await this.startWorkerForCurrent();
      throw err;
    }
  }

  private senderPolicy(event: IpcMainInvokeEvent, bypassLock: boolean) {
    const win = this.opts.getMainWindow();
    return {
      expectedWebContentsId: win?.webContents.id ?? -1,
      isPackaged: this.opts.isPackaged,
      devServerUrl: this.opts.devServerUrl || undefined,
      isUnlocked: Boolean(this.access?.getStatus()?.unlocked),
      bypassLock
    };
  }

  registerIpc(): void {
    if (this.ipcRegistered) return;
    this.ipcRegistered = true;
    for (const spec of IPC_ROUTES) {
      ipcMain.handle(spec.channel, async (event, rawInput) => {
        const requestId = crypto.randomUUID();
        try {
          assertTrustedSender(event, this.senderPolicy(event, LOCK_BYPASS_CHANNELS.has(spec.channel)));
          const input = validateIpcPayload(spec.input, rawInput) as Record<string, any>;
          const data = await this.executeRoute(spec, input, event);
          return { ok: true, data, requestId };
        } catch (err) {
          const f = toFailure(err, requestId);
          return f;
        }
      });
    }
  }

  private async executeRoute(spec: { channel: string; executor: 'worker' | 'main'; workerOp?: string }, input: Record<string, any>, event: IpcMainInvokeEvent): Promise<unknown> {
    const ownerId = event.sender.id;
    const tokenCtx = { ownerWebContentsId: ownerId, workspaceId: this.currentWorkspaceId };
    const win = this.opts.getMainWindow();

    if (spec.executor === 'worker') {
      const op = spec.workerOp || spec.channel;
      const longOps = new Set(['imports.discover', 'imports.applyMapping', 'imports.commit', 'imports.commitUndo', 'exams.configure']);
      const timeoutMs = op.includes('discover') ? 180_000 : longOps.has(spec.channel) ? 120_000 : op.includes('Commit') || op.includes('commit') ? 120_000 : 45_000;
      const r = await this.workerClient.call(op, input, { timeoutMs });
      if (spec.channel === 'system.updateSettings' && (r as Record<string, unknown>)?.settings) {
        const s = ((r as Record<string, unknown>).settings || {}) as Record<string, unknown>;
        this.appSettingsCache = s;
        const sb = (s.scheduledBackup || {}) as Record<string, unknown>;
        this.aiSettingsCache = {
          enabled: Boolean(sb.enabled),
          intervalHours: Number(sb.intervalHours) > 0 ? Number(sb.intervalHours) : 24,
          retentionCount: Number(sb.retentionCount) > 0 ? Number(sb.retentionCount) : 7
        };
      }
      return r;
    }

    switch (spec.channel) {
      case 'system.initialize': {
        const meta = await this.workerClient.call<Record<string, unknown>>('system.initializeInternal');
        return {
          ...meta,
          appVersion: this.opts.appVersion,
          workspaceDir: this.currentWorkspaceDir,
          dataDirectory: this.currentWorkspaceDir,
          userDataDir: this.opts.userDataDir,
          warnings: this.initInfo?.warnings || [],
          interruptedJobs: this.initInfo?.interruptedJobs || [],
          ai: this.ai.getStatus(),
          lock: this.access.getStatus(),
          offlineCoreReady: true
        };
      }
      case 'system.getSettings': return this.workerClient.call('settings.getSafeSettings');
      case 'system.updateSettings': {
        const r = await this.workerClient.call<{ settings: Record<string, unknown>; dataRevision: number }>('settings.updateSafeSettings', input);
        if (r?.settings) {
          this.appSettingsCache = r.settings;
          const sb = (r.settings.scheduledBackup || {}) as Record<string, unknown>;
          this.aiSettingsCache = {
            enabled: Boolean(sb.enabled),
            intervalHours: Number(sb.intervalHours) > 0 ? Number(sb.intervalHours) : 24,
            retentionCount: Number(sb.retentionCount) > 0 ? Number(sb.retentionCount) : 7
          };
        }
        return r;
      }
      case 'system.getStorageSummary': return this.workerClient.call('settings.getStorageSummary');
      case 'system.getStorageInfo': {
        const summary = await this.workerClient.call('settings.getStorageSummary');
        let diskFreeBytes: number | null = null;
        try { const st = fs.statfsSync(this.currentWorkspaceDir); diskFreeBytes = Number(st.bavail) * Number(st.bsize); } catch { /* ignore */ }
        let dbSizeBytes = 0;
        try { dbSizeBytes = fs.statSync(this.currentDbPath).size; } catch { /* ignore */ }
        const backups = this.scheduler?.listBackups ? this.scheduler.listBackups() : [];
        return {
          workspaceId: this.currentWorkspaceId,
          workspaceDir: this.currentWorkspaceDir,
          userDataDir: this.opts.userDataDir,
          dbSizeBytes,
          diskFreeBytes,
          summary,
          backups,
          schedule: this.scheduler?.exportStatus ? this.scheduler.exportStatus() : null,
          accessNotice: '应用访问锁仅控制入口，不等于数据库加密；建议配合 Windows 独立账户与磁盘加密。'
        };
      }
      case 'system.selectSavePath': {
        if (!win) throw new AppError('IO_ERROR', '主窗口不可用');
        const formatExt = input.format === 'CSV' ? 'csv' : input.format === 'HTML' ? 'html' : input.format === 'PDF' ? 'pdf' : input.kind === 'BACKUP' ? 'studybackup' : input.format === 'XLSX' ? 'xlsx' : undefined;
        let suggested = safeFileName(input.suggestedName || '导出文件');
        if (formatExt && !suggested.toLowerCase().endsWith('.' + formatExt)) suggested += '.' + formatExt;
        const filters = input.kind === 'BACKUP'
          ? [{ name: '学业追踪备份容器', extensions: ['studybackup'] }]
          : formatExt ? [{ name: `${formatExt.toUpperCase()} 文件`, extensions: [formatExt] }] : [{ name: '支持的文件', extensions: ['xlsx', 'csv', 'html', 'pdf'] }];
        const res = await dialog.showSaveDialog(win, { title: '选择保存位置', defaultPath: path.join(this.currentWorkspaceDir, 'reports', suggested), filters });
        if (res.canceled || !res.filePath) return { canceled: true };
        const t = this.tokens.issue({ kind: 'SAVE', targetPath: res.filePath, ownerWebContentsId: ownerId, workspaceId: this.currentWorkspaceId });
        return { canceled: false, saveToken: t.token, displayName: t.displayName };
      }
      case 'system.selectBackupFile': {
        if (!win) throw new AppError('IO_ERROR', '主窗口不可用');
        const res = await dialog.showOpenDialog(win, { title: '选择备份文件', properties: ['openFile'], filters: [{ name: '学业追踪备份', extensions: ['studybackup'] }] });
        if (res.canceled || !res.filePaths.length) return { canceled: true };
        const t = this.tokens.issue({ kind: 'FILE', targetPath: res.filePaths[0], ownerWebContentsId: ownerId, workspaceId: this.currentWorkspaceId, expectedExtension: '.studybackup', maxBytes: 1024 * 1024 * 1024 });
        return { canceled: false, fileToken: t.token, displayName: t.displayName, sourceTokens: [t.token] };
      }
      case 'system.backupPreview': {
        const summary = await this.workerClient.call('settings.getStorageSummary');
        const o = input.options;
        return {
          options: o,
          counts: (summary as Record<string, any>).counts,
          estimatedBytes: null,
          warnings: [
            o.encrypted || o.hasPassphrase ? '备份将使用 AES-256-GCM（scrypt 派生密钥）加密，遗忘口令无法恢复。' : '未加密备份包含明文业务数据，请妥善保管。私密凭据永不随备份导出。',
            o.includeConversations ? '已选择包含本地 AI 会话历史（不含凭据）。' : '默认不包含 AI 会话历史，恢复后历史业务事实完整保留。',
            o.includeReports ? '已选择包含已生成的报告文件记录。' : '默认不包含导出的报告副本文件，报告记录元数据在包含报告时保留。'
          ]
        };
      }
      case 'system.backupCreate': {
        const save = this.tokens.resolve(input.saveToken, 'SAVE', tokenCtx);
        this.broadcast('backup:job', { stage: 'STARTED', terminal: false, message: '正在创建一致性快照与备份容器' });
        try {
          const r = await this.createBackupAtPath(save.realPath, input.options, input.confirmUnencrypted === true || Boolean(input.options.passphrase));
          this.tokens.consume(input.saveToken);
          this.broadcast('backup:job', { stage: 'COMPLETED', terminal: true, ok: true, displayName: r.targetPath ? path.basename(r.targetPath) : save.displayName, message: '备份已生成并通过哈希与数据库完整性校验' });
          return { ...r, targetPath: undefined, displayName: path.basename(r.targetPath || save.displayName) };
        } catch (err) {
          this.broadcast('backup:job', { stage: 'FAILED', terminal: true, ok: false, message: '备份失败，旧有效备份未受影响' });
          throw err;
        }
      }
      case 'system.restorePreview': {
        const f = this.tokens.resolve(input.fileToken, 'FILE', tokenCtx);
        const backupMod = await loadMod('backup');
        return backupMod.previewStudyBackup(f.realPath, { passphrase: input.passphrase, supportedSchemaVersion: LATEST_SCHEMA_VERSION });
      }
      case 'system.restore': {
        const backupMod = await loadMod('backup');
        if (input.mode === 'NEW_WORKSPACE') {
          if (input.confirmText !== '确认恢复') throw new AppError('NOT_AUTHORIZED', '请输入“确认恢复”以确认操作');
          this.broadcast('backup:job', { stage: 'RESTORING_ISOLATED', terminal: false, message: '正在恢复到独立新工作区并验证' });
          const restored = await backupMod.executeRestoreToNewWorkspace(input.previewToken, path.join(this.opts.userDataDir, 'workspaces'));
          await this.switchToRestoredWorkspace(restored.workspaceId, restored.workspaceDir, restored.dbPath);
          this.broadcast('backup:job', { stage: 'RESTORED', terminal: true, ok: true, message: '已恢复并切换到独立验证后的工作区，原工作区目录完整保留' });
          return { switched: true, mode: 'NEW_WORKSPACE', workspaceId: restored.workspaceId, counts: restored.counts, verified: restored.verified, note: '原工作区目录未被覆盖或删除；AI 凭据需重新确认配置。' };
        }
        // OVERWRITE_CURRENT
        if (input.confirmText !== '确认覆盖当前工作区') throw new AppError('NOT_AUTHORIZED', '请输入“确认覆盖当前工作区”以确认高风险操作');
        const currentDir = this.currentWorkspaceDir;
        const reopenProbe = async (targetDbPath: string) => {
          const probe = new ServiceWorkerClient({
            dbPath: targetDbPath, workspaceDir: path.dirname(targetDbPath), workspaceId: this.currentWorkspaceId,
            workerScriptPath: process.env.STUDYTRACK_SERVICE_BUNDLE || path.join(__dirname, 'service-worker.js'),
            parserBundlePath: process.env.STUDYTRACK_PARSER_BUNDLE || path.join(__dirname, 'parser-worker.js')
          });
          await probe.start(30_000);
          await probe.stop(true);
        };
        let outcome: any;
        try {
          outcome = await backupMod.executeRestoreOverwriteCurrent(input.previewToken, {
            currentWorkspaceDir: currentDir,
            journalPath: path.join(this.opts.userDataDir, 'restore-journal.json'),
            confirmOverwrite: true,
            beforeOverwriteBackup: async () => {
              const p = path.join(currentDir, 'backups', `pre-overwrite-${Date.now()}.studybackup`);
              const r = await this.createBackupAtPath(p, { includeConversations: false, includeReports: false }, true);
              return { verified: Boolean(r.verified), targetPath: p };
            },
            closeCurrentDb: async () => { await this.workerClient.stop(true); },
            reopenDb: reopenProbe,
            onMaintenance: (entering: boolean) => { this.broadcast('backup:job', { stage: entering ? 'MAINTENANCE' : 'REOPENED', terminal: false, message: entering ? '进入维护模式' : '已恢复服务' }); }
          });
        } finally {
          // Reopen active workspace in either success or rollback state.
          if (!this.workerClient.isRunning()) await this.startWorkerForCurrent();
        }
        return { switched: outcome.switched, mode: 'OVERWRITE_CURRENT', counts: outcome.counts, note: '原数据已保留在自动备份和旧目录副本中；AI 凭据需重新配置。' };
      }
      case 'system.cleanupStorage': {
        if (!input.previewOnly) {
          if (!input.confirm || !input.guard?.reason) throw new AppError('NOT_AUTHORIZED', '执行清理需确认并填写原因');
          input.confirm = true;
        }
        return this.workerClient.call('system.storageCleanup', input);
      }
      case 'system.getAccessLockStatus': return this.access.getStatus();
      case 'system.setupAccessLock': await this.access.setup(input.password, input.confirmPassword); return this.access.getStatus();
      case 'system.unlockApp': {
        const ok = await this.access.verify(input.password);
        if (!ok) throw new AppError('NOT_AUTHORIZED', '访问口令错误或被临时锁定');
        return this.access.getStatus();
      }
      case 'system.lockApp': this.access.lock(); return this.access.getStatus();
      case 'system.changeAccessPassword': await this.access.changePassword(input.oldPassword, input.newPassword); return this.access.getStatus();
      case 'system.disableAccessLock': await this.access.disable(input.password); return this.access.getStatus();
      case 'system.runScheduledBackupNow': return this.scheduler.runNow();
      case 'system.listBackups': return { items: this.scheduler?.listBackups ? this.scheduler.listBackups() : [], schedule: this.scheduler?.exportStatus ? this.scheduler.exportStatus() : null };
      case 'system.getDiagnostics': {
        const loggerMod = await loadMod('logger');
        const lines = loggerMod.readRedactedLogTail(path.join(this.currentWorkspaceDir, 'logs'), input.maxLines || 200);
        return { lines };
      }
      case 'system.getAboutInfo': {
        // Version/build identity for the About panel and bats; data revision is only exposed in developer mode.
        let dataRevision: number | undefined;
        if (!this.opts.isPackaged) {
          try { dataRevision = (await this.workerClient.call('ai.getDataRevision')) as number; } catch { dataRevision = undefined; }
        }
        return {
          appVersion: this.opts.appVersion,
          ...runtimeBuildInfo(this.opts.appVersion),
          mode: this.opts.isPackaged ? 'PACKAGED' : 'DEV',
          userDataDir: this.opts.userDataDir,
          workspaceDir: this.currentWorkspaceDir,
          workspaceId: this.currentWorkspaceId,
          electron: process.versions.electron || null,
          chrome: process.versions.chrome || null,
          node: process.versions.node || null,
          ...(dataRevision !== undefined ? { dataRevision } : {})
        };
      }

      // Native file dialogs and tokens
      case 'imports.selectFiles': {
        if (!win) throw new AppError('IO_ERROR', '主窗口不可用');
        const r = await dialog.showOpenDialog(win, { title: '选择 Excel / CSV 文件', properties: ['openFile', 'multiSelections'], filters: [{ name: '表格文件', extensions: ['xlsx', 'xls', 'csv'] }] });
        if (r.canceled || !r.filePaths.length) return { canceled: true, files: [], sourceTokens: [] };
        const files = r.filePaths.map((p) => {
          const t = this.tokens.issue({ kind: 'FILE', targetPath: p, ownerWebContentsId: ownerId, workspaceId: this.currentWorkspaceId });
          return { fileToken: t.token, displayName: t.displayName, sizeBytes: t.sizeBytes };
        });
        return { canceled: false, files, sourceTokens: files.map((f) => f.fileToken) };
      }
      case 'imports.selectDirectory': {
        if (!win) throw new AppError('IO_ERROR', '主窗口不可用');
        const r = await dialog.showOpenDialog(win, { title: '选择考试目录', properties: ['openDirectory'] });
        if (r.canceled || !r.filePaths.length) return { canceled: true, sourceTokens: [] };
        const t = this.tokens.issue({ kind: 'DIR', targetPath: r.filePaths[0], ownerWebContentsId: ownerId, workspaceId: this.currentWorkspaceId });
        return { canceled: false, dirToken: t.token, displayName: t.displayName, sourceTokens: [t.token] };
      }
      case 'imports.authorizeDropped': {
        const files = (input.paths as string[]).map((p) => {
          const ext = path.extname(p).toLowerCase();
          if (!['.xlsx', '.xls', '.csv'].includes(ext)) throw new AppError('UNSUPPORTED_FORMAT', '拖入文件仅支持 .xlsx/.xls/.csv');
          const t = this.tokens.issue({ kind: 'FILE', targetPath: p, ownerWebContentsId: ownerId, workspaceId: this.currentWorkspaceId });
          return { fileToken: t.token, displayName: t.displayName, sizeBytes: t.sizeBytes };
        });
        return { files, sourceTokens: files.map((f) => f.fileToken) };
      }
      case 'imports.discover': {
        const sourcePaths = (input.sourceTokens as string[]).map((token) => {
          try { return this.tokens.resolve(token, 'FILE', tokenCtx).realPath; }
          catch { return this.tokens.resolve(token, 'DIR', tokenCtx).realPath; }
        });
        return this.workerClient.call('imports.discoverInternal', {
          sourcePaths, targetExamId: input.targetExamId, rosterClassId: input.rosterClassId, kindHint: input.kindHint
        }, { timeoutMs: 240_000 });
      }
      case 'imports.exportIssues': {
        const save = this.tokens.resolve(input.saveToken, 'SAVE', tokenCtx);
        const rows = await this.workerClient.call<Array<Record<string, unknown>>>('imports.getImportIssuesForExport', { batchId: input.batchId }) || [];
        const format = save.realPath.toLowerCase().endsWith('.csv') ? 'CSV' : 'XLSX';
        const columns = rows.length ? Object.keys(rows[0]).map((k) => ({ key: k, label: k })) : [
          { key: '文件', label: '文件' }, { key: '位置', label: '位置' }, { key: '级别', label: '级别' }, { key: '代码', label: '代码' }, { key: '问题说明', label: '问题说明' }, { key: '处理结果', label: '处理结果' }
        ];
        const res = await this.workerClient.call('reports.exportGenericTable', {
          title: '导入差异与异常报告', targetPath: save.realPath, format, columns, rows,
          notes: [`批次：${input.batchId}`, `异常条目数：${rows.length}`, '已按安全文本规则写出，防止公式注入。']
        });
        this.tokens.consume(input.saveToken);
        return res;
      }
      case 'imports.exportTemplate': {
        const save = this.tokens.resolve(input.saveToken, 'SAVE', tokenCtx);
        const res = await this.workerClient.call('imports.exportTemplate', {
          targetPath: save.realPath, templateKind: input.templateKind
        });
        this.tokens.consume(input.saveToken);
        return res;
      }
      case 'exams.selectAttachmentFile': {
        if (!win) throw new AppError('IO_ERROR', '主窗口不可用');
        const r = await dialog.showOpenDialog(win, { title: '选择试卷/答案/评分材料', properties: ['openFile'], filters: [{ name: '支持的附件', extensions: ['pdf', 'docx', 'txt', 'md'] }] });
        if (r.canceled || !r.filePaths.length) return { canceled: true };
        const t = this.tokens.issue({ kind: 'FILE', targetPath: r.filePaths[0], ownerWebContentsId: ownerId, workspaceId: this.currentWorkspaceId, expectedExtension: '.pdf,.docx,.txt,.md', maxBytes: 50 * 1024 * 1024 });
        return { canceled: false, fileToken: t.token, displayName: t.displayName };
      }
      case 'exams.attachments.add': {
        const f = this.tokens.resolve(input.fileToken, 'FILE', tokenCtx);
        return this.workerClient.call('exams.addExamAttachment', { ...input, filePath: f.realPath }, { timeoutMs: 60_000 });
      }
      case 'reports.preview': return this.workerClient.call('reports.previewReport', input, { timeoutMs: 60_000 });
      case 'reports.export': {
        const save = this.tokens.resolve(input.saveToken, 'SAVE', tokenCtx);
        const ext = path.extname(save.realPath).toLowerCase();
        const format = input.format || (ext === '.csv' ? 'CSV' : ext === '.html' ? 'HTML' : ext === '.pdf' ? 'PDF' : 'XLSX');
        let res: any;
        if (format === 'PDF') {
          const htmlRes = await this.workerClient.call<{ html: string; landscape: boolean }>('reports.getReportPdfHtml', { snapshotId: input.snapshotId });
          const pdf = await renderHtmlToPdf(htmlRes.html, { landscape: htmlRes.landscape });
          res = await this.workerClient.call('reports.finalizePdfReportExport', {
            snapshotId: input.snapshotId, targetPath: save.realPath, pdfBase64: pdf.toString('base64')
          });
        } else {
          res = await this.workerClient.call('reports.exportReport', {
            snapshotId: input.snapshotId, targetPath: save.realPath, format, confirmation: input.confirmation
          }, { timeoutMs: 60_000 });
        }
        this.tokens.consume(input.saveToken);
        return res;
      }
      case 'knowledge.suggestTags': {
        const ctxData = await this.workerClient.call<{ subjectCode: string; stemText: string; answerText?: string; candidateTags: Array<{ tagId: string; code: string; label: string }>; existingTags: Array<{ tagId: string; status: string }> }>('knowledge.getTaggingContext', { questionId: input.questionId });
        if (!ctxData.candidateTags.length) throw new AppError('INVALID_ARGUMENT', '当前学科暂无知识点标签候选，请先建立或导入知识点体系');
        const res = await this.callAi('suggestKnowledgeTags', {
          questionId: input.questionId, profileId: input.profileId, subjectCode: ctxData.subjectCode,
          stemText: ctxData.stemText, answerText: ctxData.answerText,
          candidateTags: ctxData.candidateTags, egressConsentId: input.egressConsentId
        });
        const confirmed = new Set(ctxData.existingTags.filter((t) => t.status === 'CONFIRMED').map((t) => t.tagId));
        const proposedIds = [...new Set(((res?.suggestions || []) as Array<{ tagId: string }>).map((s) => s.tagId))].filter((id) => !confirmed.has(id));
        let dataRevision = Number(await this.workerClient.call('ai.getDataRevision'));
        let savedCount = 0;
        if (proposedIds.length > 0 && res?.source === 'MODEL') {
          const saved = await this.workerClient.call<{ dataRevision: number }>('knowledge.mapQuestionTags', {
            questionId: input.questionId, tagIds: proposedIds, status: 'PROPOSED', origin: 'AI', role: 'SECONDARY',
            note: 'AI辅助标签建议，须教师确认后生效',
            guard: { expectedRevision: dataRevision, reason: 'AI 知识点标签建议（仅待确认草稿）' }
          });
          dataRevision = saved.dataRevision;
          savedCount = proposedIds.length;
        }
        return { ...res, savedProposed: savedCount, skippedAlreadyConfirmed: (res?.suggestions?.length || 0) - savedCount, dataRevision };
      }

      // AI operations
      case 'ai.listProfiles': return this.callAi('listProfiles');
      case 'ai.saveProfile': return this.callAi('saveProfile', input);
      case 'ai.deleteProfile': return this.callAi('deleteProfile', input.profileId);
      case 'ai.test': return this.callAi('testProfile', input);
      case 'ai.setEnabled': await this.callAi('setDisabled', !input.enabled); return this.ai.getStatus();
      case 'ai.getStatus': return this.ai.getStatus();
      case 'ai.getRuntimeEngine': return this.callAi('getRuntimeEngine');
      case 'ai.setRuntimeEngine': return this.callAi('setRuntimeEngine', input.engine);
      case 'ai.startExamAnalysisTask': return this.callAi('startExamAnalysisTask', input);
      case 'ai.startFollowupReviewTask': return this.callAi('startFollowupReviewTask', input);
      case 'ai.resumeDiagnosticTask': return this.callAi('resumeDiagnosticTask', input);
      case 'ai.getDiagnosticTask': return this.callAi('getDiagnosticTask', input);
      case 'ai.listDiagnosticTasks': return this.callAi('listDiagnosticTasks', input);
      case 'ai.cancelDiagnosticTask': return this.callAi('cancelDiagnosticTask', input);
      case 'ai.clearDiagnosticTasks': return this.callAi('clearDiagnosticTasks');
      case 'ai.openSession': return this.callAi('openSession', input);
      case 'ai.listSessions': return this.callAi('listSessions', input);
      case 'ai.renameSession': return this.callAi('renameSession', input.sessionId, input.title);
      case 'ai.listMessages': return this.callAi('listMessages', input.sessionId, input.page, input.pageSize);
      case 'ai.send': {
        const r = await this.callAi('send', input);
        if (r?.runId) this.runOwner.set(String(r.runId), ownerId);
        return r;
      }
      case 'ai.resolveClarification': return this.callAi('resolveClarification', input);
      case 'ai.authorize': return this.callAi('authorize', input);
      case 'ai.cancel': return this.callAi('cancel', input.runId);
      case 'ai.getEvidence': return this.callAi('getEvidence', input);
      case 'ai.clearHistory': return this.callAi('clearHistory', input);
      case 'ai.createDraft': return this.callAi('createDraft', input);
      case 'ai.editDraft': return this.callAi('editDraft', input.draftId, input.body);
      case 'ai.listDrafts': return this.callAi('listDrafts', input);
      case 'ai.confirmDraft': return this.callAi('confirmDraft', input.draftId);
      case 'ai.discardDraft': return this.callAi('discardDraft', input.draftId);
      default:
        throw new AppError('INVALID_ARGUMENT', '未实现的 main 侧 IPC 路由');
    }
  }

  async shutdown(): Promise<void> {
    if (this.shuttingDown) return;
    this.shuttingDown = true;
    try { this.scheduler?.stop?.(); } catch { /* ignore */ }
    try { if (this.ai) await this.ai.shutdownForExit(); } catch { /* ignore */ }
    try { await this.workerClient?.stop(false); } catch { /* ignore */ }
    try { this.logger?.info('main', 'shutdown_clean', {}); this.logger?.close?.(); } catch { /* ignore */ }
    try { this.workspaceMgr?.release?.(); } catch { /* ignore */ }
  }
}
