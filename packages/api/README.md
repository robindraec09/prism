# @prismtest/api

Prism's HTTP engine: one request pipeline (defaults, middleware, transport, metrics hooks) shared
by API tests and load tests, built on `node:http`, `node:https` and `node:zlib`. On top of it, the
API testing layer: auth middleware, retrying response assertions, JSON Schema validation, a
GraphQL client, the `api` test fixture and session sharing with UI tests. Design:
[`docs/design/http-engine.md`](../../docs/design/http-engine.md) and
[`docs/design/api-testing.md`](../../docs/design/api-testing.md). Users of `prismtest` import
these helpers from `prismtest/api`.

```ts
import { createHttpClient } from '@prismtest/api';

const api = createHttpClient({ baseURL: 'http://localhost:3000/api', timeout: 5_000 });
const order = await api.post('/orders', { json: { sku: 'TSHIRT-M', qty: 2 } }).json();
await api.close();
```

## Retries

```ts
import { createHttpClient, retry } from '@prismtest/api';

const api = createHttpClient({ baseURL, middleware: [retry({ maxRetries: 3 })] });
const res = await api.get('/orders'); // 503, then 200: res.attempt === 2
```

`retry()` re-sends idempotent methods after 408, 429, 500, 502, 503, 504 or a network error or
timeout, honours `Retry-After`, and otherwise backs off exponentially with full jitter. `POST` and
`PATCH` are retried only with an `Idempotency-Key` header or when listed in `methods`. Each attempt
is in the metrics (`attempt`) and in `res.attempt`.

`api.graphql()` sends `POST`, so GraphQL operations are not retried by default, queries included.
Retry queries with a client of their own (`api.extend({ middleware: [retry({ methods: ['POST'] })] })`),
or send a query with `method: 'GET'` or an `Idempotency-Key` header; keep mutations on a client
without `methods: ['POST']` unless the server deduplicates them.

## API tests

```ts
// prism.config.ts: use: { api: { baseUrl: 'http://localhost:3000/api' } }
import { expect, test } from 'prismtest';
import { bearerAuth } from 'prismtest/api';

test('creates an order', async ({ api }) => {
  const admin = api.extend({ middleware: [bearerAuth(process.env.API_TOKEN ?? '')] });
  await expect(admin.post('/orders', { json: { sku: 'TSHIRT-M' } })).toHaveStatus(201);
  // A function is sent again until the assertion passes (expect timeout, default 5 s).
  await expect((signal) => admin.get('/orders/1', { signal })).toHaveJsonPath('$.state', 'paid');
  await expect(admin.get('/orders/1')).toMatchSchema({ type: 'object', required: ['id'] });
});
```

Auth: `bearerAuth`, `basicAuth`, `apiKeyAuth`, `oauth2ClientCredentials` (all middleware; secrets
are registered for masking). Matchers: `toHaveStatus`, `toHaveHeader`, `toHaveJsonPath`,
`toMatchSchema`, `toRespondWithin`, each with `.not`. Sessions: `api.session`, `exportSession`,
`importSession`, `applySession(app, session)`, `readSession(app)` (web apps; native apps cannot
share cookies yet).

## GraphQL

```ts
import { expect, test } from 'prismtest';

test('an order is paid', async ({ api }) => {
  const created = api.graphql({
    query: 'mutation Create($input: CreateOrderInput!) { createOrder(input: $input) { id } }',
    variables: { input: { sku: 'TSHIRT-M', qty: 2 } },
  });
  await expect(created).toHaveNoGraphQLErrors(); // lists each error's path and code on failure
  const { createOrder } = await created.data<{ createOrder: { id: string } }>();
  await expect((signal) =>
    api.graphql({ query: `{ order(id: "${createOrder.id}") { state } }`, signal }),
  ).toHaveGraphQLData('$.order.state', 'PAID');
});
```

`api.graphql()` sends `POST /graphql` (or `url`; `method: 'GET'` for queries) through the same
pipeline as every request (auth middleware, cookies, metrics). `.data()` throws on GraphQL errors,
`.result()` returns data and errors. Matchers: `toHaveNoGraphQLErrors`, `toHaveGraphQLError`,
`toHaveGraphQLData`.

## Sharing sessions with UI tests

```ts
import { by, expect, test } from 'prismtest';
import { importSession, readSession } from 'prismtest/api';

test('order shows in the app', async ({ api, app }) => {
  await api.post('/login', { form: { user: 'ada', password: process.env.PASSWORD } });
  // Sets the API session's cookies in the browser, then opens baseUrl (or `navigate`).
  await app.signInWith(api.session, { navigate: '/orders' });
  await expect(app.find(by.text('Order #1041'))).toBeVisible();
});

test('a UI login drives API calls', async ({ api, app }) => {
  await app.navigate('/login'); // … sign in through the page
  importSession(api, await readSession(app));
  await expect(api.get('/me')).toHaveStatus(200);
});
```

## Request bodies

Set one of `json`, `body`, `form` or `multipart`.

```ts
// application/json
await api.post('/orders', { json: { sku: 'TSHIRT-M' } });

// application/x-www-form-urlencoded
await api.post('/oauth/token', { form: { grant_type: 'client_credentials', scope: ['read'] } });

// multipart/form-data: text fields and files (bytes, a stream, or a function that opens one)
import { createReadStream, statSync } from 'node:fs';

await api.post('/upload', {
  multipart: {
    title: 'Q3 report',
    file: {
      data: () => createReadStream('q3.pdf'), // streamed, never read into memory
      filename: 'q3.pdf',
      contentType: 'application/pdf',
      size: statSync('q3.pdf').size, // optional: content-length instead of chunked
    },
  },
});
```

A stream given directly (`data: createReadStream(...)`) can be sent once; use a function when
the request may be sent again (307/308 redirects, re-sends on a stale keep-alive connection).

## Query

`query` is appended to the URL. A query already in the URL is kept byte for byte, so signed URLs
stay valid:

```ts
await api.get('/files?sig=a%2Fb%20c', { query: { page: 2 } });
// GET /files?sig=a%2Fb%20c&page=2
```

## Cookies

Off by default. Turn them on per client; each client (or `extend({ cookies: true })`) has its
own session:

```ts
const user = createHttpClient({ baseURL, cookies: true });
await user.post('/login', { form: { user: 'ada', password: process.env.PASSWORD } });
await user.get('/me'); // sends the session cookie

const sameSession = user.extend({ headers: { 'x-tenant': 'acme' } }); // shares the jar
const otherUser = user.extend({ cookies: true }); // new, empty jar
```

`CookieJar` follows RFC 6265 (`Domain`, `Path`, `Expires`, `Max-Age`, `Secure`, `HttpOnly`,
`SameSite`, `__Secure-`/`__Host-`). Values never appear in logs: `JSON.stringify` and
`console.log` of a jar or cookie show `***`.

## Compression

`accept-encoding: gzip, deflate, br` (and `zstd` on Node versions that have it) is sent by
default and responses are decompressed. `res.header('content-length')` and
`res.encodedBodySize` describe the bytes on the wire, `res.body.length` the decoded body, and
`res.timings.decode` the decompression time after the last byte. Pass `decompress: false` to get
the raw bytes. A corrupt body fails with code `DECOMPRESSION`.

## Body size limit and discard mode

```ts
// Fail with HttpBodyTooLargeError (code BODY_TOO_LARGE) above 1 MB, after decompression.
await api.get('/export', { maxBodySize: 1_000_000 });

// Load tests: read and count the body, keep nothing, and do not decompress it.
const load = createHttpClient({ baseURL, responseBody: 'discard', maxBodySize: 10_000_000 });
const res = await load.get('/catalog');
res.encodedBodySize; // bytes received; res.body is empty and res.text() throws
```

When the limit is exceeded the connection is destroyed, never returned to the pool. In discard
mode the body is not decompressed, so `maxBodySize` counts the encoded bytes as received.

Use `discard` for load generation: in the default `buffer` mode every compressed response is
also decompressed by the client, which costs CPU on the load generator (see
`docs/design/http-engine.md` §6).

## Errors

HTTP error statuses are responses. `HttpRequestError` (codes `TIMEOUT`, `ABORTED`, `NETWORK`,
`TOO_MANY_REDIRECTS`, `REDIRECT_BLOCKED`, `INVALID_REQUEST`, `REQUEST_BODY`, `BODY_TOO_LARGE`,
`DECOMPRESSION`) is thrown only when there is no usable response; its `request` and message are
masked.

## Metrics

`onMetrics` hooks get one `RequestMetrics` record per network exchange: timings (`queued`, `dns`,
`connect`, `tls`, `send`, `wait`, `receive`, `decode`, `ttfb`, `total`), bytes, `encodedBodySize`,
status, error, tags. See the design note, §5.

## Benchmarks

```sh
pnpm --filter @prismtest/api build
pnpm --filter @prismtest/api bench             # added latency per request vs bare node:http
pnpm --filter @prismtest/api bench:throughput  # body modes with 64 requests in flight
```
