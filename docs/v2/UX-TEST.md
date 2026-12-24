# V2 用户体验、布局与可用性记录

## 1. 信息架构与关键路径（目标原型）

```
今日工作台 /dashboard（空库：单一主行动；有数据：最近考试+4核心指标+待办+趋势+最近考试）
   ├─ 导入历史考试 /exams/import（三阶段：选择数据 → 核对识别结果 → 确认并开始分析）
   │     └─ 成功后直达 /exams/:id（本次考试工作区）
   ├─ 历史考试 /exams → /exams/:id（本次概况 / 学生表现 / 题目分析 / 知识与讲评 / 数据详情）
   ├─ 学生 /students → /students/:id（趋势 → 最近问题 → 题目表现 → 跟进记录；编号收在抽屉）
   ├─ 教学跟进 /followups（进行中/待复查/已完成；教师复查与决定；导出汇总报告）
   ├─ AI 助教 /assistant（会话列表+上下文+高级模型/范围；业务页“问 AI”打开右侧 Drawer）
   └─ 设置 /settings（我的班级/历史资料；AI 模型与运行时引擎；数据与备份/诊断/规则）
```

旧 deep-link（`/compare`、`/class`、`/questions`、`/knowledge`、`/data`、`/reports`、`/import`）在 [router.tsx](file:///d:/MyPersonalFile/MyStudyFile/AI/MyCode/StudentExamMS/src/renderer/app/router.tsx) 中保留并重定向到对应 V2 页面/标签或设置高级区。

## 2. 前后对比

- 改造前（V1）截图：`docs/execution/evidence/screenshots/01-dashboard-empty-1366x768.png`、`02-after-imports-dashboard.png`、`03-students-list.png`、`04-student-detail-trend.png`、`05-compare-matrix-1366x768.png`、`06-class-analysis.png`、`07-questions-page.png`、`08-knowledge-page.png`（保留原样，作为问题基线）。
- 改造后（V2）截图（真实打包应用、隔离 userData、合成数据）：
  - `docs/v2/evidence/screenshots/{1366x768,1920x1080}-{empty-dashboard,dashboard,exams,exam-overview,exam-students,exam-data,students,student-detail,followups,assistant,settings-resources,settings-rules}.png`
  - `docs/v2/evidence/screenshots/1366x768-zoom125-{dashboard,exam-overview,assistant}.png`
- 布局自动检查结果：`docs/v2/evidence/layout-check.json`（24 个页面视口 + 3 个 125% 缩放检查，横向溢出 0；由 `node scripts/v2-capture-screenshots.mjs` 生成，绑定 `app.asar` 哈希与源码指纹）。

## 3. 用户任务验收矩阵（UX-01 ～ UX-20）

| 编号 | 任务 | 结果 | 证据 |
|---|---|---|---|
| UX-01 | 首次教师导入历史成绩并开始分析 | PASS | `tests/e2e/10-v2-teacher-flow.spec.ts` 新建班级/考试内嵌、文件选择、异常确认、预览、提交成功直达工作区 |
| UX-02 | 空库首页只有清晰首要行动，不展示空卡海洋 | PASS | 同上首段断言；`ui-core-pages.test.tsx` empty case |
| UX-03 | 导入向导只处理需要人工确认的异常 | PASS | 三阶段 UI + 异常列表/批量安全动作；`StageReview.tsx`、E2E 真实解析 summary-24+history-analysis |
| UX-04 | 确认前看到影响范围与统计口径 | PASS | `StageConfirm.tsx` 影响摘要/样例/幂等计数；E2E 断言 |
| UX-05 | 提交前取消导入不残留正式考试 | PASS | `11-v2-import-edge.spec.ts` 取消后 `historyExamList` 无新考试，草稿考试归档清理 |
| UX-06 | 仅一场/缺满分不虚构进退步 | PASS | `11-v2-import-edge.spec.ts` 满分待确认；`ui-unit history-v2` 一考 comparisonAvailable=false |
| UX-07 | 缺满分保留原始分且不计算得分率 | PASS | 同上；首页卡片显示“满分待确认，暂不计算得分率” |
| UX-08 | 首页/考试/学生默认均为历史口径，不出现总分/其它科 | PASS | `tests/integration/history-v2.test.ts`、`ui-core-pages.test.tsx`、`ui-gap-closure.test.tsx` |
| UX-09 | 学生档案首屏为历史趋势与成绩，身份编号下沉 | PASS | `StudentDetailPage.tsx`；E2E 创建跟进；截图 `*-student-detail.png` |
| UX-10 | 从考试定位主要失分题与题型证据 | PASS | E2E 通过真实历史逐题分析探针 `total>0` 并进入题目分析/知识与讲评；`ExamQuestionsTab.tsx` |
| UX-11 | 跟进闭环：教师创建→下次可比证据→教师确认完成/继续 | PASS | `10-v2-teacher-flow.spec.ts` 步骤 7-9；`ui-core-pages` Followups 显式确认测试 |
| UX-12 | 报告从当前考试/学生/跟进上下文预览导出 | PASS | `ExamDetailPage`、`StudentDetailPage`、`FollowupsPage` 接入 `ReportPreviewModal`；`FOLLOWUP_SUMMARY` 集成测试 |
| UX-13 | 非历史默认规则停用隔离且不删旧记录 | PASS | `history-v2.test.ts`；`ui-gap-closure` 设置历史规则测试；E2E 设置规则页 |
| UX-14 | 异常/冲突/缺失提供解释与可执行修复入口 | PASS | `StageReview.tsx` 异常说明+动作；数据详情覆盖/批次/撤回；缺逐题/满分待确认待办 |
| UX-15 | 低频设置按全局/班级/学生可找位，不暴露无效开关 | PASS | 设置三分组 + 数据子标签 + 资源模板；截图 `*-settings-resources.png`、`*-settings-rules.png` |
| UX-16 | AI 默认不出站与显式授权/拒绝说明清楚 | PASS | 侧栏/Panel 授权卡片；`ai-consent-orchestration.test.ts` 拒绝=0 外发；本地确定性 0 网络（`offline-socket-check.json`） |
| UX-17 | 未配置模型时本地确定性助手可用且不冒充大模型 | PASS | E2E 步骤 10 真实本地确定性回答；界面标注“本地确定性 · 非大模型” |
| UX-18 | 模型回答展示事实与解释分离、证据可下钻 | PASS | `framework-engine.ts` 核验降级；`ai-tools`/`ai-egress-evidence` 单测；AI 工作区证据卡抽屉 |
| UX-19 | 多次点击/导航/取消/重启后状态一致与恢复 | PASS | E2E 重启保留；诊断任务 Drawer 可恢复（SqliteSaver 集成测试）；去重/幂等 E2E |
| UX-20 | 真实历史教师可用性试用（非作者） | PENDING（外部条件） | 尚未邀请真实历史教师参与试用；当前为内部自检与自动布局/流程验收。补测方式：按 `docs/v2/QUICKSTART-V2.md` 让教师在隔离环境完成“首次导入→讲评草稿→跟进复查”三项任务并记录困惑点。 |

## 4. 去噪与布局规则检查

- 5 个主导航 + 设置齿轮；去除学科选择器、重复状态条、顶部数据版本标签（移入数据说明/设置）。
- 业务文案不暴露内部 ID/工具 JSON；AI 进度显示业务化动作（“正在对比两次历史考试”等）。
- 1366×768、1920×1080 与 1366×768@125% 页面均无整页横向滚动（`layout-check.json` 全部 `horizontalOverflow=false`）。
- 交互控件提供测试标识（主要按钮/卡片/表格），错误态提供可恢复动作（重试、重新开始、重新预览）。
- 已知限制：真实教师试用（UX-20）待外部人员参与；当前由自动截图与打包 E2E 覆盖布局与路径可用性。
