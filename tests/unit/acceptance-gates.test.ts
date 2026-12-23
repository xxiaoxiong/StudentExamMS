import { describe, expect, it } from 'vitest';
import {
  computeInstallerChecks,
  verifyCrossEvidence,
  computeReleaseManifest,
  buildS7ExtraItems,
  computeStageGates,
  buildAt01Card,
  isApprovedAiReportFresh,
  isApprovedAiAtPassed,
  computeSourceFingerprint as jsSourceFingerprint
} from '../../scripts/lib/acceptance-gates.mjs';
import { computeSourceFingerprint as tsSourceFingerprint } from '../source-fingerprint';

function goodInstallerInputs(): Record<string, any> {
  return {
    version: '1.0.1',
    setupSha256: 'setup-sha-current',
    appAsarSha256: 'asar-sha-current',
    installerReport: {
      success: true,
      testedFinalVersion: '1.0.1',
      artifacts: [{ version: '1.0.1', sha256: 'setup-sha-current' }],
      uninstall: { userDataDirectoryPreserved: true, databaseFilePreserved: true },
      backupRestore: { passed: true }
    },
    installerUpgradeReport: {
      success: true,
      upgrade: { toVersion: '1.0.1', dataPreserved: true },
      artifacts: [{ version: '1.0.1', sha256: 'setup-sha-current' }]
    },
    offlineReport: { passed: true, appAsarSha256: 'asar-sha-current' },
    cleanVmReport: null
  };
}

function makeGoodCleanVm(): Record<string, any> {
  return {
    reportKind: 'clean-vm-acceptance',
    tool: 'studytrack-clean-machine-check',
    probeOnly: false,
    success: true,
    cleanEnvironment: true,
    cleanVmEligible: true,
    machineGuidSha256: 'a'.repeat(64),
    os: 'Microsoft Windows 11 Pro',
    artifactSha256: 'setup-sha-current',
    checks: { install: true, business: true, offline: true, restore: true },
    environmentProbe: {
      devCommandsOnPath: [],
      devInstallPaths: [],
      devRegistryEntries: [],
      playwrightCaches: [],
      osBuildNumber: 22631,
      cleanEnvironment: true
    }
  };
}

function freshE2e(): Record<string, any> {
  return {
    sourceFingerprint: 'fp-1',
    appAsarSha256: 'asar-sha-current',
    failedTests: [],
    pageErrors: [],
    externalRequests: []
  };
}

describe('acceptance-gates: installer/offline/clean-VM binding', () => {
  it('local installer chain passes only when install/upgrade/uninstall/backup-restore/offline all bind to current hashes', () => {
    const c = computeInstallerChecks(goodInstallerInputs());
    expect(c.localInstallerVerified).toBe(true);
    expect(c.cleanVmTested).toBe(false);
  });

  it('rejects stale offline evidence from a different app.asar even if passed=true', () => {
    const input = { ...goodInstallerInputs(), offlineReport: { passed: true, appAsarSha256: 'OLD-asar' } };
    const c = computeInstallerChecks(input);
    expect(c.offlinePassed).toBe(true);
    expect(c.offlineMatchesCurrentPackage).toBe(false);
    expect(c.localInstallerVerified).toBe(false);
  });

  it('rejects missing in-installed-app backup/restore verification or upgrade on another Setup SHA', () => {
    const noRestore = goodInstallerInputs();
    noRestore.installerReport = { ...noRestore.installerReport, backupRestore: { passed: false } };
    expect(computeInstallerChecks(noRestore).localInstallerVerified).toBe(false);

    const oldUpgrade = goodInstallerInputs();
    oldUpgrade.installerUpgradeReport.artifacts = [{ version: '1.0.1', sha256: 'OLD-setup' }];
    expect(computeInstallerChecks(oldUpgrade).localInstallerVerified).toBe(false);
  });

  it('cleanVmTested requires cleanEnvironment=true, structured empty probe proof, report kind, SHA and all checks true', () => {
    const base = goodInstallerInputs();
    const goodVm = makeGoodCleanVm();
    expect(computeInstallerChecks({ ...base, cleanVmReport: goodVm }).cleanVmTested).toBe(true);
    expect(computeInstallerChecks({ ...base, cleanVmReport: { ...goodVm, cleanEnvironment: false } }).cleanVmTested).toBe(false);
    expect(computeInstallerChecks({ ...base, cleanVmReport: { ...goodVm, artifactSha256: 'other' } }).cleanVmTested).toBe(false);
    expect(computeInstallerChecks({ ...base, cleanVmReport: { ...goodVm, checks: { ...goodVm.checks, restore: false } } }).cleanVmTested).toBe(false);

    // Minimal hand-written stub without real probe evidence must be rejected.
    expect(computeInstallerChecks({ ...base, cleanVmReport: {
      success: true, cleanEnvironment: true, artifactSha256: 'setup-sha-current',
      checks: { install: true, business: true, offline: true, restore: true }
    } }).cleanVmTested).toBe(false);

    // Dev-machine selftest report must never satisfy cleanVmTested even if fields are flipped inconsistently.
    const selftestShaped = { ...goodVm, reportKind: 'dev-machine-selftest' };
    expect(computeInstallerChecks({ ...base, cleanVmReport: selftestShaped }).cleanVmTested).toBe(false);
    const probeOnlyShaped = { ...goodVm, probeOnly: true };
    expect(computeInstallerChecks({ ...base, cleanVmReport: probeOnlyShaped }).cleanVmTested).toBe(false);

    const dirtyEnv = structuredClone(goodVm);
    dirtyEnv.environmentProbe.devCommandsOnPath = [{ name: 'node', source: 'C:\\Program Files\\nodejs\\node.exe' }];
    expect(computeInstallerChecks({ ...base, cleanVmReport: dirtyEnv }).cleanVmTested).toBe(false);

    const missingGuidHash = { ...goodVm, machineGuidSha256: '' };
    expect(computeInstallerChecks({ ...base, cleanVmReport: missingGuidHash }).cleanVmTested).toBe(false);
  });
});

describe('acceptance-gates: cross-evidence anti-stale/failed-test guards', () => {
  const baseCross = () => ({
    atItems: [
      { id: 'AT-01', status: 'PASS' },
      { id: 'AT-13', status: 'PASS' },
      { id: 'AT-15', status: 'BLOCKED_AUTH' }
    ],
    rawPartsById: { 'AT-01': { sourceFingerprint: 'fp-1' }, 'AT-13': { sourceFingerprint: 'fp-1' }, 'AT-15': { sourceFingerprint: 'fp-1' } },
    sourceFingerprint: 'fp-1',
    appAsarSha256: 'asar-sha-current',
    e2eMain: freshE2e(),
    installerChecks: { localInstallerVerified: true, cleanVmTested: true },
    checkAllE2e: false
  });

  it('accepts consistent AT-01 and AT-13 PASS evidence', () => {
    expect(verifyCrossEvidence(baseCross()).ok).toBe(true);
  });

  it('rejects AT-13 PASS when failedTests non-empty, missing, or appAsar/source fingerprint stale', () => {
    const a = baseCross();
    a.e2eMain.failedTests = [{ title: 'x', status: 'failed' }];
    expect(verifyCrossEvidence(a).ok).toBe(false);

    const b = baseCross();
    delete (b.e2eMain as Record<string, unknown>).failedTests;
    expect(verifyCrossEvidence(b).ok).toBe(false);

    const c = baseCross();
    c.e2eMain.appAsarSha256 = 'OLD';
    expect(verifyCrossEvidence(c).ok).toBe(false);

    const d = baseCross();
    d.rawPartsById['AT-15'].sourceFingerprint = 'OLD-FP';
    expect(verifyCrossEvidence(d).ok).toBe(false);
  });

  it('rejects AT-01 PASS when localInstallerVerified or cleanVmTested is false', () => {
    const c = baseCross();
    c.installerChecks.localInstallerVerified = false;
    expect(verifyCrossEvidence(c).ok).toBe(false);
    const d = baseCross();
    d.installerChecks.cleanVmTested = false;
    expect(verifyCrossEvidence(d).ok).toBe(false);
  });

  it('buildAt01Card yields BLOCKED_ENV on a dev machine with verified local sub-items, PASS only on clean VM + local chain', () => {
    const inp = {
      version: '1.0.1',
      setupSha256: 'setup-sha-current',
      appAsarSha256: 'asar-sha-current',
      sourceFingerprint: 'fp-1',
      ...goodInstallerInputs()
    };
    const devCard = buildAt01Card(inp);
    expect(devCard.status).toBe('BLOCKED_ENV');
    expect(devCard.details.localVerified).toBe(true);
    expect(devCard.details.finalSetupSha256).toBe('setup-sha-current');
    expect(devCard.sourceFingerprint).toBe('fp-1');

    const cleanCard = buildAt01Card({
      ...inp,
      cleanVmReport: makeGoodCleanVm()
    });
    expect(cleanCard.status).toBe('PASS');
    expect(cleanCard.details.cleanVmTested).toBe(true);
  });
});

describe('release manifest gate formula and dynamic limitations', () => {
  const baseManifestInput = (tasks: Array<Record<string, unknown>>, installerChecks: Record<string, unknown>) => ({
    ledger: { tasks },
    pkg: { version: '1.0.1' },
    reqRows: Array.from({ length: 2 }, (_, i) => ({ id: `FR-X-0${i}`, priority: 'P0', status: 'PASS' })),
    atItems: Array.from({ length: 23 }, (_, i) => ({ id: `AT-${i}`, status: 'PASS' })),
    goldenSummary: { allPassed: true },
    goldenFresh: true,
    approvedRealProviderTested: true,
    installerChecks,
    installerEvidencePaths: [],
    artifact: { path: 'setup.exe', sha256: 'setup-sha-current', sizeBytes: 1 },
    cleanVmReport: null,
    formatInventory: { totalWorkbooksFound: 115, byCategory: { ROSTER: 1, SUMMARY_24: 1, RANKED_SUMMARY_99: 1, HISTORY_QUESTION_ANALYSIS: 1 }, hasOtherFiveSubjectRealQuestionFiles: false },
    commit: 'uncommitted-worktree',
    worktreeDirty: true,
    generatedAt: '2026-12-23T00:00:00.000Z',
    environmentText: 'Windows 11',
    docsPresent: true,
    perfTested: true
  });

  it('requires clean environment for realWindowsInstallerVerified (§8.2 bullet 4) even when local installer passed', () => {
    const tasks = [{ id: 'T09-01', status: 'DONE', priority: 'P1' }, { id: 'T09-04', status: 'DONE', priority: 'P1' }, { id: 'T09-03', status: 'DONE', priority: 'P1' }];
    const checks = computeInstallerChecks(goodInstallerInputs());
    const m = computeReleaseManifest(baseManifestInput(tasks, checks));
    expect(m.gates.p0GateChecks.setupMatchesTestedVersion).toBe(true);
    expect(m.gates.p0GateChecks.realWindowsInstallerVerified).toBe(false);
    expect(m.releaseStatus).toBe('NOT_READY');
    expect(m.windows.cleanVmTested).toBe(false);
  });

  it('reaches P0_RELEASE_READY and FULL_RELEASE_READY only when every gate boolean is true, and derives limitations dynamically', () => {
    const base = goodInstallerInputs();
    base.cleanVmReport = makeGoodCleanVm();
    const checks = computeInstallerChecks(base);
    const tasks = [
      ...Array.from({ length: 59 }, (_, i) => ({ id: `P0-${i}`, status: 'DONE', priority: 'P0' })),
      ...Array.from({ length: 24 }, (_, i) => ({ id: `P1-${i}`, status: 'DONE', priority: 'P1' })),
      { id: 'T09-01', status: 'DONE', priority: 'P1' }
    ];
    // Replace generic tail with the exact tracked ids so statusOf() lookups are DONE.
    tasks[59] = { id: 'T09-01', status: 'DONE', priority: 'P1' };
    tasks[60] = { id: 'T09-04', status: 'DONE', priority: 'P1' };
    tasks[61] = { id: 'T09-03', status: 'DONE', priority: 'P1' };
    tasks[62] = { id: 'T06-02', status: 'DONE', priority: 'P0' };
    const m = computeReleaseManifest(baseManifestInput(tasks, checks));
    expect(m.releaseStatus).toBe('P0_RELEASE_READY');
    expect(m.windows.cleanVmTested).toBe(true);
    expect(m.unverifiedFormats).toEqual([]);
    expect(m.knownLimitations.some((s: string) => s.includes('其他五科专用逐题真实格式与校内期中异构真实格式尚未'))).toBe(false);
    expect(m.knownLimitations.some((s: string) => s.includes('尚无绑定同一 Setup SHA-256'))).toBe(false);

    // One P0 gate false -> NOT_READY.
    const m2 = computeReleaseManifest({ ...baseManifestInput(tasks, checks), goldenFresh: false });
    expect(m2.gates.p0GateChecks.goldenAllPass).toBe(false);
    expect(m2.releaseStatus).toBe('NOT_READY');
  });

  it('derives externalCondition/actionRequiredItems from actual model, format and clean-VM gates (no hardcoded stale model-auth blocker)', () => {
    const base = goodInstallerInputs();
    base.cleanVmReport = makeGoodCleanVm();
    const checksClean = computeInstallerChecks(base);
    const readyTasks = [{ id: 'T09-01', status: 'DONE', priority: 'P1' }, { id: 'T09-04', status: 'DONE', priority: 'P1' }, { id: 'T09-03', status: 'DONE', priority: 'P1' }];

    const aiReady = computeReleaseManifest({ ...baseManifestInput(readyTasks, checksClean), approvedAiModel: 'agnes-2.5-flash' });
    expect(aiReady.actionRequiredItems).toEqual([]);
    expect(aiReady.externalModel).toEqual({ verified: true, model: 'agnes-2.5-flash' });

    const checksDirty = computeInstallerChecks(goodInstallerInputs());
    const stillMissing = computeReleaseManifest({
      ...baseManifestInput([{ id: 'T09-01', status: 'BLOCKED_DATA', priority: 'P1' }, { id: 'T09-04', status: 'BLOCKED_DATA', priority: 'P1' }], checksDirty),
      approvedRealProviderTested: false,
      formatInventory: { scopeLabel: 'resources/ 目录', totalWorkbooksFound: 4, byCategory: { ROSTER: 1, SUMMARY_24: 1, RANKED_SUMMARY_99: 1, HISTORY_QUESTION_ANALYSIS: 1 }, hasOtherFiveSubjectRealQuestionFiles: false }
    });
    expect(stillMissing.actionRequiredItems).toHaveLength(3);
    expect(stillMissing.actionRequiredItems.some((s: string) => s.includes('外部模型授权缺口'))).toBe(true);
    expect(stillMissing.actionRequiredItems.some((s: string) => s.includes('其他科目真实格式缺口'))).toBe(true);
    expect(stillMissing.actionRequiredItems.some((s: string) => s.includes('干净目标 OS 环境缺口'))).toBe(true);
    expect(stillMissing.knownLimitations.some((s: string) => s.includes('范围：resources/ 目录') && s.includes('共 4 个工作簿'))).toBe(true);
  });

  it('reports BLOCKED_DATA formats only while T09-01/T09-04 are BLOCKED_DATA', () => {
    const tasks = [
      { id: 'T09-01', status: 'BLOCKED_DATA', priority: 'P1' },
      { id: 'T09-04', status: 'BLOCKED_DATA', priority: 'P1' },
      { id: 'T09-03', status: 'DONE', priority: 'P1' }
    ];
    const m = computeReleaseManifest(baseManifestInput(tasks, computeInstallerChecks(goodInstallerInputs())));
    expect(m.unverifiedFormats).toHaveLength(2);
    expect(m.fullGateChecks).toBeUndefined();
    expect(m.gates.fullGateChecks.unverifiedFormatsResolved).toBe(false);
  });
});

describe('S7 extra derivation and stage gate chain without waivers', () => {
  it('derives S7 items from actual metrics and flips to FAIL on failed assertions instead of masking', () => {
    const p1E2e = {
      reportsPdfAndExports: { pdfBytes: 12345, pdfSha256Matches: true, pdfNumPagesFromPdfParse: 1, pdfTextLength: 500, pdfContainsOtherStudentName: false, htmlContainsTargetStudent: true, htmlContainsOtherStudent: false, classXlsxSheets: 2 },
      aiDrafts: { confirmDraftAutoWroteBusinessData: false, formalSaveAddedFollowup: true, scoresUnchangedThroughout: true, modelFailureFallbackSource: 'LOCAL_DETERMINISTIC', modelFailureFallbackHonestNotePresent: true, fabricatedHttp200DraftDegraded: true, fabricatedNumbersOmittedFromDegradedDraft: true },
      sessionsAndBudget: { sessionSearchRenameReadOk: true, unconfirmedClearRejected: true, confirmedClearRemovedSessionOnly: true, scoresUnchangedAfterClear: true, firstCall: { httpHits: 1 }, secondCallBudgetBlocked: { httpHitsTotalStill: 1 }, callsUsedFromProfileStore: 1 }
    };
    const items = buildS7ExtraItems({
      taskChecks: { 'T11-01': { passed: true }, 'T11-04': { passed: true } },
      p1E2e,
      e2eMain: { layoutReport: new Array(18).fill({}) },
      installerChecks: { localInstallerVerified: true, localInstallPassed: true, setupShaMatchesTested: true, upgradePassed: true, uninstallPreservesData: true, offlinePassed: true, offlineMatchesCurrentPackage: true, cleanVmTested: false },
      approvedRealProviderTested: false,
      reqRows: Array.from({ length: 147 }, () => ({ status: 'PASS' })),
      tasks: [{ status: 'DONE' }]
    });
    expect(items.map((i) => i.status)).toEqual(['PASS', 'PASS', 'PARTIAL', 'PASS']);
    expect(items[2].metrics).toMatchObject({ cleanVmTested: false, realApprovedAiTested: false });

    const badDraft = structuredClone(p1E2e);
    badDraft.aiDrafts.fabricatedHttp200DraftDegraded = false;
    const badItems = buildS7ExtraItems({ ...({
      taskChecks: { 'T11-01': { passed: true }, 'T11-04': { passed: true } },
      p1E2e: badDraft,
      e2eMain: { layoutReport: [] },
      installerChecks: { localInstallerVerified: false },
      approvedRealProviderTested: false,
      reqRows: [{ status: 'PASS' }],
      tasks: [{ status: 'BLOCKED_AUTH' }]
    }) });
    expect(badItems[0].status).toBe('FAIL');
    expect(badItems[2].status).toBe('FAIL');
  });

  it('computes chain gate conclusions with zero waivers even if tasks carry dependencyWaivers', () => {
    const tasks = Array.from({ length: 13 }, (_, s) => ({
      id: `T${String(s).padStart(2, '0')}-01`,
      stage: String(s).padStart(2, '0'),
      priority: s < 9 ? 'P0' : 'P1',
      status: 'DONE',
      dependencyWaivers: { 'T06-02': 'waived' }
    }));
    tasks[6].status = 'BLOCKED_AUTH'; // G06 task blocked
    tasks[6].id = 'T06-02';
    const atItems = Array.from({ length: 23 }, (_, i) => ({ id: `AT-${String(i + 1).padStart(2, '0')}`, status: i + 1 >= 15 && i + 1 <= 18 ? 'BLOCKED_AUTH' : 'PASS' }));
    const gates = computeStageGates({
      tasks,
      atItems,
      goldenSummary: { allPassed: true },
      goldenFresh: true,
      installerChecks: { localInstallerVerified: true, cleanVmTested: false },
      perfCompleted: true,
      baselineHashesOk: true,
      nativeSmokeOk: true,
      fixturesManifestExists: true,
      releaseStatus: 'NOT_READY',
      approvedRealProviderTested: false,
      s7Items: ['S7-10', 'S7-11', 'S7-12'].map((key) => ({ key, status: 'PASS' }))
    });
    expect(gates.map((g) => g.conclusion)).toEqual(['PASS', 'PASS', 'PASS', 'PASS', 'PASS', 'PASS', 'NOT_PASSED', 'NOT_PASSED', 'NOT_PASSED', 'NOT_PASSED', 'NOT_PASSED', 'NOT_PASSED', 'NOT_PASSED']);
    expect(gates[7].selfOk).toBe(true); // G07 stage task itself DONE, local installer checks pass, but G06 chain blocks G07
  });
});

describe('source fingerprint consistency', () => {
  it('TS and MJS computeSourceFingerprint produce the exact same hash on current src/', () => {
    expect(tsSourceFingerprint(process.cwd())).toBe(jsSourceFingerprint(process.cwd()));
  });
});

describe('approved real-model evidence freshness gate (isApprovedAiReportFresh / isApprovedAiAtPassed)', () => {
  const hashes = { sourceFingerprint: 'src-fp-1', appAsarSha256: 'asar-1', setupSha256: 'setup-1' };
  const good = {
    approved: true, passed: true, verifiedByToolCalls: true,
    completeSuite: true, partialRun: false,
    dataProvenance: 'PURE_SYNTHETIC_ONLY', model: 'agnes-2.5-flash', realHttpRequestsToModel: 12,
    sourceFingerprint: 'src-fp-1', appAsarSha256: 'asar-1', setupSha256: 'setup-1',
    atResults: { 'AT-15': true, 'AT-16': true, 'AT-17': true, 'AT-18': false }
  };

  it('accepts only fresh, provenance-checked, tool-verified reports bound to exact hashes and per-AT results', () => {
    expect(isApprovedAiReportFresh(good, hashes)).toBe(true);
    expect(isApprovedAiAtPassed(good, 'AT-15', hashes)).toBe(true);
    expect(isApprovedAiAtPassed(good, 'AT-18', hashes)).toBe(false);
    expect(isApprovedAiReportFresh({ ...good, sourceFingerprint: 'stale-src' }, hashes)).toBe(false);
    expect(isApprovedAiReportFresh({ ...good, appAsarSha256: 'other-asar' }, hashes)).toBe(false);
    expect(isApprovedAiReportFresh({ ...good, setupSha256: 'other-setup' }, hashes)).toBe(false);
    expect(isApprovedAiReportFresh({ ...good, verifiedByToolCalls: false }, hashes)).toBe(false);
    expect(isApprovedAiReportFresh({ ...good, dataProvenance: 'DEIDENTIFIED' }, hashes)).toBe(false);
    expect(isApprovedAiReportFresh({ ...good, realHttpRequestsToModel: 0 }, hashes)).toBe(false);
    expect(isApprovedAiReportFresh({ ...good, completeSuite: false }, hashes)).toBe(false);
    expect(isApprovedAiReportFresh({ ...good, partialRun: true }, hashes)).toBe(false);
  });

  it('verifyCrossEvidence rejects any AT-15..18 PASS without a fresh approved model report for that AT', () => {
    const base = {
      rawPartsById: { 'AT-15': { sourceFingerprint: 'src-fp-1' } },
      sourceFingerprint: 'src-fp-1',
      appAsarSha256: 'asar-1'
    };
    const bad = verifyCrossEvidence({ ...base, atItems: [{ id: 'AT-15', status: 'PASS' }], approvedAiReport: good });
    // AT-15 in good passes freshness check (use AT-18 with atResults false to fail cross-evidence)
    expect(bad.ok).toBe(true);
    const bad2 = verifyCrossEvidence({ ...base, atItems: [{ id: 'AT-18', status: 'PASS' }], approvedAiReport: good });
    expect(bad2.ok).toBe(false);
    expect(bad2.problems.some((p: string) => p.includes('AT-18'))).toBe(true);
    const bad3 = verifyCrossEvidence({ ...base, atItems: [{ id: 'AT-15', status: 'PASS' }], approvedAiReport: null });
    expect(bad3.ok).toBe(false);
  });
});
