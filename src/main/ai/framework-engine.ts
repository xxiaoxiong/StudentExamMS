import { createAgent, DynamicStructuredTool, modelCallLimitMiddleware, toolCallLimitMiddleware } from 'langchain';
import { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { AIMessage, HumanMessage, SystemMessage, type BaseMessage } from '@langchain/core/messages';
import type { ChatResult } from '@langchain/core/outputs';
import { AppError } from '../../shared/contracts/common';
import type { AIResult, AnswerBlock, ModelProfile } from '../../shared/contracts/ai';
import type { RunHost } from './orchestrator';
import { handleModelToolCall, runLocalDeterministicCore } from './orchestrator';
import type { RunRecord } from './types';
import { requestChatCompletion } from './provider';
import { errorCodeOf, SYSTEM_PROMPT_V1, validateModelClaims } from './evidence';
import { redactForModelText, redactText, sanitizeQuestionForEgress } from './egress';
import { getOpenAiToolSpecs, isKnownReadTool, normalizeToolName } from './tools';

const MAX_MODEL_ROUNDS = 8;
const MAX_TOOL_CALLS = 12;

interface StopState {
  stale: boolean;
  terminate: boolean;
  loopCode: string | null;
  invalid: number;
  illegal: number;
}

function textOf(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map((p: any) => (typeof p === 'string' ? p : typeof p?.text === 'string' ? p.text : '')).filter(Boolean).join('');
  }
  return content === null || content === undefined ? '' : String(content);
}

function localLimitation(content: string, title = '结果说明', verification: 'VERIFIED' | 'UNVERIFIED' = 'VERIFIED'): AnswerBlock {
  return { type: 'limitation', title, content, verification, factRefs: [] };
}

function scopeNarrativeBlock(run: RunRecord, localMode: boolean): AnswerBlock {
  const nameOf = (id?: string) => (id ? run.idToEntity.get(id)?.label || undefined : undefined);
  const parts: string[] = [];
  parts.push(`数据版本 ${run.runRevision}`);
  const stuName = nameOf(run.targetStudentId);
  const clsName = nameOf(run.targetClassId);
  const examName = nameOf(run.targetExamId);
  if (stuName || run.targetStudentId) parts.push(`当前学生：${stuName || '已绑定目标学生'}`);
  if (clsName || run.targetClassId) parts.push(`班级：${clsName || '已绑定班级'}`);
  if (examName || run.targetExamId) parts.push(`当前考试：${examName || '已绑定考试'}`);
  return {
    type: 'narrative',
    title: localMode ? '本地确定性查询范围说明（未联网）' : '本次查询范围与对象说明',
    content: parts.join('。') + '。',
    factRefs: [],
    verification: 'VERIFIED'
  };
}

async function finishStaleRun(host: RunHost, run: RunRecord): Promise<void> {
  const localTables = run.store.localFactBlocks.map((x) => x.block).slice(0, 10);
  await host.finishRun(run, {
    status: 'PARTIAL',
    answerBlocks: [
      localLimitation('分析期间数据已更新，为避免混用不同版本统计，本次结果已停止。请重新提问以获取最新一致结果。', '数据版本已更新（STALE_REVISION）', 'VERIFIED'),
      ...localTables
    ],
    evidenceCards: run.store.cards,
    limitationCodes: ['STALE_REVISION'],
    errorCode: 'STALE_REVISION',
    errorMessage: '分析期间数据已更新，为避免混用不同版本统计，本次结果已停止。',
    source: 'MODEL'
  });
}

interface GuardedModelFields {
  profile: ModelProfile;
  apiKey?: string;
  host: RunHost;
  run: RunRecord;
  stop: StopState;
  boundTools?: Array<Record<string, unknown>>;
}

/**
 * V2 guarded chat model: LangChain agent talks through this BaseChatModel adapter, which delegates
 * every HTTP request to the existing Main egress implementation (requestChatCompletion) so origin pinning,
 * no-redirect, timeout, abort, budget consumption and egress fetch are never bypassed.
 */
class GuardedChatModel extends BaseChatModel {
  override lc_namespace = ['studytrack', 'ai', 'guarded'];
  private readonly stProfile: ModelProfile;
  private readonly stApiKey?: string;
  private readonly stHost: RunHost;
  private readonly stRun: RunRecord;
  private readonly stStop: StopState;
  private readonly stBoundTools: Array<Record<string, unknown>>;

  constructor(fields: GuardedModelFields) {
    super({});
    this.stProfile = fields.profile;
    this.stApiKey = fields.apiKey;
    this.stHost = fields.host;
    this.stRun = fields.run;
    this.stStop = fields.stop;
    this.stBoundTools = fields.boundTools || [];
  }

  override _llmType(): string {
    return 'studytrack-guarded-openai-compatible';
  }

  override bindTools(tools: any[], kwargs?: any): any {
    void kwargs;
    const normalized = (Array.isArray(tools) ? tools : []).map((t: any) => {
      if (t && t.type === 'function' && t.function) return { type: 'function', function: t.function };
      if (t && typeof t === 'object' && t.name) {
        return {
          type: 'function',
          function: {
            name: t.name,
            description: t.description || '',
            parameters: t.schema || t.parameters || { type: 'object', additionalProperties: false, properties: {} }
          }
        };
      }
      return t;
    });
    const next = new GuardedChatModel({ profile: this.stProfile, apiKey: this.stApiKey, host: this.stHost, run: this.stRun, stop: this.stStop, boundTools: normalized });
    return next;
  }

  override async _generate(messages: BaseMessage[], options: any): Promise<ChatResult> {
    void options;
    const host = this.stHost;
    const run = this.stRun;
    const stop = this.stStop;
    if (run.cancelled || host.disabled) throw new AppError('CANCELLED', '已取消 AI 请求');
    if (stop.stale) throw new AppError('CONFLICT', 'STALE_REVISION');
    if (stop.terminate) throw new AppError('LIMIT_EXCEEDED', stop.loopCode || 'TOOL_LOOP_LIMIT');
    if (stop.invalid >= 3) throw new AppError('MODEL_PROTOCOL_ERROR', '模型连续多次输出不合法的工具参数');
    if (stop.illegal >= 2) throw new AppError('LIMIT_EXCEEDED', 'TOOL_NOT_ALLOWED');
    if (run.totalToolCalls >= MAX_TOOL_CALLS) { stop.loopCode = stop.loopCode || 'TOOL_LIMIT_REACHED'; throw new AppError('LIMIT_EXCEEDED', 'TOOL_LIMIT_REACHED'); }
    if (run.toolRounds >= MAX_MODEL_ROUNDS) { stop.loopCode = stop.loopCode || 'TOOL_LIMIT_REACHED'; throw new AppError('LIMIT_EXCEEDED', 'TOOL_LIMIT_REACHED'); }
    run.toolRounds += 1;
    host.setState(run, 'PLANNING');

    const secrets = [...run.knownSecrets, ...run.studentIdentifiers];
    const oaMessages: Array<Record<string, any>> = [];
    for (const m of messages) {
      const type = m._getType();
      if (type === 'system') {
        oaMessages.push({ role: 'system', content: textOf(m.content) });
      } else if (type === 'human') {
        oaMessages.push({ role: 'user', content: redactText(textOf(m.content), secrets) });
      } else if (type === 'ai') {
        const ai = m as AIMessage;
        const toolCalls = Array.isArray((ai as any).tool_calls) ? (ai as any).tool_calls as Array<{ id?: string; name?: string; args?: unknown }> : [];
        const msg: Record<string, any> = { role: 'assistant', content: redactText(textOf(ai.content), secrets) };
        if (toolCalls.length) {
          msg.tool_calls = toolCalls.map((tc, idx) => {
            const rawArgs = JSON.stringify(tc.args && typeof tc.args === 'object' ? tc.args : {});
            const redactedArgs = redactText(rawArgs, secrets);
            let safeArgs = redactedArgs;
            try { JSON.parse(redactedArgs); } catch { safeArgs = JSON.stringify({}); }
            return {
              id: tc.id || `call_${idx + 1}`,
              type: 'function',
              function: { name: String(tc.name || ''), arguments: safeArgs }
            };
          });
        }
        oaMessages.push(msg);
      } else if (type === 'tool') {
        const tm = m as any;
        let toolContent = textOf(m.content);
        if (/is not a valid tool/i.test(toolContent)) {
          toolContent = JSON.stringify({ state: 'TOOL_NOT_ALLOWED', message: '工具不在只读白名单内，已在本地拒绝执行' });
        }
        oaMessages.push({
          role: 'tool',
          tool_call_id: String(tm.tool_call_id || ''),
          ...(tm.name ? { name: String(tm.name) } : {}),
          content: toolContent
        });
      }
    }

    const modelRes = await requestChatCompletion(
      this.stProfile,
      { messages: oaMessages, ...(this.stBoundTools.length ? { tools: this.stBoundTools } : {}) },
      {
        fetchImpl: host.deps.fetchImpl,
        ...(this.stApiKey ? { apiKey: this.stApiKey } : {}),
        signal: run.abortController.signal,
        onBeforeFetch: () => host.checkAndConsumeBudget(this.stProfile)
      }
    );

    if (modelRes.usage && (typeof modelRes.usage.promptTokens === 'number' || typeof modelRes.usage.completionTokens === 'number')) {
      if (!run.tokenUsage) run.tokenUsage = { promptTokens: 0, completionTokens: 0 };
      run.tokenUsage.promptTokens += Number(modelRes.usage.promptTokens || 0);
      run.tokenUsage.completionTokens += Number(modelRes.usage.completionTokens || 0);
    }

    const toolCalls = (modelRes.toolCalls || []).map((tc, idx) => {
      const parsed = tc.parsedArgs && typeof tc.parsedArgs === 'object' && !Array.isArray(tc.parsedArgs)
        ? tc.parsedArgs as Record<string, unknown>
        : {};
      return { id: tc.id || `call_${idx + 1}`, name: tc.name, args: parsed, type: 'tool_call' as const };
    });
    if (toolCalls.length > 0) {
      const illegalCalls = toolCalls.filter((tc) => !isKnownReadTool(normalizeToolName(tc.name), true));
      if (illegalCalls.length > 0) {
        stop.illegal += 1;
        host.emitEvent(run, { type: 'WARNING', code: 'TOOL_NOT_ALLOWED', message: '模型请求调用了非白名单工具，已在本地拒绝执行' });
        if (stop.illegal >= 2) { stop.terminate = true; stop.loopCode = stop.loopCode || 'TOOL_NOT_ALLOWED'; }
      } else {
        stop.illegal = 0;
      }
    }
    const aiMessage = new AIMessage({
      content: modelRes.content || '',
      tool_calls: toolCalls
    });
    return { generations: [{ text: modelRes.content || '', message: aiMessage }] };
  }
}

function buildLangChainTools(host: RunHost, run: RunRecord, stop: StopState) {
  const defs = getOpenAiToolSpecs(true);
  return defs.map((spec) => new DynamicStructuredTool({
    name: spec.function.name,
    description: spec.function.description,
    schema: spec.function.parameters as any,
    func: async (input: any, config?: any) => {
      if (run.cancelled) throw new AppError('CANCELLED', '已取消 AI 请求');
      const callId = (config && typeof config === 'object' && config.toolCall && config.toolCall.id)
        ? String(config.toolCall.id)
        : `lc_${spec.function.name}_${run.totalToolCalls + 1}_${Date.now()}`;
      host.emitEvent(run, {
        type: 'TOOL_PROGRESS',
        tool: normalizeToolName(spec.function.name) || spec.function.name,
        callIndex: run.totalToolCalls + 1,
        state: 'PLANNED',
        message: '模型请求调用工具，正在进行白名单与参数校验'
      });
      const handled = await handleModelToolCall(host, run, spec.function.name, input, callId);
      if (handled.stale) { stop.stale = true; return JSON.stringify(handled.outboundPayload); }
      if (handled.illegalTool) {
        stop.illegal += 1;
        if (stop.illegal >= 2) stop.terminate = true;
      } else {
        stop.illegal = 0;
      }
      if (handled.invalidArgs) stop.invalid += 1; else stop.invalid = 0;
      if (handled.terminateLoop) {
        stop.terminate = true;
        stop.loopCode = stop.loopCode || 'TOOL_LOOP_LIMIT';
      }
      return JSON.stringify(handled.outboundPayload);
    }
  } as any));
}

function isGreetingText(text: string): boolean {
  return /^(你好|您好|hi|hello|你是谁|在吗|谢谢|感谢)[！!。.?~\s]*$/i.test(text.trim())
    || /^(你能做什么|你可以做什么|帮助|help)[？?！!]?$/i.test(text.trim());
}

function buildSystemPrompt(): string {
  return SYSTEM_PROMPT_V1 +
    '\n当前会话已提供只读工具（tools），请优先使用 tool_calls 调用工具查询，拿到真实工具结果后再按 JSON claims 协议输出最终答案。参数提示：compare_exams 的 baselineRef/currentRef/scopeRef 用上下文匿名 ref，metricKey 在问进步最多/前五进步且未强调原始分差时优先用 SCORE_RATE（得分率，跨难度可比）或 subject:history:raw:SCORE_RATE 这类完整键，不要只传指标前缀以免落入原始分差 CAUTION；get_class_statistics 的 metricKeys 传具体指标编码（如 subject:history:raw）或 SCORE_RATE（返回同时含均分与得分率），不要自造缩写；get_question_analysis 问全班阈值人数时传 classRef（currentClassRef）与 threshold（单位：分，所筛选题型合计有效得分阈值），typeRef 可传题型中文标签如“选择题”。写 LIMITATION 或 INTERPRETATION 文本时用自然语言描述对象（如“该学生”“本次考试”），不要直接写 stu_1、exam_1 等内部匿名代号。' +
    '\n【当前上下文的权威范围】system 消息之后的 user 消息中给出匿名范围 JSON：currentStudentRef / currentExamRef / currentClassRef / baselineExamRef 是本次问题的“当前对象”和“当前考试/上次考试”的权威指向，凡问“这次考试”“本次”“当前班级/学生”时请直接使用这些 ref，不要改用考试目录里日期最新但与当前学科无关的考试；context.subjectCode 为当前学科（默认 history），历史学科问题只查 subject:history:raw / 历史指标，不要用数学或总分指标替代；只有当用户明确说到其他考试名称时才查其他考试。' +
    '\n【回答质量要求】1) 数据型问题必须至少调用一次只读工具，不能凭空作答；2) 最终只输出 {"claims":[...]} JSON，不要输出 Markdown 代码块、不要写 {examType} 之类的占位符；3) 先给 FACT（引用工具返回的 factRef），再给 1-3 条简洁的 INTERPRETATION 教学建议，必要时给 LIMITATION；4) 只有工具明确返回 SCOPE_DENIED/NO_DATA 时才说明缺失，不要在正常情况下写“授权范围限制/无法解读”等套话；5) 用简洁中文直答问题，不重复堆砌内部字段名（如 validParticipantCount）。';
}

function buildUserPrompt(run: RunRecord, questionTextForModel: string, contextObj: Record<string, unknown>): string {
  const hist = (run.recentHistory || []).slice(-6);
  let historyText = '';
  if (hist.length) {
    const secrets = [...run.knownSecrets, ...run.studentIdentifiers];
    const lines = hist.map((m) => {
      const clean = redactText(m.text.replace(/\s+/g, ' ').trim(), secrets).slice(0, 400);
      return `${m.role === 'user' ? '教师' : '助手'}：${clean}`;
    }).filter((l) => l.length > 4);
    if (lines.length) historyText = `\n\n【本会话最近对话（仅用于理解多轮追问/总结，已脱敏）】\n${lines.join('\n')}`;
  }
  return `${questionTextForModel}\n\n【当前匿名范围上下文 JSON（仅含匿名引用与口径代码，不含姓名）】\n${JSON.stringify(contextObj)}\n\n提示：currentStudentRef、currentExamRef、currentClassRef 等匿名 ref 可直接作为工具参数 studentRef、examRef、classRef 等使用。${historyText}`;
}

/**
 * LangChain framework engine (V2 default for tool-supporting models):
 * createAgent + read-only tools + model/tool call limit middleware + existing local evidence/claims verification.
 */
export async function runLangChainAgent(host: RunHost, run: RunRecord, profile: ModelProfile): Promise<void> {
  const apiKey = await host.getApiKey(profile.id);
  if (run.cancelled || run.doneSent || host.disabled) {
    if (run.cancelled && !run.doneSent) await host.cancelRunInternal(run);
    return;
  }

  const contextObj: Record<string, unknown> = {
    dataRevision: run.runRevision,
    scopeSelection: run.request.scopeSelection
  };
  if (run.targetStudentId) contextObj.currentStudentRef = run.aliases.register('student', run.targetStudentId);
  if (run.targetExamId) {
    contextObj.currentExamRef = run.aliases.register('exam', run.targetExamId);
    contextObj.currentExamRefs = [run.aliases.register('exam', run.targetExamId)];
  }
  if (run.targetClassId) contextObj.currentClassRef = run.aliases.register('class', run.targetClassId);
  if (run.frozenContext.baselineExamId) contextObj.baselineExamRef = run.aliases.register('exam', run.frozenContext.baselineExamId);
  if (run.subjectCode) contextObj.subjectCode = run.subjectCode;
  if (run.rankScope) contextObj.rankScope = run.rankScope;

  let questionTextForModel: string;
  if (run.consent?.categories.includes('QUESTION_TEXT')) {
    try {
      questionTextForModel = sanitizeQuestionForEgress(run.request.userText, [...run.studentIdentifiers]);
      run.questionTextApproved = true;
    } catch {
      questionTextForModel = '请根据当前匿名范围上下文查询学情数据并给出基于证据的回答（原始问题文本未通过出站脱敏，已省略）。';
    }
  } else {
    questionTextForModel = '请根据当前匿名范围上下文，使用只读工具查询真实学情数据并给出基于证据的回答（教师原始问题文本未获外发类别授权已省略，请查询当前范围概况并说明限制）。';
  }

  const stop: StopState = { stale: false, terminate: false, loopCode: null, invalid: 0, illegal: 0 };
  const guardedModel = new GuardedChatModel({ profile, ...(apiKey ? { apiKey } : {}), host, run, stop });
  const tools = buildLangChainTools(host, run, stop);
  const agent = createAgent({
    model: guardedModel as any,
    tools: tools as any,
    middleware: [
      modelCallLimitMiddleware({ runLimit: MAX_MODEL_ROUNDS, exitBehavior: 'end' }),
      toolCallLimitMiddleware({ runLimit: MAX_TOOL_CALLS, exitBehavior: 'continue' })
    ] as any
  });

  const baseMessages: BaseMessage[] = [
    new SystemMessage(buildSystemPrompt()),
    new HumanMessage(buildUserPrompt(run, questionTextForModel, contextObj))
  ];

  let finalContent = '';
  try {
    const result = await agent.invoke({ messages: baseMessages } as any);
    const outMessages: BaseMessage[] = (result as any)?.messages || [];
    const lastAi = [...outMessages].reverse().find((m) => m._getType() === 'ai') as AIMessage | undefined;
    finalContent = lastAi ? textOf(lastAi.content) : '';
  } catch (err) {
    if (run.doneSent) return;
    if (stop.stale) { await finishStaleRun(host, run); return; }
    if (run.cancelled || host.disabled || errorCodeOf(err) === 'CANCELLED') {
      if (run.cancelled && !run.doneSent) await host.cancelRunInternal(run);
      return;
    }
    const code = errorCodeOf(err) || 'IO_ERROR';
    const localTables = run.store.localFactBlocks.map((x) => x.block).slice(0, 5);
    const hadModelCards = run.store.cards.length > 0;
    if (code === 'LIMIT_EXCEEDED') {
      const isLoop = Boolean(stop.loopCode || stop.terminate || stop.illegal >= 2 || stop.invalid >= 3);
      if (!isLoop) {
        const budgetMsg = err instanceof AppError ? err.message : '已达到为该模型配置的调用次数预算上限';
        await host.finishRun(run, {
          status: 'PARTIAL',
          answerBlocks: [
            ...localTables,
            localLimitation('已达到为该模型配置的调用次数预算上限，后续模型请求已在本地拦截且未发起网络请求。上方（如有）为已查询到的本地已核实事实，请调整预算配置或改用本地检索助手。', '模型调用预算已达上限（LIMIT_EXCEEDED）', 'VERIFIED')
          ],
          evidenceCards: run.store.cards,
          limitationCodes: ['LIMIT_EXCEEDED'],
          errorCode: 'LIMIT_EXCEEDED',
          errorMessage: budgetMsg,
          source: 'MODEL'
        });
        return;
      }
      const loopCode = stop.loopCode || (stop.illegal >= 2 ? 'TOOL_NOT_ALLOWED' : 'TOOL_LIMIT_REACHED');
      await host.finishRun(run, {
        status: 'PARTIAL',
        answerBlocks: [
          ...localTables,
          localLimitation(
            loopCode === 'TOOL_NOT_ALLOWED'
              ? '模型连续尝试调用只读白名单之外的工具，已被安全策略拦截并终止模型规划（未执行任何写入、SQL 或非法工具）。上方为本地已核实事实（如有）。'
              : loopCode === 'TOOL_LOOP_LIMIT'
                ? '模型重复或超限的工具调用已被本地限制策略终止。请以本地已核实事实表为准。'
                : '已达到单次运行的最大模型轮数或工具调用次数上限，后续模型请求已在本地拦截且未发起网络请求。上方（如有）为已查询到的本地已核实事实。',
            loopCode === 'TOOL_NOT_ALLOWED' ? '已终止异常工具调用并安全降级' : '工具/模型预算上限已触发',
            'VERIFIED'
          )
        ],
        evidenceCards: run.store.cards,
        limitationCodes: [loopCode, 'MODEL_ANSWER_UNVERIFIED'],
        source: 'MODEL'
      });
      return;
    }
    // 模型服务异常时不让用户空手而归：用本地检索助手给出已核查结果，同时保留错误码与真实状态（不冒充模型成功）。
    let localFallbackBlocks: AnswerBlock[] = [];
    try {
      host.setState(run, 'QUERYING');
      const localResult = await runLocalDeterministicCore(host, run);
      localFallbackBlocks = [scopeNarrativeBlock(run, true), ...localResult.blocks];
    } catch {
      localFallbackBlocks = [];
    }
    const localFirst = localFallbackBlocks.length ? localFallbackBlocks : localTables;
    if (code === 'MODEL_PROTOCOL_ERROR') {
      await host.finishRun(run, {
        status: hadModelCards ? 'PARTIAL' : 'FAILED',
        answerBlocks: [
          ...localFirst,
          localLimitation('模型返回内容不符合协议，已停止模型调用；以上为本地检索助手基于真实数据的已核查结果（可重试或更换模型）。', '模型响应协议错误', 'VERIFIED')
        ],
        evidenceCards: run.store.cards,
        limitationCodes: ['MODEL_PROTOCOL_ERROR', 'MODEL_ANSWER_UNVERIFIED'],
        errorCode: 'MODEL_PROTOCOL_ERROR',
        errorMessage: '模型连续多次返回无效工具参数或 JSON 解析失败，已停止调用',
        source: 'MODEL'
      });
      return;
    }
    const errObj = err instanceof AppError ? err : null;
    const safeMsg = errObj?.message || '模型服务调用失败，非 AI 业务功能不受影响';
    await host.finishRun(run, {
      status: hadModelCards && code !== 'MODEL_NOT_CONFIGURED' ? 'PARTIAL' : 'FAILED',
      answerBlocks: [
        ...localFirst,
        localLimitation(
          code === 'MODEL_TIMEOUT'
            ? '模型响应超时（MODEL_TIMEOUT），未能获得模型解释；以上为本地检索助手基于真实数据查询的已核查结果。可稍后重试或更换模型，非 AI 分析功能不受影响。'
            : `${safeMsg}（错误代码：${code}）；以上为本地检索助手基于真实数据查询的已核查结果。可更换模型或稍后重试，非 AI 功能不受影响。`,
          '模型服务未能完成回答，已提供本地检索结果',
          'VERIFIED'
        )
      ],
      evidenceCards: run.store.cards,
      limitationCodes: [code],
      errorCode: code,
      errorMessage: safeMsg,
      source: 'MODEL'
    });
    return;
  }

  if (run.cancelled || run.doneSent) {
    if (run.cancelled && !run.doneSent) await host.cancelRunInternal(run);
    return;
  }
  if (stop.stale) { await finishStaleRun(host, run); return; }

  const isGreeting = isGreetingText(redactForModelText(run.request.userText, [...run.knownSecrets, ...run.studentIdentifiers]));
  if (run.store.cards.length === 0 && !isGreeting) {
    // 模型没有调用任何数据工具时，直接用本地检索助手给出完整、已核查的回答（不再展示“未按要求调用工具”的失败墙）。
    host.setState(run, 'QUERYING');
    const localResult = await runLocalDeterministicCore(host, run);
    await host.finishRun(run, {
      status: 'PARTIAL',
      answerBlocks: [scopeNarrativeBlock(run, true), ...localResult.blocks],
      evidenceCards: run.store.cards,
      limitationCodes: [...new Set([...localResult.limitationCodes, 'MODEL_NO_TOOL_FALLBACK'])],
      source: 'LOCAL_DETERMINISTIC'
    });
    return;
  }
  if (isGreeting && run.store.cards.length === 0) {
    host.setState(run, 'VALIDATING_ANSWER');
    await host.finishRun(run, {
      status: 'COMPLETE',
      answerBlocks: [{
        type: 'narrative',
        title: '学情助手使用说明',
        verification: 'VERIFIED',
        factRefs: [],
        content: '您好，我是本地学情分析助手。您可以直接问我某位学生的历史成绩、最近进步或退步名单、全班历史题型阈值统计、缺考与数据质量等问题，我会通过只读工具查询真实数据并给出可核查的证据卡。'
      }],
      evidenceCards: [],
      limitationCodes: [],
      source: 'MODEL'
    });
    return;
  }

  host.setState(run, 'INTERPRETING');
  host.setState(run, 'VALIDATING_ANSWER');
  let validation = validateModelClaims(finalContent, { runId: run.runId, dataRevision: run.runRevision, store: run.store });

  let answerCorrections = 0;
  while ((validation.hadFabrication || validation.rejected.length > 0) && answerCorrections < 1 && run.toolRounds < MAX_MODEL_ROUNDS) {
    answerCorrections += 1;
    const correctionMessages: BaseMessage[] = [
      ...baseMessages,
      new AIMessage(redactText(finalContent, [...run.knownSecrets, ...run.studentIdentifiers])),
      new HumanMessage('上一次回答未通过事实核验：存在未知 factRef/evidenceId、未核实的数字（如排名/分数/人数）或未经支持的因果与人格表述。请仅引用工具返回的真实 factRef，INTERPRETATION 不要写具体数字、不要做人格因果归因，重新只输出 {"claims":[...]}。')
    ];
    try {
      const retryResult = await agent.invoke({ messages: correctionMessages } as any);
      const outMessages: BaseMessage[] = (retryResult as any)?.messages || [];
      const lastAi = [...outMessages].reverse().find((m) => m._getType() === 'ai') as AIMessage | undefined;
      finalContent = lastAi ? textOf(lastAi.content) : finalContent;
      validation = validateModelClaims(finalContent, { runId: run.runId, dataRevision: run.runRevision, store: run.store });
    } catch {
      if (stop.stale) { await finishStaleRun(host, run); return; }
      if (run.cancelled || host.disabled) { await host.cancelRunInternal(run); return; }
      break;
    }
  }

  const blocks: AnswerBlock[] = [];
  const limitationCodes: string[] = [];
  const hasFactTable = validation.blocks.some((b) => b.type === 'fact-table' && b.verification === 'VERIFIED');
  const hasAnyFallback = validation.hadFabrication || validation.rejected.length > 0 || validation.blocks.length === 0;
  const localTables = run.store.localFactBlocks.map((x) => x.block);

  if (hasAnyFallback) {
    const seenBlocks = new Set<AnswerBlock>();
    const addBlock = (b: AnswerBlock) => { if (!seenBlocks.has(b)) { seenBlocks.add(b); blocks.push(b); } };
    // 模型解释未通过本地事实核验 / 输出格式不合规时：用本地检索助手补齐完整已核查事实，
    // 只保留核验通过的解释段落，避免把“核验失败墙”直接丢给教师。
    let localCoreBlocks: AnswerBlock[] = [];
    try {
      host.setState(run, 'QUERYING');
      const localResult = await runLocalDeterministicCore(host, run);
      localCoreBlocks = localResult.blocks;
      for (const c of localResult.limitationCodes) limitationCodes.push(c);
    } catch {
      localCoreBlocks = [];
    }
    addBlock(scopeNarrativeBlock(run, localCoreBlocks.length > 0));
    if (localCoreBlocks.length > 0) {
      // 本地检索引擎已给出完整、已核查的权威结果：丢弃模型未通过核验/自相矛盾的解释段落，避免误导。
      for (const t of localCoreBlocks) addBlock(t);
    } else {
      if (!hasFactTable) for (const t of localTables) addBlock(t);
      for (const b of validation.blocks) addBlock(b);
    }
    addBlock(localLimitation(
      '模型解释未通过本地事实核验的部分已隐藏，以上为本地检索助手基于真实数据核验后的结果；数字与名单均可在本地证据卡中复核。',
      '已按本地事实核验结果呈现',
      'VERIFIED'
    ));
    if (!blocks.some((b) => b.type === 'suggestion')) {
      addBlock({
        type: 'suggestion',
        title: '通用审慎建议（非事实结论）',
        content: '建议结合本地已核实事实表，进一步核对试卷难度、题型得分结构、计分口径与排名范围后再制定针对性辅导计划；对失分题可先在题型与知识点页面核查证据。',
        factRefs: localTables.flatMap((t) => t.factRefs).slice(0, 20),
        verification: 'INTERPRETATION'
      });
    }
    limitationCodes.push('MODEL_ANSWER_UNVERIFIED');
    if (validation.rejected.some((r) => r.includes('JSON') || r.includes('claims'))) limitationCodes.push('MODEL_FORMAT_FALLBACK');
    if (run.scopeEgressRestricted) {
      limitationCodes.push('EGRESS_SCOPE_RESTRICTED');
      for (const t of run.store.localFactBlocks) {
        if (run.store.localOnlyEvidenceIds.has(t.evidenceId)) addBlock(t.block);
      }
      addBlock(localLimitation('部分个人明细超出当前出站授权范围，未发送给外部模型；相关本地已核实事实已在本条结果中列出（未离开本机）。', '出站范围说明', 'VERIFIED'));
    }
    await host.finishRun(run, {
      status: 'PARTIAL',
      answerBlocks: blocks,
      evidenceCards: run.store.cards,
      limitationCodes: [...new Set(limitationCodes)],
      source: 'MODEL'
    });
    return;
  }

  if (run.scopeNotes.length > 0) blocks.push(scopeNarrativeBlock(run, false));
  if (!hasFactTable) blocks.push(...localTables);
  blocks.push(...validation.blocks);
  let status: AIResult['status'] = validation.blocks.some((b) => b.type === 'limitation') ? 'PARTIAL' : 'COMPLETE';
  if (run.scopeEgressRestricted) {
    status = 'PARTIAL';
    limitationCodes.push('EGRESS_SCOPE_RESTRICTED');
    const seenBlocks = new Set(blocks);
    for (const t of run.store.localFactBlocks) {
      if (run.store.localOnlyEvidenceIds.has(t.evidenceId) && !seenBlocks.has(t.block)) blocks.push(t.block);
    }
    blocks.push(localLimitation('部分个人明细或数据类别因当前出站授权范围限制未发送给外部模型；相关本地已核实事实已在本条结果中单独列出供教师本地查看。', '出站授权范围受限说明', 'VERIFIED'));
  }
  await host.finishRun(run, {
    status,
    answerBlocks: blocks,
    evidenceCards: run.store.cards,
    limitationCodes: [...new Set(limitationCodes)],
    source: 'MODEL'
  });
}
