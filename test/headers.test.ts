import { describe, expect, it } from 'vitest';
import { formatRateLimitHeaders } from '../src/headers';
import { parseRateLimit } from '../src/parse';
import type { RateLimitInfo } from '../src/types';

const NOW = 1_700_000_000_000;

describe('formatRateLimitHeaders', () => {
  it('formats IETF headers and round-trips cleanly through parseRateLimit', () => {
    const info: RateLimitInfo = {
      limited: false,
      limit: 100,
      remaining: 42,
      resetAt: new Date(NOW + 15_000),
      resetInMs: 15_000,
      windowMs: 60_000,
      policy: 'api',
      source: 'limiter',
      raw: {},
    };

    const headers = formatRateLimitHeaders(info, { format: 'ietf', now: NOW });
    expect(headers).toEqual({
      RateLimit: '"api";r=42;t=15',
      'RateLimit-Policy': '"api";q=100;w=60',
    });

    const parsed = parseRateLimit(headers, { now: NOW, status: 200 });
    expect(parsed.source).toBe('ietf');
    expect(parsed.limited).toBe(false);
    expect(parsed.policy).toBe('api');
    expect(parsed.limit).toBe(100);
    expect(parsed.remaining).toBe(42);
    expect(parsed.windowMs).toBe(60_000);
    expect(parsed.resetInMs).toBe(15_000);
  });

  it('formats X-RateLimit headers and round-trips cleanly', () => {
    const info: RateLimitInfo = {
      limited: true,
      limit: 50,
      remaining: 0,
      resetAt: new Date(NOW + 30_000),
      resetInMs: 30_000,
      retryAfterMs: 30_000,
      source: 'limiter',
      raw: {},
    };

    const headers = formatRateLimitHeaders(info, { format: 'x-ratelimit', now: NOW });
    expect(headers).toEqual({
      'X-RateLimit-Limit': '50',
      'X-RateLimit-Remaining': '0',
      'X-RateLimit-Reset': String(Math.ceil((NOW + 30_000) / 1000)),
      'Retry-After': '30',
    });

    const parsed = parseRateLimit(headers, { now: NOW, status: 429 });
    expect(parsed.source).toBe('standard-x');
    expect(parsed.limited).toBe(true);
    expect(parsed.limit).toBe(50);
    expect(parsed.remaining).toBe(0);
    expect(parsed.resetInMs).toBe(30_000);
    expect(parsed.retryAfterMs).toBe(30_000);
  });

  it('supports both format and Retry-After modes', () => {
    const limited: RateLimitInfo = {
      limited: true,
      limit: 10,
      remaining: 0,
      resetInMs: 5000,
      retryAfterMs: 5000,
      source: 'limiter',
      raw: {},
    };

    const both = formatRateLimitHeaders(limited, {
      format: 'both',
      retryAfter: 'never',
      now: NOW,
    });
    expect(both['RateLimit']).toBe('"default";r=0;t=5');
    expect(both['RateLimit-Policy']).toBe('"default";q=10');
    expect(both['X-RateLimit-Limit']).toBe('10');
    expect(both['Retry-After']).toBeUndefined();

    const ok: RateLimitInfo = {
      limited: false,
      limit: 10,
      remaining: 8,
      resetInMs: 5000,
      source: 'limiter',
      raw: {},
    };
    const alwaysRetry = formatRateLimitHeaders(ok, {
      format: 'ietf',
      retryAfter: 'always',
      now: NOW,
    });
    expect(alwaysRetry['Retry-After']).toBe('5');
  });
});
