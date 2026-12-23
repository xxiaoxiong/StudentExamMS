import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AppError } from '@shared/contracts/common';
import type { ModelProfile } from '@shared/contracts/ai';
import { AIManager } from '@main/ai/index';
import { normalizeBaseUrl, normalizeChatEndpoint } from '@main/ai/url';
import { requestChatCompletion } from '@main/ai/provider';
import type { AiServiceBridge, CredentialProtector } from '@main/ai/types';

const tempDirs: string[] = [];

function makeTempDir(prefix = 'ai-prof-test-'): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length) {
    const dir = tempDirs.pop()!;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore cleanup errors
    }
  }
});

function fakeProtector(available = true): CredentialProtector {
  return {
    isAvailable: () => available,
    async encrypt(plain: string) {
      return 'ENC:' + Buffer.from(plain, 'utf8').toString('base64');
    },
    async decrypt(cipher: string) {
      if (!cipher.startsWith('ENC:')) throw new Error('not a protected payload');
      return Buffer.from(cipher.slice(4), 'base64').toString('utf8');
    }
  };
}

function stubBridge(): AiServiceBridge {
  return {
    getDataRevision: async () => 1,
    toolQuery: async () => {
      throw new Error('toolQuery must not be called in profile tests');
    }
  } as unknown as AiServiceBridge;
}

function makeManager(overrides: Partial<ConstructorParameters<typeof AIManager>[0]> = {}) {
  const root = makeTempDir();
  return new AIManager({
    configDir: path.join(root, 'config'),
    secureDir: path.join(root, 'secure'),
    protector: fakeProtector(true),
    bridge: stubBridge(),
    getWorkspaceId: () => 'ws-1',
    onEvent: () => {},
    ...overrides
  });
}

interface TestServer {
  origin: string;
  port: number;
  received: Array<{ url: string; headers: http.IncomingHttpHeaders; body: string }>;
  close: () => Promise<void>;
}

async function startLocalServer(
  handler: (req: http.IncomingMessage, res: http.ServerResponse, body: string) => void
): Promise<TestServer> {
  const received: TestServer['received'] = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (c) => {
      body += c;
    });
    req.on('end', () => {
      received.push({ url: req.url || '', headers: req.headers, body });
      handler(req, res, body);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('server address failed');
  return {
    origin: `http://127.0.0.1:${address.port}`,
    port: address.port,
    received,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
        (server as any).closeAllConnections?.();
      })
  };
}

function baseProfile(baseUrl: string, extra: Partial<ModelProfile> = {}): ModelProfile {
  return {
    id: 'prof-1',
    name: '测试模型',
    baseUrl,
    model: 'test-model',
    serviceMode: 'EXTERNAL',
    enabled: true,
    allowTools: false,
    useStreaming: false,
    timeoutMs: 3000,
    maxOutputTokens: 512,
    egressPolicyId: 'p',
    allowLocalHttp: true,
    hasCredential: false,
    credentialMasked: null,
    credentialStorage: 'NONE',
    ...extra
  };
}

describe('URL normalization and TLS/local HTTP rules', () => {
  it('normalizes /v1 without duplication, custom paths, bare origins and full chat endpoints', () => {
    expect(normalizeBaseUrl('https://api.example.com/v1')).toBe('https://api.example.com/v1/chat/completions');
    expect(normalizeBaseUrl('https://api.example.com/V1/')).toBe('https://api.example.com/V1/chat/completions');
    expect(normalizeBaseUrl('https://api.example.com/v1/chat/completions')).toBe('https://api.example.com/v1/chat/completions');
    expect(normalizeBaseUrl('https://api.example.com/chat/completions/')).toBe('https://api.example.com/chat/completions');
    expect(normalizeBaseUrl('https://api.example.com')).toBe('https://api.example.com/v1/chat/completions');
    expect(normalizeBaseUrl('https://api.example.com/')).toBe('https://api.example.com/v1/chat/completions');
    expect(normalizeBaseUrl('https://open.bigmodel.cn/api/paas/v4')).toBe('https://open.bigmodel.cn/api/paas/v4/chat/completions');
    expect(normalizeBaseUrl('https://api.example.com/api/paas/v4/')).toBe('https://api.example.com/api/paas/v4/chat/completions');
    expect(normalizeChatEndpoint).toBe(normalizeBaseUrl);
  });

  it('rejects embedded userinfo, key/token query params and fragments', () => {
    for (const bad of [
      'https://user:pass@api.example.com/v1',
      'https://user@api.example.com/v1',
      'https://api.example.com/v1?api_key=abc',
      'https://api.example.com/v1?key=abc',
      'https://api.example.com/v1?apikey=abc',
      'https://api.example.com/v1?token=abc',
      'https://api.example.com/v1#section'
    ]) {
      expect(() => normalizeBaseUrl(bad)).toThrowError(AppError);
      try {
        normalizeBaseUrl(bad);
      } catch (e) {
        expect((e as AppError).code).toBe('INVALID_ARGUMENT');
      }
    }
  });

  it('allows http only for local/intranet hosts when allowLocalHttp===true', () => {
    expect(() => normalizeBaseUrl('http://api.public.com/v1', { allowLocalHttp: true })).toThrowError(AppError);
    expect(() => normalizeBaseUrl('http://127.0.0.1:11434/v1')).toThrowError(AppError);
    expect(() => normalizeBaseUrl('http://127.0.0.1:11434/v1', { allowLocalHttp: false })).toThrowError(AppError);
    expect(() => normalizeBaseUrl('http://172.15.1.2/v1', { allowLocalHttp: true })).toThrowError(AppError);
    expect(() => normalizeBaseUrl('http://172.32.1.2/v1', { allowLocalHttp: true })).toThrowError(AppError);

    expect(normalizeBaseUrl('http://localhost:11434/v1', { allowLocalHttp: true })).toBe('http://localhost:11434/v1/chat/completions');
    expect(normalizeBaseUrl('http://127.0.0.1:8080/v1', { allowLocalHttp: true })).toBe('http://127.0.0.1:8080/v1/chat/completions');
    expect(normalizeBaseUrl('http://10.0.1.5/v1', { allowLocalHttp: true })).toBe('http://10.0.1.5/v1/chat/completions');
    expect(normalizeBaseUrl('http://192.168.1.10:8000', { allowLocalHttp: true })).toBe('http://192.168.1.10:8000/v1/chat/completions');
    expect(normalizeBaseUrl('http://172.16.0.2/v1', { allowLocalHttp: true })).toBe('http://172.16.0.2/v1/chat/completions');
    expect(normalizeBaseUrl('http://172.31.255.1/v1', { allowLocalHttp: true })).toBe('http://172.31.255.1/v1/chat/completions');
    expect(normalizeBaseUrl('http://[::1]:11434/v1', { allowLocalHttp: true })).toBe('http://[::1]:11434/v1/chat/completions');
  });
});

describe('Profile storage, credential protection and session-only fallback', () => {
  it('never writes plaintext apiKey to profile JSON or credential files; masks UI fields', async () => {
    const plainKey = 'sk-super-secret-key-12345';
    const protector = fakeProtector(true);
    const root = makeTempDir();
    const configDir = path.join(root, 'config');
    const secureDir = path.join(root, 'secure');
    const ai = new AIManager({
      configDir,
      secureDir,
      protector,
      bridge: stubBridge(),
      getWorkspaceId: () => 'ws-1',
      onEvent: () => {}
    });
    await ai.initialize();

    const saved = await ai.saveProfile({
      profile: {
        name: '我的外部模型',
        model: 'model-x',
        baseUrl: 'https://api.example.com/v1',
        serviceMode: 'EXTERNAL',
        timeoutMs: 200,
        maxOutputTokens: 1024
      },
      apiKey: plainKey
    });

    expect(saved.credentialMasked).toBe('••••••••');
    expect(saved.hasCredential).toBe(true);
    expect(saved.credentialStorage).toBe('DPAPI');
    expect(JSON.stringify(saved)).not.toContain(plainKey);

    const profileJson = fs.readFileSync(path.join(configDir, 'ai-profiles.json'), 'utf8');
    expect(profileJson).not.toContain(plainKey);
    expect(profileJson).not.toContain('"apiKey"');

    const credFile = path.join(secureDir, 'credentials', `${saved.id}.enc`);
    const credRaw = fs.readFileSync(credFile, 'utf8');
    expect(credRaw.startsWith('ENC:')).toBe(true);
    expect(credRaw).not.toContain(plainKey);

    // Second instance with same protector decrypts from .enc and uses it in real request headers.
    const server = await startLocalServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'pong' } }] }));
    });
    try {
      const ai2 = new AIManager({
        configDir,
        secureDir,
        protector,
        bridge: stubBridge(),
        getWorkspaceId: () => 'ws-1',
        onEvent: () => {}
      });
      await ai2.initialize();
      const listed = ai2.listProfiles().find((p) => p.id === saved.id)!;
      expect(listed.hasCredential).toBe(true);
      expect(listed.credentialMasked).toBe('••••••••');
      const updated = await ai2.saveProfile({ profile: { id: saved.id, baseUrl: `${server.origin}/v1`, allowLocalHttp: true } });
      expect(updated.hasCredential).toBe(true);
      const res = await requestChatCompletion(
        { ...updated, serviceMode: 'LOCAL_APPROVED' },
        { messages: [{ role: 'user', content: 'ping' }] },
        { apiKey: await (ai2 as any).profileStore.getApiKey(saved.id) }
      );
      expect(res.content).toBe('pong');
      expect(server.received[0].headers.authorization).toBe(`Bearer ${plainKey}`);
      expect(server.received[0].body).not.toContain(plainKey);
    } finally {
      await server.close();
    }
  });

  it('uses SESSION_ONLY when persistCredential=false or protector unavailable; new instance loses key', async () => {
    for (const scenario of ['persistFalse', 'protectorUnavailable'] as const) {
      const plainKey = 'sk-session-only-key-777777';
      const root = makeTempDir();
      const configDir = path.join(root, 'config');
      const secureDir = path.join(root, 'secure');
      const prot = fakeProtector(scenario === 'protectorUnavailable' ? false : true);
      const ai = new AIManager({
        configDir,
        secureDir,
        protector: prot,
        bridge: stubBridge(),
        getWorkspaceId: () => 'ws-1',
        onEvent: () => {}
      });
      await ai.initialize();
      const saved = await ai.saveProfile({
        profile: {
          name: '会话密钥模型',
          model: 'm',
          baseUrl: 'https://api.example.com/v1',
          serviceMode: 'EXTERNAL'
        },
        apiKey: plainKey,
        ...(scenario === 'persistFalse' ? { persistCredential: false } : {})
      });
      expect(saved.credentialStorage).toBe('SESSION_ONLY');
      expect(saved.hasCredential).toBe(true);
      expect(saved.credentialMasked).toBe('••••••••');
      expect(fs.existsSync(path.join(secureDir, 'credentials', `${saved.id}.enc`))).toBe(false);

      // Same instance can still use session key via testProfile / internal getApiKey.
      const ai2 = new AIManager({
        configDir,
        secureDir,
        protector: fakeProtector(true),
        bridge: stubBridge(),
        getWorkspaceId: () => 'ws-1',
        onEvent: () => {}
      });
      await ai2.initialize();
      const afterRestart = ai2.listProfiles().find((p) => p.id === saved.id)!;
      expect(afterRestart.hasCredential).toBe(false);
      expect(afterRestart.credentialMasked).toBeNull();
    }
  });

  it('validates profile fields, protects local-deterministic id and deletes config + credentials', async () => {
    const ai = makeManager();
    await ai.initialize();
    const profiles = ai.listProfiles();
    expect(profiles[profiles.length - 1].id).toBe('local-deterministic');
    expect(profiles[profiles.length - 1].name).toBe('本地确定性助手（离线规则·真实数据查询）');

    await expect(
      ai.saveProfile({ profile: { id: 'local-deterministic', name: 'hack', model: 'm', baseUrl: 'https://a.com' } })
    ).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(
      ai.saveProfile({ profile: { id: '../evil', name: 'hack', model: 'm', baseUrl: 'https://a.com' } })
    ).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });

    const base = { name: '边界模型', model: 'm', baseUrl: 'https://api.example.com/v1', serviceMode: 'EXTERNAL' as const };
    await expect(ai.saveProfile({ profile: { ...base, timeoutMs: 99 } })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(ai.saveProfile({ profile: { ...base, maxOutputTokens: 32 } })).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(
      ai.saveProfile({ profile: { ...base, serviceMode: 'PUBLIC' as ModelProfile['serviceMode'] } })
    ).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    const ok = await ai.saveProfile({ profile: { ...base, timeoutMs: 200, maxOutputTokens: 64 }, apiKey: 'sk-del-test-123456' });
    expect(ok.timeoutMs).toBe(200);
    expect(ok.maxOutputTokens).toBe(64);

    const dirs = (ai as any).profileStore.credPath(ok.id) as string;
    expect(fs.existsSync(dirs)).toBe(true);
    const del = await ai.deleteProfile(ok.id);
    expect(del.deleted).toBe(true);
    expect(fs.existsSync(dirs)).toBe(false);
    expect(ai.listProfiles().some((p) => p.id === ok.id)).toBe(false);
  });
});

describe('testProfile capability probing against local HTTP server', () => {
  it('sends only fixed ping + harmless capability_ping tool, succeeds then fails cleanly when server closes', async () => {
    const server = await startLocalServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          choices: [
            {
              message: {
                role: 'assistant',
                content: '',
                tool_calls: [
                  { id: 'call_ping', type: 'function', function: { name: 'capability_ping', arguments: '{"ok":true}' } }
                ]
              },
              finish_reason: 'tool_calls'
            }
          ]
        })
      );
    });
    const ai = makeManager();
    await ai.initialize();
    try {
      const saved = await ai.saveProfile({
        profile: {
          name: '本地探测模型',
          model: 'local-ping-model',
          baseUrl: `${server.origin}/v1`,
          serviceMode: 'LOCAL_APPROVED',
          allowLocalHttp: true,
          allowTools: true,
          timeoutMs: 2000
        },
        apiKey: 'sk-' + 'probe-secret-key-987654'
      });

      const res = await ai.testProfile({ profileId: saved.id });
      expect(res.ok).toBe(true);
      expect(typeof res.latencyMs).toBe('number');
      expect(res.toolsSupported).toBe(true);
      expect(server.received.length).toBe(1);
      const reqBody = JSON.parse(server.received[0].body);
      expect(reqBody.messages.length).toBe(2);
      expect(reqBody.messages[1].role).toBe('user');
      expect(reqBody.messages[1].content).toContain('ping');
      expect(reqBody.max_tokens).toBeLessThanOrEqual(1024);
      expect(reqBody.tools).toHaveLength(1);
      expect(reqBody.tools[0].function.name).toBe('capability_ping');
      expect(reqBody.tools[0].function.parameters.additionalProperties).toBe(false);
      expect(server.received[0].body).not.toContain('sk-' + 'probe-secret-key-987654');
      expect(server.received[0].body).not.toContain('机密张三');
      expect(server.received[0].body).not.toContain('1101234567');
      expect(server.received[0].url).not.toContain('sk-probe');
      expect(server.received[0].headers.authorization).toBe('Bearer sk-probe-secret-key-987654');

      await server.close();
      const afterClose = await ai.testProfile({ profileId: saved.id });
      expect(afterClose.ok).toBe(false);
      expect(typeof afterClose.message).toBe('string');
      expect(afterClose.message.length).toBeGreaterThan(0);
      expect(afterClose.code).toBeTruthy();
    } finally {
      await server.close();
    }
  });

  it('redirect: error prevents 302/307 following to a second port and never forwards Authorization', async () => {
    const key = 'sk-redirect-' + 'secret-key-abcdef123';
    const serverB = await startLocalServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'leaked' } }] }));
    });
    for (const status of [302, 307]) {
      const serverA = await startLocalServer((_req, res) => {
        res.writeHead(status, { Location: `${serverB.origin}/v1/chat/completions` });
        res.end();
      });
      try {
        const profile = baseProfile(`${serverA.origin}/v1`, { allowTools: false });
        await expect(
          requestChatCompletion(profile, { messages: [{ role: 'user', content: 'ping' }] }, { apiKey: key })
        ).rejects.toBeInstanceOf(AppError);
        expect(serverA.received.length).toBe(1);
        expect(serverB.received.length).toBe(0);
      } finally {
        await serverA.close();
      }
    }
    await serverB.close();
  });

  it('maps HTTP 401/403/429/5xx/other statuses to friendly AppErrors without echoing secret body', async () => {
    const bodySecret = 'sk-live-secret-99999999';
    const server = await startLocalServer((req) => {
      if (req.url?.includes('/v1/chat/completions')) {
        const status = (req.headers['x-test-status'] as string) || '401';
        void status;
      }
    });
    await server.close();

    const makeServerWithStatus = (status: number) =>
      startLocalServer((_req, res) => {
        res.writeHead(status, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: `upstream failure with secret ${bodySecret}` }));
      });

    for (const [status, expectedCode, retryable] of [
      [401, 'MODEL_NOT_CONFIGURED', false],
      [403, 'MODEL_NOT_CONFIGURED', false],
      [429, 'MODEL_PROTOCOL_ERROR', true],
      [500, 'MODEL_PROTOCOL_ERROR', true],
      [503, 'MODEL_PROTOCOL_ERROR', true],
      [400, 'MODEL_PROTOCOL_ERROR', false]
    ] as const) {
      const srv = await makeServerWithStatus(status);
      try {
        const profile = baseProfile(`${srv.origin}/v1`);
        let caught: unknown;
        try {
          await requestChatCompletion(profile, { messages: [{ role: 'user', content: 'hi' }] }, { apiKey: 'sk-key-123456789012' });
        } catch (e) {
          caught = e;
        }
        expect(caught).toBeInstanceOf(AppError);
        const ae = caught as AppError;
        expect(ae.code).toBe(expectedCode);
        expect(ae.retryable).toBe(retryable);
        expect(ae.message).not.toContain(bodySecret);
        expect(ae.message).not.toContain('sk-live');
        expect(ae.message).toContain(String(status));
        if (status === 400) {
          expect(ae.message).toBe('模型服务拒绝了请求参数（HTTP 400）');
          expect(ae.details).toMatchObject({ httpStatus: 400 });
        }
      } finally {
        await srv.close();
      }
    }
  });

  it('retries jsonMode once without response_format when HTTP 400 triggered by json_object', async () => {
    const server = await startLocalServer((_req, res, body) => {
      const parsed = JSON.parse(body);
      if (parsed.response_format) {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end('{"error":"response_format unsupported"}');
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: '{"claims":[]}' } }] }));
    });
    try {
      const res = await requestChatCompletion(
        baseProfile(`${server.origin}/v1`),
        { messages: [{ role: 'user', content: 'ping' }], jsonMode: true },
        {}
      );
      expect(res.content).toBe('{"claims":[]}');
      expect(server.received.length).toBe(2);
      expect(JSON.parse(server.received[0].body).response_format).toEqual({ type: 'json_object' });
      expect(JSON.parse(server.received[1].body).response_format).toBeUndefined();
    } finally {
      await server.close();
    }
  });
});

describe('Streaming SSE and error resilience', () => {
  it('parses SSE split mid-JSON and tool arguments across multiple chunks including CRLF and skips bad chunks', async () => {
    const events = [
      { choices: [{ delta: { role: 'assistant', content: '你好' } }] },
      { choices: [{ delta: { content: '世界' } }] },
      { choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_xyz', type: 'function', function: { name: 'get_student_', arguments: '' } }] } }] },
      { choices: [{ delta: { tool_calls: [{ index: 0, function: { name: 'profile', arguments: '{"student' } }] } }] },
      { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: 'Ref":"stu_1"}' } }] } }] }
    ];
    const fullText =
      events.map((e) => `data: ${JSON.stringify(e)}`).join('\r\n') +
      '\r\ndata: {broken-json-chunk\r\n\r\n: keepalive comment\r\ndata: [DONE]\r\n\r\n';

    const encoder = new TextEncoder();
    const byteLengths = [5, 17, 3, 41, 2, 61, 11];
    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        let offset = 0;
        let idx = 0;
        const allBytes = encoder.encode(fullText);
        while (offset < allBytes.length) {
          const len = byteLengths[idx % byteLengths.length];
          controller.enqueue(allBytes.slice(offset, Math.min(allBytes.length, offset + len)));
          offset += len;
          idx++;
          await new Promise((r) => setTimeout(r, 1));
        }
        controller.close();
      }
    });

    const fetchImpl = vi.fn(async () => new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } }));
    const res = await requestChatCompletion(
      baseProfile('https://api.example.com/v1', { useStreaming: true, timeoutMs: 5000 }),
      { messages: [{ role: 'user', content: 'ping' }] },
      { fetchImpl: fetchImpl as unknown as typeof fetch }
    );
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    expect((fetchImpl.mock.calls[0] as any)[1].redirect).toBe('error');
    expect(res.content).toBe('你好世界');
    expect(res.toolCalls).toHaveLength(1);
    expect(res.toolCalls[0].id).toBe('call_xyz');
    expect(res.toolCalls[0].name).toBe('get_student_profile');
    expect(res.toolCalls[0].parseError).toBeUndefined();
    expect(res.toolCalls[0].parsedArgs).toEqual({ studentRef: 'stu_1' });
    expect(res.malformedChunks).toBe(1);
  });

  it('streams SSE over real local node:http server with fragmented writes and stream timeout abort', async () => {
    const server = await startLocalServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
      const a = 'data: {"choices":[{"delta":{"content":"42"}}]}\n\ndata: {"choices":[{"delta":{"content":" 分"}}]}\n\n';
      res.write(a.slice(0, 13));
      setTimeout(() => {
        res.write(a.slice(13));
        res.end('data: [DONE]\n\n');
      }, 10);
    });
    try {
      const res = await requestChatCompletion(
        baseProfile(`${server.origin}/v1`, { useStreaming: true, timeoutMs: 3000 }),
        { messages: [{ role: 'user', content: 'ping' }] },
        {}
      );
      expect(res.content).toBe('42 分');
    } finally {
      await server.close();
    }

    // Stream that never emits first byte -> first-byte timeout within timeoutMs.
    const hanging = await startLocalServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      // intentionally never write body before timeout
    });
    try {
      const start = Date.now();
      await expect(
        requestChatCompletion(
          baseProfile(`${hanging.origin}/v1`, { useStreaming: true, timeoutMs: 150 }),
          { messages: [{ role: 'user', content: 'ping' }] },
          {}
        )
      ).rejects.toMatchObject({ code: 'MODEL_TIMEOUT' });
      expect(Date.now() - start).toBeLessThan(1500);
    } finally {
      await hanging.close();
    }
  });

  it('returns MODEL_PROTOCOL_ERROR for invalid non-stream JSON and missing choices without crashing', async () => {
    const bad1 = vi.fn(async () => new Response('<<<not-json>>>', { status: 200 }));
    const bad2 = vi.fn(async () => new Response('{"foo":123}', { status: 200 }));
    for (const f of [bad1, bad2]) {
      await expect(
        requestChatCompletion(
          baseProfile('https://api.example.com/v1'),
          { messages: [{ role: 'user', content: 'hi' }] },
          { fetchImpl: f as unknown as typeof fetch }
        )
      ).rejects.toMatchObject({ code: 'MODEL_PROTOCOL_ERROR' });
    }
  });

  it('enforces budgetLimitCalls before fetch on standalone requestChatCompletion', async () => {
    const spy = vi.fn(async () =>
      new Response(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'ok' } }] }), { status: 200 })
    );
    const profile = baseProfile('https://api.example.com/v1', { budgetLimitCalls: 1, callsUsed: 0 });
    await requestChatCompletion(profile, { messages: [{ role: 'user', content: 'hi' }] }, { fetchImpl: spy as any });
    expect(spy).toHaveBeenCalledTimes(1);
    expect(profile.callsUsed).toBe(1);
    await expect(
      requestChatCompletion(profile, { messages: [{ role: 'user', content: 'hi' }] }, { fetchImpl: spy as any })
    ).rejects.toMatchObject({ code: 'LIMIT_EXCEEDED' });
    expect(spy).toHaveBeenCalledTimes(1);
  });
});
