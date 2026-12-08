import type { IncomingMessage, ServerResponse } from 'node:http';
import { Readable } from 'node:stream';

import { maskSecrets } from '@prismtest/core';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { OAuth2Error, apiKeyAuth, basicAuth, bearerAuth, oauth2ClientCredentials } from './auth.js';
import { createHttpClient, type HttpClient } from './client.js';
import { HttpRequestError } from './errors.js';
import { clearSecretQueryParamsForTest, maskUrl } from './mask.js';
import { readRaw, startHandlerServer, type HandlerServer } from './test-utils/server.js';

let server: HandlerServer | undefined;
let client: HttpClient | undefined;

afterEach(async () => {
  await client?.close();
  await server?.close();
  client = undefined;
  server = undefined;
});

/** A server that answers with the request's method, URL and headers as JSON. */
async function echoServer(): Promise<HandlerServer> {
  server = await startHandlerServer((req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ url: req.url, headers: req.headers }));
  });
  return server;
}

interface Seen {
  url: string;
  headers: Record<string, string | string[] | undefined>;
}

describe('bearerAuth', () => {
  it('sends the token, masks it in logs and registers it as a secret', async () => {
    const { url } = await echoServer();
    client = createHttpClient({ baseURL: url, middleware: [bearerAuth('bearer-token-123')] });
    const res = await client.get('/x');
    expect(res.json<Seen>().headers['authorization']).toBe('Bearer bearer-token-123');
    expect(res.request.headers['authorization']).toBe('Bearer ***');
    expect(maskSecrets('token bearer-token-123 leaked')).toBe('token *** leaked');
  });

  it('reads a token function on every request, and an existing authorization header wins', async () => {
    const { url } = await echoServer();
    let n = 0;
    client = createHttpClient({
      baseURL: url,
      middleware: [bearerAuth(() => `rotating-token-${++n}`)],
    });
    expect((await client.get('/a').json<Seen>()).headers['authorization']).toBe(
      'Bearer rotating-token-1',
    );
    expect((await client.get('/a').json<Seen>()).headers['authorization']).toBe(
      'Bearer rotating-token-2',
    );
    const own = await client.get('/a', { headers: { Authorization: 'Bearer mine-1234' } });
    expect(own.json<Seen>().headers['authorization']).toBe('Bearer mine-1234');
    expect(n).toBe(2);
    expect(maskSecrets('rotating-token-2')).toBe('***');
  });

  it('rejects an empty token with a hint', async () => {
    const { url } = await echoServer();
    client = createHttpClient({ baseURL: url, middleware: [bearerAuth(() => '')] });
    await expect(client.get('/a')).rejects.toThrow(
      'bearerAuth() needs a non-empty token, but got an empty string. Check that the environment variable or secret it reads is set.',
    );
  });
});

describe('basicAuth', () => {
  it('sends base64 of the UTF-8 user:password and registers both secrets', async () => {
    const { url } = await echoServer();
    client = createHttpClient({ baseURL: url, middleware: [basicAuth('ada', 'pä55:wörd')] });
    const res = await client.get('/x');
    const encoded = Buffer.from('ada:pä55:wörd', 'utf8').toString('base64');
    expect(res.json<Seen>().headers['authorization']).toBe(`Basic ${encoded}`);
    expect(res.request.headers['authorization']).toBe('Basic ***');
    expect(maskSecrets(`pw pä55:wörd b64 ${encoded}`)).toBe('pw *** b64 ***');
  });

  it('refuses a colon in the user name', () => {
    expect(() => basicAuth('a:b', 'pw')).toThrow('basicAuth() user names cannot contain ":"');
  });
});

describe('apiKeyAuth', () => {
  it('sends the key in x-api-key by default, or in another header', async () => {
    const { url } = await echoServer();
    client = createHttpClient({ baseURL: url, middleware: [apiKeyAuth('key-default-1')] });
    const res = await client.get('/x');
    expect(res.json<Seen>().headers['x-api-key']).toBe('key-default-1');
    expect(res.request.headers['x-api-key']).toBe('***');

    const custom = client.extend({
      maskHeaders: ['x-acme-client'],
      middleware: [apiKeyAuth('key-custom-2', { header: 'X-Acme-Client' })],
    });
    const res2 = await custom.get('/x');
    expect(res2.json<Seen>().headers['x-acme-client']).toBe('key-custom-2');
    expect(res2.request.headers['x-acme-client']).toBe('***');
    expect(maskSecrets('key-custom-2')).toBe('***');
  });

  it('appends the key to the query without re-encoding the query already there', async () => {
    const { url } = await echoServer();
    client = createHttpClient({
      baseURL: url,
      middleware: [apiKeyAuth('k/y+1 2', { query: 'api_key' })],
    });
    const res = await client.get('/x?q=a%20b&flag');
    expect(res.json<Seen>().url).toBe('/x?q=a%20b&flag&api_key=k%2Fy%2B1+2');
    expect(res.request.url).toContain('api_key=***');
    // A key already in the URL wins.
    expect((await client.get('/x?api_key=own').json<Seen>()).url).toBe('/x?api_key=own');
  });

  it('masks a query key whose name does not look secret, in res.request, errors and metrics', async () => {
    clearSecretQueryParamsForTest();
    expect(maskUrl('https://x.test/?access_key=abc&appid=def')).toBe(
      'https://x.test/?access_key=abc&appid=def',
    );
    const { url } = await echoServer();
    const urls: string[] = [];
    client = createHttpClient({
      baseURL: url,
      middleware: [apiKeyAuth('appid-value-1', { query: 'AppId' })],
      onMetrics: (m) => urls.push(m.url),
    });
    const res = await client.get('/x?q=1');
    expect(res.json<Seen>().url).toBe('/x?q=1&AppId=appid-value-1');
    expect(res.request.url).toBe(`${url}/x?q=1&AppId=***`);
    expect(urls).toEqual([`${url}/x?q=1&AppId=***`]);
    expect(maskUrl('https://x.test/?appid=def&APPID=g&page=2')).toBe(
      'https://x.test/?appid=***&APPID=***&page=2',
    );
    const down = createHttpClient({
      baseURL: 'http://127.0.0.1:1',
      middleware: [apiKeyAuth('appid-value-2', { query: 'appid' })],
    });
    const error = (await down.get('/x').catch((e: unknown) => e)) as HttpRequestError;
    await down.close();
    expect(error.message).toContain('appid=***');
    expect(error.message).not.toContain('appid-value-2');
    expect(error.request.url).toBe('http://127.0.0.1:1/x?appid=***');
    clearSecretQueryParamsForTest();
  });

  it('validates its options', () => {
    expect(() => apiKeyAuth('k', { header: 'x', query: 'y' })).toThrow(
      'either `header` or `query`',
    );
    expect(() => apiKeyAuth('k', { header: 'bad header' })).toThrow('must be a valid header name');
    expect(() => apiKeyAuth('k', { query: '' })).toThrow('non-empty parameter name');
  });
});

describe('oauth2ClientCredentials', () => {
  interface TokenServer {
    url: string;
    tokenRequests: { headers: IncomingMessage['headers']; form: URLSearchParams }[];
    /** Tokens the API accepts. */
    valid: Set<string>;
    /** What the token endpoint answers next; default a fresh token. */
    nextToken?: (res: ServerResponse) => void;
    apiAuth: string[];
  }

  async function oauthServer(
    tokenBody: (n: number) => Record<string, unknown>,
  ): Promise<TokenServer> {
    const state: TokenServer = { url: '', tokenRequests: [], valid: new Set(), apiAuth: [] };
    server = await startHandlerServer((req, res) => {
      void (async () => {
        const raw = await readRaw(req);
        if (req.url?.startsWith('/token') === true) {
          state.tokenRequests.push({
            headers: req.headers,
            form: new URLSearchParams(raw.toString()),
          });
          if (state.nextToken !== undefined) {
            state.nextToken(res);
            return;
          }
          const body = tokenBody(state.tokenRequests.length);
          if (typeof body['access_token'] === 'string') state.valid.add(body['access_token']);
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end(JSON.stringify(body));
          return;
        }
        const auth = req.headers.authorization ?? '';
        state.apiAuth.push(auth);
        const token = auth.replace(/^\S+ /, '');
        res.writeHead(state.valid.has(token) ? 200 : 401, { 'content-type': 'text/plain' });
        res.end(raw.length > 0 ? raw : 'ok');
      })();
    });
    state.url = server.url;
    return state;
  }

  const secret = 'client-s3cret/+&';

  it('gets a token with HTTP Basic client authentication, caches it and shares one token request', async () => {
    const s = await oauthServer((n) => ({
      access_token: `access-tok-${n}`,
      token_type: 'bearer',
      expires_in: 3600,
    }));
    const auth = oauth2ClientCredentials({
      tokenUrl: `${s.url}/token`,
      clientId: 'tests client',
      clientSecret: secret,
      scope: ['orders:read', 'orders:write'],
      params: { audience: 'https://api.example' },
    });
    client = createHttpClient({ baseURL: s.url, middleware: [auth] });
    const [a, b] = await Promise.all([client.get('/a'), client.get('/b')]);
    const c = await client.get('/c');
    expect([a.status, b.status, c.status]).toEqual([200, 200, 200]);
    expect(s.tokenRequests).toHaveLength(1);
    const [tokenReq] = s.tokenRequests;
    expect(tokenReq?.headers.authorization).toBe(
      `Basic ${Buffer.from('tests+client:client-s3cret%2F%2B%26').toString('base64')}`,
    );
    expect(Object.fromEntries(tokenReq?.form ?? [])).toEqual({
      grant_type: 'client_credentials',
      scope: 'orders:read orders:write',
      audience: 'https://api.example',
    });
    expect(s.apiAuth).toEqual([
      'Bearer access-tok-1',
      'Bearer access-tok-1',
      'Bearer access-tok-1',
    ]);
    expect(await auth.getToken()).toBe('access-tok-1');
    expect(maskSecrets(`${secret} access-tok-1`)).toBe('*** ***');
    expect(c.request.headers['authorization']).toBe('Bearer ***');
  });

  it('sends the credentials in the form with clientAuthentication: body, and keeps a non-bearer token type', async () => {
    const s = await oauthServer(() => ({ access_token: 'mac-token-1', token_type: 'MAC' }));
    client = createHttpClient({
      baseURL: s.url,
      middleware: [
        oauth2ClientCredentials({
          tokenUrl: `${s.url}/token`,
          clientId: 'id-1',
          clientSecret: secret,
          clientAuthentication: 'body',
        }),
      ],
    });
    await client.get('/a');
    expect(s.tokenRequests[0]?.headers.authorization).toBeUndefined();
    expect(Object.fromEntries(s.tokenRequests[0]?.form ?? [])).toEqual({
      grant_type: 'client_credentials',
      client_id: 'id-1',
      client_secret: secret,
    });
    expect(s.apiAuth).toEqual(['MAC mac-token-1']);
  });

  it('gets a new token shortly before expires_in runs out', async () => {
    const s = await oauthServer((n) => ({ access_token: `exp-tok-${n}`, expires_in: 60 }));
    let now = 1_000_000;
    client = createHttpClient({
      baseURL: s.url,
      middleware: [
        oauth2ClientCredentials({
          tokenUrl: `${s.url}/token`,
          clientId: 'id',
          clientSecret: secret,
          refreshMarginMs: 10_000,
          now: () => now,
        }),
      ],
    });
    await client.get('/a');
    now += 49_000; // 1 s before the margin
    await client.get('/a');
    now += 1_000;
    await client.get('/a');
    expect(s.apiAuth).toEqual(['Bearer exp-tok-1', 'Bearer exp-tok-1', 'Bearer exp-tok-2']);
  });

  it('caps the refresh margin at half the lifetime, so short tokens are still cached', async () => {
    const s = await oauthServer((n) => ({ access_token: `short-tok-${n}`, expires_in: 20 }));
    let now = 1_000_000;
    client = createHttpClient({
      baseURL: s.url,
      middleware: [
        oauth2ClientCredentials({
          tokenUrl: `${s.url}/token`,
          clientId: 'id',
          clientSecret: secret,
          now: () => now, // default margin 30 s > 20 s lifetime
        }),
      ],
    });
    await client.get('/a');
    await client.get('/a');
    now += 9_999;
    await client.get('/a');
    expect(s.tokenRequests).toHaveLength(1);
    now += 1; // half of 20 s
    await client.get('/a');
    expect(s.apiAuth).toEqual([
      'Bearer short-tok-1',
      'Bearer short-tok-1',
      'Bearer short-tok-1',
      'Bearer short-tok-2',
    ]);
  });

  it('two concurrent 401s on the same cached token share one new token request', async () => {
    const s = await oauthServer((n) => ({ access_token: `conc-tok-${n}` }));
    client = createHttpClient({
      baseURL: s.url,
      middleware: [
        oauth2ClientCredentials({
          tokenUrl: `${s.url}/token`,
          clientId: 'id',
          clientSecret: secret,
        }),
      ],
    });
    await client.get('/a');
    s.valid.clear();
    const [a, b] = await Promise.all([client.get('/a'), client.get('/b')]);
    expect([a.status, b.status]).toEqual([200, 200]);
    expect(s.tokenRequests).toHaveLength(2);
    expect(s.apiAuth.slice(1).sort()).toEqual([
      'Bearer conc-tok-1',
      'Bearer conc-tok-1',
      'Bearer conc-tok-2',
      'Bearer conc-tok-2',
    ]);
  });

  it('stops waiting for a hung token endpoint when the request is aborted, without failing the others', async () => {
    const s = await oauthServer((n) => ({ access_token: `hung-tok-${n}` }));
    const held: ServerResponse[] = [];
    s.nextToken = (r) => held.push(r);
    client = createHttpClient({
      baseURL: s.url,
      middleware: [
        oauth2ClientCredentials({
          tokenUrl: `${s.url}/token`,
          clientId: 'id',
          clientSecret: secret,
        }),
      ],
    });
    const controller = new AbortController();
    const aborted = client.get('/a', { signal: controller.signal }).catch((e: unknown) => e);
    const other = client.get('/b');
    await vi.waitFor(() => expect(held).toHaveLength(1));
    controller.abort();
    const error = await aborted;
    expect(error).toBeInstanceOf(HttpRequestError);
    expect((error as HttpRequestError).code).toBe('ABORTED');
    expect((error as HttpRequestError).message).toBe(
      `GET ${s.url}/a was aborted by its signal while waiting for an OAuth 2.0 token.`,
    );
    // The shared token request goes on and serves the other request.
    s.valid.add('late-tok-1');
    held[0]?.writeHead(200, { 'content-type': 'application/json' });
    held[0]?.end(JSON.stringify({ access_token: 'late-tok-1' }));
    expect((await other).status).toBe(200);
    expect(s.tokenRequests).toHaveLength(1);
    // An already aborted signal does not wait at all.
    await expect(client.get('/c', { signal: AbortSignal.abort() })).rejects.toThrow(
      /aborted by its signal/,
    );
  });

  it('does not cache a token whose request was in flight when invalidate() was called', async () => {
    const s = await oauthServer((n) => ({ access_token: `inv-tok-${n}` }));
    const held: ServerResponse[] = [];
    s.nextToken = (r) => held.push(r);
    const auth = oauth2ClientCredentials({
      tokenUrl: `${s.url}/token`,
      clientId: 'id',
      clientSecret: secret,
    });
    client = createHttpClient({ baseURL: s.url, middleware: [auth] });
    const first = auth.getToken();
    await vi.waitFor(() => expect(held).toHaveLength(1));
    auth.invalidate();
    held[0]?.writeHead(200, { 'content-type': 'application/json' });
    held[0]?.end(JSON.stringify({ access_token: 'stale-tok-1' }));
    expect(await first).toBe('stale-tok-1');
    s.nextToken = undefined;
    expect(await auth.getToken()).toBe('inv-tok-2');
    expect(s.tokenRequests).toHaveLength(2);
  });

  it('on 401 with a cached token, gets a new token and sends the request once more', async () => {
    const s = await oauthServer((n) => ({ access_token: `rev-tok-${n}` }));
    client = createHttpClient({
      baseURL: s.url,
      middleware: [
        oauth2ClientCredentials({
          tokenUrl: `${s.url}/token`,
          clientId: 'id',
          clientSecret: secret,
        }),
      ],
    });
    expect((await client.get('/a')).status).toBe(200);
    s.valid.clear(); // the server revokes rev-tok-1
    const res = await client.post('/a', { json: { n: 1 } });
    expect(res.status).toBe(200);
    expect(res.text()).toBe('{"n":1}'); // the body was sent again
    expect(s.apiAuth).toEqual(['Bearer rev-tok-1', 'Bearer rev-tok-1', 'Bearer rev-tok-2']);

    // A 401 with a token fetched for this very request is returned, not retried.
    s.valid.clear();
    s.nextToken = (r) => {
      r.writeHead(200, { 'content-type': 'application/json' });
      r.end(JSON.stringify({ access_token: 'never-valid-tok' }));
    };
    expect((await client.get('/a')).status).toBe(401);
    expect(s.apiAuth.slice(3)).toEqual(['Bearer rev-tok-2', 'Bearer never-valid-tok']);
  });

  it('does not re-send a one-shot streamed body after a 401', async () => {
    const s = await oauthServer((n) => ({ access_token: `stream-tok-${n}` }));
    client = createHttpClient({
      baseURL: s.url,
      middleware: [
        oauth2ClientCredentials({
          tokenUrl: `${s.url}/token`,
          clientId: 'id',
          clientSecret: secret,
        }),
      ],
    });
    await client.get('/a');
    s.valid.clear();
    const res = await client.post('/a', {
      multipart: { file: { data: Readable.from([Buffer.from('once')]) } },
    });
    expect(res.status).toBe(401);
    expect(s.tokenRequests).toHaveLength(1);
  });

  it('rejects with OAuth2Error naming the server error, without the secret, and tries again next time', async () => {
    const s = await oauthServer(() => ({ access_token: 'later-tok' }));
    s.nextToken = (r) => {
      r.writeHead(401, { 'content-type': 'application/json' });
      r.end(JSON.stringify({ error: 'invalid_client', error_description: 'unknown client' }));
    };
    const auth = oauth2ClientCredentials({
      tokenUrl: `${s.url}/token?code=abc`,
      clientId: 'id',
      clientSecret: secret,
    });
    client = createHttpClient({ baseURL: s.url, middleware: [auth] });
    const error: unknown = await client.get('/a').catch((e: unknown) => e);
    expect(error).toBeInstanceOf(OAuth2Error);
    const e = error as OAuth2Error;
    expect(e.message).toBe(
      `The OAuth 2.0 token endpoint ${s.url}/token?code=*** answered 401: invalid_client (unknown client). Check clientId, clientSecret, scope and tokenUrl.`,
    );
    expect([e.status, e.error, e.description]).toEqual([401, 'invalid_client', 'unknown client']);
    expect(s.apiAuth).toEqual([]);

    s.nextToken = undefined;
    expect((await client.get('/a')).status).toBe(200);
    expect(s.tokenRequests).toHaveLength(2);
  });

  it('explains unusable token responses and unreachable token endpoints', async () => {
    const s = await oauthServer(() => ({ token: 'wrong-field' }));
    const make = (tokenUrl: string) =>
      createHttpClient({
        baseURL: s.url,
        middleware: [
          oauth2ClientCredentials({
            tokenUrl,
            clientId: 'id',
            clientSecret: secret,
            timeout: 2_000,
          }),
        ],
      });
    client = make(`${s.url}/token`);
    await expect(client.get('/a')).rejects.toThrow(`answered 200 without an access_token.`);
    s.nextToken = (r) => {
      r.writeHead(200, { 'content-type': 'text/html' });
      r.end('<html>login</html>');
    };
    await expect(client.get('/a')).rejects.toThrow(
      'answered 200 with a body that is not JSON (content-type text/html).',
    );
    const down = make('http://127.0.0.1:1/token');
    await expect(down.get('/a')).rejects.toThrow(
      /^The OAuth 2\.0 token request to http:\/\/127\.0\.0\.1:1\/token failed: /,
    );
    expect(() =>
      oauth2ClientCredentials({ tokenUrl: s.url, clientId: 'id', clientSecret: '' }),
    ).toThrow('needs a non-empty clientSecret');
  });
});
