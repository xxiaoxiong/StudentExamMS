import type { AIResult, AnswerBlock } from '../../shared/contracts/ai';
import { SYSTEM_PROMPT_V1, validateModelAnswer } from './evidence';
import { redactText } from './egress';
import type { RunRecord } from './types';
import type { RunHost } from './orchestrator';

export interface ModelValidationResult {
  blocks: AnswerBlock[];
  rejected: string[];
  hadFabrication: boolean;
}

export function buildModelContextObject(run: RunRecord): Record<string, unknown> {
  const contextObj: Record<string, unknown> = {
    dataRevision: run.runRevision,
    scopeSelection: run.request.scopeSelection,
    scopeMode: run.scopeMode,
    pageId: run.frozenContext.pageId,
    subjectCode: run.subjectCode || run.frozenContext.subjectCode || 'history'
  };

  // Register primary aliases deterministically (stu_1 = current student, exam_1 = current exam, cls_1 = current class).
  if (run.targetStudentId) contextObj.currentStudentRef = run.aliases.register('student', run.targetStudentId);
  if (run.targetExamId) {
    contextObj.currentExamRef = run.aliases.register('exam', run.targetExamId);
    contextObj.currentExamRefs = [contextObj.currentExamRef];
  }
  if (run.targetClassId) contextObj.currentClassRef = run.aliases.register('class', run.targetClassId);
  if (run.frozenContext.baselineExamId) {
    contextObj.baselineExamRef = run.aliases.register('exam', run.frozenContext.baselineExamId);
  }
  const prevExamId = run.frozenContext.baselineExamId || run.defaultBaselineExamId;
  if (prevExamId && prevExamId !== run.targetExamId) {
    contextObj.previousExamRef = run.aliases.register('exam', prevExamId);
  }

  if (run.rankScope) contextObj.rankScope = run.rankScope;
  if (run.frozenContext.metricCode) contextObj.metricCode = run.frozenContext.metricCode;
  if (run.frozenContext.dateRange) contextObj.dateRange = run.frozenContext.dateRange;

  const examDateOf = (id?: string) => {
    if (!id) return undefined;
    const extra = run.idToEntity.get(id)?.extra;
    const d = extra && typeof extra === 'object' ? (extra as Record<string, unknown>).examDate : undefined;
    return typeof d === 'string' && d ? d : undefined;
  };
  const curDate = examDateOf(run.targetExamId);
  const prevDate = examDateOf(prevExamId);
  if (curDate) contextObj.currentExamDate = curDate;
  if (prevDate && prevExamId !== run.frozenContext.baselineExamId) contextObj.previousExamDate = prevDate;

  return contextObj;
}

export function buildModelUserPrompt(
  run: RunRecord,
  questionTextForModel: string,
  contextObj: Record<string, unknown>
): string {
  const hist = (run.recentHistory || []).slice(-6);
  let historyText = '';
  if (hist.length) {
    const secrets = [...run.knownSecrets, ...run.studentIdentifiers, ...run.aliases.allRealIds()];
    const lines = hist
      .map((m) => {
        const clean = redactText(m.text.replace(/\s+/g, ' ').trim(), secrets).slice(0, 400);
        return `${m.role === 'user' ? '教师' : '助手'}：${clean}`;
      })
      .filter((l) => l.length > 4);
    if (lines.length) historyText = `\n\n【本会话最近对话（仅用于理解多轮追问/指代，已脱敏）】\n${lines.join('\n')}`;
  }
  return `【教师当前问题】\n${questionTextForModel}\n\n【当前匿名范围上下文 JSON（含默认对象 ref 与口径代码，不含姓名）】\n${JSON.stringify(contextObj)}${historyText}\n\n提示：currentStudentRef、currentExamRef、currentClassRef 等是页面默认匿名范围，可直接作为工具参数 studentRef、examRef、classRef 使用；若问题实际指向其他考试/学生/范围，请先通过 get_exam_catalog、previousExamRef 或 resolve_entities 获取对应 ref 再查询。`;
}

export function buildModelSystemPrompt(opts: {
  nativeTools: boolean;
  allowTools: boolean;
  toolSchemasJson?: string;
}): string {
  const parts = [
    SYSTEM_PROMPT_V1,
    '',
    '【自主理解与工具使用原则】',
    '由你根据问题语义自主决定是否需要调用工具，不存在固定的问法路由：',
    '- 概念/口径区别（如原始分与得分率的区别）、指标含义、排名与进退步规则、知识点标签规则、软件操作步骤、对话总结/解释上一句、寒暄或澄清追问：直接给出清晰准确的回答，不需要调用工具，也不要因为没有调用工具而拒绝回答。',
    '- 涉及本工作区真实数据的问题（具体分数、人数、名单、排名、趋势、逐题表现、知识点表现、教学跟进记录、导入/导出历史等）：先自主选择一个或多个合适的只读工具查询，拿到真实工具结果后再作答。若工具返回 NO_DATA 或提示参数不符，先检查 ref 与参数格式、换用更合适的检索工具（如 get_exam_catalog、resolve_entities、search_workspace）再下结论。',
    '- currentStudentRef / currentExamRef / currentClassRef 只是当前页面的默认范围，不是对问题范围的限制。问题提到“上次/上一次”时优先结合 previousExamRef 或 get_exam_catalog 的考试日期判断；问题提到具体考试名称时用考试目录或对象解析定位。不要凭问题里偶然出现的词改动范围。',
    '- 在最终回答正文中可以直接使用已注册的匿名对象引用（如 stu_1、exam_1、cls_1），系统展示给教师前会在本地自动替换为真实姓名/名称，从而区分多名对象；不要在正文中写 ev_1 或 ev_1.r0 这类内部证据编号。',
    '',
    '【领域口径规则（解释与查询时遵守）】',
    '- 默认学科为历史（history），主指标为 subject:history:raw 及其得分率；除非教师明确点名其他学科，不得用数学或总分指标替代历史。比较时先确认满分与计分口径一致。',
    '- 原始分是卷面获得的分数（单位：分），受试卷满分与试题难度影响；得分率是得分占满分的比例。公式可写为 `得分率 = 得分 ÷ 满分 × 100%`，跨满分或难度不同的考试比较时通常得分率更可比。满分未经来源确认时只能展示原始分并说明“满分待确认”，不计算得分率或得分率进退步。',
    '- 缺考、未选考、未扫描/未知、缺失与真 0 分严格区分：缺失状态不补 0、不参与均分也不计退步。排名进步 = 基线名次 − 本次名次；跨考试对比默认共同有效学生口径，并说明可比/不可比人数。无真实总体 N 不计算百分位。',
    '- 知识点/题型分析仅基于教师已确认（CONFIRMED）标签；题目得分率/失分不等于知识点掌握概率。不能从一次分数推断确定因果或人格。',
    '- 你是只读助手，不能修改成绩、删除考试、导出全库或执行 SQL。教师询问这些操作怎么做或能否做时，正常解释只读边界并给出业务页面路径（例如“导入历史考试/数据页撤回对应导入批次后重新导入”“在历史考试页归档停用考试”）。',
    '',
    '【表达与核验规则】',
    '- 回答先直接回应问题本身，再给出必要的依据或口径提醒；不要堆砌内部字段名（如 validParticipantCount、egressClass），不要输出“按某模板检索了关键词”之类的实现细节。',
    '- 正文中的具体业务数字（分数、名次、人数、得分率数值）必须来自本轮工具返回的真实数值或教师在问题中明确给出的数字；数学公式常量或举例请放在反引号代码段里（如 `得分率 = 得分 ÷ 满分 × 100%`）或只用符号说明。不要做“一定是某原因导致”等武断因果表述。',
    '- 最终直接输出面向教师的中文正文（可用简洁 Markdown 分点/加粗，不要整篇包在代码围栏中），也可输出 {"answer":"正文","factRefs":["可选的真实factRef"],"evidenceIds":["可选的真实evidenceId"]} 或 {"claims":[...]} JSON（claims 中直接回答用 kind=ANSWER）。'
  ];

  const paramTips =
    '参数要点：compare_exams 的 baselineRef/currentRef/scopeRef 传匿名 ref，metricKey 在问进步/进退步且未强调原始分差时优先用 SCORE_RATE（得分率）或完整键（如 subject:history:raw:SCORE_RATE），原始分差用 POINTS 或 subject:history:raw:POINTS；get_class_statistics 的 metricKeys 传具体指标编码（如 subject:history:raw）或 SCORE_RATE，不要自造缩写；get_question_analysis 问全班题型阈值人数时传 classRef 与 threshold（单位：分），typeRef 可传题型中文标签如“选择题”；rankingScope 只有传 RANK 类名次指标时才必填（如 CLASS/SCHOOL）。';
  if (opts.nativeTools) {
    parts.push('', `【当前工具调用方式】本会话已绑定只读工具（tools），需要查数据时直接发起 tool_calls 调用，拿到工具结果后再按上述规则输出最终中文回答。${paramTips}`);
  } else {
    parts.push(paramTips);
    parts.push(
      '',
      '【当前工具调用方式】当前会话未开启原生 tools 参数：需要查询数据时只输出 JSON 计划 {"intent":"QUERY","calls":[{"tool":"工具名","args":{...匿名ref参数...}}]}；完成查询后直接输出中文回答正文或 {"answer":"..."}。可用只读工具 JSON Schema 如下：',
      opts.toolSchemasJson || ''
    );
  }
  return parts.join('\n');
}

export function validateModelFinalAnswer(run: RunRecord, finalContent: string): ModelValidationResult {
  const userPremises = [
    run.request.userText || '',
    ...(run.recentHistory || []).filter((m) => m.role === 'user').slice(-4).map((m) => m.localText || m.text)
  ].join('\n');
  return validateModelAnswer(finalContent, {
    runId: run.runId,
    dataRevision: run.runRevision,
    store: run.store,
    userText: userPremises
  });
}

export function buildModelCorrectionPrompt(validation: ModelValidationResult): string {
  const reasons = validation.rejected.slice(0, 3).join('；');
  return [
    '上一次回答未通过本地证据规则校验，请针对性修正后直接给出最终回答（不要只道歉）：',
    reasons ? `未通过原因：${reasons}。` : '未通过原因：存在未核实内容或格式不符。',
    '修正要求：业务数字只能使用本轮工具返回过的数值或教师问题中给出的数字；概念公式中的常量请写入反引号公式（如 `得分率 = 得分 ÷ 满分 × 100%`）；不要编造 stu_xxx、exam_xxx、ev_xxx 或 factRef（引用对象代号只能用上下文中已注册的匿名 ref，引用事实用工具返回的真实 factRef）；删除武断因果或人格断言。直接重新输出完整最终回答（正文或 {"answer":"..."}）。'
  ].join('\n');
}

function scopeNarrativeBlock(run: RunRecord, localMode: boolean): AnswerBlock {
  const nameOf = (id?: string) => (id ? run.idToEntity.get(id)?.label || undefined : undefined);
  const parts: string[] = [`数据版本 ${run.runRevision}`];
  const stuName = nameOf(run.targetStudentId);
  const clsName = nameOf(run.targetClassId);
  const examName = nameOf(run.targetExamId);
  if (stuName || run.targetStudentId) parts.push(`当前学生：${stuName || '已绑定目标学生'}`);
  if (clsName || run.targetClassId) parts.push(`班级：${clsName || '已绑定班级'}`);
  if (examName || run.targetExamId) parts.push(`当前考试：${examName || '已绑定考试'}`);
  if (run.subjectCode) parts.push(`科目：${run.subjectCode}`);
  if (run.scopeNotes.length) parts.push(run.scopeNotes.join('；'));
  return {
    type: 'narrative',
    title: localMode ? '本地查询范围说明' : '本次查询范围与对象说明',
    content: parts.join('。') + '。',
    factRefs: [],
    verification: 'VERIFIED'
  };
}

function limitationBlock(content: string, title: string, verification: 'VERIFIED' | 'UNVERIFIED' = 'VERIFIED'): AnswerBlock {
  return { type: 'limitation', title, content, verification, factRefs: [] };
}

function dedupBlocks(blocks: AnswerBlock[]): AnswerBlock[] {
  const seen = new Set<string>();
  const out: AnswerBlock[] = [];
  for (const b of blocks) {
    const key = `${b.type}|${b.title || ''}|${b.content || ''}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(b);
  }
  return out;
}

function isFactTable(b: AnswerBlock): b is Extract<AnswerBlock, { type: 'fact-table' }> {
  return b.type === 'fact-table';
}

function overlapsExistingTable(candidate: AnswerBlock, existing: AnswerBlock[]): boolean {
  if (!isFactTable(candidate)) return false;
  const refs = new Set(candidate.factRefs || []);
  for (const b of existing) {
    if (!isFactTable(b)) continue;
    if ((b.factRefs || []).some((r) => refs.has(r))) return true;
    if (!refs.size && b.content === candidate.content) return true;
  }
  return false;
}

function selectSupportingTables(
  run: RunRecord,
  existingBlocks: AnswerBlock[],
  opts: { maxTables: number; includeLocalOnly?: boolean; preferContext?: AnswerBlock[] }
): AnswerBlock[] {
  const entries = run.store.localFactBlocks;
  const citedRefs = new Set<string>();
  for (const b of existingBlocks) for (const r of b.factRefs || []) citedRefs.add(r);

  const outbound = entries.filter((e) => run.store.outboundEvidenceIds.has(e.evidenceId));
  const cited = outbound.filter((e) => (e.block.factRefs || []).some((r) => citedRefs.has(r)));
  const localOnly = opts.includeLocalOnly ? entries.filter((e) => run.store.localOnlyEvidenceIds.has(e.evidenceId)) : [];

  const candidates: AnswerBlock[] = [];
  const pushUnique = (list: AnswerBlock[]) => {
    for (const b of list) {
      if (candidates.length >= opts.maxTables) break;
      if (overlapsExistingTable(b, existingBlocks) || overlapsExistingTable(b, candidates)) continue;
      candidates.push(b);
    }
  };

  pushUnique(cited.map((e) => e.block));
  pushUnique(outbound.map((e) => e.block));
  if (opts.preferContext) pushUnique(opts.preferContext);
  if (localOnly.length) pushUnique(localOnly.map((e) => e.block));
  return candidates;
}

export async function finishValidatedModelRun(
  host: RunHost,
  run: RunRecord,
  validation: ModelValidationResult
): Promise<AIResult> {
  const blocks: AnswerBlock[] = [...validation.blocks];
  const limitationCodes: string[] = [];

  if (blocks.length === 0) {
    const contextTables = run.store.localFactBlocks
      .filter((e) => run.store.outboundEvidenceIds.has(e.evidenceId))
      .slice(0, 2)
      .map((e) => e.block);
    blocks.push(...contextTables);
  } else {
    blocks.push(...selectSupportingTables(run, blocks, { maxTables: 2 }));
  }

  if (run.scopeNotes.length > 0) blocks.push(scopeNarrativeBlock(run, false));

  if (run.scopeEgressRestricted) {
    blocks.push(...selectSupportingTables(run, blocks, { maxTables: 4, includeLocalOnly: true }).filter((t) => !blocks.includes(t)));
    blocks.push(
      limitationBlock(
        '部分个人明细或数据类别因当前出站授权范围限制未发送给外部模型；相关本地已核实事实已在本条结果中单独列出供教师本地查看。',
        '出站授权范围受限说明'
      )
    );
    limitationCodes.push('EGRESS_SCOPE_RESTRICTED');
  }

  const status: AIResult['status'] =
    run.scopeEgressRestricted || validation.blocks.some((b) => b.type === 'limitation') ? 'PARTIAL' : 'COMPLETE';
  return host.finishRun(run, {
    status,
    answerBlocks: dedupBlocks(blocks),
    evidenceCards: run.store.cards,
    limitationCodes: [...new Set(limitationCodes)],
    source: 'MODEL'
  });
}

export async function finishUnverifiedModelRun(
  host: RunHost,
  run: RunRecord,
  validation: ModelValidationResult,
  contextTables: AnswerBlock[]
): Promise<AIResult> {
  // Keep all claim segments that already passed local verification; never discard them wholesale.
  const blocks: AnswerBlock[] = [...validation.blocks];
  const limitationCodes: string[] = [];

  blocks.push(
    ...selectSupportingTables(run, blocks, {
      maxTables: 3,
      includeLocalOnly: run.scopeEgressRestricted,
      preferContext: contextTables
    })
  );

  if (run.scopeEgressRestricted) {
    blocks.push(
      limitationBlock(
        '部分个人明细或数据类别因当前出站授权范围限制未发送给外部模型；相关本地已核实事实已在本条结果中单独列出（未离开本机）。',
        '出站授权范围受限说明'
      )
    );
    limitationCodes.push('EGRESS_SCOPE_RESTRICTED');
  }

  blocks.push(
    limitationBlock(
      contextTables.length || validation.blocks.length
        ? '模型表述中无法由本轮工具数值或有效引用支撑的部分已隐藏；以上为通过核验的回答内容与本地真实查询得到的已核查事实，请以本地事实与证据卡为准。'
        : '模型未能给出通过本地证据核验的有效回答，且当前可用工具证据有限。请补充更明确的考试/学生范围后重试，或切换到本地检索助手。',
      '已按本地事实核验结果呈现',
      'VERIFIED'
    )
  );

  limitationCodes.push('MODEL_ANSWER_UNVERIFIED');
  if (validation.rejected.some((r) => r.includes('JSON') || r.includes('claims') || r.includes('answer'))) {
    limitationCodes.push('MODEL_FORMAT_FALLBACK');
  }

  return host.finishRun(run, {
    status: 'PARTIAL',
    answerBlocks: dedupBlocks(blocks),
    evidenceCards: run.store.cards,
    limitationCodes: [...new Set(limitationCodes)],
    source: 'MODEL'
  });
}

export function buildModelServiceFallbackBlocks(
  run: RunRecord,
  contextTables: AnswerBlock[],
  content: string,
  title: string
): AnswerBlock[] {
  const blocks: AnswerBlock[] = [];
  for (const e of run.store.localFactBlocks) {
    if (blocks.length >= 4) break;
    if (!run.store.outboundEvidenceIds.has(e.evidenceId) && !run.store.localOnlyEvidenceIds.has(e.evidenceId)) continue;
    if (!overlapsExistingTable(e.block, blocks)) blocks.push(e.block);
  }
  if (!blocks.length) {
    for (const b of contextTables.slice(0, 3)) {
      if (!overlapsExistingTable(b, blocks)) blocks.push(b);
    }
  }
  blocks.push(limitationBlock(content, title, 'VERIFIED'));
  return blocks;
}
