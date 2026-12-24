import path from 'node:path';
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import { app, BrowserWindow, session } from 'electron';
import { AppRuntime } from './runtime';

declare const MAIN_WINDOW_VITE_DEV_SERVER_URL: string | undefined;

function runSquirrelEvents(): boolean {
  if (process.platform !== 'win32') return false;
  const evt = process.argv.find((a) => a.startsWith('--squirrel-'));
  if (!evt || evt === '--squirrel-firstrun') return false;
  const appFolder = path.resolve(path.dirname(process.execPath), '..');
  const updateExe = path.join(appFolder, 'Update.exe');
  const runUpdate = (args: string[]) => {
    try { spawnSync(updateExe, args, { windowsHide: true, timeout: 20_000 }); } catch { /* ignore */ }
  };
  const exeName = path.basename(process.execPath);
  switch (evt) {
    case '--squirrel-install':
    case '--squirrel-updated':
      runUpdate(['--createShortcut=' + exeName]);
      app.quit();
      return true;
    case '--squirrel-uninstall':
      runUpdate(['--removeShortcut=' + exeName]);
      app.quit();
      return true;
    case '--squirrel-obsolete':
      app.quit();
      return true;
    default:
      return false;
  }
}

// 开发模式以 Vite 注入的开发服务器地址判定：部分 Electron/Forge 启动方式下 app.isPackaged 与 process.defaultApp 可能不一致。
const devServerUrl =
  typeof MAIN_WINDOW_VITE_DEV_SERVER_URL === 'string' && MAIN_WINDOW_VITE_DEV_SERVER_URL ? MAIN_WINDOW_VITE_DEV_SERVER_URL : undefined;
const isDevServer = Boolean(devServerUrl);

// Isolate userData for E2E/install tests before app ready.
if (process.env.STUDYTRACK_USER_DATA) {
  const dir = path.resolve(process.env.STUDYTRACK_USER_DATA);
  fs.mkdirSync(dir, { recursive: true });
  app.setPath('userData', dir);
} else if (!app.isPackaged || isDevServer) {
  // Source/dev mode must never touch the real installed app userData (%APPDATA%\study-track).
  const devDir = path.join(app.getPath('appData'), 'study-track-dev');
  fs.mkdirSync(devDir, { recursive: true });
  app.setPath('userData', devDir);
}
app.setName('study-track');

if (runSquirrelEvents()) {
  // Squirrel maintenance lifecycle handled; application exits.
} else if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  let mainWindow: BrowserWindow | null = null;
  let runtime: AppRuntime | null = null;
  let quitting = false;

  const createWindow = async () => {
    mainWindow = new BrowserWindow({
      width: 1440,
      height: 900,
      minWidth: 1180,
      minHeight: 680,
      show: false,
      backgroundColor: '#f3f6fa',
      title: '学业成长追踪系统',
      webPreferences: {
        preload: path.join(__dirname, 'preload.js'),
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        webSecurity: true,
        allowRunningInsecureContent: false,
        spellcheck: false,
        devTools: !app.isPackaged || isDevServer
      }
    });

    const wc = mainWindow.webContents;
    wc.setWindowOpenHandler(() => ({ action: 'deny' }));
    wc.on('will-navigate', (e, url) => {
      const allowed = devServerUrl
        ? url.startsWith(devServerUrl) || url.startsWith('data:') || url.startsWith('about:')
        : url.startsWith('file:');
      if (!allowed) e.preventDefault();
    });
    wc.on('will-attach-webview', (e) => e.preventDefault());

    runtime = new AppRuntime({
      userDataDir: app.getPath('userData'),
      appVersion: app.getVersion(),
      isPackaged: app.isPackaged && !isDevServer,
      devServerUrl: devServerUrl || null,
      getMainWindow: () => mainWindow
    });

    mainWindow.once('ready-to-show', () => {
      mainWindow?.show();
      const launchedAt = Date.now();
      process.env.STUDYTRACK_MAIN_READY_AT = String(launchedAt);
    });

    try {
      await runtime.init();
      if (devServerUrl) await mainWindow.loadURL(devServerUrl);
      else await mainWindow.loadFile(path.join(__dirname, '../renderer/main_window/index.html'));
    } catch (err) {
      // Show an offline diagnostic HTML page rather than a blank crash; raw secrets/paths never exposed.
      const msg = err instanceof Error ? err.message.replace(/[A-Za-z]:\\[^\s"']+/g, '[路径]').slice(0, 200) : '初始化失败';
      await mainWindow.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(
        `<!doctype html><meta charset="utf-8"><title>启动保护</title><body style="font-family:Microsoft YaHei;padding:40px"><h2>应用进入保护状态</h2><p>${msg.replace(/</g, '&lt;')}</p><p>请确认数据目录磁盘空间充足且未被其他实例占用；已有数据库备份不会被覆盖。</p></body>`
      ));
    }
  };

  app.whenReady().then(async () => {
    const ses = session.defaultSession;
    ses.setPermissionRequestHandler((_wc, _permission, callback) => callback(false));
    ses.on('will-download', (event) => { event.preventDefault(); });
    if (isDevServer) {
      // 开发模式需加载本地 Vite 热更新服务（localhost/127.0.0.1）：直连回环，避免系统代理或渲染隔离拦截导致 ERR_BLOCKED_BY_CLIENT。
      // AI 出站使用独立的 ai-egress 会话，仍遵循系统代理，不受此处影响。
      try {
        await ses.setProxy({ mode: 'direct' });
      } catch {
        // 代理设置失败不阻断开发窗口启动
      }
    } else {
      // Production renderer must never reach external network resources; AI HTTP only originates from Main process.
      ses.webRequest.onBeforeRequest((details, callback) => {
        const ok = details.url.startsWith('file:') || details.url.startsWith('devtools:');
        callback({ cancel: !ok });
      });
    }

    void createWindow();

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) void createWindow();
    });
  });

  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });

  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
  });

  app.on('before-quit', (e) => {
    if (quitting) return;
    e.preventDefault();
    quitting = true;
    void (async () => {
      try { await runtime?.shutdown(); } catch { /* ignore */ }
      app.exit(0);
    })();
  });
}
