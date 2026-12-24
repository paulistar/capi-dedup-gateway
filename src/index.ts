export {
  createApp,
  type CapiDispatcher,
  type CapiDispatchResult,
  type CreateAppOptions,
} from './app.js';
export { parseGatewayConfig, type GatewayConfig } from './config/env.js';
export {
  assertSingleReplicaEnvironment,
  buildCompositeDedupKey,
  DEDUP_LEDGER_MIGRATION_SQL,
  InMemoryDedupStore,
  MultiReplicaInMemoryDedupError,
  PostgresUniqueDedupStore,
  RedisDedupStore,
  TieredDedupStore,
  type DedupKey,
  type DedupLeaseResult,
  type DedupLeaseStatus,
  type DedupResult,
  type DedupState,
  type DedupStats,
  type DedupStatus,
  type DedupStore,
  type InMemoryDedupStoreOptions,
  type RedisLikeClient,
  type SqlQueryExecutor,
  type TieredDedupStoreOptions,
} from './core/dedup-store.js';
export {
  classifyEmqBand,
  EMQ_WEIGHTS,
  evaluateEmq,
  type EmqBand,
  type EmqEvaluation,
  type EmqParameterSpec,
  type MissingEmqParameter,
} from './core/emq.js';
export {
  normalizeAndHashCapiUserData,
  normalizeBrPhoneDigits,
  sha256Hex,
  type CapiUserDataInput,
  type HashUserDataResult,
  type NormalizedCapiUserData,
} from './core/hasher.js';
export {
  canonicalizeJson,
  computeOrderEvidenceHash,
  verifyOrderEvidenceHash,
  type OrderEvidenceItem,
  type OrderEvidenceSnapshot,
} from './core/order-evidence.js';
export {
  CAPI_OUTBOX_MIGRATION_SQL,
  computeExponentialBackoffMs,
  drainOutboxBatch,
  InMemoryTransactionalOutbox,
  PostgresTransactionalOutbox,
  type DrainOutboxSummary,
  type OutboxEnqueueInput,
  type OutboxRecord,
  type OutboxStatus,
  type TransactionalOutboxStore,
} from './core/outbox.js';
export {
  buildConsentSnippet,
  type BuildSnippetInput,
} from './core/snippet-generator.js';
export {
  signHmacPayload,
  verifyHmacSignature,
  type HmacVerificationOptions,
  type HmacVerificationResult,
} from './security/hmac.js';
export { createMetaGraphCapiDispatcher } from './server.js';
