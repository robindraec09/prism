import { registerSecret } from '@prismtest/core';

import { createHttpClient, type HttpClient } from './client.js';
import { HttpRequestError } from './errors.js';
import { maskUrl, registerSecretQueryParam, serializeRequest } from './mask.js';
import { PreparedRequestImpl } from './request.js';
import type { HttpResponse } from './response.js';
import type { Middleware, PreparedRequest, SerializedRequest } from './types.js';
import { appendQuery } from './url.js';

/**
 * A token, or a function that returns the current one (called for every
 * request, so it can read a value that changes).
 *
 * @example
 * ```ts
 * import type { TokenSource } from '@prismtest/api';
 *
 * const fromEnv: TokenSource = () => process.env.API_TOKEN ?? '';
 * ```
 */
export type TokenSource = string | (() => string | Promise<string>);

function registerSecrets(...values: readonly string[]): void {
  for (const v of values) registerSecret(v);
}

async function resolveToken(source: TokenSource, helper: string): Promise<string> {
  const token = typeof source === 'function' ? await source() : source;
  if (typeof token !== 'string' || token === '') {
    throw new TypeError(
      `${helper}() needs a non-empty token, but got ${token === '' ? 'an empty string' : typeof token}. ` +
        'Check that the environment variable or secret it reads is set.',
    );
  }
  registerSecret(token);
  return token;
}

function hasHeader(req: PreparedRequest, name: string): boolean {
  for (const key of Object.keys(req.headers)) {
    if (key.toLowerCase() === name) return true;
  }
  return false;
}

/**
 * Sends `Authorization: Bearer <token>` with every request (API-2). The
 * token is registered as a secret, so reports show `***`, and the header is
 * masked in logs (`Bearer ***`). An `authorization` header already on the
 * request (set per request or in the client's `headers`) wins.
 *
 * @param token - The token, or a function returning the current token.
 * @returns Middleware for `createHttpClient({ middleware })` or `extend()`.
 *
 * @example
 * ```ts
 * import { bearerAuth, createHttpClient } from '@prismtest/api';
 *
 * const api = createHttpClient({ baseURL, middleware: [bearerAuth(process.env.API_TOKEN ?? '')] });
 * const admin = api.extend({ middleware: [bearerAuth(() => tokens.admin)] });
 * ```
 */
export function bearerAuth(token: TokenSource): Middleware {
  if (typeof token === 'string') registerSecret(token);
  return async (req, next) => {
    if (!hasHeader(req, 'authorization')) {
      req.headers['authorization'] = `Bearer ${await resolveToken(token, 'bearerAuth')}`;
    }
    return next(req);
  };
}

/**
 * Sends HTTP Basic credentials (RFC 7617) with every request (API-2): the
 * UTF-8 `user:password` pair, base64-encoded. The password and the encoded
 * credentials are registered as secrets. An `authorization` header already on
 * the request wins.
 *
 * @param username - The user name. It must not contain `:`.
 * @param password - The password.
 * @returns Middleware.
 * @throws TypeError If the user name contains a colon.
 *
 * @example
 * ```ts
 * import { basicAuth, createHttpClient } from '@prismtest/api';
 *
 * const api = createHttpClient({ baseURL, middleware: [basicAuth('ada', process.env.PASSWORD ?? '')] });
 * ```
 */
export function basicAuth(username: string, password: string): Middleware {
  if (typeof username !== 'string' || typeof password !== 'string') {
    throw new TypeError('basicAuth(username, password) needs two strings.');
  }
  if (username.includes(':')) {
    throw new TypeError(
      'basicAuth() user names cannot contain ":" (RFC 7617: the first colon separates the user name from the password).',
    );
  }
  const encoded = Buffer.from(`${username}:${password}`, 'utf8').toString('base64');
  registerSecrets(password, encoded);
  const value = `Basic ${encoded}`;
  return (req, next) => {
    if (!hasHeader(req, 'authorization')) req.headers['authorization'] = value;
    return next(req);
  };
}

/**
 * Options of {@link apiKeyAuth}.
 *
 * @example
 * ```ts
 * import type { ApiKeyAuthOptions } from '@prismtest/api';
 *
 * const inQuery: ApiKeyAuthOptions = { query: 'api_key' };
 * ```
 */
export interface ApiKeyAuthOptions {
  /** Header that carries the key. Default `x-api-key`. */
  readonly header?: string;
  /** Send the key as this query parameter instead of a header. */
  readonly query?: string;
}

/**
 * Sends an API key with every request (API-2), in a header (default
 * `x-api-key`) or a query parameter. The key is registered as a secret.
 * A header or query parameter of that name already on the request wins.
 *
 * Logs mask the built-in secret-looking names (`x-api-key`, `api-key`,
 * anything containing `token`, `secret`, `api_key`, …; query names
 * `key`, `api_key`, `token`, …). A `query` name is also marked secret with
 * `registerSecretQueryParam()`, so `?appid=` or `?access_key=` are masked in
 * request logs, error messages and metrics URLs too. For another header
 * name, add it to the client's `maskHeaders`; reports mask the key anyway,
 * because it is a registered secret.
 *
 * @param key - The API key, or a function returning it.
 * @param options - Where to send it.
 * @returns Middleware.
 *
 * @example
 * ```ts
 * import { apiKeyAuth, createHttpClient } from '@prismtest/api';
 *
 * const api = createHttpClient({ baseURL, middleware: [apiKeyAuth(process.env.KEY ?? '')] });
 * const maps = createHttpClient({ baseURL: mapsURL, middleware: [apiKeyAuth(mapsKey, { query: 'key' })] });
 * const acme = createHttpClient({
 *   baseURL,
 *   maskHeaders: ['x-acme-client'],
 *   middleware: [apiKeyAuth(acmeKey, { header: 'x-acme-client' })],
 * });
 * ```
 */
export function apiKeyAuth(key: TokenSource, options: ApiKeyAuthOptions = {}): Middleware {
  if (options.header !== undefined && options.query !== undefined) {
    throw new TypeError('apiKeyAuth() takes either `header` or `query`, not both.');
  }
  if (typeof key === 'string') registerSecret(key);
  const query = options.query;
  if (query !== undefined) {
    if (typeof query !== 'string' || query === '') {
      throw new TypeError('apiKeyAuth() option `query` must be a non-empty parameter name.');
    }
    registerSecretQueryParam(query);
    return async (req, next) => {
      if (!new URLSearchParams(req.url.search).has(query)) {
        const url = new URL(req.url.href);
        appendQuery(url, { [query]: await resolveToken(key, 'apiKeyAuth') });
        req.url = url;
      }
      return next(req);
    };
  }
  const header = (options.header ?? 'x-api-key').toLowerCase();
  if (header === '' || !/^[!#$%&'*+.^_`|~0-9a-z-]+$/.test(header)) {
    throw new TypeError(
      `apiKeyAuth() option \`header\` must be a valid header name, but got ${JSON.stringify(options.header)}.`,
    );
  }
  return async (req, next) => {
    if (!hasHeader(req, header)) req.headers[header] = await resolveToken(key, 'apiKeyAuth');
    return next(req);
  };
}

/**
 * Why getting an OAuth 2.0 token failed: the token endpoint answered with an
 * error status or an unusable body. `error` and `description` are the
 * standard `error` and `error_description` fields (RFC 6749 §5.2) when the
 * server sent them. Neither the client secret nor the response body is in
 * the message.
 *
 * @example
 * ```ts
 * import { OAuth2Error } from '@prismtest/api';
 *
 * try {
 *   await auth.getToken();
 * } catch (err) {
 *   if (err instanceof OAuth2Error) console.log(err.status, err.error); // 401 'invalid_client'
 * }
 * ```
 */
export class OAuth2Error extends Error {
  override name = 'OAuth2Error';
  /** Status of the token response, when there was one. */
  readonly status: number | undefined;
  /** The `error` code the server sent, for example `invalid_client`. */
  readonly error: string | undefined;
  /** The server's `error_description`, when sent. */
  readonly description: string | undefined;

  constructor(
    message: string,
    fields: { status?: number; error?: string; description?: string; cause?: unknown } = {},
  ) {
    super(message, fields.cause === undefined ? undefined : { cause: fields.cause });
    this.status = fields.status;
    this.error = fields.error;
    this.description = fields.description;
  }
}

/**
 * Options of {@link oauth2ClientCredentials}.
 *
 * @example
 * ```ts
 * import type { OAuth2ClientCredentialsOptions } from '@prismtest/api';
 *
 * const opts: OAuth2ClientCredentialsOptions = {
 *   tokenUrl: 'https://auth.example.com/oauth/token',
 *   clientId: 'orders-tests',
 *   clientSecret: process.env.CLIENT_SECRET ?? '',
 *   scope: ['orders:read', 'orders:write'],
 * };
 * ```
 */
export interface OAuth2ClientCredentialsOptions {
  /** The token endpoint. */
  readonly tokenUrl: string | URL;
  readonly clientId: string;
  readonly clientSecret: string;
  /** Requested scopes, sent space-separated. */
  readonly scope?: string | readonly string[];
  /** Extra form parameters for the token request, for example `{ audience: 'https://api.example.com' }`. */
  readonly params?: Readonly<Record<string, string>>;
  /**
   * How the client authenticates to the token endpoint: `basic` (default,
   * HTTP Basic with the form-encoded id and secret, which every server must
   * support, RFC 6749 §2.3.1) or `body` (`client_id` and `client_secret` in
   * the form).
   */
  readonly clientAuthentication?: 'basic' | 'body';
  /**
   * Get a new token this long before the current one expires. Default
   * 30 000 ms, capped at half the token's lifetime (a token with
   * `expires_in: 20` is refreshed after 10 s, not on every request).
   */
  readonly refreshMarginMs?: number;
  /**
   * The client used for token requests. Default: a new client per token
   * request (closed afterwards) with `timeout`.
   */
  readonly client?: HttpClient;
  /** Time limit of a token request in ms. Default 30 000. Ignored with `client`. */
  readonly timeout?: number;
  /** Clock in epoch ms, for tests. Default `Date.now`. */
  readonly now?: () => number;
}

/**
 * The middleware {@link oauth2ClientCredentials} returns, plus control over
 * its cached token.
 *
 * @example
 * ```ts
 * const auth: OAuth2Middleware = oauth2ClientCredentials(options);
 * const token = await auth.getToken();
 * auth.invalidate(); // the next request gets a new token
 * ```
 */
export interface OAuth2Middleware extends Middleware {
  /** Returns the cached token, fetching a new one when there is none or it is about to expire. */
  getToken(): Promise<string>;
  /**
   * Forgets the cached token. A token request already in flight still
   * answers the requests waiting for it, but its token is not cached; the
   * next request gets a new one.
   */
  invalidate(): void;
}

interface CachedToken {
  readonly header: string;
  readonly token: string;
  readonly expiresAt: number;
}

function formEncode(value: string): string {
  // application/x-www-form-urlencoded, as RFC 6749 §2.3.1 requires before Basic encoding.
  return new URLSearchParams({ v: value }).toString().slice(2);
}

function oauthFields(res: HttpResponse): { error?: string; description?: string } {
  try {
    const body = res.json<Record<string, unknown>>();
    return {
      ...(typeof body['error'] === 'string' ? { error: body['error'] } : {}),
      ...(typeof body['error_description'] === 'string'
        ? { description: body['error_description'] }
        : {}),
    };
  } catch {
    return {};
  }
}

function replayable(req: PreparedRequest): boolean {
  return req.body === undefined || Buffer.isBuffer(req.body) || req.body.replayable;
}

function abortedWhileWaiting(req: PreparedRequest): HttpRequestError {
  return new HttpRequestError(
    `${req.method} ${maskUrl(req.url)} was aborted by its signal while waiting for an OAuth 2.0 token.`,
    'ABORTED',
    req instanceof PreparedRequestImpl
      ? (req.toJSON() as SerializedRequest)
      : serializeRequest(req),
    { cause: req.signal?.reason },
  );
}

/**
 * Waits for `promise`, or rejects as soon as the request's signal aborts.
 * The promise itself (a token request shared by concurrent requests) goes on.
 */
function untilAborted<T>(promise: Promise<T>, req: PreparedRequest): Promise<T> {
  const signal = req.signal;
  if (signal === undefined) return promise;
  if (signal.aborted) {
    promise.catch(() => undefined);
    return Promise.reject(abortedWhileWaiting(req));
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = (): void => reject(abortedWhileWaiting(req));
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
 * OAuth 2.0 client credentials grant (RFC 6749 §4.4; API-2). Gets an access
 * token from `tokenUrl`, caches it until shortly before `expires_in` runs out,
 * and sends it as `Authorization: Bearer <token>` (or the `token_type` the
 * server names). Concurrent requests share one token request. When a request
 * with a cached token gets `401`, the token is dropped and the request is
 * sent once more with a new one (not for one-shot streamed bodies). The
 * client secret and every access token are registered as secrets.
 *
 * An `authorization` header already on the request wins. A failed token
 * request rejects the API request with {@link OAuth2Error}, and is not
 * cached: the next request tries again. A request whose `signal` aborts
 * while it waits for a token rejects at once with `HttpRequestError`
 * (`ABORTED`); the shared token request goes on for the others.
 *
 * Every token is registered as a secret and stays registered for the life
 * of the process (core's registry has no removal), so a run that fetches
 * thousands of short-lived tokens makes masking report text slower. The same
 * holds for `bearerAuth(() => token)` with a token that changes per request.
 *
 * @param options - Token endpoint, client credentials, scope.
 * @returns Middleware with `getToken()` and `invalidate()`.
 *
 * @example
 * ```ts
 * import { createHttpClient, oauth2ClientCredentials } from '@prismtest/api';
 *
 * const api = createHttpClient({
 *   baseURL: 'https://api.example.com',
 *   middleware: [
 *     oauth2ClientCredentials({
 *       tokenUrl: 'https://auth.example.com/oauth/token',
 *       clientId: 'orders-tests',
 *       clientSecret: process.env.CLIENT_SECRET ?? '',
 *       scope: 'orders:write',
 *     }),
 *   ],
 * });
 * ```
 */
export function oauth2ClientCredentials(options: OAuth2ClientCredentialsOptions): OAuth2Middleware {
  const { clientId, clientSecret } = options;
  if (typeof clientId !== 'string' || clientId === '') {
    throw new TypeError('oauth2ClientCredentials() needs a non-empty clientId.');
  }
  if (typeof clientSecret !== 'string' || clientSecret === '') {
    throw new TypeError(
      'oauth2ClientCredentials() needs a non-empty clientSecret. Check that the environment variable or secret it reads is set.',
    );
  }
  const tokenUrl = new URL(options.tokenUrl);
  const mode = options.clientAuthentication ?? 'basic';
  if (mode !== 'basic' && mode !== 'body') {
    throw new TypeError(
      "oauth2ClientCredentials() option clientAuthentication must be 'basic' or 'body'.",
    );
  }
  const margin = options.refreshMarginMs ?? 30_000;
  const now = options.now ?? Date.now;
  const basic = Buffer.from(`${formEncode(clientId)}:${formEncode(clientSecret)}`).toString(
    'base64',
  );
  registerSecrets(clientSecret, basic);

  let cached: CachedToken | undefined;
  let pending: Promise<CachedToken> | undefined;

  async function fetchToken(): Promise<CachedToken> {
    const form: Record<string, string> = { grant_type: 'client_credentials' };
    if (options.scope !== undefined) {
      form['scope'] = typeof options.scope === 'string' ? options.scope : options.scope.join(' ');
    }
    Object.assign(form, options.params);
    if (mode === 'body') {
      form['client_id'] = clientId;
      form['client_secret'] = clientSecret;
    }
    const client = options.client ?? createHttpClient({ timeout: options.timeout ?? 30_000 });
    const where = maskUrl(tokenUrl);
    let res: HttpResponse;
    try {
      res = await client.post(tokenUrl, {
        form,
        headers: {
          accept: 'application/json',
          ...(mode === 'basic' ? { authorization: `Basic ${basic}` } : {}),
        },
        name: 'oauth2 token',
      });
    } catch (error) {
      throw new OAuth2Error(
        `The OAuth 2.0 token request to ${where} failed: ${(error as Error).message}`,
        { cause: error },
      );
    } finally {
      if (options.client === undefined) await client.close();
    }
    if (!res.ok) {
      const fields = oauthFields(res);
      const what =
        fields.error === undefined
          ? ''
          : `: ${fields.error}${fields.description === undefined ? '' : ` (${fields.description})`}`;
      throw new OAuth2Error(
        `The OAuth 2.0 token endpoint ${where} answered ${res.status}${what}. Check clientId, clientSecret, scope and tokenUrl.`,
        { status: res.status, ...fields },
      );
    }
    let body: Record<string, unknown>;
    try {
      body = res.json<Record<string, unknown>>();
    } catch (error) {
      throw new OAuth2Error(
        `The OAuth 2.0 token endpoint ${where} answered ${res.status} with a body that is not JSON (content-type ${res.header('content-type') ?? 'not set'}).`,
        { status: res.status, cause: error },
      );
    }
    const token = body['access_token'];
    if (typeof token !== 'string' || token === '') {
      throw new OAuth2Error(
        `The OAuth 2.0 token endpoint ${where} answered ${res.status} without an access_token.`,
        { status: res.status },
      );
    }
    registerSecret(token);
    const type = body['token_type'];
    const scheme =
      typeof type === 'string' && type !== '' && type.toLowerCase() !== 'bearer' ? type : 'Bearer';
    const expiresIn = Number(body['expires_in']);
    let expiresAt = Number.POSITIVE_INFINITY;
    if (Number.isFinite(expiresIn) && expiresIn > 0) {
      const lifetimeMs = expiresIn * 1000;
      // A margin as long as the token's lifetime would make every request fetch a
      // new token: refresh at half the lifetime at the latest instead.
      expiresAt = now() + lifetimeMs - Math.min(margin, lifetimeMs / 2);
    }
    return { header: `${scheme} ${token}`, token, expiresAt };
  }

  // Bumped by invalidate(): a token request started before it must not fill the cache.
  let generation = 0;

  function current(): Promise<{ entry: CachedToken; fresh: boolean }> {
    if (cached !== undefined && now() < cached.expiresAt) {
      return Promise.resolve({ entry: cached, fresh: false });
    }
    if (pending === undefined) {
      const started = generation;
      const request: Promise<CachedToken> = fetchToken().then(
        (entry) => {
          if (pending === request) pending = undefined;
          if (generation === started) cached = entry;
          return entry;
        },
        (error: unknown) => {
          if (pending === request) pending = undefined;
          throw error;
        },
      );
      pending = request;
    }
    return pending.then((entry) => ({ entry, fresh: true }));
  }

  const middleware = async (
    req: PreparedRequest,
    next: (r: PreparedRequest) => Promise<HttpResponse>,
  ): Promise<HttpResponse> => {
    if (hasHeader(req, 'authorization')) return next(req);
    // The token request is shared and keeps running for other requests; this
    // request stops waiting for it when its own signal aborts (a timed-out test).
    const { entry, fresh } = await untilAborted(current(), req);
    req.headers['authorization'] = entry.header;
    const res = await next(req);
    if (res.status !== 401 || fresh || !replayable(req)) return res;
    // The cached token was revoked or expired early: get a new one and try once more.
    // Concurrent 401s on the same token drop it once and share one new token request.
    if (cached === entry) cached = undefined;
    const retry = await untilAborted(current(), req);
    req.headers['authorization'] = retry.entry.header;
    return next(req);
  };
  return Object.assign(middleware, {
    getToken: async () => (await current()).entry.token,
    invalidate: () => {
      generation++;
      cached = undefined;
      // A token request in flight may return the token being invalidated: do not reuse it.
      pending = undefined;
    },
  });
}
