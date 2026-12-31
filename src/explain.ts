import { formatDuration } from './duration';
import type { ExplainOptions, JitterStrategy, RateLimitInfo, WaitOptions } from './types';

function formatQuota(remaining?: number, limit?: number, label = 'requests'): string | undefined {
  if (remaining !== undefined && limit !== undefined) {
    return `${remaining}/${limit} ${label} remaining`;
  }
  if (remaining !== undefined) {
    return `${remaining} ${label} remaining`;
  }
  if (limit !== undefined) {
    return `limit ${limit} ${label}`;
  }
  return undefined;
}

/**
 * Format a {@link RateLimitInfo} into a concise, human-readable diagnostic sentence.
 *
 * @example
 * explainRateLimit(info);
 * // "Rate limited (0/60 requests remaining); retry in 42s [github:core]."
 */
export function explainRateLimit(info: RateLimitInfo, options?: ExplainOptions): string {
  const includeSource = options?.includeSource ?? true;

  let text = info.limited ? 'Rate limited' : 'Within rate limit';

  const requestQuota = formatQuota(info.remaining, info.limit, 'requests');
  if (requestQuota) {
    text += ` (${requestQuota})`;
  }

  if (info.tokens) {
    const tokenQuota = formatQuota(info.tokens.remaining, info.tokens.limit, 'tokens');
    if (tokenQuota) {
      const tokenReset =
        info.tokens.resetInMs !== undefined
          ? ` (resets in ${formatDuration(info.tokens.resetInMs)})`
          : '';
      text += `; ${tokenQuota}${tokenReset}`;
    }
  }

  const waitMs = info.retryAfterMs ?? info.resetInMs;
  if (info.limited) {
    if (info.shouldRetry === false) {
      text += '; do not retry';
    } else if (waitMs !== undefined) {
      text += `; retry in ${formatDuration(waitMs)}`;
    }
  } else if (info.resetInMs !== undefined) {
    text += `; resets in ${formatDuration(info.resetInMs)}`;
  }

  if (includeSource && (info.source !== 'unknown' || info.policy !== undefined)) {
    const tag =
      info.source === 'unknown'
        ? info.policy!
        : info.policy
          ? `${info.source}:${info.policy}`
          : info.source;
    text += ` [${tag}]`;
  }

  return `${text}.`;
}

/**
 * Apply jitter to a base delay in milliseconds.
 */
export function applyJitter(
  baseMs: number,
  strategy: JitterStrategy,
  random: () => number = Math.random,
): number {
  const clamped = Math.max(0, baseMs);
  if (clamped === 0 || strategy === 'none') return Math.round(clamped);
  const r = random();
  if (strategy === 'equal') {
    return Math.round(clamped / 2 + r * (clamped / 2));
  }
  return Math.round(r * clamped);
}

/**
 * Compute how many milliseconds to wait before retrying based on a {@link RateLimitInfo}.
 *
 * Returns `undefined` if `respectShouldRetry` is `true` (default) and
 * `info.shouldRetry === false`, or if no timing or `fallbackMs` is available.
 */
export function getWaitMs(info: RateLimitInfo, options?: WaitOptions): number | undefined {
  const respectShouldRetry = options?.respectShouldRetry ?? true;
  if (respectShouldRetry && info.shouldRetry === false) {
    return undefined;
  }

  const base = info.retryAfterMs ?? info.resetInMs ?? options?.fallbackMs;
  if (base === undefined || !Number.isFinite(base)) {
    return undefined;
  }

  const jitter = options?.jitter ?? 'none';
  const random = options?.random ?? Math.random;
  let wait = applyJitter(base, jitter, random);

  if (options?.maxWaitMs !== undefined && wait > options.maxWaitMs) {
    wait = Math.max(0, options.maxWaitMs);
  }

  return wait;
}

function createAbortError(signal: AbortSignal): Error {
  if (signal.reason instanceof Error) return signal.reason;
  const message =
    typeof signal.reason === 'string' && signal.reason.length > 0
      ? signal.reason
      : 'The operation was aborted.';
  const err = new Error(message);
  err.name = 'AbortError';
  return err;
}

/**
 * Leak-free `AbortSignal`-aware sleep helper.
 * Removes its `abort` listener as soon as the timer settles.
 */
export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(createAbortError(signal));
  }

  if (ms <= 0) {
    return Promise.resolve();
  }

  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(createAbortError(signal!));
    };

    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);

    signal?.addEventListener('abort', onAbort, { once: true });
  });
}
