import type { ConfirmedMapping, FieldBinding } from '../../../shared/contracts/import';
import { HISTORY_RAW_METRIC, HISTORY_SUBJECT } from '../../../shared/history-domain';

export interface PendingSource { token: string; displayName: string; sizeBytes?: number }

export const ADAPTER_LABELS: Record<string, string> = {
  'exam.summary.v1': '普通成绩汇总表',
  'exam.ranked-summary.v1': '含排名成绩汇总表',
  'roster.v1': '学生花名册',
  'exam.history-analysis.v1': '历史学科分析（含逐题/名单）',
  'mapped.generic.v1': '通用表格映射'
};

export function adapterLabel(id: string | null | undefined): string {
  if (!id) return '未识别格式';
  return ADAPTER_LABELS[id] || id;
}

export function isBusyPhase(phase: string | undefined | null): boolean {
  return ['DISCOVERING', 'PARSING', 'VALIDATING', 'COMMITTING'].includes(String(phase || ''));
}

export function phaseLabel(phase: string): string {
  const map: Record<string, string> = {
    DISCOVERING: '正在读取文件', PARSING: '正在解析工作簿', NEEDS_MAPPING: '需要手动匹配列',
    VALIDATING: '正在校验候选与异常', NEEDS_RESOLUTION: '需要教师确认异常', READY: '识别完成，可预览确认',
    COMMITTING: '正在原子提交', COMMITTED: '已提交', CANCELLED: '已取消', FAILED: '失败', REVERTED: '已撤回'
  };
  return map[phase] || phase || '—';
}

export function todayLocalIso(): string {
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

export function defaultAcademicYear(): string {
  const d = new Date();
  const y = d.getFullYear();
  return d.getMonth() + 1 >= 9 ? `${y}-${y + 1}` : `${y - 1}-${y}`;
}

/** Split pasted table text (tab / comma / Chinese comma) into rows of cells. */
export function splitPastedTable(text: string): string[][] {
  const lines = text.replace(/\r\n?/g, '\n').split('\n').map((l) => l.trimEnd()).filter((l) => l.trim().length > 0);
  return lines.map((line) => (line.includes('\t') ? line.split('\t') : line.split(/[,，]/)).map((c) => c.trim()));
}

export interface HistoryPasteMappingResult {
  mapping: ConfirmedMapping;
  headers: string[];
  recognized: Array<{ columnIndex: number; header: string; target: string; label: string }>;
  ignored: string[];
  warnings: string[];
}

/**
 * Friendly paste mapping for history teachers: detects name / identifier / class / history score / history rank columns
 * and ignores other-subject columns. No JSON typing required.
 */
export function buildHistoryPasteMapping(text: string, opts: { kind: 'EXAM' | 'ROSTER'; maxPoints?: number | null }): HistoryPasteMappingResult {
  const rows = splitPastedTable(text);
  if (rows.length < 2) throw new Error('粘贴内容至少需要一行表头和一行数据');
  const headers = rows[0];
  const bindings: FieldBinding[] = [];
  const recognized: HistoryPasteMappingResult['recognized'] = [];
  const ignored: string[] = [];
  const warnings: string[] = [];
  if (opts.kind === 'ROSTER') {
    headers.forEach((h, idx) => {
      if (/姓名|学生/.test(h)) {
        bindings.push({ columnIndex: idx, headerPath: [h], target: 'student.name', semantic: {}, required: true });
        recognized.push({ columnIndex: idx, header: h, target: 'student.name', label: '姓名' });
      } else if (/学号|考号|考生号|准考证|编号/.test(h)) {
        const kind = /学号/.test(h) ? 'STUDENT_NO' : 'CANDIDATE_NO';
        bindings.push({ columnIndex: idx, headerPath: [h], target: 'student.identifier', semantic: { kind }, required: false });
        recognized.push({ columnIndex: idx, header: h, target: 'student.identifier', label: '编号' });
      } else if (/班级/.test(h)) {
        bindings.push({ columnIndex: idx, headerPath: [h], target: 'classLabel', semantic: {}, required: false });
        recognized.push({ columnIndex: idx, header: h, target: 'classLabel', label: '班级' });
      } else {
        ignored.push(h || `第${idx + 1}列`);
      }
    });
    if (!bindings.some((b) => b.target === 'student.name')) throw new Error('未在表头中找到“姓名”列，请检查首行是否为列名');
    return {
      mapping: {
        schemaVersion: 1, adapterId: 'mapped.generic.v1', adapterVersion: '1.0.0', fileKind: 'ROSTER',
        sheetSelectors: [], headerRows: [0], bindings,
        options: { scoreBasisDefault: 'RAW', statusDictionary: { 缺考: 'ABSENT', 未选考: 'NOT_SELECTED', 未扫描: 'NOT_SCANNED' } }
      },
      headers, recognized, ignored, warnings
    };
  }
  let hasScore = false;
  const rankedHeaders = headers.filter((h) => /排名|名次/.test(h));
  headers.forEach((h, idx) => {
    const clean = h.replace(/\s+/g, '');
    if (/^姓名$|学生姓名|^学生$/.test(clean)) {
      bindings.push({ columnIndex: idx, headerPath: [h], target: 'student.name', semantic: {}, required: true });
      recognized.push({ columnIndex: idx, header: h, target: 'student.name', label: '姓名' });
    } else if (/考号|准考证|考生号/.test(clean)) {
      bindings.push({ columnIndex: idx, headerPath: [h], target: 'student.identifier', semantic: { kind: 'CANDIDATE_NO' }, required: false });
      recognized.push({ columnIndex: idx, header: h, target: 'student.identifier', label: '考号' });
    } else if (/学号/.test(clean)) {
      bindings.push({ columnIndex: idx, headerPath: [h], target: 'student.identifier', semantic: { kind: 'STUDENT_NO' }, required: false });
      recognized.push({ columnIndex: idx, header: h, target: 'student.identifier', label: '学号' });
    } else if (/班级|行政班/.test(clean)) {
      bindings.push({ columnIndex: idx, headerPath: [h], target: 'classLabel', semantic: {}, required: false });
      recognized.push({ columnIndex: idx, header: h, target: 'classLabel', label: '班级' });
    } else if (/历史/.test(clean) && /排名|名次/.test(clean)) {
      const scope = /班/.test(clean) ? 'CLASS' : /校/.test(clean) ? 'SCHOOL' : /区|县/.test(clean) ? 'DISTRICT' : /市/.test(clean) ? 'CITY' : /省/.test(clean) ? 'PROVINCE' : 'SCHOOL';
      bindings.push({ columnIndex: idx, headerPath: [h], target: 'rank', semantic: { scopeType: scope, metricCode: 'subject:history:raw' }, required: false });
      recognized.push({ columnIndex: idx, header: h, target: 'rank', label: `历史排名（${scope}）` });
    } else if (/^历史(学科)?(原始分|成绩|分数)?$|历史得分|历史分/.test(clean)) {
      if (hasScore) { ignored.push(h); return; }
      hasScore = true;
      const maxScore = opts.maxPoints && opts.maxPoints > 0 ? String(opts.maxPoints) : '';
      bindings.push({
        columnIndex: idx, headerPath: [h], target: 'score',
        semantic: { kind: 'SUBJECT', subjectCode: HISTORY_SUBJECT, scoreBasis: 'RAW', ...(maxScore ? { maxScore } : {}) }, required: false
      });
      recognized.push({ columnIndex: idx, header: h, target: 'score', label: '历史原始分' });
    } else if (/缺考|状态/.test(clean)) {
      // Status columns are parsed via value dictionary only when the adapter supports it; ignore by default.
      ignored.push(h || `第${idx + 1}列`);
    } else {
      ignored.push(h || `第${idx + 1}列`);
    }
  });
  if (!bindings.some((b) => b.target === 'student.name')) throw new Error('未在表头中找到“姓名”列，请检查首行是否为列名');
  if (!hasScore) throw new Error('未在表头中找到“历史/历史成绩/历史原始分”列，请检查表头或使用“手动匹配列”');
  if (!bindings.some((b) => b.target === 'rank') && rankedHeaders.length) warnings.push('表头含排名列但未明确含“历史”，未自动纳入排名');
  if (opts.maxPoints && opts.maxPoints > 0) warnings.push(`已按考试满分 ${opts.maxPoints} 分作为历史列满分`);
  else warnings.push('考试满分尚未确认：保留历史原始分，暂不计算得分率，导入后可在考试数据详情确认满分');
  return {
    mapping: {
      schemaVersion: 1, adapterId: 'mapped.generic.v1', adapterVersion: '1.0.0', fileKind: 'SCORES',
      sheetSelectors: [], headerRows: [0], bindings,
      options: { scoreBasisDefault: 'RAW', statusDictionary: { 缺考: 'ABSENT', 未选考: 'NOT_SELECTED', 未扫描: 'NOT_SCANNED' } }
    },
    headers, recognized, ignored, warnings
  };
}

export interface ManualColumnRow {
  key: string;
  columnIndex: number;
  header: string;
  target: 'ignore' | 'student.name' | 'student.identifier' | 'score' | 'rank' | 'classLabel';
  idKind: 'CANDIDATE_NO' | 'STUDENT_NO';
  scopeType: 'CLASS' | 'SCHOOL' | 'DISTRICT' | 'CITY' | 'PROVINCE';
  scoreBasis: 'RAW' | 'OTHER';
  maxScore: string;
  required: boolean;
}

export function manualRowsFromDraft(draft: any, defaultMaxPoints?: number | null): ManualColumnRow[] {
  const mapping = draft?.mapping;
  const bindings: any[] = Array.isArray(mapping?.bindings) ? mapping.bindings : [];
  if (!bindings.length) return [];
  return bindings.map((b, idx) => {
    const t = String(b.target || '');
    const target: ManualColumnRow['target'] = t === 'student.name' ? 'student.name' : t === 'student.identifier' ? 'student.identifier' : t === 'score' ? 'score' : t === 'rank' ? 'rank' : t === 'classLabel' ? 'classLabel' : 'ignore';
    const isHistory = String(b.semantic?.subjectCode || '') === HISTORY_SUBJECT || String(b.semantic?.metricCode || '').includes('history');
    return {
      key: `${idx}-${b.columnIndex ?? idx}`,
      columnIndex: Number(b.columnIndex ?? idx),
      header: Array.isArray(b.headerPath) && b.headerPath.length ? b.headerPath[b.headerPath.length - 1] : `第${Number(b.columnIndex ?? idx) + 1}列`,
      target: (target === 'score' || target === 'rank') && !isHistory && b.semantic?.subjectCode ? 'ignore' : target,
      idKind: b.semantic?.kind === 'STUDENT_NO' ? 'STUDENT_NO' : 'CANDIDATE_NO',
      scopeType: ['CLASS', 'SCHOOL', 'DISTRICT', 'CITY', 'PROVINCE'].includes(b.semantic?.scopeType) ? b.semantic.scopeType : 'SCHOOL',
      scoreBasis: b.semantic?.scoreBasis === 'OTHER' ? 'OTHER' : 'RAW',
      maxScore: b.semantic?.maxScore ? String(b.semantic.maxScore) : (defaultMaxPoints && defaultMaxPoints > 0 ? String(defaultMaxPoints) : ''),
      required: Boolean(b.required)
    };
  });
}

export function buildMappingFromManualRows(rows: ManualColumnRow[], draft: any, opts: { kind: 'EXAM' | 'ROSTER' }): ConfirmedMapping {
  const draftMapping = draft?.mapping || {};
  const bindings: FieldBinding[] = rows.filter((r) => r.target !== 'ignore').map((r) => {
    let semantic: Record<string, string> = {};
    if (r.target === 'student.identifier') semantic = { kind: r.idKind || 'CANDIDATE_NO' };
    else if (r.target === 'score') semantic = { kind: 'SUBJECT', subjectCode: HISTORY_SUBJECT, scoreBasis: r.scoreBasis || 'RAW', ...(r.maxScore.trim() ? { maxScore: r.maxScore.trim() } : {}) };
    else if (r.target === 'rank') semantic = { scopeType: r.scopeType || 'SCHOOL', metricCode: 'subject:history:raw' };
    return { columnIndex: r.columnIndex, headerPath: [r.header], target: r.target as FieldBinding['target'], semantic, required: Boolean(r.required) };
  });
  const headerRows = Array.isArray(draftMapping.headerRows) && draftMapping.headerRows.length ? draftMapping.headerRows : [0];
  return {
    schemaVersion: 1,
    adapterId: String(draftMapping.adapterId || 'mapped.generic.v1'),
    adapterVersion: String(draftMapping.adapterVersion || '1.0.0'),
    fileKind: String(draftMapping.fileKind || (opts.kind === 'ROSTER' ? 'ROSTER' : 'SCORES')),
    sheetSelectors: Array.isArray(draftMapping.sheetSelectors) ? draftMapping.sheetSelectors : [],
    headerRows,
    bindings,
    options: { ...(draftMapping.options || {}), scoreBasisDefault: 'RAW', statusDictionary: { 缺考: 'ABSENT', 未选考: 'NOT_SELECTED', 未扫描: 'NOT_SCANNED', ...(draftMapping.options?.statusDictionary || {}) } }
  };
}

const OTHER_SUBJECT_HEADER_RE = /语文|数学|英语|外语|物理|化学|生物|政治|地理/;
const DEFAULT_TEMPLATE_STATUS_DICT: Record<string, 'ABSENT' | 'NOT_SELECTED' | 'NOT_SCANNED' | 'PENDING'> = {
  缺考: 'ABSENT', 未考: 'ABSENT', 未选考: 'NOT_SELECTED', 未扫描: 'NOT_SCANNED', 待补: 'PENDING'
};

function bindingHeaderText(b: FieldBinding): string {
  return (b.headerPath || []).join('');
}

/**
 * Turn a parser-suggested mapping draft into a strict history-only mapping that teachers can
 * confirm with one click ("确认自动映射"): other subjects are dropped, history scores default to RAW,
 * ranks bind to subject:history:raw, and standard status words are recognized.
 * Returns null when required history fields are missing so the UI falls back to manual mapping.
 */
export function prepareSuggestedMappingForHistory(draft: any, opts?: { kind?: 'EXAM' | 'ROSTER' }): ConfirmedMapping | null {
  const raw = draft?.mapping;
  if (!raw || typeof raw !== 'object') return null;
  const adapterId = String(raw.adapterId || 'mapped.generic.v1');
  const kind = opts?.kind || (raw.fileKind === 'ROSTER' ? 'ROSTER' : 'EXAM');
  const rawOptions = (raw.options && typeof raw.options === 'object' ? raw.options : {}) as Record<string, unknown>;

  const kept: FieldBinding[] = [];
  for (const b of Array.isArray(raw.bindings) ? raw.bindings : []) {
    const src = b as FieldBinding;
    const header = bindingHeaderText(src);
    let semantic: Record<string, string> = Object.fromEntries(
      Object.entries(src.semantic || {}).map(([k, v]) => [k, String(v)])
    );
    if (adapterId === 'mapped.generic.v1') {
      if (src.target === 'score') {
        const sc = String(semantic.subjectCode || '');
        // History-only domain: drop other-subject score columns instead of importing them.
        if (sc && sc !== HISTORY_SUBJECT) continue;
        if (!sc && OTHER_SUBJECT_HEADER_RE.test(header) && !/历史/.test(header)) continue;
        semantic = { kind: 'SUBJECT', metricCode: HISTORY_RAW_METRIC, subjectCode: HISTORY_SUBJECT, ...semantic, scoreBasis: semantic.scoreBasis || 'RAW' };
      } else if (src.target === 'rank') {
        if (OTHER_SUBJECT_HEADER_RE.test(header) && !/历史/.test(header)) continue;
        semantic = { metricCode: HISTORY_RAW_METRIC, ...semantic };
      }
    }
    kept.push({
      columnIndex: Number(src.columnIndex),
      headerPath: Array.isArray(src.headerPath) ? src.headerPath.map(String) : [],
      target: src.target,
      semantic,
      required: Boolean(src.required)
    });
  }

  const options: ConfirmedMapping['options'] = {
    ...(typeof rawOptions.scoreBasisDefault === 'string' ? { scoreBasisDefault: rawOptions.scoreBasisDefault as NonNullable<ConfirmedMapping['options']['scoreBasisDefault']> } : {}),
    ...(rawOptions.statusDictionary && typeof rawOptions.statusDictionary === 'object' ? { statusDictionary: rawOptions.statusDictionary as NonNullable<ConfirmedMapping['options']['statusDictionary']> } : {})
  };
  if (adapterId === 'mapped.generic.v1') {
    options.scoreBasisDefault = 'RAW';
    options.statusDictionary = { ...DEFAULT_TEMPLATE_STATUS_DICT, ...(options.statusDictionary || {}) };
  }

  const sheetSelectors = (Array.isArray(raw.sheetSelectors) ? raw.sheetSelectors : []).map((s: any) => ({
    sheetName: String(s?.sheetName || ''),
    ...(s?.purpose ? { purpose: s.purpose } : {}),
    ...(s?.range ? { range: String(s.range) } : {}),
    ...(Array.isArray(s?.headerRows) ? { headerRows: s.headerRows.map(Number) } : {}),
    ...(Number.isInteger(s?.bodyStart) ? { bodyStart: s.bodyStart } : {}),
    ...(Number.isInteger(s?.bodyEnd) ? { bodyEnd: s.bodyEnd } : {})
  })).filter((s: { sheetName: string }) => s.sheetName);

  const mapping: ConfirmedMapping = {
    schemaVersion: 1,
    adapterId,
    adapterVersion: String(raw.adapterVersion || '1.0.0'),
    fileKind: String(raw.fileKind || (kind === 'ROSTER' ? 'ROSTER' : 'SCORES')),
    sheetSelectors,
    headerRows: (Array.isArray(raw.headerRows) ? raw.headerRows : [0]).map(Number),
    bindings: kept,
    options
  };
  const hasName = mapping.bindings.some((b) => b.target === 'student.name');
  const hasScore = mapping.bindings.some((b) => b.target === 'score' || b.target === 'questionScore' || b.target === 'groupStat');
  if (kind === 'ROSTER') return hasName ? mapping : null;
  return hasName && hasScore ? mapping : null;
}

export function issueFriendlyTitle(code: string): string {
  const map: Record<string, string> = {
    IDENTITY_CONFIRMATION_REQUIRED: '需要确认学生身份',
    BASIS_CONFIRMATION_REQUIRED: '需要确认历史分数口径',
    SCORE_CONFLICT: '同一场考试出现新旧分数冲突',
    EFFECTIVE_SET_UNCONFIRMED: '实考学生集合未确认',
    EFFECTIVE_SET_SIZE_MISMATCH: '实考集合人数与来源人数不一致',
    QUESTION_RECONSTRUCTION_UNVERIFIED: '逐题名单推断待确认',
    FILE_MAPPING_REQUIRED: '文件版式需要手动匹配列',
    FILE_CORRUPT: '文件损坏或无法解析',
    SCORE_INVALID: '存在非法分数',
    MAX_SCORE_UNKNOWN: '历史满分未知',
    CROSS_EXAM_MIXED: '目录中疑似混装多场考试'
  };
  if (!code) return '需要核对';
  if (map[code]) return map[code];
  if (code.includes('BASIS')) return '需要确认历史分数口径';
  if (code.includes('IDENTITY')) return '需要确认学生身份';
  if (code.includes('CONFLICT')) return '分数或来源冲突';
  if (code.includes('MAPPING')) return '文件版式需要手动匹配列';
  if (code.includes('EFFECTIVE_SET')) return '实考集合需确认';
  return code;
}

export function actionLabel(action: string): string {
  const map: Record<string, string> = {
    confirmBasis: '确认口径为原始分', useExisting: '保留已有值', useNew: '采用新值',
    confirmEffectiveSet: '确认实考集合', skipDerivedQuestions: '放弃未核实推断逐题分',
    create: '新建学生档案', link: '关联已有档案', skip: '跳过该记录', skipFile: '剔除该文件'
  };
  return map[action] || action;
}
