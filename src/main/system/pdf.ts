import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { BrowserWindow } from 'electron';
import { AppError } from '../../shared/contracts/common';

/** Render trusted self-generated local HTML to PDF using Chromium print engine (no network, JS disabled). */
export async function renderHtmlToPdf(html: string, options?: { landscape?: boolean; tempDir?: string }): Promise<Buffer> {
  if (!html || html.length > 15 * 1024 * 1024) throw new AppError('LIMIT_EXCEEDED', '报告内容过大');
  const dir = options?.tempDir && fs.existsSync(options.tempDir) ? options.tempDir : os.tmpdir();
  const filePath = path.join(dir, `.report-print-${crypto.randomUUID()}.html`);
  let win: BrowserWindow | null = null;
  try {
    fs.writeFileSync(filePath, html, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    win = new BrowserWindow({
      show: false,
      width: 1400,
      height: 1000,
      webPreferences: {
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        javascript: false,
        webSecurity: true,
        offscreen: true
      }
    });
    win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    await win.loadFile(filePath);
    const pdf = await win.webContents.printToPDF({
      printBackground: true,
      pageSize: 'A4',
      landscape: options?.landscape ?? true,
      margins: { marginType: 'printableArea' }
    });
    if (!pdf || pdf.length < 100 || pdf.subarray(0, 4).toString('ascii') !== '%PDF') {
      throw new AppError('IO_ERROR', 'PDF 渲染结果无效');
    }
    return pdf;
  } catch (err) {
    if (err instanceof AppError) throw err;
    throw new AppError('IO_ERROR', 'PDF 打印导出失败', { cause: err });
  } finally {
    if (win && !win.isDestroyed()) win.destroy();
    try { fs.rmSync(filePath, { force: true }); } catch { /* ignore */ }
  }
}
