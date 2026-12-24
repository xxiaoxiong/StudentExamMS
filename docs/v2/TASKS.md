# StudentExamMS 历史教师专用版 V2 任务清单（由 docs/v2/ledger.json 机械生成）

> 生成时间：2026-12-23T14:51:44.319Z ｜ 基线：StudentExamMS 历史教师专用版：产品重构与 Agent 升级任务书 V2.0
> 唯一机器可读状态：`docs/v2/ledger.json`。本文件由 `node scripts/sync-v2-ledger.mjs` 从账本生成，禁止手工编辑。
> Markdown checkbox 仅在账本状态为 `DONE` 时勾选；V1 历史账本 `docs/execution/ledger.json` 保持只读不改写。

## 当前发布裁决（机械公式）

- 裁决：**LOCAL_PREVIEW_READY**
- LOCAL_PREVIEW_READY=true ｜ HISTORY_RELEASE_READY=false ｜ AGENT_RELEASE_READY=false
- 阻断项：
  - history V2-605=BLOCKED_ENV
  - clean Windows environment acceptance not completed

## 阶段门禁

| 门禁 | 阶段 | 说明 | 自身状态 | 链式状态 | 未完成项 |
|---|---|---|---|---|---|
| G0 | 00 | 基线、范围、夹具与原型 | PASS | PASS | — |
| G1 | 01 | 历史单科化、范围一致性与导航 | PASS | PASS | — |
| G2 | 02 | 导入快速通道与首个成功任务 | PASS | PASS | — |
| G3 | 03 | 考试、学生与教学闭环 | PASS | PASS | — |
| G4 | 04 | 框架模型型 AI 主链路 | BLOCKED_EXTERNAL | BLOCKED_EXTERNAL | V2-405:BLOCKED_AUTH V2-409:BLOCKED_AUTH |
| G5 | 05 | 限定复杂 Agent 与持久化 | PASS | NOT_PASSED | — |
| G6 | 06 | 迁移、打包、离线与发布裁决 | BLOCKED_EXTERNAL | BLOCKED_EXTERNAL | V2-605:BLOCKED_ENV |

## Phase 0 — 基线审计、范围锁定、规格与交付控制

- [x] **V2-001｜基线登记、旧包识别**（P0）
  - 状态：DONE ｜ 依赖：—
  - 验收：记录 commit、依赖、ABI、out/build id、目录和测试命令结果；验证默认 bat 与 dev 启动路径。
  - 检查：npm run typecheck；npm run package
  - 变更：docs/v2/evidence/baseline.json
  - 证据：docs/v2/evidence/V2-001.md
- [x] **V2-002｜V2 范围与兼容性 ADR**（P0）
  - 状态：DONE ｜ 依赖：V2-001
  - 验收：明确历史单科、原数据保留、无 HTTP/Docker；旧 V1 要求分类；新增 V2 账本与 release gate。
  - 检查：npm run verify:v2:tasks
  - 变更：docs/v2/PRODUCT-SPEC.md, docs/v2/ADR-01-history-scope.md, docs/v2/ADR-02-ai-runtime.md, docs/v2/ledger.json, scripts/lib/v2-ledger.mjs, scripts/sync-v2-ledger.mjs, scripts/generate-v2-reports.mjs
  - 证据：docs/v2/evidence/V2-002.md
- [x] **V2-003｜真实数据安全检查与测试资产**（P0）
  - 状态：DONE ｜ 依赖：V2-001
  - 验收：隐私扫描报告；纯合成历史 E1/E2/E3 夹具；新测试不依赖用户本地真实目录。
  - 检查：npm run privacy:scan；node scripts/generate-v2-fixtures.mjs
  - 变更：scripts/generate-v2-fixtures.mjs, tests/fixtures/v2/v2-e2-summary.xlsx, tests/fixtures/v2/v2-e3-summary.xlsx
  - 证据：docs/v2/evidence/V2-003.md
- [x] **V2-004｜UX 现状复现与目标原型**（P0）
  - 状态：DONE ｜ 依赖：V2-001, V2-002
  - 验收：1366×768 与 1920×1080 原型及路径图；对照 §3 评审结构。
  - 检查：node scripts/v2-capture-screenshots.mjs
  - 变更：docs/v2/UX-TEST.md, docs/v2/evidence/layout-check.json
  - 证据：docs/v2/evidence/V2-004.md

> **G0** 自身=PASS，链式=PASS；要求：V2-001, V2-002, V2-003, V2-004

## Phase 1 — P0 历史单科化、范围一致性与导航

- [x] **V2-101｜HistoryScope 与 DTO/校验**（P0）
  - 状态：DONE ｜ 依赖：V2-002, V2-003
  - 验收：共享历史范围类型与 Zod 校验；历史缺失不回落其他科；跨班/工作区拒绝。
  - 检查：node scripts/run-integration.mjs tests/integration/history-v2.test.ts；npm run test
  - 变更：src/shared/history-domain/index.ts, tests/integration/history-v2.test.ts
  - 证据：docs/v2/evidence/V2-101.md
- [x] **V2-102｜工作台/分析服务专用化**（P0）
  - 状态：DONE ｜ 依赖：V2-101
  - 验收：historyDashboard 等 façade 仅用历史数据决定有无数据、最近考试、指标、覆盖、对比与关注。
  - 检查：node scripts/run-integration.mjs tests/integration/history-v2.test.ts
  - 变更：src/service-worker/application/history-analysis.ts, src/service-worker/registry.ts, src/shared/contracts/ipc.ts, src/preload/index.ts
  - 证据：docs/v2/evidence/V2-102.md
- [x] **V2-103｜全链路默认历史指标**（P0）
  - 状态：DONE ｜ 依赖：V2-101, V2-102
  - 验收：各页面默认与真实查询均为 history；默认满分未确认保留 unknown；API 拒绝绕过。
  - 检查：node scripts/run-integration.mjs tests/integration/history-v2.test.ts；node scripts/run-e2e.mjs tests/e2e/10-v2-teacher-flow.spec.ts
  - 变更：src/service-worker/application/history-analysis.ts, src/renderer/pages/dashboard/DashboardPage.tsx
  - 证据：docs/v2/evidence/V2-103.md
- [x] **V2-104｜统一上下文 store / 路由**（P0）
  - 状态：DONE ｜ 依赖：V2-101
  - 验收：URL/store/AI/导出一致；切班、切考试、archived/restore/back/旧 URL 测试。
  - 检查：npm run test；node scripts/run-e2e.mjs tests/e2e/11-v2-import-edge.spec.ts
  - 变更：src/renderer/stores/context.ts, src/renderer/hooks/useHistoryScope.ts, tests/unit/ui-core-pages.test.tsx
  - 证据：docs/v2/evidence/V2-104.md
- [x] **V2-105｜导航/壳层改造**（P0）
  - 状态：DONE ｜ 依赖：V2-004, V2-104
  - 验收：5 主导航 + 设置齿轮；旧路径兼容跳转；去除学科选择与重复状态条；1366/1920 无遮挡。
  - 检查：node scripts/run-e2e.mjs tests/e2e/10-v2-teacher-flow.spec.ts；node scripts/v2-capture-screenshots.mjs
  - 变更：src/renderer/app/AppShell.tsx, src/renderer/app/router.tsx
  - 证据：docs/v2/evidence/V2-105.md
- [x] **V2-106｜主题/共享组件和错误态**（P0）
  - 状态：DONE ｜ 依赖：V2-004, V2-105
  - 验收：Design tokens 与共享组件；人类可读文案与可恢复错误；前后截图对比。
  - 检查：node scripts/v2-capture-screenshots.mjs；npm run test
  - 变更：src/renderer/theme/tokens.ts, src/renderer/components/history-ui.tsx, src/renderer/main.tsx
  - 证据：docs/v2/evidence/V2-106.md
- [x] **V2-107｜空首页与首次导入入口**（P0）
  - 状态：DONE ｜ 依赖：V2-102, V2-105, V2-106
  - 验收：清洁库首页仅首要任务；可导入名册或首个成绩单；不显示 6 个空卡。
  - 检查：npm run test；node scripts/run-e2e.mjs tests/e2e/10-v2-teacher-flow.spec.ts
  - 变更：src/renderer/pages/dashboard/DashboardPage.tsx
  - 证据：docs/v2/evidence/V2-107.md
- [x] **V2-108｜真实数据首页与可操作待办**（P0）
  - 状态：DONE ｜ 依赖：V2-102, V2-104, V2-106
  - 验收：真实历史指标、最近考试、待复核项目；一考不虚构进退步；空/缺失有修复动作。
  - 检查：node scripts/run-e2e.mjs tests/e2e/10-v2-teacher-flow.spec.ts；node scripts/run-e2e.mjs tests/e2e/11-v2-import-edge.spec.ts；npm run test
  - 变更：src/renderer/pages/dashboard/DashboardPage.tsx, src/service-worker/application/history-analysis.ts
  - 证据：docs/v2/evidence/V2-108.md
- [x] **V2-109｜历史规则与旧配置隔离**（P0）
  - 状态：DONE ｜ 依赖：V2-101, V2-103
  - 验收：非历史默认规则标注并停用（不删记录）；历史阈值明确；无非历史提醒。
  - 检查：node scripts/run-integration.mjs tests/integration/history-v2.test.ts；npm run test；node scripts/run-e2e.mjs tests/e2e/10-v2-teacher-flow.spec.ts
  - 变更：src/service-worker/application/history-analysis.ts, src/renderer/pages/settings/SettingsPage.tsx
  - 证据：docs/v2/evidence/V2-109.md

> **G1** 自身=PASS，链式=PASS；要求：V2-101, V2-102, V2-103, V2-104, V2-105, V2-106, V2-107, V2-108, V2-109

## Phase 2 — P0 导入快速通道、首个成功任务

- [x] **V2-201｜导入状态机/草稿与 API 设计**（P0）
  - 状态：DONE ｜ 依赖：V2-101, V2-103, V2-107
  - 验收：导入 UI 编排与事务服务拆开；确认、stale token、失败重试与取消；无孤儿记录。
  - 检查：node scripts/run-e2e.mjs tests/e2e/10-v2-teacher-flow.spec.ts；node scripts/run-e2e.mjs tests/e2e/11-v2-import-edge.spec.ts
  - 变更：src/renderer/pages/import/ImportPage.tsx, src/renderer/pages/import/useImportJob.ts
  - 证据：docs/v2/evidence/V2-201.md
- [x] **V2-202｜历史快速建班/建考**（P0）
  - 状态：DONE ｜ 依赖：V2-201
  - 验收：内嵌必要字段，默认历史单科；日期/名称/满分有依据；学年不写死；失败取消无虚假正式考试。
  - 检查：node scripts/run-e2e.mjs tests/e2e/10-v2-teacher-flow.spec.ts；node scripts/run-e2e.mjs tests/e2e/11-v2-import-edge.spec.ts
  - 变更：src/renderer/pages/import/StageSelect.tsx, src/renderer/pages/import/ImportPage.tsx
  - 证据：docs/v2/evidence/V2-202.md
- [x] **V2-203｜智能文件识别与历史字段投影**（P0）
  - 状态：DONE ｜ 依赖：V2-201, V2-202
  - 验收：多科/逐题/花名册/粘贴/CSV/目录识别；列出识别结果与参与人数；跨考确认；规则指纹变化警告。
  - 检查：npm run test；node scripts/run-e2e.mjs tests/e2e/10-v2-teacher-flow.spec.ts
  - 变更：src/renderer/pages/import/import-helpers.ts, src/renderer/pages/import/StageReview.tsx, tests/unit/v2-import-helpers.test.ts
  - 证据：docs/v2/evidence/V2-203.md
- [x] **V2-204｜友好映射与异常处理**（P0）
  - 状态：DONE ｜ 依赖：V2-203
  - 验收：无争议不强迫手动；唯一/冲突身份、非法分、缺满分、分数冲突、未知表头、同名提供解释与动作。
  - 检查：node scripts/run-e2e.mjs tests/e2e/10-v2-teacher-flow.spec.ts；npm run test
  - 变更：src/renderer/pages/import/StageReview.tsx, src/renderer/pages/import/import-helpers.ts, tests/unit/v2-import-helpers.test.ts
  - 证据：docs/v2/evidence/V2-204.md
- [x] **V2-205｜逐题附件与历史名单还原**（P0）
  - 状态：DONE ｜ 依赖：V2-203, V2-204
  - 验收：满足完整名单+集合匹配才还原；官方分与逐题不符保留官方分；群体数据不伪造个人。
  - 检查：node scripts/run-e2e.mjs tests/e2e/10-v2-teacher-flow.spec.ts
  - 变更：src/renderer/pages/import/StageReview.tsx, src/service-worker/application/import-validation.ts
  - 证据：docs/v2/evidence/V2-205.md
- [x] **V2-206｜确认、原子提交、撤回、成功跳转**（P0）
  - 状态：DONE ｜ 依赖：V2-201, V2-202, V2-203, V2-204, V2-205
  - 验收：影响预览统计正确；事务提交；重复导入幂等；stale 回核对；成功直达分析；撤回安全。
  - 检查：node scripts/run-e2e.mjs tests/e2e/10-v2-teacher-flow.spec.ts；node scripts/run-e2e.mjs tests/e2e/11-v2-import-edge.spec.ts
  - 变更：src/renderer/pages/import/StageConfirm.tsx, src/renderer/pages/import/ImportPage.tsx
  - 证据：docs/v2/evidence/V2-206.md
- [x] **V2-207｜导入 UI 拆分及导入历史高级区**（P0）
  - 状态：DONE ｜ 依赖：V2-204, V2-206
  - 验收：拆分 ImportWizard；数据中心降级为高级管理；支持错误批次、来源定位、撤回预览。
  - 检查：node scripts/run-e2e.mjs tests/e2e/10-v2-teacher-flow.spec.ts；node scripts/run-e2e.mjs tests/e2e/11-v2-import-edge.spec.ts
  - 变更：src/renderer/pages/import/*, src/renderer/pages/settings/SettingsPage.tsx, src/renderer/pages/exams/workspace/ExamDataTab.tsx
  - 证据：docs/v2/evidence/V2-207.md
- [x] **V2-208｜首次和重复导入 E2E**（P0）
  - 状态：DONE ｜ 依赖：V2-206, V2-207
  - 验收：Playwright 在打包 Electron 操作真实文件选择/导入/冲突/取消/重启；执行真实 Worker/SQLite。
  - 检查：node scripts/run-e2e.mjs tests/e2e/10-v2-teacher-flow.spec.ts；node scripts/run-e2e.mjs tests/e2e/11-v2-import-edge.spec.ts
  - 变更：tests/e2e/10-v2-teacher-flow.spec.ts, tests/e2e/11-v2-import-edge.spec.ts
  - 证据：docs/v2/evidence/V2-208.md

> **G2** 自身=PASS，链式=PASS；要求：V2-201, V2-202, V2-203, V2-204, V2-205, V2-206, V2-207, V2-208

## Phase 3 — P0/P1 考试、学生与教学闭环

- [x] **V2-301｜历史考试列表/详情工作区**（P0）
  - 状态：DONE ｜ 依赖：V2-105, V2-206
  - 验收：最近优先，名称/日期/班级/满分状态，直接补数据；单一上下文中整合概况/学生/题目/知识/数据。
  - 检查：node scripts/run-e2e.mjs tests/e2e/10-v2-teacher-flow.spec.ts；node scripts/run-e2e.mjs tests/e2e/11-v2-import-edge.spec.ts
  - 变更：src/renderer/pages/exams/ExamsPage.tsx, src/renderer/pages/exams/ExamDetailPage.tsx
  - 证据：docs/v2/evidence/V2-301.md
- [x] **V2-302｜考试概况和真实群体比较**（P0）
  - 状态：DONE ｜ 依赖：V2-102, V2-301
  - 验收：均分、有效人数、分布、同来源真实对照；不同满分/口径/未知 N 明确限制。
  - 检查：node scripts/run-integration.mjs tests/integration/history-v2.test.ts；node scripts/run-e2e.mjs tests/e2e/10-v2-teacher-flow.spec.ts
  - 变更：src/renderer/pages/exams/workspace/ExamOverviewTab.tsx
  - 证据：docs/v2/evidence/V2-302.md
- [x] **V2-303｜学生与考试对比**（P0）
  - 状态：DONE ｜ 依赖：V2-104, V2-301, V2-302
  - 验收：默认最近可比基线可切换；只比较共同有效学生；缺考不算退步；显示比较分母与 scope。
  - 检查：node scripts/run-e2e.mjs tests/e2e/10-v2-teacher-flow.spec.ts；node scripts/run-integration.mjs tests/integration/history-v2.test.ts
  - 变更：src/renderer/pages/exams/workspace/ExamStudentsTab.tsx
  - 证据：docs/v2/evidence/V2-303.md
- [x] **V2-304｜逐题/题型讲评工作区**（P0）
  - 状态：DONE ｜ 依赖：V2-205, V2-301
  - 验收：题目 LEAF、样本、得分率、失分贡献及题型按失分排序；点击看证据；缺逐题有补录入口。
  - 检查：node scripts/run-e2e.mjs tests/e2e/10-v2-teacher-flow.spec.ts；node scripts/run-e2e.mjs tests/e2e/11-v2-import-edge.spec.ts；node scripts/run-integration.mjs tests/integration/history-v2.test.ts
  - 变更：src/renderer/pages/exams/workspace/ExamQuestionsTab.tsx
  - 证据：docs/v2/evidence/V2-304.md
- [x] **V2-305｜知识点与历史教学资料**（P1）
  - 状态：DONE ｜ 依赖：V2-304
  - 验收：轻量可选课程树、题型/维度/知识点维护；PROPOSED 不进统计；覆盖不足待验证；附件隐私。
  - 检查：npm run test；node scripts/run-e2e.mjs tests/e2e/10-v2-teacher-flow.spec.ts
  - 变更：src/renderer/pages/exams/workspace/ExamKnowledgeTab.tsx, src/renderer/pages/settings/SettingsPage.tsx
  - 证据：docs/v2/evidence/V2-305.md
- [x] **V2-306｜学生列表与历史成长页**（P0）
  - 状态：DONE ｜ 依赖：V2-103, V2-303, V2-304
  - 验收：默认历史分趋势、可比变化、题型与证据；档案编号下沉；搜索与返回恢复；换考号/转班连续。
  - 检查：node scripts/run-e2e.mjs tests/e2e/10-v2-teacher-flow.spec.ts；npm run test
  - 变更：src/renderer/pages/students/StudentsPage.tsx, src/renderer/pages/students/StudentDetailPage.tsx, src/service-worker/application/history-analysis.ts
  - 证据：docs/v2/evidence/V2-306.md
- [x] **V2-307｜教学跟进最小闭环**（P0）
  - 状态：DONE ｜ 依赖：V2-303, V2-306
  - 验收：学生/题目创建跟进（信号转正），明确依据与目标，状态可编辑，创建需教师确认。
  - 检查：node scripts/run-e2e.mjs tests/e2e/10-v2-teacher-flow.spec.ts；npm run test
  - 变更：src/renderer/pages/students/StudentDetailPage.tsx, src/renderer/pages/followups/FollowupsPage.tsx
  - 证据：docs/v2/evidence/V2-307.md
- [x] **V2-308｜上次教学行动复查**（P1）
  - 状态：DONE ｜ 依赖：V2-307, V2-206
  - 验收：按原目标基线、当前数据与相同 scope 判可比；状态待复查→继续/完成；旧证据不丢；AI 不自动关单。
  - 检查：node scripts/run-e2e.mjs tests/e2e/10-v2-teacher-flow.spec.ts；npm run test
  - 变更：src/renderer/pages/followups/FollowupsPage.tsx
  - 证据：docs/v2/evidence/V2-308.md
- [x] **V2-309｜报告上下文与历史专用模板**（P1）
  - 状态：DONE ｜ 依赖：V2-301, V2-306, V2-308
  - 验收：考试讲评、学生成长、跟进汇总；当前 scope 预览；导出 Excel/PDF 与本地数据核对。
  - 检查：node scripts/run-integration.mjs tests/integration/history-v2.test.ts；node scripts/run-e2e.mjs tests/e2e/10-v2-teacher-flow.spec.ts
  - 变更：src/service-worker/application/reports.ts, src/renderer/components/ReportPreviewModal.tsx, src/renderer/pages/followups/FollowupsPage.tsx, src/renderer/pages/exams/ExamDetailPage.tsx, src/renderer/pages/students/StudentDetailPage.tsx, tests/unit/ui-core-pages.test.tsx
  - 证据：docs/v2/evidence/V2-309.md
- [x] **V2-310｜设置与数据治理整理**（P1）
  - 状态：DONE ｜ 依赖：V2-105, V2-207, V2-309
  - 验收：班级、资料、模型、数据/备份、诊断分组；高级审计/撤回可找；隐藏跨科工具和未生效开关。
  - 检查：node scripts/v2-capture-screenshots.mjs；node scripts/run-e2e.mjs tests/e2e/10-v2-teacher-flow.spec.ts；npm run test
  - 变更：src/renderer/pages/settings/SettingsPage.tsx
  - 证据：docs/v2/evidence/V2-310.md
- [x] **V2-311｜教师全链路端到端测试**（P0）
  - 状态：DONE ｜ 依赖：V2-301, V2-302, V2-303, V2-304, V2-305, V2-306, V2-307, V2-308, V2-309, V2-310
  - 验收：E1→E2→学生→题目→跟进→E3→复查→报告真实 Electron 全过程。
  - 检查：node scripts/run-e2e.mjs tests/e2e/10-v2-teacher-flow.spec.ts；node scripts/run-e2e.mjs tests/e2e/11-v2-import-edge.spec.ts
  - 变更：tests/e2e/10-v2-teacher-flow.spec.ts, tests/e2e/11-v2-import-edge.spec.ts
  - 证据：docs/v2/evidence/V2-311.md

> **G3** 自身=PASS，链式=PASS；要求：V2-301, V2-302, V2-303, V2-304, V2-305, V2-306, V2-307, V2-308, V2-309, V2-310, V2-311

## Phase 4 — P1 使用成熟框架升级 AI 助教

- [x] **V2-401｜框架 PoC 与 ADR**（P1）
  - 状态：DONE ｜ 依赖：V2-001, V2-101
  - 验收：锁定 LangChain JS/@langchain/openai/@langchain/langgraph 版本；核验 ABI/Vite/Zod/打包/代理/取消/许可；真实 PoC。
  - 检查：node scripts/poc-v2-framework.mjs；npm run test
  - 变更：package.json, package-lock.json, scripts/poc-v2-framework.mjs, docs/v2/ADR-02-ai-runtime.md, tests/unit/v2-ai-framework.test.ts
  - 证据：docs/v2/evidence/V2-401.md
- [x] **V2-402｜运行时接口与三引擎隔离**（P1）
  - 状态：DONE ｜ 依赖：V2-401
  - 验收：提取 AgentRuntime 接口；保留 local-deterministic 与显式 legacy；新框架 engine 负责模型型对话。
  - 检查：npm run test
  - 变更：src/main/ai/runtime-interface.ts, src/main/ai/index.ts, src/main/ai/orchestrator.ts, tests/unit/ui-core-pages.test.tsx
  - 证据：docs/v2/evidence/V2-402.md
- [x] **V2-403｜安全模型适配及能力检测**（P1）
  - 状态：DONE ｜ 依赖：V2-401, V2-402
  - 验收：BaseURL + credential + 能力测试；Main-only 安全 fetch；origin 钉住/禁重定向/超时/取消/预算。
  - 检查：npm run test；node scripts/run-e2e.mjs tests/e2e/10-v2-teacher-flow.spec.ts
  - 变更：src/main/ai/framework-engine.ts, src/main/ai/provider.ts
  - 证据：docs/v2/evidence/V2-403.md
- [x] **V2-404｜历史领域工具适配**（P1）
  - 状态：DONE ｜ 依赖：V2-101, V2-103, V2-402
  - 验收：既有只读 tool schema 转为框架工具；注入 scope/revision；匿名别名；禁止跨班/原始 ID/写工具。
  - 检查：npm run test；node scripts/run-integration.mjs tests/integration/history-v2.test.ts
  - 变更：src/main/ai/framework-engine.ts, src/main/ai/tools.ts, src/main/ai/orchestrator.ts
  - 证据：docs/v2/evidence/V2-404.md
- [ ] **V2-405｜LangChain agent 真实主链路**（P1）
  - 状态：BLOCKED_AUTH ｜ 依赖：V2-403, V2-404
  - 验收：createAgent + tools + middleware；多轮历史事实/进退步/题型真实模型请求；不支持工具时明确回退。
  - 阻塞：当前环境未提供经批准外部模型服务的可用凭据/API Key，无法执行真实模型多轮历史事实/进退步/题型工具请求验收；按任务书不得用 fake-provider/本地确定性结果冒充真实模型验收。
  - 检查：npm run test；node scripts/run-e2e.mjs tests/e2e/10-v2-teacher-flow.spec.ts
  - 变更：src/main/ai/framework-engine.ts
  - 证据：docs/v2/evidence/V2-405.md
- [x] **V2-406｜多轮语义、范围与安全回放**（P1）
  - 状态：DONE ｜ 依赖：V2-404, V2-405
  - 验收：连续提问、切学生/班级/考试、会话锁定语义、历史消息脱敏、revision 查验。
  - 检查：npm run test；node scripts/run-e2e.mjs tests/e2e/10-v2-teacher-flow.spec.ts
  - 变更：src/main/ai/framework-engine.ts, src/renderer/pages/assistant/AssistantPage.tsx, tests/unit/v2-ai-framework.test.ts
  - 证据：docs/v2/evidence/V2-406.md
- [x] **V2-407｜证据与结构化答案桥**（P1）
  - 状态：DONE ｜ 依赖：V2-405
  - 验收：模型声明→已有核验函数→事实卡；禁止虚构分数/名次/人数；核验失败降级至本地事实。
  - 检查：npm run test；node scripts/run-integration.mjs tests/integration/history-v2.test.ts
  - 变更：src/main/ai/framework-engine.ts, src/main/ai/evidence.ts
  - 证据：docs/v2/evidence/V2-407.md
- [x] **V2-408｜AI 专用工作区与内嵌入口**（P1）
  - 状态：DONE ｜ 依赖：V2-105, V2-406, V2-407
  - 验收：会话列表、当前对象、输入、示例、取消、证据限制、建议草稿；窄窗口侧栏；模型设置高级化。
  - 检查：node scripts/run-e2e.mjs tests/e2e/10-v2-teacher-flow.spec.ts；node scripts/v2-capture-screenshots.mjs
  - 变更：src/renderer/pages/assistant/AssistantPage.tsx, src/renderer/features/ai-panel/GlobalAIAssistant.tsx, src/renderer/app/AppShell.tsx, tests/unit/v2-ai-framework.test.ts
  - 证据：docs/v2/evidence/V2-408.md
- [ ] **V2-409｜AI 运行可靠性与评测**（P1）
  - 状态：BLOCKED_AUTH ｜ 依赖：V2-403, V2-404, V2-405, V2-406, V2-407, V2-408
  - 验收：真实批准模型与 fake provider 失败注入分开记录；覆盖 §5.5 任务与红队。
  - 阻塞：真实批准模型下的可靠性/红队/多轮评测未执行：环境缺少经批准外部模型凭据；fake-policy 失败注入与本地确定性离线验收已单独记录，不冒充真实模型结果。
  - 检查：npm run test；node scripts/run-e2e.mjs tests/e2e/10-v2-teacher-flow.spec.ts；node scripts/v2-offline-sockets.mjs
  - 变更：src/main/ai/framework-engine.ts, docs/v2/AI-COMPATIBILITY.md
  - 证据：docs/v2/evidence/V2-409.md
- [x] **V2-410｜框架切换与退役自研循环**（P1）
  - 状态：DONE ｜ 依赖：V2-409
  - 验收：新框架为支持工具模型默认主链路；旧 handler 仅显式兼容/回滚；移除无引用重复循环。
  - 检查：npm run test；node scripts/run-e2e.mjs tests/e2e/10-v2-teacher-flow.spec.ts
  - 变更：src/main/ai/index.ts, src/main/ai/runtime-interface.ts, src/renderer/pages/settings/SettingsPage.tsx
  - 证据：docs/v2/evidence/V2-410.md

> **G4** 自身=BLOCKED_EXTERNAL，链式=BLOCKED_EXTERNAL；要求：V2-401, V2-402, V2-403, V2-404, V2-405, V2-406, V2-407, V2-408, V2-409, V2-410

## Phase 5 — P2 限定复杂 Agent、长期任务与持久化

- [x] **V2-501｜LangGraph 教学诊断 graph**（P2）
  - 状态：DONE ｜ 依赖：V2-410, V2-307, V2-304
  - 验收：设计 state/边与 scope/revision：确认→数据检查→班级/比较→题目→证据核验→报告草稿。
  - 检查：node scripts/run-integration.mjs tests/integration/v2-diagnostic-graph.test.ts
  - 变更：src/main/ai/diagnostic-tasks.ts, tests/integration/v2-diagnostic-graph.test.ts
  - 证据：docs/v2/evidence/V2-501.md
- [x] **V2-502｜Durable checkpoints / 任务可恢复**（P2）
  - 状态：DONE ｜ 依赖：V2-401, V2-501
  - 验收：官方 SQLite checkpointer；打包 native ABI 兼容；线程/工作区绑定；恢复清理；revision/consent 复核。
  - 检查：node scripts/run-integration.mjs tests/integration/v2-diagnostic-graph.test.ts；node scripts/poc-v2-framework.mjs
  - 变更：src/main/ai/diagnostic-tasks.ts, src/main/runtime.ts, package.json, forge.config.ts
  - 证据：docs/v2/evidence/V2-502.md
- [x] **V2-503｜教师审核与草稿转正式**（P2）
  - 状态：DONE ｜ 依赖：V2-501, V2-502, V2-308
  - 验收：interrupt 审核节点；草稿可编辑确认；revision/幂等；拒绝不写；重复确认只生效一次。
  - 检查：node scripts/run-integration.mjs tests/integration/v2-diagnostic-graph.test.ts；node scripts/run-e2e.mjs tests/e2e/10-v2-teacher-flow.spec.ts
  - 变更：src/main/ai/diagnostic-tasks.ts, src/renderer/components/DiagnosticTaskDrawer.tsx
  - 证据：docs/v2/evidence/V2-503.md
- [x] **V2-504｜复杂任务 UI / 进度 / 取消**（P2）
  - 状态：DONE ｜ 依赖：V2-501, V2-502, V2-503, V2-408
  - 验收：教师看到步骤、已完成事实与缺口、暂停/继续、取消、失败重试；重启恢复。
  - 检查：node scripts/run-e2e.mjs tests/e2e/10-v2-teacher-flow.spec.ts；node scripts/run-integration.mjs tests/integration/v2-diagnostic-graph.test.ts；node scripts/v2-capture-screenshots.mjs
  - 变更：src/renderer/components/DiagnosticTaskDrawer.tsx, src/renderer/pages/exams/ExamDetailPage.tsx, src/renderer/pages/students/StudentDetailPage.tsx, src/renderer/pages/assistant/AssistantPage.tsx
  - 证据：docs/v2/evidence/V2-504.md
- [x] **V2-505｜上次跟进复查 Agent**（P2）
  - 状态：DONE ｜ 依赖：V2-503, V2-308
  - 验收：原目标、证据版本、当前可比结果、合理限制与待审建议；确认后才写；不改成绩不自动闭单。
  - 检查：node scripts/run-integration.mjs tests/integration/v2-diagnostic-graph.test.ts
  - 变更：src/main/ai/diagnostic-tasks.ts, src/main/runtime.ts, tests/integration/v2-diagnostic-graph.test.ts
  - 证据：docs/v2/evidence/V2-505.md
- [ ] **V2-506｜DeepAgents 价值试验（条件任务）**（P2）
  - 状态：DEFERRED_BY_SCOPE ｜ 依赖：V2-501, V2-502, V2-503, V2-504, V2-505
  - 验收：若有计划/子 Agent 需求做最小 PoC；无收益则 DEFERRED_BY_SCOPE。
  - 检查：npm run verify:v2:tasks
  - 证据：docs/v2/evidence/V2-506.md

> **G5** 自身=PASS，链式=NOT_PASSED；要求：V2-501, V2-502, V2-503, V2-504, V2-505

## Phase 6 — P0 发布、迁移与验收

- [x] **V2-601｜旧用户数据升级/回退**（P0）
  - 状态：DONE ｜ 依赖：V2-103, V2-206, V2-310, V2-410
  - 验收：备份旧库→打开 V2→历史结果一致；旧其它科/原件/审计/身份/备份无损；可回退 V1。
  - 检查：node scripts/run-integration.mjs tests/integration/v2-migration-compat.test.ts；node scripts/test-installer.mjs --from 1.0.1 --to 2.0.0 --setup1 tmp/v1-setup/StudyTrack-1.0.1-Setup.exe --out docs/v2/evidence/installer-report.json --upgrade-out docs/v2/evidence/installer-upgrade-report.json
  - 变更：tests/integration/v2-migration-compat.test.ts, docs/v2/MIGRATION-ROLLBACK.md
  - 证据：docs/v2/evidence/V2-601.md
- [x] **V2-602｜性能及可靠性基准**（P0）
  - 状态：DONE ｜ 依赖：V2-311, V2-409
  - 验收：合成 60 学生×30 考×40 题历史规模；记录 p50/p95、硬件、磁盘与包体变化。
  - 检查：node scripts/run-integration.mjs tests/integration/v2-performance.test.ts；node scripts/v2-package-size.mjs
  - 变更：tests/integration/v2-performance.test.ts, docs/v2/evidence/performance.json, scripts/v2-package-size.mjs
  - 证据：docs/v2/evidence/V2-602.md
- [x] **V2-603｜去噪、布局和可用性终检**（P0）
  - 状态：DONE ｜ 依赖：V2-311, V2-408, V2-504
  - 验收：1366×768、1920×1080、125% 缩放核心路径截图；可用性试用标准。
  - 检查：node scripts/v2-capture-screenshots.mjs
  - 变更：docs/v2/UX-TEST.md, docs/v2/evidence/layout-check.json, docs/v2/evidence/screenshots/
  - 证据：docs/v2/evidence/V2-603.md
- [x] **V2-604｜打包脚本和启动验证**（P0）
  - 状态：DONE ｜ 依赖：V2-601, V2-602, V2-603
  - 验收：package/make/更新 bat；最终包自检 ABI；Windows 双击无命令行服务；dev 不覆盖真实 userData。
  - 检查：npm run package；npm run make；node scripts/run-e2e.mjs tests/e2e/10-v2-teacher-flow.spec.ts；node scripts/print-build-info.mjs；npm run verify:v2
  - 变更：forge.config.ts, package.json, docs/v2/evidence/package-binding.json, start-app.bat, build-package.bat, scripts/print-build-info.mjs, config/vite/vite.main.config.ts, src/main/index.ts, src/main/runtime.ts, src/shared/contracts/ipc.ts, src/shared/contracts/desktop-api.ts, src/preload/index.ts, src/renderer/pages/settings/SecurityStoragePanel.tsx, tests/e2e/10-v2-teacher-flow.spec.ts
  - 证据：docs/v2/evidence/V2-604.md
- [ ] **V2-605｜本地离线、安装/升级/卸载**（P0）
  - 状态：BLOCKED_ENV ｜ 依赖：V2-604
  - 验收：最终包 SHA/source fingerprint；隔离 userData 离线、关闭 worker、升级保留、恢复；干净 Windows 实测或阻塞记录。
  - 阻塞：缺少无 Node/npm/构建工具的干净 Windows 11 目标机或虚拟机，无法完成“干净目标机无开发依赖”终验；本机已完成最终包离线 0 外连、Squirrel 全新安装/1.0.1→2.0.0 升级保留/卸载数据保留/备份恢复等本地验证。
  - 检查：node scripts/test-installer.mjs --out docs/v2/evidence/installer-report.json --upgrade-out docs/v2/evidence/installer-upgrade-report.json --skip-upgrade；node scripts/test-installer.mjs --from 1.0.1 --to 2.0.0 --setup1 tmp/v1-setup/StudyTrack-1.0.1-Setup.exe --out docs/v2/evidence/installer-report.json --upgrade-out docs/v2/evidence/installer-upgrade-report.json；node scripts/v2-offline-sockets.mjs；node scripts/v2-installer-verify.mjs
  - 变更：scripts/v2-installer-verify.mjs, docs/v2/evidence/installer-screenshots/
  - 证据：docs/v2/evidence/V2-605.md
- [x] **V2-606｜用户体验短手册与 V2 发布裁决**（P1）
  - 状态：DONE ｜ 依赖：V2-605, V2-407, V2-409
  - 验收：3 分钟快速入门、首次导入样例、指标说明、日常跟进、模型配置与隐私、回滚；机器生成 V2 裁决。
  - 检查：node scripts/generate-v2-reports.mjs；node scripts/run-e2e.mjs tests/e2e/10-v2-teacher-flow.spec.ts
  - 变更：docs/v2/QUICKSTART-V2.md, docs/v2/ACCEPTANCE.md, docs/v2/release-gate.json
  - 证据：docs/v2/evidence/V2-606.md
- [x] **V2-607｜隐私与最终代码卫生**（P0）
  - 状态：DONE ｜ 依赖：V2-003, V2-604, V2-605
  - 验收：隐私扫描、公开仓库复核；安装包不含真学生/夹具/密钥/日志/checkpoint；清理废弃 UI。
  - 检查：npm run privacy:scan；node scripts/v2-audit-package.mjs
  - 变更：scripts/v2-audit-package.mjs, forge.config.ts, docs/v2/evidence/package-hygiene.json
  - 证据：docs/v2/evidence/V2-607.md

> **G6** 自身=BLOCKED_EXTERNAL，链式=BLOCKED_EXTERNAL；要求：V2-601, V2-602, V2-603, V2-604, V2-605, V2-606, V2-607

## V1 非范围项映射（不伪造 V1 DONE）

- other-five-subject-real-formats → NOT_IN_V2
- homeroom-all-subject-dashboard → NOT_IN_V2
- online-multi-user-collaboration → NOT_IN_V2
- generic-rag-multi-agent-platform → DEFERRED_BY_SCOPE
- browser-terminal-tools → NOT_IN_V2
- auto-teaching-action-without-teacher-confirm → NOT_IN_V2

## 明细状态统计

| 状态 | 数量 |
|---|---:|
| BLOCKED_AUTH | 2 |
| BLOCKED_ENV | 1 |
| DEFERRED_BY_SCOPE | 1 |
| DONE | 51 |
