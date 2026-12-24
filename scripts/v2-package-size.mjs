import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

// Measures final V2 package footprint against V1 1.0.1 installer artifact (V2-602 / §7.4 package delta evidence).
const root = process.cwd();
const evidenceDir = path.join(root, 'docs/v2/evidence');
fs.mkdirSync(evidenceDir, { recursive: true });
const sha256File = (p) => crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
const readJson = (p) => { try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch { return null; } };

const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const version = pkg.version;
const setupPath = path.join(root, 'out/make/squirrel.windows/x64', `StudyTrack-${version}-Setup.exe`);
if (!fs.existsSync(setupPath)) {
  console.error(`[V2 package size] missing final installer: ${path.relative(root, setupPath)} (run npm run make first)`);
  process.exit(1);
}
const asarPath = path.join(root, 'out/study-track-win32-x64/resources/app.asar');
const zipPath = path.join(root, 'out/make/zip/win32/x64', `study-track-win32-x64-${version}.zip`);
const exePath = path.join(root, 'out/study-track-win32-x64/study-track.exe');

const upgrade = readJson(path.join(evidenceDir, 'installer-upgrade-report.json'));
const fromArtifacts = (upgrade?.artifacts || []).find((a) => a?.version === '1.0.1')
  || (upgrade?.artifacts || []).find((a) => String(a?.path || '').includes('1.0.1'));
let v1 = null;
if (fromArtifacts?.path && fs.existsSync(path.join(root, fromArtifacts.path))) {
  const p = path.join(root, fromArtifacts.path);
  v1 = { version: '1.0.1', path: fromArtifacts.path, sizeBytes: fs.statSync(p).size, sha256: sha256File(p) };
} else {
  const fallback = path.join(root, 'tmp/v1-setup/StudyTrack-1.0.1-Setup.exe');
  if (fs.existsSync(fallback)) {
    v1 = { version: '1.0.1', path: 'tmp/v1-setup/StudyTrack-1.0.1-Setup.exe', sizeBytes: fs.statSync(fallback).size, sha256: sha256File(fallback) };
  }
}

const v2Setup = { version, path: path.relative(root, setupPath).replace(/\\/g, '/'), sizeBytes: fs.statSync(setupPath).size, sha256: sha256File(setupPath) };
const v2 = {
  ...v2Setup,
  appAsar: fs.existsSync(asarPath) ? { path: path.relative(root, asarPath).replace(/\\/g, '/'), sizeBytes: fs.statSync(asarPath).size, sha256: sha256File(asarPath) } : null,
  unpackedExe: fs.existsSync(exePath) ? { path: path.relative(root, exePath).replace(/\\/g, '/'), sizeBytes: fs.statSync(exePath).size } : null,
  zip: fs.existsSync(zipPath) ? { path: path.relative(root, zipPath).replace(/\\/g, '/'), sizeBytes: fs.statSync(zipPath).size, sha256: sha256File(zipPath) } : null
};
let comparison = null;
if (v1) {
  const deltaBytes = v2Setup.sizeBytes - v1.sizeBytes;
  comparison = {
    setupDeltaBytes: deltaBytes,
    setupDeltaMB: Number((deltaBytes / 1024 / 1024).toFixed(2)),
    setupDeltaPercent: Number(((deltaBytes / v1.sizeBytes) * 100).toFixed(2)),
    note: 'V2 新增 LangChain/LangGraph 运行时（已全量打入 main bundle，并从安装包排除依赖测试/fixture 目录）；memory 与启动指标见 performance.json。'
  };
}
const report = {
  schemaVersion: 1,
  generatedAt: new Date().toISOString(),
  v1,
  v2,
  comparison
};
fs.writeFileSync(path.join(evidenceDir, 'package-size.json'), JSON.stringify(report, null, 2) + '\n');
console.log(`[V2 package size] v2=${v2Setup.sizeBytes}B (${(v2Setup.sizeBytes / 1024 / 1024).toFixed(1)}MB) v1=${v1 ? `${v1.sizeBytes}B` : 'missing'} delta=${comparison ? `${comparison.setupDeltaPercent}%` : 'n/a'}`);
