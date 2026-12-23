import { describe, expect, it } from 'vitest';
import {
  CANONICAL_P0_TOOL_NAMES,
  P1_READ_TOOL_NAMES,
  TOOL_ALIASES,
  TOOL_JSON_SCHEMAS,
  TOOL_ZOD_SCHEMAS,
  getOpenAiToolSpecs,
  getToolDefinitions,
  normalizeToolName,
  validateToolArgs
} from '@main/ai/tools';

const validArgsByTool: Record<string, Record<string, unknown>> = {
  resolve_entities: { entityKind: 'student', queryAlias: '小明' },
  get_exam_catalog: {},
  get_student_profile: { studentRef: 'stu_1' },
  get_student_trend: { studentRef: 'stu_1', metricKey: 'RANK', rankScope: 'SCHOOL' },
  compare_exams: {
    baselineRef: 'exam_1',
    currentRef: 'exam_2',
    scopeRef: 'cls_1',
    metricKey: 'RANK',
    populationMode: 'COMMON_STUDENTS',
    rankingScope: 'SCHOOL',
    sortDirection: 'IMPROVEMENT',
    limit: 5
  },
  get_class_statistics: { classRef: 'cls_1', examRef: 'exam_1', metricKeys: ['SCORE_RATE'] },
  compare_cohorts: { examRef: 'exam_1', metricKey: 'SCORE_RATE', cohortRefs: ['co_1'] },
  get_question_analysis: { examRef: 'exam_1', subjectCode: 'history' },
  get_type_trend: { studentRef: 'stu_1', subjectCode: 'history', typeRef: 'objective' },
  get_attention_signals: { classRef: 'cls_1', examRef: 'exam_1' },
  get_followup_summary: { classRef: 'cls_1' },
  get_data_quality: { examRef: 'exam_1' },
  get_evidence_details: { evidenceIds: ['ev_1'] },
  get_knowledge_trend: { subjectCode: 'math' }
};

describe('13 canonical P0 tools, aliases and schemas', () => {
  it('exports exact 13 canonical names in SDD order and taskbook aliases map correctly', () => {
    expect(CANONICAL_P0_TOOL_NAMES).toHaveLength(13);
    expect([...CANONICAL_P0_TOOL_NAMES]).toEqual([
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
    ]);

    const shortAliases: Record<string, string> = {
      exam_catalog: 'get_exam_catalog',
      student_profile: 'get_student_profile',
      student_trend: 'get_student_trend',
      class_statistics: 'get_class_statistics',
      question_analysis: 'get_question_analysis',
      type_trend: 'get_type_trend',
      attention_signals: 'get_attention_signals',
      followup_summary: 'get_followup_summary',
      data_quality: 'get_data_quality',
      evidence_details: 'get_evidence_details'
    };
    for (const [alias, canonical] of Object.entries(shortAliases)) {
      expect(TOOL_ALIASES[alias]).toBe(canonical);
      expect(normalizeToolName(alias)).toBe(canonical);
      const shortValid = { ...validArgsByTool[canonical] };
      const res = validateToolArgs(alias, shortValid);
      expect(res.ok).toBe(true);
      if (res.ok) {
        expect(res.canonicalTool).toBe(canonical);
        expect(TOOL_ZOD_SCHEMAS[canonical].safeParse(res.data).success).toBe(true);
      }
    }

    // Non-whitelisted tools never normalize to an allowed name.
    for (const bad of ['execute_sql', 'update_score', 'delete_exam', 'read_file', 'drop_table', 'shell']) {
      expect(CANONICAL_P0_TOOL_NAMES.includes(normalizeToolName(bad) as any)).toBe(false);
      const r = validateToolArgs(bad, {});
      expect(r.ok).toBe(false);
    }
  });

  it('compare_exams parameters JSON Schema matches SDD verbatim requirements', () => {
    const defs = getToolDefinitions();
    const cmp = defs.find((d) => d.name === 'compare_exams')!;
    expect(cmp.parameters.type).toBe('object');
    expect(cmp.parameters.additionalProperties).toBe(false);
    expect(cmp.parameters.required).toEqual([
      'baselineRef',
      'currentRef',
      'scopeRef',
      'metricKey',
      'populationMode',
      'sortDirection',
      'limit'
    ]);
    const props = cmp.parameters.properties as Record<string, any>;
    expect(props.baselineRef).toEqual({ type: 'string', maxLength: 64 });
    expect(props.currentRef).toEqual({ type: 'string', maxLength: 64 });
    expect(props.scopeRef).toEqual({ type: 'string', maxLength: 64 });
    expect(props.metricKey).toEqual({ type: 'string', maxLength: 64 });
    expect(props.populationMode.enum).toEqual(['COMMON_STUDENTS', 'EXAM_PARTICIPANTS']);
    expect(props.rankingScope.enum).toEqual(['CLASS', 'SCHOOL', 'DISTRICT', 'CITY', 'PROVINCE', 'OTHER']);
    expect(props.sortDirection.enum).toEqual(['IMPROVEMENT', 'DECLINE']);
    expect(props.limit).toEqual({ type: 'integer', minimum: 1, maximum: 100 });

    expect(TOOL_JSON_SCHEMAS.compare_exams).toEqual(cmp.parameters);
  });

  it('getToolDefinitions defaults to P0 13 and includeP1 adds get_knowledge_trend; OpenAI specs shape correct', () => {
    expect(getToolDefinitions()).toHaveLength(13);
    expect(getToolDefinitions({ includeP1: true })).toHaveLength(14);
    const openAiP0 = getOpenAiToolSpecs(false);
    const openAiAll = getOpenAiToolSpecs(true);
    expect(openAiP0).toHaveLength(13);
    expect(openAiAll).toHaveLength(14);
    expect(openAiP0[0].type).toBe('function');
    expect(typeof openAiP0[0].function.description).toBe('string');
    expect(openAiP0[0].function.parameters.additionalProperties).toBe(false);
    expect(P1_READ_TOOL_NAMES).toEqual(['get_knowledge_trend']);

    // Strict P1 schema
    expect(validateToolArgs('get_knowledge_trend', { tagRefs: ['tag_1'], subjectCode: 'math' }).ok).toBe(true);
    expect(validateToolArgs('get_knowledge_trend', { unknownKey: 1 }).ok).toBe(false);
    expect(validateToolArgs('get_knowledge_trend', { tagRefs: Array(21).fill('tag_1') }).ok).toBe(false);
  });

  it('rejects extra keys (sql/where/workspaceId/filePath/apiKey), limit 101, and bad cross-field rules on every tool', () => {
    const forbiddenExtras = ['sql', 'where', 'filePath', 'workspaceId', 'apiKey', 'orderBy', 'table'];
    for (const tool of CANONICAL_P0_TOOL_NAMES) {
      for (const extraKey of forbiddenExtras) {
        const payload = { ...validArgsByTool[tool], [extraKey]: extraKey === 'apiKey' ? 'sk-leak-123456789' : 'evil' };
        const res = validateToolArgs(tool, payload);
        expect(res.ok).toBe(false);
        if (!res.ok) {
          expect(res.error).not.toContain('sk-leak-123456789');
          expect(res.error).not.toContain('evil');
        }
        expect(TOOL_ZOD_SCHEMAS[tool].safeParse(payload).success).toBe(false);
      }
    }

    expect(validateToolArgs('compare_exams', { ...validArgsByTool.compare_exams, limit: 101 }).ok).toBe(false);
    expect(validateToolArgs('compare_exams', { ...validArgsByTool.compare_exams, limit: 0 }).ok).toBe(false);
    expect(
      validateToolArgs('compare_exams', {
        ...validArgsByTool.compare_exams,
        rankingScope: undefined
      }).ok
    ).toBe(false);
    // RANK_SHARE also treated as rank metric
    expect(
      validateToolArgs('compare_exams', {
        ...validArgsByTool.compare_exams,
        metricKey: 'subject:math:raw:RANK_SHARE',
        rankingScope: undefined
      }).ok
    ).toBe(false);
    // Non-rank metric works without rankingScope
    expect(
      validateToolArgs('compare_exams', {
        ...validArgsByTool.compare_exams,
        metricKey: 'POINTS',
        rankingScope: undefined
      }).ok
    ).toBe(true);

    expect(validateToolArgs('get_type_trend', { subjectCode: 'math', typeRef: 'objective' }).ok).toBe(false);
    expect(validateToolArgs('get_type_trend', { classRef: 'cls_1', subjectCode: 'math', typeRef: 'objective' }).ok).toBe(true);
    expect(validateToolArgs('get_followup_summary', {}).ok).toBe(false);
    expect(validateToolArgs('get_followup_summary', { studentRef: 'stu_1' }).ok).toBe(true);
    expect(validateToolArgs('get_question_analysis', { examRef: 'exam_1', subjectCode: 'BAD SUBJECT!!' }).ok).toBe(false);
    expect(validateToolArgs('get_question_analysis', { examRef: 'exam_1', subjectCode: 'history', threshold: 1001 }).ok).toBe(false);
  });

  it('Zod strict schemas and JSON Schemas agree on keys, required fields and sample validation', () => {
    const allDefs = getToolDefinitions({ includeP1: true });
    for (const def of allDefs) {
      const zodSchema = TOOL_ZOD_SCHEMAS[def.name] as any;
      const shapeKeys = Object.keys(zodSchema.shape).sort();
      const jsonKeys = Object.keys(def.parameters.properties as Record<string, unknown>).sort();
      expect(jsonKeys).toEqual(shapeKeys);
      expect(def.parameters.additionalProperties).toBe(false);
    }

    // Cross-check required presence for minimal objects built from validArgsByTool minus optional fields
    for (const tool of CANONICAL_P0_TOOL_NAMES) {
      const def = getToolDefinitions().find((d) => d.name === tool)!;
      const required = (def.parameters.required as string[] | undefined) || [];
      for (const key of required) {
        const missingOne: Record<string, unknown> = { ...validArgsByTool[tool] };
        delete missingOne[key];
        // Remove cross-field interference by picking safe baseline
        const res = validateToolArgs(tool, missingOne);
        expect(res.ok).toBe(false);
      }
    }
  });
});
