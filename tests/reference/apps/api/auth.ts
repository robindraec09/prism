/**
 * Authentication of the reference API server (P1-47): a cookie session, HTTP Basic, a static
 * bearer token, an API key, and a small OAuth 2.0 authorization server (client credentials,
 * authorization code with PKCE S256, refresh tokens with rotation). Node built-ins only.
 *
 * Everything here is test data for a local server; none of it is a real secret.
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';

import { header, parseCookies, sendJson } from './http-utils.ts';

/** Credentials the server accepts. Every field can be replaced when starting the server. */
export interface ReferenceCredentials {
  /** The one user: cookie login, HTTP Basic and the OAuth resource owner. */
  user: { username: string; password: string };
  /** A static token accepted by `GET /auth/bearer` and `GET /me`. */
  bearerToken: string;
  /** The key accepted by `GET /auth/api-key` (`x-api-key` header or `api_key` query). */
  apiKey: string;
  /** A confidential OAuth client: client credentials and authorization code. */
  confidentialClient: { id: string; secret: string };
  /** A public OAuth client (no secret): authorization code with PKCE only. */
  publicClient: { id: string };
}

/** The default credentials (fixed, so a web page, an app or a CLI user can use them too). */
export const DEFAULT_CREDENTIALS: Readonly<ReferenceCredentials> = Object.freeze({
  user: Object.freeze({ username: 'ada', password: 'reference-password' }),
  bearerToken: 'reference-static-token',
  apiKey: 'reference-api-key',
  confidentialClient: Object.freeze({
    id: 'reference-confidential',
    secret: 'reference-client-secret',
  }),
  publicClient: Object.freeze({ id: 'reference-public' }),
});

/** Scopes the authorization server knows. The default scope is `orders:read`. */
export const SCOPES = ['orders:read', 'orders:write', 'profile'] as const;

/** Name of the session cookie set by `POST /login`. */
export const SESSION_COOKIE = 'sid';

/** Lifetime of an authorization code. */
const CODE_LIFETIME_MS = 60_000;

/** Who a request is authenticated as. */
export interface Principal {
  username: string;
  /** How the request authenticated. */
  via: 'session' | 'basic' | 'bearer' | 'oauth' | 'api-key';
  /** OAuth client, for `via: 'oauth'`. */
  clientId?: string;
  /** Granted scopes, for `via: 'oauth'`. */
  scope?: string;
}

interface AccessToken {
  subject: string;
  clientId: string;
  scope: string;
  expiresAt: number;
  /** The code or refresh-token family the token came from (revoked together). */
  family: string | undefined;
}

interface AuthorizationCode {
  clientId: string;
  redirectUri: string;
  challenge: string;
  scope: string;
  expiresAt: number;
  used: boolean;
  family: string;
}

interface RefreshToken {
  clientId: string;
  scope: string;
  subject: string;
  family: string;
}

/** Options of {@link AuthServer}. */
export interface AuthOptions {
  credentials: ReferenceCredentials;
  /** Access-token lifetime in seconds. */
  tokenLifetimeSeconds: number;
  now: () => number;
}

function randomToken(bytes = 24): string {
  return randomBytes(bytes).toString('base64url');
}

/** Compares secrets in constant time (hashes first, so lengths do not leak). */
export function safeEqual(a: string, b: string): boolean {
  const ha = createHash('sha256').update(a).digest();
  const hb = createHash('sha256').update(b).digest();
  return timingSafeEqual(ha, hb);
}

/** S256 code challenge of a PKCE verifier (RFC 7636 §4.2). */
export function s256(verifier: string): string {
  return createHash('sha256').update(verifier, 'ascii').digest('base64url');
}

const VERIFIER = /^[A-Za-z0-9\-._~]{43,128}$/;

/** Reads `user:password` from an HTTP Basic header. */
export function parseBasic(value: string | undefined): [string, string] | undefined {
  const match = /^Basic\s+([A-Za-z0-9+/=]+)\s*$/i.exec(value ?? '');
  if (match?.[1] === undefined) return undefined;
  const decoded = Buffer.from(match[1], 'base64').toString('utf8');
  const colon = decoded.indexOf(':');
  if (colon === -1) return undefined;
  return [decoded.slice(0, colon), decoded.slice(colon + 1)];
}

function parseBearer(value: string | undefined): string | undefined {
  return /^Bearer\s+([A-Za-z0-9\-._~+/]+=*)\s*$/i.exec(value ?? '')?.[1];
}

/** RFC 6749 §2.3.1: client id and secret are form-encoded before Basic encoding. */
function formDecode(value: string): string {
  try {
    return decodeURIComponent(value.replace(/\+/g, ' '));
  } catch {
    return value;
  }
}

/** Loopback hosts, plus the Android emulator's alias for the host's loopback. */
const REDIRECT_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '10.0.2.2']);

/**
 * Redirect URIs every client may use: `http(s)` on a loopback host (any port and path, RFC
 * 8252 §7.3), `10.0.2.2` for the Android emulator, and the private-use scheme
 * `com.prismtest.reference:` (RFC 8252 §7.1) for apps.
 */
export function isAllowedRedirectUri(value: string): boolean {
  if (!URL.canParse(value)) return false;
  const url = new URL(value);
  if (url.hash !== '') return false;
  if (url.protocol === 'com.prismtest.reference:') return true;
  return (
    (url.protocol === 'http:' || url.protocol === 'https:') && REDIRECT_HOSTS.has(url.hostname)
  );
}

/** An OAuth error answer (RFC 6749 §5.2). */
interface OAuthFailure {
  status: number;
  error: string;
  description: string;
  basicChallenge?: boolean;
}

function oauthError(res: ServerResponse, failure: OAuthFailure): void {
  const headers: Record<string, string> = { 'cache-control': 'no-store', pragma: 'no-cache' };
  if (failure.basicChallenge === true) {
    headers['www-authenticate'] = 'Basic realm="prism-reference"';
  }
  sendJson(
    res,
    failure.status,
    { error: failure.error, error_description: failure.description },
    headers,
  );
}

/** Sessions, tokens and codes of one server. */
export class AuthServer {
  readonly credentials: ReferenceCredentials;
  readonly #lifetime: number;
  readonly #now: () => number;
  #sessions = new Map<string, string>();
  #accessTokens = new Map<string, AccessToken>();
  #codes = new Map<string, AuthorizationCode>();
  #refreshTokens = new Map<string, RefreshToken>();
  #usedRefreshTokens = new Map<string, string>();

  constructor(options: AuthOptions) {
    this.credentials = options.credentials;
    this.#lifetime = options.tokenLifetimeSeconds;
    this.#now = options.now;
  }

  /** Forgets every session, token and code. */
  reset(): void {
    this.#sessions.clear();
    this.#accessTokens.clear();
    this.#codes.clear();
    this.#refreshTokens.clear();
    this.#usedRefreshTokens.clear();
  }

  /** Checks the user's password. */
  checkPassword(username: unknown, password: unknown): boolean {
    const { user } = this.credentials;
    return (
      typeof username === 'string' &&
      typeof password === 'string' &&
      safeEqual(username, user.username) &&
      safeEqual(password, user.password)
    );
  }

  /** Starts a session and returns its id. */
  createSession(username: string): string {
    const sid = randomToken();
    this.#sessions.set(sid, username);
    return sid;
  }

  /** Ends the request's session, if any. */
  endSession(req: IncomingMessage): void {
    const sid = parseCookies(header(req, 'cookie')).get(SESSION_COOKIE);
    if (sid !== undefined) this.#sessions.delete(sid);
  }

  /** The user of the request's session cookie. */
  session(req: IncomingMessage): Principal | undefined {
    const sid = parseCookies(header(req, 'cookie')).get(SESSION_COOKIE);
    const username = sid === undefined ? undefined : this.#sessions.get(sid);
    return username === undefined ? undefined : { username, via: 'session' };
  }

  /** The user of an HTTP Basic `authorization` header. */
  basic(req: IncomingMessage): Principal | undefined {
    const pair = parseBasic(header(req, 'authorization'));
    if (pair === undefined || !this.checkPassword(pair[0], pair[1])) return undefined;
    return { username: pair[0], via: 'basic' };
  }

  /** The principal of a bearer token: the static token or an OAuth access token. */
  bearer(req: IncomingMessage): Principal | undefined {
    const value = parseBearer(header(req, 'authorization'));
    if (value === undefined) return undefined;
    if (safeEqual(value, this.credentials.bearerToken)) {
      return { username: this.credentials.user.username, via: 'bearer' };
    }
    const access = this.#accessTokens.get(value);
    if (access === undefined) return undefined;
    if (access.expiresAt <= this.#now()) {
      this.#accessTokens.delete(value);
      return undefined;
    }
    return {
      username: access.subject,
      via: 'oauth',
      clientId: access.clientId,
      scope: access.scope,
    };
  }

  /** The principal of an API key in `x-api-key` or the `api_key` query parameter. */
  apiKey(req: IncomingMessage, url: URL): Principal | undefined {
    const key = header(req, 'x-api-key') ?? url.searchParams.get('api_key') ?? undefined;
    if (key === undefined || !safeEqual(key, this.credentials.apiKey)) return undefined;
    return { username: this.credentials.user.username, via: 'api-key' };
  }

  #clientExists(id: string): boolean {
    return id === this.credentials.confidentialClient.id || id === this.credentials.publicClient.id;
  }

  #scope(requested: string | null, fallback: string): string | undefined {
    if (requested === null || requested.trim() === '') return fallback;
    const scopes = requested.trim().split(/\s+/);
    if (!scopes.every((s) => (SCOPES as readonly string[]).includes(s))) return undefined;
    return [...new Set(scopes)].join(' ');
  }

  /** `GET /oauth/authorize`: auto-approves for the user and redirects with a code. */
  authorize(url: URL, res: ServerResponse): void {
    const q = url.searchParams;
    const clientId = q.get('client_id') ?? '';
    const redirectUri = q.get('redirect_uri') ?? '';
    // RFC 6749 §4.1.2.1: with a bad client or redirect URI, never redirect.
    if (!this.#clientExists(clientId)) {
      oauthError(res, { status: 400, error: 'invalid_client', description: 'Unknown client_id.' });
      return;
    }
    if (!isAllowedRedirectUri(redirectUri)) {
      oauthError(res, {
        status: 400,
        error: 'invalid_request',
        description:
          'redirect_uri must be http(s) on 127.0.0.1, localhost, [::1] or 10.0.2.2, or use the com.prismtest.reference: scheme.',
      });
      return;
    }
    const back = new URL(redirectUri);
    const state = q.get('state');
    const fail = (error: string, description: string): void => {
      back.searchParams.set('error', error);
      back.searchParams.set('error_description', description);
      if (state !== null) back.searchParams.set('state', state);
      res.writeHead(302, { location: back.href, 'cache-control': 'no-store' });
      res.end();
    };
    if (q.get('response_type') !== 'code') {
      fail('unsupported_response_type', 'Only response_type=code is supported.');
      return;
    }
    const challenge = q.get('code_challenge');
    if (challenge === null || !/^[A-Za-z0-9\-_]{43}$/.test(challenge)) {
      fail('invalid_request', 'PKCE is required: send an S256 code_challenge.');
      return;
    }
    if (q.get('code_challenge_method') !== 'S256') {
      fail('invalid_request', 'Only code_challenge_method=S256 is supported.');
      return;
    }
    const scope = this.#scope(q.get('scope'), 'orders:read');
    if (scope === undefined) {
      fail('invalid_scope', `Known scopes: ${SCOPES.join(', ')}.`);
      return;
    }
    if (q.get('consent') === 'deny') {
      fail('access_denied', 'The user denied the request.');
      return;
    }
    const code = randomToken();
    this.#codes.set(code, {
      clientId,
      redirectUri,
      challenge,
      scope,
      expiresAt: this.#now() + CODE_LIFETIME_MS,
      used: false,
      family: randomToken(9),
    });
    back.searchParams.set('code', code);
    if (state !== null) back.searchParams.set('state', state);
    res.writeHead(302, { location: back.href, 'cache-control': 'no-store' });
    res.end();
  }

  /**
   * Authenticates the client of a token request: HTTP Basic, or `client_id` (plus
   * `client_secret` for the confidential client) in the body.
   */
  #client(req: IncomingMessage, form: URLSearchParams): { id: string } | OAuthFailure {
    const { confidentialClient, publicClient } = this.credentials;
    const basic = header(req, 'authorization');
    if (basic !== undefined && /^Basic\s/i.test(basic)) {
      const pair = parseBasic(basic);
      const id = pair === undefined ? '' : formDecode(pair[0]);
      const secret = pair === undefined ? '' : formDecode(pair[1]);
      if (form.has('client_secret')) {
        return {
          status: 400,
          error: 'invalid_request',
          description: 'Use one client authentication method, not Basic and client_secret.',
        };
      }
      if (safeEqual(id, confidentialClient.id) && safeEqual(secret, confidentialClient.secret)) {
        return { id };
      }
      return {
        status: 401,
        error: 'invalid_client',
        description: 'Client authentication failed.',
        basicChallenge: true,
      };
    }
    const id = form.get('client_id') ?? '';
    const secret = form.get('client_secret');
    if (secret !== null) {
      if (safeEqual(id, confidentialClient.id) && safeEqual(secret, confidentialClient.secret)) {
        return { id };
      }
      return { status: 401, error: 'invalid_client', description: 'Client authentication failed.' };
    }
    if (id === publicClient.id) return { id };
    return {
      status: 401,
      error: 'invalid_client',
      description:
        id === confidentialClient.id
          ? 'This client is confidential: authenticate with HTTP Basic or client_secret.'
          : 'Unknown client.',
    };
  }

  #issue(
    clientId: string,
    subject: string,
    scope: string,
    family: string | undefined,
    withRefresh: boolean,
  ): Record<string, unknown> {
    const accessToken = randomToken();
    this.#accessTokens.set(accessToken, {
      subject,
      clientId,
      scope,
      expiresAt: this.#now() + this.#lifetime * 1000,
      family,
    });
    const out: Record<string, unknown> = {
      access_token: accessToken,
      token_type: 'Bearer',
      expires_in: this.#lifetime,
      scope,
    };
    if (withRefresh && family !== undefined) {
      const refresh = randomToken();
      this.#refreshTokens.set(refresh, { clientId, scope, subject, family });
      out.refresh_token = refresh;
    }
    return out;
  }

  /** Revokes every access and refresh token of a code or refresh-token family. */
  #revokeFamily(family: string): void {
    for (const [key, value] of this.#accessTokens) {
      if (value.family === family) this.#accessTokens.delete(key);
    }
    for (const [key, value] of this.#refreshTokens) {
      if (value.family === family) this.#refreshTokens.delete(key);
    }
  }

  /** `POST /oauth/token` with an `application/x-www-form-urlencoded` body. */
  token(req: IncomingMessage, form: URLSearchParams, res: ServerResponse): void {
    const client = this.#client(req, form);
    if ('error' in client) {
      oauthError(res, client);
      return;
    }
    const grant = form.get('grant_type');
    const send = (body: Record<string, unknown>): void => {
      sendJson(res, 200, body, { 'cache-control': 'no-store', pragma: 'no-cache' });
    };
    const invalidGrant = (description: string): void => {
      oauthError(res, { status: 400, error: 'invalid_grant', description });
    };

    if (grant === 'client_credentials') {
      if (client.id !== this.credentials.confidentialClient.id) {
        oauthError(res, {
          status: 400,
          error: 'unauthorized_client',
          description: 'A public client cannot use client_credentials.',
        });
        return;
      }
      const scope = this.#scope(form.get('scope'), 'orders:read');
      if (scope === undefined) {
        oauthError(res, {
          status: 400,
          error: 'invalid_scope',
          description: `Known scopes: ${SCOPES.join(', ')}.`,
        });
        return;
      }
      send(this.#issue(client.id, client.id, scope, undefined, false));
      return;
    }

    if (grant === 'authorization_code') {
      const code = this.#codes.get(form.get('code') ?? '');
      if (code === undefined || code.expiresAt <= this.#now()) {
        invalidGrant('The code is unknown or expired.');
        return;
      }
      if (code.used) {
        // RFC 6749 §4.1.2: a code used twice revokes what it issued.
        this.#revokeFamily(code.family);
        invalidGrant('The code was already used; its tokens are revoked.');
        return;
      }
      code.used = true;
      if (code.clientId !== client.id) {
        invalidGrant('The code was issued to another client.');
        return;
      }
      if (form.get('redirect_uri') !== code.redirectUri) {
        invalidGrant('redirect_uri does not match the authorization request.');
        return;
      }
      const verifier = form.get('code_verifier') ?? '';
      if (!VERIFIER.test(verifier) || !safeEqual(s256(verifier), code.challenge)) {
        invalidGrant('code_verifier does not match the code_challenge.');
        return;
      }
      send(this.#issue(client.id, this.credentials.user.username, code.scope, code.family, true));
      return;
    }

    if (grant === 'refresh_token') {
      const value = form.get('refresh_token') ?? '';
      const refresh = this.#refreshTokens.get(value);
      if (refresh === undefined) {
        const family = this.#usedRefreshTokens.get(value);
        // Reuse of a rotated refresh token (RFC 9700 §4.14.2): revoke the whole family.
        if (family !== undefined) this.#revokeFamily(family);
        invalidGrant('The refresh token is unknown, rotated or revoked.');
        return;
      }
      if (refresh.clientId !== client.id) {
        invalidGrant('The refresh token was issued to another client.');
        return;
      }
      this.#refreshTokens.delete(value);
      this.#usedRefreshTokens.set(value, refresh.family);
      send(this.#issue(client.id, refresh.subject, refresh.scope, refresh.family, true));
      return;
    }

    oauthError(res, {
      status: 400,
      error: 'unsupported_grant_type',
      description: 'Supported: client_credentials, authorization_code, refresh_token.',
    });
  }
}
