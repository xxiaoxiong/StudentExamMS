import type { DatabaseManager } from '../database/connection';
import type { RevisionQueryCache } from '../database/revision';
import type { JobEvent } from '../../shared/protocols/worker';

export interface ParserClient {
  call<T = unknown>(op: 'inspectWorkbook' | 'readWorkbook' | 'parseWorkbook' | string, payload: Record<string, unknown>, options?: { timeoutMs?: number; signal?: AbortSignal }): Promise<T>;
}

export interface ServiceContext {
  dbm: DatabaseManager;
  workspaceDir: string;
  cache: RevisionQueryCache;
  parser?: ParserClient;
  emitProgress?: (event: JobEvent & Record<string, unknown>) => void;
  emitRevision?: (dataRevision: number, reason?: string) => void;
  onAfterMutation?: (dataRevision: number, reason?: string) => void;
}

export function notifyMutation(ctx: ServiceContext, dataRevision: number, reason?: string): void {
  ctx.cache.clear();
  ctx.emitRevision?.(dataRevision, reason);
  ctx.onAfterMutation?.(dataRevision, reason);
}
