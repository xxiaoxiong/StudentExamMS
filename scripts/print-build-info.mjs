import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';

// Prints version / build id / source mode notes for start-app.bat and build-package.bat.
// Build id formula matches config/vite/vite.main.config.ts so the About panel and CLI agree.
const root = process.cwd();
const pkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
let commit = 'unknown';
let dirty = false;
try {
  commit = execFileSync('git', ['rev-parse', '--short=12', 'HEAD'], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() || 'unknown';
  dirty = execFileSync('git', ['status', '--porcelain', '--untracked-files=no'], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim().length > 0;
} catch { /* git may be unavailable on a clean target machine */ }
const buildId = `${pkg.version}+${commit}${dirty ? '-modified' : ''}`;
const modeIdx = process.argv.indexOf('--mode');
const mode = modeIdx >= 0 ? String(process.argv[modeIdx + 1] || '') : '';

const sha256 = (p) => crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
const mb = (n) => (n / 1024 / 1024).toFixed(1);

console.log(`应用版本：${pkg.version}`);
console.log(`Build ID：${buildId}`);
console.log(`代码提交：${commit}${dirty ? '（工作区含未提交修改）' : ''}`);

const exe = path.join(root, 'out', 'study-track-win32-x64', 'study-track.exe');
const asar = path.join(root, 'out', 'study-track-win32-x64', 'resources', 'app.asar');
if (fs.existsSync(exe)) {
  const st = fs.statSync(exe);
  console.log(`打包程序：out\\study-track-win32-x64\\study-track.exe（${mb(st.size)} MB）`);
  if (fs.existsSync(asar)) {
    const as = fs.statSync(asar);
    console.log(`app.asar：${mb(as.size)} MB，SHA-256 前16位 ${sha256(asar).slice(0, 16)}`);
  }
} else {
  console.log('打包程序：未找到 out\\study-track-win32-x64\\study-track.exe');
}
const setupDir = path.join(root, 'out', 'make', 'squirrel.windows', 'x64');
if (fs.existsSync(setupDir)) {
  for (const name of fs.readdirSync(setupDir).filter((f) => /-Setup\.exe$/i.test(f))) {
    const p = path.join(setupDir, name);
    console.log(`安装包：${path.relative(root, p)}（${mb(fs.statSync(p).size)} MB，SHA-256 前16位 ${sha256(p).slice(0, 16)}）`);
  }
}

if (mode === 'packaged') {
  console.log('源模式说明：默认优先启动 out 下已打包程序（安装/打包版）；传入 dev 参数可强制以源码开发模式启动。');
  console.log('应用内可在「设置 → 数据与备份 / 诊断 → 关于与版本」核对同一 Build ID。');
} else if (mode === 'dev') {
  console.log('源模式说明：dev 参数强制使用源码开发模式，数据目录使用独立 %APPDATA%\\study-track-dev，不覆盖已安装版的真实 userData。');
}
