import { explainRateLimit } from './explain';
import type { RateLimitInfo } from './types';

/**
 * Options for constructing a {@link RateLimitError}.
 */
export interface RateLimitErrorOptions {
  /** Custom error message. Defaults to `explainRateLimit(info)`. */
  message?: string;
  /** HTTP status code associated with the error (e.g. `429` or `503`). */
  status?: number;
  /** Original `Response` object, when thrown by `fetch`. */
  response?: Response;
  /** Underlying error cause. */
  cause?: unknown;
}

/**
 * Error thrown when a request or limiter call is blocked by a rate limit.
 */
export class RateLimitError extends Error {
  /** Structured rate-limit metadata. */
  readonly info: RateLimitInfo;
  /** Milliseconds until the caller may retry, when known. */
  readonly retryAfterMs?: number;
  /** HTTP status code, when available. */
  readonly status?: number;
  /** Original HTTP `Response`, when available. */
  readonly response?: Response;

  constructor(info: RateLimitInfo, options?: RateLimitErrorOptions) {
    super(
      options?.message ?? explainRateLimit(info),
      options?.cause !== undefined ? { cause: options.cause } : undefined,
    );
    Object.setPrototypeOf(this, new.target.prototype);
    this.name = 'RateLimitError';
    this.info = info;
    const retryAfterMs = info.retryAfterMs ?? info.resetInMs;
    if (retryAfterMs !== undefined) this.retryAfterMs = retryAfterMs;
    const status = options?.status ?? options?.response?.status;
    if (status !== undefined) this.status = status;
    if (options?.response !== undefined) this.response = options.response;
  }
}
