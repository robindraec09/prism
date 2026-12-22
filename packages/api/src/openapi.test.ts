import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import { PrismAssertionError, PrismError, registerSecret } from '@prismtest/core';
import { afterAll, beforeAll, describe, expect as vexpect, it } from 'vitest';

import { createHttpClient, type HttpClient } from './client.js';
import { expect } from './expect.js';
import type { OpenApiSpec } from './openapi.js';
import {
  formatOpenApiError,
  loadOpenApi,
  type OpenApiDocument,
  type OpenApiResult,
} from './openapi.js';
import { readRaw, startHandlerServer, type HandlerServer } from './test-utils/server.js';

/** An OpenAPI 3.0 spec with the usual shapes: refs, nullable, readOnly, headers, parameters. */
const orders30 = {
  openapi: '3.0.3',
  info: { title: 'Orders', version: '1' },
  servers: [
    {
      url: 'https://{host}/{version}',
      variables: { host: { default: 'api.example.com' }, version: { default: 'v1' } },
    },
  ],
  paths: {
    '/orders': {
      get: {
        operationId: 'listOrders',
        parameters: [
          { name: 'limit', in: 'query', schema: { type: 'integer', minimum: 1, maximum: 100 } },
          {
            name: 'state',
            in: 'query',
            schema: { type: 'array', items: { type: 'string', enum: ['paid', 'pending'] } },
          },
          {
            name: 'ids',
            in: 'query',
            explode: false,
            schema: { type: 'array', items: { type: 'integer' } },
          },
          {
            name: 'filter',
            in: 'query',
            content: { 'application/json': { schema: { type: 'object', required: ['sku'] } } },
          },
          {
            name: 'X-Tenant',
            in: 'header',
            required: true,
            schema: { type: 'string', pattern: '^t_' },
          },
          { name: 'debug', in: 'cookie', schema: { type: 'boolean' } },
        ],
        responses: {
          '200': {
            description: 'ok',
            content: {
              'application/json': {
                schema: { type: 'array', items: { $ref: '#/components/schemas/Order' } },
              },
            },
          },
        },
      },
      post: {
        operationId: 'createOrder',
        requestBody: { $ref: '#/components/requestBodies/NewOrder' },
        responses: {
          '201': { $ref: '#/components/responses/Created' },
          '4XX': {
            description: 'client error',
            content: {
              'application/problem+json': { schema: { $ref: '#/components/schemas/Problem' } },
            },
          },
          default: { description: 'anything else' },
        },
      },
    },
    '/orders/new': {
      get: {
        operationId: 'newOrderForm',
        responses: { '200': { description: 'form', content: { 'text/html': {} } } },
      },
    },
    '/orders/{id}': {
      parameters: [{ $ref: '#/components/parameters/OrderId' }],
      get: {
        operationId: 'getOrder',
        responses: {
          '200': {
            description: 'ok',
            headers: {
              'X-Rate-Remaining': { required: true, schema: { type: 'integer', minimum: 0 } },
              'X-Trace': { $ref: '#/components/headers/Trace' },
            },
            content: { 'application/json': { schema: { $ref: '#/components/schemas/Order' } } },
          },
          '404': { description: 'missing' },
        },
      },
      put: {
        operationId: 'replaceOrder',
        // Overrides the path-level parameter of the same name.
        parameters: [
          { name: 'id', in: 'path', required: true, schema: { type: 'string', pattern: '^ord_' } },
        ],
        requestBody: {
          content: { 'application/json': { schema: { $ref: '#/components/schemas/Order' } } },
        },
        responses: { '204': { description: 'replaced' } },
      },
    },
  },
  components: {
    parameters: {
      OrderId: { name: 'id', in: 'path', required: true, schema: { type: 'integer', minimum: 1 } },
    },
    headers: { Trace: { schema: { type: 'string', minLength: 8 } } },
    requestBodies: {
      NewOrder: {
        required: true,
        content: { 'application/json': { schema: { $ref: '#/components/schemas/Order' } } },
      },
    },
    responses: {
      Created: {
        description: 'created',
        headers: { Location: { required: true, schema: { type: 'string' } } },
        content: { 'application/json': { schema: { $ref: '#/components/schemas/Order' } } },
      },
    },
    schemas: {
      Order: {
        type: 'object',
        required: ['id', 'sku', 'qty', 'password'],
        // An `id` inside an example must not be taken for a schema id.
        example: { id: 1, sku: 'TSHIRT-M', qty: 2 },
        'x-internal': { id: 'nope' },
        properties: {
          id: { type: 'integer', readOnly: true },
          sku: { type: 'string', minLength: 3 },
          qty: { type: 'integer', minimum: 1, maximum: 10, exclusiveMaximum: true },
          password: { type: 'string', writeOnly: true },
          note: { type: 'string', nullable: true },
          state: { type: 'string', enum: ['paid', 'pending'], nullable: true },
          customer: { nullable: true, allOf: [{ $ref: '#/components/schemas/Customer' }] },
          shipping: { $ref: '#/components/schemas/Address' },
          'gift wrap': { type: 'boolean' },
          createdAt: { type: 'string', format: 'date-time' },
          weight: { type: 'number', format: 'float' },
        },
      },
      Customer: { type: 'object', required: ['name'], properties: { name: { type: 'string' } } },
      Address: {
        type: 'object',
        nullable: true,
        required: ['city'],
        properties: { city: { type: 'string' } },
      },
      Problem: { type: 'object', required: ['title'], properties: { title: { type: 'string' } } },
      Node: {
        type: 'object',
        required: ['name'],
        properties: {
          name: { type: 'string' },
          children: { type: 'array', items: { $ref: '#/components/schemas/Node' } },
        },
      },
    },
  },
} as const;

/** The spec plus a recursive schema at `/tree`. */
const spec30Doc: OpenApiDocument = {
  ...orders30,
  paths: {
    ...orders30.paths,
    '/tree': {
      get: {
        responses: {
          '200': {
            description: 'tree',
            content: { 'application/json': { schema: { $ref: '#/components/schemas/Node' } } },
          },
        },
      },
    },
  },
};

const spec30 = loadOpenApi(spec30Doc);

const order = { id: 7, sku: 'TSHIRT-M', qty: 2 };

function lines(result: OpenApiResult): string[] {
  return result.errors.map(formatOpenApiError);
}

describe('loadOpenApi', () => {
  it('reads a JSON file by path and by file URL, and refuses YAML, bad JSON and Swagger 2.0', () => {
    const dir = mkdtempSync(join(tmpdir(), 'prism-openapi-'));
    try {
      const file = join(dir, 'openapi.json');
      writeFileSync(file, JSON.stringify(spec30Doc));
      vexpect(loadOpenApi(file).version).toBe('3.0.3');
      vexpect(
        loadOpenApi(pathToFileURL(file)).findOperation('GET', '/v1/orders/1')?.operationId,
      ).toBe('getOrder');

      vexpect(() => loadOpenApi(join(dir, 'openapi.yaml'))).toThrow(
        /is YAML\. loadOpenApi\(\) reads JSON files only/,
      );
      writeFileSync(join(dir, 'bad.json'), '{ "openapi": ');
      vexpect(() => loadOpenApi(join(dir, 'bad.json'))).toThrow(/is not valid JSON/);
      vexpect(() => loadOpenApi(join(dir, 'missing.json'))).toThrow(/could not be read/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    vexpect(() => loadOpenApi({ swagger: '2.0', paths: {} })).toThrow(/Swagger 2\.0 document/);
    vexpect(() => loadOpenApi({ openapi: '4.0.0', paths: {} })).toThrow(
      /Only OpenAPI 3\.0 and 3\.1/,
    );
    vexpect(() => loadOpenApi({ openapi: '3.1.0', paths: [] })).toThrow(
      vexpect.objectContaining({
        code: 'invalid-request',
        message: 'The OpenAPI spec\'s "paths" must be an object.',
      }),
    );
    vexpect(() => loadOpenApi({ openapi: '3.1.0', paths: [] })).toThrow(PrismError);
  });

  it('refuses references to other documents when loading, naming the place', () => {
    vexpect(() =>
      loadOpenApi({
        openapi: '3.0.3',
        paths: {
          '/a': {
            get: {
              responses: {
                '200': {
                  description: 'x',
                  content: { 'application/json': { schema: { $ref: 'common.json#/Thing' } } },
                },
              },
            },
          },
        },
      }),
    ).toThrow(
      'The OpenAPI spec refers to another document ("common.json#/Thing" at #/paths/~1a/get/responses/200/content/application~1json/schema). Only references inside the spec (#/components/…) are supported; bundle the spec into one file first.',
    );
  });

  it('fails with invalid-request when a $ref points to nothing', () => {
    const spec = loadOpenApi({
      openapi: '3.1.0',
      paths: {
        '/a': {
          get: {
            responses: {
              '200': {
                description: 'x',
                content: { 'application/json': { schema: { $ref: '#/components/schemas/Gone' } } },
              },
            },
          },
        },
      },
    });
    vexpect(() =>
      spec.validateResponse({ method: 'GET', url: '/a', status: 200, json: {} }),
    ).toThrow(
      /The OpenAPI spec's schema at #\/paths\/~1a\/get\/responses\/200\/content\/application~1json\/schema could not be used: Unresolved \$ref "#\/components\/schemas\/Gone"\./,
    );
    vexpect(() =>
      loadOpenApi({ openapi: '3.1.0', jsonSchemaDialect: 'https://example.com/mine', paths: {} }),
    ).toThrow(/jsonSchemaDialect "https:\/\/example.com\/mine" is not supported/);
  });

  it('does not change the document it is given', () => {
    const copy = structuredClone(spec30Doc);
    const spec = loadOpenApi(copy);
    spec.validateResponse({ method: 'GET', url: '/v1/orders/1', status: 200, json: { qty: 0 } });
    spec.validateRequest({ method: 'POST', url: '/v1/orders', json: {} });
    vexpect(copy).toStrictEqual(structuredClone(spec30Doc));
    vexpect(spec.document).toBe(copy);
  });
});

describe('OpenApiSpec.findOperation', () => {
  it('matches path templates, strips server base paths and prefers concrete paths', () => {
    vexpect(spec30.findOperation('get', 'https://api.example.com/v1/orders/42')).toEqual({
      method: 'GET',
      path: '/orders/{id}',
      operationId: 'getOrder',
      pathParams: { id: '42' },
    });
    vexpect(spec30.findOperation('GET', '/v1/orders/new')?.operationId).toBe('newOrderForm');
    // Without the server's base path too.
    vexpect(spec30.findOperation('GET', '/orders/a%20b')?.pathParams).toEqual({ id: 'a b' });
    vexpect(spec30.findOperation('DELETE', '/v1/orders/1')).toBeUndefined();
    vexpect(spec30.findOperation('GET', '/v1/customers')).toBeUndefined();
  });

  it('uses the basePath option instead of servers, and follows path item $refs', () => {
    const spec = loadOpenApi(
      {
        openapi: '3.1.0',
        paths: { '/files/{name}.json': { $ref: '#/components/pathItems/File' } },
        components: {
          pathItems: {
            File: { get: { operationId: 'getFile', responses: { '200': { description: 'x' } } } },
          },
        },
      },
      { basePath: 'api/v2/' },
    );
    vexpect(spec.findOperation('GET', '/api/v2/files/report.json')).toEqual({
      method: 'GET',
      path: '/files/{name}.json',
      operationId: 'getFile',
      pathParams: { name: 'report' },
    });
    vexpect(spec.findOperation('GET', '/api/v2files/report.json')).toBeUndefined();
  });

  it('says why no operation matched', () => {
    vexpect(
      lines(spec30.validateResponse({ method: 'PATCH', url: '/v1/orders/1', status: 200 })),
    ).toEqual([
      'response: The spec has no PATCH operation for /orders/{id} (it has GET, PUT), so PATCH /v1/orders/1 cannot be checked.',
    ]);
    vexpect(lines(spec30.validateRequest({ method: 'GET', url: '/v2/x' }))).toEqual([
      'request: No path in the spec matches GET /v2/x (tried with base path /v1 and without). Check the URL, or set the basePath option of loadOpenApi().',
    ]);
  });
});

describe('OpenApiSpec.validateResponse (OpenAPI 3.0)', () => {
  const get = (
    json: unknown,
    headers: Record<string, string> = { 'x-rate-remaining': '5' },
  ): OpenApiResult =>
    spec30.validateResponse({ method: 'GET', url: '/v1/orders/7', status: 200, json, headers });

  it('accepts a matching response, with nullable values and a missing writeOnly property', () => {
    const result = get({ ...order, note: null, state: null, customer: null, shipping: null });
    vexpect(result).toEqual({
      valid: true,
      operation: {
        method: 'GET',
        path: '/orders/{id}',
        operationId: 'getOrder',
        pathParams: { id: '7' },
      },
      errors: [],
    });
    vexpect(
      get({ ...order, state: 'paid', customer: { name: 'Ada' }, shipping: { city: 'Oslo' } }).valid,
    ).toBe(true);
  });

  it('reports body errors with JSON pointers, JSON paths and spec locations through $refs', () => {
    const result = get({
      id: 7,
      sku: 'TS',
      qty: 10,
      state: 'lost',
      customer: { name: 5 },
      'gift wrap': 'yes',
      createdAt: 'yesterday',
    });
    vexpect(lines(result)).toEqual([
      'response body /sku: String is too short (2 < 3). (#/components/schemas/Order/properties/sku/minLength)',
      'response body /qty: 10 is greater than or equal to  10. (#/components/schemas/Order/properties/qty/maximum)',
      'response body /state: Instance does not match any of ["paid","pending",null]. (#/components/schemas/Order/properties/state/enum)',
      'response body /customer/name: Instance type "number" is invalid. Expected "string". (#/components/schemas/Customer/properties/name/type)',
      'response body /gift wrap: Instance type "string" is invalid. Expected "boolean". (#/components/schemas/Order/properties/gift wrap/type)',
      'response body /createdAt: String does not match format "date-time". (#/components/schemas/Order/properties/createdAt/format)',
    ]);
    vexpect(result.errors[4]).toMatchObject({
      source: 'response',
      in: 'body',
      pointer: '/gift wrap',
      path: "$['gift wrap']",
      keyword: 'type',
    });
  });

  it('keeps nullable to the schemas that say so, and does not check OpenAPI-only formats', () => {
    vexpect(lines(get({ ...order, sku: null, weight: 1.5 }))).toEqual([
      'response body /sku: Instance type "null" is invalid. Expected "string". (#/components/schemas/Order/properties/sku/type)',
    ]);
  });

  it('follows recursive schemas', () => {
    const tree = (json: unknown): string[] =>
      lines(spec30.validateResponse({ method: 'GET', url: '/tree', status: 200, json }));
    vexpect(tree({ name: 'a', children: [{ name: 'b', children: [{ name: 'c' }] }] })).toEqual([]);
    vexpect(tree({ name: 'a', children: [{ name: 'b', children: [{}] }] })).toEqual([
      'response body /children/0/children/0: Instance does not have required property "name". (#/components/schemas/Node/required)',
    ]);
  });

  it('checks documented headers, also through a $ref', () => {
    vexpect(lines(get(order, {}))).toEqual([
      'response header "X-Rate-Remaining": Required response header "X-Rate-Remaining" is missing. (#/paths/~1orders~1{id}/get/responses/200/headers/X-Rate-Remaining/required)',
    ]);
    vexpect(lines(get(order, { 'X-RATE-REMAINING': '-1', 'x-trace': 'short' }))).toEqual([
      'response header "X-Rate-Remaining": -1 is less than  0. (#/paths/~1orders~1{id}/get/responses/200/headers/X-Rate-Remaining/schema/minimum)',
      'response header "X-Trace": String is too short (5 < 8). (#/components/headers/Trace/schema/minLength)',
    ]);
  });

  it('picks the response by exact status, then range, then default', () => {
    const post = (
      status: number,
      extra: Partial<{ json: unknown; headers: Record<string, string>; body: string }>,
    ): string[] =>
      lines(spec30.validateResponse({ method: 'POST', url: '/v1/orders', status, ...extra }));
    vexpect(post(201, { json: order, headers: { location: '/orders/7' } })).toEqual([]);
    vexpect(post(201, { json: order })).toEqual([
      'response header "Location": Required response header "Location" is missing. (#/components/responses/Created/headers/Location/required)',
    ]);
    vexpect(
      post(422, {
        body: '{"title":"bad"}',
        headers: { 'content-type': 'application/problem+json' },
      }),
    ).toEqual([]);
    vexpect(
      post(409, {
        body: '{}',
        headers: { 'content-type': 'application/problem+json; charset=utf-8' },
      }),
    ).toEqual([
      'response body: Instance does not have required property "title". (#/components/schemas/Problem/required)',
    ]);
    vexpect(post(500, {})).toEqual([]);
    vexpect(
      lines(spec30.validateResponse({ method: 'GET', url: '/v1/orders/1', status: 500 })),
    ).toEqual([
      'response: Status 500 is not documented for GET /orders/{id} (documented: 200, 404). (#/paths/~1orders~1{id}/get/responses)',
    ]);
  });

  it('checks the content type and that a JSON body is JSON', () => {
    const res = (headers: Record<string, string>, body?: string): string[] =>
      lines(
        spec30.validateResponse({
          method: 'GET',
          url: '/v1/orders/1',
          status: 200,
          headers: { 'x-rate-remaining': '1', ...headers },
          ...(body === undefined ? {} : { body }),
        }),
      );
    vexpect(res({ 'content-type': 'text/plain' }, 'hi')).toEqual([
      'response: Content type text/plain is not documented for this response (documented: application/json). (#/paths/~1orders~1{id}/get/responses/200/content)',
    ]);
    vexpect(res({}, '{}')).toEqual([
      'response: The response body has no content-type header (documented: application/json). (#/paths/~1orders~1{id}/get/responses/200/content)',
    ]);
    vexpect(res({ 'content-type': 'application/json' }, '{"id":')).toEqual([
      'response body: The response body is not JSON (content-type application/json, 6 bytes).',
    ]);
    vexpect(
      lines(
        spec30.validateResponse({
          method: 'GET',
          url: '/v1/orders/1',
          status: 404,
          body: 'gone',
          headers: { 'content-type': 'text/plain' },
        }),
      ),
    ).toEqual([
      'response body: The spec documents no body for this response, but it has one. (#/paths/~1orders~1{id}/get/responses/404)',
    ]);
    vexpect(
      lines(spec30.validateResponse({ method: 'GET', url: '/v1/orders/1', status: 404 })),
    ).toEqual([]);
    // Non-JSON media types are checked by content type only.
    vexpect(
      lines(
        spec30.validateResponse({
          method: 'GET',
          url: '/v1/orders/new',
          status: 200,
          body: '<form>',
          headers: { 'content-type': 'text/html; charset=utf-8' },
        }),
      ),
    ).toEqual([]);
  });
});

describe('OpenApiSpec.validateResponse (OpenAPI 3.1)', () => {
  const spec31 = loadOpenApi({
    openapi: '3.1.0',
    paths: {
      '/items/{id}': {
        get: {
          parameters: [
            { name: 'id', in: 'path', required: true, schema: { type: ['integer', 'null'] } },
          ],
          responses: {
            '2XX': {
              description: 'ok',
              content: {
                'application/*': {
                  schema: {
                    $ref: '#/components/schemas/Item',
                    description: 'siblings of $ref apply in 3.1',
                    required: ['price'],
                  },
                },
              },
            },
          },
        },
      },
    },
    components: {
      schemas: {
        Item: {
          type: 'object',
          required: ['name'],
          properties: {
            name: { type: ['string', 'null'] },
            price: { type: 'number', exclusiveMinimum: 0 },
            secret: false,
            nullable: { type: 'boolean' },
          },
          unevaluatedProperties: false,
        },
      },
    },
  });

  it('validates with draft 2020-12: type arrays, numeric exclusiveMinimum, false schemas, $ref siblings', () => {
    const res = (json: unknown): string[] =>
      lines(
        spec31.validateResponse({
          method: 'GET',
          url: '/items/1',
          status: 200,
          json,
          headers: { 'content-type': 'application/vnd.item+json' },
        }),
      );
    vexpect(res({ name: null, price: 1, nullable: true })).toEqual([]);
    vexpect(res({ name: 'a', price: 0, secret: 1, extra: 2 })).toEqual([
      'response body /price: 0 is less than 0. (#/components/schemas/Item/properties/price/exclusiveMinimum)',
      'response body: Property "secret" is not allowed. (#/components/schemas/Item/properties/secret)',
      'response body: Property "extra" is not allowed. (#/components/schemas/Item/unevaluatedProperties)',
    ]);
    vexpect(res({ name: 'a' })).toEqual([
      'response body: Instance does not have required property "price". (#/paths/~1items~1{id}/get/responses/2XX/content/application~1*/schema/required)',
    ]);
  });

  it('does not convert `nullable` in 3.1 (it is not a keyword there)', () => {
    const spec = loadOpenApi({
      openapi: '3.1.0',
      paths: {
        '/a': {
          get: {
            responses: {
              '200': {
                description: 'x',
                content: { 'application/json': { schema: { type: 'string', nullable: true } } },
              },
            },
          },
        },
      },
    });
    vexpect(
      lines(spec.validateResponse({ method: 'GET', url: '/a', status: 200, json: null })),
    ).toEqual([
      'response body: Instance type "null" is invalid. Expected "string". (#/paths/~1a/get/responses/200/content/application~1json/schema/type)',
    ]);
  });
});

describe('OpenApiSpec: review findings (P0-25c-1 round 2)', () => {
  const json = (schema: unknown): unknown => ({ 'application/json': { schema } });

  it('indexes a default response whose schema is a $ref', () => {
    const spec = loadOpenApi({
      openapi: '3.0.3',
      paths: {
        '/a': {
          get: {
            responses: {
              '200': { description: 'ok' },
              default: {
                description: 'error',
                content: json({ $ref: '#/components/schemas/Err' }),
              },
            },
          },
        },
      },
      components: {
        schemas: {
          Err: { type: 'object', required: ['code'], properties: { code: { type: 'integer' } } },
        },
      },
    });
    const res = (json_: unknown): string[] =>
      lines(spec.validateResponse({ method: 'GET', url: '/a', status: 500, json: json_ }));
    vexpect(res({ code: 1 })).toEqual([]);
    vexpect(res({ code: 'x' })).toEqual([
      'response body /code: Instance type "string" is invalid. Expected "integer". (#/components/schemas/Err/properties/code/type)',
    ]);
  });

  it('indexes components named like JSON Schema keywords', () => {
    const names = [
      'type',
      'format',
      'pattern',
      'enum',
      'required',
      'default',
      'minimum',
      'properties',
    ];
    const spec = loadOpenApi({
      openapi: '3.1.0',
      paths: Object.fromEntries(
        names.map((n) => [
          `/${n}`,
          {
            get: {
              responses: {
                '200': { description: 'ok', content: json({ $ref: `#/components/schemas/${n}` }) },
              },
            },
          },
        ]),
      ),
      components: {
        schemas: Object.fromEntries(names.map((n) => [n, { type: 'string', title: n }])),
      },
    });
    for (const n of names) {
      vexpect(
        lines(spec.validateResponse({ method: 'GET', url: `/${n}`, status: 200, json: 'ok' })),
      ).toEqual([]);
      vexpect(
        lines(spec.validateResponse({ method: 'GET', url: `/${n}`, status: 200, json: 1 })),
      ).toEqual([
        `response body: Instance type "number" is invalid. Expected "string". (#/components/schemas/${n}/type)`,
      ]);
    }
  });

  it('indexes specs with several holders named id', () => {
    const spec = loadOpenApi({
      openapi: '3.0.3',
      paths: {
        '/a/{id}': {
          parameters: [{ $ref: '#/components/parameters/id' }],
          get: {
            responses: {
              '200': {
                description: 'ok',
                headers: { id: { schema: { type: 'integer' } } },
                content: json({ $ref: '#/components/schemas/id' }),
              },
            },
          },
        },
      },
      components: {
        parameters: { id: { name: 'id', in: 'path', required: true, schema: { type: 'integer' } } },
        headers: { id: { schema: { type: 'string' } } },
        schemas: { id: { type: 'integer' } },
      },
    });
    vexpect(
      lines(
        spec.validateResponse({
          method: 'GET',
          url: '/a/1',
          status: 200,
          json: 1,
          headers: { id: '2' },
        }),
      ),
    ).toEqual([]);
    vexpect(
      lines(
        spec.validateResponse({
          method: 'GET',
          url: '/a/1',
          status: 200,
          json: 'x',
          headers: { id: 'y' },
        }),
      ),
    ).toEqual([
      'response header "id": Instance type "string" is invalid. Expected "integer". (#/paths/~1a~1{id}/get/responses/200/headers/id/schema/type)',
      'response body: Instance type "string" is invalid. Expected "integer". (#/components/schemas/id/type)',
    ]);
    vexpect(lines(spec.validateRequest({ method: 'GET', url: '/a/x' }))).toEqual([
      'request path "id": Instance type "string" is invalid. Expected "integer". (#/components/parameters/id/schema/type)',
    ]);
    // A $ref into a templated path, and one to a name with a space.
    const refs = loadOpenApi({
      openapi: '3.1.0',
      paths: {
        '/b/{id}': {
          get: {
            parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'integer' } }],
            responses: {
              '200': {
                description: 'ok',
                content: json({ $ref: '#/paths/~1b~1{id}/get/parameters/0/schema' }),
              },
              '201': { description: 'ok', content: json({ $ref: '#/components/schemas/a b' }) },
            },
          },
        },
      },
      components: { schemas: { 'a b': { type: 'boolean' } } },
    });
    const refLines = (status: number): string[] =>
      lines(refs.validateResponse({ method: 'GET', url: '/b/1', status, json: 'x' }));
    vexpect(refLines(200)).toEqual([
      'response body: Instance type "string" is invalid. Expected "integer". (#/paths/~1b~1{id}/get/parameters/0/schema/type)',
    ]);
    vexpect(refLines(201)).toEqual([
      'response body: Instance type "string" is invalid. Expected "boolean". (#/components/schemas/a b/type)',
    ]);
  });

  it('resolves every spelling of a local $ref: raw, RFC 6901 percent-encoded, nested odd names', () => {
    const spec = loadOpenApi({
      openapi: '3.1.0',
      paths: {
        '/b/{id}': {
          get: {
            parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'integer' } }],
            responses: {
              '200': {
                description: 'ok',
                content: json({ $ref: '#/paths/~1b~1%7Bid%7D/get/parameters/0/schema' }),
              },
              '201': { description: 'ok', content: json({ $ref: '#/components/schemas/a%25b' }) },
              '202': { description: 'ok', content: json({ $ref: '#/components/schemas/a%b' }) },
              '203': {
                description: 'ok',
                content: json({ $ref: '#/components/schemas/A/properties/a{b}' }),
              },
              '204': {
                description: 'ok',
                content: json({ $ref: '#/components/schemas/A/properties/a%7Bb%7D' }),
              },
              '205': {
                description: 'ok',
                content: json({ $ref: '#/components/schemas/A/properties/sp%20ace' }),
              },
            },
          },
        },
      },
      components: {
        schemas: {
          'a%b': { type: 'boolean' },
          A: {
            type: 'object',
            properties: { 'a{b}': { type: 'string' }, 'sp ace': { type: 'null' } },
          },
        },
      },
    });
    const at = (status: number): string[] =>
      lines(spec.validateResponse({ method: 'GET', url: '/b/1', status, json: 1.5 })).map((l) =>
        l.replace(/^response body: Instance type "number" is invalid\. Expected /, ''),
      );
    vexpect(at(200)).toEqual(['"integer". (#/paths/~1b~1{id}/get/parameters/0/schema/type)']);
    vexpect(at(201)).toEqual(['"boolean". (#/components/schemas/a%b/type)']);
    vexpect(at(202)).toEqual(['"boolean". (#/components/schemas/a%b/type)']);
    vexpect(at(203)).toEqual(['"string". (#/components/schemas/A/properties/a{b}/type)']);
    vexpect(at(204)).toEqual(['"string". (#/components/schemas/A/properties/a{b}/type)']);
    vexpect(at(205)).toEqual(['"null". (#/components/schemas/A/properties/sp ace/type)']);
  });

  it('ignores draft-4 `id` in OpenAPI 3.0 schemas, so repeated ids do not break indexing', () => {
    const spec = loadOpenApi({
      openapi: '3.0.3',
      paths: {
        '/a': {
          get: {
            responses: {
              '200': { description: 'ok', content: json({ $ref: '#/components/schemas/A' }) },
              '201': { description: 'ok', content: json({ id: 'thing', type: 'string' }) },
            },
          },
        },
      },
      components: {
        schemas: { A: { id: 'thing', type: 'integer' }, B: { id: 'thing', type: 'string' } },
      },
    });
    vexpect(
      lines(spec.validateResponse({ method: 'GET', url: '/a', status: 200, json: 1 })),
    ).toEqual([]);
    vexpect(
      lines(spec.validateResponse({ method: 'GET', url: '/a', status: 201, json: 1 })),
    ).toEqual([
      'response body: Instance type "number" is invalid. Expected "string". (#/paths/~1a/get/responses/201/content/application~1json/schema/type)',
    ]);
  });

  it('refuses a schema that is not an object (or a boolean) when loading', () => {
    const doc = (schema: unknown): OpenApiDocument => ({
      openapi: '3.1.0',
      paths: {
        '/a': {
          get: {
            parameters: [{ name: 'q', in: 'query', schema: { type: 'string' } }],
            responses: { '200': { description: 'ok', content: json(schema) } },
          },
        },
      },
    });
    vexpect(() => loadOpenApi(doc(null))).toThrow(
      "The OpenAPI spec's schema at #/paths/~1a/get/responses/200/content/application~1json/schema is not a schema: it is null. A schema is an object (or, in 3.1, true or false).",
    );
    vexpect(() => loadOpenApi(doc({ properties: { a: 'string' } }))).toThrow(
      'The OpenAPI spec\'s schema at #/paths/~1a/get/responses/200/content/application~1json/schema/properties/a is not a schema: it is "string".',
    );
    vexpect(() => loadOpenApi(doc({ allOf: [{ type: 'string' }, 7] }))).toThrow(
      /schema\/allOf\/1 is not a schema: it is 7\./,
    );
    vexpect(() =>
      loadOpenApi({ openapi: '3.0.3', paths: {}, components: { schemas: { A: [] } } }),
    ).toThrow(/#\/components\/schemas\/A is not a schema: it is an array\./);
    vexpect(loadOpenApi(doc(true)).version).toBe('3.1.0');
  });

  it('reads parameter types through allOf, anyOf and oneOf', () => {
    const spec = loadOpenApi({
      openapi: '3.0.3',
      paths: {
        '/a': {
          get: {
            parameters: [
              {
                name: 'limit',
                in: 'query',
                schema: {
                  allOf: [{ $ref: '#/components/schemas/Limit' }],
                  description: 'page size',
                },
              },
              {
                name: 'n',
                in: 'query',
                schema: { oneOf: [{ type: 'integer' }, { type: 'boolean' }] },
              },
              {
                name: 'ids',
                in: 'query',
                schema: { allOf: [{ $ref: '#/components/schemas/Ids' }] },
              },
            ],
            responses: { '200': { description: 'ok' } },
          },
        },
      },
      components: {
        schemas: {
          Limit: { type: 'integer', minimum: 1 },
          Ids: { type: 'array', items: { allOf: [{ $ref: '#/components/schemas/Limit' }] } },
        },
      },
    });
    const req = (q: string): string[] =>
      lines(spec.validateRequest({ method: 'GET', url: `/a${q}` }));
    vexpect(req('?limit=5&n=3&ids=1&ids=2')).toEqual([]);
    vexpect(req('?n=true')).toEqual([]);
    vexpect(req('?limit=0&ids=0')).toEqual([
      'request query "limit": 0 is less than  1. (#/components/schemas/Limit/minimum)',
      'request query "ids" /0: 0 is less than  1. (#/components/schemas/Limit/minimum)',
    ]);
  });

  it('does not require readOnly properties of allOf siblings in requests (nor writeOnly in responses)', () => {
    const spec = loadOpenApi({
      openapi: '3.0.3',
      paths: {
        '/orders': {
          post: {
            requestBody: { required: true, content: json({ $ref: '#/components/schemas/Order' }) },
            responses: {
              '201': { description: 'ok', content: json({ $ref: '#/components/schemas/Order' }) },
            },
          },
        },
      },
      components: {
        schemas: {
          Base: { type: 'object', properties: { id: { type: 'integer', readOnly: true } } },
          Secret: { type: 'object', properties: { pin: { type: 'string', writeOnly: true } } },
          Order: {
            allOf: [
              { $ref: '#/components/schemas/Base' },
              { $ref: '#/components/schemas/Secret' },
              {
                type: 'object',
                required: ['id', 'sku', 'pin'],
                properties: { sku: { type: 'string' } },
              },
            ],
          },
        },
      },
    });
    vexpect(
      lines(spec.validateRequest({ method: 'POST', url: '/orders', json: { sku: 'A', pin: '1' } })),
    ).toEqual([]);
    vexpect(
      lines(spec.validateRequest({ method: 'POST', url: '/orders', json: { sku: 'A' } })),
    ).toEqual([
      'request body: Instance does not have required property "pin". (#/components/schemas/Order/allOf/2/required)',
    ]);
    vexpect(
      lines(
        spec.validateResponse({
          method: 'POST',
          url: '/orders',
          status: 201,
          json: { id: 1, sku: 'A' },
        }),
      ),
    ).toEqual([]);
    vexpect(
      lines(
        spec.validateResponse({ method: 'POST', url: '/orders', status: 201, json: { sku: 'A' } }),
      ),
    ).toEqual([
      'response body: Instance does not have required property "id". (#/components/schemas/Order/allOf/2/required)',
    ]);
  });

  it('lets a concrete path that lacks the method win over a template (an operation error)', () => {
    const spec = loadOpenApi({
      openapi: '3.1.0',
      paths: {
        '/o/new': { post: { responses: { '200': { description: 'ok' } } } },
        '/o/{id}': {
          get: {
            parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'integer' } }],
            responses: { '200': { description: 'ok' } },
          },
        },
      },
    });
    vexpect(spec.findOperation('GET', '/o/new')).toBeUndefined();
    vexpect(lines(spec.validateRequest({ method: 'GET', url: '/o/new' }))).toEqual([
      'request: The spec has no GET operation for /o/new (it has POST), so GET /o/new cannot be checked.',
    ]);
    vexpect(spec.findOperation('GET', '/o/7')?.path).toBe('/o/{id}');
  });

  it('skips parameters in label and matrix style instead of failing them', () => {
    const spec = loadOpenApi({
      openapi: '3.1.0',
      paths: {
        '/m/{x}': {
          get: {
            parameters: [
              {
                name: 'x',
                in: 'path',
                required: true,
                style: 'label',
                schema: { type: 'integer' },
              },
            ],
            responses: { '200': { description: 'ok' } },
          },
        },
      },
    });
    vexpect(lines(spec.validateRequest({ method: 'GET', url: '/m/.5' }))).toEqual([]);
  });

  it('finds external refs under properties named like data keywords, and in default responses', () => {
    const at = (doc: OpenApiDocument): string => {
      try {
        loadOpenApi(doc);
        return 'loaded';
      } catch (error) {
        return (error as Error).message.replace(/ Only references.*/, '');
      }
    };
    vexpect(
      at({
        openapi: '3.0.3',
        paths: {},
        components: {
          schemas: {
            A: { properties: { default: { $ref: 'other.json#/X' }, enum: { type: 'string' } } },
          },
        },
      }),
    ).toBe(
      'The OpenAPI spec refers to another document ("other.json#/X" at #/components/schemas/A/properties/default).',
    );
    vexpect(
      at({
        openapi: '3.0.3',
        paths: { '/a': { get: { responses: { default: { $ref: 'errors.json#/Err' } } } } },
      }),
    ).toBe(
      'The OpenAPI spec refers to another document ("errors.json#/Err" at #/paths/~1a/get/responses/default).',
    );
    // Data is not searched: an example may hold anything.
    vexpect(
      at({
        openapi: '3.0.3',
        paths: {},
        components: {
          schemas: {
            A: { type: 'object', example: { $ref: 'not-a-ref.json' }, default: { $ref: 'x.json' } },
          },
        },
      }),
    ).toBe('loaded');
  });
});

describe('OpenApiSpec.validateRequest', () => {
  const list = (query: string, headers: Record<string, string> = { 'x-tenant': 't_1' }): string[] =>
    lines(spec30.validateRequest({ method: 'GET', url: `/v1/orders${query}`, headers }));

  it('reads query, header and cookie parameters as their schema types', () => {
    vexpect(
      list('?limit=5&state=paid&state=pending&ids=1,2', {
        'x-tenant': 't_1',
        cookie: 'sid=1; debug=true',
      }),
    ).toEqual([]);
    vexpect(list('?filter=%7B%22sku%22%3A%22A%22%7D')).toEqual([]);
    vexpect(
      list('?limit=0&state=lost&ids=1,x&filter=%7B%7D', {
        'x-tenant': 'acme',
        cookie: 'debug=maybe',
      }),
    ).toEqual([
      'request query "limit": 0 is less than  1. (#/paths/~1orders/get/parameters/0/schema/minimum)',
      'request query "state" /0: Instance does not match any of ["paid","pending"]. (#/paths/~1orders/get/parameters/1/schema/items/enum)',
      'request query "ids" /1: Instance type "string" is invalid. Expected "integer". (#/paths/~1orders/get/parameters/2/schema/items/type)',
      'request query "filter": Instance does not have required property "sku". (#/paths/~1orders/get/parameters/3/content/application~1json/schema/required)',
      'request header "X-Tenant": String does not match pattern. (#/paths/~1orders/get/parameters/4/schema/pattern)',
      'request cookie "debug": Instance type "string" is invalid. Expected "boolean". (#/paths/~1orders/get/parameters/5/schema/type)',
    ]);
    vexpect(list('?limit=abc&filter=nope', {})).toEqual([
      'request query "limit": Instance type "string" is invalid. Expected "integer". (#/paths/~1orders/get/parameters/0/schema/type)',
      'request query "filter": The query parameter "filter" is not JSON (application/json).',
      'request header "X-Tenant": Required header "X-Tenant" is missing. (#/paths/~1orders/get/parameters/4/required)',
    ]);
  });

  it('checks path parameters, with operation parameters overriding path-item ones', () => {
    vexpect(lines(spec30.validateRequest({ method: 'GET', url: '/v1/orders/0' }))).toEqual([
      'request path "id": 0 is less than  1. (#/components/parameters/OrderId/schema/minimum)',
    ]);
    vexpect(
      lines(
        spec30.validateRequest({
          method: 'PUT',
          url: '/v1/orders/ord_7',
          json: { sku: 'TSHIRT-M', qty: 1, password: 'x' },
        }),
      ),
    ).toEqual([]);
    vexpect(
      lines(
        spec30.validateRequest({
          method: 'PUT',
          url: '/v1/orders/7',
          json: { sku: 'TSHIRT-M', qty: 1, password: 'x' },
        }),
      ),
    ).toEqual([
      'request path "id": String does not match pattern. (#/paths/~1orders~1{id}/put/parameters/0/schema/pattern)',
    ]);
  });

  it('checks the request body: required, content type, schema; readOnly properties are not required', () => {
    const post = (extra: {
      json?: unknown;
      body?: string;
      headers?: Record<string, string>;
    }): string[] => lines(spec30.validateRequest({ method: 'POST', url: '/v1/orders', ...extra }));
    vexpect(post({ json: { sku: 'TSHIRT-M', qty: 2, password: 'pw' } })).toEqual([]);
    vexpect(post({ json: { sku: 'TSHIRT-M', qty: 2 } })).toEqual([
      'request body: Instance does not have required property "password". (#/components/schemas/Order/required)',
    ]);
    vexpect(post({})).toEqual([
      'request body: POST /orders requires a request body, but the request has none. (#/components/requestBodies/NewOrder/required)',
    ]);
    vexpect(
      post({ body: 'sku=A', headers: { 'content-type': 'application/x-www-form-urlencoded' } }),
    ).toEqual([
      'request: Content type application/x-www-form-urlencoded is not documented for this request (documented: application/json). (#/components/requestBodies/NewOrder/content)',
    ]);
    vexpect(
      lines(spec30.validateRequest({ method: 'GET', url: '/v1/orders/1', json: {} })),
    ).toEqual([
      'request body: GET /orders/{id} documents no request body, but the request has one.',
    ]);
  });
});

describe('expect(...).toMatchOpenApi', () => {
  let server: HandlerServer;
  let api: HttpClient;
  let reads = 0;

  beforeAll(async () => {
    server = await startHandlerServer((req, res) => {
      void readRaw(req).then(() => {
        const path = new URL(req.url ?? '/', 'http://x').pathname;
        if (path === '/v1/orders/7') {
          reads++;
          // Valid from the third read on: the rate header appears.
          const headers: Record<string, string> = { 'content-type': 'application/json' };
          if (reads >= 3) headers['x-rate-remaining'] = '9';
          res.writeHead(200, headers);
          res.end(JSON.stringify(order));
        } else if (path === '/v1/orders/8') {
          res.writeHead(200, { 'content-type': 'application/json', 'x-rate-remaining': '1' });
          res.end(JSON.stringify({ ...order, id: 8, sku: 'TSHIRT-L', qty: 0 }));
        } else if (path === '/v1/orders') {
          res.writeHead(201, { 'content-type': 'application/json', location: '/v1/orders/9' });
          res.end(JSON.stringify({ ...order, id: 9 }));
        } else {
          res.writeHead(200, { 'content-type': 'application/json' });
          res.end('{}');
        }
      });
    });
    api = createHttpClient({ baseURL: server.url });
  });

  afterAll(async () => {
    await api.close();
    await server.close();
  });

  async function failure(promise: Promise<void>): Promise<PrismAssertionError> {
    try {
      await promise;
    } catch (error) {
      vexpect(error).toBeInstanceOf(PrismAssertionError);
      return error as PrismAssertionError;
    }
    throw new Error('expected the assertion to fail');
  }

  it('passes for a matching response and fails with the errors listed', async () => {
    reads = 10;
    await expect(api.get('/v1/orders/7')).toMatchOpenApi(spec30);
    const error = await failure(expect(api.get('/v1/orders/8')).toMatchOpenApi(spec30));
    vexpect(error.message).toBe(
      `expect(GET ${server.url}/v1/orders/8).toMatchOpenApi(spec) failed. ` +
        'Expected: a response matching GET /orders/{id} in the OpenAPI spec. ' +
        'Received: 1 error: response body /qty: 0 is less than  1. (#/components/schemas/Order/properties/qty/minimum). ' +
        'This checked one response. To send the request again until it passes, pass a function: expect(() => api.get(…)).toMatchOpenApi(spec).',
    );
    vexpect(error.matcher).toBe('toMatchOpenApi');
    vexpect(error.expected).toBe('GET /orders/{id}');
    vexpect(error.details?.['openApiErrors']).toEqual([
      vexpect.objectContaining({ in: 'body', pointer: '/qty', keyword: 'minimum' }),
    ]);
    await expect(api.get('/v1/orders/8')).not.toMatchOpenApi(spec30);
  });

  it('retries the function form until the response matches', async () => {
    reads = 0;
    await expect((signal) => api.get('/v1/orders/7', { signal })).toMatchOpenApi(spec30, {
      timeoutMs: 5000,
    });
    vexpect(reads).toBe(3);
  });

  it('fails with and without .not when no operation matches', async () => {
    const message =
      'The spec has no POST operation for /orders/{id} (it has GET, PUT), so POST /v1/orders/7 cannot be checked';
    const a = await failure(expect(api.post('/v1/orders/7')).toMatchOpenApi(spec30));
    const b = await failure(expect(api.post('/v1/orders/7')).not.toMatchOpenApi(spec30));
    for (const e of [a, b]) {
      vexpect(e.message).toContain(
        `Received: ${message}, so it cannot be checked (fails with and without .not).`,
      );
    }
  });

  it('checks the request as sent with { request: true }', async () => {
    await expect(
      api.post('/v1/orders', { json: { sku: 'TSHIRT-M', qty: 2, password: 'pw' } }),
    ).toMatchOpenApi(spec30, {
      request: true,
    });
    // The response alone matches; the request body lacks a required property.
    await expect(api.post('/v1/orders', { json: { sku: 'TSHIRT-M', qty: 2 } })).toMatchOpenApi(
      spec30,
    );
    const error = await failure(
      expect(api.post('/v1/orders', { json: { sku: 'TSHIRT-M', qty: 2 } })).toMatchOpenApi(spec30, {
        request: true,
      }),
    );
    vexpect(error.message).toContain(
      '.toMatchOpenApi(spec, { request: true }) failed. Expected: a request and response matching POST /orders in the OpenAPI spec. ' +
        'Received: 1 error: request body: Instance does not have required property "password". (#/components/schemas/Order/required).',
    );
  });

  it('masks registered secrets in the message and details', async () => {
    const account = '98765432109';
    registerSecret(account);
    const spec = loadOpenApi({
      openapi: '3.1.0',
      paths: {
        '/v1/orders/{id}': {
          get: {
            parameters: [
              {
                name: 'X-Account',
                in: 'header',
                required: true,
                schema: { type: 'integer', maximum: 100 },
              },
            ],
            responses: { '200': { description: 'ok', content: { 'application/json': {} } } },
          },
        },
      },
    });
    const error = await failure(
      expect(api.get('/v1/orders/7', { headers: { 'x-account': account } })).toMatchOpenApi(spec, {
        request: true,
      }),
    );
    vexpect(error.message).toContain(
      'Received: 1 error: request header "X-Account": *** is greater than 100. (#/paths/~1v1~1orders~1{id}/get/parameters/0/schema/maximum).',
    );
    const report = JSON.stringify({
      message: error.message,
      details: error.details,
      actual: error.actual,
    });
    vexpect(report).not.toContain(account);
    vexpect(error.details?.['openApiErrors']).toEqual([
      vexpect.objectContaining({
        in: 'header',
        name: 'X-Account',
        message: '*** is greater than 100.',
      }),
    ]);
  });

  it('needs a spec from loadOpenApi()', async () => {
    await vexpect(
      expect(api.get('/v1/orders/7')).toMatchOpenApi({
        openapi: '3.1.0',
      } as unknown as OpenApiSpec),
    ).rejects.toThrow(/toMatchOpenApi\(\) needs a spec from loadOpenApi\(\)/);
  });

  it('validates an HttpResponse directly, by its final URL and request method', async () => {
    reads = 10;
    const res = await api.get('/v1/orders/7');
    vexpect(spec30.validateResponse(res).valid).toBe(true);
    vexpect(spec30.validateResponse(res, { method: 'PUT' }).errors[0]?.message).toBe(
      'Status 200 is not documented for PUT /orders/{id} (documented: 204).',
    );
    const discarded = await api.get('/v1/orders/7', { responseBody: 'discard' });
    vexpect(lines(spec30.validateResponse(discarded))).toEqual([
      "response body: The response body cannot be validated: the body was discarded (responseBody: 'discard').",
    ]);
  });
});
