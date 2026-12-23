import path from 'node:path';
import crypto from 'node:crypto';
import { Worker } from 'node:worker_threads';
import { AppError, type ErrorCode } from '../../shared/contracts/common';
import type { WorkerRequest, WorkerResponse, WorkerEventMessage } from '../../shared/protocols/worker';

interface PendingCall {
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  op: string;
}

export interface ServiceWorkerClientOptions {
  workerScriptPath?: string;
  parserBundlePath?: string;
  dbPath: string;
  workspaceDir: string;
  workspaceId: string;
  onEvent?: (event: 'progress' | 'revision' | 'log', payload: Record<string, unknown>) => void;
  onCrash?: (message: string) => void;
}

/** Main-process RPC client to the sole business DB writer worker thread. */
export class ServiceWorkerClient {
  private worker: Worker | null = null;
  private pending = new Map<string, PendingCall>();
  private stopping = false;
  private closed = false;
  private lastRevision = -1;

  constructor(private readonly options: ServiceWorkerClientOptions) {}

  get scriptPath(): string {
    return this.options.workerScriptPath || process.env.STUDYTRACK_SERVICE_BUNDLE || path.join(__dirname, 'service-worker.js');
  }

  async start(timeoutMs = 30_000): Promise<Record<string, unknown>> {
    if (this.closed) throw new AppError('IO_ERROR', '业务服务已永久关闭');
    this.stopping = false;
    if (this.worker) return this.call<Record<string, unknown>>('system.initializeInternal', {}, { timeoutMs });
    this.lastRevision = -1;
    const w = new Worker(this.scriptPath, {
      name: 'study-track-service',
      workerData: {
        dbPath: this.options.dbPath,
        workspaceDir: this.options.workspaceDir,
        workspaceId: this.options.workspaceId,
        parserBundlePath: this.options.parserBundlePath
      }
    });
    this.worker = w;

    w.on('message', (msg: WorkerResponse | WorkerEventMessage) => {
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'event') {
        if (msg.event === 'revision') {
          const rev = Number(msg.payload?.dataRevision);
          if (Number.isFinite(rev) && rev <= this.lastRevision) return; // dedupe stale/duplicate revision notifications
          if (Number.isFinite(rev)) this.lastRevision = rev;
        }
        this.options.onEvent?.(msg.event, msg.payload || {});
        return;
      }
      if (msg.type === 'response') {
        const p = this.pending.get(msg.requestId);
        if (!p) return;
        this.pending.delete(msg.requestId);
        clearTimeout(p.timer);
        if (msg.ok) p.resolve(msg.data);
        else {
          const e = msg.error || { code: 'IO_ERROR' as ErrorCode, message: '业务操作失败', retryable: false };
          p.reject(new AppError(e.code, e.message, { retryable: e.retryable, details: e.details }));
        }
      }
    });

    w.on('error', (err) => {
      if (!this.stopping) this.failAll(new AppError('IO_ERROR', '业务工作线程发生异常，正在保护数据', { cause: err }));
    });

    w.on('exit', (code) => {
      if (this.worker === w) this.worker = null;
      this.failAll(new AppError('IO_ERROR', `业务工作线程退出（代码 ${code}），未提交事务已安全回滚`, { retryable: true }));
      if (!this.stopping && !this.closed) this.options.onCrash?.(`worker exit ${code}`);
    });

    // Ready barrier: initializeInternal verifies DB open, migrations, revision and default data availability.
    return this.call<Record<string, unknown>>('system.initializeInternal', {}, { timeoutMs });
  }

  private failAll(err: Error): void {
    for (const [, p] of this.pending) { clearTimeout(p.timer); p.reject(err); }
    this.pending.clear();
  }

  async call<T = unknown>(op: string, payload?: unknown, options?: { timeoutMs?: number }): Promise<T> {
    if (!this.worker) {
      await this.start();
    }
    const w = this.worker;
    if (!w) throw new AppError('IO_ERROR', '业务工作线程不可用');
    const timeoutMs = options?.timeoutMs ?? 60_000;
    return new Promise<T>((resolve, reject) => {
      const requestId = crypto.randomUUID();
      const timer = setTimeout(() => {
        this.pending.delete(requestId);
        reject(new AppError(op.includes('commit') ? 'IO_ERROR' : 'DB_BUSY', op.includes('commit') ? '提交请求等待超时：请通过导入历史核实实际提交状态后再操作，勿重复提交' : '业务查询响应超时', { retryable: !op.includes('commit') }));
      }, timeoutMs);
      this.pending.set(requestId, { resolve: resolve as (v: unknown) => void, reject, timer, op });
      const req: WorkerRequest = { type: 'request', requestId, op, payload };
      try { w.postMessage(req); } catch (err) { clearTimeout(timer); this.pending.delete(requestId); reject(err); }
    });
  }

  async restart(): Promise<Record<string, unknown>> {
    await this.stop(true);
    return this.start();
  }

  async stop(reopenable = false): Promise<void> {
    this.stopping = true;
    const w = this.worker;
    this.worker = null;
    if (w) {
      try {
        await this.callWithWorker(w, 'system.shutdown', {}, 5000);
      } catch { /* already terminating */ }
      const exited = new Promise<void>((resolve) => {
        const timer = setTimeout(() => resolve(), 3000);
        w.once('exit', () => { clearTimeout(timer); resolve(); });
      });
      await Promise.race([w.terminate().then(() => undefined), exited]);
    }
    this.failAll(new AppError('CANCELLED', '业务服务已停止'));
    if (!reopenable) this.closed = true;
  }

  private callWithWorker(w: Worker, op: string, payload: unknown, timeoutMs: number): Promise<unknown> {
    return new Promise((resolve, reject) => {
      const requestId = crypto.randomUUID();
      const timer = setTimeout(() => { w.removeListener('message', onMsg); reject(new Error('shutdown timeout')); }, timeoutMs);
      const onMsg = (msg: WorkerResponse) => {
        if (msg?.type === 'response' && msg.requestId === requestId) { clearTimeout(timer); w.removeListener('message', onMsg); resolve(msg.data); }
      };
      w.on('message', onMsg);
      w.postMessage({ type: 'request', requestId, op, payload });
    });
  }

  close(): Promise<void> { return this.stop(false); }

  isRunning(): boolean { return Boolean(this.worker); }
}
