import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { type DedupStore, InMemoryDedupStore } from './core/dedup-store.js';
import { evaluateEmq } from './core/emq.js';
import { normalizeAndHashCapiUserData } from './core/hasher.js';
import { computeOrderEvidenceHash } from './core/order-evidence.js';
import { buildConsentSnippet } from './core/snippet-generator.js';
import {
  emqEvaluateSchema,
  offlineConversionSchema,
  snippetGeneratorSchema,
} from './schemas.js';
import { verifyHmacSignature } from './security/hmac.js';

export interface CapiDispatchResult {
  ok: boolean;
  status: number;
  retryable?: boolean;
}

export type CapiDispatcher = (eventPayload: Record<string, unknown>) => Promise<CapiDispatchResult>;

export interface CreateAppOptions {
  hmacSecret: string;
  hmacWindowSeconds?: number;
  dedupStore?: DedupStore;
  allowedWebOrigins?: string[];
  allowedPixelIds?: string[];
  maxBodyBytes?: number;
  nowSeconds?: () => number;
  capiDispatcher?: CapiDispatcher;
  leaseTtlSeconds?: number;
}

const META_CAPI_MAX_AGE_SECONDS = 7 * 24 * 60 * 60; // 7 days (Meta CAPI v24 limit)
const META_CAPI_MAX_FUTURE_SECONDS = 60;
const DEFAULT_MAX_BODY_BYTES = 65_536; // 64 KB

async function processConversionEvent(
  payload: ReturnType<typeof offlineConversionSchema.parse>,
  dedupStore: DedupStore,
  currentNow: number,
  options: { capiDispatcher?: CapiDispatcher; leaseTtlSeconds?: number }
) {
  if (!payload.consentGranted) {
    return {
      statusCode: 202 as const,
      body: {
        status: 'CONSENT_DENIED' as const,
        forwarded: false,
        pixelId: payload.pixelId,
        eventName: payload.eventName,
        eventId: payload.eventId,
      },
    };
  }

  if (payload.eventTime !== undefined) {
    if (
      payload.eventTime < currentNow - META_CAPI_MAX_AGE_SECONDS ||
      payload.eventTime > currentNow + META_CAPI_MAX_FUTURE_SECONDS
    ) {
      return {
        statusCode: 400 as const,
        body: {
          error: 'EVENT_TIME_OUT_OF_WINDOW',
          message: 'Meta CAPI v24 requires eventTime within the last 7 days and not in the future.',
        },
      };
    }
  }

  const { userData, sha256Fields } = normalizeAndHashCapiUserData(payload.userData);
  const emq = evaluateEmq(userData as Record<string, unknown>);
  const orderEvidenceHash = payload.orderEvidence
    ? computeOrderEvidenceHash(payload.orderEvidence)
    : undefined;

  const dedupKey = {
    pixelId: payload.pixelId,
    eventName: payload.eventName,
    eventId: payload.eventId,
  };

  if (!options.capiDispatcher) {
    const dedupResult = await dedupStore.checkAndMark(dedupKey);
    return {
      statusCode: 200 as const,
      body: {
        status: dedupResult.status,
        forwarded: dedupResult.status === 'ACCEPTED',
        dedupKey: dedupResult.key,
        firstSeenAt: dedupResult.firstSeenAt,
        expiresAt: dedupResult.expiresAt,
        pixelId: payload.pixelId,
        eventName: payload.eventName,
        eventId: payload.eventId,
        actionSource: payload.actionSource,
        eventTime: payload.eventTime ?? currentNow,
        sha256Fields,
        userData,
        customData: payload.customData ?? {},
        ...(orderEvidenceHash ? { orderEvidenceHash } : {}),
        emq,
      },
    };
  }

  const lease = await dedupStore.acquireLease(dedupKey, options.leaseTtlSeconds);
  if (lease.status === 'DEDUP_DROPPED') {
    return {
      statusCode: 200 as const,
      body: {
        status: 'DEDUP_DROPPED' as const,
        dedupState: lease.state,
        forwarded: false,
        dedupKey: lease.key,
        firstSeenAt: lease.firstSeenAt,
        expiresAt: lease.expiresAt,
        pixelId: payload.pixelId,
        eventName: payload.eventName,
        eventId: payload.eventId,
        actionSource: payload.actionSource,
        eventTime: payload.eventTime ?? currentNow,
        sha256Fields,
        userData,
        customData: payload.customData ?? {},
        ...(orderEvidenceHash ? { orderEvidenceHash } : {}),
        emq,
      },
    };
  }

  const dispatchPayload: Record<string, unknown> = {
    pixelId: payload.pixelId,
    eventName: payload.eventName,
    eventId: payload.eventId,
    actionSource: payload.actionSource,
    ...(payload.eventSourceUrl ? { eventSourceUrl: payload.eventSourceUrl } : {}),
    eventTime: payload.eventTime ?? currentNow,
    userData,
    customData: payload.customData ?? {},
    ...(orderEvidenceHash ? { orderEvidenceHash } : {}),
  };

  let dispatchResult: CapiDispatchResult;
  try {
    dispatchResult = await options.capiDispatcher(dispatchPayload);
  } catch {
    if (lease.leaseToken) {
      await dedupStore.releaseLease(dedupKey, lease.leaseToken);
    }
    return {
      statusCode: 502 as const,
      body: {
        status: 'DISPATCH_RETRYABLE_FAILURE' as const,
        forwarded: false,
        leaseReleased: true,
        dedupKey: lease.key,
        pixelId: payload.pixelId,
        eventName: payload.eventName,
        eventId: payload.eventId,
      },
    };
  }

  if (dispatchResult.ok) {
    let committed = true;
    if (lease.leaseToken) {
      committed = await dedupStore.commitSent(dedupKey, lease.leaseToken);
    }
    return {
      statusCode: 200 as const,
      body: {
        status: 'ACCEPTED' as const,
        dedupState: committed ? ('SENT' as const) : ('LEASE_EXPIRED' as const),
        forwarded: true,
        dedupKey: lease.key,
        firstSeenAt: lease.firstSeenAt,
        expiresAt: lease.expiresAt,
        pixelId: payload.pixelId,
        eventName: payload.eventName,
        eventId: payload.eventId,
        actionSource: payload.actionSource,
        eventTime: payload.eventTime ?? currentNow,
        sha256Fields,
        userData,
        customData: payload.customData ?? {},
        ...(orderEvidenceHash ? { orderEvidenceHash } : {}),
        emq,
      },
    };
  }

  if (lease.leaseToken) {
    await dedupStore.releaseLease(dedupKey, lease.leaseToken);
  }

  const isRetryable =
    dispatchResult.retryable === true ||
    dispatchResult.status >= 500 ||
    dispatchResult.status === 429;

  if (isRetryable) {
    return {
      statusCode: 502 as const,
      body: {
        status: 'DISPATCH_RETRYABLE_FAILURE' as const,
        forwarded: false,
        leaseReleased: true,
        upstreamStatus: dispatchResult.status,
        dedupKey: lease.key,
        pixelId: payload.pixelId,
        eventName: payload.eventName,
        eventId: payload.eventId,
      },
    };
  }

  return {
    statusCode: 422 as const,
    body: {
      status: 'DISPATCH_REJECTED' as const,
      forwarded: false,
      leaseReleased: true,
      upstreamStatus: dispatchResult.status,
      dedupKey: lease.key,
      pixelId: payload.pixelId,
      eventName: payload.eventName,
      eventId: payload.eventId,
    },
  };
}

export function createApp(options: CreateAppOptions): Hono {
  const app = new Hono();
  const dedupStore = options.dedupStore ?? new InMemoryDedupStore();
  const hmacWindowSeconds = options.hmacWindowSeconds ?? 300;
  const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  const allowedWebOrigins = (options.allowedWebOrigins ?? []).map((o) => o.trim()).filter(Boolean);
  const allowedPixelIds = new Set(
    (options.allowedPixelIds ?? []).map((id) => id.trim()).filter(Boolean)
  );
  const nowSeconds = options.nowSeconds ?? (() => Math.floor(Date.now() / 1000));

  const enforceBodyLimit = bodyLimit({
    maxSize: maxBodyBytes,
    onError: (c) => c.json({ error: 'Payload Too Large' }, 413),
  });

  app.get('/health', async (c) => {
    const stats = await dedupStore.stats();
    return c.json({
      status: 'ok',
      service: 'capi-dedup-gateway',
      dedup: stats,
    });
  });

  app.post('/api/v1/offline-conversion', enforceBodyLimit, async (c) => {
    const rawBody = await c.req.text();
    if (Buffer.byteLength(rawBody, 'utf8') > maxBodyBytes) {
      return c.json({ error: 'Payload Too Large' }, 413);
    }

    const currentNow = nowSeconds();
    if (!Number.isFinite(currentNow)) {
      return c.json({ error: 'Internal clock error' }, 500);
    }

    const signatureHeader = c.req.header('x-signature');
    const timestampHeader = c.req.header('x-timestamp');

    const authResult = verifyHmacSignature({
      secret: options.hmacSecret,
      timestampHeader,
      signatureHeader,
      rawBody,
      windowSeconds: hmacWindowSeconds,
      nowSeconds: currentNow,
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

    if (allowedPixelIds.size > 0 && !allowedPixelIds.has(validation.data.pixelId)) {
      return c.json({ error: 'Forbidden', reason: 'PIXEL_NOT_ALLOWED' }, 403);
    }

    const outcome = await processConversionEvent(validation.data, dedupStore, currentNow, {
      capiDispatcher: options.capiDispatcher,
      leaseTtlSeconds: options.leaseTtlSeconds,
    });
    return c.json(outcome.body, outcome.statusCode);
  });

  function isAllowedWebOrigin(origin: string | undefined): origin is string {
    return Boolean(origin && allowedWebOrigins.includes(origin));
  }

  app.options('/api/v1/web-events', (c) => {
    const origin = c.req.header('origin');
    if (!isAllowedWebOrigin(origin)) {
      return c.json({ error: 'Forbidden', reason: 'ORIGIN_NOT_ALLOWED' }, 403);
    }
    c.header('Access-Control-Allow-Origin', origin);
    c.header('Access-Control-Allow-Methods', 'POST, OPTIONS');
    c.header('Access-Control-Allow-Headers', 'Content-Type');
    c.header('Access-Control-Max-Age', '86400');
    c.header('Vary', 'Origin');
    return c.body(null, 204);
  });

  app.post('/api/v1/web-events', enforceBodyLimit, async (c) => {
    const origin = c.req.header('origin');
    if (!isAllowedWebOrigin(origin)) {
      return c.json({ error: 'Forbidden', reason: 'ORIGIN_NOT_ALLOWED' }, 403);
    }

    const rawBody = await c.req.text();
    if (Buffer.byteLength(rawBody, 'utf8') > maxBodyBytes) {
      return c.json({ error: 'Payload Too Large' }, 413);
    }

    const currentNow = nowSeconds();
    if (!Number.isFinite(currentNow)) {
      return c.json({ error: 'Internal clock error' }, 500);
    }

    let parsedJson: unknown;
    try {
      parsedJson = JSON.parse(rawBody);
    } catch {
      return c.json({ error: 'Invalid JSON payload' }, 400);
    }

    const webInput =
      parsedJson !== null && typeof parsedJson === 'object' && !Array.isArray(parsedJson)
        ? { ...(parsedJson as Record<string, unknown>), actionSource: 'website' }
        : parsedJson;

    const validation = offlineConversionSchema.safeParse(webInput);
    if (!validation.success) {
      return c.json(
        {
          error: 'Validation failed',
          issues: validation.error.issues,
        },
        400
      );
    }

    if (allowedPixelIds.size > 0 && !allowedPixelIds.has(validation.data.pixelId)) {
      return c.json({ error: 'Forbidden', reason: 'PIXEL_NOT_ALLOWED' }, 403);
    }

    const outcome = await processConversionEvent(validation.data, dedupStore, currentNow, {
      capiDispatcher: options.capiDispatcher,
      leaseTtlSeconds: options.leaseTtlSeconds,
    });
    c.header('Access-Control-Allow-Origin', origin);
    c.header('Vary', 'Origin');

    if (outcome.statusCode === 200) {
      return c.json(
        {
          status: outcome.body.status,
          forwarded: outcome.body.forwarded,
          eventId: outcome.body.eventId,
        },
        200
      );
    }
    return c.json(outcome.body, outcome.statusCode);
  });

  app.post('/api/v1/emq/evaluate', enforceBodyLimit, async (c) => {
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

  app.post('/api/v1/snippet/generate', enforceBodyLimit, async (c) => {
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
