import http from 'node:http';
import https from 'node:https';
import type { Socket } from 'node:net';
import { performance } from 'node:perf_hooks';
import type { Readable, Transform } from 'node:stream';

import type { CookieJar } from './cookies.js';
import { createDecoders, decodingsFor } from './decode.js';
import {
  HttpBodyTooLargeError,
  HttpRequestError,
  HttpTimeoutError,
  type TimeoutPhase,
} from './errors.js';
import { maskUrl, serializeRequest } from './mask.js';
import { lowerCaseHeaders, withChanges } from './request.js';
import { HttpResponse } from './response.js';
import type {
  HttpTimings,
  MetricsHook,
  PreparedRequest,
  RequestHandler,
  RequestMetrics,
  StaleConnectionRetry,
} from './types.js';

/** @internal Shared state of one client's transport. */
export interface TransportContext {
  hooks: readonly MetricsHook[];
  maskNames: ReadonlySet<string> | undefined;
  retryStale: StaleConnectionRetry;
  jar: CookieJar | undefined;
  agentFor(protocol: string): http.Agent;
}

const REDIRECT_STATUSES: ReadonlySet<number> = new Set([301, 302, 303, 307, 308]);

// Headers that describe the body; dropped when a redirect turns the request into a GET.
const BODY_HEADERS = [
  'content-type',
  'content-length',
  'content-encoding',
  'content-language',
  'content-location',
  'transfer-encoding',
];

// Credentials that must not follow a redirect to another origin (as in the Fetch standard).
// Cookies from the client's jar are chosen again for every hop, by the jar's own rules.
const CREDENTIAL_HEADERS = ['authorization', 'proxy-authorization', 'cookie'];

// Re-sends after a reused keep-alive socket failed before any response byte. Each failed
// socket is destroyed, so the pool drains stale sockets.
const MAX_STALE_RETRIES = 3;
// Non-idempotent requests without an Idempotency-Key under `retryStaleConnections: 'all'`.
const MAX_STALE_RETRIES_UNSAFE = 1;
const STALE_SOCKET_CODES: ReadonlySet<string> = new Set(['ECONNRESET', 'EPIPE']);
const IDEMPOTENT_METHODS: ReadonlySet<string> = new Set([
  'GET',
  'HEAD',
  'OPTIONS',
  'TRACE',
  'PUT',
  'DELETE',
]);
const EMPTY_BODY = Buffer.alloc(0);

/**
 * How many times a request may be re-sent after a stale-socket failure. A server may
 * have processed the request before resetting the connection, so non-idempotent
 * requests are re-sent only with an Idempotency-Key or when the user opted in. A body
 * stream that can be read only once is never re-sent.
 */
function staleRetryLimit(
  policy: StaleConnectionRetry,
  req: PreparedRequest,
  headers: Readonly<Record<string, string>>,
): number {
  if (policy === 'none') {
    return 0;
  }
  const body = req.body;
  if (body !== undefined && !Buffer.isBuffer(body) && !body.replayable) {
    return 0;
  }
  if (IDEMPOTENT_METHODS.has(req.method) || headers['idempotency-key'] !== undefined) {
    return MAX_STALE_RETRIES;
  }
  return policy === 'all' ? MAX_STALE_RETRIES_UNSAFE : 0;
}

/** One completed HTTP exchange with the data needed for its metrics record. */
interface Exchange {
  status: number;
  statusText: string;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
  encodedBodySize: number;
  bodyDiscarded: boolean;
  timings: HttpTimings;
  startTime: number;
  bytesSent: number;
  bytesReceived: number;
  socketReused: boolean;
  retries: number;
  /** The `cookie` header sent, when the jar added cookies to it. */
  jarCookie: string | undefined;
}

interface Marks {
  start: number;
  socket: number;
  lookup: number;
  connect: number;
  secure: number;
  sent: number;
  firstByte: number;
  /** Last body byte received; set only when the body is decompressed. */
  wireEnd: number;
  end: number;
}

function newMarks(start: number): Marks {
  return {
    start,
    socket: 0,
    lookup: 0,
    connect: 0,
    secure: 0,
    sent: 0,
    firstByte: 0,
    wireEnd: 0,
    end: 0,
  };
}

function computeTimings(m: Marks): HttpTimings {
  const end = m.end || performance.now();
  const socket = m.socket || end;
  const ready = m.secure || m.connect || socket;
  const sent = Math.max(m.sent || ready, ready);
  const firstByte = m.firstByte || end;
  const wireEnd = m.wireEnd || end;
  return {
    queued: socket - m.start,
    dns: m.lookup ? m.lookup - socket : 0,
    connect: m.connect ? m.connect - (m.lookup || socket) : 0,
    tls: m.secure ? m.secure - m.connect : 0,
    send: sent - ready,
    wait: m.firstByte ? Math.max(0, firstByte - sent) : 0,
    receive: m.firstByte ? wireEnd - firstByte : 0,
    decode: m.wireEnd ? end - wireEnd : 0,
    ttfb: m.firstByte ? firstByte - m.start : 0,
    total: end - m.start,
  };
}

function emit(hooks: readonly MetricsHook[], metrics: RequestMetrics): void {
  for (const hook of hooks) {
    try {
      hook(metrics);
    } catch (err) {
      process.emitWarning(
        `A Prism HTTP metrics hook threw and was ignored: ${err instanceof Error ? err.message : String(err)}`,
        { code: 'PRISM_METRICS_HOOK' },
      );
    }
  }
}

/** Reports a completed exchange; `error` is set when its redirect could not be followed. */
function reportExchange(
  ctx: TransportContext,
  req: PreparedRequest,
  ex: Exchange,
  redirect: boolean,
  error: HttpRequestError | undefined,
): void {
  if (ctx.hooks.length === 0) {
    return;
  }
  emit(ctx.hooks, {
    name: req.name,
    method: req.method,
    url: maskUrl(req.url),
    status: ex.status,
    error,
    redirect,
    startTime: ex.startTime,
    timings: ex.timings,
    bytesSent: ex.bytesSent,
    bytesReceived: ex.bytesReceived,
    encodedBodySize: ex.encodedBodySize,
    socketReused: ex.socketReused,
    retries: ex.retries,
    attempt: req.attempt ?? 1,
    tags: req.tags,
  });
}

/**
 * Headers as sent: lower-case names, `content-length` (or chunked encoding) from the
 * body, and cookies from the jar after any `cookie` header the request carries.
 */
function wireHeaders(req: PreparedRequest, jar: CookieJar | undefined): Record<string, string> {
  let headers = lowerCaseHeaders(req.headers);
  const body = req.body;
  if (body !== undefined) {
    headers = { ...headers };
    if (Buffer.isBuffer(body)) {
      headers['content-length'] = String(body.length);
      Reflect.deleteProperty(headers, 'transfer-encoding');
    } else if (body.length !== undefined) {
      headers['content-length'] = String(body.length);
      Reflect.deleteProperty(headers, 'transfer-encoding');
    } else {
      // Unknown length: chunked. Set explicitly because Node does not use chunked
      // encoding by default for GET, DELETE and OPTIONS.
      Reflect.deleteProperty(headers, 'content-length');
      headers['transfer-encoding'] = 'chunked';
    }
  }
  if (jar !== undefined) {
    const fromJar = jar.getCookieHeader(req.url);
    if (fromJar !== undefined) {
      const own = headers.cookie;
      headers = {
        ...headers,
        cookie: own === undefined || own === '' ? fromJar : `${own}; ${fromJar}`,
      };
    }
  }
  return headers;
}

/**
 * The `node:http` options for a request to `url`: the fields `url.urlToHttpOptions()` derives
 * that `ClientRequest` reads (protocol, host, port, path, credentials), built directly. Passing
 * the `URL` itself made Node copy every URL property into a new object and then merge it with
 * the options for each request (P0-29 profile: about 2 µs per request).
 */
function requestOptions(
  url: URL,
  method: string,
  headers: Record<string, string>,
  agent: http.Agent,
): http.RequestOptions {
  const { hostname, pathname, port, username, password, search } = url;
  const options: http.RequestOptions = {
    protocol: url.protocol,
    // IPv6 literals: `[::1]` in a URL, `::1` for the socket.
    hostname: hostname.startsWith('[') ? hostname.slice(1, -1) : hostname,
    path: pathname + search,
    method,
    headers,
    agent,
  };
  if (port !== '') {
    options.port = Number(port);
  }
  if (username !== '' || password !== '') {
    options.auth = `${decodeURIComponent(username)}:${decodeURIComponent(password)}`;
  }
  return options;
}

function hasNoBody(method: string, status: number): boolean {
  return method === 'HEAD' || status === 204 || status === 304 || (status >= 100 && status < 200);
}

/**
 * Performs one HTTP exchange (no redirects) and reads the body according to the
 * request's body options. Reports failures to the metrics hooks; the caller reports
 * successes, because only it knows whether a redirect will be followed.
 */
function exchange(
  req: PreparedRequest,
  deadline: number,
  ctx: TransportContext,
): Promise<Exchange> {
  return new Promise<Exchange>((resolve, reject) => {
    const start = performance.now();
    const signal = req.signal;
    let marks = newMarks(start);
    let phase: TimeoutPhase = 'queue';
    let settled = false;
    let socketRef: Socket | undefined;
    let written0 = 0;
    let read0 = 0;
    let socketReused = false;
    let staleRetries = 0;
    let status: number | undefined;
    let encodedBytes = 0;
    let timer: NodeJS.Timeout | undefined;
    let current: http.ClientRequest | undefined;
    // Streams of the current attempt that must be destroyed if it is abandoned.
    let upload: Readable | undefined;
    let decoders: Transform[] | undefined;

    const bytesSent = (): number => (socketRef ? socketRef.bytesWritten - written0 : 0);
    const bytesReceived = (): number => (socketRef ? socketRef.bytesRead - read0 : 0);

    const release = (): void => {
      upload?.destroy();
      upload = undefined;
      if (decoders !== undefined) {
        for (const decoder of decoders) {
          decoder.destroy();
        }
        decoders = undefined;
      }
    };

    const cleanup = (): void => {
      settled = true;
      if (timer !== undefined) {
        clearTimeout(timer);
      }
      signal?.removeEventListener('abort', onAbort);
    };

    const fail = (error: HttpRequestError): void => {
      if (settled) {
        return;
      }
      cleanup();
      if (ctx.hooks.length > 0) {
        emit(ctx.hooks, {
          name: req.name,
          method: req.method,
          url: maskUrl(req.url),
          status,
          error,
          redirect: false,
          startTime: performance.timeOrigin + start,
          timings: computeTimings(marks),
          bytesSent: bytesSent(),
          bytesReceived: bytesReceived(),
          encodedBodySize: encodedBytes,
          socketReused,
          retries: staleRetries,
          attempt: req.attempt ?? 1,
          tags: req.tags,
        });
      }
      // Destroying the request destroys its socket, so a half-read connection never
      // goes back to the pool.
      current?.destroy();
      release();
      reject(error);
    };

    function onAbort(): void {
      fail(
        new HttpRequestError(
          `${req.method} ${maskUrl(req.url)} was aborted by its signal.`,
          'ABORTED',
          serializeRequest(req, ctx.maskNames),
          { cause: signal?.reason },
        ),
      );
    }

    if (signal?.aborted) {
      onAbort();
      return;
    }

    const headers = wireHeaders(req, ctx.jar);
    const isHttps = req.url.protocol === 'https:';
    const retryLimit = staleRetryLimit(ctx.retryStale, req, headers);
    const limit = req.maxBodySize > 0 ? req.maxBodySize : Infinity;
    const discard = req.responseBody === 'discard';

    const tooLarge = (received: number, declared: boolean): void => {
      fail(
        new HttpBodyTooLargeError(
          serializeRequest(req, ctx.maskNames),
          limit,
          received,
          status ?? 0,
          declared,
        ),
      );
    };

    const send = (): void => {
      phase = 'queue';
      socketRef = undefined;
      socketReused = false;
      status = undefined;
      encodedBytes = 0;
      let cr: http.ClientRequest;
      try {
        cr = (isHttps ? https : http).request(
          requestOptions(req.url, req.method, headers, ctx.agentFor(req.url.protocol)),
        );
      } catch (cause) {
        fail(
          new HttpRequestError(
            `${req.method} ${maskUrl(req.url)} could not be sent: ${(cause as Error).message}`,
            'INVALID_REQUEST',
            serializeRequest(req, ctx.maskNames),
            { cause },
          ),
        );
        return;
      }
      current = cr;
      // Events of an attempt that was abandoned for a retry are ignored.
      const active = (): boolean => !settled && current === cr;

      cr.on('socket', (socket: Socket) => {
        if (!active()) {
          return;
        }
        marks.socket = performance.now();
        socketRef = socket;
        written0 = socket.bytesWritten;
        read0 = socket.bytesRead;
        socketReused = cr.reusedSocket;
        if (socket.connecting) {
          // Listeners are added once per new connection and removed when they are done, so
          // pooled sockets do not collect closures.
          phase = 'connect';
          const onLookup = (): void => {
            marks.lookup = performance.now();
          };
          socket.once('lookup', onLookup);
          socket.once('connect', () => {
            marks.connect = performance.now();
            socket.removeListener('lookup', onLookup);
            if (!isHttps && phase === 'connect') {
              phase = 'send';
            }
          });
          if (isHttps) {
            socket.once('secureConnect', () => {
              marks.secure = performance.now();
              if (phase === 'connect') {
                phase = 'send';
              }
            });
          }
        } else {
          phase = 'send';
        }
      });

      cr.on('finish', () => {
        if (!active()) {
          return;
        }
        marks.sent = performance.now();
        if (phase === 'send' || phase === 'connect' || phase === 'queue') {
          phase = 'response';
        }
      });

      cr.on('response', (res: http.IncomingMessage) => {
        if (!active()) {
          res.resume();
          return;
        }
        marks.firstByte = performance.now();
        phase = 'body';
        const code = res.statusCode ?? 0;
        status = code;
        const noBody = hasNoBody(req.method, code);
        const codings =
          discard || !req.decompress || noBody
            ? undefined
            : decodingsFor(res.headers['content-encoding']);
        if (limit !== Infinity && codings === undefined && !noBody) {
          const declared = Number(res.headers['content-length']);
          if (declared > limit) {
            tooLarge(declared, true);
            return;
          }
        }

        const chunks: Buffer[] = [];
        let size = 0;
        const finish = (): void => {
          marks.end = performance.now();
          cleanup();
          if (upload !== undefined && !upload.readableEnded) {
            // The server answered before reading the whole upload (a 413, say): stop
            // sending and do not reuse the connection.
            cr.destroy();
          }
          release();
          resolve({
            status: code,
            statusText: res.statusMessage ?? '',
            headers: res.headers,
            body:
              chunks.length === 0
                ? EMPTY_BODY
                : chunks.length === 1
                  ? (chunks[0] as Buffer)
                  : Buffer.concat(chunks, size),
            encodedBodySize: encodedBytes,
            bodyDiscarded: discard,
            timings: computeTimings(marks),
            startTime: performance.timeOrigin + start,
            bytesSent: bytesSent(),
            bytesReceived: bytesReceived(),
            socketReused,
            retries: staleRetries,
            jarCookie:
              headers.cookie === undefined ||
              headers.cookie === lowerCaseHeaders(req.headers).cookie
                ? undefined
                : headers.cookie,
          });
        };

        if (codings === undefined) {
          // Hot path: no decompression. In discard mode only the count is kept.
          res.on('data', (chunk: Buffer) => {
            encodedBytes += chunk.length;
            if (encodedBytes > limit) {
              if (active()) tooLarge(encodedBytes, false);
              return;
            }
            if (!discard) {
              chunks.push(chunk);
              size += chunk.length;
            }
          });
          res.on('end', () => {
            if (active()) finish();
          });
        } else {
          const onDecodeError = (cause: Error): void => {
            if (active()) {
              fail(
                new HttpRequestError(
                  `${req.method} ${maskUrl(req.url)} answered ${code} with a ${String(res.headers['content-encoding'])} ` +
                    `body that could not be decompressed: ${cause.message}. Pass decompress: false to read the raw bytes.`,
                  'DECOMPRESSION',
                  serializeRequest(req, ctx.maskNames),
                  { cause },
                ),
              );
            }
          };
          res.on('data', (chunk: Buffer) => {
            encodedBytes += chunk.length;
            if (decoders !== undefined || !active()) {
              return;
            }
            // Decoders are created on the first byte, so an empty body (which zlib would
            // call truncated) needs none, and raw deflate can be told from zlib deflate.
            const chain = createDecoders(codings, chunk);
            decoders = chain;
            for (const decoder of chain) {
              decoder.on('error', onDecodeError);
            }
            const head = chain[0] as Transform;
            const tail = chain[chain.length - 1] as Transform;
            tail.on('data', (out: Buffer) => {
              size += out.length;
              if (size > limit) {
                if (active()) tooLarge(size, false);
                return;
              }
              chunks.push(out);
            });
            tail.on('end', () => {
              if (active()) finish();
            });
            head.write(chunk);
            // Chunks after this one reach the decoder through the pipe, with backpressure.
            res.pipe(head);
          });
          res.on('end', () => {
            if (!active()) {
              return;
            }
            marks.wireEnd = performance.now();
            if (decoders === undefined) {
              finish();
            }
          });
        }
        res.on('error', (cause: Error) => {
          if (active()) {
            fail(networkError(req, ctx, cause));
          }
        });
      });

      cr.on('error', (cause: Error) => {
        if (!active()) {
          return;
        }
        // A reused keep-alive socket that the server closed while it sat idle fails with
        // ECONNRESET/EPIPE before any response byte. Usually the server never saw the
        // request, but it may have processed it and then reset, so how often a request is
        // re-sent depends on its method and the retryStaleConnections policy. Failures on
        // a fresh connection are never re-sent.
        const code = (cause as NodeJS.ErrnoException).code;
        if (
          socketReused &&
          marks.firstByte === 0 &&
          code !== undefined &&
          STALE_SOCKET_CODES.has(code) &&
          staleRetries < retryLimit
        ) {
          staleRetries++;
          cr.destroy();
          release();
          marks = newMarks(start);
          send();
          return;
        }
        fail(networkError(req, ctx, cause));
      });

      const body = req.body;
      if (body === undefined || Buffer.isBuffer(body)) {
        cr.end(body);
        return;
      }
      let source: Readable;
      try {
        source = body.open();
      } catch (cause) {
        fail(requestBodyError(req, ctx, cause as Error));
        return;
      }
      upload = source;
      source.on('error', (cause: Error) => {
        if (active()) {
          fail(requestBodyError(req, ctx, cause));
        }
      });
      source.pipe(cr);
    };

    signal?.addEventListener('abort', onAbort, { once: true });
    if (deadline !== Infinity) {
      timer = setTimeout(
        () => {
          fail(new HttpTimeoutError(serializeRequest(req, ctx.maskNames), req.timeout, phase));
        },
        Math.max(0, deadline - start),
      );
    }
    send();
  });
}

function networkError(req: PreparedRequest, ctx: TransportContext, cause: Error): HttpRequestError {
  const code = (cause as NodeJS.ErrnoException).code;
  return new HttpRequestError(
    `${req.method} ${maskUrl(req.url)} failed: ${cause.message}${code !== undefined && !cause.message.includes(code) ? ` (${code})` : ''}`,
    'NETWORK',
    serializeRequest(req, ctx.maskNames),
    { cause },
  );
}

function requestBodyError(
  req: PreparedRequest,
  ctx: TransportContext,
  cause: Error,
): HttpRequestError {
  return new HttpRequestError(
    `${req.method} ${maskUrl(req.url)} could not send its request body: ${cause.message}`,
    'REQUEST_BODY',
    serializeRequest(req, ctx.maskNames),
    { cause },
  );
}

/** Builds the request for the next redirect hop. */
function redirectRequest(req: PreparedRequest, status: number, location: URL): PreparedRequest {
  // Names must be lower-case before the rules below look them up: middleware may have
  // set `Authorization` with a capital letter.
  const headers = { ...lowerCaseHeaders(req.headers) };
  let method = req.method;
  let body = req.body;
  if (
    (status === 303 && method !== 'HEAD') ||
    ((status === 301 || status === 302) && method === 'POST')
  ) {
    method = 'GET';
    body = undefined;
    for (const name of BODY_HEADERS) {
      Reflect.deleteProperty(headers, name);
    }
  }
  if (location.origin !== req.url.origin) {
    for (const name of CREDENTIAL_HEADERS) {
      Reflect.deleteProperty(headers, name);
    }
  }
  return withChanges(req, { method, url: location, headers, body });
}

/** Decides whether a redirect can be followed; returns the target or the reason it cannot. */
function redirectTarget(
  original: PreparedRequest,
  req: PreparedRequest,
  status: number,
  location: string,
  hops: number,
  ctx: TransportContext,
): URL | HttpRequestError {
  let target: URL;
  try {
    target = new URL(location, req.url);
  } catch (cause) {
    return new HttpRequestError(
      `${req.method} ${maskUrl(req.url)} answered ${status} with an invalid Location header.`,
      'REDIRECT_BLOCKED',
      serializeRequest(req, ctx.maskNames),
      { cause },
    );
  }
  if (req.redirect === 'error') {
    return new HttpRequestError(
      `${req.method} ${maskUrl(req.url)} answered ${status} with a redirect to ${maskUrl(target)}, ` +
        "but the request uses redirect: 'error'. Use redirect: 'manual' to inspect the redirect, or 'follow' to follow it.",
      'REDIRECT_BLOCKED',
      serializeRequest(req, ctx.maskNames),
    );
  }
  if (target.protocol !== 'http:' && target.protocol !== 'https:') {
    return new HttpRequestError(
      `${req.method} ${maskUrl(req.url)} redirected to the unsupported protocol "${target.protocol}".`,
      'REDIRECT_BLOCKED',
      serializeRequest(req, ctx.maskNames),
    );
  }
  if (hops >= req.maxRedirects) {
    return new HttpRequestError(
      `${original.method} ${maskUrl(original.url)} was redirected more than ${req.maxRedirects} times ` +
        `(last hop: ${maskUrl(req.url)} -> ${maskUrl(target)}). Raise maxRedirects if this is expected.`,
      'TOO_MANY_REDIRECTS',
      serializeRequest(original, ctx.maskNames),
    );
  }
  return target;
}

/** Stores the cookies of one exchange; invalid ones are ignored without logging. */
function storeCookies(jar: CookieJar, setCookie: readonly string[] | undefined, url: URL): void {
  if (setCookie === undefined) {
    return;
  }
  for (const header of setCookie) {
    jar.setCookie(header, url);
  }
}

/**
 * Creates the pipeline's last step: sends the request, follows redirects
 * according to its policy and returns the response.
 *
 * @internal
 */
export function createTransport(ctx: TransportContext): RequestHandler {
  return async (request) => {
    const start = performance.now();
    const deadline = request.timeout > 0 ? start + request.timeout : Infinity;
    const redirects: string[] = [];
    let req = request;
    for (;;) {
      const ex = await exchange(req, deadline, ctx);
      if (ctx.jar !== undefined) {
        storeCookies(ctx.jar, ex.headers['set-cookie'], req.url);
      }
      const location = ex.headers.location;
      if (
        req.redirect === 'manual' ||
        !REDIRECT_STATUSES.has(ex.status) ||
        location === undefined
      ) {
        reportExchange(ctx, req, ex, false, undefined);
        return new HttpResponse({
          status: ex.status,
          statusText: ex.statusText,
          headers: ex.headers,
          body: ex.body,
          encodedBodySize: ex.encodedBodySize,
          bodyDiscarded: ex.bodyDiscarded,
          url: req.url,
          timings: ex.timings,
          elapsed: performance.now() - start,
          redirects,
          // Show that the jar sent cookies (masked as `cookie: ***` like any cookie header).
          request:
            ex.jarCookie === undefined
              ? req
              : withChanges(req, {
                  headers: { ...lowerCaseHeaders(req.headers), cookie: ex.jarCookie },
                }),
          maskNames: ctx.maskNames,
        });
      }
      const target = redirectTarget(request, req, ex.status, location, redirects.length, ctx);
      if (target instanceof HttpRequestError) {
        reportExchange(ctx, req, ex, false, target);
        throw target;
      }
      reportExchange(ctx, req, ex, true, undefined);
      redirects.push(req.url.href);
      req = redirectRequest(req, ex.status, target);
    }
  };
}
