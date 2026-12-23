import { safeStorage } from 'electron';

/**
 * Electron 37 exposes synchronous safeStorage primitives (DPAPI on Windows).
 * Wrapped in async interface required by AI module; falls back to session-only memory upstream when unavailable.
 */
export function createElectronCredentialProtector() {
  return {
    isAvailable(): boolean {
      try { return safeStorage.isEncryptionAvailable(); } catch { return false; }
    },
    async encrypt(plain: string): Promise<string> {
      if (!this.isAvailable()) throw new Error('OS credential protection unavailable');
      return safeStorage.encryptString(plain).toString('base64');
    },
    async decrypt(cipher: string): Promise<string> {
      if (!this.isAvailable()) throw new Error('OS credential protection unavailable');
      return safeStorage.decryptString(Buffer.from(cipher, 'base64'));
    }
  };
}
