import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { computeBuildInputFingerprint, getPackageFreshness, listPackagedCandidates } from '../../scripts/lib/packaged-launch.mjs';
import { decideLaunchPlan } from '../../scripts/ensure-latest-package.mjs';

const tempRoots: string[] = [];

function makeRoot() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'st-launch-test-'));
  tempRoots.push(root);
  fs.mkdirSync(path.join(root, 'src/main'), { recursive: true });
  fs.mkdirSync(path.join(root, 'config/vite'), { recursive: true });
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'study-track', version: '2.0.0' }));
  fs.writeFileSync(path.join(root, 'src/main/index.ts'), 'console.log("v1");\n');
  fs.writeFileSync(path.join(root, 'config/vite/vite.main.config.ts'), 'export default {};\n');
  fs.mkdirSync(path.join(root, 'node_modules/electron'), { recursive: true });
  fs.mkdirSync(path.join(root, 'node_modules/@electron-forge/cli'), { recursive: true });
  fs.writeFileSync(path.join(root, 'node_modules/electron/package.json'), '{"version":"37.0.0"}');
  fs.writeFileSync(path.join(root, 'node_modules/@electron-forge/cli/package.json'), '{"version":"7.0.0"}');
  return root;
}

function makeFakePackage(root: string, relDir: string, buildId: string, builtAtIso: string, withManifest = true) {
  const dir = path.join(root, relDir);
  fs.mkdirSync(path.join(dir, 'resources'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'study-track.exe'), 'fake-exe');
  fs.writeFileSync(path.join(dir, 'resources/app.asar'), 'fake-asar-' + buildId);
  if (withManifest) {
    const now = new Date().toISOString();
    fs.writeFileSync(path.join(dir, 'resources/build-info.json'), JSON.stringify({
      schemaVersion: 1,
      version: '2.0.0',
      buildId,
      commit: 'abc123def456',
      dirty: false,
      builtAt: builtAtIso || now,
      sourceFingerprint: 'src',
      buildInputFingerprint: computeBuildInputFingerprint(root)
    }));
  }
  return dir;
}

afterEach(() => {
  while (tempRoots.length) {
    const dir = tempRoots.pop();
    try { if (dir) fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best-effort */ }
  }
});

describe('start-app.bat 最新打包选择与时效校验', () => {
  it('不固定死单一目录，而是按打包时间选择 out 下最新的打包目录', () => {
    const root = makeRoot();
    const oldDir = makeFakePackage(root, 'out/study-track-win32-x64', '2.0.0+aaaaaaaaaaaa', '2026-12-24T01:00:00.000Z');
    makeFakePackage(root, 'out/custom-win32-x64', '2.0.0+bbbbbbbbbbbb', '2026-12-24T03:00:00.000Z');
    fs.utimesSync(path.join(oldDir, 'resources/app.asar'), new Date('2026-12-24T01:00:00Z'), new Date('2026-12-24T01:00:00Z'));

    const candidates = listPackagedCandidates(root);
    expect(candidates).toHaveLength(2);
    expect(path.basename(candidates[0].dir)).toBe('custom-win32-x64');
    expect(candidates[0].meta?.buildId).toBe('2.0.0+bbbbbbbbbbbb');
  });

  it('打包后源码未变时直接启动；src 或 vite 构建配置变化后自动进入重新打包计划', () => {
    const root = makeRoot();
    makeFakePackage(root, 'out/study-track-win32-x64', '2.0.0+aaaaaaaaaaaa', new Date().toISOString());
    // Simulate packaged fingerprint recorded for pre-edit source
    const manifestPath = path.join(root, 'out/study-track-win32-x64/resources/build-info.json');
    const saved = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    saved.buildInputFingerprint = computeBuildInputFingerprint(root);
    fs.writeFileSync(manifestPath, JSON.stringify(saved));

    const clean = decideLaunchPlan(root);
    expect(clean.action).toBe('LAUNCH_EXISTING');
    expect(clean.freshness?.status).toBe('CURRENT');

    fs.writeFileSync(path.join(root, 'src/main/index.ts'), 'console.log("v2-changed");\n');
    const dirtySrc = decideLaunchPlan(root);
    expect(dirtySrc.action).toBe('REBUILD_AND_LAUNCH');
    expect(dirtySrc.freshness?.status).toBe('STALE');

    const skipBuild = decideLaunchPlan(root, { noBuild: true });
    expect(skipBuild.action).toBe('LAUNCH_EXISTING');
    expect(skipBuild.buildReason).toContain('--no-build');

    const forced = decideLaunchPlan(root, { rebuild: true });
    expect(forced.action).toBe('REBUILD_AND_LAUNCH');

    fs.writeFileSync(path.join(root, 'src/main/index.ts'), 'console.log("v1");\n');
    fs.writeFileSync(path.join(root, 'config/vite/vite.main.config.ts'), 'export default { build: {} };\n');
    expect(decideLaunchPlan(root).action).toBe('REBUILD_AND_LAUNCH');
  });

  it('旧格式无指纹清单时按 mtime 兜底，且 nobuild 时不自动重打包', () => {
    const root = makeRoot();
    const dir = makeFakePackage(root, 'out/study-track-win32-x64', '2.0.0+aaaaaaaaaaaa', '', false);
    const asar = path.join(dir, 'resources/app.asar');
    const past = new Date(Date.now() - 3600_000);
    fs.utimesSync(asar, past, past);
    // package.json / src written at "now" -> newer than asar -> STALE
    const stale = decideLaunchPlan(root);
    expect(stale.action).toBe('REBUILD_AND_LAUNCH');
    expect(decideLaunchPlan(root, { noBuild: true }).action).toBe('LAUNCH_EXISTING');
    expect(getPackageFreshness(root, listPackagedCandidates(root)[0]).status).toBe('STALE');
  });

  it('完全没有打包产物且缺少 node_modules 时返回 NO_PACKAGED_UNAVAILABLE 供脚本回退', () => {
    const root = makeRoot();
    fs.rmSync(path.join(root, 'node_modules'), { recursive: true, force: true });
    expect(decideLaunchPlan(root).action).toBe('NO_PACKAGED_UNAVAILABLE');

    fs.mkdirSync(path.join(root, 'node_modules/electron'), { recursive: true });
    fs.mkdirSync(path.join(root, 'node_modules/@electron-forge/cli'), { recursive: true });
    fs.writeFileSync(path.join(root, 'node_modules/electron/package.json'), '{"version":"37.0.0"}');
    fs.writeFileSync(path.join(root, 'node_modules/@electron-forge/cli/package.json'), '{"version":"7.0.0"}');
    expect(decideLaunchPlan(root).action).toBe('REBUILD_AND_LAUNCH');
    expect(decideLaunchPlan(root, { noBuild: true }).action).toBe('NO_PACKAGED_UNAVAILABLE');
  });
});
