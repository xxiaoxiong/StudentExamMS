import path from 'node:path';
import { Worker } from 'node:worker_threads';
import crypto from 'node:crypto';
import { AppError, ERROR_CODES, type ErrorCode } from '../shared/contracts/common';
import type { ParserWorkerRequest, ParserWorkerResponse } from '../shared/protocols/worker';
import type { ParserClient } from './application/context';

/**
 * Runs every untrusted workbook parse in a fresh parser-worker thread with timeout and cancellation.
 * At most one heavy parser worker runs at a time (SDD resource protection). Business DB is never passed to it.
 */
export class ThreadParserClient implements ParserClient {
  private bundlePath: string;
  private queue: Promise<unknown> = Promise.resolve();
  private activeWorker: Worker | null = null;
  private closed = false;

  constructor(options?: { bundlePath?: string }) {
    this.bundlePath = options?.bundlePath || process.env.STUDYTRACK_PARSER_BUNDLE || path.join(__dirname, 'parser-worker.js');
  }

  async call<T = unknown>(
    op: string,
    payload: Record<string, unknown>,
    options?: { timeoutMs?: number; signal?: AbortSignal }
  ): Promise<T> {
    if (this.closed) throw new AppError('IO_ERROR', '解析服务已关闭');
    if (options?.signal?.aborted) throw new AppError('CANCELLED', '解析任务已取消');
    const timeoutMs = Math.max(1000, Math.min(options?.timeoutMs ?? 60_000, 120_000));
    const run = this.queue.then(() => this.runIsolated(op, payload, timeoutMs, options?.signal));
    this.queue = run.then(() => undefined, () => undefined);
    return run as Promise<T>;
  }

  private runIsolated(op: string, payload: Record<string, unknown>, timeoutMs: number, signal?: AbortSignal): Promise<unknown> {
    return new Promise<unknown>((resolve, reject) => {
      if (signal?.aborted) {
        reject(new AppError('CANCELLED', '解析任务已取消'));
        return;
      }
      const requestId = crypto.randomUUID();
      let worker: Worker;
      try {
        worker = new Worker(this.bundlePath, { name: 'study-track-parser' });
      } catch (err) {
        reject(new AppError('IO_ERROR', '无法启动解析工作线程，已有数据未受影响', { cause: err }));
        return;
      }
      this.activeWorker = worker;
      let settled = false;
      const cleanups: Array<() => void> = [];

      const finish = (fn: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        for (const c of cleanups) { try { c(); } catch { /* ignore */ } }
        if (this.activeWorker === worker) this.activeWorker = null;
        void worker.terminate().catch(() => undefined);
        fn();
      };

      const timer = setTimeout(() => {
        finish(() => reject(new AppError('LIMIT_EXCEEDED', `文件解析超过 ${Math.round(timeoutMs / 1000)} 秒时限，已终止解析进程，已有数据未受影响`, { retryable: true })));
      }, timeoutMs);
      timer.unref?.();

      const onAbort = () => {
        finish(() => reject(new AppError('CANCELLED', '解析任务已取消，已终止解析进程')));
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      cleanups.push(() => signal?.removeEventListener('abort', onAbort));

      worker.on('message', (msg: ParserWorkerResponse) => {
        if (!msg || msg.type !== 'parserResponse' || msg.requestId !== requestId) return;
        if (msg.ok) {
          finish(() => resolve(msg.data));
        } else {
          const rawCode = msg.error?.code || 'CORRUPT_FILE';
          const code: ErrorCode = (ERROR_CODES as readonly string[]).includes(rawCode) ? (rawCode as ErrorCode) : 'CORRUPT_FILE';
          const msgText = (msg.error?.message || '文件解析失败').replace(/[A-Za-z]:\\[^\s"']+/g, '[文件]').slice(0, 240);
          finish(() => reject(new AppError(code, msgText, { retryable: false })));
        }
      });

      worker.on('error', () => {
        finish(() => reject(new AppError('CORRUPT_FILE', '文件解析进程异常退出，已保护原数据不变')));
      });

      worker.on('exit', (code) => {
        if (!settled) {
          finish(() => reject(new AppError(code === 0 ? 'IO_ERROR' : 'CORRUPT_FILE', '解析工作线程提前结束，未产生结果')));
        }
      });

      const req: ParserWorkerRequest = {
        type: 'parserRequest',
        requestId,
        op: (['readWorkbook', 'parseWorkbook', 'inspectWorkbook'].includes(op) ? op : op) as ParserWorkerRequest['op'],
        payload
      };
      worker.postMessage(req);
    });
  }

  async close(): Promise<void> {
    this.closed = true;
    const active = this.activeWorker;
    this.activeWorker = null;
    if (active) await active.terminate().catch(() => undefined);
  }
}
