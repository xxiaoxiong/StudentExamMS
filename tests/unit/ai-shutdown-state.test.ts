import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AIManager } from '@main/ai/index';
import type { AiServiceBridge, CredentialProtector } from '@main/ai/types';

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length) {
    try { fs.rmSync(dirs.pop()!, { recursive: true, force: true }); } catch { /* ignore */ }
  }
});

const protector: CredentialProtector = {
  isAvailable: () => true,
  encrypt: async (s) => 'ENC:' + Buffer.from(s, 'utf8').toString('base64'),
  decrypt: async (c) => Buffer.from(c.slice(4), 'base64').toString('utf8')
};

function makeManager(rootDir: string): AIManager {
  const configDir = path.join(rootDir, 'ai');
  const secureDir = path.join(rootDir, 'secure');
  fs.mkdirSync(configDir, { recursive: true });
  fs.mkdirSync(secureDir, { recursive: true });
  return new AIManager({
    configDir,
    secureDir,
    protector,
    bridge: {} as AiServiceBridge,
    getWorkspaceId: () => 'ws-test',
    onEvent: () => undefined
  });
}

describe('AI 开关持久化与退出行为', () => {
  it('正常退出只停止内存中的运行，不会把用户的“已启用”偏好持久化为禁用', async () => {
    const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-shutdown-'));
    dirs.push(rootDir);
    const ai = makeManager(rootDir);
    await ai.initialize();
    expect(ai.getStatus().disabled).toBe(false);
    await ai.setEnabled(true);
    expect(ai.getStatus().disabled).toBe(false);

    await ai.shutdownForExit();
    expect(ai.getStatus().disabled).toBe(true);

    const stateFile = path.join(rootDir, 'ai', 'ai-state.json');
    const persisted = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    expect(persisted.disabled).toBe(false);

    // Next launch should start enabled again.
    const ai2 = makeManager(rootDir);
    await ai2.initialize();
    expect(ai2.getStatus().disabled).toBe(false);

    // Explicit user disable must still persist.
    await ai2.setEnabled(false);
    const ai3 = makeManager(rootDir);
    await ai3.initialize();
    expect(ai3.getStatus().disabled).toBe(true);
  });
});
