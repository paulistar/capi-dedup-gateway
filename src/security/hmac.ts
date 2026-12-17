import { createHmac, timingSafeEqual } from 'node:crypto';

export interface HmacVerificationOptions {
  secret: string;
  timestampHeader?: string;
  signatureHeader?: string;
  rawBody: string;
  windowSeconds?: number;
  nowSeconds?: number;
}

export interface HmacVerificationResult {
  valid: boolean;
  reason?: 'MISSING_HEADERS' | 'INVALID_TIMESTAMP' | 'TIMESTAMP_EXPIRED' | 'SIGNATURE_MISMATCH';
}

const HEX_64_REGEX = /^[a-f0-9]{64}$/i;

export function signHmacPayload(
  secret: string,
  timestamp: number | string,
  rawBody: string
): string {
  return createHmac('sha256', secret)
    .update(`${String(timestamp).trim()}.${rawBody}`, 'utf8')
    .digest('hex');
}

function parseTimestampSeconds(raw: string): number | null {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    return null;
  }
  const num = Number(trimmed);
  if (!Number.isSafeInteger(num) || num <= 0) {
    return null;
  }
  // Support both unix seconds (10 digits) and unix milliseconds (13 digits)
  return trimmed.length >= 13 ? Math.floor(num / 1000) : num;
}

function normalizeSignatureHex(rawSignature: string): string | null {
  const trimmed = rawSignature.trim();
  const hex = trimmed.startsWith('sha256=') ? trimmed.slice(7) : trimmed;
  if (!HEX_64_REGEX.test(hex)) {
    return null;
  }
  return hex.toLowerCase();
}

export function verifyHmacSignature(options: HmacVerificationOptions): HmacVerificationResult {
  const {
    secret,
    timestampHeader,
    signatureHeader,
    rawBody,
    windowSeconds = 300,
    nowSeconds = Math.floor(Date.now() / 1000),
  } = options;

  if (!timestampHeader || !signatureHeader) {
    return { valid: false, reason: 'MISSING_HEADERS' };
  }

  const parsedTs = parseTimestampSeconds(timestampHeader);
  if (parsedTs === null) {
    return { valid: false, reason: 'INVALID_TIMESTAMP' };
  }

  if (Math.abs(nowSeconds - parsedTs) > windowSeconds) {
    return { valid: false, reason: 'TIMESTAMP_EXPIRED' };
  }

  const providedHex = normalizeSignatureHex(signatureHeader);
  if (!providedHex) {
    return { valid: false, reason: 'SIGNATURE_MISMATCH' };
  }

  const expectedHex = signHmacPayload(secret, timestampHeader.trim(), rawBody);
  const providedBuf = Buffer.from(providedHex, 'hex');
  const expectedBuf = Buffer.from(expectedHex, 'hex');

  if (providedBuf.length !== expectedBuf.length) {
    return { valid: false, reason: 'SIGNATURE_MISMATCH' };
  }

  if (!timingSafeEqual(providedBuf, expectedBuf)) {
    return { valid: false, reason: 'SIGNATURE_MISMATCH' };
  }

  return { valid: true };
}
