const UNIT_MS: Record<string, number> = {
  ns: 1e-6,
  us: 1e-3,
  µs: 1e-3,
  μs: 1e-3,
  ms: 1,
  s: 1000,
  sec: 1000,
  secs: 1000,
  second: 1000,
  seconds: 1000,
  m: 60_000,
  min: 60_000,
  mins: 60_000,
  minute: 60_000,
  minutes: 60_000,
  h: 3_600_000,
  hr: 3_600_000,
  hrs: 3_600_000,
  hour: 3_600_000,
  hours: 3_600_000,
  d: 86_400_000,
  day: 86_400_000,
  days: 86_400_000,
};

const DURATION_TOKEN_RE = /(\d+(?:\.\d+)?)\s*(ms|ns|us|µs|μs|seconds?|secs?|minutes?|mins?|hours?|hrs?|days?|s|m|h|d)/gi;

/**
 * Parse a millisecond number or Go/human-style compound duration string into milliseconds.
 *
 * Supported formats include `"250ms"`, `"1s"`, `"6m0s"`, `"1h2m3.5s"`, and `"2d 4h"`.
 * Returns `undefined` if the input is invalid or negative.
 *
 * @example
 * parseDuration('1h2m3.5s'); // 3723500
 * parseDuration('2d 4h');    // 187200000
 * parseDuration(250);        // 250
 */
export function parseDuration(input: string | number): number | undefined {
  if (typeof input === 'number') {
    if (!Number.isFinite(input) || input < 0) return undefined;
    return input;
  }

  if (typeof input !== 'string') return undefined;
  const trimmed = input.trim();
  if (trimmed.length === 0) return undefined;
  if (trimmed === '0') return 0;

  let total = 0;
  let matchedAny = false;
  let cursor = 0;

  DURATION_TOKEN_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = DURATION_TOKEN_RE.exec(trimmed)) !== null) {
    const gap = trimmed.slice(cursor, match.index);
    if (gap.trim().length > 0) return undefined;

    const valueStr = match[1];
    const unitStr = match[2];
    if (!valueStr || !unitStr) return undefined;

    const multiplier = UNIT_MS[unitStr.toLowerCase()];
    if (multiplier === undefined) return undefined;

    const value = Number(valueStr);
    if (!Number.isFinite(value) || value < 0) return undefined;

    total += value * multiplier;
    cursor = DURATION_TOKEN_RE.lastIndex;
    matchedAny = true;
  }

  if (!matchedAny) return undefined;
  if (trimmed.slice(cursor).trim().length > 0) return undefined;
  if (!Number.isFinite(total)) return undefined;

  return total;
}

/**
 * Same as {@link parseDuration}, but throws a `TypeError` for invalid inputs.
 *
 * @throws {TypeError} When `input` cannot be parsed as a non-negative duration.
 */
export function parseDurationOrThrow(input: string | number): number {
  const parsed = parseDuration(input);
  if (parsed === undefined) {
    throw new TypeError(`Invalid duration: ${String(input)}`);
  }
  return parsed;
}

/**
 * Format a duration in milliseconds into a concise human-readable string.
 *
 * @example
 * formatDuration(250);     // "250ms"
 * formatDuration(1500);    // "1.5s"
 * formatDuration(42000);   // "42s"
 * formatDuration(135000);  // "2m 15s"
 * formatDuration(3900000); // "1h 5m"
 */
export function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '0ms';

  if (ms < 1000) {
    const rounded = Math.round(ms);
    return rounded === 1000 ? '1s' : `${rounded}ms`;
  }

  if (ms < 60_000) {
    const seconds = Math.round(ms / 100) / 10;
    if (seconds >= 60) return '1m';
    return Number.isInteger(seconds) ? `${seconds}s` : `${seconds.toFixed(1)}s`;
  }

  const totalSeconds = Math.round(ms / 1000);

  if (totalSeconds < 3600) {
    const minutes = Math.floor(totalSeconds / 60);
    const seconds = totalSeconds % 60;
    return seconds === 0 ? `${minutes}m` : `${minutes}m ${seconds}s`;
  }

  const totalMinutes = Math.floor(totalSeconds / 60);

  if (totalMinutes < 1440) {
    const hours = Math.floor(totalMinutes / 60);
    const minutes = totalMinutes % 60;
    return minutes === 0 ? `${hours}h` : `${hours}h ${minutes}m`;
  }

  const days = Math.floor(totalMinutes / 1440);
  const hours = Math.floor((totalMinutes % 1440) / 60);
  return hours === 0 ? `${days}d` : `${days}d ${hours}h`;
}
