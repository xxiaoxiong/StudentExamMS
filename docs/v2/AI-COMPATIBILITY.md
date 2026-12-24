# V2 AI 运行时配置、兼容性与验收报告

## 1. 锁定版本与许可

| 包 | 锁定版本 | 角色 |
|---|---|---|
| `langchain` | 1.6.14 | `createAgent`、`DynamicStructuredTool`、`modelCallLimitMiddleware`、`toolCallLimitMiddleware`、`FakeToolCallingModel` |
| `@langchain/core` | 1.5.7 | `BaseChatModel`、messages、Runnable |
| `@langchain/openai` | 1.9.1 | 预留 OpenAI 兼容适配层（不直接使用其网络栈） |
| `@langchain/langgraph` | 1.8.2 | `StateGraph`、`interrupt`、`Command` 持久化图 |
| `@langchain/langgraph-checkpoint-sqlite` | 1.1.1 | 官方 `SqliteSaver` durable checkpoint |
| `better-sqlite3` | 12.4.1（`overrides` 去重） | Electron 37 ABI 136 原生模块；checkpointer 共用，无第二份原生二进制 |

- 所有包均为 MIT 许可；PoC 脚本 `scripts/poc-v2-framework.mjs` 不联网、不启用 LangSmith（`LANGSMITH_TRACING`/`LANGCHAIN_TRACING_V2` 未设置且测试断言）。
- 依赖树 25 个包；主工程保持 zod 3.25.76，LangChain 内部 zod v4 作为嵌套依赖隔离；工具 `schema` 全部使用 strict JSON Schema（`additionalProperties:false`），不向渲染层/主契约引入 zod v4。

## 2. 运行时架构与回滚

- `src/main/ai/runtime-interface.ts`：`AgentRuntime` 接口，三引擎隔离：
  - `local-deterministic`：离线规则解析 + 同一批只读工具（由 AIManager 在模型前分发）；0 网络；
  - `langchain`：默认模型型主链路 `createAgent` + tools + middleware；
  - `legacy`：显式设置 `ai.setRuntimeEngine('legacy')` 或 `profile.allowTools === false` 时使用的旧 JSON-plan 协议，仅用于兼容/回滚；与 langchain 不会并行运行。
- `src/main/ai/framework-engine.ts`：
  - `GuardedChatModel extends BaseChatModel`：所有请求仍走既有 `requestChatCompletion`（origin 钉住、禁重定向、超时、取消、`onBeforeFetch` 预算 Gate、Main-only egress fetch/系统代理）。不直接调用 `ChatOpenAI`/`@langchain/openai` 网络栈。
  - 工具通过 `DynamicStructuredTool` 包装既有只读白名单工具；参数校验/别名解析/匿名 ref/权限/行数限制/来源 ID 清洗沿用原有 `handleModelToolCall` 与 evidence store。
  - 多轮消息外发前脱敏：用户/助手/工具参数按 `redactText` 脱敏（不截断合法 JSON），工具结果保持已脱敏受控 payload。
  - 调用上限：`MAX_MODEL_ROUNDS=8`、`MAX_TOOL_CALLS=12`；同时使用框架 `modelCallLimitMiddleware` / `toolCallLimitMiddleware` 与原有预算消耗。
  - 非法工具：非白名单工具调用在模型响应解析阶段即计入并拒绝，错误反馈改写为 `TOOL_NOT_ALLOWED`，连续 2 次终止为安全 LIMIT_EXCEEDED（0 次工具执行）。
  - 证据与核验：最终输出走 `validateModelClaims`；伪造/未知 factRef/未核实数字自动隐藏未核实段落并降级到本地已核实事实表；纠正重试最多 1 次（受总轮数上限约束）。
  - 数据版本一致：`checkAndConsumeBudget`/工具 stale 检查，运行期间数据更新则 `STALE_REVISION` 停止且不混用版本。
- `diagnostic-tasks.ts`：LangGraph 图（考试讲评 / 跟进复查）在 `workspaces/<id>/ai-checkpoints.sqlite` 独立保存 checkpoint 与任务记录；不写入 `academic.sqlite`；清理会话/任务可删线程与 checkpoint。

## 3. 工具与安全约束核对

- 只读白名单：历史领域查询工具（原有 13 类 + 知识趋势）；无 SQL/文件/网络/终端/写工具；模型参数中的范围 ref 由本地注入/校验，不能跨班读取。
- 出站授权：模型型对话前显示授权卡片，拒绝后 0 外发；模型重试/历史回放/诊断图均不绕过授权与预算（诊断图只调用本地只读工具且解析确定性模板，不调用外部模型）。
- 日志与错误：结构化日志不含姓名/编号/成绩/密钥/源文件全文；错误信息脱敏后返回。
- 离线：`offline-socket-check.json` 验证打包应用建班/历史导入/本地确定性 AI/页面切换期间进程树 0 非回环 TCP 外连。

## 4. 测试与验收状态

| 项目 | 结果 | 证据 |
|---|---|---|
| 框架 PoC（createAgent + JSON Schema 工具 + 0 网络） | PASS | `scripts/poc-v2-framework.mjs`、`tests/unit/v2-ai-framework.test.ts` |
| SqliteSaver Electron ABI 136 持久化/重启恢复 | PASS | `tests/integration/v2-diagnostic-graph.test.ts`（7 tests，含重启恢复/幂等/拒绝/取消/清理） |
| 旧协议回归（同意/拒绝/预算/非法工具/脱敏/核验/CLARIFY/STALE） | PASS | `tests/unit/ai-consent-orchestration.test.ts`（15 tests，已走 LangChain 主链路） |
| 框架选择与回滚持久化 | PASS | `tests/unit/v2-ai-framework.test.ts` |
| 打包应用加载 LangChain 主链路与诊断 Graph | PASS | `tests/e2e/10-v2-teacher-flow.spec.ts`（诊断草稿生成→教师审核确认在真实打包主进程完成） |
| 离线 0 外连（含本地确定性 AI 问答） | PASS | `docs/v2/evidence/offline-socket-check.json` |
| **真实批准外部模型请求验收**（多轮历史事实/进退步/题型真实模型请求与红队） | **BLOCKED_AUTH（未执行）** | 当前环境未提供经批准模型 API Key；未用 fake provider 结果冒充真实模型验收。补测：在设置中配置授权模型后，运行 `npm run verify:approved-ai` 的 V2 用例集并在 `v2-test-evidence.json` 中绑定证据。 |
| 模型兼容性探测（工具支持/无工具回退/自走 BaseURL） | 已实现 + fake 覆盖；真实模型待授权后补测 | `AiProfilesSettings`、`ai.test`、`framework-engine` |
| DeepAgents 价值试验 | DEFERRED_BY_SCOPE | 无计划/子 Agent/长上下文收益证据，不增加第三套运行时（见 ADR-02）。 |

## 5. 已知限制

- 真实外部模型在部分兼容服务上的 tool_calls 细节差异（多工具并发、参数流式分片）尚未在当前无凭据环境做真实验收；框架适配层已强制旧协议参数校验并将无工具能力配置明确回退到 legacy。
- 诊断图的代码/模型草稿生成为确定性模板（不调用外部模型），仅在教师确认后生成 CONFIRMED 本地草稿；跟进复查经教师确认可选创建正式教学跟进（`source=AI_DRAFT_CONFIRMED`，幂等、revision 校验），不会自动关闭原跟进或修改成绩。
