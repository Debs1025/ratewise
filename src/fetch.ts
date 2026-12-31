import { RateLimitError } from './error';
import { applyJitter, getWaitMs, sleep } from './explain';
import { parseRateLimit } from './parse';
import type {
  RateLimitFetch,
  RateLimitFetchOptions,
  RateLimitInfo,
} from './types';

const SENSITIVE_QUERY_PARAMS = new Set([
  'api_key',
  'apikey',
  'token',
  'access_token',
  'id_token',
  'refresh_token',
  'client_secret',
  'secret',
  'password',
  'passwd',
  'key',
  'sig',
  'signature',
  'auth',
  'authorization',
  'x-amz-signature',
  'x-amz-security-token',
  'x-goog-signature',
]);

function sanitizeUrlForContext(url: URL): string {
  const safe = new URL(url.toString());
  if (safe.username) safe.username = '';
  if (safe.password) safe.password = '';
  for (const param of Array.from(safe.searchParams.keys())) {
    if (SENSITIVE_QUERY_PARAMS.has(param.toLowerCase())) {
      safe.searchParams.set(param, '[REDACTED]');
    }
  }
  return safe.toString();
}

function resolveUrl(input: string | URL | Request): URL {
  if (input instanceof URL) return input;
  if (typeof input === 'string') return new URL(input);
  return new URL(input.url);
}

/**
 * Create a drop-in `fetch` wrapper that automatically parses rate-limit headers,
 * paces subsequent requests per bucket, retries `429` (and `503` with `Retry-After`),
 * honors `Stripe-Should-Retry: false`, drains retried response bodies, and supports
 * `AbortSignal` cancellation.
 */
export function createRateLimitFetch(options?: RateLimitFetchOptions): RateLimitFetch {
  const fetchImpl = options?.fetch ?? globalThis.fetch;
  const bucketKey = options?.bucketKey ?? ((url: URL) => url.origin);
  const maxRetries = options?.maxRetries ?? 3;
  const fallbackMs = options?.fallbackMs ?? 1000;
  const maxWaitMs = options?.maxWaitMs ?? 60_000;
  if (!Number.isInteger(maxRetries) || maxRetries < 0) {
    throw new RangeError(`maxRetries must be a non-negative integer, got ${maxRetries}`);
  }
  if (!Number.isFinite(fallbackMs) || fallbackMs < 0) {
    throw new RangeError(`fallbackMs must be a non-negative finite number, got ${fallbackMs}`);
  }
  if (!Number.isFinite(maxWaitMs) || maxWaitMs < 0) {
    throw new RangeError(`maxWaitMs must be a non-negative finite number, got ${maxWaitMs}`);
  }
  const jitter = options?.jitter ?? 'none';
  const throwOnLimit = options?.throwOnLimit ?? false;
  const respectShouldRetry = options?.respectShouldRetry ?? true;
  const proactive = options?.proactive ?? true;
  const now = options?.now ?? Date.now;
  const random = options?.random ?? Math.random;

  const states = new Map<string, RateLimitInfo>();

  const wrappedFetch = async function rateLimitFetch(
    input: string | URL | Request,
    init?: RequestInit,
  ): Promise<Response> {
    const url = resolveUrl(input);
    const safeUrl = sanitizeUrlForContext(url);
    const bucket = bucketKey(url, init);
    const signal =
      (init?.signal ??
        (typeof Request !== 'undefined' && input instanceof Request
          ? input.signal
          : undefined)) ??
      undefined;

    // Proactive pacing when the bucket's previous response exhausted its quota.
    if (proactive) {
      const previous = states.get(bucket);
      if (
        previous &&
        previous.remaining === 0 &&
        previous.resetAt !== undefined
      ) {
        const waitMs = previous.resetAt.getTime() - now();
        if (waitMs > 0) {
          if (waitMs > maxWaitMs) {
            if (throwOnLimit) {
              throw new RateLimitError(previous);
            }
          } else {
            options?.onWait?.(waitMs, {
              bucket,
              url: safeUrl,
              info: previous,
              reason: 'proactive',
              attempt: 0,
            });
            await sleep(waitMs, signal);
          }
        }
      }
    }

    for (let attempt = 0; ; attempt++) {
      const response = await fetchImpl(input, init);
      const info = parseRateLimit(response, { now: now() });

      if (info.source !== 'unknown' || response.status === 429) {
        states.set(bucket, info);
      }

      options?.onRateLimit?.(info, {
        bucket,
        url: safeUrl,
        response,
        attempt,
      });

      const isRetryableStatus =
        response.status === 429 ||
        (response.status === 503 && info.retryAfterMs !== undefined);

      if (!isRetryableStatus) {
        return response;
      }

      const cannotRetry =
        (respectShouldRetry && info.shouldRetry === false) ||
        attempt >= maxRetries;

      if (cannotRetry) {
        if (throwOnLimit) {
          await response.body?.cancel().catch(() => {});
          throw new RateLimitError(info, { status: response.status, response });
        }
        return response;
      }

      let waitMs: number | undefined;
      if (info.retryAfterMs !== undefined || info.resetInMs !== undefined) {
        waitMs = getWaitMs(info, { jitter, respectShouldRetry, random });
      } else {
        waitMs = applyJitter(fallbackMs * 2 ** attempt, jitter, random);
      }

      if (waitMs === undefined || waitMs > maxWaitMs) {
        if (throwOnLimit) {
          await response.body?.cancel().catch(() => {});
          throw new RateLimitError(info, { status: response.status, response });
        }
        return response;
      }

      // Cancel body stream to avoid leaking sockets in Node/undici.
      await response.body?.cancel().catch(() => {});

      options?.onWait?.(waitMs, {
        bucket,
        url: safeUrl,
        info,
        reason: 'retry',
        attempt,
      });

      await sleep(waitMs, signal);
    }
  } as RateLimitFetch;

  wrappedFetch.getState = (bucket: string): RateLimitInfo | undefined =>
    states.get(bucket);

  wrappedFetch.clearState = (): void => {
    states.clear();
  };

  return wrappedFetch;
}
