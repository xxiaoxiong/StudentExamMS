# 性能与规模基准报告（T07-05）

- 数据源：`docs/execution/evidence/performance-benchmark.json`（由 `tests/integration/scale-benchmark.test.ts` 真实运行产出；开始 2026-12-23T08:02:18.233Z，完成 2026-12-23T08:03:44.937Z，总耗时 86704.2 ms）
- 测试性质：`SYNTHETIC_SCALE_BENCHMARK`（100% 合成规模数据），测试状态：completed=`true`；sourceFingerprint=`e64ef2661ee76e401ff3345bae7ccb33116fdc69a4a54d629ca2c05158aace68`（与当前 src 一致：true）
- 复现命令：`npm run test:integration`（或 `node scripts/run-integration.mjs tests/integration/scale-benchmark.test.ts`）

## 1. 测试环境与口径限制（如实披露）

| 项目 | 实测值 |
|---|---|
| CPU | Intel(R) Core(TM) Ultra 7 265K（逻辑核 20） |
| 内存 | 47.73 GiB（51250634752 字节） |
| 操作系统 | Windows 11 Home China / build 10.0.26200 (win32 x64) |
| 运行时 | Electron 37.10.3（Node 22.21.1，ABI 136），SQLite 3.50.4，better-sqlite3 12.4.1 |
| 电源方案 | 电源方案 GUID: 8c5e7fda-e8bf-4a96-9a85-a6e23a8c635c  (高性能) |
| 起始整机 CPU 忙碌率估算 | 6.2%（200ms 采样窗口） |
| 计时方式 | node:perf_hooks performance.now()，单位 ms；分位数算法：排序样本线性插值 position = (n-1)*p；median 与 P50 同值；常规样本 N=40，冷开 N=30，备份 N=5，预热 2 次 |
| 缓存口径 | 主测量每次计时前在计时区外执行 ctx.cache.clear()，测量未命中应用层缓存的真实服务/SQL 计算耗时（clearCache 不计入耗时）；另附 RevisionQueryCache 命中对照，命中对照不作为 PRD 达标依据。 |

> **负载与冷启动口径声明**：开发机后台有并行代理负载，非实验室空载基准（本机同时可能有其他代理/测试进程运行）；Windows 下 os.loadavg() 恒为 [0,0,0]，故另用 200ms 窗口 os.cpus() 时间片差值估算整机 CPU 忙碌率。 coldOpenMs 为coldOpenMs 为同进程内关闭连接后重新 new DatabaseManager(大库路径) 的 DB/服务层冷打开（含迁移版本核对、WAL 配置与内置 verifyIntegrity() 的 PRAGMA foreign_key_check），OS 文件页缓存经首次加载后处于暖态；不等同于 Electron 安装包双击到页面可交互的进程级冷启动。。

## 2. 规模数据集与完整性核对

- 规模：60 名学生 × 30 次考试（3 个学年：2024-09-20 ~ 2027-06-20）× 6 科 × 每科 40 道计分 LEAF 小题。
- 数据库存储大小：141.92 MiB（148811776 字节）；引用原件 180 个（0.42 MiB）。用户表 44 张，schemaVersion=2，dataRevision=180。
- 外键违规：0；integrity_check：[{"integrity_check":"ok"}]；满分切分校验：{"groupsChecked":180,"mismatches":0,"pass":true}；逐题合计与官方分核对：{"checkedValidFacts":10349,"mismatches":0,"sqlMs":761.3}。

| 核心表 | 行数 |
|---|---:|
| `subject` | 6 |
| `class` | 1 |
| `student` | 60 |
| `class_membership` | 60 |
| `file_object` | 180 |
| `import_batch` | 180 |
| `import_file` | 180 |
| `source_ref` | 7380 |
| `exam` | 30 |
| `exam_subject` | 180 |
| `exam_cohort` | 60 |
| `participant` | 1800 |
| `score_metric` | 180 |
| `metric_population` | 360 |
| `question` | 7200 |
| `score_fact` | 10800 |
| `question_score` | 432000 |
| `rank_fact` | 21600 |
| `question_reconcile` | 10800 |

成绩与逐题状态分布（真 0、缺考、未选考、未扫描分开，不补 0）：

```json
{
  "scoreFact": {
    "ABSENT": {
      "count": 219,
      "percent": 2.03
    },
    "NOT_SCANNED": {
      "count": 129,
      "percent": 1.19
    },
    "NOT_SELECTED": {
      "count": 103,
      "percent": 0.95
    },
    "VALID": {
      "count": 10349,
      "percent": 95.82
    }
  },
  "questionScore": {
    "ABSENT": {
      "count": 8760,
      "percent": 2.03
    },
    "NOT_SCANNED": {
      "count": 5160,
      "percent": 1.19
    },
    "NOT_SELECTED": {
      "count": 4120,
      "percent": 0.95
    },
    "VALID": {
      "count": 413960,
      "percent": 95.82
    }
  }
}
```

## 3. 服务层、AI 工具与底层 SQL 基准（每次测量前清空应用层缓存）

| 指标键 | 标签 | 样本 N | P50 (ms) | P95 (ms) | Mean (ms) | Max (ms) | 1s 参考判定 |
|---|---|---:|---:|---:|---:|---:|---|
| `coldOpen` | coldOpen | 30 | 261.8 | 264.1 | 261.4 | 267.3 | 非 1s 对照项 |
| `studentProfile` | studentProfile | 40 | 18.6 | 24 | 20.5 | 61.2 | 达标 |
| `studentTrend` | studentTrend | 40 | 7.1 | 7.5 | 7.1 | 7.6 | 达标 |
| `compareExams` | compareExams | 40 | 6.4 | 11.5 | 7 | 12.8 | 达标 |
| `getClassStats` | getClassStats | 40 | 2.4 | 2.7 | 2.6 | 6.7 | 达标 |
| `getQuestionAnalysis` | getQuestionAnalysis | 40 | 7.2 | 12.6 | 7.7 | 13 | 达标 |
| `studentProfileCacheHitControl` | studentProfileCacheHit | 40 | 0 | 0 | 0 | 0.2 | 非 1s 对照项 |
| `aiToolCompareExams` | tool:compare_exams | 40 | 5.9 | 9.2 | 6.6 | 23.7 | 非 1s 对照项 |
| `aiToolStudentTrend` | tool:get_student_trend | 40 | 21.5 | 22.9 | 22.4 | 53.1 | 非 1s 对照项 |
| `aiToolQuestionAnalysisThreshold` | tool:get_question_analysis(threshold) | 40 | 8 | 13 | 8.7 | 15.5 | 非 1s 对照项 |
| `aiToolCompareExamsCacheHitControl` | tool:compare_exams cacheHit | 30 | 0.1 | 0.1 | 0.1 | 0.2 | 非 1s 对照项 |
| `sqlScoreFactByMetric` | sql:score_fact by metric_id+active+value_status | 40 | 0 | 0 | 0 | 0 | 非 1s 对照项 |
| `sqlQuestionScoreByParticipant` | sql:question_score by participant_id (240 rows/call) | 40 | 0.2 | 0.2 | 0.1 | 0.3 | 非 1s 对照项 |
| `sqlLeafReconcileAggregate` | sql:逐题合计与官方原始分对账 JOIN+GROUP BY | 40 | 1.3 | 1.4 | 1.3 | 1.5 | 非 1s 对照项 |
| `sqlRankLeaderboardTop20` | sql:单科成绩排行 Top20（score_fact+rank_fact ORDER BY rank_value） | 40 | 0.2 | 0.3 | 0.2 | 0.3 | 非 1s 对照项 |
| `sqlStudentThreeYearQuestionRows` | sql:单学生3年全科目逐题明细 JOIN participant（7200行/次） | 40 | 4.6 | 4.9 | 4.6 | 9.5 | 非 1s 对照项 |

## 4. EXPLAIN 查询计划摘要

核心查询命中索引检查：allCoreFkAndRangeQueriesUseIndexSearch=true（coreCheckedCount=6，informational=3）。

- **score_fact 按 metric_id+active+value_status**：`SEARCH score_fact USING INDEX idx_score_metric_status (metric_id=? AND active=? AND value_status=?)`
- **score_fact 按 participant_id+active**：`SEARCH score_fact USING INDEX idx_score_participant (participant_id=? AND active=?)`
- **rank_fact 按 cohort_id+status+active**：`SEARCH rank_fact USING INDEX idx_rank_cohort_value (cohort_id=? AND status=?)`
- **question_score 按 question_id+status+active**：`SEARCH question_score USING INDEX idx_qscore_question (question_id=? AND status=? AND active=?)`
- **exam 按状态与 exam_date 范围排序**：`SEARCH exam USING INDEX idx_exam_status (status=? AND exam_date>? AND exam_date<?)；USE TEMP B-TREE FOR LAST TERM OF ORDER BY`
- **participant 按 exam_id+historical_class_id**：`SEARCH participant USING INDEX idx_participant_class (exam_id=? AND historical_class_id=?)`
- **服务热点：studentProfile participant+exam 查询**：`SEARCH p USING INDEX idx_participant_student (student_id=?)；SEARCH e USING INDEX sqlite_autoindex_exam_1 (id=?)；USE TEMP B-TREE FOR ORDER BY`（informational（含关联表主键查找，小维表允许索引扫描））
- **服务热点：questionAnalysis 40小题聚合 question_score JOIN participant**：`SEARCH qs USING INDEX idx_qscore_question (question_id=?)；SEARCH p USING COVERING INDEX sqlite_autoindex_participant_1 (id=?)`（验证 qs 命中 idx_qscore_question 而非 question_score 全表扫描）
- **逐题对账聚合 SQL（派生表）**：`CO-ROUTINE t；SEARCH q USING INDEX idx_question_exam_order (exam_subject_id=?)；SEARCH qs USING INDEX idx_qscore_question (question_id=? AND status=? AND active=?)；USE TEMP B-TREE FOR GROUP BY；SEARCH sf USING INDEX idx_score_metric_status (metric_id=? AND active=? AND value_status=?)；SEARCH t USING AUTOMATIC COVERING INDEX (participant_id=?)`（informational：记录派生表聚合真实计划）

## 5. 工具返回上限与分页保护

```json
{
  "allPassed": true,
  "injectedMaxRowsHardCapAt100": true,
  "checks": [
    {
      "tool": "get_student_trend",
      "injectedMaxRows": 20,
      "rowsLength": 20,
      "totalCount": 30,
      "truncated": true
    },
    {
      "tool": "get_question_analysis(threshold)",
      "injectedMaxRows": 20,
      "rowsLength": 20,
      "totalCount": 60,
      "truncated": true,
      "summaryTruncated": true
    },
    {
      "tool": "compare_exams",
      "injectedMaxRows": 3,
      "argsLimit": 100,
      "rowsLength": 3,
      "totalCount": 55
    },
    {
      "tool": "get_student_trend",
      "injectedMaxRows": 1000,
      "effectiveMaxRows": 100,
      "rowsLength": 30
    }
  ],
  "benchmarkObservedMaxRows": {
    "compareExams": 5,
    "studentTrend": 30,
    "questionAnalysis": 60,
    "allWithin100": true
  }
}
```

## 6. PRD 目标对照与诚实边界

| 编号 | 场景 | PRD 目标原文 | 目标 ms | 实测摘要 | meetsTarget | 结论 |
|---|---|---|---:|---|---|---|
| desktop-cold-start | 桌面冷启动 | 普通目标电脑冷启动建议不超过5秒（从双击到页面可操作） | 5000 | `{"dbLayerReopenP50Ms":261.8,"dbLayerReopenP95Ms":264.1,"dbLayerReopenMaxMs":267.3}` | null（口径不同，不作达标结论） | 口径不同，不作通过结论：本任务实测为 DB/服务层重开连接+foreign_key_check，非 Electron 安装包进程冷启动；打包 E2E 另测。 |
| studentProfile | 学生详情（30考×6科含排名，180条成绩事实） | 已导入数据常规筛选和学生详情目标响应约1秒内 | 1000 | `P50=18.6 / P95=24 / Max=61.2` | true（达标） | P95 对照实测 |
| studentTrend | 学生单科成绩趋势（30考序列） | 已导入数据常规筛选和学生详情目标响应约1秒内 | 1000 | `P50=7.1 / P95=7.5 / Max=7.6` | true（达标） | P95 对照实测 |
| compareExams | 考试对比（第1与第30次考试全班60人×4列） | 已导入数据常规筛选和学生详情目标响应约1秒内 | 1000 | `P50=6.4 / P95=11.5 / Max=12.8` | true（达标） | P95 对照实测 |
| getClassStats | 单次考试6科班级统计 | 已导入数据常规筛选和学生详情目标响应约1秒内 | 1000 | `P50=2.4 / P95=2.7 / Max=6.7` | true（达标） | P95 对照实测 |
| getQuestionAnalysis | 单次考试单学科40小题分析 | 已导入数据常规筛选和学生详情目标响应约1秒内 | 1000 | `P50=7.2 / P95=12.6 / Max=13` | true（达标） | P95 对照实测 |
| directory-import-30s | 已适配的小型标准考试目录导入（约30秒内） | 目标解析/校验/保存约30秒内（人工确认以外） | 30000 | `{"sixSummaryXlsxParseOnlyBatchMedianMs":1003.9,"sixSummaryXlsxParseOnlyBatchP95Ms":1014.1}` | null（口径不同，不作达标结论） | 本任务仅实测 parser-worker 对 6 个汇总表的解析环节耗时，未在本任务测完整目录（含逐题表）解析+校验+事务入库全链路；不作全链路达标结论。 |
| ai-tool-local-query | AI 本地工具查询（不含外部/本地大模型生成耗时） | PRD 未对本地工具查询承诺固定毫秒阈值；要求及时反馈状态，模型生成耗时单列 | — | `{"compareExamsTop5P95Ms":9.2,"studentTrendP95Ms":22.9,"questionAnalysisThresholdP95Ms":13}` | null（口径不同，不作达标结论） | 全部本地工具查询 P95 均远低于 1 秒参考线（详见 benchmarks 实测值），模型规划/生成耗时不在本地服务测量内。 |

## 7. 备份、解析 Worker 与内存（完整结构化数据，不截断）

### 7.1 内存变化

| 阶段 | RSS (MB) | heapUsed (MB) | heapTotal (MB) | external (MB) |
|---|---:|---:|---:|---:|
| afterSeedBeforeBenchmarks | 122.45 | 25.86 | 55.45 | 3.93 |
| beforeBackup | 229.25 | 89.4 | 147.7 | 3.92 |
| afterBenchmarks | 250.05 | 35.64 | 45.7 | 3.99 |

#### 7.2 备份与预检完整数据

<details><summary>展开完整 JSON</summary>

```json
{
  "sampleCount": 5,
  "sampleSizeNote": "备份为重型 I/O 与多次全库 integrity_check 操作，createStudyBackup 每次内部已含全量 ZIP 读回、SHA-256 与解压库 integrity_check/foreign_key_check，故采样 N=5 而非 30~50",
  "originalDbFileBytesBeforeBackup": 148811776,
  "originalDbFileMiB": 141.92,
  "referencedObjectFilesPacked": 180,
  "referencedObjectBytesTotal": 438432,
  "averageBackupBytes": 16964422,
  "averageBackupMiB": 16.18,
  "averageCompressionRatio": 8.772,
  "averageSizeReductionPercent": 88.6,
  "rssBeforeBackupMiB": 229.25,
  "maxPeakRssDuringCreateMiB": 658.09,
  "maxPeakRssDuringPreviewMiB": 676.07,
  "peakRssIncreaseOverBeforeBackupMiB": 428.84,
  "options": {
    "includeConversations": false,
    "includeReports": false,
    "encrypted": false
  },
  "createStats": {
    "n": 5,
    "minMs": 6772.4,
    "meanMs": 6783.1,
    "medianMs": 6776.3,
    "p50Ms": 6776.3,
    "p95Ms": 6799.6,
    "maxMs": 6801.9,
    "p50Micros": 6776300,
    "p95Micros": 6799620,
    "samplesMs": [
      6790.5,
      6776.3,
      6774.5,
      6801.9,
      6772.4
    ]
  },
  "onlineSnapshotStats": {
    "n": 5,
    "minMs": 452.5,
    "meanMs": 470.7,
    "medianMs": 470.9,
    "p50Ms": 470.9,
    "p95Ms": 480.2,
    "maxMs": 480.4,
    "p50Micros": 470900,
    "p95Micros": 480220,
    "samplesMs": [
      452.5,
      470.2,
      470.9,
      479.5,
      480.4
    ]
  },
  "previewStats": {
    "n": 5,
    "minMs": 1823.6,
    "meanMs": 1864.9,
    "medianMs": 1840.5,
    "p50Ms": 1840.5,
    "p95Ms": 1930.3,
    "maxMs": 1940.7,
    "p50Micros": 1840500,
    "p95Micros": 1930300,
    "samplesMs": [
      1840.5,
      1823.6,
      1831.2,
      1888.7,
      1940.7
    ]
  },
  "allVerified": true,
  "allPreviewHashesAndCountsVerified": true,
  "allUnpackedRowCountsVerified": true,
  "sampleManifestCoverageCounts": {
    "students": 60,
    "classes": 1,
    "subjects": 6,
    "exams": 30,
    "examSubjects": 180,
    "participants": 1800,
    "scoreMetrics": 180,
    "scoreFacts": 10800,
    "rankFacts": 21600,
    "rules": 0,
    "importBatches": 180,
    "importFiles": 180,
    "files": 180,
    "examAttachments": 0,
    "sourceRefs": 7380,
    "followups": 0,
    "followupEntries": 0,
    "reports": 0
  },
  "runs": [
    {
      "run": 1,
      "createMs": 6790.5,
      "onlineSnapshotMs": 452.5,
      "createNonSnapshotMs": 6338,
      "peakRssMiBDuringCreate": 642.85,
      "previewPeakRssMiB": 661.08,
      "previewMs": 1840.5,
      "backupSizeBytes": 16964421,
      "backupSizeMiB": 16.18,
      "compressionRatioVsOriginalDb": 8.772,
      "sizeReductionPercent": 88.6,
      "sha256Verified": true,
      "internalFullReadbackVerified": true,
      "unpackedQuestionScoreRows": 432000,
      "unpackedQuestionRows": 7200,
      "previewIsoDirRemovedAfterRun": true,
      "zipEntryEstimate": 183
    },
    {
      "run": 2,
      "createMs": 6776.3,
      "onlineSnapshotMs": 470.2,
      "createNonSnapshotMs": 6306.2,
      "peakRssMiBDuringCreate": 654.78,
      "previewPeakRssMiB": 672.88,
      "previewMs": 1823.6,
      "backupSizeBytes": 16964420,
      "backupSizeMiB": 16.18,
      "compressionRatioVsOriginalDb": 8.772,
      "sizeReductionPercent": 88.6,
      "sha256Verified": true,
      "internalFullReadbackVerified": true,
      "unpackedQuestionScoreRows": 432000,
      "unpackedQuestionRows": 7200,
      "previewIsoDirRemovedAfterRun": true,
      "zipEntryEstimate": 183
    },
    {
      "run": 3,
      "createMs": 6774.5,
      "onlineSnapshotMs": 470.9,
      "createNonSnapshotMs": 6303.7,
      "peakRssMiBDuringCreate": 658.09,
      "previewPeakRssMiB": 676.07,
      "previewMs": 1831.2,
      "backupSizeBytes": 16964422,
      "backupSizeMiB": 16.18,
      "compressionRatioVsOriginalDb": 8.772,
      "sizeReductionPercent": 88.6,
      "sha256Verified": true,
      "internalFullReadbackVerified": true,
      "unpackedQuestionScoreRows": 432000,
      "unpackedQuestionRows": 7200,
      "previewIsoDirRemovedAfterRun": true,
      "zipEntryEstimate": 183
    },
    {
      "run": 4,
      "createMs": 6801.9,
      "onlineSnapshotMs": 479.5,
      "createNonSnapshotMs": 6322.4,
      "peakRssMiBDuringCreate": 642.8,
      "previewPeakRssMiB": 661.31,
      "previewMs": 1888.7,
      "backupSizeBytes": 16964422,
      "backupSizeMiB": 16.18,
      "compressionRatioVsOriginalDb": 8.772,
      "sizeReductionPercent": 88.6,
      "sha256Verified": true,
      "internalFullReadbackVerified": true,
      "unpackedQuestionScoreRows": 432000,
      "unpackedQuestionRows": 7200,
      "previewIsoDirRemovedAfterRun": true,
      "zipEntryEstimate": 183
    },
    {
      "run": 5,
      "createMs": 6772.4,
      "onlineSnapshotMs": 480.4,
      "createNonSnapshotMs": 6292.1,
      "peakRssMiBDuringCreate": 657.64,
      "previewPeakRssMiB": 675.61,
      "previewMs": 1940.7,
      "backupSizeBytes": 16964423,
      "backupSizeMiB": 16.18,
      "compressionRatioVsOriginalDb": 8.772,
      "sizeReductionPercent": 88.6,
      "sha256Verified": true,
      "internalFullReadbackVerified": true,
      "unpackedQuestionScoreRows": 432000,
      "unpackedQuestionRows": 7200,
      "previewIsoDirRemovedAfterRun": true,
      "zipEntryEstimate": 183
    }
  ]
}
```

</details>

#### 7.3 parser-worker 解析完整数据

<details><summary>展开完整 JSON</summary>

```json
{
  "available": true,
  "bundleRelativePath": ".vite/build/parser-worker.js",
  "client": "ThreadParserClient（每次 call 内部新建独立 parser-worker 线程、完成后 terminate，且 client 队列串行执行）",
  "fileCount": 6,
  "studentsPerFile": 60,
  "columnsPerFile": 24,
  "totalXlsxBytes": 384237,
  "totalXlsxMiB": 0.37,
  "adapterId": "exam.summary.v1",
  "scoresRowsPerFile": 900,
  "singleFileParse": {
    "n": 30,
    "minMs": 165.2,
    "meanMs": 169,
    "medianMs": 168.6,
    "p50Ms": 168.6,
    "p95Ms": 173.6,
    "maxMs": 174.2,
    "p50Micros": 168560,
    "p95Micros": 173646,
    "samplesMs": [
      169.3,
      167.9,
      170.5,
      168.5,
      166.3,
      166.6,
      169.5,
      168.9,
      171.7,
      167.1,
      166,
      168.9,
      166.3,
      172.2,
      172.9,
      170.9,
      173.9,
      173.4,
      172.3,
      168.7,
      167.4,
      169.5,
      165.2,
      174.2,
      166.9,
      168.2,
      166,
      167,
      165.4,
      168.1
    ],
    "perFileSamplesMs": {
      "scale-summary-1.xlsx": [
        169.3,
        169.5,
        166.3,
        172.3,
        166.9
      ],
      "scale-summary-2.xlsx": [
        167.9,
        168.9,
        172.2,
        168.7,
        168.2
      ],
      "scale-summary-3.xlsx": [
        170.5,
        171.7,
        172.9,
        167.4,
        166
      ],
      "scale-summary-4.xlsx": [
        168.5,
        167.1,
        170.9,
        169.5,
        167
      ],
      "scale-summary-5.xlsx": [
        166.3,
        166,
        173.9,
        165.2,
        165.4
      ],
      "scale-summary-6.xlsx": [
        166.6,
        168.9,
        173.4,
        174.2,
        168.1
      ]
    }
  },
  "sixFileDirectoryParseOnlyBatch": {
    "n": 5,
    "minMs": 1001.1,
    "meanMs": 1006.2,
    "medianMs": 1003.9,
    "p50Ms": 1003.9,
    "p95Ms": 1014.1,
    "maxMs": 1015.3,
    "p50Micros": 1003892,
    "p95Micros": 1014090,
    "samplesMs": [
      1015.3,
      1009.1,
      1003.9,
      1001.4,
      1001.1
    ],
    "filesPerBatch": 6,
    "totalStudentRowsPerBatch": 360,
    "averageFilesPerSecond": 5.96,
    "prdDirectoryImportTargetMs": 30000,
    "meetsPrdFullDirectoryImportTarget": null,
    "prdComparisonNote": "仅测量 6 个已适配 summary 格式 .xlsx 的 parser-worker 读取+探测+适配解析串行吞吐，不含目录扫描、逐题文件适配/映射确认、业务校验、去重与事务提交入库；不能据此宣称完整目录导入 PRD 30s 全链路通过或失败，但可作为解析环节子预算参照。"
  },
  "scopeCaveat": "真实 .xlsx 端到端导入链路（目录发现、解析、字段映射、校验、提交 SQLite 的 432k 级逐题数据）在端到端集成测试中另行测量。"
}
```

</details>

#### 7.4 清理与环境收尾数据

<details><summary>展开完整 JSON</summary>

```json
{
  "previewIsoDirsTracked": 5,
  "previewIsoDirsRemoved": 5,
  "leftoverPreviewIsoDirs": [],
  "temporaryRootPath": "C:\\Users\\ADMINI~1\\AppData\\Local\\Temp\\st-scale-bench-CAZ7WO",
  "temporaryRootRemoved": true,
  "temporaryRootCleanupAttempts": 1,
  "environmentCpuBusyPercentAtEnd": 5.7
}
```

</details>
