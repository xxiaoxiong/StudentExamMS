import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { computeStageGates, computeSourceFingerprint, computeInstallerChecks, isApprovedAiReportFresh, sha256File } from './lib/acceptance-gates.mjs';

/**
 * Deterministically generates docs/execution/performance-report.md and docs/execution/gates/G00.md..G12.md
 * from ledger.json and JSON evidence (no wall-clock timestamps, no truncated JSON, zero gate waivers).
 * Supports `--check` to verify on-disk reports are byte-identical to fresh generation (used by verify:reports).
 */
const root = process.cwd();
const checkMode = process.argv.includes('--check');
const evDir = path.join(root, 'docs/execution/evidence');
const readJson = (p, fallback = null) => (fs.existsSync(p) ? JSON.parse(fs.readFileSync(p, 'utf8')) : fallback);
const writeJsonInline = (v) => JSON.stringify(v);

const ledger = readJson(path.join(root, 'docs/execution/ledger.json'), { tasks: [] });
const pkg = readJson(path.join(root, 'package.json'), { version: '0.0.0' });
const baselinePath = path.join(root, 'docs/baseline/学生学业成长追踪系统_AI开发实施与验收任务清单_V1.0.md');
const baselineRaw = fs.readFileSync(baselinePath, 'utf8');

// Parse requirement matrix from requirements-trace.md
const tracePath = path.join(root, 'docs/execution/requirements-trace.md');
const traceText = fs.existsSync(tracePath) ? fs.readFileSync(tracePath, 'utf8') : '';
const reqRows = [];
for (const line of traceText.split(/\r?\n/)) {
  const m = line.match(/^\| ((?:FR|NFR)-[A-Z0-9-]+) \| (P\d) \| ([^|]+) \| ([A-Z_]+) \|/);
  if (m) reqRows.push({ id: m[1], priority: m[2], tasks: m[3].split(/,\s*/).filter(Boolean), status: m[4] });
}

const atData = readJson(path.join(evDir, 'at-results.json'), { items: [], summary: {} });
const atItems = atData.items || [];
const goldenSummary = readJson(path.join(evDir, 'golden-results.json'));
const perf = readJson(path.join(evDir, 'performance-benchmark.json'));
const s7Data = readJson(path.join(evDir, 'p1p2-acceptance.json'), { items: [], summary: {} });
const installerReport = readJson(path.join(evDir, 'installer/installer-report.json'));
const installerUpgradeReport = readJson(path.join(evDir, 'installer/installer-upgrade-report.json'));
const offlineReport = readJson(path.join(evDir, 'offline-socket-check.json'));
const cleanVmReport = readJson(path.join(evDir, 'installer/clean-vm-report.json'));
const e2eMain = readJson(path.join(evDir, 'e2e-main-results.json'));
const nativeSmoke = readJson(path.join(evDir, 'T00-02-native-smoke.json'));
const manifest = readJson(path.join(root, 'docs/execution/release-manifest.json'));

const sourceFingerprint = computeSourceFingerprint(root);
const goldenFresh = Boolean(goldenSummary && goldenSummary.sourceFingerprint === sourceFingerprint);
const approvedAiReport = readJson(path.join(evDir, 'approved-ai-verification.json'));
const setupPath = path.join(root, 'out/make/squirrel.windows/x64', `StudyTrack-${pkg.version}-Setup.exe`);
const appAsarShaForGate = sha256File(path.join(root, 'out/study-track-win32-x64/resources/app.asar'));
const setupShaForGate = sha256File(setupPath);
const approvedRealProviderTested = isApprovedAiReportFresh(approvedAiReport, { sourceFingerprint, appAsarSha256: appAsarShaForGate, setupSha256: setupShaForGate || null });

const installerChecks = computeInstallerChecks({
  version: pkg.version,
  setupSha256: setupShaForGate,
  appAsarSha256: appAsarShaForGate,
  installerReport,
  installerUpgradeReport,
  offlineReport,
  cleanVmReport
});

const baselineHashesOk = (() => {
  const expected = ledger.baselineHashes || {};
  const files = {
    prd: 'docs/baseline/学生学业成长追踪系统_产品需求说明书_V1.0.md',
    sdd: 'docs/baseline/学生学业成长追踪系统_详细设计说明书_V1.0.md',
    taskbook: 'docs/baseline/学生学业成长追踪系统_AI开发实施与验收任务清单_V1.0.md'
  };
  return Object.entries(files).every(([k, rel]) => {
    const p = path.join(root, rel);
    if (!expected[k] || !fs.existsSync(p)) return false;
    return crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex') === expected[k];
  });
})();
const nativeSmokeOk = Boolean(nativeSmoke?.ok === true && nativeSmoke?.nativeUnpackedPathVerified === true && nativeSmoke?.afterRestart?.workerResult?.ok === true);
const fixturesManifestExists = fs.existsSync(path.join(root, 'tests/fixtures/manifest.json'));

const releaseStatus = manifest?.releaseStatus || 'NOT_READY';
const gates = computeStageGates({
  tasks: ledger.tasks || [],
  atItems,
  goldenSummary,
  goldenFresh,
  installerChecks,
  perfCompleted: perf?.completed === true,
  baselineHashesOk,
  nativeSmokeOk,
  fixturesManifestExists,
  releaseStatus,
  approvedRealProviderTested,
  s7Items: s7Data.items || []
});

// Extract stage goals and baseline gate blocks verbatim.
const stageGoals = {};
const baselineLines = baselineRaw.split(/\r?\n/);
for (const l of baselineLines) {
  const m = l.match(/^### 阶段 (\d{2}) · ([^（]+)/);
  if (m) stageGoals[m[1]] = m[2].trim();
}
function gateBlock(gate) {
  const marker = `- [ ] **${gate} 阶段门禁`;
  const start = baselineRaw.indexOf(marker);
  if (start < 0) return `${gate} 阶段门禁`;
  const rest = baselineRaw.slice(start);
  const nextHeader = rest.slice(1).search(/\n#{2,3} /);
  const slice = (nextHeader >= 0 ? rest.slice(0, nextHeader + 1) : rest)
    .split(/\r?\n/)
    .filter((l) => l.trim() && l.trim() !== '---')
    .map((l) => l.replace(/^- \[ \] /, '').replace(/^\s+- /, '- '))
    .join('\n');
  return slice;
}

// Count test source files on disk deterministically (do not read verify's own active log file).
const countFiles = (relDir, re) => {
  const d = path.join(root, relDir);
  return fs.existsSync(d) ? fs.readdirSync(d).filter((f) => re.test(f)).length : 0;
};
const unitFileCount = countFiles('tests/unit', /\.test\.(ts|tsx)$/);
const integFileCount = countFiles('tests/integration', /\.test\.ts$/) + countFiles('tests/golden', /\.test\.ts$/);
const accFileCount = countFiles('tests/acceptance', /\.test\.ts$/);
const e2eSpecCount = countFiles('tests/e2e', /\.spec\.ts$/);
const staticEvidenceText = `package.json verify 以 && 串联（任一失败即中止）；测试文件数：单测 ${unitFileCount} 个、集成/黄金 ${integFileCount} 个、AT 套件 ${accFileCount} 个、E2E spec ${e2eSpecCount} 个`;

const reqPass = reqRows.filter((r) => r.status === 'PASS').length;
const p0Tasks = ledger.tasks.filter((t) => t.priority === 'P0');
const p0Done = p0Tasks.filter((t) => t.status === 'DONE').length;
const atSummaryText = `PASS ${atItems.filter((a) => a.status === 'PASS').length} / FAIL ${atItems.filter((a) => a.status === 'FAIL').length} / BLOCKED ${atItems.filter((a) => String(a.status).startsWith('BLOCKED')).length}`;

function buildGateMarkdown(g) {
  const gate = g.gate;
  const stageTasks = ledger.tasks.filter((t) => t.stage === g.stage);
  const byStatus = stageTasks.reduce((acc, t) => { acc[t.status] = (acc[t.status] || 0) + 1; return acc; }, {});
  const lines = [];
  lines.push(`# ${gate} 阶段门禁｜${stageGoals[g.stage] || ''}`);
  lines.push('');
  lines.push(`- 门禁编号：${gate}（阶段 ${g.stage} · ${stageGoals[g.stage] || ''}）`);
  lines.push(`- 账本同步时间：${ledger.updatedAt || '—'}（由 scripts/generate-execution-reports.mjs 机械生成，不写入独立墙钟时间以保证可复现）`);
  lines.push(`- **链式最终门禁结论：${g.conclusion === 'PASS' ? 'PASS（通过）' : 'NOT_PASSED（未通过，阻塞不豁免）'}**`);
  lines.push(`- 本阶段自身门禁标准是否满足：**${g.selfOk ? '满足' : '未满足'}**（见第 3、6 节）`);
  lines.push(`- 本阶段任务自身完成度：${stageTasks.length - g.nonDoneStageTasks.length}/${stageTasks.length} DONE${g.nonDoneStageTasks.length ? `（未完成：${g.nonDoneStageTasks.map((t) => `${t.id}=${t.status}`).join('、')}）` : ''}`);
  const prevCount = Number(g.stage);
  lines.push(`- 前置门禁链复查：${g.failedPredecessorGates.length === 0 ? `前置 ${prevCount} 个门禁全部 PASS` : `前置门禁未通过：${g.failedPredecessorGates.join('、')}`}`);
  lines.push('');
  lines.push('## 1. 任务书门禁原文标准');
  lines.push('');
  lines.push('```text');
  lines.push(gateBlock(gate));
  lines.push('```');
  lines.push('');
  lines.push('## 2. 本阶段任务实际状态明细（与 ledger.json 一致）');
  lines.push('');
  lines.push(`状态分布：${writeJsonInline(byStatus)}`);
  lines.push('');
  lines.push('| 任务 ID | 任务标题 | 优先级 | 实际状态 | 依赖 | 证据文件 |');
  lines.push('|---|---|---|---|---|---|');
  for (const t of stageTasks) {
    lines.push(`| ${t.id} | ${t.title} | ${t.priority} | ${t.status} | ${(t.dependencies || []).join('、') || '—'} | docs/execution/evidence/${t.id}.md |`);
  }
  lines.push('');
  lines.push('## 3. 专项门禁标准核对（本阶段自身范围，不含前置链）');
  lines.push('');
  lines.push(`- 本阶段任务全部 DONE：${g.allStageTasksDone ? '是' : '否'}`);
  for (const s of g.specialChecks) lines.push(`- ${s.ok ? '已通过专项核对' : '未满足专项要求'}：${s.text}`);
  if (!g.specialChecks.length) lines.push('- 本阶段无额外独立机器专项项，以本阶段全部任务 DONE 与联合验证证据为准。');
  lines.push(`- 本阶段专项核对结论：${g.selfOk ? '本阶段自身范围内的任务完成度与上述专项门禁要求均满足。' : '本阶段自身门禁标准未满足（详见上方非 DONE 任务与未满足专项项）。'}`);
  lines.push('');
  lines.push('## 4. 联合验证命令与实际执行结果');
  lines.push('');
  lines.push('| 验证命令 | 实际证据记录 | 证据路径 |');
  lines.push('|---|---|---|');
  lines.push(`| \`npm run verify\`（含 typecheck / lint / test / test:integration / package / test:e2e / test:offline / test:golden / acceptance:aggregate / 清单与报告生成 / verify:tasks / verify:reports / privacy:scan） | ${staticEvidenceText.replace(/\|/g, '/')} | \`package.json\` scripts.verify、\`docs/execution/ledger.json\` |`);
  const goldenRunsText = goldenSummary?.runs ? goldenSummary.runs.map((r) => `${r.label} exit=${r.exitCode}`).join('；') : '未生成';
  lines.push(`| \`npm run test:golden\`（node scripts/run-golden.mjs） | allPassed=${goldenSummary?.allPassed === true}、与当前 src 指纹一致=${goldenFresh}（${goldenRunsText}） | \`docs/execution/evidence/golden-results.json\` |`);
  lines.push(`| \`npm run test:at\` + \`npm run acceptance:aggregate\` | AT-01~23 汇总：${atSummaryText} | \`docs/execution/evidence/at-results.json\` |`);
  lines.push(`| \`npm run test:e2e\`（打包 Electron Playwright） | failedTests=${Array.isArray(e2eMain?.failedTests) ? e2eMain.failedTests.length : '未记录'}、pageErrors=${Array.isArray(e2eMain?.pageErrors) ? e2eMain.pageErrors.length : '未记录'}、externalRequests=${Array.isArray(e2eMain?.externalRequests) ? e2eMain.externalRequests.length : '未记录'}、appAsarSha256=${e2eMain?.appAsarSha256 || '未记录'} | \`docs/execution/evidence/e2e-main-results.json\` |`);
  lines.push(`| \`npm run test:installer\` 与 \`npm run test:offline\` | installer.success=${installerReport?.success === true}（版本 ${installerReport?.testedFinalVersion || '—'}）、upgrade success=${installerUpgradeReport?.success === true}、offline.passed=${offlineReport?.passed === true}（非回环 Established=${offlineReport?.nonLoopbackEstablishedTotal ?? '—'}）、本机综合=${installerChecks.localInstallerVerified}、干净环境=${installerChecks.cleanVmTested} | \`docs/execution/evidence/installer/installer-report.json\`、\`docs/execution/evidence/offline-socket-check.json\` |`);
  lines.push('');
  lines.push('## 5. 需求追踪与 P0 快照（生成时实测）');
  lines.push('');
  lines.push(`- ${reqRows.length} 项需求追踪：PASS ${reqPass}/${reqRows.length}（非 PASS 项均未伪装为 PASS）。`);
  lines.push(`- P0 任务：${p0Done}/${p0Tasks.length} DONE；release-manifest.json 发布裁决：\`${releaseStatus}\`（路径 \`docs/execution/release-manifest.json\`）。`);
  lines.push('');
  lines.push('## 6. 门禁结论与原因');
  lines.push('');
  const reasons = [];
  if (g.nonDoneStageTasks.length) reasons.push(`本阶段存在非 DONE 任务（${g.nonDoneStageTasks.map((t) => `${t.id}=${t.status}`).join('、')}）`);
  for (const s of g.specialChecks.filter((s) => !s.ok)) reasons.push(s.text);
  if (g.failedPredecessorGates.length) reasons.push(`前置门禁链未通过（${g.failedPredecessorGates.join('、')}）——任务书规定各门禁“必须完成本阶段相关任务并复查前置门禁”，门禁结论不接受依赖豁免`);

  if (g.chainOk) {
    lines.push('本阶段任务全部 DONE、专项门禁要求满足、前置门禁全部通过，无外部阻塞条件被豁免，**链式门禁判定：PASS**。');
  } else {
    lines.push(`**链式门禁判定：NOT_PASSED（阻塞，未标通过、未使用任何豁免）**${g.selfOk ? '。本阶段自身任务与专项标准已满足，未通过仅因前置门禁链阻塞' : ''}。具体原因：${reasons.join('；')}。`);
    const needAuth = reasons.some((r) => /BLOCKED_AUTH|真实模型|获准真实模型/.test(r));
    const needData = reasons.some((r) => /BLOCKED_DATA|T09-01|T09-04/.test(r));
    const needEnv = reasons.some((r) => /干净环境|干净机/.test(r)) || g.failedPredecessorGates.length === 0 && g.nonDoneStageTasks.some((t) => t.id === 'T12-02');
    const unblock = [];
    if (needAuth) unblock.push('模型授权类：学校/教师提供获批 OpenAI 兼容服务地址、模型、凭据与数据使用许可后重跑真实模型验收');
    if (needData) unblock.push('真实样本类：提供其他五科/校内期中授权真实专用格式原件并通过逐字段对账');
    if (needEnv) unblock.push('环境类：在全新干净 Windows OS 环境对同一 SHA-256 安装包完成安装/业务/离线/恢复终验');
    if (unblock.length) lines.push('');
    for (const u of unblock) lines.push(`- 解除阻塞所需实际条件：${u}。`);
  }
  return lines.join('\n') + '\n';
}

function buildPerformanceMarkdown() {
  if (!perf) {
    return '# 性能与规模基准报告（T07-05）\n\n- 尚未找到 `docs/execution/evidence/performance-benchmark.json`（运行 `npm run test:integration` 后由 `scale-benchmark.test.ts` 生成）。\n';
  }
  const env = perf.environment || {};
  const sc = perf.scale || {};
  const m = perf.methodology || {};
  const lines = [];
  lines.push('# 性能与规模基准报告（T07-05）');
  lines.push('');
  lines.push(`- 数据源：` + '`docs/execution/evidence/performance-benchmark.json`' + `（由 \`tests/integration/scale-benchmark.test.ts\` 真实运行产出；开始 ${perf.startedAt || '—'}，完成 ${perf.finishedAt || '—'}，总耗时 ${perf.totalWallMs ?? '—'} ms）`);
  lines.push(`- 测试性质：\`${perf.testNature || 'SYNTHETIC_SCALE_BENCHMARK'}\`（100% 合成规模数据），测试状态：completed=\`${perf.completed === true}\`；sourceFingerprint=\`${perf.sourceFingerprint || '—'}\`（与当前 src 一致：${perf.sourceFingerprint === sourceFingerprint}）`);
  lines.push('- 复现命令：`npm run test:integration`（或 `node scripts/run-integration.mjs tests/integration/scale-benchmark.test.ts`）');
  lines.push('');
  lines.push('## 1. 测试环境与口径限制（如实披露）');
  lines.push('');
  lines.push('| 项目 | 实测值 |');
  lines.push('|---|---|');
  lines.push(`| CPU | ${env.cpuModel || '—'}（逻辑核 ${env.cpuLogicalCores ?? '—'}） |`);
  lines.push(`| 内存 | ${env.totalMemoryGiB ?? '—'} GiB（${env.totalMemoryBytes ?? '—'} 字节） |`);
  lines.push(`| 操作系统 | ${env.windowsVersion || '—'} / build ${env.windowsRelease || '—'} (${env.platform || '—'} ${env.arch || '—'}) |`);
  lines.push(`| 运行时 | Electron ${env.electronVersion || '—'}（Node ${env.nodeVersion || '—'}，ABI ${env.electronAbiModulesVersion || '—'}），SQLite ${env.sqliteVersion || '—'}，better-sqlite3 ${env.betterSqlite3Version || '—'} |`);
  lines.push(`| 电源方案 | ${String(env.powerScheme?.rawText || env.powerScheme?.guid || '—').replace(/\|/g, '/')} |`);
  lines.push(`| 起始整机 CPU 忙碌率估算 | ${env.cpuBusyPercentAtStart ?? '—'}%（200ms 采样窗口） |`);
  lines.push(`| 计时方式 | ${m.timingApi || '—'}，单位 ${m.unit || 'ms'}；分位数算法：${m.percentileMethod || '—'}；常规样本 N=${m.defaultSamples ?? '—'}，冷开 N=${m.coldOpenSamples ?? '—'}，备份 N=${m.backupSamples ?? '—'}，预热 ${m.warmupIterations ?? '—'} 次 |`);
  lines.push(`| 缓存口径 | ${m.cachePolicy || '—'} |`);
  lines.push('');
  lines.push(`> **负载与冷启动口径声明**：${env.loadBackgroundNote || ''} coldOpenMs 为${m.coldOpenScopeNote || 'DB/服务层重开连接口径，非 Electron 安装包进程级冷启动'}。`);
  lines.push('');
  lines.push('## 2. 规模数据集与完整性核对');
  lines.push('');
  lines.push(`- 规模：${sc.students} 名学生 × ${sc.exams} 次考试（${sc.academicYears} 个学年：${sc.examDateRange?.start} ~ ${sc.examDateRange?.end}）× ${sc.subjectsPerExam} 科 × 每科 ${sc.leafQuestionsPerSubject} 道计分 LEAF 小题。`);
  lines.push(`- 数据库存储大小：${sc.dbFileSizeMiB} MiB（${sc.dbFileSizeBytes} 字节）；引用原件 ${sc.objectFileCountOnDisk} 个（${sc.objectTotalMiB} MiB）。用户表 ${sc.userTableCount} 张，schemaVersion=${sc.schemaVersion}，dataRevision=${sc.dataRevision}。`);
  lines.push(`- 外键违规：${sc.foreignKeyViolationCount}；integrity_check：${writeJsonInline(sc.integrityCheckResult)}；满分切分校验：${writeJsonInline(sc.questionMaxSumCheck)}；逐题合计与官方分核对：${writeJsonInline(sc.globalLeafVsOfficialCheck)}。`);
  lines.push('');
  lines.push('| 核心表 | 行数 |');
  lines.push('|---|---:|');
  for (const [k, v] of Object.entries(sc.rows || {})) lines.push(`| \`${k}\` | ${v} |`);
  lines.push('');
  lines.push('成绩与逐题状态分布（真 0、缺考、未选考、未扫描分开，不补 0）：');
  lines.push('');
  lines.push('```json');
  lines.push(JSON.stringify(sc.statusDistribution, null, 2));
  lines.push('```');
  lines.push('');
  lines.push('## 3. 服务层、AI 工具与底层 SQL 基准（每次测量前清空应用层缓存）');
  lines.push('');
  lines.push('| 指标键 | 标签 | 样本 N | P50 (ms) | P95 (ms) | Mean (ms) | Max (ms) | 1s 参考判定 |');
  lines.push('|---|---|---:|---:|---:|---:|---:|---|');
  for (const [key, b] of Object.entries(perf.benchmarks || {})) {
    const p50 = b.p50Ms ?? b.medianMs ?? '—';
    const meets = b.meetsPrdP95Under1s === true ? '达标' : b.meetsPrdP95Under1s === false ? '未达标' : '非 1s 对照项';
    lines.push(`| \`${key}\` | ${String(b.label || key).replace(/\|/g, '/')} | ${b.n ?? '—'} | ${p50} | ${b.p95Ms ?? '—'} | ${b.meanMs ?? '—'} | ${b.maxMs ?? '—'} | ${meets} |`);
  }
  lines.push('');
  lines.push('## 4. EXPLAIN 查询计划摘要');
  lines.push('');
  lines.push(`核心查询命中索引检查：allCoreFkAndRangeQueriesUseIndexSearch=${perf.explain?.allCoreFkAndRangeQueriesUseIndexSearch}（coreCheckedCount=${perf.explain?.coreCheckedCount}，informational=${perf.explain?.informationalPlansCheckedCount}）。`);
  lines.push('');
  for (const q of perf.explain?.queries || []) {
    lines.push(`- **${q.name}**：\`${(q.details || []).join('；').replace(/`/g, "'")}\`${q.note ? `（${q.note}）` : ''}`);
  }
  lines.push('');
  lines.push('## 5. 工具返回上限与分页保护');
  lines.push('');
  lines.push('```json');
  lines.push(JSON.stringify(perf.truncationChecks, null, 2));
  lines.push('```');
  lines.push('');
  lines.push('## 6. PRD 目标对照与诚实边界');
  lines.push('');
  lines.push('| 编号 | 场景 | PRD 目标原文 | 目标 ms | 实测摘要 | meetsTarget | 结论 |');
  lines.push('|---|---|---|---:|---|---|---|');
  for (const p of perf.prdComparison || []) {
    const measured = p.measuredSummary ? writeJsonInline(p.measuredSummary) : `P50=${p.measuredP50Ms} / P95=${p.measuredP95Ms} / Max=${p.measuredMaxMs}`;
    const meets = p.meetsTarget === true ? 'true（达标）' : p.meetsTarget === false ? 'false（未达标）' : 'null（口径不同，不作达标结论）';
    lines.push(`| ${p.id} | ${String(p.scenario || '').replace(/\|/g, '/')} | ${String(p.prdTargetText || '').replace(/\|/g, '/')} | ${p.targetMs ?? '—'} | \`${measured.replace(/`/g, "'")}\` | ${meets} | ${String(p.conclusion || 'P95 对照实测').replace(/\|/g, '/')} |`);
  }
  lines.push('');
  lines.push('## 7. 备份、解析 Worker 与内存（完整结构化数据，不截断）');
  lines.push('');
  lines.push('### 7.1 内存变化');
  lines.push('');
  lines.push('| 阶段 | RSS (MB) | heapUsed (MB) | heapTotal (MB) | external (MB) |');
  lines.push('|---|---:|---:|---:|---:|');
  for (const [k, v] of Object.entries(perf.memory || {})) lines.push(`| ${k} | ${v.rssMb} | ${v.heapUsedMb} | ${v.heapTotalMb} | ${v.externalMb} |`);
  lines.push('');
  for (const [title, obj] of [['7.2 备份与预检完整数据', perf.backup], ['7.3 parser-worker 解析完整数据', perf.parserWorker], ['7.4 清理与环境收尾数据', perf.cleanup]]) {
    lines.push(`#### ${title}`);
    lines.push('');
    lines.push('<details><summary>展开完整 JSON</summary>');
    lines.push('');
    lines.push('```json');
    lines.push(JSON.stringify(obj ?? {}, null, 2));
    lines.push('```');
    lines.push('');
    lines.push('</details>');
    lines.push('');
  }
  return lines.join('\n');
}

const targets = [];
targets.push({ path: path.join(root, 'docs/execution/performance-report.md'), content: buildPerformanceMarkdown() });
fs.mkdirSync(path.join(root, 'docs/execution/gates'), { recursive: true });
for (const g of gates) {
  targets.push({ path: path.join(root, `docs/execution/gates/${g.gate}.md`), content: buildGateMarkdown(g) });
}

if (checkMode) {
  const mismatches = targets.filter((t) => !fs.existsSync(t.path) || fs.readFileSync(t.path, 'utf8') !== t.content);
  if (mismatches.length) {
    for (const t of mismatches) console.error(`Report out of sync: ${path.relative(root, t.path)} (run npm run reports:generate)`);
    process.exit(1);
  }
  console.log(`Execution reports verified (${targets.length} files byte-identical, deterministic).`);
} else {
  for (const t of targets) fs.writeFileSync(t.path, t.content, 'utf8');
  console.log(`Execution reports generated: performance-report.md + ${gates.length} gate files (chain PASS: ${gates.filter((g) => g.conclusion === 'PASS').map((g) => g.gate).join(',') || 'none'}).`);
}
