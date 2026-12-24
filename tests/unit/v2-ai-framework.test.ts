import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createAgent, DynamicStructuredTool, FakeToolCallingModel } from 'langchain';
import { selectAgentRuntime } from '../../src/main/ai/runtime-interface';
import { AIManager } from '../../src/main/ai/index';

const tempDirs: string[] = [];
afterEach(() => { for (const d of tempDirs.splice(0)) { try { fs.rmSync(d, { recursive: true, force: true }); } catch { /* ignore */ } } });

describe('V2 LangChain framework runtime PoC (V2-401/402/410)', () => {
  it('createAgent executes a strict JSON-schema read-only tool through FakeToolCallingModel without any network', async () => {
    const fetchSpy = vi.fn(async () => { throw new Error('network must not be used in framework PoC'); });
    const originalFetch = globalThis.fetch;
    globalThis.fetch = fetchSpy as unknown as typeof fetch;
    try {
      let executed = 0;
      let received: any = null;
      const tool = new DynamicStructuredTool({
        name: 'get_class_statistics',
        description: '读取历史班级统计',
        schema: {
          type: 'object', additionalProperties: false,
          properties: { metricKey: { type: 'string' }, classRef: { type: 'string' } },
          required: ['metricKey']
        },
        func: async (args: any) => { executed += 1; received = args; return JSON.stringify({ ok: true, factRefs: ['fact_1'], rows: [{ meanScoreRate: 72.5 }] }); }
      } as any);
      const model = new FakeToolCallingModel({
        toolCalls: [
          [{ name: 'get_class_statistics', args: { metricKey: 'SCORE_RATE', classRef: 'cls_1' }, id: 'call_1', type: 'tool_call' }],
          []
        ],
        toolStyle: 'openai'
      });
      const agent = createAgent({ model, tools: [tool] as any });
      const res: any = await agent.invoke({ messages: [{ role: 'user', content: '这次历史均分和得分率是多少？' }] });
      expect(executed).toBe(1);
      expect(received).toEqual({ metricKey: 'SCORE_RATE', classRef: 'cls_1' });
      const toolMsg = res.messages.find((m: any) => m._getType() === 'tool');
      expect(toolMsg).toBeTruthy();
      expect(String(toolMsg.content)).toContain('72.5');
      expect(fetchSpy).not.toHaveBeenCalled();
      expect(process.env.LANGSMITH_TRACING).toBeUndefined();
      expect(process.env.LANGCHAIN_TRACING_V2).toBeUndefined();
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('selects isolated runtime engines: langchain default for tool models, legacy only explicit/fallback', () => {
    const profile: any = { id: 'p1', allowTools: true };
    expect(selectAgentRuntime('langchain', profile).name).toBe('langchain');
    expect(selectAgentRuntime('legacy', profile).name).toBe('legacy');
    expect(selectAgentRuntime('langchain', { ...profile, allowTools: false }).name).toBe('legacy');
  });

  it('AIManager defaults to langchain engine, exposes status, and persists explicit legacy rollback', async () => {
    const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'st-ai-rt-'));
    tempDirs.push(configDir);
    const bridge: any = {
      getDataRevision: async () => 1, toolQuery: async () => ({ rows: [], summary: {}, warnings: [], totalCount: 0, sourceRefIds: [], egressClass: 'AGGREGATE', state: 'NO_DATA' }),
      entityDirectory: async () => [], persistEvidence: async () => undefined, getEvidenceRecord: async () => null, listEvidenceByRun: async () => [],
      upsertSession: async () => undefined, getSession: async () => null, appendMessage: async () => undefined,
      listMessages: async () => ({ items: [], total: 0 }), listSessions: async () => [], renameSession: async () => undefined,
      deleteSessionData: async () => ({ deletedSessions: 0, deletedMessages: 0, deletedEvidence: 0 }), saveDraft: async () => undefined,
      updateDraft: async () => undefined, listDrafts: async () => []
    };
    const mgr = new AIManager({ configDir, secureDir: path.join(configDir, 'secure'), bridge, getWorkspaceId: () => 'ws-1', onEvent: () => undefined });
    expect(mgr.getRuntimeEngine()).toEqual({ engine: 'langchain', defaultEngine: 'langchain' });
    expect(mgr.getStatus().runtimeEngine).toBe('langchain');
    await mgr.setRuntimeEngine('legacy');
    expect(mgr.getRuntimeEngine().engine).toBe('legacy');
    expect(JSON.parse(fs.readFileSync(path.join(configDir, 'ai-runtime-engine.json'), 'utf8')).engine).toBe('legacy');
    const mgr2 = new AIManager({ configDir, secureDir: path.join(configDir, 'secure'), bridge, getWorkspaceId: () => 'ws-1', onEvent: () => undefined });
    expect(mgr2.getRuntimeEngine().engine).toBe('legacy');
    await mgr2.setRuntimeEngine('langchain');
    expect(mgr2.getRuntimeEngine().engine).toBe('langchain');
    await expect(mgr2.setRuntimeEngine('bogus' as any)).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
  });

  it('V2 AI workspace and side panel suggestion prompts stay history-only and context-aware', () => {
    const assistant = fs.readFileSync(path.join(process.cwd(), 'src/renderer/pages/assistant/AssistantPage.tsx'), 'utf8');
    const panel = fs.readFileSync(path.join(process.cwd(), 'src/renderer/features/ai-panel/GlobalAIAssistant.tsx'), 'utf8');
    for (const src of [assistant, panel]) {
      expect(src).not.toMatch(/全班各科|各科均分|他的数学|市排名是多少|六科/);
    }
    expect(assistant).toContain('这场考试还没有逐题数据，如何补充历史逐题分析表？');
    expect(assistant).toContain('ai-target-changed');
    expect(panel).toContain('HISTORY_EXAMPLES_EMPTY');
    expect(panel).toContain('这次班级主要失分在哪里？');
  });
});
