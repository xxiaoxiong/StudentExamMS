import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { computeSourceFingerprint } from './source-fingerprint.mjs';

const require = createRequire(import.meta.url);

function listFilesUnder(root, relDir) {
  const out = [];
  const abs = path.join(root, relDir);
  const walk = (dir) => {
    if (!fs.existsSync(dir)) return;
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, e.name);
      if (e.isDirectory()) walk(full);
      else if (e.isFile()) out.push(full);
    }
  };
  walk(abs);
  return out.sort();
}

function sha256FileContent(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

/**
 * Fingerprint of everything that changes packaged runtime output:
 * src/** (via computeSourceFingerprint) + package.json / lockfile / forge config / vite configs.
 */
export function computeBuildInputFingerprint(root = process.cwd()) {
  const files = [
    path.join(root, 'package.json'),
    path.join(root, 'package-lock.json'),
    path.join(root, 'forge.config.ts'),
    ...listFilesUnder(root, 'config/vite')
  ].filter((f) => fs.existsSync(f)).sort();
  const hash = crypto.createHash('sha256');
  hash.update(computeSourceFingerprint(root));
  hash.update('\0');
  for (const f of files) {
    hash.update(path.relative(root, f).replace(/\\/g, '/'));
    hash.update('\0');
    hash.update(fs.readFileSync(f));
    hash.update('\0');
  }
  return hash.digest('hex');
}

export function computeGitBuildIdentity(root = process.cwd()) {
  const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
  let commit = 'unknown';
  let dirty = false;
  try {
    commit = execFileSync('git', ['rev-parse', '--short=12', 'HEAD'], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() || 'unknown';
    dirty = execFileSync('git', ['status', '--porcelain', '--untracked-files=no'], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim().length > 0;
  } catch { /* git unavailable */ }
  return { version: pkg.version || '0.0.0', commit, dirty, buildId: `${pkg.version}+${commit}${dirty ? '-modified' : ''}` };
}

export function readBuildIdFromAsar(asarPath) {
  try {
    const asar = require('@electron/asar');
    const entries = asar.listPackage(asarPath);
    const mainEntry = entries.find((e) => e.replace(/\\/g, '/').endsWith('/.vite/build/main.js'));
    if (!mainEntry) return null;
    const rel = mainEntry.replace(/^[\\/]+/, '');
    const text = asar.extractFile(asarPath, rel).toString('utf8');
    const m = text.match(/\d+\.\d+\.\d+\+[0-9a-f]{12}(?:-modified)?/);
    return m ? m[0] : null;
  } catch {
    return null;
  }
}

export function writePackagedBuildInfo(root, outDir) {
  const identity = computeGitBuildIdentity(root);
  const asarPath = path.join(outDir, 'resources', 'app.asar');
  const actualBuildId = (fs.existsSync(asarPath) && readBuildIdFromAsar(asarPath)) || identity.buildId;
  const info = {
    schemaVersion: 1,
    version: identity.version,
    buildId: actualBuildId,
    commit: identity.commit,
    dirty: identity.dirty,
    builtAt: new Date().toISOString(),
    sourceFingerprint: computeSourceFingerprint(root),
    buildInputFingerprint: computeBuildInputFingerprint(root)
  };
  const infoPath = path.join(outDir, 'resources', 'build-info.json');
  fs.mkdirSync(path.dirname(infoPath), { recursive: true });
  fs.writeFileSync(infoPath, JSON.stringify(info, null, 2) + '\n');
  return info;
}

export function readPackagedBuildInfo(outDir) {
  try {
    const p = path.join(outDir, 'resources', 'build-info.json');
    if (!fs.existsSync(p)) return null;
    return JSON.parse(fs.readFileSync(p, 'utf8'));
  } catch {
    return null;
  }
}

function toCandidate(dir, explicit = false) {
  const exe = path.join(dir, 'study-track.exe');
  const asar = path.join(dir, 'resources', 'app.asar');
  if (!fs.existsSync(exe) || !fs.existsSync(asar)) return null;
  const meta = readPackagedBuildInfo(dir);
  const asarMtimeMs = fs.statSync(asar).mtimeMs;
  const parsedBuiltAt = meta?.builtAt ? Date.parse(meta.builtAt) : NaN;
  return {
    dir,
    exe,
    asar,
    meta,
    explicit,
    asarMtimeMs,
    builtAtMs: Number.isFinite(parsedBuiltAt) ? parsedBuiltAt : asarMtimeMs
  };
}

export function listPackagedCandidates(root = process.cwd()) {
  const out = [];
  const envExe = process.env.STUDYTRACK_PACKAGED_EXE ? path.resolve(process.env.STUDYTRACK_PACKAGED_EXE) : null;
  if (envExe && fs.existsSync(envExe)) {
    const c = toCandidate(path.dirname(envExe), true);
    if (c) out.push(c);
  }
  const outRoot = path.join(root, 'out');
  if (fs.existsSync(outRoot)) {
    for (const entry of fs.readdirSync(outRoot, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const c = toCandidate(path.join(outRoot, entry.name), false);
      if (c && !out.some((x) => path.resolve(x.dir) === path.resolve(c.dir))) out.push(c);
    }
  }
  out.sort((a, b) => {
    if (a.explicit !== b.explicit) return a.explicit ? -1 : 1;
    if (b.builtAtMs !== a.builtAtMs) return b.builtAtMs - a.builtAtMs;
    if (b.asarMtimeMs !== a.asarMtimeMs) return b.asarMtimeMs - a.asarMtimeMs;
    const aDefault = path.basename(a.dir) === 'study-track-win32-x64' ? 1 : 0;
    const bDefault = path.basename(b.dir) === 'study-track-win32-x64' ? 1 : 0;
    return bDefault - aDefault;
  });
  return out;
}

function newestSourceMtimeMs(root) {
  const files = [
    path.join(root, 'package.json'),
    path.join(root, 'forge.config.ts'),
    ...listFilesUnder(root, 'src'),
    ...listFilesUnder(root, 'config/vite')
  ];
  let max = 0;
  for (const f of files) {
    try {
      if (fs.existsSync(f)) max = Math.max(max, fs.statSync(f).mtimeMs);
    } catch { /* ignore */ }
  }
  return max;
}

export function getPackageFreshness(root, candidate) {
  const currentSourceFingerprint = computeSourceFingerprint(root);
  const currentBuildInputFingerprint = computeBuildInputFingerprint(root);
  const meta = candidate?.meta;
  if (meta?.buildInputFingerprint) {
    const current = meta.buildInputFingerprint === currentBuildInputFingerprint;
    return {
      status: current ? 'CURRENT' : 'STALE',
      needsRebuild: !current,
      reason: current ? '打包产物与当前源码完全一致' : '打包后源码、依赖清单或构建配置有修改',
      currentSourceFingerprint,
      currentBuildInputFingerprint
    };
  }
  if (meta?.sourceFingerprint) {
    const current = meta.sourceFingerprint === currentSourceFingerprint;
    return {
      status: current ? 'CURRENT' : 'STALE',
      needsRebuild: !current,
      reason: current ? '打包产物与当前 src 指纹一致' : '打包后 src 源码有修改',
      currentSourceFingerprint,
      currentBuildInputFingerprint
    };
  }
  if (candidate && newestSourceMtimeMs(root) > candidate.asarMtimeMs + 2000) {
    return {
      status: 'STALE',
      needsRebuild: true,
      reason: '旧格式打包产物且部分源码修改时间晚于 app.asar 构建时间',
      currentSourceFingerprint,
      currentBuildInputFingerprint
    };
  }
  return {
    status: 'UNKNOWN',
    needsRebuild: false,
    reason: '旧格式打包未记录源码指纹，按文件时间判断为最新（重新打包后会记录精确指纹）',
    currentSourceFingerprint,
    currentBuildInputFingerprint
  };
}

export function listRunningStudyTrackProcesses() {
  if (process.platform !== 'win32') return [];
  try {
    const stdout = execFileSync(
      'powershell',
      ['-NoProfile', '-Command', "Get-CimInstance Win32_Process -Filter \"Name = 'study-track.exe'\" | Where-Object { $_.ExecutablePath } | ForEach-Object { $_.ExecutablePath }"],
      { encoding: 'utf8', timeout: 10000, stdio: ['ignore', 'pipe', 'ignore'] }
    );
    return String(stdout || '').split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  } catch {
    return [];
  }
}

export function isPathInside(childPath, parentDir) {
  const rel = path.relative(path.resolve(parentDir), path.resolve(childPath));
  return Boolean(rel) && !rel.startsWith('..') && !path.isAbsolute(rel);
}

export function canRebuildPackage(root) {
  const forgePkg = path.join(root, 'node_modules', '@electron-forge', 'cli', 'package.json');
  const forgeBin = path.join(root, 'node_modules', '.bin', process.platform === 'win32' ? 'electron-forge.cmd' : 'electron-forge');
  return fs.existsSync(path.join(root, 'node_modules', 'electron', 'package.json'))
    && (fs.existsSync(forgePkg) || fs.existsSync(forgeBin));
}

export function sha256FileHex(file) {
  return fs.existsSync(file) ? sha256FileContent(file) : null;
}
