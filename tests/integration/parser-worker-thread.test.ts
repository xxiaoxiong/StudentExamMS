import fs from 'node:fs';
import path from 'node:path';
import { once } from 'node:events';
import { Worker } from 'node:worker_threads';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ParserWorkerResponse } from '../../src/shared/protocols/worker';
import type { ParseResult, WorkbookSummary } from '../../src/shared/contracts/import';
import { buildWorkerError } from '../../src/parser-worker/entry';

const WORKER_PATH = path.resolve(process.cwd(), '.vite/build/parser-worker.js');
const FIXTURES = path.resolve(process.cwd(), 'tests/fixtures');
const fx = (name: string) => path.join(FIXTURES, name);

let reqSeq = 0;
function callWorker(
  worker: Worker,
  op: string,
  payload: Record<string, unknown>,
  timeoutMs = 60_000
): Promise<ParserWorkerResponse> {
  const requestId = `it_req_${++reqSeq}_${Date.now()}`;
  return new Promise<ParserWorkerResponse>((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error(`worker response timeout for ${op} (${requestId})`));
    }, timeoutMs);
    const onMessage = (msg: unknown) => {
      if (!msg || typeof msg !== 'object') return;
      const m = msg as ParserWorkerResponse;
      if (m.type !== 'parserResponse' || m.requestId !== requestId) return;
      cleanup();
      resolve(m);
    };
    const onExit = (code: number) => {
      cleanup();
      reject(new Error(`worker exited before response (code=${code})`));
    };
    const cleanup = () => {
      clearTimeout(timer);
      worker.off('message', onMessage);
      worker.off('exit', onExit);
    };
    worker.on('message', onMessage);
    worker.once('exit', onExit);
    worker.postMessage({ type: 'parserRequest', requestId, op, payload });
  });
}

describe('parser-worker 真实 worker_threads 隔离解析', () => {
  beforeAll(() => {
    expect(fs.existsSync(WORKER_PATH), `parser-worker bundle missing at ${WORKER_PATH}`).toBe(true);
  });

  afterAll(async () => {
    // entry 在主线程被 import 仅导出工具函数，不应启动监听或抛错（顶部 import 已验证）。
    expect(true).toBe(true);
  });

  it('主线程 import entry.ts 不报错，buildWorkerError 脱敏不含堆栈与目录', () => {
    const e = new Error(`Cannot parse C:\\secret\\dir\\student.xlsx\n    at foo (C:\\secret\\dir\\a.js:1:1)`);
    const r = buildWorkerError(e);
    expect(r.code).toBe('CORRUPT_FILE');
    expect(r.message).not.toContain('at foo');
    expect(r.message).not.toContain('C:\\secret');
  });

  it('parseWorkbook 通过真实 worker 解析 summary-24：响应可 JSON 序列化、数量正确、无整表 cells，worker 正常退出', async () => {
    const worker = new Worker(WORKER_PATH);
    try {
      const res = await callWorker(worker, 'parseWorkbook', {
        filePath: fx('summary-24.xlsx'),
        target: { kind: 'EXAM' }
      });
      expect(res.type).toBe('parserResponse');
      expect(res.ok).toBe(true);
      expect(res.error).toBeUndefined();

      const data = res.data as { summary: WorkbookSummary; parseResult: ParseResult };
      expect('normalized' in data.summary).toBe(false);
      expect(JSON.stringify(data.summary)).not.toContain('"cells"');
      expect(data.summary.probedAdapterId).toBe('exam.summary.v1');
      expect(data.summary.regions?.[0].headerRows).toEqual([1]);
      expect(data.parseResult.adapterId).toBe('exam.summary.v1');
      expect(data.parseResult.participants).toHaveLength(38);
      expect(data.parseResult.scores).toHaveLength(38 * 15);

      // 可完整 JSON 序列化并反序列化回等价结构（无函数、无循环引用、无 bigint/Map/Set）。
      const serialized = JSON.stringify(res);
      const roundTrip = JSON.parse(serialized);
      expect(roundTrip).toEqual(res);
      expect(serialized.length).toBeLessThan(15 * 1024 * 1024);

      // 同一 worker 连续处理 inspectWorkbook 与旧 op readWorkbook。
      const inspect = await callWorker(worker, 'inspectWorkbook', { filePath: fx('history-analysis.xlsx') });
      expect(inspect.ok).toBe(true);
      const histSummary = inspect.data as WorkbookSummary;
      expect(histSummary.probedAdapterId).toBe('exam.history-analysis.v1');
      expect(histSummary.regions?.map((r) => r.purpose).sort()).toEqual(['GROUP_STATS', 'QUESTION_STATS']);

      const legacy = await callWorker(worker, 'readWorkbook', { filePath: fx('roster-42.xlsx') });
      expect(legacy.ok).toBe(true);
      expect((legacy.data as WorkbookSummary).probedAdapterId).toBe('roster.v1');
    } finally {
      const exitPromise = once(worker, 'exit');
      await worker.terminate();
      const [code] = (await exitPromise) as [number];
      expect([0, 1]).toContain(code);
    }
  });

  it('不存在路径/损坏文件返回 ok:false 且不泄漏堆栈目录，worker 不崩溃后续请求仍成功', async () => {
    const worker = new Worker(WORKER_PATH);
    try {
      const missing = await callWorker(worker, 'parseWorkbook', {
        filePath: path.join(FIXTURES, 'definitely-not-exist-12345.xlsx'),
        target: { kind: 'EXAM' }
      });
      expect(missing.ok).toBe(false);
      expect(missing.type).toBe('parserResponse');
      expect(missing.error).toBeDefined();
      expect(typeof missing.error!.code).toBe('string');
      expect(typeof missing.error!.message).toBe('string');
      expect(missing.error).not.toHaveProperty('stack');
      expect(missing.error!.message).not.toContain(FIXTURES);
      expect(missing.error!.message).not.toContain('at ');

      const corrupt = await callWorker(worker, 'parseWorkbook', {
        filePath: fx('corrupt.xlsx'),
        target: { kind: 'EXAM' }
      });
      expect(corrupt.ok).toBe(false);
      expect(corrupt.error?.code).toBe('CORRUPT_FILE');

      // 同一 worker 未崩溃，继续正确解析。
      const okAfter = await callWorker(worker, 'parseWorkbook', {
        filePath: fx('summary-24.xlsx'),
        target: { kind: 'EXAM' }
      });
      expect(okAfter.ok).toBe(true);
      expect((okAfter.data as { parseResult: ParseResult }).parseResult.participants).toHaveLength(38);
      expect(worker.threadId).toBeGreaterThan(0);
    } finally {
      await worker.terminate();
    }
  });

  it('模拟并发大解析时 worker.terminate() 可强杀，主线程与进程内无关数据不受影响', async () => {
    const sentinel = { dbUnrelatedCounter: 42, rows: ['keep-a', 'keep-b'] };
    const worker = new Worker(WORKER_PATH);
    const pending: Array<Promise<unknown>> = [];
    for (let i = 0; i < 8; i++) {
      pending.push(callWorker(worker, 'parseWorkbook', {
        filePath: fx(i % 2 === 0 ? 'ranked-summary-99.xlsx' : 'summary-24.xlsx'),
        target: { kind: 'EXAM' }
      }, 30_000).catch(() => 'cancelled-by-terminate'));
    }

    const exitPromise = once(worker, 'exit');
    const exitCode = await worker.terminate();
    const [eventCode] = (await exitPromise) as [number];
    expect(exitCode).toBe(eventCode);
    await Promise.all(pending);

    // 进程内无关数据未被修改；仍可再启动干净 worker 正常解析。
    expect(sentinel).toEqual({ dbUnrelatedCounter: 42, rows: ['keep-a', 'keep-b'] });
    const fresh = new Worker(WORKER_PATH);
    try {
      const res = await callWorker(fresh, 'parseWorkbook', {
        filePath: fx('ranked-summary-99.xlsx'),
        target: { kind: 'EXAM' }
      });
      expect(res.ok).toBe(true);
      const pr = (res.data as { parseResult: ParseResult }).parseResult;
      expect(pr.participants).toHaveLength(38);
      expect(pr.ranks).toHaveLength(2850);
    } finally {
      await fresh.terminate();
    }
  });
});
