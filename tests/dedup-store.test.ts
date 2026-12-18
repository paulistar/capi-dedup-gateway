import { describe, expect, it } from 'vitest';
import {
  InMemoryDedupStore,
  RedisDedupStore,
  type RedisLikeClient,
} from '../src/core/dedup-store.js';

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
});
