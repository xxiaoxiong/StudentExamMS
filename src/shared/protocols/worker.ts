import type { ErrorCode } from '../contracts/common';

export interface WorkerRequest {
  type: 'request';
  requestId: string;
  op: string;
  payload?: unknown;
}

export interface WorkerResponse {
  type: 'response';
  requestId: string;
  ok: boolean;
  data?: unknown;
  error?: { code: ErrorCode; message: string; retryable: boolean; details?: Record<string, string | number | boolean> };
  dataRevision?: number;
}

export interface WorkerEventMessage {
  type: 'event';
  event: 'progress' | 'revision' | 'log';
  payload: Record<string, unknown>;
}

export type WorkerMessage = WorkerResponse | WorkerEventMessage;

export interface JobEvent {
  jobId: string;
  seq: number;
  state: string;
  processed?: number;
  total?: number;
  message: string;
  issueCount?: number;
  terminal: boolean;
}

export interface ParserWorkerRequest {
  type: 'parserRequest';
  requestId: string;
  op: 'readWorkbook' | 'parseWorkbook' | 'inspectWorkbook';
  payload: Record<string, unknown>;
}

export interface ParserWorkerResponse {
  type: 'parserResponse';
  requestId: string;
  ok: boolean;
  data?: unknown;
  error?: { code: string; message: string };
}
