import { createAgent, DynamicStructuredTool, modelCallLimitMiddleware, toolCallLimitMiddleware } from 'langchain';
import { BaseChatModel } from '@langchain/core/language_models/chat_models';
import { AIMessage, HumanMessage, SystemMessage, type BaseMessage } from '@langchain/core/messages';
import type { ChatResult } from '@langchain/core/outputs';
import { AppError } from '../../shared/contracts/common';
import type { AnswerBlock, ModelProfile } from '../../shared/contracts/ai';
import type { RunHost } from './orchestrator';
import { collectContextVerifiedBlocks, handleModelToolCall } from './orchestrator';
import type { RunRecord } from './types';
import { requestChatCompletion } from './provider';
import { errorCodeOf } from './evidence';
import { redactText, sanitizeQuestionForEgress } from './egress';
import { getModelOpenAiToolSpecs, isKnownReadTool, normalizeToolName, validateToolArgs } from './tools';
import {
  buildModelContextObject,
  buildModelCorrectionPrompt,
  buildModelServiceFallbackBlocks,
  buildModelSystemPrompt,
  buildModelUserPrompt,
  finishUnverifiedModelRun,
  finishValidatedModelRun,
  validateModelFinalAnswer,
  type ModelValidationResult
} from './model-answer';

const MAX_MODEL_ROUNDS = 8;
const MAX_TOOL_CALLS = 12;

interface StopState {
  stale: boolean;
  terminate: boolean;
  loopCode: string | null;
  invalid: number;
  illegal: number;
  pendingInvalid: boolean;
}

function textOf(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map((p: any) => (typeof p === 'string' ? p : typeof p?.text === 'string' ? p.text : '')).filter(Boolean).join('');
  }
  return content === null || content === undefined ? '' : String(content);
}

function localLimitation(content: string, title = '结果说明', verification: 'VERIFIED' | 'UNVERIFIED' = 'VERIFIED') {
  return { type: 'limitation' as const, title, content, verification, factRefs: [] };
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
    const next = new GuardedChatModel({
      profile: this.stProfile,
      ...(this.stApiKey ? { apiKey: this.stApiKey } : {}),
      host: this.stHost,
      run: this.stRun,
      stop: this.stStop,
      boundTools: normalized
    });
    return next;
  }

  override async _generate(messages: BaseMessage[], options: any): Promise<ChatResult> {
    void options;
    const host = this.stHost;
    const run = this.stRun;
    const stop = this.stStop;
    if (run.cancelled || host.disabled) throw new AppError('CANCELLED', '已取消 AI 请求');
    if (stop.stale) throw new AppError('CONFLICT', 'STALE_REVISION');

    // Aggregate previous turn's invalid tool outcome once per model round (idempotent per-turn boolean).
    if (stop.pendingInvalid) {
      stop.invalid += 1;
      stop.pendingInvalid = false;
    } else if (run.toolRounds > 0) {
      stop.invalid = 0;
    }

    if (stop.terminate) throw new AppError('LIMIT_EXCEEDED', stop.loopCode || 'TOOL_LOOP_LIMIT');
    if (stop.invalid >= 3) throw new AppError('MODEL_PROTOCOL_ERROR', '模型连续多次输出不合法的工具参数');
    if (stop.illegal >= 2) { stop.loopCode = stop.loopCode || 'TOOL_NOT_ALLOWED'; throw new AppError('LIMIT_EXCEEDED', stop.loopCode); }
    if (run.totalToolCalls >= MAX_TOOL_CALLS) { stop.loopCode = stop.loopCode || 'TOOL_LIMIT_REACHED'; throw new AppError('LIMIT_EXCEEDED', 'TOOL_LIMIT_REACHED'); }
    if (run.toolRounds >= MAX_MODEL_ROUNDS) { stop.loopCode = stop.loopCode || 'TOOL_LIMIT_REACHED'; throw new AppError('LIMIT_EXCEEDED', 'TOOL_LIMIT_REACHED'); }
    run.toolRounds += 1;
    host.setState(run, 'PLANNING');

    const secrets = [...run.knownSecrets, ...run.studentIdentifiers, ...run.aliases.allRealIds()];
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
      const canonical = normalizeToolName(tc.name);
      if (canonical && isKnownReadTool(canonical, true) && (tc.parseError || !validateToolArgs(canonical, tc.parsedArgs).ok)) {
        stop.pendingInvalid = true;
      }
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
  const defs = getModelOpenAiToolSpecs();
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
        if (stop.illegal >= 2) { stop.terminate = true; stop.loopCode = stop.loopCode || 'TOOL_NOT_ALLOWED'; }
      } else {
        stop.illegal = 0;
      }
      if (handled.invalidArgs) stop.pendingInvalid = true;
      if (handled.terminateLoop) {
        stop.terminate = true;
        stop.loopCode = stop.loopCode || 'TOOL_LOOP_LIMIT';
      }
      return JSON.stringify(handled.outboundPayload);
    }
  } as any));
}

/**
 * LangChain framework engine (V2 default for tool-supporting models).
 * Model decides autonomously whether to call tools; final answers (including direct prose concept/help
 * answers) are verified uniformly rather than routed through regex intent templates.
 */
export async function runLangChainAgent(host: RunHost, run: RunRecord, profile: ModelProfile): Promise<void> {
  const apiKey = await host.getApiKey(profile.id);
  if (run.cancelled || run.doneSent || host.disabled) {
    if (run.cancelled && !run.doneSent) await host.cancelRunInternal(run);
    return;
  }

  const contextObj = buildModelContextObject(run);

  let questionTextForModel: string;
  if (run.consent?.categories.includes('QUESTION_TEXT')) {
    try {
      questionTextForModel = sanitizeQuestionForEgress(run.request.userText, [...run.studentIdentifiers]);
      run.questionTextApproved = true;
    } catch {
      questionTextForModel = '请根据当前匿名范围上下文与对话上下文理解教师问题并给出基于证据的回答（原始问题文本未通过出站脱敏，已省略）。';
    }
  } else {
    questionTextForModel = '请根据当前匿名范围上下文，使用只读工具查询真实学情数据并给出基于证据的回答（教师原始问题文本未获外发类别授权已省略）。';
  }

  const stop: StopState = { stale: false, terminate: false, loopCode: null, invalid: 0, illegal: 0, pendingInvalid: false };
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
    new SystemMessage(buildModelSystemPrompt({ nativeTools: true, allowTools: true })),
    new HumanMessage(buildModelUserPrompt(run, questionTextForModel, contextObj))
  ];

  let conversationMessages: BaseMessage[] = baseMessages;
  let finalContent = '';
  try {
    const result = await agent.invoke({ messages: baseMessages } as any);
    const outMessages: BaseMessage[] = (result as any)?.messages || [];
    conversationMessages = outMessages.length ? outMessages : baseMessages;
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
    const hadOutboundEvidence = run.store.outboundEvidenceIds.size > 0;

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
              ? '模型尝试调用的工具不在只读白名单内，已被安全策略拦截（未执行任何写入、SQL 或非法工具）。请以本地已核实事实或重新提问为准。'
              : '工具/模型调用已达到单次运行上限或触发重复保护，后续调用已安全停止。上方（如有）为已查询到的本地已核实事实。',
            loopCode === 'TOOL_NOT_ALLOWED' ? '非白名单工具调用已拦截' : '工具/模型预算上限已触发',
            'VERIFIED'
          )
        ],
        evidenceCards: run.store.cards,
        limitationCodes: [loopCode, 'MODEL_ANSWER_UNVERIFIED'],
        source: 'MODEL'
      });
      return;
    }

    // 协议错误与网络/超时异常：不跑正则意图路由，保留本轮已查询证据或按结构化页面范围取本地已核实事实。
    let contextTables: AnswerBlock[] = localTables;
    try {
      contextTables = await collectContextVerifiedBlocks(host, run, { maxBlocks: 2 });
    } catch {
      contextTables = localTables;
    }

    if (code === 'MODEL_PROTOCOL_ERROR') {
      await host.finishRun(run, {
        status: hadOutboundEvidence || run.store.cards.length > 0 ? 'PARTIAL' : 'FAILED',
        answerBlocks: buildModelServiceFallbackBlocks(
          run,
          contextTables,
          '模型返回的工具调用参数或响应结构连续不符合协议，已停止模型调用；以上为本地真实查询得到的已核查事实（如有），可调整后重试或更换模型。',
          '模型响应协议错误'
        ),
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
      status: hadOutboundEvidence && code !== 'MODEL_NOT_CONFIGURED' ? 'PARTIAL' : 'FAILED',
      answerBlocks: buildModelServiceFallbackBlocks(
        run,
        contextTables,
        code === 'MODEL_TIMEOUT'
          ? '模型响应超时（MODEL_TIMEOUT），未能获得模型完整解释；以上由本地检索助手基于当前范围查询并核实。可稍后重试或更换模型。'
          : `${safeMsg}（错误代码：${code}）；以上由本地检索助手基于当前范围查询并核实。可检查模型配置、更换模型或稍后重试。`,
        '模型服务未能完成回答，已提供本地检索结果'
      ),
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

  host.setState(run, 'INTERPRETING');
  host.setState(run, 'VALIDATING_ANSWER');

  let validation: ModelValidationResult = validateModelFinalAnswer(run, finalContent);
  let answerCorrections = 0;
  while ((validation.hadFabrication || validation.rejected.length > 0) && answerCorrections < 1 && run.toolRounds < MAX_MODEL_ROUNDS) {
    answerCorrections += 1;
    const correctionMessages: BaseMessage[] = [
      ...conversationMessages,
      new HumanMessage(buildModelCorrectionPrompt(validation))
    ];
    try {
      const retryResult = await agent.invoke({ messages: correctionMessages } as any);
      const outMessages: BaseMessage[] = (retryResult as any)?.messages || [];
      if (outMessages.length) conversationMessages = outMessages;
      const lastAi = [...outMessages].reverse().find((m) => m._getType() === 'ai') as AIMessage | undefined;
      finalContent = lastAi ? textOf(lastAi.content) : finalContent;
      validation = validateModelFinalAnswer(run, finalContent);
    } catch (err) {
      if (stop.stale) { await finishStaleRun(host, run); return; }
      if (run.cancelled || host.disabled) { await host.cancelRunInternal(run); return; }
      void err;
      break;
    }
  }

  if (run.cancelled || run.doneSent) {
    if (run.cancelled && !run.doneSent) await host.cancelRunInternal(run);
    return;
  }
  if (stop.stale) { await finishStaleRun(host, run); return; }

  if (!validation.hadFabrication && validation.rejected.length === 0 && validation.blocks.length > 0) {
    await finishValidatedModelRun(host, run, validation);
    return;
  }

  let contextTables: AnswerBlock[] = [];
  try {
    contextTables = await collectContextVerifiedBlocks(host, run, { maxBlocks: 2 });
  } catch {
    contextTables = [];
  }
  await finishUnverifiedModelRun(host, run, validation, contextTables);
}
