# Design note: API testing layer in `@prismtest/api`

| | |
| --- | --- |
| Task | P0-25, split into **P0-25a**, **P0-25b** and **P0-25c** (§8); P0-25b adds driver cookies and `app.signInWith` (§6); P0-25c-1 adds OpenAPI validation (§10); P0-25c-2 adds the OAuth 2.0 authorization code grant with PKCE (§2); P1-42 adds the GraphQL client (§11) |
| Requirements | API-2, API-3, API-4, API-5 (client; schema validation is P1-43), API-8 (host side) |
| Status | Draft, for review. Config key name (§5) and the P0-25b split need human confirmation |
| Code | `packages/api/src/{auth,expect,json-path,schema,openapi,graphql,session,fixture}.ts`; `prismtest`'s `test`, `expect` and `prismtest/api`; one key in core's launch options |

## 1. Public API

```ts
// prism.config.ts
export default defineConfig({
  use: {
    platform: 'web',
    baseUrl: 'http://localhost:3000',
    api: { baseUrl: 'http://localhost:3000/api', headers: { authorization: `Bearer ${process.env.API_TOKEN}` } },
  },
});
```

```ts
import { by, expect, test } from 'prismtest';
import { applySession, bearerAuth } from 'prismtest/api';

test('order shows in the app', async ({ api, app }) => {
  const created = api.post('/orders', { json: { sku: 'TSHIRT-M', qty: 2 } });
  await expect(created).toHaveStatus(201);
  const order = await created.json<{ id: string }>();
  await expect((signal) => api.get(`/orders/${order.id}`, { signal })).toHaveJsonPath('$.state', 'paid');
  await expect(api.get(`/orders/${order.id}`)).toMatchSchema(orderSchema);
  const admin = api.extend({ middleware: [bearerAuth(process.env.ADMIN_TOKEN ?? '')] });
  await app.signInWith(api.session); // or applySession(app, api.session) (§6)
});
```

| Export (`@prismtest/api`, all re-exported by `prismtest/api`) | Purpose |
| --- | --- |
| `bearerAuth`, `basicAuth`, `apiKeyAuth`, `oauth2ClientCredentials`, `oauth2AuthorizationCode`, `pkce`, `OAuth2Error` and their option types | Auth middleware (API-2, §2) |
| `expect` | One `expect` for locators (delegates to core) and responses (§3). `prismtest`'s `expect` is this one |
| `ResponseAssertions`: `toHaveStatus`, `toHaveHeader`, `toHaveJsonPath`, `toMatchSchema`, `toMatchOpenApi`, `toRespondWithin`, `.not` | API-3, API-4 |
| `validateSchema`, `parseJsonPath`, `getJsonPath`, `formatJsonPath` | Schema validation and the JSON-path subset, usable on any value |
| `loadOpenApi`, `OpenApiSpec`, `formatOpenApiError`, `OpenApiExpectOptions` and the `OpenApi*` types | OpenAPI 3.0/3.1 request and response validation (API-4, §10) |
| `registerSecretQueryParam` | Marks a query parameter name as secret for `maskUrl` (§2) |
| `apiFixture`, `apiFixtures`, `ApiFixtures`, `createApiClient`, `checkApiConfig`, `ApiConfig`, `ApiClient` | The `api` fixture (§5) |
| `ApiSession`, `exportSession`, `importSession`, `applySession`, `readSession`, `SessionCookie`, `SessionCookieStore` | Session sharing (API-8, §6) |

`prismtest` gains the `api` fixture on its `test` (`coreTest.extend(apiFixtures)`), the combined `expect`, and a `prismtest/api` subpath that re-exports `@prismtest/api`, so users who install only `prismtest` can import auth helpers (under pnpm they cannot import a transitive `@prismtest/api`). This mirrors the PRD's `prismtest/perf`.

**Package graph.** `@prismtest/api` now depends on `@prismtest/core` (for `registerSecret`, `PrismAssertionError`, the auto-wait defaults, `getLaunchDefaults`, fixture types) and on `@cfworker/json-schema`. `prismtest` depends on `@prismtest/api`. Core does not import `api`: no cycle. The HTTP engine's hot path is unchanged; importing `@prismtest/api` now also loads core's modules once per process (load engine workers included), which costs start-up time only.

## 2. Auth helpers (API-2)

All helpers are `Middleware` (http-engine.md §3), so they work on any client and in load tests, and compose with `extend()`.

| Helper | Sends | Secrets registered |
| --- | --- | --- |
| `bearerAuth(token \| () => token)` | `authorization: Bearer …`; a function is called per request (rotating tokens) | each token |
| `basicAuth(user, password)` | RFC 7617, UTF-8 `user:password` in base64; `:` in the user name is a `TypeError` | password and the base64 credentials |
| `apiKeyAuth(key, { header? \| query? })` | `x-api-key` by default, another header, or a query parameter appended without re-encoding the existing query (§4.6 of the engine note) | the key |
| `oauth2ClientCredentials({ tokenUrl, clientId, clientSecret, scope?, params?, clientAuthentication?, refreshMarginMs?, client?, timeout? })` | RFC 6749 §4.4 | client secret, Basic credentials, every access token |
| `oauth2AuthorizationCode({ authorizationUrl, tokenUrl, clientId, clientSecret?, redirectUri, scope?, params?, tokenParams?, clientAuthentication?, authorize, refreshMarginMs?, client?, timeout? })` | RFC 6749 §4.1 with PKCE (RFC 7636, S256) | code, code verifier, client secret and Basic credentials, every access and refresh token |
| `pkce(verifier?)` | `{ verifier, challenge, method: 'S256' }` for flows driven by hand | the verifier |

- **Precedence.** A header (or query parameter) already on the request wins, whether set per request or in the client's `headers`, matching "request headers override defaults".
- **Masking.** Secrets go to core's registry, so reports mask them everywhere free text is masked (runner.md §7). Request logs mask `authorization` and the built-in secret-looking names already; a custom API-key header name must be added to the client's `maskHeaders` for logs (middleware cannot extend the client's mask list), reports mask it regardless. A query parameter name is different: `maskUrl` builds every URL in logs, `HttpRequestError` messages, `res.request.url` and metrics, and has no client in hand, so `apiKeyAuth({ query })` marks its name process-wide with the new export `registerSecretQueryParam(name)` (case-insensitive; also usable directly, for example for `?appid=`).
- **Registry growth.** Every token (`bearerAuth(fn)`, each OAuth access token) stays in core's registry for the life of the process: core has no removal, and a reported message may still quote an old token. Masking cost grows with the number of distinct tokens; noted in the TSDoc, not capped (a cap would unmask a token that may still be in a pending report).
- **OAuth 2.0 client credentials.** Client authentication `basic` by default (the method every server must support, with the id and secret form-encoded before base64 as §2.3.1 says) or `body`. The token is cached until `expires_in` minus `refreshMarginMs` (30 s), the margin capped at half the lifetime (so `expires_in: 20` is reused for 10 s instead of being fetched for every request); no `expires_in` means until a 401. Concurrent requests share one token request; a failed token request is not cached. On `401` with a *cached* token the token is dropped and the request is sent once more with a new one, unless its body is a one-shot stream; concurrent 401s on the same token drop it once and share one new token request; a 401 with a token fetched for that request is returned as is (no loop). `invalidate()` during a token request makes that request's token uncached (its waiters still get it). `token_type` other than bearer (for example `MAC`) is used as the scheme. Token requests go through a fresh client per request (closed afterwards) or `options.client`; they do not use the API request's `signal`, because concurrent requests share the token request, but each API request stops *waiting* when its own signal aborts (`HttpRequestError` `ABORTED`), so a hung token endpoint cannot hold a timed-out test for the token request's 30 s. Errors are `OAuth2Error` with `status`, `error`, `description` (RFC 6749 §5.2); messages contain the masked token URL, never the secret or the body.

- **OAuth 2.0 authorization code with PKCE (P0-25c-2).** The first request that needs a token builds the authorization URL (the endpoint's own query kept, except the parameters below, which are replaced rather than sent twice; then `params`, then `response_type=code`, `client_id`, `redirect_uri`, `scope`, a random `state` of 24 bytes and the S256 `code_challenge` of a fresh 32-byte verifier; `params` cannot replace those) and hands `{ url, state, redirectUri }` to **`authorize`, the pluggable browser/user step**. It returns the URL the authorization server redirected to (relative URLs resolve against `redirectUri`) or `{ code, state }`. A URL whose scheme, host and path are not `redirectUri`'s, or that has none of `code`, `state` and `error`, is an `OAuth2Error` with `error: 'no_redirect'` saying the step did not reach the callback (the usual cause: a login or consent page was not completed, so the headless `location ?? ''` is empty), with the URL masked; it is not reported as a forged state. Either way a `state` must come back and must match (compared in constant time), otherwise `OAuth2Error` with `error: 'state_mismatch'` and the code is not exchanged. An `error` in the redirect (`access_denied`) is an `OAuth2Error` with `error`/`description`; a missing code or a throwing `authorize` is one too. The code is exchanged with `code_verifier` and `redirect_uri`; `tokenParams` add to both token requests but cannot replace `grant_type`, `code`, `redirect_uri`, `code_verifier`, `refresh_token`, `client_id` or `client_secret`; a public client (no `clientSecret`) sends `client_id` in the form, a confidential one authenticates like client credentials (`basic` default, or `body`). The token then goes through the same caching middleware as client credentials (shared token request, refresh margin, one retry after `401` on a cached token, `untilAborted`, `invalidate()`): that code is now shared by both grants. A new token comes from the **refresh token** when the server sent one (a rotated refresh token replaces the old one; one the server does not rotate is kept); a refresh refused with `invalid_grant` runs the authorization step again, and a refused refresh token is never kept. A refresh in flight is shared: `invalidate()` during it does not send the same refresh token a second time (a server with reuse detection, RFC 9700 §4.14.2, would revoke the family). `reset()` drops the refresh token too. Headless tests point `authorize` at a local fake authorization server: request the URL with `redirect: 'manual'` and return the `location` header. A UI test can drive a real login page with the `app` fixture and return the URL it lands on. Not supported: `response_mode=fragment`/`form_post` (only query redirects), the RFC 9207 `iss` check, PAR and other PKCE methods than S256 (`plain` is not offered). **Masking:** the code, verifier, tokens and secret are registered secrets; `?code=` is already a masked query name in logs; messages never contain the code or state.

## 3. Retrying response assertions (API-3)

`expect(source)` with:

| Source | Behaviour |
| --- | --- |
| `HttpResponse` | Checked once |
| A pending request (`api.get('/x')`, any thenable) | Awaited, checked once; a request error rejects as is. `timeoutMs` does not apply (the request's own `timeout` does); `signal` stops the wait with `cancelled` |
| `(signal) => api.get('/x', { signal })` | **Retried**: sent, checked, and sent again until it passes or the timeout expires |

Only the function form can retry, because a response or an in-flight request cannot be re-sent. A one-shot failure says so and shows the function form.

**Semantics reuse core's** (auto-wait.md §3, §4), and so does the code: the loop is core's `poll`, `cancelledError`, `budgetUntil` and `HOST_GRACE_MS`, exported from `@prismtest/core` as `@internal` (not a stable API). Timeout `options.timeoutMs`, else `getAutoWaitDefaults().expectTimeoutMs` (5 s; the runner applies the config's and the test's `expectTimeoutMs`); pauses `AUTO_WAIT_BACKOFF_MS` (0, 50, 100, 250, 500, then 500 ms) capped at the time left; always a first attempt and a last one at the deadline; `options.signal` cancels with `cancelled` (also while a request runs); failures are `PrismAssertionError` (`assertion-failed`) with `matcher`, `negated`, `expected`, `actual` and `details` (`timeoutMs`, `elapsedMs`, `attempts`, `status`, masked `url`, `lastError`), messages in core's form: `expect(GET http://…/orders/1).toHaveJsonPath("$.state", "paid") failed after 5.0s (timeout 5.0s, 13 requests). Expected: $.state = "paid". Received: $.state = "pending".` Message, `expected`, `actual` and details go through `maskSecrets`.

- **Masking beyond registered secrets.** Cookies and tokens a server hands out are not registered secrets, so matchers mask them themselves. `toHaveHeader` masks the value (in the call text, message, `expected` and `actual`) of every header request logs mask (built-in names plus the client's `maskHeaders`), keeping what helps debugging: cookie names and attributes (`sid=***; Path=/; HttpOnly`) and the auth scheme (`Bearer ***`); the message says `(value masked)`. `toHaveJsonPath` masks strings under secret-looking keys (the header/query rule: `token`, `secret`, `password`, `session`, …), both at the path (`$.access_token`) and nested in a quoted object; numbers and booleans stay readable. Comparisons always use the real values. **Every cookie value is masked in reports, whatever its length** (P0-25e, a behaviour change: short values used to stay readable in `name=value` text). Masking is not complete: see the known limits in runner.md §7. Jar cookie values are still not registered as secrets (a `theme=dark` cookie would mask "dark" in every later report, and a load test would register a session ID per virtual user); instead the jar registers each stored cookie as a pair with core's `registerCookiePair`, so `theme=dark` in any report text becomes `theme=***` while the bare word stays (at most `maxCookiePairs` pairs per test worker and per `runLoadTest` worker thread, default 10,000; past that, cookies are masked only structurally, and the test run or load run warns once; runner.md §7, load-engine.md "Cookie-pair cap"). Structurally, values are masked whatever their length: `res.request` and `serializeRequest` show `cookie: ***`, `res.toJSON()`/`console.log(res)` `set-cookie: ***`, `HttpRequestError.request` likewise, `toHaveHeader` keeps names and attributes (`sid=***; Path=/`), `console.log` of the jar, its cookies, an `ApiSession` and each of `session.cookies` shows `value: '***'`, and the runner masks cookie objects and `cookie`/`set-cookie` headers in a failing test's `expected`/`actual`/`details` (and those values in its message). Cookies that cross into or out of a browser (`applySession`, `readSession`, `app.signInWith`, driver `getCookies`/`setCookies`) go through core's `registerCookieSecrets`: plausibly secret values (16 characters or more, or 8 or more under a secret-looking name by the `maskUrl`/env rule) are registered as secrets and masked anywhere; every other value is registered as a pair, never as a bare word, whatever `httpOnly` says. See driver-interface.md §4 and runner.md §7.

- **Request errors** (`HttpRequestError`: refused, reset, timeout) count as a failed check and are retried, so `expect(() => api.get('/health')).toHaveStatus(200)` can wait for a server to come up. Other errors thrown by the function (a bug in the test) are rethrown at once.
- **Requests in flight at the deadline.** Each attempt gets an `AbortSignal` that aborts at the deadline, but no earlier than 1 s after the attempt started (core's minimum per-call budget). A function that ignores the signal is given up on 2 s later (core's host grace) with a message telling the user to pass `signal`.
- **Unreadable bodies.** `toHaveJsonPath` and `toMatchSchema` on a body that is not JSON (or was discarded) fail with and without `.not`, like core's password-field rule; the message names the content type and size, never the body.

| Matcher | Passes when |
| --- | --- |
| `toHaveStatus(n \| '2xx')` | status equals `n` / is in the class |
| `toHaveHeader(name, value?)` | header present; string compares exactly, RegExp tests (`g`/`y` dropped); `set-cookie` lines joined with `\n` |
| `toHaveJsonPath(path, value?)` | a value exists at `path`; with `value`, `util.isDeepStrictEqual`, or a RegExp tests a string. `'$'` is the whole body |
| `toMatchSchema(schema)` | the JSON body is valid (§4) |
| `toMatchOpenApi(spec, { request? })` | the response (and with `request: true` the request as sent) matches the spec (§10); no matching operation fails with and without `.not` |
| `toRespondWithin(ms)` | `res.elapsed <= ms` (all redirect hops, last body byte) |

**JSON path subset.** `$`, `.name`, `[0]`, negative indexes (`[-1]`), quoted keys (`['content-type']`). No filters, wildcards or `..` (those return many values; an assertion needs one). Indexes only on arrays, keys only on own properties of objects. A malformed path is `invalid-request` with the syntax in the message.

**One `expect`.** `prismtest` exports `@prismtest/api`'s `expect`: functions, responses and thenables go to the response assertions, everything else to core's `expect` unchanged. Value assertions (`expect(1).toBe(1)`) remain a core follow-up (auto-wait.md §5).

## 4. Schema validation (API-4, JSON Schema part)

`validateSchema(value, schema, { draft? })` and `toMatchSchema` use **`@cfworker/json-schema` 4.1.1** (MIT, zero dependencies, ~116 KB of ESM, no code generation), pinned to an exact version released in January 2025. Alternatives: Ajv 8 (MIT) is the most used but brings four dependencies, generates code with `new Function`, and needs `ajv-formats` (another package) for formats; a hand-written validator would be a maintenance burden. Licence checked: MIT, on the CLAUDE.md list.

- Drafts 4, 6 (validated as 7), 7, 2019-09, 2020-12; picked from `$schema` (also the OpenAPI 3.1 dialect URI), else 2020-12, or the `draft` option.
- Local `$ref`s (`#/$defs/…`, `$id`, `$anchor`). A reference to another document is `invalid-request`; OpenAPI documents resolve `#/components/…` references across the whole spec (§10).
- The validator writes resolved-ref data into the schema object it gets, so it gets a `structuredClone`; user schemas are never changed. Compiled validators are cached per schema object and draft (`WeakMap`), so a schema must not be mutated after first use.
- Errors are reduced to the leaf failures as `{ path: '$.items[0].qty', keyword, schemaPath, message }`. The library reports "a child failed" wrapper units (`properties`, `items`, `additionalProperties`, `allOf`, `$ref`, …); they are dropped, except that a `false` schema's own unit ("False boolean schema.", with a broken schema location) is reported through its wrapper: `Property "extra" is not allowed.` (`properties`, `patternProperties`, `additionalProperties`, `unevaluatedProperties`), `Property name "x" is not allowed.` (`propertyNames`), `Item 2 is not allowed.` (`items`, `prefixItems`, `additionalItems`, `unevaluatedItems`), at the parent's path with the wrapper's keyword; a `false` under `allOf`/`$ref`/`then` or at the root is `No value is allowed here (the schema is false).` The library also re-checks a property that failed its own schema under `additionalProperties`/`unevaluatedProperties` (it counts only passing properties as evaluated); that re-check and everything under it is dropped. Validity is unaffected. `toMatchSchema` shows the first five errors and keeps all of them in `details.schemaErrors`.

## 5. The `api` fixture and its config

- **Fixture.** Test-scoped, created only for tests that name it (a `...rest` parameter sets it up too: unlike `app` it cannot be marked `byNameOnly` through `extend`, and creating a client is cheap, it opens no connection). It is a client with its own cookie jar (`cookies: true` unless configured off), configured from `use.api`, whose requests carry the test's `testInfo.signal` (combined with a request's own signal through `AbortSignal.any`), so a timed-out test aborts its requests. Closed in teardown. `api.session` is `exportSession(api)`.
- **Config key (needs human confirmation): `use.api`**, a nested object: `baseUrl` (absolute http(s); default `use.baseUrl` when that is http(s), Playwright's single-`baseURL` convention), `headers`, `timeoutMs`, `cookies`, `maskHeaders`. Nested under `use` because launch.md §5 chose `use` to leave room for non-launch defaults "for example the API base URL", and because `use` already reaches every worker (`setLaunchDefaults`), so no runner change is needed. Spelling follows `use` (`baseUrl`, `timeoutMs`), not the engine's `createHttpClient({ baseURL, timeout })`; the fixture maps them. Unknown keys are rejected (nothing else reads `use.api`). Values that look secret (by the header-masking rule plus `maskHeaders`) are registered as secrets in the worker when the fixture runs, as is the credential after an auth scheme.
- **Alternatives considered:** a top-level `api` config key (clearer, but needs `RunConfig`, worker messages and runner changes in core); flat keys such as `use.apiBaseUrl` (do not scale to headers and timeouts).
- **Core changes (minimal, core-engineer's package):** `LaunchOptions.api` (typed `Readonly<Record<string, unknown>>`, checked by core only as a plain-data object) and `launch()` strips `api` before calling the driver, next to `platform` and `baseUrl`. `launch({ api })` in code is an `invalid-request` error (launch() would drop it silently); only `use.api` is read. The `@internal` export of core's retry helpers (§3) is the other core change. `prismtest`'s config check additionally runs `checkApiConfig`, so `prism test` exits 2 on a bad `use.api`; `runTests()` used directly only gets core's object check and the fixture's check per test.

## 6. Session sharing with UI tests (API-8)

API-created data is shared as values (the test holds `order.id`). Auth sessions are shared as cookies:

- `exportSession(client)` / `api.session` → `ApiSession`: the jar's cookies (`jar.all()`, P0-24) as frozen plain `SessionCookie`s (`name`, `value`, `domain`, `hostOnly`, `path`, `expires` in epoch ms, `secure`, `httpOnly`, `sameSite`). `JSON.stringify`/`console.log` of an `ApiSession` mask values, and so does `console.log` of `session.cookies` (each cookie carries a non-enumerable `util.inspect.custom`, P0-25e); the cookie objects are otherwise plain (own enumerable fields, real `value` in code and `JSON.stringify`) so a driver can serialise them to CDP or BiDi.
- `importSession(client, session | cookies)` → stores them through `CookieJar.setCookie()` (built `Set-Cookie` lines against `https://<domain><path>`, so `Secure` cookies are accepted), with the jar's RFC 6265 rules; expired and invalid cookies are skipped, including any with `;`, CR, LF or NUL in the name, value, path or SameSite, or `=` in the name, which would otherwise inject attributes into the built line.
- **Breaking change (P0-25b; changes P0-24 behaviour):** a cookie given to `importSession` (or held in an `ApiSession`) with a leading dot on `domain` and no `hostOnly` (`{ domain: '.example.com' }`) is now a **domain cookie**, sent to `example.com` and its subdomains (`hostOnly: false`). Before, `hostOnly` defaulted to `true` whatever the domain, so it was a host-only cookie for `example.com`. This is core's `isHostOnlyCookie` rule, shared with drivers and cookie filters, so a cookie means the same in the api client and in a browser. Code that wants the old behaviour passes `hostOnly: true` (or drops the dot). Cookies the api client itself exports never have a leading dot and always carry `hostOnly`, so `importSession(api, exportSession(other))` is unchanged.
- `applySession(target, session)` / `readSession(source)` move cookies into or out of a UI session through a structural `SessionCookieStore` (`setCookies(cookies)`, `getCookies()`), found on the target or on its `session` (an `App`).

**Driver support (P0-25b).** `DriverSession` has optional `getCookies`, `setCookies` and `clearCookies` (driver-interface.md §4, Cookies), and `SessionCookie` moved to core (`@prismtest/api` re-exports it), so `applySession`/`readSession` work with an `App` on the web driver as they are; native drivers have no cookie members yet and still get `unsupported`. The Chromium driver implements them over CDP `Storage.*` (browser-wide, the `Network` domain stays off). `app.signInWith(api.session, { navigate? })` (core, launch.md §6) is the PRD sketch's form: it sets the cookies and opens `baseUrl` (or `navigate`), so the next step sees a signed-in page. Setting is all or nothing: a cookie the browser would not store (for example a server-set `SameSite=None` cookie without `Secure`) rejects `signInWith` with `invalid-request` and no cookie is set, instead of leaving the page signed out.

```ts
test('order shows in the app', async ({ api, app }) => {
  await api.post('/login', { form: { user: 'ada', password: process.env.PASSWORD } });
  const order = await api.post('/orders', { json: { sku: 'TSHIRT-M', qty: 2 } }).json<{ id: string }>();
  await app.signInWith(api.session, { navigate: '/orders' });
  await expect(app.find(by.text(order.id))).toBeVisible();
});

test('a UI login drives API calls', async ({ api, app }) => {
  await app.navigate('/login'); // … sign in through the page
  importSession(api, await readSession(app));
  await expect(api.get('/me')).toHaveStatus(200);
});
```

Token sessions (an `authorization` header) are not cookies and do not move this way; `signInWith` fails with a message saying so when the session has no cookies. Native/hybrid WebView cookies need agent commands (a protocol minor version); leaving them out of 1.0 is proposed, pending a maintainer decision (roadmap backlog B-09, hybrid WebView cookies).

## 7. Testing

Vitest next to the code; every server is a local `node:http` server on 127.0.0.1 started in the test; no sleeps (state changes per request count; one test uses fake timers).

- `oauth2-code.test.ts` (P0-25c-2), against a local fake authorization server (authorize endpoint that redirects, token endpoint that checks the S256 verifier, redirect URI, single-use codes, the code's client, client auth and rotates refresh tokens, a protected API): review round 2 added a code issued to another client, an `authorize` that returns `''` or the IdP's login page (`no_redirect`), `tokenParams` that name grant parameters, an endpoint URL that already has `state`/`client_id`, and `invalidate()` during a held refresh (one refresh request); the RFC 7636 appendix B vector, random verifiers, invalid verifiers; the full headless flow for a public client (every authorization and token parameter on the wire, `params` cannot override `state` or the challenge method, masking of code, verifier and tokens); one authorization for concurrent requests; refresh before expiry with rotation (injected clock); a refresh token that is not rotated is kept and one refused with `invalid_grant` leads to a new authorization and is not kept; a `401` on a cached token; `reset()`; forged, missing state; `access_denied`; no code; a throwing or unusable `authorize`; a code issued for another verifier refused by the server; confidential clients with Basic and body authentication; option checks. Mutation checks: disabling the state comparison or sending another verifier fails the tests.
- `auth.test.ts`: headers on the wire, masking in `res.request`, registered secrets, precedence of an existing header, rotating tokens, empty tokens, Basic with UTF-8 and colons in the password, API key in header/custom header/query (raw query kept), OAuth: Basic client auth with form-encoded credentials, scope and params, one token request for concurrent requests, `body` mode, non-bearer type, refresh before expiry (injected clock), 401 → new token → body re-sent, no loop on a fresh token, no re-send of a one-shot stream, token errors (status, OAuth fields, masked URL, retry next time), non-JSON and missing `access_token`, unreachable endpoint, the refresh-margin cap, two concurrent 401s on one cached token, an aborted request waiting on a hung token endpoint, `invalidate()` during a token request, a query key with an unrecognised name masked in `res.request`, metrics and errors.
- `expect.test.ts`: every matcher with and without `.not`, exact messages, `expected`/`actual`/details, invalid arguments, unreadable bodies, secrets masked, retry until a resource changes state (3 requests), timeout with request count, the auto-wait default timeout, network errors retried then reported, other errors rethrown, a hanging request aborted through its signal, a function that ignores the signal (fake timers), cancellation (also of a pending request), masked `set-cookie`/token/`maskHeaders` values and secret-looking JSON values, delegation to core.
- `schema.test.ts`, `json-path.test.ts`: leaf errors and paths, refs, boolean schemas, draft detection, formats, schema not mutated, unusable schemas, property names the validator percent-encodes; path grammar and lookups.
- `openapi.test.ts` (P0-25c-1): loading (file path, `file:` URL, YAML, bad JSON, Swagger 2.0, external `$ref`, unknown dialect, a `$ref` to nothing, document not mutated); operation lookup (templates, concrete before templated, server variables, `basePath`, path item `$ref`, reasons for no match); 3.0 responses (refs through `components`, `nullable` with `type`, `enum`, `allOf` and a `$ref`'d schema, `exclusiveMaximum: true`, `readOnly`/`writeOnly`, `example: { id }`, recursive schemas, headers and header `$ref`s, status exact/range/default/undocumented, content types, non-JSON bodies, bodies not documented); 3.1 (type arrays, numeric `exclusiveMinimum`, `false` schemas, `$ref` siblings, `nullable` not converted); requests (query arrays exploded and not, `content` parameters, headers, cookies, path parameters overridden per operation, required and undocumented bodies, content types); the matcher against a local server (pass, exact failure message, retries until a header appears, `.not`, no operation under `.not`, `{ request: true }`, a registered secret masked in the message and `details.openApiErrors`, a non-spec argument, discarded bodies). Review round 3: `$ref` spellings (`%7B`, `%25`, raw `%`, nested `a{b}` raw and encoded, a space), repeated draft-4 `id`s in 3.0, non-schema values refused at load. Review round 2: a `default` response with a `$ref`, components named like keywords, several holders named `id`, `$ref`s into templated paths and to names with spaces, parameter types through `allOf`/`oneOf`, `readOnly`/`writeOnly` across `allOf` branches, a concrete path without the method, `label` style skipped, external refs under properties named `default` and in `default` responses.
- `session.test.ts`: login on one client, session moved to another, masking, import rules (Secure, domain cookies, expired, invalid), `applySession`/`readSession` with a fake store and an `App`-like target, `unsupported` without driver support.
- P0-25b: `prismtest`'s `session-sharing.test.ts` against real Chromium and a local server with a session store: an API login signs the app in through `app.signInWith(api.session)` (with `navigate` and with the `baseUrl` default), and a UI login read with `readSession(app)` authenticates API calls after `importSession`. Core's `cookies.test.ts` (filter rules) and `launch.test.ts` (`signInWith` options and errors); web's `cookies.test.ts` (CDP mapping, field errors without values) and a real-browser test in `chromium.integration.test.ts` (host-only, domain, Secure, path-scoped and server-set cookies; filters; all-or-nothing refusal; filtered clears; no `Network` events during cookie calls).
- `fixture.test.ts`: config checks and messages, `use.baseUrl` fallback, headers and secrets, `api.session`, cookies off, signal abort, the fixture with `setLaunchDefaults` and a test signal.
- Core `launch.test.ts`: `use.api` validation; `api` never reaches the driver. `prismtest` `config.test.ts`: invalid `use.api` is a usage error. `cli.test.ts`: `prism test` end to end with `use.api` (base URL, bearer header) against a local server: a passing test (204 login, session cookie, retried JSON path, `validateSchema` from `prismtest/api`) and a failing `toHaveStatus` whose report masks the token.

## 8. Split: P0-25b and P0-25c

P0-25 as written covers more than one reviewable PR. Left for **P0-25b** (api-engineer, with core-engineer and web-driver-engineer for item 3):

1. **OpenAPI 3.x validation** (rest of API-4): `toMatchOpenApi(spec)` / `validateResponse(res, spec)`: find the operation by method and path template, the response by status (`200`, `2XX`, `default`) and content type, resolve `$ref`s across the document (`Validator.addSchema` on the whole spec), convert OpenAPI 3.0 `nullable`/`exclusiveMinimum` booleans to JSON Schema; 3.1 is 2020-12 already. **Done in P0-25c-1 (§10)**, with the schemas indexed one by one instead of `Validator.addSchema` on the whole spec.
2. **OAuth 2.0 authorization code with PKCE** (rest of API-2): `pkce()` (S256 verifier/challenge), an authorize step that follows the IdP with `redirect: 'manual'` (or through the `app` for a real login page) and reads `code` from the redirect, the token exchange, and refresh tokens. **Done in P0-25c-2 (§2).**
3. **Driver cookie support** for API-8 (§6), then `app.signInWith(api.session)`. **Done in P0-25b.**

Items 1 and 2 moved to **P0-25c**, split into two PRs: **P0-25c-1** OpenAPI validation (§10) and **P0-25c-2** OAuth 2.0 authorization code with PKCE (§2).

## 9. Open points for review

1. Config key `use.api` and its spelling (`baseUrl`, `timeoutMs`) versus the engine's `baseURL`, `timeout` (§5).
2. `@cfworker/json-schema` 4.1.1 as a runtime dependency (§4).
3. `@prismtest/api` depending on `@prismtest/core`, and `prismtest/api` as a new subpath export (§1).
4. The `api` fixture is set up by a `...rest` parameter (no public `byNameOnly`).
5. OpenAPI: no YAML reading (no new dependency; users parse YAML themselves), and object-valued parameters with a `schema` are not validated (§10).

## 10. OpenAPI 3.x validation (API-4, P0-25c-1)

```ts
import { expect, loadOpenApi } from 'prismtest/api';

const spec = loadOpenApi('./openapi.json'); // or loadOpenApi(parsedObject, { basePath: '/v2' })

test('orders follow the contract', async ({ api }) => {
  await expect(api.get('/orders/42')).toMatchOpenApi(spec);
  await expect((signal) => api.post('/orders', { json: order, signal })).toMatchOpenApi(spec, { request: true });
  spec.validateRequest({ method: 'GET', url: '/orders?limit=0' }).errors; // [{ in: 'query', name: 'limit', … }]
});
```

**Loading.** `loadOpenApi(source, { basePath? })` takes a parsed document, or the path or `file:` URL of a JSON file (synchronous, so a spec can be loaded at module level). **No YAML**: a `.yaml`/`.yml` path is `invalid-request` with a message telling the user to parse it with a YAML library and pass the object. Reading YAML would need a dependency (`yaml`, ISC, is the candidate); the task prefers none and parsing it in user code is one line, so it is left out until users ask. Swagger 2.0 and other versions are refused with a message; so is a `$ref` to another document (found when loading, with its location: "bundle the spec into one file first"). The user's document is never changed.

**Operation lookup.** Method plus path template: `{name}` matches one non-empty segment (also inside a segment, `/files/{name}.json`), values are percent-decoded; concrete paths win over templated ones (fewest parameters, then most literal characters), and the most specific path that matches decides: if it lacks the method, that is the answer (`GET /o/new` with only `POST /o/new` documented is an `operation` error, it does not fall through to `/o/{id}`). The request path is tried without each server's base path (`servers[].url` with variables replaced by their defaults, longest first), then as is; `basePath` replaces the server list. A path that matches without the method, or no path at all, is an `operation` error that says which (`The spec has no PATCH operation for /orders/{id} (it has GET, PUT)`). Path-item `$ref`s are followed. Operation- and path-level `servers` are not read.

**Response checks.** Status: exact code, then the range (`4XX`, case-insensitive), then `default`; an undocumented status is one error and stops there. Headers: each documented header (`$ref`s followed; `content-type` ignored as the spec says) is required when `required: true` and its value is read as its schema type (below) and validated. Body: a documented `content` needs a `content-type` header whose media type is a key (exact, then `type/*`, then `*/*`, parameters ignored); JSON media types (`application/json`, `*/*+json`) are parsed and validated against the schema; other media types are checked by content type only. A body where the spec documents none is an error (not for `HEAD`); a discarded body is reported as unverifiable. An `HttpResponse` is looked up by its request's method and its final URL (after redirects); `validateResponse(res, { method, url })` overrides both (for example a `POST` answered by a `303`).

**Request checks.** Path-item and operation parameters, the operation's winning by `name` + `in`; `$ref`s followed. Path parameters are always required. Values are strings read as the schema's type (found through `$ref`, `allOf`, `anyOf` and `oneOf`, so `schema: { allOf: [{ $ref: Limit }] }` reads `?limit=5` as 5): integers, numbers and booleans are converted when they look like one (else the `type` error shows the string), arrays are repeated query parameters (`form`, `explode` default), or split on `,` (`explode: false`, headers, paths), `space`/`pipeDelimited`; a parameter with `content` (JSON) is parsed. `Accept`, `Content-Type` and `Authorization` header parameters are skipped (OpenAPI says they are described elsewhere). Object-valued parameters with a `schema` (exploded objects) and the `label`, `matrix` and `deepObject` styles are **not validated** (skipped, rather than failed as strings). The request body: required, documented content type, JSON schema. A body on an operation without `requestBody` is an error. `validateRequest` takes a plain `{ method, url, headers?, body? | json? }`; `toMatchOpenApi(spec, { request: true })` checks the request a response answers as it was sent (the real header values and the buffered body, through an `@internal` accessor on `HttpResponse`; a streamed body is not kept and is skipped).

**Schemas.** OpenAPI 3.0 schemas are validated as JSON Schema **draft 4** (boolean `exclusiveMinimum`/`exclusiveMaximum`, `$ref` siblings ignored, as 3.0 defines), with `nullable: true` converted: `type: 'string'` becomes `['string', 'null']` (and `null` is added to an `enum`), and a `nullable` without `type` (next to `allOf`, `oneOf` or a `$ref`) wraps the schema in `anyOf: [{ type: 'null' }, schema]`, whose `null` branch is left out of error reports. 3.1 schemas are 2020-12 (or the draft `jsonSchemaDialect` names; another dialect is refused), so type arrays, numeric `exclusiveMinimum`, boolean schemas and `$ref` siblings work as JSON Schema says, and `nullable` is an unknown keyword. For both, a property marked `readOnly` is not required in requests and `writeOnly` not in responses (property flags are collected from the schema and its `allOf` branches, following `$ref`s, so `allOf: [{ $ref: Base }, { required: ['id'] }]` with `Base.properties.id.readOnly` does not require `id` in a request; a `$ref`'d schema's own `required` sees only its own and its `allOf` branches' flags, not its siblings'). The formats only OpenAPI defines (`int32`, `int64`, `float`, `double`, `byte`, `binary`, `password`) are not checked; JSON Schema formats (`date-time`, `email`, `uuid`, …) are.

**How references resolve.** The validator (`@cfworker/json-schema`, §4; no new dependency) is given, per direction, a schema-only copy that keeps the document's shape (every `#/…` pointer still resolves): `paths`, `components` with `schemas`, `parameters`, `headers`, `requestBodies`, `responses`, `pathItems`, parameter arrays turned into objects keyed by index, annotations (`example`, `examples`, `xml`, `externalDocs`, `discriminator`, `x-*`) dropped from schemas. Only the **schemas** in it are indexed, each on its own at its pointer (`dereference(schema, lookup, base, pointer)` for `components.schemas.*` and the `schema` of every parameter, header and media type, keyed like the validator keys nested schemas: each step escaped, then `encodeURI`). Every local `$ref` in the copy is rewritten to that same spelling (its steps decoded, then re-encoded), so the raw form (`{id}`, `a%b`), the RFC 6901 §6 percent-encoded form bundlers write (`%7Bid%7D`, `a%25b`) and odd names below the top level (`#/components/schemas/A/properties/a{b}`) all resolve. In 3.0 schemas a string `id` (draft 4's id keyword, not an OpenAPI 3.0 one) is dropped from the copy, so specs generated from draft-4 JSON Schema with repeated ids still index. When loading, every schema and subschema (under schema keywords) must be an object or a boolean; `schema: null` or `properties: { a: 'string' }` is refused with its location (`… is not a schema: it is null`). The containers are never handed to the indexer: it would take them for schemas, skip keys that are JSON Schema keywords (a `default` response, a component named `type` or `format`) and read an `id` key (a parameter or header named `id`) as a schema id ("Duplicate schema URI"). Indexing happens once per direction with a fixed `https://prism.invalid/openapi.json` base (never fetched), and each value is checked with `validate()` at its pointer, so compiled state is cached on the `OpenApiSpec`; load a spec once and reuse it. External `$ref`s are looked for when loading in everything except data (`example`, `examples`, `default`, `const`, `enum`, `x-*`), where those words are fixed fields; under a name map (`properties`, `responses`, …) a key named `default` is a name and is searched.

**Errors.** `OpenApiError`: `source` (`request`/`response`), `in` (`operation`, `status`, `content-type`, `header`, `body`, `path`, `query`, `cookie`), `name` (header or parameter), `pointer` (RFC 6901 JSON pointer into the body or parameter value, `''` for the whole) and the same place as a JSON `path`, `keyword`, `message`, and `schemaPath`, a pointer into the **spec** with `$ref`s followed (`#/components/schemas/Order/properties/qty/minimum` instead of `…/schema/$ref/properties/…`). Leaf errors are reduced as in §4. `formatOpenApiError` gives one line: `response body /qty: 0 is less than 1. (#/components/schemas/Order/properties/qty/minimum)`. The matcher lists the first five and keeps all in `details.openApiErrors` (plus `details.operation`); messages go through `maskSecrets` like the other matchers. The validator's messages quote schema values (an `enum` list; a `pattern` is not even quoted) and numbers, but not strings from the request or response, so header and cookie values do not appear. A spec problem found while validating (a `$ref` to nothing) throws `invalid-request` instead of failing the assertion.

**Fixed on the way.** The validator percent-encodes property names in its locations (`gift%20wrap`); `validateSchema` now decodes them (`$['gift wrap']`), and a property with such a name that failed its own schema no longer also yields an `additionalProperties` error.

**Cost.** Nothing changes on the request path: validation runs only when a test calls it. Indexing a spec happens on first use per direction.

## 11. GraphQL client (API-5, P1-42)

```ts
test('an order is paid', async ({ api }) => {
  const created = api.graphql({
    query: 'mutation Create($input: OrderInput!) { createOrder(input: $input) { id } }',
    variables: { input: { sku: 'TSHIRT-M', qty: 2 } },
    operationName: 'Create',
  });
  await expect(created).toHaveNoGraphQLErrors();
  const { createOrder } = await created.data<{ createOrder: { id: string } }>();
  await expect((signal) =>
    api.graphql({ query: 'query($id: ID!) { order(id: $id) { status } }', variables: { id: createOrder.id }, signal }),
  ).toHaveGraphQLData('$.order.status', 'PAID');
});
```

**Request.** `HttpClient.graphql({ query, variables?, operationName?, extensions?, url?, method?, ...requestOptions })` is a method of every client (so of the `api` fixture and of load-test clients) and goes through the same pipeline: middleware (auth helpers), the cookie jar, timeouts, the signal, metrics. `POST` to `url` (default `/graphql`, joined to `baseURL` like any path) with the JSON body `{ query, variables, operationName, extensions }` (absent keys left out). `method: 'GET'` puts the same members in the URL query (`variables` and `extensions` as JSON), as GraphQL over HTTP allows for queries only. `accept: application/graphql-response+json, application/json` is sent unless the request sets `accept`. The metrics `name` (the PERF-3 grouping key) defaults to `operationName`. `json`, `body`, `form`, `multipart` and the HTTP `query` option are not accepted: the client builds the body, and `query` names the document. Other URL query parameters go into `url` (`url: '/graphql?tenant=a'`); with `GET` the GraphQL parameters are appended to them. URLs reach logs and reports, so with `GET`, `maskUrl` masks the values of secret-named variables (the query-key rule: `token`, `password`, `apiKey`, …, at any depth) inside the `variables` parameter; a secret under another name stays readable, so secret variables belong in a `POST`. Invalid options (no document, `method` other than `POST`/`GET`, non-object `variables`/`extensions`, an empty `operationName`) reject with a `TypeError` before anything is sent.

**Breaking change to `HttpClient`.** `graphql()` is a new **required** member of the exported `HttpClient` interface. Code that calls a client is not affected, but code that *implements* `HttpClient` itself (a wrapper, or a fake in a user's tests) no longer compiles until it adds `graphql`; in this repository that was `iterationClient` in `@prismtest/perf`, updated in P1-42. The member is required rather than optional on purpose: with `graphql?()`, every `api.graphql(...)` call in a strict TypeScript test would need `!` or `?.`, which costs every user to spare the few who implement the interface. `@prismtest/api` is not published yet (0.x), so no released user is affected; the release notes of the first release that ships P1-42 must list it.

**Mutations over GET.** A mutation or subscription sent with `GET` is refused before sending. The operation's type comes from a light scan of the document (`graphqlOperationType`, internal): comments, strings, block strings, nesting, fragments and directives are skipped, and the operation `operationName` selects (or the only one) gives the type. When the scan cannot tell (a syntax error, an unknown name, several operations without a name), the request is sent and the server decides; a conforming server answers a mutation over GET with 405.

**Responses.** GraphQL errors usually come with HTTP 200, so they never reject the request promise. `ResponsePromise` gains two readers on the returned `GraphQLResponsePromise`: `.result()` returns `{ data, errors, extensions }` (partial data next to errors), `.data()` returns `data` and rejects with `GraphQLResponseError` when there are errors or no data. A body that is not a GraphQL response (not JSON, not an object, neither `data` nor `errors`, a malformed `errors` entry) rejects both with `GraphQLResponseError`, whatever the HTTP status, so a 400 with `application/graphql-response+json` errors is read like a 200. `parseGraphQLResponse(res)` does the same for a response sent by hand. `GraphQLResponseError` carries `errors`, `data`, `status` and the masked `request`; its message names the request, the status and each error as `path: message (CODE)` (`orders[0].sku: SKU hidden. (FORBIDDEN)`), goes through `maskSecrets`, and never quotes the body.

**Assertions** (retrying with the function form, like the other matchers, §3):

| Matcher | Passes when |
| --- | --- |
| `toHaveNoGraphQLErrors()` | the body is a GraphQL response with no `errors` (or an empty array). A failure lists up to five errors with their paths and codes; all are in `details.graphqlErrors` |
| `toHaveGraphQLError(expected?)` | there is an error; with a string or RegExp, one whose message matches; with `{ message?, path?, code? }`, one error that matches all given (`path` as an array or as `formatGraphQLPath` writes it, `code` is `extensions.code`) |
| `toHaveGraphQLData(path, expected?)` | `data` has a value at the JSON path (`$.order.status`, the subset of `toHaveJsonPath`), deep-equal to `expected` or matching a RegExp. Errors next to the data do not fail it; a failure lists them |

A body that is not a GraphQL response fails all three with and without `.not`, as unreadable bodies do for `toHaveJsonPath`. Values under secret-looking keys are masked in messages as in §3.

**Dependency (decision D4).** P1-42 adds none. Sending a document needs no parser; the only place the client looks inside the document is the GET guard above, where a scan of about 80 lines is enough and an unsure answer defers to the server. The `graphql` package (MIT, no dependencies), approved in D4, comes with P1-43, which needs a real parser and validator to check operations and responses against SDL or an introspection result; P1-43 can then replace the scan with `parse()`.

**Not in P1-42.** Schema validation (P1-43), `DocumentNode` input (a `gql` tag result; pass `print(doc)` for now), persisted-query helpers beyond passing `extensions`, multipart file uploads (the GraphQL multipart request spec), subscriptions over WebSocket or SSE (API-6), and batching (an array of operations in one request).
