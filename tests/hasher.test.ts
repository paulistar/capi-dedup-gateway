import { describe, expect, it } from 'vitest';
import {
  normalizeAndHashCapiUserData,
  normalizeBrPhoneDigits,
  sha256Hex,
} from '../src/core/hasher.js';

describe('SHA-256 Normalizer & Hasher (Meta CAPI v24)', () => {
  it('normalizes Brazilian 11-digit mobile and 10-digit landline phones with +55', () => {
    expect(normalizeBrPhoneDigits('(11) 98765-4321')).toBe('5511987654321');
    expect(normalizeBrPhoneDigits('(11) 3456-7890')).toBe('551134567890');
    expect(normalizeBrPhoneDigits('(011) 98765-4321')).toBe('5511987654321');
    expect(normalizeBrPhoneDigits('01134567890')).toBe('551134567890');
    expect(normalizeBrPhoneDigits('+55 11 98765-4321')).toBe('5511987654321');
    expect(normalizeBrPhoneDigits('5511987654321')).toBe('5511987654321');
    expect(normalizeBrPhoneDigits('+1 (415) 555-0199')).toBe('14155550199');
  });

  it('deterministically hashes email, phone, name, city, state, and CEP', () => {
    const result = normalizeAndHashCapiUserData({
      em: '  Maria.Silva@Example.COM ',
      ph: '(11) 99999-8888',
      fn: 'João',
      ln: 'Conceição',
      ct: 'São Paulo',
      st: 'SP',
      zp: '01310-100',
      country: 'BR',
    });

    expect(result.userData.em).toEqual([sha256Hex('maria.silva@example.com')]);
    expect(result.userData.ph).toEqual([sha256Hex('5511999998888')]);
    expect(result.userData.fn).toEqual([sha256Hex('joao')]);
    expect(result.userData.ln).toEqual([sha256Hex('conceicao')]);
    expect(result.userData.ct).toEqual([sha256Hex('sao paulo')]);
    expect(result.userData.st).toEqual([sha256Hex('sp')]);
    expect(result.userData.zp).toEqual([sha256Hex('01310100')]);
    expect(result.userData.country).toEqual([sha256Hex('br')]);
    expect(result.sha256Fields).toEqual(
      expect.arrayContaining(['em', 'ph', 'fn', 'ln', 'ct', 'st', 'zp', 'country'])
    );
  });

  it('does not double-hash values that are already 64-char SHA-256 hex strings', () => {
    const preHashedEmail = sha256Hex('user@domain.com').toUpperCase();
    const result = normalizeAndHashCapiUserData({
      em: preHashedEmail,
      fbp: 'fb.1.1700000000.123456789',
      fbc: 'fb.1.1700000000.AbCdEf',
    });

    expect(result.userData.em).toEqual([preHashedEmail.toLowerCase()]);
    expect(result.userData.fbp).toBe('fb.1.1700000000.123456789');
    expect(result.userData.fbc).toBe('fb.1.1700000000.AbCdEf');
  });

  it('supports array inputs and ignores empty strings', () => {
    const result = normalizeAndHashCapiUserData({
      em: ['  first@example.com ', '', 'second@example.com'],
      ph: ['11988887777', '   '],
    });

    expect(result.userData.em).toEqual([
      sha256Hex('first@example.com'),
      sha256Hex('second@example.com'),
    ]);
    expect(result.userData.ph).toEqual([sha256Hex('5511988887777')]);
  });
});
