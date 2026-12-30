import type { Agent as HttpAgent } from 'node:http';
import type { Agent as HttpsAgent } from 'node:https';
import type { Readable } from 'node:stream';

import type { CookieJar } from './cookies.js';
import type { HttpRequestError } from './errors.js';
import type { HttpResponse } from './response.js';

/**
 * An HTTP method. The common methods are listed for autocompletion; any other
 * valid method token (for example `PROPFIND`) is accepted too. Methods are
 * sent upper-cased.
 *
 * @example
 * ```ts
 * await client.request('/files/a.txt', { method: 'PROPFIND' });
 * ```
 */
export type HttpMethod =
  | 'GET'
  | 'HEAD'
  | 'POST'
  | 'PUT'
  | 'PATCH'
  | 'DELETE'
  | 'OPTIONS'
  | 'TRACE'
  | (string & Record<never, never>);

/**
 * What to do when the server answers with a redirect (301, 302, 303, 307, 308
 * with a `Location` header).
 *
 * - `follow` (default): follow up to `maxRedirects` redirects, like a browser.
 * - `manual`: return the redirect response as is.
 * - `error`: fail with an {@link HttpRequestError} whose code is `REDIRECT_BLOCKED`.
 *
 * @example
 * ```ts
 * const res = await client.get('/login', { redirect: 'manual' });
 * res.status; // 302
 * ```
 */
export type RedirectPolicy = 'follow' | 'manual' | 'error';

/**
 * Header values accepted in options. `undefined` and `null` remove a header,
 * for example one set in the client defaults. Names are case-insensitive.
 *
 * @example
 * ```ts
 * const headers: HeaderInput = { 'X-Trace': 'abc', 'X-Retry': 2, Accept: undefined };
 * ```
 */
export type HeaderInput = Readonly<Record<string, string | number | null | undefined>>;

/**
 * A single query parameter value. `null` and `undefined` skip the parameter;
 * arrays repeat it (`?tag=a&tag=b`).
 *
 * @example
 * ```ts
 * const value: QueryValue = ['a', 'b'];
 * ```
 */
export type QueryValue =
  | string
  | number
  | boolean
  | null
  | undefined
  | readonly (string | number | boolean)[];

/**
 * Query parameters, appended to any query already in the URL.
 *
 * @example
 * ```ts
 * await client.get('/search', { query: { q: 'shoes', page: 2, tag: ['new', 'sale'] } });
 * // GET /search?q=shoes&page=2&tag=new&tag=sale
 * ```
 */
export type QueryParams = Readonly<Record<string, QueryValue>> | URLSearchParams;

/**
 * Fields of an `application/x-www-form-urlencoded` body. Same rules as
 * {@link QueryParams}: `null` and `undefined` skip a field, arrays repeat it.
 *
 * @example
 * ```ts
 * await client.post('/oauth/token', {
 *   form: { grant_type: 'client_credentials', scope: ['read', 'write'] },
 * });
 * ```
 */
export type FormFields = QueryParams;

/**
 * A file part of a multipart body. `data` is sent as it is; streams are
 * piped to the socket chunk by chunk and never buffered whole.
 *
 * A `Readable` can be read only once, so a request with one cannot be sent
 * again (stale keep-alive re-send, 307/308 redirect). Pass a function that
 * returns a new stream, such as `() => fs.createReadStream(path)`, to allow
 * that. Give `size` for streams when you know it: the request then has a
 * `content-length` instead of chunked encoding, and a stream that delivers a
 * different number of bytes fails the request with code `REQUEST_BODY`.
 *
 * @example
 * ```ts
 * import { createReadStream, statSync } from 'node:fs';
 *
 * const file: MultipartFile = {
 *   data: () => createReadStream('report.pdf'),
 *   filename: 'report.pdf',
 *   contentType: 'application/pdf',
 *   size: statSync('report.pdf').size,
 * };
 * ```
 */
export interface MultipartFile {
  /** The file content: bytes, a stream, or a function that opens a new stream. */
  data: Uint8Array | Readable | (() => Readable);
  /** File name sent in `content-disposition`. Default `blob` (as browsers do). */
  filename?: string;
  /** Part content type. Default `application/octet-stream`. */
  contentType?: string;
  /** Size of a stream in bytes, if known. Ignored for `Uint8Array` data. */
  size?: number;
}

/**
 * The value of one multipart field. Strings, numbers and booleans are text
 * fields; {@link MultipartFile} objects are file parts; arrays repeat the
 * field; `null` and `undefined` skip it.
 *
 * @example
 * ```ts
 * const value: MultipartValue = [{ data: Buffer.from('a'), filename: 'a.txt' }, 'note'];
 * ```
 */
export type MultipartValue =
  | string
  | number
  | boolean
  | MultipartFile
  | null
  | undefined
  | readonly (string | number | boolean | MultipartFile)[];

/**
 * Fields of a `multipart/form-data` body, sent in insertion order.
 *
 * @example
 * ```ts
 * await client.post('/upload', {
 *   multipart: {
 *     title: 'Q3 report',
 *     file: { data: Buffer.from('%PDF-1.7 ...'), filename: 'q3.pdf', contentType: 'application/pdf' },
 *   },
 * });
 * ```
 */
export type MultipartFields = Readonly<Record<string, MultipartValue>>;

/**
 * A request body that is streamed instead of held in memory, as built for a
 * multipart body with stream parts. Middleware sees it in
 * {@link PreparedRequest.body}.
 *
 * @example
 * ```ts
 * const log: Middleware = (req, next) => {
 *   const size = Buffer.isBuffer(req.body) ? req.body.length : req.body?.length;
 *   console.log(`${req.method} ${size ?? 'chunked'} bytes`);
 *   return next(req);
 * };
 * ```
 */
export interface StreamBody {
  /** Total size in bytes, or `undefined` when unknown (sent with chunked encoding). */
  readonly length: number | undefined;
  /** `false` when the body contains a stream that can be read only once. */
  readonly replayable: boolean;
  /**
   * Returns a new stream of the body. For a body that is not replayable, a
   * second call throws.
   */
  open(): Readable;
  /**
   * Releases every stream the body holds, read or not. The client calls it
   * once the request settles (response, error or abort), so a file stream the
   * request never reached does not keep its file descriptor open. `open()`
   * throws afterwards.
   */
  dispose?(): void;
}

/**
 * What the engine does with a response body.
 *
 * - `buffer` (default): read it into `res.body` (decompressed, see `decompress`).
 * - `discard`: read and count the bytes but keep none of them, for load tests.
 *   `res.body` is empty, `res.encodedBodySize` has the count, `text()` and
 *   `json()` throw. The body is not decompressed (the bytes are not used), but
 *   `accept-encoding` is still sent, so the server does the same work as for
 *   a real client.
 *
 * @example
 * ```ts
 * const load = createHttpClient({ baseURL, responseBody: 'discard' });
 * ```
 */
export type ResponseBodyMode = 'buffer' | 'discard';

/**
 * Options for one request. Every option except the body overrides the client
 * default of the same name.
 *
 * @example
 * ```ts
 * await client.post('/orders', {
 *   json: { sku: 'TSHIRT-M', qty: 2 },
 *   headers: { 'Idempotency-Key': 'abc' },
 *   timeout: 2_000,
 *   name: 'create order',
 * });
 * ```
 */
export interface RequestOptions {
  /** HTTP method. Defaults to `GET` for {@link HttpClient.request}. */
  method?: HttpMethod;
  /** Request headers, merged over the client's default headers. */
  headers?: HeaderInput;
  /** Query parameters appended to the URL. */
  query?: QueryParams;
  /**
   * A value serialised with `JSON.stringify`. Sets `content-type:
   * application/json` unless the request already has a content type. Only
   * one of `json`, `body`, `form` and `multipart` may be set.
   */
  json?: unknown;
  /**
   * A raw body. A string is sent as UTF-8 with `content-type:
   * text/plain;charset=utf-8`, bytes with `application/octet-stream`, unless
   * the request already has a content type. Only one of `json`, `body`,
   * `form` and `multipart` may be set.
   */
  body?: string | Uint8Array;
  /**
   * An `application/x-www-form-urlencoded` body (`a=1&b=x+y`). Sets that
   * content type unless the request already has one. Only one of `json`,
   * `body`, `form` and `multipart` may be set.
   */
  form?: FormFields;
  /**
   * A `multipart/form-data` body with text fields and files. The content type
   * and its random boundary are always set by the engine (a `content-type`
   * header without the boundary could not be parsed by the server). Files
   * given as streams are streamed, not buffered. Only one of `json`, `body`,
   * `form` and `multipart` may be set.
   */
  multipart?: MultipartFields;
  /**
   * Time limit in milliseconds for the whole request, redirects and reading
   * the body included. `0` disables the limit. Default: the client's
   * `timeout`, which defaults to 30 000.
   */
  timeout?: number;
  /** Redirect policy. Default: the client's, which defaults to `follow`. */
  redirect?: RedirectPolicy;
  /** Maximum redirects to follow. Default: the client's, which defaults to 20. */
  maxRedirects?: number;
  /** Aborts the request. The promise rejects with code `ABORTED`. */
  signal?: AbortSignal;
  /**
   * A stable name for this request in metrics and reports, for example
   * `"create order"`. Load tests group results by it (PERF-3).
   */
  name?: string;
  /** Free-form tags passed to metrics hooks, merged over the client's tags. */
  tags?: Readonly<Record<string, string>>;
  /**
   * Largest response body to accept, in bytes. With `responseBody: 'buffer'`
   * the decompressed size counts; with `responseBody: 'discard'` the body is
   * not decompressed, so the encoded bytes as received count. Bigger bodies
   * fail with {@link HttpBodyTooLargeError} and the connection is closed. `0`
   * means no limit. Default: the client's, which defaults to no limit.
   */
  maxBodySize?: number;
  /** Keep (`buffer`) or only count (`discard`) the response body. Default: the client's. */
  responseBody?: ResponseBodyMode;
  /**
   * Decompress `gzip`, `deflate`, `br` (and `zstd` when Node supports it)
   * response bodies. Default: the client's, which defaults to `true`.
   */
  decompress?: boolean;
}

/**
 * Options for {@link createHttpClient}.
 *
 * @example
 * ```ts
 * const client = createHttpClient({
 *   baseURL: 'http://localhost:3000/api',
 *   headers: { accept: 'application/json' },
 *   timeout: 5_000,
 *   middleware: [logRequests],
 *   onMetrics: (m) => histogram.record(m.timings.total),
 * });
 * ```
 */
export interface HttpClientOptions {
  /**
   * Prefix for relative request URLs. Paths are appended to it, so
   * `baseURL: 'http://h/api'` with `get('/users')` requests
   * `http://h/api/users`. Absolute request URLs ignore it.
   */
  baseURL?: string | URL;
  /** Headers sent with every request. */
  headers?: HeaderInput;
  /** Default time limit per request in milliseconds; `0` disables it. Default 30 000. */
  timeout?: number;
  /** Default redirect policy. Default `follow`. */
  redirect?: RedirectPolicy;
  /** Default maximum redirects to follow. Default 20. */
  maxRedirects?: number;
  /** Middleware run around every request, first one outermost. */
  middleware?: readonly Middleware[];
  /** Called after every network exchange (each redirect hop and each failure). */
  onMetrics?: MetricsHook | readonly MetricsHook[];
  /** Tags passed to metrics hooks for every request. */
  tags?: Readonly<Record<string, string>>;
  /**
   * Extra header names to mask in logs, errors and serialised requests, on
   * top of the built-in list (see {@link maskHeaders}).
   */
  maskHeaders?: readonly string[];
  /**
   * When to re-send a request whose reused keep-alive connection failed
   * (`ECONNRESET`/`EPIPE`) before any response byte. Usually the server
   * closed the idle connection and never saw the request, but a server can
   * also read and process a request and then reset the connection, so
   * re-sending a non-idempotent request may submit it twice. Default
   * `idempotent`. See {@link StaleConnectionRetry}.
   */
  retryStaleConnections?: StaleConnectionRetry;
  /**
   * Connection pools to use. By default each client creates keep-alive agents
   * on first use (idle sockets closed after 4 s) and destroys them on
   * {@link HttpClient.close}. Pass your own to tune `maxSockets`,
   * `maxFreeSockets` or the idle timeout; they are never destroyed by the
   * client.
   */
  agents?: { http?: HttpAgent; https?: HttpsAgent };
  /**
   * Default largest response body in bytes; `0` means no limit. Default `0`.
   * Counts the decompressed size in `buffer` mode and the encoded bytes as
   * received in `discard` mode (see {@link RequestOptions.maxBodySize}).
   */
  maxBodySize?: number;
  /** Default response body mode. Default `buffer`. See {@link ResponseBodyMode}. */
  responseBody?: ResponseBodyMode;
  /**
   * Send `accept-encoding` and decompress `gzip`, `deflate`, `br` (and `zstd`
   * on Node versions that have it) responses. Default `true`. With `false`
   * no `accept-encoding` is sent and bodies are returned as received.
   */
  decompress?: boolean;
  /**
   * A cookie jar for this client (opt-in). `true` creates a new, empty jar;
   * a {@link CookieJar} uses that jar, so several clients can share one
   * session; `false` turns cookies off. Cookies from `Set-Cookie` are stored
   * on every hop (redirects included) and sent on later matching requests.
   *
   * With {@link HttpClient.extend}, leaving `cookies` out keeps the parent's
   * jar (same session); pass `true` to give the new client its own session,
   * as each virtual user of a load test needs.
   */
  cookies?: boolean | CookieJar;
}

/**
 * Re-send policy for requests whose reused keep-alive connection failed
 * before any response byte arrived. Failures on a fresh connection are never
 * re-sent.
 *
 * - `idempotent` (default): up to 3 re-sends for `GET`, `HEAD`, `OPTIONS`,
 *   `TRACE`, `PUT` and `DELETE`, and for any other method (`POST`, `PATCH`)
 *   only when the request has an `Idempotency-Key` header.
 * - `all`: as `idempotent`, plus at most 1 re-send for every other method.
 *   For load tests that accept a rare duplicate submit in exchange for no
 *   spurious connection errors; choose it knowingly.
 * - `none`: never re-send.
 *
 * @example
 * ```ts
 * const load = createHttpClient({ baseURL, retryStaleConnections: 'all' });
 * ```
 */
export type StaleConnectionRetry = 'idempotent' | 'all' | 'none';

/**
 * A request after defaults, base URL, query and body have been applied: what
 * middleware sees and may change before calling `next`. Headers have
 * lower-case names. `JSON.stringify` and `console.log` of the object built by
 * the client mask secrets; copies you make yourself do not.
 *
 * @example
 * ```ts
 * const addTrace: Middleware = (req, next) => {
 *   req.headers['x-trace-id'] = crypto.randomUUID();
 *   return next(req);
 * };
 * ```
 */
export interface PreparedRequest {
  method: string;
  url: URL;
  headers: Record<string, string>;
  /**
   * Encoded body. `content-length` is set from it when the request is sent
   * (for a {@link StreamBody} of unknown length, chunked encoding is used).
   */
  body: Buffer | StreamBody | undefined;
  /** Time limit in milliseconds; `0` means none. */
  timeout: number;
  redirect: RedirectPolicy;
  maxRedirects: number;
  signal: AbortSignal | undefined;
  name: string | undefined;
  tags: Readonly<Record<string, string>>;
  /** Largest response body in bytes; `0` means no limit. */
  maxBodySize: number;
  responseBody: ResponseBodyMode;
  decompress: boolean;
  /**
   * Which attempt of the logical request this is, from 1. Set by the
   * {@link retry} middleware on each try (`undefined` means 1); reported as
   * {@link RequestMetrics.attempt}, `res.attempt` and, when above 1, in the
   * serialised request of responses and errors.
   */
  attempt?: number | undefined;
}

/**
 * Sends a prepared request through the rest of the pipeline.
 *
 * @example
 * ```ts
 * const next: RequestHandler = (req) => client.request(req.url);
 * ```
 */
export type RequestHandler = (request: PreparedRequest) => Promise<HttpResponse>;

/**
 * A step in the request pipeline. It receives the prepared request and `next`,
 * and returns the response. It can change the request, call `next` more than
 * once (retries), or change or replace the response. Auth, retries and
 * logging are built as middleware.
 *
 * @example
 * ```ts
 * const retryOn503: Middleware = async (req, next) => {
 *   const res = await next(req);
 *   return res.status === 503 ? next(req) : res;
 * };
 * const client = createHttpClient({ middleware: [retryOn503] });
 * ```
 */
export type Middleware = (request: PreparedRequest, next: RequestHandler) => Promise<HttpResponse>;

/**
 * Phase durations of one network exchange, in milliseconds, measured with
 * `performance.now()`. Phases that did not happen are `0`: `dns`, `connect`
 * and `tls` are `0` on a reused keep-alive connection, `dns` is `0` for an IP
 * address, `tls` is `0` for plain HTTP.
 *
 * @example
 * ```ts
 * const { ttfb, total } = (await client.get('/health')).timings;
 * ```
 */
export interface HttpTimings {
  /** Waiting for a connection from the pool. */
  queued: number;
  /** DNS lookup. */
  dns: number;
  /** TCP connect. */
  connect: number;
  /** TLS handshake. */
  tls: number;
  /** Writing the request. */
  send: number;
  /** From the request being written to the first response byte (server time). */
  wait: number;
  /** Receiving the response body: from the response headers to the last body byte. */
  receive: number;
  /**
   * Finishing decompression after the last body byte arrived. Decompression
   * runs while the body streams in, so this is only the tail; `0` for an
   * uncompressed or discarded body.
   */
  decode: number;
  /** Time to first byte: from the start of the exchange to the response headers. */
  ttfb: number;
  /** The whole exchange, from start until the body is ready (decompression included). */
  total: number;
}

/**
 * What a metrics hook receives after each network exchange. A request that
 * follows redirects produces one record per hop. A failed request produces
 * exactly one record with `error` set: `status` is `undefined` when no
 * response arrived (timeout, network, abort), or the 3xx status when a
 * redirect could not be followed (`TOO_MANY_REDIRECTS`, `REDIRECT_BLOCKED`).
 *
 * @example
 * ```ts
 * const onMetrics: MetricsHook = (m) => {
 *   if (m.error) errors.add(1);
 *   else latency.add(m.timings.total, { name: m.name ?? m.method });
 * };
 * ```
 */
export interface RequestMetrics {
  /** The request's `name` option, if any. */
  name: string | undefined;
  method: string;
  /** Request URL with secrets masked. */
  url: string;
  /** Response status, or `undefined` when no response arrived. */
  status: number | undefined;
  /** The failure, when the request failed at this exchange. */
  error: HttpRequestError | undefined;
  /** `true` when this response is a redirect that the engine followed. */
  redirect: boolean;
  /** Wall-clock start of the exchange in epoch milliseconds (fractional). */
  startTime: number;
  timings: HttpTimings;
  /** Bytes written to the socket for this exchange (HTTP/1.1, before TLS). */
  bytesSent: number;
  /** Bytes read from the socket for this exchange (HTTP/1.1, after TLS). */
  bytesReceived: number;
  /**
   * Response body bytes as received, before decompression (`0` when no
   * response arrived). Counted in `discard` mode too.
   */
  encodedBodySize: number;
  /**
   * `true` when a keep-alive connection was reused. If a reused connection
   * had been closed by the server and the request was re-sent on another
   * one, this describes the connection that answered, and `timings.queued`
   * includes the failed attempt.
   */
  socketReused: boolean;
  /**
   * How many times the request was re-sent because a reused keep-alive
   * connection failed before any response byte (see
   * {@link StaleConnectionRetry}). Failed attempts emit no record of their
   * own; their time is part of `timings.queued` and `timings.total`.
   */
  retries: number;
  /**
   * Which attempt of the logical request this exchange belongs to, from 1.
   * Above 1 when the {@link retry} middleware sent the request again (after
   * a retryable status or error); every attempt produces its own records, so
   * `attempt > 1` counts retries. Stale-connection re-sends inside one
   * attempt are counted by `retries` instead.
   */
  attempt: number;
  tags: Readonly<Record<string, string>>;
}

/**
 * Receives {@link RequestMetrics} synchronously after every exchange. Keep it
 * cheap (record into a histogram, do no I/O). A hook that throws does not
 * fail the request; the error is reported as a process warning.
 *
 * @example
 * ```ts
 * const client = createHttpClient({ onMetrics: (m) => samples.push(m.timings.total) });
 * ```
 */
export type MetricsHook = (metrics: RequestMetrics) => void;

/**
 * A request as written to logs, errors and reports: secrets in headers and the
 * URL are masked and the body is left out.
 *
 * @example
 * ```ts
 * JSON.stringify(res.request);
 * // {"method":"GET","url":"http://h/me","headers":{"authorization":"Bearer ***"}}
 * ```
 */
export interface SerializedRequest {
  method: string;
  url: string;
  headers: Record<string, string>;
  name?: string;
  /** Which attempt this was, when above 1 (see {@link PreparedRequest.attempt}). */
  attempt?: number;
}
