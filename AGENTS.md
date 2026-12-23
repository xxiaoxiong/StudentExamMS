# StudyTrack 工程约定

## 基线与状态
- 唯一机器可读任务状态：`docs/execution/ledger.json`。修改任务状态后运行 `npm run sync:tasks`，提交前 `npm run verify:tasks` 必须通过。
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

## 常用命令
- `npm run typecheck`、`npm run lint`、`npm test`、`npm run test:integration`、`npm run test:e2e`
- `npm run package`、`npm run make`、`npm run verify`
- 集成测试通过 `scripts/run-integration.mjs` 在 `ELECTRON_RUN_AS_NODE=1` 下运行，确保 `better-sqlite3` 使用 Electron ABI。
