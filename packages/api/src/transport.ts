import http from 'node:http';
import https from 'node:https';
import type { Socket } from 'node:net';
import { performance } from 'node:perf_hooks';

import { HttpRequestError, HttpTimeoutError, type TimeoutPhase } from './errors.js';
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
];

// Credentials that must not follow a redirect to another origin (as in the Fetch standard).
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

/**
 * How many times a request may be re-sent after a stale-socket failure. A server may
 * have processed the request before resetting the connection, so non-idempotent
 * requests are re-sent only with an Idempotency-Key or when the user opted in.
 */
function staleRetryLimit(
  policy: StaleConnectionRetry,
  method: string,
  headers: Readonly<Record<string, string>>,
): number {
  if (policy === 'none') {
    return 0;
  }
  if (IDEMPOTENT_METHODS.has(method) || headers['idempotency-key'] !== undefined) {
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
  timings: HttpTimings;
  startTime: number;
  bytesSent: number;
  bytesReceived: number;
  socketReused: boolean;
  retries: number;
}

interface Marks {
  start: number;
  socket: number;
  lookup: number;
  connect: number;
  secure: number;
  sent: number;
  firstByte: number;
  end: number;
}

function newMarks(start: number): Marks {
  return { start, socket: 0, lookup: 0, connect: 0, secure: 0, sent: 0, firstByte: 0, end: 0 };
}

function computeTimings(m: Marks): HttpTimings {
  const end = m.end || performance.now();
  const socket = m.socket || end;
  const ready = m.secure || m.connect || socket;
  const sent = Math.max(m.sent || ready, ready);
  const firstByte = m.firstByte || end;
  return {
    queued: socket - m.start,
    dns: m.lookup ? m.lookup - socket : 0,
    connect: m.connect ? m.connect - (m.lookup || socket) : 0,
    tls: m.secure ? m.secure - m.connect : 0,
    send: sent - ready,
    wait: m.firstByte ? Math.max(0, firstByte - sent) : 0,
    receive: m.firstByte ? end - firstByte : 0,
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
    socketReused: ex.socketReused,
    retries: ex.retries,
    tags: req.tags,
  });
}

/** Headers as sent: lower-case names, `content-length` from the body. */
function wireHeaders(req: PreparedRequest): Record<string, string> {
  const headers = lowerCaseHeaders(req.headers);
  return req.body === undefined
    ? headers
    : { ...headers, 'content-length': String(req.body.length) };
}

/**
 * Performs one HTTP exchange (no redirects) and reads the whole body. Reports
 * failures to the metrics hooks; the caller reports successes, because only
 * it knows whether a redirect will be followed.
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
    let timer: NodeJS.Timeout | undefined;
    let current: http.ClientRequest | undefined;

    const bytesSent = (): number => (socketRef ? socketRef.bytesWritten - written0 : 0);
    const bytesReceived = (): number => (socketRef ? socketRef.bytesRead - read0 : 0);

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
          status: undefined,
          error,
          redirect: false,
          startTime: performance.timeOrigin + start,
          timings: computeTimings(marks),
          bytesSent: bytesSent(),
          bytesReceived: bytesReceived(),
          socketReused,
          retries: staleRetries,
          tags: req.tags,
        });
      }
      current?.destroy();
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

    const headers = wireHeaders(req);
    const isHttps = req.url.protocol === 'https:';
    const retryLimit = staleRetryLimit(ctx.retryStale, req.method, headers);

    const send = (): void => {
      phase = 'queue';
      socketRef = undefined;
      socketReused = false;
      let cr: http.ClientRequest;
      try {
        cr = (isHttps ? https : http).request(req.url, {
          method: req.method,
          headers,
          agent: ctx.agentFor(req.url.protocol),
        });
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
        const chunks: Buffer[] = [];
        let size = 0;
        res.on('data', (chunk: Buffer) => {
          chunks.push(chunk);
          size += chunk.length;
        });
        res.on('end', () => {
          if (!active()) {
            return;
          }
          marks.end = performance.now();
          cleanup();
          resolve({
            status: res.statusCode ?? 0,
            statusText: res.statusMessage ?? '',
            headers: res.headers,
            body: chunks.length === 1 ? (chunks[0] as Buffer) : Buffer.concat(chunks, size),
            timings: computeTimings(marks),
            startTime: performance.timeOrigin + start,
            bytesSent: bytesSent(),
            bytesReceived: bytesReceived(),
            socketReused,
            retries: staleRetries,
          });
        });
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
          marks = newMarks(start);
          send();
          return;
        }
        fail(networkError(req, ctx, cause));
      });

      cr.end(req.body);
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
          url: req.url,
          timings: ex.timings,
          elapsed: performance.now() - start,
          redirects,
          request: req,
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
