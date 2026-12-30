# Reference API server (P1-47)

The API the reference suite tests (API-1 to API-5 and API-8), the reference web app (P1-48) reads,
and the Android reference app (P1-49) calls through the emulator's `10.0.2.2`. A local test
server, never deployed: in-memory state, fixed test credentials, no logging. **Node built-ins
only**; TypeScript run by Node's type stripping (Node 22.18+, or `--experimental-strip-types` on
22.12 to 22.17), like the runner's test files.

```ts
import { startReferenceApi } from '../apps/api/server.ts';

const server = await startReferenceApi(); // 127.0.0.1, random port, ready in well under 1 s
server.url; // http://127.0.0.1:54321
server.emulatorUrl; // http://10.0.2.2:54321
server.credentials; // the test credentials below
server.reset(); // or POST /reset
await server.close(); // closes keep-alive connections and cancels pending /slow waits
```

From a shell (prints one JSON line with `url`, `emulatorUrl` and `port`, stops on Ctrl+C,
SIGTERM, or with `--stop-on-stdin-end` when its stdin closes):

```sh
node tests/reference/apps/api/cli.ts --port 0 --host 127.0.0.1
```

Options of `startReferenceApi`: `host` (default `127.0.0.1`; `0.0.0.0` only for a physical
device on a trusted network), `port` (default `0`), `credentials` (replace any of the defaults),
`tokenLifetimeSeconds` (default 3600), `now` (a clock for token expiry and `createdAt`).

## Routes

`openapi.json` (OpenAPI 3.1.0) documents every REST route; `GET /openapi.json` serves it with
`servers` set to the host the client used. Errors are JSON `{ error, message }`.

| Route | What it does |
| --- | --- |
| `GET /health` | `{ "status": "ok" }` |
| `POST /reset` | Drops orders, sessions, tokens and `/flaky` counters |
| `GET, POST, PUT, PATCH, DELETE /echo` | The request as received: method, path, query, headers, body |
| `GET /status/{code}` | Answers with that status (200 to 599) |
| `GET /flaky?key=&failures=2&status=503&retryAfter=` | The first `failures` requests per `key` fail with `status` (and `Retry-After`), then 200 `{ attempt }` |
| `GET /slow?ms=1000&phase=headers\|body` | Waits before the headers, or after the first body bytes (up to 30 s) |
| `GET /redirect/{n}` | `n` relative 302 hops, then 200 |
| `GET, POST /redirect-to?to=/path&status=302` | One redirect to a path on this server (301, 302, 303, 307, 308); other origins are refused |
| `POST /login[?next=/path]` | Form or JSON `username`, `password`; sets `sid` (`HttpOnly; SameSite=Lax`); 204, or 303 to `next` |
| `POST /logout` | Ends the session, clears the cookie |
| `GET /me` | The signed-in user from the session cookie or a bearer token, else 401 |
| `GET /cookies`, `GET /cookies/set?name=value` | Cookies received; set cookies, then redirect to `/cookies` |
| `POST /form` | URL-encoded fields, repeated names as arrays |
| `POST /upload` | Multipart: text fields and files with `size` and `sha256` (bodies up to 16 MiB, else 413) |
| `GET, POST /orders` | List (`?state=`, `?limit=`) and create (`{ sku, qty }`, 201 with `Location`; a repeated `Idempotency-Key` returns the first order) |
| `GET, PUT, PATCH, DELETE /orders/{id}` | Read, replace, change (pending only, else 409), delete |
| `POST /orders/{id}/pay`, `/cancel` | Pay or cancel |
| `GET /auth/basic`, `/auth/bearer`, `/auth/api-key` | Need HTTP Basic; the static bearer token or an OAuth access token; the API key in `x-api-key` or `?api_key=` |
| `GET /oauth/authorize` | OAuth 2.0 authorization endpoint, PKCE S256 required, approves at once (`consent=deny` answers `access_denied`) |
| `POST /oauth/token` | `client_credentials`, `authorization_code`, `refresh_token` (rotated; reuse revokes the family) |
| `POST, GET /graphql` | GraphQL over HTTP (`application/json`); GET for queries only |
| `GET /graphql/schema.graphql` | The GraphQL schema as SDL |

**Orders pay themselves:** a pending order becomes `paid` on its third read (`GET /orders/{id}`
or the GraphQL `order` field), so a retrying assertion can wait for `paid` without timers.

**GraphQL** (`graphql.ts`, no library): queries and mutations, `operationName`, variables with
defaults and coercion, aliases, fragments, `@include`/`@skip`, `__typename`, validation errors
with locations, field errors with `path` and null propagation. `failing` always errors and
`order(id:)` errors with `NOT_FOUND`, for tests of partial data. No subscriptions or
introspection (use the SDL).

**CORS:** origins on `127.0.0.1`, `localhost`, `[::1]` and `10.0.2.2` (any port) get
`access-control-allow-origin` with credentials; preflights are answered.

## Test credentials

Fixed defaults (test data, not secrets), in `server.credentials`, replaceable per server:

| What | Value |
| --- | --- |
| User (login, Basic, OAuth resource owner) | `ada` / `reference-password` |
| Static bearer token | `reference-static-token` |
| API key | `reference-api-key` |
| Confidential OAuth client | `reference-confidential` / `reference-client-secret` |
| Public OAuth client (PKCE) | `reference-public` |

OAuth redirect URIs: `http(s)` on `127.0.0.1`, `localhost`, `[::1]` or `10.0.2.2` (any port and
path), or the app scheme `com.prismtest.reference:`. Scopes: `orders:read` (default),
`orders:write`, `profile`.

## Android emulator

The emulator reaches the host's `127.0.0.1` as `10.0.2.2`, so the default bind address works.
The server builds no absolute URL from its own address: redirects are relative and
`/openapi.json` uses the `Host` header. `emulator-check.ts` proves it on a booted emulator (it
sends requests from inside the emulator with `nc`); `.github/workflows/android-emulator.yml` runs
it on API 29 and 34.

## Tests

`*.test.ts` here run with `pnpm test` (Vitest): start and stop timing, every route, the OAuth
flows through `@prismtest/api`'s own middleware, the GraphQL parser and executor, the OpenAPI
document against the OpenAPI 3.1 meta-schema (`@readme/openapi-schemas`, MIT, dev dependency)
and every documented operation against live answers with `toMatchOpenApi(spec, { request: true })`.
