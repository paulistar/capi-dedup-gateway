import { describe, expect, it } from 'vitest';
import { classifyEmqBand, evaluateEmq } from '../src/core/emq.js';
import { buildConsentSnippet } from '../src/core/snippet-generator.js';

describe('EMQ Calculator', () => {
  it('scores full userData as Great (10) with zero missing parameters', () => {
    const result = evaluateEmq({
      em: ['abc'],
      ph: ['def'],
      fbc: 'fb.1.1.xyz',
      fbp: 'fb.1.1.123',
      fn: ['john'],
      ln: ['doe'],
      external_id: ['ext1'],
      client_ip_address: '1.2.3.4',
      client_user_agent: 'Mozilla/5.0',
    });

    expect(result.score).toBe(10);
    expect(result.band).toBe('Great');
    expect(result.missingRecommended).toHaveLength(0);
  });

  it('scores partial userData and lists missing parameters ordered by weight', () => {
    const result = evaluateEmq({
      em: ['abc'],
      fbp: 'fb.1.1.123',
    });

    expect(result.score).toBe(4.5);
    expect(result.band).toBe('OK');
    expect(result.coveredParameters).toEqual(['em', 'fbp']);
    expect(result.missingRecommended[0]?.parameter).toBe('ph');
    expect(result.missingRecommended.some((m) => m.parameter === 'fbc')).toBe(true);
  });

  it('classifies EMQ bands accurately across thresholds', () => {
    expect(classifyEmqBand(null)).toBe('N/A');
    expect(classifyEmqBand(2.0)).toBe('Poor');
    expect(classifyEmqBand(4.5)).toBe('OK');
    expect(classifyEmqBand(6.5)).toBe('Good');
    expect(classifyEmqBand(8.5)).toBe('Great');
  });
});

describe('Consent Mode v2 Snippet Generator', () => {
  it('sets all Google Consent Mode v2 flags to denied by default in SITE mode', () => {
    const snippet = buildConsentSnippet({
      pixelId: '1234567890',
      mode: 'SITE',
      capiEndpointUrl: 'https://gateway.example.com/api/v1/events',
    });

    expect(snippet).toContain("gtag('consent', 'default'");
    expect(snippet).toContain("ad_storage: 'denied'");
    expect(snippet).toContain("analytics_storage: 'denied'");
    expect(snippet).toContain("ad_user_data: 'denied'");
    expect(snippet).toContain("ad_personalization: 'denied'");
    expect(snippet).toContain("fbq('consent', 'revoke')");
    expect(snippet).not.toContain('googletagmanager.com/gtm.js');
  });

  it('includes GTM loader after Consent Mode default in GTM mode and escapes XSS characters', () => {
    const snippet = buildConsentSnippet({
      pixelId: 'px_safe_123',
      mode: 'GTM',
      gtmContainerId: 'GTM-ABC1234',
      capiEndpointUrl: 'https://gateway.example.com/collect?a=1&b=2',
    });

    expect(snippet).toContain('googletagmanager.com/gtm.js');
    expect(snippet).toContain('GTM-ABC1234');
    expect(snippet).toContain('\\u0026');
    expect(snippet.indexOf("gtag('consent', 'default'")).toBeLessThan(
      snippet.indexOf('googletagmanager.com/gtm.js')
    );
  });
});
