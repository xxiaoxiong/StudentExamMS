import { AppError } from '../../shared/contracts/common';

function isLocalOrIntranetHost(hostname: string): boolean {
  const host = hostname.trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (host === 'localhost' || host === '::1') return true;
  if (/^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host)) return true;
  if (/^10\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host)) return true;
  if (/^192\.168\.\d{1,3}\.\d{1,3}$/.test(host)) return true;
  const m172 = host.match(/^172\.(\d{1,3})\.\d{1,3}\.\d{1,3}$/);
  if (m172) {
    const second = Number(m172[1]);
    return second >= 16 && second <= 31;
  }
  return false;
}

export function normalizeBaseUrl(raw: string, options?: { allowLocalHttp?: boolean }): string {
  if (typeof raw !== 'string' || !raw.trim()) {
    throw new AppError('INVALID_ARGUMENT', '模型服务地址不能为空');
  }
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new AppError('INVALID_ARGUMENT', '模型服务地址不是合法的 URL');
  }

  if (url.username || url.password) {
    throw new AppError('INVALID_ARGUMENT', '模型服务地址禁止包含用户名或密码（user:pass@）');
  }
  if (url.hash) {
    throw new AppError('INVALID_ARGUMENT', '模型服务地址禁止包含 # 片段');
  }
  for (const key of url.searchParams.keys()) {
    const k = key.toLowerCase();
    if (k === 'key' || k === 'api_key' || k === 'apikey' || k === 'token' || k.includes('api_key') || k.includes('apikey') || k.includes('token')) {
      throw new AppError('INVALID_ARGUMENT', '模型服务地址 query 中禁止携带 key/token 等密钥参数');
    }
  }

  if (url.protocol === 'https:') {
    // allowed
  } else if (url.protocol === 'http:') {
    if (options?.allowLocalHttp !== true || !isLocalOrIntranetHost(url.hostname)) {
      throw new AppError('INVALID_ARGUMENT', '仅本机或内网地址在明确开启 allowLocalHttp 后允许使用 HTTP，公网必须使用 HTTPS');
    }
  } else {
    throw new AppError('INVALID_ARGUMENT', '模型服务地址仅支持 https: 或经许可的内网 http:');
  }

  let pathname = url.pathname.replace(/\/+$/, '');
  const lower = pathname.toLowerCase();
  if (lower.endsWith('/chat/completions')) {
    // keep as-is
  } else if (lower.endsWith('/v1')) {
    pathname = `${pathname}/chat/completions`;
  } else if (pathname === '') {
    pathname = '/v1/chat/completions';
  } else {
    pathname = `${pathname}/chat/completions`;
  }

  return `${url.origin}${pathname}`;
}

export const normalizeChatEndpoint = normalizeBaseUrl;
