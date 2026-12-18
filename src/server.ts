import { serve } from '@hono/node-server';
import { createApp } from './app.js';
import { InMemoryDedupStore } from './core/dedup-store.js';

const port = Number(process.env.PORT ?? 3000);
const host = process.env.HOST ?? '0.0.0.0';
const isProduction = process.env.NODE_ENV === 'production';
const rawHmacSecret = process.env.HMAC_SECRET?.trim() ?? '';

if (isProduction && rawHmacSecret.length < 32) {
  console.error('FATAL: HMAC_SECRET must be set to at least 32 characters in production.');
  process.exit(1);
}

const hmacSecret =
  rawHmacSecret.length > 0 ? rawHmacSecret : 'dev-only-insecure-secret-do-not-use-in-prod';
if (!rawHmacSecret) {
  console.warn('WARN: HMAC_SECRET is not set; using development-only fallback secret.');
}
const hmacWindowSeconds = Number(process.env.HMAC_WINDOW_SECONDS ?? 300);
const dedupTtlSeconds = Number(process.env.DEDUP_TTL_SECONDS ?? 172_800);
const allowedWebOrigins = (process.env.ALLOWED_ORIGINS ?? '')
  .split(',')
  .map((o) => o.trim())
  .filter(Boolean);

const dedupStore = new InMemoryDedupStore({
  defaultTtlSeconds: dedupTtlSeconds,
});

const app = createApp({
  hmacSecret,
  hmacWindowSeconds,
  dedupStore,
  allowedWebOrigins,
});

serve(
  {
    fetch: app.fetch,
    port,
    hostname: host,
  },
  (info) => {
    console.log(`capi-dedup-gateway listening on http://${host}:${info.port}`);
  }
);
