import { readFileSync } from 'node:fs';

import {
  createHttpClient,
  expect as apiExpect,
  loadOpenApi,
  validateSchema,
  type HttpClient,
  type JsonSchema,
  type OpenApiSpec,
} from '@prismtest/api';
import { openapi as metaSchemas } from '@readme/openapi-schemas';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { routes, startReferenceApi, type ReferenceApiServer } from './server.ts';

const document = JSON.parse(readFileSync(new URL('./openapi.json', import.meta.url), 'utf8')) as {
  openapi: string;
  paths: Record<string, Record<string, unknown>>;
};

// The OpenAPI 3.1 schema published by the OpenAPI Initiative (its 2026-11-05 revision, which
// accepts relative `$ref`s), as packaged under MIT by @readme/openapi-schemas.
const metaSchema = metaSchemas.v31 as JsonSchema;

const METHODS = ['get', 'put', 'post', 'delete', 'options', 'head', 'patch', 'trace'];

describe('openapi.json', () => {
  it('is a valid OpenAPI 3.1 document', () => {
    expect(document.openapi).toBe('3.1.0');
    expect(validateSchema(document, metaSchema).errors).toEqual([]);
  });

  it('is refused by the meta-schema when broken, so the check above can fail', () => {
    const broken = structuredClone(document);
    (broken.paths['/health'] as { get: { responses: unknown } }).get.responses = {
      200: { content: {} },
    };
    expect(validateSchema(broken, metaSchema).valid).toBe(false);
  });

  it('loads in Prism’s OpenAPI validator (every $ref resolves, every schema compiles)', () => {
    const spec = loadOpenApi(document);
    expect(
      spec.validateRequest({ method: 'POST', url: '/orders', json: { sku: 'A', qty: 1 } }).errors,
    ).toEqual([]);
    expect(
      spec
        .validateRequest({ method: 'POST', url: '/orders', json: { sku: 'a', qty: 0 } })
        .errors.map((e) => e.pointer),
    ).toEqual(['/sku', '/qty']);
  });

  it('documents exactly the server’s REST routes', () => {
    const served = routes()
      .filter((r) => r.documented)
      .map((r) => `${r.method} ${r.path}`)
      .sort();
    const documented = Object.entries(document.paths)
      .flatMap(([path, item]) =>
        METHODS.filter((m) => m in item).map((m) => `${m.toUpperCase()} ${path}`),
      )
      .sort();
    expect(documented).toEqual(served);
  });
});

describe('the server answers as documented', () => {
  let server: ReferenceApiServer;
  let api: HttpClient;
  let spec: OpenApiSpec;

  beforeEach(async () => {
    server = await startReferenceApi();
    api = createHttpClient({ baseURL: server.url, cookies: true, redirect: 'manual' });
    spec = loadOpenApi(document);
  });

  afterEach(async () => {
    await api.close();
    await server.close();
  });

  /** The request as sent and the response both match the document. */
  const conforms = (res: ReturnType<HttpClient['get']>): Promise<void> =>
    apiExpect(res).toMatchOpenApi(spec, { request: true });
  /** For requests that break the document on purpose: the error answer still matches it. */
  const answers = async (res: ReturnType<HttpClient['get']>): Promise<void> => {
    const response = await res;
    expect(spec.validateRequest({ method: response.request.method, url: response.url }).valid).toBe(
      false,
    );
    await apiExpect(response).toMatchOpenApi(spec);
  };

  it('for helpers, redirects and cookies', async () => {
    await conforms(api.get('/health'));
    await conforms(api.post('/reset'));
    await conforms(api.post('/echo', { json: { a: 1 } }));
    await conforms(api.delete('/echo'));
    await conforms(api.get('/status/418'));
    await conforms(api.get('/status/204'));
    await answers(api.get('/status/600'));
    await conforms(api.get('/flaky', { query: { key: 'x', failures: 1, retryAfter: 2 } }));
    await conforms(api.get('/flaky', { query: { key: 'x', failures: 1 } }));
    await conforms(api.get('/flaky', { query: { key: 'y', failures: 1, status: 429 } }));
    await conforms(api.get('/slow', { query: { ms: 1, phase: 'body' } }));
    await answers(api.get('/slow', { query: { ms: -1 } }));
    await conforms(api.get('/redirect/1'));
    await conforms(api.get('/redirect/0'));
    await answers(api.get('/redirect/51'));
    await conforms(api.post('/redirect-to', { query: { status: 308 }, body: 'x' }));
    await answers(api.get('/redirect-to', { query: { to: '//x' } }));
    await conforms(api.get('/cookies/set', { query: { a: 'b' } }));
    await conforms(api.get('/cookies'));
  });

  it('for the session, bodies and auth', async () => {
    const { user, bearerToken, apiKey } = server.credentials;
    await conforms(api.get('/me'));
    await conforms(api.post('/login', { form: { username: user.username, password: 'wrong' } }));
    await conforms(
      api.post('/login', { json: { username: user.username, password: user.password } }),
    );
    await conforms(
      api.post('/login', {
        query: { next: '/me' },
        json: { username: user.username, password: user.password },
      }),
    );
    await conforms(api.get('/me'));
    await conforms(api.post('/logout'));
    await conforms(api.post('/form', { form: { a: ['1', '2'] } }));
    await conforms(
      api.post('/upload', {
        multipart: { a: '1', f: { data: Buffer.from('x'), filename: 'f.txt' } },
      }),
    );
    await conforms(api.get('/auth/basic'));
    await conforms(
      api.get('/auth/basic', {
        headers: {
          authorization: `Basic ${Buffer.from(`${user.username}:${user.password}`).toString('base64')}`,
        },
      }),
    );
    await conforms(
      api.get('/auth/bearer', { headers: { authorization: `Bearer ${bearerToken}` } }),
    );
    await conforms(api.get('/auth/bearer'));
    await conforms(api.get('/auth/api-key', { headers: { 'x-api-key': apiKey } }));
    await conforms(api.get('/auth/api-key', { query: { api_key: 'wrong' } }));
    const { id, secret } = server.credentials.confidentialClient;
    await conforms(
      api.post('/oauth/token', {
        form: { grant_type: 'client_credentials', client_id: id, client_secret: secret },
      }),
    );
    await conforms(
      api.post('/oauth/token', {
        form: { grant_type: 'client_credentials', client_id: id, client_secret: 'x' },
      }),
    );
    await conforms(
      api.post('/oauth/token', {
        form: { grant_type: 'refresh_token', client_id: server.credentials.publicClient.id },
      }),
    );
    await conforms(
      api.get('/oauth/authorize', {
        query: {
          response_type: 'code',
          client_id: server.credentials.publicClient.id,
          redirect_uri: 'http://127.0.0.1:1/cb',
        },
      }),
    );
    await answers(
      api.get('/oauth/authorize', {
        query: { response_type: 'code', client_id: 'x', redirect_uri: 'x' },
      }),
    );
  });

  it('for orders', async () => {
    await conforms(api.post('/orders', { json: { sku: 'TSHIRT-M', qty: 2 } }));
    await conforms(
      api.post('/orders', {
        json: { sku: 'TSHIRT-M', qty: 2 },
        headers: { 'idempotency-key': 'k' },
      }),
    );
    await conforms(
      api.post('/orders', {
        json: { sku: 'TSHIRT-M', qty: 2 },
        headers: { 'idempotency-key': 'k' },
      }),
    );
    await conforms(api.get('/orders'));
    await conforms(api.get('/orders', { query: { state: 'pending', limit: 1 } }));
    await answers(api.get('/orders', { query: { limit: 0 } }));
    await conforms(api.get('/orders/1'));
    await conforms(api.put('/orders/1', { json: { sku: 'MUG', qty: 1 } }));
    await conforms(api.patch('/orders/1', { json: { qty: 4 } }));
    await conforms(api.post('/orders/1/pay'));
    await conforms(api.patch('/orders/1', { json: { qty: 5 } }));
    await conforms(api.post('/orders/1/cancel'));
    await conforms(api.post('/orders/2/cancel'));
    await conforms(api.delete('/orders/1'));
    await conforms(api.get('/orders/1'));
    await conforms(api.delete('/orders/1'));
    // Invalid requests are answered as documented too; only the request check fails.
    const invalid = await api.post('/orders', { json: { sku: 'x' } });
    expect(spec.validateResponse(invalid).errors).toEqual([]);
    expect(spec.validateRequest({ method: 'POST', url: '/orders', json: { sku: 'x' } }).valid).toBe(
      false,
    );
  });
});
