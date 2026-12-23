import http from 'node:http';
import { describe, expect, it, vi } from 'vitest';
import { createElectronNetFetch } from '../../src/main/ai/net-fetch-adapter';
import { requestChatCompletion, testConnection } from '../../src/main/ai/provider';
import type { ModelProfile } from '../../src/shared/contracts/ai';

function baseProfile(overrides: Partial<ModelProfile> = {}): ModelProfile {
  return {
    id: 'p1',
    name: '测试模型',
    baseUrl: 'https://example.com/v1',
    model: 'test-model',
    serviceMode: 'EXTERNAL',
    enabled: true,
    allowTools: true,
    useStreaming: false,
    timeoutMs: 5000,
    maxOutputTokens: 512,
    egressPolicyId: 'default',
    hasCredential: false,
    credentialMasked: null,
    credentialStorage: 'NONE',
    ...overrides
  };
}

describe('Electron net.fetch system-proxy adapter', () => {
  it('delegates with bound netImpl receiver and preserves request arguments, resolving fetch dynamically', async () => {
    const calls: Array<{ input: string; init?: RequestInit }> = [];
    const fakeNet = {
      tag: 'electron-net',
      async fetch(this: unknown, input: string, init?: RequestInit) {
        expect(this).toBe(fakeNet);
        calls.push({ input, init });
        return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { 'content-type': 'application/json' } });
      }
    };
    const f = createElectronNetFetch(fakeNet);
    const res = await f('https://example.com/v1/chat/completions', { method: 'POST', body: '{"a":1}', redirect: 'error' });
    expect(res.status).toBe(200);
    expect(calls).toHaveLength(1);
    expect(calls[0].input).toBe('https://example.com/v1/chat/completions');
    expect(calls[0].init?.redirect).toBe('error');

    // Runtime instrumentation on session instance is observed by subsequent adapter calls.
    fakeNet.fetch = async function (this: unknown, input: string) {
      expect(this).toBe(fakeNet);
      calls.push({ input });
      return new Response('instrumented', { status: 200 });
    };
    const res2 = await f('https://example.com/v1/chat/completions');
    expect(await res2.text()).toBe('instrumented');
    expect(calls).toHaveLength(2);
  });

  it('maps Electron redirect rejection errors to security MODEL_PROTOCOL_ERROR (not generic IO_ERROR)', async () => {
    const fakeNet = {
      fetch: vi.fn(async () => {
        throw new Error('net::ERR_UNEXPECTED_REDIRECT');
      })
    };
    const f = createElectronNetFetch(fakeNet);
    await expect(f('https://example.com/v1/chat/completions')).rejects.toMatchObject({
      code: 'MODEL_PROTOCOL_ERROR',
      message: expect.stringContaining('重定向')
    });

    const prof = baseProfile();
    await expect(requestChatCompletion(prof, { messages: [{ role: 'user', content: 'ping' }] }, {
      fetchImpl: f,
      apiKey: 'sk-' + 'testsecret1234567890'
    })).rejects.toMatchObject({ code: 'MODEL_PROTOCOL_ERROR' });
  });

  it('rethrows non-redirect network errors unchanged so provider maps them to IO_ERROR', async () => {
    const raw = new Error('net::ERR_NAME_NOT_RESOLVED');
    const fakeNet = { fetch: vi.fn(async () => { throw raw; }) };
    const f = createElectronNetFetch(fakeNet);
    await expect(f('https://example.com/')).rejects.toBe(raw);
    await expect(requestChatCompletion(baseProfile(), { messages: [{ role: 'user', content: 'ping' }] }, {
      fetchImpl: f,
      apiKey: 'sk-' + 'testsecret1234567890'
    })).rejects.toMatchObject({ code: 'IO_ERROR' });
  });

  it('testConnection reports toolsSupported=false when model ignores tools and replies plain text, still 1 HTTP call', async () => {
    let hits = 0;
    const server = http.createServer((_req, res) => {
      hits++;
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'pong' }, finish_reason: 'stop' }] }));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const port = (server.address() as { port: number }).port;
    try {
      const r = await testConnection(baseProfile({ baseUrl: `http://127.0.0.1:${port}/v1`, allowLocalHttp: true }), { apiKey: 'sk-' + 'x'.repeat(20) });
      expect(r.ok).toBe(true);
      expect(r.toolsSupported).toBe(false);
      expect(r.jsonSupported).toBe(true);
      expect(r.streamSupported).toBeUndefined();
      expect(hits).toBe(1);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
