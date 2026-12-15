# Quick start: API testing

Test an HTTP API with the `api` fixture. It runs in the same runner and report as your UI tests.

::: info Status
**Works today:** REST over HTTP and HTTPS, auth helpers, retrying response assertions, JSON Schema checks, cookies per test. **Planned:** OpenAPI validation, OAuth2 authorization code with PKCE, and `app.signInWith` come next. `applySession` and `readSession` exist, but no bundled driver can set or read cookies yet, so on a browser they fail with `unsupported` until P0-25b lands. GraphQL and WebSocket follow in phase 1.
:::

## 1. Configure the base URL

<<< @/examples/api/prism.config.ts

`use.api` options:

| Option | Default | What it does |
| --- | --- | --- |
| `baseUrl` | `use.baseUrl`, if it is an http(s) URL | Base of relative request URLs |
| `headers` | | Headers sent with every request. Secret-looking ones are masked |
| `timeoutMs` | `30000` | Time limit per request; `0` means none |
| `cookies` | `true` | A cookie jar per test |
| `maskHeaders` | | More header names to mask in logs and reports |

## 2. Write a test

<<< @/examples/api/orders.test.ts

- A test that names `api` gets a fresh client with its own cookie jar. It is closed after the test.
- `api.extend()` makes a client with extra options. Here it adds a bearer token.
- HTTP error statuses are responses, not exceptions. Check them with `toHaveStatus`.

## Helpers

Import helpers from `prismtest/api`:

| Helper | What it does |
| --- | --- |
| `bearerAuth`, `basicAuth`, `apiKeyAuth`, `oauth2ClientCredentials` | Auth middleware. Credentials are masked in reports |
| `validateSchema` | Check a value against a JSON Schema |
| `exportSession`, `importSession` | Save the cookies of a client, and load them into another |
| `applySession`, `readSession` | Move a signed-in session from `api` to `app` and back. Need a target with `setCookies()`/`getCookies()`; browser support is planned (P0-25b) |
| `createHttpClient` | A client outside the `api` fixture |

## Assertions

`expect(response)` with `toHaveStatus`, `toHaveHeader`, `toHaveJsonPath`, `toMatchSchema` and `toRespondWithin`, each with `.not`.

Pass a function instead of a response to retry: Prism sends the request again until the assertion passes or the expect timeout runs out.

## Run

```sh
npx prism test
```
