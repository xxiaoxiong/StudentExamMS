import fs from 'node:fs';
import path from 'node:path';

export const V2_STATUSES = [
  'TODO', 'IN_PROGRESS', 'IMPLEMENTED', 'DONE',
  'BLOCKED_ENV', 'BLOCKED_DATA', 'BLOCKED_AUTH', 'FAILED',
  'NOT_IN_V2', 'DEFERRED_BY_SCOPE'
];

export const V2_GATE_IDS = ['G0', 'G1', 'G2', 'G3', 'G4', 'G5', 'G6'];

const PHASE_TITLES = {
  '00': 'Phase 0 — 基线审计、范围锁定、规格与交付控制',
  '01': 'Phase 1 — P0 历史单科化、范围一致性与导航',
  '02': 'Phase 2 — P0 导入快速通道、首个成功任务',
  '03': 'Phase 3 — P0/P1 考试、学生与教学闭环',
  '04': 'Phase 4 — P1 使用成熟框架升级 AI 助教',
  '05': 'Phase 5 — P2 限定复杂 Agent、长期任务与持久化',
  '06': 'Phase 6 — P0 发布、迁移与验收'
};

export function validateV2Ledger(ledger, opts = {}) {
  const errors = [];
  const root = opts.root || process.cwd();
  if (!ledger || ledger.schemaVersion !== 2) errors.push('ledger.schemaVersion must be 2');
  const tasks = Array.isArray(ledger?.tasks) ? ledger.tasks : [];
  if (tasks.length !== 55) errors.push(`expected 55 tasks, got ${tasks.length}`);
  const ids = new Set();
  for (const t of tasks) {
    if (ids.has(t.id)) errors.push(`duplicate task id ${t.id}`);
    ids.add(t.id);
  }
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const commandPattern = /\b(?:npm|node|npx)\s+(?:run\s+)?[\w:.-]+|scripts\/[\w./-]+\.(?:mjs|cjs|ps1|cmd)/;
  for (const t of tasks) {
    if (!V2_STATUSES.includes(t.status)) { errors.push(`${t.id} invalid status ${t.status}`); continue; }
    for (const dep of t.dependencies || []) {
      if (!byId.has(dep)) errors.push(`${t.id} depends on unknown ${dep}`);
    }
    const evidenceRel = `docs/v2/evidence/${t.id}.md`;
    const evidenceAbs = path.join(root, evidenceRel);
    if (!fs.existsSync(evidenceAbs)) {
      errors.push(`${t.id} missing evidence file ${evidenceRel} (run sync-v2-ledger.mjs --write)`);
    } else {
      const text = fs.readFileSync(evidenceAbs, 'utf8');
      const m = text.match(/^-\s*状态[：:]\s*([^\r\n]+)/m);
      const evStatus = m ? m[1].replace(/[*`]/g, '').trim().split(/[\s（(]/)[0] : 'NONE';
      if (evStatus !== t.status) errors.push(`${t.id} evidence status (${evStatus}) != ledger status (${t.status})`);
    }
    if (t.status !== 'DONE' && t.status !== 'NOT_IN_V2' && t.status !== 'DEFERRED_BY_SCOPE') {
      if (!t.evidencePaths || !t.evidencePaths.length) errors.push(`${t.id} missing evidencePaths`);
    }
    if (t.status === 'DONE') {
      if (t.blocker) errors.push(`${t.id} DONE must not have blocker`);
      if (!Array.isArray(t.checks) || t.checks.length === 0) errors.push(`${t.id} DONE requires non-empty checks`);
      else if (!t.checks.some((c) => commandPattern.test(String(c)))) errors.push(`${t.id} DONE requires at least one check with an executable command`);
      for (const dep of t.dependencies || []) {
        const d = byId.get(dep);
        if (d && d.status !== 'DONE') {
          const waived = t.dependencyWaivers && typeof t.dependencyWaivers[dep] === 'string' && t.dependencyWaivers[dep].trim().length >= 10;
          if (!waived) errors.push(`${t.id} DONE but dependency ${dep} is ${d.status} without dependencyWaiver`);
        }
      }
    }
    if (t.status.startsWith('BLOCKED')) {
      if (!t.blocker || String(t.blocker).trim().length < 10) errors.push(`${t.id} ${t.status} requires concrete blocker`);
    }
  }
  const gates = Array.isArray(ledger?.gates) ? ledger.gates : [];
  for (const gid of V2_GATE_IDS) {
    if (!gates.some((g) => g.id === gid)) errors.push(`missing gate ${gid}`);
  }
  for (const g of gates) {
    for (const id of g.requires || []) if (!byId.has(id)) errors.push(`gate ${g.id} references unknown task ${id}`);
  }
  if (!ledger?.releaseGate || !Array.isArray(ledger.releaseGate.statuses)) errors.push('ledger.releaseGate missing');
  return { ok: errors.length === 0, errors, tasks, byId };
}

export function computeV2Gates(ledger) {
  const byId = new Map((ledger.tasks || []).map((t) => [t.id, t]));
  const gates = (ledger.gates || []).map((g) => {
    const required = g.requires || [];
    const states = required.map((id) => ({ id, status: byId.get(id)?.status || 'TODO' }));
    const notDone = states.filter((s) => s.status !== 'DONE');
    let ownStatus = 'PASS';
    if (notDone.length > 0) {
      const onlyExternal = notDone.every((s) => s.status.startsWith('BLOCKED'));
      ownStatus = onlyExternal ? 'BLOCKED_EXTERNAL' : 'NOT_PASSED';
    }
    return {
      id: g.id,
      phase: g.phase,
      title: g.title,
      ownStatus,
      required: states,
      notDone
    };
  });
  let chainOk = true;
  for (const g of gates) {
    const chainStatus = chainOk && g.ownStatus === 'PASS' ? 'PASS' : (g.ownStatus === 'PASS' && !chainOk ? 'NOT_PASSED' : g.ownStatus);
    g.chainStatus = chainStatus;
    chainOk = chainOk && g.ownStatus === 'PASS';
  }
  return gates;
}

function phaseTasks(ledger, phase) {
  return (ledger.tasks || []).filter((t) => t.phase === phase);
}

function allStatus(ledger, phases, allowed) {
  return phases.every((p) => phaseTasks(ledger, p).every((t) => allowed.includes(t.status)));
}

/**
 * Release status is computed mechanically from ledger task statuses plus machine-written evidence JSON.
 * It can never be set by hand; callers pass evidence loaded from docs/v2/evidence/v2-test-evidence.json
 * and docs/v2/evidence/package-binding.json.
 */
export function computeV2ReleaseStatus(ledger, evidence = {}) {
  const tests = evidence.tests || {};
  const pkg = evidence.package || {};
  const model = evidence.approvedModel || {};
  const blockers = [];
  const tasks = ledger.tasks || [];
  const byId = new Map(tasks.map((t) => [t.id, t]));

  const done = (id) => byId.get(id)?.status === 'DONE';
  const allDone = (ids) => ids.every(done);

  const testsFresh = Boolean(tests.freshForCurrentSource);
  const unitOk = tests.unit === 'PASS';
  const integrationOk = tests.integration === 'PASS';
  const goldenOk = tests.golden === 'PASS';
  const e2eOk = tests.e2e === 'PASS';
  const offlineOk = tests.offline === 'PASS';
  const privacyOk = tests.privacy === 'PASS';

  if (!testsFresh) blockers.push('test evidence not bound to current source fingerprint');
  if (!unitOk) blockers.push('unit tests not PASS');
  if (!integrationOk) blockers.push('integration tests not PASS');
  if (!goldenOk) blockers.push('golden tests not PASS');
  if (!e2eOk) blockers.push('packaged E2E not PASS');
  if (!offlineOk) blockers.push('offline check not PASS');
  if (!privacyOk) blockers.push('privacy scan not PASS');
  if (!pkg.built) blockers.push('final package not built');
  if (!pkg.sourceFingerprint || pkg.sourceFingerprint !== evidence.sourceFingerprint) blockers.push('package not bound to current source fingerprint');

  const p0Phases = ['00', '01', '02', '03'];
  const p0AllDone = allStatus(ledger, p0Phases, ['DONE']);
  if (!p0AllDone) blockers.push('P0 phases 00-03 contain tasks not DONE');
  for (const t of tasks.filter((x) => p0Phases.includes(x.phase) && x.status !== 'DONE')) {
    blockers.push(`${t.id}=${t.status}`);
  }

  const localPreview = p0AllDone && testsFresh && unitOk && integrationOk && goldenOk && e2eOk && Boolean(pkg.built) && Boolean(pkg.sourceFingerprint);

  const historyP0P1Phases = ['00', '01', '02', '03', '06'];
  const historyTasksAllDone = allStatus(ledger, historyP0P1Phases, ['DONE']);
  const cleanEnvRecorded = Boolean(evidence.cleanVmTested) || tests.cleanVm === 'PASS';
  const historyRelease = localPreview && historyTasksAllDone && offlineOk && privacyOk && cleanEnvRecorded && Boolean(pkg.boundToOfflineEvidence) && tests.installedUpgrade === 'PASS';
  if (localPreview && !historyTasksAllDone) {
    for (const t of tasks.filter((x) => historyP0P1Phases.includes(x.phase) && x.status !== 'DONE')) blockers.push(`history ${t.id}=${t.status}`);
  }
  if (localPreview && !cleanEnvRecorded) blockers.push('clean Windows environment acceptance not completed');
  if (localPreview && !pkg.boundToOfflineEvidence) blockers.push('package hash not bound to offline evidence');
  if (localPreview && !offlineOk) blockers.push('offline check not PASS');
  if (localPreview && !privacyOk) blockers.push('privacy scan not PASS');

  const aiIds = ['V2-401', 'V2-402', 'V2-403', 'V2-404', 'V2-405', 'V2-406', 'V2-407', 'V2-408', 'V2-409', 'V2-410', 'V2-501', 'V2-502', 'V2-503', 'V2-504', 'V2-505'];
  const aiAllDone = allDone(aiIds);
  const realModel = Boolean(model.verifiedByToolCalls && model.freshForCurrentSource && model.passed);
  const agentRelease = historyRelease && aiAllDone && realModel;
  if (historyRelease && !aiAllDone) {
    for (const id of aiIds.filter((x) => !done(x))) blockers.push(`agent ${id}=${byId.get(id)?.status || 'MISSING'}`);
  }
  if (historyRelease && !realModel) blockers.push('real approved model verification not completed or not bound to current source');

  let status = 'NOT_READY';
  if (agentRelease) status = 'AGENT_RELEASE_READY';
  else if (historyRelease) status = 'HISTORY_RELEASE_READY';
  else if (localPreview) status = 'LOCAL_PREVIEW_READY';

  return {
    status,
    levels: {
      LOCAL_PREVIEW_READY: localPreview,
      HISTORY_RELEASE_READY: historyRelease,
      AGENT_RELEASE_READY: agentRelease
    },
    checks: {
      testsFresh, unitOk, integrationOk, goldenOk, e2eOk, offlineOk, privacyOk,
      packageBuilt: Boolean(pkg.built), packageBoundToSource: Boolean(pkg.sourceFingerprint && pkg.sourceFingerprint === evidence.sourceFingerprint),
      packageBoundToOffline: Boolean(pkg.boundToOfflineEvidence), cleanEnvRecorded,
      p0AllDone, historyTasksAllDone, aiAllDone, realModelVerified: realModel
    },
    blockers: [...new Set(blockers)],
    sourceFingerprint: evidence.sourceFingerprint || null,
    packageSha256: pkg.sha256 || null
  };
}

export function buildV2TasksMarkdown(ledger, gates, release) {
  const tasks = ledger.tasks || [];
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const gateById = new Map((gates || []).map((g) => [g.id, g]));
  const lines = [];
  lines.push('# StudentExamMS 历史教师专用版 V2 任务清单（由 docs/v2/ledger.json 机械生成）');
  lines.push('');
  lines.push(`> 生成时间：${ledger.updatedAt || ''} ｜ 基线：${ledger.baseline}`);
  lines.push('> 唯一机器可读状态：`docs/v2/ledger.json`。本文件由 `node scripts/sync-v2-ledger.mjs` 从账本生成，禁止手工编辑。');
  lines.push('> Markdown checkbox 仅在账本状态为 `DONE` 时勾选；V1 历史账本 `docs/execution/ledger.json` 保持只读不改写。');
  lines.push('');
  lines.push('## 当前发布裁决（机械公式）');
  lines.push('');
  lines.push(`- 裁决：**${release.status}**`);
  lines.push(`- LOCAL_PREVIEW_READY=${release.levels.LOCAL_PREVIEW_READY} ｜ HISTORY_RELEASE_READY=${release.levels.HISTORY_RELEASE_READY} ｜ AGENT_RELEASE_READY=${release.levels.AGENT_RELEASE_READY}`);
  if (release.blockers.length) {
    lines.push('- 阻断项：');
    for (const b of release.blockers.slice(0, 30)) lines.push(`  - ${b}`);
  }
  lines.push('');
  lines.push('## 阶段门禁');
  lines.push('');
  lines.push('| 门禁 | 阶段 | 说明 | 自身状态 | 链式状态 | 未完成项 |');
  lines.push('|---|---|---|---|---|---|');
  for (const g of gates || []) {
    lines.push(`| ${g.id} | ${g.phase} | ${g.title} | ${g.ownStatus} | ${g.chainStatus} | ${g.notDone.map((x) => `${x.id}:${x.status}`).join(' ') || '—'} |`);
  }
  lines.push('');
  const phases = [...new Set(tasks.map((t) => t.phase))].sort();
  for (const ph of phases) {
    lines.push(`## ${PHASE_TITLES[ph] || `Phase ${ph}`}`);
    lines.push('');
    for (const t of tasks.filter((x) => x.phase === ph)) {
      const box = t.status === 'DONE' ? 'x' : ' ';
      const deps = (t.dependencies || []).join(', ') || '—';
      lines.push(`- [${box}] **${t.id}｜${t.title}**（${t.priority}）`);
      lines.push(`  - 状态：${t.status} ｜ 依赖：${deps}`);
      if (t.acceptance) lines.push(`  - 验收：${t.acceptance}`);
      if (t.blocker) lines.push(`  - 阻塞：${t.blocker}`);
      if (t.checks?.length) lines.push(`  - 检查：${t.checks.map((c) => String(c).replace(/\n/g, ' ')).join('；')}`);
      if (t.changedFiles?.length) lines.push(`  - 变更：${t.changedFiles.join(', ')}`);
      const evid = (t.evidencePaths || []).join(', ');
      if (evid) lines.push(`  - 证据：${evid}`);
    }
    lines.push('');
    const gate = (gates || []).find((g) => g.phase === ph);
    if (gate) {
      const gd = gateById.get(gate.id);
      lines.push(`> **${gate.id}** 自身=${gd.ownStatus}，链式=${gd.chainStatus}；要求：${gate.required.map((r) => r.id).join(', ')}`);
      lines.push('');
    }
  }
  lines.push('## V1 非范围项映射（不伪造 V1 DONE）');
  lines.push('');
  for (const [k, v] of Object.entries(ledger.releaseGate?.nonScopeMapping || {})) {
    lines.push(`- ${k} → ${v}`);
  }
  lines.push('');
  lines.push('## 明细状态统计');
  lines.push('');
  const counts = {};
  for (const t of tasks) counts[t.status] = (counts[t.status] || 0) + 1;
  lines.push('| 状态 | 数量 |');
  lines.push('|---|---:|');
  for (const k of Object.keys(counts).sort()) lines.push(`| ${k} | ${counts[k]} |`);
  lines.push('');
  return lines.join('\n');
}

export function buildV2EvidenceMarkdown(task, ledger) {
  const lines = [];
  lines.push(`# ${task.id} — ${task.title}`);
  lines.push('');
  lines.push(`- 状态：${task.status}`);
  lines.push(`- 优先级：${task.priority} ｜ 阶段：${task.phase} ｜ 依赖：${(task.dependencies || []).join(', ') || '—'}`);
  lines.push(`- 最近更新：${task.updatedAt || '未更新'}`);
  lines.push(`- 账本：docs/v2/ledger.json（V2.0：${ledger.baseline}）`);
  lines.push('');
  lines.push('## 验收标准');
  lines.push('');
  lines.push(task.acceptance || '（见任务书）');
  lines.push('');
  lines.push('## 证据与检查');
  lines.push('');
  if (task.checks?.length) {
    for (const c of task.checks) lines.push(`- ${c}`);
  } else {
    lines.push('- 尚未记录可验证检查。');
  }
  lines.push('');
  if (task.changedFiles?.length) {
    lines.push('## 变更文件');
    lines.push('');
    for (const f of task.changedFiles) lines.push(`- ${f}`);
    lines.push('');
  }
  if (task.blocker) {
    lines.push('## 阻塞');
    lines.push('');
    lines.push(task.blocker);
    lines.push('');
  }
  if (task.knownLimitations) {
    lines.push('## 已知限制');
    lines.push('');
    lines.push(task.knownLimitations);
    lines.push('');
  }
  if (task.rollbackOrRecovery) {
    lines.push('## 回滚/恢复');
    lines.push('');
    lines.push(task.rollbackOrRecovery);
    lines.push('');
  }
  lines.push('## 下一步');
  lines.push('');
  lines.push(task.nextAction || '—');
  lines.push('');
  return lines.join('\n');
}

export function buildV2AcceptanceMarkdown(ledger, gates, release, evidence) {
  const tasks = ledger.tasks || [];
  const counts = {};
  for (const t of tasks) counts[t.status] = (counts[t.status] || 0) + 1;
  const lines = [];
  lines.push('# StudentExamMS V2 验收与发布裁决（机械生成）');
  lines.push('');
  lines.push(`> 生成时间：${ledger.updatedAt || ''}`);
  lines.push(`> 基线：${ledger.baseline}`);
  lines.push('> 本文件由 `node scripts/generate-v2-reports.mjs` 从 `docs/v2/ledger.json`、`docs/v2/evidence/v2-test-evidence.json`、`docs/v2/evidence/package-binding.json` 机械生成；发布状态不可手改。');
  lines.push('');
  lines.push('## 发布裁决');
  lines.push('');
  lines.push(`**${release.status}**`);
  lines.push('');
  lines.push('| 门槛 | 结果 |');
  lines.push('|---|---|');
  for (const [k, v] of Object.entries(release.checks)) lines.push(`| ${k} | ${v ? 'PASS/TRUE' : 'FALSE'} |`);
  lines.push('');
  if (release.blockers.length) {
    lines.push('### 阻断项（如实记录，不伪造通过）');
    lines.push('');
    for (const b of release.blockers) lines.push(`- ${b}`);
    lines.push('');
  }
  lines.push('## 任务状态汇总');
  lines.push('');
  lines.push('| 状态 | 数量 |');
  lines.push('|---|---:|');
  for (const k of Object.keys(counts).sort()) lines.push(`| ${k} | ${counts[k]} |`);
  lines.push('');
  lines.push('## 阶段门禁');
  lines.push('');
  lines.push('| 门禁 | 自身 | 链式 | 未完成项 |');
  lines.push('|---|---|---|---|');
  for (const g of gates || []) lines.push(`| ${g.id} ${g.title} | ${g.ownStatus} | ${g.chainStatus} | ${g.notDone.map((x) => `${x.id}:${x.status}`).join(' ') || '—'} |`);
  lines.push('');
  lines.push('## 测试与产物绑定');
  lines.push('');
  lines.push('```json');
  lines.push(JSON.stringify(evidence || {}, null, 2));
  lines.push('```');
  lines.push('');
  const blocked = tasks.filter((t) => t.status.startsWith('BLOCKED'));
  if (blocked.length) {
    lines.push('## 外部阻塞与后续补测方法');
    lines.push('');
    for (const t of blocked) lines.push(`- **${t.id} ${t.title}**（${t.status}）：${t.blocker}；补测/下一步：${t.nextAction || '—'}`);
    lines.push('');
  }
  lines.push('## V1 账本关系');
  lines.push('');
  lines.push('- V1 账本 `docs/execution/ledger.json` 与 83 份证据文件保持原样、不改写；V1 旧发布裁决仍为 NOT_READY，不冒充 V1 READY。');
  lines.push('- 本 V2 账本为独立 `schemaVersion: 2`，发布裁决使用本文件与 `docs/v2/TASKS.md` 的 V2 机械公式。');
  lines.push('');
  return lines.join('\n');
}
