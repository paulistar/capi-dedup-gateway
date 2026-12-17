export { createApp, type CreateAppOptions } from './app.js';
export {
  buildCompositeDedupKey,
  InMemoryDedupStore,
  RedisDedupStore,
  type DedupKey,
  type DedupResult,
  type DedupStats,
  type DedupStatus,
  type DedupStore,
  type InMemoryDedupStoreOptions,
  type RedisLikeClient,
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
  buildConsentSnippet,
  type BuildSnippetInput,
} from './core/snippet-generator.js';
export {
  signHmacPayload,
  verifyHmacSignature,
  type HmacVerificationOptions,
  type HmacVerificationResult,
} from './security/hmac.js';
