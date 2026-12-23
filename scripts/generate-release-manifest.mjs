import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { computeInstallerChecks, computeReleaseManifest, computeSourceFingerprint, isApprovedAiReportFresh, sha256File } from './lib/acceptance-gates.mjs';

const root = process.cwd();
const readJson = (p, fallback = null) => (fs.existsSync(p) ? JSON.parse(fs.readFileSync(p, 'utf8')) : fallback);

// Refuse to build release manifest from unsynchronized ledger / TASKS / trace files.
execFileSync(process.execPath, ['scripts/sync-ledger.mjs', '--check'], { cwd: root, stdio: 'inherit' });

const ledger = readJson(path.join(root, 'docs/execution/ledger.json'), { tasks: [] });
const pkg = readJson(path.join(root, 'package.json'), { version: '0.0.0' });
const version = pkg.version;

let commit = 'uncommitted-worktree';
try { commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); } catch { /* no commit yet */ }
const gitDirty = (() => {
  try { return execFileSync('git', ['status', '--porcelain'], { cwd: root, encoding: 'utf8' }).trim().length > 0; } catch { return true; }
})();

const setupDir = path.join(root, 'out/make/squirrel.windows/x64');
const setupPath = (() => {
  if (!fs.existsSync(setupDir)) return null;
  const exact = path.join(setupDir, `StudyTrack-${version}-Setup.exe`);
  if (fs.existsSync(exact)) return exact;
  const found = fs.readdirSync(setupDir).filter((f) => f.endsWith('.exe')).map((f) => path.join(setupDir, f)).find((p) => path.basename(p).includes(version));
  return found || null;
})();
const artifactSha256 = sha256File(setupPath);
const appAsarSha256 = sha256File(path.join(root, 'out/study-track-win32-x64/resources/app.asar'));

const traceText = fs.existsSync(path.join(root, 'docs/execution/requirements-trace.md'))
  ? fs.readFileSync(path.join(root, 'docs/execution/requirements-trace.md'), 'utf8')
  : '';
const reqRows = [];
for (const line of traceText.split(/\r?\n/)) {
  const m = line.match(/^\| ((?:FR|NFR)-[A-Z0-9-]+) \| (P\d) \| ([^|]+) \| ([A-Z_]+) \|/);
  if (m) reqRows.push({ id: m[1], priority: m[2], tasks: m[3].split(/,\s*/).filter(Boolean), status: m[4] });
}

const evDir = path.join(root, 'docs/execution/evidence');
const atData = readJson(path.join(evDir, 'at-results.json'), { items: [] });
const atItems = atData.items || [];
const installerReport = readJson(path.join(evDir, 'installer/installer-report.json'));
const installerUpgradeReport = readJson(path.join(evDir, 'installer/installer-upgrade-report.json'));
const offlineReport = readJson(path.join(evDir, 'offline-socket-check.json'));
const cleanVmReport = readJson(path.join(evDir, 'installer/clean-vm-report.json'));
const goldenSummary = readJson(path.join(evDir, 'golden-results.json'));
const perf = readJson(path.join(evDir, 'performance-benchmark.json'));
const formatInventory = readJson(path.join(evDir, 'format-inventory.json'));
const approvedAiReport = readJson(path.join(evDir, 'approved-ai-verification.json'));

const sourceFingerprint = computeSourceFingerprint(root);
const approvedRealProviderTested = isApprovedAiReportFresh(approvedAiReport, { sourceFingerprint, appAsarSha256, setupSha256: artifactSha256 });
const goldenFresh = Boolean(goldenSummary && goldenSummary.sourceFingerprint === sourceFingerprint);

const installerChecks = computeInstallerChecks({
  version,
  setupSha256: artifactSha256,
  appAsarSha256,
  installerReport,
  installerUpgradeReport,
  offlineReport,
  cleanVmReport
});

const artifact = setupPath && artifactSha256
  ? { path: path.relative(root, setupPath).replace(/\\/g, '/'), sha256: artifactSha256, sizeBytes: fs.statSync(setupPath).size, signature: 'UNSIGNED_LOCAL_BUILD' }
  : { path: null, sha256: null };

const installerEvidencePaths = [
  'docs/execution/evidence/installer/installer-report.json',
  'docs/execution/evidence/installer/installer-upgrade-report.json',
  'docs/execution/evidence/offline-socket-check.json',
  ...(cleanVmReport ? ['docs/execution/evidence/installer/clean-vm-report.json'] : [])
].filter((rel) => fs.existsSync(path.join(root, rel)));

const manifest = computeReleaseManifest({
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
  approvedAiModel: approvedRealProviderTested ? (approvedAiReport?.model || null) : null,
  commit,
  worktreeDirty: gitDirty,
  generatedAt: new Date().toISOString(),
  environmentText: `${os.type()} ${os.release()} ${os.arch()} / CPU: ${os.cpus()[0]?.model || 'unknown'}`,
  docsPresent: fs.existsSync(path.join(root, 'README.md')) && fs.existsSync(path.join(root, 'docs/operator-guide.md')),
  perfTested: Boolean(perf && perf.completed === true)
});

const { releaseStatus, tasks: taskSummary, requirements, p0Acceptance, knownLimitations, unverifiedFormats, securityNotes } = manifest;
const { p0GateChecks, fullGateChecks } = manifest.gates;
const tasks = ledger.tasks || [];
const p0Tasks = tasks.filter((t) => t.priority === 'P0');

fs.writeFileSync(path.join(root, 'docs/execution/release-manifest.json'), JSON.stringify(manifest, null, 2) + '\n');

const lines = [];
lines.push('# 学生学业成长追踪系统 验收报告');
lines.push('');
lines.push(`- 生成时间：${manifest.generatedAt}`);
lines.push(`- 版本 / Commit：\`${version}\` / \`${commit}\`${gitDirty ? '（生成清单时工作区存在未提交变更）' : ''}`);
lines.push(`- **发布裁决：\`${releaseStatus}\`**`);
lines.push(`- 发布包：${manifest.artifact.path || '尚未生成'}  \n  SHA-256：\`${manifest.artifact.sha256 || '—'}\``);
lines.push('');
lines.push('> 裁决依据：按任务书 §8.2 与 §8.3 逐条从账本与实测证据机械计算。任一 P0 硬条件（含获准真实 AI 服务实测、真实专用样本格式、绑定当前产物的离线/安装证据以及任务书要求的干净环境验收）未满足时，发布状态保持 `NOT_READY`，绝不手写 `READY`。');
lines.push('');
lines.push('## 1. 发布门槛逐项核对');
lines.push('');
lines.push('### P0_RELEASE_READY 门槛');
lines.push('| 条件 | 结果 |');
lines.push('|---|---|');
for (const [k, v] of Object.entries(p0GateChecks)) lines.push(`| ${k} | ${v ? 'PASS' : 'NOT_MET'} |`);
lines.push('');
lines.push('### FULL_RELEASE_READY 门槛');
lines.push('| 条件 | 结果 |');
lines.push('|---|---|');
for (const [k, v] of Object.entries(fullGateChecks)) lines.push(`| ${k} | ${v ? 'PASS' : 'NOT_MET'} |`);
lines.push('');
lines.push('## 2. 83 项任务与 147 项需求汇总');
lines.push('');
lines.push(`- 任务状态分布：${JSON.stringify(taskSummary.byStatus)}（P0 共 ${p0Tasks.length} 项，P0 全部 DONE：${taskSummary.p0.allDone}）。`);
lines.push(`- 需求状态：共 ${requirements.total} 项，PASS ${requirements.pass}；P0 需求 ${requirements.p0Pass}/${requirements.p0Total} PASS。完整逐条矩阵见 [requirements-trace.md](./requirements-trace.md)。`);
lines.push('');
lines.push('各任务证据位于 `docs/execution/evidence/Txx-yy.md`，状态以 `docs/execution/ledger.json` 为唯一真相。');
lines.push('');
lines.push('## 3. SDD 黄金测试 G-01～G-23');
lines.push('');
lines.push(goldenSummary ? `- 黄金套件总状态：${manifest.golden.passed ? '全部机器断言通过且与当前 src 指纹一致' : goldenSummary.allPassed ? '历史结果通过但 sourceFingerprint 与当前 src 不一致，需重跑' : '存在未通过项'}（详见 golden-results.json 与各黄金测试日志）。` : '- 黄金套件尚未生成汇总文件。');
lines.push('- 纯指标基准 `tests/unit/g01-g11-verification.test.ts`（G-01～G-11）；集成黄金 `tests/golden/`（G-12～G-18、G-23，真实 SQLite / 解析 Worker / AI 工具与证据 / 备份排除）；G-19～G-22 的安全/权限/证据防伪造断言在 AI 单测与 AT-14 / 打包 E2E 中同步验证。');
lines.push('');
lines.push('## 4. 首期 23 项端到端验收（AT-01～AT-23）');
lines.push('');
lines.push(`汇总：PASS ${p0Acceptance.pass} / FAIL ${p0Acceptance.fail} / BLOCKED ${p0Acceptance.blocked}（共 ${atItems.length}/23 已登记，原子件 sourceFingerprint 已与当前 src 绑定校验）。`);
lines.push('');
lines.push('| 编号 | 状态 | 实际测试对象与输入 | 预期与观测结果 | 证据路径 |');
lines.push('|---|---|---|---|---|');
if (atItems.length) {
  for (const a of atItems) {
    lines.push(`| ${a.id} | ${a.status} | ${String(a.input || '').replace(/\|/g, '/')} | ${String(a.observed || '').replace(/\|/g, '/')} | ${(a.evidence || '').replace(/\|/g, ',')} |`);
  }
} else {
  lines.push('| — | 待执行 | — | — | — |');
}
lines.push('');
lines.push('## 5. Windows 安装、升级、卸载、离线与干净环境实测');
lines.push('');
lines.push('| 子项 | 结果 |');
lines.push('|---|---|');
const subLabels = {
  localInstallPassed: '本机真实 Squirrel 安装成功',
  testedVersionMatches: '安装运行版本与 package.json 一致',
  setupShaMatchesTested: '被测 Setup SHA-256 与当前 Setup 一致',
  upgradePassed: '历史版本原地升级数据保留且 SHA 绑定当前 Setup',
  uninstallPreservesData: '卸载后用户数据目录与数据库保留',
  backupRestorePassed: '安装后应用内创建备份并恢复到独立新工作区且分数不变',
  offlinePassed: '进程树非回环 Established TCP 采样为 0',
  offlineMatchesCurrentPackage: '离线测试 app.asar 哈希与当前包一致',
  localInstallerVerified: '本机隔离 userData 安装链路综合结论',
  cleanVmTested: '全新干净 OS 环境验收（绑定同一 Setup SHA）'
};
for (const [k, label] of Object.entries(subLabels)) {
  lines.push(`| ${label}（${k}） | ${installerChecks[k] ? 'PASS' : 'NOT_MET'} |`);
}
lines.push('');
if (installerReport) {
  lines.push(`- 本机测试环境：${installerReport.os} ${installerReport.arch}（隔离 userData 目录，非全新干净 OS 虚拟机）。`);
  lines.push(`- 本机安装报告 success=${installerReport.success}，报告路径 \`docs/execution/evidence/installer/installer-report.json\` 与 \`installer-upgrade-report.json\`。`);
} else {
  lines.push('- 尚未生成本机 installer-report.json。');
}
lines.push('');
lines.push('## 6. 性能与规模基准');
lines.push('');
lines.push(perf && perf.completed === true ? '- 已完成规模基准，详见 `docs/execution/performance-report.md` 与 `docs/execution/evidence/performance-benchmark.json`（硬件、规模行数、P50/P95、EXPLAIN 与备份耗时如实记录）。' : '- 规模基准尚未完整生成。');
lines.push('');
lines.push('## 7. 安全、隐私与模型边界说明');
lines.push('');
for (const s of securityNotes) lines.push(`- ${s}`);
lines.push('');
lines.push('## 8. 已知限制、未验证格式与解除阻塞所需条件');
lines.push('');
for (const l of knownLimitations) lines.push(`- ${l}`);
if (unverifiedFormats.length) lines.push('- 未验证专用格式清单：' + unverifiedFormats.join('；') + '。');
else lines.push('- 未验证专用格式清单：无（关联任务均已 DONE）。');
lines.push('');
lines.push('### 仍需外部协助输入的事项');
lines.push('');
if (Array.isArray(manifest.actionRequiredItems) && manifest.actionRequiredItems.length) {
  for (const item of manifest.actionRequiredItems) lines.push(`- ${item}`);
} else {
  lines.push('- 无外部输入缺口（外部模型、真实格式与干净环境条件均已满足）。');
}
lines.push('');
if (approvedRealProviderTested) {
  lines.push(`- 外部模型验收与自由配置状态：已使用获准真实模型 \`${manifest.externalModel?.model || approvedAiReport?.model || '已配置模型'}\` 完成端到端、工具核验与红队验收（绑定当前 src 指纹、app.asar 与 Setup SHA），无需再补模型授权。软件内可在“设置 → AI 模型与外发安全”自由更换任意 OpenAI 兼容模型；更换服务或修改代码后，可设置环境变量 \`STUDYTRACK_APPROVED_AI_KEY\` 运行 \`npm run verify:approved-ai\` 重新生成新鲜验收报告。`);
}

const p1p2Final = readJson(path.join(evDir, 'p1p2-acceptance.json'));
lines.push('');
lines.push('## 9. §7 进阶（P1/P2）验收逐项结果');
lines.push('');
if (p1p2Final && Array.isArray(p1p2Final.items)) {
  const s7Reason = [
    !cleanVmReport || manifest.windows?.cleanVmTested !== true ? '干净目标机环境' : null,
    unverifiedFormats.length ? '真实专用格式原件' : null,
    !approvedRealProviderTested ? '外部模型授权' : null
  ].filter(Boolean).join('、') || '部分统计口径子项';
  lines.push(`汇总状态分布：${JSON.stringify(p1p2Final.summary)}（共 ${p1p2Final.items.length} 项）。尚未满足的项关联外部条件（${s7Reason}）或本地核查口径，按规则如实记 BLOCKED_DATA / PARTIAL / BLOCKED_ENV 等，不冒充全通过。`);
  lines.push('');
  lines.push('| 条目 | 标题 | 状态 | 已验证子项 | 未决/阻塞说明 |');
  lines.push('|---|---|---|---|---|');
  for (const it of p1p2Final.items) {
    lines.push(`| ${it.key} | ${String(it.title || '').replace(/\|/g, '/')} | ${it.status} | ${(it.verifiedSubChecks || []).length} 项 | ${String((it.blockers || []).join('；') || it.notes || '—').replace(/\|/g, '/').slice(0, 400)} |`);
  }
} else {
  lines.push('- `p1p2-acceptance.json` 尚未生成完整 15 项汇总。');
}
lines.push('');
lines.push('---');
lines.push('由 `scripts/generate-release-manifest.mjs` 自动生成；源数据：`docs/execution/ledger.json`、`at-results.json`、`p1p2-acceptance.json`、`golden-results.json`、`performance-benchmark.json`、`installer-report.json`、`offline-socket-check.json`。');

fs.writeFileSync(path.join(root, 'docs/execution/acceptance-report.md'), lines.join('\n') + '\n');
console.log(`Release manifest generated at docs/execution/release-manifest.json: releaseStatus=${releaseStatus}, done=${taskSummary.done}/${taskSummary.total}, P0 reqs PASS=${requirements.p0Pass}/${requirements.p0Total}, AT pass=${p0Acceptance.pass}/23, localInstaller=${installerChecks.localInstallerVerified}, cleanVm=${installerChecks.cleanVmTested}`);
