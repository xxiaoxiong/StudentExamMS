import type Database from 'better-sqlite3';
import { AppError, type WriteGuard } from '../../shared/contracts/common';
import { notifyMutation, type ServiceContext } from './context';

const TOP_LEVEL_WHITELIST = new Set([
  'thresholds',
  'attention.rules',
  'scheduledBackup',
  'retention',
  'ui',
  'privacy',
  'ai.defaults',
]);

const SENSITIVE_KEY_RE = /secret|password|passwd|apikey|api[-_]key|credential|token|private[-_]?key/i;
const SECRET_VALUE_RE = /sk-[A-Za-z0-9_-]{8,}/g;
const EMBEDDED_CREDENTIAL_RE = /:\/\/[^/\s:@]+:[^/\s@]+@/;

// Whitelisted numeric quota parameter whose name happens to contain "Tokens" (not a credential token).
const NON_SECRET_TOKEN_KEYS = new Set(['defaultMaxOutputTokens']);

const SCOPE_TYPES = new Set(['CLASS', 'SCHOOL', 'DISTRICT', 'CITY', 'PROVINCE', 'OTHER']);
const SCORE_BASES = new Set(['RAW', 'ASSIGNED', 'SOURCE_COMPOSITE', 'CALCULATED_RAW', 'CALCULATED_ASSIGNED', 'OTHER']);
const DEFAULT_THRESHOLDS = { pass: 60, excellent: 80, low: 30 };

const STORAGE_TABLES = [
  'subject', 'class', 'student', 'student_identifier', 'class_membership', 'student_note',
  'exam', 'exam_subject', 'exam_cohort', 'participant', 'score_metric', 'metric_population', 'exam_attachment',
  'score_fact', 'rank_fact', 'group_metric', 'participant_subject_state',
  'question', 'question_score', 'question_reconcile', 'tag', 'question_tag', 'question_template', 'question_text',
  'curriculum_package', 'file_object', 'import_rule', 'import_batch', 'import_file', 'source_ref', 'import_issue',
  'change_set', 'change_item', 'followup', 'followup_entry', 'app_setting',
  'ai_session', 'ai_message', 'ai_evidence', 'ai_draft', 'report_record',
] as const;

function isSensitiveKey(key: string): boolean {
  if (NON_SECRET_TOKEN_KEYS.has(key)) return false;
  return SENSITIVE_KEY_RE.test(key);
}

function isPlainObject(value: unknown): boolean {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
}

function hasControlChars(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c < 32 || c === 127) return true;
  }
  return false;
}

function assertSafeText(value: unknown, field: string, maxLen = 200): string {
  if (typeof value !== 'string') throw new AppError('INVALID_ARGUMENT', `${field} 必须是字符串`);
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > maxLen) throw new AppError('INVALID_ARGUMENT', `${field} 不能为空且长度不能超过${maxLen}`);
  if (trimmed.startsWith('=') || trimmed.toLowerCase().startsWith('javascript:') || hasControlChars(trimmed)) {
    throw new AppError('INVALID_ARGUMENT', `${field} 含不安全前缀或控制字符`);
  }
  return trimmed;
}

function assertNumberInRange(value: unknown, field: string, min: number, max: number, integerOnly = false): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max || (integerOnly && !Number.isInteger(value))) {
    throw new AppError('INVALID_ARGUMENT', `${field} 必须是${integerOnly ? '整数' : '数值'}且在 [${min}, ${max}] 范围内`);
  }
  return value;
}

function assertPlainObject(value: unknown, field: string): Record<string, unknown> {
  if (!isPlainObject(value)) throw new AppError('INVALID_ARGUMENT', `${field} 必须是普通对象`);
  return value as Record<string, unknown>;
}

function assertAllowedKeys(obj: Record<string, unknown>, allowed: string[], field: string): void {
  for (const k of Object.keys(obj)) {
    if (!allowed.includes(k)) throw new AppError('INVALID_ARGUMENT', `${field} 包含不允许的字段：${k}`);
  }
}

/**
 * Rejects credential-like keys/values and non-plain/cyclic structures before any write transaction starts.
 */
function scanNoSecrets(value: unknown, path: string, seen: WeakSet<object>, depth: number): void {
  if (depth > 20) throw new AppError('INVALID_ARGUMENT', `${path} 嵌套层级过深`);
  if (typeof value === 'string') {
    SECRET_VALUE_RE.lastIndex = 0;
    if (SECRET_VALUE_RE.test(value) || EMBEDDED_CREDENTIAL_RE.test(value)) {
      throw new AppError('INVALID_ARGUMENT', `${path} 疑似包含密钥或内嵌凭据，禁止写入普通设置`);
    }
    return;
  }
  if (value === null || typeof value === 'number' || typeof value === 'boolean') return;
  if (typeof value !== 'object') throw new AppError('INVALID_ARGUMENT', `${path} 包含不允许的数据类型`);
  if (seen.has(value)) throw new AppError('INVALID_ARGUMENT', `${path} 不允许循环引用`);
  seen.add(value);
  if (Array.isArray(value)) {
    for (let i = 0; i < value.length; i++) scanNoSecrets(value[i], `${path}[${i}]`, seen, depth + 1);
  } else {
    if (!isPlainObject(value)) throw new AppError('INVALID_ARGUMENT', `${path} 只允许普通 JSON 对象`);
    for (const k of Object.keys(value as Record<string, unknown>)) {
      if (isSensitiveKey(k)) throw new AppError('INVALID_ARGUMENT', `设置包含敏感字段名（禁止存储密钥/令牌）：${k}`);
      scanNoSecrets((value as Record<string, unknown>)[k], `${path}.${k}`, seen, depth + 1);
    }
  }
  seen.delete(value);
}

function sanitizeForOutput(value: unknown, depth = 0): unknown {
  if (depth > 20) return undefined;
  if (typeof value === 'string') {
    return value
      .replace(/sk-[A-Za-z0-9_-]{8,}/g, '[REDACTED]')
      .replace(/:\/\/[^/\s:@]+:[^/\s@]+@/g, '://[REDACTED]@');
  }
  if (value === null || typeof value !== 'object') return value;
  if (Array.isArray(value)) {
    return value.map((v) => sanitizeForOutput(v, depth + 1)).filter((v) => v !== undefined);
  }
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (isSensitiveKey(k)) continue;
    const cleaned = sanitizeForOutput(v, depth + 1);
    if (cleaned !== undefined) out[k] = cleaned;
  }
  return out;
}

function parseStoredValue(valueJson: string): unknown {
  try {
    return JSON.parse(valueJson) as unknown;
  } catch {
    return null;
  }
}

function readStoredSettings(db: Database.Database): Record<string, unknown> {
  const rows = db.prepare('SELECT key, value_json FROM app_setting ORDER BY key ASC').all() as Array<{ key: string; value_json: string }>;
  const out: Record<string, unknown> = {};
  for (const row of rows) {
    if (isSensitiveKey(row.key)) continue;
    const val = parseStoredValue(row.value_json);
    const cleaned = sanitizeForOutput(val);
    if (cleaned !== undefined) out[row.key] = cleaned;
  }
  return out;
}

function mergeObjects(base: Record<string, unknown>, patch: Record<string, unknown>): Record<string, unknown> {
  return { ...base, ...patch };
}

function normalizeThresholds(raw: unknown, existing: unknown): Record<string, unknown> {
  const obj = assertPlainObject(raw, 'thresholds');
  assertAllowedKeys(obj, ['pass', 'excellent', 'low'], 'thresholds');
  const prev = isPlainObject(existing) ? (existing as Record<string, unknown>) : {};
  const base = { ...DEFAULT_THRESHOLDS };
  for (const k of ['pass', 'excellent', 'low'] as const) {
    if (typeof prev[k] === 'number') base[k] = prev[k] as number;
  }
  for (const k of ['pass', 'excellent', 'low'] as const) {
    if (obj[k] !== undefined) base[k] = assertNumberInRange(obj[k], `thresholds.${k}`, 0, 100);
  }
  if (!(base.pass > base.low)) throw new AppError('INVALID_ARGUMENT', 'thresholds 必须满足 pass > low');
  if (!(base.excellent >= base.pass)) throw new AppError('INVALID_ARGUMENT', 'thresholds 必须满足 excellent >= pass');
  return { pass: base.pass, excellent: base.excellent, low: base.low };
}

function normalizeAttentionRules(raw: unknown): Record<string, unknown> {
  if (!Array.isArray(raw)) throw new AppError('INVALID_ARGUMENT', 'attention.rules 必须是数组');
  if (raw.length > 200) throw new AppError('LIMIT_EXCEEDED', 'attention.rules 规则数量不能超过200');
  const allowed = [
    'id', 'name', 'enabled', 'metricFamily', 'baselineSelector', 'threshold', 'direction', 'minComparables',
    'requireComparable', 'rankScope', 'scoreBasis', 'subjectCode', 'tagId', 'description',
  ];
  const seenIds = new Set<string>();
  return {
    rules: raw.map((item, index) => {
      const obj = assertPlainObject(item, `attention.rules[${index}]`);
      assertAllowedKeys(obj, allowed, `attention.rules[${index}]`);
      const id = assertSafeText(obj.id, `attention.rules[${index}].id`, 80);
      if (seenIds.has(id)) throw new AppError('INVALID_ARGUMENT', `attention.rules 规则 id 重复：${id}`);
      seenIds.add(id);
      const name = assertSafeText(obj.name, `attention.rules[${index}].name`, 200);
      const enabled = obj.enabled === undefined ? true : obj.enabled;
      if (typeof enabled !== 'boolean') throw new AppError('INVALID_ARGUMENT', `规则 ${id} enabled 必须是布尔值`);
      if (obj.threshold === undefined) throw new AppError('INVALID_ARGUMENT', `规则 ${id} 缺少 threshold 阈值`);
      const threshold = assertNumberInRange(obj.threshold, `规则 ${id} threshold`, 0, 1_000_000);
      const minComparables = obj.minComparables === undefined ? 1 : assertNumberInRange(obj.minComparables, `规则 ${id} minComparables`, 1, 100, true);

      const out: Record<string, unknown> = { id, name, enabled, threshold, minComparables };
      if (obj.metricFamily !== undefined) {
        if (typeof obj.metricFamily !== 'string' || !['RANK', 'SCORE_RATE', 'POINTS', 'ITEM_RATE'].includes(obj.metricFamily)) {
          throw new AppError('INVALID_ARGUMENT', `规则 ${id} metricFamily 非法`);
        }
        out.metricFamily = obj.metricFamily;
      }
      if (obj.baselineSelector !== undefined) {
        if (typeof obj.baselineSelector !== 'string' || !['PREVIOUS_COMPARABLE', 'ALL_PREVIOUS', 'FIRST_BASELINE'].includes(obj.baselineSelector)) {
          throw new AppError('INVALID_ARGUMENT', `规则 ${id} baselineSelector 非法`);
        }
        out.baselineSelector = obj.baselineSelector;
      }
      if (obj.direction !== undefined) {
        if (obj.direction !== 'DECLINE' && obj.direction !== 'BELOW') throw new AppError('INVALID_ARGUMENT', `规则 ${id} direction 仅支持 DECLINE/BELOW`);
        out.direction = obj.direction;
      }
      if (obj.requireComparable !== undefined) {
        if (typeof obj.requireComparable !== 'boolean') throw new AppError('INVALID_ARGUMENT', `规则 ${id} requireComparable 必须是布尔值`);
        out.requireComparable = obj.requireComparable;
      }
      if (obj.rankScope !== undefined) {
        if (typeof obj.rankScope !== 'string' || !SCOPE_TYPES.has(obj.rankScope)) throw new AppError('INVALID_ARGUMENT', `规则 ${id} rankScope 非法`);
        out.rankScope = obj.rankScope;
      }
      if (obj.scoreBasis !== undefined) {
        if (typeof obj.scoreBasis !== 'string' || !SCORE_BASES.has(obj.scoreBasis)) throw new AppError('INVALID_ARGUMENT', `规则 ${id} scoreBasis 非法`);
        out.scoreBasis = obj.scoreBasis;
      }
      if (obj.subjectCode !== undefined) out.subjectCode = assertSafeText(obj.subjectCode, `规则 ${id} subjectCode`, 64);
      if (obj.tagId !== undefined) out.tagId = assertSafeText(obj.tagId, `规则 ${id} tagId`, 80);
      if (obj.description !== undefined) out.description = assertSafeText(obj.description, `规则 ${id} description`, 300);
      return out;
    }),
  };
}

function isForbiddenDirectory(rawDir: string): boolean {
  const dir = rawDir.trim();
  if (!dir || hasControlChars(dir) || dir.startsWith('=') || dir.toLowerCase().startsWith('javascript:')) return true;
  // UNC paths (\\server\share or //server/share)
  if (/^\\\\/.test(dir) || /^\/\//.test(dir)) return true;
  // Bare drive root like C:\ or D:/
  if (/^[A-Za-z]:[\\/]*$/.test(dir)) return true;
  // POSIX root
  if (dir === '/') return true;

  const norm = (s: string) => s.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  const nDir = norm(dir);
  const forbiddenRoots = [
    process.env.windir,
    process.env.SystemRoot,
    'C:\\Windows',
    '/etc',
    '/usr',
    '/bin',
    '/sbin',
    '/System',
  ].filter((s): s is string => Boolean(s)).map(norm);
  for (const root of forbiddenRoots) {
    if (root && (nDir === root || nDir.startsWith(root + '/'))) return true;
  }
  return false;
}

function normalizeScheduledBackup(raw: unknown, existing: unknown): Record<string, unknown> {
  const obj = assertPlainObject(raw, 'scheduledBackup');
  assertAllowedKeys(obj, ['enabled', 'intervalHours', 'retentionCount', 'includeConversations', 'directory'], 'scheduledBackup');
  const prev = isPlainObject(existing) ? (existing as Record<string, unknown>) : {};
  const merged = mergeObjects({
    enabled: false,
    intervalHours: 24,
    retentionCount: 7,
    includeConversations: false,
  }, prev);
  const next = mergeObjects(merged, obj);

  if (typeof next.enabled !== 'boolean') throw new AppError('INVALID_ARGUMENT', 'scheduledBackup.enabled 必须是布尔值');
  if (next.includeConversations !== undefined && typeof next.includeConversations !== 'boolean') {
    throw new AppError('INVALID_ARGUMENT', 'scheduledBackup.includeConversations 必须是布尔值');
  }
  const intervalHours = assertNumberInRange(next.intervalHours, 'scheduledBackup.intervalHours', 1, 720);
  const retentionCount = assertNumberInRange(next.retentionCount, 'scheduledBackup.retentionCount', 1, 50, true);

  const out: Record<string, unknown> = {
    enabled: next.enabled,
    intervalHours,
    retentionCount,
    includeConversations: next.includeConversations !== undefined ? next.includeConversations : false,
  };
  if (next.directory !== undefined && next.directory !== null) {
    if (typeof next.directory !== 'string') throw new AppError('INVALID_ARGUMENT', 'scheduledBackup.directory 必须是字符串');
    const dir = next.directory.trim();
    if (isForbiddenDirectory(dir)) throw new AppError('INVALID_ARGUMENT', 'scheduledBackup.directory 禁止 UNC 路径或系统根目录');
    if (dir.length > 500) throw new AppError('INVALID_ARGUMENT', 'scheduledBackup.directory 过长');
    out.directory = dir;
  }
  return out;
}

function normalizeRetention(raw: unknown, existing: unknown): Record<string, unknown> {
  const obj = assertPlainObject(raw, 'retention');
  assertAllowedKeys(obj, ['archiveAfterDays', 'sessionRetentionDays'], 'retention');
  const prev = isPlainObject(existing) ? (existing as Record<string, unknown>) : {};
  const out: Record<string, unknown> = {};
  for (const key of ['archiveAfterDays', 'sessionRetentionDays'] as const) {
    const val = obj[key] !== undefined ? obj[key] : prev[key];
    if (val !== undefined) out[key] = assertNumberInRange(val, `retention.${key}`, 1, 36500, true);
  }
  return out;
}

function normalizeUi(raw: unknown, existing: unknown): Record<string, unknown> {
  const obj = assertPlainObject(raw, 'ui');
  const prev = isPlainObject(existing) ? (existing as Record<string, unknown>) : {};
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(prev)) {
    if (!isSensitiveKey(k) && (v === null || typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean')) out[k] = v;
  }
  for (const [k, v] of Object.entries(obj)) {
    if (isSensitiveKey(k)) throw new AppError('INVALID_ARGUMENT', `ui 不允许敏感键：${k}`);
    if (!/^[A-Za-z][A-Za-z0-9_.:-]{0,79}$/.test(k)) throw new AppError('INVALID_ARGUMENT', `ui 键名非法：${k}`);
    if (v === null || typeof v === 'boolean') out[k] = v;
    else if (typeof v === 'number' && Number.isFinite(v)) out[k] = v;
    else if (typeof v === 'string') {
      if (v.length > 500 || v.trimStart().startsWith('=') || v.trimStart().toLowerCase().startsWith('javascript:') || hasControlChars(v)) {
        throw new AppError('INVALID_ARGUMENT', `ui.${k} 字符串值不安全或过长`);
      }
      out[k] = v;
    } else {
      throw new AppError('INVALID_ARGUMENT', `ui.${k} 仅允许安全标量（字符串/数值/布尔/null）`);
    }
  }
  return out;
}

function normalizePrivacy(raw: unknown, existing: unknown): Record<string, unknown> {
  const obj = assertPlainObject(raw, 'privacy');
  assertAllowedKeys(obj, ['minGroupSize', 'aiHistoryMode'], 'privacy');
  const prev = isPlainObject(existing) ? (existing as Record<string, unknown>) : {};
  const out: Record<string, unknown> = {};
  const minGroup = obj.minGroupSize !== undefined ? obj.minGroupSize : prev.minGroupSize;
  if (minGroup !== undefined) out.minGroupSize = assertNumberInRange(minGroup, 'privacy.minGroupSize', 2, 100, true);
  const mode = obj.aiHistoryMode !== undefined ? obj.aiHistoryMode : prev.aiHistoryMode;
  if (mode !== undefined) {
    if (mode !== 'OFF' && mode !== 'SESSION_ONLY' && mode !== 'PERSIST') throw new AppError('INVALID_ARGUMENT', "privacy.aiHistoryMode 仅支持 OFF/SESSION_ONLY/PERSIST");
    out.aiHistoryMode = mode;
  }
  return out;
}

function normalizeAiDefaults(raw: unknown, existing: unknown): Record<string, unknown> {
  const obj = assertPlainObject(raw, 'ai.defaults');
  assertAllowedKeys(obj, ['defaultProfileId', 'defaultMaxOutputTokens', 'defaultTimeoutMs', 'disabled', 'baseUrl'], 'ai.defaults');
  const prev = isPlainObject(existing) ? (existing as Record<string, unknown>) : {};
  const merged = mergeObjects(prev, obj);
  const out: Record<string, unknown> = {};

  if (merged.defaultProfileId !== undefined) out.defaultProfileId = assertSafeText(merged.defaultProfileId, 'ai.defaults.defaultProfileId', 80);
  if (merged.defaultMaxOutputTokens !== undefined) {
    out.defaultMaxOutputTokens = assertNumberInRange(merged.defaultMaxOutputTokens, 'ai.defaults.defaultMaxOutputTokens', 1, 200000, true);
  }
  if (merged.defaultTimeoutMs !== undefined) {
    out.defaultTimeoutMs = assertNumberInRange(merged.defaultTimeoutMs, 'ai.defaults.defaultTimeoutMs', 100, 3_600_000, true);
  }
  if (merged.disabled !== undefined) {
    if (typeof merged.disabled !== 'boolean') throw new AppError('INVALID_ARGUMENT', 'ai.defaults.disabled 必须是布尔值');
    out.disabled = merged.disabled;
  }
  if (merged.baseUrl !== undefined) {
    if (typeof merged.baseUrl !== 'string') throw new AppError('INVALID_ARGUMENT', 'ai.defaults.baseUrl 必须是字符串');
    const trimmed = merged.baseUrl.trim();
    if (!trimmed || trimmed.length > 500 || hasControlChars(trimmed) || EMBEDDED_CREDENTIAL_RE.test(trimmed)) {
      throw new AppError('INVALID_ARGUMENT', 'ai.defaults.baseUrl 非法或包含内嵌凭据');
    }
    let parsed: URL;
    try { parsed = new URL(trimmed); } catch { throw new AppError('INVALID_ARGUMENT', 'ai.defaults.baseUrl 不是合法 URL'); }
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') throw new AppError('INVALID_ARGUMENT', 'ai.defaults.baseUrl 仅支持 http/https');
    if (parsed.username || parsed.password || trimmed.includes('@')) {
      throw new AppError('INVALID_ARGUMENT', 'ai.defaults.baseUrl 禁止包含 user:pass@ 凭据');
    }
    out.baseUrl = trimmed;
  }
  return out;
}

function normalizeValueForKey(key: string, raw: unknown, existing: unknown): unknown {
  switch (key) {
    case 'thresholds': return normalizeThresholds(raw, existing);
    case 'attention.rules': return normalizeAttentionRules(raw).rules;
    case 'scheduledBackup': return normalizeScheduledBackup(raw, existing);
    case 'retention': return normalizeRetention(raw, existing);
    case 'ui': return normalizeUi(raw, existing);
    case 'privacy': return normalizePrivacy(raw, existing);
    case 'ai.defaults': return normalizeAiDefaults(raw, existing);
    default:
      throw new AppError('INVALID_ARGUMENT', `非白名单设置键：${key}`);
  }
}

export function getSafeSettings(ctx: ServiceContext): Record<string, unknown> {
  return readStoredSettings(ctx.dbm.db);
}

export function updateSafeSettings(ctx: ServiceContext, input: {
  settings: Record<string, unknown>;
  guard: WriteGuard;
  reason?: string;
}): { settings: Record<string, unknown>; dataRevision: number } {
  if (!input || !isPlainObject(input.settings)) throw new AppError('INVALID_ARGUMENT', 'settings 必须是普通对象');
  const settings = input.settings;
  if (!input.guard || !Number.isInteger(input.guard.expectedRevision) || input.guard.expectedRevision < 0) {
    throw new AppError('INVALID_ARGUMENT', '必须提供有效的 expectedRevision 写保护');
  }

  // Strict pre-transaction checks: non-whitelist keys and any nested secrets must fail without DB writes.
  for (const key of Object.keys(settings)) {
    if (!TOP_LEVEL_WHITELIST.has(key)) {
      throw new AppError('INVALID_ARGUMENT', `非白名单设置键（已拒绝且未写入）：${key}`);
    }
  }
  scanNoSecrets(settings, 'settings', new WeakSet(), 0);

  const ts = new Date().toISOString();
  const reason = (typeof input.reason === 'string' && input.reason.trim()) || input.guard.reason || '更新安全偏好设置';
  const res = ctx.dbm.transact(input.guard.expectedRevision, 'MANUAL', reason, (tx) => {
    const entries = Object.entries(settings);
    const prepared: Array<{ key: string; value: unknown }> = [];
    for (const [key, raw] of entries) {
      const row = tx.db.prepare('SELECT value_json FROM app_setting WHERE key=?').get(key) as { value_json: string } | undefined;
      const existing = row ? parseStoredValue(row.value_json) : undefined;
      // Wrap rules array normalization cleanly: normalizeValueForKey('attention.rules') unwraps .rules.
      const value = normalizeValueForKey(key, raw, existing);
      prepared.push({ key, value });
    }

    for (const item of prepared) {
      const before = tx.db.prepare('SELECT * FROM app_setting WHERE key=?').get(item.key) as Record<string, unknown> | undefined;
      const valueJson = JSON.stringify(item.value);
      if (before) {
        const patch = { value_json: valueJson, revision: tx.nextRevision, updated_at: ts };
        tx.updateRow('app_setting', item.key, patch);
        tx.record({ entityType: 'app_setting', entityId: item.key, operation: 'UPDATE', before, after: { ...before, ...patch } });
      } else {
        const row = { key: item.key, value_json: valueJson, revision: tx.nextRevision, created_at: ts, updated_at: ts };
        tx.insertRow('app_setting', row);
        tx.record({ entityType: 'app_setting', entityId: item.key, operation: 'INSERT', before: null, after: row });
      }
    }
    return true;
  }, { alwaysBump: true });

  if (res.changed) notifyMutation(ctx, res.dataRevision, 'settings');
  return { settings: getSafeSettings(ctx), dataRevision: res.dataRevision };
}

export function getStorageSummary(ctx: ServiceContext): {
  workspaceId: string;
  schemaVersion: number;
  dataRevision: number;
  counts: Record<string, number>;
  ai: { sessions: number; messages: number };
  settings: Record<string, unknown>;
} {
  const db = ctx.dbm.db;
  const counts: Record<string, number> = {};
  for (const table of STORAGE_TABLES) {
    counts[table] = (db.prepare(`SELECT COUNT(*) AS c FROM "${table}"`).get() as { c: number }).c;
  }
  return {
    workspaceId: ctx.dbm.workspaceId,
    schemaVersion: ctx.dbm.getSchemaVersion(),
    dataRevision: ctx.dbm.getDataRevision(),
    counts,
    ai: { sessions: counts.ai_session || 0, messages: counts.ai_message || 0 },
    settings: getSafeSettings(ctx),
  };
}
