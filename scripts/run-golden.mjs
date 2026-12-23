import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { preflightWorkerTests } from './lib/test-preflight.mjs';
import { computeSourceFingerprint } from './lib/source-fingerprint.mjs';

const root = process.cwd();
preflightWorkerTests(root);
const sourceFingerprint = computeSourceFingerprint(root);
const outJson = path.join(root, 'docs/execution/evidence/golden-results.json');
const results = [];

function run(label, cmd, args, env = {}) {
  const start = Date.now();
  const r = spawnSync(cmd, args, { cwd: root, env: { ...process.env, ...env }, encoding: 'utf8', timeout: 600_000 });
  const output = (r.stdout || '') + (r.stderr || '');
  fs.writeFileSync(path.join(root, `docs/execution/evidence/${label}.log`), output);
  results.push({ label, command: `${cmd} ${args.join(' ')}`, exitCode: r.status, durationMs: Date.now() - start });
  console.log(`${label}: exit=${r.status} (${Date.now() - start}ms)`);
}

const electronExe = path.join(root, 'node_modules/electron/dist/electron.exe');
const vitest = path.join(root, 'node_modules/vitest/vitest.mjs');

// Pure G-01~G-11 unit verification under system Node
run('golden-unit-g01-g11', process.execPath, [vitest, 'run', '--config', 'config/vitest/vitest.config.ts', 'tests/unit/g01-g11-verification.test.ts', 'tests/unit/analysis-advanced.test.ts']);
// Master integration G-01..G-23 under Electron ABI
run('golden-master-g01-g23', electronExe, [vitest, 'run', '--config', 'config/vitest/vitest.integration.config.ts', 'tests/golden/'], { ELECTRON_RUN_AS_NODE: '1' });

const summary = {
  generatedAt: new Date().toISOString(),
  sourceFingerprint,
  allPassed: results.every((r) => r.exitCode === 0),
  runs: results
};
fs.mkdirSync(path.dirname(outJson), { recursive: true });
fs.writeFileSync(outJson, JSON.stringify(summary, null, 2));
console.log(`Golden summary allPassed=${summary.allPassed}`);
process.exit(summary.allPassed ? 0 : 1);
