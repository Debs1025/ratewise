import type { FormatHeadersOptions, RateLimitInfo } from './types';

function toTimestampMs(now?: number | Date): number {
  if (now === undefined) return Date.now();
  return now instanceof Date ? now.getTime() : now;
}

function escapeQuoted(value: string): string {
  return value.replace(/[\r\n]/g, '').replace(/\\/g, '\\\\').replace(/"/g, '\\"');
}

function resolveResetMs(info: RateLimitInfo, nowMs: number): number | undefined {
  if (info.resetInMs !== undefined) return Math.max(0, info.resetInMs);
  if (info.resetAt !== undefined) return Math.max(0, info.resetAt.getTime() - nowMs);
  return undefined;
}

/**
 * Format a {@link RateLimitInfo} into standard HTTP rate-limit headers that
 * cleanly round-trip back through `parseRateLimit()`.
 *
 * @example
 * const headers = formatRateLimitHeaders(result, { format: 'both' });
 * return new Response('Too Many Requests', { status: 429, headers });
 */
export function formatRateLimitHeaders(
  info: RateLimitInfo,
  options?: FormatHeadersOptions,
): Record<string, string> {
  const format = options?.format ?? 'ietf';
  const retryAfterMode = options?.retryAfter ?? 'when-limited';
  const nowMs = toTimestampMs(options?.now);
  const headers: Record<string, string> = {};

  const resetInMs = resolveResetMs(info, nowMs);
  const resetSec = resetInMs !== undefined ? Math.max(0, Math.ceil(resetInMs / 1000)) : undefined;
  const emitIetf = format === 'ietf' || format === 'both';
  const emitX = format === 'x-ratelimit' || format === 'both';

  if (emitIetf) {
    const policyName = escapeQuoted(info.policy ?? 'default');
    const rlParams: string[] = [];
    if (info.remaining !== undefined) rlParams.push(`r=${Math.max(0, Math.trunc(info.remaining))}`);
    if (resetSec !== undefined) rlParams.push(`t=${resetSec}`);
    if (rlParams.length > 0) {
      headers['RateLimit'] = `"${policyName}";${rlParams.join(';')}`;
    }

    if (info.limit !== undefined) {
      const policyParams: string[] = [`q=${Math.max(0, Math.trunc(info.limit))}`];
      if (info.windowMs !== undefined) {
        policyParams.push(`w=${Math.max(1, Math.round(info.windowMs / 1000))}`);
      }
      headers['RateLimit-Policy'] = `"${policyName}";${policyParams.join(';')}`;
    }
  }

  if (emitX) {
    if (info.limit !== undefined) {
      headers['X-RateLimit-Limit'] = String(Math.max(0, Math.trunc(info.limit)));
    }
    if (info.remaining !== undefined) {
      headers['X-RateLimit-Remaining'] = String(Math.max(0, Math.trunc(info.remaining)));
    }
    if (info.resetAt !== undefined) {
      headers['X-RateLimit-Reset'] = String(Math.ceil(info.resetAt.getTime() / 1000));
    } else if (resetInMs !== undefined) {
      headers['X-RateLimit-Reset'] = String(Math.ceil((nowMs + resetInMs) / 1000));
    }
  }

  const shouldEmitRetryAfter =
    retryAfterMode === 'always' ||
    (retryAfterMode === 'when-limited' && info.limited);

  if (shouldEmitRetryAfter) {
    const retryMs = info.retryAfterMs ?? resetInMs;
    if (retryMs !== undefined) {
      headers['Retry-After'] = String(Math.max(0, Math.ceil(retryMs / 1000)));
    }
  }

  return headers;
}
