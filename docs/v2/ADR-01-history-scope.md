# ADR-01：历史单科范围（HistoryScope）与旧数据兼容

- 状态：Accepted（2026-12-23）
- 关联任务：V2-002、V2-101、V2-102、V2-103、V2-104、V2-109

## 背景

V1 是班主任全科视角：全局曾存在班级/考试/学科三个 selector；`getDashboard` 在存在性检查、主指标选择、进退步比较与覆盖率上遍历全部科目并优先 `total:*`。即使前台选择历史，也可能展示总分、其他学科进退步或全科缺失告警。任务书要求 V2 从**服务层**封死历史语义，而不是隐藏下拉框。

## 决策

1. **共享领域模块**：新增 `src/shared/history-domain/`，导出：
   - `HISTORY_SUBJECT = 'history'`
   - `HISTORY_RAW_METRIC = 'subject:history:raw'`
   - `HistoryScopeSchema`（Zod）与 `HistoryScope` 类型
   - `historyScopeSchemaForIpc`、`buildHistoryAnalysisScope`、`isHistoryMetricCode`、`assertHistoryMetricCode` 等纯函数
2. **服务层 façade**：新增 `src/service-worker/application/history-analysis.ts`，提供
   - `historyDashboard`：只以历史有效分数决定 hasData、最近历史考试、指标、覆盖与对比/关注。
   - `historyExamOverview`：单场考试历史概况 + 有效/缺考/未知 + 与上次可比基线变化。
   - `historyStudentTimeline`：学生历史成绩/得分率/排名/逐题证据。
   - `historyExamList`：考试列表按“是否含历史数据”标注（最新有历史的考试，而非最后任意考试）。
   - 复用既有 `getClassStats` / `compareExams` / `getStudentTrend` / `getQuestionAnalysis` / `getKnowledgeTrend`，不复制 SQL 或公式。
3. **API 契约**：新增 IPC 路由 `analysis.historyDashboard / historyExamOverview / historyStudentTimeline / historyExamList`，Zod `.strict()`，由 worker 路由 `analysis.history*` 实现；旧 `analysis.dashboard` 等保留兼容，但 V2 前台只调用历史 façade。
4. **范围解析**：`src/renderer/stores/scope.ts` 统一 URL 参数 + Zustand 持久化最近合法班级/考试，产出 `resolvedScope`；URL 参数缺失/失效时复位到当前班级最近**有历史数据**考试；切换 scope 取消旧请求或忽略过期响应（React Query key 包含 scope/dataRevision）。
5. **旧数据策略**：不重建数据库、不删除旧数据。历史 façade 只读取 `exam_subject.subject_code='history'` 对应指标；旧全科考试自然“缺历史数据”而不是回落总分。旧 API 行为不变，V1 回归测试保持通过。
6. **规则隔离**：`getAttentionRules` / 规则保存新增 `subjectCode` 归因；V2 历史首页仅消费 `subjectCode === 'history'` 或指标为 `subject:history:*` 的规则；V1 非历史默认规则在 V2 设置中标注为“非历史·已停用”，记录不删除。

## 后果

- 正：前台与 AI 的“历史语义”由服务层与共享 schema 双重保证，无法通过 UI 绕过。
- 正：V1 数据、备份、旧路由与测试保持兼容。
- 负：新增少量转发层与查询；通过复用既有计算函数控制重复。
- 回滚：删除新增历史路由与前台调用即可回到 V1 行为；数据库无破坏性迁移。
