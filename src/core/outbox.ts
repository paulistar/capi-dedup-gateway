import { randomUUID } from 'node:crypto';
import type { CapiDispatcher } from '../app.js';
import type { SqlQueryExecutor } from './dedup-store.js';

export type OutboxStatus = 'PENDING' | 'PROCESSING' | 'SENT' | 'DEAD_LETTER';

export interface OutboxRecord {
  id: string;
  pixelId: string;
  eventName: string;
  eventId: string;
  payload: Record<string, unknown>;
  status: OutboxStatus;
  attempts: number;
  nextAttemptAtMs: number;
  lastError?: string;
  createdAtMs: number;
  sentAtMs?: number;
}

export interface OutboxEnqueueInput {
  pixelId: string;
  eventName: string;
  eventId: string;
  payload: Record<string, unknown>;
}

export interface TransactionalOutboxStore {
  enqueue(input: OutboxEnqueueInput): Promise<{ enqueued: boolean; record?: OutboxRecord }>;
  claimBatch(limit?: number): Promise<OutboxRecord[]>;
  markSent(id: string): Promise<boolean>;
  markRetryOrDeadLetter(
    id: string,
    errorMessage: string,
    options?: { maxAttempts?: number; retryable?: boolean; delayMs?: number }
  ): Promise<OutboxStatus>;
}

export const CAPI_OUTBOX_MIGRATION_SQL = `
CREATE TABLE IF NOT EXISTS capi_outbox (
  id BIGSERIAL PRIMARY KEY,
  pixel_id TEXT NOT NULL,
  event_name TEXT NOT NULL,
  event_id TEXT NOT NULL,
  payload JSONB NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('PENDING', 'PROCESSING', 'SENT', 'DEAD_LETTER')),
  attempts INT NOT NULL DEFAULT 0,
  next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  sent_at TIMESTAMPTZ,
  CONSTRAINT capi_outbox_unique_event UNIQUE (pixel_id, event_name, event_id)
);

CREATE INDEX IF NOT EXISTS idx_capi_outbox_pending
  ON capi_outbox (status, next_attempt_at)
  WHERE status IN ('PENDING', 'PROCESSING');
`.trim();

export function computeExponentialBackoffMs(
  attempt: number,
  baseMs = 1_000,
  maxMs = 300_000
): number {
  const safeAttempt = Math.max(1, attempt);
  const exp = baseMs * 2 ** (safeAttempt - 1);
  return Math.min(maxMs, exp);
}

export class InMemoryTransactionalOutbox implements TransactionalOutboxStore {
  private readonly records = new Map<string, OutboxRecord>();
  private readonly dedupIndex = new Set<string>();

  constructor(private readonly now: () => number = () => Date.now()) {}

  private compositeKey(pixelId: string, eventName: string, eventId: string): string {
    const p = pixelId.trim();
    const n = eventName.trim();
    const id = eventId.trim();
    return `${p.length}:${p}:${n.length}:${n}:${id.length}:${id}`;
  }

  async enqueue(input: OutboxEnqueueInput): Promise<{ enqueued: boolean; record?: OutboxRecord }> {
    const key = this.compositeKey(input.pixelId, input.eventName, input.eventId);
    if (this.dedupIndex.has(key)) {
      return { enqueued: false };
    }
    this.dedupIndex.add(key);

    const nowMs = this.now();
    const record: OutboxRecord = {
      id: randomUUID(),
      pixelId: input.pixelId.trim(),
      eventName: input.eventName.trim(),
      eventId: input.eventId.trim(),
      payload: input.payload,
      status: 'PENDING',
      attempts: 0,
      nextAttemptAtMs: nowMs,
      createdAtMs: nowMs,
    };
    this.records.set(record.id, record);
    return { enqueued: true, record };
  }

  async claimBatch(limit = 20, leaseMs = 60_000): Promise<OutboxRecord[]> {
    const nowMs = this.now();
    const claimed: OutboxRecord[] = [];

    for (const rec of this.records.values()) {
      if (claimed.length >= limit) break;
      const isDuePending = rec.status === 'PENDING' && rec.nextAttemptAtMs <= nowMs;
      const isExpiredLease = rec.status === 'PROCESSING' && rec.nextAttemptAtMs <= nowMs;
      if (isDuePending || isExpiredLease) {
        rec.status = 'PROCESSING';
        rec.attempts += 1;
        rec.nextAttemptAtMs = nowMs + leaseMs;
        claimed.push({ ...rec });
      }
    }
    return claimed;
  }

  async markSent(id: string): Promise<boolean> {
    const rec = this.records.get(id);
    if (!rec || rec.status !== 'PROCESSING') return false;
    rec.status = 'SENT';
    rec.sentAtMs = this.now();
    return true;
  }

  async markRetryOrDeadLetter(
    id: string,
    errorMessage: string,
    options: { maxAttempts?: number; retryable?: boolean; delayMs?: number } = {}
  ): Promise<OutboxStatus> {
    const rec = this.records.get(id);
    if (!rec) return 'DEAD_LETTER';
    if (rec.status !== 'PROCESSING') return rec.status;
    const maxAttempts = options.maxAttempts ?? 5;
    const retryable = options.retryable ?? true;

    rec.lastError = errorMessage;
    if (!retryable || rec.attempts >= maxAttempts) {
      rec.status = 'DEAD_LETTER';
      return 'DEAD_LETTER';
    }

    const delayMs = options.delayMs ?? computeExponentialBackoffMs(rec.attempts);
    rec.status = 'PENDING';
    rec.nextAttemptAtMs = this.now() + delayMs;
    return 'PENDING';
  }

  async getRecord(id: string): Promise<OutboxRecord | undefined> {
    return this.records.get(id);
  }
}

interface PostgresOutboxRow {
  id: string | number;
  pixel_id: string;
  event_name: string;
  event_id: string;
  payload: Record<string, unknown>;
  status: OutboxStatus;
  attempts: number;
  next_attempt_at: string | Date;
  last_error: string | null;
  created_at: string | Date;
  sent_at: string | Date | null;
}

function mapOutboxRow(row: PostgresOutboxRow): OutboxRecord {
  return {
    id: String(row.id),
    pixelId: row.pixel_id,
    eventName: row.event_name,
    eventId: row.event_id,
    payload: row.payload,
    status: row.status,
    attempts: row.attempts,
    nextAttemptAtMs: new Date(row.next_attempt_at).getTime(),
    lastError: row.last_error ?? undefined,
    createdAtMs: new Date(row.created_at).getTime(),
    sentAtMs: row.sent_at ? new Date(row.sent_at).getTime() : undefined,
  };
}

export class PostgresTransactionalOutbox implements TransactionalOutboxStore {
  constructor(
    private readonly db: SqlQueryExecutor,
    private readonly now: () => number = () => Date.now()
  ) {}

  async enqueue(input: OutboxEnqueueInput): Promise<{ enqueued: boolean; record?: OutboxRecord }> {
    const sql = `
      INSERT INTO capi_outbox (pixel_id, event_name, event_id, payload, status)
      VALUES ($1, $2, $3, $4::jsonb, 'PENDING')
      ON CONFLICT (pixel_id, event_name, event_id) DO NOTHING
      RETURNING *
    `;
    const res = await this.db.query<PostgresOutboxRow>(sql, [
      input.pixelId.trim(),
      input.eventName.trim(),
      input.eventId.trim(),
      JSON.stringify(input.payload),
    ]);
    if (res.rows.length === 0) {
      return { enqueued: false };
    }
    return { enqueued: true, record: mapOutboxRow(res.rows[0]) };
  }

  async claimBatch(limit = 20, leaseMs = 60_000): Promise<OutboxRecord[]> {
    const nowMs = this.now();
    const nowIso = new Date(nowMs).toISOString();
    const leaseUntilIso = new Date(nowMs + leaseMs).toISOString();
    const sql = `
      WITH candidate AS (
        SELECT id
        FROM capi_outbox
        WHERE status IN ('PENDING', 'PROCESSING') AND next_attempt_at <= $1
        ORDER BY created_at ASC
        FOR UPDATE SKIP LOCKED
        LIMIT $2
      )
      UPDATE capi_outbox o
      SET status = 'PROCESSING',
          attempts = o.attempts + 1,
          next_attempt_at = $3
      FROM candidate c
      WHERE o.id = c.id
      RETURNING o.*
    `;
    const res = await this.db.query<PostgresOutboxRow>(sql, [nowIso, limit, leaseUntilIso]);
    return res.rows.map(mapOutboxRow);
  }

  async markSent(id: string): Promise<boolean> {
    const nowIso = new Date(this.now()).toISOString();
    const res = await this.db.query<PostgresOutboxRow>(
      `UPDATE capi_outbox SET status = 'SENT', sent_at = $2 WHERE id = $1 AND status = 'PROCESSING' RETURNING id`,
      [id, nowIso]
    );
    return res.rows.length > 0;
  }

  async markRetryOrDeadLetter(
    id: string,
    errorMessage: string,
    options: { maxAttempts?: number; retryable?: boolean; delayMs?: number } = {}
  ): Promise<OutboxStatus> {
    const maxAttempts = options.maxAttempts ?? 5;
    const retryable = options.retryable ?? true;
    const nowMs = this.now();
    const explicitDelayMs = options.delayMs;

    const sql =
      explicitDelayMs !== undefined
        ? `
      UPDATE capi_outbox
      SET status = CASE
            WHEN $2 = false OR attempts >= $3 THEN 'DEAD_LETTER'
            ELSE 'PENDING'
          END,
          last_error = $4,
          next_attempt_at = $5
      WHERE id = $1 AND status = 'PROCESSING'
      RETURNING status
    `
        : `
      UPDATE capi_outbox
      SET status = CASE
            WHEN $2 = false OR attempts >= $3 THEN 'DEAD_LETTER'
            ELSE 'PENDING'
          END,
          last_error = $4,
          next_attempt_at = $5::timestamptz + (LEAST(300000, 1000 * POWER(2, GREATEST(attempts - 1, 0))) * INTERVAL '1 millisecond')
      WHERE id = $1 AND status = 'PROCESSING'
      RETURNING status
    `;
    const params =
      explicitDelayMs !== undefined
        ? [id, retryable, maxAttempts, errorMessage, new Date(nowMs + explicitDelayMs).toISOString()]
        : [id, retryable, maxAttempts, errorMessage, new Date(nowMs).toISOString()];
    const res = await this.db.query<{ status: OutboxStatus }>(sql, params);
    return res.rows[0]?.status ?? 'DEAD_LETTER';
  }
}

export interface DrainOutboxSummary {
  claimed: number;
  sent: number;
  retried: number;
  deadLettered: number;
}

export async function drainOutboxBatch(
  outbox: TransactionalOutboxStore,
  dispatcher: CapiDispatcher,
  options: { batchSize?: number; maxAttempts?: number } = {}
): Promise<DrainOutboxSummary> {
  const claimed = await outbox.claimBatch(options.batchSize ?? 20);
  const summary: DrainOutboxSummary = {
    claimed: claimed.length,
    sent: 0,
    retried: 0,
    deadLettered: 0,
  };

  for (const record of claimed) {
    try {
      const result = await dispatcher(record.payload);
      if (result.ok) {
        await outbox.markSent(record.id);
        summary.sent += 1;
        continue;
      }

      const retryable =
        result.retryable === true || result.status >= 500 || result.status === 429;
      const nextStatus = await outbox.markRetryOrDeadLetter(
        record.id,
        `Upstream HTTP ${result.status}`,
        {
          maxAttempts: options.maxAttempts,
          retryable,
          delayMs: computeExponentialBackoffMs(record.attempts),
        }
      );
      if (nextStatus === 'DEAD_LETTER') {
        summary.deadLettered += 1;
      } else {
        summary.retried += 1;
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const nextStatus = await outbox.markRetryOrDeadLetter(record.id, message, {
        maxAttempts: options.maxAttempts,
        retryable: true,
        delayMs: computeExponentialBackoffMs(record.attempts),
      });
      if (nextStatus === 'DEAD_LETTER') {
        summary.deadLettered += 1;
      } else {
        summary.retried += 1;
      }
    }
  }

  return summary;
}
