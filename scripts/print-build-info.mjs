import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { computeGitBuildIdentity, getPackageFreshness, listPackagedCandidates, readBuildIdFromAsar } from './lib/packaged-launch.mjs';

// Prints version / build id / source mode notes for start-app.bat and build-package.bat.
// Build ID is read from the packaged artifact itself (not current git HEAD), so it matches
// what the running app shows under Settings -> About & Version.
const root = process.cwd();
const identity = computeGitBuildIdentity(root);
const modeIdx = process.argv.indexOf('--mode');
const mode = modeIdx >= 0 ? String(process.argv[modeIdx + 1] || '') : '';
const withHash = process.argv.includes('--hash');

const sha256 = (p) => crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
const mb = (n) => (n / 1024 / 1024).toFixed(1);

const candidates = listPackagedCandidates(root);
const candidate = candidates[0] || null;

console.log(`应用版本：${identity.version}`);
if (candidate) {
  const packagedBuildId = candidate.meta?.buildId || readBuildIdFromAsar(candidate.asar) || identity.buildId;
  const freshness = getPackageFreshness(root, candidate);
  console.log(`打包程序 Build ID：${packagedBuildId}${candidate.meta?.buildId ? '' : '（按源码当前状态推算）'}`);
  console.log(`当前源码 Build ID：${identity.buildId}`);
  console.log(`代码提交：${identity.commit}${identity.dirty ? '（工作区含未提交修改）' : ''}`);
  console.log(`源码同步状态：${freshness.status === 'CURRENT' ? '打包与当前源码一致' : freshness.reason}`);
  console.log(`打包程序：${path.relative(root, candidate.exe)}（${mb(fs.statSync(candidate.exe).size)} MB）`);
  console.log(`app.asar：${mb(fs.statSync(candidate.asar).size)} MB，SHA-256 前16位 ${sha256(candidate.asar).slice(0, 16)}`);
} else {
  console.log(`Build ID：${identity.buildId}（尚未打包，当前源码推算）`);
  console.log('打包程序：未找到 out 下可用的 study-track.exe');
}

const setupDir = path.join(root, 'out', 'make', 'squirrel.windows', 'x64');
if (fs.existsSync(setupDir)) {
  for (const name of fs.readdirSync(setupDir).filter((f) => /-Setup\.exe$/i.test(f))) {
    const p = path.join(setupDir, name);
    const hashText = withHash ? `，SHA-256 前16位 ${sha256(p).slice(0, 16)}` : '';
    console.log(`安装包：${path.relative(root, p)}（${mb(fs.statSync(p).size)} MB${hashText}）`);
  }
}

if (mode === 'packaged') {
  console.log('源模式说明：start-app.bat 默认启动 out 下最新且与源码同步的打包程序（源码有更新会自动重新打包）；传入 dev 使用开发模式，rebuild 强制重新打包，nobuild 直接启动现有打包。');
  console.log('应用内可在「设置 → 数据与备份 / 诊断 → 关于与版本」核对同一 Build ID。');
} else if (mode === 'dev') {
  console.log('源模式说明：以源码方式启动 Electron + Vite 本地热更新服务，不执行打包，也不读取 out 下的打包程序；数据目录使用独立 %APPDATA%\\study-track-dev，不覆盖已安装版的真实 userData。');
  console.log('热更新说明：界面 / React 组件（src\\renderer）修改保存后自动 HMR 热更新；preload 修改自动重载页面；主进程 / worker 修改自动重新构建并重启 Electron。关闭应用窗口或按 Ctrl+C 结束服务。');
}
