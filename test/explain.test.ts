import { describe, expect, it } from 'vitest';
import { RateLimitError } from '../src/error';
import { explainRateLimit, getWaitMs, sleep } from '../src/explain';
import type { RateLimitInfo } from '../src/types';

describe('explainRateLimit', () => {
  it('formats a rate-limited GitHub diagnostic with source and policy', () => {
    const info: RateLimitInfo = {
      limited: true,
      limit: 60,
      remaining: 0,
      resetInMs: 42_000,
      policy: 'core',
      source: 'github',
      raw: {},
    };
    expect(explainRateLimit(info)).toBe(
      'Rate limited (0/60 requests remaining); retry in 42s [github:core].',
    );
    expect(explainRateLimit(info, { includeSource: false })).toBe(
      'Rate limited (0/60 requests remaining); retry in 42s.',
    );
  });

  it('includes token counts for LLM responses', () => {
    const info: RateLimitInfo = {
      limited: true,
      limit: 500,
      remaining: 498,
      resetInMs: 1000,
      source: 'openai',
      tokens: {
        limit: 40_000,
        remaining: 0,
        resetInMs: 250,
      },
      raw: {},
    };
    expect(explainRateLimit(info)).toBe(
      'Rate limited (498/500 requests remaining); 0/40000 tokens remaining (resets in 250ms); retry in 1s [openai].',
    );
  });

  it('reports do not retry when shouldRetry is false', () => {
    const info: RateLimitInfo = {
      limited: true,
      shouldRetry: false,
      retryAfterMs: 5000,
      source: 'stripe',
      raw: {},
    };
    expect(explainRateLimit(info)).toBe('Rate limited; do not retry [stripe].');
  });

  it('formats non-limited responses', () => {
    const info: RateLimitInfo = {
      limited: false,
      limit: 100,
      remaining: 80,
      resetInMs: 15_000,
      source: 'ietf',
      policy: 'default',
      raw: {},
    };
    expect(explainRateLimit(info)).toBe(
      'Within rate limit (80/100 requests remaining); resets in 15s [ietf:default].',
    );
  });
});

describe('getWaitMs', () => {
  it('prefers retryAfterMs over resetInMs and fallbackMs', () => {
    const info: RateLimitInfo = {
      limited: true,
      retryAfterMs: 2000,
      resetInMs: 10_000,
      source: 'retry-after',
      raw: {},
    };
    expect(getWaitMs(info, { fallbackMs: 500 })).toBe(2000);
  });

  it('returns undefined when shouldRetry is false and respectShouldRetry is true', () => {
    const info: RateLimitInfo = {
      limited: true,
      shouldRetry: false,
      retryAfterMs: 3000,
      source: 'stripe',
      raw: {},
    };
    expect(getWaitMs(info)).toBeUndefined();
    expect(getWaitMs(info, { respectShouldRetry: false })).toBe(3000);
  });

  it('supports equal and full jitter deterministically and clamps to maxWaitMs', () => {
    const info: RateLimitInfo = {
      limited: true,
      resetInMs: 1000,
      source: 'standard-x',
      raw: {},
    };
    expect(getWaitMs(info, { jitter: 'none' })).toBe(1000);
    expect(getWaitMs(info, { jitter: 'equal', random: () => 0 })).toBe(500);
    expect(getWaitMs(info, { jitter: 'equal', random: () => 0.5 })).toBe(750);
    expect(getWaitMs(info, { jitter: 'full', random: () => 0.25 })).toBe(250);
    expect(getWaitMs(info, { maxWaitMs: 400 })).toBe(400);
  });
});

describe('sleep', () => {
  it('resolves immediately for <= 0 and rejects immediately if aborted', async () => {
    await expect(sleep(0)).resolves.toBeUndefined();

    const controller = new AbortController();
    controller.abort(new Error('already aborted'));
    await expect(sleep(1000, controller.signal)).rejects.toThrow('already aborted');
  });

  it('aborts promptly and cleans up abort listener on resolve', async () => {
    const controller = new AbortController();
    let removed = false;
    const origRemove = controller.signal.removeEventListener.bind(controller.signal);
    controller.signal.removeEventListener = ((...args: Parameters<typeof origRemove>) => {
      removed = true;
      return origRemove(...args);
    }) as typeof origRemove;

    await sleep(5, controller.signal);
    expect(removed).toBe(true);

    const abortController = new AbortController();
    const pending = sleep(5000, abortController.signal);
    abortController.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
  });
});

describe('RateLimitError', () => {
  it('carries info, retryAfterMs, status, response, and defaults message to explainRateLimit', () => {
    const info: RateLimitInfo = {
      limited: true,
      limit: 60,
      remaining: 0,
      resetInMs: 42_000,
      policy: 'core',
      source: 'github',
      raw: {},
    };
    const response = new Response('Too Many Requests', { status: 429 });
    const err = new RateLimitError(info, { response });

    expect(err).toBeInstanceOf(Error);
    expect(err).toBeInstanceOf(RateLimitError);
    expect(err.name).toBe('RateLimitError');
    expect(err.info).toBe(info);
    expect(err.retryAfterMs).toBe(42_000);
    expect(err.status).toBe(429);
    expect(err.response).toBe(response);
    expect(err.message).toBe(explainRateLimit(info));
  });
});
