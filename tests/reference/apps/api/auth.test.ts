import {
  apiKeyAuth,
  basicAuth,
  bearerAuth,
  createHttpClient,
  oauth2AuthorizationCode,
  oauth2ClientCredentials,
  pkce,
  type HttpClient,
  type OAuth2Authorize,
} from '@prismtest/api';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { isAllowedRedirectUri, parseBasic, s256 } from './auth.ts';
import { startReferenceApi, type ReferenceApiServer } from './server.ts';

let server: ReferenceApiServer;
let raw: HttpClient;
let clock = Date.UTC(2026, 11, 30);
const REDIRECT = 'http://127.0.0.1:1/callback';

beforeEach(async () => {
  clock = Date.UTC(2026, 11, 30);
  server = await startReferenceApi({ now: () => clock, tokenLifetimeSeconds: 600 });
  raw = createHttpClient({ baseURL: server.url });
});

afterEach(async () => {
  await raw.close();
  await server.close();
});

/** The headless authorization step: follow the authorize URL once and return the redirect. */
const headless: OAuth2Authorize = async ({ url }) => {
  const res = await raw.get(url, { redirect: 'manual' });
  return res.header('location') ?? '';
};

describe('helpers', () => {
  it('computes S256 challenges as RFC 7636 appendix B', () => {
    expect(s256('dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk')).toBe(
      'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM',
    );
  });

  it('allows loopback, 10.0.2.2 and the app scheme as redirect URIs, nothing else', () => {
    for (const ok of [
      'http://127.0.0.1:4000/cb',
      'http://localhost/cb',
      'http://[::1]:1/x',
      'http://10.0.2.2:9/cb',
      'com.prismtest.reference:/cb',
    ]) {
      expect(isAllowedRedirectUri(ok)).toBe(true);
    }
    for (const bad of [
      'https://evil.example/cb',
      'http://127.0.0.1/cb#frag',
      'javascript:alert(1)',
      'nope',
    ]) {
      expect(isAllowedRedirectUri(bad)).toBe(false);
    }
  });

  it('parses Basic credentials', () => {
    expect(parseBasic(`Basic ${Buffer.from('a:b:c').toString('base64')}`)).toEqual(['a', 'b:c']);
    expect(parseBasic('Bearer x')).toBeUndefined();
  });
});

describe('simple schemes', () => {
  it('accepts HTTP Basic, the static bearer token and the API key; refuses the rest with 401', async () => {
    const { user, bearerToken, apiKey } = server.credentials;
    const basic = raw.extend({ middleware: [basicAuth(user.username, user.password)] });
    expect((await basic.get('/auth/basic')).json()).toEqual({ username: 'ada', via: 'basic' });
    const wrongBasic = await raw
      .extend({ middleware: [basicAuth('ada', 'wrong')] })
      .get('/auth/basic');
    expect(wrongBasic.status).toBe(401);
    expect(wrongBasic.header('www-authenticate')).toBe(
      'Basic realm="prism-reference", charset="UTF-8"',
    );

    expect(
      (await raw.extend({ middleware: [bearerAuth(bearerToken)] }).get('/auth/bearer')).json(),
    ).toEqual({
      username: 'ada',
      via: 'bearer',
    });
    const badBearer = await raw.extend({ middleware: [bearerAuth('nope')] }).get('/auth/bearer');
    expect(badBearer.status).toBe(401);
    expect(badBearer.header('www-authenticate')).toContain('error="invalid_token"');

    expect(
      (await raw.extend({ middleware: [apiKeyAuth(apiKey)] }).get('/auth/api-key')).status,
    ).toBe(200);
    expect(
      (
        await raw
          .extend({ middleware: [apiKeyAuth(apiKey, { query: 'api_key' })] })
          .get('/auth/api-key')
      ).status,
    ).toBe(200);
    expect(
      (await raw.extend({ middleware: [apiKeyAuth('nope')] }).get('/auth/api-key')).status,
    ).toBe(401);
  });

  it('takes other credentials when started with them', async () => {
    const other = await startReferenceApi({ credentials: { apiKey: 'other-key' } });
    const client = createHttpClient({ baseURL: other.url, middleware: [apiKeyAuth('other-key')] });
    try {
      expect((await client.get('/auth/api-key')).status).toBe(200);
      expect(other.credentials.user.username).toBe('ada');
    } finally {
      await client.close();
      await other.close();
    }
  });
});

describe('OAuth 2.0 client credentials', () => {
  it('issues a token to the confidential client with Basic or body authentication', async () => {
    const { id, secret } = server.credentials.confidentialClient;
    for (const clientAuthentication of ['basic', 'body'] as const) {
      const api = raw.extend({
        middleware: [
          oauth2ClientCredentials({
            tokenUrl: `${server.url}/oauth/token`,
            clientId: id,
            clientSecret: secret,
            scope: 'orders:read orders:write',
            clientAuthentication,
          }),
        ],
      });
      expect((await api.get('/auth/bearer')).json()).toEqual({
        username: id,
        via: 'oauth',
        clientId: id,
        scope: 'orders:read orders:write',
      });
    }
  });

  it('answers RFC 6749 errors', async () => {
    const { id } = server.credentials.confidentialClient;
    const basic = (secret: string): string =>
      `Basic ${Buffer.from(`${id}:${secret}`).toString('base64')}`;
    const wrong = await raw.post('/oauth/token', {
      form: { grant_type: 'client_credentials' },
      headers: { authorization: basic('wrong') },
    });
    expect(wrong.status).toBe(401);
    expect(wrong.json()).toEqual({
      error: 'invalid_client',
      error_description: 'Client authentication failed.',
    });
    expect(wrong.header('www-authenticate')).toBe('Basic realm="prism-reference"');
    expect(wrong.header('cache-control')).toBe('no-store');
    const ok = basic(server.credentials.confidentialClient.secret);
    const scope = await raw.post('/oauth/token', {
      form: { grant_type: 'client_credentials', scope: 'admin' },
      headers: { authorization: ok },
    });
    expect(scope.json()).toMatchObject({ error: 'invalid_scope' });
    const grant = await raw.post('/oauth/token', {
      form: { grant_type: 'password' },
      headers: { authorization: ok },
    });
    expect(grant.json()).toMatchObject({ error: 'unsupported_grant_type' });
    const pub = await raw.post('/oauth/token', {
      form: { grant_type: 'client_credentials', client_id: server.credentials.publicClient.id },
    });
    expect(pub.json()).toMatchObject({ error: 'unauthorized_client' });
    expect(
      (await raw.post('/oauth/token', { json: { grant_type: 'client_credentials' } })).status,
    ).toBe(400);
  });

  it('expires tokens after their lifetime', async () => {
    const { id, secret } = server.credentials.confidentialClient;
    const token = await raw
      .post('/oauth/token', {
        form: { grant_type: 'client_credentials', client_id: id, client_secret: secret },
      })
      .json<{
        access_token: string;
        expires_in: number;
      }>();
    expect(token.expires_in).toBe(600);
    const call = (): Promise<number> =>
      raw
        .get('/auth/bearer', { headers: { authorization: `Bearer ${token.access_token}` } })
        .then((r) => r.status);
    expect(await call()).toBe(200);
    clock += 600_000;
    expect(await call()).toBe(401);
  });
});

describe('OAuth 2.0 authorization code with PKCE', () => {
  it('runs the whole flow for the public client with Prism’s middleware', async () => {
    const auth = oauth2AuthorizationCode({
      authorizationUrl: `${server.url}/oauth/authorize`,
      tokenUrl: `${server.url}/oauth/token`,
      clientId: server.credentials.publicClient.id,
      redirectUri: REDIRECT,
      scope: 'profile',
      authorize: headless,
    });
    const api = raw.extend({ middleware: [auth] });
    expect((await api.get('/me')).json()).toEqual({ username: 'ada', via: 'oauth' });
    expect((await api.get('/auth/bearer')).json()).toMatchObject({
      clientId: 'reference-public',
      scope: 'profile',
    });
  });

  it('runs the flow for the confidential client and refreshes with rotation', async () => {
    const { id, secret } = server.credentials.confidentialClient;
    const auth = oauth2AuthorizationCode({
      authorizationUrl: `${server.url}/oauth/authorize`,
      tokenUrl: `${server.url}/oauth/token`,
      clientId: id,
      clientSecret: secret,
      redirectUri: REDIRECT,
      authorize: headless,
      now: () => clock,
    });
    const api = raw.extend({ middleware: [auth] });
    expect((await api.get('/auth/bearer')).status).toBe(200);
    clock += 600_000; // the token expired; the middleware refreshes before sending
    expect((await api.get('/auth/bearer')).status).toBe(200);
  });

  it('checks the verifier, the redirect URI, the client and single use of codes', async () => {
    const pair = pkce();
    const clientId = server.credentials.publicClient.id;
    const authorize = async (challenge: string): Promise<string> => {
      const res = await raw.get('/oauth/authorize', {
        redirect: 'manual',
        query: {
          response_type: 'code',
          client_id: clientId,
          redirect_uri: REDIRECT,
          state: 's1',
          code_challenge: challenge,
          code_challenge_method: 'S256',
        },
      });
      const location = new URL(res.header('location') ?? '');
      expect(location.searchParams.get('state')).toBe('s1');
      return location.searchParams.get('code') ?? '';
    };
    const exchange = (code: string, extra: Record<string, string> = {}) =>
      raw.post('/oauth/token', {
        form: {
          grant_type: 'authorization_code',
          code,
          redirect_uri: REDIRECT,
          code_verifier: pair.verifier,
          client_id: clientId,
          ...extra,
        },
      });

    const wrongVerifier = await exchange(await authorize(pair.challenge), {
      code_verifier: pkce().verifier,
    });
    expect(wrongVerifier.json()).toMatchObject({
      error: 'invalid_grant',
      error_description: 'code_verifier does not match the code_challenge.',
    });

    const wrongRedirect = await exchange(await authorize(pair.challenge), {
      redirect_uri: 'http://127.0.0.1:2/other',
    });
    expect(wrongRedirect.json()).toMatchObject({ error: 'invalid_grant' });

    const code = await authorize(pair.challenge);
    const first = await exchange(code);
    expect(first.status).toBe(200);
    const tokens = first.json<{ access_token: string; refresh_token: string }>();
    const again = await exchange(code);
    expect(again.json()).toMatchObject({
      error: 'invalid_grant',
      error_description: 'The code was already used; its tokens are revoked.',
    });
    // A code used twice revokes the tokens it issued.
    expect(
      (
        await raw.get('/auth/bearer', {
          headers: { authorization: `Bearer ${tokens.access_token}` },
        })
      ).status,
    ).toBe(401);

    const late = await authorize(pair.challenge);
    clock += 61_000;
    const expired = await exchange(late);
    expect(expired.json()).toMatchObject({
      error: 'invalid_grant',
      error_description: 'The code is unknown or expired.',
    });
  });

  it('rotates refresh tokens and revokes the family when an old one is reused', async () => {
    const pair = pkce();
    const clientId = server.credentials.publicClient.id;
    const location = (
      await raw.get('/oauth/authorize', {
        redirect: 'manual',
        query: {
          response_type: 'code',
          client_id: clientId,
          redirect_uri: REDIRECT,
          code_challenge: pair.challenge,
          code_challenge_method: 'S256',
        },
      })
    ).header('location');
    const code = new URL(location ?? '').searchParams.get('code') ?? '';
    const first = await raw
      .post('/oauth/token', {
        form: {
          grant_type: 'authorization_code',
          code,
          redirect_uri: REDIRECT,
          code_verifier: pair.verifier,
          client_id: clientId,
        },
      })
      .json<{ refresh_token: string }>();
    const refresh = (token: string) =>
      raw.post('/oauth/token', {
        form: { grant_type: 'refresh_token', refresh_token: token, client_id: clientId },
      });
    const second = await (
      await refresh(first.refresh_token)
    ).json<{ access_token: string; refresh_token: string }>();
    expect(second.refresh_token).not.toBe(first.refresh_token);
    const reuse = await refresh(first.refresh_token);
    expect(reuse.json()).toMatchObject({ error: 'invalid_grant' });
    expect(
      (
        await raw.get('/auth/bearer', {
          headers: { authorization: `Bearer ${second.access_token}` },
        })
      ).status,
    ).toBe(401);
    expect((await refresh(second.refresh_token)).status).toBe(400);
  });

  it('redirects authorization errors back with state, and never redirects to an unknown client or URI', async () => {
    const base = {
      response_type: 'code',
      client_id: server.credentials.publicClient.id,
      redirect_uri: REDIRECT,
      state: 'xyz',
      code_challenge: pkce().challenge,
      code_challenge_method: 'S256',
    };
    const errorOf = async (query: Record<string, string>): Promise<Record<string, string>> => {
      const res = await raw.get('/oauth/authorize', { redirect: 'manual', query });
      expect(res.status).toBe(302);
      return Object.fromEntries(new URL(res.header('location') ?? '').searchParams);
    };
    expect(await errorOf({ ...base, consent: 'deny' })).toMatchObject({
      error: 'access_denied',
      state: 'xyz',
    });
    expect(await errorOf({ ...base, code_challenge_method: 'plain' })).toMatchObject({
      error: 'invalid_request',
    });
    expect(await errorOf({ ...base, code_challenge: '' })).toMatchObject({
      error: 'invalid_request',
    });
    expect(await errorOf({ ...base, response_type: 'token' })).toMatchObject({
      error: 'unsupported_response_type',
    });
    expect(await errorOf({ ...base, scope: 'admin' })).toMatchObject({ error: 'invalid_scope' });
    for (const bad of [{ client_id: 'nope' }, { redirect_uri: 'https://evil.example/cb' }]) {
      const res = await raw.get('/oauth/authorize', {
        redirect: 'manual',
        query: { ...base, ...bad },
      });
      expect(res.status).toBe(400);
      expect(res.header('location')).toBeUndefined();
    }
  });
});
