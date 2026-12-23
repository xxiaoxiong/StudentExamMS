# 执行进度与交接快照（最新）

> 本文件为最新权威交接快照，已替代此前所有阶段性快照。机器可读任务状态唯一真相为 `docs/execution/ledger.json`。

## 1. 账本、需求、AT 与发布裁决（脚本实测同步）

- **83 项任务分布**：`DONE = 79`、`BLOCKED_ENV = 1`、`BLOCKED_DATA = 2`、`BLOCKED_AUTH = 1`（`TODO/IN_PROGRESS/IMPLEMENTED/FAILED = 0`）。
  - P0 任务 59 项：**`58 DONE + 1 BLOCKED_ENV`**（仅 `T08-03` 因干净目标 OS 环境门槛未满足而 `BLOCKED_ENV`）。
  - 4 项非 DONE 明细：
    - `T08-03`：`BLOCKED_ENV`（模型授权与真实模型验收已完成；剩余硬阻塞为 `cleanVmTested=false` / `AT-01 BLOCKED_ENV` 及由其机械联动的 P0 发布门禁）。
    - `T09-01`、`T09-04`：`BLOCKED_DATA`（缺其他五科真实逐题/校内期中异构导出原件；`resources/` 复核已记录在各自证据与账本 `blocker`）。
    - `T12-02`：`BLOCKED_AUTH`（模型终验授权缺口已补齐；剩余实质为同一最终二进制的干净 OS 安装终验缺口与前置 `T08-03` 未 DONE。保留 `BLOCKED_AUTH` 状态码是因为 `sync-ledger.mjs` 依任务书 §2.4 仅允许 DONE 任务对 `BLOCKED_AUTH`/`BLOCKED_DATA` 前置写入能力范围豁免，下游交付清单任务 `T12-03` 需保留 `DONE` 与对 `T12-02` 的显式 waiver；`blocker` 与证据文件已明确写明剩余实质为干净环境缺口，不以状态码冒充完成）。
- **同步范围**：
  - `TASKS.md` 与 `docs/学生学业成长追踪系统_AI开发实施与验收任务清单_V1.0.md` 由 `npm run sync:tasks` 同源生成且字节完全一致（仅账本 `DONE` 任务勾选 checkbox）。
  - 两份执行副本的 §5 147 项需求矩阵状态列（**`PASS 130 / BLOCKED 17`**）、§6 AT 表「实测状态」列（**`22 PASS / 0 FAIL / 1 BLOCKED`**）、§7 S7 实测状态均与机器证据同步。
  - 83 份 `docs/execution/evidence/Txx-yy.md` 的 `- 状态：` 与账本逐一相等（`npm run verify:tasks` 强制校验通过）。
  - 三份基线原件仅保留在 `docs/baseline/`，SHA-256 校验全部通过（未删改基线）。
- **147 项需求**：`PASS = 130`，`BLOCKED = 17`（P0 需求 **`94/106 PASS`**），全部由 `scripts/sync-ledger.mjs` 从任务状态机械推导。
- **首期 23 项 AT**：**`PASS 22 / FAIL 0 / BLOCKED 1`**（`docs/execution/evidence/at-results.json`）。
  - `AT-15`、`AT-16`、`AT-17`、`AT-18`：全部为 **`PASS`**，经 `isApprovedAiAtPassed` 强制绑定当前 `src` 指纹、当前 `app.asar` SHA-256、当前 Setup SHA-256 且真实模型该项实测 `true`。
  - `AT-01`：**`BLOCKED_ENV`**。本机隔离 `userData` 的安装/根 stub 双击/建班与粘贴（96 分与真 0 分开落库）/重启持久化/1.0.0→1.0.1 原地升级/安装内备份恢复到独立新工作区/卸载数据保留/非回环 TCP=0 子项全部通过且绑定当前 Setup SHA（`details.localVerified=true`），但本机装有开发工具链（`cleanEnvironment=false`、`cleanVmTested=false`），按 PRD/SDD 前置如实记 `BLOCKED_ENV`。
- **§7 进阶 15 项验收**：`PASS 11 / PARTIAL 3 / BLOCKED_DATA 1`（`S7-01`、`S7-14`、`S7-15` 为 PARTIAL，`S7-02` 为 BLOCKED_DATA）。
- **阶段门禁 G00~G12**（`docs/execution/gates/G00.md`~`G12.md` 机械生成，零豁免）：
  - 链式 **`PASS`**：**`G00、G01、G02、G03、G04、G05、G06`**（`G06` AI 首期真实业务能力门禁通过：阶段 10 项任务全 DONE、真实获准模型证据新鲜有效、AT-13~19/23 全 PASS）。
  - 链式 `NOT_PASSED`：自 `G07` 起（`G07` 自身因 `AT-01=BLOCKED_ENV` 未满足；后续门禁受链式与 P0/P1 外部条件约束）。

### 发布裁决：`NOT_READY`
由 `scripts/generate-release-manifest.mjs`（纯函数 `computeReleaseManifest`）机械计算，输出于 `docs/execution/release-manifest.json` 与 `docs/execution/acceptance-report.md`：
- 8 项 `p0GateChecks`：**4 项 true / 4 项 false**。
  - true：`goldenAllPass`、`setupMatchesTestedVersion`、`docsAndManualPresent`、**`realApprovedAiVerified`**（`approved-ai-verification.json` 新鲜且全套真实模型实测通过）。
  - false：`p0TasksAllDone`、`p0RequirementsAllPass`、`at23AllPass`（22/23，仅差 AT-01）、`realWindowsInstallerVerified`（`localInstallerVerified=true` 但 `cleanVmTested=false`）。
- `fullGateChecks.finalArtifactTestedWithRealAi = true`；`releaseStatus` 保持 **`NOT_READY`**。

## 2. 最终安装包与字节级一致性锚定

- 安装包：`out/make/squirrel.windows/x64/StudyTrack-1.0.1-Setup.exe`（版本 `1.0.1`，未签名内部构建 `UNSIGNED_LOCAL_BUILD`）。
- Setup SHA-256：`c9f0931f9b815253c001669b62417b29f50e20dbbcfb98b13c774db0f30cbd8e`
- `app.asar` SHA-256：`acdbb2b55676f3cfddb986aa372572c40b2819c88018ea40026c7432d7368470`
- `sourceFingerprint`（当前 `src/`）：`e64ef2661ee76e401ff3345bae7ccb33116fdc69a4a54d629ca2c05158aace68`
- 绑定关系核验：安装器全新安装/升级报告、干净机开发机自测报告、离线报告（`passed=true`、非回环 TCP=0）、4 份 E2E 结果 JSON、黄金汇总与真实模型验收报告 `approved-ai-verification.json` 均绑定上述同一 `src` 指纹 / `app.asar` SHA / Setup SHA。`npm run verify` 内 `package` 后 `app.asar` SHA 前后不变（`asarUnchangedByPackage=true`），证明 Setup 内嵌应用与全链路测试应用字节一致。
- 本机安装与升级实测：`installer-report.json` 与 `installer-upgrade-report.json` 均 `success=true` 且 `artifacts` 含当前 Setup SHA；1.0.0→1.0.1 基线包位于 `out/tmp/installers/StudyTrack-1.0.0-Setup.exe`（`test-installer.mjs` 已支持自动搜索 `tmp/installers` 与 `out/tmp/installers`，且未显式 `--skip-upgrade` 时未执行升级将判失败并写 `success:false`，不再残留旧报告）。

## 3. 获准真实模型与软件内自由配置实测（核心新增进展）

- **外部模型授权来源与边界**：用户在会话中明确提供 OpenAI 兼容服务 `https://apihub.agnes-ai.com/v1`、模型 `agnes-2.5-flash` 与 API Key 并授权用于本软件真实模型验收。API Key 仅通过验收进程环境变量传入，未写入任何源码、测试、fixture、JSON 报告、日志、账本或文档（隐私扫描含 `sk-` 正则校验通过；`approved-ai-verification.json` 的 `apiKeyInRequestBodyCount=0`、`keyOccurrencesInLogsOrJsonFiles=0`）。所有出站测试数据均为公式实时生成的纯合成数据（`dataProvenance=PURE_SYNTHETIC_ONLY`，`合成生S001..S040`），0 真实学生数据外发（`studentNamesInRequestBodyTotal=0`）。
- **真实模型验收报告**：`docs/execution/evidence/approved-ai-verification.json` —— `approved=true, passed=true, completeSuite=true, partialRun=false, verifiedByToolCalls=true`，脚本自检 `passesFreshGateSelfCheck=true`；`T06-02`、`T06-10`、`T10-05` 均 `passed=true`；真实模型子项 `AT-13/14/15/16/17/18/19/23` 与当前学生黄金全 `true`。
  - 最后一轮完整运行模型 HTTP 统计：`realHttpRequestsToModel=47`，其中 `modelHttp2xxCount=45`，非 2xx/错误仅 2 次且均为验收故意触发的 100ms 超时中断与运行中取消（`This operation was aborted`），**0 次 429 限流失败**；出站观测层默认按 7000ms 最小间隔串行排队以遵守网关 RPM 限制（已在报告 `egress.rateLimitPacingNote` 披露，所有请求均原样真实发往配置端点）。
  - 数据库完整性：`scoreSumUnchanged=true`、`scoreCountUnchanged=true`、`examCountUnchanged=true`、`studentCountUnchanged=true`、`appAsarUnchangedDuringRun=true`。
- **软件内自由配置能力完好且已实测**：设置页可自由新增/编辑/删除/切换任意 OpenAI 兼容模型（自定义 `baseUrl`、模型 ID、服务类型、凭据 DPAPI 或仅会话保存、工具开关、超时、最大输出 token、预算上限、用途路由）；UI 表单录入、DPAPI 落盘 0 明文、公网 HTTP 拒绝、编辑保留凭据、`testProfile` 真实验证 `tool_calls` 与 JSON 能力（配置 `allowTools=false` 时如实报 `toolsSupported:false`）均在真实模型与本地协议测试中通过。
- **本轮发现并修复的真实缺陷（均有单测/集成测试与真实模型复验）**：
  1. 外部模型出站通道：Node undici 直连不走 Windows 系统代理，而 `net.fetch` 会落到配置了 Renderer 禁外连 `onBeforeRequest` 的 `defaultSession`；改为 Main 专用内存会话 `session.fromPartition('ai-egress').fetch`（`src/main/ai/net-fetch-adapter.ts`），自动走系统代理且权限请求一律拒绝。
  2. `testConnection` 原先直接回显 `allowTools` 为 `toolsSupported` 并虚报 `streamSupported`；现以真实 `tool_calls` 响应判定且不虚报未测的流式能力，仍只发 1 次 HTTP。
  3. `compareExams` 裸语义键（如 `SCORE_RATE`）在两次默认指标不同的考试上各自选默认指标，曾把“历史得分率 vs 数学得分率”误判为可比较进步；现按两次考试共同 `metric_code` 交集选同一指标并始终传入 `metricCodeBase/Current`，核心层“指标或学科口径不一致 -> NOT_COMPARABLE”防线不再被绕过。
  4. 真实模型工具易用性与事实质量：`get_class_statistics` / `compare_cohorts` 指标键按当前考试真实 `score_metric` 解析（兼容 `math:SCORE`、`math:SCORE_RATE`、中文科目名、赋分等写法，未识别显式键不静默替换全部指标并在 warnings 披露）；`get_question_analysis` `typeRef` 支持中文 label 且非阈值分支不再重复 AND；`getDataQuality` 的 `importIssueSummary` 不再把已解决的 BLOCKER 历史误报为现存阻塞；个人页问“全班”时出站授权范围正确并入目标班学生并识别“得分”类别。
  5. 导入静默丢数据：`imports.paste` 映射 `questionScore` 时此前只生成 0 行成绩却报提交成功；现完整生成题目与逐题成绩候选（真 0/缺考/未选考/缺失分开）并有单测与真实落库集成测试。
  6. SDD 本地别名替换：模型 `LIMITATION`/`INTERPRETATION` 文本原先直接显示 `stu_1`/`exam_1` 内部匿名代号；现按 SDD 在数字/因果核验之后、本地渲染前替换为本地显示名（`localizeAliasRefs`），不向模型泄露姓名也不让教师看到代号。
  7. 验收防伪与测试基建：新增 `isApprovedAiReportFresh` / `isApprovedAiAtPassed` 新鲜度与出处门禁（防手改 JSON、部分运行、非纯合成数据或旧构建报告冒充 PASS）；修复 `test:at` 在 Electron `ELECTRON_RUN_AS_NODE=1` 下 `fs.readFileSync('app.asar')` 被 asar 钩子拦截报 ENOENT 导致新鲜模型报告读取被 catch 吞掉的问题（`process.noAsar=true`）；`test-installer.mjs` 升级阶段未显式跳过却未执行时失败关闭。

## 4. 本轮完整验证实测结果

官方 `npm run verify`（环境变量 `STUDYTRACK_SAMPLE_DIR=resources`）已于 2026-12-23 在最终代码与账本上运行：
- 整体退出码：**0**（完整日志归档于 `docs/execution/evidence/npm-verify-final.log`），且 `STUDYTRACK_SAMPLE_DIR=resources` 使末尾隐私扫描启用了真实姓名/考号源扫描。
- `verify:tasks`（两次）与 `typecheck`、`lint`：退出码 0。
- `npm test`：23 个测试文件、169 项测试全部通过（169/169）。
- `test:integration`：退出码 0（19 个集成文件 132/132 通过，含 43.2 万行规模基准）。
- `package` + `test:e2e`（`STUDYTRACK_SKIP_PACKAGE=1`）：打包 E2E 19/19 通过（19 passed (1.6m)）；`package` 后 `app.asar` SHA 与 make 产物完全一致（`acdbb2b55676f3cfddb986aa372572c40b2819c88018ea40026c7432d7368470`）。
- `test:offline`：Offline socket check: passed=true, nonLoopbackEstablishedTotal=0, appAsarSha256=acdbb2b55676f3cfddb986aa372572c40b2819c88018ea40026c7432d7368470。
- `test:golden`：`allPassed=true` 且绑定当前 `src` 指纹。
- `acceptance:aggregate`：AT aggregated: 22 PASS, 0 FAIL, 1 BLOCKED (total 23)；S7 aggregated (15 items): {"PARTIAL":3,"BLOCKED_DATA":1,"PASS":11}。
- `generate-release-manifest` 与 `reports:generate` 及末尾 `verify:tasks`、`verify:reports`（`--check` 字节比对）：全部退出码 0。
- `privacy:scan`：Privacy scan passed: 400 files checked; source-identifier scan=enabled; 0 leaks.。

另独立实测：
- `npm run test:integration`：**19 文件 132/132** 通过（含新增跨考试默认指标一致性、题型中文 label、班级统计别名解析、paste 逐题落库等回归测试）。

### 后续工程化收尾补充（2026-12-23 最终 tidy，同一二进制未重打包）
- **报告模板消除过期硬编码**：`computeReleaseManifest` 新增 `actionRequiredItems` 与 `externalModel` 字段（按模型、真实格式、干净机三门禁动态推导），`acceptance-report.md` 第 8 节改为从 `actionRequiredItems` 渲染：模型授权已通过时**不再输出“缺外部模型 Key”的旧提示**，而是明确模型已验收及软件内自由换模型/重跑 `npm run verify:approved-ai` 的方法；`invText` 附带 `scopeLabel` 明确扫描范围。新增对应单测后，`npm test` 实测 **23 文件 170/170** 通过；`typecheck`、`lint`、`verify:tasks`、`verify:reports` 全部退出码 0。
- **盘点文件隔离不互覆**：`scripts/inventory-local-formats.mjs` 支持 `--out <独立路径>` 并生成脱敏 `scopeLabel`。`format-inventory.json` 已恢复为本机微信接收目录正式盘点（**115 个工作簿**，4 个基线格式、111 个非基线结构，与 `T09-01` 和 `S7-01` 口径一致）；`resources/` 单独输出为 `docs/execution/evidence/resources-inventory.json`（4 个基线格式，与微信 4 原件哈希一致）。两份 JSON 均已加入 `T09-01`/`T09-04` 的 `evidencePaths`。
- **证据文档收敛与根目录整洁**：将叠了 2~3 段互相矛盾旧状态（旧 `BLOCKED_AUTH` 复核段与旧 76 DONE 统计）的 8 份任务证据 `.md`（`T06-02`、`T06-10`、`T10-05`、`T08-03`、`T12-02`、`T12-03`、`T09-01`、`T09-04`）重写为单一连贯文档（完整保留实现说明、本地测试事实、历史阻塞解除说明与当前实测数据）；删除了 6 个无任何引用的上午临时 `.log`（保留被证据引用的日志）与空 `.screenshots` 目录。Playwright `outputDir` 由根目录 `test-results` 收拢至已忽略的 `out/test-results`（`config/playwright.config.ts`），避免每次 E2E 在根目录重建测试产物目录。收尾后单跑实名源 `privacy:scan`（`STUDYTRACK_SAMPLE_DIR=resources`）结果为 **397 文件、source-identifier scan=enabled、0 泄漏**（上文官方 `npm run verify` 的 400 文件为当时 verify 进程内记录，各自真实对应执行时点）。
- `npm run test:at`：34/34 用例断言通过，23 份 `at-parts` 全部绑定当前 `sourceFingerprint`；`node scripts/aggregate-at.mjs` 交叉证据硬门禁通过。
- `npm run test:installer`：全新安装、安装内备份恢复到独立新工作区、卸载数据保留与 1.0.0→1.0.1 原地升级全部 `success=true` 并绑定当前 Setup SHA。

## 5. 工程化与数据保护

- 根目录保持收敛（仅工具约定文件与 `AGENTS.md`/`README.md`/`TASKS.md` 等），构建/测试配置在 `config/`，纯函数门禁在 `scripts/lib/`，干净机便携验收工具在 `scripts/clean-machine/`，可复现真实模型验收脚本为 `scripts/verify-approved-ai.mjs`（`npm run verify:approved-ai`）。
- `.gitignore` 已显式忽略 `resources/*.xlsx`、`resources/*.xls`、`resources/*.csv`、`resources/*.png`（保留 `!resources/icon.png`），用户放入的真实学生 Excel 原件与含真实姓名的截图不会被 git 暂存或误提交。
- `dependencyWaivers` 已清理所有前置已转 DONE 的过时豁免，仅保留直接依赖仍为 `BLOCKED_AUTH`/`BLOCKED_DATA` 且符合任务书 §2.4 的显式理由；阶段门禁与发布门禁零豁免。

## 6. 继续推进到 P0_RELEASE_READY / FULL_RELEASE_READY 仍需的外部输入

模型外部条件已由用户授权并完成实测。剩余外部条件仅两类（加下游联动项）：

1. **全新干净 Windows OS 电脑或虚拟机（无预装 Node/npm/Python/Git/Docker 等开发依赖）**——这是当前唯一的 P0 外部硬缺口（解除 AT-01 `BLOCKED_ENV`、`cleanVmTested=false`、`realWindowsInstallerVerified=false`、G07~ 门禁与 `T08-03`；完成后 `T08-03` 也须 P0 自身其余联动项满足才转 DONE，`T12-02` 同一最终二进制干净机终验方可完成）：
   - 将 `scripts/clean-machine/` 下 3 个文件（`run-clean-check.cmd`、`run-clean-check.ps1`、`driver.cjs`）与最终 `out/make/squirrel.windows/x64/StudyTrack-1.0.1-Setup.exe` 放到干净机同一文件夹，双击 `run-clean-check.cmd`（目标机无需 Node；工具自动校验/安装/双击启动/业务闭环/恢复/离线/卸载哈希比对）。
   - 工具在且仅在机器探针 `cleanEnvironment=true` 且四项 checks 全 true 时生成 `clean-vm-report.json`（本机开发环境自测只生成 `clean-environment-selftest-report.json`，绝不算干净机验收）。
   - 把干净机产出的 `clean-vm-report.json` 复制到 `docs/execution/evidence/installer/clean-vm-report.json`，在仓库运行 `npm run release:manifest` 与 `npm run verify` 由脚本重算发布裁决。
2. **其他五科真实逐题导出 / 校内期中异构阅卷真实 Excel 原件（可脱敏授权）**（解除 `T09-01`、`T09-04` 的 `BLOCKED_DATA` 及关联 `FR-IMP-01/07/16`、`FR-Q-10` 等 BLOCKED 需求）：
   - `resources/` 截图显示了分科目文件夹（语文/数学/英语/政治/地理等）以及 `(全体)历史得分率横向对比.xlsx`、`(全体)历史平均分横向对比.xlsx`、`新高考3+1总分`/`原始总分`/`语数外总分` 统计工作簿文件名——若能取得这些 `.xlsx` 原件（而不只是截图），先在本机用只读脚本盘点表头与行规模，再决定走现有 5 步通用映射向导还是补充专用 adapter，并在本地去标识化后逐字段核对官方分/名次。
   - 本机隐私保护：含真实姓名的原件/截图不要取消 `.gitignore` 忽略；验收仅用去标识夹具与合成数据，外部模型只接收最小必要且获教师授权批准的匿名数据。
