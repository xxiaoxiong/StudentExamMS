import fs from 'node:fs';
import path from 'node:path';

export interface Logger {
  info(module: string, event: string, fields?: Record<string, unknown>): void;
  warn(module: string, event: string, fields?: Record<string, unknown>): void;
  error(module: string, event: string, fields?: Record<string, unknown>): void;
  logFilePath(): string;
  close(): void;
}

const MODULE_RE = /^[a-zA-Z0-9._-]{1,40}$/;
const EVENT_RE = /^[a-zA-Z0-9._-]{1,60}$/;
const CODE_RE = /^[A-Z0-9_]{1,50}$/;
const VERSION_RE = /^[0-9A-Za-z.-]{1,20}$/;
const ALLOWED_KEYS = new Set([
  'time', 'level', 'module', 'event', 'duration', 'code', 'errorCode',
  'count', 'total', 'processed', 'ok', 'version'
]);
const LEVELS = new Set(['info', 'warn', 'error']);

function safeToken(value: unknown, maxLen: number): string {
  if (typeof value !== 'string' || value.length === 0) return 'unknown';
  let s = value;
  if (s.includes('/') || s.includes('\\')) {
    const parts = s.split(/[\\/]+/).filter(Boolean);
    s = parts.length ? parts[parts.length - 1] : 'unknown';
  }
  s = s.replace(/[^a-zA-Z0-9._-]/g, '_').replace(/^\.+/, '').slice(0, maxLen);
  return s.length > 0 ? s : 'unknown';
}

function pickWhitelistedFields(fields: Record<string, unknown> | undefined): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (!fields || typeof fields !== 'object') return out;

  if (typeof fields.duration === 'number' && Number.isFinite(fields.duration) && fields.duration >= 0) {
    out.duration = fields.duration;
  }
  for (const k of ['code', 'errorCode'] as const) {
    const v = fields[k];
    if (typeof v === 'string' && CODE_RE.test(v)) out[k] = v;
  }
  for (const k of ['count', 'total', 'processed'] as const) {
    const v = fields[k];
    if (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0) out[k] = v;
  }
  if (typeof fields.ok === 'boolean') out.ok = fields.ok;
  if (typeof fields.version === 'string' && VERSION_RE.test(fields.version)) out.version = fields.version;
  return out;
}

function buildLogObject(level: string, moduleName: unknown, event: unknown, fields?: Record<string, unknown>): Record<string, unknown> {
  return {
    time: new Date().toISOString(),
    level,
    module: safeToken(moduleName, 40),
    event: safeToken(event, 60),
    ...pickWhitelistedFields(fields)
  };
}

function isValidRedactedLine(obj: unknown): obj is Record<string, unknown> {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return false;
  const o = obj as Record<string, unknown>;
  for (const k of Object.keys(o)) {
    if (!ALLOWED_KEYS.has(k)) return false;
  }
  if (typeof o.time !== 'string' || Number.isNaN(Date.parse(o.time))) return false;
  if (typeof o.level !== 'string' || !LEVELS.has(o.level)) return false;
  if (typeof o.module !== 'string' || !MODULE_RE.test(o.module)) return false;
  if (typeof o.event !== 'string' || !EVENT_RE.test(o.event)) return false;
  if ('duration' in o && !(typeof o.duration === 'number' && Number.isFinite(o.duration) && o.duration >= 0)) return false;
  for (const k of ['code', 'errorCode']) {
    if (k in o && !(typeof o[k] === 'string' && CODE_RE.test(o[k] as string))) return false;
  }
  for (const k of ['count', 'total', 'processed']) {
    if (k in o && !(typeof o[k] === 'number' && Number.isSafeInteger(o[k]) && (o[k] as number) >= 0)) return false;
  }
  if ('ok' in o && typeof o.ok !== 'boolean') return false;
  if ('version' in o && !(typeof o.version === 'string' && VERSION_RE.test(o.version))) return false;
  return true;
}

export function createLogger(logDir: string, options?: { fileName?: string; maxFileBytes?: number; maxFiles?: number }): Logger {
  const rawName = options?.fileName ?? 'app.log';
  const safeName = /^[a-zA-Z0-9._-]{1,80}$/.test(rawName) && rawName.endsWith('.log') ? rawName : 'app.log';
  const maxFileBytes = options?.maxFileBytes !== undefined && Number.isFinite(options.maxFileBytes) && options.maxFileBytes > 0
    ? Math.floor(options.maxFileBytes)
    : 5 * 1024 * 1024;
  const maxFiles = options?.maxFiles !== undefined && Number.isFinite(options.maxFiles) && options.maxFiles >= 1
    ? Math.floor(options.maxFiles)
    : 5;

  fs.mkdirSync(logDir, { recursive: true });
  const filePath = path.join(logDir, safeName);
  const rotatedPath = (idx: number): string => `${filePath}.${idx}`;

  function rotate(): void {
    if (maxFiles <= 1) {
      fs.rmSync(filePath, { force: true });
      return;
    }
    fs.rmSync(rotatedPath(maxFiles - 1), { force: true });
    for (let i = maxFiles - 2; i >= 1; i--) {
      const from = rotatedPath(i);
      if (fs.existsSync(from)) fs.renameSync(from, rotatedPath(i + 1));
    }
    if (fs.existsSync(filePath)) fs.renameSync(filePath, rotatedPath(1));
  }

  function write(level: 'info' | 'warn' | 'error', moduleName: string, event: string, fields?: Record<string, unknown>): void {
    const line = JSON.stringify(buildLogObject(level, moduleName, event, fields)) + '\n';
    const lineBytes = Buffer.byteLength(line, 'utf8');
    let currentSize = 0;
    try {
      if (fs.existsSync(filePath)) currentSize = fs.statSync(filePath).size;
    } catch {
      currentSize = 0;
    }
    if (currentSize + lineBytes > maxFileBytes) rotate();
    fs.appendFileSync(filePath, line, { encoding: 'utf8', mode: 0o600 });
  }

  return {
    info(moduleName: string, event: string, fields?: Record<string, unknown>): void {
      write('info', moduleName, event, fields);
    },
    warn(moduleName: string, event: string, fields?: Record<string, unknown>): void {
      write('warn', moduleName, event, fields);
    },
    error(moduleName: string, event: string, fields?: Record<string, unknown>): void {
      write('error', moduleName, event, fields);
    },
    logFilePath(): string {
      return filePath;
    },
    close(): void {
      // Synchronous append mode holds no persistent file handle.
    }
  };
}

export function readRedactedLogTail(logDir: string, maxLines = 200): string[] {
  if (maxLines <= 0 || !fs.existsSync(logDir)) return [];
  let names: string[];
  try {
    names = fs.readdirSync(logDir).filter((n) => /\.log(?:\.\d+)?$/.test(n));
  } catch {
    return [];
  }
  names.sort((a, b) => {
    const ma = a.match(/^(.*\.log)(?:\.(\d+))?$/);
    const mb = b.match(/^(.*\.log)(?:\.(\d+))?$/);
    const ba = ma ? ma[1] : a;
    const bb = mb ? mb[1] : b;
    if (ba !== bb) return ba < bb ? -1 : 1;
    const ra = ma && ma[2] ? Number(ma[2]) : 0;
    const rb = mb && mb[2] ? Number(mb[2]) : 0;
    return rb - ra;
  });

  const lines: string[] = [];
  for (const name of names) {
    const full = path.join(logDir, name);
    let stat: fs.Stats;
    try {
      stat = fs.lstatSync(full);
      if (!stat.isFile()) continue;
    } catch {
      continue;
    }
    let content: string;
    try {
      content = fs.readFileSync(full, 'utf8');
    } catch {
      continue;
    }
    for (const raw of content.split('\n')) {
      const trimmed = raw.trim();
      if (!trimmed) continue;
      try {
        const parsed: unknown = JSON.parse(trimmed);
        if (isValidRedactedLine(parsed)) {
          const o = parsed as Record<string, unknown>;
          const clean: Record<string, unknown> = {
            time: o.time,
            level: o.level,
            module: o.module,
            event: o.event
          };
          Object.assign(clean, pickWhitelistedFields(o));
          lines.push(JSON.stringify(clean));
        }
      } catch {
        // Skip lines that are not valid JSON produced by this logger.
      }
    }
  }
  return lines.slice(Math.max(0, lines.length - Math.floor(maxLines)));
}
