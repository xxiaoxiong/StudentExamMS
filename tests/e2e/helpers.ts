import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { _electron, type ElectronApplication, type Page } from '@playwright/test';

export const PACKAGED_EXE = process.env.STUDYTRACK_E2E_EXE
  ? path.resolve(process.env.STUDYTRACK_E2E_EXE)
  : path.resolve(process.cwd(), 'out/study-track-win32-x64/study-track.exe');

export interface LaunchedApp {
  app: ElectronApplication;
  page: Page;
  userDataDir: string;
  close: () => Promise<void>;
}

/**
 * Launches the packaged Windows executable with isolated userData.
 * System dialogs are intercepted ONLY inside this test process via Electron's dialog API (no debug IPC in product).
 */
export async function launchApp(options?: { executablePath?: string; userDataDir?: string }): Promise<LaunchedApp> {
  const exe = options?.executablePath || PACKAGED_EXE;
  const userDataDir = options?.userDataDir || fs.mkdtempSync(path.join(os.tmpdir(), 'st-e2e-userdata-'));
  fs.mkdirSync(userDataDir, { recursive: true });
  const app = await _electron.launch({
    executablePath: exe,
    args: [],
    env: { ...process.env, STUDYTRACK_USER_DATA: userDataDir, ELECTRON_DISABLE_SECURITY_WARNINGS: 'true' },
    timeout: 60_000
  });

  await app.evaluate(({ dialog }) => {
    const g = globalThis as unknown as { __e2eDialogQueue?: Array<{ kind: 'open' | 'save'; value: unknown }> };
    if (!g.__e2eDialogQueue) {
      g.__e2eDialogQueue = [];
      dialog.showOpenDialog = (async (..._args: unknown[]) => {
        const q = (globalThis as unknown as { __e2eDialogQueue: Array<{ kind: string; value: unknown }> }).__e2eDialogQueue;
        const item = q?.find((x) => x.kind === 'open');
        if (item) {
          q.splice(q.indexOf(item), 1);
          return item.value;
        }
        return { canceled: true, filePaths: [] };
      }) as typeof dialog.showOpenDialog;
      dialog.showSaveDialog = (async (..._args: unknown[]) => {
        const q = (globalThis as unknown as { __e2eDialogQueue: Array<{ kind: string; value: unknown }> }).__e2eDialogQueue;
        const item = q?.find((x) => x.kind === 'save');
        if (item) {
          q.splice(q.indexOf(item), 1);
          return item.value;
        }
        return { canceled: true };
      }) as typeof dialog.showSaveDialog;
    }
  });

  const page = await app.firstWindow({ timeout: 60_000 });
  await page.waitForLoadState('domcontentloaded');
  await page.waitForFunction(() => Boolean(window.studyAPI), { timeout: 60_000 });
  return {
    app,
    page,
    userDataDir,
    close: async () => {
      try { await app.close(); } catch { /* ignore */ }
    }
  };
}

export async function queueOpenDialog(app: ElectronApplication, options: { filePaths: string[]; canceled?: boolean } | { directory: string; canceled?: boolean }) {
  const value = 'directory' in options
    ? (options.canceled ? { canceled: true, filePaths: [] } : { canceled: false, filePaths: [options.directory] })
    : (options.canceled ? { canceled: true, filePaths: [] } : { canceled: false, filePaths: options.filePaths });
  await app.evaluate((_electron, v) => {
    const q = (globalThis as unknown as { __e2eDialogQueue: Array<{ kind: string; value: unknown }> }).__e2eDialogQueue || [];
    q.push({ kind: 'open', value: v });
    (globalThis as unknown as { __e2eDialogQueue: Array<{ kind: string; value: unknown }> }).__e2eDialogQueue = q;
  }, value);
}

export async function queueSaveDialog(app: ElectronApplication, filePath: string | null) {
  await app.evaluate((_electron, fp) => {
    const q = (globalThis as unknown as { __e2eDialogQueue: Array<{ kind: string; value: unknown }> }).__e2eDialogQueue || [];
    q.push({ kind: 'save', value: fp ? { canceled: false, filePath: fp } : { canceled: true } });
    (globalThis as unknown as { __e2eDialogQueue: Array<{ kind: string; value: unknown }> }).__e2eDialogQueue = q;
  }, filePath);
}

/** Select an AntD Select option by typing searchable text (works with showSearch + optionFilterProp="label"). */
export async function selectAntOption(page: Page, ariaLabel: string, searchText: string, exactOptionText?: string) {
  const root = page.getByLabel(ariaLabel, { exact: false }).first();
  await root.click();
  const inner = root.locator('input');
  const input = (await inner.count()) > 0 ? inner.first() : root;
  if (await input.isEditable().catch(() => false)) {
    await input.fill('');
    await input.pressSequentially(searchText, { delay: 10 });
  }
  await page.waitForTimeout(300);
  const dropdown = page.locator('.ant-select-dropdown:not(.ant-select-dropdown-hidden)').last();
  if (exactOptionText) {
    await dropdown.locator('.ant-select-item-option', { hasText: exactOptionText }).first().click();
  } else {
    await dropdown.locator('.ant-select-item-option').first().click();
  }
  await page.waitForTimeout(150);
}
