import { describe, expect, it } from 'vitest';
import {
  InMemoryDedupStore,
  MultiReplicaInMemoryDedupError,
  PostgresUniqueDedupStore,
  RedisDedupStore,
  TieredDedupStore,
  type RedisLikeClient,
  type SqlQueryExecutor,
} from '../src/core/dedup-store.js';
import {
  computeOrderEvidenceHash,
  verifyOrderEvidenceHash,
} from '../src/core/order-evidence.js';

describe('Idempotent Deduplication Store', () => {
  it('accepts the first event and drops duplicates for the same (pixelId, eventName, eventId)', async () => {
    let clock = 1_700_000_000_000;
    const store = new InMemoryDedupStore({ defaultTtlSeconds: 60, now: () => clock });

    const first = await store.checkAndMark({
      pixelId: '123456789',
      eventName: 'Purchase',
      eventId: 'evt_001',
    });
    expect(first.status).toBe('ACCEPTED');

    const duplicate = await store.checkAndMark({
      pixelId: '123456789',
      eventName: 'Purchase',
      eventId: 'evt_001',
    });
    expect(duplicate.status).toBe('DEDUP_DROPPED');

    const stats = await store.stats();
    expect(stats.acceptedCount).toBe(1);
    expect(stats.droppedCount).toBe(1);
    expect(stats.activeKeys).toBe(1);
  });

  it('keeps distinct eventName or pixelId isolated for the same eventId', async () => {
    const store = new InMemoryDedupStore();

    const a = await store.checkAndMark({
      pixelId: 'pixel_a',
      eventName: 'Lead',
      eventId: 'shared_id',
    });
    const b = await store.checkAndMark({
      pixelId: 'pixel_a',
      eventName: 'Purchase',
      eventId: 'shared_id',
    });
    const c = await store.checkAndMark({
      pixelId: 'pixel_b',
      eventName: 'Lead',
      eventId: 'shared_id',
    });

    expect(a.status).toBe('ACCEPTED');
    expect(b.status).toBe('ACCEPTED');
    expect(c.status).toBe('ACCEPTED');
  });

  it('expires deduplication keys after TTL elapses', async () => {
    let clock = 1_700_000_000_000;
    const store = new InMemoryDedupStore({ defaultTtlSeconds: 30, now: () => clock });

    const key = { pixelId: 'px1', eventName: 'Lead', eventId: 'evt_ttl' };
    expect((await store.checkAndMark(key)).status).toBe('ACCEPTED');
    expect(await store.has(key)).toBe(true);

    clock += 31_000;
    expect(await store.has(key)).toBe(false);
    expect((await store.checkAndMark(key)).status).toBe('ACCEPTED');
  });

  it('supports pluggable RedisLikeClient adapter using atomic SET EX NX', async () => {
    const backing = new Map<string, string>();
    const fakeRedis: RedisLikeClient = {
      async set(key, value, _ex, _ttl, _nx) {
        if (backing.has(key)) return null;
        backing.set(key, value);
        return 'OK';
      },
      async exists(key) {
        return backing.has(key) ? 1 : 0;
      },
    };

    const redisStore = new RedisDedupStore(fakeRedis, 3600);
    const key = { pixelId: 'px_redis', eventName: 'Purchase', eventId: 'ord_99' };

    expect((await redisStore.checkAndMark(key)).status).toBe('ACCEPTED');
    expect((await redisStore.checkAndMark(key)).status).toBe('DEDUP_DROPPED');
    expect(await redisStore.has(key)).toBe(true);
  });

  it('enforces maxEntries FIFO eviction to prevent unbounded memory growth', async () => {
    const store = new InMemoryDedupStore({ defaultTtlSeconds: 3600, maxEntries: 3 });

    await store.checkAndMark({ pixelId: 'p', eventName: 'Lead', eventId: '1' });
    await store.checkAndMark({ pixelId: 'p', eventName: 'Lead', eventId: '2' });
    await store.checkAndMark({ pixelId: 'p', eventName: 'Lead', eventId: '3' });
    await store.checkAndMark({ pixelId: 'p', eventName: 'Lead', eventId: '4' });

    const stats = await store.stats();
    expect(stats.activeKeys).toBe(3);
    expect(await store.has({ pixelId: 'p', eventName: 'Lead', eventId: '1' })).toBe(false);
    expect(await store.has({ pixelId: 'p', eventName: 'Lead', eventId: '4' })).toBe(true);
  });

  it('supports two-state PROCESSING -> SENT leases and fencing token protection', async () => {
    let clock = 1_700_000_000_000;
    const store = new InMemoryDedupStore({
      defaultTtlSeconds: 172_800,
      defaultLeaseTtlSeconds: 30,
      now: () => clock,
    });
    const key = { pixelId: 'px_lease', eventName: 'Purchase', eventId: 'ord_500' };

    const lease1 = await store.acquireLease(key);
    expect(lease1.status).toBe('LEASE_ACQUIRED');
    expect(lease1.state).toBe('PROCESSING');
    expect(lease1.leaseToken).toBeTruthy();

    // Concurrent request while PROCESSING is dropped without waiting 48h
    const concurrent = await store.acquireLease(key);
    expect(concurrent.status).toBe('DEDUP_DROPPED');
    expect(concurrent.state).toBe('PROCESSING');

    // Transient failure releases lease so retry can proceed
    expect(await store.releaseLease(key, 'wrong-token')).toBe(false);
    expect(await store.releaseLease(key, lease1.leaseToken!)).toBe(true);

    // Retry acquires a fresh lease, then commits to SENT (48h)
    const lease2 = await store.acquireLease(key);
    expect(lease2.status).toBe('LEASE_ACQUIRED');
    expect(await store.commitSent(key, lease1.leaseToken!)).toBe(false);
    expect(await store.commitSent(key, lease2.leaseToken!)).toBe(true);

    // After SENT commit, duplicates are dropped and releaseLease cannot undo SENT
    expect(await store.releaseLease(key, lease2.leaseToken!)).toBe(false);
    const afterCommit = await store.acquireLease(key);
    expect(afterCommit.status).toBe('DEDUP_DROPPED');
    expect(afterCommit.state).toBe('SENT');
  });

  it('fails loud when InMemoryDedupStore is initialized in multi-replica production', () => {
    expect(
      () =>
        new InMemoryDedupStore({
          env: { NODE_ENV: 'production', REPLICA_COUNT: '2' },
        })
    ).toThrow(MultiReplicaInMemoryDedupError);

    expect(
      () =>
        new InMemoryDedupStore({
          env: { NODE_ENV: 'production', REPLICA_COUNT: '2' },
          allowUnsafeMultiReplica: true,
        })
    ).not.toThrow();
  });

  it('preserves Purchase dedup across fast-path wipe via PostgresUniqueDedupStore + TieredDedupStore', async () => {
    let clock = 1_700_000_000_000;
    const rows = new Map<
      string,
      {
        pixel_id: string;
        event_name: string;
        event_id: string;
        state: 'PROCESSING' | 'SENT';
        lease_token: string | null;
        first_seen_at: string;
        expires_at: string;
      }
    >();

    const mockDb: SqlQueryExecutor = {
      async query(sql, params = []) {
        const k = `${params[0]}:${params[1]}:${params[2]}`;
        if (sql.includes('INSERT INTO capi_dedup_ledger') && sql.includes("'PROCESSING'")) {
          const existing = rows.get(k);
          const nowIso = String(params[4]);
          if (existing && existing.expires_at > nowIso) {
            return { rows: [] };
          }
          const rec = {
            pixel_id: String(params[0]),
            event_name: String(params[1]),
            event_id: String(params[2]),
            state: 'PROCESSING' as const,
            lease_token: String(params[3]),
            first_seen_at: nowIso,
            expires_at: String(params[5]),
          };
          rows.set(k, rec);
          return { rows: [rec as never] };
        }
        if (sql.includes('UPDATE capi_dedup_ledger')) {
          const existing = rows.get(k);
          if (
            !existing ||
            existing.state !== 'PROCESSING' ||
            existing.lease_token !== params[3] ||
            existing.expires_at <= String(params[5])
          ) {
            return { rows: [] };
          }
          existing.state = 'SENT';
          existing.lease_token = null;
          existing.expires_at = String(params[4]);
          return { rows: [existing as never] };
        }
        if (sql.includes('DELETE FROM capi_dedup_ledger')) {
          const existing = rows.get(k);
          if (!existing || existing.state !== 'PROCESSING' || existing.lease_token !== params[3]) {
            return { rows: [] };
          }
          rows.delete(k);
          return { rows: [existing as never] };
        }
        if (sql.includes('SELECT 1 AS found')) {
          const existing = rows.get(k);
          if (existing && existing.expires_at > String(params[3])) {
            return { rows: [{ found: 1 } as never] };
          }
          return { rows: [] };
        }
        return { rows: [] };
      },
    };

    const fastPath = new InMemoryDedupStore({ now: () => clock });
    const durableStore = new PostgresUniqueDedupStore(mockDb, 172_800, 30, () => clock);
    const tiered = new TieredDedupStore({
      fastPath,
      durableStore,
      durableEvents: ['Purchase'],
    });

    const purchaseKey = { pixelId: 'px1', eventName: 'Purchase', eventId: 'ord_durable_1' };
    const lease = await tiered.acquireLease(purchaseKey);
    expect(lease.status).toBe('LEASE_ACQUIRED');
    expect(await tiered.commitSent(purchaseKey, lease.leaseToken!)).toBe(true);

    // Simulate Redis / fast-path eviction
    await fastPath.clear();
    expect(await tiered.has(purchaseKey)).toBe(true);
    const replay = await tiered.acquireLease(purchaseKey);
    expect(replay.status).toBe('DEDUP_DROPPED');
  });

  it('computes deterministic SHA-256 order evidence hashes independent of key ordering', () => {
    const hashA = computeOrderEvidenceHash({
      orderId: 'ORD-1001',
      currency: 'brl',
      value: 299.9,
      termsVersion: 'v2026-12',
      items: [{ id: 'SKU-1', quantity: 2, itemPrice: 149.95 }],
    });
    const hashB = computeOrderEvidenceHash({
      items: [{ itemPrice: 149.95, id: 'SKU-1', quantity: 2 }],
      value: 299.9,
      currency: 'BRL',
      orderId: 'ORD-1001',
      termsVersion: 'v2026-12',
    });

    expect(hashA).toBe(hashB);
    expect(
      verifyOrderEvidenceHash(
        {
          orderId: 'ORD-1001',
          currency: 'BRL',
          value: 299.9,
          termsVersion: 'v2026-12',
          items: [{ id: 'SKU-1', quantity: 2, itemPrice: 149.95 }],
        },
        hashA
      )
    ).toBe(true);
  });
});
