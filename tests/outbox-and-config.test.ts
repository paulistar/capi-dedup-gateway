import { describe, expect, it } from 'vitest';
import {
  computeExponentialBackoffMs,
  createMetaGraphCapiDispatcher,
  drainOutboxBatch,
  InMemoryDedupStore,
  InMemoryTransactionalOutbox,
  parseGatewayConfig,
  PostgresTransactionalOutbox,
  PostgresUniqueDedupStore,
  TieredDedupStore,
  type SqlQueryExecutor,
} from '../src/index.js';

describe('Transactional Outbox, Config & Tiered Backfill', () => {
  it('retries transient 503 with exponential backoff and succeeds on subsequent drain', async () => {
    let clock = 1_700_000_000_000;
    const outbox = new InMemoryTransactionalOutbox(() => clock);

    const enqueued = await outbox.enqueue({
      pixelId: 'px_outbox',
      eventName: 'Purchase',
      eventId: 'ord_outbox_1',
      payload: { pixelId: 'px_outbox', eventName: 'Purchase', eventId: 'ord_outbox_1' },
    });
    expect(enqueued.enqueued).toBe(true);
    expect((await outbox.enqueue({
      pixelId: 'px_outbox',
      eventName: 'Purchase',
      eventId: 'ord_outbox_1',
      payload: {},
    })).enqueued).toBe(false);

    let attempt = 0;
    const summary1 = await drainOutboxBatch(outbox, async () => {
      attempt += 1;
      return { ok: false, status: 503, retryable: true };
    });
    expect(summary1.retried).toBe(1);

    // Before backoff elapses, claimBatch returns empty
    expect(await outbox.claimBatch()).toHaveLength(0);

    clock += computeExponentialBackoffMs(1) + 10;
    const summary2 = await drainOutboxBatch(outbox, async () => {
      attempt += 1;
      return { ok: true, status: 200 };
    });
    expect(summary2.sent).toBe(1);
    expect(attempt).toBe(2);
    const rec = await outbox.getRecord(enqueued.record!.id);
    expect(rec?.status).toBe('SENT');
  });

  it('moves permanent 400 errors immediately to DEAD_LETTER', async () => {
    const outbox = new InMemoryTransactionalOutbox();
    const enqueued = await outbox.enqueue({
      pixelId: 'px_err',
      eventName: 'Purchase',
      eventId: 'ord_bad_400',
      payload: { pixelId: 'px_err' },
    });

    const summary = await drainOutboxBatch(outbox, async () => ({
      ok: false,
      status: 400,
      retryable: false,
    }));
    expect(summary.deadLettered).toBe(1);
    const rec = await outbox.getRecord(enqueued.record!.id);
    expect(rec?.status).toBe('DEAD_LETTER');
  });

  it('executes PostgresTransactionalOutbox SQL statements cleanly', async () => {
    const queries: string[] = [];
    const mockDb: SqlQueryExecutor = {
      async query(sql) {
        queries.push(sql);
        if (sql.includes('INSERT INTO capi_outbox')) {
          return {
            rows: [
              {
                id: 1,
                pixel_id: 'px1',
                event_name: 'Purchase',
                event_id: 'e1',
                payload: { ok: true },
                status: 'PENDING',
                attempts: 0,
                next_attempt_at: new Date(1_700_000_000_000).toISOString(),
                last_error: null,
                created_at: new Date(1_700_000_000_000).toISOString(),
                sent_at: null,
              } as never,
            ],
          };
        }
        return { rows: [] };
      },
    };

    const pgOutbox = new PostgresTransactionalOutbox(mockDb, () => 1_700_000_000_000);
    const res = await pgOutbox.enqueue({
      pixelId: 'px1',
      eventName: 'Purchase',
      eventId: 'e1',
      payload: { ok: true },
    });
    expect(res.enqueued).toBe(true);
    await pgOutbox.claimBatch(10);
    expect(queries.some((q) => q.includes('FOR UPDATE SKIP LOCKED'))).toBe(true);
  });

  it('rehydrates fastPath cache in TieredDedupStore after cache eviction', async () => {
    let clock = 1_700_000_000_000;
    const rows = new Map<string, { state: 'PROCESSING' | 'SENT'; lease_token: string | null; first_seen_at: string; expires_at: string }>();
    const mockDb: SqlQueryExecutor = {
      async query(sql, params = []) {
        const k = `${params[0]}:${params[1]}:${params[2]}`;
        if (sql.includes('INSERT INTO capi_dedup_ledger') && sql.includes("'PROCESSING'")) {
          const ex = rows.get(k);
          if (ex && ex.expires_at > String(params[4])) return { rows: [] };
          const rec = { state: 'PROCESSING' as const, lease_token: String(params[3]), first_seen_at: String(params[4]), expires_at: String(params[5]) };
          rows.set(k, rec);
          return { rows: [rec as never] };
        }
        if (sql.includes('UPDATE capi_dedup_ledger')) {
          const ex = rows.get(k);
          if (!ex || ex.state !== 'PROCESSING' || ex.lease_token !== params[3]) return { rows: [] };
          ex.state = 'SENT';
          ex.lease_token = null;
          ex.expires_at = String(params[4]);
          return { rows: [ex as never] };
        }
        if (sql.includes('SELECT 1 AS found')) {
          const ex = rows.get(k);
          return ex && ex.expires_at > String(params[3]) ? { rows: [{ found: 1 } as never] } : { rows: [] };
        }
        return { rows: [] };
      },
    };

    const fastPath = new InMemoryDedupStore({ now: () => clock });
    const durableStore = new PostgresUniqueDedupStore(mockDb, 172_800, 30, () => clock);
    const tiered = new TieredDedupStore({ fastPath, durableStore, durableEvents: ['Purchase'] });
    const key = { pixelId: 'px1', eventName: 'Purchase', eventId: 'ord_rehydrate' };

    const lease = await tiered.acquireLease(key);
    expect(await tiered.commitSent(key, lease.leaseToken!)).toBe(true);

    // Wipe fastPath cache: durableStore blocks replay via acquireLease and safely backfills fastPath with remaining TTL
    await fastPath.clear();
    expect(await fastPath.has(key)).toBe(false);
    const replay = await tiered.acquireLease(key);
    expect(replay.status).toBe('DEDUP_DROPPED');
    expect(await fastPath.has(key)).toBe(true);
  });

  it('reclaims stale PROCESSING outbox records after visibility lease expires', async () => {
    let clock = 1_700_000_000_000;
    const outbox = new InMemoryTransactionalOutbox(() => clock);
    await outbox.enqueue({
      pixelId: 'px_crash',
      eventName: 'Purchase',
      eventId: 'ord_crash_1',
      payload: { pixelId: 'px_crash' },
    });

    const firstClaim = await outbox.claimBatch(10, 30_000);
    expect(firstClaim).toHaveLength(1);
    expect(await outbox.claimBatch(10, 30_000)).toHaveLength(0);

    // Simulate worker crash; after 30s visibility lease expires, another worker reclaims it
    clock += 31_000;
    const reclaimed = await outbox.claimBatch(10, 30_000);
    expect(reclaimed).toHaveLength(1);
    expect(reclaimed[0].attempts).toBe(2);
  });

  it('validates typed gateway config and builds Meta Graph API dispatcher', async () => {
    expect(() => parseGatewayConfig({ NODE_ENV: 'production', HMAC_SECRET: 'short' })).toThrow(
      /HMAC_SECRET/
    );

    const cfg = parseGatewayConfig({
      NODE_ENV: 'production',
      HMAC_SECRET: 'a'.repeat(32),
      ALLOWED_ORIGINS: 'https://a.example.com, https://b.example.com',
      META_CAPI_ACCESS_TOKEN: 'meta_tok_test',
    });
    expect(cfg.allowedWebOrigins).toEqual(['https://a.example.com', 'https://b.example.com']);
    expect(cfg.dedupLeaseTtlSeconds).toBe(30);

    let capturedUrl = '';
    let capturedAuth = '';
    const dispatcher = createMetaGraphCapiDispatcher({
      accessToken: 'meta_tok_test',
      fetchFn: async (input, init) => {
        capturedUrl = String(input);
        capturedAuth = String((init?.headers as Record<string, string>)?.Authorization ?? '');
        return new Response(JSON.stringify({ events_received: 1 }), { status: 200 });
      },
    });
    const dispatchRes = await dispatcher({
      pixelId: '12345',
      eventName: 'Purchase',
      eventTime: 1_700_000_000,
      eventId: 'evt_1',
      actionSource: 'website',
      userData: {},
      customData: {},
    });
    expect(dispatchRes.ok).toBe(true);
    expect(capturedUrl).toBe('https://graph.facebook.com/v24.0/12345/events');
    expect(capturedAuth).toBe('Bearer meta_tok_test');
  });
});
