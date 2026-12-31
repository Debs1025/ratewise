# ratewise

A lightweight, zero-dependency TypeScript library for **reading, explaining, pacing, and enforcing API rate limits** in any JavaScript runtime.

Works with **Node.js 18+, Bun, Deno, browsers, Cloudflare Workers, Next.js, and Hono** using Web Standards only (`fetch`, `Headers`, `Response`, `AbortSignal`, `URL`).

## Why ratewise?

Every API reports rate limits differently — GitHub uses Unix timestamps, OpenAI uses Go-style durations (`6m0s`, `250ms`), Anthropic uses ISO dates, Stripe adds `Stripe-Should-Retry`, and newer APIs use IETF `RateLimit` headers.

`ratewise` turns all of them into **one consistent object** (`RateLimitInfo`), and uses that same object everywhere:

- **Parse** headers from any major API provider
- **Explain** limits in plain English for logs and error messages
- **Pace** outbound `fetch` calls and retry `429` / `503` responses automatically
- **Enforce** rate limits on your own server and send back standard headers

## Install

```bash
npm install ratewise
# or
pnpm add ratewise
# or
bun add ratewise
```

## Quick Start

### 1. Read rate-limit headers from any API

```ts
import { parseRateLimit, explainRateLimit } from 'ratewise';

const res = await fetch('https://api.github.com/users/octocat');
const info = parseRateLimit(res);

console.log(info.source);    // "github"
console.log(info.remaining); // 59
console.log(info.limit);     // 60
console.log(info.limited);   // false

console.log(explainRateLimit(info));
// "Within rate limit (59/60 requests remaining); resets in 58m 12s [github:core]."
```

`parseRateLimit` accepts a `Response`, a `Headers` instance, or a plain object (`{ 'Retry-After': '10' }`).

#### Supported header formats

| Provider / Format | What it detects |
| --- | --- |
| **IETF Structured Fields** | `RateLimit` & `RateLimit-Policy` (picks the most constrained entry when multiple policies exist), plus older draft `RateLimit-Limit` (`;w=<sec>`), `-Remaining`, `-Reset` |
| **OpenAI** | `x-ratelimit-*-requests` & `x-ratelimit-*-tokens` with Go durations (`6m0s`, `250ms`). Marks `limited: true` if either requests or tokens hit `0` |
| **Anthropic** | `anthropic-ratelimit-requests-*` & `tokens-*` (falls back to `input-tokens-*`) with ISO-8601 timestamps |
| **GitHub** | `x-ratelimit-limit`, `-remaining`, `-used`, `-reset` (Unix seconds), `-resource` |
| **Stripe** | `Stripe-Should-Retry` (`true` / `false`) + `Retry-After` |
| **Discord** | `x-ratelimit-reset-after` (delta seconds) + `x-ratelimit-bucket` |
| **Generic `X-RateLimit-*` / `X-Rate-Limit-*`** | Auto-detects Unix ms, Unix seconds, delta seconds, Go durations, and ISO dates |
| **`Retry-After` / `Retry-After-Ms`** | RFC 9110 delta seconds or HTTP-date |

---

### 2. Auto-pace and retry `fetch` calls

Drop in `createRateLimitFetch` instead of `fetch` when calling rate-limited third-party APIs:

```ts
import { createRateLimitFetch } from 'ratewise/fetch';

const apiFetch = createRateLimitFetch({
  maxRetries: 3,       // retry up to 3 times on 429 (or 503 with Retry-After)
  jitter: 'equal',     // spread out retries: 'none' | 'equal' | 'full'
  maxWaitMs: 30_000,   // stop waiting if delay exceeds 30s
  onWait: (ms, ctx) => {
    console.log(`Waiting ${ms}ms (${ctx.reason}) for ${ctx.bucket}`);
  },
});

const res = await apiFetch('https://api.example.com/data');
```

What it handles automatically:

- **Proactive pacing:** if the last response for an origin had `remaining: 0` and a future `resetAt`, it waits *before* sending the next request.
- **Automatic retries:** retries `429` responses and `503` responses that include `Retry-After`. Uses exponential backoff if headers are missing.
- **Respects Stripe:** stops retrying when `Stripe-Should-Retry: false` is returned.
- **No socket leaks:** cancels unused response body streams before retrying.
- **Cancellation:** passes `AbortSignal` through to sleeps so cancelled requests abort immediately.
- **State inspection:** call `apiFetch.getState('https://api.example.com')` or `apiFetch.clearState()`.

Set `throwOnLimit: true` if you want a `RateLimitError` thrown when retries are exhausted or blocked.

---

### 3. Rate-limit your own API server

Protect routes in Hono, Next.js, Node, or Cloudflare Workers and return standard rate-limit headers:

```ts
import {
  createLimiter,
  explainRateLimit,
  formatRateLimitHeaders,
} from 'ratewise';

const limiter = createLimiter({
  limit: 60,
  window: '1m',
  algorithm: 'sliding-window', // or 'token-bucket'
  policy: 'api',
});

export async function handleRequest(req: Request): Promise<Response> {
  const clientIp = req.headers.get('cf-connecting-ip') ?? 'unknown';
  const result = await limiter.consume(`ip:${clientIp}`);
  const headers = formatRateLimitHeaders(result, { format: 'both' });

  if (!result.allowed) {
    return new Response(explainRateLimit(result), { status: 429, headers });
  }

  return new Response('OK', { status: 200, headers });
}
```

#### Limiter methods

| Method | What it does |
| --- | --- |
| `limiter.consume(key, cost?)` | Takes `cost` units (default `1`) and returns `{ allowed, key, ...RateLimitInfo }` |
| `limiter.check(key, cost?)` | Checks whether `cost` units would be allowed without deducting them |
| `limiter.wait(key, { cost?, signal?, maxWaitMs? })` | Waits until units are available (throws `RateLimitError` if wait exceeds `maxWaitMs`) |
| `limiter.reset(key)` | Clears stored state for `key` |

#### Choosing an algorithm

- **`sliding-window` (default):** Smooths traffic across window boundaries using O(1) memory per key, preventing users from bursting 2x the limit at the edge of a minute.
- **`token-bucket`:** Refills continuously at `limit / window` and lets users burst up to `burst` (defaults to `limit`) — great for spiky but steady traffic.

#### Using Redis or KV in production

The default `MemoryStore` works inside a single process or isolate (with lazy TTL expiry and LRU eviction capped at `10,000` keys). If you run multiple servers or serverless functions, pass a custom `store` implementing `get`, `set`, and `delete`:

```ts
import { createLimiter } from 'ratewise/limiter';

const limiter = createLimiter({
  limit: 100,
  window: '1m',
  store: {
    async get(key) {
      return (await redis.get(key)) ?? undefined;
    },
    async set(key, entry, ttlMs) {
      await redis.set(key, entry, ttlMs ? { px: ttlMs } : undefined);
    },
    async delete(key) {
      await redis.del(key);
    },
  },
});
```

---

## Header Formatting

`formatRateLimitHeaders(info, options)` converts any `RateLimitInfo` (or `limiter.consume()` result) back into HTTP headers that round-trip cleanly through `parseRateLimit()`:

- `format`: `'ietf'` (default), `'x-ratelimit'`, or `'both'`
- `retryAfter`: `'when-limited'` (default), `'always'`, or `'never'`

## Utilities

```ts
import {
  parseDuration,
  parseDurationOrThrow,
  formatDuration,
  getWaitMs,
  sleep,
  RateLimitError,
} from 'ratewise';

parseDuration('1h2m3.5s'); // 3723500
parseDuration('2d 4h');    // 187200000
formatDuration(135_000);   // "2m 15s"

const waitMs = getWaitMs(info, { fallbackMs: 1000, maxWaitMs: 30_000, jitter: 'full' });
if (waitMs !== undefined) {
  await sleep(waitMs, controller.signal);
}
```

## Subpath Imports

Import only what you need for smaller bundles:

| Import path | Exports |
| --- | --- |
| `ratewise` | Full public API |
| `ratewise/parse` | `parseRateLimit`, `parseRetryAfter` |
| `ratewise/fetch` | `createRateLimitFetch` |
| `ratewise/limiter` | `createLimiter`, `MemoryStore` |

## Security Notes

- `info.raw` only stores allowlisted rate-limit headers — sensitive headers like `Authorization`, `Cookie`, and `X-API-Key` are never included.
- `onRateLimit` and `onWait` callbacks receive a sanitized `ctx.url` with embedded credentials stripped and common secret query parameters redacted (`api_key`, `token`, `access_token`, `secret`, `password`, etc.).
- Outbound `RateLimit` header values strip newlines and escape quotes to prevent header injection.
- If you pass user emails or API keys into `createLimiter()`, hash them first before storing in shared caches like Redis.

## Development

```bash
pnpm install
pnpm test    # run unit tests
pnpm verify  # typecheck + test + build + publint + attw
```

## License

MIT
