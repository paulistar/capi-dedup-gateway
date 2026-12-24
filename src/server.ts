import { serve } from '@hono/node-server';
import { pathToFileURL } from 'node:url';
import { createApp, type CapiDispatcher } from './app.js';
import { parseGatewayConfig } from './config/env.js';
import { InMemoryDedupStore } from './core/dedup-store.js';

export function createMetaGraphCapiDispatcher(options: {
  accessToken: string;
  apiVersion?: string;
  fetchFn?: typeof fetch;
}): CapiDispatcher {
  const apiVersion = options.apiVersion ?? 'v24.0';
  const fetchImpl = options.fetchFn ?? fetch;

  return async (eventPayload) => {
    const pixelId = String(eventPayload.pixelId ?? '').trim();
    if (!pixelId) {
      return { ok: false, status: 400, retryable: false };
    }
    const endpoint = `https://graph.facebook.com/${apiVersion}/${encodeURIComponent(pixelId)}/events`;

    const body = {
      data: [
        {
          event_name: eventPayload.eventName,
          event_time: eventPayload.eventTime,
          event_id: eventPayload.eventId,
          action_source: eventPayload.actionSource,
          ...(eventPayload.eventSourceUrl
            ? { event_source_url: eventPayload.eventSourceUrl }
            : {}),
          user_data: eventPayload.userData,
          custom_data: eventPayload.customData,
        },
      ],
    };

    const response = await fetchImpl(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${options.accessToken}`,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(8_000),
    });

    return {
      ok: response.ok,
      status: response.status,
      retryable: response.status >= 500 || response.status === 429,
    };
  };
}

export function startGatewayServer(): void {
  const config = parseGatewayConfig(process.env);
  if (config.usedDevFallbackSecret) {
    console.warn('WARN: HMAC_SECRET is not set; using development-only fallback secret.');
  }

  const dedupStore = new InMemoryDedupStore({
    defaultTtlSeconds: config.dedupTtlSeconds,
    defaultLeaseTtlSeconds: config.dedupLeaseTtlSeconds,
    allowUnsafeMultiReplica: config.allowUnsafeMultiReplica,
    env: process.env,
  });

  const capiDispatcher = config.metaCapiAccessToken
    ? createMetaGraphCapiDispatcher({
        accessToken: config.metaCapiAccessToken,
        apiVersion: config.metaCapiApiVersion,
      })
    : undefined;

  const app = createApp({
    hmacSecret: config.hmacSecret,
    hmacWindowSeconds: config.hmacWindowSeconds,
    dedupStore,
    allowedWebOrigins: [...config.allowedWebOrigins],
    allowedPixelIds: [...config.allowedPixelIds],
    capiDispatcher,
    leaseTtlSeconds: config.dedupLeaseTtlSeconds,
  });

  serve(
    {
      fetch: app.fetch,
      port: config.port,
      hostname: config.host,
    },
    (info) => {
      console.log(`capi-dedup-gateway listening on http://${config.host}:${info.port}`);
    }
  );
}

const isEntrypoint = process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url;
if (isEntrypoint) {
  startGatewayServer();
}
