import { PrismAssertionError, PrismError, registerSecret } from '@prismtest/core';
import { afterAll, beforeAll, beforeEach, describe, expect as vexpect, it } from 'vitest';

import { bearerAuth } from './auth.js';
import { createHttpClient, type HttpClient } from './client.js';
import { expect } from './expect.js';
import { createApiClient } from './fixture.js';
import {
  GraphQLResponseError,
  formatGraphQLError,
  formatGraphQLPath,
  graphqlOperationType,
  parseGraphQLResponse,
} from './graphql.js';
import { readRaw, startHandlerServer, type HandlerServer } from './test-utils/server.js';
import type { RequestMetrics } from './types.js';

/** What the stub received. */
interface Seen {
  method: string;
  url: string;
  headers: Record<string, string | string[] | undefined>;
  body: unknown;
}

let server: HandlerServer;
let client: HttpClient;
let seen: Seen[] = [];
/** Requests per operation name, so a test can make data change after N requests. */
const counts = new Map<string, number>();

const TOKEN = 'gql-secret-token-1234567890';

/**
 * A GraphQL stub: picks its answer from the operation name (or the query text for
 * anonymous operations); every answer is HTTP 200 unless the name says otherwise.
 */
beforeAll(async () => {
  server = await startHandlerServer((req, res) => {
    void readRaw(req).then((raw) => {
      const url = new URL(req.url ?? '/', 'http://x');
      let body: Record<string, unknown> = {};
      if (req.method === 'POST') body = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
      else {
        body = Object.fromEntries(url.searchParams);
        if (typeof body.variables === 'string') body.variables = JSON.parse(body.variables);
      }
      seen.push({ method: req.method ?? '', url: req.url ?? '', headers: req.headers, body });
      const name = String(body.operationName ?? body.query ?? '');
      const n = (counts.get(name) ?? 0) + 1;
      counts.set(name, n);
      const json = (status: number, value: unknown, type = 'application/json'): void => {
        res.writeHead(status, { 'content-type': type });
        res.end(JSON.stringify(value));
      };
      if (name.includes('Partial')) {
        json(200, {
          data: { order: null, orders: [{ id: '1', sku: null }] },
          errors: [
            {
              message: 'Order 9 not found.',
              path: ['order'],
              extensions: { code: 'NOT_FOUND' },
              locations: [{ line: 1, column: 3 }],
            },
            { message: 'SKU hidden.', path: ['orders', 0, 'sku'] },
          ],
        });
      } else if (name.includes('Fatal')) {
        json(200, { errors: [{ message: `Token ${TOKEN} is not allowed here.` }] });
      } else if (name.includes('Paid')) {
        json(200, { data: { order: { id: '1', state: n >= 3 ? 'PAID' : 'PENDING' } } });
      } else if (name.includes('Recovers')) {
        json(
          200,
          n >= 2
            ? { data: { health: 'ok' } }
            : { data: null, errors: [{ message: 'Warming up.' }] },
        );
      } else if (name.includes('Html')) {
        res.writeHead(502, { 'content-type': 'text/html' });
        res.end(`<html>Bad gateway ${TOKEN}</html>`);
      } else if (name.includes('NotGraphQL')) {
        json(401, { error: 'unauthenticated' });
      } else if (name.includes('BadRequest')) {
        json(
          400,
          {
            errors: [
              { message: 'Syntax Error: Unexpected <EOF>.', locations: [{ line: 1, column: 2 }] },
            ],
          },
          'application/graphql-response+json',
        );
      } else {
        json(200, { data: { echo: body.variables ?? null }, extensions: { cost: 1 } });
      }
    });
  });
  client = createHttpClient({ baseURL: server.url });
});

afterAll(async () => {
  await client.close();
  await server.close();
});

beforeEach(() => {
  seen = [];
  counts.clear();
});

describe('graphql()', () => {
  it('sends a query over POST as JSON to /graphql and reads data', async () => {
    const res = api().graphql({ query: '{ health }' });
    vexpect(await res.data()).toEqual({ echo: null });
    vexpect(seen[0]).toMatchObject({
      method: 'POST',
      url: '/graphql',
      body: { query: '{ health }' },
    });
    vexpect(seen[0]?.headers['content-type']).toBe('application/json');
    vexpect(seen[0]?.headers.accept).toBe('application/graphql-response+json, application/json');
    vexpect((await res).status).toBe(200);
  });

  it('sends a mutation with variables, operationName and extensions', async () => {
    const variables = { input: { sku: 'TSHIRT-M', qty: 2 } };
    const result = await api()
      .graphql({
        query: 'mutation Create($input: CreateOrderInput!) { createOrder(input: $input) { id } }',
        variables,
        operationName: 'Create',
        extensions: { persistedQuery: { version: 1 } },
      })
      .result();
    vexpect(seen[0]?.body).toEqual({
      query: 'mutation Create($input: CreateOrderInput!) { createOrder(input: $input) { id } }',
      variables,
      operationName: 'Create',
      extensions: { persistedQuery: { version: 1 } },
    });
    vexpect(result).toEqual({ data: { echo: variables }, extensions: { cost: 1 } });
  });

  it('sends queries over GET in the URL, and refuses mutations over GET before sending', async () => {
    await api().graphql({
      query: 'query Q($id: ID!) { order(id: $id) { id } }',
      variables: { id: '1' },
      operationName: 'Q',
      method: 'GET',
    });
    const url = new URL(seen[0]?.url ?? '', 'http://x');
    vexpect(seen[0]?.method).toBe('GET');
    vexpect(url.pathname).toBe('/graphql');
    vexpect(Object.fromEntries(url.searchParams)).toEqual({
      query: 'query Q($id: ID!) { order(id: $id) { id } }',
      variables: '{"id":"1"}',
      operationName: 'Q',
    });
    await vexpect(
      api().graphql({ query: 'query A { a } mutation B { b }', operationName: 'B', method: 'GET' }),
    ).rejects.toThrow("graphql() cannot send a mutation with method 'GET'");
    vexpect(seen).toHaveLength(1);
  });

  it('appends GET parameters to the query string of url, and masks secret-named variables', async () => {
    const res = await api().graphql({
      url: '/graphql?tenant=a',
      query: 'query Me($token: String!) { me(token: $token) { id } }',
      variables: { token: 'gql-var-secret-1', id: '7' },
      method: 'GET',
    });
    const url = new URL(seen[0]?.url ?? '', 'http://x');
    vexpect([...url.searchParams.keys()]).toEqual(['tenant', 'query', 'variables']);
    vexpect(url.searchParams.get('tenant')).toBe('a');
    vexpect(JSON.parse(url.searchParams.get('variables') ?? '')).toEqual({
      token: 'gql-var-secret-1',
      id: '7',
    });
    // The server got the value; logs and reports do not.
    const logged = new URL(res.request.url);
    vexpect(JSON.parse(logged.searchParams.get('variables') ?? '')).toEqual({
      token: '***',
      id: '7',
    });
    vexpect(JSON.stringify(res)).not.toContain('gql-var-secret-1');
  });

  it('takes another endpoint, keeps a user accept header and other request options', async () => {
    const other = createHttpClient({ baseURL: `${server.url}/api` });
    await other.graphql({
      query: '{ health }',
      url: '/v2/graphql',
      headers: { Accept: 'application/json', 'x-trace': 't' },
    });
    vexpect(seen[0]?.url).toBe('/api/v2/graphql');
    vexpect(seen[0]?.headers.accept).toBe('application/json');
    vexpect(seen[0]?.headers['x-trace']).toBe('t');
    await other.close();
  });

  it('names metrics after the operation unless a name is given', async () => {
    const names: (string | undefined)[] = [];
    const metered = api().extend({ onMetrics: (m: RequestMetrics) => names.push(m.name) });
    await metered.graphql({ query: 'query Orders { orders { id } }', operationName: 'Orders' });
    await metered.graphql({
      query: 'query Orders { orders { id } }',
      operationName: 'Orders',
      name: 'list',
    });
    await metered.graphql({ query: '{ health }' });
    vexpect(names).toEqual(['Orders', 'list', undefined]);
  });

  it('is on the api fixture client, with its headers, cookies and signal', async () => {
    const controller = new AbortController();
    const fixtureApi = createApiClient({
      baseUrl: server.url,
      headers: { 'x-tenant': 'acme' },
      signal: controller.signal,
    });
    fixtureApi.cookies?.setCookie('sid=s1; Path=/', `${server.url}/login`);
    vexpect(await fixtureApi.graphql({ query: '{ health }' }).data()).toEqual({ echo: null });
    vexpect(seen[0]?.headers['x-tenant']).toBe('acme');
    vexpect(seen[0]?.headers.cookie).toBe('sid=s1');
    controller.abort();
    await vexpect(fixtureApi.graphql({ query: '{ health }' })).rejects.toMatchObject({
      code: 'ABORTED',
    });
    vexpect(seen).toHaveLength(1);
    await fixtureApi.close();
  });

  it('refuses invalid options with a TypeError, without sending', async () => {
    const bad: [unknown, string][] = [
      [{}, 'graphql() needs a GraphQL document in `query`'],
      [{ query: '  ' }, 'graphql() needs a GraphQL document in `query`'],
      [{ query: '{ a }', method: 'PUT' }, "method must be 'POST' or 'GET'"],
      [{ query: '{ a }', variables: [1] }, 'option variables must be a plain object'],
      [{ query: '{ a }', operationName: '' }, 'operationName must be a non-empty string'],
      [{ query: '{ a }', json: {} }, 'remove `json`'],
    ];
    for (const [options, message] of bad) {
      await vexpect(api().graphql(options as never)).rejects.toThrow(message);
    }
    vexpect(seen).toHaveLength(0);
  });
});

describe('reading GraphQL responses', () => {
  it('rejects .data() on errors, naming each path and code, and keeps partial data in .result()', async () => {
    const partial = api().graphql({
      query: 'query Partial { order(id: 9) { id } orders { id sku } }',
      operationName: 'Partial',
    });
    const error = await partial.data().catch((e: unknown) => e);
    vexpect(error).toBeInstanceOf(GraphQLResponseError);
    vexpect((error as GraphQLResponseError).message).toBe(
      `POST ${server.url}/graphql returned 2 GraphQL errors (HTTP 200): order: Order 9 not found. (NOT_FOUND); orders[0].sku: SKU hidden. Use .result() to read partial data next to the errors.`,
    );
    vexpect((error as GraphQLResponseError).status).toBe(200);
    vexpect((error as GraphQLResponseError).data).toEqual({
      order: null,
      orders: [{ id: '1', sku: null }],
    });
    const result = await partial.result();
    vexpect(result.data).toEqual({ order: null, orders: [{ id: '1', sku: null }] });
    vexpect(result.errors?.map((e) => e.path)).toEqual([['order'], ['orders', 0, 'sku']]);
  });

  it('reads GraphQL errors sent with a 4xx status (application/graphql-response+json)', async () => {
    const res = await api().graphql({ query: '{', operationName: 'BadRequest' });
    vexpect(res.status).toBe(400);
    vexpect(parseGraphQLResponse(res).errors?.[0]?.message).toBe('Syntax Error: Unexpected <EOF>.');
  });

  it('refuses bodies that are not GraphQL responses, without quoting them', async () => {
    const html = api().graphql({ query: 'query Html { a }', operationName: 'Html' });
    const error = (await html.result().catch((e: unknown) => e)) as GraphQLResponseError;
    vexpect(error).toBeInstanceOf(GraphQLResponseError);
    vexpect(error.message).toBe(
      `POST ${server.url}/graphql did not return a GraphQL response (HTTP 502): the body is not JSON (content-type text/html, ${`<html>Bad gateway ${TOKEN}</html>`.length} bytes).`,
    );
    await vexpect(
      api().graphql({ query: 'query NotGraphQL { a }', operationName: 'NotGraphQL' }).data(),
    ).rejects.toThrow(
      'did not return a GraphQL response (HTTP 401): the body is not a GraphQL response: it has neither "data" nor "errors"',
    );
  });

  it('formats paths and errors', () => {
    vexpect(formatGraphQLPath(['orders', 0, 'items', 12, 'sku'])).toBe('orders[0].items[12].sku');
    vexpect(formatGraphQLPath([])).toBe('');
    vexpect(formatGraphQLError({ message: 'Boom.' })).toBe('Boom.');
    vexpect(
      formatGraphQLError({ message: 'No.', path: ['me'], extensions: { code: 'UNAUTHENTICATED' } }),
    ).toBe('me: No. (UNAUTHENTICATED)');
  });
});

describe('GraphQL assertions', () => {
  it('toHaveNoGraphQLErrors() fails on an errors array with HTTP 200, naming the paths', async () => {
    const partial = api().graphql({
      query: 'query Partial { order(id: 9) { id } }',
      operationName: 'Partial',
    });
    const error = await expect(partial)
      .toHaveNoGraphQLErrors()
      .catch((e: unknown) => e);
    vexpect(error).toBeInstanceOf(PrismAssertionError);
    vexpect((error as PrismAssertionError).message).toBe(
      `expect(POST ${server.url}/graphql).toHaveNoGraphQLErrors() failed. Expected: no GraphQL errors. ` +
        'Received: 2 GraphQL errors (HTTP 200): order: Order 9 not found. (NOT_FOUND); orders[0].sku: SKU hidden. ' +
        'This checked one response. To send the request again until it passes, pass a function: expect(() => api.get(…)).toHaveNoGraphQLErrors().',
    );
    vexpect((error as PrismAssertionError).actual).toEqual([
      'order: Order 9 not found. (NOT_FOUND)',
      'orders[0].sku: SKU hidden.',
    ]);
    await expect(api().graphql({ query: '{ health }' })).toHaveNoGraphQLErrors();
    await expect(partial).not.toHaveNoGraphQLErrors();
  });

  it('fails on bodies that are not GraphQL responses, with and without .not', async () => {
    const html = api().graphql({ query: 'query Html { a }', operationName: 'Html' });
    for (const assertion of [
      expect(html).toHaveNoGraphQLErrors(),
      expect(html).not.toHaveNoGraphQLErrors(),
    ]) {
      const error = (await assertion.catch((e: unknown) => e)) as PrismAssertionError;
      vexpect(error.message).toContain('Received: the body is not JSON (content-type text/html');
      vexpect(error.message).toContain('so it cannot be checked (fails with and without .not)');
      vexpect(error.message).not.toContain(TOKEN);
    }
  });

  it('toHaveGraphQLError() matches by message, RegExp, path and code', async () => {
    const partial = api().graphql({
      query: 'query Partial { order(id: 9) { id } }',
      operationName: 'Partial',
    });
    await expect(partial).toHaveGraphQLError();
    await expect(partial).toHaveGraphQLError('SKU hidden.');
    await expect(partial).toHaveGraphQLError(/not found/g);
    await expect(partial).toHaveGraphQLError({ path: 'order', code: 'NOT_FOUND' });
    await expect(partial).toHaveGraphQLError({ path: ['orders', 0, 'sku'] });
    await expect(partial).not.toHaveGraphQLError({ path: 'order', code: 'FORBIDDEN' });
    const error = (await expect(partial)
      .toHaveGraphQLError({ path: 'order', message: /forbidden/i })
      .catch((e: unknown) => e)) as PrismAssertionError;
    vexpect(error.message).toContain(
      'Expected: a GraphQL error with message matching /forbidden/i, path "order".',
    );
    vexpect(error.message).toContain(
      'Received: 2 GraphQL errors (HTTP 200): order: Order 9 not found. (NOT_FOUND)',
    );
    const none = (await expect(api().graphql({ query: '{ health }' }))
      .toHaveGraphQLError()
      .catch((e: unknown) => e)) as PrismAssertionError;
    vexpect(none.message).toContain(
      'Expected: a GraphQL error. Received: no GraphQL errors (HTTP 200).',
    );
  });

  it('toHaveGraphQLError() refuses an unusable expectation', async () => {
    const res = await api().graphql({ query: '{ health }' });
    for (const bad of [{}, { code: 1 }, { paths: 'x' }, { path: [{}] }, 3]) {
      const error = await expect(res)
        .toHaveGraphQLError(bad as never)
        .catch((e: unknown) => e);
      vexpect(error).toBeInstanceOf(PrismError);
      vexpect((error as PrismError).code).toBe('invalid-request');
    }
  });

  it('toHaveGraphQLData() checks a path under data and lists errors when it fails', async () => {
    const res = await api().graphql({
      query: 'query Partial { order(id: 9) { id } }',
      operationName: 'Partial',
    });
    await expect(res).toHaveGraphQLData('$.orders[0].id', '1');
    await expect(res).toHaveGraphQLData('$.orders', [{ id: '1', sku: null }]);
    await expect(res).not.toHaveGraphQLData('$.orders[0].id', /^2/);
    const error = (await expect(res)
      .toHaveGraphQLData('$.order.id')
      .catch((e: unknown) => e)) as PrismAssertionError;
    vexpect(error.message).toContain(
      'Expected: a value at data $.order.id. Received: nothing at data $.order.id (data $.order exists); 2 GraphQL errors (HTTP 200): order: Order 9 not found. (NOT_FOUND)',
    );
    const fatal = await api().graphql({ query: 'query Fatal { a }', operationName: 'Fatal' });
    const noData = (await expect(fatal)
      .toHaveGraphQLData('$.a')
      .catch((e: unknown) => e)) as PrismAssertionError;
    vexpect(noData.message).toContain('Received: data is missing; 1 GraphQL error (HTTP 200)');
  });

  it('retries data and error assertions with the function form', async () => {
    await expect((signal) =>
      api().graphql({
        query: 'query Paid { order(id: 1) { state } }',
        operationName: 'Paid',
        signal,
      }),
    ).toHaveGraphQLData('$.order.state', 'PAID', { timeoutMs: 5_000 });
    vexpect(counts.get('Paid')).toBe(3);
    await expect((signal) =>
      api().graphql({ query: 'query Recovers { health }', operationName: 'Recovers', signal }),
    ).toHaveNoGraphQLErrors({ timeoutMs: 5_000 });
    vexpect(counts.get('Recovers')).toBe(2);
    const error = (await expect((signal) =>
      api().graphql({
        query: 'query Partial { order(id: 9) { id } }',
        operationName: 'Partial',
        signal,
      }),
    )
      .toHaveNoGraphQLErrors({ timeoutMs: 120 })
      .catch((e: unknown) => e)) as PrismAssertionError;
    vexpect(error.message).toMatch(
      /toHaveNoGraphQLErrors\(\) failed after .* \(timeout 120ms, \d+ requests\)/,
    );
    vexpect(error.message).toContain('order: Order 9 not found. (NOT_FOUND)');
  });

  it('masks auth headers in the request, errors and assertion failures', async () => {
    registerSecret(TOKEN);
    const authed = api().extend({ middleware: [bearerAuth(TOKEN)] });
    const res = await authed.graphql({ query: 'query Fatal { a }', operationName: 'Fatal' });
    vexpect(seen[0]?.headers.authorization).toBe(`Bearer ${TOKEN}`);
    vexpect(res.request.headers.authorization).toBe('Bearer ***');
    vexpect(JSON.stringify(res)).not.toContain(TOKEN);
    const dataError = (await authed
      .graphql({ query: 'query Fatal { a }', operationName: 'Fatal' })
      .data()
      .catch((e: unknown) => e)) as GraphQLResponseError;
    vexpect(dataError.message).toContain('Token *** is not allowed here.');
    vexpect(dataError.request.headers.authorization).toBe('Bearer ***');
    const failure = (await expect(res)
      .toHaveNoGraphQLErrors()
      .catch((e: unknown) => e)) as PrismAssertionError;
    vexpect(failure.message).toContain(
      'Received: 1 GraphQL error (HTTP 200): Token *** is not allowed here.',
    );
    vexpect(
      JSON.stringify({
        message: failure.message,
        actual: failure.actual,
        details: failure.details,
      }),
    ).not.toContain(TOKEN);
  });
});

describe('graphqlOperationType', () => {
  it('finds the selected operation’s type', () => {
    vexpect(graphqlOperationType('{ a }', undefined)).toBe('query');
    vexpect(graphqlOperationType('mutation { a }', undefined)).toBe('mutation');
    vexpect(graphqlOperationType('subscription S { a }', 'S')).toBe('subscription');
    vexpect(graphqlOperationType('query A { a } mutation B { b }', 'B')).toBe('mutation');
    vexpect(graphqlOperationType('query A { a } mutation B { b }', 'A')).toBe('query');
    vexpect(graphqlOperationType('query A { a } mutation B { b }', undefined)).toBeUndefined();
    vexpect(graphqlOperationType('query A { a }', 'Nope')).toBeUndefined();
  });

  it('is not fooled by comments, strings, fragments, directives or object values', () => {
    const doc = `
      # mutation Hidden { x }
      fragment F on Query { mutation: a(s: "mutation { }") }
      query Q($o: In = { mutation: 1 }) @dir(if: true) {
        ...F
        b(s: """ mutation X { } \\""" """)
      }
    `;
    vexpect(graphqlOperationType(doc, undefined)).toBe('query');
    vexpect(graphqlOperationType(doc, 'Q')).toBe('query');
    vexpect(graphqlOperationType('mutation @dir { a }', undefined)).toBe('mutation');
    vexpect(graphqlOperationType('mutation @ dir { a }', 'dir')).toBeUndefined();
    vexpect(graphqlOperationType('mutation M @ dir(x: 1) { a }', 'M')).toBe('mutation');
  });

  it('gives up on documents it cannot read, so the server decides', () => {
    vexpect(graphqlOperationType('mutation { a', undefined)).toBeUndefined();
    vexpect(graphqlOperationType('{ a(s: "open) }', undefined)).toBeUndefined();
    vexpect(graphqlOperationType('{ a(s: """open) }', undefined)).toBeUndefined();
  });
});

function api(): HttpClient {
  return client;
}
