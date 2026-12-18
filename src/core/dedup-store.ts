export interface DedupKey {
  pixelId: string;
  eventName: string;
  eventId: string;
}

export type DedupStatus = 'ACCEPTED' | 'DEDUP_DROPPED';

export interface DedupResult {
  status: DedupStatus;
  key: string;
  firstSeenAt: number;
  expiresAt: number;
}

export interface DedupStats {
  activeKeys: number;
  acceptedCount: number;
  droppedCount: number;
}

export interface DedupStore {
  checkAndMark(key: DedupKey, ttlSeconds?: number): Promise<DedupResult>;
  has(key: DedupKey): Promise<boolean>;
  clear(): Promise<void>;
  stats(): Promise<DedupStats>;
}

export function buildCompositeDedupKey(key: DedupKey): string {
  return `capi:dedup:${key.pixelId.trim()}:${key.eventName.trim()}:${key.eventId.trim()}`;
}

interface MemoryEntry {
  firstSeenAt: number;
  expiresAt: number;
}

export interface InMemoryDedupStoreOptions {
  defaultTtlSeconds?: number;
  maxEntries?: number;
  now?: () => number;
}

export class InMemoryDedupStore implements DedupStore {
  private readonly entries = new Map<string, MemoryEntry>();
  private readonly defaultTtlSeconds: number;
  private readonly maxEntries: number;
  private readonly now: () => number;
  private acceptedCount = 0;
  private droppedCount = 0;

  constructor(options: InMemoryDedupStoreOptions = {}) {
    this.defaultTtlSeconds = options.defaultTtlSeconds ?? 172_800; // 48h
    this.maxEntries = options.maxEntries ?? 50_000;
    this.now = options.now ?? (() => Date.now());
  }

  private pruneExpired(currentMs: number): void {
    for (const [k, entry] of this.entries.entries()) {
      if (entry.expiresAt <= currentMs) {
        this.entries.delete(k);
      }
    }
  }

  async checkAndMark(key: DedupKey, ttlSeconds?: number): Promise<DedupResult> {
    const currentMs = this.now();
    const compositeKey = buildCompositeDedupKey(key);
    const existing = this.entries.get(compositeKey);

    if (existing && existing.expiresAt > currentMs) {
      this.droppedCount += 1;
      return {
        status: 'DEDUP_DROPPED',
        key: compositeKey,
        firstSeenAt: existing.firstSeenAt,
        expiresAt: existing.expiresAt,
      };
    }

    const ttlMs = (ttlSeconds ?? this.defaultTtlSeconds) * 1000;
    const entry: MemoryEntry = {
      firstSeenAt: currentMs,
      expiresAt: currentMs + ttlMs,
    };

    if (this.entries.size >= this.maxEntries) {
      this.pruneExpired(currentMs);
    }
    while (this.entries.size >= this.maxEntries) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey === undefined) break;
      this.entries.delete(oldestKey);
    }

    this.entries.set(compositeKey, entry);
    this.acceptedCount += 1;

    return {
      status: 'ACCEPTED',
      key: compositeKey,
      firstSeenAt: entry.firstSeenAt,
      expiresAt: entry.expiresAt,
    };
  }

  async has(key: DedupKey): Promise<boolean> {
    const currentMs = this.now();
    const compositeKey = buildCompositeDedupKey(key);
    const existing = this.entries.get(compositeKey);
    if (!existing) return false;
    if (existing.expiresAt <= currentMs) {
      this.entries.delete(compositeKey);
      return false;
    }
    return true;
  }

  async clear(): Promise<void> {
    this.entries.clear();
    this.acceptedCount = 0;
    this.droppedCount = 0;
  }

  async stats(): Promise<DedupStats> {
    this.pruneExpired(this.now());
    return {
      activeKeys: this.entries.size,
      acceptedCount: this.acceptedCount,
      droppedCount: this.droppedCount,
    };
  }
}

export interface RedisLikeClient {
  set(key: string, value: string, exMode: 'EX', seconds: number, nxMode: 'NX'): Promise<string | null>;
  exists(key: string): Promise<number>;
}

/**
 * Pluggable Redis adapter using atomic SET ... EX ... NX for distributed deduplication.
 */
export class RedisDedupStore implements DedupStore {
  private acceptedCount = 0;
  private droppedCount = 0;

  constructor(
    private readonly client: RedisLikeClient,
    private readonly defaultTtlSeconds = 172_800,
    private readonly now: () => number = () => Date.now()
  ) {}

  async checkAndMark(key: DedupKey, ttlSeconds?: number): Promise<DedupResult> {
    const compositeKey = buildCompositeDedupKey(key);
    const ttl = ttlSeconds ?? this.defaultTtlSeconds;
    const currentMs = this.now();
    const expiresAt = currentMs + ttl * 1000;

    const result = await this.client.set(compositeKey, String(currentMs), 'EX', ttl, 'NX');
    if (result === null) {
      this.droppedCount += 1;
      return {
        status: 'DEDUP_DROPPED',
        key: compositeKey,
        firstSeenAt: currentMs,
        expiresAt,
      };
    }

    this.acceptedCount += 1;
    return {
      status: 'ACCEPTED',
      key: compositeKey,
      firstSeenAt: currentMs,
      expiresAt,
    };
  }

  async has(key: DedupKey): Promise<boolean> {
    const count = await this.client.exists(buildCompositeDedupKey(key));
    return count > 0;
  }

  async clear(): Promise<void> {
    this.acceptedCount = 0;
    this.droppedCount = 0;
  }

  async stats(): Promise<DedupStats> {
    return {
      activeKeys: -1,
      acceptedCount: this.acceptedCount,
      droppedCount: this.droppedCount,
    };
  }
}
