import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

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
  /** The refresh token sent with the access token, if any. */
  readonly refreshToken: string | undefined;
}

function formEncode(value: string): string {
  // application/x-www-form-urlencoded, as RFC 6749 §2.3.1 requires before Basic encoding.
  return new URLSearchParams({ v: value }).toString().slice(2);
}

function basicCredentials(clientId: string, clientSecret: string): string {
  return Buffer.from(`${formEncode(clientId)}:${formEncode(clientSecret)}`).toString('base64');
}

function oauthFields(fields: { get(name: string): unknown }): {
  error?: string;
  description?: string;
} {
  const error = fields.get('error');
  const description = fields.get('error_description');
  return {
    ...(typeof error === 'string' && error !== '' ? { error } : {}),
    ...(typeof description === 'string' && description !== '' ? { description } : {}),
  };
}

function oauthBodyFields(res: HttpResponse): { error?: string; description?: string } {
  try {
    const body = res.json<Record<string, unknown>>();
    return oauthFields({ get: (name) => body[name] });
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

/** How to reach a token endpoint, shared by the grants. */
interface TokenEndpoint {
  readonly url: URL;
  readonly client: HttpClient | undefined;
  readonly timeout: number | undefined;
  /** Basic client credentials, when the client authenticates with them. */
  readonly basic: string | undefined;
  readonly margin: number;
  readonly now: () => number;
  /** Ends the message of an error status, for example "Check clientId, … and tokenUrl." */
  readonly hint: string;
}

/**
 * Sends one token request (RFC 6749 §3.2) and reads the token response
 * (§5.1). The access and refresh tokens are registered as secrets.
 */
async function requestToken(
  endpoint: TokenEndpoint,
  form: Record<string, string>,
): Promise<CachedToken> {
  const client = endpoint.client ?? createHttpClient({ timeout: endpoint.timeout ?? 30_000 });
  const where = maskUrl(endpoint.url);
  let res: HttpResponse;
  try {
    res = await client.post(endpoint.url, {
      form,
      headers: {
        accept: 'application/json',
        ...(endpoint.basic === undefined ? {} : { authorization: `Basic ${endpoint.basic}` }),
      },
      name: 'oauth2 token',
    });
  } catch (error) {
    throw new OAuth2Error(
      `The OAuth 2.0 token request to ${where} failed: ${(error as Error).message}`,
      { cause: error },
    );
  } finally {
    if (endpoint.client === undefined) await client.close();
  }
  if (!res.ok) {
    const fields = oauthBodyFields(res);
    const what =
      fields.error === undefined
        ? ''
        : `: ${fields.error}${fields.description === undefined ? '' : ` (${fields.description})`}`;
    throw new OAuth2Error(
      `The OAuth 2.0 token endpoint ${where} answered ${res.status}${what}. ${endpoint.hint}`,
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
  const refresh = body['refresh_token'];
  const refreshToken = typeof refresh === 'string' && refresh !== '' ? refresh : undefined;
  if (refreshToken !== undefined) registerSecret(refreshToken);
  const type = body['token_type'];
  const scheme =
    typeof type === 'string' && type !== '' && type.toLowerCase() !== 'bearer' ? type : 'Bearer';
  const expiresIn = Number(body['expires_in']);
  let expiresAt = Number.POSITIVE_INFINITY;
  if (Number.isFinite(expiresIn) && expiresIn > 0) {
    const lifetimeMs = expiresIn * 1000;
    // A margin as long as the token's lifetime would make every request fetch a
    // new token: refresh at half the lifetime at the latest instead.
    expiresAt = endpoint.now() + lifetimeMs - Math.min(endpoint.margin, lifetimeMs / 2);
  }
  return { header: `${scheme} ${token}`, token, expiresAt, refreshToken };
}

/**
 * The caching middleware both grants share: one token request for concurrent
 * requests, the cached token until it is about to expire, and on `401` with
 * a cached token, one more try with a new token.
 */
function tokenMiddleware(
  fetchToken: () => Promise<CachedToken>,
  now: () => number,
): OAuth2Middleware {
  let cached: CachedToken | undefined;
  let pending: Promise<CachedToken> | undefined;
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
  const now = options.now ?? Date.now;
  const basic = basicCredentials(clientId, clientSecret);
  registerSecrets(clientSecret, basic);
  const endpoint: TokenEndpoint = {
    url: tokenUrl,
    client: options.client,
    timeout: options.timeout,
    basic: mode === 'basic' ? basic : undefined,
    margin: options.refreshMarginMs ?? 30_000,
    now,
    hint: 'Check clientId, clientSecret, scope and tokenUrl.',
  };

  return tokenMiddleware(() => {
    const form: Record<string, string> = { grant_type: 'client_credentials' };
    if (options.scope !== undefined) form['scope'] = scopeText(options.scope);
    Object.assign(form, options.params);
    if (mode === 'body') {
      form['client_id'] = clientId;
      form['client_secret'] = clientSecret;
    }
    return requestToken(endpoint, form);
  }, now);
}

function scopeText(scope: string | readonly string[]): string {
  return typeof scope === 'string' ? scope : scope.join(' ');
}

// ---------------------------------------------------------------------------
// Authorization code grant with PKCE (RFC 6749 §4.1, RFC 7636).
// ---------------------------------------------------------------------------

/**
 * A PKCE code verifier and its S256 challenge (RFC 7636).
 *
 * @example
 * ```ts
 * import type { PkcePair } from '@prismtest/api';
 *
 * const pair: PkcePair = { verifier: 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk', challenge: 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM', method: 'S256' };
 * ```
 */
export interface PkcePair {
  /** The secret the client keeps and sends with the token request: 43 to 128 unreserved characters. */
  readonly verifier: string;
  /** `BASE64URL(SHA-256(verifier))`, sent with the authorization request. */
  readonly challenge: string;
  /** Always `S256`; the `plain` method is not offered. */
  readonly method: 'S256';
}

const VERIFIER = /^[A-Za-z0-9\-._~]{43,128}$/;

/**
 * Makes a PKCE pair (RFC 7636): a random code verifier (32 random bytes,
 * 43 base64url characters) and its S256 challenge. Pass a verifier to get
 * its challenge. The verifier is registered as a secret.
 * {@link oauth2AuthorizationCode} calls it for every authorization; use it
 * directly when driving a flow by hand.
 *
 * @param verifier - An existing verifier: 43 to 128 characters of
 *   `A-Z a-z 0-9 - . _ ~`.
 * @returns The verifier, its challenge, and the method `S256`.
 * @throws TypeError When `verifier` is not a valid code verifier.
 *
 * @example
 * ```ts
 * import { pkce } from '@prismtest/api';
 *
 * const { verifier, challenge } = pkce();
 * pkce('dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk').challenge; // 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM'
 * ```
 */
export function pkce(verifier?: string): PkcePair {
  const v = verifier ?? randomBytes(32).toString('base64url');
  if (typeof v !== 'string' || !VERIFIER.test(v)) {
    throw new TypeError(
      'pkce() needs a code verifier of 43 to 128 characters from A-Z, a-z, 0-9, "-", ".", "_" and "~" (RFC 7636 §4.1).',
    );
  }
  registerSecret(v);
  return {
    verifier: v,
    challenge: createHash('sha256').update(v, 'ascii').digest('base64url'),
    method: 'S256',
  };
}

/**
 * What the authorization step of {@link oauth2AuthorizationCode} gets: the
 * URL to open in a browser (or to request directly against a test server),
 * the `state` sent with it, and the redirect URI the code will come back to.
 *
 * @example
 * ```ts
 * import type { OAuth2AuthorizationRequest } from '@prismtest/api';
 *
 * const show = (req: OAuth2AuthorizationRequest) => console.log(req.url.href);
 * ```
 */
export interface OAuth2AuthorizationRequest {
  /** The authorization URL with `response_type=code`, `client_id`, `redirect_uri`, `scope`, `state`, `code_challenge` and `code_challenge_method=S256`. */
  readonly url: URL;
  readonly state: string;
  readonly redirectUri: string;
}

/**
 * What the authorization step returns: the URL the authorization server
 * redirected to (`https://app.test/callback?code=…&state=…`, as a string or
 * `URL`, relative URLs resolved against `redirectUri`), or the `code` and
 * `state` read from it. `state` is required either way, so it is always
 * checked.
 */
export type OAuth2AuthorizationResult =
  | string
  | URL
  | { readonly code: string; readonly state: string };

/**
 * The step that needs a browser or a user: open `request.url`, let the user
 * (or a test) sign in and consent, and return where the authorization server
 * redirected to. Headless tests can request the URL with
 * `redirect: 'manual'` against a local fake server and return its
 * `location` header.
 *
 * @example
 * ```ts
 * import type { OAuth2Authorize } from '@prismtest/api';
 *
 * const headless: OAuth2Authorize = async ({ url }) => {
 *   const res = await api.get(url, { redirect: 'manual' });
 *   return res.header('location') ?? '';
 * };
 * ```
 */
export type OAuth2Authorize = (
  request: OAuth2AuthorizationRequest,
) => OAuth2AuthorizationResult | Promise<OAuth2AuthorizationResult>;

/**
 * Options of {@link oauth2AuthorizationCode}.
 *
 * @example
 * ```ts
 * import type { OAuth2AuthorizationCodeOptions } from '@prismtest/api';
 *
 * const opts: OAuth2AuthorizationCodeOptions = {
 *   authorizationUrl: 'https://auth.example.com/authorize',
 *   tokenUrl: 'https://auth.example.com/oauth/token',
 *   clientId: 'orders-spa',
 *   redirectUri: 'http://localhost:3000/callback',
 *   scope: ['openid', 'orders:read'],
 *   authorize: async ({ url }) => (await api.get(url, { redirect: 'manual' })).header('location') ?? '',
 * };
 * ```
 */
export interface OAuth2AuthorizationCodeOptions {
  /**
   * The authorization endpoint. Query parameters already on it are kept,
   * except those Prism sets (`state`, `client_id`, `code_challenge`, …), which
   * are replaced rather than sent twice.
   */
  readonly authorizationUrl: string | URL;
  /** The token endpoint. */
  readonly tokenUrl: string | URL;
  readonly clientId: string;
  /**
   * For a confidential client. Without it the client is public (PKCE alone
   * protects the code) and sends `client_id` in the token request.
   */
  readonly clientSecret?: string;
  /** Where the authorization server sends the browser back, registered for the client. */
  readonly redirectUri: string;
  /** Requested scopes, sent space-separated. */
  readonly scope?: string | readonly string[];
  /** Extra authorization request parameters, for example `{ audience, prompt: 'login' }`. They cannot replace the PKCE, state, client or redirect parameters. */
  readonly params?: Readonly<Record<string, string>>;
  /**
   * Extra form parameters for token requests (code exchange and refresh), for
   * example `{ audience }`. They cannot replace `grant_type`, `code`,
   * `redirect_uri`, `code_verifier`, `refresh_token`, `client_id` or
   * `client_secret` (such entries are ignored).
   */
  readonly tokenParams?: Readonly<Record<string, string>>;
  /** With `clientSecret`: `basic` (default) or `body`. See {@link OAuth2ClientCredentialsOptions.clientAuthentication}. */
  readonly clientAuthentication?: 'basic' | 'body';
  /** The browser or user step: authorization URL in, redirect URL (or code and state) out. */
  readonly authorize: OAuth2Authorize;
  /** See {@link OAuth2ClientCredentialsOptions.refreshMarginMs}. Default 30 000. */
  readonly refreshMarginMs?: number;
  /** The client used for token requests. Default: a new client per token request (closed afterwards). */
  readonly client?: HttpClient;
  /** Time limit of a token request in ms. Default 30 000. Ignored with `client`. */
  readonly timeout?: number;
  /** Clock in epoch ms, for tests. Default `Date.now`. */
  readonly now?: () => number;
}

/**
 * The middleware {@link oauth2AuthorizationCode} returns.
 *
 * @example
 * ```ts
 * const auth: OAuth2AuthorizationCodeMiddleware = oauth2AuthorizationCode(options);
 * auth.reset(); // the next request authorizes again, even with a refresh token
 * ```
 */
export interface OAuth2AuthorizationCodeMiddleware extends OAuth2Middleware {
  /**
   * Forgets the access token and the refresh token, so the next request runs
   * the authorization step again. `invalidate()` forgets only the access
   * token (the next request uses the refresh token, when there is one).
   */
  reset(): void;
}

function sameText(a: string, b: string): boolean {
  const x = Buffer.from(a, 'utf8');
  const y = Buffer.from(b, 'utf8');
  return x.length === y.length && timingSafeEqual(x, y);
}

/**
 * OAuth 2.0 authorization code grant with PKCE (RFC 6749 §4.1, RFC 7636;
 * API-2). The first request that needs a token builds the authorization URL
 * (S256 `code_challenge`, a random `state`), hands it to `authorize`, the
 * pluggable step that needs a browser or a user, checks the `state` that
 * comes back, and exchanges the `code` (with the `code_verifier`) at the
 * token endpoint. The token is then used like {@link oauth2ClientCredentials}
 * uses its own: cached until shortly before it expires, shared by concurrent
 * requests, sent once more with a new token after a `401`. A new token comes
 * from the refresh token when the server sent one (rotated refresh tokens
 * replace the old one); when the refresh is refused with `invalid_grant`,
 * the authorization step runs again.
 *
 * Errors are {@link OAuth2Error}: a URL from `authorize` that is not the
 * redirect to `redirectUri` (`error: 'no_redirect'`, typically a login or
 * consent page that was not completed), a `state` that does not match (a
 * forged or mixed-up redirect, `state_mismatch`), an `error` in the redirect (`access_denied`, with its
 * description), no `code`, a failing `authorize` callback, or a token error.
 * The code, the code verifier, the client secret, and the access and refresh
 * tokens are registered as secrets, so reports mask them; `code` and `state`
 * are not in any message, and `?code=` is masked in logged URLs.
 *
 * @param options - Endpoints, client, redirect URI, scope and the authorization step.
 * @returns Middleware with `getToken()`, `invalidate()` and `reset()`.
 * @throws TypeError When a required option is missing or invalid.
 *
 * @example
 * ```ts
 * import { createHttpClient, oauth2AuthorizationCode } from '@prismtest/api';
 *
 * // Headless, against a test authorization server that signs in without a page.
 * const idp = createHttpClient();
 * const api = createHttpClient({
 *   baseURL: 'http://localhost:3000/api',
 *   middleware: [
 *     oauth2AuthorizationCode({
 *       authorizationUrl: 'http://localhost:9000/authorize',
 *       tokenUrl: 'http://localhost:9000/token',
 *       clientId: 'orders-spa',
 *       redirectUri: 'http://localhost:3000/callback',
 *       scope: 'orders:read',
 *       authorize: async ({ url }) => (await idp.get(url, { redirect: 'manual' })).header('location') ?? '',
 *     }),
 *   ],
 * });
 * ```
 */
export function oauth2AuthorizationCode(
  options: OAuth2AuthorizationCodeOptions,
): OAuth2AuthorizationCodeMiddleware {
  const { clientId, clientSecret, redirectUri, authorize } = options;
  if (typeof clientId !== 'string' || clientId === '') {
    throw new TypeError('oauth2AuthorizationCode() needs a non-empty clientId.');
  }
  if (clientSecret !== undefined && (typeof clientSecret !== 'string' || clientSecret === '')) {
    throw new TypeError(
      'oauth2AuthorizationCode() option clientSecret must be a non-empty string when given (leave it out for a public client). Check that the environment variable or secret it reads is set.',
    );
  }
  if (typeof redirectUri !== 'string' || !URL.canParse(redirectUri)) {
    throw new TypeError('oauth2AuthorizationCode() needs redirectUri as an absolute URL.');
  }
  if (typeof authorize !== 'function') {
    throw new TypeError(
      'oauth2AuthorizationCode() needs an authorize function: it gets the authorization URL and returns the redirect URL with the code.',
    );
  }
  const mode = options.clientAuthentication ?? 'basic';
  if (mode !== 'basic' && mode !== 'body') {
    throw new TypeError(
      "oauth2AuthorizationCode() option clientAuthentication must be 'basic' or 'body'.",
    );
  }
  const authorizationUrl = new URL(options.authorizationUrl);
  const now = options.now ?? Date.now;
  let basic: string | undefined;
  if (clientSecret !== undefined) {
    basic = basicCredentials(clientId, clientSecret);
    registerSecrets(clientSecret, basic);
  }
  const endpoint: TokenEndpoint = {
    url: new URL(options.tokenUrl),
    client: options.client,
    timeout: options.timeout,
    basic: clientSecret !== undefined && mode === 'basic' ? basic : undefined,
    margin: options.refreshMarginMs ?? 30_000,
    now,
    hint: 'Check clientId, clientSecret, redirectUri and tokenUrl.',
  };

  // `tokenParams` cannot replace the grant's own or the client's parameters.
  const reserved = new Set([
    'grant_type',
    'code',
    'redirect_uri',
    'code_verifier',
    'refresh_token',
    'client_id',
    'client_secret',
  ]);
  const tokenExtras = Object.fromEntries(
    Object.entries(options.tokenParams ?? {}).filter(([k]) => !reserved.has(k)),
  );

  /** Client identification for a token request (RFC 6749 §2.3, §3.2.1). */
  function clientFields(form: Record<string, string>): Record<string, string> {
    if (clientSecret === undefined) form['client_id'] = clientId;
    else if (mode === 'body') {
      form['client_id'] = clientId;
      form['client_secret'] = clientSecret;
    }
    return form;
  }

  async function authorizeAndExchange(): Promise<CachedToken> {
    const pair = pkce();
    const state = randomBytes(24).toString('base64url');
    const url = new URL(authorizationUrl.href);
    const fixed: Record<string, string> = {
      response_type: 'code',
      client_id: clientId,
      redirect_uri: redirectUri,
      ...(options.scope === undefined ? {} : { scope: scopeText(options.scope) }),
      state,
      code_challenge: pair.challenge,
      code_challenge_method: pair.method,
    };
    const extra = Object.fromEntries(
      Object.entries(options.params ?? {}).filter(([k]) => !(k in fixed)),
    );
    // One copy of each: a `state` or `client_id` already on the endpoint URL is replaced.
    for (const key of Object.keys(fixed)) url.searchParams.delete(key);
    appendQuery(url, { ...extra, ...fixed });

    let result: OAuth2AuthorizationResult;
    try {
      result = await authorize({ url, state, redirectUri });
    } catch (error) {
      throw new OAuth2Error(
        `The OAuth 2.0 authorization step (the authorize option) failed: ${error instanceof Error ? error.message : String(error)}`,
        { cause: error },
      );
    }
    let fields: { get(name: string): string | null };
    if (typeof result === 'string' || result instanceof URL) {
      let redirect: URL;
      try {
        redirect = new URL(result, redirectUri);
      } catch (error) {
        throw new OAuth2Error(
          'The OAuth 2.0 authorization step returned something that is not a URL. It must return the URL the authorization server redirected to, or { code, state }.',
          { cause: error },
        );
      }
      const where = (u: URL): string => `${u.protocol}//${u.host}${u.pathname}`;
      const params = redirect.searchParams;
      const answered = params.has('code') || params.has('state') || params.has('error');
      if (where(redirect) !== where(new URL(redirectUri)) || !answered) {
        // Most likely the step stopped at a login or consent page: say so, not "forged".
        throw new OAuth2Error(
          `The OAuth 2.0 authorization step did not return the redirect to ${maskUrl(redirectUri)}: it returned ${maskUrl(redirect)}${answered ? '' : ' without code, state or error'}. ` +
            'Check that authorize follows the authorization server until it redirects to redirectUri (a login or consent page must be completed first).',
          { error: 'no_redirect' },
        );
      }
      fields = params;
    } else if (typeof result === 'object' && result !== null) {
      const { code, state: back } = result;
      fields = {
        get: (name) =>
          name === 'code' && typeof code === 'string'
            ? code
            : name === 'state' && typeof back === 'string'
              ? back
              : null,
      };
    } else {
      throw new OAuth2Error(
        `The OAuth 2.0 authorization step returned ${String(result)}. It must return the URL the authorization server redirected to, or { code, state }.`,
      );
    }

    const code = fields.get('code');
    if (code !== null && code !== '') registerSecret(code);
    const returned = fields.get('state');
    if (returned !== null && !sameText(returned, state)) {
      throw new OAuth2Error(
        'The OAuth 2.0 authorization response has a different state than the request (a forged or mixed-up redirect), so its code was not used.',
        { error: 'state_mismatch' },
      );
    }
    const error = oauthFields(fields);
    if (error.error !== undefined) {
      throw new OAuth2Error(
        `The OAuth 2.0 authorization server refused the authorization: ${error.error}${error.description === undefined ? '' : ` (${error.description})`}.`,
        error,
      );
    }
    if (returned === null) {
      throw new OAuth2Error(
        'The OAuth 2.0 authorization response has no state, so it cannot be told from a forged redirect; its code was not used.',
        { error: 'state_mismatch' },
      );
    }
    if (code === null || code === '') {
      throw new OAuth2Error(
        'The OAuth 2.0 authorization response has no code. Check that authorize returns the URL the server redirected to.',
      );
    }
    return requestToken(
      endpoint,
      clientFields({
        ...tokenExtras,
        grant_type: 'authorization_code',
        code,
        redirect_uri: redirectUri,
        code_verifier: pair.verifier,
      }),
    );
  }

  let refreshToken: string | undefined;
  // Bumped by reset(): a token request started before it must not keep its refresh token.
  let epoch = 0;
  // The refresh request in flight. `invalidate()` during it must not send the same
  // refresh token again: a server that detects reuse would revoke the whole family.
  let refreshing: { readonly token: string; readonly request: Promise<CachedToken> } | undefined;

  function refreshWith(token: string): Promise<CachedToken> {
    if (refreshing?.token === token) return refreshing.request;
    const request = requestToken(
      endpoint,
      clientFields({ ...tokenExtras, grant_type: 'refresh_token', refresh_token: token }),
    );
    const entry = { token, request };
    refreshing = entry;
    const done = (): void => {
      if (refreshing === entry) refreshing = undefined;
    };
    request.then(done, done);
    return request;
  }

  async function fetchToken(): Promise<CachedToken> {
    const started = epoch;
    const refresh = refreshToken;
    let entry: CachedToken | undefined;
    // The refresh token that worked, kept when the server does not rotate it.
    let kept: string | undefined;
    if (refresh !== undefined) {
      try {
        entry = await refreshWith(refresh);
        kept = refresh;
      } catch (error) {
        if (!(error instanceof OAuth2Error && error.error === 'invalid_grant')) throw error;
        // Expired or revoked: authorize again.
        if (refreshToken === refresh) refreshToken = undefined;
      }
    }
    entry ??= await authorizeAndExchange();
    if (epoch === started) refreshToken = entry.refreshToken ?? kept;
    return entry;
  }

  const middleware = tokenMiddleware(fetchToken, now);
  return Object.assign(middleware, {
    reset: () => {
      epoch++;
      refreshToken = undefined;
      middleware.invalidate();
    },
  });
}
