import path from 'node:path';
import { spawn } from 'node:child_process';

const root = process.cwd();
const runner = path.join(root, 'scripts/run-integration.mjs');
const target = path.join(root, 'tests/integration/scale-benchmark.test.ts');
const extra = process.argv.slice(2);

const child = spawn(process.execPath, [runner, target, ...extra], {
  cwd: root,
  stdio: 'inherit',
  env: process.env
});

child.on('error', (err) => {
  console.error(`Failed to start benchmark runner: ${err.message}`);
  process.exit(1);
});

child.on('exit', (code, signal) => {
  if (signal) {
    console.error(`Benchmark run terminated by signal ${signal}`);
    process.exit(1);
  }
  process.exit(code ?? 1);
});
