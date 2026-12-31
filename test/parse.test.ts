import { describe, expect, it } from 'vitest';
import { parseRateLimit, parseRetryAfter } from '../src/parse';

const NOW = 1_700_000_000_000; // 2023-11-14T22:13:20.000Z

describe('parseRetryAfter', () => {
  it('parses delta seconds (string and number)', () => {
    expect(parseRetryAfter('0', NOW)).toBe(0);
    expect(parseRetryAfter('120', NOW)).toBe(120_000);
    expect(parseRetryAfter('1.5', NOW)).toBe(1500);
    expect(parseRetryAfter(42, NOW)).toBe(42_000);
  });

  it('parses HTTP-date values relative to now', () => {
    const future = new Date(NOW + 30_000).toUTCString();
    const past = new Date(NOW - 30_000).toUTCString();
    expect(parseRetryAfter(future, NOW)).toBe(30_000);
    expect(parseRetryAfter(past, NOW)).toBe(0);
  });

  it('returns undefined for empty or invalid values', () => {
    expect(parseRetryAfter(undefined, NOW)).toBeUndefined();
    expect(parseRetryAfter(null, NOW)).toBeUndefined();
    expect(parseRetryAfter('', NOW)).toBeUndefined();
    expect(parseRetryAfter('not-a-date', NOW)).toBeUndefined();
    expect(parseRetryAfter(-5, NOW)).toBeUndefined();
  });
});

describe('parseRateLimit', () => {
  it('accepts Response, Headers, and plain objects with arrays/numbers/nulls', () => {
    const res = new Response(null, {
      status: 429,
      headers: {
        'X-RateLimit-Limit': '100',
        'X-RateLimit-Remaining': '0',
        'X-RateLimit-Reset': '60',
      },
    });
    const fromRes = parseRateLimit(res, { now: NOW });
    expect(fromRes.limited).toBe(true);
    expect(fromRes.limit).toBe(100);
    expect(fromRes.remaining).toBe(0);
    expect(fromRes.resetInMs).toBe(60_000);

    const headers = new Headers({ 'Retry-After': '15' });
    const fromHeaders = parseRateLimit(headers, { now: NOW, status: 429 });
    expect(fromHeaders.source).toBe('retry-after');
    expect(fromHeaders.retryAfterMs).toBe(15_000);
    expect(fromHeaders.limited).toBe(true);

    const fromObj = parseRateLimit(
      {
        'X-RateLimit-Limit': 50,
        'X-RateLimit-Remaining': ['45'],
        'X-Unused': null,
        'X-Missing': undefined,
        'Content-Type': 'application/json',
      },
      { now: NOW },
    );
    expect(fromObj.limit).toBe(50);
    expect(fromObj.remaining).toBe(45);
    expect(fromObj.raw['content-type']).toBeUndefined();
  });

  it('parses IETF Structured Fields and picks the most constrained entry', () => {
    const info = parseRateLimit(
      {
        RateLimit: '"daily";r=950;t=3600, "burst";r=2;t=5',
        'RateLimit-Policy': '"burst";q=10;w=10, "daily";q=1000;w=86400',
      },
      { now: NOW, status: 200 },
    );

    expect(info.source).toBe('ietf');
    expect(info.limited).toBe(false);
    expect(info.policy).toBe('burst');
    expect(info.remaining).toBe(2);
    expect(info.resetInMs).toBe(5000);
    expect(info.resetAt).toEqual(new Date(NOW + 5000));
    expect(info.limit).toBe(10);
    expect(info.windowMs).toBe(10_000);
  });

  it('picks the exhausted IETF entry with the longest reset time', () => {
    const info = parseRateLimit(
      {
        RateLimit: '"burst";r=0;t=5, "minute";r=0;t=45, "daily";r=100;t=3600',
        'RateLimit-Policy': '"burst";q=10;w=10, "minute";q=60;w=60',
      },
      { now: NOW },
    );

    expect(info.limited).toBe(true);
    expect(info.policy).toBe('minute');
    expect(info.remaining).toBe(0);
    expect(info.resetInMs).toBe(45_000);
    expect(info.limit).toBe(60);
    expect(info.windowMs).toBe(60_000);
  });

  it('parses older IETF draft RateLimit-* headers including ;w=<sec>', () => {
    const info = parseRateLimit(
      {
        'RateLimit-Limit': '100, 100;w=60',
        'RateLimit-Remaining': '12',
        'RateLimit-Reset': '20',
      },
      { now: NOW, status: 200 },
    );

    expect(info.source).toBe('ietf');
    expect(info.limit).toBe(100);
    expect(info.windowMs).toBe(60_000);
    expect(info.remaining).toBe(12);
    expect(info.resetInMs).toBe(20_000);
    expect(info.limited).toBe(false);
  });

  it('parses OpenAI headers with Go-style durations and marks limited when tokens hit 0', () => {
    const info = parseRateLimit(
      {
        'x-ratelimit-limit-requests': '500',
        'x-ratelimit-remaining-requests': '499',
        'x-ratelimit-reset-requests': '6m0s',
        'x-ratelimit-limit-tokens': '40000',
        'x-ratelimit-remaining-tokens': '0',
        'x-ratelimit-reset-tokens': '250ms',
      },
      { now: NOW, status: 200 },
    );

    expect(info.source).toBe('openai');
    expect(info.limited).toBe(true);
    expect(info.limit).toBe(500);
    expect(info.remaining).toBe(499);
    expect(info.resetInMs).toBe(360_000);
    expect(info.tokens).toEqual({
      limit: 40_000,
      remaining: 0,
      resetInMs: 250,
      resetAt: new Date(NOW + 250),
    });
  });

  it('parses Anthropic headers with input-tokens fallback and ISO-8601 resets', () => {
    const reqReset = new Date(NOW + 60_000).toISOString();
    const tokReset = new Date(NOW + 15_000).toISOString();

    const info = parseRateLimit(
      {
        'anthropic-ratelimit-requests-limit': '100',
        'anthropic-ratelimit-requests-remaining': '90',
        'anthropic-ratelimit-requests-reset': reqReset,
        'anthropic-ratelimit-input-tokens-limit': '80000',
        'anthropic-ratelimit-input-tokens-remaining': '75000',
        'anthropic-ratelimit-input-tokens-reset': tokReset,
      },
      { now: NOW, status: 200 },
    );

    expect(info.source).toBe('anthropic');
    expect(info.limited).toBe(false);
    expect(info.limit).toBe(100);
    expect(info.remaining).toBe(90);
    expect(info.resetAt).toEqual(new Date(reqReset));
    expect(info.resetInMs).toBe(60_000);
    expect(info.tokens).toEqual({
      limit: 80_000,
      remaining: 75_000,
      resetAt: new Date(tokReset),
      resetInMs: 15_000,
    });
  });

  it('prefers anthropic-ratelimit-tokens-* over input-tokens fallback', () => {
    const info = parseRateLimit(
      {
        'anthropic-ratelimit-tokens-limit': '50000',
        'anthropic-ratelimit-tokens-remaining': '0',
        'anthropic-ratelimit-input-tokens-limit': '80000',
        'anthropic-ratelimit-input-tokens-remaining': '80000',
      },
      { now: NOW, status: 200 },
    );

    expect(info.source).toBe('anthropic');
    expect(info.limited).toBe(true);
    expect(info.tokens?.limit).toBe(50_000);
    expect(info.tokens?.remaining).toBe(0);
  });

  it('parses GitHub headers with Unix epoch seconds', () => {
    const resetSec = Math.floor((NOW + 42_000) / 1000);
    const info = parseRateLimit(
      {
        'X-RateLimit-Limit': '60',
        'X-RateLimit-Remaining': '0',
        'X-RateLimit-Used': '60',
        'X-RateLimit-Reset': String(resetSec),
        'X-RateLimit-Resource': 'core',
      },
      { now: NOW, status: 403 },
    );

    expect(info.source).toBe('github');
    expect(info.limited).toBe(true);
    expect(info.limit).toBe(60);
    expect(info.remaining).toBe(0);
    expect(info.used).toBe(60);
    expect(info.policy).toBe('core');
    expect(info.resetAt).toEqual(new Date(resetSec * 1000));
    expect(info.resetInMs).toBe(42_000);
  });

  it('parses Stripe-Should-Retry and Retry-After', () => {
    const noRetry = parseRateLimit(
      { 'Stripe-Should-Retry': 'false', 'Retry-After': '5' },
      { now: NOW, status: 429 },
    );
    expect(noRetry.source).toBe('stripe');
    expect(noRetry.limited).toBe(true);
    expect(noRetry.shouldRetry).toBe(false);
    expect(noRetry.retryAfterMs).toBe(5000);

    const retry = parseRateLimit(
      { 'Stripe-Should-Retry': 'true', 'Retry-After': '2' },
      { now: NOW, status: 429 },
    );
    expect(retry.source).toBe('stripe');
    expect(retry.shouldRetry).toBe(true);
    expect(retry.retryAfterMs).toBe(2000);
  });

  it('parses Discord headers with float reset-after and bucket', () => {
    const info = parseRateLimit(
      {
        'X-RateLimit-Limit': '5',
        'X-RateLimit-Remaining': '0',
        'X-RateLimit-Reset-After': '1.250',
        'X-RateLimit-Bucket': '80c17d0f20b9',
      },
      { now: NOW, status: 429 },
    );

    expect(info.source).toBe('discord');
    expect(info.limited).toBe(true);
    expect(info.limit).toBe(5);
    expect(info.remaining).toBe(0);
    expect(info.policy).toBe('80c17d0f20b9');
    expect(info.resetInMs).toBe(1250);
    expect(info.resetAt).toEqual(new Date(NOW + 1250));
  });

  it('auto-disambiguates generic X-RateLimit-* and X-Rate-Limit-* reset values', () => {
    const unixMs = parseRateLimit(
      { 'X-RateLimit-Reset': String(NOW + 10_000) },
      { now: NOW },
    );
    expect(unixMs.source).toBe('standard-x');
    expect(unixMs.resetInMs).toBe(10_000);

    const unixSec = parseRateLimit(
      { 'X-Rate-Limit-Reset': String(Math.floor((NOW + 20_000) / 1000)) },
      { now: NOW },
    );
    expect(unixSec.source).toBe('standard-x');
    expect(unixSec.resetInMs).toBe(20_000);

    const deltaSec = parseRateLimit(
      { 'X-RateLimit-Reset': '35' },
      { now: NOW },
    );
    expect(deltaSec.resetInMs).toBe(35_000);

    const goDur = parseRateLimit(
      { 'X-RateLimit-Reset': '1m30s' },
      { now: NOW },
    );
    expect(goDur.resetInMs).toBe(90_000);

    const iso = parseRateLimit(
      { 'X-RateLimit-Reset': new Date(NOW + 5000).toISOString() },
      { now: NOW },
    );
    expect(iso.resetInMs).toBe(5000);
  });

  it('handles 429 with no headers and 200 with no headers cleanly', () => {
    const limited = parseRateLimit({}, { status: 429, now: NOW });
    expect(limited.limited).toBe(true);
    expect(limited.source).toBe('unknown');
    expect(limited.raw).toEqual({});

    const ok = parseRateLimit({ 'Content-Type': 'text/plain' }, { status: 200, now: NOW });
    expect(ok.limited).toBe(false);
    expect(ok.source).toBe('unknown');
    expect(ok.raw).toEqual({});
  });

  it('lowercases matched raw headers and respects retry-after-ms', () => {
    const info = parseRateLimit(
      { 'Retry-After-Ms': '350', 'X-Other': 'ignored' },
      { status: 429, now: NOW },
    );
    expect(info.retryAfterMs).toBe(350);
    expect(info.source).toBe('retry-after');
    expect(info.raw).toEqual({ 'retry-after-ms': '350' });
  });

  it('excludes sensitive headers from raw and ignores prototype-pollution keys', () => {
    const info = parseRateLimit(
      {
        Authorization: 'Bearer secret-token-value',
        'Proxy-Authorization': 'Basic dXNlcjpwYXNz',
        Cookie: 'session=abc123',
        'Set-Cookie': 'session=xyz789; HttpOnly',
        'X-API-Key': 'sk-super-secret',
        RateLimit: '"burst";r=1;t=5;__proto__=polluted;constructor=bad',
        ['__proto__']: 'ignored',
        constructor: 'ignored',
      },
      { now: NOW, status: 200 },
    );

    expect(info.raw).toEqual({
      ratelimit: '"burst";r=1;t=5;__proto__=polluted;constructor=bad',
    });
    expect(({} as Record<string, unknown>)['polluted']).toBeUndefined();
    expect(Object.prototype.toString).toBeTypeOf('function');
  });
});
