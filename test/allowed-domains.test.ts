import { describe, expect, it } from 'vitest';
import {
  findInvalidDomainTokens,
  isLocalDevHost,
  isRequestHostAllowed,
  normalizeDomainHost,
  parseAllowedDomains,
  validateDomainLockConfig,
} from '../src/shared/allowed-domains';

describe('allowed-domains', () => {
  it('normalizes pasted URLs, ports, uppercase, and trailing slashes', () => {
    expect(normalizeDomainHost('https://Pay.Example.COM/settings?tab=1')).toBe('pay.example.com');
    expect(normalizeDomainHost('http://pay.example.com:8443/')).toBe('pay.example.com');
    expect(normalizeDomainHost('pay.example.com.')).toBe('pay.example.com');
    expect(normalizeDomainHost('*.example.com')).toBeNull();
    expect(normalizeDomainHost('not-a-domain')).toBeNull();
    expect(normalizeDomainHost('')).toBeNull();
  });

  it('parses newline, comma, JSON array, and deduplicates domains', () => {
    expect(
      parseAllowedDomains('https://pay.example.com, app.example.com\nPAY.EXAMPLE.COM;'),
    ).toEqual(['pay.example.com', 'app.example.com']);
    expect(parseAllowedDomains('["pay.example.com","shop.example.org"]')).toEqual([
      'pay.example.com',
      'shop.example.org',
    ]);
    expect(findInvalidDomainTokens('pay.example.com, bad_host, *.evil.com')).toEqual([
      'bad_host',
      '*.evil.com',
    ]);
  });

  it('allows everything when disabled or empty, blocks other hosts when enabled, always allows local dev', () => {
    expect(isRequestHostAllowed('demo.workers.dev', [], false)).toBe(true);
    expect(isRequestHostAllowed('demo.workers.dev', ['pay.example.com'], false)).toBe(true);
    expect(isRequestHostAllowed('demo.workers.dev', [], true)).toBe(true);

    expect(isRequestHostAllowed('pay.example.com', ['pay.example.com'], true)).toBe(true);
    expect(isRequestHostAllowed('PAY.EXAMPLE.COM:443', ['pay.example.com'], true)).toBe(true);
    expect(isRequestHostAllowed('demo.workers.dev', ['pay.example.com'], true)).toBe(false);
    expect(isRequestHostAllowed('evil.example.com', ['pay.example.com'], true)).toBe(false);

    expect(isLocalDevHost('localhost:8787')).toBe(true);
    expect(isLocalDevHost('127.0.0.1:5173')).toBe(true);
    expect(isLocalDevHost('[::1]:8787')).toBe(true);
    expect(isRequestHostAllowed('localhost:8787', ['pay.example.com'], true)).toBe(true);
    expect(isRequestHostAllowed('127.0.0.1:8787', ['pay.example.com'], true)).toBe(true);
  });

  it('prevents self-lockout when enabling domain lock without current host', () => {
    expect(
      validateDomainLockConfig({
        enabled: true,
        allowedDomains: [],
        currentHost: 'pay.example.com',
      }).ok,
    ).toBe(false);

    expect(
      validateDomainLockConfig({
        enabled: true,
        allowedDomains: ['other.example.com'],
        currentHost: 'pay.example.com',
      }).ok,
    ).toBe(false);

    expect(
      validateDomainLockConfig({
        enabled: true,
        allowedDomains: ['pay.example.com'],
        currentHost: 'pay.example.com',
      }).ok,
    ).toBe(true);

    // Local dev can save production domain safely
    expect(
      validateDomainLockConfig({
        enabled: true,
        allowedDomains: ['pay.example.com'],
        currentHost: '127.0.0.1',
      }).ok,
    ).toBe(true);

    // Disabled always passes
    expect(
      validateDomainLockConfig({
        enabled: false,
        allowedDomains: [],
        currentHost: 'pay.example.com',
      }).ok,
    ).toBe(true);
  });
});
