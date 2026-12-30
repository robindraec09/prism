/**
 * Reference API server (P1-47): the API the reference suite tests (API-1 to API-5, API-8),
 * the reference web app reads and the Android reference app calls through `10.0.2.2`.
 * Node built-ins only; see README.md for the routes.
 *
 * @example
 * ```ts
 * import { startReferenceApi } from './server.ts';
 *
 * const server = await startReferenceApi(); // 127.0.0.1, a random port
 * const res = await fetch(`${server.url}/health`);
 * await server.close();
 * ```
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';

import {
  AuthServer,
  DEFAULT_CREDENTIALS,
  SESSION_COOKIE,
  type Principal,
  type ReferenceCredentials,
} from './auth.ts';
import { execute, operationType, printSchema, type GraphQLRequest } from './graphql.ts';
import {
  BodyTooLargeError,
  header,
  mediaType,
  mediaTypeParam,
  MultipartError,
  parseCookies,
  parseMultipart,
  readBody,
  sendError,
  sendJson,
  toFields,
} from './http-utils.ts';
import {
  checkOrderInput,
  OrderInputError,
  OrderStateError,
  OrderStore,
  type Order,
  type OrderInput,
  type OrderState,
} from './orders.ts';

/** Options of {@link startReferenceApi}. */
export interface ReferenceApiOptions {
  /**
   * Address to listen on. Default `127.0.0.1`, which the Android emulator reaches as
   * `10.0.2.2`. Use `0.0.0.0` only for a physical device on a trusted network.
   */
  host?: string;
  /** Port; default `0`, a random free port. */
  port?: number;
  /** Replaces some or all of {@link DEFAULT_CREDENTIALS}. */
  credentials?: Partial<ReferenceCredentials>;
  /** OAuth access-token lifetime in seconds. Default 3600. */
  tokenLifetimeSeconds?: number;
  /** Clock for token and code expiry and `createdAt`. Default `Date.now`. */
  now?: () => number;
}

/** A running reference API server. */
export interface ReferenceApiServer {
  /** Base URL on the host, for example `http://127.0.0.1:54321`. */
  readonly url: string;
  /** The same server as the Android emulator sees it: `http://10.0.2.2:<port>`. */
  readonly emulatorUrl: string;
  readonly host: string;
  readonly port: number;
  /** The credentials in effect. */
  readonly credentials: ReferenceCredentials;
  /** Drops orders, sessions, tokens and `/flaky` counters (same as `POST /reset`). */
  reset(): void;
  /** Stops listening, closes every connection and cancels pending slow answers. */
  close(): Promise<void>;
}

/** One route of the server. `path` uses OpenAPI templates (`/orders/{id}`). */
export interface RouteInfo {
  method: string;
  path: string;
  /** `false` for routes left out of `openapi.json` (GraphQL, the document itself). */
  documented: boolean;
}

interface Context {
  req: IncomingMessage;
  res: ServerResponse;
  url: URL;
  params: Record<string, string>;
  state: ServerState;
}

interface ServerState {
  orders: OrderStore;
  auth: AuthServer;
  flaky: Map<string, number>;
  /** Pending `/slow` waits: closing the server ends them. */
  waits: Map<NodeJS.Timeout, (completed: boolean) => void>;
}

type Handler = (ctx: Context) => Promise<void> | void;

interface Route extends RouteInfo {
  pattern: RegExp;
  names: string[];
  handler: Handler;
}

const OPENAPI_PATH = new URL('./openapi.json', import.meta.url);

/** Longest wait `/slow` accepts. */
export const SLOW_MAX_MS = 30_000;

/** Origins allowed by CORS: loopback hosts and the emulator's alias, any port. */
const CORS_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '10.0.2.2']);

function corsOrigin(req: IncomingMessage): string | undefined {
  const origin = header(req, 'origin');
  if (origin === undefined || !URL.canParse(origin)) return undefined;
  const url = new URL(origin);
  return (url.protocol === 'http:' || url.protocol === 'https:') && CORS_HOSTS.has(url.hostname)
    ? url.origin
    : undefined;
}

/** The host the client used (`Host` header), so generated URLs work through `10.0.2.2` too. */
function requestOrigin(req: IncomingMessage, fallback: string): string {
  const host = header(req, 'host');
  return host !== undefined && /^[A-Za-z0-9.\-[\]:]+$/.test(host) ? `http://${host}` : fallback;
}

async function readJson(ctx: Context): Promise<unknown> {
  if (mediaType(header(ctx.req, 'content-type')) !== 'application/json') {
    throw new HttpError(415, 'unsupported_media_type', 'Send the body as application/json.');
  }
  const body = await readBody(ctx.req);
  try {
    return JSON.parse(body.toString('utf8')) as unknown;
  } catch {
    throw new HttpError(400, 'invalid_json', 'The body is not valid JSON.');
  }
}

class HttpError extends Error {
  readonly status: number;
  readonly code: string;
  readonly headers: Record<string, string>;
  constructor(status: number, code: string, message: string, headers: Record<string, string> = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.headers = headers;
  }
}

function requireOrder(ctx: Context, order: Order | undefined): Order {
  if (order === undefined) {
    throw new HttpError(404, 'not_found', `Order ${ctx.params.id ?? ''} not found.`);
  }
  return order;
}

function orderChange(fn: () => Order | undefined, ctx: Context): Order {
  try {
    return requireOrder(ctx, fn());
  } catch (err) {
    if (err instanceof OrderStateError) throw new HttpError(409, 'conflict', err.message);
    throw err;
  }
}

function orderInput(value: unknown, partial: boolean): Partial<OrderInput> {
  try {
    return checkOrderInput(value, partial);
  } catch (err) {
    if (err instanceof OrderInputError) throw new HttpError(400, 'invalid_order', err.message);
    throw err;
  }
}

function echo(ctx: Context, body: Buffer): Record<string, unknown> {
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(ctx.req.headers)) {
    if (value !== undefined) headers[name] = Array.isArray(value) ? value.join(', ') : value;
  }
  return {
    method: ctx.req.method,
    path: ctx.url.pathname,
    query: toFields(ctx.url.searchParams),
    headers,
    body: body.toString('utf8'),
    bodyBytes: body.length,
  };
}

/** Waits `ms`, unless the server closes first (then the request is dropped). */
function wait(ctx: Context, ms: number): Promise<boolean> {
  return new Promise((resolve) => {
    const { waits } = ctx.state;
    const timer = setTimeout(() => {
      waits.delete(timer);
      resolve(!ctx.res.destroyed);
    }, ms);
    waits.set(timer, resolve);
    ctx.res.on('close', () => {
      if (waits.delete(timer)) {
        clearTimeout(timer);
        resolve(false);
      }
    });
  });
}

function principal(ctx: Context): Principal | undefined {
  return ctx.state.auth.session(ctx.req) ?? ctx.state.auth.bearer(ctx.req);
}

function sessionCookie(value: string, maxAge?: number): string {
  return `${SESSION_COOKIE}=${value}; Path=/; HttpOnly; SameSite=Lax${maxAge === undefined ? '' : `; Max-Age=${maxAge}`}`;
}

/** A safe local redirect target: a path on this server, never another origin. */
function localPath(value: string | null, fallback: string): string {
  if (value === null || value === '') return fallback;
  if (!value.startsWith('/') || value.startsWith('//') || value.includes('\\')) {
    throw new HttpError(
      400,
      'invalid_redirect',
      'Redirect targets must be paths on this server, such as /me.',
    );
  }
  return value;
}

const ORDER_STATES: readonly OrderState[] = ['pending', 'paid', 'cancelled'];

function graphqlResponse(ctx: Context, request: GraphQLRequest): void {
  const result = execute(request, { orders: ctx.state.orders, principal: principal(ctx) });
  sendJson(ctx.res, 200, result);
}

function graphqlRequestError(
  ctx: Context,
  status: number,
  message: string,
  headers: Record<string, string> = {},
): void {
  sendJson(
    ctx.res,
    status,
    { errors: [{ message, extensions: { code: 'BAD_REQUEST' } }] },
    headers,
  );
}

const ROUTES: [string, string, Handler, boolean?][] = [
  ['GET', '/health', ({ res }) => sendJson(res, 200, { status: 'ok' })],
  [
    'GET',
    '/openapi.json',
    ({ req, res }) => {
      const doc = JSON.parse(readFileSync(OPENAPI_PATH, 'utf8')) as { servers?: { url: string }[] };
      doc.servers = [{ url: requestOrigin(req, '/') }];
      sendJson(res, 200, doc);
    },
    false,
  ],
  [
    'POST',
    '/reset',
    ({ res, state }) => {
      resetState(state);
      res.writeHead(204);
      res.end();
    },
  ],

  // Echo and status helpers.
  ...['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].map((method): [string, string, Handler] => [
    method,
    '/echo',
    async (ctx) => sendJson(ctx.res, 200, echo(ctx, await readBody(ctx.req))),
  ]),
  [
    'GET',
    '/status/{code}',
    ({ res, params }) => {
      const code = Number(params.code);
      if (!Number.isInteger(code) || code < 200 || code > 599) {
        throw new HttpError(400, 'invalid_status', 'The status must be from 200 to 599.');
      }
      if (code === 204 || code === 304) {
        res.writeHead(code);
        res.end();
        return;
      }
      sendJson(res, code, { status: code });
    },
  ],
  [
    'GET',
    '/flaky',
    ({ res, url, state }) => {
      const key = url.searchParams.get('key') ?? 'default';
      const failures = Number(url.searchParams.get('failures') ?? '2');
      const status = Number(url.searchParams.get('status') ?? '503');
      const retryAfter = url.searchParams.get('retryAfter');
      if (!Number.isInteger(failures) || failures < 0 || failures > 100) {
        throw new HttpError(
          400,
          'invalid_failures',
          '`failures` must be an integer from 0 to 100.',
        );
      }
      if (!Number.isInteger(status) || status < 400 || status > 599) {
        throw new HttpError(400, 'invalid_status', '`status` must be from 400 to 599.');
      }
      if (retryAfter !== null && !/^\d{1,5}$/.test(retryAfter)) {
        throw new HttpError(
          400,
          'invalid_retry_after',
          '`retryAfter` must be a number of seconds.',
        );
      }
      const attempt = (state.flaky.get(key) ?? 0) + 1;
      state.flaky.set(key, attempt);
      if (attempt <= failures) {
        sendJson(
          res,
          status,
          {
            error: 'flaky',
            message: `Attempt ${attempt} of key "${key}" fails on purpose.`,
            attempt,
          },
          retryAfter === null ? {} : { 'retry-after': retryAfter },
        );
        return;
      }
      sendJson(res, 200, { attempt });
    },
  ],
  [
    'GET',
    '/slow',
    async (ctx) => {
      const ms = Number(ctx.url.searchParams.get('ms') ?? '1000');
      const phase = ctx.url.searchParams.get('phase') ?? 'headers';
      if (!Number.isInteger(ms) || ms < 0 || ms > SLOW_MAX_MS) {
        throw new HttpError(
          400,
          'invalid_ms',
          `\`ms\` must be an integer from 0 to ${SLOW_MAX_MS}.`,
        );
      }
      if (phase !== 'headers' && phase !== 'body') {
        throw new HttpError(400, 'invalid_phase', '`phase` must be `headers` or `body`.');
      }
      if (phase === 'body') {
        ctx.res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
        ctx.res.write('{"waitedMs":');
        if (await wait(ctx, ms)) ctx.res.end(`${ms}}`);
        return;
      }
      if (await wait(ctx, ms)) sendJson(ctx.res, 200, { waitedMs: ms });
    },
  ],

  // Redirects (relative `location`s, so they work through any host name).
  [
    'GET',
    '/redirect/{n}',
    ({ res, params }) => {
      const n = Number(params.n);
      if (!Number.isInteger(n) || n < 0 || n > 50) {
        throw new HttpError(400, 'invalid_count', 'The count must be an integer from 0 to 50.');
      }
      if (n === 0) {
        sendJson(res, 200, { redirected: true });
        return;
      }
      res.writeHead(302, { location: `/redirect/${n - 1}` });
      res.end();
    },
  ],
  ...['GET', 'POST'].map((method): [string, string, Handler] => [
    method,
    '/redirect-to',
    ({ res, url }) => {
      const status = Number(url.searchParams.get('status') ?? '302');
      if (![301, 302, 303, 307, 308].includes(status)) {
        throw new HttpError(400, 'invalid_status', '`status` must be 301, 302, 303, 307 or 308.');
      }
      res.writeHead(status, { location: localPath(url.searchParams.get('to'), '/echo') });
      res.end();
    },
  ]),

  // Cookies and the session.
  [
    'POST',
    '/login',
    async (ctx) => {
      const type = mediaType(header(ctx.req, 'content-type'));
      let fields: Record<string, unknown>;
      if (type === 'application/x-www-form-urlencoded') {
        fields = Object.fromEntries(
          new URLSearchParams((await readBody(ctx.req)).toString('utf8')),
        );
      } else if (type === 'application/json') {
        const json = await readJson(ctx);
        fields = typeof json === 'object' && json !== null ? (json as Record<string, unknown>) : {};
      } else {
        throw new HttpError(
          415,
          'unsupported_media_type',
          'Send username and password as a form or JSON.',
        );
      }
      if (!ctx.state.auth.checkPassword(fields.username, fields.password)) {
        throw new HttpError(401, 'invalid_credentials', 'Wrong username or password.');
      }
      const sid = ctx.state.auth.createSession(String(fields.username));
      const next = ctx.url.searchParams.get('next');
      if (next !== null) {
        ctx.res.writeHead(303, {
          location: localPath(next, '/me'),
          'set-cookie': sessionCookie(sid),
        });
        ctx.res.end();
        return;
      }
      ctx.res.writeHead(204, { 'set-cookie': sessionCookie(sid) });
      ctx.res.end();
    },
  ],
  [
    'POST',
    '/logout',
    ({ req, res, state }) => {
      state.auth.endSession(req);
      res.writeHead(204, { 'set-cookie': sessionCookie('', 0) });
      res.end();
    },
  ],
  [
    'GET',
    '/me',
    (ctx) => {
      const who = principal(ctx);
      if (who === undefined) {
        throw new HttpError(
          401,
          'unauthenticated',
          'Sign in with POST /login or send a bearer token.',
          {
            'www-authenticate': 'Bearer realm="prism-reference"',
          },
        );
      }
      sendJson(ctx.res, 200, { username: who.username, via: who.via });
    },
  ],
  [
    'GET',
    '/cookies',
    ({ req, res }) =>
      sendJson(res, 200, { cookies: Object.fromEntries(parseCookies(header(req, 'cookie'))) }),
  ],
  [
    'GET',
    '/cookies/set',
    ({ res, url }) => {
      const cookies: string[] = [];
      for (const [name, value] of url.searchParams) {
        if (!/^[A-Za-z0-9_-]{1,64}$/.test(name) || !/^[A-Za-z0-9_.-]{0,256}$/.test(value)) {
          throw new HttpError(
            400,
            'invalid_cookie',
            'Cookie names and values must be plain tokens.',
          );
        }
        cookies.push(`${name}=${value}; Path=/`);
      }
      res.writeHead(302, { location: '/cookies', 'set-cookie': cookies });
      res.end();
    },
  ],

  // Form and multipart bodies.
  [
    'POST',
    '/form',
    async (ctx) => {
      if (mediaType(header(ctx.req, 'content-type')) !== 'application/x-www-form-urlencoded') {
        throw new HttpError(
          415,
          'unsupported_media_type',
          'Send application/x-www-form-urlencoded.',
        );
      }
      const body = (await readBody(ctx.req)).toString('utf8');
      sendJson(ctx.res, 200, { fields: toFields(new URLSearchParams(body)) });
    },
  ],
  [
    'POST',
    '/upload',
    async (ctx) => {
      const contentType = header(ctx.req, 'content-type');
      if (mediaType(contentType) !== 'multipart/form-data') {
        throw new HttpError(415, 'unsupported_media_type', 'Send multipart/form-data.');
      }
      const body = await readBody(ctx.req);
      let parts;
      try {
        parts = parseMultipart(body, mediaTypeParam(contentType, 'boundary') ?? '');
      } catch (err) {
        if (err instanceof MultipartError)
          throw new HttpError(400, 'invalid_multipart', err.message);
        throw err;
      }
      const fields: Record<string, string | string[]> = {};
      const files: Record<string, unknown>[] = [];
      for (const part of parts) {
        if (part.filename === undefined) {
          const value = part.data.toString('utf8');
          const seen = fields[part.name];
          if (seen === undefined) fields[part.name] = value;
          else if (Array.isArray(seen)) seen.push(value);
          else fields[part.name] = [seen, value];
        } else {
          files.push({
            field: part.name,
            filename: part.filename,
            contentType: part.contentType ?? 'text/plain',
            size: part.data.length,
            sha256: createHash('sha256').update(part.data).digest('hex'),
          });
        }
      }
      sendJson(ctx.res, 200, { fields, files });
    },
  ],

  // Orders (REST).
  [
    'GET',
    '/orders',
    ({ res, url, state }) => {
      const stateParam = url.searchParams.get('state');
      const limitParam = url.searchParams.get('limit');
      if (stateParam !== null && !ORDER_STATES.includes(stateParam as OrderState)) {
        throw new HttpError(400, 'invalid_state', '`state` must be pending, paid or cancelled.');
      }
      const limit = limitParam === null ? undefined : Number(limitParam);
      if (limit !== undefined && (!Number.isInteger(limit) || limit < 1 || limit > 100)) {
        throw new HttpError(400, 'invalid_limit', '`limit` must be an integer from 1 to 100.');
      }
      sendJson(res, 200, {
        items: state.orders.list((stateParam ?? undefined) as OrderState | undefined, limit),
      });
    },
  ],
  [
    'POST',
    '/orders',
    async (ctx) => {
      const input = orderInput(await readJson(ctx), false) as OrderInput;
      const key = header(ctx.req, 'idempotency-key');
      const { order, created } = ctx.state.orders.create(input, key);
      sendJson(ctx.res, created ? 201 : 200, order, { location: `/orders/${order.id}` });
    },
  ],
  [
    'GET',
    '/orders/{id}',
    (ctx) => sendJson(ctx.res, 200, requireOrder(ctx, ctx.state.orders.read(ctx.params.id ?? ''))),
  ],
  [
    'PUT',
    '/orders/{id}',
    async (ctx) => {
      const input = orderInput(await readJson(ctx), false);
      sendJson(
        ctx.res,
        200,
        orderChange(() => ctx.state.orders.update(ctx.params.id ?? '', input), ctx),
      );
    },
  ],
  [
    'PATCH',
    '/orders/{id}',
    async (ctx) => {
      const input = orderInput(await readJson(ctx), true);
      sendJson(
        ctx.res,
        200,
        orderChange(() => ctx.state.orders.update(ctx.params.id ?? '', input), ctx),
      );
    },
  ],
  [
    'DELETE',
    '/orders/{id}',
    ({ res, params, state }) => {
      if (!state.orders.delete(params.id ?? '')) {
        throw new HttpError(404, 'not_found', `Order ${params.id ?? ''} not found.`);
      }
      res.writeHead(204);
      res.end();
    },
  ],
  [
    'POST',
    '/orders/{id}/pay',
    (ctx) =>
      sendJson(
        ctx.res,
        200,
        orderChange(() => ctx.state.orders.pay(ctx.params.id ?? ''), ctx),
      ),
  ],
  [
    'POST',
    '/orders/{id}/cancel',
    (ctx) =>
      sendJson(
        ctx.res,
        200,
        orderChange(() => ctx.state.orders.cancel(ctx.params.id ?? ''), ctx),
      ),
  ],

  // Auth schemes (API-2).
  [
    'GET',
    '/auth/basic',
    ({ req, res, state }) => {
      const who = state.auth.basic(req);
      if (who === undefined) {
        throw new HttpError(401, 'unauthenticated', 'Send HTTP Basic credentials.', {
          'www-authenticate': 'Basic realm="prism-reference", charset="UTF-8"',
        });
      }
      sendJson(res, 200, { username: who.username, via: who.via });
    },
  ],
  [
    'GET',
    '/auth/bearer',
    ({ req, res, state }) => {
      const who = state.auth.bearer(req);
      if (who === undefined) {
        throw new HttpError(401, 'invalid_token', 'Send a valid bearer token.', {
          'www-authenticate': 'Bearer realm="prism-reference", error="invalid_token"',
        });
      }
      sendJson(res, 200, {
        username: who.username,
        via: who.via,
        ...(who.clientId === undefined ? {} : { clientId: who.clientId, scope: who.scope }),
      });
    },
  ],
  [
    'GET',
    '/auth/api-key',
    ({ req, res, url, state }) => {
      const who = state.auth.apiKey(req, url);
      if (who === undefined) {
        throw new HttpError(
          401,
          'invalid_api_key',
          'Send the API key in x-api-key or the api_key query parameter.',
        );
      }
      sendJson(res, 200, { username: who.username, via: who.via });
    },
  ],
  ['GET', '/oauth/authorize', ({ url, res, state }) => state.auth.authorize(url, res)],
  [
    'POST',
    '/oauth/token',
    async (ctx) => {
      if (mediaType(header(ctx.req, 'content-type')) !== 'application/x-www-form-urlencoded') {
        sendJson(
          ctx.res,
          400,
          {
            error: 'invalid_request',
            error_description: 'Send application/x-www-form-urlencoded.',
          },
          { 'cache-control': 'no-store' },
        );
        return;
      }
      const form = new URLSearchParams((await readBody(ctx.req)).toString('utf8'));
      ctx.state.auth.token(ctx.req, form, ctx.res);
    },
  ],

  // GraphQL (API-5), GraphQL over HTTP with application/json.
  [
    'POST',
    '/graphql',
    async (ctx) => {
      if (mediaType(header(ctx.req, 'content-type')) !== 'application/json') {
        graphqlRequestError(ctx, 415, 'Send the GraphQL request as application/json.');
        return;
      }
      let body: unknown;
      try {
        body = JSON.parse((await readBody(ctx.req)).toString('utf8'));
      } catch (err) {
        if (err instanceof BodyTooLargeError) throw err;
        graphqlRequestError(ctx, 400, 'The body is not valid JSON.');
        return;
      }
      const request = body as Record<string, unknown> | null;
      if (
        typeof request !== 'object' ||
        request === null ||
        typeof request.query !== 'string' ||
        (request.variables !== undefined &&
          request.variables !== null &&
          (typeof request.variables !== 'object' || Array.isArray(request.variables))) ||
        (request.operationName !== undefined &&
          request.operationName !== null &&
          typeof request.operationName !== 'string')
      ) {
        graphqlRequestError(
          ctx,
          400,
          'The body must be { query: string, variables?: object, operationName?: string }.',
        );
        return;
      }
      graphqlResponse(ctx, request as unknown as GraphQLRequest);
    },
    false,
  ],
  [
    'GET',
    '/graphql',
    (ctx) => {
      const q = ctx.url.searchParams;
      const query = q.get('query');
      if (query === null) {
        graphqlRequestError(ctx, 400, 'Send the query in the `query` parameter.');
        return;
      }
      let variables: unknown = null;
      const rawVariables = q.get('variables');
      if (rawVariables !== null) {
        try {
          variables = JSON.parse(rawVariables);
        } catch {
          variables = undefined;
        }
        if (typeof variables !== 'object' || Array.isArray(variables)) {
          graphqlRequestError(ctx, 400, '`variables` must be a JSON object.');
          return;
        }
      }
      const request: GraphQLRequest = {
        query,
        variables: variables as Record<string, unknown> | null,
        operationName: q.get('operationName'),
      };
      if (operationType(request) === 'mutation') {
        graphqlRequestError(ctx, 405, 'Mutations need POST.', { allow: 'POST' });
        return;
      }
      graphqlResponse(ctx, request);
    },
    false,
  ],
  [
    'GET',
    '/graphql/schema.graphql',
    ({ res }) => {
      const body = Buffer.from(printSchema(), 'utf8');
      res.writeHead(200, {
        'content-type': 'text/plain; charset=utf-8',
        'content-length': String(body.length),
      });
      res.end(body);
    },
    false,
  ],
];

function compile(): Route[] {
  return ROUTES.map(([method, path, handler, documented]) => {
    const names: string[] = [];
    const source = path
      .split(/(\{[a-z]+\})/i)
      .map((part) => {
        const name = /^\{([a-z]+)\}$/i.exec(part)?.[1];
        if (name === undefined) return part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        names.push(name);
        return '([^/]+)';
      })
      .join('');
    return {
      method,
      path,
      documented: documented ?? true,
      handler,
      names,
      pattern: new RegExp(`^${source}$`),
    };
  });
}

const COMPILED = compile();

/** Every route, for the OpenAPI coverage test. */
export function routes(): RouteInfo[] {
  return COMPILED.map(({ method, path, documented }) => ({ method, path, documented }));
}

function resetState(state: ServerState): void {
  state.orders.reset();
  state.auth.reset();
  state.flaky.clear();
}

async function dispatch(
  req: IncomingMessage,
  res: ServerResponse,
  state: ServerState,
): Promise<void> {
  const url = new URL(req.url ?? '/', 'http://reference.invalid');
  const method = req.method ?? 'GET';
  const origin = corsOrigin(req);
  if (origin !== undefined) {
    res.setHeader('access-control-allow-origin', origin);
    res.setHeader('access-control-allow-credentials', 'true');
    res.setHeader('access-control-expose-headers', 'location, retry-after');
    res.setHeader('vary', 'origin');
  }
  if (method === 'OPTIONS' && header(req, 'access-control-request-method') !== undefined) {
    if (origin === undefined) {
      sendError(
        res,
        403,
        'cors_refused',
        'Only loopback and 10.0.2.2 origins may call this server.',
      );
      return;
    }
    res.writeHead(204, {
      'access-control-allow-methods': 'GET, POST, PUT, PATCH, DELETE',
      'access-control-allow-headers': header(req, 'access-control-request-headers') ?? '',
      'access-control-max-age': '600',
    });
    res.end();
    return;
  }

  const allowed: string[] = [];
  for (const route of COMPILED) {
    const match = route.pattern.exec(url.pathname);
    if (match === null) continue;
    if (route.method !== method) {
      allowed.push(route.method);
      continue;
    }
    const params: Record<string, string> = {};
    route.names.forEach((name, i) => {
      try {
        params[name] = decodeURIComponent(match[i + 1] ?? '');
      } catch {
        throw new HttpError(400, 'invalid_path', `The path segment for {${name}} is not valid.`);
      }
    });
    await route.handler({ req, res, url, params, state });
    return;
  }
  if (allowed.length > 0) {
    throw new HttpError(
      405,
      'method_not_allowed',
      `${method} is not allowed here; use ${allowed.join(', ')}.`,
      {
        allow: allowed.join(', '),
      },
    );
  }
  throw new HttpError(404, 'not_found', `No route for ${method} ${url.pathname}.`);
}

/**
 * Starts the reference API server. Resolves once it listens (well under a second).
 *
 * @example
 * ```ts
 * const server = await startReferenceApi({ port: 0 });
 * console.log(server.url, server.emulatorUrl);
 * await server.close();
 * ```
 */
export async function startReferenceApi(
  options: ReferenceApiOptions = {},
): Promise<ReferenceApiServer> {
  const credentials: ReferenceCredentials = { ...DEFAULT_CREDENTIALS, ...options.credentials };
  const now = options.now ?? Date.now;
  const state: ServerState = {
    orders: new OrderStore(now),
    auth: new AuthServer({
      credentials,
      tokenLifetimeSeconds: options.tokenLifetimeSeconds ?? 3600,
      now,
    }),
    flaky: new Map(),
    waits: new Map(),
  };
  const sockets = new Set<Socket>();
  const server: Server = createServer((req, res) => {
    dispatch(req, res, state).catch((err: unknown) => {
      if (res.headersSent) {
        res.destroy();
        return;
      }
      if (err instanceof HttpError) {
        sendError(res, err.status, err.code, err.message, err.headers);
      } else if (err instanceof BodyTooLargeError) {
        sendError(res, 413, 'body_too_large', err.message, { connection: 'close' });
      } else {
        sendError(res, 500, 'internal_error', 'The reference server failed; see its tests.');
      }
    });
  });
  server.on('connection', (socket: Socket) => {
    sockets.add(socket);
    socket.on('close', () => sockets.delete(socket));
  });
  const host = options.host ?? '127.0.0.1';
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port ?? 0, host, () => {
      server.off('error', reject);
      resolve();
    });
  });
  const { port } = server.address() as AddressInfo;
  const urlHost = host.includes(':') ? `[${host}]` : host === '0.0.0.0' ? '127.0.0.1' : host;
  let closing: Promise<void> | undefined;
  return {
    url: `http://${urlHost}:${port}`,
    emulatorUrl: `http://10.0.2.2:${port}`,
    host,
    port,
    credentials,
    reset: () => resetState(state),
    close() {
      closing ??= new Promise<void>((resolve, reject) => {
        for (const [timer, resolveWait] of state.waits) {
          clearTimeout(timer);
          resolveWait(false);
        }
        state.waits.clear();
        server.close((err) => (err ? reject(err) : resolve()));
        for (const socket of sockets) socket.destroy();
      });
      return closing;
    },
  };
}
