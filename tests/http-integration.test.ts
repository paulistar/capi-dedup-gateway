import { describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { InMemoryDedupStore } from '../src/core/dedup-store.js';
import { sha256Hex } from '../src/core/hasher.js';
import { signHmacPayload } from '../src/security/hmac.js';

const TEST_SECRET = 'test-hmac-secret-at-least-32-characters-long';

describe('HTTP Integration: capi-dedup-gateway', () => {
  it('returns service health and dedup stats on GET /health', async () => {
    const app = createApp({ hmacSecret: TEST_SECRET });
    const res = await app.request('/health');
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.status).toBe('ok');
    expect(body.service).toBe('capi-dedup-gateway');
  });

  it('accepts a valid HMAC-signed offline conversion, hashes BR PII, preserves fbp/fbc, and scores EMQ', async () => {
    const nowSec = 1_700_000_000;
    const app = createApp({
      hmacSecret: TEST_SECRET,
      nowSeconds: () => nowSec,
      dedupStore: new InMemoryDedupStore({ now: () => nowSec * 1000 }),
    });

    const payload = JSON.stringify({
      pixelId: '987654321',
      eventName: 'Purchase',
      eventId: 'crm_deal_42',
      actionSource: 'system_generated',
      userData: {
        em: 'Lead@Empresa.com.br',
        ph: '(11) 98765-4321',
        fn: 'Renato',
        ct: 'São Paulo',
        st: 'SP',
        zp: '01310-100',
        fbp: 'fb.1.1700000000.111222333',
        fbc: 'fb.1.1700000000.IwAR0TestClickId',
      },
      customData: {
        value: 497.0,
        currency: 'BRL',
      },
    });

    const signature = signHmacPayload(TEST_SECRET, nowSec, payload);
    const res = await app.request('/api/v1/offline-conversion', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-timestamp': String(nowSec),
        'x-signature': `sha256=${signature}`,
      },
      body: payload,
    });

    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.status).toBe('ACCEPTED');
    expect(json.forwarded).toBe(true);
    expect(json.userData.em).toEqual([sha256Hex('lead@empresa.com.br')]);
    expect(json.userData.ph).toEqual([sha256Hex('5511987654321')]);
    expect(json.userData.fbp).toBe('fb.1.1700000000.111222333');
    expect(json.userData.fbc).toBe('fb.1.1700000000.IwAR0TestClickId');
    expect(json.emq.score).toBe(9.25);
    expect(json.emq.band).toBe('Great');
  });

  it('deduplicates repeated offline conversion events with same (pixelId, eventName, eventId)', async () => {
    const nowSec = 1_700_000_000;
    const app = createApp({
      hmacSecret: TEST_SECRET,
      nowSeconds: () => nowSec,
      dedupStore: new InMemoryDedupStore({ now: () => nowSec * 1000 }),
    });

    const payload = JSON.stringify({
      pixelId: '987654321',
      eventName: 'Lead',
      eventId: 'crm_lead_77',
      userData: { em: 'test@example.com' },
    });
    const sig = signHmacPayload(TEST_SECRET, nowSec, payload);

    const first = await app.request('/api/v1/offline-conversion', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-timestamp': String(nowSec),
        'x-signature': sig,
      },
      body: payload,
    });
    expect((await first.json()).status).toBe('ACCEPTED');

    const second = await app.request('/api/v1/offline-conversion', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-timestamp': String(nowSec),
        'x-signature': sig,
      },
      body: payload,
    });
    const secondJson = await second.json();
    expect(secondJson.status).toBe('DEDUP_DROPPED');
    expect(secondJson.forwarded).toBe(false);
  });

  it('rejects requests with missing or invalid HMAC signature (401)', async () => {
    const nowSec = 1_700_000_000;
    const app = createApp({ hmacSecret: TEST_SECRET, nowSeconds: () => nowSec });

    const resMissing = await app.request('/api/v1/offline-conversion', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    expect(resMissing.status).toBe(401);

    const resBadSig = await app.request('/api/v1/offline-conversion', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-timestamp': String(nowSec),
        'x-signature': '0'.repeat(64),
      },
      body: JSON.stringify({ pixelId: '123', eventName: 'Lead', eventId: '1', userData: {} }),
    });
    expect(resBadSig.status).toBe(401);
    expect((await resBadSig.json()).reason).toBe('SIGNATURE_MISMATCH');
  });

  it('rejects expired timestamps outside the anti-replay window (401)', async () => {
    const nowSec = 1_700_000_000;
    const staleTs = nowSec - 600;
    const app = createApp({
      hmacSecret: TEST_SECRET,
      hmacWindowSeconds: 300,
      nowSeconds: () => nowSec,
    });

    const payload = JSON.stringify({
      pixelId: '987654321',
      eventName: 'Lead',
      eventId: 'stale_1',
      userData: { em: 'a@b.com' },
    });
    const sig = signHmacPayload(TEST_SECRET, staleTs, payload);

    const res = await app.request('/api/v1/offline-conversion', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-timestamp': String(staleTs),
        'x-signature': sig,
      },
      body: payload,
    });

    expect(res.status).toBe(401);
    expect((await res.json()).reason).toBe('TIMESTAMP_EXPIRED');
  });

  it('returns 400 when Zod validation fails on offline conversion payload', async () => {
    const nowSec = 1_700_000_000;
    const app = createApp({ hmacSecret: TEST_SECRET, nowSeconds: () => nowSec });

    const invalidPayload = JSON.stringify({
      pixelId: 'x',
      eventName: '',
      userData: {},
    });
    const sig = signHmacPayload(TEST_SECRET, nowSec, invalidPayload);

    const res = await app.request('/api/v1/offline-conversion', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-timestamp': String(nowSec),
        'x-signature': sig,
      },
      body: invalidPayload,
    });

    expect(res.status).toBe(400);
  });

  it('blocks PII processing and dedup recording when consentGranted is false (LGPD/GDPR)', async () => {
    const nowSec = 1_700_000_000;
    const dedupStore = new InMemoryDedupStore({ now: () => nowSec * 1000 });
    const app = createApp({
      hmacSecret: TEST_SECRET,
      nowSeconds: () => nowSec,
      dedupStore,
    });

    const payload = JSON.stringify({
      pixelId: '987654321',
      eventName: 'Lead',
      eventId: 'no_consent_1',
      consentGranted: false,
      userData: {
        em: 'noconsent@example.com',
        ph: '11987654321',
      },
    });
    const sig = signHmacPayload(TEST_SECRET, nowSec, payload);

    const res = await app.request('/api/v1/offline-conversion', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-timestamp': String(nowSec),
        'x-signature': sig,
      },
      body: payload,
    });

    expect(res.status).toBe(202);
    const json = await res.json();
    expect(json.status).toBe('CONSENT_DENIED');
    expect(json.forwarded).toBe(false);
    expect(json.userData).toBeUndefined();
    expect((await dedupStore.stats()).activeKeys).toBe(0);
  });

  it('supports 13-digit millisecond x-timestamp headers signed literally', async () => {
    const nowSec = 1_700_000_000;
    const nowMs = nowSec * 1000 + 250;
    const app = createApp({
      hmacSecret: TEST_SECRET,
      nowSeconds: () => nowSec,
    });

    const payload = JSON.stringify({
      pixelId: '987654321',
      eventName: 'Lead',
      eventId: 'ms_ts_1',
      userData: { em: 'ms@example.com' },
    });
    const sig = signHmacPayload(TEST_SECRET, String(nowMs), payload);

    const res = await app.request('/api/v1/offline-conversion', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-timestamp': String(nowMs),
        'x-signature': sig,
      },
      body: payload,
    });

    expect(res.status).toBe(200);
    expect((await res.json()).status).toBe('ACCEPTED');
  });

  it('evaluates EMQ via POST /api/v1/emq/evaluate and generates snippet via POST /api/v1/snippet/generate', async () => {
    const app = createApp({ hmacSecret: TEST_SECRET });

    const emqRes = await app.request('/api/v1/emq/evaluate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        userData: {
          em: 'buyer@example.com',
          ph: '11987654321',
        },
      }),
    });
    expect(emqRes.status).toBe(200);
    const emqJson = await emqRes.json();
    expect(emqJson.emq.score).toBe(5.5);
    expect(emqJson.emq.band).toBe('OK');

    const snippetRes = await app.request('/api/v1/snippet/generate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        pixelId: '1234567890',
        mode: 'GTM',
        gtmContainerId: 'GTM-XYZ9876',
        capiEndpointUrl: 'https://capi.example.com/ingest',
      }),
    });
    expect(snippetRes.status).toBe(200);
    const snippetJson = await snippetRes.json();
    expect(snippetJson.consentDefault).toBe('denied');
    expect(snippetJson.snippet).toContain('GTM-XYZ9876');
  });

  it('supports browser-safe POST /api/v1/web-events with origin allowlist, 7d eventTime guard, and 64KB limit', async () => {
    const nowSec = 1_700_000_000;
    const app = createApp({
      hmacSecret: TEST_SECRET,
      allowedWebOrigins: ['https://shop.example.com'],
      maxBodyBytes: 1024,
      nowSeconds: () => nowSec,
    });

    const deniedRes = await app.request('/api/v1/web-events', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example.com' },
      body: JSON.stringify({
        pixelId: '123456',
        eventName: 'PageView',
        eventId: 'web_1',
        userData: { client_ip_address: '203.0.113.1' },
      }),
    });
    expect(deniedRes.status).toBe(403);

    const staleEventRes = await app.request('/api/v1/web-events', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'https://shop.example.com' },
      body: JSON.stringify({
        pixelId: '123456',
        eventName: 'Purchase',
        eventId: 'web_old',
        eventSourceUrl: 'https://shop.example.com/checkout',
        eventTime: nowSec - 8 * 24 * 60 * 60,
        userData: { em: 'buyer@example.com' },
      }),
    });
    expect(staleEventRes.status).toBe(400);
    expect((await staleEventRes.json()).error).toBe('EVENT_TIME_OUT_OF_WINDOW');

    const okRes = await app.request('/api/v1/web-events', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'https://shop.example.com' },
      body: JSON.stringify({
        pixelId: '123456',
        eventName: 'Lead',
        eventId: 'web_ok_1',
        actionSource: 'website',
        eventSourceUrl: 'https://shop.example.com/checkout',
        eventTime: nowSec - 10,
        userData: { em: 'buyer@example.com' },
      }),
    });
    expect(okRes.status).toBe(200);
    expect(okRes.headers.get('access-control-allow-origin')).toBe('https://shop.example.com');
    expect((await okRes.json()).status).toBe('ACCEPTED');

    const tooLargeRes = await app.request('/api/v1/web-events', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'https://shop.example.com' },
      body: 'x'.repeat(2048),
    });
    expect(tooLargeRes.status).toBe(413);

    const preflightOk = await app.request('/api/v1/web-events', {
      method: 'OPTIONS',
      headers: { Origin: 'https://shop.example.com' },
    });
    expect(preflightOk.status).toBe(204);
    expect(preflightOk.headers.get('access-control-allow-origin')).toBe('https://shop.example.com');
    expect(preflightOk.headers.get('access-control-allow-methods')).toContain('POST');

    const failClosedApp = createApp({ hmacSecret: TEST_SECRET });
    const failClosedRes = await failClosedApp.request('/api/v1/web-events', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'https://any.example.com' },
      body: JSON.stringify({
        pixelId: '123456',
        eventName: 'PageView',
        eventId: 'web_fc',
        userData: {},
      }),
    });
    expect(failClosedRes.status).toBe(403);
  });

  it('releases dedup lease on transient 5xx capiDispatcher failure so retries succeed without 48h poisoning', async () => {
    const nowSec = 1_700_000_000;
    let attempt = 0;

    const app = createApp({
      hmacSecret: TEST_SECRET,
      nowSeconds: () => nowSec,
      dedupStore: new InMemoryDedupStore({ now: () => nowSec * 1000 }),
      capiDispatcher: async () => {
        attempt += 1;
        if (attempt === 1) {
          return { ok: false, status: 503, retryable: true };
        }
        return { ok: true, status: 200 };
      },
    });

    const payload = JSON.stringify({
      pixelId: '987654321',
      eventName: 'Purchase',
      eventId: 'pix_retry_1',
      userData: { em: 'buyer@example.com', ph: '11987654321' },
      orderEvidence: {
        orderId: 'pix_retry_1',
        currency: 'BRL',
        value: 197,
        items: [{ id: 'PLAN-PRO', quantity: 1, itemPrice: 197 }],
      },
    });
    const sig = signHmacPayload(TEST_SECRET, nowSec, payload);
    const headers = {
      'Content-Type': 'application/json',
      'x-timestamp': String(nowSec),
      'x-signature': sig,
    };

    const first = await app.request('/api/v1/offline-conversion', { method: 'POST', headers, body: payload });
    expect(first.status).toBe(502);
    const firstJson = await first.json();
    expect(firstJson.status).toBe('DISPATCH_RETRYABLE_FAILURE');
    expect(firstJson.leaseReleased).toBe(true);

    const second = await app.request('/api/v1/offline-conversion', { method: 'POST', headers, body: payload });
    expect(second.status).toBe(200);
    const secondJson = await second.json();
    expect(secondJson.status).toBe('ACCEPTED');
    expect(secondJson.dedupState).toBe('SENT');
    expect(secondJson.orderEvidenceHash).toMatch(/^[a-f0-9]{64}$/);

    const third = await app.request('/api/v1/offline-conversion', { method: 'POST', headers, body: payload });
    expect(third.status).toBe(200);
    const thirdJson = await third.json();
    expect(thirdJson.status).toBe('DEDUP_DROPPED');
    expect(thirdJson.dedupState).toBe('SENT');
  });
});
