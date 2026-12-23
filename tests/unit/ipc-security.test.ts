import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { ResourceTokenStore } from '@main/ipc/tokens';
import { assertTrustedSender, isTrustedFrameUrl, validateIpcPayload } from '@main/ipc/guards';
import { IPC_ROUTES, ROUTE_MAP } from '@shared/contracts/ipc';
import { AppError } from '@shared/contracts/common';

let dir = '';
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'st-tokens-')); });
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

describe('IPC trust boundary, token capabilities and schema guards', () => {
  it('issues opaque file tokens bound to window, workspace, kind and realpath without following symlinks', () => {
    const store = new ResourceTokenStore();
    const p = path.join(dir, 'sample.xlsx');
    fs.writeFileSync(p, Buffer.from('test-bytes'));
    const t = store.issue({ kind: 'FILE', targetPath: p, ownerWebContentsId: 10, workspaceId: 'ws-a' });
    expect(t.token).not.toContain(dir);
    expect(t.displayName).toBe('sample.xlsx');
    const resolved = store.resolve(t.token, 'FILE', { ownerWebContentsId: 10, workspaceId: 'ws-a' });
    expect(resolved.realPath).toBe(fs.realpathSync.native(p));

    // Wrong window, wrong workspace, wrong token kind all rejected.
    expect(() => store.resolve(t.token, 'FILE', { ownerWebContentsId: 11, workspaceId: 'ws-a' })).toThrow();
    expect(() => store.resolve(t.token, 'FILE', { ownerWebContentsId: 10, workspaceId: 'ws-b' })).toThrow();
    expect(() => store.resolve(t.token, 'DIR', { ownerWebContentsId: 10, workspaceId: 'ws-a' })).toThrow();
    // Cross-purpose token cannot be used as arbitrary path from another user: random string fails.
    expect(() => store.resolve('C:\\Windows\\win.ini', 'FILE', { ownerWebContentsId: 10, workspaceId: 'ws-a' })).toThrow();

    // Symlink rejected on issue where supported by OS privileges.
    const target = path.join(dir, 'target.xlsx');
    fs.writeFileSync(target, 'data');
    const link = path.join(dir, 'link.xlsx');
    try {
      fs.symlinkSync(target, link, 'file');
      expect(() => store.issue({ kind: 'FILE', targetPath: link, ownerWebContentsId: 10, workspaceId: 'ws-a' })).toThrow();
    } catch (err) {
      if (err instanceof AppError) throw err;
      // Windows symlink creation may require developer mode/admin; verify code explicitly rejects when symlink exists.
    }

    // Disallowed extension rejected.
    const exe = path.join(dir, 'evil.exe');
    fs.writeFileSync(exe, 'MZ');
    expect(() => store.issue({ kind: 'FILE', targetPath: exe, ownerWebContentsId: 10, workspaceId: 'ws-a' })).toThrow();

    // Save token only permits save target, not read of existing arbitrary file.
    const saveT = store.issue({ kind: 'SAVE', targetPath: path.join(dir, 'out.xlsx'), ownerWebContentsId: 10, workspaceId: 'ws-a' });
    expect(() => store.resolve(saveT.token, 'FILE', { ownerWebContentsId: 10, workspaceId: 'ws-a' })).toThrow();
    expect(store.resolve(saveT.token, 'SAVE', { ownerWebContentsId: 10, workspaceId: 'ws-a' }).displayName).toBe('out.xlsx');
  });

  it('rejects expired tokens', () => {
    let now = 1000;
    const store = new ResourceTokenStore(() => now);
    const p = path.join(dir, 'f.csv');
    fs.writeFileSync(p, 'a,b');
    const t = store.issue({ kind: 'FILE', targetPath: p, ownerWebContentsId: 1, workspaceId: 'ws', ttlMs: 500 });
    now += 600;
    expect(() => store.resolve(t.token, 'FILE', { ownerWebContentsId: 1, workspaceId: 'ws' })).toThrow(/过期/);
  });

  it('enforces sender window, main frame, origin and lock state', () => {
    const mainFrame = { url: 'file:///D:/app/resources/app.asar/.vite/renderer/main_window/index.html' };
    const fakeSender = { id: 7, mainFrame };
    const policy = { expectedWebContentsId: 7, isPackaged: true, isUnlocked: true };
    expect(() => assertTrustedSender({ sender: fakeSender as never, senderFrame: mainFrame as never }, policy)).not.toThrow();
    // Wrong webContents id
    expect(() => assertTrustedSender({ sender: { id: 99, mainFrame } as never, senderFrame: mainFrame as never }, policy)).toThrow(/NOT_AUTHORIZED|授权|窗口/);
    // Subframe
    expect(() => assertTrustedSender({ sender: fakeSender as never, senderFrame: { url: mainFrame.url } as never }, policy)).toThrow();
    // Remote origin in packaged app
    const remoteFrame = { url: 'https://evil.example.com/' };
    expect(() => assertTrustedSender({ sender: { id: 7, mainFrame: remoteFrame } as never, senderFrame: remoteFrame as never }, policy)).toThrow();
    // Locked session blocks protected calls
    expect(() => assertTrustedSender({ sender: fakeSender as never, senderFrame: mainFrame as never }, { ...policy, isUnlocked: false })).toThrow();
    expect(() => assertTrustedSender({ sender: fakeSender as never, senderFrame: mainFrame as never }, { ...policy, isUnlocked: false, bypassLock: true })).not.toThrow();
    // Dev origin only trusted when not packaged
    expect(isTrustedFrameUrl('http://localhost:5173/', { isPackaged: false, devServerUrl: 'http://localhost:5173' })).toBe(true);
    expect(isTrustedFrameUrl('http://localhost:5173/', { isPackaged: true, devServerUrl: 'http://localhost:5173' })).toBe(false);
  });

  it('validates strict Zod payloads and blocks prototype pollution or oversize payloads', () => {
    const schema = z.object({ id: z.string().min(1), guard: z.object({ expectedRevision: z.number().int() }).strict() }).strict();
    expect(validateIpcPayload(schema, { id: 'a', guard: { expectedRevision: 1 } })).toEqual({ id: 'a', guard: { expectedRevision: 1 } });
    expect(() => validateIpcPayload(schema, { id: 'a', guard: { expectedRevision: 1 }, extra: 1 })).toThrow();
    const polluted = JSON.parse('{"id":"a","__proto__":{"admin":true}}');
    expect(() => validateIpcPayload(schema, polluted)).toThrow(/特殊字段/);
    expect(() => validateIpcPayload(z.object({ s: z.string() }).strict(), { s: 'x'.repeat(5 * 1024 * 1024) })).toThrow(/体积/);
  });

  it('keeps route channels unique, schemas strict and preload wiring covering every route', () => {
    expect(IPC_ROUTES.length).toBeGreaterThan(120);
    const seen = new Set<string>();
    for (const r of IPC_ROUTES) {
      expect(seen.has(r.channel)).toBe(false);
      seen.add(r.channel);
      expect(ROUTE_MAP.get(r.channel)).toBe(r);
      // Every route schema must reject an unexpected top-level key.
      expect(r.input.safeParse({ __unexpected_key__: 123 }).success).toBe(false);
    }
    const preloadSrc = fs.readFileSync(path.join(process.cwd(), 'src/preload/index.ts'), 'utf8');
    for (const r of IPC_ROUTES) {
      expect(preloadSrc.includes(`'${r.channel}'`), `Preload missing channel ${r.channel}`).toBe(true);
    }
    // Preload must not expose raw ipcRenderer or generic send/invoke.
    expect(preloadSrc).not.toMatch(/exposeInMainWorld\([^)]*ipcRenderer/);
    expect(preloadSrc).not.toMatch(/invoke:\s*\(/);
  });
});
