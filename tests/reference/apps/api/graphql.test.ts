import { createHttpClient, type HttpClient } from '@prismtest/api';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { execute, parse, printSchema, type GraphQLContext, type GraphQLResult } from './graphql.ts';
import { OrderStore } from './orders.ts';
import { startReferenceApi, type ReferenceApiServer } from './server.ts';

function context(): GraphQLContext {
  return { orders: new OrderStore(() => Date.UTC(2026, 11, 30)), principal: undefined };
}

function run(
  query: string,
  variables?: Record<string, unknown>,
  operationName?: string,
  ctx = context(),
): GraphQLResult {
  return execute({ query, variables, operationName }, ctx);
}

describe('parser', () => {
  it('reads operations, variables, aliases, arguments of every kind, fragments and directives', () => {
    const doc = parse(`
      # a comment
      query Q($id: ID!, $n: [Int!] = [1, 2], $o: CreateOrderInput) @x {
        a: order(id: $id) { ...F ... on Order { qty } ... @include(if: true) { sku } }
        b: orders(state: PAID, first: 10) { id }
        c: x(s: "q\\"\\u00e9\\n", f: -1.5e3, b: false, n: null, l: [1 2], o: { a: 1 })
        d: y(s: """
            block
              indented
        """)
      }
      fragment F on Order { id }
      mutation M { deleteOrder(id: 1) }
    `);
    expect(doc.operations.map((o) => [o.operation, o.name])).toEqual([
      ['query', 'Q'],
      ['mutation', 'M'],
    ]);
    expect(doc.operations[0]?.variables.map((v) => v.name)).toEqual(['id', 'n', 'o']);
    expect([...doc.fragments.keys()]).toEqual(['F']);
  });

  it('reports syntax errors with a 1-based location', () => {
    const result = run('{\n  order(id: "1") {\n    id\n');
    expect(result).toEqual({
      errors: [
        {
          message: 'Syntax Error: Expected "}", found <EOF>.',
          locations: [{ line: 4, column: 1 }],
          extensions: { code: 'GRAPHQL_PARSE_FAILED' },
        },
      ],
    });
    expect(run('{ a(x: 1x) }').errors?.[0]?.message).toBe('Syntax Error: Invalid number "1x".');
    expect(run('').errors?.[0]?.message).toContain('the document is empty');
    expect(run('{ a(s: "open) }').errors?.[0]?.message).toBe('Syntax Error: Unterminated string.');
    expect(run('{ }').errors?.[0]?.message).toBe('Syntax Error: A selection set cannot be empty.');
  });
});

describe('execution', () => {
  it('runs queries with aliases, fragments, directives and __typename', () => {
    const ctx = context();
    ctx.orders.create({ sku: 'A', qty: 1 });
    ctx.orders.create({ sku: 'B', qty: 2 });
    const result = run(
      `query($skip: Boolean!) {
        first: order(id: 1) { ...F __typename }
        all: orders { id qty @skip(if: $skip) ... on Order { sku } }
        health
      }
      fragment F on Order { id sku state createdAt }`,
      { skip: true },
      undefined,
      ctx,
    );
    expect(result).toEqual({
      data: {
        first: {
          id: '1',
          sku: 'A',
          state: 'PENDING',
          createdAt: '2026-12-30T00:00:00.000Z',
          __typename: 'Order',
        },
        all: [
          { id: '1', sku: 'A' },
          { id: '2', sku: 'B' },
        ],
        health: 'ok',
      },
    });
  });

  it('runs mutations with variables, coercing input objects and enums', () => {
    const ctx = context();
    const created = run(
      'mutation Create($input: CreateOrderInput!) { createOrder(input: $input) { id qty state } }',
      { input: { sku: 'TSHIRT-M', qty: 2 } },
      undefined,
      ctx,
    );
    expect(created).toEqual({ data: { createOrder: { id: '1', qty: 2, state: 'PENDING' } } });
    expect(run('mutation { payOrder(id: "1") { state } }', undefined, undefined, ctx).data).toEqual(
      {
        payOrder: { state: 'PAID' },
      },
    );
    expect(
      run('query($s: OrderState) { orders(state: $s) { id } }', { s: 'PAID' }, undefined, ctx).data,
    ).toEqual({
      orders: [{ id: '1' }],
    });
    expect(
      run('mutation { updateOrder(id: 1, input: { qty: 3 }) { qty } }', undefined, undefined, ctx)
        .errors?.[0]?.extensions,
    ).toEqual({ code: 'CONFLICT' });
    expect(run('mutation { deleteOrder(id: 1) }', undefined, undefined, ctx).data).toEqual({
      deleteOrder: true,
    });
  });

  it('picks the operation by operationName and needs one when there are several', () => {
    const doc = 'query A { health } query B { failing }';
    expect(run(doc, undefined, 'A')).toEqual({ data: { health: 'ok' } });
    expect(run(doc).errors?.[0]?.message).toBe(
      'Must provide operation name if query contains multiple operations.',
    );
    expect(run(doc, undefined, 'C').errors?.[0]?.message).toBe('Unknown operation named "C".');
  });

  it('returns field errors with paths next to partial data', () => {
    const result = run('{ health missing: order(id: "9") { id } failing }');
    expect(result).toEqual({
      data: { health: 'ok', missing: null, failing: null },
      errors: [
        {
          message: 'Order 9 not found.',
          locations: [{ line: 1, column: 10 }],
          path: ['missing'],
          extensions: { code: 'NOT_FOUND' },
        },
        {
          message: 'This field always fails.',
          locations: [{ line: 1, column: 41 }],
          path: ['failing'],
          extensions: { code: 'FAILING_FIELD' },
        },
      ],
    });
  });

  it('propagates null from a non-null field to the nearest nullable parent', () => {
    const result = run('mutation { createOrder(input: { sku: "lower", qty: 1 }) { id } }');
    expect(result.data).toBeNull();
    expect(result.errors).toEqual([
      expect.objectContaining({ path: ['createOrder'], extensions: { code: 'BAD_USER_INPUT' } }),
    ]);
  });

  it('validates fields, arguments, fragments and variables before running anything', () => {
    const ctx = context();
    const messages = (query: string, variables?: Record<string, unknown>): string[] =>
      (run(query, variables, undefined, ctx).errors ?? []).map((e) => e.message);
    expect(messages('{ order(id: 1) { id nope } }')).toEqual([
      'Cannot query field "nope" on type "Order".',
    ]);
    expect(messages('{ order { id } }')).toEqual([
      'Field "Query.order" argument "id" of type "ID!" is required, but it was not provided.',
    ]);
    expect(messages('{ order(id: 1, x: 2) { id } }')).toEqual([
      'Unknown argument "x" on Field "Query.order".',
    ]);
    expect(messages('{ order(id: 1) }')).toEqual([
      'Field "order" of type "Order" must have a selection of subfields.',
    ]);
    expect(messages('{ health { x } }')).toEqual([
      'Field "health" must not have a selection since type "String!" has no subfields.',
    ]);
    expect(messages('{ order(id: 1) { ...Nope } }')).toEqual(['Unknown fragment "Nope".']);
    expect(messages('{ order(id: 1) { ... on User { username } } }')).toEqual([
      'Fragment cannot be spread here as objects of type "Order" can never be of type "User".',
    ]);
    expect(messages('{ order(id: $id) { id } }')).toEqual(['Variable "$id" is not defined.']);
    expect(messages('{ orders(state: "PAID") { id } }')).toEqual([
      'Argument "state": OrderState cannot represent the value.',
    ]);
    expect(messages('{ __schema { types { name } } }')[0]).toContain(
      'Introspection is not supported',
    );
    expect(messages('subscription { health }')).toEqual(['Subscriptions are not supported.']);
    expect(messages('query($id: ID!) { order(id: $id) { id } }')).toEqual([
      'Variable "$id" of required type "ID!" was not provided.',
    ]);
    expect(messages('query($id: ID!) { order(id: $id) { id } }', { id: true })).toEqual([
      'Variable "$id": ID cannot represent true.',
    ]);
    expect(
      messages('mutation($i: CreateOrderInput!) { createOrder(input: $i) { id } }', {
        i: { sku: 'A' },
      }),
    ).toEqual(['Variable "$i": field "qty" of required type "Int!" was not provided.']);
    expect(ctx.orders.list()).toEqual([]);
  });
});

describe('SDL', () => {
  it('describes the schema the executor runs', () => {
    const sdl = printSchema();
    expect(sdl).toContain('  order(id: ID!): Order\n');
    expect(sdl).toContain('  orders(state: OrderState, first: Int = 50): [Order!]!\n');
    expect(sdl).toContain('  createOrder(input: CreateOrderInput!): Order!\n');
    expect(sdl).toContain('enum OrderState {\n  PENDING\n  PAID\n  CANCELLED\n}');
    expect(sdl).toContain('input CreateOrderInput {\n  sku: String!\n  qty: Int!\n}');
  });
});

describe('over HTTP', () => {
  let server: ReferenceApiServer;
  let api: HttpClient;

  beforeEach(async () => {
    server = await startReferenceApi();
    api = createHttpClient({ baseURL: server.url, cookies: true });
  });

  afterEach(async () => {
    await api.close();
    await server.close();
  });

  it('answers POST and GET queries; mutations need POST', async () => {
    const created = await api.post('/graphql', {
      json: {
        query: 'mutation C($i: CreateOrderInput!) { createOrder(input: $i) { id } }',
        variables: { i: { sku: 'A', qty: 1 } },
        operationName: 'C',
      },
    });
    expect(created.status).toBe(200);
    expect(created.json()).toEqual({ data: { createOrder: { id: '1' } } });
    const read = await api.get('/graphql', {
      query: {
        query: 'query($id: ID!) { order(id: $id) { sku } }',
        variables: JSON.stringify({ id: '1' }),
      },
    });
    expect(read.json()).toEqual({ data: { order: { sku: 'A' } } });
    const viaGet = await api.get('/graphql', {
      query: { query: 'mutation { deleteOrder(id: 1) }' },
    });
    expect(viaGet.status).toBe(405);
    expect(viaGet.header('allow')).toBe('POST');
  });

  it('answers 200 with errors for GraphQL errors and 400 for requests it cannot read', async () => {
    const invalid = await api.post('/graphql', { json: { query: '{ nope }' } });
    expect(invalid.status).toBe(200);
    expect(invalid.json<GraphQLResult>().errors?.[0]?.message).toBe(
      'Cannot query field "nope" on type "Query".',
    );
    expect((await api.post('/graphql', { json: { variables: {} } })).status).toBe(400);
    expect(
      (await api.post('/graphql', { body: '{', headers: { 'content-type': 'application/json' } }))
        .status,
    ).toBe(400);
    expect((await api.post('/graphql', { body: '{ health }' })).status).toBe(415);
    expect((await api.get('/graphql')).status).toBe(400);
    expect(
      (await api.get('/graphql', { query: { query: '{ health }', variables: '[1]' } })).status,
    ).toBe(400);
  });

  it('resolves `me` from the session cookie or a bearer token', async () => {
    const anonymous = await api.post('/graphql', { json: { query: '{ me { username } }' } });
    expect(anonymous.json<GraphQLResult>().errors?.[0]?.extensions).toEqual({
      code: 'UNAUTHENTICATED',
    });
    await api.post('/login', {
      json: { username: 'ada', password: server.credentials.user.password },
    });
    expect((await api.post('/graphql', { json: { query: '{ me { username } }' } })).json()).toEqual(
      {
        data: { me: { username: 'ada' } },
      },
    );
    const fresh = createHttpClient({ baseURL: server.url });
    const bearer = await fresh
      .post('/graphql', {
        json: { query: '{ me { username } }' },
        headers: { authorization: `Bearer ${server.credentials.bearerToken}` },
      })
      .json();
    await fresh.close();
    expect(bearer).toEqual({ data: { me: { username: 'ada' } } });
  });

  it('serves the SDL', async () => {
    const res = await api.get('/graphql/schema.graphql');
    expect(res.header('content-type')).toBe('text/plain; charset=utf-8');
    expect(res.text()).toBe(printSchema());
  });
});
