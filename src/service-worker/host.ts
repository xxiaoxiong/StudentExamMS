import { DatabaseManager } from './database/connection';
import { RevisionQueryCache } from './database/revision';
import { ThreadParserClient } from './parser-client';
import { ServiceContext } from './application/context';
import { dispatchServiceOp, runStartupMaintenance } from './registry';
import { toFailure, AppError, newId } from '../shared/contracts/common';
import type { WorkerRequest, WorkerResponse, WorkerEventMessage } from '../shared/protocols/worker';

export interface ServiceWorkerHostOptions {
  dbPath: string;
  workspaceDir: string;
  workspaceId: string;
  parserBundlePath?: string;
  onEvent?: (event: WorkerEventMessage) => void;
}

export class ServiceWorkerHost {
  readonly dbm: DatabaseManager;
  readonly ctx: ServiceContext;
  private readonly parserClient: ThreadParserClient;
  private closing = false;
  private closePromise: Promise<void> | null = null;
  private shutdownTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(private readonly options: ServiceWorkerHostOptions) {
    this.dbm = new DatabaseManager(options.dbPath, options.workspaceId);
    const cache = new RevisionQueryCache();
    this.parserClient = new ThreadParserClient({ bundlePath: options.parserBundlePath });
    this.ctx = {
      dbm: this.dbm,
      workspaceDir: options.workspaceDir,
      cache,
      parser: this.parserClient,
      emitProgress: (ev) => {
        this.postEvent('progress', { ...ev });
      },
      emitRevision: (dataRevision, reason) => {
        this.postEvent('revision', { dataRevision, reason: reason || 'mutation' });
      }
    };
  }

  private postEvent(event: WorkerEventMessage['event'], payload: Record<string, unknown>): void {
    try { this.options.onEvent?.({ type: 'event', event, payload }); } catch { /* ignore */ }
  }

  async startMaintenance(): Promise<void> {
    const r = await runStartupMaintenance(this.ctx);
    if (r.interruptedJobs.length) this.postEvent('log', { code: 'INTERRUPTED_JOBS_RECOVERED', count: r.interruptedJobs.length });
  }

  async handleRequest(req: WorkerRequest): Promise<WorkerResponse> {
    const requestId = req?.requestId || newId();
    if (this.closing && req.op !== 'system.shutdown') {
      return { type: 'response', requestId, ok: false, error: { code: 'IO_ERROR', message: '服务正在关闭', retryable: true } };
    }
    const beforeRev = this.dbm.getDataRevision();
    try {
      const data = await dispatchServiceOp(this.ctx, req.op, req.payload, {
        requestShutdown: () => {
          this.shutdownTimer = setTimeout(() => { void this.close().then(() => process.exit(0)); }, 30);
        }
      });
      const afterRev = this.dbm.getDataRevision();
      if (afterRev !== beforeRev) {
        this.postEvent('revision', { dataRevision: afterRev, previousRevision: beforeRev, reason: req.op });
      }
      return { type: 'response', requestId, ok: true, data, dataRevision: afterRev };
    } catch (err) {
      if (err instanceof AppError && err.code === 'CANCELLED') {
        return { type: 'response', requestId, ok: false, error: { code: err.code, message: err.message, retryable: err.retryable } };
      }
      const f = toFailure(err, requestId);
      if (!f.ok) return { type: 'response', requestId, ok: false, error: f.error };
      return { type: 'response', requestId, ok: false, error: { code: 'IO_ERROR', message: '操作失败', retryable: false } };
    }
  }

  close(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.closing = true;
    this.closePromise = (async () => {
      if (this.shutdownTimer) clearTimeout(this.shutdownTimer);
      try { await this.parserClient.close(); } catch { /* ignore */ }
      try { this.dbm.close(); } catch { /* ignore */ }
    })();
    return this.closePromise;
  }
}
