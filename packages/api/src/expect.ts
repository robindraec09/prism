import { isDeepStrictEqual, inspect } from 'node:util';

import {
  AUTO_WAIT_BACKOFF_MS,
  PrismAssertionError,
  PrismError,
  expect as coreExpect,
  formatDuration,
  getAutoWaitDefaults,
  maskSecrets,
  type BoundLocator,
  type DriverSession,
  type ExpectOptions,
  type Locator,
  type LocatorAssertions,
} from '@prismtest/core';

import { HttpRequestError } from './errors.js';
import { getJsonPath, parseJsonPath } from './json-path.js';
import { HttpResponse } from './response.js';
import { validateSchema, type JsonSchema } from './schema.js';

/**
 * A status class for {@link ResponseAssertions.toHaveStatus}: any status from
 * `200` to `299` matches `'2xx'`, and so on.
 *
 * @example
 * ```ts
 * import type { StatusClass } from '@prismtest/api';
 *
 * const ok: StatusClass = '2xx';
 * ```
 */
export type StatusClass = '1xx' | '2xx' | '3xx' | '4xx' | '5xx';

/**
 * A function that sends a request and returns its response. `expect()`
 * calls it again until the assertion passes or the timeout expires. Pass
 * `signal` on to the request so a request still running at the timeout is
 * aborted.
 *
 * @example
 * ```ts
 * import type { SendRequest } from '@prismtest/api';
 *
 * const getOrder: SendRequest = (signal) => api.get('/orders/42', { signal });
 * ```
 */
export type SendRequest = (signal: AbortSignal) => PromiseLike<HttpResponse>;

/**
 * What `expect()` accepts for API assertions: a response (checked once), a
 * pending response such as `api.get('/x')` (awaited, checked once), or a
 * {@link SendRequest} function (re-sent until the assertion passes).
 *
 * @example
 * ```ts
 * import type { ResponseSource } from '@prismtest/api';
 *
 * const source: ResponseSource = () => api.get('/health');
 * ```
 */
export type ResponseSource = HttpResponse | PromiseLike<HttpResponse> | SendRequest;

/**
 * Assertions on HTTP responses (API-3, API-4). Every matcher returns a
 * promise; `await` it.
 *
 * With a {@link SendRequest} function, the matcher sends the request, checks
 * the response and, until it passes or the timeout expires, sends it again
 * after 0, 50, 100, 250, 500 ms, then every 500 ms: the same back-off and the
 * same timeout (`expectTimeoutMs`, default 5 s, or `{ timeoutMs }` per call)
 * as core's locator assertions. A request that fails without a response
 * (refused connection, timeout) counts as a failed check and is retried.
 * With a response or a pending response, the matcher checks once.
 *
 * Failures reject with `PrismAssertionError` (code `assertion-failed`) with
 * `expected` and `actual` for reporters; registered secrets are masked in
 * the message and values, and response bodies are only quoted where the
 * matcher reads them (a JSON path value, schema errors).
 *
 * @example
 * ```ts
 * await expect(api.post('/orders', { json: { sku: 'TSHIRT-M' } })).toHaveStatus(201);
 * await expect(() => api.get('/orders/42')).toHaveJsonPath('$.state', 'shipped');
 * await expect(() => api.get('/health')).not.toHaveStatus('5xx', { timeoutMs: 30_000 });
 * ```
 */
export interface ResponseAssertions {
  /** The same matchers, negated. */
  readonly not: ResponseAssertions;
  /**
   * The status equals `expected`, or is in its class (`'2xx'`).
   *
   * @example
   * ```ts
   * await expect(res).toHaveStatus(200);
   * await expect(res).toHaveStatus('2xx');
   * ```
   */
  toHaveStatus(expected: number | StatusClass, options?: ExpectOptions): Promise<void>;
  /**
   * The header is present; with `expected`, its value equals the string
   * (exactly) or matches the RegExp. Names are case-insensitive. Repeated
   * headers are joined with `", "` (`set-cookie` lines with `"\n"`).
   *
   * @example
   * ```ts
   * await expect(res).toHaveHeader('content-type', /application\/json/);
   * await expect(res).not.toHaveHeader('x-powered-by');
   * ```
   */
  toHaveHeader(name: string, expected?: string | RegExp, options?: ExpectOptions): Promise<void>;
  /**
   * The JSON body has a value at `path` (`$.items[0].id`, see
   * `parseJsonPath`); with `expected`, the value deep-equals it (a RegExp
   * tests a string value). `'$'` is the whole body. A body that is not JSON
   * fails, also under `.not`.
   *
   * @example
   * ```ts
   * await expect(res).toHaveJsonPath('$.items', [{ sku: 'TSHIRT-M', qty: 2 }]);
   * await expect(res).toHaveJsonPath('$.id', /^ord_/);
   * await expect(res).not.toHaveJsonPath('$.error');
   * ```
   */
  toHaveJsonPath(path: string, expected?: unknown, options?: ExpectOptions): Promise<void>;
  /**
   * The JSON body matches a JSON Schema (API-4; see `validateSchema`). A body
   * that is not JSON fails, also under `.not`.
   *
   * @example
   * ```ts
   * await expect(res).toMatchSchema({ type: 'object', required: ['id'] });
   * ```
   */
  toMatchSchema(schema: JsonSchema, options?: ExpectOptions): Promise<void>;
  /**
   * The response arrived within `ms` milliseconds (`res.elapsed`: from the
   * first byte sent to the last body byte, redirects included).
   *
   * @example
   * ```ts
   * await expect(api.get('/search?q=shirt')).toRespondWithin(500);
   * ```
   */
  toRespondWithin(ms: number, options?: ExpectOptions): Promise<void>;
}

/** One check of one response. */
interface Check {
  /** Whether the positive matcher passes. */
  readonly pass: boolean;
  /** The state could not be read (no JSON body): fails with and without `.not`. */
  readonly unreadable?: string;
  /** Readable expected value for the message, without "not". */
  readonly expectedText: string;
  readonly receivedText: string;
  readonly expected: unknown;
  readonly actual: unknown;
  readonly details?: Readonly<Record<string, unknown>>;
}

type Checker = (res: HttpResponse) => Check;

/** Extra time a request still running at the deadline gets before it is aborted. */
const MIN_ATTEMPT_MS = 1_000;
/** How long after aborting a request expect() still waits for it to settle. */
const SETTLE_GRACE_MS = 2_000;

function isThenable(value: unknown): value is PromiseLike<unknown> {
  return (
    (typeof value === 'object' || typeof value === 'function') &&
    value !== null &&
    typeof (value as { then?: unknown }).then === 'function'
  );
}

function isResponse(value: unknown): value is HttpResponse {
  if (value instanceof HttpResponse) return true;
  // A response from another copy of this package (a duplicated install).
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as HttpResponse).status === 'number' &&
    typeof (value as HttpResponse).header === 'function' &&
    Buffer.isBuffer((value as HttpResponse).body) &&
    typeof (value as HttpResponse).json === 'function'
  );
}

function show(value: unknown): string {
  if (typeof value === 'string') return JSON.stringify(value);
  if (value instanceof RegExp) return String(value);
  return inspect(value, {
    depth: 4,
    breakLength: Infinity,
    maxArrayLength: 20,
    maxStringLength: 200,
  });
}

function regexpOf(re: RegExp): RegExp {
  // `g`/`y` keep `lastIndex` between tests; drop them so every check starts fresh.
  return new RegExp(re.source, re.flags.replace(/[gy]/g, ''));
}

function checkTimeoutOption(options: ExpectOptions | undefined): number {
  const timeoutMs = options?.timeoutMs ?? getAutoWaitDefaults().expectTimeoutMs;
  if (typeof timeoutMs !== 'number' || !Number.isFinite(timeoutMs) || timeoutMs < 0) {
    throw new PrismError({
      code: 'invalid-request',
      message: `expect() option timeoutMs must be a finite number of milliseconds >= 0, but got ${String(timeoutMs)}.`,
      retryable: false,
    });
  }
  return timeoutMs;
}

function readJson(res: HttpResponse): { ok: true; value: unknown } | { ok: false; why: string } {
  if (res.bodyDiscarded) {
    return { ok: false, why: "the body was discarded (responseBody: 'discard')" };
  }
  try {
    return { ok: true, value: res.json() };
  } catch {
    return {
      ok: false,
      why: `the body is not JSON (content-type ${res.header('content-type') ?? 'not set'}, ${res.body.length} bytes)`,
    };
  }
}

function statusChecker(expected: number | StatusClass): Checker {
  const isClass = typeof expected === 'string' && /^[1-5]xx$/.test(expected);
  if (
    !isClass &&
    !(Number.isInteger(expected) && (expected as number) >= 100 && (expected as number) <= 999)
  ) {
    throw new PrismError({
      code: 'invalid-request',
      message: `toHaveStatus() needs a status code (100 to 999) or a class such as '2xx', but got ${show(expected)}.`,
      retryable: false,
    });
  }
  const first = isClass ? Number((expected as string).charAt(0)) : undefined;
  return (res) => ({
    pass: first === undefined ? res.status === expected : Math.floor(res.status / 100) === first,
    expectedText: `status ${expected}`,
    receivedText: `status ${res.status}${res.statusText === '' ? '' : ` (${res.statusText})`}`,
    expected,
    actual: res.status,
  });
}

function headerChecker(name: string, expected: string | RegExp | undefined): Checker {
  if (typeof name !== 'string' || name === '') {
    throw new PrismError({
      code: 'invalid-request',
      message: 'toHaveHeader() needs a header name, for example toHaveHeader("content-type").',
      retryable: false,
    });
  }
  const lower = name.toLowerCase();
  const re = expected instanceof RegExp ? regexpOf(expected) : undefined;
  return (res) => {
    const value =
      lower === 'set-cookie' ? res.getSetCookie().join('\n') || undefined : res.header(lower);
    const pass =
      value !== undefined &&
      (expected === undefined || (re === undefined ? value === expected : re.test(value)));
    return {
      pass,
      expectedText:
        expected === undefined
          ? `header "${lower}"`
          : `header "${lower}" ${re === undefined ? '=' : 'matching'} ${show(expected)}`,
      receivedText: value === undefined ? `no "${lower}" header` : `"${lower}: ${value}"`,
      expected: expected ?? true,
      actual: value,
    };
  };
}

function jsonPathChecker(path: string, expected: unknown): Checker {
  const segments = parseJsonPath(path);
  const withValue = expected !== undefined;
  const re = expected instanceof RegExp ? regexpOf(expected) : undefined;
  return (res) => {
    const body = readJson(res);
    const expectedText = withValue ? `${path} = ${show(expected)}` : `a value at ${path}`;
    if (!body.ok) {
      return {
        pass: false,
        unreadable: body.why,
        expectedText,
        receivedText: body.why,
        expected,
        actual: undefined,
      };
    }
    const found = getJsonPath(body.value, segments);
    if (!found.found) {
      return {
        pass: false,
        expectedText,
        receivedText: `nothing at ${path} (${found.existing} exists)`,
        expected,
        actual: undefined,
      };
    }
    const pass = !withValue
      ? true
      : re !== undefined
        ? typeof found.value === 'string' && re.test(found.value)
        : isDeepStrictEqual(found.value, expected);
    return {
      pass,
      expectedText,
      receivedText: `${path} = ${show(found.value)}`,
      expected,
      actual: found.value,
    };
  };
}

function schemaChecker(schema: JsonSchema): Checker {
  return (res) => {
    const body = readJson(res);
    if (!body.ok) {
      return {
        pass: false,
        unreadable: body.why,
        expectedText: 'a body matching the schema',
        receivedText: body.why,
        expected: schema,
        actual: undefined,
      };
    }
    const result = validateSchema(body.value, schema);
    const shown = result.errors.slice(0, 5).map((e) => `${e.path}: ${e.message}`);
    const more = result.errors.length > 5 ? ` (+${result.errors.length - 5} more)` : '';
    return {
      pass: result.valid,
      expectedText: 'a body matching the schema',
      receivedText: result.valid
        ? 'a body that matches it'
        : `${result.errors.length} schema error${result.errors.length === 1 ? '' : 's'}: ${shown.join('; ')}${more}`,
      expected: schema,
      actual: result.valid ? 'valid' : result.errors.map((e) => `${e.path}: ${e.message}`),
      details: { schemaErrors: result.errors },
    };
  };
}

function timeChecker(ms: number): Checker {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) {
    throw new PrismError({
      code: 'invalid-request',
      message: `toRespondWithin() needs a finite number of milliseconds >= 0, but got ${String(ms)}.`,
      retryable: false,
    });
  }
  return (res) => ({
    pass: res.elapsed <= ms,
    expectedText: `a response within ${formatDuration(ms)}`,
    receivedText: `a response after ${formatDuration(res.elapsed)}`,
    expected: ms,
    actual: Math.round(res.elapsed * 1000) / 1000,
  });
}

/** Read through a call, so TypeScript does not keep a narrowing across `await`s. */
function aborted(signal: AbortSignal | undefined): boolean {
  return signal?.aborted === true;
}

function passes(check: Check, negated: boolean): boolean {
  if (check.unreadable !== undefined) return false;
  return negated ? !check.pass : check.pass;
}

function sleep(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted === true) {
      resolve();
      return;
    }
    const done = (): void => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener('abort', done, { once: true });
  });
}

function cancelled(call: string, elapsedMs: number, attempts: number): PrismError {
  return new PrismError({
    code: 'cancelled',
    message: `${call} was cancelled after ${formatDuration(elapsedMs)} (${attempts} request${attempts === 1 ? '' : 's'}).`,
    retryable: false,
  });
}

/**
 * Sends one request with a signal that aborts at the deadline (giving a
 * request started just before it at least {@link MIN_ATTEMPT_MS}), or when
 * the caller's signal aborts. A send function that ignores the signal is
 * given up on {@link SETTLE_GRACE_MS} later.
 */
async function sendOnce(
  send: SendRequest,
  deadline: number,
  outer: AbortSignal | undefined,
): Promise<HttpResponse> {
  const controller = new AbortController();
  const onAbort = (): void => controller.abort(outer?.reason);
  outer?.addEventListener('abort', onAbort, { once: true });
  const abortAt = Math.max(deadline, Date.now() + MIN_ATTEMPT_MS);
  const abortTimer = setTimeout(() => controller.abort(), abortAt - Date.now());
  let giveUp: ReturnType<typeof setTimeout> | undefined;
  const limitMs = abortAt - Date.now() + SETTLE_GRACE_MS;
  try {
    const sent = Promise.resolve(send(controller.signal));
    const stuck = new Promise<never>((_, reject) => {
      giveUp = setTimeout(
        () =>
          reject(
            new PrismError({
              code: 'timeout',
              message:
                `the request did not settle within ${formatDuration(SETTLE_GRACE_MS)} after expect() aborted it. ` +
                'Pass the signal on to the request: expect((signal) => api.get(url, { signal })).',
              retryable: false,
            }),
          ),
        limitMs,
      );
    });
    const res = await Promise.race([sent, stuck]);
    if (!isResponse(res)) {
      throw new PrismError({
        code: 'invalid-request',
        message: `The function passed to expect() must return a response, for example () => api.get('/orders/1'), but it returned ${show(res)}.`,
        retryable: false,
      });
    }
    return res;
  } finally {
    clearTimeout(abortTimer);
    clearTimeout(giveUp);
    outer?.removeEventListener('abort', onAbort);
  }
}

function describeTarget(res: HttpResponse | undefined): string {
  if (res === undefined) return 'request';
  const req = res.request;
  return `${req.method} ${req.url}`;
}

function matcherCall(matcher: string, negated: boolean, args: string): string {
  return `${negated ? '.not' : ''}.${matcher}(${args})`;
}

interface Failure {
  readonly target: string;
  readonly call: string;
  readonly matcher: string;
  readonly negated: boolean;
  readonly check: Check | undefined;
  readonly lastError: Error | undefined;
  readonly timing: string;
  readonly hint: string;
  readonly details: Readonly<Record<string, unknown>>;
  readonly expectedFallback: unknown;
}

function fail(f: Failure): PrismAssertionError {
  const expected =
    f.check === undefined ? undefined : `${f.negated ? 'not ' : ''}${f.check.expectedText}`;
  let received: string;
  if (f.check === undefined) {
    received = `no response; the last request failed: ${(f.lastError?.message ?? 'unknown error').replace(/\.$/, '')}`;
  } else if (f.check.unreadable !== undefined) {
    received = `${f.check.unreadable}, so it cannot be checked (fails with and without .not)`;
  } else {
    received = f.check.receivedText;
  }
  const message =
    `expect(${f.target})${f.call} failed${f.timing}. ` +
    (expected === undefined ? '' : `Expected: ${expected}. `) +
    `Received: ${received}.${f.hint}`;
  const lastError =
    f.lastError === undefined
      ? undefined
      : {
          name: f.lastError.name,
          message: f.lastError.message,
          ...('code' in f.lastError ? { code: (f.lastError as { code: unknown }).code } : {}),
        };
  return new PrismAssertionError(
    maskSecrets({
      message,
      matcher: f.matcher,
      negated: f.negated,
      expected: f.check?.expected ?? f.expectedFallback,
      actual: f.check?.actual,
      details: {
        ...f.details,
        ...(expected === undefined ? {} : { expected }),
        received,
        ...(f.check?.details ?? {}),
        ...(lastError === undefined ? {} : { lastError }),
      },
    }),
  );
}

async function run(
  source: ResponseSource,
  matcher: string,
  args: string,
  negated: boolean,
  checker: Checker,
  expectedFallback: unknown,
  options: ExpectOptions | undefined,
): Promise<void> {
  const timeoutMs = checkTimeoutOption(options);
  const signal = options?.signal;
  const call = matcherCall(matcher, negated, args);
  const started = Date.now();

  if (typeof source !== 'function') {
    if (signal?.aborted === true) throw cancelled(`expect(…)${call}`, 0, 0);
    const res = isResponse(source) ? source : await source;
    if (!isResponse(res)) {
      throw new PrismError({
        code: 'invalid-request',
        message: `expect() needs a response, a pending request such as api.get('/x'), or a function that sends one, but got ${show(res)}.`,
        retryable: false,
      });
    }
    const check = checker(res);
    if (passes(check, negated)) return;
    throw fail({
      target: describeTarget(res),
      call,
      matcher,
      negated,
      check,
      lastError: undefined,
      timing: '',
      hint:
        ' This checked one response. To send the request again until it passes, pass a function: ' +
        `expect(() => api.get(…))${call}.`,
      details: { status: res.status, url: res.request.url, attempts: 1 },
      expectedFallback,
    });
  }

  const deadline = started + timeoutMs;
  let attempts = 0;
  let lastRes: HttpResponse | undefined;
  let lastCheck: Check | undefined;
  let lastError: Error | undefined;
  for (;;) {
    if (aborted(signal))
      throw cancelled(`expect(${describeTarget(lastRes)})${call}`, Date.now() - started, attempts);
    attempts++;
    try {
      const res = await sendOnce(source, deadline, signal);
      const check = checker(res);
      if (passes(check, negated)) return;
      lastRes = res;
      lastCheck = check;
      lastError = undefined;
    } catch (error) {
      if (aborted(signal))
        throw cancelled(
          `expect(${describeTarget(lastRes)})${call}`,
          Date.now() - started,
          attempts,
        );
      const retryable =
        error instanceof HttpRequestError ||
        (error instanceof PrismError && error.code === 'timeout');
      if (!retryable) throw error;
      lastError = error as Error;
      lastCheck = undefined;
    }
    const now = Date.now();
    if (now >= deadline) break;
    await sleep(Math.min(AUTO_WAIT_BACKOFF_MS[attempts - 1] ?? 500, deadline - now), signal);
  }
  const elapsedMs = Date.now() - started;
  throw fail({
    target: describeTarget(lastRes),
    call,
    matcher,
    negated,
    check: lastCheck,
    lastError,
    timing: ` after ${formatDuration(elapsedMs)} (timeout ${formatDuration(timeoutMs)}, ${attempts} request${attempts === 1 ? '' : 's'})`,
    hint: lastCheck === undefined ? ' Check that the server is running and reachable.' : '',
    details: {
      timeoutMs,
      elapsedMs,
      attempts,
      ...(lastRes === undefined ? {} : { status: lastRes.status, url: lastRes.request.url }),
    },
    expectedFallback,
  });
}

function responseAssertions(source: ResponseSource, negated: boolean): ResponseAssertions {
  return {
    get not() {
      return responseAssertions(source, !negated);
    },
    async toHaveStatus(expected, options) {
      return run(
        source,
        'toHaveStatus',
        show(expected),
        negated,
        statusChecker(expected),
        expected,
        options,
      );
    },
    async toHaveHeader(name, expected, options) {
      const args = expected === undefined ? show(name) : `${show(name)}, ${show(expected)}`;
      return run(
        source,
        'toHaveHeader',
        args,
        negated,
        headerChecker(name, expected),
        expected,
        options,
      );
    },
    async toHaveJsonPath(path, expected, options) {
      const args = expected === undefined ? show(path) : `${show(path)}, ${show(expected)}`;
      return run(
        source,
        'toHaveJsonPath',
        args,
        negated,
        jsonPathChecker(path, expected),
        expected,
        options,
      );
    },
    async toMatchSchema(schema, options) {
      return run(
        source,
        'toMatchSchema',
        'schema',
        negated,
        schemaChecker(schema),
        schema,
        options,
      );
    },
    async toRespondWithin(ms, options) {
      return run(source, 'toRespondWithin', show(ms), negated, timeChecker(ms), ms, options);
    },
  };
}

/**
 * Prism's `expect`: retrying assertions on UI elements (core's locator
 * assertions, CORE-6) and on HTTP responses (API-3, API-4), in one function.
 *
 * - `expect(session, locator)` and `expect(app.find(locator))` return core's
 *   `LocatorAssertions` (`toBeVisible`, `toHaveText`, …).
 * - `expect(response)`, `expect(api.get('/x'))` and
 *   `expect((signal) => api.get('/x', { signal }))` return
 *   {@link ResponseAssertions} (`toHaveStatus`, `toHaveHeader`,
 *   `toHaveJsonPath`, `toMatchSchema`, `toRespondWithin`). Only the function
 *   form retries, because only it can send the request again.
 *
 * @example
 * ```ts
 * import { by, expect, test } from 'prismtest';
 *
 * test('order shows in the app', async ({ api, app }) => {
 *   const created = api.post('/orders', { json: { sku: 'TSHIRT-M', qty: 2 } });
 *   await expect(created).toHaveStatus(201);
 *   const order = await created.json<{ id: string }>();
 *   await expect((signal) => api.get(`/orders/${order.id}`, { signal })).toHaveJsonPath('$.state', 'paid');
 *   await expect(app.find(by.text(order.id))).toBeVisible();
 * });
 * ```
 */
export function expect(session: DriverSession, locator: Locator): LocatorAssertions;
export function expect(target: BoundLocator): LocatorAssertions;
export function expect(source: ResponseSource): ResponseAssertions;
export function expect(
  target: DriverSession | BoundLocator | ResponseSource,
  locator?: Locator,
): LocatorAssertions | ResponseAssertions {
  if (
    locator === undefined &&
    (typeof target === 'function' || isResponse(target) || isThenable(target))
  ) {
    return responseAssertions(target as ResponseSource, false);
  }
  if (locator === undefined) return coreExpect(target as BoundLocator);
  return coreExpect(target as DriverSession, locator);
}
