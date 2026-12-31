import { describe, expect, it, vi } from 'vitest';
import { RateLimitError } from '../src/error';
import { createRateLimitFetch } from '../src/fetch';

describe('createRateLimitFetch', () => {
  it('retries 429 and 503-with-Retry-After and cancels retried response bodies', async () => {
    let calls = 0;
    const cancelSpy = vi.fn().mockResolvedValue(undefined);

    const mockFetch = vi.fn(async () => {
      calls++;
      if (calls === 1) {
        const body = new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('rate limited'));
          },
          cancel: cancelSpy,
        });
        return new Response(body, {
          status: 429,
          headers: { 'Retry-After': '0' },
        });
      }
      if (calls === 2) {
        return new Response('unavailable', {
          status: 503,
          headers: { 'Retry-After-Ms': '5' },
        });
      }
      return new Response('ok', {
        status: 200,
        headers: {
          'X-RateLimit-Limit': '10',
          'X-RateLimit-Remaining': '9',
        },
      });
    }) as unknown as typeof fetch;

    const waits: Array<{ reason: string; ms: number }> = [];
    const rlFetch = createRateLimitFetch({
      fetch: mockFetch,
      onWait: (ms, ctx) => waits.push({ reason: ctx.reason, ms }),
    });

    const res = await rlFetch('https://api.example.com/data');
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('ok');
    expect(mockFetch).toHaveBeenCalledTimes(3);
    expect(cancelSpy).toHaveBeenCalledTimes(1);
    expect(waits).toEqual([
      { reason: 'retry', ms: 0 },
      { reason: 'retry', ms: 5 },
    ]);
    expect(rlFetch.getState('https://api.example.com')?.remaining).toBe(9);

    rlFetch.clearState();
    expect(rlFetch.getState('https://api.example.com')).toBeUndefined();
  });

  it('does not retry 503 when Retry-After is missing', async () => {
    const mockFetch = vi.fn(async () => new Response('down', { status: 503 })) as unknown as typeof fetch;
    const rlFetch = createRateLimitFetch({ fetch: mockFetch });

    const res = await rlFetch('https://api.example.com/health');
    expect(res.status).toBe(503);
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('respects Stripe-Should-Retry: false', async () => {
    const mockFetch = vi.fn(
      async () =>
        new Response('blocked', {
          status: 429,
          headers: {
            'Stripe-Should-Retry': 'false',
            'Retry-After': '1',
          },
        }),
    ) as unknown as typeof fetch;

    const rlFetch = createRateLimitFetch({ fetch: mockFetch });
    const res = await rlFetch('https://api.stripe.com/v1/charges');
    expect(res.status).toBe(429);
    expect(mockFetch).toHaveBeenCalledTimes(1);

    const throwingFetch = createRateLimitFetch({ fetch: mockFetch, throwOnLimit: true });
    await expect(throwingFetch('https://api.stripe.com/v1/charges')).rejects.toThrow(
      RateLimitError,
    );
  });

  it('proactively paces next request when bucket remaining hits 0 with future resetAt', async () => {
    const nowTime = 1_700_000_000_000;
    let calls = 0;

    const mockFetch = vi.fn(async () => {
      calls++;
      return new Response('ok', {
        status: 200,
        headers: {
          'X-RateLimit-Limit': '1',
          'X-RateLimit-Remaining': calls === 1 ? '0' : '1',
          'X-RateLimit-Reset': String(Math.floor((nowTime + 20) / 1000) + 0),
          'RateLimit': calls === 1 ? '"default";r=0;t=0.02' : '"default";r=1;t=1',
        },
      });
    }) as unknown as typeof fetch;

    const waits: Array<{ reason: string; ms: number }> = [];
    const rlFetch = createRateLimitFetch({
      fetch: mockFetch,
      now: () => nowTime,
      onWait: (ms, ctx) => waits.push({ reason: ctx.reason, ms }),
    });

    await rlFetch('https://api.example.com/1');
    await rlFetch('https://api.example.com/2');

    expect(mockFetch).toHaveBeenCalledTimes(2);
    expect(waits).toEqual([{ reason: 'proactive', ms: 20 }]);
  });

  it('uses exponential fallback when 429 omits headers and stops at maxRetries', async () => {
    const mockFetch = vi.fn(
      async () => new Response('too many', { status: 429 }),
    ) as unknown as typeof fetch;

    const waits: number[] = [];
    const rlFetch = createRateLimitFetch({
      fetch: mockFetch,
      maxRetries: 2,
      fallbackMs: 5,
      onWait: (ms) => waits.push(ms),
    });

    const res = await rlFetch('https://api.example.com/limited');
    expect(res.status).toBe(429);
    expect(mockFetch).toHaveBeenCalledTimes(3);
    expect(waits).toEqual([5, 10]);
  });

  it('aborts retry sleep via AbortSignal', async () => {
    const mockFetch = vi.fn(
      async () =>
        new Response('too many', {
          status: 429,
          headers: { 'Retry-After': '10' },
        }),
    ) as unknown as typeof fetch;

    const controller = new AbortController();
    const rlFetch = createRateLimitFetch({
      fetch: mockFetch,
      onWait: () => {
        setTimeout(() => controller.abort(new Error('user aborted')), 5);
      },
    });

    await expect(
      rlFetch('https://api.example.com/slow', { signal: controller.signal }),
    ).rejects.toThrow('user aborted');
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('supports custom bucketKey and onRateLimit callback', async () => {
    const seenBuckets: string[] = [];
    const mockFetch = vi.fn(
      async () =>
        new Response('ok', {
          status: 200,
          headers: { 'X-RateLimit-Remaining': '7' },
        }),
    ) as unknown as typeof fetch;

    const rlFetch = createRateLimitFetch({
      fetch: mockFetch,
      bucketKey: (url) => `${url.origin}${url.pathname}`,
      onRateLimit: (info, ctx) => {
        expect(info.remaining).toBe(7);
        seenBuckets.push(ctx.bucket);
      },
    });

    await rlFetch('https://api.example.com/a');
    await rlFetch('https://api.example.com/b');
    expect(seenBuckets).toEqual([
      'https://api.example.com/a',
      'https://api.example.com/b',
    ]);
  });

  it('redacts URL credentials and sensitive query params in callback contexts', async () => {
    let calls = 0;
    const mockFetch = vi.fn(async () => {
      calls++;
      if (calls === 1) {
        return new Response('limited', {
          status: 429,
          headers: { 'Retry-After': '0' },
        });
      }
      return new Response('ok', { status: 200 });
    }) as unknown as typeof fetch;

    const seenUrls: string[] = [];
    const rlFetch = createRateLimitFetch({
      fetch: mockFetch,
      onRateLimit: (_info, ctx) => seenUrls.push(ctx.url),
      onWait: (_ms, ctx) => seenUrls.push(ctx.url),
    });

    await rlFetch(
      'https://user:supersecret@api.example.com/v1/data?api_key=sk-live-123&token=tok-456&page=2',
    );

    expect(seenUrls.length).toBe(3);
    for (const url of seenUrls) {
      expect(url).not.toContain('supersecret');
      expect(url).not.toContain('sk-live-123');
      expect(url).not.toContain('tok-456');
      expect(url).toContain('api_key=%5BREDACTED%5D');
      expect(url).toContain('token=%5BREDACTED%5D');
      expect(url).toContain('page=2');
    }
  });
});
