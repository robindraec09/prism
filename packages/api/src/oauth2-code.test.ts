import { createHash } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';

import { maskSecrets } from '@prismtest/core';
import { afterAll, afterEach, describe, expect, it } from 'vitest';

import {
  OAuth2Error,
  oauth2AuthorizationCode,
  pkce,
  type OAuth2Authorize,
  type OAuth2AuthorizationCodeOptions,
} from './auth.js';
import { createHttpClient, type HttpClient } from './client.js';
import { maskUrl } from './mask.js';
import { readRaw, startHandlerServer, type HandlerServer } from './test-utils/server.js';

/** A fake authorization server (RFC 6749 §4.1 + RFC 7636) and a protected API, on 127.0.0.1. */
interface FakeIdp {
  readonly url: string;
  /** Query of every authorization request. */
  readonly authorizations: URLSearchParams[];
  /** Form and Authorization header of every token request. */
  readonly tokenRequests: { form: URLSearchParams; authorization: string | undefined }[];
  /** Authorization headers the API saw. */
  readonly apiAuth: string[];
  /** Access tokens the API accepts. */
  readonly validAccess: Set<string>;
  readonly validRefresh: Set<string>;
  /** Changes the next redirect (deny, wrong state, …). */
  redirect: ((params: URLSearchParams, code: string) => URLSearchParams) | undefined;
  /** Seconds until access tokens expire; `undefined` sends no expires_in. */
  expiresIn: number | undefined;
  /** Whether token responses carry a (rotated) refresh token. */
  issueRefresh: boolean;
  /** Expected Basic credentials of a confidential client. */
  basic: string | undefined;
  close(): Promise<void>;
}

const REDIRECT = 'http://127.0.0.1:1/callback';

async function fakeIdp(): Promise<FakeIdp> {
  const codes = new Map<string, { challenge: string; redirectUri: string; clientId: string }>();
  let n = 0;
  const idp: Omit<FakeIdp, 'url' | 'close'> = {
    authorizations: [],
    tokenRequests: [],
    apiAuth: [],
    validAccess: new Set(),
    validRefresh: new Set(),
    redirect: undefined,
    expiresIn: 3600,
    issueRefresh: true,
    basic: undefined,
  };
  const json = (res: ServerResponse, status: number, body: unknown): void => {
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  };
  const issue = (res: ServerResponse): void => {
    n++;
    const access = `access-token-${n}-${'a'.repeat(16)}`;
    idp.validAccess.add(access);
    const body: Record<string, unknown> = { access_token: access, token_type: 'Bearer' };
    if (idp.expiresIn !== undefined) body['expires_in'] = idp.expiresIn;
    if (idp.issueRefresh) {
      const refresh = `refresh-token-${n}-${'r'.repeat(16)}`;
      idp.validRefresh.add(refresh);
      body['refresh_token'] = refresh;
    }
    json(res, 200, body);
  };
  const server: HandlerServer = await startHandlerServer(
    (req: IncomingMessage, res: ServerResponse) => {
      void readRaw(req).then((raw) => {
        const url = new URL(req.url ?? '/', 'http://x');
        if (url.pathname === '/authorize') {
          const q = url.searchParams;
          idp.authorizations.push(q);
          if (q.get('response_type') !== 'code' || q.get('code_challenge_method') !== 'S256') {
            json(res, 400, { error: 'invalid_request' });
            return;
          }
          n++;
          const code = `auth-code-${n}-${'c'.repeat(16)}`;
          codes.set(code, {
            challenge: q.get('code_challenge') ?? '',
            redirectUri: q.get('redirect_uri') ?? '',
            clientId: q.get('client_id') ?? '',
          });
          let back = new URLSearchParams({ code, state: q.get('state') ?? '' });
          if (idp.redirect !== undefined) back = idp.redirect(back, code);
          res.writeHead(302, { location: `${q.get('redirect_uri') ?? ''}?${back.toString()}` });
          res.end();
          return;
        }
        if (url.pathname === '/token') {
          const form = new URLSearchParams(raw.toString('utf8'));
          const authorization = req.headers.authorization;
          idp.tokenRequests.push({ form, authorization });
          if (idp.basic !== undefined && authorization !== `Basic ${idp.basic}`) {
            json(res, 401, { error: 'invalid_client' });
            return;
          }
          if (form.get('grant_type') === 'authorization_code') {
            const code = form.get('code') ?? '';
            const entry = codes.get(code);
            codes.delete(code); // single use
            const verifier = form.get('code_verifier') ?? '';
            const challenge = createHash('sha256').update(verifier).digest('base64url');
            if (
              entry === undefined ||
              entry.challenge !== challenge ||
              entry.redirectUri !== form.get('redirect_uri')
            ) {
              json(res, 400, { error: 'invalid_grant', error_description: 'bad code or verifier' });
              return;
            }
            issue(res);
            return;
          }
          if (form.get('grant_type') === 'refresh_token') {
            const refresh = form.get('refresh_token') ?? '';
            if (!idp.validRefresh.delete(refresh)) {
              json(res, 400, {
                error: 'invalid_grant',
                error_description: 'refresh token revoked',
              });
              return;
            }
            issue(res);
            return;
          }
          json(res, 400, { error: 'unsupported_grant_type' });
          return;
        }
        // The protected API.
        const auth = req.headers.authorization ?? '';
        idp.apiAuth.push(auth);
        if (!idp.validAccess.has(auth.replace(/^Bearer /, ''))) {
          json(res, 401, { error: 'invalid_token' });
          return;
        }
        json(res, 200, { ok: true });
      });
    },
  );
  return Object.assign(idp, { url: server.url, close: () => server.close() });
}

let idp: FakeIdp | undefined;
let client: HttpClient | undefined;
const browser = createHttpClient();

afterAll(async () => {
  await browser.close();
});

afterEach(async () => {
  await client?.close();
  await idp?.close();
  client = undefined;
  idp = undefined;
});

/** The headless authorization step: request the URL and return the redirect it answers with. */
function headless(seen: URL[] = []): OAuth2Authorize {
  return async ({ url }) => {
    seen.push(url);
    const res = await browser.get(url, { redirect: 'manual' });
    return res.header('location') ?? '';
  };
}

function options(
  s: FakeIdp,
  extra: Partial<OAuth2AuthorizationCodeOptions> = {},
): OAuth2AuthorizationCodeOptions {
  return {
    authorizationUrl: `${s.url}/authorize`,
    tokenUrl: `${s.url}/token`,
    clientId: 'orders-spa',
    redirectUri: REDIRECT,
    authorize: headless(),
    ...extra,
  };
}

async function oauthError(promise: Promise<unknown>): Promise<OAuth2Error> {
  const error: unknown = await promise.catch((e: unknown) => e);
  expect(error).toBeInstanceOf(OAuth2Error);
  return error as OAuth2Error;
}

describe('pkce', () => {
  it('matches the RFC 7636 appendix B example', () => {
    expect(pkce('dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk')).toEqual({
      verifier: 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk',
      challenge: 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM',
      method: 'S256',
    });
  });

  it('makes a random 43-character verifier, registered as a secret', () => {
    const a = pkce();
    const b = pkce();
    expect(a.verifier).toMatch(/^[A-Za-z0-9_-]{43}$/);
    expect(a.verifier).not.toBe(b.verifier);
    expect(a.challenge).toBe(createHash('sha256').update(a.verifier).digest('base64url'));
    expect(maskSecrets(`verifier ${a.verifier}`)).toBe('verifier ***');
  });

  it('refuses verifiers outside RFC 7636 §4.1', () => {
    expect(() => pkce('too-short')).toThrow(TypeError);
    expect(() => pkce('x'.repeat(129))).toThrow(/43 to 128 characters/);
    expect(() => pkce(`${'x'.repeat(42)} `)).toThrow(TypeError);
  });
});

describe('oauth2AuthorizationCode', () => {
  it('authorizes headlessly with S256 and state, exchanges the code and calls the API (public client)', async () => {
    const s = (idp = await fakeIdp());
    const seen: URL[] = [];
    client = createHttpClient({
      baseURL: s.url,
      middleware: [
        oauth2AuthorizationCode(
          options(s, {
            authorizationUrl: `${s.url}/authorize?tenant=acme`,
            scope: ['openid', 'orders:read'],
            params: { prompt: 'login', state: 'attacker-chosen', code_challenge_method: 'plain' },
            tokenParams: { audience: 'orders' },
            authorize: headless(seen),
          }),
        ),
      ],
    });
    const res = await client.get('/api/orders');
    expect(res.status).toBe(200);
    expect(res.request.headers['authorization']).toBe('Bearer ***');

    const q = s.authorizations[0];
    expect(Object.fromEntries(q ?? [])).toEqual({
      tenant: 'acme',
      prompt: 'login',
      response_type: 'code',
      client_id: 'orders-spa',
      redirect_uri: REDIRECT,
      scope: 'openid orders:read',
      state: vexpectString(),
      code_challenge: vexpectString(),
      code_challenge_method: 'S256',
    });
    expect(q?.get('state')).not.toBe('attacker-chosen');
    expect(q?.get('state')).toMatch(/^[A-Za-z0-9_-]{32}$/);
    expect(seen[0]?.href).toBe(`${s.url}/authorize?${q?.toString() ?? ''}`);

    expect(s.tokenRequests).toHaveLength(1);
    const token = s.tokenRequests[0];
    expect(token?.authorization).toBeUndefined();
    const form = Object.fromEntries(token?.form ?? []);
    expect(form).toEqual({
      grant_type: 'authorization_code',
      code: vexpectString(),
      redirect_uri: REDIRECT,
      code_verifier: vexpectString(),
      audience: 'orders',
      client_id: 'orders-spa',
    });
    // The code, verifier and tokens are secrets; the code is masked in logged URLs.
    const code = form['code'] ?? '';
    expect(maskSecrets(`c=${code} v=${form['code_verifier'] ?? ''}`)).toBe('c=*** v=***');
    expect(maskSecrets(`t=access-token-2-${'a'.repeat(16)}`)).toBe('t=***');
    expect(maskSecrets(`t=refresh-token-2-${'r'.repeat(16)}`)).toBe('t=***');
    expect(maskUrl(`${REDIRECT}?code=${code}&state=abc`)).toBe(`${REDIRECT}?code=***&state=abc`);

    // The token is cached: no second authorization.
    expect((await client.get('/api/orders')).status).toBe(200);
    expect(s.authorizations).toHaveLength(1);
  });

  it('shares one authorization between concurrent requests', async () => {
    const s = (idp = await fakeIdp());
    let calls = 0;
    const step = headless();
    client = createHttpClient({
      baseURL: s.url,
      middleware: [
        oauth2AuthorizationCode(
          options(s, {
            authorize: async (req) => {
              calls++;
              return step(req);
            },
          }),
        ),
      ],
    });
    const all = await Promise.all([client.get('/a'), client.get('/b'), client.get('/c')]);
    expect(all.map((r) => r.status)).toEqual([200, 200, 200]);
    expect(calls).toBe(1);
    expect(s.tokenRequests).toHaveLength(1);
  });

  it('refreshes before expiry with the (rotated) refresh token, without authorizing again', async () => {
    const s = (idp = await fakeIdp());
    s.expiresIn = 60;
    let clock = 1_000_000;
    const auth = oauth2AuthorizationCode(options(s, { now: () => clock }));
    client = createHttpClient({ baseURL: s.url, middleware: [auth] });
    await client.get('/a');
    clock += 31_000; // past expires_in - refreshMarginMs (30 s)
    await client.get('/a');
    clock += 31_000;
    await client.get('/a');
    expect(s.authorizations).toHaveLength(1);
    const grants = s.tokenRequests.map((r) => [
      r.form.get('grant_type'),
      r.form.get('refresh_token'),
    ]);
    expect(grants).toEqual([
      ['authorization_code', null],
      ['refresh_token', `refresh-token-2-${'r'.repeat(16)}`],
      ['refresh_token', `refresh-token-3-${'r'.repeat(16)}`],
    ]);
    expect(s.tokenRequests[1]?.form.get('client_id')).toBe('orders-spa');
    expect(s.apiAuth.at(-1)).toBe(`Bearer access-token-4-${'a'.repeat(16)}`);
  });

  it('keeps a refresh token the server does not rotate, and authorizes again when it is refused', async () => {
    const s = (idp = await fakeIdp());
    const auth = oauth2AuthorizationCode(options(s));
    client = createHttpClient({ baseURL: s.url, middleware: [auth] });
    await client.get('/a');
    // A refresh that answers without a new refresh token keeps the old one.
    s.issueRefresh = false;
    auth.invalidate();
    const first = `refresh-token-2-${'r'.repeat(16)}`;
    await client.get('/a');
    s.validRefresh.add(first); // this server lets it be used again
    auth.invalidate();
    expect((await client.get('/a')).status).toBe(200);
    expect(s.tokenRequests.map((r) => r.form.get('refresh_token'))).toEqual([null, first, first]);
    expect(s.authorizations).toHaveLength(1);

    // Revoked: invalid_grant -> the authorization step runs again.
    s.validRefresh.clear();
    auth.invalidate();
    expect((await client.get('/a')).status).toBe(200);
    expect(s.authorizations).toHaveLength(2);
    expect(s.tokenRequests.map((r) => r.form.get('grant_type')).slice(-2)).toEqual([
      'refresh_token',
      'authorization_code',
    ]);
    // That authorization brought no refresh token: the revoked one is not kept.
    auth.invalidate();
    await client.get('/a');
    expect(s.authorizations).toHaveLength(3);
  });

  it('gets a new token after a 401 on a cached one, and reset() forgets the refresh token', async () => {
    const s = (idp = await fakeIdp());
    const auth = oauth2AuthorizationCode(options(s));
    client = createHttpClient({ baseURL: s.url, middleware: [auth] });
    await client.get('/a');
    s.validAccess.clear(); // revoked server-side
    expect((await client.get('/a')).status).toBe(200);
    expect(s.tokenRequests.map((r) => r.form.get('grant_type'))).toEqual([
      'authorization_code',
      'refresh_token',
    ]);
    auth.reset();
    await client.get('/a');
    expect(s.authorizations).toHaveLength(2);
    expect(await auth.getToken()).toBe(`access-token-5-${'a'.repeat(16)}`);
  });

  it('refuses a redirect whose state does not match, or that has none, without exchanging its code', async () => {
    const s = (idp = await fakeIdp());
    s.redirect = (p) => new URLSearchParams({ code: p.get('code') ?? '', state: 'forged' });
    client = createHttpClient({
      baseURL: s.url,
      middleware: [oauth2AuthorizationCode(options(s))],
    });
    const e = await oauthError(client.get('/a'));
    expect(e.message).toBe(
      'The OAuth 2.0 authorization response has a different state than the request (a forged or mixed-up redirect), so its code was not used.',
    );
    expect(e.error).toBe('state_mismatch');
    s.redirect = (p) => new URLSearchParams({ code: p.get('code') ?? '' });
    expect((await oauthError(client.get('/a'))).message).toMatch(/has no state/);
    expect(s.tokenRequests).toEqual([]);
    expect(s.apiAuth).toEqual([]);
  });

  it('reports an error redirect (access_denied) and a redirect without a code', async () => {
    const s = (idp = await fakeIdp());
    s.redirect = (p) =>
      new URLSearchParams({
        error: 'access_denied',
        error_description: 'The user said no',
        state: p.get('state') ?? '',
      });
    client = createHttpClient({
      baseURL: s.url,
      middleware: [oauth2AuthorizationCode(options(s))],
    });
    const denied = await oauthError(client.get('/a'));
    expect(denied.message).toBe(
      'The OAuth 2.0 authorization server refused the authorization: access_denied (The user said no).',
    );
    expect([denied.error, denied.description]).toEqual(['access_denied', 'The user said no']);
    s.redirect = (p) => new URLSearchParams({ state: p.get('state') ?? '' });
    expect((await oauthError(client.get('/a'))).message).toMatch(/has no code/);
    expect(s.tokenRequests).toEqual([]);
  });

  it('wraps a failing or unusable authorize step, and never puts the code in messages', async () => {
    const s = (idp = await fakeIdp());
    const make = (authorize: OAuth2Authorize): HttpClient =>
      createHttpClient({
        baseURL: s.url,
        middleware: [oauth2AuthorizationCode(options(s, { authorize }))],
      });
    client = make(() => {
      throw new Error('login page did not load');
    });
    expect((await oauthError(client.get('/a'))).message).toBe(
      'The OAuth 2.0 authorization step (the authorize option) failed: login page did not load',
    );
    await client.close();
    client = make(() => 42 as unknown as string);
    expect((await oauthError(client.get('/a'))).message).toMatch(/returned 42\. It must return/);
    await client.close();
    client = make(() => 'http://[::1');
    expect((await oauthError(client.get('/a'))).message).toMatch(/not a URL/);
    await client.close();

    // A code the server refuses (here: issued for another verifier).
    const other = await browser.get(
      `${s.url}/authorize?response_type=code&code_challenge_method=S256&code_challenge=x&redirect_uri=${REDIRECT}`,
      { redirect: 'manual' },
    );
    const stolen = new URL(other.header('location') ?? '').searchParams.get('code') ?? '';
    client = make(({ state }) => ({ code: stolen, state }));
    const refused = await oauthError(client.get('/a'));
    expect(refused.message).toBe(
      `The OAuth 2.0 token endpoint ${s.url}/token answered 400: invalid_grant (bad code or verifier). Check clientId, clientSecret, redirectUri and tokenUrl.`,
    );
    expect(refused.message).not.toContain(stolen);
  });

  it('authenticates a confidential client with Basic (default) or in the body', async () => {
    const s = (idp = await fakeIdp());
    const secret = 'code-client-secret-123';
    s.basic = Buffer.from(`orders-web:${secret}`).toString('base64');
    client = createHttpClient({
      baseURL: s.url,
      middleware: [
        oauth2AuthorizationCode(options(s, { clientId: 'orders-web', clientSecret: secret })),
      ],
    });
    expect((await client.get('/a')).status).toBe(200);
    expect(s.tokenRequests[0]?.form.has('client_id')).toBe(false);
    expect(maskSecrets(`s=${secret}`)).toBe('s=***');
    await client.close();

    s.basic = undefined;
    client = createHttpClient({
      baseURL: s.url,
      middleware: [
        oauth2AuthorizationCode(
          options(s, {
            clientId: 'orders-web',
            clientSecret: secret,
            clientAuthentication: 'body',
          }),
        ),
      ],
    });
    await client.get('/a');
    const form = s.tokenRequests[1]?.form;
    expect([
      form?.get('client_id'),
      form?.get('client_secret'),
      s.tokenRequests[1]?.authorization,
    ]).toEqual(['orders-web', secret, undefined]);
  });

  it('checks its options', () => {
    const base = {
      authorizationUrl: 'http://127.0.0.1:1/authorize',
      tokenUrl: 'http://127.0.0.1:1/token',
      clientId: 'id',
      redirectUri: REDIRECT,
      authorize: () => '',
    };
    expect(() => oauth2AuthorizationCode({ ...base, clientId: '' })).toThrow(
      'needs a non-empty clientId',
    );
    expect(() => oauth2AuthorizationCode({ ...base, clientSecret: '' })).toThrow(
      /clientSecret must be a non-empty string/,
    );
    expect(() => oauth2AuthorizationCode({ ...base, redirectUri: '/callback' })).toThrow(
      /redirectUri as an absolute URL/,
    );
    expect(() =>
      oauth2AuthorizationCode({ ...base, authorize: undefined as unknown as OAuth2Authorize }),
    ).toThrow(/needs an authorize function/);
    expect(() =>
      oauth2AuthorizationCode({ ...base, clientAuthentication: 'jwt' as 'basic' }),
    ).toThrow(/must be 'basic' or 'body'/);
  });
});

function vexpectString(): unknown {
  return expect.any(String);
}
