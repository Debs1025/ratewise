/**
 * Identifies the header format or component that produced a {@link RateLimitInfo}.
 */
export type RateLimitSource =
  | 'ietf'
  | 'github'
  | 'openai'
  | 'anthropic'
  | 'stripe'
  | 'discord'
  | 'standard-x'
  | 'retry-after'
  | 'limiter'
  | 'unknown';

/**
 * Token-level rate-limit quota reported by LLM APIs (e.g. OpenAI, Anthropic).
 */
export interface RateLimitTokens {
  /** Maximum token quota for the active window. */
  limit?: number;
  /** Remaining token quota in the active window. */
  remaining?: number;
  /** Timestamp when the token quota resets. */
  resetAt?: Date;
  /** Milliseconds until the token quota resets. */
  resetInMs?: number;
}

/**
 * Unified rate-limit model shared across parsing, diagnostics, formatting,
 * in-code limiting, and auto-pacing `fetch`.
 */
export interface RateLimitInfo {
  /** Whether the caller is currently rate limited. */
  limited: boolean;
  /** Maximum request quota for the active window. */
  limit?: number;
  /** Remaining requests allowed in the active window. */
  remaining?: number;
  /** Requests consumed in the active window (when explicitly reported or tracked). */
  used?: number;
  /** Timestamp when the active rate-limit window resets. */
  resetAt?: Date;
  /** Milliseconds until the active rate-limit window resets. */
  resetInMs?: number;
  /** Recommended milliseconds to wait before retrying (e.g. from `Retry-After`). */
  retryAfterMs?: number;
  /** Duration of the active rate-limit window in milliseconds. */
  windowMs?: number;
  /** Explicit retry advice from the upstream server (e.g. `Stripe-Should-Retry`). */
  shouldRetry?: boolean;
  /** Policy, resource, or bucket name (e.g. `"burst"`, `"core"`, Discord bucket hash). */
  policy?: string;
  /** Detected header convention or origin of this info. */
  source: RateLimitSource;
  /** Token quota details for LLM providers. */
  tokens?: RateLimitTokens;
  /** Matched lowercased headers used to build this object. */
  raw: Record<string, string>;
}

/**
 * Plain header map accepted by {@link parseRateLimit}.
 */
export type HeaderLike = Record<string, string | string[] | number | undefined | null>;

/**
 * Options for {@link parseRateLimit}.
 */
export interface ParseRateLimitOptions {
  /** Reference timestamp (epoch ms or `Date`) for deterministic testing. */
  now?: number | Date;
  /** HTTP status code override when parsing `Headers` or plain objects. */
  status?: number;
}

/**
 * Options for {@link explainRateLimit}.
 */
export interface ExplainOptions {
  /** Include `[source]` or `[source:policy]` suffix. Defaults to `true`. */
  includeSource?: boolean;
}

/**
 * Jitter strategy applied to wait delays.
 */
export type JitterStrategy = 'none' | 'equal' | 'full';

/**
 * Options for {@link getWaitMs}.
 */
export interface WaitOptions {
  /** Fallback wait in milliseconds when neither `retryAfterMs` nor `resetInMs` is set. */
  fallbackMs?: number;
  /** Upper bound in milliseconds for the returned wait duration. */
  maxWaitMs?: number;
  /** Jitter strategy applied to the base delay. Defaults to `'none'`. */
  jitter?: JitterStrategy;
  /** Return `undefined` when `info.shouldRetry === false`. Defaults to `true`. */
  respectShouldRetry?: boolean;
  /** Custom RNG returning a value in `[0, 1)` for deterministic testing. */
  random?: () => number;
}

/**
 * Options for {@link formatRateLimitHeaders}.
 */
export interface FormatHeadersOptions {
  /** Header standard(s) to emit. Defaults to `'ietf'`. */
  format?: 'ietf' | 'x-ratelimit' | 'both';
  /** When to emit `Retry-After`. Defaults to `'when-limited'`. */
  retryAfter?: 'when-limited' | 'always' | 'never';
  /** Reference timestamp (epoch ms or `Date`) for relative header calculations. */
  now?: number | Date;
}

/**
 * Internal state persisted by a {@link RateLimitStore} for sliding-window rate limiting.
 */
export interface SlidingWindowEntry {
  kind: 'sliding-window';
  currentCount: number;
  previousCount: number;
  windowStartMs: number;
}

/**
 * Internal state persisted by a {@link RateLimitStore} for token-bucket rate limiting.
 */
export interface TokenBucketEntry {
  kind: 'token-bucket';
  tokens: number;
  lastRefillMs: number;
}

/**
 * Union of persisted limiter state entries.
 */
export type RateLimitStoreEntry = SlidingWindowEntry | TokenBucketEntry;

/**
 * Pluggable synchronous or asynchronous backing store for {@link createLimiter}.
 */
export interface RateLimitStore {
  /** Retrieve the entry stored under `key`, or `undefined` if missing/expired. */
  get(key: string): RateLimitStoreEntry | undefined | Promise<RateLimitStoreEntry | undefined>;
  /** Persist `entry` under `key` with an optional TTL in milliseconds. */
  set(key: string, entry: RateLimitStoreEntry, ttlMs?: number): void | Promise<void>;
  /** Remove the entry stored under `key`. */
  delete(key: string): void | Promise<void>;
  /** Optional hook to remove all entries from the store. */
  clear?(): void | Promise<void>;
}

/**
 * Options for the built-in {@link MemoryStore}.
 */
export interface MemoryStoreOptions {
  /** Maximum number of keys retained before evicting oldest entries. Defaults to `10_000`. */
  maxKeys?: number;
  /** Custom clock returning epoch milliseconds. Defaults to `Date.now`. */
  now?: () => number;
}

/**
 * Rate-limiting algorithm supported by {@link createLimiter}.
 */
export type LimiterAlgorithm = 'sliding-window' | 'token-bucket';

/**
 * Configuration for {@link createLimiter}.
 */
export interface LimiterOptions {
  /** Maximum number of units allowed per `window`. */
  limit: number;
  /** Window duration in milliseconds or a duration string (e.g. `"1m"`, `"10s"`). */
  window: number | string;
  /** Algorithm to enforce limits. Defaults to `'sliding-window'`. */
  algorithm?: LimiterAlgorithm;
  /** Maximum burst capacity for `'token-bucket'`. Defaults to `limit`. */
  burst?: number;
  /** Optional policy name included on returned {@link LimiterResult} objects. */
  policy?: string;
  /** Prefix applied to keys stored in the backing store. Defaults to `'rl:'`. */
  prefix?: string;
  /** Backing store implementation. Defaults to a new `MemoryStore()`. */
  store?: RateLimitStore;
  /** Custom clock returning epoch milliseconds. Defaults to `Date.now`. */
  now?: () => number;
}

/**
 * Result returned by {@link RateLimitLimiter.consume}, `check`, and `wait`.
 * Extends {@link RateLimitInfo} so it passes directly into {@link explainRateLimit}
 * and {@link formatRateLimitHeaders}.
 */
export interface LimiterResult extends RateLimitInfo {
  /** Whether the requested cost was permitted. */
  allowed: boolean;
  /** Unprefixed rate-limit key evaluated by the limiter. */
  key: string;
}

/**
 * Options for {@link RateLimitLimiter.wait}.
 */
export interface RateLimitWaitOptions {
  /** Number of units to consume. Defaults to `1`. */
  cost?: number;
  /** Optional `AbortSignal` to cancel waiting. */
  signal?: AbortSignal;
  /** Maximum milliseconds willing to wait before throwing {@link RateLimitError}. */
  maxWaitMs?: number;
}

/**
 * Rate-limiter instance returned by {@link createLimiter}.
 */
export interface RateLimitLimiter {
  /** Consume `cost` units (default `1`) from `key` and return the updated state. */
  consume(key: string, cost?: number): Promise<LimiterResult>;
  /** Inspect whether `cost` units (default `1`) would be allowed without mutating state. */
  check(key: string, cost?: number): Promise<LimiterResult>;
  /** Wait until `cost` units are available for `key`, respecting `signal` and `maxWaitMs`. */
  wait(key: string, options?: RateLimitWaitOptions): Promise<LimiterResult>;
  /** Clear stored state for `key`. */
  reset(key: string): Promise<void>;
}

/**
 * Context passed to {@link RateLimitFetchOptions.onRateLimit}.
 */
export interface RateLimitEventContext {
  bucket: string;
  url: string;
  response: Response;
  attempt: number;
}

/**
 * Context passed to {@link RateLimitFetchOptions.onWait}.
 */
export interface RateLimitWaitContext {
  bucket: string;
  url: string;
  info: RateLimitInfo;
  reason: 'proactive' | 'retry';
  attempt: number;
}

/**
 * Configuration for {@link createRateLimitFetch}.
 */
export interface RateLimitFetchOptions {
  /** Underlying `fetch` implementation. Defaults to `globalThis.fetch`. */
  fetch?: typeof globalThis.fetch;
  /** Derive a tracking bucket key for a request. Defaults to `(url) => url.origin`. */
  bucketKey?: (url: URL, init?: RequestInit) => string;
  /** Maximum retry attempts after an initial rate-limited response. Defaults to `3`. */
  maxRetries?: number;
  /** Base exponential backoff in ms when response headers omit timing. Defaults to `1000`. */
  fallbackMs?: number;
  /** Maximum wait duration in ms before giving up on waiting/retrying. Defaults to `60_000`. */
  maxWaitMs?: number;
  /** Jitter strategy applied to wait delays. Defaults to `'none'`. */
  jitter?: JitterStrategy;
  /** Throw {@link RateLimitError} instead of returning a limited response. Defaults to `false`. */
  throwOnLimit?: boolean;
  /** Honor `Stripe-Should-Retry: false` by not retrying. Defaults to `true`. */
  respectShouldRetry?: boolean;
  /** Wait proactively before sending if the bucket's last response hit `remaining === 0`. Defaults to `true`. */
  proactive?: boolean;
  /** Callback invoked after parsing rate-limit headers from every response. */
  onRateLimit?: (info: RateLimitInfo, context: RateLimitEventContext) => void;
  /** Callback invoked right before sleeping for proactive pacing or a retry. */
  onWait?: (waitMs: number, context: RateLimitWaitContext) => void;
  /** Custom clock returning epoch milliseconds. Defaults to `Date.now`. */
  now?: () => number;
  /** Custom RNG returning a value in `[0, 1)` for deterministic testing. */
  random?: () => number;
}

/**
 * Callable `fetch` wrapper returned by {@link createRateLimitFetch}.
 */
export interface RateLimitFetch {
  (input: string | URL | Request, init?: RequestInit): Promise<Response>;
  /** Return the most recently parsed {@link RateLimitInfo} for `bucket`. */
  getState(bucket: string): RateLimitInfo | undefined;
  /** Clear all tracked bucket states. */
  clearState(): void;
}
