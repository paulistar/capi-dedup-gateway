import { z } from 'zod';

const envSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  HOST: z.string().trim().min(1).default('0.0.0.0'),
  HMAC_SECRET: z.string().trim().optional(),
  HMAC_WINDOW_SECONDS: z.coerce.number().int().positive().default(300),
  DEDUP_TTL_SECONDS: z.coerce.number().int().positive().default(172_800),
  DEDUP_LEASE_TTL_SECONDS: z.coerce.number().int().positive().default(30),
  ALLOWED_ORIGINS: z.string().optional().default(''),
  ALLOWED_PIXEL_IDS: z.string().optional().default(''),
  META_CAPI_ACCESS_TOKEN: z.string().trim().optional(),
  META_CAPI_API_VERSION: z.string().trim().regex(/^v\d+\.\d+$/).default('v24.0'),
  ALLOW_UNSAFE_MULTI_REPLICA: z.string().optional().default('false'),
});

export interface GatewayConfig {
  readonly nodeEnv: 'development' | 'test' | 'production';
  readonly port: number;
  readonly host: string;
  readonly hmacSecret: string;
  readonly usedDevFallbackSecret: boolean;
  readonly hmacWindowSeconds: number;
  readonly dedupTtlSeconds: number;
  readonly dedupLeaseTtlSeconds: number;
  readonly allowedWebOrigins: readonly string[];
  readonly allowedPixelIds: readonly string[];
  readonly metaCapiAccessToken?: string;
  readonly metaCapiApiVersion: string;
  readonly allowUnsafeMultiReplica: boolean;
}

export function parseGatewayConfig(rawEnv: NodeJS.ProcessEnv = process.env): GatewayConfig {
  const parsed = envSchema.parse(rawEnv);
  const rawSecret = parsed.HMAC_SECRET ?? '';

  if (parsed.NODE_ENV === 'production' && rawSecret.length < 32) {
    throw new Error('FATAL: HMAC_SECRET must be set to at least 32 characters in production.');
  }

  const usedDevFallbackSecret = rawSecret.length === 0;
  const hmacSecret = usedDevFallbackSecret
    ? 'dev-only-insecure-secret-do-not-use-in-prod'
    : rawSecret;

  const allowedWebOrigins = parsed.ALLOWED_ORIGINS.split(',')
    .map((origin) => origin.trim())
    .filter(Boolean);

  const allowedPixelIds = parsed.ALLOWED_PIXEL_IDS.split(',')
    .map((id) => id.trim())
    .filter(Boolean);

  const allowUnsafeMultiReplica =
    parsed.ALLOW_UNSAFE_MULTI_REPLICA === 'true' || parsed.ALLOW_UNSAFE_MULTI_REPLICA === '1';

  const metaCapiAccessToken =
    parsed.META_CAPI_ACCESS_TOKEN && parsed.META_CAPI_ACCESS_TOKEN.length > 0
      ? parsed.META_CAPI_ACCESS_TOKEN
      : undefined;

  return Object.freeze({
    nodeEnv: parsed.NODE_ENV,
    port: parsed.PORT,
    host: parsed.HOST,
    hmacSecret,
    usedDevFallbackSecret,
    hmacWindowSeconds: parsed.HMAC_WINDOW_SECONDS,
    dedupTtlSeconds: parsed.DEDUP_TTL_SECONDS,
    dedupLeaseTtlSeconds: parsed.DEDUP_LEASE_TTL_SECONDS,
    allowedWebOrigins: Object.freeze(allowedWebOrigins),
    allowedPixelIds: Object.freeze(allowedPixelIds),
    metaCapiAccessToken,
    metaCapiApiVersion: parsed.META_CAPI_API_VERSION,
    allowUnsafeMultiReplica,
  });
}
