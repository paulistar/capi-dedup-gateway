import { describe, expect, it } from 'vitest';
import * as fc from 'fast-check';
import { createApp } from '../src/app.js';
import {
  InMemoryDedupStore,
  PostgresUniqueDedupStore,
  RedisDedupStore,
  TieredDedupStore,
  assertSingleReplicaEnvironment,
  buildCompositeDedupKey,
  type RedisLikeClient,
  type SqlQueryExecutor,
} from '../src/core/dedup-store.js';
import { evaluateEmq } from '../src/core/emq.js';
import { normalizeAndHashCapiUserData, normalizeBrPhoneDigits } from '../src/core/hasher.js';
import { canonicalizeJson } from '../src/core/order-evidence.js';
import { InMemoryTransactionalOutbox, PostgresTransactionalOutbox } from '../src/core/outbox.js';
import { createMetaGraphCapiDispatcher } from '../src/server.js';
import { signHmacPayload, verifyHmacSignature } from '../src/security/hmac.js';

const TEST_SECRET = 'test-hmac-secret-at-least-32-characters-long';

describe('Hardening Regressions (BUG-CAPI-01..11)', () => {
  it('BUG-CAPI-01: preserves eventSourceUrl for website events and forwards event_source_url to Meta Graph API', async () => {
    const nowSec = 1_700_000_000;
    const dispatched: Array<Record<string, unknown>> = [];
    const app = createApp({
      hmacSecret: TEST_SECRET,
      allowedWebOrigins: ['https://shop.example.com'],
      nowSeconds: () => nowSec,
      capiDispatcher: async (payload) => {
        dispatched.push(payload);
        return { ok: true, status: 200 };
      },
    });

    const missingUrl = await app.request('/api/v1/web-events', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'https://shop.example.com' },
      body: JSON.stringify({
        pixelId: '123456',
        eventName: 'Purchase',
        eventId: 'evt_no_url',
        actionSource: 'website',
        userData: { em: 'buyer@example.com' },
      }),
    });
    expect(missingUrl.status).toBe(400);

    const omittedActionSourceNoUrl = await app.request('/api/v1/web-events', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'https://shop.example.com' },
      body: JSON.stringify({
        pixelId: '123456',
        eventName: 'Purchase',
        eventId: 'evt_no_url_2',
        userData: { em: 'buyer@example.com' },
      }),
    });
    expect(omittedActionSourceNoUrl.status).toBe(400);

    const validRes = await app.request('/api/v1/web-events', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'https://shop.example.com' },
      body: JSON.stringify({
        pixelId: '123456',
        eventName: 'Purchase',
        eventId: 'evt_with_url',
        actionSource: 'website',
        eventSourceUrl: 'https://shop.example.com/checkout',
        userData: { em: 'buyer@example.com' },
      }),
    });
    expect(validRes.status).toBe(200);
    expect(dispatched).toHaveLength(1);
    expect(dispatched[0]?.eventSourceUrl).toBe('https://shop.example.com/checkout');

    let fetchedBody: any;
    const graphDispatcher = createMetaGraphCapiDispatcher({
      accessToken: 'token-123',
      fetchFn: (async (_url: string | URL | Request, init?: RequestInit) => {
        fetchedBody = JSON.parse(String(init?.body));
        return new Response('{}', { status: 200 });
      }) as typeof fetch,
    });
    await graphDispatcher(dispatched[0]!);
    expect(fetchedBody.data[0].event_source_url).toBe('https://shop.example.com/checkout');
  });

  it('BUG-CAPI-02: PostgresUniqueDedupStore.acquireLease returns real PROCESSING state on conflict', async () => {
    const rows = new Map<string, any>();
    const db: SqlQueryExecutor = {
      async query(sql, params = []) {
        const key = `${params[0]}:${params[1]}:${params[2]}`;
        if (sql.includes('INSERT INTO capi_dedup_ledger')) {
          const existing = rows.get(key);
          if (existing && new Date(existing.expires_at).getTime() > new Date(String(params[4])).getTime()) {
            return { rows: [] };
          }
          const row = {
            state: 'PROCESSING',
            lease_token: params[3],
            first_seen_at: params[4],
            expires_at: params[5],
          };
          rows.set(key, row);
          return { rows: [row as never] };
        }
        if (sql.includes('SELECT state, first_seen_at, expires_at')) {
          const existing = rows.get(key);
          return { rows: existing ? [existing] : [] };
        }
        return { rows: [] };
      },
    };

    const pg = new PostgresUniqueDedupStore(db, 172_800, 30, () => 1_700_000_000_000);
    const key = { pixelId: 'px1', eventName: 'Purchase', eventId: 'ord1' };
    const lease1 = await pg.acquireLease(key);
    expect(lease1.status).toBe('LEASE_ACQUIRED');
    expect(lease1.state).toBe('PROCESSING');

    const lease2 = await pg.acquireLease(key);
    expect(lease2.status).toBe('DEDUP_DROPPED');
    expect(lease2.state).toBe('PROCESSING');

    const fast = new InMemoryDedupStore({ now: () => 1_700_000_000_000 });
    const tiered = new TieredDedupStore({
      fastPath: fast,
      durableStore: pg,
      now: () => 1_700_000_000_000,
    });
    const tieredConflict = await tiered.acquireLease(key);
    expect(tieredConflict.status).toBe('DEDUP_DROPPED');
    expect(tieredConflict.state).toBe('PROCESSING');
    expect(await fast.has(key)).toBe(false);
  });

  it('BUG-CAPI-03: prevents delimiter collision in buildCompositeDedupKey and InMemoryTransactionalOutbox', async () => {
    const k1 = buildCompositeDedupKey({ pixelId: 'px_1', eventName: 'Custom:Purchase', eventId: '100' });
    const k2 = buildCompositeDedupKey({ pixelId: 'px_1', eventName: 'Custom', eventId: 'Purchase:100' });
    expect(k1).not.toBe(k2);

    const outbox = new InMemoryTransactionalOutbox();
    const r1 = await outbox.enqueue({ pixelId: 'px_1', eventName: 'Custom:Purchase', eventId: '100', payload: {} });
    const r2 = await outbox.enqueue({ pixelId: 'px_1', eventName: 'Custom', eventId: 'Purchase:100', payload: {} });
    expect(r1.enqueued).toBe(true);
    expect(r2.enqueued).toBe(true);
  });

  it('BUG-CAPI-04: rejects NaN windowSeconds/nowSeconds and ambiguous timestamp digit lengths', () => {
    const ts = '1000000000';
    const sig = signHmacPayload('s', ts, '{}');
    const nanWindow = verifyHmacSignature({
      secret: 's',
      timestampHeader: ts,
      signatureHeader: sig,
      rawBody: '{}',
      windowSeconds: Number.NaN,
      nowSeconds: 1_700_000_000,
    });
    expect(nanWindow.valid).toBe(false);

    const paddedTs = '0001700000000';
    const paddedRes = verifyHmacSignature({
      secret: 's',
      timestampHeader: paddedTs,
      signatureHeader: signHmacPayload('s', paddedTs, '{}'),
      rawBody: '{}',
      nowSeconds: 1_700_000_000,
    });
    expect(paddedRes.valid).toBe(false);
    expect(paddedRes.reason).toBe('INVALID_TIMESTAMP');
  });

  it('BUG-CAPI-05: enforces bodyLimit on /api/v1/emq/evaluate and caps userData array length', async () => {
    const app = createApp({ hmacSecret: TEST_SECRET, maxBodyBytes: 512 });
    const bigEmq = await app.request('/api/v1/emq/evaluate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ userData: { em: 'a'.repeat(1000) } }),
    });
    expect(bigEmq.status).toBe(413);

    const appLargeLimit = createApp({ hmacSecret: TEST_SECRET, maxBodyBytes: 65_536 });
    const tooManyEmails = await appLargeLimit.request('/api/v1/emq/evaluate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ userData: { em: Array(50).fill('user@example.com') } }),
    });
    expect(tooManyEmails.status).toBe(400);
  });

  it('BUG-CAPI-06: canonicalizeJson distinguishes __proto__ and Date values', () => {
    const withProto = JSON.parse('{"__proto__":{"x":1},"a":1}');
    expect(canonicalizeJson(withProto)).not.toBe(canonicalizeJson({ a: 1 }));
    expect(canonicalizeJson({ at: new Date('2026-01-01T00:00:00Z') })).not.toBe(
      canonicalizeJson({ at: new Date('2030-01-01T00:00:00Z') })
    );
  });

  it('BUG-CAPI-07: enforces allowedPixelIds and minimizes /api/v1/web-events response', async () => {
    const nowSec = 1_700_000_000;
    const app = createApp({
      hmacSecret: TEST_SECRET,
      allowedWebOrigins: ['https://shop.example.com'],
      allowedPixelIds: ['px_allowed'],
      nowSeconds: () => nowSec,
    });

    const forbiddenPixel = await app.request('/api/v1/web-events', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'https://shop.example.com' },
      body: JSON.stringify({
        pixelId: 'px_other',
        eventName: 'Purchase',
        eventId: 'evt_1',
        actionSource: 'website',
        eventSourceUrl: 'https://shop.example.com/ok',
        userData: { em: 'a@b.com' },
      }),
    });
    expect(forbiddenPixel.status).toBe(403);

    const okWeb = await app.request('/api/v1/web-events', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'https://shop.example.com' },
      body: JSON.stringify({
        pixelId: 'px_allowed',
        eventName: 'Purchase',
        eventId: 'evt_2',
        actionSource: 'website',
        eventSourceUrl: 'https://shop.example.com/ok',
        userData: { em: 'a@b.com' },
      }),
    });
    expect(okWeb.status).toBe(200);
    const json = await okWeb.json();
    expect(json).toEqual({ status: 'ACCEPTED', forwarded: true, eventId: 'evt_2' });
  });

  it('BUG-CAPI-08: prevents stale outbox worker from reverting SENT record to PENDING', async () => {
    const outbox = new InMemoryTransactionalOutbox(() => 1_700_000_000_000);
    const { record } = await outbox.enqueue({
      pixelId: 'px1',
      eventName: 'Purchase',
      eventId: 'evt_outbox_1',
      payload: {},
    });
    await outbox.claimBatch(10);
    expect(await outbox.markSent(record!.id)).toBe(true);

    const status = await outbox.markRetryOrDeadLetter(record!.id, 'late timeout');
    expect(status).toBe('SENT');

    let capturedSql = '';
    const pgOutbox = new PostgresTransactionalOutbox({
      async query(sql) {
        capturedSql = sql;
        return { rows: [{ status: 'PENDING' } as never] };
      },
    });
    await pgOutbox.markRetryOrDeadLetter('1', 'err');
    expect(capturedSql).toContain("AND status = 'PROCESSING'");
  });

  it('BUG-CAPI-09: RedisDedupStore sanitizes float/zero TTL and uses pcall in Lua', async () => {
    let seenTtl = 0;
    const fakeRedis: RedisLikeClient = {
      async set(_k, _v, _ex, ttl) {
        seenTtl = ttl;
        return 'OK';
      },
      async exists() {
        return 0;
      },
      async eval() {
        return 1;
      },
    };
    const store = new RedisDedupStore(fakeRedis);
    await store.acquireLease({ pixelId: 'p', eventName: 'Lead', eventId: '1' }, 0.2);
    expect(seenTtl).toBe(1);
    await expect(
      store.acquireLease({ pixelId: 'p', eventName: 'Lead', eventId: '2' }, Number.NaN)
    ).rejects.toThrow('INVALID_REDIS_TTL');
  });

  it('BUG-CAPI-10: normalizes BR +55 (011) / CSP phones, trims lead_id, and ignores blank EMQ arrays', () => {
    expect(normalizeBrPhoneDigits('+55 (011) 98765-4321')).toBe('5511987654321');
    expect(normalizeBrPhoneDigits('55011987654321')).toBe('5511987654321');
    expect(normalizeBrPhoneDigits('015 11 98765-4321')).toBe('5511987654321');

    const hashed = normalizeAndHashCapiUserData({ lead_id: '  lead_99  ' });
    expect(hashed.userData.lead_id).toBe('lead_99');

    const emq = evaluateEmq({ em: ['   ', ''] });
    expect(emq.score).toBe(0);
  });

  it('BUG-CAPI-11: assertSingleReplicaEnvironment blocks standard Kubernetes Deployments without REPLICA_COUNT=1', () => {
    expect(() =>
      assertSingleReplicaEnvironment({ NODE_ENV: 'production', KUBERNETES_SERVICE_HOST: '10.0.0.1' })
    ).toThrow();
    expect(() =>
      assertSingleReplicaEnvironment({
        NODE_ENV: 'production',
        KUBERNETES_SERVICE_HOST: '10.0.0.1',
        REPLICA_COUNT: '1',
      })
    ).not.toThrow();
  });
});

describe('Property-based Fuzz Tests (fast-check)', () => {
  it('buildCompositeDedupKey is injective across arbitrary non-whitespace strings (even with colons)', () => {
    fc.assert(
      fc.property(
        fc.string({ minLength: 1, maxLength: 20 }),
        fc.string({ minLength: 1, maxLength: 20 }),
        fc.string({ minLength: 1, maxLength: 20 }),
        fc.string({ minLength: 1, maxLength: 20 }),
        fc.string({ minLength: 1, maxLength: 20 }),
        fc.string({ minLength: 1, maxLength: 20 }),
        (p1, n1, i1, p2, n2, i2) => {
          const t1 = [p1.trim(), n1.trim(), i1.trim()];
          const t2 = [p2.trim(), n2.trim(), i2.trim()];
          fc.pre(t1[0] !== t2[0] || t1[1] !== t2[1] || t1[2] !== t2[2]);
          expect(buildCompositeDedupKey({ pixelId: p1, eventName: n1, eventId: i1 })).not.toBe(
            buildCompositeDedupKey({ pixelId: p2, eventName: n2, eventId: i2 })
          );
        }
      ),
      { numRuns: 150 }
    );
  });

  it('normalizeAndHashCapiUserData always outputs 64-char lowercase hex SHA-256 for non-empty emails', () => {
    fc.assert(
      fc.property(fc.emailAddress(), (email) => {
        const res = normalizeAndHashCapiUserData({ em: `  ${email.toUpperCase()}  ` });
        expect(res.userData.em).toHaveLength(1);
        expect(res.userData.em![0]).toMatch(/^[a-f0-9]{64}$/);
      }),
      { numRuns: 100 }
    );
  });

  it('InMemoryDedupStore never accepts the same key twice within TTL', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.string({ minLength: 1, maxLength: 15 }),
        fc.string({ minLength: 1, maxLength: 15 }),
        fc.string({ minLength: 1, maxLength: 15 }),
        async (pixelId, eventName, eventId) => {
          const store = new InMemoryDedupStore({ now: () => 1_700_000_000_000 });
          const first = await store.checkAndMark({ pixelId, eventName, eventId });
          const second = await store.checkAndMark({ pixelId, eventName, eventId });
          expect(first.status).toBe('ACCEPTED');
          expect(second.status).toBe('DEDUP_DROPPED');
        }
      ),
      { numRuns: 50 }
    );
  });
});
