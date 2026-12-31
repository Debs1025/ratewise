import { parseDuration } from './duration';
import type {
  HeaderLike,
  ParseRateLimitOptions,
  RateLimitInfo,
  RateLimitSource,
  RateLimitTokens,
} from './types';

const NUMBER_RE = /^\d+(?:\.\d+)?$/;

const DANGEROUS_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

const RATE_LIMIT_HEADER_NAMES = new Set([
  'ratelimit',
  'ratelimit-policy',
  'ratelimit-limit',
  'ratelimit-remaining',
  'ratelimit-reset',
  'retry-after',
  'retry-after-ms',
  'stripe-should-retry',
]);

function isRateLimitHeader(name: string): boolean {
  return (
    RATE_LIMIT_HEADER_NAMES.has(name) ||
    name.startsWith('x-ratelimit-') ||
    name.startsWith('x-rate-limit-') ||
    name.startsWith('anthropic-ratelimit-')
  );
}

function toTimestampMs(now?: number | Date): number {
  if (now === undefined) return Date.now();
  return now instanceof Date ? now.getTime() : now;
}

function parseFiniteNumber(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  if (trimmed.length === 0) return undefined;
  const num = Number(trimmed);
  return Number.isFinite(num) && num >= 0 ? num : undefined;
}

function parseInteger(value: string | undefined): number | undefined {
  const num = parseFiniteNumber(value);
  return num === undefined ? undefined : Math.trunc(num);
}

function isResponse(input: unknown): input is Response {
  return (
    typeof Response !== 'undefined' &&
    input instanceof Response
  );
}

function isHeaders(input: unknown): input is Headers {
  return (
    typeof Headers !== 'undefined' &&
    input instanceof Headers
  );
}

function normalizeHeaders(input: Response | Headers | HeaderLike): {
  headers: Record<string, string>;
  status?: number;
} {
  const headers: Record<string, string> = {};
  let status: number | undefined;

  if (isResponse(input)) {
    status = input.status;
    input.headers.forEach((value, key) => {
      headers[key.toLowerCase()] = value;
    });
  } else if (isHeaders(input)) {
    input.forEach((value, key) => {
      headers[key.toLowerCase()] = value;
    });
  } else {
    for (const [key, value] of Object.entries(input)) {
      if (value === undefined || value === null) continue;
      const lower = key.toLowerCase();
      if (DANGEROUS_KEYS.has(lower)) continue;
      if (Array.isArray(value)) {
        const joined = value.filter((v) => v !== '').join(', ');
        if (joined.length > 0) headers[lower] = joined;
      } else {
        headers[lower] = String(value);
      }
    }
  }

  return { headers, status };
}

function collectRaw(headers: Record<string, string>): Record<string, string> {
  const raw: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    if (isRateLimitHeader(key)) {
      raw[key] = value;
    }
  }
  return raw;
}

/**
 * Parse an RFC 9110 `Retry-After` header value into milliseconds.
 *
 * Supports both delta-seconds (e.g. `"120"`, `"1.5"`) and HTTP-date strings
 * (e.g. `"Wed, 21 Oct 2015 07:28:00 GMT"`).
 */
export function parseRetryAfter(
  value: string | number | null | undefined,
  nowMs: number = Date.now(),
): number | undefined {
  if (value === undefined || value === null) return undefined;

  if (typeof value === 'number') {
    return Number.isFinite(value) && value >= 0 ? Math.round(value * 1000) : undefined;
  }

  const trimmed = value.trim();
  if (trimmed.length === 0) return undefined;

  if (NUMBER_RE.test(trimmed)) {
    const seconds = Number(trimmed);
    return Number.isFinite(seconds) && seconds >= 0 ? Math.round(seconds * 1000) : undefined;
  }

  const parsedDate = Date.parse(trimmed);
  if (Number.isFinite(parsedDate)) {
    return Math.max(0, parsedDate - nowMs);
  }

  return undefined;
}

/**
 * Auto-disambiguate reset header values:
 * - Unix milliseconds (`>= 1e12`)
 * - Unix seconds (`>= 1e9 && < 1e12`)
 * - Delta seconds (`< 1e9`)
 * - Go/human duration strings (`"6m0s"`, `"250ms"`)
 * - ISO-8601 / HTTP date strings
 */
function parseResetValue(
  value: string | undefined,
  nowMs: number,
  preferDuration = false,
): { resetAt?: Date; resetInMs?: number } {
  if (value === undefined) return {};
  const trimmed = value.trim();
  if (trimmed.length === 0) return {};

  if (preferDuration) {
    const durationMs = parseDuration(trimmed);
    if (durationMs !== undefined) {
      const rounded = Math.round(durationMs);
      return { resetAt: new Date(nowMs + rounded), resetInMs: rounded };
    }
  }

  if (NUMBER_RE.test(trimmed)) {
    const num = Number(trimmed);
    if (!Number.isFinite(num) || num < 0) return {};

    if (num >= 1e12) {
      const resetAt = new Date(num);
      return { resetAt, resetInMs: Math.max(0, resetAt.getTime() - nowMs) };
    }
    if (num >= 1e9) {
      const resetAt = new Date(num * 1000);
      return { resetAt, resetInMs: Math.max(0, resetAt.getTime() - nowMs) };
    }
    const resetInMs = Math.round(num * 1000);
    return { resetAt: new Date(nowMs + resetInMs), resetInMs };
  }

  if (!preferDuration) {
    const durationMs = parseDuration(trimmed);
    if (durationMs !== undefined) {
      const rounded = Math.round(durationMs);
      return { resetAt: new Date(nowMs + rounded), resetInMs: rounded };
    }
  }

  const parsedDate = Date.parse(trimmed);
  if (Number.isFinite(parsedDate)) {
    const resetAt = new Date(parsedDate);
    return { resetAt, resetInMs: Math.max(0, parsedDate - nowMs) };
  }

  return {};
}

interface StructuredItem {
  name: string;
  params: Record<string, string>;
}

/**
 * Split a header string on `delimiter` while respecting quoted strings.
 */
function splitOutsideQuotes(value: string, delimiter: string): string[] {
  const parts: string[] = [];
  let current = '';
  let inQuotes = false;
  let escaped = false;

  for (let i = 0; i < value.length; i++) {
    const ch = value[i]!;
    if (escaped) {
      current += ch;
      escaped = false;
      continue;
    }
    if (ch === '\\' && inQuotes) {
      current += ch;
      escaped = true;
      continue;
    }
    if (ch === '"') {
      inQuotes = !inQuotes;
      current += ch;
      continue;
    }
    if (ch === delimiter && !inQuotes) {
      const trimmed = current.trim();
      if (trimmed.length > 0) parts.push(trimmed);
      current = '';
      continue;
    }
    current += ch;
  }

  const tail = current.trim();
  if (tail.length > 0) parts.push(tail);
  return parts;
}

function unquote(value: string): string {
  const trimmed = value.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) {
    return trimmed.slice(1, -1).replace(/\\(["\\])/g, '$1');
  }
  return trimmed;
}

function parseStructuredList(header: string | undefined): StructuredItem[] {
  if (!header) return [];
  const items: StructuredItem[] = [];

  for (const segment of splitOutsideQuotes(header, ',')) {
    const parts = splitOutsideQuotes(segment, ';');
    const rawName = parts[0];
    if (!rawName) continue;

    const name = unquote(rawName);
    const params: Record<string, string> = Object.create(null) as Record<string, string>;
    for (let i = 1; i < parts.length; i++) {
      const param = parts[i]!;
      const eq = param.indexOf('=');
      if (eq === -1) continue;
      const key = param.slice(0, eq).trim().toLowerCase();
      if (key.length === 0 || DANGEROUS_KEYS.has(key)) continue;
      const val = unquote(param.slice(eq + 1));
      params[key] = val;
    }
    items.push({ name, params });
  }

  return items;
}

function pickMostConstrained(items: StructuredItem[]): StructuredItem | undefined {
  if (items.length === 0) return undefined;
  let best = items[0]!;

  for (let i = 1; i < items.length; i++) {
    const candidate = items[i]!;
    const bestR = parseFiniteNumber(best.params['r']);
    const candR = parseFiniteNumber(candidate.params['r']);
    const bestT = parseFiniteNumber(best.params['t']);
    const candT = parseFiniteNumber(candidate.params['t']);

    if (candR === undefined) continue;
    if (bestR === undefined) {
      best = candidate;
      continue;
    }

    if (candR === 0 && bestR > 0) {
      best = candidate;
    } else if (candR === 0 && bestR === 0) {
      if ((candT ?? 0) > (bestT ?? 0)) best = candidate;
    } else if (candR < bestR) {
      best = candidate;
    } else if (candR === bestR && bestR > 0) {
      if ((candT ?? Number.POSITIVE_INFINITY) < (bestT ?? Number.POSITIVE_INFINITY)) {
        best = candidate;
      }
    }
  }

  return best;
}

function parseDraftRateLimitLimit(value: string | undefined): {
  limit?: number;
  windowMs?: number;
} {
  if (!value) return {};
  const segments = splitOutsideQuotes(value, ',');
  let limit: number | undefined;
  let windowMs: number | undefined;

  for (const segment of segments) {
    const parts = splitOutsideQuotes(segment, ';');
    const first = parts[0];
    if (limit === undefined && first !== undefined) {
      limit = parseInteger(first);
    }
    for (let i = 1; i < parts.length; i++) {
      const part = parts[i]!;
      const eq = part.indexOf('=');
      if (eq === -1) continue;
      const key = part.slice(0, eq).trim().toLowerCase();
      const val = part.slice(eq + 1).trim();
      if (key === 'w' && windowMs === undefined) {
        const wSec = parseFiniteNumber(val);
        if (wSec !== undefined) windowMs = Math.round(wSec * 1000);
      }
    }
  }

  return { limit, windowMs };
}

function applyReset(
  target: { resetAt?: Date; resetInMs?: number },
  parsed: { resetAt?: Date; resetInMs?: number },
): void {
  if (parsed.resetAt !== undefined) target.resetAt = parsed.resetAt;
  if (parsed.resetInMs !== undefined) target.resetInMs = parsed.resetInMs;
}

function buildTokens(
  limit: number | undefined,
  remaining: number | undefined,
  reset: { resetAt?: Date; resetInMs?: number },
): RateLimitTokens | undefined {
  if (
    limit === undefined &&
    remaining === undefined &&
    reset.resetAt === undefined &&
    reset.resetInMs === undefined
  ) {
    return undefined;
  }
  const tokens: RateLimitTokens = {};
  if (limit !== undefined) tokens.limit = limit;
  if (remaining !== undefined) tokens.remaining = remaining;
  if (reset.resetAt !== undefined) tokens.resetAt = reset.resetAt;
  if (reset.resetInMs !== undefined) tokens.resetInMs = reset.resetInMs;
  return tokens;
}

/**
 * Parse rate-limit metadata from a `Response`, `Headers`, or plain header object
 * into a unified {@link RateLimitInfo}.
 *
 * Detects IETF Structured Fields (`RateLimit`, `RateLimit-Policy`, and older draft
 * `RateLimit-*`), OpenAI, Anthropic, GitHub, Stripe, Discord, generic
 * `X-RateLimit-*` / `X-Rate-Limit-*`, and `Retry-After`.
 */
export function parseRateLimit(
  input: Response | Headers | HeaderLike,
  options?: ParseRateLimitOptions,
): RateLimitInfo {
  const nowMs = toTimestampMs(options?.now);
  const { headers, status: responseStatus } = normalizeHeaders(input);
  const status = options?.status ?? responseStatus;
  const raw = collectRaw(headers);

  let source: RateLimitSource = 'unknown';
  let limit: number | undefined;
  let remaining: number | undefined;
  let used: number | undefined;
  let windowMs: number | undefined;
  let policy: string | undefined;
  let shouldRetry: boolean | undefined;
  let tokens: RateLimitTokens | undefined;
  const reset: { resetAt?: Date; resetInMs?: number } = {};

  // Parse Retry-After / retry-after-ms across all providers
  let retryAfterMs: number | undefined;
  const retryAfterMsHeader = headers['retry-after-ms'];
  if (retryAfterMsHeader !== undefined) {
    const ms = parseFiniteNumber(retryAfterMsHeader);
    if (ms !== undefined) retryAfterMs = Math.round(ms);
  }
  if (retryAfterMs === undefined && headers['retry-after'] !== undefined) {
    retryAfterMs = parseRetryAfter(headers['retry-after'], nowMs);
  }

  // Parse Stripe-Should-Retry if present
  const stripeHeader = headers['stripe-should-retry'];
  if (stripeHeader !== undefined) {
    const lower = stripeHeader.trim().toLowerCase();
    if (lower === 'true') shouldRetry = true;
    else if (lower === 'false') shouldRetry = false;
  }

  // Detection flags
  const hasIetfStructured =
    headers['ratelimit'] !== undefined || headers['ratelimit-policy'] !== undefined;
  const hasIetfDraft =
    headers['ratelimit-limit'] !== undefined ||
    headers['ratelimit-remaining'] !== undefined ||
    headers['ratelimit-reset'] !== undefined;

  const hasAnthropic = Object.keys(headers).some((k) =>
    k.startsWith('anthropic-ratelimit-'),
  );

  const hasOpenAI =
    headers['x-ratelimit-limit-requests'] !== undefined ||
    headers['x-ratelimit-remaining-requests'] !== undefined ||
    headers['x-ratelimit-reset-requests'] !== undefined ||
    headers['x-ratelimit-limit-tokens'] !== undefined ||
    headers['x-ratelimit-remaining-tokens'] !== undefined ||
    headers['x-ratelimit-reset-tokens'] !== undefined;

  const hasDiscord =
    headers['x-ratelimit-reset-after'] !== undefined ||
    headers['x-ratelimit-bucket'] !== undefined;

  const hasGitHub =
    headers['x-ratelimit-resource'] !== undefined ||
    headers['x-ratelimit-used'] !== undefined;

  const hasStripe = stripeHeader !== undefined;

  const hasStandardX =
    headers['x-ratelimit-limit'] !== undefined ||
    headers['x-ratelimit-remaining'] !== undefined ||
    headers['x-ratelimit-reset'] !== undefined ||
    headers['x-rate-limit-limit'] !== undefined ||
    headers['x-rate-limit-remaining'] !== undefined ||
    headers['x-rate-limit-reset'] !== undefined ||
    headers['x-ratelimit-window'] !== undefined ||
    headers['x-rate-limit-window'] !== undefined;

  if (hasIetfStructured || hasIetfDraft) {
    source = 'ietf';

    if (hasIetfStructured) {
      const rateLimitItems = parseStructuredList(headers['ratelimit']);
      const policyItems = parseStructuredList(headers['ratelimit-policy']);

      const selected = pickMostConstrained(rateLimitItems);
      if (selected) {
        policy = selected.name;
        const r = parseInteger(selected.params['r']);
        const t = parseFiniteNumber(selected.params['t']);
        const q = parseInteger(selected.params['q']);
        const w = parseFiniteNumber(selected.params['w']);
        if (r !== undefined) remaining = r;
        if (t !== undefined) {
          const ms = Math.round(t * 1000);
          reset.resetInMs = ms;
          reset.resetAt = new Date(nowMs + ms);
        }
        if (q !== undefined) limit = q;
        if (w !== undefined) windowMs = Math.round(w * 1000);
      }

      const matchedPolicy =
        (policy !== undefined
          ? policyItems.find((p) => p.name === policy)
          : undefined) ?? policyItems[0];

      if (matchedPolicy) {
        if (policy === undefined) policy = matchedPolicy.name;
        const q = parseInteger(matchedPolicy.params['q']);
        const w = parseFiniteNumber(matchedPolicy.params['w']);
        if (q !== undefined && limit === undefined) limit = q;
        if (w !== undefined && windowMs === undefined) windowMs = Math.round(w * 1000);
      }
    }

    if (hasIetfDraft) {
      const draftLimit = parseDraftRateLimitLimit(headers['ratelimit-limit']);
      if (limit === undefined && draftLimit.limit !== undefined) {
        limit = draftLimit.limit;
      }
      if (windowMs === undefined && draftLimit.windowMs !== undefined) {
        windowMs = draftLimit.windowMs;
      }
      if (remaining === undefined) {
        remaining = parseInteger(headers['ratelimit-remaining']);
      }
      if (reset.resetInMs === undefined && headers['ratelimit-reset'] !== undefined) {
        applyReset(reset, parseResetValue(headers['ratelimit-reset'], nowMs));
      }
    }
  } else if (hasAnthropic) {
    source = 'anthropic';
    limit = parseInteger(headers['anthropic-ratelimit-requests-limit']);
    remaining = parseInteger(headers['anthropic-ratelimit-requests-remaining']);
    applyReset(reset, parseResetValue(headers['anthropic-ratelimit-requests-reset'], nowMs));

    const tokLimit =
      parseInteger(headers['anthropic-ratelimit-tokens-limit']) ??
      parseInteger(headers['anthropic-ratelimit-input-tokens-limit']);
    const tokRemaining =
      parseInteger(headers['anthropic-ratelimit-tokens-remaining']) ??
      parseInteger(headers['anthropic-ratelimit-input-tokens-remaining']);
    const tokResetRaw =
      headers['anthropic-ratelimit-tokens-reset'] ??
      headers['anthropic-ratelimit-input-tokens-reset'];
    const tokReset = parseResetValue(tokResetRaw, nowMs);
    tokens = buildTokens(tokLimit, tokRemaining, tokReset);
  } else if (hasOpenAI) {
    source = 'openai';
    limit = parseInteger(headers['x-ratelimit-limit-requests']);
    remaining = parseInteger(headers['x-ratelimit-remaining-requests']);
    applyReset(
      reset,
      parseResetValue(headers['x-ratelimit-reset-requests'], nowMs, true),
    );

    const tokLimit = parseInteger(headers['x-ratelimit-limit-tokens']);
    const tokRemaining = parseInteger(headers['x-ratelimit-remaining-tokens']);
    const tokReset = parseResetValue(
      headers['x-ratelimit-reset-tokens'],
      nowMs,
      true,
    );
    tokens = buildTokens(tokLimit, tokRemaining, tokReset);
  } else if (hasDiscord) {
    source = 'discord';
    limit = parseInteger(headers['x-ratelimit-limit']);
    remaining = parseInteger(headers['x-ratelimit-remaining']);
    policy = headers['x-ratelimit-bucket'];

    const resetAfterSec = parseFiniteNumber(headers['x-ratelimit-reset-after']);
    if (resetAfterSec !== undefined) {
      const ms = Math.round(resetAfterSec * 1000);
      reset.resetInMs = ms;
      reset.resetAt = new Date(nowMs + ms);
    } else if (headers['x-ratelimit-reset'] !== undefined) {
      applyReset(reset, parseResetValue(headers['x-ratelimit-reset'], nowMs));
    }
  } else if (hasGitHub) {
    source = 'github';
    limit = parseInteger(headers['x-ratelimit-limit']);
    remaining = parseInteger(headers['x-ratelimit-remaining']);
    used = parseInteger(headers['x-ratelimit-used']);
    policy = headers['x-ratelimit-resource'];

    const resetSec = parseFiniteNumber(headers['x-ratelimit-reset']);
    if (resetSec !== undefined) {
      const resetAt = new Date(resetSec * 1000);
      reset.resetAt = resetAt;
      reset.resetInMs = Math.max(0, resetAt.getTime() - nowMs);
    }
  } else if (hasStripe) {
    source = 'stripe';
    if (hasStandardX) {
      limit = parseInteger(headers['x-ratelimit-limit'] ?? headers['x-rate-limit-limit']);
      remaining = parseInteger(
        headers['x-ratelimit-remaining'] ?? headers['x-rate-limit-remaining'],
      );
      applyReset(
        reset,
        parseResetValue(
          headers['x-ratelimit-reset'] ?? headers['x-rate-limit-reset'],
          nowMs,
        ),
      );
    }
  } else if (hasStandardX) {
    source = 'standard-x';
    limit = parseInteger(headers['x-ratelimit-limit'] ?? headers['x-rate-limit-limit']);
    remaining = parseInteger(
      headers['x-ratelimit-remaining'] ?? headers['x-rate-limit-remaining'],
    );
    applyReset(
      reset,
      parseResetValue(
        headers['x-ratelimit-reset'] ?? headers['x-rate-limit-reset'],
        nowMs,
      ),
    );
    const windowRaw = headers['x-ratelimit-window'] ?? headers['x-rate-limit-window'];
    if (windowRaw !== undefined) {
      const parsedWin = parseResetValue(windowRaw, nowMs);
      if (parsedWin.resetInMs !== undefined) {
        windowMs = parsedWin.resetInMs;
      }
    }
  } else if (retryAfterMs !== undefined) {
    source = 'retry-after';
  }

  // Always retain Stripe-Should-Retry if attached alongside another format
  const limited =
    status !== undefined
      ? status === 429 ||
        remaining === 0 ||
        tokens?.remaining === 0 ||
        (status === 503 && retryAfterMs !== undefined)
      : remaining === 0 ||
        tokens?.remaining === 0 ||
        (remaining === undefined &&
          tokens?.remaining === undefined &&
          retryAfterMs !== undefined);

  const info: RateLimitInfo = {
    limited,
    source,
    raw,
  };

  if (limit !== undefined) info.limit = limit;
  if (remaining !== undefined) info.remaining = remaining;
  if (used !== undefined) info.used = used;
  if (reset.resetAt !== undefined) info.resetAt = reset.resetAt;
  if (reset.resetInMs !== undefined) info.resetInMs = reset.resetInMs;
  if (retryAfterMs !== undefined) info.retryAfterMs = retryAfterMs;
  if (windowMs !== undefined) info.windowMs = windowMs;
  if (shouldRetry !== undefined) info.shouldRetry = shouldRetry;
  if (policy !== undefined) info.policy = policy;
  if (tokens !== undefined) info.tokens = tokens;

  return info;
}
