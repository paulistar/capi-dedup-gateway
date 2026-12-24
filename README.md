# capi-dedup-gateway

Idempotent Meta Conversions API (CAPI v24) deduplication gateway built with TypeScript, Hono, Zod, and Vitest. Designed for privacy-first server-side tracking (LGPD/GDPR), deterministic Brazilian PII SHA-256 hashing, Event Match Quality (EMQ) diagnostics, Google Consent Mode v2 snippet generation, and HMAC-SHA256 anti-replay offline CRM conversion ingestion.

## Architecture

```mermaid
flowchart LR
  Browser["Browser / GTM (Consent Mode v2)"] -->|"fbq + eventID (when granted)"| Pixel["Meta Pixel"]
  Browser -->|"POST + eventId"| Gateway["capi-dedup-gateway (Hono + Zod)"]
  CRM["CRM / Offline Webhook"] -->|"POST /api/v1/offline-conversion (HMAC-SHA256)"| HMAC["Anti-Replay Verifier"]
  HMAC -->|"Valid Timestamp + Signature"| Gateway
  Gateway --> Hasher["SHA-256 Normalizer (CAPI v24 + BR Phone +55)"]
  Hasher --> Dedup["Idempotent DedupStore (pixelId, eventName, eventId)"]
  Dedup -->|"ACCEPTED"| EMQ["EMQ Evaluator (0-10 + Missing Params)"]
  Dedup -->|"DEDUP_DROPPED"| Drop["Idempotent Drop Response"]
  EMQ --> Downstream["Meta CAPI / Downstream Queue"]
```

## Features

- **Deterministic SHA-256 Normalizer & Hasher (Meta CAPI v24 + LGPD/GDPR)**:
  - Normalizes Brazilian phone numbers (`+55` + DDD + 10/11-digit number) and international E.164 numbers.
  - Trims, strips diacritics, and lowercases `fn`, `ln`, `ct`, `st`, and `country`.
  - Strips spaces and hyphens from ZIP/CEP codes (`zp`).
  - Detects pre-hashed 64-character SHA-256 hex strings to prevent double-hashing.
  - Preserves click/browser identifiers (`fbp`, `fbc`, `lead_id`, `client_ip_address`, `client_user_agent`) unhashed as required by Meta CAPI.
- **Two-State Lease & Tiered Deduplication Store**:
  - Composite key `(pixelId, eventName, eventId)` with configurable TTL (default 48h).
  - Supports two-state `PROCESSING -> SENT` leases (`acquireLease`, `commitSent`, `releaseLease`) with fencing tokens so transient Meta CAPI `5xx` or timeouts never poison the deduplication key for 48h.
  - Includes `InMemoryDedupStore` (with a fail-loud multi-replica production guard), `RedisDedupStore` (`SET ... EX ... NX` + Lua lease scripts), `PostgresUniqueDedupStore` (`UNIQUE (pixel_id, event_name, event_id)`), and `TieredDedupStore` (with automatic fast-path cache rehydration) so Redis restarts or evictions never duplicate revenue (`Purchase`) events.
- **Transactional Outbox (`capi_outbox`) & Meta Graph Dispatcher**:
  - Includes `PostgresTransactionalOutbox` (`FOR UPDATE SKIP LOCKED`), `InMemoryTransactionalOutbox`, `drainOutboxBatch` with exponential backoff and `DEAD_LETTER` handling, typed Zod env config (`parseGatewayConfig`), and `createMetaGraphCapiDispatcher`.
- **Canonical Order Evidence Integrity Helper**:
  - Optional `orderEvidence` payload computes a deterministic SHA-256 `orderEvidenceHash` over canonicalized order items, currency, value, and terms version without exposing PII.
- **Event Match Quality (EMQ 0-10) Evaluator**:
  - Computes weighted match score (`0` to `10`), band (`Poor`, `OK`, `Good`, `Great`), covered parameters, and prioritized `missingRecommended` hints.
- **Web/GTM Snippet Generator (Google Consent Mode v2)**:
  - Initializes `ad_storage`, `analytics_storage`, `ad_user_data`, and `ad_personalization` as `denied` by default until explicit user consent.
  - Supports both standalone `SITE` and `GTM` modes with XSS-safe script serialization.
- **HMAC-SHA256 Anti-Replay Offline CRM Endpoint**:
  - `POST /api/v1/offline-conversion` validates `x-timestamp` within a configurable replay window and verifies `x-signature` using `crypto.timingSafeEqual`.

## Quickstart

```bash
npm install
cp .env.example .env
npm run dev
```

Run tests and build:

```bash
npm test
npm run typecheck
npm run build
```

Run with Docker:

```bash
docker compose up --build
```

## HTTP Endpoints

| Method | Path | Auth | Description |
| :--- | :--- | :--- | :--- |
| `GET` | `/health` | Public | Service health and deduplication counters |
| `POST` | `/api/v1/offline-conversion` | HMAC-SHA256 (`x-timestamp`, `x-signature`) | Ingests offline CRM conversions with anti-replay, deduplication, PII hashing, and EMQ scoring |
| `POST` | `/api/v1/emq/evaluate` | Public | Evaluates EMQ score (0-10) and missing recommended parameters |
| `POST` | `/api/v1/snippet/generate` | Public | Generates Consent Mode v2 Web/GTM tracking snippet |

### HMAC Signing Format

Sign `${timestampSeconds}.${rawJsonBody}` using HMAC-SHA256 with `HMAC_SECRET`:

```text
x-timestamp: 1700000000
x-signature: sha256=<hex_digest>
```

## Environment Variables

| Variable | Default | Description |
| :--- | :--- | :--- |
| `PORT` | `3000` | HTTP server port |
| `HOST` | `0.0.0.0` | HTTP bind host |
| `HMAC_SECRET` | dev fallback | Shared secret for `/api/v1/offline-conversion` |
| `HMAC_WINDOW_SECONDS` | `300` | Maximum allowed clock skew / replay window in seconds |
| `DEDUP_TTL_SECONDS` | `172800` | Deduplication key TTL in seconds (48 hours) |

## Acknowledgments

Special thanks to [Thushara Sanjeewa](https://www.linkedin.com/in/thusharadev/) for the architectural feedback on two-state `PROCESSING -> SENT` lease deduplication to avoid 48h key poisoning on transient 5xx/timeouts, durable PostgreSQL `UNIQUE (pixel_id, event_name, event_id)` revenue-event backing with transactional outbox delivery alongside Redis fast-path checks, and fail-loud single-replica guards for in-memory stores.

## License

MIT
