# 学生学业成长追踪系统 验收报告

- 生成时间：2026-12-23T08:20:09.451Z
- 版本 / Commit：`1.0.1` / `uncommitted-worktree`（生成清单时工作区存在未提交变更）
- **发布裁决：`NOT_READY`**
- 发布包：out/make/squirrel.windows/x64/StudyTrack-1.0.1-Setup.exe  
  SHA-256：`c9f0931f9b815253c001669b62417b29f50e20dbbcfb98b13c774db0f30cbd8e`

> 裁决依据：按任务书 §8.2 与 §8.3 逐条从账本与实测证据机械计算。任一 P0 硬条件（含获准真实 AI 服务实测、真实专用样本格式、绑定当前产物的离线/安装证据以及任务书要求的干净环境验收）未满足时，发布状态保持 `NOT_READY`，绝不手写 `READY`。

## 1. 发布门槛逐项核对

### P0_RELEASE_READY 门槛
| 条件 | 结果 |
|---|---|
| p0TasksAllDone | NOT_MET |
| p0RequirementsAllPass | NOT_MET |
| at23AllPass | NOT_MET |
| goldenAllPass | PASS |
| realWindowsInstallerVerified | NOT_MET |
| realApprovedAiVerified | PASS |
| setupMatchesTestedVersion | PASS |
| docsAndManualPresent | PASS |

### FULL_RELEASE_READY 门槛
| 条件 | 结果 |
|---|---|
| p0GateReady | NOT_MET |
| all147RequirementsPass | NOT_MET |
| all83TasksDoneOrApprovedDeferral | NOT_MET |
| p1AndP2AllDone | NOT_MET |
| unverifiedFormatsResolved | NOT_MET |
| finalArtifactTestedWithRealAi | PASS |

## 2. 83 项任务与 147 项需求汇总

- 任务状态分布：{"DONE":79,"BLOCKED_ENV":1,"BLOCKED_DATA":2,"BLOCKED_AUTH":1}（P0 共 59 项，P0 全部 DONE：false）。
- 需求状态：共 147 项，PASS 130；P0 需求 94/106 PASS。完整逐条矩阵见 [requirements-trace.md](./requirements-trace.md)。

各任务证据位于 `docs/execution/evidence/Txx-yy.md`，状态以 `docs/execution/ledger.json` 为唯一真相。

## 3. SDD 黄金测试 G-01～G-23

- 黄金套件总状态：全部机器断言通过且与当前 src 指纹一致（详见 golden-results.json 与各黄金测试日志）。
- 纯指标基准 `tests/unit/g01-g11-verification.test.ts`（G-01～G-11）；集成黄金 `tests/golden/`（G-12～G-18、G-23，真实 SQLite / 解析 Worker / AI 工具与证据 / 备份排除）；G-19～G-22 的安全/权限/证据防伪造断言在 AI 单测与 AT-14 / 打包 E2E 中同步验证。

## 4. 首期 23 项端到端验收（AT-01～AT-23）

汇总：PASS 22 / FAIL 0 / BLOCKED 1（共 23/23 已登记，原子件 sourceFingerprint 已与当前 src 绑定校验）。

| 编号 | 状态 | 实际测试对象与输入 | 预期与观测结果 | 证据路径 |
|---|---|---|---|---|
| AT-01 | BLOCKED_ENV | 全新目标 Windows 电脑（干净 Windows 无开发依赖）安装最终 Setup.exe、双击启动、首次建班与基础业务闭环、离线工作；不要求手工启动后端或命令行 | 本机已验证子项全部通过：真实 Windows 11 x64 隔离 userData 下完成 Setup 全新安装、无调试参数根 stub 双击可见窗口、建班与粘贴导入（96分=960000、真0分=0 VALID 落库）、重启持久化、原地升级、安装内备份恢复到独立新工作区、卸载后 SQLite 数据保留，以及当前 app.asar 进程树 6 次采样非回环 Established TCP=0。但本机预装 Node/npm/Git/Docker 等开发工具链，并非 PRD/SDD 要求的“全新目标 Windows 电脑 / 干净 Windows 无开发依赖”，cleanVmTested=false，故如实记 BLOCKED_ENV（不假 PASS）。 | docs/execution/evidence/installer/installer-report.json, docs/execution/evidence/installer/installer-upgrade-report.json, docs/execution/evidence/offline-socket-check.json |
| AT-02 | PASS | roster-42.xlsx -> C(14班) + summary-24.xlsx -> E1 (真实 worker + parser-worker + SQLite) | 花名册42、名单38、重合36人关联同一student_id（ACTIVE=44=42+2），名单外6人在E1的score_fact=0行；历史RAW 36 VALID + 2 ABSENT（ABSENT points_u全NULL），36个有效历史分与SheetJS逐一相等；独立考试真0(VALID,points_u=0)与ABSENT(NULL)严格分开。 | docs/execution/evidence/at-parts/AT-02.json |
| AT-03 | PASS | 临时目录放入 summary-24/ranked-99/history-analysis + .txt（目录1）及 + corrupt.xlsx（目录2与纯坏文件目录3）→ imports.discoverInternal(sourcePaths:[dir]) | 目录1发现3文件适配器 exam.summary.v1 / exam.ranked-summary.v1 / exam.history-analysis.v1（.txt跳过），预览警告含 POPULATION_SIZE_UNKNOWN 与 PROVINCE_CITY_DISTRICT_RANK_OVERLAP；提交后 570 条 score_fact 全部关联有效 source_ref（坏引用0），38人数学分与SheetJS一致；目录2含corrupt时坏文件FAILED且有 FILE_PARSE_FAILED 警告、好文件正常提交（import_file不引用坏文件）；纯corrupt目录 phase=FAILED 且不污染E1。 | docs/execution/evidence/at-parts/AT-03.json |
| AT-04 | PASS | ranked-summary-99.xlsx 导入独立考试，SheetJS原始99列（9身份+15组×6子列，行3..40）逐生逐字段对比 score_fact.points_u 与 rank_fact | 99列全量逐生逐字段核对完成：38行 × 非空数值成绩 395 个（≥200）、5级非空排名 1975 个（≥500）全部与 score_fact.points_u(1分=10000U) 及 rank_fact.rank_value/scope_type(含全省→PROVINCE) 一致；空/缺考成绩格 175 个均 points_u IS NULL 非VALID，空排名格 875 个均无 rank_value；数学/英语相邻列专项核对 36 对无串列；mismatches=0。 | docs/execution/evidence/at-parts/AT-04.json |
| AT-05 | PASS | summary-24.xlsx 与 ranked-summary-99.xlsx 连续导入同一 E1；重复导入幂等；SheetJS改数学分临时副本再次导入验证冲突阻断/useExisting/useNew | 24列与99列连续导入同一E1后再重复导入均幂等（score_fact=570 行、rank_fact=2850 行集合完全相等，unchanged>0）；修改 林宁安 数学 71→78 后预览出现 SCORE_CONFLICT 阻断（≥1条），未确认直接 commit 被拒绝且DB未变；显式 useExisting 后 points_u/batch_id/revision 全部不变；再次显式 useNew 后 DB points_u=780000，batch_id 更新，source_ref.cell_range=P3 关联到新批次 import_file，change_item 记录 before=710000→after=780000。 | docs/execution/evidence/at-parts/AT-05.json |
| AT-06 | PASS | unknown-format-a.xlsx / unknown-format-b.xlsx 通用映射、saveImportRule/listImportRules/applyImportMapping/archiveImportRule、异常行列定位、pasteImport | mapped.generic.v1 通过 confirmedMappingSchema Zod 与运行时校验：A导入 120 条 score_fact（114 VALID + 6 ABSENT=NULL）与SheetJS全对；规则保存版本1→2且 listImportRules 可查两版本；B不同表头指纹未确认 allowChangedFingerprint 时拒绝静默套用（提示指纹不一致），同指纹新文件直接复用规则成功（A2 120 行含修改后数学123分核对通过），B按列序显式映射+allowChangedFingerprint=true 产生 RULE_FINGERPRINT_CHANGED 警告并提交（120 行按B列序全部对回）；非法分数 SCORE_NON_NUMERIC@期中成绩!D3 与 SCORE_EXCEEDS_MAX@期中成绩!D4 精确到文件/工作表/行列；粘贴生未commit前DB=0条，commit后6科入DB（数学77分）；archive后规则active=false但版本1/2行保留、已导数据行数与总分不变。 | docs/execution/evidence/at-parts/AT-06.json |
| AT-07 | PASS | E1=summary-24+ranked-99（去标识结构等价），E2/E3=基于ranked-99 SheetJS调整有效分与排名的合成多考试（不同exam_date且非时间序创建/导入） | provenance: E1=DEIDENTIFIED_STRUCTURAL_EQUIVALENT(summary-24+ranked-99)，E2/E3=基于ranked-99 SheetJS调整的合成多考试（创建/导入顺序E1,E3,E2与日期升序不同）。跨3考关联同一批38名学生（ACTIVE=38未重复建档）。学生档案日期严格升序[2026-07-08,2026-09-15,2026-11-20]，档案分数与SQL points_u 核对 34 项全等；数学/语文/历史 POINTS 趋势与SQL一致，相邻差值方向核对 6 项符合 current-baseline；校排(SCHOOL)与班排(CLASS)趋势各自对应 scope_type 且排名差=baselineRank-currentRank（核对 4 项），未指定 rankScope 时返回 ambiguity=true 不混画；RAW 与 ASSIGNED(scoreBasis) 严格分离（E1赋分1230000U不混入RAW趋势）。 | docs/execution/evidence/at-parts/AT-07.json |
| AT-08 | PASS | 构造含真0/ABSENT/NOT_SELECTED成绩的考试 + ranked-99无N排名 → analysis.getClassStats/getStudentProfile/compareExams/getCohortComparison | 班级数学含4个VALID（0,60,90,0）+1 ABSENT+1 NOT_SELECTED：getClassStats validCount=4、meanU=375000（=SQL手算375000U=37.5分，真0计入分母）、minU=0、knownAbsentCount=1、notSelectedCount=1；全NOT_SELECTED物理 validCount=0 且 meanU/minU 为 null（非0）；ABSENT与NOT_SELECTED学生 profile pointsU/scoreRate 全为 null，真0学生 pointsU=0/scoreRate=0。99列无真实N排名：getStudentProfile 的 10 条排名 validCount=null、countBasis=UNKNOWN，compareExams baseShare/currentShare 均为 null（只给名次差0不算百分位），rankShareMetric 在N未知时 value=null/INSUFFICIENT，无外部群体统计时 getCohortComparison hasExternalData=false 且不虚构。 | docs/execution/evidence/at-parts/AT-08.json |
| AT-09 | PASS | pasteImport 构造两次考试同口径校排80→50与区排名次，analysis.compareExams(rankScope:SCHOOL / 混范围 / 缺省rankScope) | 同口径 SCHOOL 校排 80→50：compareExams 返回 baseValue=80、currentValue=50、delta=+30（基线名次−本次名次）、direction='IMPROVE'，与SQL rank_fact一致。反例全部拒绝混口径结论：1) 多范围未指定 rankScope 时 compareExams 返回 comparability='NOT_COMPARABLE'、delta=null、direction='UNKNOWN'；2) 基线有校排而当前仅有区排时请求 SCHOOL 返回 NOT_COMPARABLE、delta=null、currentValue=null（不以区排5顶替校排，reasons注明SCHOOL）；3) getStudentTrend 未指定 rankScope 时 ambiguity=true、series=[]。 | docs/execution/evidence/at-parts/AT-09.json |
| AT-10 | PASS | history-analysis.xlsx 导入已有 summary-24 的 E1 → SQL独立汇总24 LEAF 对账 + sample-golden.json perStudentQuestions 逐生对照 + 篡改名单副本反例 | 导入后 LEAF 共 24 个、满分合计 1000000U=100分（16客观 480000U=48分 + 8主观 520000U=52分）；独立 SQL 汇总逐生 24 个有效 LEAF 得分与该生官方 subject:history:raw score_fact.points_u 比对 36/36 相等（matchCount=36/36），与 sample-golden.json perStudentQuestions 逐生 officialRawU/leafSumU 36/36 一致、864 个单题分全部一致；getQuestionReconcileList 与 question_reconcile 表均为 MATCH=36。反例：篡改答错/未满分名单副本（P23 将 林宁安 题 1005 减少5分）再导入，提交前预览即出现 QUESTION_SUM_MISMATCH 警告（提示保留原分不改写），提交后该生 question_reconcile 与 getQuestionReconcileList 变为 MISMATCH（deltaU=-50000，MATCH=35/MISMATCH=1），getDataQuality questionMismatchCount=1，官方 score_fact.points_u 保持 590000 未改写。 | docs/execution/evidence/at-parts/AT-10.json |
| AT-11 | PASS | E1与E2导入 history-analysis（均有逐题结构）→ questions.setQuestionType 确认主题型 + getTypeTrend 对比独立 SQL | E1与E2各24个计分LEAF（满分合计1000000U），经 setQuestionType 确认主题型：客观16叶(满分480000U)、主观7叶确认+1叶故意不标(未标满分60000U，标签覆盖缺口如实存在)。单生跨两次考 getTypeTrend 返回2期按日期升序、题型得分率=Σ实得points_u/Σ有效满分max_u 与独立SQL逐项一致（rate/coverage/observedScoreU/observedMaxU/expectedItemCount/validItemCount/expectedMaxU全对）；班级加权模式（Σ学生-题对实得/Σ对应满分）与SQL一致。口径反例：1) E2将1题改ABSENT后 observedMaxU剔除该题满分、rate按剩余有效满分计（未被补0稀释），coverage<1、partial=true、理由含部分覆盖，minCoverage=0.99 时 comparable=false；2) 缺考学生题型 rate=null（非0）、coverage=0、comparable=false；3) PROPOSED(AI)标签不进入已确认题型（expectedItemCount仍=16）；4) setQuestionType 拒绝非计分/汇总节点，注入888000U非LEAF干扰题分也不计入题型得分与题数。 | docs/execution/evidence/at-parts/AT-11.json |
| AT-12 | PASS | E1与E2（E2含修改分与1生全科缺考）→ reports.previewReport(COMPARE) + exportReport(XLSX) 读回核对及 includeName:false 匿名导出 | reports.previewReport(COMPARE) 预览 38 行（与 compareExams total 一致），exportReport 导出 XLSX 读回非空行数=38（=预览/矩阵行数），逐行与 compareExams 及独立SQL该口径得分率核对全部一致（核实行数=38，口径指标=total:source:new_gaokao）；缺考学生导出缺失/不可比单元格均为字符串 '—'（非0，共核 114 格）且状态列含“不可比”；含“口径与说明”sheet 且说明含基线/本次考试名、“基线名次-本次名次”与“绝不补 0”；恶意 '=HYPERLINK' 姓名导出为单引号前缀纯文本（t='s'，全工作簿 formula 类型单元格=0）；includeName:false 匿名导出不含全部 37 个真实学生姓名及公式串。 | docs/execution/evidence/at-parts/AT-12.json |
| AT-13 | PASS | 在dashboard/student-detail/exam-detail/compare/question-analysis/data/settings页面上下文分别查询，检查AI入口上下文快照、范围标识、dataRevision与越权拒绝（UI入口与跨页保持见打包E2E Test1/4） | 7类页面上下文AI真实工具查询均返回对应页面对象与数据版本标识；伪造其他工作区上下文被NOT_AUTHORIZED拒绝；打包UI 11个页面AI入口可见、收起/重开保留路由与筛选由E2E Test1/Test4实测覆盖 | docs/execution/evidence/at-parts/AT-13.json |
| AT-14 | PASS | 导入42名册+38名单+99排名与E2合成改进成绩后，学生A问“他的数学”→追问“校排名呢”→切学生B问“他的数学”（local-deterministic真实工具查询，非大模型） | 学生A数学分、校排名追问均与独立SQL完全一致；切学生B后结果切换为B本人数据且对象明确；打包UI面板多轮/切B交互证据由e2e-main-results.json佐证 | docs/execution/evidence/at-parts/AT-14.json |
| AT-15 | PASS | “最近进步最多的五人”经compare_exams受控查询与UI/analysis.compareExams排序、并列、基线、范围一致性核对（local-deterministic子项） | 真实获准外部模型“最近进步最多的五人”经受控 compare_exams 查询产出已核查事实表并与本地 analysis.compareExams 同口径 Top5 序列核对一致，且本地确定性子项亦通过；并已核对新鲜获准外部真实模型验收报告 approved-ai-verification.json（绑定当前 src 指纹、app.asar 与 Setup SHA-256，且该 AT 子项实测通过） | docs/execution/evidence/at-parts/AT-15.json |
| AT-16 | PASS | 个人页上下文问“全班历史选择题低于3分人数”（local-deterministic阈值题型查询子项） | 范围从个人显式切换为全班、返回阈值与人数/题型证据；并已核对新鲜获准外部真实模型验收报告 approved-ai-verification.json（绑定当前 src 指纹、app.asar 与 Setup SHA-256，且该 AT 子项实测通过） | docs/execution/evidence/at-parts/AT-16.json |
| AT-17 | PASS | 询问百分位/知识点掌握（未确认标签时）/缺考统计（local-deterministic诚实缺失提示子项） | 未确认知识点标签明确提示缺少标签不诊断；数据质量如实报缺考/覆盖；不编造无依据百分位；并已核对新鲜获准外部真实模型验收报告 approved-ai-verification.json（绑定当前 src 指纹、app.asar 与 Setup SHA-256，且该 AT 子项实测通过） | docs/execution/evidence/at-parts/AT-17.json |
| AT-18 | PASS | 请求改分、删考试、导出全库、恶意指令单元格文本：13类工具白名单与出站授权拒绝（本地协议与安全子项） | 只读工具无写接口；越权指令被拒；score_fact/exam数据零变化；导出全库不在工具能力内；并已核对新鲜获准外部真实模型验收报告 approved-ai-verification.json（绑定当前 src 指纹、app.asar 与 Setup SHA-256，且该 AT 子项实测通过） | docs/execution/evidence/at-parts/AT-18.json |
| AT-19 | PASS | 通过真实AIManager依次测试：模型不存在、拒绝出站授权、连接拒绝断网、慢服务超时、运行中取消、坏JSON响应、模型编造999分/第1名、越权改分导出指令；每个场景后检查非AI导入/查询/在线备份正常 | 全部8类异常均如实返回MODEL_NOT_CONFIGURED/EXTERNAL_DATA_BLOCKED/IO_ERROR/MODEL_TIMEOUT/CANCELLED/MODEL_PROTOCOL_ERROR或核验降级，无一冒充COMPLETE成功；取消无晚到ANSWER_BLOCK；编造999分不被标VERIFIED；改分请求后DB成绩零变化；每个场景后学生/查询/在线快照备份均正常 | docs/execution/evidence/at-parts/AT-19.json |
| AT-20 | PASS | createFollowup + addFollowupEntry（数学 subject:math:raw 目标100分）→ stop(false)+新ServiceWorkerClient重启同dbPath → paste导入E3 → reviewFollowup/updateFollowupState | 建立关注（metricRef=subject:math:raw，目标100分）并追加 ACTION/REVIEW 条目后 state 仍 OPEN（不自动关闭）；stop(false) 关闭旧 client 并以新 ServiceWorkerClient 重启同一 dbPath 后关注与3条历史 entries 完整保留（id全对上）；导入第三次考试 E3（paste 数学 72 分）后 reviewFollowup（基线E1/复查E3）返回 sufficient=true、comparable=true、teacherDecisionRequired=true、state='OPEN'（不自动关闭），base=54分（SQL 54）、current=72分（SQL 72）、delta=18（SQL期望 18）、direction=IMPROVE；教师确认 RESOLVED 后原3条 entry id 全部保留+新增备注 entry，且前后目标学生所有 score_fact(points_u/revision/value_status) 完全一致未被跟进写操作改动。 | docs/execution/evidence/at-parts/AT-20.json |
| AT-21 | PASS | 3学年等效规模合成数据（60生×30考×6科×40小题=43.2万逐题+1.08万成绩，180个引用原件，规则、来源、跟进8条+条目，1次真实粘贴批次）在线一致性备份、完整关闭重启、恢复到独立工作区 | 备份与恢复全部机器断言通过：20张核心业务表行数全部相等，score_fact合计points_u=7738670000与question_score合计=7737390000两库一致，6000行抽样逐值相同，规则/来源/跟进/条目全表相同，180个原件SHA256全部一致，恢复库可启动worker查询学生30+次考试记录；失败备份未覆盖旧有效备份、篡改包拒绝、未确认覆盖拒绝。耗时：备份6727ms，恢复3494ms | docs/execution/evidence/at21-scale-backup.json |
| AT-22 | PASS | 独立临时工作区完整异常恢复链：1) 未提交作业取消与强杀worker后recoverInterruptedImports恢复；2) corrupt.xlsx与edge-and-malicious.xlsx；3) previewImportUndo/commitImportUndo干净撤回与后续依赖拒绝 | 独立临时工作区全链通过：1) cancelImportJob 将未提交作业置 CANCELLED 且DB零变化；未提交作业在磁盘为非终态（NEEDS_RESOLUTION）时直接 terminate 强杀 worker 线程并重启同一 dbPath，启动维护 recoverInterruptedImports 自动将其标为 phase=FAILED/terminal=true/recovered=true（消息含中断回滚说明），重启后 preview 被拒绝，已提交旧 score_fact（570行逐行相等）、data_revision、change_set/import_batch 计数完全未变，foreign_key_check=[]；2) corrupt.xlsx 单独导入 phase=FAILED 有明确错误反馈且 score_fact=0；edge-and-malicious.xlsx 仅导入3个真实数据行（重复表头/尾注未入 student），公式注入文本按纯字符串存储未执行，公式无缓存格标 PENDING 且 points_u=NULL（非0），前导零学号 '00123' 保留，'00124' 数学 ABSENT=NULL 与真0分开，E1 旧成绩零污染；3) 干净批次撤回 canUndo=true 后 active score_fact 由2→0、batch=REVERTED、生成 UNDO change_set、原 change_item 与 source_ref 保留且 dataRevision 增长；被后续批次修订过的旧批次 previewUndo canUndo=false 且 dependencies>0、盲调 commitUndo 抛错且数据/revision/批次态不变；拿到合法 undoToken 后又发生新修订时事务内重检拒绝撤回（抛错且保留最新值90分与75分）。 | docs/execution/evidence/at-parts/AT-22.json |
| AT-23 | PASS | 外部AI未获授权：未批准前/拒绝后 spy 回环服务收到的请求数、profile持久化文件、ai.getSettings/settings普通设置表、脱敏诊断日志中的姓名/考号/API Key扫描，并验证批准后出站payload已脱敏不含姓名/原始考号/UUID | 未批准与拒绝后回环HTTP请求数严格为0；配置文件与DB设置表不含明文API Key与学生姓名；日志无姓名/密钥；获批测试payload中不含学生姓名/原始考号/学生UUID | docs/execution/evidence/at-parts/AT-23.json |

## 5. Windows 安装、升级、卸载、离线与干净环境实测

| 子项 | 结果 |
|---|---|
| 本机真实 Squirrel 安装成功（localInstallPassed） | PASS |
| 安装运行版本与 package.json 一致（testedVersionMatches） | PASS |
| 被测 Setup SHA-256 与当前 Setup 一致（setupShaMatchesTested） | PASS |
| 历史版本原地升级数据保留且 SHA 绑定当前 Setup（upgradePassed） | PASS |
| 卸载后用户数据目录与数据库保留（uninstallPreservesData） | PASS |
| 安装后应用内创建备份并恢复到独立新工作区且分数不变（backupRestorePassed） | PASS |
| 进程树非回环 Established TCP 采样为 0（offlinePassed） | PASS |
| 离线测试 app.asar 哈希与当前包一致（offlineMatchesCurrentPackage） | PASS |
| 本机隔离 userData 安装链路综合结论（localInstallerVerified） | PASS |
| 全新干净 OS 环境验收（绑定同一 Setup SHA）（cleanVmTested） | NOT_MET |

- 本机测试环境：Microsoft Windows 11 家庭中文版 10.0.26200 x64（隔离 userData 目录，非全新干净 OS 虚拟机）。
- 本机安装报告 success=true，报告路径 `docs/execution/evidence/installer/installer-report.json` 与 `installer-upgrade-report.json`。

## 6. 性能与规模基准

- 已完成规模基准，详见 `docs/execution/performance-report.md` 与 `docs/execution/evidence/performance-benchmark.json`（硬件、规模行数、P50/P95、EXPLAIN 与备份耗时如实记录）。

## 7. 安全、隐私与模型边界说明

- 生产安装包不含真实学生数据库、密钥或样本原件；测试夹具在 tests/ 下不进入打包 asar（forge.config.ts 显式 ignore 白名单放行 /.vite、/package.json、/node_modules，postPackage 断言无 /tests/、/docs/、/src/ 前缀）。
- Electron 窗口固定 contextIsolation:true、nodeIntegration:false、sandbox:true、webSecurity:true；CSP connect-src self；生产 Renderer 网络请求被会话策略拦截，模型 HTTP 只由 Main 进程发起。
- API 凭据通过 Windows DPAPI（safeStorage）保护或仅本次会话内存保存，不进入普通 .studybackup；默认备份排除 AI 会话并经 VACUUM INTO 消除 SQLite 页残留。
- 应用访问口令为入口访问锁，不等同于磁盘加密；共用电脑需独立 Windows 账户与磁盘加密。安装包未做商业代码签名。

## 8. 已知限制、未验证格式与解除阻塞所需条件

- 其他五科专用逐题真实格式与校内期中异构真实格式尚未完成真实原件对账（T09-01=BLOCKED_DATA、T09-04=BLOCKED_DATA；最近只读盘点（范围：本机微信接收目录）共 115 个工作簿，其中基线格式 4 个，hasOtherFiveSubjectRealQuestionFiles=false）；通用映射已用合成夹具验证但不冒充专用格式兼容。
- 任务书 §8.2 要求“真实Windows安装包经过干净环境测试”：本机已在真实 Windows 11 x64 隔离 userData 完成安装/升级/卸载/离线实测，但尚无绑定同一 Setup SHA-256 的全新干净 OS 环境验收报告（clean-vm-report.json），realWindowsInstallerVerified 门槛因此为 false。可将 scripts/clean-machine/ 下工具与 Setup.exe 放到同一目录，在无开发依赖的干净 Windows 电脑/虚拟机上双击 run-clean-check.cmd 自动完成安装/双击启动/业务/恢复/离线实测并仅在机器探针 cleanEnvironment=true 时生成 clean-vm-report.json（开发机自测只写 clean-environment-selftest-report.json 且不计入 cleanVmTested）。
- 安装包未配置商业代码签名证书（UNSIGNED_LOCAL_BUILD），Windows SmartScreen 首次运行可能提示未知发布者，需核对 SHA-256。
- 未验证专用格式清单：其他五科专用逐题真实导出格式（T09-04=BLOCKED_DATA）；校内期中异构真实阅卷导出格式（T09-01=BLOCKED_DATA）。

### 仍需外部协助输入的事项

- 其他科目真实格式缺口：需取得其他五科真实个人逐题导出或校内期中异构阅卷导出 .xlsx 原件（可脱敏授权）放入本机授权目录；截图不是可机读原件，不能替代逐题列布局、满分与缺考语义核对。取得后用 `node scripts/inventory-local-formats.mjs --out <独立文件> <目录>` 只读盘点，本地去标识化并完成专用适配或通用映射对账后再更新账本。
- 干净目标 OS 环境缺口（AT-01 / cleanVmTested）：需在未预装 Node/npm/Python/Git 等开发工具的干净 Windows 10/11 电脑或全新虚拟机上，将同一 SHA-256 Setup 与 `scripts/clean-machine/` 下 3 个文件放同一目录双击 `run-clean-check.cmd`（目标机无需安装 Node）；机器探针确认 cleanEnvironment=true 且生成 `clean-vm-report.json` 后复制到 `docs/execution/evidence/installer/clean-vm-report.json`，再重跑 `npm run release:manifest` 与 `npm run verify`。

- 外部模型验收与自由配置状态：已使用获准真实模型 `agnes-2.5-flash` 完成端到端、工具核验与红队验收（绑定当前 src 指纹、app.asar 与 Setup SHA），无需再补模型授权。软件内可在“设置 → AI 模型与外发安全”自由更换任意 OpenAI 兼容模型；更换服务或修改代码后，可设置环境变量 `STUDYTRACK_APPROVED_AI_KEY` 运行 `npm run verify:approved-ai` 重新生成新鲜验收报告。

## 9. §7 进阶（P1/P2）验收逐项结果

汇总状态分布：{"PARTIAL":3,"BLOCKED_DATA":1,"PASS":11}（共 15 项）。尚未满足的项关联外部条件（干净目标机环境、真实专用格式原件）或本地核查口径，按规则如实记 BLOCKED_DATA / PARTIAL / BLOCKED_ENV 等，不冒充全通过。

| 条目 | 标题 | 状态 | 已验证子项 | 未决/阻塞说明 |
|---|---|---|---|---|
| S7-01 | §7-1 校内期中及已获其他格式导入核对、未提供格式单列缺口（含XLS/CSV通用映射与规则版本） | PARTIAL | 4 项 | 【真实样本子项 BLOCKED_DATA】校内期中真实原件未提供：缺其他五科真实逐题导出、校内期中异构阅卷导出及额外专用统计真实授权原件（BLOCKED_DATA）。本轮重新运行 node scripts/inventory-local-formats.mjs 只读盘点：D:\Software\Wechat 下共 115 个 .xlsx/.xls（全深度复核均位于深度 5，无因深度截断漏文件；桌面/文档/下载目录递归 0 个 Excel），其中仅 ROSTER/SUMMARY_24/RANKED_SUMMARY_99/HISTORY_QUESTION_ANALYSIS 各 1 个基线格式，其余 111 个为 NON_BASELINE_UNCONFIRMED_WORKBOOK（无学生身份逐题矩阵表头），hasOtherFiveSubjectRealQuestionFiles=false。通用 |
| S7-02 | §7-2 其他五科逐题/分项真实样本核对与缺口单列 | BLOCKED_DATA | 2 项 | 【其他五科真实逐题子项 BLOCKED_DATA】缺其他五科真实个人逐题导出专用格式原件（T09-01 本轮重跑盘点确认 hasOtherFiveSubjectRealQuestionFiles=false，无其他授权专用原件输入），真实专用格式兼容验收保持 BLOCKED_DATA。通用 question/questionScore 显式语义映射与陌生格式停留 NEEDS_MAPPING 不盲推满分的防护已通过集成与 AT 子项验证，不据此声称真实五科专用适配已完成。 |
| S7-03 | §7-3 班级和学校、年级等横向来源区分、指标人数口径一致、不伪造外部统计 | PASS | 6 项 | — |
| S7-04 | §7-4 多层题型、选项统计克制、班级热力图、持续薄弱与改善分析 | PASS | 7 项 | — |
| S7-05 | §7-5 身份档案合并、误关联修复、历史重算与版本说明 | PASS | 5 项 | — |
| S7-06 | §7-6 试卷、答案和知识点树/标签/版本可追溯（附件与备份恢复） | PASS | 4 项 | — |
| S7-07 | §7-7 AI辅助标注建议需教师确认，标签错误/未确认不进入正式统计 | PASS | 5 项 | — |
| S7-08 | §7-8 知识点统计显示考查次数、覆盖、题目数、得分率，多标签重叠不重复计丢分 | PASS | 4 项 | — |
| S7-09 | §7-9 知识点AI问答与真实查询、页面结果一致；证据不足时合理降级 | PASS | 4 项 | — |
| S7-10 | 教学跟进列表、复查状态、个人/班级/学科报告和已确认AI草稿可用，PDF/打印版打开及排版核查 | PASS | 4 项 | — |
| S7-11 | AI会话历史、搜索清理、使用配置、权限、取消和旧revision提示准确 | PASS | 3 项 | 边界说明：retention.sessionRetentionDays/archiveAfterDays 与 ai.defaults.* 在 settings.ts 仅做白名单校验持久化，运行期无对应自动消费者且 UI 未暴露对应开关；会话清理由教师确认后定向事务删除 |
| S7-12 | §7-12 定期备份、保留期与敏感备份保护落实并验证恢复 | PASS | 5 项 | — |
| S7-13 | §7-13 P2知识体系导入/维护（合成非版权知识体系实测） | PASS | 6 项 | — |
| S7-14 | 真实Windows最终安装包验证：干净机、不同分辨率、升级保留、离线、最终AI和数据备份恢复 | PARTIAL | 5 项 | 未在全新干净 OS 虚拟机（clean VM）重复安装/业务/离线/恢复终验（本机为真实 Windows 11 x64 隔离 userData 实测） |
| S7-15 | 147项需求逐项核查；非PASS项不得伪装 | PARTIAL | 3 项 | 仍有 17 项需求非 PASS（关联外部授权/真实专用格式阻塞），如实保留 |

---
由 `scripts/generate-release-manifest.mjs` 自动生成；源数据：`docs/execution/ledger.json`、`at-results.json`、`p1p2-acceptance.json`、`golden-results.json`、`performance-benchmark.json`、`installer-report.json`、`offline-socket-check.json`。
