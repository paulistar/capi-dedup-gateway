import { createHash } from 'node:crypto';

const SHA256_HEX_REGEX = /^[a-f0-9]{64}$/i;

export interface CapiUserDataInput {
  em?: string | string[];
  ph?: string | string[];
  fn?: string | string[];
  ln?: string | string[];
  ct?: string | string[];
  st?: string | string[];
  zp?: string | string[];
  country?: string | string[];
  external_id?: string | string[];
  client_ip_address?: string;
  client_user_agent?: string;
  fbp?: string;
  fbc?: string;
  lead_id?: string | number;
}

export interface NormalizedCapiUserData {
  em?: string[];
  ph?: string[];
  fn?: string[];
  ln?: string[];
  ct?: string[];
  st?: string[];
  zp?: string[];
  country?: string[];
  external_id?: string[];
  client_ip_address?: string;
  client_user_agent?: string;
  fbp?: string;
  fbc?: string;
  lead_id?: string | number;
}

export interface HashUserDataResult {
  userData: NormalizedCapiUserData;
  sha256Fields: string[];
}

export function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function toTrimmedArray(value?: string | string[]): string[] {
  if (value === undefined) return [];
  return (Array.isArray(value) ? value : [value])
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
}

function stripDiacriticsLower(value: string): string {
  return value
    .trim()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase();
}

function hashIfNeeded(normalized: string): string {
  if (SHA256_HEX_REGEX.test(normalized)) {
    return normalized.toLowerCase();
  }
  return sha256Hex(normalized);
}

/**
 * Normalizes phone numbers to digits-only E.164 (without leading '+'),
 * defaulting 10-digit (landline) and 11-digit (mobile) Brazilian numbers to country code 55.
 */
export function normalizeBrPhoneDigits(rawPhone: string): string {
  const trimmed = rawPhone.trim();
  const digits = trimmed.replace(/\D/g, '');
  if (!digits) return '';
  if (trimmed.startsWith('+')) {
    return digits;
  }
  if (digits.startsWith('55') && digits.length >= 12) {
    return digits;
  }
  const withoutLeadingZero =
    digits.startsWith('0') && (digits.length === 11 || digits.length === 12)
      ? digits.slice(1)
      : digits;
  if (withoutLeadingZero.length === 10 || withoutLeadingZero.length === 11) {
    return `55${withoutLeadingZero}`;
  }
  return withoutLeadingZero;
}

/**
 * Normalizes and deterministically hashes user_data fields according to Meta CAPI v24
 * and LGPD/GDPR data minimization guidelines.
 */
export function normalizeAndHashCapiUserData(raw: CapiUserDataInput): HashUserDataResult {
  const userData: NormalizedCapiUserData = {};
  const sha256Fields: string[] = [];

  const emails = toTrimmedArray(raw.em).map((val) =>
    SHA256_HEX_REGEX.test(val) ? val.toLowerCase() : sha256Hex(val.trim().toLowerCase())
  );
  if (emails.length > 0) {
    userData.em = emails;
    sha256Fields.push('em');
  }

  const phones = toTrimmedArray(raw.ph)
    .map((val) => (SHA256_HEX_REGEX.test(val) ? val.toLowerCase() : normalizeBrPhoneDigits(val)))
    .filter((val) => val.length > 0)
    .map((val) => hashIfNeeded(val));
  if (phones.length > 0) {
    userData.ph = phones;
    sha256Fields.push('ph');
  }

  const textFields = ['fn', 'ln', 'ct', 'st', 'country'] as const;
  for (const field of textFields) {
    const values = toTrimmedArray(raw[field])
      .map((val) => (SHA256_HEX_REGEX.test(val) ? val.toLowerCase() : stripDiacriticsLower(val)))
      .filter((val) => val.length > 0)
      .map((val) => hashIfNeeded(val));
    if (values.length > 0) {
      userData[field] = values;
      sha256Fields.push(field);
    }
  }

  const zipCodes = toTrimmedArray(raw.zp)
    .map((val) =>
      SHA256_HEX_REGEX.test(val) ? val.toLowerCase() : val.replace(/[\s-]/g, '').toLowerCase()
    )
    .filter((val) => val.length > 0)
    .map((val) => hashIfNeeded(val));
  if (zipCodes.length > 0) {
    userData.zp = zipCodes;
    sha256Fields.push('zp');
  }

  const externalIds = toTrimmedArray(raw.external_id)
    .map((val) => (SHA256_HEX_REGEX.test(val) ? val.toLowerCase() : val.trim()))
    .filter((val) => val.length > 0)
    .map((val) => hashIfNeeded(val));
  if (externalIds.length > 0) {
    userData.external_id = externalIds;
    sha256Fields.push('external_id');
  }

  if (raw.client_ip_address?.trim()) {
    userData.client_ip_address = raw.client_ip_address.trim();
  }
  if (raw.client_user_agent?.trim()) {
    userData.client_user_agent = raw.client_user_agent.trim();
  }
  if (raw.fbp?.trim()) {
    userData.fbp = raw.fbp.trim();
  }
  if (raw.fbc?.trim()) {
    userData.fbc = raw.fbc.trim();
  }
  if (raw.lead_id !== undefined && String(raw.lead_id).trim().length > 0) {
    userData.lead_id = raw.lead_id;
  }

  return { userData, sha256Fields };
}
