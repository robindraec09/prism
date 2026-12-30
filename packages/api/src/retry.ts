import { HttpRequestError, type HttpErrorCode } from './errors.js';
import { maskUrl, serializeRequest } from './mask.js';
import { PreparedRequestImpl, withChanges } from './request.js';
import type { HttpResponse } from './response.js';
import type { Middleware, PreparedRequest, SerializedRequest } from './types.js';

/** Methods that are safe to send twice (RFC 9110 §9.2.2), retried by default. */
const IDEMPOTENT_METHODS: readonly string[] = ['GET', 'HEAD', 'OPTIONS', 'TRACE', 'PUT', 'DELETE'];
/** Statuses that usually mean "try again later". */
const RETRY_STATUSES: readonly number[] = [408, 429, 500, 502, 503, 504];
/** Failures without a response worth another try. */
const RETRY_ERRORS: readonly HttpErrorCode[] = ['NETWORK', 'TIMEOUT'];

const DEFAULT_MAX_RETRIES = 2;
const DEFAULT_BASE_DELAY = 100;
const DEFAULT_MAX_DELAY = 5_000;
const DEFAULT_MAX_RETRY_AFTER = 60_000;
/** Upper bound for every delay, so `setTimeout` (32-bit) never fires at once by overflow. */
const MAX_TIMER = 2_147_483_647;

/**
 * What a {@link RetryOptions.shouldRetry} function and an
 * {@link RetryOptions.onRetry} hook receive: the attempt that just ended and
 * how it ended.
 *
 * @example
 * ```ts
 * import type { RetryContext } from '@prismtest/api';
 *
 * const log = (ctx: RetryContext) =>
 *   console.log(`${ctx.request.method} ${ctx.request.url}: attempt ${ctx.attempt} got ${ctx.status ?? ctx.error?.code}`);
 * ```
 */
export interface RetryContext {
  /** The request, masked (headers and URL) and without body. */
  readonly request: SerializedRequest;
  /** The attempt that just ended, from 1. */
  readonly attempt: number;
  /** Its response, when one arrived. */
  readonly response: HttpResponse | undefined;
  /** Its status, when a response arrived. */
  readonly status: number | undefined;
  /** Its error, when no usable response arrived. */
  readonly error: HttpRequestError | undefined;
}

/**
 * What {@link RetryOptions.onRetry} receives before each wait: the
 * {@link RetryContext} plus the delay and where it came from.
 *
 * @example
 * ```ts
 * import type { RetryEvent } from '@prismtest/api';
 *
 * const onRetry = (e: RetryEvent) => console.log(`retry in ${e.delayMs} ms (${e.reason})`);
 * ```
 */
export interface RetryEvent extends RetryContext {
  /** How long the middleware waits before the next attempt, in ms. */
  readonly delayMs: number;
  /** `retry-after` when the delay is the server's `Retry-After`, else `backoff`. */
  readonly reason: 'retry-after' | 'backoff';
}

/**
 * Options of the {@link retry} middleware. All optional.
 *
 * @example
 * ```ts
 * import type { RetryOptions } from '@prismtest/api';
 *
 * const patient: RetryOptions = { maxRetries: 5, baseDelayMs: 200, maxDelayMs: 10_000 };
 * ```
 */
export interface RetryOptions {
  /** Retries after the first attempt; `0` sends once. Default 2 (3 attempts). */
  readonly maxRetries?: number;
  /**
   * Methods that are retried. Default `GET`, `HEAD`, `OPTIONS`, `TRACE`,
   * `PUT` and `DELETE`, the idempotent ones. A request with another method
   * (`POST`, `PATCH`) is retried only when listed here or when it carries
   * an `Idempotency-Key` header.
   */
  readonly methods?: readonly string[];
  /** Statuses that are retried. Default 408, 429, 500, 502, 503 and 504. */
  readonly statusCodes?: readonly number[];
  /**
   * Request errors (no usable response) that are retried. Default
   * `NETWORK` and `TIMEOUT`. Each attempt gets the request's full `timeout`.
   * `ABORTED` is never retried.
   */
  readonly errorCodes?: readonly HttpErrorCode[];
  /**
   * Back-off: the delay before retry `n` (from 1) is up to
   * `baseDelayMs * 2 ** (n - 1)`, capped at `maxDelayMs`. Default 100.
   */
  readonly baseDelayMs?: number;
  /** Largest back-off delay in ms. Default 5 000. */
  readonly maxDelayMs?: number;
  /**
   * `full` (default): each back-off delay is a random value between 0 and
   * the computed delay ("full jitter"), so clients that failed together do
   * not retry together. `none`: exactly the computed delay.
   */
  readonly jitter?: 'full' | 'none';
  /**
   * Honour a `Retry-After` header (seconds or an HTTP date) on a retried
   * status, instead of the back-off. Default `true`.
   */
  readonly respectRetryAfter?: boolean;
  /**
   * When `Retry-After` asks for a longer wait than this (ms), the response
   * is returned as it is, without a retry. Default 60 000.
   */
  readonly maxRetryAfterMs?: number;
  /**
   * Overrides the status and error rules. Called after every attempt but
   * the last (successful ones too): return `true` to retry, `false` not to,
   * `undefined` for the default decision. The method rule still
   * applies, unless the function returns `true`; a body that can be sent
   * only once is never retried.
   */
  readonly shouldRetry?: (context: RetryContext) => boolean | undefined;
  /** Called before each wait, for logging. Throwing from it fails the request. */
  readonly onRetry?: (event: RetryEvent) => void;
}

function invalidOption(message: string): never {
  throw new RangeError(`retry() option ${message}`);
}

function checkMs(value: number | undefined, name: string): void {
  if (value !== undefined && (typeof value !== 'number' || !Number.isFinite(value) || value < 0)) {
    invalidOption(
      `${name} must be a finite number of milliseconds >= 0, but got ${String(value)}.`,
    );
  }
}

/**
 * Reads `Retry-After` (RFC 9110 §10.2.3): delay-seconds or an HTTP date.
 * Returns the delay in ms, or `undefined` when the header is absent or
 * unreadable (the back-off applies then).
 */
export function parseRetryAfter(value: string | undefined, now = Date.now()): number | undefined {
  if (value === undefined) return undefined;
  const text = value.trim();
  if (/^\d+$/.test(text)) return Number(text) * 1000;
  // An HTTP date: IMF-fixdate, or the obsolete RFC 850 and asctime forms Date.parse reads.
  if (!/[A-Za-z]/.test(text)) return undefined;
  const at = Date.parse(text);
  return Number.isNaN(at) ? undefined : Math.max(0, at - now);
}

/** Waits `ms`, or rejects with `ABORTED` as soon as `signal` aborts. */
function wait(ms: number, req: PreparedRequest, request: SerializedRequest): Promise<void> {
  const signal = req.signal;
  const aborted = (): HttpRequestError =>
    new HttpRequestError(
      `${req.method} ${maskUrl(req.url)} was aborted by its signal while waiting ${Math.round(ms)} ms to retry.`,
      'ABORTED',
      request,
      { cause: signal?.reason },
    );
  if (signal?.aborted === true) return Promise.reject(aborted());
  return new Promise<void>((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(aborted());
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Retry middleware for the HTTP client (API-1): sends a request again after
 * a retryable status (408, 429, 500, 502, 503, 504) or a failure without a
 * response (`NETWORK`, `TIMEOUT`), up to `maxRetries` times (default 2).
 *
 * - **Only idempotent methods** by default (`GET`, `HEAD`, `OPTIONS`,
 *   `TRACE`, `PUT`, `DELETE`). `POST` and `PATCH` are retried when listed in
 *   `methods`, or per request with an `Idempotency-Key` header. A body that
 *   can be read only once (a one-shot stream) is never re-sent.
 * - **`Retry-After`** (seconds or an HTTP date) on a retried status sets the
 *   delay; a wait longer than `maxRetryAfterMs` (60 s) returns the response
 *   instead. Otherwise **exponential back-off with full jitter**: a random
 *   delay up to `baseDelayMs * 2 ** (n - 1)` (100, 200, 400 ms …), capped
 *   at `maxDelayMs` (5 s).
 * - Each attempt gets the request's full `timeout`. The request's `signal`
 *   also stops a wait (`ABORTED`).
 * - **Attempts are reported:** every attempt produces its own metrics records
 *   with `attempt` set (1, 2, …); the response has `res.attempt`, and
 *   `res.request`, error `request`s and `JSON.stringify(res)` include
 *   `attempt` when above 1. When retries run out, the last response is
 *   returned (an HTTP error status is never thrown) or the last error thrown.
 *
 * Put it before auth middleware in `middleware`, so each attempt gets a
 * fresh token: `[retry(), bearerAuth(getToken)]`.
 *
 * @param options - Limits, back-off and rules; see {@link RetryOptions}.
 * @returns The middleware.
 * @throws RangeError or TypeError for invalid options.
 *
 * @example
 * ```ts
 * import { createHttpClient, retry } from '@prismtest/api';
 *
 * const api = createHttpClient({
 *   baseURL: 'http://localhost:3000',
 *   middleware: [retry({ maxRetries: 3 })],
 * });
 * const res = await api.get('/orders'); // 503, 503, then 200
 * console.log(res.status, res.attempt); // 200 3
 * // POST is retried only when it is safe to send twice:
 * await api.post('/orders', { json: order, headers: { 'idempotency-key': crypto.randomUUID() } });
 * ```
 */
export function retry(options: RetryOptions = {}): Middleware {
  if (typeof options !== 'object' || options === null) {
    throw new TypeError('retry() takes an options object, for example retry({ maxRetries: 3 }).');
  }
  const maxRetries = options.maxRetries ?? DEFAULT_MAX_RETRIES;
  if (!Number.isInteger(maxRetries) || maxRetries < 0 || maxRetries > 100) {
    invalidOption(
      `maxRetries must be an integer from 0 to 100, but got ${String(options.maxRetries)}.`,
    );
  }
  checkMs(options.baseDelayMs, 'baseDelayMs');
  checkMs(options.maxDelayMs, 'maxDelayMs');
  checkMs(options.maxRetryAfterMs, 'maxRetryAfterMs');
  const baseDelay = options.baseDelayMs ?? DEFAULT_BASE_DELAY;
  const maxDelay = Math.min(options.maxDelayMs ?? DEFAULT_MAX_DELAY, MAX_TIMER);
  const maxRetryAfter = Math.min(options.maxRetryAfterMs ?? DEFAULT_MAX_RETRY_AFTER, MAX_TIMER);
  const jitter = options.jitter ?? 'full';
  if (jitter !== 'full' && jitter !== 'none') {
    invalidOption(`jitter must be 'full' or 'none', but got ${String(jitter)}.`);
  }
  const respectRetryAfter = options.respectRetryAfter ?? true;
  if (
    options.methods !== undefined &&
    (!Array.isArray(options.methods) || options.methods.some((m) => typeof m !== 'string'))
  ) {
    throw new TypeError("retry() option methods must be an array of method names, like ['GET'].");
  }
  const methods = new Set((options.methods ?? IDEMPOTENT_METHODS).map((m) => m.toUpperCase()));
  if (
    options.statusCodes !== undefined &&
    (!Array.isArray(options.statusCodes) ||
      options.statusCodes.some((s) => !Number.isInteger(s) || s < 100 || s > 999))
  ) {
    throw new TypeError(
      'retry() option statusCodes must be an array of status codes (100 to 999), like [503].',
    );
  }
  const statuses = new Set(options.statusCodes ?? RETRY_STATUSES);
  if (
    options.errorCodes !== undefined &&
    (!Array.isArray(options.errorCodes) || options.errorCodes.some((c) => typeof c !== 'string'))
  ) {
    throw new TypeError("retry() option errorCodes must be an array of codes, like ['NETWORK'].");
  }
  const errors = new Set<string>(options.errorCodes ?? RETRY_ERRORS);
  errors.delete('ABORTED');
  const { shouldRetry, onRetry } = options;
  for (const [name, fn] of [
    ['shouldRetry', shouldRetry],
    ['onRetry', onRetry],
  ] as const) {
    if (fn !== undefined && typeof fn !== 'function') {
      throw new TypeError(`retry() option ${name} must be a function.`);
    }
  }

  const backoff = (retryNumber: number): number => {
    const ceiling = Math.min(maxDelay, baseDelay * 2 ** (retryNumber - 1));
    return jitter === 'full' ? Math.random() * ceiling : ceiling;
  };

  return async (req, next) => {
    if (maxRetries === 0) return next(req);
    const body = req.body;
    // A one-shot stream cannot be sent twice: one attempt, as without this middleware.
    if (body !== undefined && !Buffer.isBuffer(body) && !body.replayable) return next(req);
    const methodAllowed =
      methods.has(req.method.toUpperCase()) ||
      Object.keys(req.headers).some((name) => name.toLowerCase() === 'idempotency-key');

    for (let attempt = 1; ; attempt++) {
      // Fresh headers per attempt: middleware after this one (auth) may set headers on the
      // request it gets, and must not find the previous attempt's values there.
      const current = withChanges(req, { attempt, headers: { ...req.headers } });
      let response: HttpResponse | undefined;
      let error: HttpRequestError | undefined;
      try {
        response = await next(current);
      } catch (err) {
        // Errors that are not request errors (a bug in other middleware) are not retried.
        if (!(err instanceof HttpRequestError)) throw err;
        error = err;
      }
      const finish = (): HttpResponse => {
        if (error !== undefined) throw error;
        return response as HttpResponse;
      };
      if (attempt > maxRetries) return finish();
      if (req.signal?.aborted === true || error?.code === 'ABORTED') return finish();

      // The client's own mask settings (createHttpClient({ maskHeaders })) live on the
      // prepared request; serializeRequest() alone knows only the built-in names.
      const serialized =
        current instanceof PreparedRequestImpl
          ? (current.toJSON() as SerializedRequest)
          : serializeRequest(current);
      const context: RetryContext = {
        request: serialized,
        attempt,
        response,
        status: response?.status,
        error,
      };
      const verdict = shouldRetry?.(context);
      const wanted =
        verdict ??
        (methodAllowed &&
          (response !== undefined
            ? statuses.has(response.status)
            : errors.has((error as HttpRequestError).code)));
      if (!wanted) return finish();

      let delayMs: number | undefined;
      let reason: RetryEvent['reason'] = 'backoff';
      if (response !== undefined && respectRetryAfter) {
        const asked = parseRetryAfter(response.header('retry-after'));
        if (asked !== undefined) {
          // The server asks for a longer pause than we are willing to wait: give it the answer.
          if (asked > maxRetryAfter) return finish();
          delayMs = asked;
          reason = 'retry-after';
        }
      }
      delayMs ??= backoff(attempt);
      onRetry?.({ ...context, delayMs, reason });
      await wait(delayMs, req, serialized);
    }
  };
}
