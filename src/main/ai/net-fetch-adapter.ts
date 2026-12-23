import { AppError } from '../../shared/contracts/common';

interface ElectronNetLike {
  fetch(input: string, init?: RequestInit): Promise<Response>;
}
export type { ElectronNetLike };

/**
 * Adapts an Electron `session` object's `fetch` method (Chromium network stack) for AI provider HTTP calls.
 * Pass `session.fromPartition('ai-egress').fetch` (NOT defaultSession.net.fetch): defaultSession intentionally
 * blocks non-file URLs via webRequest for renderer isolation, whereas the dedicated in-memory ai-egress session
 * is used solely by Main's policy-gated AIManager and still honors Windows system proxy / PAC / TLS roots.
 * provider.ts enforces HTTPS-only origins (or explicit local HTTP opt-in), origin pinning, and redirect:'error'.
 */
export function createElectronNetFetch(netImpl: ElectronNetLike): typeof fetch {
  return (async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    try {
      // Dynamic lookup keeps method binding on netImpl while allowing runtime session instrumentation.
      return await netImpl.fetch(input as string, init);
    } catch (err) {
      const e = err as { code?: string; message?: string; cause?: { code?: string; message?: string } };
      const code = String(e?.code || e?.cause?.code || '');
      const msg = `${e?.message || ''} ${e?.cause?.message || ''}`;
      if (/ERR_UNEXPECTED_REDIRECT|ERR_REDIRECT|UNEXPECTED_REDIRECT/i.test(code) || /redirect/i.test(msg)) {
        throw new AppError('MODEL_PROTOCOL_ERROR', '模型服务返回了重定向，已按安全策略拒绝跟随', {
          details: { reason: 'redirect-rejected' }
        });
      }
      throw err;
    }
  }) as typeof fetch;
}
