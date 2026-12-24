# 历史学情助手 · StudyTrack

**面向高中历史教师的本地单机学情分析桌面应用**

[![平台](https://img.shields.io/badge/平台-Windows%2010%2F11%20x64-1d3b6b?style=flat-square)](#11-快速开始)
[![形态](https://img.shields.io/badge/形态-本地单机%20%C2%B7%20离线可用-0f5c63?style=flat-square)](#10-数据安全备份与迁移)
[![技术栈](https://img.shields.io/badge/技术栈-Electron%2037%20%2B%20React%2018%20%2B%20TypeScript-1d3b6b?style=flat-square)](#6-系统架构)
[![AI](https://img.shields.io/badge/AI-默认%200%20外发%20%C2%B7%20证据可核-0f5c63?style=flat-square)](#7-ai-助教)
[![数据](https://img.shields.io/badge/演示数据-100%25%20纯合成-52657a?style=flat-square)](demo-data/数据流与业务说明.md)

> 把历次历史考试成绩、逐题失分、知识点标签与教师跟进连成一条可验证的教学闭环。
> 所有数据只保存在本机工作区；AI 默认不出站，每个数字都有本地证据可回溯。

![今日工作台](demo-data/screenshots/01-dashboard.png)

---

## 目录

- [1. 项目简介](#1-项目简介)
- [2. 功能总览](#2-功能总览)
- [3. 界面预览](#3-界面预览)
- [4. 教学闭环](#4-教学闭环)
- [5. 数据口径与设计原则](#5-数据口径与设计原则)
- [6. 系统架构](#6-系统架构)
- [7. AI 助教](#7-ai-助教)
- [8. 数据导入与格式支持](#8-数据导入与格式支持)
- [9. 报告与导出](#9-报告与导出)
- [10. 数据安全、备份与迁移](#10-数据安全备份与迁移)
- [11. 快速开始](#11-快速开始)
- [12. 开发与测试指南](#12-开发与测试指南)
- [13. 当前状态与已知限制](#13-当前状态与已知限制)

---

## 1. 项目简介

**StudyTrack（历史学情助手 V2）** 是一款面向高中历史教师的 **Windows 本地单机桌面应用**。它围绕历史单科组织教学数据：

- **导入**：识别多科成绩表、含排名总成绩表、班级名册、历史逐题分析表，只抽取身份与历史相关字段；也支持粘贴表格与可下载模板。
- **分析**：今日工作台、历史考试工作区（概况 / 学生表现 / 题目分析 / 知识与讲评 / 数据详情）、学生长期档案。
- **行动**：把复核线索转为教师正式教学跟进，记录依据、计划行动与复查目标；下一次考试自动计算可比复查证据，由教师决定完成或继续。
- **AI 助教**：默认离线「本地确定性助手」，可只读检索整个工作区的业务数据并回答操作指南；也可自由配置 OpenAI 兼容模型，所有数字由本地证据模板渲染并核验。
- **本地可信**：无 HTTP 服务、无 Docker、无远程数据库、无登录、无遥测、无自动更新；数据、备份与凭据全部留在本机。

| 维度 | 约定 |
|---|---|
| 当前形态 | V2 历史单科版为唯一前台；V1 全科驾驶舱代码与验收证据作为只读兼容基线保留 |
| 学科与主指标 | 默认且唯一前台学科 `history`，主指标 `subject:history:raw`；任何业务不得静默回落到 `total:*` 或其他学科 |
| 交付物 | Squirrel 安装包 `out/make/squirrel.windows/x64/StudyTrack-<版本>-Setup.exe` 与免安装目录 `out/study-track-win32-x64/study-track.exe` |
| 数据位置 | `%APPDATA%\study-track\`（可用环境变量 `STUDYTRACK_USER_DATA` 指向其他本地非网络目录） |
| 运行依赖 | 无需另装 Node / Python / 数据库服务；基础业务与业务数据完全离线可用 |
| 版本 | `2.0.0`（当前工作区演示数据与截图均为纯合成数据） |

---

## 2. 功能总览

| 模块 | 能力 | 关键特性 |
|---|---|---|
| 今日工作台 | 最近历史考试、核心指标、待办与重点发现、历史成绩趋势、最近考试记录 | 缺考/未扫描不算退步；单场只显示单点，不虚构趋势；空库只给一个主行动 |
| 历史考试 | 考试列表 + 单场工作区五个分区 | 按日期倒序；自动标注「无历史数据」；满分待确认时保留原始分、不算得分率 |
| 本次概况 | 平均分/满分、实考/应考、与上次共同学生变化、分数段分布 | 缺考/未选考/未扫描/真 0 分分开统计；同口径真实群体对比（需真实 N） |
| 学生表现 | 共同可比学生进退步、不可比原因筛选 | 变化量按原始分/得分率/名次口径展示；缺考不按 0 分 |
| 题目分析 | 逐题有效样本、平均得分率、失分贡献、标签确认 | 失分贡献=满分×有效样本−有效得分；展开可确认题型与知识/维度标签 |
| 知识与讲评 | 历史教学维度覆盖、加权得分率、讲评优先级 | 仅统计 `CONFIRMED` 标签；`PROPOSED` 只作 AI 建议 |
| 数据详情 | 本次口径、历史数据覆盖、导入批次、来源追溯、安全撤回 | 任一历史分数可回溯到来源文件单元格；撤回前先预览依赖 |
| 学生 | 学生列表与个人长期档案 | 趋势（缺考断线不补 0）、得分率切换、排名、逐题表现、跟进记录、报告导出 |
| 教学跟进 | 正式跟进与自动复核线索分离 | 下次导入提示可比新证据；必须教师显式确认完成/继续；系统与 AI 不自动关单 |
| AI 助教 | 离线本地检索助手 + 可选模型型对话 + 讲评草稿 | 只读、匿名 ref、越权/幻觉拦截、证据卡下钻、失败自动降级本地事实 |
| 设置 | 班级与历史资料、AI 模型与引擎、备份恢复、安全与诊断、规则阈值、支持格式 | 旧全科规则停用隔离且只读保留；关于页可核对 Build ID 与打包版本 |
| 报告导出 | 考试讲评报告、学生个人成长报告、跟进汇总 | 预览确认后导出 XLSX / PDF 等；可匿名导出；保留来源说明与口径限制 |

---

## 3. 界面预览

> 以下截图来自真实打包应用与纯合成演示工作区「启明实验中学 · 高二3班」（数据流见 [demo-data/数据流与业务说明.md](demo-data/数据流与业务说明.md)）。

| 今日工作台 | 历史考试 · 本次概况 |
|---|---|
| ![今日工作台](demo-data/screenshots/01-dashboard.png) | ![本次概况](demo-data/screenshots/03-exam-overview.png) |
| **题目分析（按失分贡献排序）** | **学生列表** |
| ![题目分析](demo-data/screenshots/05-exam-questions.png) | ![学生列表](demo-data/screenshots/08-students-list.png) |
| **学生档案（趋势 → 问题 → 跟进）** | **教学跟进与复查证据** |
| ![学生档案](demo-data/screenshots/09-student-detail.png) | ![教学跟进](demo-data/screenshots/10-followups.png) |
| **AI 助教（本地确定性 · 已核查事实表）** | **历史教学资料与维度模板** |
| ![AI 助教](demo-data/screenshots/11-assistant-exam-session.png) | ![历史教学资料](demo-data/screenshots/13-settings-history-tags.png) |

<details>
<summary>展开查看其余界面截图（考试列表、学生表现、知识与讲评、数据详情、学生上下文 AI 助手、关于与版本）</summary>

| 历史考试列表 | 学生表现（进退步） |
|---|---|
| ![历史考试列表](demo-data/screenshots/02-exams-list.png) | ![学生表现](demo-data/screenshots/04-exam-students.png) |
| **知识与讲评** | **数据详情与批次** |
| ![知识与讲评](demo-data/screenshots/06-exam-knowledge.png) | ![数据详情](demo-data/screenshots/07-exam-data.png) |
| **学生上下文 AI 侧栏** | **关于与版本（Build ID / 运行模式）** |
| ![学生上下文 AI 助手](demo-data/screenshots/12-assistant-student-session.png) | ![关于与版本](demo-data/screenshots/14-settings-about.png) |

</details>

---

## 4. 教学闭环

```mermaid
flowchart LR
  A["导入历史考试<br/>模板 / Excel / CSV / 粘贴"] --> B["识别与核对<br/>只处理需要确认的异常"]
  B --> C["考试工作区<br/>概况 · 学生表现 · 题目分析 · 知识讲评"]
  C --> D["学生档案与进退步<br/>定位具体问题"]
  D --> E["教学跟进<br/>依据 + 计划行动 + 复查目标"]
  E --> F["下一次考试导入<br/>提示可比复查证据"]
  F -->|"教师确认完成或继续"| C
```

| 阶段 | 教师看到什么 | 系统保证什么 |
|---|---|---|
| 导入 | 三阶段向导：选择数据 → 核对异常 → 预览并确认 | 本机解析；未确认不落库；单事务提交；失败/取消不残留正式数据 |
| 分析 | 均分、分布、进退步、失分题、知识维度 | 数值来自 SQLite 事实与确定性公式；口径与限制随页面展示 |
| 行动 | 跟进列表、复查证据、个人/班级报告 | 正式写入需教师确认并留审计；AI 只读、不自动关单或改分 |
| 复查 | 新考试后的可比证据（同口径、共同学生） | 缺考/不可比不计退步；证据可追溯到原始来源 |

---

## 5. 数据口径与设计原则

> 历史教师的分析结论必须可解释、可复核、可追溯；宁可显示「待确认」，也不猜测或补 0。

| 口径项 | 规则 |
|---|---|
| 分数存储 | 统一使用 `points_u`（1 分 = 10000）；`0` 表示真实 0 分，缺失绝不用 0 代替 |
| 参考状态 | 有效、缺考、未选考、未扫描/未知、缺失分开；缺考/缺失不补 0、不算进步或退步 |
| 满分确认 | 满分来自来源确认；未确认时保留原始分并显示「满分待确认」，暂不计算得分率与进退步，不默认按 100 分处理 |
| 分制独立 | 原始分、赋分、来源总分与计算总分口径独立，不混合比较 |
| 进退步 | 默认以「共同有效学生」为分母，同时输出可比/不可比人数与原因；进步 = 基线名次 − 本次名次（排名口径） |
| 排名 | 仅展示真实来源的同范围排名（班/校/区县/市/省）；无真实 N 不算百分位、不做总体推断；不同范围/群体/分制不混比 |
| 知识标签 | 仅统计教师确认（`CONFIRMED`）标签且样本充分的项；AI 仅写 `PROPOSED` 待确认；不输出掌握概率、人格标签或武断因果 |
| 数据版本 | 每次写入递增 `dataRevision`；读数、证据与报告绑定版本，跨版本提示数据已更新 |
| 来源追溯 | 关键分数/逐题/排名保留 `source_ref`（文件、工作表、单元格、行号）；报告与证据卡可下钻查看 |

---

## 6. 系统架构

```mermaid
flowchart TB
  subgraph R["Renderer 渲染进程（无 Node / DB / 密钥权限）"]
    UI["React 18 页面与组件<br/>Ant Design 5 · ECharts 5"]
    BridgeAPI["window.studyAPI（白名单）"]
  end

  subgraph P["Preload 预加载"]
    Bridge["逐方法白名单 IPC 桥接"]
  end

  subgraph M["Main 主进程（Electron 37）"]
    Guard["IPC 守卫<br/>senderFrame / Zod / 4MB / 文件令牌"]
    AIRuntime["AI 运行时<br/>本地确定性 · LangChain · Legacy"]
    System["工作区 / 备份恢复 / 访问锁 / DPAPI 凭据"]
  end

  subgraph W["Worker 线程"]
    SW["service-worker<br/>唯一业务 SQL 层"]
    PW["parser-worker<br/>不可信表格隔离解析"]
  end

  DB[("SQLite WAL<br/>academic.sqlite")]
  Files["objects/ 哈希原件 · reports/ · backups/"]
  LLM["外部模型 API<br/>默认 0 外发"]

  UI --> BridgeAPI --> Bridge --> Guard
  Guard --> SW
  Guard --> AIRuntime
  Guard --> System
  SW --> DB
  SW --> Files
  SW --> PW
  AIRuntime -->|"仅批准后经 Main 出站网关"| LLM
  System --> Files
```

| 层 | 职责 | 禁止事项 |
|---|---|---|
| Renderer | 页面渲染、交互、上下文注册；通过 `window.studyAPI` 调用业务 | 直接访问 Node/DB/文件系统/密钥；直连外部网络；执行 SQL |
| Preload | 逐方法暴露白名单方法与白名单事件订阅 | 暴露 `ipcRenderer`、通用 `invoke/send`、`eval`、任意路径读写 |
| Main | 窗口、IPC 守卫、文件能力令牌、AI 编排与出站网关、系统/备份/访问锁 | 直接拼业务 SQL；绕过守卫转发 Renderer 请求 |
| service-worker | 唯一业务 SQL 与事务执行层；导入校验、提交、撤回、分析 façade | 被 Renderer 直接访问 |
| parser-worker | 在独立线程解析不可信 Excel/CSV | 主线程解析；执行宏、公式、外链或单元格文本指令 |
| shared | 主/渲染/Worker 共享契约与纯函数（Zod schema、口径常量） | 依赖 Electron / Node 运行时 |

### 6.1 IPC 安全链路

```mermaid
sequenceDiagram
  participant U as Renderer
  participant P as Preload
  participant M as Main
  participant W as service-worker
  U->>P: window.studyAPI.analysis.historyDashboard(scope)
  P->>M: ipcRenderer.invoke("analysis.historyDashboard", payload)
  M->>M: assertTrustedSender（窗口 / 主框架 / 可信来源 / 应用锁）
  M->>M: validateIpcPayload（4MB / 原型污染 / Zod strict）
  M->>W: WorkerRequest（带 requestId）
  W->>W: 业务校验 + 历史口径 + SQL（事务）
  W-->>M: Result + dataRevision
  M-->>P: { ok, data, requestId }
  P-->>U: 渲染数据（React Query 绑定 scope 与 dataRevision）
```

- 文件路径不直接跨进程传递：主进程签发 `fileToken` / `saveToken`（随机、绑定窗口/工作区/TTL/扩展名白名单，拒绝符号链接），执行时解析复核。
- 新增/修改 IPC 必须同步契约 `src/shared/contracts/ipc.ts`、类型 `desktop-api.ts` 与 Preload 白名单。

### 6.2 数据目录

```text
%APPDATA%\study-track\
├── app-settings.json              # 当前工作区指针与非敏感偏好（原子写入）
├── access-lock.json               # 可选访问口令哈希（scrypt + 盐）
├── secure\                        # AI API Key（Windows DPAPI 加密；永不进入备份）
└── workspaces\<workspaceId>\
    ├── academic.sqlite            # 业务数据库（WAL 模式）
    ├── ai-checkpoints.sqlite      # LangGraph 诊断/复查 checkpoint
    ├── objects\sha256\...         # 不可变哈希原件副本
    ├── backups\                   # 手动/自动备份（仅验证成功后轮转）
    ├── reports\                   # 导出报告
    ├── logs\                      # 脱敏日志（5MB × 5 轮转，不含姓名/成绩/密钥）
    └── staging\ restore\          # 导入暂存与恢复隔离区
```

---

## 7. AI 助教

```mermaid
flowchart LR
  Q["教师提问"] --> Engine{"当前引擎"}
  Engine -->|"本地确定性（默认）"| Local["规则解析 + 本地只读检索<br/>0 网络请求"]
  Engine -->|"LangChain / Legacy 模型"| Consent{"出站授权"}
  Consent -->|"拒绝"| Zero["0 外发"]
  Consent -->|"批准"| Model["GuardedChatModel<br/>origin 钉住 · 禁重定向 · 预算"]
  Model --> Tools["只读白名单工具<br/>严格 Schema + 匿名 ref"]
  Local --> Tools
  Tools --> Evidence["本地证据模板<br/>渲染已核查事实表"]
  Evidence --> Verify{"数字事实核验"}
  Verify -->|"通过"| Answer["事实 + 解释 + 证据卡下钻"]
  Verify -->|"失败 / 超时 / 断网 / 未配置"| Fallback["自动降级：本地检索已核查事实"]
```

| 能力 | 说明 |
|---|---|
| 全工作区只读检索 | 考试 / 学生 / 班级 / 逐题 / 知识点 / 教学跟进 / 报告 / 导入记录 / AI 会话与草稿；支持多轮追问与操作指南问答 |
| 本地确定性助手（默认） | 0 网络请求，结果明确标注「本地确定性 · 非大模型」；不配置模型即可使用 |
| 模型型对话（可选） | 任意 OpenAI 兼容服务：自定义 `baseUrl`、模型 ID、服务类型、API Key（DPAPI 或会话内存）、超时、预算、用途；配置页默认开启「对话直接回答」 |
| 证据与核验 | 数字由本地模板生成；模型自由解释中的无据数字、伪造 factRef、武断因果会被拦截；证据卡支持预览与详情弹窗（完整中文表格 + 来源文件/工作表/单元格定位） |
| 诊断草稿 | LangGraph 状态图 + 官方 `SqliteSaver` checkpoint；生成考试讲评 / 跟进复查草稿，必须教师确认后才生成本地正式记录，不自动关单、不改分 |
| 出站安全 | 默认 0 外发；授权按目标主机、数据类别（问题文本 / 聚合统计 / 个人明细，个人明细默认不勾选）、范围与有效期记录；拒绝则 0 外发 |
| 失败降级 | 模型不可用、超时或核验失败时，自动返回本地检索的完整已核查事实，不只返回失败提示 |

> 真实授权模型验收只能通过 `npm run verify:approved-ai` 在真实打包应用上以纯合成数据完成并绑定源码/安装包指纹；未执行时账本保持 `BLOCKED_AUTH`，不以 fake provider 冒充。

---

## 8. 数据导入与格式支持

```mermaid
flowchart LR
  A["选择数据<br/>Excel / CSV / 粘贴 / 模板"] --> B["parser-worker 隔离解析<br/>适配器识别 + 置信度"]
  B --> C{"是否存在<br/>待确认异常?"}
  C -->|"是"| D["核对识别结果<br/>同名 / 缺考真0 / 口径 / 未知表头"]
  C -->|"否"| E["预览影响范围<br/>新增 / 更新 / 不变 / 跳过"]
  D --> E
  E --> F["勾选确认 → previewToken"]
  F --> G["service-worker 单事务提交<br/>dataRevision + 审计批次"]
  G --> H["直达本次考试分析"]
```

| 适配器 / 场景 | 识别对象 | 说明 |
|---|---|---|
| `roster.v1` | 班级花名册（序号 / 姓名 / 性别 / 考生号 / 学号） | `序号` 仅班内顺序号，不当学号；同名仅作候选须教师确认关联/新建 |
| `exam.summary.v1` | 24 列多科总成绩表 | 仅抽取身份 + 历史相关字段；其它科不参与历史分析，不产生覆盖缺失告警 |
| `exam.ranked-summary.v1` | 99 列含排名总成绩表（多级表头，省/市/区县/校/班排名） | 仅采用真实来源排名与人数 N；无 N 不算百分位 |
| `exam.history-analysis.v1` | 历史学科逐题分析（题目区 + 学校群体区） | 逐题还原与对账；学校群体区只入群体统计，绝不生成个人题分；对账失败不改写官方原始分 |
| `mapped.generic.v1` | 未知版式 / 其他列序 | 手动映射列并保存为格式规则；支持学生、分数、排名、状态、班级、群体统计、逐题列 |
| 批量粘贴 | TSV / CSV 文本矩阵 | 保留前导 0、区分缺考与 0 分；与文件导入走同一校验/审计流水线 |
| 附件提取 | `.pdf` / `.docx` / `.txt` / `.md` | 本地受限文本提取，仅辅助录入题干；扫描件无文本层时提示手工录入，不做 OCR |

- **可下载模板**：三个导入入口均提供模板下载（历史成绩单模板 / 学生名册模板 / 历史逐题分析表模板）与分步引导、列说明；导入器自动忽略模板附带的「填写说明」工作表。
- **不执行不可信内容**：表格解析只读，不执行宏、公式、外链或单元格文本中的指令；公式无缓存不猜 0。
- **安全撤回**：每次提交生成导入批次与审计记录；撤回前先预览依赖，存在下游引用时拒绝盲撤。

---

## 9. 报告与导出

| 报告 | 入口 | 内容与限制 |
|---|---|---|
| 考试讲评报告 | 历史考试工作区 → 导出讲评报告 | 考试口径、指标、学生表现、失分题与讲评建议；预览确认后导出，保留来源说明与限制 |
| 学生个人成长报告 | 学生档案 → 报告 | 历史成绩趋势、逐题表现、跟进记录；可匿名导出（不写姓名） |
| 教学跟进汇总 | 教学跟进 → 导出跟进汇总 | 教师确认的正式跟进、依据与复查证据 |
| 报告格式 | 导出时选择 | XLSX / PDF / CSV / HTML；导出前显示预览与字段范围，需显式确认 |

演示导出样例见 `demo-data/exports/`。

---

## 10. 数据安全、备份与迁移

| 主题 | 实现 |
|---|---|
| 本地优先 | 全部业务数据保存在本机 SQLite（WAL）；无 HTTP 服务、无远程数据库、无遥测、无自动更新 |
| 备份格式 | `.studybackup`（ZIP 容器：manifest、checksums、preferences、一致性数据库快照、引用原件） |
| 备份一致性 | service-worker 内 SQLite Online Backup API 生成快照并 `VACUUM INTO`；校验 SHA-256、完整性检查与记录数后原子替换，写失败不破坏旧备份 |
| 备份范围 | 默认保留档案、考试、分数排名、逐题、规则、跟进与来源原件；默认排除 AI 会话、凭据与导出报告（可显式包含会话/报告，凭据永不入包） |
| 备份加密 | 可选口令 AES-256-GCM + scrypt 派生密钥；口令不存储，忘记无法恢复 |
| 恢复安全 | 全新隔离目录预检（Zip Slip、符号链接、压缩炸弹、schema 版本、哈希、外键）；写恢复日志，任一步失败自动回滚；推荐「恢复到独立新工作区并切换」，原工作区完整保留 |
| 凭据保护 | AI API Key 经 Windows DPAPI（Electron `safeStorage`）加密存于 `secure/`，或仅会话内存保存；不写入配置 JSON、数据库、日志或备份 |
| 访问口令 | 可选入口锁（scrypt 哈希）；只控制应用入口，不等同数据库加密；忘记口令可由管理员删除 `access-lock.json` 解除 |
| 升级/回退 | V1→V2 向前迁移（幂等、事务、升级前自动备份），不删除旧数据；回退方式见 [MIGRATION-ROLLBACK.md](docs/v2/MIGRATION-ROLLBACK.md) |

---

## 11. 快速开始

### 11.1 使用安装包（教师）

1. 获取 `out/make/squirrel.windows/x64/StudyTrack-<版本>-Setup.exe`（或免安装目录 `out/study-track-win32-x64/study-track.exe`）。本机构建未配置商业代码签名，SmartScreen 首次可能提示「未知发布者」。
2. 安装并启动，进入「今日工作台」；空库时点击 **导入历史成绩**。
3. 选择/新建班级与考试，拖入或选择历史成绩单（或先下载模板填写），点击「开始识别」。
4. 只需处理需要确认的异常（同名候选人、缺考与真 0、分数口径、未知表头等），确认预览影响后提交。
5. 按「工作台 → 考试分析 → 学生档案 → 教学跟进 → 下次考试复查」推进；详细操作见 [docs/v2/QUICKSTART-V2.md](docs/v2/QUICKSTART-V2.md)。

### 11.2 从源码启动（开发环境）

环境要求：Windows 10/11 x64、Node.js 22+、npm。

```powershell
npm ci                    # 依赖锁定；xlsx 使用本地 vendor tarball
npm run typecheck
npm run lint
npm test
npm run test:integration  # Electron ABI 集成测试（自动校验/构建原生模块与 worker）
```

| 启动方式 | 说明 |
|---|---|
| 双击 `start-app.bat` | 自动启动 `out\` 下最新且与当前源码一致的打包程序；源码/构建配置有更新时自动 `npm run package` 后启动；运行中窗口占用时给出提示，不静默启动旧包 |
| `start-app.bat dev` | 源码开发模式，使用独立数据目录 `%APPDATA%\study-track-dev` |
| `start-app.bat rebuild` | 强制重新打包免安装版后启动 |
| `start-app.bat nobuild` | 不自动打包，直接启动 `out\` 下最新现有打包版 |
| 双击 `build-package.bat` | 一键 `npm run make`，生成免安装目录、Squirrel 安装包与 zip，完成后打开 `out` 目录；`build-package.bat package` 仅生成免安装目录 |

常用环境变量：

| 变量 | 用途 |
|---|---|
| `STUDYTRACK_USER_DATA` | 指定隔离的用户数据目录（自动化/演示/测试使用，避免触碰真实数据） |
| `STUDYTRACK_ELECTRON_ZIP_DIR` | 指向本地 Electron zip 缓存（如 `out/electron-cache`），避免联网下载超时 |
| `STUDYTRACK_SKIP_PACKAGE` | 设为 `1` 时 E2E 复用已打包应用，跳过重复 `package` |
| `STUDYTRACK_APPROVED_AI_KEY` / `_URL` / `_MODEL` | 仅用于 `npm run verify:approved-ai` 真实授权模型验收，只经当前进程环境变量传入 |

### 11.3 演示数据（纯合成）

仓库自带演示数据脚本与样例，可完整复现本文截图中的业务流：

```powershell
node scripts/generate-demo-data.mjs                 # 生成 demo-data/raw/*.xlsx（纯合成）
node scripts/seed-demo-workspace.mjs --user-data <空目录>  # 通过真实打包应用业务流写入演示工作区
```

- 演示数据包含：1 个班级、20 名虚构学生、3 场历史考试 + 1 场仅数学考试、逐题还原、知识点/维度标签、教学跟进、本地确定性 AI 会话、诊断草稿与导出报告。
- 详见 [demo-data/数据流与业务说明.md](demo-data/数据流与业务说明.md)；`demo-data/manifest.json` 记录全部合成学生与成绩对照。
- **仓库内所有学生姓名、考号、成绩均为虚构**，不含任何真实学生信息。

---

## 12. 开发与测试指南

### 12.1 常用命令

| 分类 | 命令 | 说明 |
|---|---|---|
| 静态检查 | `npm run typecheck` / `npm run lint` | 严格 TypeScript 检查 / ESLint 零警告 |
| 单元测试 | `npm test` | Vitest（`tests/unit/**`，含 AI、门禁、组件测试） |
| 集成测试 | `npm run test:integration` | 经 `scripts/run-integration.mjs` 在 Electron ABI 下运行真实 SQLite/Worker |
| 黄金基准 | `npm run test:golden` / `npm run test:at` | 黄金指标汇总 / 程序化验收套件 |
| E2E | `npm run test:e2e` | Playwright 驱动真实打包应用（隔离 userData） |
| 隐私扫描 | `npm run privacy:scan` | 检查真实数据/敏感信息泄漏 |
| 打包 | `npm run package` / `npm run make` | 免安装目录 / Squirrel 安装包与 zip |
| V2 全量验证 | `npm run verify:v2` | 见下方验证链，写入 `docs/v2/evidence/v2-test-evidence.json` |
| V2 账本 | `npm run verify:v2:tasks` | 校验 `docs/v2/ledger.json`、`TASKS.md` 与逐项证据 |
| V2 裁决 | `npm run reports:v2` / `npm run verify:v2:reports` | 机械生成 / 字节校验 `ACCEPTANCE.md` 与 `release-gate.json` |
| 离线/安装 | `npm run verify:v2:offline` / `npm run verify:v2:installer` | 打包应用离线 TCP 采样 / 安装与升级实测 |
| 布局检查 | `node scripts/v2-capture-screenshots.mjs` | 多分辨率截图与 `layout-check.json`（横向溢出检查） |

> 日常开发提交前至少执行：`npm run typecheck`、`npm run lint`、`npm test`、`npm run test:integration`；涉及界面或打包链路时再运行 E2E 或 `npm run verify:v2`。

### 12.2 验证链与发布门禁

```mermaid
flowchart LR
  A["typecheck"] --> B["lint"] --> C["unit"] --> D["integration"] --> E["golden"]
  E --> F["package"] --> G["e2e"] --> H["layout 截图"] --> I["offline 采样"] --> J["包卫生审计"] --> K["privacy 扫描"] --> L["v2-test-evidence.json<br/>+ package-binding.json"] --> M["reports:v2<br/>ACCEPTANCE / release-gate"]
```

- 验证运行前后自动快照并原样恢复 `docs/execution/`，保证 V1 历史证据字节不变。
- `DONE` 任务必须有对应证据文件、实际通过的测试命令；`BLOCKED_AUTH` / `BLOCKED_DATA` / `BLOCKED_ENV` / `DEFERRED_BY_SCOPE` 不得写成 `DONE`。
- `docs/v2/ACCEPTANCE.md`、`docs/v2/release-gate.json`、`docs/v2/TASKS.md`、`docs/v2/evidence/V2-xxx.md` 均由脚本生成，**不得手改**。
- 状态更新统一使用 `node scripts/record-v2-task.mjs V2-xxx --status ... --checks ...`（自动同步证据文件）。

### 12.3 仓库结构

```text
.
├── AGENTS.md / README.md              # 工程约定入口 / 本说明
├── start-app.bat / build-package.bat  # Windows 双击启动 / 一键打包
├── config/                            # vite / vitest / playwright 配置
├── src/
│   ├── main/                          # Electron 主进程（IPC 守卫、令牌、AI 运行时、系统与备份）
│   ├── preload/                       # window.studyAPI 白名单桥接
│   ├── renderer/                      # React 界面（pages / features / components / stores / theme）
│   ├── service-worker/                # 唯一业务 SQL 层 + 历史分析 façade + 导入事务
│   ├── parser-worker/                 # 不可信表格隔离解析（多适配器）
│   └── shared/                        # 共享契约（Zod）、历史领域、指标与 worker 协议
├── scripts/                           # 构建、测试运行器、账本/门禁、打包启动器、演示与验收脚本
├── tests/                             # unit / integration / golden / acceptance / e2e / fixtures（合成）
├── docs/
│   ├── v2/                            # V2 规格、ADR、账本、证据、验收报告与发布裁决
│   └── execution/                     # V1 只读历史产物
├── demo-data/                         # 纯合成演示数据、导出报告与界面截图
├── resources/                         # 应用图标
├── vendor/                            # SheetJS CE 0.20.3 离线 tarball
└── out/                               # 打包与测试产物（gitignore）
```

### 12.4 工程约定与文档索引

完整架构边界、口径规则、AI 运行时约束、测试与账本门禁见 **[AGENTS.md](AGENTS.md)**。

| 文档 | 内容 |
|---|---|
| [AGENTS.md](AGENTS.md) | 工程约定唯一入口（架构/安全/口径/测试/发布门禁） |
| [docs/v2/PRODUCT-SPEC.md](docs/v2/PRODUCT-SPEC.md) | V2 范围、信息架构、页面规格与设计系统 |
| [docs/v2/ADR-01-history-scope.md](docs/v2/ADR-01-history-scope.md) | 历史单科范围与旧数据兼容决策 |
| [docs/v2/ADR-02-ai-runtime.md](docs/v2/ADR-02-ai-runtime.md) | LangChain / LangGraph 运行时结构与回滚 |
| [docs/v2/AI-COMPATIBILITY.md](docs/v2/AI-COMPATIBILITY.md) | AI 依赖版本、工具与安全核对、验收状态 |
| [docs/v2/MIGRATION-ROLLBACK.md](docs/v2/MIGRATION-ROLLBACK.md) | 升级、备份恢复与回滚手册 |
| [docs/v2/UX-TEST.md](docs/v2/UX-TEST.md) | 布局检查与 UX-01～UX-20 验收矩阵 |
| [docs/v2/QUICKSTART-V2.md](docs/v2/QUICKSTART-V2.md) | 教师三分钟快速入门 |
| [docs/operator-guide.md](docs/operator-guide.md) | 详细操作手册（含 V1 全科历史功能说明） |
| [demo-data/数据流与业务说明.md](demo-data/数据流与业务说明.md) | 演示数据流、口径与自动验收数字 |
| [docs/v2/ACCEPTANCE.md](docs/v2/ACCEPTANCE.md) / [release-gate.json](docs/v2/release-gate.json) | 机械生成的验收报告与发布裁决 |

---

## 13. 当前状态与已知限制

**发布裁决：`LOCAL_PREVIEW_READY`（非 READY）。** 裁决由 `docs/v2/ledger.json` 与测试/打包证据机械计算，源码或证据变化后旧结论自动失效。

| V2 账本（55 项） | 数量 | 说明 |
|---|---|---|
| `DONE` | 51 | 均有证据文件与可执行检查命令 |
| `BLOCKED_AUTH` | 2 | V2-405、V2-409：真实授权模型验收未完成（AUTH） |
| `BLOCKED_ENV` | 1 | V2-605：缺少无开发依赖的干净 Windows 目标机完成终验 |
| `DEFERRED_BY_SCOPE` | 1 | 不在 V2 范围，保留记录 |

| 当前限制 / 外部条件 | 状态与说明 |
|---|---|
| 干净 Windows 目标机验收 | 本机隔离 userData 的安装/升级/卸载/备份恢复/离线 0 外连已通过；但开发机装有 Node/npm/Git，AT-01 如实记为 `BLOCKED_ENV`，不冒充干净机通过 |
| 真实授权模型验收 | 需教师提供经批准的模型接入；未执行时保持 `BLOCKED_AUTH`。配置任意 OpenAI 兼容模型后可重新运行 `npm run verify:approved-ai` |
| 其他学科专用逐题格式 | 不在 V2 范围（沿用 V1 `BLOCKED_DATA` 记录）；可用通用映射导入，但不宣称专用格式兼容 |
| 真实教师试用（UX-20） | 待外部教师参与试用；当前为内部自检、自动布局与打包 E2E 验收 |
| 未配置模型时 | 仅可使用本地确定性助手（明确标注非大模型）；配置并授权模型后可使用模型型对话 |

> **数据与截图声明**：仓库内 `demo-data/` 与测试 fixtures 均为纯合成或去标识化数据；真实学生原件与去标识映射不会进入仓库、日志或模型。日志不记录姓名、学号、成绩、密钥或源文件全文。
>
> **许可说明**：`package.json` 中 `license` 字段当前为 `UNLICENSED`；如需公开发布或再分发，请先补充明确的许可证文件。
