# StudyTrack 工程约定

## 基线与状态
- V1 历史账本：`docs/execution/ledger.json`（只读不改写，V1 旧裁决保持 NOT_READY 不伪造）；V1 同步/校验命令 `npm run sync:tasks` / `npm run verify:tasks`。
- V2 当前任务账本（唯一 V2 状态真相）：`docs/v2/ledger.json`；执行副本 `docs/v2/TASKS.md` 与逐项证据 `docs/v2/evidence/V2-xxx.md` 由 `node scripts/sync-v2-ledger.mjs --write-evidence` 生成；校验用 `npm run verify:v2:tasks`。V2 发布裁决由 `node scripts/generate-v2-reports.mjs` 机械计算（`docs/v2/ACCEPTANCE.md`、`docs/v2/release-gate.json`），不得手改为 READY。规格入口：`docs/v2/PRODUCT-SPEC.md`、`ADR-01-history-scope.md`、`ADR-02-ai-runtime.md`、`MIGRATION-ROLLBACK.md`。
- Markdown checkbox 仅在账本状态为 `DONE` 时勾选；`DONE` 必须有对应证据文件、实际通过的测试命令，且依赖任务为 `DONE`。
- 不得把 BLOCKED_AUTH、BLOCKED_DATA、BLOCKED_ENV 写成 DONE，不得把 stub 或合成测试冒充真实授权模型或真实专用格式验收。

## 架构与安全
- 本地单机 Electron 应用：禁止添加 HTTP 服务器、Docker、远程数据库、遥测或未经批准的自动更新。
- Renderer 无 Node/DB/密钥权限；Preload 只暴露 `window.studyAPI` 白名单方法；Main 校验 senderFrame、Zod schema、fileToken/saveToken；业务 SQL 仅在 service-worker 执行。
- 解析不可信 Excel 仅在 parser-worker；不执行宏、公式、外链或单元格文本中的指令。
- 分数统一 `points_u`（1 分 = 10000）；真 0、缺考、未选考、未扫描、缺失分开；原始分、赋分、来源总分与计算总分口径独立。
- 排名进步 = 基线名次 - 本次名次；无真实 N 不算百分位；不同 scope/population/scoreBasis 不混比。
- 不将真实学生原件复制进仓库；fixtures 必须去标识化或合成。日志不写姓名、编号、成绩、密钥或源文件全文。
- AI 默认不外发；工具仅只读、Zod 严格 schema、匿名 ref；数字事实由本地证据模板渲染并核验。

## V2 历史单科领域约束
- 默认且唯一前台学科 `history`，主指标 `subject:history:raw`；共享契约在 `src/shared/history-domain/`；任何业务服务不得静默 fallback 到 `total:*` 或其它学科。
- 历史读取走 `analysis.history*` façade；旧 `analysis.dashboard` 等保留兼容但 V2 前台不调用。
- AI 运行时以 LangChain `createAgent` 为模型型默认主链路，本地确定性助手与显式 legacy 并存；不得绕过出站授权、匿名 ref、证据核验与预算。

## 常用命令
- `npm run typecheck`、`npm run lint`、`npm test`、`npm run test:integration`、`npm run test:e2e`
- V2：`npm run verify:v2:tasks`、`npm run reports:v2`、`npm run verify:v2:reports`、`npm run verify:v2`
- `npm run package`、`npm run make`、`npm run verify`
- 集成测试通过 `scripts/run-integration.mjs` 在 `ELECTRON_RUN_AS_NODE=1` 下运行，确保 `better-sqlite3` 使用 Electron ABI。
