import path from 'node:path';
import { isMainThread, parentPort } from 'node:worker_threads';
import { AppError, ERROR_CODES } from '../shared/contracts/common';
import type { ParserWorkerResponse } from '../shared/protocols/worker';
import { handleParserRequest } from './api';

const ERROR_CODE_SET = new Set<string>(ERROR_CODES as readonly string[]);

function sanitizeErrorMessage(rawMessage: string, _displayName?: string): string {
  // First physical line only: never carry embedded stack frames across lines.
  let msg = String(rawMessage || '').split(/\r?\n/)[0].replace(/\s+at\s+\S.*$/, '').trim();
  if (!msg) return '';
  msg = msg
    .replace(/[A-Za-z]:\\[^\s，。；:："']+/g, (m) => path.basename(m))
    .replace(/\\\\[^\s，。；:："']+/g, '[路径已隐藏]')
    .replace(/(?:\/[\w.-]+)+\/?/g, (m) => (m.includes('.') || m.split('/').length > 2 ? `/${path.basename(m)}` : m));
  if (!msg) return '文件解析失败，文件可能损坏或格式不受支持';
  return msg.length > 240 ? `${msg.slice(0, 237)}...` : msg;
}

export function buildWorkerError(err: unknown, displayName?: string): { code: string; message: string } {
  if (err instanceof AppError) {
    return {
      code: err.code || 'CORRUPT_FILE',
      message: sanitizeErrorMessage(err.message, displayName) || '文件解析失败，文件可能损坏或格式不受支持'
    };
  }
  const codeCandidate = err && typeof err === 'object' && 'code' in err ? String((err as { code?: unknown }).code) : '';
  if (codeCandidate && ERROR_CODE_SET.has(codeCandidate) && err instanceof Error) {
    return { code: codeCandidate, message: sanitizeErrorMessage(err.message, displayName) || '处理失败' };
  }
  // Never echo raw non-AppError parser/library messages (may contain stack snippets or source contents).
  return { code: 'CORRUPT_FILE', message: '文件解析失败，文件可能已损坏、已加密或格式不受支持' };
}

if (!isMainThread && parentPort) {
  const cancelled = new Set<string>();
  const port = parentPort;

  port.on('message', async (raw: unknown) => {
    if (!raw || typeof raw !== 'object') return;
    const msg = raw as Record<string, unknown>;

    if (msg.type === 'cancel' || msg.type === 'parserCancel') {
      if (typeof msg.requestId === 'string') cancelled.add(msg.requestId);
      return;
    }

    if (msg.type !== 'parserRequest' && msg.type !== 'request') return;
    if (typeof msg.requestId !== 'string' || typeof msg.op !== 'string') return;

    const requestId = msg.requestId;
    const op = msg.op;
    const payload = (msg.payload && typeof msg.payload === 'object' ? msg.payload : {}) as Record<string, unknown>;
    const displayName = typeof payload.fileName === 'string' && payload.fileName
      ? path.basename(payload.fileName)
      : typeof payload.filePath === 'string'
        ? path.basename(payload.filePath)
        : undefined;

    if (cancelled.has(requestId)) {
      cancelled.delete(requestId);
      const res: ParserWorkerResponse = { type: 'parserResponse', requestId, ok: false, error: { code: 'CANCELLED', message: '解析任务已取消' } };
      port.postMessage(res);
      return;
    }

    try {
      const data = await handleParserRequest(op, payload);
      if (cancelled.has(requestId)) {
        cancelled.delete(requestId);
        const res: ParserWorkerResponse = { type: 'parserResponse', requestId, ok: false, error: { code: 'CANCELLED', message: '解析任务已取消' } };
        port.postMessage(res);
        return;
      }
      const res: ParserWorkerResponse = { type: 'parserResponse', requestId, ok: true, data };
      port.postMessage(res);
    } catch (err) {
      cancelled.delete(requestId);
      const res: ParserWorkerResponse = {
        type: 'parserResponse',
        requestId,
        ok: false,
        error: buildWorkerError(err, displayName)
      };
      port.postMessage(res);
    }
  });
}
