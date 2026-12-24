import fs from 'node:fs';
import path from 'node:path';
import { AppError, newId } from '../../shared/contracts/common';
import type { ModelProfile } from '../../shared/contracts/ai';
import type { CredentialProtector } from './types';
import { normalizeBaseUrl } from './url';

const SAFE_PROFILE_ID = /^[A-Za-z0-9_-]{1,80}$/;
export const LOCAL_DETERMINISTIC_PROFILE_ID = 'local-deterministic';
const MASKED_CREDENTIAL = '••••••••';

export function createLocalDeterministicProfile(): ModelProfile {
  return {
    id: LOCAL_DETERMINISTIC_PROFILE_ID,
    name: '本地确定性助手（离线规则·真实数据查询）',
    baseUrl: '',
    model: 'local-deterministic',
    serviceMode: 'LOCAL_APPROVED',
    enabled: true,
    allowTools: false,
    useStreaming: false,
    timeoutMs: 120000,
    maxOutputTokens: 4096,
    egressPolicyId: 'local-deterministic-no-egress',
    allowLocalHttp: false,
    hasCredential: false,
    credentialMasked: null,
    credentialStorage: 'NONE',
    budgetLimitCalls: null,
    callsUsed: 0,
    purpose: 'CHAT',
    lastTest: null
  };
}

function safeProtectorAvailable(protector?: CredentialProtector): boolean {
  if (!protector) return false;
  try {
    return Boolean(protector.isAvailable());
  } catch {
    return false;
  }
}

let tempCounter = 0;

async function atomicWriteFile(filePath: string, content: string, mode?: number): Promise<void> {
  await fs.promises.mkdir(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.${process.pid}.${Date.now()}.${++tempCounter}.tmp`;
  try {
    await fs.promises.writeFile(tmp, content, mode !== undefined ? { encoding: 'utf8', mode } : { encoding: 'utf8' });
    await fs.promises.rename(tmp, filePath);
  } catch (err) {
    try {
      await fs.promises.rm(tmp, { force: true });
    } catch {
      // ignore cleanup error
    }
    throw err;
  }
}

function pickStoredFields(p: ModelProfile): Record<string, unknown> {
  const base: Record<string, unknown> = {
    id: p.id,
    name: p.name,
    baseUrl: p.baseUrl,
    model: p.model,
    serviceMode: p.serviceMode,
    enabled: p.enabled,
    allowTools: p.allowTools,
    useStreaming: p.useStreaming,
    timeoutMs: p.timeoutMs,
    maxOutputTokens: p.maxOutputTokens,
    egressPolicyId: p.egressPolicyId,
    allowLocalHttp: Boolean(p.allowLocalHttp),
    autoEgressConsent: p.autoEgressConsent === true,
    purpose: p.purpose ?? 'CHAT'
  };
  if (p.contextLimit !== undefined) base.contextLimit = p.contextLimit;
  base.budgetLimitCalls = p.budgetLimitCalls ?? null;
  if (p.lastTest !== undefined) base.lastTest = p.lastTest ?? null;
  return base;
}

export class ProfileStore {
  readonly configDir: string;
  readonly secureDir: string;
  readonly protector?: CredentialProtector;
  readonly profiles = new Map<string, ModelProfile>();
  readonly sessionKeys = new Map<string, string>();
  disabled = false;
  callsUsedMap: Record<string, number> = {};
  private writeQueue: Promise<unknown> = Promise.resolve();
  private initialized = false;

  constructor(options: { configDir: string; secureDir: string; protector?: CredentialProtector }) {
    this.configDir = options.configDir;
    this.secureDir = options.secureDir;
    this.protector = options.protector;
  }

  get profilesFile(): string {
    return path.join(this.configDir, 'ai-profiles.json');
  }

  get stateFile(): string {
    return path.join(this.configDir, 'ai-state.json');
  }

  credDir(): string {
    return path.join(this.secureDir, 'credentials');
  }

  credPath(profileId: string): string {
    if (!SAFE_PROFILE_ID.test(profileId) || profileId === LOCAL_DETERMINISTIC_PROFILE_ID) {
      throw new AppError('INVALID_ARGUMENT', '模型配置 ID 不合法');
    }
    return path.join(this.credDir(), `${profileId}.enc`);
  }

  canPersistCredentials(): boolean {
    return safeProtectorAvailable(this.protector);
  }

  private enqueueWrite<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.writeQueue.then(fn, fn);
    this.writeQueue = next.then(
      () => undefined,
      () => undefined
    );
    return next;
  }

  async initialize(): Promise<void> {
    let storedProfiles: ModelProfile[] = [];
    try {
      const raw = await fs.promises.readFile(this.profilesFile, 'utf8');
      const parsed = JSON.parse(raw) as { profiles?: unknown };
      if (parsed && Array.isArray(parsed.profiles)) {
        for (const item of parsed.profiles) {
          const p = this.sanitizeLoadedProfile(item);
          if (p) storedProfiles.push(p);
        }
      }
    } catch (err: any) {
      if (err?.code !== 'ENOENT' && err instanceof SyntaxError) {
        storedProfiles = [];
      }
    }

    let disabled = false;
    const callsUsed: Record<string, number> = {};
    try {
      const rawState = await fs.promises.readFile(this.stateFile, 'utf8');
      const parsedState = JSON.parse(rawState) as { disabled?: unknown; callsUsed?: unknown };
      disabled = parsedState?.disabled === true;
      if (parsedState?.callsUsed && typeof parsedState.callsUsed === 'object' && !Array.isArray(parsedState.callsUsed)) {
        for (const [k, v] of Object.entries(parsedState.callsUsed as Record<string, unknown>)) {
          if (SAFE_PROFILE_ID.test(k) && typeof v === 'number' && Number.isFinite(v) && v >= 0) {
            callsUsed[k] = Math.floor(v);
          }
        }
      }
    } catch {
      // missing or unreadable state -> defaults
    }

    this.disabled = disabled;
    this.callsUsedMap = callsUsed;
    this.profiles.clear();
    for (const p of storedProfiles) {
      p.callsUsed = this.callsUsedMap[p.id] ?? 0;
      this.profiles.set(p.id, p);
    }
    this.initialized = true;
  }

  isInitialized(): boolean {
    return this.initialized;
  }

  private sanitizeLoadedProfile(raw: unknown): ModelProfile | null {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const r = raw as Record<string, unknown>;
    if (typeof r.id !== 'string' || !SAFE_PROFILE_ID.test(r.id) || r.id === LOCAL_DETERMINISTIC_PROFILE_ID) return null;
    if (typeof r.name !== 'string' || !r.name.trim() || r.name.length > 80) return null;
    if (typeof r.model !== 'string' || !r.model.trim()) return null;
    const allowLocalHttp = r.allowLocalHttp === true;
    let baseUrl: string;
    try {
      baseUrl = normalizeBaseUrl(String(r.baseUrl || ''), { allowLocalHttp });
    } catch {
      return null;
    }
    const serviceMode =
      r.serviceMode === 'LOCAL_APPROVED' || r.serviceMode === 'INTRANET_APPROVED' || r.serviceMode === 'EXTERNAL'
        ? r.serviceMode
        : 'EXTERNAL';
    const timeoutMs =
      typeof r.timeoutMs === 'number' && Number.isInteger(r.timeoutMs) && r.timeoutMs >= 100 && r.timeoutMs <= 300000
        ? r.timeoutMs
        : 120000;
    const maxOutputTokens =
      typeof r.maxOutputTokens === 'number' &&
      Number.isInteger(r.maxOutputTokens) &&
      r.maxOutputTokens >= 64 &&
      r.maxOutputTokens <= 32768
        ? r.maxOutputTokens
        : 2048;
    const purpose = r.purpose === 'TAGGING' || r.purpose === 'REPORT' || r.purpose === 'CHAT' ? r.purpose : 'CHAT';
    const budgetLimitCalls =
      r.budgetLimitCalls === null || r.budgetLimitCalls === undefined
        ? null
        : typeof r.budgetLimitCalls === 'number' && Number.isInteger(r.budgetLimitCalls) && r.budgetLimitCalls >= 1
          ? r.budgetLimitCalls
          : null;
    const contextLimit =
      typeof r.contextLimit === 'number' && Number.isInteger(r.contextLimit) && r.contextLimit > 0
        ? r.contextLimit
        : undefined;

    return {
      id: r.id,
      name: r.name.trim(),
      baseUrl,
      model: r.model.trim().slice(0, 120),
      serviceMode,
      enabled: r.enabled !== false,
      allowTools: r.allowTools !== false,
      useStreaming: r.useStreaming === true,
      timeoutMs,
      maxOutputTokens,
      ...(contextLimit !== undefined ? { contextLimit } : {}),
      egressPolicyId: typeof r.egressPolicyId === 'string' && r.egressPolicyId ? r.egressPolicyId.slice(0, 80) : 'default-egress-policy',
      allowLocalHttp,
      // 旧版本保存的模型配置没有该字段：升级后默认按“配置级预授权”直接对话（仍受全部出站安全约束）。
      autoEgressConsent: r.autoEgressConsent !== false,
      hasCredential: false,
      credentialMasked: null,
      credentialStorage: 'NONE',
      budgetLimitCalls,
      callsUsed: 0,
      purpose,
      lastTest: r.lastTest && typeof r.lastTest === 'object' ? (r.lastTest as ModelProfile['lastTest']) : null
    };
  }

  hasCredentialSync(profileId: string): { has: boolean; storage: ModelProfile['credentialStorage'] } {
    if (!SAFE_PROFILE_ID.test(profileId)) return { has: false, storage: 'NONE' };
    const hasFile = this.canPersistCredentials() && fs.existsSync(this.credPath(profileId));
    if (hasFile) return { has: true, storage: 'DPAPI' };
    if (this.sessionKeys.has(profileId) && Boolean(this.sessionKeys.get(profileId))) {
      return { has: true, storage: 'SESSION_ONLY' };
    }
    return { has: false, storage: 'NONE' };
  }

  toPublicProfile(p: ModelProfile): ModelProfile {
    const cred = this.hasCredentialSync(p.id);
    return {
      id: p.id,
      name: p.name,
      baseUrl: p.baseUrl,
      model: p.model,
      serviceMode: p.serviceMode,
      enabled: p.enabled,
      allowTools: p.allowTools,
      useStreaming: p.useStreaming,
      timeoutMs: p.timeoutMs,
      maxOutputTokens: p.maxOutputTokens,
      ...(p.contextLimit !== undefined ? { contextLimit: p.contextLimit } : {}),
      egressPolicyId: p.egressPolicyId,
      allowLocalHttp: Boolean(p.allowLocalHttp),
      autoEgressConsent: p.autoEgressConsent !== false,
      hasCredential: cred.has,
      credentialMasked: cred.has ? MASKED_CREDENTIAL : null,
      credentialStorage: cred.storage,
      budgetLimitCalls: p.budgetLimitCalls ?? null,
      callsUsed: p.callsUsed ?? 0,
      ...(p.purpose ? { purpose: p.purpose } : {}),
      ...(p.lastTest !== undefined ? { lastTest: p.lastTest } : {})
    };
  }

  private async persistProfilesFile(): Promise<void> {
    const list = [...this.profiles.values()].map((p) => pickStoredFields(p));
    await atomicWriteFile(this.profilesFile, JSON.stringify({ version: 1, profiles: list }, null, 2));
  }

  persistState(): Promise<void> {
    return this.enqueueWrite(async () => {
      const state = { version: 1, disabled: this.disabled, callsUsed: { ...this.callsUsedMap } };
      await atomicWriteFile(this.stateFile, JSON.stringify(state, null, 2));
    });
  }

  private persistProfilesSerialized(): Promise<void> {
    return this.enqueueWrite(() => this.persistProfilesFile());
  }

  async saveProfile(input: {
    profile: Partial<ModelProfile> & Record<string, unknown>;
    apiKey?: string;
    persistCredential?: boolean;
  }): Promise<ModelProfile> {
    if (!input || typeof input !== 'object' || !input.profile || typeof input.profile !== 'object' || Array.isArray(input.profile)) {
      throw new AppError('INVALID_ARGUMENT', '保存模型配置需要 profile 对象');
    }
    const rp = input.profile;
    const rawId = rp.id;
    const id = rawId === undefined || rawId === null || rawId === '' ? newId() : String(rawId);
    if (!SAFE_PROFILE_ID.test(id)) {
      throw new AppError('INVALID_ARGUMENT', '模型配置 ID 仅允许字母、数字、下划线、连字符（1-80字符）');
    }
    if (id === LOCAL_DETERMINISTIC_PROFILE_ID) {
      throw new AppError('INVALID_ARGUMENT', 'local-deterministic 为系统内置保留配置，不能覆盖');
    }
    const prev = this.profiles.get(id);

    const nameRaw = rp.name ?? prev?.name;
    if (typeof nameRaw !== 'string' || !nameRaw.trim() || nameRaw.trim().length > 80) {
      throw new AppError('INVALID_ARGUMENT', '模型名称必填且长度不超过 80 字符');
    }
    const modelRaw = rp.model ?? prev?.model;
    if (typeof modelRaw !== 'string' || !modelRaw.trim() || modelRaw.trim().length > 120) {
      throw new AppError('INVALID_ARGUMENT', '模型名称（model）必填且不超过 120 字符');
    }
    const allowLocalHttp = rp.allowLocalHttp !== undefined ? Boolean(rp.allowLocalHttp) : Boolean(prev?.allowLocalHttp);
    const baseUrl = normalizeBaseUrl(String(rp.baseUrl ?? prev?.baseUrl ?? ''), { allowLocalHttp });

    const serviceModeRaw = rp.serviceMode ?? prev?.serviceMode ?? 'EXTERNAL';
    if (!['LOCAL_APPROVED', 'INTRANET_APPROVED', 'EXTERNAL'].includes(String(serviceModeRaw))) {
      throw new AppError('INVALID_ARGUMENT', 'serviceMode 必须是 LOCAL_APPROVED、INTRANET_APPROVED 或 EXTERNAL');
    }
    const timeoutMs = rp.timeoutMs ?? prev?.timeoutMs ?? 120000;
    if (typeof timeoutMs !== 'number' || !Number.isInteger(timeoutMs) || timeoutMs < 100 || timeoutMs > 300000) {
      throw new AppError('INVALID_ARGUMENT', 'timeoutMs 必须是 100 到 300000 之间的整数毫秒');
    }
    const maxOutputTokens = rp.maxOutputTokens ?? prev?.maxOutputTokens ?? 2048;
    if (typeof maxOutputTokens !== 'number' || !Number.isInteger(maxOutputTokens) || maxOutputTokens < 64 || maxOutputTokens > 32768) {
      throw new AppError('INVALID_ARGUMENT', 'maxOutputTokens 必须是 64 到 32768 之间的整数');
    }
    const enabled = rp.enabled ?? prev?.enabled ?? true;
    const allowTools = rp.allowTools ?? prev?.allowTools ?? true;
    const useStreaming = rp.useStreaming ?? prev?.useStreaming ?? false;
    if (typeof enabled !== 'boolean' || typeof allowTools !== 'boolean' || typeof useStreaming !== 'boolean') {
      throw new AppError('INVALID_ARGUMENT', 'enabled/allowTools/useStreaming 必须是布尔值');
    }
    if (rp.autoEgressConsent !== undefined && typeof rp.autoEgressConsent !== 'boolean') {
      throw new AppError('INVALID_ARGUMENT', 'autoEgressConsent 必须是布尔值');
    }
    const autoEgressConsent =
      rp.autoEgressConsent !== undefined
        ? Boolean(rp.autoEgressConsent)
        : prev
          ? prev.autoEgressConsent !== false
          : false;

    let contextLimit: number | undefined = prev?.contextLimit;
    if (rp.contextLimit !== undefined) {
      if (rp.contextLimit === null) contextLimit = undefined;
      else if (typeof rp.contextLimit === 'number' && Number.isInteger(rp.contextLimit) && rp.contextLimit > 0) {
        contextLimit = rp.contextLimit;
      } else {
        throw new AppError('INVALID_ARGUMENT', 'contextLimit 必须是正整数');
      }
    }

    let budgetLimitCalls: number | null = prev?.budgetLimitCalls ?? null;
    if (rp.budgetLimitCalls !== undefined) {
      if (rp.budgetLimitCalls === null) budgetLimitCalls = null;
      else if (typeof rp.budgetLimitCalls === 'number' && Number.isInteger(rp.budgetLimitCalls) && rp.budgetLimitCalls >= 1) {
        budgetLimitCalls = rp.budgetLimitCalls;
      } else {
        throw new AppError('INVALID_ARGUMENT', 'budgetLimitCalls 必须是正整数或 null');
      }
    }

    const purposeRaw = rp.purpose ?? prev?.purpose ?? 'CHAT';
    if (!['CHAT', 'TAGGING', 'REPORT'].includes(String(purposeRaw))) {
      throw new AppError('INVALID_ARGUMENT', 'purpose 必须是 CHAT、TAGGING 或 REPORT');
    }

    const egressPolicyId =
      typeof rp.egressPolicyId === 'string' && rp.egressPolicyId.trim()
        ? rp.egressPolicyId.trim().slice(0, 80)
        : prev?.egressPolicyId || 'default-egress-policy';

    const profile: ModelProfile = {
      id,
      name: nameRaw.trim(),
      baseUrl,
      model: modelRaw.trim(),
      serviceMode: serviceModeRaw as ModelProfile['serviceMode'],
      enabled,
      allowTools,
      useStreaming,
      timeoutMs,
      maxOutputTokens,
      ...(contextLimit !== undefined ? { contextLimit } : {}),
      egressPolicyId,
      allowLocalHttp,
      autoEgressConsent,
      hasCredential: false,
      credentialMasked: null,
      credentialStorage: 'NONE',
      budgetLimitCalls,
      callsUsed: this.callsUsedMap[id] ?? prev?.callsUsed ?? 0,
      purpose: purposeRaw as ModelProfile['purpose'],
      lastTest: prev?.lastTest ?? null
    };

    const keyInput =
      input.apiKey !== undefined ? input.apiKey : typeof rp.apiKey === 'string' ? (rp.apiKey as string) : undefined;

    if (keyInput !== undefined) {
      if (typeof keyInput !== 'string' || keyInput.length > 500) {
        throw new AppError('INVALID_ARGUMENT', 'apiKey 格式不合法');
      }
      const credFile = this.credPath(id);
      if (keyInput === '') {
        this.sessionKeys.delete(id);
        await fs.promises.rm(credFile, { force: true });
      } else {
        const persist = input.persistCredential !== false && this.canPersistCredentials();
        if (persist && this.protector) {
          let encryptedOk = false;
          try {
            const cipher = await this.protector.encrypt(keyInput);
            if (typeof cipher === 'string' && cipher && !cipher.includes(keyInput)) {
              await atomicWriteFile(credFile, cipher, 0o600);
              encryptedOk = true;
            }
          } catch {
            encryptedOk = false;
          }
          if (encryptedOk) {
            this.sessionKeys.set(id, keyInput);
          } else {
            this.sessionKeys.set(id, keyInput);
            await fs.promises.rm(credFile, { force: true });
          }
        } else {
          this.sessionKeys.set(id, keyInput);
          await fs.promises.rm(credFile, { force: true });
        }
      }
    }

    this.profiles.set(id, profile);
    await this.persistProfilesSerialized();
    return this.toPublicProfile(profile);
  }

  async getApiKey(profileId: string): Promise<string | undefined> {
    if (!SAFE_PROFILE_ID.test(profileId) || profileId === LOCAL_DETERMINISTIC_PROFILE_ID) return undefined;
    const cached = this.sessionKeys.get(profileId);
    if (cached) return cached;
    if (!this.canPersistCredentials() || !this.protector) return undefined;
    const file = this.credPath(profileId);
    try {
      const cipher = await fs.promises.readFile(file, 'utf8');
      const plain = await this.protector.decrypt(cipher);
      if (typeof plain === 'string' && plain) {
        this.sessionKeys.set(profileId, plain);
        return plain;
      }
    } catch {
      return undefined;
    }
    return undefined;
  }

  async deleteProfile(profileId: string): Promise<{ deleted: boolean }> {
    if (profileId === LOCAL_DETERMINISTIC_PROFILE_ID) return { deleted: false };
    if (typeof profileId !== 'string' || !SAFE_PROFILE_ID.test(profileId)) {
      throw new AppError('INVALID_ARGUMENT', '模型配置 ID 不合法');
    }
    const existed = this.profiles.delete(profileId);
    this.sessionKeys.delete(profileId);
    delete this.callsUsedMap[profileId];
    await fs.promises.rm(this.credPath(profileId), { force: true });
    await this.persistProfilesSerialized();
    await this.persistState();
    return { deleted: existed };
  }

  updateCallsUsed(profileId: string, callsUsed: number): void {
    this.callsUsedMap[profileId] = callsUsed;
    const p = this.profiles.get(profileId);
    if (p) p.callsUsed = callsUsed;
  }

  async setLastTest(profileId: string, lastTest: ModelProfile['lastTest']): Promise<void> {
    const p = this.profiles.get(profileId);
    if (p) {
      p.lastTest = lastTest;
      await this.persistProfilesSerialized();
    }
  }

  async setDisabled(disabled: boolean): Promise<void> {
    this.disabled = disabled;
    await this.persistState();
  }
}

export { testConnection } from './provider';
