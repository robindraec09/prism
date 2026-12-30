import { isDeepStrictEqual, inspect } from 'node:util';

import {
  HOST_GRACE_MS,
  PrismAssertionError,
  PrismError,
  budgetUntil,
  cancelledError,
  expect as coreExpect,
  formatDuration,
  getAutoWaitDefaults,
  maskSecrets,
  poll,
  type Attempt,
  type BoundLocator,
  type DriverSession,
  type ExpectOptions,
  type Locator,
  type LocatorAssertions,
} from '@prismtest/core';

import { HttpRequestError } from './errors.js';
import {
  formatGraphQLError,
  formatGraphQLErrors,
  formatGraphQLPath,
  matchesGraphQLError,
  readGraphQL,
  type GraphQLErrorMatch,
  type GraphQLFormattedError,
} from './graphql.js';
import { getJsonPath, parseJsonPath, type JsonPathSegment } from './json-path.js';
import { MASK, isSensitiveHeader, isSensitiveName, maskHeaderValue } from './mask.js';
import { OpenApiSpec, formatOpenApiError, type OpenApiError } from './openapi.js';
import { HttpResponse, isMaskedResponseHeader } from './response.js';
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
 * Options of {@link ResponseAssertions.toMatchOpenApi}: the usual
 * `timeoutMs` and `signal`, and whether to check the request too.
 *
 * @example
 * ```ts
 * import type { OpenApiExpectOptions } from '@prismtest/api';
 *
 * const opts: OpenApiExpectOptions = { request: true, timeoutMs: 10_000 };
 * ```
 */
export interface OpenApiExpectOptions extends ExpectOptions {
  /**
   * Also validate the request the response answers, as it was sent
   * (parameters and body; a streamed body is not kept, so not checked).
   * Default `false`.
   */
  readonly request?: boolean;
}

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
 * With a response or a pending response, the matcher checks once; for a
 * pending response `timeoutMs` does not apply (the request's own `timeout`
 * does), and `signal` stops the wait with `cancelled`.
 *
 * Failures reject with `PrismAssertionError` (code `assertion-failed`) with
 * `expected` and `actual` for reporters; registered secrets are masked in
 * the message and values, and response bodies are only quoted where the
 * matcher reads them (a JSON path value, schema errors). Values of headers
 * that request logs mask (`set-cookie`, `authorization`, token and key
 * headers, the client's `maskHeaders`) are shown masked, keeping cookie
 * names (`sid=***; HttpOnly`), and so are JSON strings under secret-looking
 * keys (`access_token`, `password`, `session…`).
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
   * The response matches the OpenAPI spec (API-4; see `loadOpenApi`): the
   * operation for its method and URL documents its status, required headers
   * are there and match, the content type is documented and a JSON body
   * matches the schema. With `{ request: true }` the request must match too.
   * A request the spec has no operation for fails, also under `.not`.
   *
   * @example
   * ```ts
   * const spec = loadOpenApi('./openapi.json');
   * await expect(api.get('/orders/42')).toMatchOpenApi(spec);
   * await expect((signal) => api.post('/orders', { json: order, signal })).toMatchOpenApi(spec, { request: true });
   * ```
   */
  toMatchOpenApi(spec: OpenApiSpec, options?: OpenApiExpectOptions): Promise<void>;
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
  /**
   * The response is a GraphQL response (a JSON object with `data` and/or
   * `errors`, whatever the HTTP status) without errors (API-5). A failure
   * lists each error with its path and code:
   * `Received: 1 GraphQL error (HTTP 200): order: Order 9 not found. (NOT_FOUND).`
   * A body that is not a GraphQL response fails, also under `.not`.
   *
   * @example
   * ```ts
   * await expect(api.graphql({ query: '{ order(id: "42") { state } }' })).toHaveNoGraphQLErrors();
   * ```
   */
  toHaveNoGraphQLErrors(options?: ExpectOptions): Promise<void>;
  /**
   * The GraphQL response has an error; with `expected`, one whose message
   * equals the string or matches the RegExp, or that matches every property
   * of a {@link GraphQLErrorMatch} (`message`, `path`, `code` from
   * `extensions.code`). A body that is not a GraphQL response fails, also
   * under `.not`.
   *
   * @example
   * ```ts
   * await expect(api.graphql({ query: '{ order(id: "9") { id } }' })).toHaveGraphQLError({
   *   path: 'order',
   *   code: 'NOT_FOUND',
   * });
   * await expect(res).toHaveGraphQLError(/not found/);
   * ```
   */
  toHaveGraphQLError(
    expected?: string | RegExp | GraphQLErrorMatch,
    options?: ExpectOptions,
  ): Promise<void>;
  /**
   * The GraphQL response's `data` has a value at `path` (`$.order.state`,
   * the JSON-path subset of `toHaveJsonPath`, starting at `data`); with
   * `expected`, the value deep-equals it (a RegExp tests a string). Errors
   * next to the data do not fail it, but a failure message lists them. A
   * body that is not a GraphQL response fails, also under `.not`.
   *
   * @example
   * ```ts
   * await expect((signal) =>
   *   api.graphql({ query: '{ order(id: "42") { state } }', signal }),
   * ).toHaveGraphQLData('$.order.state', 'PAID');
   * ```
   */
  toHaveGraphQLData(path: string, expected?: unknown, options?: ExpectOptions): Promise<void>;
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
    // Cookies, tokens and keys (the headers request logs mask) are masked in the
    // message and values too; cookie names, attributes and auth schemes stay readable.
    const sensitive = isMaskedResponseHeader(res, lower);
    const shownValue = value === undefined || !sensitive ? value : maskHeaderValue(lower, value);
    const shownExpected =
      sensitive && typeof expected === 'string' ? maskHeaderValue(lower, expected) : expected;
    return {
      pass,
      expectedText:
        expected === undefined
          ? `header "${lower}"`
          : `header "${lower}" ${re === undefined ? '=' : 'matching'} ${show(shownExpected)}`,
      receivedText:
        shownValue === undefined
          ? `no "${lower}" header`
          : `"${lower}: ${shownValue}"${sensitive ? ' (value masked)' : ''}`,
      expected: shownExpected ?? true,
      actual: shownValue,
    };
  };
}

/**
 * Masks what looks secret in a value read from a JSON body before it is
 * quoted: everything under a key such as `access_token`, `password` or
 * `session` (the rule request logs use for header and query names). Only
 * strings are masked: numbers and booleans (`sessionCount: 3`) stay readable.
 * `underSecret` masks the value itself (its path ends in such a key).
 */
function redact(value: unknown, underSecret: boolean): unknown {
  if (typeof value === 'string') return underSecret ? MASK : value;
  if (value === null || typeof value !== 'object' || value instanceof RegExp) return value;
  if (Array.isArray(value)) return value.map((item) => redact(item, underSecret));
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [
      key,
      redact(item, underSecret || isSensitiveName(key)),
    ]),
  );
}

/** Whether the last property name of a JSON path looks secret (`$.auth.access_token`). */
function isSecretPath(path: string): boolean {
  const lastKey = parseJsonPath(path).findLast((s): s is string => typeof s === 'string');
  return lastKey !== undefined && isSensitiveName(lastKey);
}

/** The expected value as quoted: a RegExp is the user's pattern, shown as written. */
function shownJsonExpected(path: string, expected: unknown): unknown {
  return expected instanceof RegExp ? expected : redact(expected, isSecretPath(path));
}

/** The expected header value as quoted: masked like the header itself. */
function shownHeaderExpected(name: string, expected: string | RegExp | undefined): unknown {
  const lower = name.toLowerCase();
  return typeof expected === 'string' && isSensitiveHeader(lower, undefined)
    ? maskHeaderValue(lower, expected)
    : expected;
}

/** Checks the value at a parsed JSON path of a JSON value; `label` prefixes the path. */
function checkJsonValue(
  value: unknown,
  segments: readonly JsonPathSegment[],
  path: string,
  expected: unknown,
  label: string,
): Check {
  const withValue = expected !== undefined;
  const re = expected instanceof RegExp ? regexpOf(expected) : undefined;
  const shownExpected = shownJsonExpected(path, expected);
  const expectedText = withValue
    ? `${label}${path} = ${show(shownExpected)}`
    : `a value at ${label}${path}`;
  const found = getJsonPath(value, segments);
  if (!found.found) {
    return {
      pass: false,
      expectedText,
      receivedText: `nothing at ${label}${path} (${label}${found.existing} exists)`,
      expected: shownExpected,
      actual: undefined,
    };
  }
  const pass = !withValue
    ? true
    : re !== undefined
      ? typeof found.value === 'string' && re.test(found.value)
      : isDeepStrictEqual(found.value, expected);
  const shown = redact(found.value, isSecretPath(path));
  return {
    pass,
    expectedText,
    receivedText: `${label}${path} = ${show(shown)}`,
    expected: shownExpected,
    actual: shown,
  };
}

function jsonPathChecker(path: string, expected: unknown): Checker {
  const segments = parseJsonPath(path);
  return (res) => {
    const body = readJson(res);
    if (!body.ok) {
      const shownExpected = shownJsonExpected(path, expected);
      return {
        pass: false,
        unreadable: body.why,
        expectedText:
          expected !== undefined ? `${path} = ${show(shownExpected)}` : `a value at ${path}`,
        receivedText: body.why,
        expected: shownExpected,
        actual: undefined,
      };
    }
    return checkJsonValue(body.value, segments, path, expected, '');
  };
}

function graphqlErrorCount(errors: readonly GraphQLFormattedError[], status: number): string {
  return `${errors.length} GraphQL error${errors.length === 1 ? '' : 's'} (HTTP ${status})`;
}

function noGraphQLErrorsChecker(): Checker {
  const expectedText = 'no GraphQL errors';
  return (res) => {
    const read = readGraphQL(res);
    if (!read.ok) {
      return {
        pass: false,
        unreadable: read.why,
        expectedText,
        receivedText: read.why,
        expected: expectedText,
        actual: undefined,
      };
    }
    const errors = read.result.errors ?? [];
    return {
      pass: errors.length === 0,
      expectedText,
      receivedText:
        errors.length === 0
          ? `no GraphQL errors (HTTP ${res.status})`
          : `${graphqlErrorCount(errors, res.status)}: ${formatGraphQLErrors(errors)}`,
      expected: expectedText,
      actual: errors.map(formatGraphQLError),
      details: { graphqlErrors: errors },
    };
  };
}

function normaliseErrorMatch(
  expected: string | RegExp | GraphQLErrorMatch | undefined,
): GraphQLErrorMatch | undefined {
  if (expected === undefined) return undefined;
  if (typeof expected === 'string') return { message: expected };
  if (expected instanceof RegExp) return { message: regexpOf(expected) };
  const bad = (): never => {
    throw new PrismError({
      code: 'invalid-request',
      message:
        "toHaveGraphQLError() takes a message (string or RegExp) or { message?, path?, code? } with at least one of them, for example toHaveGraphQLError({ path: 'order', code: 'NOT_FOUND' }).",
      retryable: false,
    });
  };
  if (typeof expected !== 'object' || expected === null || Array.isArray(expected)) return bad();
  const { message, path, code } = expected;
  const known = new Set(['message', 'path', 'code']);
  if (Object.keys(expected).some((key) => !known.has(key))) return bad();
  if (message === undefined && path === undefined && code === undefined) return bad();
  if (message !== undefined && typeof message !== 'string' && !(message instanceof RegExp)) {
    return bad();
  }
  if (
    path !== undefined &&
    typeof path !== 'string' &&
    !(Array.isArray(path) && path.every((p) => typeof p === 'string' || typeof p === 'number'))
  ) {
    return bad();
  }
  if (code !== undefined && typeof code !== 'string') return bad();
  return {
    ...(message === undefined
      ? {}
      : { message: message instanceof RegExp ? regexpOf(message) : message }),
    ...(path === undefined ? {} : { path }),
    ...(code === undefined ? {} : { code }),
  };
}

function describeErrorMatch(match: GraphQLErrorMatch | undefined): string {
  if (match === undefined) return 'a GraphQL error';
  const parts: string[] = [];
  if (match.message !== undefined) {
    parts.push(
      match.message instanceof RegExp
        ? `message matching ${String(match.message)}`
        : `message ${show(match.message)}`,
    );
  }
  if (match.path !== undefined) {
    parts.push(
      `path ${show(typeof match.path === 'string' ? match.path : formatGraphQLPath(match.path))}`,
    );
  }
  if (match.code !== undefined) parts.push(`code ${show(match.code)}`);
  return `a GraphQL error with ${parts.join(', ')}`;
}

function graphqlErrorChecker(match: GraphQLErrorMatch | undefined): Checker {
  const expectedText = describeErrorMatch(match);
  return (res) => {
    const read = readGraphQL(res);
    if (!read.ok) {
      return {
        pass: false,
        unreadable: read.why,
        expectedText,
        receivedText: read.why,
        expected: expectedText,
        actual: undefined,
      };
    }
    const errors = read.result.errors ?? [];
    const pass =
      match === undefined ? errors.length > 0 : errors.some((e) => matchesGraphQLError(e, match));
    return {
      pass,
      expectedText,
      receivedText:
        errors.length === 0
          ? `no GraphQL errors (HTTP ${res.status})`
          : `${graphqlErrorCount(errors, res.status)}: ${formatGraphQLErrors(errors)}`,
      expected: expectedText,
      actual: errors.map(formatGraphQLError),
      details: { graphqlErrors: errors },
    };
  };
}

function graphqlDataChecker(path: string, expected: unknown): Checker {
  const segments = parseJsonPath(path);
  return (res) => {
    const read = readGraphQL(res);
    if (!read.ok) {
      const shownExpected = shownJsonExpected(path, expected);
      return {
        pass: false,
        unreadable: read.why,
        expectedText:
          expected !== undefined
            ? `data ${path} = ${show(shownExpected)}`
            : `a value at data ${path}`,
        receivedText: read.why,
        expected: shownExpected,
        actual: undefined,
      };
    }
    const { data } = read.result;
    const errors = read.result.errors ?? [];
    const check = checkJsonValue(data ?? null, segments, path, expected, 'data ');
    const noData = (data === undefined || data === null) && segments.length > 0;
    const receivedText = noData
      ? `data is ${data === undefined ? 'missing' : 'null'}`
      : check.receivedText;
    return {
      ...check,
      receivedText:
        errors.length === 0
          ? receivedText
          : `${receivedText}; ${graphqlErrorCount(errors, res.status)}: ${formatGraphQLErrors(errors)}`,
      details: errors.length === 0 ? undefined : { graphqlErrors: errors },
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

function openApiChecker(spec: OpenApiSpec, request: boolean): Checker {
  if (!(spec instanceof OpenApiSpec)) {
    throw new PrismError({
      code: 'invalid-request',
      message:
        "toMatchOpenApi() needs a spec from loadOpenApi(), for example toMatchOpenApi(loadOpenApi('./openapi.json')).",
      retryable: false,
    });
  }
  return (res) => {
    const response = spec.validateResponse(res);
    const sent = request ? spec.validateSentRequest(res) : undefined;
    const errors: OpenApiError[] = [...(sent?.errors ?? []), ...response.errors];
    const op = response.operation ?? sent?.operation;
    const expectedText = `a ${request ? 'request and response' : 'response'} matching ${
      op === undefined ? 'the OpenAPI spec' : `${op.method} ${op.path} in the OpenAPI spec`
    }`;
    // Without an operation nothing could be checked: fail with and without `.not`.
    const missing = errors.find((e) => e.in === 'operation');
    if (missing !== undefined) {
      return {
        pass: false,
        unreadable: missing.message.replace(/\.$/, ''),
        expectedText,
        receivedText: missing.message,
        expected: 'a documented operation',
        actual: undefined,
        details: { openApiErrors: errors },
      };
    }
    const lines = errors.map(formatOpenApiError);
    const shown = lines.slice(0, 5);
    const more = lines.length > 5 ? ` (+${lines.length - 5} more)` : '';
    return {
      pass: errors.length === 0,
      expectedText,
      receivedText:
        errors.length === 0
          ? 'one that matches it'
          : `${errors.length} error${errors.length === 1 ? '' : 's'}: ${shown.join('; ')}${more}`,
      expected: op === undefined ? 'the OpenAPI spec' : `${op.method} ${op.path}`,
      actual: errors.length === 0 ? 'valid' : lines,
      details: {
        openApiErrors: errors,
        ...(op === undefined ? {} : { operation: op }),
      },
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

/**
 * Awaits a pending response, or rejects with `cancelled` as soon as `signal`
 * aborts (the request itself is left to its own signal and timeout).
 */
function untilCancelled<T>(
  pending: PromiseLike<T>,
  what: string,
  signal: AbortSignal | undefined,
): Promise<T> {
  const started = Date.now();
  const promise = Promise.resolve(pending);
  if (signal === undefined) return promise;
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => {
      promise.catch(() => undefined);
      reject(cancelledError(what, 0, Date.now() - started, signal));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error: unknown) => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
}

/**
 * Sends one request with a signal that aborts at the deadline (giving a
 * request started just before it at least core's minimum call budget, 1 s),
 * or when the caller's signal aborts. A send function that ignores the signal
 * is given up on core's host grace ({@link HOST_GRACE_MS}, 2 s) later.
 */
async function sendOnce(
  send: SendRequest,
  deadline: number,
  outer: AbortSignal | undefined,
): Promise<HttpResponse> {
  const controller = new AbortController();
  const onAbort = (): void => controller.abort(outer?.reason);
  outer?.addEventListener('abort', onAbort, { once: true });
  const budgetMs = budgetUntil(deadline);
  const abortTimer = setTimeout(() => controller.abort(), budgetMs);
  let giveUp: ReturnType<typeof setTimeout> | undefined;
  const limitMs = budgetMs + HOST_GRACE_MS;
  try {
    const sent = Promise.resolve(send(controller.signal));
    const stuck = new Promise<never>((_, reject) => {
      giveUp = setTimeout(
        () =>
          reject(
            new PrismError({
              code: 'timeout',
              message:
                `the request did not settle within ${formatDuration(HOST_GRACE_MS)} after expect() aborted it. ` +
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

  if (typeof source !== 'function') {
    // One check of a response that exists or is on its way: `timeoutMs` does not
    // apply (the request's own `timeout` and signal do), but `signal` stops the wait.
    const what = `expect(request)${call}`;
    if (aborted(signal)) throw cancelledError(what, 0, 0, signal);
    const res = isResponse(source) ? source : await untilCancelled(source, what, signal);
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

  // Core's auto-wait loop (back-off, a last attempt at the deadline, cancellation).
  let lastRes: HttpResponse | undefined;
  let lastCheck: Check | undefined;
  let lastError: Error | undefined;
  const result = await poll<undefined, undefined>(
    async (_n, deadline): Promise<Attempt<undefined, undefined>> => {
      try {
        const res = await sendOnce(source, deadline, signal);
        const check = checker(res);
        if (passes(check, negated)) return { ok: true, value: undefined };
        lastRes = res;
        lastCheck = check;
        lastError = undefined;
      } catch (error) {
        const retryable =
          error instanceof HttpRequestError ||
          (error instanceof PrismError && error.code === 'timeout');
        // poll() turns any error into `cancelled` when the signal fired.
        if (!retryable || aborted(signal)) throw error;
        lastError = error as Error;
        lastCheck = undefined;
      }
      return { ok: false, failure: undefined };
    },
    { timeoutMs, signal, what: `expect(request)${call}` },
  );
  if (result.ok) return;
  const { attempts, elapsedMs } = result;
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
      const checker = headerChecker(name, expected);
      const shown = shownHeaderExpected(name, expected);
      const args = expected === undefined ? show(name) : `${show(name)}, ${show(shown)}`;
      return run(source, 'toHaveHeader', args, negated, checker, shown, options);
    },
    async toHaveJsonPath(path, expected, options) {
      const checker = jsonPathChecker(path, expected);
      const shown = shownJsonExpected(path, expected);
      const args = expected === undefined ? show(path) : `${show(path)}, ${show(shown)}`;
      return run(source, 'toHaveJsonPath', args, negated, checker, shown, options);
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
    async toMatchOpenApi(spec, options) {
      const request = options?.request === true;
      return run(
        source,
        'toMatchOpenApi',
        request ? 'spec, { request: true }' : 'spec',
        negated,
        openApiChecker(spec, request),
        'a response matching the OpenAPI spec',
        options,
      );
    },
    async toRespondWithin(ms, options) {
      return run(source, 'toRespondWithin', show(ms), negated, timeChecker(ms), ms, options);
    },
    async toHaveNoGraphQLErrors(options) {
      return run(
        source,
        'toHaveNoGraphQLErrors',
        '',
        negated,
        noGraphQLErrorsChecker(),
        'no GraphQL errors',
        options,
      );
    },
    async toHaveGraphQLError(expected, options) {
      const match = normaliseErrorMatch(expected);
      const args = expected === undefined ? '' : show(expected);
      return run(
        source,
        'toHaveGraphQLError',
        args,
        negated,
        graphqlErrorChecker(match),
        describeErrorMatch(match),
        options,
      );
    },
    async toHaveGraphQLData(path, expected, options) {
      const checker = graphqlDataChecker(path, expected);
      const shown = shownJsonExpected(path, expected);
      const args = expected === undefined ? show(path) : `${show(path)}, ${show(shown)}`;
      return run(source, 'toHaveGraphQLData', args, negated, checker, shown, options);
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
 *   `toHaveJsonPath`, `toMatchSchema`, `toMatchOpenApi`, `toRespondWithin`,
 *   and for GraphQL `toHaveNoGraphQLErrors`, `toHaveGraphQLError`,
 *   `toHaveGraphQLData`). Only the function form retries, because only it
 *   can send the request again.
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
