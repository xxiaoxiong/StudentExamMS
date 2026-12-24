# 学业成长追踪系统（StudyTrack）

面向高中班主任与学科教师的 **Windows 本地单机桌面应用**。以学生长期档案为中心，管理历次花名册、六科与多种总分口径、多范围排名、逐题得分与基础题型、知识点标签、教学跟进与阶段目标，并提供**跨页面、带上下文、只读且可核查证据的全局 AI 学情助手**。

> 设计基线：PRD V1.0 / SDD V1.0 / 开发实施与验收任务清单 V1.0（三份基线原件统一保存在 `docs/baseline/` 并受 SHA-256 校验保护；根目录 `TASKS.md` 与 `docs/学生学业成长追踪系统_AI开发实施与验收任务清单_V1.0.md` 为由 `scripts/sync-ledger.mjs` 从账本同源同步的执行副本，内容完全一致）。

## 一、交付形态与运行要求

- 目标平台：**Windows 10/11 x64**（已在 Windows 11 10.0.26200 x64 实机测试）。
- 交付物（见 `docs/execution/release-manifest.json` 与 `docs/execution/acceptance-report.md`）：
  - Squirrel.Windows 安装程序：`out/make/squirrel.windows/x64/StudyTrack-<版本>-Setup.exe`（双击安装，自动建快捷方式，免命令行、免手工启动服务）。
  - 免安装解包版目录：`out/study-track-win32-x64/study-track.exe`（可直接双击运行）。
  - 操作与备份迁移说明：本 README 与 `docs/operator-guide.md`。
- 运行依赖：**无需另装 Node、NPM、Python 或数据库服务**。运行时无 HTTP/localhost 业务服务器、无遥测、无强制登录、基础业务完全离线可用。
- 代码签名说明：本地构建未配置商业代码签名证书，Windows SmartScreen 首次可能提示“未知发布者”；在学校获准的内部环境可核对 `docs/execution/release-manifest.json` 中的 SHA-256 后选择“仍要运行”。

## 二、数据存放位置与生命周期

- 默认数据根目录（用户专属，与安装目录完全分离）：`%APPDATA%\study-track\`（可在启动前用环境变量 `STUDYTRACK_USER_DATA` 指定到其他本地非网络目录）。
- 目录结构：
  - `app-settings.json`：当前工作区指针与非敏感偏好（原子写入）。
  - `secure/`：AI 密钥经 Windows DPAPI（Electron `safeStorage`）加密的密文；**绝不进入普通备份**，也不存明文。
  - `access-lock.json`：可选应用访问口令哈希（scrypt+盐）；恢复业务数据不会重置它。
  - `workspaces/<workspaceId>/`：每个工作区含 `academic.sqlite`（WAL 模式）、`objects/sha256/...`（不可变哈希原件副本）、`staging/`、`logs/`（脱敏 5MB×5 轮转）、`backups/`、`reports/`。
- **升级与卸载**：Squirrel 版本升级不覆盖 `%APPDATA%\study-track` 业务数据；卸载程序移除安装文件和快捷方式时，**不静默删除业务数据目录**。备份与旧工作区目录在确认前均保留。
- 工作区建议只放在本机磁盘（不支持网络共享 UNC 目录），保证剩余磁盘空间充足（默认安全阈值 100MB，不足拒绝写入）。

## 三、首次使用最短路径（教学主闭环）

1. **建班与学科**：在“学生档案”手动建班或在“设置/数据中心”导入花名册时指定班级；默认提供语数英（150）、政史地物化生（100）、日语等学科与满分口径，可扩展。
2. **导入花名册**：进入“数据中心 → 导入向导”，类型选“花名册”，选目标班级，选择 `高二14班（历政地）学生名单.xlsx`（识别为 `roster.v1`）。`序号`只是班内顺序号，**不会当成学号**；同名仅作候选须教师确认新建/关联。
3. **导入成绩、排名与逐题**：选“成绩/考试数据”，选定或新建考试（按实际考试日期），一次多选或选择整个考试目录（`考生成绩总表.xlsx`、`考生成绩总表(含排名).xlsx`、`历史学科分析(1).xlsx`），也可以拖拽或分批补导。
   - 识别预览会展示 adapter、置信度、未匹配人员、单科口径、异常与冲突。
   - **单科口径**：来源单科列默认 `OTHER`（待确认口径），教师可确认 RAW（原始分）或诚实保留 OTHER（标 UNVERIFIED，分析提示口径待核），系统不擅自当 RAW。
   - **身份确认**：已验证考号在有效考试范围内唯一匹配可自动关联；姓名/重名/未匹配仅列候选，支持批量“关联唯一同名候选”“新建独立档案”，绝不静默合并。
   - **逐题还原（历史样本结构）**：未满分名单 `姓名(分数),…` 只有在名单语义明确、实考集合 `S` 经确认（且人数与该科实考人数一致，样本为 36 而非 42 人名册或 109 人学校群体）、24 个计分叶题完整且对账一致时才推满分；对账失败不改写官方原始分。学校统计区单独入群体统计，绝不产生个人题分。
   - **预览与提交**：只有无未解决阻断问题时才能生成有效 `previewToken`；第 4 步核对 insert/update/unchanged/skip 与 `dataRevision` 后勾选确认提交。原子事务失败或 revision 变化不会产生半批数据，旧 token 失效需重新预览。
4. **分析与对比**：
   - 工作台看概览、趋势与关注信号；学生详情看个人趋势（缺考断线不补0）、六科得分率、任意两次对比与历史班级归属。
   - “进退步对比”支持任意两考、总分/各科、分数/得分率/名次、排名范围（班/校/区/市/省）、共同学生 vs 当次参评、方向与幅度筛选，固定首列并导出 Excel（预览确认、可选匿名与字段）。
5. **教学跟进与复查**：将关注信号转为正式跟进或手动创建目标，记录措施与观察；导入下一次考试后做复查对比，**由教师决定继续、改善结束或重开**，系统不自动下结论或关闭跟进。
6. **全局 AI 助手**：任意页面右下“学情 AI 助手”悬浮按钮，打开/收起不丢页面筛选和对话。

## 四、支持格式清单（诚实区分验证范围）

| 格式/文件类型 | Adapter | 当前验证状态 |
|---|---|---|
| 普通 24 列总成绩表（顶部标题、单行表头、`说明` 尾注、5种总分+10科、缺考/空值） | `exam.summary.v1` | 已用本机原件去标识结构等价夹具验证（样本事实 38人/24列/部分单科缺考核对一致） |
| 99 列含排名总成绩表（多级合并表头，9身份+15指标×6子列，省/市/区/校/班排名） | `exam.ranked-summary.v1` | 已用去标识结构等价夹具验证；原标签与 `*` 保留，无人数 N 不反推百分位 |
| 班级花名册（序号/姓名/性别） | `roster.v1` | 已用去标识夹具验证（42人；序号不作学号） |
| 历史学科分析（上下两区无空行分隔，16选择48分+8主观52分=100，答错名单，校区109人无名单） | `exam.history-analysis.v1` | 已用去标识夹具与独立 golden 验证（24叶，S=36 时 36×24=864 且 36/36 对账一致） |
| 其他列序/表头别名成绩表、未知版式 | `mapped.generic.v1` 通用映射 | 规则预览/保存/版本复用经合成与 `.xls`/`.csv` 夹具验证；支持 `student.name`/`student.identifier`/`score`/`rank`/`status`/`classLabel`/`selectionGroup`、`groupStat`（群体统计，绝不生成个人事实）以及 `question`/`questionScore`（须显式提供 `semantic.questionExternalCode` 与 `semantic.subjectCode`，缺失显式报错不静默丢弃）；不声称万能解析 |
| 批量粘贴 TSV/CSV 矩阵 | 同一导入候选与审计流水线 | 已实现并测试（保留前导0、缺考/0区分、MANUAL 来源） |
| `.xlsx`、`.xls`、`.csv` 文件读取 | SheetJS CE 0.20.3 只读解析 | 宏、外链、脚本一律不执行；公式无缓存不猜0 |
| 试卷/答案附件 `.pdf` `.docx` `.txt` `.md` | 本地受限文本提取 + 手工题干录入 | 已实现；扫描件 PDF 无文本层时明确提示手工录入，默认不做 OCR |
| **其他五科真实专用逐题格式、校内期中真实阅卷格式、额外班校真实统计格式** | 可先用通用映射 | **尚未取得真实原件，专用兼容验收 `BLOCKED_DATA`**，不把合成/通用映射通过称为真实格式兼容 |

## 五、全局 AI 助手与安全边界

- **真实连接业务数据**：面板通过本地业务服务的同一套确定性分析查询计算，模型不直接执行 SQL，也不能访问文件系统或修改成绩。
- **只读工具白名单**：13 类 P0 查询工具（SDD §8.5 标准名 + 任务书短名别名）严格 Zod/JSON Schema `additionalProperties:false`；调用参数中的对象只接受本次运行签发的短期匿名 ref（如 `stu_1`）。
- **13 类能力**：实体解析、考试目录、学生档案、学生趋势、两考对比、班级统计、群体对比、逐题/阈值统计、题型趋势、关注信号、最小化跟进摘要、数据质量、证据详情；P1 另提供只读 `get_knowledge_trend` 与“仅写 PROPOSED 待教师确认”的标签建议。
- **出站网关（默认 0 外发）**：
  - 未获教师显式批准前，不发送任何模型 API 请求（出站授权弹窗列出目标主机、范围与数据类别）。
  - 类别：`QUESTION_TEXT`（本地替换已知姓名/编号后的问题文本）、`AGGREGATE`（聚合统计，小样本群体抑制）、`INDIVIDUAL_DETAIL`（个人成绩/排名明细，**默认不预勾选**，即使别名化也须明确许可）。
  - 跨班级扩大范围、更换模型 host/凭据、追加个人明细或授权过期，均需重新授权；发送头 `Authorization` 只发原 host，禁止跟随重定向（`redirect:'error'`），生产 CSP 禁止 Renderer 直连网络。
  - 日志、错误提示、对话与备份均不含明文密钥、源文件路径或学生名单批量内容。
- **证据与核验**：事实引用 `factRef` 必须属于当前 run 且 `dataRevision` 一致；数字事实由本地证据模板渲染为“已核查事实表”；模型自由解释中的无据数字或武断因果会被拦截（最多纠错 1 次），仍失败则降级为本地事实表+限制说明并标 `PARTIAL`，绝不把幻觉标为已核查。新数据导入后旧答案提示“数据已更新”。
- **离线降级模式（明确标识）**：
  - 内置 **“本地确定性助手”**：0 网络请求，用规则解析自然语言意图后调用**同一批真实只读工具**计算并生成事实表与证据卡，结果明确标 `本地确定性·非大模型`。它不是大模型，也不冒充模型输出。
  - 大模型未配置/断网/超时时如实报 `MODEL_NOT_CONFIGURED`/`MODEL_TIMEOUT` 等，非 AI 业务不受影响；可在面板一键选本地确定性助手或稍后重试。
- **模型自由配置**：支持在“设置 → AI 模型与外发安全”中自由新增、编辑、切换或删除任意 OpenAI 兼容（Chat Completions）模型配置——可自定义名称、`baseUrl`、模型 ID、服务类型（本机获批/内网获批/外部）、API Key（Windows DPAPI 加密保存或仅会话内存保存，绝不写入配置 JSON 或日志）、是否启用原生 `tool_calls`（关闭时使用固定 JSON 计划协议）、超时时间、最大输出 token、调用次数预算上限与用途（CHAT/TAGGING/REPORT）。软件不绑定单一模型供应商；编辑已有配置时留空 API Key 会保留已保存凭据。公网地址强制 HTTPS（仅 localhost/内网地址在显式勾选 `allowLocalHttp` 时允许 HTTP），禁止 URL 内嵌账号密码或 `key`/`token` 参数，固定 `redirect:'error'` 且每次请求核对 origin 不变。连接测试真实发起无害轻量探测并据实际 `tool_calls` 返回判定工具能力（不拿配置开关冒充测试结果）。**学校是否批准外部 AI 处理学生数据须先确认**，每次外部提问均须经过出站授权卡片，拒绝则 0 外发。

## 六、备份、换机迁移与恢复

- 扩展名 `.studybackup`（ZIP 结构化容器）：`manifest.json`（版本/schema/revision/计数/哈希/包含排除项/加密标志）、`checksums.json`、`preferences.json`、`database/academic.sqlite`、引用原件 `objects/sha256/...` 及可选报告。
- **创建备份**：在 service-worker 内通过 **SQLite Online Backup API** 生成一致快照（不直接复制活库），裁剪不需要的会话表与非白名单设置后 `VACUUM INTO` 全新库消除页级残留（被排除会话文本在 SQLite 原始字节中也不存在）；密钥与 `secure/` 绝不入包。所有引用对象核对 SHA-256，打包后重新读回验证哈希、integrity_check 和记录数，全部通过才原子替换目标文件（写失败不破坏旧有效备份）。
- **默认范围**：保留档案、考试、分数排名、逐题、规则、跟进与来源原件；**默认排除 AI 会话、凭据和导出报告副本**（可显式勾选包含会话/报告）。
- **加密备份**：可选口令 AES-256-GCM + scrypt 派生密钥（口令不存储，忘记口令无法恢复）；默认未加密备份需明确勾选风险确认。
- **恢复安全**：
  - 预检 Zip Slip/盘符/绝对路径/符号链接/重复条目/白名单外文件、压缩炸弹、schema 版本、所有哈希、`integrity_check`/`foreign_key_check` 与每个引用对象哈希；在**全新隔离目录**解包和校验，绝不动当前工作区。
  - **推荐“恢复到独立新工作区并切换”**：恢复前先生成新工作区验证一致性，切换后原工作区目录完整保留在磁盘上；AI 密钥需重新配置。
  - 覆盖当前工作区前强制生成当前数据的经验证备份，关闭句柄进入维护模式，写 `restore-journal.json`，旧目录改名保留再切换；任一步失败或重启发现中途 journal 自动回滚到原库。
- **定期备份与保留**：可在设置中开启按小时间隔自动备份到工作区 `backups/`；只有新备份完整验证成功后才按保留份数（默认7）清理最旧的**自动**备份，手动命名备份永不自动删除。
- **访问保护**：设置页可启用本地访问口令（入口锁）；它只是入口控制，**不等同于数据库加密**，共用电脑请使用独立 Windows 账户和获准磁盘加密。忘记口令可按文档在关闭应用后由管理员移除 `access-lock.json`（业务数据未因锁加密，仍可打开）。

## 七、项目结构（工程化布局）

```text
.
├── AGENTS.md / README.md / TASKS.md     # 工程约定、说明、账本同步执行清单（TASKS 与 docs/ 下任务清单副本同源一致）
├── start-app.bat / build-package.bat    # Windows 根目录双击脚本：直接启动应用 / 一键打包构建程序到 out/（自适应脚本所在位置）
├── package.json / package-lock.json / forge.config.ts / tsconfig.json / eslint.config.mjs / index.html
├── config/                              # 构建与测试配置集中目录（根目录不堆放 vite/vitest 配置）
│   ├── vite/                            # vite.shared.ts + main/preload/renderer/service-worker/parser-worker 配置
│   ├── vitest/                          # vitest.config.ts / vitest.integration.config.ts / vitest.acceptance.config.ts
│   └── playwright.config.ts             # Playwright E2E 配置（testDir、outputDir 显式锚定项目根）
├── src/                                 # main / preload / service-worker / parser-worker / renderer / shared
├── scripts/                             # 构建、测试运行器、账本同步、验收汇总、安装/离线实测与报告生成脚本
│   └── lib/                             # 纯函数门禁与 Markdown 构建库（配 .d.mts，由单元测试直接覆盖）
├── tests/                               # unit / integration / golden / acceptance / e2e / fixtures（去标识与合成）/ installer
├── docs/
│   ├── baseline/                        # PRD、SDD、任务清单三份只读基线原件（SHA-256 锁定）
│   ├── operator-guide.md                # 教师操作手册
│   └── execution/                       # ledger.json、requirements-trace.md、progress.md、decisions.md
│       ├── release-manifest.json        # 发布清单（机械计算 releaseStatus，唯一位置）
│       ├── acceptance-report.md         # 验收报告（单一文件，与清单同源生成）
│       ├── performance-report.md        # 性能报告（由 JSON 机械生成，完整 JSON 不截断）
│       ├── gates/                       # G00~G12 门禁文件（由账本与证据机械生成，支持 --check 字节比对）
│       └── evidence/                    # 83 份任务证据、截图、安装报告、AT 原子件与结果 JSON、验证日志
├── resources/                           # 应用图标（icon.png/icon.ico）及本机临时参考材料（*.xlsx/*.png 等已 gitignore，不入 git）
├── vendor/                              # SheetJS CE 0.20.3 官方离线 tarball（避免 npm 旧版漏洞）
├── out/                                 # electron-forge 打包与 make 产物（.gitignore）
└── tmp/installers/                      # 可选：放置历史版本 Setup.exe 用于升级回归（也可放 out/tmp/installers/，均 gitignore）
```

## 八、开发、测试与构建（工程人员）

### 免敲命令的双击脚本（Windows `.bat`）

- **启动软件**：双击根目录 `start-app.bat`。本系统为本地单机桌面应用，无独立后台服务，脚本直接启动应用本体——默认自动选择 `out/` 下构建时间最新的打包程序，并校验打包时记录的源码/构建配置指纹与当前工作区是否一致：**若打包后源码或构建配置有修改（或尚未打包），会自动执行 `npm run package` 重新打包后再启动**，确保每次打开的都是最新代码对应的打包版；若打包目录文件被运行中的窗口占用会给出明确提示，不会静默启动旧包。可选参数：`start-app.bat dev`（强制源码开发模式，独立数据目录 `%APPDATA%\study-track-dev`）、`start-app.bat rebuild`（强制重新打包免安装版后启动）、`start-app.bat nobuild`（不自动打包，直接打开 `out` 下最新现有打包版）。脚本命令行与「设置 → 关于与版本」显示同一打包内 Build ID。
- **一键打包到 `out`**：双击根目录 `build-package.bat`。默认执行 `npm run make`，在 `out/` 下同时生成免安装程序（`out/study-track-win32-x64/study-track.exe`）、Squirrel 安装包（`out/make/squirrel.windows/x64/StudyTrack-<版本>-Setup.exe`）和 ZIP 包，完成后自动打开 `out` 文件夹并展示产物完整路径；如只需免安装目录，可传参 `build-package.bat package`。

```powershell
# 1. 依赖安装（package-lock.json 固定精确版本；SheetJS 使用本地 vendor 官方 tarball，无需外部 CDN）
npm ci

# 2. 静态检查与测试（worker 类测试运行器会自动校验 Electron ABI 原生模块并预构建最新 worker bundle，
#    干净克隆无需先手动 package，也不会误测旧 worker 产物）
npm run typecheck
npm run lint
npm test                  # 单元测试（Vitest，含 AI、门禁与组件测试）
npm run test:integration  # Electron ABI 集成与黄金测试（含规模基准）
npm run test:golden       # 独立黄金基准汇总（写入带 src 指纹的 golden-results.json）
npm run test:at           # 程序化 AT 与 §7 进阶套件（Electron ABI，写入带 src 指纹的原子件）

# 3. 任务账本、报告与发布裁决
npm run sync:tasks        # 同步 ledger、TASKS.md 与 docs/ 下任务清单副本、requirements-trace.md
npm run verify:tasks      # 一致性 + 证据状态行 + 命令检查 + 基线 SHA 硬校验
npm run reports:generate  # 由最新 JSON 生成 performance-report.md 与 gates/G00~G12.md
npm run verify:reports    # 字节级校验上述 14 份报告与证据源同步
npm run release:manifest  # sync + aggregate-at + 生成 docs/execution/release-manifest.json 与验收报告/门禁

# 4. 打包、安装/升级/离线/E2E 实测
npm run package           # 解包生产包 out/study-track-win32-x64
npm run make              # Squirrel Setup.exe 与 zip
npm run test:installer    # 单次生成全新安装报告与升级报告（自动搜索 tmp/installers 与 out/tmp/installers 中基线 Setup；未显式传 --skip-upgrade 时跳过升级会判失败并写 success:false，杜绝旧报告残留）
npm run test:e2e          # 打包 Playwright E2E（若已 package 可设 STUDYTRACK_SKIP_PACKAGE=1 避免重复打包）
npm run test:offline      # 可复现离线 TCP 采样（绑定当前 app.asar SHA-256）
npm run acceptance:aggregate # 汇总 23 AT 与 §7 15 项（绑定 src 指纹、app.asar SHA 与 failedTests=0，拒绝旧证据）

# 5. 隐私扫描与完整官方核验
$env:STUDYTRACK_SAMPLE_DIR='本机样本目录' # 可选，仅本机执行，勿写死私人路径进仓库
npm run privacy:scan
npm run verify            # verify:tasks -> typecheck -> lint -> test -> test:integration -> package -> E2E -> offline -> golden -> aggregate -> 清单/报告生成与 --check -> privacy:scan
```

其他常用命令：
- `node scripts/run-integration.mjs tests/integration/xxx.test.ts`：在 Electron ABI 环境单跑指定集成测试文件（自动预构建 worker，不重复全量 rebuild）。
- `node scripts/inventory-local-formats.mjs [目录...]`：本地只读盘点 Excel 结构（可用 `STUDYTRACK_INVENTORY_ROOTS` 环境变量传入多个根目录；只输出白名单表头关键词、哈希与计数，不输出姓名编号）。
- `npm run fixtures:generate -- --source <本机样本目录>`：重新生成去标识与合成夹具（仅本机执行，原件不入库）。
- `node scripts/generate-icon.mjs`：离线重生成应用图标 `resources/icon.ico`。
- `npm run verify:approved-ai`：在真实打包应用上以纯合成数据对已获批外部模型做端到端、工具调用事实核验、红队与配置自由录入验收（写入 `docs/execution/evidence/approved-ai-verification.json`，仅完整全套且 `passed/verifiedByToolCalls` 全 true 并绑定当前 `src` 指纹、`app.asar` 与 Setup SHA 时才算通过门禁）。凭据只通过当前进程环境变量传入，**不要写进命令行参数或仓库文件**：
  ```powershell
  $env:STUDYTRACK_APPROVED_AI_KEY = '本机环境变量中的密钥'   # 必填；仅存在于当前进程环境
  $env:STUDYTRACK_APPROVED_AI_URL = 'https://apihub.agnes-ai.com/v1'  # 可选，默认即此；可换任意获批 OpenAI 兼容地址
  $env:STUDYTRACK_APPROVED_AI_MODEL = 'agnes-2.5-flash'              # 可选，默认即此；可换任意获批模型 ID
  npm run verify:approved-ai
  Remove-Item Env:STUDYTRACK_APPROVED_AI_KEY
  ```
  加 `-- --only t06_02,t10_05` 可只跑部分子项（部分运行 `completeSuite=false`、`passed=false`，永不满足发布门禁）；遇网关 RPM 限流时观测层默认以 7000ms 最小间隔串行排队发送（报告 `egress.rateLimitPacingNote` 如实披露）。

### 干净目标机验收工具（`scripts/clean-machine/`，无需在目标机安装 Node）

为解除 AT-01 `BLOCKED_ENV`（PRD“全新目标 Windows 电脑”/ SDD“干净 Windows 无开发依赖”）提供便携验收工具。将 `scripts/clean-machine/` 下的 3 个文件（`run-clean-check.cmd`、`run-clean-check.ps1`、`driver.cjs`）与 `StudyTrack-1.0.1-Setup.exe` 放到同一文件夹，在无开发依赖的干净 Windows 10/11 x64 电脑或全新虚拟机上双击 `run-clean-check.cmd` 即可（也可在 PowerShell 中执行 `run-clean-check.ps1 -SetupPath <路径> -ExpectedSha256 <Setup的SHA256>`）。

- **目标机零依赖**：环境探针、SHA-256 校验、`Setup.exe --silent` 静默安装、根 `study-track.exe` 无参数双击可见窗口检查、`Update.exe --uninstall` 卸载与卸载后 SQLite 逐字节哈希不变检查全部由 Windows 自带 PowerShell 5.1 原生执行；业务粘贴导入（96 分=960000 与真 0 分=0 分开落库）、跨进程重启持久化、安装内备份恢复到独立新工作区、6 次非回环 TCP 采样由已安装应用内嵌的 `study-track.exe`（`ELECTRON_RUN_AS_NODE=1`，Node 22 内置 `fetch`/`WebSocket`）驱动，不需要目标机装有 Node/npm/Playwright。
- **不污染门禁的真实性硬约束**：`cleanEnvironment` 完全由机器探针计算（检查 PATH 上的 Node/Git/Python 等开发命令、常见安装目录、注册表卸载项、Playwright 浏览器缓存，忽略 Windows 自带 0 字节商店 python 别名；**无参数可强制设为 true**）。只有 `cleanEnvironment=true` 才允许写出 `clean-vm-report.json`；开发机自测自动改写为 `clean-environment-selftest-report.json`（显式指定 `-Out .../clean-vm-report.json` 会被拒绝并退出码 4）。即使自测 `success=true` 且四项 `checks` 全 true，门禁 `cleanVmTested` 仍强制为 `false`。
- **快速环境自检**：加 `-ProbeOnly` 参数可仅运行环境探针（约 2 秒，`success` 恒为 `false`），预先确认目标机器是否满足干净环境判定。
- 干净机生成 `clean-vm-report.json` 后，将其复制回仓库 `docs/execution/evidence/installer/clean-vm-report.json`，再运行 `npm run release:manifest` 与 `npm run verify` 重新裁决。门禁同时校验结构化探针证明（`reportKind='clean-vm-acceptance'`、`probeOnly=false`、空的开发工具探针数组、`machineGuidSha256` 等），拒绝手工拼凑的最小 JSON。
- 本机自测结果（真实全流程运行，非干净机）：`docs/execution/evidence/installer/clean-environment-selftest-report.json`。

## 九、当前已知限制与验收边界

完整未通过项与发布裁决见 `docs/execution/release-manifest.json` 和 `docs/execution/acceptance-report.md`。当前账本为 **DONE 79/83、BLOCKED_ENV 1、BLOCKED_DATA 2、BLOCKED_AUTH 1**，P0 任务 **58/59 DONE**，23 项 AT 为 **22 PASS / 0 FAIL / 1 BLOCKED**，需求矩阵 **PASS 130/147**，阶段链式门禁 **G00~G06 PASS**，发布裁决为 **`NOT_READY`**：
- **获准真实模型验收（已完成）**：经用户授权在真实打包应用上接入 OpenAI 兼容外部模型完成 `T06-02`、`T06-10`、`T10-05` 与 AT-15~18 验收（`approved-ai-verification.json` 全套 `passed=true`、`verifiedByToolCalls=true`、纯合成数据、密钥零泄漏，且绑定当前 `src` 指纹、`app.asar` 与 Setup SHA-256），`realApprovedAiVerified=true`，G06 门禁通过。软件内仍可自由更换/新增任意 OpenAI 兼容模型配置；若换用新模型服务需重新通过出站授权并建议重跑 `npm run verify:approved-ai`。
- **干净目标机环境（BLOCKED_ENV / 唯一剩余 P0 外部硬门槛）**：PRD AT-01 前置为“全新目标 Windows 电脑”、SDD 为“干净 Windows 无开发依赖”，而当前开发机装有 Node/npm/Git/Docker。本机隔离 `userData` 的安装/升级/卸载/备份恢复/离线 TCP 实测已全部通过且绑定当前 Setup SHA，但 **AT-01 如实记为 `BLOCKED_ENV`**，按任务书 §8.2“干净环境”要求 `realWindowsInstallerVerified=false`（`cleanVmTested=false`），G07 链式门禁因此未通过，`T08-03` 为 `BLOCKED_ENV`。`T12-02` 因同一干净 OS 终验缺口未满足且其状态码供下游 `T12-03` 按任务书 §2.4 合法豁免而保留 `BLOCKED_AUTH`（blocker 内明确剩余实质为干净环境缺口，模型授权缺口已消除）。
- **真实专用格式（BLOCKED_DATA）**：`T09-01`、`T09-04` 缺其他五科真实逐题与校内期中专用导出原件。`resources/` 中 4 个 Excel 经哈希核对与既有 4 个基线格式原件完全一致，其余 4 张为截图（含教师自制跨考对比表与汇总统计文件名截图），截图不能替代可机读真实 Excel 原件；本地 115 个 Excel 盘点亦未找到其他科目逐题矩阵。通用映射已验证但不冒充专用格式兼容。

总体原则：**只要存在上述外部条件未满足项，发布状态即为 `NOT_READY`，绝不标为 `P0_RELEASE_READY` 或 `FULL_RELEASE_READY`**。安装包本身可在本机正常安装并离线运行全部非 AI 业务、备份恢复以及明确标注“本地确定性·非大模型”的本地助手。
