import http from 'node:http';
import https from 'node:https';

import { destroyStreams, encodeForm, encodeMultipart } from './body.js';
import { CookieJar } from './cookies.js';
import { ACCEPT_ENCODING } from './decode.js';
import { PreparedRequestImpl } from './request.js';
import type { HttpResponse } from './response.js';
import { createTransport } from './transport.js';
import type {
  HeaderInput,
  HttpClientOptions,
  HttpMethod,
  MetricsHook,
  Middleware,
  RequestHandler,
  RequestOptions,
  StreamBody,
} from './types.js';
import { appendQuery, baseUrlParts, resolveAgainst, resolveUrl } from './url.js';

/**
 * The promise returned by every request method. Await it for the
 * {@link HttpResponse}, or call `.json()` / `.text()` on it directly.
 *
 * @example
 * ```ts
 * const order = await client.post('/orders', { json: { sku: 'TSHIRT-M' } }).json<{ id: string }>();
 * ```
 */
export interface ResponsePromise extends Promise<HttpResponse> {
  /** Waits for the response and parses its body as JSON. */
  json<T = unknown>(): Promise<T>;
  /** Waits for the response and decodes its body as text. */
  text(): Promise<string>;
}

/** Options for methods that usually carry no body. */
export type BodylessRequestOptions = Omit<RequestOptions, 'method'>;

/**
 * An HTTP client: one request pipeline (defaults, middleware, transport,
 * metrics hooks) shared by API tests and the load engine. Create one with
 * {@link createHttpClient}.
 *
 * @example
 * ```ts
 * const api = createHttpClient({ baseURL: 'http://localhost:3000' });
 * const res = await api.get('/health');
 * await api.close();
 * ```
 */
export interface HttpClient {
  /**
   * Sends a request with any method (default `GET`).
   *
   * @example
   * ```ts
   * await api.request('/items/1', { method: 'PURGE' });
   * ```
   */
  request(url: string | URL, options?: RequestOptions): ResponsePromise;
  /** Sends a `GET` request. @example `await api.get('/users', { query: { page: 2 } })` */
  get(url: string | URL, options?: BodylessRequestOptions): ResponsePromise;
  /** Sends a `HEAD` request. @example `await api.head('/files/a.zip')` */
  head(url: string | URL, options?: BodylessRequestOptions): ResponsePromise;
  /** Sends a `POST` request. @example `await api.post('/users', { json: { name: 'Ada' } })` */
  post(url: string | URL, options?: BodylessRequestOptions): ResponsePromise;
  /** Sends a `PUT` request. @example `await api.put('/users/1', { json: { name: 'Ada' } })` */
  put(url: string | URL, options?: BodylessRequestOptions): ResponsePromise;
  /** Sends a `PATCH` request. @example `await api.patch('/users/1', { json: { name: 'Ada' } })` */
  patch(url: string | URL, options?: BodylessRequestOptions): ResponsePromise;
  /** Sends a `DELETE` request. @example `await api.delete('/users/1')` */
  delete(url: string | URL, options?: BodylessRequestOptions): ResponsePromise;
  /** Sends an `OPTIONS` request. @example `await api.options('/users')` */
  options(url: string | URL, options?: BodylessRequestOptions): ResponsePromise;
  /**
   * Returns a new client with these options layered over this client's:
   * headers and tags are merged, middleware, metrics hooks and masked header
   * names are appended, other options replace. The new client shares this
   * client's connection pools.
   *
   * @example
   * ```ts
   * const admin = api.extend({ headers: { authorization: `Bearer ${token}` } });
   * ```
   */
  extend(options: HttpClientOptions): HttpClient;
  /**
   * The client's cookie jar, or `undefined` when cookies are off (the
   * default). Read it to inspect a session or hand it to another client.
   *
   * @example
   * ```ts
   * const api = createHttpClient({ baseURL, cookies: true });
   * await api.post('/login', { form: { user: 'ada', password: 'pw' } });
   * api.cookies?.getCookies(`${baseURL}/`).map((c) => c.name); // ['sid']
   * ```
   */
  readonly cookies: CookieJar | undefined;
  /**
   * Closes the connection pools this client created. Clients made with
   * {@link HttpClient.extend} share their parent's pools and close nothing.
   *
   * @example
   * ```ts
   * afterAll(() => api.close());
   * ```
   */
  close(): Promise<void>;
}

const DEFAULT_TIMEOUT = 30_000;
const DEFAULT_MAX_REDIRECTS = 20;
// Idle keep-alive sockets are closed after this long, before most servers and proxies
// close them (Node 5 s, many load balancers 5-60 s), to avoid reusing a socket the
// server is closing. Servers that send `Keep-Alive: timeout=N` are honoured by Node too.
const FREE_SOCKET_TIMEOUT = 4_000;
const EMPTY_TAGS: Readonly<Record<string, string>> = Object.freeze({});
const NO_HOOKS: readonly MetricsHook[] = Object.freeze([]);

function mergeHeaders(target: Record<string, string>, input: HeaderInput | undefined): void {
  if (input === undefined) {
    return;
  }
  for (const [name, value] of Object.entries(input)) {
    const key = name.toLowerCase();
    if (value === undefined || value === null) {
      Reflect.deleteProperty(target, key);
    } else {
      target[key] = String(value);
    }
  }
}

function toArray<T>(value: T | readonly T[] | undefined): readonly T[] {
  if (value === undefined) {
    return [];
  }
  return Array.isArray(value) ? (value as readonly T[]) : [value as T];
}

function checkTimeout(value: number | undefined, where: string): void {
  if (value !== undefined && (!Number.isFinite(value) || value < 0)) {
    throw new RangeError(
      `${where} timeout must be a finite number of milliseconds >= 0 (0 disables it), but got ${String(value)}.`,
    );
  }
}

function checkMaxRedirects(value: number | undefined, where: string): void {
  if (value !== undefined && (!Number.isInteger(value) || value < 0)) {
    throw new RangeError(
      `${where} maxRedirects must be an integer >= 0 (0 follows no redirect), but got ${String(value)}.`,
    );
  }
}

function checkMaxBodySize(value: number | undefined, where: string): void {
  if (value !== undefined && (!Number.isSafeInteger(value) || value < 0)) {
    throw new RangeError(
      `${where} maxBodySize must be an integer number of bytes >= 0 (0 disables it), but got ${String(value)}.`,
    );
  }
}

const BODY_OPTIONS = ['json', 'body', 'form', 'multipart'] as const;

function checkSingleBody(opts: RequestOptions): void {
  // Counted first: this runs for every request, and almost every request has at most one body.
  let n = 0;
  for (const key of BODY_OPTIONS) if (opts[key] !== undefined) n++;
  if (n > 1) {
    const set = BODY_OPTIONS.filter((key) => opts[key] !== undefined);
    throw new TypeError(
      `A request can have only one body, but it has ${set.map((key) => `\`${key}\``).join(' and ')}. ` +
        'Use `json` for a value to serialise, `form` for URL-encoded fields, `multipart` for fields and files, ' +
        'or `body` for a string or bytes.',
    );
  }
}

/** Resolves the `cookies` option: `undefined` keeps the inherited jar. */
function resolveJar(
  option: HttpClientOptions['cookies'],
  inherited: CookieJar | undefined,
): CookieJar | undefined {
  if (option === undefined) return inherited;
  if (option === true) return new CookieJar();
  if (option === false) return undefined;
  return option;
}

function toResponsePromise(promise: Promise<HttpResponse>): ResponsePromise {
  return Object.assign(promise, {
    json: <T>() => promise.then((res) => res.json<T>()),
    text: () => promise.then((res) => res.text()),
  });
}

/** Connection pools created by a root client, shared with clients made by `extend`. */
interface OwnedPools {
  http: http.Agent | undefined;
  https: https.Agent | undefined;
}

/** Agents passed by the user; never destroyed by Prism. */
type UserAgents = NonNullable<HttpClientOptions['agents']>;

function buildClient(
  options: HttpClientOptions,
  pools: OwnedPools,
  userAgents: UserAgents,
  owner: boolean,
  inheritedJar: CookieJar | undefined,
): HttpClient {
  checkTimeout(options.timeout, 'createHttpClient()');
  checkMaxRedirects(options.maxRedirects, 'createHttpClient()');
  checkMaxBodySize(options.maxBodySize, 'createHttpClient()');
  const baseURL =
    options.baseURL === undefined ? undefined : resolveUrl(options.baseURL, undefined);
  // Split once: resolving a path then parses one URL per request instead of three.
  const base = baseURL === undefined ? undefined : baseUrlParts(baseURL);
  const defaultDecompress = options.decompress ?? true;
  // `accept-encoding` is a default header, so middleware sees it and users can override
  // or remove it like any other default.
  const defaultHeaders: Record<string, string> = defaultDecompress
    ? { 'accept-encoding': ACCEPT_ENCODING }
    : {};
  mergeHeaders(defaultHeaders, options.headers);
  if (!defaultDecompress && defaultHeaders['accept-encoding'] === ACCEPT_ENCODING) {
    // Inherited from a parent client that decompresses.
    Reflect.deleteProperty(defaultHeaders, 'accept-encoding');
  }
  const defaultMaxBodySize = options.maxBodySize ?? 0;
  const defaultResponseBody = options.responseBody ?? 'buffer';
  const jar = resolveJar(options.cookies, inheritedJar);
  const defaultTimeout = options.timeout ?? DEFAULT_TIMEOUT;
  const defaultRedirect = options.redirect ?? 'follow';
  const defaultMaxRedirects = options.maxRedirects ?? DEFAULT_MAX_REDIRECTS;
  const defaultTags = options.tags ?? EMPTY_TAGS;
  const hooks = toArray(options.onMetrics);
  const maskNames =
    options.maskHeaders === undefined || options.maskHeaders.length === 0
      ? undefined
      : new Set(options.maskHeaders.map((name) => name.toLowerCase()));

  const transport = createTransport({
    hooks: hooks.length === 0 ? NO_HOOKS : hooks,
    maskNames,
    retryStale: options.retryStaleConnections ?? 'idempotent',
    jar,
    agentFor(protocol) {
      if (protocol === 'https:') {
        return (
          userAgents.https ??
          (pools.https ??= new https.Agent({ keepAlive: true, timeout: FREE_SOCKET_TIMEOUT }))
        );
      }
      return (
        userAgents.http ??
        (pools.http ??= new http.Agent({ keepAlive: true, timeout: FREE_SOCKET_TIMEOUT }))
      );
    },
  });

  // Compose the middleware once, not per request.
  let handler: RequestHandler = transport;
  const middleware: readonly Middleware[] = options.middleware ?? [];
  for (let i = middleware.length - 1; i >= 0; i--) {
    const step = middleware[i] as Middleware;
    const next = handler;
    handler = (req) => step(req, next);
  }

  function prepare(url: string | URL, opts: RequestOptions, method: string): PreparedRequestImpl {
    checkTimeout(opts.timeout, 'Request');
    checkMaxRedirects(opts.maxRedirects, 'Request');
    checkMaxBodySize(opts.maxBodySize, 'Request');
    checkSingleBody(opts);
    const target = resolveAgainst(url, base);
    if (opts.query !== undefined) {
      appendQuery(target, opts.query);
    }
    const headers = { ...defaultHeaders };
    mergeHeaders(headers, opts.headers);
    const decompress = opts.decompress ?? defaultDecompress;
    if (decompress !== defaultDecompress) {
      // Only the engine's own value is added or removed; a value the user set stays.
      if (decompress) {
        headers['accept-encoding'] ??= ACCEPT_ENCODING;
      } else if (headers['accept-encoding'] === ACCEPT_ENCODING) {
        Reflect.deleteProperty(headers, 'accept-encoding');
      }
    }

    let body: Buffer | StreamBody | undefined;
    if (opts.multipart !== undefined) {
      const encoded = encodeMultipart(opts.multipart);
      body = encoded.body;
      // Always ours: a content type without this boundary could not be parsed.
      headers['content-type'] = encoded.contentType;
    } else if (opts.form !== undefined) {
      body = encodeForm(opts.form);
      headers['content-type'] ??= 'application/x-www-form-urlencoded';
    } else if (opts.json !== undefined) {
      const text = JSON.stringify(opts.json) as string | undefined;
      if (text === undefined) {
        throw new TypeError(
          'The `json` option could not be serialised (JSON.stringify returned undefined).',
        );
      }
      body = Buffer.from(text, 'utf8');
      headers['content-type'] ??= 'application/json';
    } else if (typeof opts.body === 'string') {
      body = Buffer.from(opts.body, 'utf8');
      headers['content-type'] ??= 'text/plain;charset=utf-8';
    } else if (opts.body !== undefined) {
      body = Buffer.isBuffer(opts.body)
        ? opts.body
        : Buffer.from(opts.body.buffer, opts.body.byteOffset, opts.body.byteLength);
      headers['content-type'] ??= 'application/octet-stream';
    }

    return new PreparedRequestImpl(
      {
        method: method.toUpperCase(),
        url: target,
        headers,
        body,
        timeout: opts.timeout ?? defaultTimeout,
        redirect: opts.redirect ?? defaultRedirect,
        maxRedirects: opts.maxRedirects ?? defaultMaxRedirects,
        signal: opts.signal,
        name: opts.name,
        tags: opts.tags === undefined ? defaultTags : { ...defaultTags, ...opts.tags },
        maxBodySize: opts.maxBodySize ?? defaultMaxBodySize,
        responseBody: opts.responseBody ?? defaultResponseBody,
        decompress,
      },
      maskNames,
    );
  }

  function send(
    url: string | URL,
    opts: RequestOptions | undefined,
    method: HttpMethod,
  ): ResponsePromise {
    let promise: Promise<HttpResponse>;
    try {
      const prepared = prepare(url, opts ?? {}, method);
      const body = prepared.body;
      promise = handler(prepared);
      if (body !== undefined && !Buffer.isBuffer(body) && body.dispose !== undefined) {
        // The upload is over once the request settles: release file streams it never
        // reached (early response, abort, a redirect that dropped the body).
        promise = promise.finally(() => body.dispose?.());
      }
    } catch (err) {
      if (typeof opts?.multipart === 'object' && opts.multipart !== null) {
        destroyStreams(opts.multipart);
      }
      promise = Promise.reject(err as Error);
    }
    return toResponsePromise(promise);
  }

  return {
    request: (url, opts) => send(url, opts, opts?.method ?? 'GET'),
    get: (url, opts) => send(url, opts, 'GET'),
    head: (url, opts) => send(url, opts, 'HEAD'),
    post: (url, opts) => send(url, opts, 'POST'),
    put: (url, opts) => send(url, opts, 'PUT'),
    patch: (url, opts) => send(url, opts, 'PATCH'),
    delete: (url, opts) => send(url, opts, 'DELETE'),
    options: (url, opts) => send(url, opts, 'OPTIONS'),
    extend(more) {
      const headers: Record<string, string> = { ...defaultHeaders };
      mergeHeaders(headers, more.headers);
      const merged: HttpClientOptions = {
        ...options,
        ...more,
        headers,
        tags: { ...options.tags, ...more.tags },
        middleware: [...(options.middleware ?? []), ...(more.middleware ?? [])],
        onMetrics: [...hooks, ...toArray(more.onMetrics)],
        maskHeaders: [...(options.maskHeaders ?? []), ...(more.maskHeaders ?? [])],
        // Left out, the parent's jar (this session) is kept; `true` starts a new one.
        cookies: more.cookies,
      };
      return buildClient(merged, pools, { ...userAgents, ...more.agents }, false, jar);
    },
    cookies: jar,
    close() {
      if (owner) {
        pools.http?.destroy();
        pools.https?.destroy();
        pools.http = undefined;
        pools.https = undefined;
      }
      return Promise.resolve();
    },
  };
}

/**
 * Creates an HTTP client. Every request goes through one pipeline: client
 * defaults, then middleware (first one outermost), then the transport, which
 * sends the request over a keep-alive connection pool, follows redirects,
 * enforces the timeout and reports {@link RequestMetrics} to `onMetrics`
 * hooks. API tests and the load engine use the same pipeline.
 *
 * Built on Node's `node:http` and `node:https`; it has no dependencies.
 *
 * @param options - Client defaults. All optional.
 * @returns A new client. Call {@link HttpClient.close} when done so idle
 * keep-alive connections do not hold the process open.
 *
 * @example
 * ```ts
 * import { createHttpClient } from '@prismtest/api';
 *
 * const api = createHttpClient({
 *   baseURL: 'http://localhost:3000/api',
 *   headers: { authorization: `Bearer ${process.env.TOKEN}` },
 *   timeout: 5_000,
 * });
 *
 * const res = await api.post('/orders', { json: { sku: 'TSHIRT-M', qty: 2 } });
 * console.log(res.status, res.json(), res.timings.total);
 * await api.close();
 * ```
 */
export function createHttpClient(options: HttpClientOptions = {}): HttpClient {
  return buildClient(
    options,
    { http: undefined, https: undefined },
    { ...options.agents },
    true,
    undefined,
  );
}
