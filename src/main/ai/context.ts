import { z } from 'zod';
import { AppError } from '../../shared/contracts/common';
import { SUBJECT_ALIASES, type ScopeType } from '../../shared/contracts/domain';

const str = (max = 200) => z.string().max(max);
const idSchema = z.string().trim().min(1).max(80);
const isoDateSchema = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const scopeTypeSchema = z.enum(['CLASS', 'SCHOOL', 'DISTRICT', 'CITY', 'PROVINCE', 'OTHER']);

export const pageContextSchema = z
  .object({
    pageId: z.enum([
      'dashboard',
      'student-list',
      'student-detail',
      'exam-list',
      'exam-detail',
      'compare',
      'class-analysis',
      'question-analysis',
      'knowledge',
      'followup',
      'data',
      'reports',
      'settings'
    ]),
    workspaceId: idSchema,
    studentId: idSchema.optional(),
    classId: idSchema.optional(),
    examId: idSchema.optional(),
    baselineExamId: idSchema.optional(),
    subjectCode: str(40).optional(),
    metricCode: str(80).optional(),
    populationKey: str(120).optional(),
    rankScope: scopeTypeSchema.optional(),
    dateRange: z.object({ start: isoDateSchema, end: isoDateSchema }).strict().optional(),
    viewId: str(80).optional(),
    selectedEntityIds: z.array(idSchema).max(100).optional(),
    filters: z.record(z.string().max(60), z.union([str(200), z.array(str(100)).max(50), z.boolean()])),
    dataRevision: z.number().int().min(0),
    capturedAt: str(40)
  })
  .strict();

export const sessionScopeSchema = z
  .object({
    mode: z.enum(['FOLLOW_PAGE', 'PINNED', 'EXPLICIT_QUERY']),
    authorizedAccess: z
      .object({
        workspaceId: idSchema,
        allowedClassIds: z.array(idSchema).max(500).optional(),
        allowCrossClass: z.boolean()
      })
      .strict(),
    requestedScope: z.enum(['PAGE', 'STUDENT', 'EXAM', 'CLASS', 'SPECIFIED', 'WORKSPACE']),
    context: pageContextSchema,
    pinnedEntityIds: z.array(idSchema).max(20).optional()
  })
  .strict();

export const aiRequestSchema = z
  .object({
    sessionId: idSchema,
    clientRequestId: idSchema,
    userText: str(4000).refine((s) => s.trim().length > 0, '问题不能为空'),
    contextSnapshot: pageContextSchema,
    scopeSelection: z.enum(['PAGE', 'STUDENT', 'EXAM', 'CLASS', 'SPECIFIED', 'WORKSPACE']),
    scopeMode: z.enum(['FOLLOW_PAGE', 'PINNED', 'EXPLICIT_QUERY']).optional(),
    pinnedIds: z.array(idSchema).max(20).optional(),
    dataRevision: z.number().int().min(0),
    providerProfileId: idSchema,
    egressConsentId: str(120).optional(),
    allowLocalDeterministic: z.boolean().optional()
  })
  .strict();

type AliasKindPrefixMap = Record<string, string>;

const DEFAULT_PREFIXES: AliasKindPrefixMap = {
  student: 'stu',
  exam: 'exam',
  class: 'cls',
  cohort: 'co',
  question: 'q',
  tag: 'tag',
  subject: 'sub'
};

export interface AliasEntry {
  kind: string;
  realId: string;
  label?: string;
}

export class RunAliasRegistry {
  private readonly realToAlias = new Map<string, string>();
  private readonly aliasToEntry = new Map<string, AliasEntry>();
  private readonly counters = new Map<string, number>();
  private readonly prefixes: AliasKindPrefixMap;

  constructor(prefixes?: Partial<AliasKindPrefixMap>) {
    this.prefixes = { ...DEFAULT_PREFIXES };
    if (prefixes) {
      for (const [k, v] of Object.entries(prefixes)) {
        if (typeof v === 'string' && v) this.prefixes[k] = v;
      }
    }
  }

  private keyOf(kind: string, realId: string): string {
    return `${kind}::${realId}`;
  }

  register(kind: string, realId: string, label?: string): string {
    if (typeof kind !== 'string' || !kind || typeof realId !== 'string' || !realId) {
      throw new AppError('INVALID_ARGUMENT', '注册匿名引用需要有效的类型与内部标识');
    }
    const k = this.keyOf(kind, realId);
    const existing = this.realToAlias.get(k);
    if (existing) {
      const entry = this.aliasToEntry.get(existing)!;
      if (label !== undefined && entry.label === undefined) entry.label = label;
      return existing;
    }
    const prefix = this.prefixes[kind] || kind;
    const next = (this.counters.get(prefix) ?? 0) + 1;
    this.counters.set(prefix, next);
    const alias = `${prefix}_${next}`;
    this.realToAlias.set(k, alias);
    this.aliasToEntry.set(alias, { kind, realId, ...(label !== undefined ? { label } : {}) });
    return alias;
  }

  has(ref: string): boolean {
    return typeof ref === 'string' && this.aliasToEntry.has(ref);
  }

  getEntry(ref: string): AliasEntry | undefined {
    return this.aliasToEntry.get(ref);
  }

  resolveRef(ref: string, expectedKind?: string): string {
    if (typeof ref !== 'string' || !ref) {
      throw new AppError('INVALID_ARGUMENT', '匿名引用必须是非空字符串');
    }
    const entry = this.aliasToEntry.get(ref);
    if (!entry) {
      throw new AppError('INVALID_ARGUMENT', '匿名引用未在本次运行中签发或已被拒绝（拒绝伪造对象、真实ID或跨run引用）');
    }
    if (expectedKind && entry.kind !== expectedKind) {
      throw new AppError('INVALID_ARGUMENT', '匿名引用类型与目标参数要求不一致');
    }
    return entry.realId;
  }

  allRealIds(): string[] {
    return [...this.aliasToEntry.values()].map((e) => e.realId).filter(Boolean);
  }

  allAliases(): string[] {
    return [...this.aliasToEntry.keys()];
  }
}

const SORTED_SUBJECT_ALIASES = Object.keys(SUBJECT_ALIASES).sort((a, b) => b.length - a.length);

export function parseSubjectCodeFromText(text: string): string | undefined {
  if (typeof text !== 'string') return undefined;
  for (const alias of SORTED_SUBJECT_ALIASES) {
    if (text.includes(alias)) return SUBJECT_ALIASES[alias];
  }
  const lower = text.toLowerCase();
  const codes = ['chinese', 'math', 'english', 'politics', 'history', 'geography', 'physics', 'chemistry', 'biology', 'japanese'];
  for (const c of codes) {
    if (new RegExp(`\\b${c}\\b`).test(lower)) return c;
  }
  return undefined;
}

export function parseRankScopeFromText(text: string): ScopeType | undefined {
  if (typeof text !== 'string') return undefined;
  if (text.includes('市')) return 'CITY';
  if (text.includes('区') || text.includes('县')) return 'DISTRICT';
  if (text.includes('省')) return 'PROVINCE';
  if (/班名次|班排/.test(text)) return 'CLASS';
  return undefined;
}

export function parseChineseLimit(text: string, defaultLimit = 5, min = 1, max = 20): number {
  const cnMap: Record<string, number> = {
    零: 0,
    一: 1,
    二: 2,
    两: 2,
    三: 3,
    四: 4,
    五: 5,
    六: 6,
    七: 7,
    八: 8,
    九: 9
  };
  const parseCn = (s: string): number | null => {
    if (/^\d+$/.test(s)) return Number(s);
    if (s === '十') return 10;
    if (s.includes('十')) {
      const [a, b] = s.split('十');
      const tens = a ? (cnMap[a] ?? 1) : 1;
      const ones = b ? (cnMap[b] ?? 0) : 0;
      return tens * 10 + ones;
    }
    return s in cnMap ? cnMap[s] : null;
  };

  let found: number | null = null;
  const m1 = text.match(/前\s*(\d{1,3}|[一二两三四五六七八九十]{1,4})/);
  if (m1) found = parseCn(m1[1]);
  if (found === null) {
    const m2 = text.match(/(\d{1,3}|[一二两三四五六七八九十]{1,4})\s*(?:名|人|位|个|名同学|名学生)/);
    if (m2) found = parseCn(m2[1]);
  }
  if (found === null || !Number.isFinite(found)) found = defaultLimit;
  return Math.min(max, Math.max(min, Math.floor(found)));
}
