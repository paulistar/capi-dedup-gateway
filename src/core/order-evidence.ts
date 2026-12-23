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

function sortCanonical(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(sortCanonical);
  }
  if (value !== null && typeof value === 'object') {
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const entry = (value as Record<string, unknown>)[key];
      if (entry !== undefined) {
        sorted[key] = sortCanonical(entry);
      }
    }
    return sorted;
  }
  return value;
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
