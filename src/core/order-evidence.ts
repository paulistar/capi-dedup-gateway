import { createHash, timingSafeEqual } from 'node:crypto';

export interface OrderEvidenceItem {
  id: string;
  quantity: number;
  itemPrice: number;
}

export interface OrderEvidenceSnapshot {
  orderId: string;
  currency: string;
  value: number;
  items: OrderEvidenceItem[];
  termsVersion?: string;
  mandateId?: string;
}

function sortCanonical(value: unknown, seen = new WeakSet<object>()): unknown {
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new Error('CANONICAL_JSON_NON_FINITE_NUMBER');
    }
    return Object.is(value, -0) ? 0 : value;
  }
  if (typeof value === 'bigint' || typeof value === 'function' || typeof value === 'symbol') {
    throw new Error(`CANONICAL_JSON_UNSUPPORTED_TYPE:${typeof value}`);
  }
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) {
      throw new Error('CANONICAL_JSON_INVALID_DATE');
    }
    return value.toISOString();
  }
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (seen.has(value)) {
    throw new Error('CANONICAL_JSON_CIRCULAR_REFERENCE');
  }
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((item) => sortCanonical(item, seen));
    }
    const obj = value as Record<string, unknown>;
    const sorted = Object.create(null) as Record<string, unknown>;
    for (const key of Object.keys(obj).sort()) {
      const entry = obj[key];
      if (entry !== undefined) {
        Object.defineProperty(sorted, key, {
          value: sortCanonical(entry, seen),
          enumerable: true,
          writable: true,
          configurable: true,
        });
      }
    }
    return sorted;
  } finally {
    seen.delete(value);
  }
}

export function canonicalizeJson(value: unknown): string {
  return JSON.stringify(sortCanonical(value));
}

export function computeOrderEvidenceHash(snapshot: OrderEvidenceSnapshot): string {
  const canonicalPayload = canonicalizeJson({
    orderId: snapshot.orderId.trim(),
    currency: snapshot.currency.trim().toUpperCase(),
    value: snapshot.value,
    items: snapshot.items.map((item) => ({
      id: item.id.trim(),
      quantity: item.quantity,
      itemPrice: item.itemPrice,
    })),
    termsVersion: snapshot.termsVersion?.trim(),
    mandateId: snapshot.mandateId?.trim(),
  });
  return createHash('sha256').update(canonicalPayload, 'utf8').digest('hex');
}

export function verifyOrderEvidenceHash(
  snapshot: OrderEvidenceSnapshot,
  expectedHash: string
): boolean {
  const computed = computeOrderEvidenceHash(snapshot);
  const normalizedExpected = expectedHash.trim().toLowerCase();
  if (computed.length !== normalizedExpected.length) {
    return false;
  }
  return timingSafeEqual(
    Buffer.from(computed, 'utf8'),
    Buffer.from(normalizedExpected, 'utf8')
  );
}
