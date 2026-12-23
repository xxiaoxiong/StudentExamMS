import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { buildTasksMarkdown, buildRequirementsTrace } from './lib/ledger-markdown.mjs';

const root = process.cwd();
const ledgerPath = path.join(root, 'docs/execution/ledger.json');
const taskbookOutputPaths = [
  path.join(root, 'TASKS.md'),
  path.join(root, 'docs/学生学业成长追踪系统_AI开发实施与验收任务清单_V1.0.md')
];
const tracePath = path.join(root, 'docs/execution/requirements-trace.md');
const baselinePath = path.join(root, 'docs/baseline/学生学业成长追踪系统_AI开发实施与验收任务清单_V1.0.md');
const checkMode = process.argv.includes('--check');

function expandDeps(text) {
  const clean = text.replace(/前置[:：]/, '').replace(/[。．.]\s*$/, '').trim();
  if (!clean || clean === '—' || clean === '-') return [];
  const result = new Set();
  const normalized = clean.replace(/T(\d{2})-(\d{2})\s*[~～-]\s*(\d{2})(?![-\d])/g, (_, st, sn, en) => {
    const out = [];
    for (let i = Number(sn); i <= Number(en); i++) out.push(`T${st}-${String(i).padStart(2, '0')}`);
    return out.join(',');
  });
  const matches = normalized.match(/T\d{2}-\d{2}/g) || [];
  for (const m of matches) result.add(m);
  return [...result];
}

function parseTaskbook() {
  const text = fs.readFileSync(baselinePath, 'utf8');
  const lines = text.split(/\r?\n/);
  const tasks = [];
  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(/^- \[([ xX])\] \*\*(T\d{2}-\d{2})｜([^*]+)\*\*（(P\d(?:\/P\d)?)）/);
    if (!m) continue;
    const depLine = lines[i + 1] || '';
    const reqLine = lines[i + 2] || '';
    const reqMatch = reqLine.match(/关联需求：([^。]+)。/);
    tasks.push({
      id: m[2],
      title: m[3].trim(),
      priority: m[4],
      stage: m[2].slice(1, 3),
      dependencies: expandDeps(depLine.replace(/^\s*-\s*/, '')),
      requirementRaw: reqMatch ? reqMatch[1] : ''
    });
  }
  const stageGates = [];
  for (const line of lines) {
    const mg = line.match(/^### (阶段 \d{2}|G\d{2})/);
    if (mg && mg[1].startsWith('阶段')) stageGates.push(mg[1].slice(3, 5));
  }
  return { tasks, stages: [...new Set(stageGates)] };
}

const parsed = parseTaskbook();
if (parsed.tasks.length !== 83) throw new Error(`Expected 83 tasks, got ${parsed.tasks.length}`);
if (new Set(parsed.tasks.map((t) => t.id)).size !== 83) throw new Error('Duplicate task IDs');

let ledger;
if (fs.existsSync(ledgerPath)) {
  ledger = JSON.parse(fs.readFileSync(ledgerPath, 'utf8'));
} else {
  ledger = {
    schemaVersion: 1,
    baseline: 'PRD V1.0 / SDD V1.0 / Taskbook V1.0',
    baselineHashes: {
      prd: 'dd1bc57011fce298f3b51fd34c191c5d5b51c5975f096ce3c990e62f6332f4ac',
      sdd: '73ef4325b63e94613afcc697a0bf5dee4becd0228dc0e690208d2877f176c00f',
      taskbook: 'c47534ca0aad84b2cb68709b60b72357cc632dcffae50c59e2e2800592cd5601'
    },
    currentStage: '00',
    updatedAt: new Date().toISOString(),
    tasks: parsed.tasks.map((t) => ({
      id: t.id,
      title: t.title,
      priority: t.priority,
      stage: t.stage,
      status: 'TODO',
      dependencies: t.dependencies,
      requirements: [],
      changedFiles: [],
      checks: [],
      evidencePaths: [],
      blocker: null,
      nextAction: '读取基线与依赖证据后实施',
      updatedAt: null
    }))
  };
}
const byId = new Map(ledger.tasks.map((t) => [t.id, t]));
for (const spec of parsed.tasks) {
  const existing = byId.get(spec.id);
  if (!existing) throw new Error(`Ledger missing ${spec.id}`);
  existing.title = spec.title;
  existing.priority = spec.priority;
  existing.stage = spec.stage;
  existing.dependencies = spec.dependencies;
}

function resolveMatrixTasks(cell) {
  const result = new Set();
  for (const part of cell.split(/[,，]\s*/)) {
    const range = part.trim().match(/^T(\d{2})-(\d{2})~(\d{2})$/);
    if (range) {
      for (let n = Number(range[2]); n <= Number(range[3]); n++) result.add(`T${range[1]}-${String(n).padStart(2, '0')}`);
    } else {
      for (const id of part.trim().match(/T\d{2}-\d{2}/g) || []) result.add(id);
    }
  }
  return [...result];
}
const matrixText = fs.readFileSync(baselinePath, 'utf8');
const reqRows = [];
for (const line of matrixText.split(/\r?\n/)) {
  const m = line.match(/^\| ((?:FR|NFR)-[A-Z0-9-]+) \| (P\d) \| ([^|]+) \|/);
  if (!m) continue;
  const related = new Set(resolveMatrixTasks(m[3]));
  for (const spec of parsed.tasks) {
    for (const seg of spec.requirementRaw.split(/[,，]\s*/)) {
      const s = seg.trim();
      if (s === m[1]) { related.add(spec.id); continue; }
      const rg = s.match(/^([A-Z]+-(?:[A-Z]+-)?)(\d+)~(\d+)$/);
      if (rg && m[1].startsWith(rg[1])) {
        const num = Number(m[1].slice(rg[1].length));
        if ((num >= Number(rg[2]) && num <= Number(rg[3]) && String(num).length === rg[2].length) || (m[1].startsWith('NFR-') && num >= Number(rg[2]) && num <= Number(rg[3]))) related.add(spec.id);
      }
    }
  }
  const tasks = [...related].sort();
  const states = tasks.map((id) => byId.get(id)?.status || 'TODO');
  let status = 'TODO';
  if (tasks.length && states.every((s) => s === 'DONE')) status = 'PASS';
  else if (states.some((s) => s.startsWith('BLOCKED'))) status = 'BLOCKED';
  else if (states.some((s) => s === 'FAILED')) status = 'FAILED';
  else if (states.some((s) => s === 'IMPLEMENTED' || s === 'IN_PROGRESS')) status = 'IN_PROGRESS';
  reqRows.push({ id: m[1], priority: m[2], tasks, status });
}

// Validate ledger invariants.
const errors = [];
const commandPattern = /\b(?:npm|node|npx)\s+(?:run\s+)?[\w:.-]+|scripts\/[\w.-]+/;
for (const t of ledger.tasks) {
  if (!['TODO', 'IN_PROGRESS', 'IMPLEMENTED', 'DONE', 'BLOCKED_ENV', 'BLOCKED_DATA', 'BLOCKED_AUTH', 'FAILED', 'DEFERRED_APPROVED'].includes(t.status)) {
    errors.push(`${t.id} invalid status ${t.status}`);
    continue;
  }
  const expectedEvidence = `docs/execution/evidence/${t.id}.md`;
  const evidenceAbs = path.join(root, expectedEvidence);
  if (!fs.existsSync(evidenceAbs)) {
    errors.push(`${t.id} missing evidence file ${expectedEvidence}`);
  } else {
    const evText = fs.readFileSync(evidenceAbs, 'utf8');
    const sm = evText.match(/^-\s*状态[：:]\s*([^\r\n]+)/m);
    const evStatus = sm ? sm[1].replace(/[*`]/g, '').trim().split(/[\s（(]/)[0] : 'NONE';
    if (evStatus !== t.status) errors.push(`${t.id} evidence status (${evStatus}) != ledger status (${t.status})`);
  }

  if (t.status.startsWith('BLOCKED') && (!t.blocker || String(t.blocker).trim().length < 10)) {
    errors.push(`${t.id} ${t.status} requires concrete blocker text`);
  }
  if (t.status === 'DONE') {
    if (t.blocker && String(t.blocker).trim()) errors.push(`${t.id} DONE but blocker field is non-empty`);
    if (!Array.isArray(t.checks) || !t.checks.length) errors.push(`${t.id} DONE without recorded checks`);
    else if (!t.checks.some((c) => commandPattern.test(String(c)))) errors.push(`${t.id} DONE without an executable test/verification command in checks`);
    if (!t.evidencePaths.includes(expectedEvidence)) errors.push(`${t.id} DONE evidencePaths missing ${expectedEvidence}`);

    const waivers = t.dependencyWaivers || {};
    for (const key of Object.keys(waivers)) {
      if (!t.dependencies.includes(key)) errors.push(`${t.id} waiver key ${key} is not a direct dependency`);
    }
    for (const dep of t.dependencies) {
      const depStatus = byId.get(dep)?.status;
      if (depStatus !== 'DONE') {
        const externalBlocked = depStatus === 'BLOCKED_AUTH' || depStatus === 'BLOCKED_DATA';
        const reason = typeof waivers[dep] === 'string' ? waivers[dep].trim() : '';
        if (!externalBlocked || reason.length < 10) {
          errors.push(`${t.id} DONE but dependency ${dep} is ${depStatus} without explicit capability-scope waiver (allowed only for BLOCKED_AUTH/BLOCKED_DATA per taskbook §2.4)`);
        }
      }
    }
  }
}
if (errors.length) throw new Error(errors.join('\n'));

ledger.currentStage = ledger.tasks.find((t) => t.status !== 'DONE')?.stage || '12';
const newLedgerText = JSON.stringify(ledger, null, 2) + '\n';
const taskbookRaw = fs.readFileSync(baselinePath, 'utf8');
const readJsonIfExists = (p) => (fs.existsSync(p) ? JSON.parse(fs.readFileSync(p, 'utf8')) : null);
const atResults = readJsonIfExists(path.join(root, 'docs/execution/evidence/at-results.json'));
const s7Results = readJsonIfExists(path.join(root, 'docs/execution/evidence/p1p2-acceptance.json'));
const tasksMd = buildTasksMarkdown({ taskbookRaw, ledger, reqRows, atResults, s7Results });
const traceMd = buildRequirementsTrace(reqRows);

if (checkMode) {
  const problems = [];
  if (!fs.existsSync(ledgerPath) || fs.readFileSync(ledgerPath, 'utf8') !== newLedgerText) problems.push('ledger.json not synchronized (format or fields)');
  for (const p of taskbookOutputPaths) {
    if (!fs.existsSync(p) || fs.readFileSync(p, 'utf8') !== tasksMd) problems.push(`${path.relative(root, p)} not synchronized with ledger`);
  }
  if (!fs.existsSync(tracePath) || fs.readFileSync(tracePath, 'utf8') !== traceMd) problems.push('requirements-trace.md not synchronized with ledger');

  const expected = ledger.baselineHashes;
  const hashFiles = {
    prd: 'docs/baseline/学生学业成长追踪系统_产品需求说明书_V1.0.md',
    sdd: 'docs/baseline/学生学业成长追踪系统_详细设计说明书_V1.0.md',
    taskbook: 'docs/baseline/学生学业成长追踪系统_AI开发实施与验收任务清单_V1.0.md'
  };
  for (const [k, rel] of Object.entries(hashFiles)) {
    const h = crypto.createHash('sha256').update(fs.readFileSync(path.join(root, rel))).digest('hex');
    if (h !== expected[k]) problems.push(`Baseline hash mismatch: ${k}`);
  }
  if (problems.length) { console.error(problems.join('\n')); process.exit(1); }
  console.log(`Ledger verified: ${ledger.tasks.length} tasks, ${reqRows.length} requirements; DONE=${ledger.tasks.filter((t) => t.status === 'DONE').length}`);
} else {
  fs.writeFileSync(ledgerPath, newLedgerText);
  for (const p of taskbookOutputPaths) fs.writeFileSync(p, tasksMd);
  fs.writeFileSync(tracePath, traceMd);
  const done = ledger.tasks.filter((t) => t.status === 'DONE').length;
  console.log(`Synchronized ledger and 2 taskbook copies: 83 tasks (DONE=${done}), ${reqRows.length} requirements.`);
}
