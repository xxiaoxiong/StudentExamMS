import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { computeSourceFingerprint, sha256File } from './lib/acceptance-gates.mjs';

const require = createRequire(import.meta.url);
const root = process.cwd();
const asarPath = path.join(root, 'out/study-track-win32-x64/resources/app.asar');
const asar = require('@electron/asar');
if (!fs.existsSync(asarPath)) { console.error('app.asar missing; run npm run package first'); process.exit(1); }
const entries = asar.listPackage(asarPath).map((e) => e.replace(/\\/g, '/'));
const forbiddenPatterns = [
  { code: 'PROJECT_TEST_OR_DOCS', re: /^\/(tests|docs|src|resources)\// },
  { code: 'FIXTURE_OR_TEST_TREE', re: /\/(fixtures?|__fixtures__|tests?|__tests__|testing)\//i },
  { code: 'DB_OR_CHECKPOINT', re: /(\.sqlite\d?$|\.sqlite-(wal|shm)$|\.db$|ai-checkpoints|checkpoint\.sqlite)/i },
  { code: 'SECRET_OR_KEY', re: /(^|\/)(\.env|.*\.pem|.*\.key|access-lock\.json|credentials?\.json)$/i },
  { code: 'LOG_FILE', re: /\.log$/i },
  { code: 'FIXTURE_FILENAME', re: /(summary-24|summary-38|ranked-summary|history-analysis|roster-42|v2-e[123]-summary|sample-import|corrupt\.xlsx|edge-and-malicious|unknown-format)/i }
];
const hits = [];
for (const e of entries) {
  for (const p of forbiddenPatterns) {
    if (p.re.test(e)) hits.push({ code: p.code, entry: e });
  }
}
const artifacts = {
  generatedAt: new Date().toISOString(),
  sourceFingerprint: computeSourceFingerprint(root),
  appAsarSha256: sha256File(asarPath),
  entriesScanned: entries.length,
  forbiddenPatterns: forbiddenPatterns.map((p) => p.code),
  forbiddenHits: hits.slice(0, 50),
  forbiddenHitCount: hits.length,
  hasMainBundle: entries.includes('/.vite/build/main.js'),
  hasServiceWorker: entries.includes('/.vite/build/service-worker.js'),
  hasParserWorker: entries.includes('/.vite/build/parser-worker.js'),
  passed: hits.length === 0 && entries.includes('/.vite/build/main.js') && entries.includes('/.vite/build/service-worker.js') && entries.includes('/.vite/build/parser-worker.js')
};
const outPath = path.join(root, 'docs/v2/evidence/package-hygiene.json');
fs.mkdirSync(path.dirname(outPath), { recursive: true });
fs.writeFileSync(outPath, JSON.stringify(artifacts, null, 2) + '\n');
console.log(`[V2 hygiene] passed=${artifacts.passed} entries=${entries.length} hits=${hits.length}`, hits.slice(0, 5));
process.exit(artifacts.passed ? 0 : 1);
