import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const root = process.cwd();
const workRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'st-pkg-native-'));
const srcDir = path.join(workRoot, 'app-src');
const outDir = path.join(workRoot, 'out');
const userData = path.join(workRoot, 'user-data');
const evidenceDir = path.join(root, 'docs/execution/evidence');
fs.mkdirSync(srcDir, { recursive: true });
fs.mkdirSync(userData, { recursive: true });
fs.mkdirSync(evidenceDir, { recursive: true });

// Minimal packaged app testing native SQLite in main + worker_threads, preload/IPC, SheetJS, and restart persistence.
fs.writeFileSync(path.join(srcDir, 'package.json'), JSON.stringify({ name: 'st-native-smoke', version: '1.0.0', main: 'main.js' }));
fs.writeFileSync(path.join(srcDir, 'preload.js'), `
const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('smokeApi', {
  run: (tag) => ipcRenderer.invoke('smoke:run', tag)
});
`);
fs.writeFileSync(path.join(srcDir, 'worker.js'), `
const { parentPort, workerData } = require('node:worker_threads');
const Database = require('better-sqlite3');
try {
  const db = new Database(workerData.dbPath);
  db.pragma('journal_mode = WAL');
  db.exec('CREATE TABLE IF NOT EXISTS worker_probe(id INTEGER PRIMARY KEY, tag TEXT)');
  db.prepare('INSERT INTO worker_probe(tag) VALUES(?)').run(workerData.tag);
  const count = db.prepare('SELECT COUNT(*) c FROM worker_probe').get().count;
  db.close();
  parentPort.postMessage({ ok: true, count, abi: process.versions.modules });
} catch (e) {
  parentPort.postMessage({ ok: false, error: e.message });
}
`);
fs.writeFileSync(path.join(srcDir, 'main.js'), `
const fs = require('node:fs');
const path = require('node:path');
const { Worker } = require('node:worker_threads');
const { app, BrowserWindow, ipcMain } = require('electron');
const Database = require('better-sqlite3');
const XLSX = require('xlsx');

app.setName('st-native-smoke');
if (process.env.STUDYTRACK_USER_DATA) app.setPath('userData', path.resolve(process.env.STUDYTRACK_USER_DATA));

app.whenReady().then(() => {
  ipcMain.handle('smoke:run', async (_ev, tag) => {
    const dbPath = path.join(app.getPath('userData'), 'packaged-smoke.sqlite');
    const db = new Database(dbPath);
    db.exec('CREATE TABLE IF NOT EXISTS main_probe(id INTEGER PRIMARY KEY, tag TEXT NOT NULL)');
    db.prepare('INSERT INTO main_probe(tag) VALUES(?)').run(tag);
    const rowsBefore = db.prepare('SELECT tag FROM main_probe ORDER BY id').all().map(r => r.tag);
    db.close();

    const workerResult = await new Promise((resolve, reject) => {
      const w = new Worker(path.join(__dirname, 'worker.js'), { workerData: { dbPath, tag: 'worker:' + tag } });
      w.on('message', resolve);
      w.on('error', reject);
      w.on('exit', (code) => { if (code !== 0) reject(new Error('worker exit ' + code)); });
    });

    const wb = XLSX.readFile(path.resolve(process.env.SMOKE_XLSX_PATH));
    const ws = wb.Sheets[wb.SheetNames[0]];
    const rows = XLSX.utils.sheet_to_json(ws, { header: 1 });
    return { tag, rowsBefore, workerResult, xlsxNonEmptyRows: rows.filter(r => r.some(v => v !== null && v !== undefined && v !== '')).length, packaged: app.isPackaged, electron: process.versions.electron, abi: process.versions.modules };
  });
  const win = new BrowserWindow({ show: true, webPreferences: { preload: path.join(__dirname, 'preload.js'), contextIsolation: true, nodeIntegration: false, sandbox: true, webSecurity: true } });
  win.loadURL('data:text/html,<html><body style="font-family:sans-serif;padding:24px"><h2>Packaged native smoke OK</h2></body></html>');
});
`);

for (const dep of ['better-sqlite3', 'xlsx', 'bindings', 'file-uri-to-path']) {
  fs.cpSync(path.join(root, 'node_modules', dep), path.join(srcDir, 'node_modules', dep), { recursive: true });
}

const packager = (await import('@electron/packager')).default;
await packager({
  dir: srcDir,
  out: outDir,
  name: 'st-native-smoke',
  platform: 'win32',
  arch: 'x64',
  electronVersion: require('electron/package.json').version,
  overwrite: true,
  prune: false,
  asar: { unpack: '**/*.node' },
  download: {
    cacheRoot: path.join(process.env.LOCALAPPDATA || '', 'electron', 'Cache')
  }
});

// Move app entry files into package root location (dir=srcDir placed them at root already).
const packagedDir = fs.readdirSync(outDir).map((d) => path.join(outDir, d)).find((d) => fs.existsSync(path.join(d, 'st-native-smoke.exe'))) || path.join(outDir, 'st-native-smoke-win32-x64');
const exe = path.join(packagedDir, 'st-native-smoke.exe');
if (!fs.existsSync(exe)) throw new Error('Packaged smoke exe not found: ' + exe);
const asarNode = path.join(packagedDir, 'resources/app.asar.unpacked/node_modules/better-sqlite3/build/Release/better_sqlite3.node');
if (!fs.existsSync(asarNode)) throw new Error('Native .node not unpacked into app.asar.unpacked: ' + asarNode);

const { _electron } = require('playwright-core');
const runOnce = async (tag) => {
  const electronApp = await _electron.launch({ executablePath: exe, env: { ...process.env, STUDYTRACK_USER_DATA: userData, SMOKE_XLSX_PATH: path.resolve('tests/fixtures/summary-24.xlsx') }, timeout: 60_000 });
  const win = await electronApp.firstWindow({ timeout: 60_000 });
  await win.waitForFunction(() => Boolean(window.smokeApi), { timeout: 30_000 });
  const res = await win.evaluate((t) => window.smokeApi.run(t), tag);
  const pngPath = path.join(evidenceDir, `T00-02-packaged-native-${tag}.png`);
  await win.screenshot({ path: pngPath, timeout: 20_000 });
  if (!fs.existsSync(pngPath) || fs.statSync(pngPath).size < 100) throw new Error('Screenshot missing or empty: ' + pngPath);
  await electronApp.close();
  return res;
};

const first = await runOnce('run1');
const second = await runOnce('run2-after-restart');

// Copy packaged smoke info (do not commit binary artifacts).
const result = {
  ok: Boolean(first.packaged && second.packaged && first.workerResult.ok && second.workerResult.ok && second.rowsBefore.length >= 2),
  packagedPath: 'temp isolated dir (cleaned)',
  nativeUnpackedPathVerified: true,
  exeBytes: fs.statSync(exe).size,
  abi: first.abi,
  electron: first.electron,
  firstRun: first,
  afterRestart: second
};
fs.writeFileSync(path.join(evidenceDir, 'T00-02-native-smoke.json'), JSON.stringify(result, null, 2));
fs.rmSync(workRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
console.log(JSON.stringify({ ok: result.ok, abi: result.abi, workerCountAfterRestart: second.workerResult.count, rowsBeforeInRun2: second.rowsBefore }, null, 2));
if (!result.ok) process.exit(1);
