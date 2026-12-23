import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import archiver from 'archiver';
import { DatabaseManager } from '@service/database/connection';
import { AppError } from '@shared/contracts/common';
import { sha256File } from '@service/files/object-store';
import { createLogger, readRedactedLogTail } from '@main/system/logger';
import {
  assertLocalNonUncPath,
  createWorkspaceDirectories,
  getDirectorySizeSafe,
  listWorkspaces,
  WorkspaceManager
} from '@main/system/workspace';
import { BackupScheduler } from '@main/system/scheduler';
import { ACCESS_LOCK_NOTICE, AccessController } from '@main/system/access-control';

let tmp = '';
const managers: DatabaseManager[] = [];
const loggers: Array<{ close(): void }> = [];

function trackDb(m: DatabaseManager): DatabaseManager {
  managers.push(m);
  return m;
}

function closeDb(m: DatabaseManager): void {
  const i = managers.indexOf(m);
  if (i >= 0) managers.splice(i, 1);
  try { m.close(); } catch { /* ignore */ }
}

beforeEach(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'st-ws-lifecycle-'));
});

afterEach(() => {
  for (const l of loggers.splice(0)) { try { l.close(); } catch { /* ignore */ } }
  for (const m of managers.splice(0)) { try { m.close(); } catch { /* ignore */ } }
  for (let attempt = 1; attempt <= 5; attempt++) {
    try {
      fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
      break;
    } catch (err) {
      if (attempt === 5) throw err;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 60 * attempt);
    }
  }
});

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe('logger 严格白名单脱敏与大小轮转', () => {
  it('敏感字段全部丢弃、路径分隔符不残留、文件数受 maxFiles 限制、tail 仅含合法脱敏行', () => {
    const logDir = path.join(tmp, 'logs');
    const logger = createLogger(logDir, { fileName: 'run.log', maxFileBytes: 300, maxFiles: 3 });
    loggers.push(logger);

    for (let i = 0; i < 30; i++) {
      logger.info('import/module', 'job\\progress', {
        duration: 12 + i,
        code: 'IMPORT_STEP',
        errorCode: 'IO_ERROR',
        count: i,
        total: 30,
        processed: i,
        ok: i % 2 === 0,
        version: '1.2.3',
        studentName: '张三_绝密姓名',
        score: 987654,
        apiKey: 'sk-' + 'SECRETKEY999888777666',
        filePath: 'D:\\Users\\secret\\student-roster.xlsx',
        prompt: '把全班学号上传云端',
        sql: 'SELECT * FROM student WHERE name=张三',
        text: 'SENTINEL_SECRET_TEXT_123',
        requestId: 'req-should-drop'
      });
      logger.warn('app', 'warn_event', { code: 'bad-code-with-chinese中文', count: -5, duration: -1, version: 'x'.repeat(80) });
    }

    const files = fs.readdirSync(logDir).filter((n) => n.startsWith('run.log'));
    expect(files.length).toBeGreaterThanOrEqual(2);
    expect(files.length).toBeLessThanOrEqual(3);
    for (const f of files) expect(f).toMatch(/^run\.log(\.[12])?$/);

    const allRaw = files.map((f) => fs.readFileSync(path.join(logDir, f), 'utf8')).join('');
    for (const forbidden of [
      '张三_绝密姓名', 'sk-SECRETKEY', 'student-roster', 'D:\\Users', '把全班学号上传',
      'SELECT *', 'SENTINEL_SECRET_TEXT_123', 'bad-code-with-chinese', '987654',
      '"studentName"', '"score"', '"apiKey"', '"filePath"', '"prompt"', '"sql"', '"text"', '"requestId"'
    ]) {
      expect(allRaw.includes(forbidden), `log must not contain ${forbidden}`).toBe(false);
    }

    const mainLines = fs.readFileSync(logger.logFilePath(), 'utf8').split('\n').filter(Boolean);
    expect(mainLines.length).toBeGreaterThan(0);
    for (const line of mainLines) {
      const obj = JSON.parse(line) as Record<string, unknown>;
      for (const k of Object.keys(obj)) {
        expect(['time', 'level', 'module', 'event', 'duration', 'code', 'errorCode', 'count', 'total', 'processed', 'ok', 'version']).toContain(k);
      }
      expect(obj.module).toMatch(/^[a-zA-Z0-9._-]{1,40}$/);
      expect(obj.event).toMatch(/^[a-zA-Z0-9._-]{1,60}$/);
      expect(typeof obj.time).toBe('string');
      expect(['info', 'warn', 'error']).toContain(obj.level);
    }

    // Append non-JSON noise and non-whitelisted JSON line: readRedactedLogTail must ignore them.
    fs.appendFileSync(logger.logFilePath(), 'plain text line with 张三_绝密姓名\n{"studentName":"张三_绝密姓名","module":"x","event":"y","level":"info","time":"2026-01-01T00:00:00.000Z"}\n');

    const tail = readRedactedLogTail(logDir, 10);
    expect(tail.length).toBeGreaterThan(0);
    expect(tail.length).toBeLessThanOrEqual(10);
    for (const t of tail) {
      expect(t.includes('张三_绝密姓名')).toBe(false);
      const obj = JSON.parse(t) as Record<string, unknown>;
      expect(Object.keys(obj).every((k) => ['time', 'level', 'module', 'event', 'duration', 'code', 'errorCode', 'count', 'total', 'processed', 'ok', 'version'].includes(k))).toBe(true);
    }
    expect(readRedactedLogTail(logDir, 2).length).toBe(2);
    logger.close();
  });
});

describe('WorkspaceManager 工作区生命周期与锁治理', () => {
  it('初始化建齐目录与锁，同进程不同 token 或存活子进程 PID 占锁抛 CONFLICT，释放后可获取，stale pid 自动清理', async () => {
    const userDataDir = path.join(tmp, 'userdata-lock');
    const wm1 = new WorkspaceManager(userDataDir);
    const init1 = await wm1.initialize();

    expect(init1.userDataDir).toBe(userDataDir);
    expect(init1.secureDir).toBe(path.join(userDataDir, 'secure'));
    expect(init1.dbPath).toBe(path.join(init1.workspaceDir, 'academic.sqlite'));
    expect(init1.isNewWorkspace).toBe(true);
    expect(init1.warnings).toEqual([]);
    for (const sub of ['objects/sha256', 'staging', 'logs', 'backups', 'reports', 'restore']) {
      expect(fs.existsSync(path.join(init1.workspaceDir, sub))).toBe(true);
    }
    expect(fs.existsSync(path.join(init1.workspaceDir, 'workspace.lock'))).toBe(true);
    expect(wm1.getWorkspaceDir()).toBe(init1.workspaceDir);
    expect(wm1.getDbPath()).toBe(init1.dbPath);
    expect(wm1.getSecureDir()).toBe(init1.secureDir);
    expect(typeof wm1.getLockToken()).toBe('string');

    // Second instance on same userDataDir (reads currentWorkspaceId -> same workspace) gets CONFLICT.
    const lockPath = path.join(init1.workspaceDir, 'workspace.lock');
    const wm2 = new WorkspaceManager(userDataDir);
    await expect(wm2.initialize()).rejects.toMatchObject({ code: 'CONFLICT' });

    // After first instance releases, second instance can acquire cleanly, then release again.
    wm1.release();
    expect(fs.existsSync(lockPath)).toBe(false);
    await wm2.initialize();
    wm2.release();
    expect(fs.existsSync(lockPath)).toBe(false);

    // Explicit lock file with another token and current live pid also conflicts.
    fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid, token: 'other-live-token-1234', startedAt: new Date().toISOString() }));
    await expect(new WorkspaceManager(userDataDir).initialize()).rejects.toMatchObject({ code: 'CONFLICT' });

    // Live child process PID lock blocks, and once child exits stale lock is reclaimed.
    const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], {
      stdio: 'ignore',
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }
    });
    try {
      await new Promise<void>((resolve, reject) => {
        child.once('spawn', () => resolve());
        child.once('error', reject);
      });
      fs.writeFileSync(lockPath, JSON.stringify({ pid: child.pid, token: 'child-process-token', startedAt: new Date().toISOString() }));
      await expect(new WorkspaceManager(userDataDir).initialize()).rejects.toMatchObject({ code: 'CONFLICT' });
    } finally {
      const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
      child.kill();
      await exited;
    }

    // Extreme stale PID 99999999 is reclaimed automatically (also proves child lock reclaimed).
    fs.writeFileSync(lockPath, JSON.stringify({ pid: 99999999, token: 'stale-pid-token-999', startedAt: new Date().toISOString() }));
    const wmAfterStale = new WorkspaceManager(userDataDir);
    const initStale = await wmAfterStale.initialize();
    expect(initStale.workspaceId).toBe(init1.workspaceId);
    expect(initStale.isNewWorkspace).toBe(false);
    expect(wmAfterStale.getLockToken()).not.toBe('stale-pid-token-999');
    wmAfterStale.release();
    expect(fs.existsSync(lockPath)).toBe(false);

    // Live child PID stale-lock auto-reclaim after child really died.
    const child2 = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], {
      stdio: 'ignore',
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' }
    });
    let child2Pid = 0;
    try {
      await new Promise<void>((resolve, reject) => {
        child2.once('spawn', () => { child2Pid = child2.pid ?? 0; resolve(); });
        child2.once('error', reject);
      });
      fs.writeFileSync(lockPath, JSON.stringify({ pid: child2Pid, token: 'child2-token', startedAt: new Date().toISOString() }));
      await expect(new WorkspaceManager(userDataDir).initialize()).rejects.toMatchObject({ code: 'CONFLICT' });
    } finally {
      const exited = new Promise<void>((resolve) => child2.once('exit', () => resolve()));
      child2.kill();
      await exited;
    }
    // Reclaim dead child2 pid with small retry window for OS handle release.
    let wmChild: WorkspaceManager | null = null;
    for (let attempt = 0; attempt < 10; attempt++) {
      const cand = new WorkspaceManager(userDataDir);
      try {
        await cand.initialize();
        wmChild = cand;
        break;
      } catch (err) {
        if (!(err instanceof AppError && err.code === 'CONFLICT') || attempt === 9) throw err;
        await sleep(50);
      }
    }
    expect(wmChild).not.toBeNull();
    wmChild!.release();

    // release() must NOT delete lock if token was replaced by a newcomer.
    const wmA = new WorkspaceManager(userDataDir);
    await wmA.initialize();
    const newcomerToken = 'newcomer-token-abcdef';
    fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid, token: newcomerToken, startedAt: new Date().toISOString() }));
    wmA.release();
    expect(fs.existsSync(lockPath)).toBe(true);
    expect(JSON.parse(fs.readFileSync(lockPath, 'utf8')).token).toBe(newcomerToken);

    // First instance releases cleanly, then next instance can acquire normally.
    // Release a clean lock normally so next instance can acquire.
    fs.rmSync(lockPath, { force: true });
    const wmB = new WorkspaceManager(userDataDir);
    await wmB.initialize();
    wmB.release();

    wmB.writeAppSettingPatch({ theme: 'light', fontSize: 14, currentWorkspaceId: init1.workspaceId });
    const saved = JSON.parse(fs.readFileSync(path.join(userDataDir, 'app-settings.json'), 'utf8')) as Record<string, unknown>;
    expect(saved.theme).toBe('light');
    expect(saved.fontSize).toBe(14);
    expect(saved.currentWorkspaceId).toBe(init1.workspaceId);
  });

  it('DISK_FULL、UNC 路径、越界 workspaceId、损坏 settings、恶意 currentWorkspaceId 与 staging 中断恢复', async () => {
    expect(() => assertLocalNonUncPath('\\\\server\\share\\ws')).toThrowError(/禁止在网络共享路径/);
    expect(() => assertLocalNonUncPath('//server/share/ws')).toThrowError(/禁止在网络共享路径/);
    assertLocalNonUncPath(tmp);

    const uncBase = path.join(tmp, 'unc-test');
    await expect(new WorkspaceManager('\\\\server\\share\\ws').initialize()).rejects.toMatchObject({
      message: '禁止在网络共享路径创建工作区'
    });
    expect(uncBase).toBeTruthy();
    expect(() => createWorkspaceDirectories(path.join(tmp, 'wsroot'), '../../evil')).toThrowError(AppError);
    expect(fs.existsSync(path.join(tmp, 'evil'))).toBe(false);

    // DISK_FULL with huge minFreeBytes.
    const wmFull = new WorkspaceManager(path.join(tmp, 'ud-disk-full'), {
      minFreeBytes: 1024 * 1024 * 1024 * 1024 * 1024
    });
    await expect(wmFull.initialize()).rejects.toMatchObject({ code: 'DISK_FULL' });

    // Malicious currentWorkspaceId in app-settings.json is rejected and replaced with UUID.
    const userDataDir = path.join(tmp, 'ud-evil-setting');
    fs.mkdirSync(userDataDir, { recursive: true });
    fs.writeFileSync(path.join(userDataDir, 'app-settings.json'), JSON.stringify({ currentWorkspaceId: '../../escape', keepPref: 'yes' }));
    const wmEvil = new WorkspaceManager(userDataDir);
    const initEvil = await wmEvil.initialize();
    const wsRootResolved = path.resolve(path.join(userDataDir, 'workspaces')) + path.sep;
    expect(path.resolve(initEvil.workspaceDir).startsWith(wsRootResolved)).toBe(true);
    expect(initEvil.warnings.length).toBeGreaterThan(0);
    expect(fs.existsSync(path.join(tmp, 'escape'))).toBe(false);
    const settingsAfter = JSON.parse(fs.readFileSync(path.join(userDataDir, 'app-settings.json'), 'utf8')) as Record<string, unknown>;
    expect(settingsAfter.currentWorkspaceId).toBe(initEvil.workspaceId);
    expect(settingsAfter.keepPref).toBe('yes');
    wmEvil.release();

    // Corrupted JSON app-settings backed up to .corrupt-* and rebuilt.
    const corruptDir = path.join(tmp, 'ud-corrupt-json');
    fs.mkdirSync(corruptDir, { recursive: true });
    fs.writeFileSync(path.join(corruptDir, 'app-settings.json'), '{broken-json,,,');
    const wmCorrupt = new WorkspaceManager(corruptDir);
    const initCorrupt = await wmCorrupt.initialize();
    expect(initCorrupt.warnings.length).toBeGreaterThan(0);
    expect(fs.readdirSync(corruptDir).some((n) => n.startsWith('app-settings.json.corrupt-'))).toBe(true);
    wmCorrupt.release();

    // Staging interrupted job marking, old *.tmp-* cleanup, committed DB preserved.
    const ud3 = path.join(tmp, 'ud-staging');
    const wsId = 'ws-interrupt-test-01';
    const wmInit = new WorkspaceManager(ud3, { workspaceId: wsId });
    const initFirst = await wmInit.initialize();
    const dbm = trackDb(new DatabaseManager(initFirst.dbPath, wsId));
    const ts = new Date().toISOString();
    dbm.db.prepare("INSERT INTO student(id,display_name,status,created_at,updated_at,revision) VALUES('s-keep','中断前已提交学生','ACTIVE',?,?,0)").run(ts, ts);
    dbm.db.prepare('UPDATE workspace_meta SET data_revision=9 WHERE workspace_id=?').run(wsId);
    closeDb(dbm);
    wmInit.release();

    const staging = path.join(initFirst.workspaceDir, 'staging');
    fs.mkdirSync(path.join(staging, 'j1'), { recursive: true });
    fs.mkdirSync(path.join(staging, 'j2'), { recursive: true });
    fs.mkdirSync(path.join(staging, 'j3'), { recursive: true });
    fs.writeFileSync(path.join(staging, 'j1', 'job.json'), JSON.stringify({ phase: 'READY', terminal: false, jobId: 'j1' }));
    fs.writeFileSync(path.join(staging, 'j2', 'job.json'), JSON.stringify({ phase: 'COMMITTED', terminal: true }));
    fs.writeFileSync(path.join(staging, 'j3', 'job.json'), JSON.stringify({ phase: 'CANCELLED' }));

    const oldTmp = path.join(staging, 'old-part.tmp-111');
    const freshTmp = path.join(staging, 'j1', 'fresh.tmp-222');
    const normalOld = path.join(staging, 'keep-me.txt');
    fs.writeFileSync(oldTmp, 'old tmp');
    fs.writeFileSync(freshTmp, 'fresh tmp');
    fs.writeFileSync(normalOld, 'not a tmp file');
    const twoHoursAgo = new Date(Date.now() - 2 * 3600 * 1000);
    fs.utimesSync(oldTmp, twoHoursAgo, twoHoursAgo);
    fs.utimesSync(normalOld, twoHoursAgo, twoHoursAgo);

    const wmRe = new WorkspaceManager(ud3);
    const initRe = await wmRe.initialize();
    expect(initRe.interruptedJobs).toEqual(['j1']);
    expect(initRe.isNewWorkspace).toBe(false);

    const j1 = JSON.parse(fs.readFileSync(path.join(staging, 'j1', 'job.json'), 'utf8')) as Record<string, unknown>;
    expect(j1.phase).toBe('FAILED');
    expect(j1.terminal).toBe(true);
    expect(j1.message).toBe('上次运行中断，未提交事务已回滚或标记失败');
    const j2 = JSON.parse(fs.readFileSync(path.join(staging, 'j2', 'job.json'), 'utf8')) as Record<string, unknown>;
    expect(j2.phase).toBe('COMMITTED');

    expect(fs.existsSync(oldTmp)).toBe(false);
    expect(fs.existsSync(freshTmp)).toBe(true);
    expect(fs.existsSync(normalOld)).toBe(true);

    const reopened = trackDb(new DatabaseManager(initRe.dbPath, wsId));
    expect((reopened.db.prepare("SELECT display_name FROM student WHERE id='s-keep'").get() as { display_name: string }).display_name).toBe('中断前已提交学生');
    expect(reopened.getDataRevision()).toBe(9);
    expect(reopened.db.pragma('foreign_key_check')).toEqual([]);
    closeDb(reopened);
    wmRe.release();

    // listWorkspaces and getDirectorySizeSafe (no symlink follow).
    const extraFileDir = path.join(tmp, 'outside-big-file');
    fs.mkdirSync(extraFileDir, { recursive: true });
    fs.writeFileSync(path.join(extraFileDir, 'big.bin'), Buffer.alloc(1024 * 1024, 7));
    let symlinkMade = false;
    try {
      fs.symlinkSync(path.join(extraFileDir, 'big.bin'), path.join(initFirst.workspaceDir, 'linked-big.bin'), 'file');
      symlinkMade = true;
    } catch {
      // Windows symlink privilege may not be available.
    }
    const listed = listWorkspaces(ud3);
    expect(listed.length).toBe(1);
    expect(listed[0].workspaceId).toBe(wsId);
    expect(listed[0].hasDatabase).toBe(true);
    expect(listed[0].sizeBytes).toBeGreaterThan(0);
    if (symlinkMade) {
      const direct = getDirectorySizeSafe(path.join(extraFileDir, 'big.bin'));
      expect(listed[0].sizeBytes).toBeLessThan(direct.bytes + 5 * 1024 * 1024);
      expect(listed[0].sizeBytes).toBeLessThan(1024 * 1024);
    }
  });
});

describe('AccessController 共享电脑入口访问保护', () => {
  it('不明文存密码、新实例锁定、5次错误锁30秒、改密/关闭口令校验与管理员重置不动业务库', async () => {
    expect(ACCESS_LOCK_NOTICE).toContain('不是数据库加密');
    expect(ACCESS_LOCK_NOTICE).toContain('同一 Windows 账户');

    const bizDir = path.join(tmp, 'business-ws');
    const dbPath = path.join(bizDir, 'academic.sqlite');
    const dbm = trackDb(new DatabaseManager(dbPath, 'ws-access-biz-01'));
    dbm.db.prepare("INSERT INTO student(id,display_name,status,created_at,updated_at,revision) VALUES('sa','业务库学生','ACTIVE',datetime('now'),datetime('now'),0)").run();
    closeDb(dbm);
    const bizShaBefore = sha256File(dbPath);

    const filePath = path.join(tmp, 'config-root', 'access-lock.json');
    let clock = 1_700_000_000_000;
    const now = (): number => clock;
    const ac = new AccessController({ filePath, now });

    expect(ac.getStatus()).toEqual({ enabled: false, unlocked: true, failedAttempts: 0, lockoutRemainingMs: 0 });

    await expect(ac.setup('12345', '12345')).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });
    await expect(ac.setup('pass-1234', 'pass-5678')).rejects.toMatchObject({ code: 'INVALID_ARGUMENT' });

    await ac.setup('correct-pw-1', 'correct-pw-1');
    const rawLockText = fs.readFileSync(filePath, 'utf8');
    expect(rawLockText.includes('correct-pw-1')).toBe(false);
    const parsed = JSON.parse(rawLockText) as Record<string, unknown>;
    expect(parsed).toMatchObject({ version: 1, enabled: true, params: { N: 16384, r: 8, p: 1 } });

    const ac2 = new AccessController({ filePath, now });
    expect(ac2.getStatus()).toMatchObject({ enabled: true, unlocked: false });

    for (let i = 1; i <= 4; i++) {
      expect(await ac2.verify('bad-pw')).toBe(false);
      expect(ac2.getStatus().failedAttempts).toBe(i);
      expect(ac2.getStatus().lockoutRemainingMs).toBe(0);
    }
    expect(await ac2.verify('bad-pw')).toBe(false);
    const st5 = ac2.getStatus();
    expect(st5.lockoutRemainingMs).toBe(30_000);
    expect(st5.unlocked).toBe(false);

    // Even correct password is refused during lockout window.
    expect(await ac2.verify('correct-pw-1')).toBe(false);
    clock += 15_000;
    expect(ac2.getStatus().lockoutRemainingMs).toBe(15_000);
    clock += 16_000;
    expect(ac2.getStatus().lockoutRemainingMs).toBe(0);
    expect(await ac2.verify('correct-pw-1')).toBe(true);
    expect(ac2.getStatus()).toMatchObject({ enabled: true, unlocked: true, failedAttempts: 0, lockoutRemainingMs: 0 });

    ac2.lock();
    expect(ac2.getStatus().unlocked).toBe(false);

    // setup while already enabled and locked in another instance is rejected.
    const acOther = new AccessController({ filePath, now });
    await expect(acOther.setup('other-pass-1', 'other-pass-1')).rejects.toMatchObject({ code: 'NOT_AUTHORIZED' });

    await ac2.changePassword('correct-pw-1', 'changed-pw-456');
    const ac3 = new AccessController({ filePath, now });
    expect(await ac3.verify('correct-pw-1')).toBe(false);
    expect(await ac3.verify('changed-pw-456')).toBe(true);

    await expect(ac3.disable('wrong-disable-pw')).rejects.toMatchObject({ code: 'NOT_AUTHORIZED' });
    expect(new AccessController({ filePath, now }).getStatus().enabled).toBe(true);
    await ac3.disable('changed-pw-456');
    expect(new AccessController({ filePath, now }).getStatus()).toEqual({
      enabled: false, unlocked: true, failedAttempts: 0, lockoutRemainingMs: 0
    });

    // Re-enable, then recoverByAdminReset removes lock config without touching business sqlite bytes.
    await ac3.setup('recover-pw-789', 'recover-pw-789');
    const lockedAc = new AccessController({ filePath, now });
    expect(lockedAc.getStatus().unlocked).toBe(false);
    const msg = await lockedAc.recoverByAdminReset();
    expect(typeof msg).toBe('string');
    expect(msg.length).toBeGreaterThan(0);
    expect(fs.existsSync(filePath)).toBe(false);
    expect(lockedAc.getStatus().enabled).toBe(false);
    expect(sha256File(dbPath)).toBe(bizShaBefore);
  });
});

describe('BackupScheduler 定期触发、互斥与保留期清理', () => {
  function makeSmallZipWriter(targetPath: string): Promise<string> {
    return new Promise<string>((resolve, reject) => {
      fs.mkdirSync(path.dirname(targetPath), { recursive: true });
      const out = fs.createWriteStream(targetPath);
      const archive = archiver('zip');
      out.on('close', () => resolve(targetPath));
      out.on('error', reject);
      archive.on('error', reject);
      archive.pipe(out);
      archive.append(Buffer.from('real small zip bytes for scheduler'), { name: 'status.txt' });
      void archive.finalize();
    });
  }

  it('到期触发、并发互斥 RUNNING、NOT_DUE、保留最近N份且绝不删手动备份、失败不删旧备份、持久化与 start/stop', async () => {
    const backupDir = path.join(tmp, 'schedule-backups');
    fs.mkdirSync(backupDir, { recursive: true });
    const manualFile = path.join(backupDir, 'manual-important.studybackup');
    fs.writeFileSync(manualFile, 'MANUAL_BACKUP_MUST_SURVIVE');
    const manualSha = sha256File(manualFile);

    let clock = new Date('2026-06-01T08:00:00').getTime();
    const config = { enabled: true, intervalHours: 24, retentionCount: 3 };
    let mode: 'ok' | 'unverified' | 'throw' | 'empty' = 'ok';
    let blockNext = false;
    let releaseBlock: (() => void) | null = null;
    let calls = 0;

    const scheduler = new BackupScheduler({
      now: () => clock,
      backupDir,
      getConfig: () => ({ ...config }),
      createBackup: async (targetPath, opts) => {
        expect(opts).toEqual({ isAuto: true });
        calls += 1;
        if (blockNext) {
          await new Promise<void>((resolve) => { releaseBlock = resolve; });
        }
        if (mode === 'throw') {
          throw new AppError('DISK_FULL', '磁盘空间不足 sk-1234567890abcdefgh 无法写入临时文件');
        }
        if (mode === 'unverified') {
          return { verified: false, sizeBytes: 0 };
        }
        if (mode === 'empty') {
          return { verified: true, sizeBytes: 123 };
        }
        const actual = await makeSmallZipWriter(targetPath);
        return { verified: true, sizeBytes: fs.statSync(actual).size, targetPath: actual };
      }
    });

    const listAuto = (): string[] => fs.readdirSync(backupDir).filter((n) => /^auto-backup-\d{8}-\d{6}(-\d+)?\.studybackup$/.test(n)).sort();

    // 1. First tick succeeds.
    expect(await scheduler.tick()).toEqual({ ran: true, ok: true });
    expect(listAuto().length).toBe(1);
    expect(scheduler.exportStatus()).toMatchObject({ lastStatus: 'OK', lastSuccessAt: clock, lastError: null });

    // 2. Not due.
    expect(await scheduler.tick()).toEqual({ ran: false, reason: 'NOT_DUE' });
    expect(listAuto().length).toBe(1);

    // 3. Exact interval boundary -> due; concurrent tick returns RUNNING.
    clock += 24 * 3600_000;
    blockNext = true;
    const p1 = scheduler.tick();
    expect(releaseBlock).not.toBeNull();
    expect(await scheduler.tick()).toEqual({ ran: false, reason: 'RUNNING' });
    releaseBlock!();
    blockNext = false;
    expect(await p1).toEqual({ ran: true, ok: true });

    // 4. Run enough successful backups with advancing clock to test retention = 3.
    for (let i = 0; i < 3; i++) {
      clock += 60 * 60 * 1000; // advance 1h
      config.intervalHours = 1;
      await scheduler.runNow();
    }
    expect(listAuto().length).toBe(3);
    expect(fs.existsSync(manualFile)).toBe(true);
    expect(sha256File(manualFile)).toBe(manualSha);

    // retentionCount clamped to at least 1.
    config.retentionCount = 0;
    clock += 60 * 60 * 1000;
    await scheduler.runNow();
    expect(listAuto().length).toBe(1);
    config.retentionCount = 3;
    for (let i = 0; i < 3; i++) {
      clock += 60 * 60 * 1000;
      await scheduler.runNow();
    }
    expect(listAuto().length).toBe(3);

    // Same-second runNow filenames do not overwrite each other.
    await scheduler.runNow();
    await scheduler.runNow();
    expect(listAuto().length).toBe(3);
    const uniqueAll = fs.readdirSync(backupDir).filter((n) => n.endsWith('.studybackup'));
    expect(new Set(uniqueAll).size).toBe(uniqueAll.length);

    // Snapshot current auto backups (name -> sha256) to verify failure never deletes/modifies old ones.
    const snapshotAuto = new Map(listAuto().map((n) => [n, sha256File(path.join(backupDir, n))]));

    // verified:false failure.
    mode = 'unverified';
    clock += 2 * 3600 * 1000;
    await expect(scheduler.runNow()).rejects.toMatchObject({ code: 'BACKUP_INVALID' });
    expect(scheduler.exportStatus().lastStatus).toBe('FAILED');
    expect(typeof scheduler.exportStatus().lastError).toBe('string');
    for (const [n, sha] of snapshotAuto) {
      expect(sha256File(path.join(backupDir, n))).toBe(sha);
    }

    // empty file even with verified:true -> failure.
    mode = 'empty';
    await expect(scheduler.runNow()).rejects.toMatchObject({ code: 'BACKUP_INVALID' });

    // DISK_FULL failure via tick -> {ran:true, ok:false, error} sanitized <=120 chars; revision of lastSuccessAt preserved.
    mode = 'throw';
    const beforeFailSuccessAt = scheduler.exportStatus().lastSuccessAt;
    const tickRes = await scheduler.tick();
    expect(tickRes.ran).toBe(true);
    expect(tickRes.ok).toBe(false);
    expect(typeof tickRes.error).toBe('string');
    expect(tickRes.error!.length).toBeLessThanOrEqual(120);
    expect(tickRes.error!.includes('sk-1234567890abcdefgh')).toBe(false);
    expect(scheduler.exportStatus().lastStatus).toBe('FAILED');
    expect(scheduler.exportStatus().lastSuccessAt).toBe(beforeFailSuccessAt);

    for (const [n, sha] of snapshotAuto) {
      expect(fs.existsSync(path.join(backupDir, n))).toBe(true);
      expect(sha256File(path.join(backupDir, n))).toBe(sha);
    }
    expect(sha256File(manualFile)).toBe(manualSha);

    // Persisted status readable by a fresh scheduler instance.
    const fresh = new BackupScheduler({
      now: () => clock,
      backupDir,
      getConfig: () => ({ ...config }),
      createBackup: async () => ({ verified: true, sizeBytes: 0 })
    });
    expect(fresh.exportStatus().lastStatus).toBe('FAILED');
    expect(fresh.exportStatus().lastSuccessAt).toBe(beforeFailSuccessAt);
    const listedBackups = fresh.listBackups();
    expect(listedBackups.length).toBeGreaterThanOrEqual(4);
    for (const b of listedBackups) {
      expect(typeof b.name).toBe('string');
      expect(b.sizeBytes).toBeGreaterThan(0);
      expect(typeof b.mtime).toBe('number');
    }

    // disabled tick.
    config.enabled = false;
    expect(await scheduler.tick()).toEqual({ ran: false, reason: 'DISABLED' });
    config.enabled = true;

    // start(intervalMs?) timer unref and real periodic trigger, then stop().
    mode = 'ok';
    config.intervalHours = 0; // always due on next interval
    const callsBeforeTimer = calls;
    scheduler.start(25);
    await sleep(130);
    scheduler.stop();
    const callsAfterStop = calls;
    expect(callsAfterStop).toBeGreaterThan(callsBeforeTimer);
    await sleep(70);
    expect(calls).toBe(callsAfterStop);
  });
});
