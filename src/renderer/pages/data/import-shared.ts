export const SELECT_COMMON = { showSearch: true, optionFilterProp: 'label' as const, size: 'small' as const };

export const ADAPTER_LABELS: Record<string, string> = {
  'roster.v1': '花名册（roster.v1）',
  'exam.summary.v1': '24列总成绩（exam.summary.v1）',
  'exam.ranked-summary.v1': '含排名多级表头（exam.ranked-summary.v1）',
  'exam.history-analysis.v1': '历史学科分析（exam.history-analysis.v1）',
  'mapped.generic.v1': '通用映射（mapped.generic.v1）'
};

export const SUBJECT_ALIAS_MAP: Record<string, string> = {
  '语文': 'chinese', '数学': 'math', '英语': 'english', '外语': 'english',
  '政治': 'politics', '思想政治': 'politics', '历史': 'history', '地理': 'geography',
  '物理': 'physics', '化学': 'chemistry', '生物': 'biology', '日语': 'japanese', '俄语': 'russian', '技术': 'technology'
};

export const SUBJECT_MAX_POINTS: Record<string, number> = {
  chinese: 150, math: 150, english: 150, politics: 100, history: 100, geography: 100,
  physics: 100, chemistry: 100, biology: 100, japanese: 150, russian: 150, technology: 100
};

export const BUSY_PHASES = ['DISCOVERING', 'PARSING', 'VALIDATING', 'COMMITTING'];
export const isBusyPhase = (p?: string | null): boolean => Boolean(p && BUSY_PHASES.includes(p));

export function normItems(res: any): any[] {
  if (Array.isArray(res)) return res;
  return Array.isArray(res?.items) ? res.items : [];
}

export function colLetter(index: number): string {
  let n = Math.max(0, Math.floor(Number(index) || 0));
  let s = '';
  while (true) {
    s = String.fromCharCode(65 + (n % 26)) + s;
    n = Math.floor(n / 26) - 1;
    if (n < 0) break;
  }
  return s;
}

export function formatBytes(bytes: number | null | undefined): string {
  if (bytes === null || bytes === undefined || !Number.isFinite(Number(bytes))) return '—';
  const b = Number(bytes);
  if (b < 1024) return `${b} B`;
  if (b < 1024 * 1024) return `${(b / 1024).toFixed(1)} KB`;
  if (b < 1024 * 1024 * 1024) return `${(b / (1024 * 1024)).toFixed(2)} MB`;
  return `${(b / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

export function parseJsonSafe(text: unknown, fallback: any = null): any {
  if (typeof text !== 'string' || !text.trim()) return fallback;
  try { return JSON.parse(text); } catch { return fallback; }
}

const VALID_TARGETS = new Set([
  'student.name', 'student.identifier', 'score', 'rank', 'question', 'groupStat', 'questionScore',
  'wrongList', 'selectionGroup', 'classLabel', 'status'
]);
const VALID_VALUE_STATUS = new Set(['VALID', 'ABSENT', 'NOT_SELECTED', 'NOT_SCANNED', 'MISSING', 'PENDING']);
const VALID_SCORE_BASIS = new Set(['RAW', 'ASSIGNED', 'SOURCE_COMPOSITE', 'OTHER']);
const VALID_PURPOSE = new Set(['ROSTER', 'SCORES', 'RANKS', 'QUESTION_STATS', 'GROUP_STATS', 'UNKNOWN']);
const VALID_LIST_SEMANTICS = new Set(['ALL_SUB_FULL_SCORE_STUDENTS_LISTED', 'ZERO_ONLY', 'UNKNOWN']);

/**
 * Build a strict-schema compliant ConfirmedMapping: strips helper fields (confidence, matchLevel, etc.)
 * so strict Zod schemas in IPC never reject generated or suggested mappings, and keeps semantic values string-only.
 */
export function sanitizeMapping(input: any): any {
  const src = input && typeof input === 'object' ? input : {};
  const headerRows = (Array.isArray(src.headerRows) && src.headerRows.length ? src.headerRows : [0])
    .map((n: any) => Math.max(0, Math.floor(Number(n) || 0))).slice(0, 20);

  const sheetSelectors = (Array.isArray(src.sheetSelectors) ? src.sheetSelectors : [])
    .filter((s: any) => s && typeof s.sheetName === 'string' && s.sheetName.trim())
    .slice(0, 50)
    .map((s: any) => {
      const out: any = { sheetName: String(s.sheetName).trim().slice(0, 200) };
      if (s.purpose && VALID_PURPOSE.has(s.purpose)) out.purpose = s.purpose;
      if (typeof s.range === 'string' && s.range) out.range = s.range.slice(0, 40);
      if (Array.isArray(s.headerRows) && s.headerRows.length) out.headerRows = s.headerRows.slice(0, 20).map((n: any) => Math.max(0, Math.floor(Number(n) || 0)));
      if (Number.isInteger(s.bodyStart) && s.bodyStart >= 0) out.bodyStart = s.bodyStart;
      if (Number.isInteger(s.bodyEnd) && s.bodyEnd >= 0) out.bodyEnd = s.bodyEnd;
      return out;
    });

  const bindings = (Array.isArray(src.bindings) ? src.bindings : [])
    .filter((b: any) => b && VALID_TARGETS.has(b.target))
    .slice(0, 600)
    .map((b: any) => {
      const semantic: Record<string, string> = {};
      if (b.semantic && typeof b.semantic === 'object') {
        for (const [k, v] of Object.entries(b.semantic)) {
          if (!k || k.length > 40 || v === undefined || v === null) continue;
          const sv = String(v);
          if (sv.length <= 200) semantic[k] = sv;
        }
      }
      return {
        columnIndex: Math.min(511, Math.max(0, Math.floor(Number(b.columnIndex) || 0))),
        headerPath: (Array.isArray(b.headerPath) && b.headerPath.length ? b.headerPath : [colLetter(b.columnIndex)])
          .slice(0, 10).map((h: any) => String(h ?? '').slice(0, 200)),
        target: b.target,
        semantic,
        required: Boolean(b.required)
      };
    });

  const srcOpt = src.options && typeof src.options === 'object' ? src.options : {};
  const options: any = {};
  if (Array.isArray(srcOpt.headerRows) && srcOpt.headerRows.length) {
    options.headerRows = srcOpt.headerRows.slice(0, 20).map((n: any) => Math.max(0, Math.floor(Number(n) || 0)));
  }
  if (srcOpt.scoreBasisDefault && VALID_SCORE_BASIS.has(srcOpt.scoreBasisDefault)) options.scoreBasisDefault = srcOpt.scoreBasisDefault;
  if (srcOpt.statusDictionary && typeof srcOpt.statusDictionary === 'object') {
    const sd: Record<string, string> = {};
    for (const [k, v] of Object.entries(srcOpt.statusDictionary)) {
      if (k && k.length <= 40 && typeof v === 'string' && VALID_VALUE_STATUS.has(v)) sd[k] = v;
    }
    if (Object.keys(sd).length) options.statusDictionary = sd;
  }
  if (srcOpt.maxScores && typeof srcOpt.maxScores === 'object') {
    const ms: Record<string, number> = {};
    for (const [k, v] of Object.entries(srcOpt.maxScores)) {
      if (k && k.length <= 40 && typeof v === 'number' && Number.isFinite(v) && v >= 0) ms[k] = v;
    }
    if (Object.keys(ms).length) options.maxScores = ms;
  }
  if (srcOpt.listSemantics && VALID_LIST_SEMANTICS.has(srcOpt.listSemantics)) options.listSemantics = srcOpt.listSemantics;
  if (['EXAM_SUBJECT_VALID_SCORES', 'IMPORT_PARTICIPANTS', 'EXPLICIT_LIST'].includes(srcOpt.confirmedEffectiveSetSource)) {
    options.confirmedEffectiveSetSource = srcOpt.confirmedEffectiveSetSource;
  }
  if (typeof srcOpt.allowPartial === 'boolean') options.allowPartial = srcOpt.allowPartial;
  if (!Object.keys(options).length) options.scoreBasisDefault = 'RAW';

  const out: any = {
    schemaVersion: 1,
    adapterId: String(src.adapterId || 'mapped.generic.v1').slice(0, 40),
    adapterVersion: String(src.adapterVersion || '1.0.0').slice(0, 20),
    fileKind: String(src.fileKind || 'SCORES').slice(0, 40),
    sheetSelectors,
    headerRows,
    bindings,
    options
  };
  if (typeof src.ruleId === 'string' && src.ruleId.trim()) out.ruleId = src.ruleId.trim().slice(0, 80);
  if (Number.isInteger(src.ruleVersion) && src.ruleVersion >= 1) out.ruleVersion = src.ruleVersion;
  return out;
}

export function extractRuleMapping(ruleRow: any): any | null {
  if (!ruleRow || typeof ruleRow !== 'object') return null;
  const candidates = [ruleRow.mapping, ruleRow.rule, ruleRow.ruleJson, ruleRow.rule_json, ruleRow.rule_payload, ruleRow.mappingJson, ruleRow.mapping_json];
  for (const c of candidates) {
    const obj = typeof c === 'string' ? parseJsonSafe(c) : c;
    if (obj && typeof obj === 'object' && Array.isArray(obj.bindings)) return sanitizeMapping(obj);
  }
  if (Array.isArray(ruleRow.bindings)) return sanitizeMapping(ruleRow);
  return null;
}

export function formatLocator(loc: any, fallback?: any): string {
  const l = loc || fallback;
  if (!l || typeof l !== 'object') return typeof l === 'string' ? l : '—';
  const parts: string[] = [];
  if (l.sheetName) parts.push(String(l.sheetName));
  if (l.rowNumber) parts.push(`第${l.rowNumber}行`);
  if (l.cellRange) parts.push(String(l.cellRange));
  if (l.columnLabel) parts.push(`列:${l.columnLabel}`);
  if (!parts.length && l.locator && typeof l.locator === 'object') return formatLocator(l.locator);
  return parts.join(' ') || '—';
}

export function formatDisplayObject(d: any): string {
  if (d === null || d === undefined) return '—';
  if (typeof d !== 'object') return String(d);
  try {
    return Object.entries(d).map(([k, v]) => {
      const val = v !== null && typeof v === 'object' ? JSON.stringify(v) : String(v ?? '');
      return `${k}=${val.length > 60 ? val.slice(0, 60) + '…' : val}`;
    }).join('；');
  } catch {
    return String(d);
  }
}
