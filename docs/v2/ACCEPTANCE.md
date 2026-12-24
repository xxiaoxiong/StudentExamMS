# StudentExamMS V2 验收与发布裁决（机械生成）

> 生成时间：2026-12-23T14:51:44.319Z
> 基线：StudentExamMS 历史教师专用版：产品重构与 Agent 升级任务书 V2.0
> 本文件由 `node scripts/generate-v2-reports.mjs` 从 `docs/v2/ledger.json`、`docs/v2/evidence/v2-test-evidence.json`、`docs/v2/evidence/package-binding.json` 机械生成；发布状态不可手改。

## 发布裁决

**LOCAL_PREVIEW_READY**

| 门槛 | 结果 |
|---|---|
| testsFresh | PASS/TRUE |
| unitOk | PASS/TRUE |
| integrationOk | PASS/TRUE |
| goldenOk | PASS/TRUE |
| e2eOk | PASS/TRUE |
| offlineOk | PASS/TRUE |
| privacyOk | PASS/TRUE |
| packageBuilt | PASS/TRUE |
| packageBoundToSource | PASS/TRUE |
| packageBoundToOffline | PASS/TRUE |
| cleanEnvRecorded | FALSE |
| p0AllDone | PASS/TRUE |
| historyTasksAllDone | FALSE |
| aiAllDone | FALSE |
| realModelVerified | FALSE |

### 阻断项（如实记录，不伪造通过）

- history V2-605=BLOCKED_ENV
- clean Windows environment acceptance not completed

## 任务状态汇总

| 状态 | 数量 |
|---|---:|
| BLOCKED_AUTH | 2 |
| BLOCKED_ENV | 1 |
| DEFERRED_BY_SCOPE | 1 |
| DONE | 51 |

## 阶段门禁

| 门禁 | 自身 | 链式 | 未完成项 |
|---|---|---|---|
| G0 基线、范围、夹具与原型 | PASS | PASS | — |
| G1 历史单科化、范围一致性与导航 | PASS | PASS | — |
| G2 导入快速通道与首个成功任务 | PASS | PASS | — |
| G3 考试、学生与教学闭环 | PASS | PASS | — |
| G4 框架模型型 AI 主链路 | BLOCKED_EXTERNAL | BLOCKED_EXTERNAL | V2-405:BLOCKED_AUTH V2-409:BLOCKED_AUTH |
| G5 限定复杂 Agent 与持久化 | PASS | NOT_PASSED | — |
| G6 迁移、打包、离线与发布裁决 | BLOCKED_EXTERNAL | BLOCKED_EXTERNAL | V2-605:BLOCKED_ENV |

## 测试与产物绑定

```json
{
  "schemaVersion": 2,
  "generatedAt": "2026-12-24T03:09:23.178Z",
  "sourceFingerprint": "ddbb81646a670c736c9973f69fc4ec9a1c025c4c01c8ac8a424d710c1f8aac14",
  "sourceStableDuringVerification": true,
  "tests": {
    "freshForCurrentSource": true,
    "unit": "PASS",
    "integration": "PASS",
    "golden": "PASS",
    "e2e": "PASS",
    "offline": "PASS",
    "privacy": "PASS",
    "typecheck": "PASS",
    "lint": "PASS",
    "hygiene": "PASS",
    "layout": "PASS",
    "installedUpgrade": "PASS",
    "offlineInstall": "PASS",
    "cleanVm": "NOT_RUN"
  },
  "cleanVmTested": false,
  "commands": [
    {
      "name": "typecheck",
      "command": "npm.cmd run typecheck",
      "exitCode": 0,
      "durationMs": 8222,
      "status": "PASS"
    },
    {
      "name": "lint",
      "command": "npm.cmd run lint",
      "exitCode": 0,
      "durationMs": 5882,
      "status": "PASS"
    },
    {
      "name": "unit",
      "command": "npm.cmd run test",
      "exitCode": 0,
      "durationMs": 26744,
      "status": "PASS"
    },
    {
      "name": "integration",
      "command": "npm.cmd run test:integration",
      "exitCode": 0,
      "durationMs": 129330,
      "status": "PASS"
    },
    {
      "name": "golden",
      "command": "npm.cmd run test:golden",
      "exitCode": 0,
      "durationMs": 8208,
      "status": "PASS"
    },
    {
      "name": "package",
      "command": "npm.cmd run package",
      "exitCode": 0,
      "durationMs": 37071,
      "status": "PASS"
    },
    {
      "name": "e2e",
      "command": "C:\\Users\\Administrator\\AppData\\Local\\fnm_multishells\\73708_1798024791106\\node.exe scripts/run-e2e.mjs",
      "exitCode": 0,
      "durationMs": 48462,
      "status": "PASS"
    },
    {
      "name": "layout",
      "command": "C:\\Users\\Administrator\\AppData\\Local\\fnm_multishells\\73708_1798024791106\\node.exe scripts/v2-capture-screenshots.mjs",
      "exitCode": 0,
      "durationMs": 71503,
      "status": "PASS"
    },
    {
      "name": "offline",
      "command": "C:\\Users\\Administrator\\AppData\\Local\\fnm_multishells\\73708_1798024791106\\node.exe scripts/v2-offline-sockets.mjs",
      "exitCode": 0,
      "durationMs": 37505,
      "status": "PASS"
    },
    {
      "name": "hygiene",
      "command": "C:\\Users\\Administrator\\AppData\\Local\\fnm_multishells\\73708_1798024791106\\node.exe scripts/v2-audit-package.mjs",
      "exitCode": 0,
      "durationMs": 299,
      "status": "PASS"
    },
    {
      "name": "privacy",
      "command": "npm.cmd run privacy:scan",
      "exitCode": 0,
      "durationMs": 370,
      "status": "PASS"
    }
  ],
  "artifacts": {
    "performanceBound": true,
    "layoutCheckBound": true,
    "offlineAsarSha256": "77269940e18b92fe8cb63a290c0546fa37b86008833e061fe468dbd85b5210dd",
    "installerReportSuccess": true,
    "installerUpgradeSuccess": true
  },
  "notes": [
    "所有测试结果由 scripts/v2-run-verification.mjs 在单一源码状态下按顺序真实执行并记录退出码。",
    "HISTORY_RELEASE_READY 还要求干净 Windows 目标机实测；本机有开发工具，cleanVm 保持 NOT_RUN / false，不冒充通过。",
    "真实批准模型验收未在本次无凭据环境执行；AI 运行时使用 fake-provider/fixture 安全回放与本地确定性验收，真实模型保持待补测。"
  ],
  "package": {
    "schemaVersion": 2,
    "generatedAt": "2026-12-24T03:09:23.179Z",
    "version": "2.0.0",
    "sourceFingerprint": "ddbb81646a670c736c9973f69fc4ec9a1c025c4c01c8ac8a424d710c1f8aac14",
    "built": true,
    "appAsarPath": "out/study-track-win32-x64/resources/app.asar",
    "appAsarSha256": "77269940e18b92fe8cb63a290c0546fa37b86008833e061fe468dbd85b5210dd",
    "appAsarSizeBytes": 182893243,
    "builtAt": "2026-12-24T03:06:54.998Z",
    "setupPath": "out/make/squirrel.windows/x64/StudyTrack-2.0.0-Setup.exe",
    "setupSha256": "647175177bff1f1554c3d91685090a02650461a58de533a0519fbde8ed1333d2",
    "boundToOfflineEvidence": true,
    "boundToCurrentSourceFingerprint": true,
    "packageStep": "PASS",
    "offlineStep": "PASS"
  }
}
```

## 外部阻塞与后续补测方法

- **V2-405 LangChain agent 真实主链路**（BLOCKED_AUTH）：当前环境未提供经批准外部模型服务的可用凭据/API Key，无法执行真实模型多轮历史事实/进退步/题型工具请求验收；按任务书不得用 fake-provider/本地确定性结果冒充真实模型验收。；补测/下一步：在设置中配置经批准的 OpenAI 兼容模型与凭据后，用真实模型运行历史多轮工具调用用例，核验证据卡/数据版本/预算/拒绝外发，并更新本任务与 V2-409 证据。
- **V2-409 AI 运行可靠性与评测**（BLOCKED_AUTH）：真实批准模型下的可靠性/红队/多轮评测未执行：环境缺少经批准外部模型凭据；fake-policy 失败注入与本地确定性离线验收已单独记录，不冒充真实模型结果。；补测/下一步：获得真实模型授权后执行 AI 场景分类评测（多轮/退步/题型/阈值/范围/拒答/限流/超时/预算）并写入 v2-test-evidence.json。
- **V2-605 本地离线、安装/升级/卸载**（BLOCKED_ENV）：缺少无 Node/npm/构建工具的干净 Windows 11 目标机或虚拟机，无法完成“干净目标机无开发依赖”终验；本机已完成最终包离线 0 外连、Squirrel 全新安装/1.0.1→2.0.0 升级保留/卸载数据保留/备份恢复等本地验证。；补测/下一步：在干净 Windows 11 环境运行 scripts/clean-machine 便携验收工具（安装最终 Setup，验证启动/离线/恢复/卸载），将报告与最终安装包哈希绑定后更新此任务与发布裁决。

## V1 账本关系

- V1 账本 `docs/execution/ledger.json` 与 83 份证据文件保持原样、不改写；V1 旧发布裁决仍为 NOT_READY，不冒充 V1 READY。
- 本 V2 账本为独立 `schemaVersion: 2`，发布裁决使用本文件与 `docs/v2/TASKS.md` 的 V2 机械公式。
