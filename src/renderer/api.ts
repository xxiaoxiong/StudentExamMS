export { friendlyError } from './utils/format';

export class ApiClientError extends Error {
  readonly code: string;
  readonly retryable: boolean;
  readonly details?: Record<string, unknown>;
  constructor(message: string, code = 'IO_ERROR', retryable = false, details?: Record<string, unknown>) {
    super(message);
    this.name = 'ApiClientError';
    this.code = code;
    this.retryable = retryable;
    this.details = details;
  }
}

/** Unwrap standard Main Result<T> envelope into data or throw typed ApiClientError. */
export function unwrap<T = any>(res: any): T {
  if (res && typeof res === 'object' && typeof res.ok === 'boolean' && 'requestId' in res) {
    if (res.ok) return res.data as T;
    const e = res.error || {};
    throw new ApiClientError(String(e.message || '操作失败'), String(e.code || 'IO_ERROR'), Boolean(e.retryable), e.details);
  }
  // Convenience for UI unit tests passing plain data objects.
  return res as T;
}

export async function callApi<T = any>(fn: () => Promise<any>): Promise<T> {
  try {
    return unwrap<T>(await fn());
  } catch (err) {
    if (err instanceof ApiClientError) throw err;
    throw new ApiClientError(err instanceof Error ? err.message : String(err), 'IO_ERROR');
  }
}

export function getApi() {
  if (typeof window === 'undefined' || !window.studyAPI) throw new Error('桌面桥接接口未就绪');
  return window.studyAPI;
}

/** Fetch the latest committed workspace dataRevision to pass in WriteGuard.expectedRevision. */
export async function getFreshRevision(): Promise<number> {
  const s = await callApi<{ dataRevision: number }>(() => window.studyAPI.system.getStorageSummary());
  return Number(s.dataRevision);
}

export function newWriteGuard(reason?: string): Promise<{ expectedRevision: number; reason?: string }> {
  return getFreshRevision().then((expectedRevision) => reason ? { expectedRevision, reason } : { expectedRevision });
}
