import { randomUUID } from 'node:crypto';

export interface DedupKey {
  pixelId: string;
  eventName: string;
  eventId: string;
}

export type DedupStatus = 'ACCEPTED' | 'DEDUP_DROPPED';
export type DedupState = 'PROCESSING' | 'SENT';
export type DedupLeaseStatus = 'LEASE_ACQUIRED' | 'DEDUP_DROPPED';

export interface DedupResult {
  status: DedupStatus;
  key: string;
  firstSeenAt: number;
  expiresAt: number;
}

export interface DedupLeaseResult {
  status: DedupLeaseStatus;
  state: DedupState;
  key: string;
  leaseToken?: string;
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
  acquireLease(key: DedupKey, leaseTtlSeconds?: number): Promise<DedupLeaseResult>;
  commitSent(key: DedupKey, leaseToken: string, sentTtlSeconds?: number): Promise<boolean>;
  releaseLease(key: DedupKey, leaseToken: string): Promise<boolean>;
  has(key: DedupKey): Promise<boolean>;
  clear(): Promise<void>;
  stats(): Promise<DedupStats>;
}

export function buildCompositeDedupKey(key: DedupKey): string {
  const p = key.pixelId.trim();
  const n = key.eventName.trim();
  const id = key.eventId.trim();
  return `capi:dedup:${p.length}:${p}:${n.length}:${n}:${id.length}:${id}`;
}

export class MultiReplicaInMemoryDedupError extends Error {
  constructor(signal: string) {
    super(
      `Refusing to start InMemoryDedupStore in multi-replica production (${signal}). Configure RedisDedupStore, PostgresUniqueDedupStore, or TieredDedupStore instead.`
    );
    this.name = 'MultiReplicaInMemoryDedupError';
  }
}

export function assertSingleReplicaEnvironment(
  env: NodeJS.ProcessEnv = process.env,
  allowUnsafeMultiReplica = false
): void {
  if (allowUnsafeMultiReplica || env.NODE_ENV !== 'production') {
    return;
  }

  const numericChecks: Array<[string, string | undefined]> = [
    ['REPLICA_COUNT', env.REPLICA_COUNT],
    ['WEB_CONCURRENCY', env.WEB_CONCURRENCY],
    ['PM2_INSTANCES', env.PM2_INSTANCES],
  ];

  for (const [name, raw] of numericChecks) {
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed > 1) {
      throw new MultiReplicaInMemoryDedupError(`${name}=${raw}`);
    }
  }

  if (env.KUBERNETES_SERVICE_HOST) {
    if (env.POD_ORDINAL !== undefined) {
      const ordinal = Number(env.POD_ORDINAL);
      if (Number.isFinite(ordinal) && ordinal > 0) {
        throw new MultiReplicaInMemoryDedupError(`KUBERNETES_POD_ORDINAL=${env.POD_ORDINAL}`);
      }
    } else if (env.REPLICA_COUNT !== '1') {
      throw new MultiReplicaInMemoryDedupError('KUBERNETES_SERVICE_HOST_WITHOUT_REPLICA_COUNT_1');
    }
  }
}

interface MemoryEntry {
  state: DedupState;
  leaseToken?: string;
  firstSeenAt: number;
  expiresAt: number;
}

export interface InMemoryDedupStoreOptions {
  defaultTtlSeconds?: number;
  defaultLeaseTtlSeconds?: number;
  maxEntries?: number;
  now?: () => number;
  allowUnsafeMultiReplica?: boolean;
  env?: NodeJS.ProcessEnv;
}

export class InMemoryDedupStore implements DedupStore {
  private readonly entries = new Map<string, MemoryEntry>();
  private readonly defaultTtlSeconds: number;
  private readonly defaultLeaseTtlSeconds: number;
  private readonly maxEntries: number;
  private readonly now: () => number;
  private acceptedCount = 0;
  private droppedCount = 0;

  constructor(options: InMemoryDedupStoreOptions = {}) {
    assertSingleReplicaEnvironment(options.env ?? process.env, options.allowUnsafeMultiReplica ?? false);
    this.defaultTtlSeconds = options.defaultTtlSeconds ?? 172_800; // 48h
    this.defaultLeaseTtlSeconds = options.defaultLeaseTtlSeconds ?? 30;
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

  private evictIfFull(currentMs: number): void {
    if (this.entries.size >= this.maxEntries) {
      this.pruneExpired(currentMs);
    }
    while (this.entries.size >= this.maxEntries) {
      const oldestKey = this.entries.keys().next().value;
      if (oldestKey === undefined) break;
      this.entries.delete(oldestKey);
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
      state: 'SENT',
      firstSeenAt: currentMs,
      expiresAt: currentMs + ttlMs,
    };

    this.evictIfFull(currentMs);
    this.entries.set(compositeKey, entry);
    this.acceptedCount += 1;

    return {
      status: 'ACCEPTED',
      key: compositeKey,
      firstSeenAt: entry.firstSeenAt,
      expiresAt: entry.expiresAt,
    };
  }

  async acquireLease(key: DedupKey, leaseTtlSeconds?: number): Promise<DedupLeaseResult> {
    const currentMs = this.now();
    const compositeKey = buildCompositeDedupKey(key);
    const existing = this.entries.get(compositeKey);

    if (existing && existing.expiresAt > currentMs) {
      this.droppedCount += 1;
      return {
        status: 'DEDUP_DROPPED',
        state: existing.state,
        key: compositeKey,
        firstSeenAt: existing.firstSeenAt,
        expiresAt: existing.expiresAt,
      };
    }

    const leaseMs = (leaseTtlSeconds ?? this.defaultLeaseTtlSeconds) * 1000;
    const leaseToken = randomUUID();
    const entry: MemoryEntry = {
      state: 'PROCESSING',
      leaseToken,
      firstSeenAt: currentMs,
      expiresAt: currentMs + leaseMs,
    };

    this.evictIfFull(currentMs);
    this.entries.set(compositeKey, entry);

    return {
      status: 'LEASE_ACQUIRED',
      state: 'PROCESSING',
      key: compositeKey,
      leaseToken,
      firstSeenAt: entry.firstSeenAt,
      expiresAt: entry.expiresAt,
    };
  }

  async commitSent(key: DedupKey, leaseToken: string, sentTtlSeconds?: number): Promise<boolean> {
    const currentMs = this.now();
    const compositeKey = buildCompositeDedupKey(key);
    const existing = this.entries.get(compositeKey);

    if (
      !existing ||
      existing.expiresAt <= currentMs ||
      existing.state !== 'PROCESSING' ||
      existing.leaseToken !== leaseToken
    ) {
      return false;
    }

    const ttlMs = (sentTtlSeconds ?? this.defaultTtlSeconds) * 1000;
    this.entries.set(compositeKey, {
      state: 'SENT',
      firstSeenAt: existing.firstSeenAt,
      expiresAt: currentMs + ttlMs,
    });
    this.acceptedCount += 1;
    return true;
  }

  async releaseLease(key: DedupKey, leaseToken: string): Promise<boolean> {
    const currentMs = this.now();
    const compositeKey = buildCompositeDedupKey(key);
    const existing = this.entries.get(compositeKey);

    if (
      !existing ||
      existing.expiresAt <= currentMs ||
      existing.state !== 'PROCESSING' ||
      existing.leaseToken !== leaseToken
    ) {
      return false;
    }

    this.entries.delete(compositeKey);
    return true;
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
  get?(key: string): Promise<string | null>;
  del?(key: string): Promise<number>;
  eval?(script: string, numKeys: number, ...args: string[]): Promise<unknown>;
}

interface RedisStoredPayload {
  state: DedupState;
  leaseToken?: string;
  firstSeenAt: number;
  expiresAt: number;
}

const LUA_COMMIT_SENT = `
local raw = redis.call("GET", KEYS[1])
if not raw then return 0 end
local ok, decoded = pcall(cjson.decode, raw)
if not ok or type(decoded) ~= "table" then return 0 end
if decoded.state ~= "PROCESSING" or decoded.leaseToken ~= ARGV[1] then return 0 end
local firstSeenAt = decoded.firstSeenAt or tonumber(ARGV[4])
local nextPayload = cjson.encode({
  state = "SENT",
  firstSeenAt = firstSeenAt,
  expiresAt = tonumber(ARGV[3])
})
redis.call("SET", KEYS[1], nextPayload, "EX", tonumber(ARGV[2]))
return 1
`;

const LUA_RELEASE_LEASE = `
local raw = redis.call("GET", KEYS[1])
if not raw then return 0 end
local ok, decoded = pcall(cjson.decode, raw)
if not ok or type(decoded) ~= "table" then return 0 end
if decoded.state ~= "PROCESSING" or decoded.leaseToken ~= ARGV[1] then return 0 end
return redis.call("DEL", KEYS[1])
`;

function sanitizeRedisTtl(ttl: number): number {
  if (!Number.isFinite(ttl)) {
    throw new Error('INVALID_REDIS_TTL');
  }
  return Math.max(1, Math.floor(ttl));
}

function parseRedisPayload(raw: string | null): RedisStoredPayload | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as Partial<RedisStoredPayload>;
    if (
      (parsed.state === 'PROCESSING' || parsed.state === 'SENT') &&
      typeof parsed.firstSeenAt === 'number' &&
      typeof parsed.expiresAt === 'number'
    ) {
      return {
        state: parsed.state,
        leaseToken: parsed.leaseToken,
        firstSeenAt: parsed.firstSeenAt,
        expiresAt: parsed.expiresAt,
      };
    }
  } catch {
    const numeric = Number(raw);
    if (Number.isFinite(numeric)) {
      return { state: 'SENT', firstSeenAt: numeric, expiresAt: numeric };
    }
  }
  return null;
}

/**
 * Pluggable Redis adapter using atomic SET ... EX ... NX and two-state lease transitions.
 */
export class RedisDedupStore implements DedupStore {
  private acceptedCount = 0;
  private droppedCount = 0;

  constructor(
    private readonly client: RedisLikeClient,
    private readonly defaultTtlSeconds = 172_800,
    private readonly now: () => number = () => Date.now(),
    private readonly defaultLeaseTtlSeconds = 30
  ) {}

  async checkAndMark(key: DedupKey, ttlSeconds?: number): Promise<DedupResult> {
    const compositeKey = buildCompositeDedupKey(key);
    const ttl = sanitizeRedisTtl(ttlSeconds ?? this.defaultTtlSeconds);
    const currentMs = this.now();
    const expiresAt = currentMs + ttl * 1000;
    const payload: RedisStoredPayload = {
      state: 'SENT',
      firstSeenAt: currentMs,
      expiresAt,
    };

    const result = await this.client.set(compositeKey, JSON.stringify(payload), 'EX', ttl, 'NX');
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

  async acquireLease(key: DedupKey, leaseTtlSeconds?: number): Promise<DedupLeaseResult> {
    const compositeKey = buildCompositeDedupKey(key);
    const ttl = sanitizeRedisTtl(leaseTtlSeconds ?? this.defaultLeaseTtlSeconds);
    const currentMs = this.now();
    const expiresAt = currentMs + ttl * 1000;
    const leaseToken = randomUUID();
    const payload: RedisStoredPayload = {
      state: 'PROCESSING',
      leaseToken,
      firstSeenAt: currentMs,
      expiresAt,
    };

    const result = await this.client.set(compositeKey, JSON.stringify(payload), 'EX', ttl, 'NX');
    if (result === null) {
      const existing = this.client.get ? parseRedisPayload(await this.client.get(compositeKey)) : null;
      this.droppedCount += 1;
      return {
        status: 'DEDUP_DROPPED',
        state: existing?.state ?? 'SENT',
        key: compositeKey,
        firstSeenAt: existing?.firstSeenAt ?? currentMs,
        expiresAt: existing?.expiresAt ?? expiresAt,
      };
    }

    return {
      status: 'LEASE_ACQUIRED',
      state: 'PROCESSING',
      key: compositeKey,
      leaseToken,
      firstSeenAt: currentMs,
      expiresAt,
    };
  }

  async commitSent(key: DedupKey, leaseToken: string, sentTtlSeconds?: number): Promise<boolean> {
    const compositeKey = buildCompositeDedupKey(key);
    const ttl = sanitizeRedisTtl(sentTtlSeconds ?? this.defaultTtlSeconds);
    const currentMs = this.now();
    const expiresAt = currentMs + ttl * 1000;

    if (this.client.eval) {
      const res = await this.client.eval(
        LUA_COMMIT_SENT,
        1,
        compositeKey,
        leaseToken,
        String(ttl),
        String(expiresAt),
        String(currentMs)
      );
      const committed = Number(res) === 1;
      if (committed) this.acceptedCount += 1;
      return committed;
    }

    if (!this.client.get || !this.client.del) {
      throw new Error('RedisLikeClient must implement eval or (get and del) for commitSent.');
    }

    const existing = parseRedisPayload(await this.client.get(compositeKey));
    if (!existing || existing.state !== 'PROCESSING' || existing.leaseToken !== leaseToken) {
      return false;
    }

    const nextPayload: RedisStoredPayload = {
      state: 'SENT',
      firstSeenAt: existing.firstSeenAt,
      expiresAt,
    };
    await this.client.del(compositeKey);
    const setRes = await this.client.set(compositeKey, JSON.stringify(nextPayload), 'EX', ttl, 'NX');
    if (setRes === null) return false;
    this.acceptedCount += 1;
    return true;
  }

  async releaseLease(key: DedupKey, leaseToken: string): Promise<boolean> {
    const compositeKey = buildCompositeDedupKey(key);

    if (this.client.eval) {
      const res = await this.client.eval(LUA_RELEASE_LEASE, 1, compositeKey, leaseToken);
      return Number(res) === 1;
    }

    if (!this.client.get || !this.client.del) {
      throw new Error('RedisLikeClient must implement eval or (get and del) for releaseLease.');
    }

    const existing = parseRedisPayload(await this.client.get(compositeKey));
    if (!existing || existing.state !== 'PROCESSING' || existing.leaseToken !== leaseToken) {
      return false;
    }

    const deleted = await this.client.del(compositeKey);
    return deleted > 0;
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

export interface SqlQueryExecutor {
  query<T = Record<string, unknown>>(
    sql: string,
    params?: unknown[]
  ): Promise<{ rows: T[]; rowCount?: number | null }>;
}

export const DEDUP_LEDGER_MIGRATION_SQL = `
CREATE TABLE IF NOT EXISTS capi_dedup_ledger (
  id BIGSERIAL PRIMARY KEY,
  pixel_id TEXT NOT NULL,
  event_name TEXT NOT NULL,
  event_id TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('PROCESSING', 'SENT')),
  lease_token TEXT,
  first_seen_at TIMESTAMPTZ NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  CONSTRAINT capi_dedup_ledger_unique_event UNIQUE (pixel_id, event_name, event_id)
);

CREATE INDEX IF NOT EXISTS idx_capi_dedup_ledger_expires_at
  ON capi_dedup_ledger (expires_at);
`.trim();

interface LedgerRow {
  state: DedupState;
  lease_token: string | null;
  first_seen_at: string | Date;
  expires_at: string | Date;
}

export class PostgresUniqueDedupStore implements DedupStore {
  private acceptedCount = 0;
  private droppedCount = 0;

  constructor(
    private readonly db: SqlQueryExecutor,
    private readonly defaultTtlSeconds = 172_800,
    private readonly defaultLeaseTtlSeconds = 30,
    private readonly now: () => number = () => Date.now()
  ) {}

  async checkAndMark(key: DedupKey, ttlSeconds?: number): Promise<DedupResult> {
    const compositeKey = buildCompositeDedupKey(key);
    const currentMs = this.now();
    const expiresMs = currentMs + (ttlSeconds ?? this.defaultTtlSeconds) * 1000;

    const sql = `
      INSERT INTO capi_dedup_ledger (pixel_id, event_name, event_id, state, lease_token, first_seen_at, expires_at)
      VALUES ($1, $2, $3, 'SENT', NULL, $4, $5)
      ON CONFLICT (pixel_id, event_name, event_id) DO UPDATE
        SET state = 'SENT',
            lease_token = NULL,
            first_seen_at = EXCLUDED.first_seen_at,
            expires_at = EXCLUDED.expires_at
        WHERE capi_dedup_ledger.expires_at <= $4
      RETURNING state, first_seen_at, expires_at
    `;

    const res = await this.db.query<LedgerRow>(sql, [
      key.pixelId.trim(),
      key.eventName.trim(),
      key.eventId.trim(),
      new Date(currentMs).toISOString(),
      new Date(expiresMs).toISOString(),
    ]);

    if (res.rows.length === 0) {
      this.droppedCount += 1;
      return {
        status: 'DEDUP_DROPPED',
        key: compositeKey,
        firstSeenAt: currentMs,
        expiresAt: expiresMs,
      };
    }

    this.acceptedCount += 1;
    return {
      status: 'ACCEPTED',
      key: compositeKey,
      firstSeenAt: currentMs,
      expiresAt: expiresMs,
    };
  }

  async acquireLease(key: DedupKey, leaseTtlSeconds?: number): Promise<DedupLeaseResult> {
    const compositeKey = buildCompositeDedupKey(key);
    const currentMs = this.now();
    const expiresMs = currentMs + (leaseTtlSeconds ?? this.defaultLeaseTtlSeconds) * 1000;
    const leaseToken = randomUUID();

    const sql = `
      INSERT INTO capi_dedup_ledger (pixel_id, event_name, event_id, state, lease_token, first_seen_at, expires_at)
      VALUES ($1, $2, $3, 'PROCESSING', $4, $5, $6)
      ON CONFLICT (pixel_id, event_name, event_id) DO UPDATE
        SET state = 'PROCESSING',
            lease_token = EXCLUDED.lease_token,
            first_seen_at = EXCLUDED.first_seen_at,
            expires_at = EXCLUDED.expires_at
        WHERE capi_dedup_ledger.expires_at <= $5
      RETURNING state, lease_token, first_seen_at, expires_at
    `;

    const res = await this.db.query<LedgerRow>(sql, [
      key.pixelId.trim(),
      key.eventName.trim(),
      key.eventId.trim(),
      leaseToken,
      new Date(currentMs).toISOString(),
      new Date(expiresMs).toISOString(),
    ]);

    if (res.rows.length === 0) {
      this.droppedCount += 1;
      const existingRes = await this.db.query<LedgerRow>(
        `SELECT state, first_seen_at, expires_at FROM capi_dedup_ledger WHERE pixel_id = $1 AND event_name = $2 AND event_id = $3 LIMIT 1`,
        [key.pixelId.trim(), key.eventName.trim(), key.eventId.trim()]
      );
      const existingRow = existingRes.rows[0];
      return {
        status: 'DEDUP_DROPPED',
        state: existingRow?.state ?? 'SENT',
        key: compositeKey,
        firstSeenAt: existingRow ? new Date(existingRow.first_seen_at).getTime() : currentMs,
        expiresAt: existingRow ? new Date(existingRow.expires_at).getTime() : expiresMs,
      };
    }

    return {
      status: 'LEASE_ACQUIRED',
      state: 'PROCESSING',
      key: compositeKey,
      leaseToken,
      firstSeenAt: currentMs,
      expiresAt: expiresMs,
    };
  }

  async commitSent(key: DedupKey, leaseToken: string, sentTtlSeconds?: number): Promise<boolean> {
    const currentMs = this.now();
    const expiresMs = currentMs + (sentTtlSeconds ?? this.defaultTtlSeconds) * 1000;

    const sql = `
      UPDATE capi_dedup_ledger
      SET state = 'SENT',
          lease_token = NULL,
          expires_at = $5
      WHERE pixel_id = $1
        AND event_name = $2
        AND event_id = $3
        AND state = 'PROCESSING'
        AND lease_token = $4
        AND expires_at > $6
      RETURNING state
    `;

    const res = await this.db.query<LedgerRow>(sql, [
      key.pixelId.trim(),
      key.eventName.trim(),
      key.eventId.trim(),
      leaseToken,
      new Date(expiresMs).toISOString(),
      new Date(currentMs).toISOString(),
    ]);

    const committed = res.rows.length > 0;
    if (committed) this.acceptedCount += 1;
    return committed;
  }

  async releaseLease(key: DedupKey, leaseToken: string): Promise<boolean> {
    const sql = `
      DELETE FROM capi_dedup_ledger
      WHERE pixel_id = $1
        AND event_name = $2
        AND event_id = $3
        AND state = 'PROCESSING'
        AND lease_token = $4
      RETURNING state
    `;

    const res = await this.db.query<LedgerRow>(sql, [
      key.pixelId.trim(),
      key.eventName.trim(),
      key.eventId.trim(),
      leaseToken,
    ]);
    return res.rows.length > 0;
  }

  async has(key: DedupKey): Promise<boolean> {
    const res = await this.db.query<{ found: number }>(
      `SELECT 1 AS found FROM capi_dedup_ledger WHERE pixel_id = $1 AND event_name = $2 AND event_id = $3 AND expires_at > $4 LIMIT 1`,
      [key.pixelId.trim(), key.eventName.trim(), key.eventId.trim(), new Date(this.now()).toISOString()]
    );
    return res.rows.length > 0;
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

export interface TieredDedupStoreOptions {
  fastPath: DedupStore;
  durableStore: DedupStore;
  durableEvents?: string[];
  now?: () => number;
}

export class TieredDedupStore implements DedupStore {
  private readonly fastPath: DedupStore;
  private readonly durableStore: DedupStore;
  private readonly durableEvents: Set<string> | null;
  private readonly now: () => number;
  private readonly tokenMap = new Map<
    string,
    { fastToken?: string; durableToken?: string; expiresAt: number }
  >();

  constructor(options: TieredDedupStoreOptions) {
    this.fastPath = options.fastPath;
    this.durableStore = options.durableStore;
    this.durableEvents = options.durableEvents
      ? new Set(options.durableEvents.map((e) => e.trim().toLowerCase()))
      : null;
    this.now = options.now ?? (() => Date.now());
  }

  private pruneExpiredTokens(currentMs: number): void {
    if (this.tokenMap.size <= 1_000) return;
    for (const [token, entry] of this.tokenMap) {
      if (entry.expiresAt <= currentMs) {
        this.tokenMap.delete(token);
      }
    }
  }

  private requiresDurable(eventName: string): boolean {
    if (!this.durableEvents) return true;
    return this.durableEvents.has(eventName.trim().toLowerCase());
  }

  async checkAndMark(key: DedupKey, ttlSeconds?: number): Promise<DedupResult> {
    if (!this.requiresDurable(key.eventName)) {
      return this.fastPath.checkAndMark(key, ttlSeconds);
    }

    const fast = await this.fastPath.checkAndMark(key, ttlSeconds);
    if (fast.status === 'DEDUP_DROPPED') {
      return fast;
    }

    return this.durableStore.checkAndMark(key, ttlSeconds);
  }

  async acquireLease(key: DedupKey, leaseTtlSeconds?: number): Promise<DedupLeaseResult> {
    const currentMs = this.now();
    this.pruneExpiredTokens(currentMs);

    const fast = await this.fastPath.acquireLease(key, leaseTtlSeconds);
    if (fast.status === 'DEDUP_DROPPED') {
      return fast;
    }

    if (!this.requiresDurable(key.eventName)) {
      const token = fast.leaseToken ?? randomUUID();
      this.tokenMap.set(token, { fastToken: fast.leaseToken, expiresAt: fast.expiresAt });
      return { ...fast, leaseToken: token };
    }

    let durable: DedupLeaseResult;
    try {
      durable = await this.durableStore.acquireLease(key, leaseTtlSeconds);
    } catch (err) {
      if (fast.leaseToken) {
        await this.fastPath.releaseLease(key, fast.leaseToken).catch(() => {});
      }
      throw err;
    }

    if (durable.status === 'DEDUP_DROPPED') {
      if (fast.leaseToken) {
        if (durable.state === 'SENT') {
          const remainingTtlSeconds = Math.max(1, Math.floor((durable.expiresAt - currentMs) / 1000));
          await this.fastPath.commitSent(key, fast.leaseToken, remainingTtlSeconds);
        } else {
          await this.fastPath.releaseLease(key, fast.leaseToken);
        }
      }
      return durable;
    }

    const compositeToken = randomUUID();
    this.tokenMap.set(compositeToken, {
      fastToken: fast.leaseToken,
      durableToken: durable.leaseToken,
      expiresAt: durable.expiresAt,
    });
    return { ...durable, leaseToken: compositeToken };
  }

  async commitSent(key: DedupKey, leaseToken: string, sentTtlSeconds?: number): Promise<boolean> {
    const tokens = this.tokenMap.get(leaseToken);
    if (!tokens) return false;
    this.tokenMap.delete(leaseToken);

    if (tokens.durableToken) {
      const okDurable = await this.durableStore.commitSent(key, tokens.durableToken, sentTtlSeconds);
      if (!okDurable) {
        if (tokens.fastToken) {
          await this.fastPath.releaseLease(key, tokens.fastToken);
        }
        return false;
      }
    }

    if (tokens.fastToken) {
      await this.fastPath.commitSent(key, tokens.fastToken, sentTtlSeconds);
    }
    return true;
  }

  async releaseLease(key: DedupKey, leaseToken: string): Promise<boolean> {
    const tokens = this.tokenMap.get(leaseToken);
    if (!tokens) return false;
    this.tokenMap.delete(leaseToken);

    const fastReleased = tokens.fastToken
      ? await this.fastPath.releaseLease(key, tokens.fastToken)
      : false;
    const durableReleased = tokens.durableToken
      ? await this.durableStore.releaseLease(key, tokens.durableToken)
      : false;
    return fastReleased || durableReleased;
  }

  async has(key: DedupKey): Promise<boolean> {
    if (await this.fastPath.has(key)) return true;
    if (!this.requiresDurable(key.eventName)) return false;
    return this.durableStore.has(key);
  }

  async clear(): Promise<void> {
    this.tokenMap.clear();
    await this.fastPath.clear();
    await this.durableStore.clear();
  }

  async stats(): Promise<DedupStats> {
    return this.durableStore.stats();
  }
}
