# ADR-02：AI 运行时框架化（LangChain JS / LangGraph / 官方 SQLite checkpointer）

- 状态：Accepted（PoC 通过后实施，2026-12-23）
- 关联任务：V2-401～V2-410、V2-501～V2-506

## 背景

V1 `src/main/ai/index.ts`（约 2400 行）与 `orchestrator.ts`（约 2000 行）自研了模型请求、工具循环、多轮状态与证据核验。任务书要求不再增加第二套自研通用 ReAct 循环；保留既有领域合同（匿名 ref、出站授权、证据核验、预算、只读工具），将通用编排与模型适配迁移到成熟 TypeScript 框架。

## PoC 结论（V2-401）

在隔离目录锁定版本验证后引入 `package.json` 精确版本：

| 包 | 版本 | 用途 |
|---|---|---|
| `@langchain/core` | 1.5.7 | Runnable / BaseChatModel / messages / tools |
| `langchain` | 1.6.14 | `createAgent`、middleware、`FakeToolCallingModel`（测试） |
| `@langchain/openai` | 1.9.1 | 预留 `ChatOpenAI` 兼容适配 |
| `@langchain/langgraph` | 1.8.2 | `StateGraph`、`interrupt`、durability |
| `@langchain/langgraph-checkpoint-sqlite` | 1.1.1 | 官方 SQLite checkpointer（`SqliteSaver`） |

PoC 验证结果：

1. `createAgent({ model, tools })` + 严格 JSON Schema 工具通过 `FakeToolCallingModel` 完成 human → ai(tool_call) → tool → ai 全流程；工具真实执行 1 次。
2. 工具 `schema` 直接接受 JSON Schema（`additionalProperties:false`），**无需**在主工程引入 zod v4（主工程保持 zod 3.25.76；LangChain 内部依赖的 zod v4 为嵌套依赖）。
3. `@langchain/langgraph-checkpoint-sqlite` 依赖 `better-sqlite3 ^12.10.0`；为避免双份原生模块与 ABI 分叉，在 `package.json` 加 `overrides.better-sqlite3 = "12.4.1"` 去重到主工程原生模块（Electron 37 ABI 136，`scripts/ensure-electron-native.mjs` 校验通过）。`SqliteSaver` 在 Electron ABI 下实测可持久化/恢复（见 V2-502 证据）。
4. 未启用 LangSmith / 任何第三方追踪；不设置 `LANGSMITH_TRACING` / `LANGCHAIN_TRACING_V2`，仅使用本地结构化日志；测试用 fetch spy 断言无未批准外发。
5. `langchain` 依赖树（25 包）已纳入 `package-lock.json`；打包时由 Vite 打入 main bundle 或作为生产依赖保留（见 V2-604 包自检）。

## 目标运行时结构

```text
Renderer（AI 工作区 / 业务侧栏）
  → Preload window.studyAPI.ai.*（白名单，契约兼容）
  → Main AI Runtime Facade（src/main/ai/facade.ts，复用 AIManager 会话/证据/授权/预算）
      → AgentRuntime interface（src/main/ai/runtime-interface.ts）
          ├─ LocalDeterministicRuntime（保留：规则解析 + 同一只读工具，无模型）
          ├─ LangChainAgentRuntime（默认模型型主链路：createAgent + tools + middleware）
          └─ LegacyRuntime（显式设置/回滚开关才启用；默认停用，不并行运行两套工具循环）
      → GuardedChatModel extends BaseChatModel
          └─ 复用 requestChatCompletion（origin 钉住 / 禁重定向 / timeout / abort / budget / egress fetch）
      → DomainToolAdapter（JSON Schema 严格工具 → 现有 resolveModelArgsForBridge / executeResolvedToolQuery）
      → 既有证据核验（validateModelClaims / buildLocalFactTable / finishRun）
      → LangGraph 诊断/复查 graph（StateGraph + interrupt + SqliteSaver checkpoint）
```

## 责任边界（硬约束）

- **权限与领域代码保留**：身份澄清、匿名 alias、出站授权（Gate）、scope/revision、只读桥、预算消耗、证据模板、教师写入确认、凭据 DPAPI 存储，全部继续由既有模块负责。
- **框架负责**：模型/工具分发、标准消息转换、工具循环、中间件（调用次数/工具次数上限）、状态图与 interrupt/checkpoint。
- **每次模型请求**仍经过 `requestChatCompletion` 的 `onBeforeFetch`（预算 Gate）与 egress fetch；重试、历史回放、总结、子节点都不绕过。
- **模型适配**：`GuardedChatModel._generate` 将 LangChain messages/tool schemas 转换为既有 `ChatCompletionInput`，返回 `AIMessage` + `tool_calls` + usage；`bindTools` 记录工具列表。不使用 `ChatOpenAI` 自带网络栈，避免绕过 Main egress。
- **工具适配**：只暴露历史相关只读工具（既有 13 类 + 知识趋势）；schema 保持 `additionalProperties:false`；scope/revision 由主程序注入、模型不可修改；结果受控行数、匿名聚合、带 evidence；禁止任意 SQL/文件/网络/终端/写工具/全库导出。
- **预算**：默认不超过 8 模型轮 / 12 工具调用（由 `modelCallLimitMiddleware` / `toolCallLimitMiddleware` + 既有预算消耗 overlay 约束）；超限 PARTIAL，已核验事实仍可读。
- **状态存储**：AI 会话与 checkpoint 存于独立受控本地文件（工作区 `ai-checkpoints.sqlite`），不污染 `academic.sqlite`；不写明文凭据/姓名；随备份清理时排除敏感内容。
- **无工具模型**：能力检测（`testProfile` 真实探测）明确提示不支持 tools；此时模型型 Agent 不工作，提示改用本地确定性助手或兼容配置，不冒充 Agent 成功。
- **离线**：非 AI 功能完全离线；`local-deterministic` 不发起任何网络请求。

## 未采纳方案

- Python sidecar / DeepAgents Python：不需要，且违反本地单机约束。
- 继续扩写自研通用循环：不新增第二套 runtime。
- `ChatOpenAI` 直连网络：会绕过既有 origin pinning、禁重定向、预算与代理适配，不采用。
- DeepAgents JS：当前无足以证明收益的计划/子 Agent/长上下文需求，标记 `DEFERRED_BY_SCOPE`。

## 回滚

- 设置项 `ai.runtimeEngine` 可显式切回 `legacy`（仅兼容/回滚，不并行运行）；默认 `langchain`（支持工具的模型）。
- 移除新增 proto/adapters 文件即可回到 V1 自研编排；旧 IPC、会话与证据表保持兼容。
