const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Worker, isMainThread, parentPort, workerData } = require('node:worker_threads');

async function main() {
  if (!isMainThread) {
    const Database = require('better-sqlite3');
    const db = new Database(workerData.dbPath);
    const row = db.prepare('SELECT value FROM probe WHERE id = 1').get();
    db.close();
    parentPort.postMessage({ ok: true, abi: process.versions.modules, row });
    return;
  }
  const Database = require('better-sqlite3');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'studytrack-native-'));
  const dbPath = path.join(dir, 'probe.sqlite');
  const db = new Database(dbPath);
  db.pragma('journal_mode = WAL');
  db.exec('CREATE TABLE probe(id INTEGER PRIMARY KEY, value TEXT NOT NULL)');
  db.prepare('INSERT INTO probe(id, value) VALUES(1, ?)').run('electron-persist-ok');
  db.close();

  // Reopen to prove restart persistence.
  const db2 = new Database(dbPath);
  const beforeWorker = db2.prepare('SELECT value FROM probe WHERE id = 1').get();
  db2.close();

  const workerResult = await new Promise((resolve, reject) => {
    const w = new Worker(__filename, { workerData: { dbPath } });
    w.on('message', resolve);
    w.on('error', reject);
    w.on('exit', (code) => { if (code !== 0) reject(new Error(`worker exit ${code}`)); });
  });

  fs.rmSync(dir, { recursive: true, force: true });
  const result = {
    ok: beforeWorker.value === 'electron-persist-ok' && workerResult.row.value === 'electron-persist-ok',
    runtime: process.release.name,
    electron: process.versions.electron || null,
    node: process.versions.node,
    abi: process.versions.modules,
    restartValue: beforeWorker.value,
    worker: workerResult
  };
  process.stdout.write(JSON.stringify(result, null, 2) + '\n');
  if (!result.ok) process.exit(1);
}

main().catch((err) => {
  process.stderr.write(`native verify failed: ${err.message}\n`);
  process.exit(1);
});
