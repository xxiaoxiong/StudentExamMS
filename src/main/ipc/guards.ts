import type { IpcMainInvokeEvent } from 'electron';
import { z } from 'zod';
import { AppError, toFailure, type Result } from '../../shared/contracts/common';

export interface SenderPolicy {
  expectedWebContentsId: number;
  isPackaged: boolean;
  devServerUrl?: string | null;
}

export function isTrustedFrameUrl(url: string, policy: Pick<SenderPolicy, 'isPackaged' | 'devServerUrl'>): boolean {
  try {
    const u = new URL(url);
    if (u.protocol === 'file:') {
      // Production must load local packaged file resources; dev may also use file for preview.
      return true;
    }
    if (!policy.isPackaged && policy.devServerUrl) {
      const dev = new URL(policy.devServerUrl);
      return u.origin === dev.origin;
    }
    return false;
  } catch {
    return false;
  }
}

/**
 * Verify IPC sender: only the app's BrowserWindow webContents, its main frame, trusted origin,
 * bounded payload size, and (when app lock enabled) an unlocked session for non-auth channels.
 */
export function assertTrustedSender(
  event: Pick<IpcMainInvokeEvent, 'sender' | 'senderFrame'>,
  policy: SenderPolicy & { isUnlocked?: boolean; bypassLock?: boolean }
): void {
  if (!event.sender || event.sender.id !== policy.expectedWebContentsId) {
    throw new AppError('NOT_AUTHORIZED', 'IPC 来源窗口未获授权');
  }
  if (!event.senderFrame) throw new AppError('NOT_AUTHORIZED', '缺少有效的 frame 来源信息');
  // Only main frame allowed: compare routingId/url with main frame or check senderFrame === mainFrame in caller.
  const sender = event.sender as unknown as { mainFrame?: unknown };
  if (sender.mainFrame && event.senderFrame !== sender.mainFrame) {
    throw new AppError('NOT_AUTHORIZED', '拒绝子框架或 iframe 调用受保护接口');
  }
  const url = (event.senderFrame as unknown as { url?: string }).url || '';
  if (!isTrustedFrameUrl(url, policy)) {
    throw new AppError('NOT_AUTHORIZED', 'IPC 来源 origin 不可信');
  }
  if (policy.isUnlocked === false && !policy.bypassLock) {
    throw new AppError('NOT_AUTHORIZED', '应用已锁定，请先输入访问口令解锁');
  }
}

const MAX_IPC_JSON_BYTES = 4 * 1024 * 1024;

export function validateIpcPayload<S extends z.ZodTypeAny>(schema: S, raw: unknown): z.infer<S> {
  let size = 0;
  try { size = Buffer.byteLength(JSON.stringify(raw ?? {}), 'utf8'); } catch { throw new AppError('INVALID_ARGUMENT', '请求参数无法序列化'); }
  if (size > MAX_IPC_JSON_BYTES) throw new AppError('LIMIT_EXCEEDED', '单次请求数据体积过大（上限 4MB）');

  // Block prototype pollution keys anywhere in untrusted payload.
  const stack: unknown[] = [raw];
  let nodes = 0;
  while (stack.length) {
    const cur = stack.pop();
    nodes++;
    if (nodes > 250000) throw new AppError('LIMIT_EXCEEDED', '请求结构过于复杂');
    if (!cur || typeof cur !== 'object') continue;
    for (const k of Object.keys(cur)) {
      if (k === '__proto__' || k === 'prototype' || k === 'constructor') throw new AppError('INVALID_ARGUMENT', '请求包含不允许的特殊字段');
      const v = (cur as Record<string, unknown>)[k];
      if (v && typeof v === 'object') stack.push(v);
    }
  }

  const parsed = schema.safeParse(raw ?? {});
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    const pathText = first?.path?.length ? `${first.path.join('.')}: ` : '';
    throw new AppError('INVALID_ARGUMENT', `参数校验失败：${pathText}${first?.message || '格式不正确'}`.slice(0, 240));
  }
  return parsed.data;
}

export async function runIpcGuarded<T>(fn: () => Promise<T> | T, requestId: string): Promise<Result<T>> {
  try {
    const data = await fn();
    return { ok: true, data, requestId };
  } catch (err) {
    return toFailure(err, requestId);
  }
}
