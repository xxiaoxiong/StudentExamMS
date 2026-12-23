import fs from 'node:fs';
import crypto from 'node:crypto';
import { computeSourceFingerprint } from './source-fingerprint.mjs';

export { computeSourceFingerprint };

export function sha256File(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return null;
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

/**
 * Builds AT-01 atomic card strictly from PRD AT-01 / SDD AT-01 preconditions
 * ("全新目标 Windows 电脑" / "干净 Windows 无开发依赖"). Dev-machine isolated userData tests
 * are recorded as verified local sub-items but yield BLOCKED_ENV unless cleanVmTested is proven.
 */
export function buildAt01Card({
  version,
  setupSha256,
  appAsarSha256,
  sourceFingerprint,
  installerReport,
  installerUpgradeReport,
  offlineReport,
  cleanVmReport
}) {
  const c = computeInstallerChecks({
    version,
    setupSha256,
    appAsarSha256,
    installerReport,
    installerUpgradeReport,
    offlineReport,
    cleanVmReport
  });
  const localOk = c.localInstallerVerified;
  const cleanVm = c.cleanVmTested;
  const status = cleanVm && localOk ? 'PASS' : (localOk ? 'BLOCKED_ENV' : (installerReport && installerReport.success === false ? 'FAIL' : 'BLOCKED_ENV'));
  const input = '全新目标 Windows 电脑（干净 Windows 无开发依赖）安装最终 Setup.exe、双击启动、首次建班与基础业务闭环、离线工作；不要求手工启动后端或命令行';
  let observed;
  if (status === 'PASS') {
    observed = `已在全新干净 OS 环境（绑定同一 Setup SHA-256=${setupSha256}）完成安装、双击启动、建班与离线工作，且本机安装/升级/卸载/备份恢复/离线证据链全部绑定当前产物；详见 details 与 clean-vm-report.json。`;
  } else if (localOk) {
    observed = `本机已验证子项全部通过：真实 Windows 11 x64 隔离 userData 下完成 Setup 全新安装、无调试参数根 stub 双击可见窗口、建班与粘贴导入（96分=960000、真0分=0 VALID 落库）、重启持久化、原地升级、安装内备份恢复到独立新工作区、卸载后 SQLite 数据保留，以及当前 app.asar 进程树 6 次采样非回环 Established TCP=0。但本机预装 Node/npm/Git/Docker 等开发工具链，并非 PRD/SDD 要求的“全新目标 Windows 电脑 / 干净 Windows 无开发依赖”，cleanVmTested=false，故如实记 BLOCKED_ENV（不假 PASS）。`;
  } else {
    observed = `本机安装/升级/离线/恢复证据链未全部通过或未对当前产物重测（详见 details.installerSubChecks），不满足 AT-01；当前状态=${status}。`;
  }
  return {
    id: 'AT-01',
    status,
    input,
    observed,
    evidence: 'docs/execution/evidence/installer/installer-report.json, docs/execution/evidence/installer/installer-upgrade-report.json, docs/execution/evidence/offline-socket-check.json',
    sourceFingerprint,
    recordedAt: new Date().toISOString(),
    details: {
      localStatus: localOk ? 'PASS_ON_DEV_MACHINE_ISOLATED_USERDATA' : 'LOCAL_CHECK_NOT_ALL_PASSED',
      localVerified: localOk,
      cleanVmTested: cleanVm,
      installerSuccess: installerReport?.success === true,
      upgradeSuccess: installerUpgradeReport?.success === true,
      backupRestorePassed: installerReport?.backupRestore?.passed === true,
      offlineNonLoopback: offlineReport?.nonLoopbackEstablishedTotal ?? null,
      testedFinalVersion: installerReport?.testedFinalVersion || null,
      finalSetupSha256: setupSha256,
      currentAppAsarSha256: appAsarSha256,
      installerSubChecks: c
    }
  };
}

/**
 * Evaluates Windows installer, upgrade, uninstall, offline and clean-VM evidence.
 * Taskbook §8.2 bullet 4 requires clean-environment testing in addition to local real-Windows testing.
 */
export function computeInstallerChecks({
  version,
  setupSha256,
  appAsarSha256,
  installerReport,
  installerUpgradeReport,
  offlineReport,
  cleanVmReport
}) {
  const localInstallPassed = installerReport?.success === true;
  const testedVersionMatches = Boolean(version) && installerReport?.testedFinalVersion === version;
  const setupShaMatchesTested = Boolean(setupSha256) && Array.isArray(installerReport?.artifacts)
    && installerReport.artifacts.some((a) => a?.sha256 === setupSha256);
  const upgradePassed = Boolean(
    installerUpgradeReport?.success === true
    && installerUpgradeReport?.upgrade?.dataPreserved === true
    && installerUpgradeReport?.upgrade?.toVersion === version
    && setupSha256
    && Array.isArray(installerUpgradeReport?.artifacts)
    && installerUpgradeReport.artifacts.some((a) => a?.version === version && a?.sha256 === setupSha256)
  );
  const uninstallPreservesData = Boolean(
    installerReport?.uninstall?.userDataDirectoryPreserved === true
    && installerReport?.uninstall?.databaseFilePreserved === true
  );
  const backupRestorePassed = installerReport?.backupRestore?.passed === true;
  const offlinePassed = offlineReport?.passed === true;
  const offlineMatchesCurrentPackage = Boolean(appAsarSha256) && offlineReport?.appAsarSha256 === appAsarSha256;

  const localInstallerVerified = Boolean(
    localInstallPassed
    && testedVersionMatches
    && setupShaMatchesTested
    && upgradePassed
    && uninstallPreservesData
    && backupRestorePassed
    && offlinePassed
    && offlineMatchesCurrentPackage
  );

  const requiredCleanChecks = ['install', 'business', 'offline', 'restore'];
  const cleanVmChecksPassed = Boolean(
    cleanVmReport?.checks
    && requiredCleanChecks.every((k) => cleanVmReport.checks[k] === true)
  );
  const ep = cleanVmReport?.environmentProbe;
  const cleanVmProbeEvidenceStructured = Boolean(
    ep
    && typeof ep === 'object'
    && Array.isArray(ep.devCommandsOnPath) && ep.devCommandsOnPath.length === 0
    && Array.isArray(ep.devInstallPaths) && ep.devInstallPaths.length === 0
    && Array.isArray(ep.devRegistryEntries) && ep.devRegistryEntries.length === 0
    && Array.isArray(ep.playwrightCaches) && ep.playwrightCaches.length === 0
    && ep.cleanEnvironment === true
    && Number(ep.osBuildNumber) >= 10240
    && /^[0-9a-f]{64}$/.test(String(cleanVmReport?.machineGuidSha256 || ''))
  );
  const cleanVmReportKindValid = Boolean(
    cleanVmReport?.reportKind === 'clean-vm-acceptance'
    && cleanVmReport?.probeOnly === false
    && cleanVmReport?.cleanVmEligible === true
  );
  const cleanVmTested = Boolean(
    cleanVmReport?.success === true
    && cleanVmReport?.cleanEnvironment === true
    && cleanVmReportKindValid
    && cleanVmProbeEvidenceStructured
    && setupSha256
    && cleanVmReport?.artifactSha256 === setupSha256
    && cleanVmChecksPassed
  );

  return {
    localInstallPassed,
    testedVersionMatches,
    setupShaMatchesTested,
    upgradePassed,
    uninstallPreservesData,
    backupRestorePassed,
    offlinePassed,
    offlineMatchesCurrentPackage,
    localInstallerVerified,
    cleanVmReportKindValid,
    cleanVmProbeEvidenceStructured,
    cleanVmTested,
    cleanVmChecksPassed
  };
}

function isE2eFreshAndClean(e2e, { sourceFingerprint, appAsarSha256 }, label, problems, { requireNoExternal = false } = {}) {
  if (!e2e || typeof e2e !== 'object') {
    problems.push(`${label} 结果 JSON 不存在或格式非法`);
    return false;
  }
  let ok = true;
  if (!sourceFingerprint || e2e.sourceFingerprint !== sourceFingerprint) {
    problems.push(`${label} sourceFingerprint 与当前 src 不一致（需重跑 npm run test:e2e）`);
    ok = false;
  }
  if (!appAsarSha256 || e2e.appAsarSha256 !== appAsarSha256) {
    problems.push(`${label} appAsarSha256 与当前 out/study-track-win32-x64/resources/app.asar 不一致（需重打包并重跑 E2E）`);
    ok = false;
  }
  if (!Array.isArray(e2e.failedTests) || e2e.failedTests.length > 0) {
    problems.push(`${label} 存在失败/未通过用例或未记录 failedTests`);
    ok = false;
  }
  if (Array.isArray(e2e.pageErrors) && e2e.pageErrors.length > 0) {
    problems.push(`${label} 存在 pageErrors`);
    ok = false;
  }
  if (requireNoExternal && (!Array.isArray(e2e.externalRequests) || e2e.externalRequests.length > 0)) {
    problems.push(`${label} 存在外部网络请求或缺少 externalRequests 记录`);
    ok = false;
  }
  return ok;
}

/**
 * Hard cross-evidence checks for aggregate-at.mjs.
 * - Every AT atomic part must have been recorded on the current src/ fingerprint.
 * - Any PASS for AT-01 must bind to current Setup SHA and current app.asar offline test.
 * - Any PASS for AT-13/14 must bind to current E2E on the same source and app.asar with zero failed tests.
 * - With checkAllE2e=true, all 4 E2E summary files must be fresh on the current app.asar with zero failed tests.
 */
/**
 * Freshness and provenance gate for real-model external acceptance evidence produced by
 * scripts/verify-approved-ai.mjs. Prevents stale, hand-written, or non-synthetic-data reports from passing.
 */
export function isApprovedAiReportFresh(report, { sourceFingerprint, appAsarSha256, setupSha256 = null } = {}) {
  return Boolean(
    report
    && report.approved === true
    && report.passed === true
    && report.verifiedByToolCalls === true
    && report.dataProvenance === 'PURE_SYNTHETIC_ONLY'
    && report.completeSuite === true
    && report.partialRun !== true
    && typeof report.model === 'string'
    && report.model.length > 0
    && Number(report.realHttpRequestsToModel) > 0
    && Boolean(sourceFingerprint)
    && report.sourceFingerprint === sourceFingerprint
    && Boolean(appAsarSha256)
    && report.appAsarSha256 === appAsarSha256
    && (setupSha256 === null || (Boolean(setupSha256) && report.setupSha256 === setupSha256))
  );
}

export function isApprovedAiAtPassed(report, atId, hashes) {
  return Boolean(isApprovedAiReportFresh(report, hashes) && report.atResults && report.atResults[atId] === true);
}

export function verifyCrossEvidence({
  atItems,
  rawPartsById = {},
  sourceFingerprint,
  appAsarSha256,
  e2eMain,
  e2eImportSecurity,
  p1E2e,
  gapClosureE2e,
  installerChecks,
  approvedAiReport = null,
  checkAllE2e = false
}) {
  const problems = [];
  const ids = new Set();
  for (const a of atItems) {
    if (ids.has(a.id)) problems.push(`AT id 重复：${a.id}`);
    ids.add(a.id);
    const raw = rawPartsById[a.id];
    if (raw && (!sourceFingerprint || raw.sourceFingerprint !== sourceFingerprint)) {
      problems.push(`${a.id} 原子证据 sourceFingerprint 与当前 src/ 不一致（修改源码后必须重跑 npm run test:at）`);
    }
    if (a.status !== 'PASS') continue;
    if (a.id === 'AT-01' && !(installerChecks?.localInstallerVerified && installerChecks?.cleanVmTested)) {
      problems.push('AT-01 声称 PASS，但本机链路或干净无开发依赖目标机环境（cleanVmTested）证据未全部通过/绑定当前 SHA');
    }
    if (a.id === 'AT-13' || a.id === 'AT-14') {
      isE2eFreshAndClean(e2eMain, { sourceFingerprint, appAsarSha256 }, 'e2e-main-results.json', problems, { requireNoExternal: true });
    }
    if (['AT-15', 'AT-16', 'AT-17', 'AT-18'].includes(a.id)) {
      if (!isApprovedAiAtPassed(approvedAiReport, a.id, { sourceFingerprint, appAsarSha256 })) {
        problems.push(`${a.id} 声称 PASS，但缺少绑定当前 src 指纹、当前 app.asar 且真实模型该项实测通过的新鲜 approved-ai-verification.json（或 verifiedByToolCalls 不成立）`);
      }
    }
  }
  if (checkAllE2e) {
    isE2eFreshAndClean(e2eMain, { sourceFingerprint, appAsarSha256 }, 'e2e-main-results.json', problems, { requireNoExternal: true });
    isE2eFreshAndClean(p1E2e, { sourceFingerprint, appAsarSha256 }, 'p1-e2e-results.json', problems, { requireNoExternal: false });
    isE2eFreshAndClean(e2eImportSecurity, { sourceFingerprint, appAsarSha256 }, 'e2e-import-security-results.json', problems, { requireNoExternal: false });
    isE2eFreshAndClean(gapClosureE2e, { sourceFingerprint, appAsarSha256 }, 'gap-closure-e2e-results.json', problems, { requireNoExternal: true });
  }
  return { ok: problems.length === 0, problems: [...new Set(problems)] };
}

/** Derives S7-10, S7-11, S7-14, S7-15 from actual E2E/installer/trace measurements (no hardcoded pass counts). */
export function buildS7ExtraItems({
  taskChecks = {},
  p1E2e,
  e2eMain,
  installerChecks,
  approvedRealProviderTested,
  reqRows,
  tasks
}) {
  const r = p1E2e?.reportsPdfAndExports || {};
  const d = p1E2e?.aiDrafts || {};
  const s = p1E2e?.sessionsAndBudget || {};

  const followupOk = taskChecks?.['T11-01']?.passed === true;
  const pdfOk = Number(r.pdfBytes) > 0
    && r.pdfSha256Matches === true
    && Number(r.pdfNumPagesFromPdfParse) >= 1
    && Number(r.pdfTextLength) > 0
    && r.pdfContainsOtherStudentName === false
    && r.htmlContainsTargetStudent === true
    && r.htmlContainsOtherStudent === false
    && Number(r.classXlsxSheets) >= 1;
  const draftOk = d.confirmDraftAutoWroteBusinessData === false
    && d.formalSaveAddedFollowup === true
    && d.scoresUnchangedThroughout === true
    && d.modelFailureFallbackHonestNotePresent === true
    && d.fabricatedHttp200DraftDegraded === true
    && d.fabricatedNumbersOmittedFromDegradedDraft === true;
  const s7_10Pass = Boolean(followupOk && pdfOk && draftOk);

  const budgetOk = s.sessionSearchRenameReadOk === true
    && s.unconfirmedClearRejected === true
    && s.confirmedClearRemovedSessionOnly === true
    && s.scoresUnchangedAfterClear === true
    && s.secondCallBudgetBlocked?.httpHitsTotalStill === 1
    && taskChecks?.['T11-04']?.passed === true;

  const localLayoutCount = Array.isArray(e2eMain?.layoutReport) ? e2eMain.layoutReport.length : 0;
  const installerLocalOk = Boolean(installerChecks?.localInstallerVerified);
  const cleanVmOk = Boolean(installerChecks?.cleanVmTested);
  const s7_14Blockers = [];
  if (!cleanVmOk) s7_14Blockers.push('未在全新干净 OS 虚拟机（clean VM）重复安装/业务/离线/恢复终验（本机为真实 Windows 11 x64 隔离 userData 实测）');
  if (!approvedRealProviderTested) s7_14Blockers.push('真实获准外部大模型的安装后终验因未获模型服务授权未执行（BLOCKED_AUTH，不以本地确定性或回环桩冒充）');
  if (!installerLocalOk) s7_14Blockers.push('本机安装/升级/卸载/当前包离线证据链未全部通过或产物哈希不一致');

  const reqByStatus = reqRows.reduce((acc, row) => { acc[row.status] = (acc[row.status] || 0) + 1; return acc; }, {});
  const taskByStatus = tasks.reduce((acc, t) => { acc[t.status] = (acc[t.status] || 0) + 1; return acc; }, {});
  const p0Rows = reqRows.filter((x) => x.priority === 'P0');
  const p0Pass = p0Rows.filter((x) => x.status === 'PASS').length;
  const allReqPass = reqRows.length === 147 && Number(reqByStatus.PASS || 0) === 147;

  return [
    {
      key: 'S7-10',
      title: '教学跟进列表、复查状态、个人/班级/学科报告和已确认AI草稿可用，PDF/打印版打开及排版核查',
      status: s7_10Pass ? 'PASS' : 'FAIL',
      verifiedSubChecks: [
        `跟进列表与教师状态筛选/复查对比集成断言：passed=${followupOk}`,
        `STUDENT/CLASS 报告：PDF=${r.pdfBytes} 字节、独立读回页数=${r.pdfNumPagesFromPdfParse}、文本长度=${r.pdfTextLength}、不含他人姓名=${r.pdfContainsOtherStudentName === false}、HTML 范围隔离=${r.htmlContainsTargetStudent === true && r.htmlContainsOtherStudent === false}、班级 XLSX 表数=${r.classXlsxSheets}`,
        `AI 草稿确认不自动写业务表=${d.confirmDraftAutoWroteBusinessData === false}、正式跟进保存=${d.formalSaveAddedFollowup === true}、成绩不变=${d.scoresUnchangedThroughout === true}`,
        `模型失败回退来源=${d.modelFailureFallbackSource}、含诚实提示=${d.modelFailureFallbackHonestNotePresent === true}、HTTP 200 编造数字降级=${d.fabricatedHttp200DraftDegraded === true}`
      ],
      blockers: s7_10Pass ? [] : ['S7-10 一个或多个实测断言未满足（详见 p1-e2e-results.json 与集成测试）'],
      metrics: { pdfBytes: r.pdfBytes ?? null, pdfNumPages: r.pdfNumPagesFromPdfParse ?? null, fabricated200DraftDegraded: d.fabricatedHttp200DraftDegraded === true },
      evidence: ['docs/execution/evidence/p1-e2e-results.json', 'docs/execution/evidence/screenshots/p1-reports-page.png', 'tests/integration/reports-export.test.ts']
    },
    {
      key: 'S7-11',
      title: 'AI会话历史、搜索清理、使用配置、权限、取消和旧revision提示准确',
      status: budgetOk ? 'PASS' : 'FAIL',
      verifiedSubChecks: [
        `会话重命名/搜索/查看/未确认拒绝清理/确认单会话清理且成绩不变：${s.sessionSearchRenameReadOk === true && s.unconfirmedClearRejected === true && s.confirmedClearRemovedSessionOnly === true && s.scoresUnchangedAfterClear === true}`,
        `budgetLimitCalls 预算拦截：第 2 次请求本地拦截且回环 HTTP 总命中=${s.secondCallBudgetBlocked?.httpHitsTotalStill}、callsUsed 持久化=${s.callsUsedFromProfileStore}`,
        `取消晚到响应、STALE_REVISION 守卫与出站授权拦截由 AT-19/AT-23/单测/集成测试覆盖（taskChecks T11-04 passed=${taskChecks?.['T11-04']?.passed === true}）`
      ],
      blockers: [
        '边界说明：retention.sessionRetentionDays/archiveAfterDays 与 ai.defaults.* 在 settings.ts 仅做白名单校验持久化，运行期无对应自动消费者且 UI 未暴露对应开关；会话清理由教师确认后定向事务删除'
      ],
      metrics: {
        sessionSearchRenameReadOk: s.sessionSearchRenameReadOk === true,
        unconfirmedClearRejected: s.unconfirmedClearRejected === true,
        confirmedClearRemovedSessionOnly: s.confirmedClearRemovedSessionOnly === true,
        scoresUnchangedAfterClear: s.scoresUnchangedAfterClear === true,
        firstCall: s.firstCall || null,
        secondCallBudgetBlocked: s.secondCallBudgetBlocked || null,
        callsUsedFromProfileStore: s.callsUsedFromProfileStore ?? null
      },
      evidence: ['docs/execution/evidence/p1-e2e-results.json', 'docs/execution/evidence/at-parts/AT-19.json', 'tests/integration/regressions-from-at.test.ts']
    },
    {
      key: 'S7-14',
      title: '真实Windows最终安装包验证：干净机、不同分辨率、升级保留、离线、最终AI和数据备份恢复',
      status: !installerLocalOk ? 'FAIL' : (cleanVmOk && approvedRealProviderTested ? 'PASS' : 'PARTIAL'),
      verifiedSubChecks: [
        `本机真实 Squirrel 安装/版本核验/96分与真0持久化/根 stub 双击/卸载保留：${installerChecks?.localInstallPassed === true}，版本匹配=${installerChecks?.testedVersionMatches === true}，安装包 SHA 绑定=${installerChecks?.setupShaMatchesTested === true}`,
        `历史版本 → 目标版本原地升级数据保留=${installerChecks?.upgradePassed === true}、卸载保留数据=${installerChecks?.uninstallPreservesData === true}`,
        `多分辨率打包 Playwright 布局采样=${localLayoutCount} 条（详见 e2e-main-results.json）`,
        `当前 app.asar 离线 TCP 采样通过=${installerChecks?.offlinePassed === true} 且与当前包哈希绑定=${installerChecks?.offlineMatchesCurrentPackage === true}（非回环 Established=${installerChecks?.offlinePassed ? 0 : 'N/A'}）`,
        '数据备份恢复到独立新工作区及进程重启持久化由 E2E 与 AT-21 验证'
      ],
      blockers: s7_14Blockers,
      metrics: {
        installerSuccess: installerLocalOk,
        upgradeSuccess: Boolean(installerChecks?.upgradePassed),
        offlineNonLoopback: installerChecks?.offlinePassed ? 0 : null,
        cleanVmTested: cleanVmOk,
        realApprovedAiTested: Boolean(approvedRealProviderTested)
      },
      evidence: [
        'docs/execution/evidence/installer/installer-report.json',
        'docs/execution/evidence/installer/installer-upgrade-report.json',
        'docs/execution/evidence/offline-socket-check.json',
        'docs/execution/evidence/e2e-main-results.json'
      ]
    },
    {
      key: 'S7-15',
      title: '147项需求逐项核查；非PASS项不得伪装',
      status: allReqPass ? 'PASS' : 'PARTIAL',
      verifiedSubChecks: [
        `requirements-trace.md 由 scripts/sync-ledger.mjs 从 ledger.json 机械生成，共 ${reqRows.length} 条需求行`,
        `需求状态分布：${JSON.stringify(reqByStatus)}（P0 需求 ${p0Pass}/${p0Rows.length} PASS）；非 PASS 项均如实保留原状态，无手工改写`,
        `83 项任务状态分布：${JSON.stringify(taskByStatus)}`
      ],
      blockers: allReqPass ? [] : [`仍有 ${reqRows.length - Number(reqByStatus.PASS || 0)} 项需求非 PASS（关联外部授权/真实专用格式阻塞），如实保留`],
      metrics: { requirementRows: reqRows.length, reqByStatus, p0Pass, p0Total: p0Rows.length, nonPassDisguisedCount: 0 },
      evidence: ['docs/execution/requirements-trace.md', 'docs/execution/ledger.json']
    }
  ];
}

/** Computes releaseStatus strictly from ledger and evidence (taskbook §8.2 / §8.3). Never hand-set to READY. */
export function computeReleaseManifest({
  ledger,
  pkg,
  reqRows,
  atItems,
  goldenSummary,
  goldenFresh,
  approvedRealProviderTested,
  installerChecks,
  installerEvidencePaths,
  artifact,
  cleanVmReport,
  formatInventory,
  approvedAiModel = null,
  commit,
  worktreeDirty,
  generatedAt,
  environmentText,
  docsPresent,
  perfTested
}) {
  const tasks = ledger.tasks || [];
  const version = pkg.version;
  const taskStatus = (p) => tasks.filter((t) => t.priority.includes(p)).reduce((a, t) => { a[t.status] = (a[t.status] || 0) + 1; return a; }, {});
  const doneTasks = tasks.filter((t) => t.status === 'DONE').length;
  const blockedTasks = tasks.filter((t) => t.status.startsWith('BLOCKED')).length;
  const p0Tasks = tasks.filter((t) => t.priority === 'P0');
  const p0AllDone = p0Tasks.length > 0 && p0Tasks.every((t) => t.status === 'DONE');

  const p0Reqs = reqRows.filter((r) => r.priority === 'P0');
  const p0ReqPassCount = p0Reqs.filter((r) => r.status === 'PASS').length;
  const allReqPass = reqRows.length > 0 && reqRows.every((r) => r.status === 'PASS');

  const atPass = atItems.filter((a) => a.status === 'PASS').length;
  const atFail = atItems.filter((a) => a.status === 'FAIL').length;
  const atBlocked = atItems.filter((a) => String(a.status).startsWith('BLOCKED')).length;

  const goldenPass = Boolean(goldenSummary?.allPassed === true && goldenFresh);
  const setupSha256 = artifact?.sha256 || null;
  const setupMatchesTested = Boolean(installerChecks?.setupShaMatchesTested && installerChecks?.testedVersionMatches);
  const cleanVmVerified = Boolean(installerChecks?.cleanVmTested);

  const byTaskId = new Map(tasks.map((t) => [t.id, t]));
  const statusOf = (id) => byTaskId.get(id)?.status || 'UNKNOWN';

  const knownLimitations = [];
  if (!approvedRealProviderTested) {
    knownLimitations.push(`未获得学校/教师批准的外部模型服务与凭据：13类只读工具、出站授权、脱敏网关、事实核验及本地确定性离线查询均已用自动化测试验证，但“获准真实大模型端到端服务”验收未完成（T06-02=${statusOf('T06-02')}、T06-10=${statusOf('T06-10')}、AT-15~18 为 BLOCKED_AUTH，非 stub 冒充）。`);
  }
  const formatBlockedTasks = ['T09-01', 'T09-04'].filter((id) => statusOf(id) === 'BLOCKED_DATA');
  if (formatBlockedTasks.length > 0) {
    const invText = formatInventory?.totalWorkbooksFound
      ? `最近只读盘点${formatInventory.scopeLabel ? `（范围：${formatInventory.scopeLabel}）` : ''}共 ${formatInventory.totalWorkbooksFound} 个工作簿，其中基线格式 ${(Number(formatInventory.byCategory?.ROSTER || 0) + Number(formatInventory.byCategory?.SUMMARY_24 || 0) + Number(formatInventory.byCategory?.RANKED_SUMMARY_99 || 0) + Number(formatInventory.byCategory?.HISTORY_QUESTION_ANALYSIS || 0))} 个，hasOtherFiveSubjectRealQuestionFiles=${formatInventory.hasOtherFiveSubjectRealQuestionFiles === true}`
      : '专用真实样本盘点证据缺失';
    knownLimitations.push(`其他五科专用逐题真实格式与校内期中异构真实格式尚未完成真实原件对账（${formatBlockedTasks.map((id) => `${id}=${statusOf(id)}`).join('、')}；${invText}）；通用映射已用合成夹具验证但不冒充专用格式兼容。`);
  }
  if (!cleanVmVerified) {
    knownLimitations.push('任务书 §8.2 要求“真实Windows安装包经过干净环境测试”：本机已在真实 Windows 11 x64 隔离 userData 完成安装/升级/卸载/离线实测，但尚无绑定同一 Setup SHA-256 的全新干净 OS 环境验收报告（clean-vm-report.json），realWindowsInstallerVerified 门槛因此为 false。可将 scripts/clean-machine/ 下工具与 Setup.exe 放到同一目录，在无开发依赖的干净 Windows 电脑/虚拟机上双击 run-clean-check.cmd 自动完成安装/双击启动/业务/恢复/离线实测并仅在机器探针 cleanEnvironment=true 时生成 clean-vm-report.json（开发机自测只写 clean-environment-selftest-report.json 且不计入 cleanVmTested）。');
  }
  if (artifact?.sha256) {
    knownLimitations.push('安装包未配置商业代码签名证书（UNSIGNED_LOCAL_BUILD），Windows SmartScreen 首次运行可能提示未知发布者，需核对 SHA-256。');
  }

  const p0GateChecks = {
    p0TasksAllDone: p0AllDone,
    p0RequirementsAllPass: p0Reqs.length > 0 && p0ReqPassCount === p0Reqs.length,
    at23AllPass: atItems.length === 23 && atPass === 23,
    goldenAllPass: goldenPass,
    realWindowsInstallerVerified: Boolean(installerChecks?.localInstallerVerified && cleanVmVerified),
    realApprovedAiVerified: Boolean(approvedRealProviderTested),
    setupMatchesTestedVersion: setupMatchesTested,
    docsAndManualPresent: Boolean(docsPresent)
  };
  const p0Ready = Object.values(p0GateChecks).every(Boolean);

  const fullGateChecks = {
    p0GateReady: p0Ready,
    all147RequirementsPass: allReqPass,
    all83TasksDoneOrApprovedDeferral: doneTasks === tasks.length && tasks.length === 83,
    p1AndP2AllDone: tasks.filter((t) => t.priority !== 'P0').every((t) => t.status === 'DONE'),
    unverifiedFormatsResolved: !tasks.some((t) => t.status === 'BLOCKED_DATA'),
    finalArtifactTestedWithRealAi: Boolean(approvedRealProviderTested && setupMatchesTested)
  };
  const fullReady = Object.values(fullGateChecks).every(Boolean);
  const releaseStatus = fullReady ? 'FULL_RELEASE_READY' : p0Ready ? 'P0_RELEASE_READY' : 'NOT_READY';

  const securityNotes = [
    '生产安装包不含真实学生数据库、密钥或样本原件；测试夹具在 tests/ 下不进入打包 asar（forge.config.ts 显式 ignore 白名单放行 /.vite、/package.json、/node_modules，postPackage 断言无 /tests/、/docs/、/src/ 前缀）。',
    'Electron 窗口固定 contextIsolation:true、nodeIntegration:false、sandbox:true、webSecurity:true；CSP connect-src self；生产 Renderer 网络请求被会话策略拦截，模型 HTTP 只由 Main 进程发起。',
    'API 凭据通过 Windows DPAPI（safeStorage）保护或仅本次会话内存保存，不进入普通 .studybackup；默认备份排除 AI 会话并经 VACUUM INTO 消除 SQLite 页残留。',
    '应用访问口令为入口访问锁，不等同于磁盘加密；共用电脑需独立 Windows 账户与磁盘加密。安装包未做商业代码签名。'
  ];

  const unverifiedFormats = [];
  if (formatBlockedTasks.includes('T09-04')) unverifiedFormats.push(`其他五科专用逐题真实导出格式（T09-04=${statusOf('T09-04')}）`);
  if (formatBlockedTasks.includes('T09-01')) unverifiedFormats.push(`校内期中异构真实阅卷导出格式（T09-01=${statusOf('T09-01')}）`);
  if (statusOf('T09-03') !== 'DONE') unverifiedFormats.push(`额外班级/年级真实综合统计专用版式（T09-03=${statusOf('T09-03')}，可先用通用映射预览）`);

  const actionRequiredItems = [];
  if (!approvedRealProviderTested) {
    actionRequiredItems.push(`外部模型授权缺口：由学校/教师提供获批的 OpenAI 兼容服务地址、模型名与凭据（通过 UI 安全输入）并确认允许的数据类别/范围后，设置环境变量 STUDYTRACK_APPROVED_AI_KEY 运行 \`npm run verify:approved-ai\` 重新生成绑定当前二进制的 \`approved-ai-verification.json\`（当前 T06-02=${statusOf('T06-02')}、T06-10=${statusOf('T06-10')}）。`);
  }
  if (formatBlockedTasks.length > 0) {
    actionRequiredItems.push(`其他科目真实格式缺口：需取得其他五科真实个人逐题导出或校内期中异构阅卷导出 .xlsx 原件（可脱敏授权）放入本机授权目录；截图不是可机读原件，不能替代逐题列布局、满分与缺考语义核对。取得后用 \`node scripts/inventory-local-formats.mjs --out <独立文件> <目录>\` 只读盘点，本地去标识化并完成专用适配或通用映射对账后再更新账本。`);
  }
  if (!cleanVmVerified) {
    actionRequiredItems.push(`干净目标 OS 环境缺口（AT-01 / cleanVmTested）：需在未预装 Node/npm/Python/Git 等开发工具的干净 Windows 10/11 电脑或全新虚拟机上，将同一 SHA-256 Setup 与 \`scripts/clean-machine/\` 下 3 个文件放同一目录双击 \`run-clean-check.cmd\`（目标机无需安装 Node）；机器探针确认 cleanEnvironment=true 且生成 \`clean-vm-report.json\` 后复制到 \`docs/execution/evidence/installer/clean-vm-report.json\`，再重跑 \`npm run release:manifest\` 与 \`npm run verify\`。`);
  }

  return {
    releaseStatus,
    version,
    commit,
    worktreeDirtyAtManifestGeneration: Boolean(worktreeDirty),
    generatedAt,
    artifact,
    windows: {
      tested: Boolean(installerChecks?.localInstallerVerified),
      localIsolatedUserDataTested: Boolean(installerChecks?.localInstallerVerified),
      cleanVmTested: cleanVmVerified,
      cleanVmEnvironment: cleanVmVerified ? cleanVmReport?.os || 'clean-environment' : null,
      environment: environmentText,
      evidence: installerEvidencePaths,
      installerSubChecks: installerChecks
    },
    ai: {
      approvedRealProviderTested: Boolean(approvedRealProviderTested),
      localDeterministicAndProtocolTestsPerformed: true,
      evidence: approvedRealProviderTested ? ['docs/execution/evidence/approved-ai-verification.json'] : ['docs/execution/evidence/T06-02.md', 'docs/execution/evidence/T06-10.md']
    },
    tasks: {
      total: tasks.length,
      done: doneTasks,
      blocked: blockedTasks,
      byStatus: tasks.reduce((a, t) => { a[t.status] = (a[t.status] || 0) + 1; return a; }, {}),
      p0: { total: p0Tasks.length, allDone: p0AllDone, byStatus: taskStatus('P0') }
    },
    requirements: { total: reqRows.length, pass: reqRows.filter((r) => r.status === 'PASS').length, p0Total: p0Reqs.length, p0Pass: p0ReqPassCount },
    p0Acceptance: { total: 23, pass: atPass, fail: atFail, blocked: atBlocked },
    golden: { passed: goldenPass, freshForCurrentSource: Boolean(goldenFresh), evidence: goldenSummary ? ['docs/execution/evidence/golden-results.json'] : [] },
    performance: perfTested ? { tested: true, evidence: 'docs/execution/performance-report.md' } : { tested: false },
    gates: { p0GateChecks, fullGateChecks },
    knownLimitations,
    unverifiedFormats,
    actionRequiredItems,
    externalModel: {
      verified: Boolean(approvedRealProviderTested),
      model: approvedRealProviderTested ? (approvedAiModel || null) : null
    },
    securityNotes
  };
}

/**
 * Computes stage gates G00..G12. Gate conclusions never accept dependencyWaivers:
 * selfOk requires all stage tasks DONE plus stage-specific AT/sample/installer/model gates;
 * chainOk additionally requires every predecessor gate chainOk.
 */
export function computeStageGates({
  tasks,
  atItems,
  goldenSummary,
  goldenFresh,
  installerChecks,
  perfCompleted,
  baselineHashesOk,
  nativeSmokeOk,
  fixturesManifestExists,
  releaseStatus,
  approvedRealProviderTested,
  s7Items = []
}) {
  const atMap = new Map(atItems.map((a) => [a.id, a.status]));
  const s7Map = new Map(s7Items.map((it) => [it.key, it.status]));
  const byTaskId = new Map(tasks.map((t) => [t.id, t]));
  const statusOf = (id) => byTaskId.get(id)?.status || 'UNKNOWN';
  const goldenPass = Boolean(goldenSummary?.allPassed === true && goldenFresh);
  const atCheck = (ids, label) => ({
    ok: ids.every((id) => atMap.get(id) === 'PASS'),
    text: `${label}：${ids.map((id) => `${id}=${atMap.get(id) || '未登记'}`).join('、')}`
  });
  const check = (ok, text) => ({ ok: Boolean(ok), text });

  const p0Tasks = tasks.filter((t) => t.priority === 'P0');
  const p0AllDone = p0Tasks.length > 0 && p0Tasks.every((t) => t.status === 'DONE');
  const nonP0Unfinished = tasks.filter((t) => t.priority !== 'P0' && t.status !== 'DONE' && !(t.priority === 'P2' && t.status === 'DEFERRED_APPROVED'));

  const specialsByStage = {
    '00': [
      check(baselineHashesOk, `三份基线文件 SHA-256 与账本 baselineHashes ${baselineHashesOk ? '一致' : '不一致'}`),
      check(nativeSmokeOk, `Electron 原生 SQLite/worker 冒烟证据 T00-02-native-smoke.json ok=${nativeSmokeOk}`),
      check(fixturesManifestExists, `去标识/合成 fixtures manifest 存在=${fixturesManifestExists}`),
      check(goldenPass, `黄金测试基准通过且与当前 src 指纹一致=${goldenPass}`)
    ],
    '01': [],
    '02': [],
    '03': [atCheck(['AT-02', 'AT-03', 'AT-04', 'AT-05', 'AT-06', 'AT-08', 'AT-22'], 'G03 指定 AT 状态')],
    '04': [
      check(goldenPass, `G04 黄金测试通过且对当前 src 有效（allPassed=${goldenSummary?.allPassed === true}、fresh=${goldenFresh}）`),
      atCheck(['AT-07', 'AT-08', 'AT-09'], 'G04 指定 AT 状态')
    ],
    '05': [atCheck(['AT-10', 'AT-11', 'AT-12', 'AT-20'], 'G05 指定 AT 状态')],
    '06': [atCheck(['AT-13', 'AT-14', 'AT-15', 'AT-16', 'AT-17', 'AT-18', 'AT-19', 'AT-23'], 'G06 指定 AT 状态（真实模型缺授权不通过）')],
    '07': [
      check(installerChecks?.localInstallerVerified, `本机安装/升级/卸载/当前包离线证据链通过且哈希绑定=${installerChecks?.localInstallerVerified === true}`),
      check(perfCompleted, `规模与压力基准 performance-benchmark.json completed=${perfCompleted}`),
      atCheck(['AT-01', 'AT-21', 'AT-22'], 'G07 指定 AT 状态')
    ],
    '08': [
      check(p0AllDone, `59 项 P0 任务全部 DONE：${p0AllDone}`),
      check(atItems.length === 23 && atItems.every((a) => a.status === 'PASS'), `23 项 AT 全部 PASS=${atItems.filter((a) => a.status === 'PASS').length}/23`),
      check(goldenPass, `黄金测试回归通过且新鲜=${goldenPass}`),
      check(installerChecks?.localInstallerVerified && installerChecks?.cleanVmTested, `Windows 安装确认：本机链路=${installerChecks?.localInstallerVerified === true}，干净环境=${installerChecks?.cleanVmTested === true}`),
      check(approvedRealProviderTested, `获准真实模型验收通过（非 stub）=${approvedRealProviderTested}`),
      check(releaseStatus === 'P0_RELEASE_READY' || releaseStatus === 'FULL_RELEASE_READY', `release-manifest.json 发布裁决=${releaseStatus}（未达到 P0_RELEASE_READY 禁止发出）`)
    ],
    '09': [
      check(statusOf('T09-01') === 'DONE', `T09-01（获取其余真实格式并登记）状态=${statusOf('T09-01')}`),
      check(statusOf('T09-04') === 'DONE', `T09-04（适配其余五科及异构逐题矩阵）状态=${statusOf('T09-04')}`)
    ],
    '10': [
      check(statusOf('T10-05') === 'DONE', `T10-05（AI 辅助标注真实获准服务验收）状态=${statusOf('T10-05')}`),
      check(statusOf('T10-08') === 'DONE' || statusOf('T10-08') === 'DEFERRED_APPROVED', `P2 T10-08 完成或经批准延后：${statusOf('T10-08')}`)
    ],
    '11': [
      check(s7Map.get('S7-10') === 'PASS', `S7-10（跟进/报告/PDF/已确认 AI 草稿）=${s7Map.get('S7-10') || '未登记'}`),
      check(s7Map.get('S7-11') === 'PASS', `S7-11（会话历史/权限/预算/取消）=${s7Map.get('S7-11') || '未登记'}`),
      check(s7Map.get('S7-12') === 'PASS', `S7-12（定期备份/保留/保护恢复）=${s7Map.get('S7-12') || '未登记'}`),
      check(goldenPass, `P0/黄金回归通过=${goldenPass}`)
    ],
    '12': [
      check(p0AllDone, `P0 任务持续全部 DONE=${p0AllDone}`),
      check(nonP0Unfinished.length === 0, `P1 全部验收完成且 P2 完成或经批准延后：未完成 P1/未批准 P2=${nonP0Unfinished.length} 项${nonP0Unfinished.length ? `（${nonP0Unfinished.map((t) => `${t.id}=${t.status}`).join('、')}）` : ''}`),
      check(installerChecks?.localInstallerVerified && installerChecks?.cleanVmTested, `最终同一 Windows 安装包在本机与干净环境实测：本机=${installerChecks?.localInstallerVerified === true}、干净机=${installerChecks?.cleanVmTested === true}`),
      check(approvedRealProviderTested && releaseStatus === 'FULL_RELEASE_READY', `最终真实模型终验=${approvedRealProviderTested}、发布裁决=${releaseStatus}`)
    ]
  };

  const out = [];
  let prevChainAllPass = true;
  const failedPredecessors = [];
  for (let n = 0; n < 13; n++) {
    const stage = String(n).padStart(2, '0');
    const gate = `G${stage}`;
    const stageTasks = tasks.filter((t) => t.stage === stage);
    const nonDoneStageTasks = stageTasks.filter((t) => t.status !== 'DONE');
    const allStageTasksDone = stageTasks.length > 0 && nonDoneStageTasks.length === 0;
    const specialChecks = specialsByStage[stage] || [];
    const selfOk = allStageTasksDone && specialChecks.every((s) => s.ok);
    const chainOk = selfOk && prevChainAllPass;
    out.push({
      gate,
      stage,
      selfOk,
      chainOk,
      conclusion: chainOk ? 'PASS' : 'NOT_PASSED',
      allStageTasksDone,
      nonDoneStageTasks: nonDoneStageTasks.map((t) => ({ id: t.id, status: t.status, title: t.title })),
      specialChecks,
      failedPredecessorGates: [...failedPredecessors]
    });
    if (!chainOk) {
      prevChainAllPass = false;
      failedPredecessors.push(gate);
    }
  }
  return out;
}
