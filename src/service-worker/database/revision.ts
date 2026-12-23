import crypto from 'node:crypto';
// Pure canonical serialization helper shared with format/job fingerprinting.

interface CacheEntry { revision: number; expiresAt: number; value: unknown }

/** Rebuildable query cache keyed by dataRevision; revision changes always miss and recompute. */
export class RevisionQueryCache {
  private map = new Map<string, CacheEntry>();
  constructor(private readonly maxEntries = 500, private readonly ttlMs = 60_000) {}

  private key(scope: string, params: unknown): string {
    return crypto.createHash('sha1').update(scope + '\n' + stableStringify(params)).digest('hex');
  }

  get<T>(scope: string, params: unknown, currentRevision: number): T | undefined {
    const k = this.key(scope, params);
    const entry = this.map.get(k);
    if (!entry) return undefined;
    if (entry.revision !== currentRevision || entry.expiresAt < Date.now()) {
      this.map.delete(k);
      return undefined;
    }
    this.map.delete(k);
    this.map.set(k, entry);
    return entry.value as T;
  }

  set<T>(scope: string, params: unknown, currentRevision: number, value: T): void {
    const k = this.key(scope, params);
    this.map.set(k, { revision: currentRevision, expiresAt: Date.now() + this.ttlMs, value });
    while (this.map.size > this.maxEntries) {
      const oldest = this.map.keys().next().value;
      if (!oldest) break;
      this.map.delete(oldest);
    }
  }

  clear(): void { this.map.clear(); }
  get size(): number { return this.map.size; }
}

export function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + value.map(stableStringify).join(',') + ']';
  const obj = value as Record<string, unknown>;
  return '{' + Object.keys(obj).sort().map((k) => JSON.stringify(k) + ':' + stableStringify(obj[k])).join(',') + '}';
}
