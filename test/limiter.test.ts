import { describe, expect, it } from 'vitest';
import { RateLimitError } from '../src/error';
import { explainRateLimit } from '../src/explain';
import { formatRateLimitHeaders } from '../src/headers';
import { MemoryStore, createLimiter } from '../src/limiter';
import type { RateLimitStore, RateLimitStoreEntry } from '../src/types';

describe('MemoryStore', () => {
  it('expires entries lazily based on TTL', () => {
    let time = 1000;
    const store = new MemoryStore({ now: () => time });
    const entry: RateLimitStoreEntry = {
      kind: 'token-bucket',
      tokens: 5,
      lastRefillMs: time,
    };

    store.set('a', entry, 500);
    expect(store.get('a')).toEqual(entry);

    time = 1500;
    expect(store.get('a')).toBeUndefined();
    expect(store.size).toBe(0);
  });

  it('evicts oldest keys when exceeding maxKeys', () => {
    const store = new MemoryStore({ maxKeys: 2 });
    const mk = (tokens: number): RateLimitStoreEntry => ({
      kind: 'token-bucket',
      tokens,
      lastRefillMs: 0,
    });

    store.set('a', mk(1));
    store.set('b', mk(2));
    // Touch 'a' so 'b' becomes oldest
    store.get('a');
    store.set('c', mk(3));

    expect(store.size).toBe(2);
    expect(store.get('b')).toBeUndefined();
    expect(store.get('a')?.kind).toBe('token-bucket');
    expect(store.get('c')?.kind).toBe('token-bucket');
  });
});

describe('createLimiter (sliding-window)', () => {
  it('smooths window boundaries to prevent 2x burst spikes', async () => {
    let time = 0;
    const limiter = createLimiter({
      limit: 10,
      window: '10s',
      algorithm: 'sliding-window',
      policy: 'api',
      now: () => time,
    });

    // Exhaust 10 requests in the first window.
    for (let i = 0; i < 10; i++) {
      const res = await limiter.consume('user:1');
      expect(res.allowed).toBe(true);
      expect(res.source).toBe('limiter');
      expect(res.key).toBe('user:1');
    }

    const blocked = await limiter.consume('user:1');
    expect(blocked.allowed).toBe(false);
    expect(blocked.limited).toBe(true);
    expect(blocked.remaining).toBe(0);
    expect(explainRateLimit(blocked)).toContain('Rate limited');
    expect(formatRateLimitHeaders(blocked)['Retry-After']).toBeDefined();

    // Advance 5s into the second window (weight = 0.5 of previous 10 = 5 carried over).
    time = 15_000;
    const peek = await limiter.check('user:1');
    expect(peek.allowed).toBe(true);
    expect(peek.remaining).toBe(5);

    // Only 5 more requests should be allowed, not 10!
    for (let i = 0; i < 5; i++) {
      expect((await limiter.consume('user:1')).allowed).toBe(true);
    }
    const smoothedBlock = await limiter.consume('user:1');
    expect(smoothedBlock.allowed).toBe(false);
    expect(smoothedBlock.retryAfterMs).toBeGreaterThan(0);

    // Reset clears key state immediately.
    await limiter.reset('user:1');
    expect((await limiter.consume('user:1')).remaining).toBe(9);
  });
});

describe('createLimiter (token-bucket)', () => {
  it('supports burst capacity and continuous fractional refill', async () => {
    let time = 0;
    const limiter = createLimiter({
      limit: 10,
      window: '10s', // 1 token per second
      burst: 15,
      algorithm: 'token-bucket',
      now: () => time,
    });

    const first = await limiter.consume('ip:1', 15);
    expect(first.allowed).toBe(true);
    expect(first.remaining).toBe(0);
    expect(first.limit).toBe(15);

    const denied = await limiter.consume('ip:1', 2);
    expect(denied.allowed).toBe(false);
    expect(denied.retryAfterMs).toBe(2000);

    // Wait 1.5s -> 1.5 tokens refilled (still not enough for cost 2).
    time = 1500;
    const stillDenied = await limiter.consume('ip:1', 2);
    expect(stillDenied.allowed).toBe(false);
    expect(stillDenied.retryAfterMs).toBe(500);

    // Wait another 0.5s -> 2 tokens available.
    time = 2000;
    expect((await limiter.consume('ip:1', 2)).allowed).toBe(true);
  });

  it('works with custom async RateLimitStore', async () => {
    const backing = new Map<string, RateLimitStoreEntry>();
    const asyncStore: RateLimitStore = {
      async get(key) {
        return backing.get(key);
      },
      async set(key, entry) {
        backing.set(key, entry);
      },
      async delete(key) {
        backing.delete(key);
      },
    };

    const limiter = createLimiter({
      limit: 2,
      window: 1000,
      prefix: 'custom:',
      store: asyncStore,
    });

    expect((await limiter.consume('k')).allowed).toBe(true);
    expect(backing.has('custom:k')).toBe(true);
    expect((await limiter.consume('k')).allowed).toBe(true);
    expect((await limiter.consume('k')).allowed).toBe(false);
    await limiter.reset('k');
    expect(backing.has('custom:k')).toBe(false);
  });

  it('wait() sleeps until allowed and throws RateLimitError when exceeding maxWaitMs', async () => {
    const limiter = createLimiter({
      limit: 1,
      window: 40,
      algorithm: 'token-bucket',
    });

    await limiter.consume('wait:1');
    await expect(limiter.wait('wait:1', { maxWaitMs: 5 })).rejects.toThrow(RateLimitError);

    const waited = await limiter.wait('wait:1', { maxWaitMs: 250 });
    expect(waited.allowed).toBe(true);
  });

  it('wait() cancels cleanly via AbortSignal', async () => {
    const limiter = createLimiter({
      limit: 1,
      window: 5000,
      algorithm: 'token-bucket',
    });
    await limiter.consume('abort:1');

    const controller = new AbortController();
    const pending = limiter.wait('abort:1', { signal: controller.signal });
    setTimeout(() => controller.abort(new Error('cancelled')), 10);
    await expect(pending).rejects.toThrow('cancelled');
  });
});
