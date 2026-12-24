# AGENTS.md — StudyTrack 工程指南

本文件是 AI 编程代理与本仓库贡献者的唯一工程约定入口。所有改动必须遵守本文件的架构、安全、口径、测试与发布规则；与本文件冲突的历史描述以本文件与 `docs/v2/` 规格为准。

---

## 1. 项目概览

- **产品**：学业成长追踪系统（StudyTrack）/ 历史学情助手（V2）。面向高中历史教师的 **Windows 本地单机桌面应用**。
- **核心闭环**：导入历史考试 → 看懂学生与班级 → 定位失分与问题 → 制定教学行动 → 下一次考试验证。
- **技术栈**：Electron 37（ABI 136）+ Electron Forge 7 + Vite 6 + React 18 + TypeScript 5（`strict`）+ Ant Design 5 + ECharts 5 + Zustand + TanStack Query + Zod 3 + better-sqlite3 12 + SheetJS CE 0.20.3；AI 运行时为 LangChain JS `createAgent` / LangGraph + 官方 `SqliteSaver`。
- **当前形态**：V2 历史单科版为唯一前台；V1（全科驾驶舱）代码与 `docs/execution/` 仅作只读兼容基线保留。
- **当前发布裁决（以机械生成结果为准）**：`LOCAL_PREVIEW_READY`，非 READY。V2 账本 55 项：51 DONE / 2 BLOCKED_AUTH（V2-405、V2-409）/ 1 BLOCKED_ENV（V2-605）/ 1 DEFERRED_BY_SCOPE；当前门禁：G4 因 V2-405/V2-409 阻塞（真实授权模型验收未完成），G6 因 V2-605 阻塞（干净 Windows 环境验收未完成）。当前值查看 `docs/v2/release-gate.json` 与 `docs/v2/ACCEPTANCE.md`。
- **规格与权威文档**：
  - 产品规格：`docs/v2/PRODUCT-SPEC.md`
  - 架构决策：`docs/v2/ADR-01-history-scope.md`、`docs/v2/ADR-02-ai-runtime.md`
  - 迁移回滚：`docs/v2/MIGRATION-ROLLBACK.md`
  - AI 兼容性：`docs/v2/AI-COMPATIBILITY.md`；UX 验收：`docs/v2/UX-TEST.md`
  - 用户手册：`docs/v2/QUICKSTART-V2.md`（V2）、`README.md`（含 V1 基线与交付说明）
  - 只读基线：`docs/baseline/`（PRD/SDD/任务书，SHA-256 锁定，不得修改）

---

## 2. 快速上手

环境：Windows 10/11 x64、Node.js 22+、npm。

```powershell
npm ci                 # 依赖锁定；xlsx 使用本地 vendor tarball，无需外网 CDN
npm run typecheck
npm run lint
npm test
npm run test:integration
```

- 启动软件：双击 `start-app.bat`（自动启动 `out/` 下最新且与当前源码指纹一致的打包版；源码/构建配置有更新会自动 `npm run package` 后启动；被运行中窗口占用时只提示不静默启动旧包）。可选参数：`dev`（开发模式，独立数据目录 `%APPDATA%\study-track-dev`）、`rebuild`（强制重打包）、`nobuild`（跳过自动打包）。
- 构建安装包：双击 `build-package.bat`（默认 `npm run make`；`build-package.bat package` 仅生成免安装目录）。
- 打包时如需避免联网下载 Electron：`$env:STUDYTRACK_ELECTRON_ZIP_DIR='out/electron-cache'; npm run package`（构建后运行 `node scripts/print-build-info.mjs --mode packaged` 核对打包与源码是否一致）。
- 隔离数据目录：设置环境变量 `STUDYTRACK_USER_DATA=<本地绝对目录>`（自动化、演示与测试必须使用隔离目录，禁止污染用户真实数据）。

---

## 3. 常用命令

### 3.1 静态检查与测试

| 命令 | 说明 |
|---|---|
| `npm run typecheck` | `tsc --noEmit`，严格类型检查 |
| `npm run lint` | ESLint，`--max-warnings=0`，零警告 |
| `npm test` | Vitest 单元/组件测试（`tests/unit/**`，jsdom 或 node） |
| `npm run test:integration` | 集成与黄金测试；**必须**经 `scripts/run-integration.mjs` 在 `ELECTRON_RUN_AS_NODE=1` 下运行，保证 `better-sqlite3` 使用 Electron ABI 并预构建最新 worker |
| `npm run test:integration -- tests/integration/xxx.test.ts` | 单跑指定集成测试文件（经 `scripts/run-integration.mjs` 透传） |
| `npm run test:golden` / `npm run test:at` | 黄金基准汇总 / 程序化 AT 套件 |
| `npm run test:e2e` | Playwright 驱动**真实打包应用**（`out/study-track-win32-x64/study-track.exe`）的端到端测试；已 package 时可设环境变量 `STUDYTRACK_SKIP_PACKAGE=1` 跳过重复打包 |
| `npm run test:offline` | 打包应用离线 TCP 采样（V1 证据链） |
| `npm run privacy:scan` | 隐私与真实数据泄漏扫描 |
| `npm run build:workers` | 单独构建 `parser-worker` / `service-worker` bundle（测试运行器会自动预构建） |

### 3.2 V2 账本、报告与发布裁决

| 命令 | 说明 |
|---|---|
| `npm run sync:v2:tasks` | 由 `docs/v2/ledger.json` 生成 `docs/v2/TASKS.md` |
| `node scripts/sync-v2-ledger.mjs --write-evidence` | 由账本生成 `docs/v2/TASKS.md` 与逐项 `docs/v2/evidence/V2-xxx.md` |
| `npm run verify:v2:tasks` | 校验账本、证据文件与 `TASKS.md` 同步（含 DONE 规则、依赖、阻塞原因） |
| `npm run reports:v2` | 机械生成 `docs/v2/ACCEPTANCE.md` 与 `docs/v2/release-gate.json` |
| `npm run verify:v2:reports` | 字节级校验上述产物是否与账本/证据同步 |
| `npm run verify:v2:offline` / `verify:v2:installer` | 打包离线边界采样（写 `offline-socket-check.json`）/ 安装与升级实测 |
| `npm run verify:v2` | 全量 V2 验证：typecheck → lint → unit → integration → golden → package → e2e → layout 截图 → offline → hygiene → privacy，写入 `docs/v2/evidence/v2-test-evidence.json` 与 `package-binding.json`（运行前后自动快照并原样恢复 `docs/execution/`，保证 V1 证据字节不变） |
| `npm run verify:approved-ai` | 真实打包应用 + 真实授权模型验收；凭据**仅**经当前进程环境变量 `STUDYTRACK_APPROVED_AI_KEY/URL/MODEL` 传入，禁止写入命令行、仓库或日志 |

### 3.3 打包、V1 兼容与演示数据

- `npm run package`（免安装目录 `out/study-track-win32-x64/`）、`npm run make`（Squirrel 安装包 `out/make/squirrel.windows/x64/StudyTrack-<版本>-Setup.exe` 与 zip）。
- `npm run verify` 及 `test:installer` / `acceptance:aggregate` / `release:manifest` / `reports:generate` 属于 V1 完整核验链，会写入 `docs/execution/`；除非明确维护 V1，否则 V2 工作统一使用 `npm run verify:v2`。
- `npm run verify:tasks`：只读校验 V1 账本与产物；**不要**运行 `npm run sync:tasks` 或任何会改写 `docs/execution/` 的命令。
- 演示数据（纯合成，可提交）：`node scripts/generate-demo-data.mjs` 生成 `demo-data/raw/*.xlsx`；`node scripts/seed-demo-workspace.mjs` 通过真实打包应用业务流写入演示工作区；说明见 `demo-data/数据流与业务说明.md`。
- 其他：`node scripts/v2-capture-screenshots.mjs`（布局截图与 `layout-check.json`）、`node scripts/v2-audit-package.mjs`（包卫生审计）、`node scripts/v2-package-size.mjs`（包体积）、`node scripts/v2-installer-verify.mjs`（安装/升级实测）、`node scripts/print-build-info.mjs`（构建信息/源码同步状态）。

---

## 4. 仓库结构

```text
.
├── AGENTS.md / README.md / start-app.bat / build-package.bat
├── config/                     # vite / vitest / playwright 配置（配置不散落根目录）
├── src/
│   ├── main/                   # Electron 主进程：窗口、IPC 守卫、令牌、AI 运行时、系统与备份
│   │   ├── ipc/                # guards.ts（senderFrame/来源/锁/Zod/体积/原型污染）、tokens.ts（fileToken/saveToken）
│   │   ├── ai/                 # AIManager、orchestrator、framework-engine、evidence、egress、tools、local-assistant、profiles、diagnostic-tasks
│   │   └── system/             # workspace、备份/恢复、访问锁等
│   ├── preload/                # 仅暴露 window.studyAPI 白名单方法
│   ├── renderer/               # React 界面（无 Node/DB/密钥权限）
│   │   ├── app/                # AppShell、router（旧 deep-link 重定向）
│   │   ├── pages/              # dashboard / exams / students / followups / assistant / settings / import / data
│   │   ├── features/ai-panel/  # GlobalAIAssistant 侧栏与证据详情
│   │   ├── components/ hooks/ stores/ theme/ utils/
│   ├── service-worker/         # 唯一业务 SQL 执行层
│   │   ├── application/        # history-analysis（历史 façade）、analysis、imports、questions、knowledge、followups、ai-store、ai-retrieval 等
│   │   ├── database/           # DatabaseManager、迁移、revision 缓存
│   │   ├── repository/ domain/ files/
│   ├── parser-worker/          # 不可信 Excel/CSV 隔离解析（adapters：summary、ranked-summary、history-analysis、roster、generic 等）
│   └── shared/                 # 主/渲染/worker 共享契约与纯函数
│       ├── contracts/          # ipc.ts、desktop-api.ts、ai.ts、domain.ts、common.ts 等（Zod）
│       ├── history-domain/     # 历史学科常量、HistoryScope schema 与校验
│       ├── metrics/ protocols/ # points_u 换算、worker 消息协议
├── scripts/                    # 构建、测试运行器、账本/报告门禁、打包启动器、演示与验收脚本
├── tests/                      # unit / integration / golden / acceptance / e2e / fixtures（去标识或合成）
├── docs/
│   ├── v2/                     # V2 规格、ADR、账本 ledger.json、TASKS.md、evidence/、ACCEPTANCE.md、release-gate.json
│   └── execution/              # V1 只读历史产物（ledger、release-manifest、gates、evidence）
├── demo-data/                  # 纯合成演示数据、导出与说明
└── out/                        # 打包与测试产物（gitignore）
```

模块别名为 `@shared/*`、`@main/*`、`@service/*`、`@parser/*`、`@renderer/*`（见 `tsconfig.json`）。

---

## 5. 架构与安全边界（硬约束）

### 5.1 进程与信任边界

| 层 | 职责 | 禁止 |
|---|---|---|
| Renderer | 展示与交互，仅通过 `window.studyAPI.*` 调用 | 引入 Node/DB/文件系统/密钥；直连外部网络；执行任意 SQL |
| Preload | 逐方法白名单桥接 `ipcRenderer.invoke`，订阅仅白名单事件 | 暴露 `ipcRenderer`、通用 `invoke/send`、`eval`、任意路径读写 |
| Main | 窗口、IPC 守卫、能力令牌、出站网关与 AI 编排、系统/备份/访问锁 | 直接拼业务 SQL；绕过守卫转发 Renderer 请求 |
| service-worker | **唯一**业务 SQL 执行层（经 `ServiceWorkerHost`/`registry` 路由） | 被 Renderer 直接访问 |
| parser-worker | 隔离解析不可信 Excel/CSV（经 `ThreadParserClient`） | 在主线程或渲染进程解析；执行宏、公式、外链或单元格文本指令 |
| shared | 纯契约与纯函数（Zod schema、常量和换算） | 依赖 Electron/Node 运行时 |

### 5.2 IPC 与文件访问规则

- 所有 IPC 契约集中定义在 `src/shared/contracts/ipc.ts`（Zod `.strict()`），方法白名单同步到 `src/shared/contracts/desktop-api.ts` 与 `src/preload/index.ts`。
- 主进程 handler 必须经过：`assertTrustedSender`（校验 webContentsId、主框架、可信来源、应用锁状态）→ `validateIpcPayload`（4MB 上限、阻断 `__proto__/prototype/constructor` 污染、Zod 解析）→ `runIpcGuarded`（统一 `Result`/错误脱敏）。
- 文件路径不得从 Renderer 直接传入：主进程通过 `ResourceTokenStore` 签发 `fileToken`/`saveToken`（随机、绑定 ownerWebContents/workspace/TTL/扩展名白名单，拒绝符号链接），执行时解析并复核。
- 业务 SQL 只能在 service-worker 中执行；跨层调用走 IPC 契约与 worker 路由，不复制 SQL 或公式。

### 5.3 运行形态与数据安全

- 本地单机 Electron + SQLite（WAL）+ Worker。**禁止**添加 HTTP/localhost 业务服务器、Docker、远程数据库、遥测、登录账号体系、未批准的自动更新或第三方追踪（不设置 `LANGSMITH_TRACING`/`LANGCHAIN_TRACING_V2`）。
- 工作区数据位于 `%APPDATA%\study-track\`（或 `STUDYTRACK_USER_DATA`）：`workspaces/<id>/academic.sqlite`、`objects/`、`backups/`、`reports/`、`logs/`、`ai-checkpoints.sqlite`；`secure/` 存 DPAPI 加密凭据，**永不进入备份**。
- 备份（`.studybackup`）：SQLite Online Backup API + `VACUUM INTO` 裁剪，校验 SHA-256/integrity_check/记录数后原子替换；默认排除 AI 会话/凭据/导出报告。恢复在全新隔离目录预检（Zip Slip、符号链接、压缩炸弹、schema 版本、哈希、外键），写 `restore-journal.json`，失败自动回滚；优先“恢复到独立新工作区并切换”。
- 数据库变更：向前迁移、幂等、事务；不得未备份就手工改库；V2 只加列/加表，不删除 V1 旧数据。

---

## 6. 领域口径（历史单科）

- 唯一前台学科 `history`，主指标 `subject:history:raw`；共享契约在 `src/shared/history-domain/`（`HISTORY_SUBJECT`、`HISTORY_RAW_METRIC`、`HistoryScopeSchema`、`validateHistoryScope` 等）。
- 任何业务服务、AI 工具、报告都**不得**静默 fallback 到 `total:*` 或其他学科；无历史数据时显式返回“缺历史数据”。
- 历史读取走 `analysis.history*` façade（`src/service-worker/application/history-analysis.ts` + IPC 路由）；旧 `analysis.dashboard` 等保留兼容，V2 前台不调用。前台范围统一由 `src/renderer/stores/scope.ts` / `useHistoryScope` 解析并携带 `classId/examId/baselineExamId`。
- 分数统一 `points_u`（1 分 = 10000，真 0 分 = 0，**不得**用 0 表示缺失）。有效、缺考、未选考、未扫描/未知、缺失严格分开；缺考/缺失不补 0、不计退步。
- 满分由来源确认；未确认时保留原始分，显示“满分待确认”，不计算得分率与进退步，不得固定按 100 分处理。原始分、赋分、来源总分、计算总分口径独立，不混比。
- 排名进步 = 基线名次 − 本次名次；仅在真实来源存在时展示同范围排名；无真实 N 不算百分位、不做总体推断；不同 scope/population/scoreBasis 不混比。
- 对比默认按共同有效学生口径，明确输出可比/不可比人数与原因；单场或无基线时不虚构趋势。
- 知识点/维度仅统计教师确认（`CONFIRMED`）标签且样本充分的项；AI 建议只写 `PROPOSED`；不输出掌握概率、人格标签或武断因果。
- 系统/AI 不得自动修改成绩、删除考试或自动关闭教学跟进；一切正式写入需教师显式确认并记录审计。

---

## 7. AI 运行时规则

- **三引擎隔离**（`src/main/ai/runtime-interface.ts`）：
  - `local-deterministic`：默认离线助手，规则解析 + 同一批只读工具，0 网络，结果标注“本地确定性·非大模型”，不得冒充模型输出；
  - `langchain`：模型型**默认主链路**（`framework-engine.ts`，`createAgent` + 严格 JSON Schema 工具 + middleware）；
  - `legacy`：仅显式设置或模型不支持原生 tools 时的兼容/回滚路径；两种模型工具循环**不得**并行。
- 模型适配必须走 `GuardedChatModel` → 既有 `requestChatCompletion`（origin 钉住、禁重定向、超时/取消、预算 Gate、Main 专属 egress fetch/系统代理）；禁止直接用 `ChatOpenAI` 等框架网络栈。
- 工具仅只读白名单（`tools.ts`），严格 JSON Schema `additionalProperties:false`；模型参数中的对象只接受本次运行签发的匿名 ref（`stu_1` 等）；scope、dataRevision、班级/考试范围由主进程注入并校验，模型不可修改；结果受控行数、匿名化并带证据。禁止任何 SQL/文件/网络/终端/写工具/全库导出。
- 上限：`MAX_MODEL_ROUNDS=8`、`MAX_TOOL_CALLS=12`；超限返回 `PARTIAL`，已核验事实仍可读。
- 出站默认 0 外发：未获教师显式授权前不得发送模型请求。授权按目标 origin、数据类别（`QUESTION_TEXT` / `AGGREGATE` / `INDIVIDUAL_DETAIL`，个人明细默认不勾选）、范围与过期时间记录；跨班扩围、更换 host/凭据、追加类别须重新授权。日志/错误/对话/备份不得含明文密钥、源文件路径或批量学生名单。
- 数字事实必须来自本地证据模板并绑定当前 run 与 dataRevision；`validateModelClaims` 拦截无据数字/伪造 factRef/武断因果（最多纠正 1 次），失败降级为本地事实表 + 限制说明并标 `PARTIAL`，不得标为已核查；数据更新后旧答案提示数据已更新。
- AI 会话、证据与草稿存于工作区数据库既有表；LangGraph 诊断/复查图 checkpoint 存于独立 `workspaces/<id>/ai-checkpoints.sqlite`（官方 `SqliteSaver`，`better-sqlite3` 经 `overrides` 去重）。诊断草稿与跟进复查必须教师确认后才生成本地正式记录（幂等、revision 校验），不自动关单或改分。
- 真实授权模型验收只能由 `npm run verify:approved-ai` 在真实打包应用上以纯合成数据完成，并绑定当前源码指纹、`app.asar` 与安装包 SHA；无凭据或未执行时保持 `BLOCKED_AUTH`，不得用 fake provider 冒充真实模型验收。

---

## 8. 数据、隐私与合规

- 仓库、fixtures、测试与演示数据只允许去标识化或纯合成数据；真实学生原件、去标识映射一律不得复制进仓库（`resources/` 中临时材料已 gitignore）。
- 日志与错误信息不得包含姓名、学号/考号、成绩、密钥或源文件全文。
- 凭据只存 Windows DPAPI（`secure/`）或当前会话内存，不写入配置 JSON、数据库、日志或仓库；验收脚本凭据仅通过进程环境变量传入并在用后清理。
- 界面底部隐私提示、备份/清除数据操作必须保持真实语义：清除/清理不删除教师正式跟进记录；卸载不静默删除数据目录。
- git 操作：**仅**在用户明确要求时执行 commit/push/amend/reset 等操作；不得绕过 hooks 或强推主分支。

---

## 9. 前端与交互约定

- 视觉基线见 `src/renderer/theme/tokens.ts`：浅灰工作区 `#f4f6f9`、白色内容面、主色 `#1d3b6b` / `#0f5c63`；间距基线 4/8px（8/12/16/24）；数值使用等宽数字（`tabular-nums`）；优先复用 `components/history-ui.tsx`（`V2PageHeader`、`SectionCard`、`MetricTile`、`Pill`、`DirectionBadge`、`FieldList`、`EmptyState`、`ErrorNotice`）。
- 信息架构：5 个主导航（今日工作台 `/dashboard`、历史考试 `/exams`、学生 `/students`、教学跟进 `/followups`、AI 助教 `/assistant`）+ 左下角设置 `/settings`；旧 deep-link 保留重定向。
- 页面状态齐全：loading / empty / partial-missing / error / cancelled / success；空态必须给出下一步行动，不渲染空图表或空卡海洋；每个页面至少有明确出路，跨页链接携带当前有效班级/考试/基线。
- 文案使用业务语言，不把内部 ID、枚举、工具 JSON 作为主界面文案（高级诊断区可脱敏查看）。提醒/警告类信息避免刺眼红色，使用中性或浅色样式；次要说明可弱化为灰色小字并支持展开查看。
- 所有数据导入入口必须提供可下载模板与分步操作引导（模板含表头与填写说明工作表；导入器需忽略说明表），并明确本机解析、不上传网络。
- 交互控件提供稳定 `data-testid`（主要按钮、卡片、表格、空态）；表单控件提供 `aria-label`；不以颜色作为唯一信息载体（进退步配图标 + 文字）。
- 图表使用 ECharts：为坐标轴名称预留 `grid.top/left` 与 `nameGap`，避免标题/刻度被裁切；无数据时展示文字空态而非空画布。
- 兼容窗口：1366×768、1920×1080、125% 缩放不得出现整页横向滚动；布局变更后运行 `node scripts/v2-capture-screenshots.mjs` 核对 `layout-check.json`。

---

## 10. 任务账本与发布门禁

- **V1 账本只读**：`docs/execution/ledger.json` 及 `docs/execution/**` 产物不可改写，V1 旧裁决保持原样；不运行会改写它们的同步命令。
- **V2 唯一状态真相**：`docs/v2/ledger.json`（55 项任务）。`docs/v2/TASKS.md`、`docs/v2/evidence/V2-xxx.md` 由脚本生成；`docs/v2/ACCEPTANCE.md`、`docs/v2/release-gate.json` 由 `generate-v2-reports.mjs` 机械计算。**不得手改**这些生成物或把状态改成 READY。
- 修改任务状态必须使用记录脚本（会同步写证据文件）：

  ```powershell
  node scripts/record-v2-task.mjs V2-xxx --status DONE --checks "npm run typecheck;npm run test;npm run test:integration" --files src/...,tests/...
  # BLOCKED_* 必须带具体 blocker（≥10 字符）：
  node scripts/record-v2-task.mjs V2-605 --status BLOCKED_ENV --blocker "具体外部条件说明"
  ```

- `DONE` 的硬性条件：对应证据文件存在且状态一致；`checks` 非空且至少一条含可执行命令；所有依赖为 `DONE`（否则须合法 `dependencyWaivers`）；无 `blocker`。Markdown checkbox 仅在账本状态为 `DONE` 时勾选。
- 状态诚实底线：不得把 `BLOCKED_AUTH`、`BLOCKED_DATA`、`BLOCKED_ENV`、`DEFERRED_BY_SCOPE` 写成 `DONE`；不得用 stub、fake provider 或合成测试冒充真实授权模型、真实专用格式或干净 Windows 目标机验收。
- 发布流程：修改实现并跑通对应测试 → 更新账本与证据 → `npm run verify:v2:tasks` → 运行时验证（至少 `npm run verify:v2` 或对应专项脚本）更新 `v2-test-evidence.json` / `package-binding.json` → `npm run reports:v2` → `npm run verify:v2:reports`。门禁绑定源码指纹、`app.asar` 与安装包 SHA；源码变动后旧证据自动失效，必须重跑。

---

## 11. 编码与测试约定

- TypeScript 严格模式；`noImplicitOverride`、`noFallthroughCasesInSwitch` 开启；ESLint 零警告（未使用参数可用 `_` 前缀）。注释与提交说明使用中文，只在逻辑不自明处注释。
- 新增/修改 IPC 必须同步三处：`src/shared/contracts/ipc.ts` 契约、`src/shared/contracts/desktop-api.ts` 类型、`src/preload/index.ts` 白名单；新增业务查询优先放 service-worker 并在 shared 定义 schema。
- 不复制公式与 SQL：复用 `getClassStats`、`compareExams`、`getStudentTrend`、`getQuestionAnalysis`、`getKnowledgeTrend` 及历史 façade；AI 工具与本地助手共用同一批只读查询。
- 测试分层：
  - 单元：`tests/unit/**`（Vitest，组件测试用 jsdom + Testing Library）；
  - 集成：`tests/integration/**`（Electron ABI + 真实 SQLite/Worker，经 `scripts/run-integration.mjs`）；
  - E2E：`tests/e2e/**`（Playwright `_electron` 启动 `out/study-track-win32-x64/study-track.exe`，使用临时隔离 `STUDYTRACK_USER_DATA` 与对话框拦截，不触碰真实用户数据）；
  - 测试产物统一写入 `out/`（如 `out/test-results`），不在仓库根目录堆积临时文件。
- **不得**通过修改/放宽测试来绕过真实缺陷：先修复实现缺口，再更新测试断言；新增行为需补对应单元/集成/E2E 覆盖。
- 大型生成物不提交：`out/`、`.vite/`、缓存、真实数据目录均在 `.gitignore`；`resources/` 临时原件不入库。
- 改动完成后按影响范围验证并如实汇报结果；未执行的命令标注“未运行”，不得声称通过。

---

## 12. 常见陷阱与经验

- **打包占用**：应用运行时会锁定 `out/study-track-win32-x64/`，此时 `npm run package/make` 报 `EBUSY`。先让用户关闭运行中的窗口（不要强杀），再重新打包；也可用 `npm run package` 仅刷新 `.vite` 产物排查界面（不会覆盖正在运行的包）。
- **原生模块 ABI**：`better-sqlite3` 必须匹配 Electron 37 ABI 136；`prepackage`/`premake` 与测试运行器会自动校验/构建，集成测试勿用系统 Node 直接跑。
- **Electron 离线打包**：网络受限时使用本地 zip 缓存 `STUDYTRACK_ELECTRON_ZIP_DIR`，避免 `ETIMEDOUT`；`forge.config.ts` 已排除 `node_modules/.vite`、`.cache`、依赖测试/文档/fixture 目录，勿破坏该卫生规则。
- **V1 证据保护**：`npm run verify:v2`、`v2-installer-verify.mjs` 会快照并恢复 `docs/execution/`；不要手动改写或删除 V1 证据文件。
- **窗口/数据自测**：自动化启动应用时应复制演示工作区并删除副本中的 `workspace.lock` 与 `*-wal`/`*-shm`，或直接使用全新临时 `STUDYTRACK_USER_DATA` 走真实导入流程。
- **常见界面回归**：侧边栏折叠按钮与底部入口不要重叠（折叠按钮已置于侧边栏顶部）；ECharts 坐标轴名需预留顶部空间；长字符串（范围说明、UUID）在卡片头部需截断并保留 title；Alert 颜色使用 `v2AntdTheme` 显式浅色底/边框，避免深色 `colorInfo` 派生出灰底。
- **AI 助手行为约定**：模型服务不可用/超时时自动降级到本地检索助手返回完整已核查事实，不得只返回失败提示；模型路径与本地路径共用同一按历史学科解析考试范围的逻辑；界面不设置逐次审批弹窗（“对话直接回答”默认开启），但出站授权、匿名 ref、证据核验与预算约束不可绕过。
- **导入模板**：新增导入入口必须同步提供可下载模板与列说明，并确保导入解析跳过模板附带的“填写说明”工作表、不把仅含姓名/状态的缺考行误判为新表头。
- **报告导出**：学生档案、教学跟进等导出入口必须传入正确的 `examIds` 等作用域参数；文件校验通过后再重命名，避免校验失败覆盖旧文件。

---

## 13. 文档索引

| 文档 | 用途 |
|---|---|
| `docs/v2/PRODUCT-SPEC.md` | V2 范围、信息架构、页面与设计系统 |
| `docs/v2/ADR-01-history-scope.md` | 历史单科范围与旧数据兼容决策 |
| `docs/v2/ADR-02-ai-runtime.md` | LangChain/LangGraph 运行时结构、责任边界与回滚 |
| `docs/v2/MIGRATION-ROLLBACK.md` | V1→V2 升级、备份恢复、回滚开关与禁止事项 |
| `docs/v2/AI-COMPATIBILITY.md` | AI 依赖版本、工具/安全核对与验收状态 |
| `docs/v2/UX-TEST.md` | 布局检查与 UX-01～UX-20 验收矩阵 |
| `docs/v2/QUICKSTART-V2.md` | 教师三分钟快速入门与口径说明 |
| `docs/v2/ACCEPTANCE.md` / `release-gate.json` | 机械生成的验收报告与发布裁决（只读） |
| `docs/v2/ledger.json` | V2 任务状态唯一真相（经 `record-v2-task.mjs` 修改） |
| `docs/v2/evidence/` | 逐项证据、测试/离线/安装/布局证据 JSON |
| `demo-data/数据流与业务说明.md` | 纯合成演示数据与业务流说明 |
| `README.md` / `docs/operator-guide.md` | 交付形态、数据位置、操作手册（含 V1 基线说明） |
