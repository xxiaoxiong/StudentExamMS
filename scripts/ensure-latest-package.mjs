import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  canRebuildPackage,
  getPackageFreshness,
  isPathInside,
  listPackagedCandidates,
  listRunningStudyTrackProcesses,
  readBuildIdFromAsar
} from './lib/packaged-launch.mjs';

/**
 * Ensures `start-app.bat` (no args) always opens the newest packaged build made from current code:
 * - picks newest packaged dir under out/ (by build manifest time, falling back to app.asar mtime);
 * - compares build-time source/config fingerprint with current workspace;
 * - auto-runs `npm run package` when missing/stale (unless --no-build) and launches the new exe;
 * - never silently falls back to an old package or misreport the running Build ID.
 */
export function decideLaunchPlan(root, options = {}) {
  const candidates = listPackagedCandidates(root);
  const candidate = candidates[0] || null;
  const buildable = canRebuildPackage(root);
  const forceRebuild = Boolean(options.rebuild);
  const noBuild = Boolean(options.noBuild);
  const freshness = candidate ? getPackageFreshness(root, candidate) : null;

  let action = 'LAUNCH_EXISTING';
  let buildReason = '';
  if (forceRebuild) {
    action = 'REBUILD_AND_LAUNCH';
    buildReason = '用户指定 rebuild 参数，强制重新打包';
  } else if (!candidate) {
    if (noBuild || !buildable) action = 'NO_PACKAGED_UNAVAILABLE';
    else {
      action = 'REBUILD_AND_LAUNCH';
      buildReason = 'out 下还没有打包程序，自动执行一次打包';
    }
  } else if (freshness.needsRebuild) {
    if (noBuild || !buildable) {
      action = 'LAUNCH_EXISTING';
      buildReason = noBuild ? '用户指定 --no-build，直接启动现有打包版' : '本机缺少完整开发依赖（node_modules），无法自动重新打包';
    } else {
      action = 'REBUILD_AND_LAUNCH';
      buildReason = freshness.reason;
    }
  }

  return { action, candidate, candidatesCount: candidates.length, freshness, buildable, buildReason };
}

function printCandidateInfo(root, candidate, freshness) {
  const buildId = candidate.meta?.buildId || readBuildIdFromAsar(candidate.asar) || '未知（请查看应用内关于与版本）';
  const builtAt = candidate.meta?.builtAt || new Date(candidate.asarMtimeMs).toISOString();
  console.log(`应用版本：${candidate.meta?.version || '未知'}`);
  console.log(`Build ID（本次实际启动的打包程序）：${buildId}`);
  console.log(`打包时间：${builtAt}`);
  if (freshness) {
    console.log(`源码同步状态：${freshness.status === 'CURRENT' ? '最新（与当前源码一致）' : freshness.status === 'STALE' ? '非最新（' + freshness.reason + '）' : freshness.reason}`);
  }
  console.log(`启动路径：${candidate.exe}`);
}

async function main() {
  const args = process.argv.slice(2);
  const rootIdx = args.indexOf('--root');
  const root = rootIdx >= 0 && args[rootIdx + 1] ? path.resolve(args[rootIdx + 1]) : process.cwd();
  const dryRun = args.includes('--dry-run') || process.env.STUDYTRACK_LAUNCH_DRY_RUN === '1';
  const options = {
    rebuild: args.includes('--rebuild') || args.includes('rebuild'),
    noBuild: args.includes('--no-build') || args.includes('nobuild')
  };

  console.log('============================================');
  console.log('  学业成长追踪系统 StudyTrack - 启动（打包版）');
  console.log('============================================');
  console.log('说明：默认自动选择 out 下最新打包程序；若源码在打包后有更新会自动重新打包再启动。');
  console.log('      传入 dev 强制开发模式；传入 rebuild 强制重新打包；传入 nobuild 跳过自动打包。');

  let plan = decideLaunchPlan(root, options);
  if (dryRun) {
    console.log(`[dry-run] 计划动作：${plan.action}；候选打包目录数=${plan.candidatesCount}；原因：${plan.buildReason || (plan.freshness ? plan.freshness.reason : '无')}`);
    if (plan.candidate) printCandidateInfo(root, plan.candidate, plan.freshness);
    if (plan.action === 'NO_PACKAGED_UNAVAILABLE') process.exit(3);
    process.exit(0);
  }

  if (plan.action === 'NO_PACKAGED_UNAVAILABLE') {
    console.error('[提示] 未找到可用的打包程序，且当前无法自动执行打包（缺少 node_modules 或已指定 nobuild）。');
    process.exit(3);
  }

  if (plan.action === 'REBUILD_AND_LAUNCH') {
    const outDir = path.join(root, 'out');
    const runningInOut = [...new Set(listRunningStudyTrackProcesses().filter((p) => isPathInside(p, outDir)))];
    if (runningInOut.length > 0) {
      console.error('[错误] 检测到打包版程序正在运行，占用了 out 目录文件，无法覆盖更新为最新构建：');
      for (const p of runningInOut) console.error(`  - ${p}`);
      console.error('请先关闭已打开的学业成长追踪窗口，再重新双击 start-app.bat。');
      process.exit(1);
    }
    console.log(`正在自动重新打包（${plan.buildReason}）...`);
    console.log('首次或源码更新后的这次启动会多花一些时间，完成后会自动打开最新版本。');
    const t0 = Date.now();
    const pkgEnv = { ...process.env };
    // Prefer the repo's local Electron zip cache when available so offline/slow-network rebuilds do not fail on download.
    const electronZipDir = path.join(root, 'out', 'electron-cache');
    if (!pkgEnv.STUDYTRACK_ELECTRON_ZIP_DIR && fs.existsSync(electronZipDir)
      && fs.readdirSync(electronZipDir).some((f) => /^electron-v.*\.zip$/i.test(f))) {
      pkgEnv.STUDYTRACK_ELECTRON_ZIP_DIR = electronZipDir;
    }
    const r = spawnSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', ['run', 'package'], {
      cwd: root,
      stdio: 'inherit',
      shell: process.platform === 'win32',
      env: pkgEnv
    });
    if (r.status !== 0) {
      console.error(`[错误] 自动打包失败（退出码 ${r.status}）。未启动旧版本以免误用，请查看上方打包日志。`);
      process.exit(1);
    }
    console.log(`自动打包完成（耗时 ${((Date.now() - t0) / 1000).toFixed(1)} 秒）。`);
    plan = decideLaunchPlan(root, { noBuild: true });
    if (!plan.candidate) {
      console.error('[错误] 打包结束但未在 out 下找到 study-track.exe。');
      process.exit(1);
    }
  }

  const target = plan.candidate;
  const freshness = getPackageFreshness(root, target);
  printCandidateInfo(root, target, freshness);

  const running = [...new Set(listRunningStudyTrackProcesses())];
  const targetNorm = path.resolve(target.exe).toLowerCase();
  const otherRunning = running.filter((p) => path.resolve(p).toLowerCase() !== targetNorm);
  if (otherRunning.length > 0) {
    console.log('[提示] 检测到另一个路径的软件实例正在运行：');
    for (const p of otherRunning) console.log(`  - ${p}`);
    console.log('本软件采用单实例机制，若弹出的是旧窗口，请先关闭上述旧实例窗口后重新启动。');
  }

  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  // Use PowerShell Start-Process on Windows so the GUI process is started via ShellExecute and is not
  // tied to the launcher's job object/console lifetime (plain spawn gets killed when a terminal/host job closes).
  let launchedPid = null;
  if (process.platform === 'win32') {
    const psQuote = (s) => `'${String(s).replace(/'/g, "''")}'`;
    const r = spawnSync('powershell', [
      '-NoProfile', '-Command',
      `$p = Start-Process -FilePath ${psQuote(target.exe)} -WorkingDirectory ${psQuote(target.dir)} -PassThru; Write-Output $p.Id`
    ], { encoding: 'utf8', env, timeout: 20000 });
    if (r.status === 0) {
      launchedPid = String(r.stdout || '').trim().split(/\r?\n/).pop() || null;
    }
  }
  if (!launchedPid) {
    const child = spawn(target.exe, [], { cwd: target.dir, env, detached: true, stdio: 'ignore' });
    child.unref();
    launchedPid = child.pid ? String(child.pid) : '已启动';
  }
  console.log(`已启动最新打包程序（PID ${launchedPid}）。本地单机桌面应用无独立后台服务，关闭窗口即退出。`);
  console.log('应用内可在「设置 → 数据与备份 / 诊断 → 关于与版本」核对同一 Build ID。');
  process.exit(0);
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))) {
  main().catch((err) => {
    console.error('[错误] 启动脚本执行异常：', err?.message || err);
    process.exit(1);
  });
}
