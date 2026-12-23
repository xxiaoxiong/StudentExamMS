import { AppError } from '../../shared/contracts/common';
import type { ModelProfile } from '../../shared/contracts/ai';
import { normalizeBaseUrl } from './url';

export interface ProviderToolCall {
  id: string;
  name: string;
  argumentsText: string;
  parsedArgs?: unknown;
  parseError?: string;
}

export interface ChatCompletionResult {
  content: string;
  toolCalls: ProviderToolCall[];
  rawToolCalls: Array<{ id: string; type: 'function'; function: { name: string; arguments: string } }>;
  usage?: { promptTokens?: number; completionTokens?: number };
  finishReason?: string | null;
  malformedChunks?: number;
}

export interface ChatRequestInput {
  messages: Array<Record<string, any>>;
  tools?: Array<Record<string, any>>;
  jsonMode?: boolean;
}

export interface ChatRequestOptions {
  fetchImpl?: typeof fetch;
  apiKey?: string;
  signal?: AbortSignal;
  onDelta?: (text: string) => void;
  onBeforeFetch?: () => void;
}

export interface CapabilityTestResult {
  ok: boolean;
  latencyMs: number;
  toolsSupported?: boolean;
  jsonSupported?: boolean;
  streamSupported?: boolean;
  message: string;
  code?: string;
}

function extractUsage(u: any): { promptTokens?: number; completionTokens?: number } | undefined {
  if (!u || typeof u !== 'object') return undefined;
  const out: { promptTokens?: number; completionTokens?: number } = {};
  if (typeof u.prompt_tokens === 'number' && Number.isFinite(u.prompt_tokens)) out.promptTokens = u.prompt_tokens;
  if (typeof u.completion_tokens === 'number' && Number.isFinite(u.completion_tokens)) out.completionTokens = u.completion_tokens;
  return out.promptTokens !== undefined || out.completionTokens !== undefined ? out : undefined;
}

function parseArgs(argumentsText: string): { parsedArgs?: unknown; parseError?: string } {
  try {
    return { parsedArgs: JSON.parse(argumentsText.trim() ? argumentsText : '{}') };
  } catch {
    return { parseError: '工具参数 arguments 不是合法 JSON' };
  }
}

function buildToolCalls(rawList: Array<{ id: string; name: string; argumentsText: string }>) {
  const toolCalls: ProviderToolCall[] = rawList.map((tc, idx) => ({
    id: tc.id || `call_${idx + 1}`,
    name: tc.name,
    argumentsText: tc.argumentsText,
    ...parseArgs(tc.argumentsText)
  }));
  const rawToolCalls = toolCalls.map((tc, idx) => ({
    id: tc.id || `call_${idx + 1}`,
    type: 'function' as const,
    function: { name: tc.name, arguments: tc.argumentsText || '{}' }
  }));
  return { toolCalls, rawToolCalls };
}

function parseNonStreamJson(json: unknown): ChatCompletionResult {
  if (!json || typeof json !== 'object' || !Array.isArray((json as any).choices) || (json as any).choices.length === 0) {
    throw new AppError('MODEL_PROTOCOL_ERROR', '模型服务返回结构缺少有效的 choices 数据', { retryable: true });
  }
  const first = (json as any).choices[0] || {};
  const msg = first.message || {};
  let content = '';
  if (typeof msg.content === 'string') content = msg.content;
  else if (Array.isArray(msg.content)) {
    content = msg.content
      .map((p: any) => (typeof p?.text === 'string' ? p.text : ''))
      .filter(Boolean)
      .join('');
  }

  const rawList: Array<{ id: string; name: string; argumentsText: string }> = [];
  if (Array.isArray(msg.tool_calls)) {
    msg.tool_calls.forEach((tc: any, i: number) => {
      const fn = tc?.function || {};
      const args = typeof fn.arguments === 'string' ? fn.arguments : JSON.stringify(fn.arguments ?? {});
      rawList.push({
        id: typeof tc?.id === 'string' && tc.id ? tc.id : `call_${i + 1}`,
        name: typeof fn.name === 'string' ? fn.name : '',
        argumentsText: args
      });
    });
  }
  const { toolCalls, rawToolCalls } = buildToolCalls(rawList);
  const usage = extractUsage((json as any).usage);
  return {
    content,
    toolCalls,
    rawToolCalls,
    ...(usage ? { usage } : {}),
    finishReason: typeof first.finish_reason === 'string' ? first.finish_reason : null
  };
}

function isRedirectError(err: any): boolean {
  const code = err?.cause?.code || err?.code || '';
  const msg = `${err?.message || ''} ${err?.cause?.message || ''}`;
  return code === 'UND_ERR_REDIRECT' || /redirect/i.test(msg);
}

export async function requestChatCompletion(
  profile: ModelProfile,
  input: ChatRequestInput,
  options: ChatRequestOptions = {}
): Promise<ChatCompletionResult> {
  if (options.signal?.aborted) {
    throw new AppError('CANCELLED', '已取消 AI 请求');
  }

  const endpoint = normalizeBaseUrl(profile.baseUrl, { allowLocalHttp: profile.allowLocalHttp });
  const expectedOrigin = new URL(endpoint).origin;
  let profileOrigin = expectedOrigin;
  try {
    profileOrigin = new URL(profile.baseUrl).origin;
  } catch {
    throw new AppError('INVALID_ARGUMENT', '模型服务 baseUrl 不合法');
  }
  if (profileOrigin !== expectedOrigin || new URL(endpoint).origin !== expectedOrigin) {
    throw new AppError('INVALID_ARGUMENT', '模型请求目标 origin 与配置不一致，已拒绝发送');
  }

  const timeoutMs = typeof profile.timeoutMs === 'number' && profile.timeoutMs > 0 ? profile.timeoutMs : 120000;
  const controller = new AbortController();
  let settled = false;
  let cancelledByUser = false;
  let timedOut = false;
  let firstByteTimedOut = false;
  let firstByteSeen = false;

  let rejectAbort!: (err: unknown) => void;
  const abortPromise = new Promise<never>((_, reject) => {
    rejectAbort = reject;
  });
  abortPromise.catch(() => {});

  const onExternalAbort = () => {
    if (settled) return;
    cancelledByUser = true;
    controller.abort();
    rejectAbort(new AppError('CANCELLED', '已取消 AI 请求'));
  };
  if (options.signal) {
    if (options.signal.aborted) {
      throw new AppError('CANCELLED', '已取消 AI 请求');
    }
    options.signal.addEventListener('abort', onExternalAbort, { once: true });
  }

  const totalTimer = setTimeout(() => {
    if (settled) return;
    timedOut = true;
    controller.abort();
    rejectAbort(new AppError('MODEL_TIMEOUT', '模型请求超时，请稍后重试或检查模型服务状态', { retryable: true }));
  }, timeoutMs);

  const firstByteTimer = profile.useStreaming
    ? setTimeout(() => {
        if (settled || firstByteSeen) return;
        firstByteTimedOut = true;
        controller.abort();
        rejectAbort(new AppError('MODEL_TIMEOUT', '模型流式响应首字节超时，服务未及时响应', { retryable: true }));
      }, Math.min(30000, timeoutMs))
    : null;

  const fetchFn: typeof fetch = options.fetchImpl
    ? options.fetchImpl
    : ((url: any, init?: any) => globalThis.fetch(url, init));

  const defaultBudget = () => {
    if (
      profile.budgetLimitCalls !== null &&
      profile.budgetLimitCalls !== undefined &&
      (profile.callsUsed ?? 0) >= profile.budgetLimitCalls
    ) {
      throw new AppError('LIMIT_EXCEEDED', '已达到为该模型配置的调用次数预算上限，未发起模型请求');
    }
    profile.callsUsed = (profile.callsUsed ?? 0) + 1;
  };

  const checkBeforeFetch = () => {
    if (options.onBeforeFetch) options.onBeforeFetch();
    else defaultBudget();
  };

  const mapThrown = (err: unknown): never => {
    if (cancelledByUser || options.signal?.aborted) throw new AppError('CANCELLED', '已取消 AI 请求');
    if (timedOut || firstByteTimedOut) {
      throw new AppError(
        'MODEL_TIMEOUT',
        firstByteTimedOut ? '模型流式响应首字节超时，服务未及时响应' : '模型请求超时，请稍后重试或检查模型服务状态',
        { retryable: true }
      );
    }
    if (err instanceof AppError) throw err;
    if (isRedirectError(err)) {
      throw new AppError('MODEL_PROTOCOL_ERROR', '模型服务返回了重定向，已按安全策略拒绝跟随', { details: { httpStatus: 302 } });
    }
    throw new AppError('IO_ERROR', '无法连接模型服务（网络断开或服务不可达），非 AI 功能不受影响', { retryable: true });
  };

  const buildBody = (withJsonMode: boolean, includeTools: boolean): Record<string, unknown> => {
    const body: Record<string, unknown> = {
      model: profile.model,
      messages: input.messages,
      stream: Boolean(profile.useStreaming),
      max_tokens: profile.maxOutputTokens
    };
    if (includeTools && input.tools && input.tools.length > 0) {
      body.tools = input.tools;
      body.tool_choice = 'auto';
    }
    if (withJsonMode) {
      body.response_format = { type: 'json_object' };
    }
    return body;
  };

  const doFetch = async (bodyObj: Record<string, unknown>): Promise<Response> => {
    checkBeforeFetch();
    if (new URL(endpoint).origin !== expectedOrigin) {
      throw new AppError('INVALID_ARGUMENT', '模型请求 origin 变化，已拒绝发送凭据');
    }
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (options.apiKey && options.apiKey.trim()) {
      headers.Authorization = `Bearer ${options.apiKey.trim()}`;
    }
    const rawPromise = fetchFn(endpoint, {
      method: 'POST',
      headers,
      body: JSON.stringify(bodyObj),
      redirect: 'error',
      signal: controller.signal
    });
    rawPromise.catch(() => {});
    try {
      return (await Promise.race([rawPromise, abortPromise])) as Response;
    } catch (err) {
      return mapThrown(err);
    }
  };

  try {
    const allowToolsWithReq = profile.allowTools !== false && Boolean(input.tools && input.tools.length);
    let response: Response | null = null;

    for (let attempt = 0; attempt < 2; attempt++) {
      const withJson = Boolean(input.jsonMode) && (attempt === 0);
      response = await doFetch(buildBody(withJson, allowToolsWithReq));
      if (!response || typeof response.status !== 'number') {
        throw new AppError('MODEL_PROTOCOL_ERROR', '模型服务返回了无效的 HTTP 响应对象', { retryable: true });
      }
      if (response.status >= 200 && response.status < 300) break;

      const status = response.status;
      try {
        await Promise.race([response.text(), abortPromise]);
      } catch (err) {
        if (err instanceof AppError) throw err;
      }

      if (status === 400 && input.jsonMode && attempt === 0) {
        continue;
      }
      if (status === 401 || status === 403) {
        throw new AppError('MODEL_NOT_CONFIGURED', `模型服务认证失败或未授权（HTTP ${status}），请检查密钥与权限`, {
          details: { httpStatus: status }
        });
      }
      if (status === 429) {
        throw new AppError('MODEL_PROTOCOL_ERROR', '模型服务限流或调用额度不足（HTTP 429），请稍后重试', {
          retryable: true,
          details: { httpStatus: status }
        });
      }
      if (status >= 500 && status <= 599) {
        throw new AppError('MODEL_PROTOCOL_ERROR', `模型服务暂时不可用（HTTP ${status}），请稍后重试`, {
          retryable: true,
          details: { httpStatus: status }
        });
      }
      throw new AppError('MODEL_PROTOCOL_ERROR', `模型服务拒绝了请求参数（HTTP ${status}）`, {
        details: { httpStatus: status }
      });
    }

    if (!response) {
      throw new AppError('MODEL_PROTOCOL_ERROR', '模型服务未返回响应', { retryable: true });
    }

    if (!profile.useStreaming) {
      let text: string;
      try {
        const p = response.text();
        p.catch(() => {});
        text = await Promise.race([p, abortPromise]);
      } catch (err) {
        return mapThrown(err);
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        throw new AppError('MODEL_PROTOCOL_ERROR', '模型服务返回了无法解析的响应（非合法 JSON）', { retryable: true });
      }
      return parseNonStreamJson(parsed);
    }

    if (!response.body || typeof response.body.getReader !== 'function') {
      throw new AppError('MODEL_PROTOCOL_ERROR', '模型流式响应缺少可读取的数据流', { retryable: true });
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let content = '';
    let malformedCount = 0;
    let validChunks = 0;
    let finishReason: string | null = null;
    let usage: { promptTokens?: number; completionTokens?: number } | undefined;
    let sawDone = false;
    const tcMap = new Map<number, { id: string; name: string; args: string }>();

    const handleLine = (rawLine: string) => {
      const line = rawLine.replace(/\r$/, '').trim();
      if (!line || line.startsWith(':')) return;
      if (!line.startsWith('data:')) return;
      const payload = line.slice(5).trim();
      if (!payload) return;
      if (payload === '[DONE]') {
        sawDone = true;
        validChunks++;
        return;
      }
      let obj: any;
      try {
        obj = JSON.parse(payload);
      } catch {
        malformedCount++;
        return;
      }
      if (!obj || typeof obj !== 'object' || !Array.isArray(obj.choices)) {
        malformedCount++;
        return;
      }
      validChunks++;
      const u = extractUsage(obj.usage);
      if (u) usage = { ...(usage || {}), ...u };
      const choice = obj.choices[0];
      if (!choice || typeof choice !== 'object') return;
      if (typeof choice.finish_reason === 'string') finishReason = choice.finish_reason;
      const delta = choice.delta || choice.message || {};
      if (typeof delta.content === 'string' && delta.content) {
        content += delta.content;
        try {
          options.onDelta?.(delta.content);
        } catch {
          // listener errors must not break parsing
        }
      }
      if (Array.isArray(delta.tool_calls)) {
        for (const tc of delta.tool_calls) {
          const idx = typeof tc?.index === 'number' && Number.isFinite(tc.index) ? tc.index : 0;
          const cur = tcMap.get(idx) || { id: '', name: '', args: '' };
          const idPart = tc?.id != null ? String(tc.id) : '';
          const fn = tc?.function || {};
          const namePart = fn.name != null ? String(fn.name) : '';
          if (idPart) {
            if (!cur.id) cur.id = idPart;
            else if (!idPart.startsWith(cur.id) && cur.id !== idPart) cur.id += idPart;
          }
          if (namePart) {
            if (!cur.name) cur.name = namePart;
            else if (!namePart.startsWith(cur.name) && cur.name !== namePart) cur.name += namePart;
          }
          if (fn.arguments != null) {
            cur.args += String(fn.arguments);
          }
          tcMap.set(idx, cur);
        }
      }
    };

    try {
      while (!sawDone) {
        let readRes: ReadableStreamReadResult<Uint8Array>;
        try {
          readRes = (await Promise.race([reader.read(), abortPromise])) as ReadableStreamReadResult<Uint8Array>;
        } catch (err) {
          return mapThrown(err);
        }
        const { done, value } = readRes;
        if (done) {
          buffer += decoder.decode();
          if (buffer.trim()) {
            handleLine(buffer);
            buffer = '';
          }
          break;
        }
        if (value && value.length > 0) {
          firstByteSeen = true;
          if (firstByteTimer) clearTimeout(firstByteTimer);
          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split('\n');
          buffer = lines.pop() ?? '';
          for (const l of lines) handleLine(l);
        }
      }
    } finally {
      try {
        await reader.cancel();
      } catch {
        // ignore cancel errors on completed/errored stream
      }
      try {
        reader.releaseLock();
      } catch {
        // ignore
      }
    }

    const merged: Array<{ id: string; name: string; argumentsText: string }> = [];
    for (const idx of [...tcMap.keys()].sort((a, b) => a - b)) {
      const entry = tcMap.get(idx)!;
      if (entry.name || entry.args) {
        merged.push({ id: entry.id, name: entry.name, argumentsText: entry.args });
      }
    }
    if (!content && merged.length === 0 && malformedCount > 0 && validChunks === 0) {
      throw new AppError('MODEL_PROTOCOL_ERROR', '模型流式响应解析失败（未收到有效数据块）', { retryable: true });
    }
    const { toolCalls, rawToolCalls } = buildToolCalls(merged);
    return {
      content,
      toolCalls,
      rawToolCalls,
      ...(usage ? { usage } : {}),
      finishReason,
      malformedChunks: malformedCount
    };
  } finally {
    settled = true;
    clearTimeout(totalTimer);
    if (firstByteTimer) clearTimeout(firstByteTimer);
    if (options.signal) options.signal.removeEventListener('abort', onExternalAbort);
  }
}

const CAPABILITY_PING_TOOL = {
  type: 'function',
  function: {
    name: 'capability_ping',
    description: '无害能力探测工具，仅用于确认接口接受 tool_calls 参数',
    parameters: {
      type: 'object',
      additionalProperties: false,
      properties: { ok: { type: 'boolean' } },
      required: ['ok']
    }
  }
};

export async function testConnection(
  profile: ModelProfile,
  options: { apiKey?: string; fetchImpl?: typeof fetch; signal?: AbortSignal; onBeforeFetch?: () => void } = {}
): Promise<CapabilityTestResult> {
  const start = Date.now();
  try {
    const probeProfile: ModelProfile = { ...profile, useStreaming: false, maxOutputTokens: Math.min(Math.max(profile.maxOutputTokens || 1024, 512), 1024) };
    const res = await requestChatCompletion(
      probeProfile,
      {
        messages: profile.allowTools
          ? [
              { role: 'system', content: '你是连接探测助手。若用户要求探测工具，请直接调用 capability_ping。' },
              { role: 'user', content: 'ping：请调用 capability_ping 工具（参数 ok=true）确认连接。' }
            ]
          : [{ role: 'user', content: 'ping' }],
        ...(profile.allowTools ? { tools: [CAPABILITY_PING_TOOL] } : {})
      },
      {
        fetchImpl: options.fetchImpl,
        apiKey: options.apiKey,
        signal: options.signal,
        ...(options.onBeforeFetch ? { onBeforeFetch: options.onBeforeFetch } : {})
      }
    );
    const latencyMs = Date.now() - start;
    // Report toolsSupported only when the model actually emitted a valid tool call, not merely because
    // the profile allows tools; streamSupported is omitted because this single ping is non-streaming.
    const toolsSupported = profile.allowTools
      ? res.toolCalls.some((tc) => !tc.parseError)
      : false;
    const jsonSupported = Boolean(res.content || res.toolCalls.length > 0);
    return {
      ok: true,
      latencyMs,
      toolsSupported,
      jsonSupported,
      message: '连接测试成功（非流式探测），模型服务可正常响应'
    };
  } catch (err) {
    const latencyMs = Date.now() - start;
    if (err instanceof AppError) {
      const safeMsg = err.message.replace(/sk-[A-Za-z0-9_-]{6,}/g, '[密钥]').slice(0, 240);
      return {
        ok: false,
        latencyMs,
        toolsSupported: false,
        jsonSupported: false,
        message: safeMsg,
        code: err.code
      };
    }
    return {
      ok: false,
      latencyMs,
      toolsSupported: false,
      jsonSupported: false,
      message: '连接测试失败，请检查模型地址、网络连通性或稍后重试',
      code: 'IO_ERROR'
    };
  }
}
