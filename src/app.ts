import { Hono } from 'hono';
import { type DedupStore, InMemoryDedupStore } from './core/dedup-store.js';
import { evaluateEmq } from './core/emq.js';
import { normalizeAndHashCapiUserData } from './core/hasher.js';
import { buildConsentSnippet } from './core/snippet-generator.js';
import {
  emqEvaluateSchema,
  offlineConversionSchema,
  snippetGeneratorSchema,
} from './schemas.js';
import { verifyHmacSignature } from './security/hmac.js';

export interface CreateAppOptions {
  hmacSecret: string;
  hmacWindowSeconds?: number;
  dedupStore?: DedupStore;
  nowSeconds?: () => number;
}

export function createApp(options: CreateAppOptions): Hono {
  const app = new Hono();
  const dedupStore = options.dedupStore ?? new InMemoryDedupStore();
  const hmacWindowSeconds = options.hmacWindowSeconds ?? 300;
  const nowSeconds = options.nowSeconds ?? (() => Math.floor(Date.now() / 1000));

  app.get('/health', async (c) => {
    const stats = await dedupStore.stats();
    return c.json({
      status: 'ok',
      service: 'capi-dedup-gateway',
      dedup: stats,
    });
  });

  app.post('/api/v1/offline-conversion', async (c) => {
    const rawBody = await c.req.text();
    const signatureHeader = c.req.header('x-signature');
    const timestampHeader = c.req.header('x-timestamp');

    const authResult = verifyHmacSignature({
      secret: options.hmacSecret,
      timestampHeader,
      signatureHeader,
      rawBody,
      windowSeconds: hmacWindowSeconds,
      nowSeconds: nowSeconds(),
    });

    if (!authResult.valid) {
      return c.json(
        {
          error: 'Unauthorized',
          reason: authResult.reason,
        },
        401
      );
    }

    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(rawBody);
    } catch {
      return c.json({ error: 'Invalid JSON payload' }, 400);
    }

    const validation = offlineConversionSchema.safeParse(parsedJson);
    if (!validation.success) {
      return c.json(
        {
          error: 'Validation failed',
          issues: validation.error.issues,
        },
        400
      );
    }

    const payload = validation.data;

    if (!payload.consentGranted) {
      return c.json(
        {
          status: 'CONSENT_DENIED',
          forwarded: false,
          pixelId: payload.pixelId,
          eventName: payload.eventName,
          eventId: payload.eventId,
        },
        202
      );
    }

    const dedupResult = await dedupStore.checkAndMark({
      pixelId: payload.pixelId,
      eventName: payload.eventName,
      eventId: payload.eventId,
    });

    const { userData, sha256Fields } = normalizeAndHashCapiUserData(payload.userData);
    const emq = evaluateEmq(userData as Record<string, unknown>);

    return c.json(
      {
        status: dedupResult.status,
        forwarded: dedupResult.status === 'ACCEPTED',
        dedupKey: dedupResult.key,
        firstSeenAt: dedupResult.firstSeenAt,
        expiresAt: dedupResult.expiresAt,
        pixelId: payload.pixelId,
        eventName: payload.eventName,
        eventId: payload.eventId,
        actionSource: payload.actionSource,
        eventTime: payload.eventTime ?? nowSeconds(),
        sha256Fields,
        userData,
        customData: payload.customData ?? {},
        emq,
      },
      200
    );
  });

  app.post('/api/v1/emq/evaluate', async (c) => {
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: 'Invalid JSON payload' }, 400);
    }

    const validation = emqEvaluateSchema.safeParse(body);
    if (!validation.success) {
      return c.json({ error: 'Validation failed', issues: validation.error.issues }, 400);
    }

    const { userData, sha256Fields } = normalizeAndHashCapiUserData(validation.data.userData);
    const emq = evaluateEmq(userData as Record<string, unknown>);

    return c.json({
      emq,
      sha256Fields,
      normalizedUserData: userData,
    });
  });

  app.post('/api/v1/snippet/generate', async (c) => {
    let body: unknown;
    try {
      body = await c.req.json();
    } catch {
      return c.json({ error: 'Invalid JSON payload' }, 400);
    }

    const validation = snippetGeneratorSchema.safeParse(body);
    if (!validation.success) {
      return c.json({ error: 'Validation failed', issues: validation.error.issues }, 400);
    }

    const snippet = buildConsentSnippet(validation.data);
    return c.json({
      mode: validation.data.mode,
      pixelId: validation.data.pixelId,
      consentDefault: 'denied',
      snippet,
    });
  });

  return app;
}
