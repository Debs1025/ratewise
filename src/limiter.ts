import { parseDurationOrThrow } from './duration';
import { RateLimitError } from './error';
import { sleep } from './explain';
import type {
  LimiterOptions,
  LimiterResult,
  MemoryStoreOptions,
  RateLimitLimiter,
  RateLimitStore,
  RateLimitStoreEntry,
  RateLimitWaitOptions,
  SlidingWindowEntry,
  TokenBucketEntry,
} from './types';

interface StoredRecord {
  entry: RateLimitStoreEntry;
  expiresAt?: number;
}

/**
 * Built-in in-memory {@link RateLimitStore} with lazy TTL expiry and
 * oldest-first `maxKeys` eviction (default `10_000`).
 */
export class MemoryStore implements RateLimitStore {
  private readonly entries = new Map<string, StoredRecord>();
  private readonly maxKeys: number;
  private readonly now: () => number;

  constructor(options?: MemoryStoreOptions) {
    const maxKeys = options?.maxKeys ?? 10_000;
    if (!Number.isInteger(maxKeys) || maxKeys < 1) {
      throw new RangeError(`maxKeys must be a positive integer, got ${maxKeys}`);
    }
    this.maxKeys = maxKeys;
    this.now = options?.now ?? Date.now;
  }

  /** Current number of stored records (including any not-yet-pruned expired keys). */
  get size(): number {
    return this.entries.size;
  }

  get(key: string): RateLimitStoreEntry | undefined {
    const record = this.entries.get(key);
    if (!record) return undefined;

    if (record.expiresAt !== undefined && record.expiresAt <= this.now()) {
      this.entries.delete(key);
      return undefined;
    }

    // Refresh insertion order for LRU eviction.
    this.entries.delete(key);
    this.entries.set(key, record);
    return record.entry;
  }

  set(key: string, entry: RateLimitStoreEntry, ttlMs?: number): void {
    const nowMs = this.now();

    if (this.entries.has(key)) {
      this.entries.delete(key);
    } else if (this.entries.size >= this.maxKeys) {
      this.pruneExpired(nowMs);
      while (this.entries.size >= this.maxKeys) {
        const oldestKey = this.entries.keys().next().value;
        if (oldestKey === undefined) break;
        this.entries.delete(oldestKey);
      }
    }

    const record: StoredRecord = { entry };
    if (ttlMs !== undefined && Number.isFinite(ttlMs) && ttlMs >= 0) {
      record.expiresAt = nowMs + ttlMs;
    }
    this.entries.set(key, record);
  }

  delete(key: string): void {
    this.entries.delete(key);
  }

  clear(): void {
    this.entries.clear();
  }

  private pruneExpired(nowMs: number): void {
    for (const [key, record] of this.entries) {
      if (record.expiresAt !== undefined && record.expiresAt <= nowMs) {
        this.entries.delete(key);
      }
    }
  }
}

/**
 * Create an in-code rate limiter supporting O(1)-memory weighted sliding windows
 * and continuous token buckets over any sync or async {@link RateLimitStore}.
 */
export function createLimiter(options: LimiterOptions): RateLimitLimiter {
  const { limit, policy } = options;
  if (!Number.isFinite(limit) || limit <= 0) {
    throw new RangeError(`limit must be a positive finite number, got ${limit}`);
  }

  const windowMs = parseDurationOrThrow(options.window);
  if (windowMs <= 0) {
    throw new RangeError(`window must be greater than 0ms, got ${String(options.window)}`);
  }

  const algorithm = options.algorithm ?? 'sliding-window';
  const burst = options.burst ?? limit;
  if (algorithm === 'token-bucket' && (!Number.isFinite(burst) || burst <= 0)) {
    throw new RangeError(`burst must be a positive finite number, got ${burst}`);
  }

  const prefix = options.prefix ?? 'rl:';
  const store = options.store ?? new MemoryStore();
  const now = options.now ?? Date.now;
  const refillRatePerMs = limit / windowMs;

  function assertValidCost(cost: number): void {
    if (!Number.isFinite(cost) || cost < 0) {
      throw new RangeError(`cost must be a non-negative finite number, got ${cost}`);
    }
  }

  async function evaluateSlidingWindow(
    key: string,
    cost: number,
    mutate: boolean,
  ): Promise<LimiterResult> {
    const storeKey = `${prefix}${key}`;
    const nowMs = now();
    const existing = await store.get(storeKey);

    let state: SlidingWindowEntry;
    if (existing && existing.kind === 'sliding-window') {
      state = { ...existing };
      const elapsed = Math.max(0, nowMs - state.windowStartMs);
      if (elapsed >= windowMs * 2) {
        state.previousCount = 0;
        state.currentCount = 0;
        state.windowStartMs = nowMs;
      } else if (elapsed >= windowMs) {
        const windowsPassed = Math.floor(elapsed / windowMs);
        if (windowsPassed === 1) {
          state.previousCount = state.currentCount;
          state.currentCount = 0;
          state.windowStartMs += windowMs;
        } else {
          state.previousCount = 0;
          state.currentCount = 0;
          state.windowStartMs = nowMs;
        }
      }
    } else {
      state = {
        kind: 'sliding-window',
        currentCount: 0,
        previousCount: 0,
        windowStartMs: nowMs,
      };
    }

    const elapsedInWindow = Math.max(0, nowMs - state.windowStartMs);
    const prevWeight = Math.max(0, 1 - elapsedInWindow / windowMs);
    const effective = state.previousCount * prevWeight + state.currentCount;
    const allowed = effective + cost <= limit;

    if (allowed && mutate && cost > 0) {
      state.currentCount += cost;
      await store.set(storeKey, state, windowMs * 2);
    }

    const newEffective = allowed && mutate ? effective + cost : effective;
    const remaining = Math.max(0, Math.floor(limit - newEffective + 1e-9));
    const used = Math.ceil(newEffective - 1e-9);
    const windowEndMs = state.windowStartMs + windowMs;
    const resetInMs = Math.max(0, Math.ceil(windowEndMs - nowMs));

    let retryAfterMs: number | undefined;
    if (!allowed) {
      if (state.previousCount > 0 && state.currentCount + cost <= limit) {
        const neededWeight = (limit - state.currentCount - cost) / state.previousCount;
        const targetElapsed = (1 - neededWeight) * windowMs;
        retryAfterMs = Math.max(1, Math.ceil(targetElapsed - elapsedInWindow));
      } else {
        retryAfterMs = Math.max(1, resetInMs);
      }
    }

    const result: LimiterResult = {
      allowed,
      key,
      limited: !allowed,
      limit,
      remaining,
      used: Math.max(0, used),
      resetAt: new Date(nowMs + resetInMs),
      resetInMs,
      windowMs,
      source: 'limiter',
      raw: {},
    };

    if (retryAfterMs !== undefined) result.retryAfterMs = retryAfterMs;
    if (policy !== undefined) result.policy = policy;

    return result;
  }

  async function evaluateTokenBucket(
    key: string,
    cost: number,
    mutate: boolean,
  ): Promise<LimiterResult> {
    const storeKey = `${prefix}${key}`;
    const nowMs = now();
    const existing = await store.get(storeKey);

    let tokens = burst;
    let lastRefillMs = nowMs;

    if (existing && existing.kind === 'token-bucket') {
      const elapsed = Math.max(0, nowMs - existing.lastRefillMs);
      tokens = Math.min(burst, existing.tokens + elapsed * refillRatePerMs);
      lastRefillMs = nowMs;
    }

    const allowed = tokens >= cost;
    if (allowed && mutate) {
      tokens -= cost;
      const entry: TokenBucketEntry = {
        kind: 'token-bucket',
        tokens,
        lastRefillMs,
      };
      const timeToFullMs = Math.ceil((burst - tokens) / refillRatePerMs);
      await store.set(storeKey, entry, Math.max(windowMs, timeToFullMs));
    }

    const remaining = Math.max(0, Math.floor(tokens + 1e-9));
    const used = Math.max(0, Math.ceil(burst - tokens - 1e-9));
    const resetInMs = Math.max(0, Math.ceil((burst - tokens) / refillRatePerMs));
    const retryAfterMs = allowed
      ? undefined
      : Math.max(1, Math.ceil((cost - tokens) / refillRatePerMs));

    const result: LimiterResult = {
      allowed,
      key,
      limited: !allowed,
      limit: burst,
      remaining,
      used,
      resetAt: new Date(nowMs + resetInMs),
      resetInMs,
      windowMs,
      source: 'limiter',
      raw: {},
    };

    if (retryAfterMs !== undefined) result.retryAfterMs = retryAfterMs;
    if (policy !== undefined) result.policy = policy;

    return result;
  }

  function evaluate(key: string, cost: number, mutate: boolean): Promise<LimiterResult> {
    assertValidCost(cost);
    return algorithm === 'token-bucket'
      ? evaluateTokenBucket(key, cost, mutate)
      : evaluateSlidingWindow(key, cost, mutate);
  }

  return {
    consume(key: string, cost = 1): Promise<LimiterResult> {
      return evaluate(key, cost, true);
    },

    check(key: string, cost = 1): Promise<LimiterResult> {
      return evaluate(key, cost, false);
    },

    async wait(key: string, waitOptions?: RateLimitWaitOptions): Promise<LimiterResult> {
      const cost = waitOptions?.cost ?? 1;
      const signal = waitOptions?.signal;
      const maxWaitMs = waitOptions?.maxWaitMs;
      assertValidCost(cost);

      const startedAt = now();
      for (;;) {
        const result = await evaluate(key, cost, true);
        if (result.allowed) return result;

        const delayMs = result.retryAfterMs ?? result.resetInMs ?? 0;
        if (maxWaitMs !== undefined) {
          const waited = now() - startedAt;
          if (waited + delayMs > maxWaitMs) {
            throw new RateLimitError(result);
          }
        }

        await sleep(delayMs, signal);
      }
    },

    async reset(key: string): Promise<void> {
      await store.delete(`${prefix}${key}`);
    },
  };
}
