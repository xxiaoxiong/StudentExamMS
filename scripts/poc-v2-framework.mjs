// V2-401 framework PoC: runnable LangChain createAgent PoC without network.
// Usage: npm run poc:v2:framework   (or ELECTRON_RUN_AS_NODE=1 electron scripts/poc-v2-framework.mjs for checkpointer ABI)
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const readPkg = (p) => JSON.parse(fs.readFileSync(path.join(process.cwd(), 'node_modules', p, 'package.json'), 'utf8'));

const { createAgent, DynamicStructuredTool, FakeToolCallingModel } = await import('langchain');
let toolCalls = 0;
let networkCalls = 0;
const realFetch = globalThis.fetch;
globalThis.fetch = async (...args) => { networkCalls += 1; throw new Error('PoC must not access network: ' + String(args[0])); };
try {
  const tool = new DynamicStructuredTool({
    name: 'get_class_statistics',
    description: '读取历史班级统计（PoC 只读工具）',
    schema: { type: 'object', additionalProperties: false, properties: { metricKey: { type: 'string' } }, required: ['metricKey'] },
    func: async (args) => { toolCalls += 1; return JSON.stringify({ ok: true, args, rows: [{ meanScoreRate: 72.5, factRef: 'fact_1' }] }); }
  });
  const model = new FakeToolCallingModel({
    toolCalls: [[{ name: 'get_class_statistics', args: { metricKey: 'SCORE_RATE' }, id: 'call_1', type: 'tool_call' }], []],
    toolStyle: 'openai'
  });
  const agent = createAgent({ model, tools: [tool] });
  const res = await agent.invoke({ messages: [{ role: 'user', content: '这次历史得分率是多少？' }] });
  const toolMsg = res.messages.find((m) => m._getType() === 'tool');
  if (toolCalls !== 1) throw new Error(`expected 1 tool execution, got ${toolCalls}`);
  if (!toolMsg || !String(toolMsg.content).includes('72.5')) throw new Error('tool result not fed back into agent');
  if (networkCalls !== 0) throw new Error('framework performed unexpected network call');
  if (process.env.LANGSMITH_TRACING || process.env.LANGCHAIN_TRACING_V2) throw new Error('LangSmith tracing env must not be enabled');
} finally {
  globalThis.fetch = realFetch;
}

const report = {
  poc: 'PASS',
  networkCalls,
  toolCalls,
  tracingEnvEnabled: Boolean(process.env.LANGSMITH_TRACING || process.env.LANGCHAIN_TRACING_V2),
  versions: {
    langchain: readPkg('langchain').version,
    core: readPkg('@langchain/core').version,
    openai: readPkg('@langchain/openai').version,
    langgraph: readPkg('@langchain/langgraph').version,
    sqliteSaver: readPkg('@langchain/langgraph-checkpoint-sqlite').version,
    betterSqlite3: readPkg('better-sqlite3').version
  }
};

// Durable checkpointer probe is only meaningful with the Electron-built native module (ABI 136).
if (process.env.ELECTRON_RUN_AS_NODE === '1') {
  const { StateGraph, Annotation, START, END } = await import('@langchain/langgraph');
  const { SqliteSaver } = await import('@langchain/langgraph-checkpoint-sqlite');
  const Database = (await import('better-sqlite3')).default;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'st-poc-ckpt-'));
  const dbPath = path.join(dir, 'checkpoints.sqlite');
  const db = new Database(dbPath);
  try {
    const saver = new SqliteSaver(db);
    const S = Annotation.Root({ v: Annotation({ reducer: (_a, b) => b ?? _a, default: () => 0 }) });
    const g = new StateGraph(S).addNode('n', async (s) => ({ v: s.v + 1 })).addEdge(START, 'n').addEdge('n', END).compile({ checkpointer: saver });
    const out = await g.invoke({ v: 1 }, { configurable: { thread_id: 'poc-thread' } });
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((r) => r.name);
    report.checkpointer = { ok: out.v === 2 && tables.includes('checkpoints'), tables };
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

console.log(JSON.stringify(report, null, 2));
