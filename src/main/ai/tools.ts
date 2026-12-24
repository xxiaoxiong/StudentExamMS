import { z } from 'zod';

export const CANONICAL_P0_TOOL_NAMES = [
  'resolve_entities',
  'get_exam_catalog',
  'get_student_profile',
  'get_student_trend',
  'compare_exams',
  'get_class_statistics',
  'compare_cohorts',
  'get_question_analysis',
  'get_type_trend',
  'get_attention_signals',
  'get_followup_summary',
  'get_data_quality',
  'get_evidence_details'
] as const;

export type CanonicalP0ToolName = (typeof CANONICAL_P0_TOOL_NAMES)[number];

export const P1_READ_TOOL_NAMES = ['get_knowledge_trend'] as const;
export type P1ReadToolName = (typeof P1_READ_TOOL_NAMES)[number];

export const RETRIEVAL_READ_TOOL_NAMES = [
  'get_workspace_overview',
  'list_directory',
  'get_exam_overview',
  'get_class_ranking',
  'get_question_catalog',
  'list_absentees',
  'get_followup_records',
  'search_workspace',
  'get_operation_history'
] as const;
export type RetrievalReadToolName = (typeof RETRIEVAL_READ_TOOL_NAMES)[number];

export const TOOL_ALIASES: Record<string, string> = {
  ...Object.fromEntries(RETRIEVAL_READ_TOOL_NAMES.map((n) => [n, n])),
  resolve_entities: 'resolve_entities',
  exam_catalog: 'get_exam_catalog',
  student_profile: 'get_student_profile',
  student_trend: 'get_student_trend',
  compare_exams: 'compare_exams',
  class_statistics: 'get_class_statistics',
  question_analysis: 'get_question_analysis',
  type_trend: 'get_type_trend',
  attention_signals: 'get_attention_signals',
  followup_summary: 'get_followup_summary',
  data_quality: 'get_data_quality',
  evidence_details: 'get_evidence_details',
  compare_cohorts: 'compare_cohorts',
  get_exam_catalog: 'get_exam_catalog',
  get_student_profile: 'get_student_profile',
  get_student_trend: 'get_student_trend',
  get_class_statistics: 'get_class_statistics',
  get_question_analysis: 'get_question_analysis',
  get_type_trend: 'get_type_trend',
  get_attention_signals: 'get_attention_signals',
  get_followup_summary: 'get_followup_summary',
  get_data_quality: 'get_data_quality',
  get_evidence_details: 'get_evidence_details',
  get_knowledge_trend: 'get_knowledge_trend',
  knowledge_trend: 'get_knowledge_trend'
};

export function normalizeToolName(name: string): string {
  if (typeof name !== 'string') return '';
  const trimmed = name.trim();
  return TOOL_ALIASES[trimmed] || '';
}

const SCOPE_TYPES = ['CLASS', 'SCHOOL', 'DISTRICT', 'CITY', 'PROVINCE', 'OTHER'] as const;
const POP_MODES = ['COMMON_STUDENTS', 'EXAM_PARTICIPANTS'] as const;
const FOLLOWUP_STATES = ['OPEN', 'REVIEW', 'RESOLVED', 'ARCHIVED'] as const;
const SUBJECT_CODE_RE = /^[a-z][a-z0-9_-]{0,31}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

const dateRangeZod = z
  .object({
    start: z.string().regex(DATE_RE),
    end: z.string().regex(DATE_RE)
  })
  .strict();

const refZod = z.string().min(1).max(64);
const scopeTypeZod = z.enum(SCOPE_TYPES);
const popModeZod = z.enum(POP_MODES);
const limitZod = z.number().int().min(1).max(100);

const dateRangeJson = {
  type: 'object',
  additionalProperties: false,
  properties: {
    start: { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$' },
    end: { type: 'string', pattern: '^\\d{4}-\\d{2}-\\d{2}$' }
  },
  required: ['start', 'end']
} as const;

const refJson = { type: 'string', minLength: 1, maxLength: 64 } as const;
const limitJson = { type: 'integer', minimum: 1, maximum: 100 } as const;
const scopeTypeJson = { type: 'string', enum: [...SCOPE_TYPES] } as const;
const subjectCodeZod = z.string().regex(SUBJECT_CODE_RE);
const subjectCodeJson = { type: 'string', pattern: '^[a-z][a-z0-9_-]{0,31}$' } as const;

interface ToolSpecEntry {
  name: string;
  description: string;
  zodSchema: z.ZodObject<Record<string, z.ZodTypeAny>>;
  jsonSchema: Record<string, unknown>;
  crossValidate?: (data: Record<string, unknown>) => string | null;
}

function strictObjectSchema(properties: Record<string, unknown>, required: string[]): Record<string, unknown> {
  return {
    type: 'object',
    additionalProperties: false,
    properties,
    ...(required.length ? { required } : {})
  };
}

const compareExamsZod = z
  .object({
    baselineRef: z.string().max(64),
    currentRef: z.string().max(64),
    scopeRef: z.string().max(64),
    metricKey: z.string().max(64),
    populationMode: popModeZod,
    rankingScope: scopeTypeZod.optional(),
    sortDirection: z.enum(['IMPROVEMENT', 'DECLINE']),
    limit: limitZod
  })
  .strict();

// Verbatim JSON Schema from SDD 972-990.
const compareExamsJson: Record<string, unknown> = {
  type: 'object',
  additionalProperties: false,
  properties: {
    baselineRef: { type: 'string', maxLength: 64 },
    currentRef: { type: 'string', maxLength: 64 },
    scopeRef: { type: 'string', maxLength: 64 },
    metricKey: { type: 'string', maxLength: 64 },
    populationMode: { enum: ['COMMON_STUDENTS', 'EXAM_PARTICIPANTS'] },
    rankingScope: { enum: ['CLASS', 'SCHOOL', 'DISTRICT', 'CITY', 'PROVINCE', 'OTHER'] },
    sortDirection: { enum: ['IMPROVEMENT', 'DECLINE'] },
    limit: { type: 'integer', minimum: 1, maximum: 100 }
  },
  required: ['baselineRef', 'currentRef', 'scopeRef', 'metricKey', 'populationMode', 'sortDirection', 'limit']
};

function isRankMetricKey(metricKey: unknown): boolean {
  return (
    typeof metricKey === 'string' &&
    (metricKey === 'RANK' ||
      metricKey === 'RANK_SHARE' ||
      metricKey.endsWith(':RANK') ||
      metricKey.endsWith(':RANK_SHARE'))
  );
}

const P0_SPECS: ToolSpecEntry[] = [
  {
    name: 'resolve_entities',
    description: '在本地解析学生、考试、班级或学科候选对象；身份标签仅留在本地用于澄清',
    zodSchema: z
      .object({
        entityKind: z.enum(['student', 'exam', 'class', 'subject', 'metric']),
        queryAlias: z.string().min(1).max(64),
        dateRange: dateRangeZod.optional()
      })
      .strict(),
    jsonSchema: strictObjectSchema(
      {
        entityKind: { type: 'string', enum: ['student', 'exam', 'class', 'subject', 'metric'] },
        queryAlias: { type: 'string', minLength: 1, maxLength: 64 },
        dateRange: dateRangeJson
      },
      ['entityKind', 'queryAlias']
    )
  },
  {
    name: 'get_exam_catalog',
    description: '查询考试目录（考试别名、考试日期、考试类型与覆盖概况）',
    zodSchema: z
      .object({
        scope: z.string().max(64).optional(),
        dateRange: dateRangeZod.optional(),
        examType: z.string().max(40).optional()
      })
      .strict(),
    jsonSchema: strictObjectSchema(
      {
        scope: { type: 'string', maxLength: 64 },
        dateRange: dateRangeJson,
        examType: { type: 'string', maxLength: 40 }
      },
      []
    )
  },
  {
    name: 'get_student_profile',
    description: '查询指定匿名学生的有效档案、各科目分数、得分率与排名事实',
    zodSchema: z
      .object({
        studentRef: refZod,
        examRef: refZod.optional()
      })
      .strict(),
    jsonSchema: strictObjectSchema({ studentRef: refJson, examRef: refJson }, ['studentRef'])
  },
  {
    name: 'get_student_trend',
    description: '查询匿名学生跨考试的单指标趋势序列、计分口径与参考排名范围',
    zodSchema: z
      .object({
        studentRef: refZod,
        metricKey: refZod,
        examRefs: z.array(refZod).max(20).optional(),
        dateRange: dateRangeZod.optional(),
        rankScope: scopeTypeZod.optional(),
        populationKey: refZod.optional()
      })
      .strict(),
    jsonSchema: strictObjectSchema(
      {
        studentRef: refJson,
        metricKey: refJson,
        examRefs: { type: 'array', items: refJson, maxItems: 20 },
        dateRange: dateRangeJson,
        rankScope: scopeTypeJson,
        populationKey: refJson
      },
      ['studentRef', 'metricKey']
    )
  },
  {
    name: 'compare_exams',
    description: '比较两次考试中已授权群体的同口径指标；不可比记录单独说明。参数说明：baselineRef/currentRef 用上下文考试匿名 ref（如 baselineExamRef/currentExamRef），scopeRef 用 currentClassRef；metricKey 在问进步最多/前五进步且未强调原始分差时优先用 SCORE_RATE（得分率，跨难度更可比）或 <指标前缀>:SCORE_RATE（如 subject:math:raw:SCORE_RATE）；POINTS 为原始分差（跨难度默认谨慎 CAUTION，不进可排名 Top-N）；RANK 为名名次变化且必须传 rankingScope（需有名次数据）。populationMode 问进步用 COMMON_STUDENTS，sortDirection 进步用 IMPROVEMENT、退步用 DECLINE，limit 为前 N 名人数。',
    zodSchema: compareExamsZod,
    jsonSchema: compareExamsJson,
    crossValidate: (data) => {
      if (isRankMetricKey(data.metricKey) && !data.rankingScope) {
        return '名次指标必须明确指定 rankingScope（排名范围），不能混用不同范围名次';
      }
      return null;
    }
  },
  {
    name: 'get_class_statistics',
    description: '查询班级在指定考试下的指标均分、有效人数、得分率、分布与缺失概况。metricKeys 传具体指标编码（如 subject:math:raw、subject:history:raw）或 SCORE_RATE（默认指标），返回行同时含 meanPoints（均分）与 meanScoreRate（得分率%）。',
    zodSchema: z
      .object({
        classRef: refZod,
        examRef: refZod,
        metricKeys: z.array(refZod).min(1).max(10),
        populationMode: popModeZod.optional()
      })
      .strict(),
    jsonSchema: strictObjectSchema(
      {
        classRef: refJson,
        examRef: refJson,
        metricKeys: { type: 'array', items: { ...refJson, description: '具体指标编码（如 subject:math:raw）或 SCORE_RATE' }, minItems: 1, maxItems: 10 },
        populationMode: { type: 'string', enum: [...POP_MODES] }
      },
      ['classRef', 'examRef', 'metricKeys']
    )
  },
  {
    name: 'compare_cohorts',
    description: '比较同次考试中指定群体（班级/群体）的指标统计，无同口径来源时明确说明',
    zodSchema: z
      .object({
        examRef: refZod,
        metricKey: refZod,
        cohortRefs: z.array(refZod).min(1).max(20)
      })
      .strict(),
    jsonSchema: strictObjectSchema(
      {
        examRef: refJson,
        metricKey: refJson,
        cohortRefs: { type: 'array', items: refJson, minItems: 1, maxItems: 20 }
      },
      ['examRef', 'metricKey', 'cohortRefs']
    )
  },
  {
    name: 'get_question_analysis',
    description: '查询逐题得分、得分率、核对状态，或按题型阈值统计全班学生低于阈值情况。参数说明：examRef 用上下文 currentExamRef，subjectCode 用学科代码（如 history/math）；问“全班”时务必传 classRef（currentClassRef）与 threshold（单位：分，合计有效得分严格小于该阈值的学生），typeRef 支持题型 code/中文 label（如“选择题”）/tagId；返回 belowCount/validStudentCount 等人数与证据。',
    zodSchema: z
      .object({
        examRef: refZod,
        subjectCode: subjectCodeZod,
        studentRef: refZod.optional(),
        typeRef: refZod.optional(),
        limit: limitZod.optional(),
        threshold: z.number().min(0).max(1000).optional(),
        classRef: refZod.optional()
      })
      .strict(),
    jsonSchema: strictObjectSchema(
      {
        examRef: { type: 'string', maxLength: 64, description: '考试匿名 ref（上下文 currentExamRef，如 exam_1）' },
        subjectCode: { type: 'string', pattern: '^[a-z][a-z0-9_-]{0,31}$', description: '学科代码（如 math 数学、history 历史、chinese 语文、english 英语、politics 政治、geography 地理）' },
        studentRef: { type: 'string', maxLength: 64, description: '可选：仅查某匿名学生逐题表现时的 studentRef' },
        typeRef: { type: 'string', maxLength: 64, description: '可选：题型筛选，支持题型标签 code、中文标签 label（如“选择题”）或 tagId；仅匹配教师已 CONFIRMED 的题型标签' },
        limit: limitJson,
        threshold: { type: 'number', minimum: 0, maximum: 1000, description: '可选：按阈值统计全班学生时传入的分数阈值（单位：分，不是得分率百分数也不是万分位；如合计低于5分传5）。口径为所筛选题型全部计分题的学生合计有效得分严格小于该阈值，返回 belowCount/validStudentCount/atOrAboveCount 等人数与逐生证据。传 threshold 时必须同时提供 classRef（全班范围）' },
        classRef: { type: 'string', maxLength: 64, description: '班级范围匿名 ref（上下文 currentClassRef 或 cls_1）；当教师问“全班”时传此参数以显式切到全班范围' }
      },
      ['examRef', 'subjectCode']
    )
  },
  {
    name: 'get_type_trend',
    description: '查询基础题型跨考试的得分表现与覆盖趋势（需指定学生或班级之一）',
    zodSchema: z
      .object({
        studentRef: refZod.optional(),
        classRef: refZod.optional(),
        subjectCode: subjectCodeZod,
        typeRef: refZod,
        dateRange: dateRangeZod.optional(),
        examRefs: z.array(refZod).max(20).optional()
      })
      .strict(),
    jsonSchema: strictObjectSchema(
      {
        studentRef: refJson,
        classRef: refJson,
        subjectCode: subjectCodeJson,
        typeRef: refJson,
        dateRange: dateRangeJson,
        examRefs: { type: 'array', items: refJson, maxItems: 20 }
      },
      ['subjectCode', 'typeRef']
    ),
    crossValidate: (data) => (!data.studentRef && !data.classRef ? 'studentRef 或 classRef 至少提供一个' : null)
  },
  {
    name: 'get_attention_signals',
    description: '查询班级在指定考试触发关注规则的信号及本地证据（只读）',
    zodSchema: z
      .object({
        classRef: refZod,
        examRef: refZod,
        metricKey: refZod.optional(),
        ruleId: refZod.optional(),
        limit: limitZod.optional()
      })
      .strict(),
    jsonSchema: strictObjectSchema(
      {
        classRef: refJson,
        examRef: refJson,
        metricKey: refJson,
        ruleId: refJson,
        limit: limitJson
      },
      ['classRef', 'examRef']
    )
  },
  {
    name: 'get_followup_summary',
    description: '查询最小化后的教学跟进状态与目标指标（不含教师自由文本备注）',
    zodSchema: z
      .object({
        studentRef: refZod.optional(),
        classRef: refZod.optional(),
        dateRange: dateRangeZod.optional(),
        state: z.enum(FOLLOWUP_STATES).optional()
      })
      .strict(),
    jsonSchema: strictObjectSchema(
      {
        studentRef: refJson,
        classRef: refJson,
        dateRange: dateRangeJson,
        state: { type: 'string', enum: [...FOLLOWUP_STATES] }
      },
      []
    ),
    crossValidate: (data) => (!data.studentRef && !data.classRef ? 'studentRef 或 classRef 至少提供一个' : null)
  },
  {
    name: 'get_data_quality',
    description: '查询考试数据质量、缺考、未选考、有效成绩与覆盖统计',
    zodSchema: z
      .object({
        examRef: refZod,
        subjectCode: z.string().min(1).max(30).optional()
      })
      .strict(),
    jsonSchema: strictObjectSchema(
      {
        examRef: refJson,
        subjectCode: { type: 'string', minLength: 1, maxLength: 30 }
      },
      ['examRef']
    )
  },
  {
    name: 'get_evidence_details',
    description: '读取本次运行已生成的本地证据详情（不跨会话读取）',
    zodSchema: z
      .object({
        evidenceIds: z.array(refZod).min(1).max(20)
      })
      .strict(),
    jsonSchema: strictObjectSchema(
      { evidenceIds: { type: 'array', items: refJson, minItems: 1, maxItems: 20 } },
      ['evidenceIds']
    )
  }
];

const P1_SPECS: ToolSpecEntry[] = [
  {
    name: 'get_knowledge_trend',
    description: '查询基于已确认知识点标签的得分率、覆盖与样本情况（只读，不直接诊断掌握率）',
    zodSchema: z
      .object({
        tagRefs: z.array(refZod).max(20).optional(),
        knowledgeCodes: z.array(z.string().min(1).max(60)).max(20).optional(),
        examRefs: z.array(refZod).max(20).optional(),
        subjectCode: z.string().max(30).optional(),
        studentRef: refZod.optional()
      })
      .strict(),
    jsonSchema: strictObjectSchema(
      {
        tagRefs: { type: 'array', items: refJson, maxItems: 20 },
        knowledgeCodes: { type: 'array', items: { type: 'string', minLength: 1, maxLength: 60 }, maxItems: 20 },
        examRefs: { type: 'array', items: refJson, maxItems: 20 },
        subjectCode: { type: 'string', maxLength: 30 },
        studentRef: refJson
      },
      []
    )
  }
];

const RETRIEVAL_SPECS: ToolSpecEntry[] = [
  {
    name: 'get_workspace_overview',
    description: '查询整个工作区各模块的数据规模概览（班级、学生、考试、历史考试、逐题数据、标签、教学跟进、报告、导入批次、AI 会话/草稿数量）。适合了解工作区数据范围与完备度。',
    zodSchema: z.object({}).strict(),
    jsonSchema: strictObjectSchema({}, [])
  },
  {
    name: 'list_directory',
    description: '按类别列出班级、学生或知识点/题型标签目录。directoryKind=class 列班级；=student 列学生（可用 classRef 限定班级，返回匿名 studentRef，教师端自动显示真实姓名）；=tag 列知识点/题型标签（可用 namespace=KNOWLEDGE/QUESTION_TYPE/SKILL 与 subjectCode 筛选）。query 为可选名称关键词。',
    zodSchema: z
      .object({
        directoryKind: z.enum(['class', 'student', 'tag']),
        classRef: refZod.optional(),
        query: z.string().max(60).optional(),
        subjectCode: subjectCodeZod.optional(),
        namespace: z.enum(['KNOWLEDGE', 'QUESTION_TYPE', 'SKILL']).optional(),
        limit: limitZod.optional()
      })
      .strict(),
    jsonSchema: strictObjectSchema(
      {
        directoryKind: { type: 'string', enum: ['class', 'student', 'tag'] },
        classRef: refJson,
        query: { type: 'string', maxLength: 60 },
        subjectCode: subjectCodeJson,
        namespace: { type: 'string', enum: ['KNOWLEDGE', 'QUESTION_TYPE', 'SKILL'] },
        limit: limitJson
      },
      ['directoryKind']
    )
  },
  {
    name: 'get_exam_overview',
    description: '查询一场考试的整体情况：各科目均分、得分率、有效/缺考/未选考人数、最高最低分、逐题数与已确认标签题数。省略 examRef/classRef 时默认使用当前上下文考试/班级。',
    zodSchema: z.object({ examRef: refZod.optional(), classRef: refZod.optional() }).strict(),
    jsonSchema: strictObjectSchema({ examRef: refJson, classRef: refJson }, [])
  },
  {
    name: 'get_class_ranking',
    description: '查询某场考试按成绩排名的前 N 名（order=TOP）或后 N 名（order=BOTTOM）学生匿名引用、分数与得分率。limit 传所需人数（如前5名传5）；classRef 限定某班排名（省略则按授权范围内全部参评学生）；metricCode 传具体指标编码（如 subject:history:raw）或 SCORE_RATE/POINTS；subjectCode 默认当前学科。适合“前五名/倒数几名/最高分是谁”。',
    zodSchema: z
      .object({
        examRef: refZod.optional(),
        classRef: refZod.optional(),
        subjectCode: subjectCodeZod.optional(),
        metricCode: z.string().max(80).optional(),
        order: z.enum(['TOP', 'BOTTOM', 'ALL']).optional(),
        limit: limitZod.optional()
      })
      .strict(),
    jsonSchema: strictObjectSchema(
      {
        examRef: refJson,
        classRef: refJson,
        subjectCode: subjectCodeJson,
        metricCode: { type: 'string', maxLength: 80 },
        order: { type: 'string', enum: ['TOP', 'BOTTOM', 'ALL'] },
        limit: limitJson
      },
      []
    )
  },
  {
    name: 'get_question_catalog',
    description: '查询逐题明细（题号、满分、均分、得分率、失分、题型与已确认知识点标签、题干摘要），可按题号 questionCode、题干/标签关键词 text、大题 sectionKey 筛选，按 sort=HARDEST 最难/EASIEST 最易/LOSS 平均失分最多/STUDENT_LOSS 某生失分最多排序；传 studentRef 时同时返回该生每题得分。',
    zodSchema: z
      .object({
        examRef: refZod.optional(),
        subjectCode: subjectCodeZod.optional(),
        studentRef: refZod.optional(),
        classRef: refZod.optional(),
        questionCode: z.string().max(32).optional(),
        text: z.string().max(80).optional(),
        sectionKey: z.string().max(32).optional(),
        sort: z.enum(['ORDER', 'HARDEST', 'EASIEST', 'LOSS', 'STUDENT_LOSS']).optional(),
        limit: limitZod.optional()
      })
      .strict(),
    jsonSchema: strictObjectSchema(
      {
        examRef: refJson,
        subjectCode: subjectCodeJson,
        studentRef: refJson,
        classRef: refJson,
        questionCode: { type: 'string', maxLength: 32 },
        text: { type: 'string', maxLength: 80 },
        sectionKey: { type: 'string', maxLength: 32 },
        sort: { type: 'string', enum: ['ORDER', 'HARDEST', 'EASIEST', 'LOSS', 'STUDENT_LOSS'] },
        limit: limitJson
      },
      []
    )
  },
  {
    name: 'list_absentees',
    description: '查询某场考试的缺考、未选考、未扫描/缺失学生名单（匿名 studentRef）及人数汇总，与真 0 分严格区分；includeZero=true 时额外列出真 0 分学生。',
    zodSchema: z
      .object({
        examRef: refZod.optional(),
        classRef: refZod.optional(),
        subjectCode: subjectCodeZod.optional(),
        includeZero: z.boolean().optional()
      })
      .strict(),
    jsonSchema: strictObjectSchema(
      { examRef: refJson, classRef: refJson, subjectCode: subjectCodeJson, includeZero: { type: 'boolean' } },
      []
    )
  },
  {
    name: 'get_followup_records',
    description: '查询教学跟进的详细记录（状态、目标口径、跟进原因与最近跟进记录摘要），可按学生 studentRef、班级 classRef、状态 state 或关键词 text 筛选。未传 studentRef/classRef 时默认使用当前上下文学生或班级范围。',
    zodSchema: z
      .object({
        studentRef: refZod.optional(),
        classRef: refZod.optional(),
        state: z.enum(FOLLOWUP_STATES).optional(),
        text: z.string().max(60).optional(),
        limit: limitZod.optional()
      })
      .strict(),
    jsonSchema: strictObjectSchema(
      {
        studentRef: refJson,
        classRef: refJson,
        state: { type: 'string', enum: [...FOLLOWUP_STATES] },
        text: { type: 'string', maxLength: 60 },
        limit: limitJson
      },
      []
    )
  },
  {
    name: 'search_workspace',
    description: '跨模块检索工作区记录（学生、班级、考试、试题题干与标签、教学跟进、报告记录、导入文件/批次），query 传空格分隔的短关键词（如“材料分析 得分率”，不要传完整长句），kinds 可限定记录类型。适合不知道数据在哪个模块时的开放式查找。',
    zodSchema: z
      .object({
        query: z.string().min(1).max(80),
        kinds: z.array(z.enum(['student', 'class', 'exam', 'question', 'tag', 'followup', 'report', 'import_file'])).max(8).optional(),
        limit: z.number().int().min(1).max(40).optional()
      })
      .strict(),
    jsonSchema: strictObjectSchema(
      {
        query: { type: 'string', minLength: 1, maxLength: 80 },
        kinds: {
          type: 'array',
          items: { type: 'string', enum: ['student', 'class', 'exam', 'question', 'tag', 'followup', 'report', 'import_file'] },
          maxItems: 8
        },
        limit: { type: 'integer', minimum: 1, maximum: 40 }
      },
      ['query']
    )
  },
  {
    name: 'get_operation_history',
    description: '查询系统操作历史：recordKind=REPORT 查询已生成/导出的报告记录（type 可筛选报告类型）；recordKind=IMPORT 查询成绩/名册导入批次历史（examRef 可限定考试）及状态、问题数与增改数量摘要。',
    zodSchema: z
      .object({
        recordKind: z.enum(['REPORT', 'IMPORT']),
        examRef: refZod.optional(),
        type: z.enum(['CLASS', 'STUDENT', 'FOLLOWUP_SUMMARY', 'EXAM', 'SCHOOL']).optional(),
        limit: limitZod.optional()
      })
      .strict(),
    jsonSchema: strictObjectSchema(
      {
        recordKind: { type: 'string', enum: ['REPORT', 'IMPORT'] },
        examRef: refJson,
        type: { type: 'string', enum: ['CLASS', 'STUDENT', 'FOLLOWUP_SUMMARY', 'EXAM', 'SCHOOL'] },
        limit: limitJson
      },
      ['recordKind']
    )
  }
];

const ALL_SPECS = [...P0_SPECS, ...P1_SPECS, ...RETRIEVAL_SPECS];
const SPEC_MAP = new Map<string, ToolSpecEntry>(ALL_SPECS.map((s) => [s.name, s]));

export const TOOL_ZOD_SCHEMAS: Record<string, z.ZodTypeAny> = Object.fromEntries(
  ALL_SPECS.map((s) => [s.name, s.zodSchema])
);

export const TOOL_JSON_SCHEMAS: Record<string, Record<string, unknown>> = Object.fromEntries(
  ALL_SPECS.map((s) => [s.name, s.jsonSchema])
);

export function getToolDefinitions(options?: { includeP1?: boolean; includeRetrieval?: boolean } | boolean): Array<{
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}> {
  const opts = typeof options === 'boolean' ? { includeP1: options } : (options || {});
  const list = [
    ...P0_SPECS,
    ...(opts.includeP1 ? P1_SPECS : []),
    ...(opts.includeRetrieval ? RETRIEVAL_SPECS : [])
  ];
  return list.map((s) => ({
    name: s.name,
    description: s.description,
    parameters: JSON.parse(JSON.stringify(s.jsonSchema)) as Record<string, unknown>
  }));
}

export function getModelToolDefinitions(): Array<{
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}> {
  return getToolDefinitions({ includeP1: true, includeRetrieval: true });
}

export function getOpenAiToolSpecs(includeP1?: boolean): Array<{
  type: 'function';
  function: { name: string; description: string; parameters: Record<string, unknown> };
}> {
  return getToolDefinitions({ includeP1: Boolean(includeP1) }).map((d) => ({
    type: 'function' as const,
    function: { name: d.name, description: d.description, parameters: d.parameters }
  }));
}

export function getModelOpenAiToolSpecs(): Array<{
  type: 'function';
  function: { name: string; description: string; parameters: Record<string, unknown> };
}> {
  return getModelToolDefinitions().map((d) => ({
    type: 'function' as const,
    function: { name: d.name, description: d.description, parameters: d.parameters }
  }));
}

function safeZodIssues(error: z.ZodError): string {
  const parts: string[] = [];
  for (const issue of error.issues.slice(0, 5)) {
    const path = issue.path.join('.');
    if (issue.code === 'unrecognized_keys') {
      const safeKeys = issue.keys.filter((k) => /^[a-zA-Z_][a-zA-Z0-9_]{0,30}$/.test(k));
      parts.push(`包含未允许的额外字段${safeKeys.length ? `：${safeKeys.join('、')}` : ''}`);
    } else if (issue.code === 'invalid_type') {
      parts.push(`${path || '参数'} 类型不正确或缺失必填项`);
    } else if (issue.code === 'invalid_enum_value') {
      parts.push(`${path || '参数'} 取值不在允许范围内`);
    } else if (issue.code === 'too_big' || issue.code === 'too_small') {
      parts.push(`${path || '参数'} 长度或数值超出允许范围`);
    } else if (issue.code === 'invalid_string') {
      parts.push(`${path || '参数'} 格式不符合要求`);
    } else {
      parts.push(`${path || '参数'} 参数不合法`);
    }
  }
  return parts.join('；') || '工具参数不符合 schema 约束';
}

export function isKnownReadTool(toolName: string, includeP1 = true): boolean {
  const canonical = normalizeToolName(toolName);
  if (!canonical) return false;
  if ((CANONICAL_P0_TOOL_NAMES as readonly string[]).includes(canonical)) return true;
  if ((RETRIEVAL_READ_TOOL_NAMES as readonly string[]).includes(canonical)) return true;
  return includeP1 && (P1_READ_TOOL_NAMES as readonly string[]).includes(canonical);
}

export function validateToolArgs(
  toolName: string,
  rawArgs: unknown
):
  | { ok: true; canonicalTool: string; data: Record<string, unknown> }
  | { ok: false; error: string; canonicalTool?: string } {
  const canonicalTool = normalizeToolName(toolName);
  if (!canonicalTool || !SPEC_MAP.has(canonicalTool)) {
    return { ok: false, error: '工具不在只读白名单内' };
  }
  if (!rawArgs || typeof rawArgs !== 'object' || Array.isArray(rawArgs)) {
    return { ok: false, error: '工具参数必须是 JSON 对象', canonicalTool };
  }
  const proto = Object.getPrototypeOf(rawArgs);
  if (proto !== Object.prototype && proto !== null) {
    return { ok: false, error: '工具参数必须是普通 JSON 对象', canonicalTool };
  }
  const entry = SPEC_MAP.get(canonicalTool)!;
  const parsed = entry.zodSchema.safeParse(rawArgs);
  if (!parsed.success) {
    return { ok: false, error: safeZodIssues(parsed.error), canonicalTool };
  }
  const data = parsed.data as Record<string, unknown>;
  if (entry.crossValidate) {
    const err = entry.crossValidate(data);
    if (err) return { ok: false, error: err, canonicalTool };
  }
  return { ok: true, canonicalTool, data };
}
