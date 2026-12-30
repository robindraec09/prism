# Design note: HTTP engine v0

| | |
| --- | --- |
| Task | P0-13; P0-24 (bodies, cookies, decompression, body limits, discard mode, query fix, `PreparedRequest` change: §4.1 to §4.6); P1-44 (retry middleware, §4.7) |
| Requirements | API-1 (partly, see §8), groundwork for API-2, API-3, API-8, PERF-1, PERF-3, PERF-5 |
| Package | `@prismtest/api` (`packages/api`, private, MIT). The engine itself uses only Node built-ins; since P0-25 the package depends on `@prismtest/core` and `@cfworker/json-schema` for the testing layer ([api-testing.md](./api-testing.md)) |
| Status | Draft for review. The metrics hook interface (§5) needs sign-off from `perf-engineer` (P0-12) |

## 1. Goal

One request pipeline that API tests and the load engine share (PRD architecture: "HTTP engine: one request pipeline (auth, retries, schema checks, metrics) for API tests and load tests"). v0 covers: all methods, headers, query, JSON and text bodies, base URL, redirects, timeouts, response helpers, a middleware pipeline, metrics hooks and secret masking. It must add less than 5 ms per request (PRD non-functional "API speed") and, for load tests, less than 1 ms on reported p95 ("Measurement accuracy").

## 2. Transport: `node:http` / `node:https`, not `fetch`

Both are built into Node, so neither adds a dependency. We use `node:http` and `node:https` with a keep-alive `Agent` per client.

| Need | `node:http` | Built-in `fetch` (bundled undici) |
| --- | --- | --- |
| Phase timings (dns, connect, tls, ttfb) per request | Socket events `lookup`, `connect`, `secureConnect` and `ClientRequest` events give every phase directly | No per-request timing API. Resource Timing entries go to a global, size-limited buffer and have to be matched back to requests; `diagnostics_channel` hooks are undici-internal |
| Wire bytes sent and received | `socket.bytesWritten` / `bytesRead` deltas | Not exposed |
| Redirect control (per-hop metrics, credential stripping, hop list) | We run the loop, so each hop is observable | `redirect: 'follow'` hides the hops and their timings; with `manual` we would still re-implement the loop |
| Connection pool control for the load engine (PERF-5) | `Agent` options (`maxSockets`, `keepAlive`), shareable, injectable | Needs `undici.Agent` as a dispatcher, which is not importable without installing `undici` |
| Overhead | Thin; measured below | WHATWG `Request`/`Response`/streams objects per call; slower than undici's own `request()` |
| HTTP/2 | Not in `node:http` (separate `node:http2`) | Not by default either |

The trade-off: we implement redirects, body encoding and timeouts ourselves (about 300 lines), and HTTP/2 needs a separate transport later. In exchange we get exact timings and byte counts, which PERF-3 needs, and full control of the hot path.

## 3. Pipeline

```
client.post(url, options)
  └─ prepare: base URL + path, query, merged headers (lower-case), body encoding, defaults
      └─ middleware[0] ─▶ middleware[1] ─▶ … (composed once per client, not per request)
          └─ transport: redirect loop (cookie jar read before and written after each hop)
              └─ exchange: one HTTP request on a pooled socket (body sent or streamed),
                 response body buffered, decompressed or discarded, size limit, timings
                  └─ onMetrics hooks (once per exchange, synchronous)
```

- **`createHttpClient(options)`** returns an `HttpClient` with `request`, `get`, `head`, `post`, `put`, `patch`, `delete`, `options`, `extend` and `close`. Every method returns a `ResponsePromise`: a `Promise<HttpResponse>` with `.json()` and `.text()`, so the PRD sketch `await api.post('/orders', { json }).json()` works as written.
- **Middleware** is `(request, next) => Promise<HttpResponse>`, Koa-style. It may change the `PreparedRequest`, call `next` several times (retries), or replace the response. Auth (API-2), retries, logging and request mocking (API-9) are planned as middleware. The chain wraps the whole redirect loop, so auth runs once per logical request and retries cover all hops.
- **`extend(options)`** layers options over a client (headers and tags merged; middleware, hooks and masked names appended; scalars replaced) and shares the parent's connection pools. A load test creates one client and extends it per virtual user without opening extra pools.
- **`close()`** destroys pools the client created. Agents passed in `agents` are never destroyed.

## 4. Semantics

- **URLs.** Relative paths are appended to `baseURL`'s path (`http://h/api` + `/users` → `http://h/api/users`), unlike `new URL(path, base)`, which would drop `/api`. A query in `baseURL` is kept and the path's query appended (`http://h/api?api-version=2024` + `/x?y=1` → `/api/x?api-version=2024&y=1`); both raw query strings are joined as they are, without re-encoding. Only `scheme://…` is absolute and bypasses `baseURL`, so colon paths such as `files:batchDelete` are joined. Only `http:` and `https:`.
- **Query.** `query` is appended to any query already in the URL; arrays repeat the key; `null`/`undefined` are skipped. `URLSearchParams` is accepted. Only the new parameters are encoded (`application/x-www-form-urlencoded`, space as `+`); the query already in the URL is kept byte for byte and the two raw strings are joined with `&` (§4.6).
- **Headers.** Names are lower-cased. Request headers override defaults; `undefined`/`null` removes a default. Middleware may write mixed-case names (`req.headers.Authorization = …`); the transport lower-cases all names again before sending and before applying redirect rules, so credential stripping and the automatic `content-length` cannot be bypassed or duplicated.
- **Bodies.** `json` → `JSON.stringify`, `content-type: application/json`. `body: string` → UTF-8, `text/plain;charset=utf-8`. `body: Uint8Array` → `application/octet-stream`. `form` and `multipart`: §4.1. An explicit content type always wins, except for `multipart`, whose content type carries the boundary. Only one of `json`, `body`, `form` and `multipart` may be set (`TypeError` otherwise). `content-length` is set by the transport from the final body, so middleware can change the body safely.
- **Methods.** Any method token, sent upper-cased.
- **Timeouts.** `timeout` (default 30 000 ms, `0` = none) bounds the whole logical request: queueing for a socket, connect, send, all redirect hops and reading the body. On expiry the socket is destroyed and the promise rejects with `HttpTimeoutError` naming the phase (`queue`, `connect`, `send`, `response`, `body`), for example: `GET http://127.0.0.1:4000/slow timed out after 50 ms while waiting for the response headers. Raise \`timeout\` for this request, or in createHttpClient({ timeout }), if the server is expected to be this slow.` A retry middleware gets a fresh budget per `next` call.
- **Abort.** `signal` rejects with code `ABORTED`, also when already aborted.
- **Redirects.** `follow` (default, up to `maxRedirects` = 20, an integer ≥ 0; anything else is a `RangeError`), `manual` (return the 3xx), `error` (reject with `REDIRECT_BLOCKED`). As in the Fetch standard: 303 (except HEAD) and 301/302 on POST become GET without body or body headers; 307/308 keep method and body; `authorization`, `proxy-authorization` and `cookie` are dropped on a cross-origin hop. `res.redirects` lists the URLs that redirected.
- **Errors.** HTTP error statuses are responses, never exceptions (tests assert on them). `HttpRequestError` with `code` `TIMEOUT` | `ABORTED` | `NETWORK` | `TOO_MANY_REDIRECTS` | `REDIRECT_BLOCKED` | `INVALID_REQUEST` | `REQUEST_BODY` | `BODY_TOO_LARGE` | `DECOMPRESSION` is thrown only when there is no usable response. It carries the masked request and the original error as `cause`. `BODY_TOO_LARGE` is an `HttpBodyTooLargeError` with `limit`, `received` and `status`.
- **Responses.** The body is read whole into a `Buffer` (decompressed, §4.3), or counted and dropped in discard mode (§4.4). `status`, `statusText`, `ok`, `url`, `headers` (lower-case, repeated values joined with `", "`), `header(name)`, `getSetCookie()`, `text()` (charset from `content-type`, UTF-8 by default), `json<T>()` (a `SyntaxError` that names the request, status, content type and body size; neither the body nor V8's parse error, which quotes the body, is included, because bodies can hold tokens; the parse position is added when V8 reports one), `timings`, `elapsed` (all hops), `redirects`, `request` (masked). `text()` and `json()` are synchronous because the body is already in memory.
- **Stale keep-alive sockets.** A server may close an idle keep-alive socket at the moment the client reuses it; the request then fails with `ECONNRESET`/`EPIPE` before any response byte. Usually the server never saw the request, but a server can also read and commit a request and then reset the connection, so a re-send can submit it twice (reproduced in review). The client option `retryStaleConnections` decides:
  - `idempotent` (default): up to 3 re-sends for `GET`, `HEAD`, `OPTIONS`, `TRACE`, `PUT`, `DELETE`, and for other methods (`POST`, `PATCH`) only when the request carries an `Idempotency-Key` header.
  - `all`: also non-idempotent methods, but at most 1 re-send. Meant for the load engine, chosen knowingly, where a rare duplicate is cheaper than spurious connection errors.
  - `none`: never.

  Re-sends use another socket within the same timeout budget; each failed socket is destroyed, so the pool drains. Only reused sockets qualify; failures on a fresh connection, and failures after the first response byte, are never re-sent. To make this rare, the default agents close idle sockets after 4 s (`timeout` agent option, which only closes *free* sockets, so a slow response is not cut), before Node servers (5 s) and most proxies close them; Node also honours a server's `Keep-Alive: timeout=N`. A review probe against a server that closes idle sockets after 50 ms went from 21/200 GET failures to 0/200.
- **Compression.** See §4.3.

### 4.1 Form and multipart bodies (P0-24)

- **`form`** takes the same shapes as `query` (object with arrays and skipped `null`/`undefined`, or `URLSearchParams`) and sends `application/x-www-form-urlencoded` with a `content-length`.
- **`multipart`** takes `{ name: value }` in insertion order. Strings, numbers and booleans are text fields, arrays repeat a field, `MultipartFile` objects (`{ data, filename?, contentType?, size? }`) are file parts. `data` is a `Uint8Array`/`Buffer`, a `Readable`, or a function returning a new `Readable`. `filename` defaults to `blob` and `contentType` to `application/octet-stream`, as in browsers.
- **Encoding.** As the WHATWG HTML multipart/form-data algorithm: field names and file names are UTF-8, and `"`, CR and LF in them are written as `%22`, `%0D`, `%0A`, so a name cannot close the parameter or inject a header line. A part content type containing CR or LF is a `TypeError`.
- **Boundary.** `----PrismFormBoundary` + 24 hex characters from `crypto.randomBytes` (96 bits), new for every request. In-memory content (text fields and byte files) is searched for the delimiter and a new boundary is drawn on a hit; streamed content cannot be searched in advance, and a 96-bit random boundary makes a collision negligible. The engine always sets `content-type: multipart/form-data; boundary=…`, overriding a user content type, because a content type without the right boundary cannot be parsed.
- **Streaming.** With no stream parts the body is one `Buffer` (fast path, `content-length`). With a stream part, `PreparedRequest.body` is a `StreamBody` (`{ length, replayable, open() }`): `open()` returns a `Readable` built from an async generator that yields the part headers and pipes each file stream chunk by chunk into the socket with backpressure, so a large file is never held in memory (a test uploads 64 MiB and checks the server receives data long before the source is read to the end). `length` is known when every stream part has a `size`; the request then has a `content-length`, otherwise `transfer-encoding: chunked`, set explicitly because Node does not use chunked encoding by default for `GET`, `DELETE` or `OPTIONS`.
- **Declared sizes.** A stream that yields more or fewer bytes than its `size` fails the request with `REQUEST_BODY` (a server would otherwise receive a corrupt request). A stream that errors fails with `REQUEST_BODY` too, with the stream's error as `cause`.
- **Re-sending.** A `Readable` can be read once. A body with one is not `replayable`: it is never re-sent after a stale keep-alive failure, and a 307/308 redirect fails with `REQUEST_BODY` and a message suggesting `data: () => createReadStream(path)`. A function source is opened again for each send. 301/302 (POST) and 303 drop the body together with `content-*` and `transfer-encoding` headers.
- **Early answers.** If the server answers (for example `413`) before the upload ends, the response is returned, the source stream is destroyed and the connection is closed rather than reused. If the server closes the connection during the upload, the request fails with `NETWORK` and the source stream is destroyed.

### 4.2 Cookies (P0-24)

- **Opt-in, per client.** `createHttpClient({ cookies: true })` creates a `CookieJar`; `cookies: jar` uses a given jar (several clients share one session); `cookies: false` or leaving it out (on a root client) means no cookies. `client.cookies` exposes the jar.
- **Sessions and `extend()`.** Leaving `cookies` out in `extend()` keeps the parent's jar (same session, for example an admin client with extra headers); `extend({ cookies: true })` gives the new client its own empty jar. The load engine must create each virtual user with `extend({ cookies: true, ... })` so sessions do not leak between virtual users.
- **Parsing** follows RFC 6265 / 6265bis: name and value split at the first `=` and trimmed; `Expires` (any `Date.parse` date; invalid dates ignored), `Max-Age` (integer seconds, wins over `Expires`, `<= 0` deletes), `Domain` (leading dot dropped, lower-cased; must domain-match the request host, otherwise the cookie is ignored; without it the cookie is host-only), `Path` (must start with `/`, otherwise the default path, the request path's directory), `Secure`, `HttpOnly`, `SameSite` (`Strict`/`Lax`/`None`, other values ignored). Cookies with control characters, an empty name, or name plus value over 4096 bytes are ignored. `__Secure-` needs `Secure`; `__Host-` needs `Secure`, no `Domain` and `Path=/`. A `Secure` cookie is accepted only from https or a loopback host (`localhost`, `127.0.0.0/8`, `[::1]`, as browsers treat them as secure), and an http origin cannot overwrite a `Secure` cookie. Identity is name + domain + host-only flag + path; a newer cookie replaces the old one and keeps its creation order.
- **Sending.** Before each hop the transport asks the jar for cookies that domain-match (host-only: exact host; IP hosts never match parents), path-match (on `/` boundaries) and are not expired; `Secure` cookies only over https or to loopback. They are sorted longest path first, then oldest first, and appended after any `cookie` header the request sets itself. The jar is consulted per hop, so on a cross-origin redirect the stripped user `cookie` header is not sent while the target's own jar cookies are.
- **Storing.** `Set-Cookie` from every exchange, redirect hops included, is stored before the redirect is followed (a login that sets the session on its 302 works).
- **Not enforced:** `SameSite` (an API client has no initiating site; it is stored for API-8, where cookies go to a browser) and the public-suffix list (none is bundled, to stay dependency-free; single-label domains such as `Domain=com` are refused, but `Domain=co.uk` is accepted). Limits: 180 cookies per domain and 3000 per jar.
- **Masking.** Cookie values never appear in logs: the request `cookie` and response `set-cookie` headers are masked as before, jar cookies are added only to the wire headers (not to `res.request` or metrics), and `JSON.stringify` / `console.log` of a jar or of a `Cookie` show `value: '***'`. Invalid cookies are dropped silently, never logged. `cookie.value` stays readable for test code.
- **API-8.** P0-25 hands a session to a browser with `jar.all()` (`exportSession`, api-testing.md §6) (name, value, domain, host-only, path, expiry, Secure, HttpOnly, SameSite are all kept for that) and import one with `setCookie()`.

### 4.3 Decompression (P0-24)

- **On by default** (`decompress: true` on the client or per request). The client adds `accept-encoding: gzip, deflate, br` plus `, zstd` when the running Node has `zlib.createZstdDecompress` (Node 22.15+, 23.8+), as a default header that middleware sees and users can override or remove like any other. `decompress: false` removes that default header and returns bodies as received.
- **Decoders** are `node:zlib` streams: `createGunzip` (`gzip`, `x-gzip`), `createInflate` or `createInflateRaw` for `deflate` (chosen from the first two bytes, because some servers send raw deflate although RFC 9110 says zlib), `createBrotliDecompress`, `createZstdDecompress`. A list such as `content-encoding: gzip, br` is undone right to left. `identity` is skipped; an unknown coding leaves the body as received. Decoders are created on the first body byte, so empty bodies, `HEAD`, 204 and 304 need none (zlib would call an empty input truncated).
- **Strict.** Corrupt or truncated compressed data fails with `DECOMPRESSION` (zlib's default flush), so a broken server is noticed instead of yielding half a document. The message names the coding and suggests `decompress: false` to read the raw bytes.
- **Headers stay as received.** `content-encoding` and `content-length` are not rewritten, so tests can assert that a server compresses. `res.header('content-length')` describes the encoded body and equals the new `res.encodedBodySize`; `res.body.length` is the decoded size.
- **Timings.** `receive` ends at the last body byte received; the new `timings.decode` is the decompression tail after it (zlib works while the body streams in, so this is usually small); `total` ends when the decoded body is ready. Uncompressed and discarded bodies have `decode: 0` and `total` as before.

### 4.4 Maximum body size and discard mode (P0-24, PERF-5)

- **`maxBodySize`** (bytes, client default or per request; `0` = no limit, the default, as in v0). In `buffer` mode it applies to the decoded size, so a small compression bomb is stopped (a test sends 50 MiB of zeros gzipped to ~50 KB against a 1 MiB limit). Without decoding, a `content-length` over the limit fails at once, before any body byte is read; otherwise the count is checked on every chunk. `HEAD`, 1xx, 204 and 304 are exempt. Going over fails with `HttpBodyTooLargeError` (`BODY_TOO_LARGE`, `limit`, `received`, `status`), the request and its socket are destroyed (the connection never returns to the pool; tests check the server sees it close and the agent holds no socket), decoders and upload streams are destroyed, and the buffered chunks become garbage.
- **`responseBody: 'discard'`** reads the body to the end so the keep-alive connection can be reused, counts it (`res.encodedBodySize`, `RequestMetrics.encodedBodySize`), and keeps nothing: `res.body` is empty, `res.bodyDiscarded` is `true`, `text()` and `json()` throw a `TypeError` that names the mode. Discarded bodies are not decompressed (the bytes are unused), but `accept-encoding` is still sent so the server does the work a real client causes. `maxBodySize` still applies, but to the encoded bytes as received, not to a decompressed size (the TSDoc of `maxBodySize` and `HttpBodyTooLargeError` says so).
- **Failures after the headers** (`BODY_TOO_LARGE`, `DECOMPRESSION`, a body cut short, a timeout in the body phase) now report the response `status` and the body bytes counted so far in the metrics record; `status` is `undefined` only when no response head arrived.

### 4.5 `PreparedRequest` type change (P0-24, breaking for middleware)

`PreparedRequest` (what middleware receives and passes to `next`) changed in a source-incompatible way for code that builds one from scratch rather than copying the request it got:

- `body` is now `Buffer | StreamBody | undefined` (was `Buffer | undefined`). Middleware that reads `req.body` as a `Buffer` (to sign it, say) must check `Buffer.isBuffer(req.body)` first; a multipart body with a streamed file is a `StreamBody`.
- New required fields `maxBodySize`, `responseBody` and `decompress`. A middleware that returns `{ method, url, headers, ... }` without spreading the incoming request no longer type-checks; spread it (`{ ...req, headers }`) as the examples do.

`StreamBody` gained an optional `dispose()`. The client calls it when the request settles (response, error, abort, a redirect that dropped the body, or middleware answering without `next`) and destroys every one-shot stream of a multipart body, so file streams the upload never reached do not leak file descriptors. If the request options are invalid, the one-shot streams in `multipart` are destroyed too. The package is `0.0.0` and private, so no published API breaks; the change is listed here for users of the workspace build.

### 4.6 `query` option bug (P0-24)

v0 appended `query` with `url.searchParams.append`, which re-serialises the whole query: `%20` became `+`, `~` became `%7E`, `?flag` became `?flag=`, and so on, which breaks signed URLs and APIs that distinguish the forms. `appendQuery` now encodes only the new parameters and joins raw strings (`url.search = existing + '&' + added`); the URL setter leaves existing percent-escapes alone. A regression test sends `?sig=a%2Fb%2B%3D&q=x+y&s=a%20b&u=%E2%9C%93&flag` plus a `query` option and checks the server receives the original bytes followed by the new parameters.

### 4.7 Retry middleware (P1-44)

```ts
const api = createHttpClient({ baseURL, middleware: [retry({ maxRetries: 3 }), bearerAuth(getToken)] });
const res = await api.get('/orders'); // 503, then 200
res.attempt; // 2
```

`retry(options?)` is ordinary middleware (§3), so API tests and load tests opt in the same way, and a client without it behaves as before. It is separate from the stale-connection re-send (§4), which stays inside the transport and is counted by `RequestMetrics.retries`.

- **What is retried.** A response with a status in `statusCodes` (default 408, 429, 500, 502, 503, 504) or an `HttpRequestError` whose code is in `errorCodes` (default `NETWORK`, `TIMEOUT`; `ABORTED` never), up to `maxRetries` times (default 2, so 3 attempts). Only for methods in `methods` (default the idempotent `GET`, `HEAD`, `OPTIONS`, `TRACE`, `PUT`, `DELETE`). `POST` and `PATCH` are retried when listed in `methods`, or per request when the request carries an `Idempotency-Key` header, the same rule as the stale-connection re-send. A body that can be read only once (a one-shot stream, `StreamBody.replayable === false`) is never re-sent: such a request gets one attempt. `shouldRetry(ctx)` can override the status and error rules (and, by returning `true`, the method rule) after every attempt but the last. Errors that are not `HttpRequestError` (a bug in other middleware) are thrown at once.
- **Delay.** `Retry-After` on a retried status (delay-seconds or an HTTP date; a past date is 0) sets the wait, unless `respectRetryAfter: false`. A `Retry-After` longer than `maxRetryAfterMs` (default 60 s) returns the response as it is: the server asked for a pause the test should not sit through, and the caller sees the 503 or 429 with its header. Otherwise exponential back-off with full jitter: before retry *n*, a random delay in `[0, min(maxDelayMs, baseDelayMs × 2^(n−1)))`, defaults 100 ms and 5 s; `jitter: 'none'` waits the computed delay exactly. Full jitter keeps virtual users that failed together from retrying in step.
- **Time and cancellation.** Each attempt gets the request's whole `timeout` (§4), so a request can take up to `(maxRetries + 1) × timeout` plus the delays; an `expect()` with the function form still stops it at its own deadline through the signal. The request `signal` also ends a wait, with `ABORTED` ("…was aborted by its signal while waiting 30000 ms to retry."). `onRetry(event)` is called before each wait with the masked request, the attempt, the status or error, the delay and its `reason` (`retry-after` or `backoff`).
- **Result.** When retries run out, the last response is returned (an HTTP error status is never thrown) or the last error thrown.
- **Attempts in metrics and reports.** `PreparedRequest` gains an optional `attempt` (from 1) that the middleware sets on a copy of the request per attempt, with a fresh copy of the headers, so middleware after it (auth) sets its headers again on each attempt. The transport copies it into `RequestMetrics.attempt` on every record (§5). `res.attempt` reads it, and `serializeRequest` adds `attempt` when it is above 1, so `res.request`, `JSON.stringify(res)`, `HttpRequestError.request` and the reports that show them say which attempt answered or failed. Every attempt is a separate exchange with its own records, a failed one included; a wait emits no record. A load test counts retries as records with `attempt > 1`.
- **Order.** Put `retry()` before auth middleware so every attempt goes through auth again; the OAuth helpers' own one-time retry after a 401 on a cached token (api-testing.md §2) happens inside each attempt.
- **Cost.** Without the middleware, the hot path gains one `req.attempt ?? 1` per metrics record. With it, one request copy per attempt and no timer unless a retry happens.

## 5. Metrics hooks (interface for `perf-engineer`)

```ts
type MetricsHook = (metrics: RequestMetrics) => void;

interface RequestMetrics {
  name: string | undefined;          // request `name` option: the PERF-3 grouping key
  method: string;
  url: string;                       // masked
  status: number | undefined;        // undefined when no response arrived
  error: HttpRequestError | undefined;
  redirect: boolean;                 // a 3xx that was followed
  startTime: number;                 // epoch ms, fractional (performance.timeOrigin + now)
  timings: HttpTimings;              // queued, dns, connect, tls, send, wait, receive, decode, ttfb, total (ms)
  bytesSent: number;                 // socket deltas, HTTP/1.1 bytes before TLS
  bytesReceived: number;
  encodedBodySize: number;           // body bytes as received (before decompression); counted in discard mode
  socketReused: boolean;
  retries: number;                   // stale-socket re-sends (see §4)
  attempt: number;                   // attempt of the logical request, from 1 (retry middleware, §4.7)
  tags: Readonly<Record<string, string>>; // client tags merged with request tags
}
```

- Registered with `createHttpClient({ onMetrics })` or added with `extend({ onMetrics })`.
- Called **synchronously, once per network exchange**: each redirect hop produces a record. A logical request with two redirects produces three records; the load engine can count only `redirect === false` records as requests, or all of them as exchanges.
- **Every failed request produces exactly one record with `error` set.** `status` is `undefined` when no response head arrived (`TIMEOUT`, `NETWORK`, `ABORTED`, `INVALID_REQUEST`, `REQUEST_BODY` before the headers), is the response status when the failure happened while reading the body (`BODY_TOO_LARGE`, `DECOMPRESSION`, a body cut short, a body-phase timeout; P0-24), and is the 3xx status when a redirect could not be followed (`TOO_MANY_REDIRECTS`, `REDIRECT_BLOCKED`, including `redirect: 'error'`); in that case `redirect` is `false`. The record for a redirect is emitted only after the policy decision, so a blocked 302 is never reported as a success.
- A request re-sent after a stale keep-alive socket produces one record, with `retries` set to the number of re-sends. Failed attempts emit no separate record; their time folds into `timings.queued` and `timings.total`, and `socketReused` describes the connection that answered (or the last one tried, if the request failed).
- **Zero cost when unused.** With no hooks the record is never built (one `length` check). Phase marks are always taken because `res.timings` needs them; they are a handful of `performance.now()` calls, and socket listeners are attached only to new connections and removed once they fire.
- Hooks must be cheap and must not do I/O: record into a histogram or a shared buffer and aggregate elsewhere (PERF-5 workers will post aggregates, not records, to the main thread). A hook that throws does not fail the request; it raises a process warning with code `PRISM_METRICS_HOOK`.
- Timings come from `performance.now()` (monotonic, sub-millisecond). `ttfb` = start → response headers; `wait` = request written → response headers (server time).
- The load engine reuses the whole pipeline: `loadTest({ scenario: async ({ api }) => … })` gets an `HttpClient` made with `extend({ onMetrics, tags: { scenario, vu } })` from a per-worker root client. Each worker should pass its own `agents` to tune pooling: `maxSockets` (concurrency per origin), `maxFreeSockets` (default 256; raise it to the number of virtual users per worker so keep-alive sockets are not closed and reopened between iterations) and `timeout` (idle socket lifetime).
- For load tests, use `responseBody: 'discard'` (§4.4) on the worker's root client, `maxBodySize` as a guard, and `extend({ cookies: true })` per virtual user when scenarios log in (§4.2). Scenario steps that must read a body pass `responseBody: 'buffer'` on that request.

Open for `perf-engineer`: whether `RequestMetrics` objects should be pooled or replaced by positional arguments if P0-12 finds allocation pressure at 5 000 req/s; the hook signature can change before the package is published.

## 6. Overhead

`packages/api/bench/overhead.mjs` (run with `pnpm --filter @prismtest/api build && pnpm --filter @prismtest/api bench`) sends 20 000 sequential keep-alive requests per row, 5 rounds, against a local server in the same process, and prints the median per request next to a bare `node:http` request that also reads and parses the body.

Measured on the agents' Linux container (2 vCPUs, Node 22.23), before the review fixes:

| Row | Median per request | Added |
| --- | --- | --- |
| bare `node:http` + `JSON.parse` | 36–40 µs | — |
| `client.get('/x').json()` | 38–44 µs | **+2 to +4 µs** |
| `client.post('/x', { json })` with a middleware, an `authorization` header and a metrics hook | 47–59 µs | +10 to +18 µs (includes the request body the server reads) |

After the review fixes (header normalisation, retry bookkeeping), three runs gave bare 29–30 µs, `get().json()` +5 to +8 µs, POST with middleware and hook +8 to +17 µs. That is still three orders of magnitude below the 5 ms budget. A rough concurrent run (50 in flight, same process) was within noise of bare `node:http`; the real throughput target belongs to P0-12.

**P0-24.** The hot path gained a few branches (body mode, no-body statuses, a `content-encoding` lookup) and one default request header (`accept-encoding`); decoders, the jar and stream bodies cost nothing unless used. On the same 2-vCPU container, which was shared with other jobs and noisy (bare `node:http` moved between 37 and 50 µs from run to run), an A/B of `origin/main` against this branch in one process, rows in random order, 1 KiB body:

| Row | Sequential, CPU µs per request (median of 11) | 64 in flight, req/s (median of 11) |
| --- | --- | --- |
| bare `node:http` | 47.0 | 19 975 |
| `main` `get()` | 50.8 | 15 743 |
| `main` `get()` with the same `accept-encoding` header | 48.5 | 17 374 |
| branch `get()` | 47.3 | 18 128 |
| branch `get()`, `decompress: false` | 45.8 | 17 827 |
| branch `get()`, `responseBody: 'discard'` | 47.5 | 17 433 |

Branch and `main` are within run-to-run noise of each other (another A/B run put the branch 8 µs above `main`, this one 3 µs below); the added latency stays far below the 5 ms budget. `overhead.mjs` wall-clock runs gave `get().json()` +0 to +23 µs over bare for both builds, which is the container's noise, not a measurable change.

`packages/api/bench/throughput.mjs` (`pnpm --filter @prismtest/api bench:throughput`) measures the body modes with 64 requests in flight and rows in random order per round. Same container, two runs (4 000 requests; 9 and 7 rounds):

| Row (req/s, median) | 1 KiB | 64 KiB | gzip JSON, 91 B → 10 KiB |
| --- | --- | --- | --- |
| bare `node:http`, drain | 13 769 | 6 636 / 8 592 | — |
| bare `node:http`, buffer | 15 002 | 5 751 / 6 180 | — |
| Prism `buffer` | 13 502 | 4 750 / 5 476 | 6 444 (decompressed) |
| Prism `discard` | 12 139 | 5 205 / 6 049 | 13 858 (not decompressed) |
| Prism `discard` + metrics hook | 10 939 | 5 751 / 5 864 | — |

**Decompression cost on a load generator.** `accept-encoding` is now sent by default, so in `buffer` mode every response a server compresses is also decompressed by the client, which `main` never did (it sent no `accept-encoding`, so servers answered uncompressed). The `/gzip` route of `throughput.mjs` negotiates like a real server (gzip only when asked; the gzip body is precomputed, so the rows measure client cost only), and `BENCH_COMPARE` adds a row for another build. `origin/main` transpiled with esbuild against this branch, same container, 64 in flight, two runs of 4 000 requests × 9 rounds:

| Row, 10 KiB JSON (91 B gzipped), req/s median | Run 1 | Run 2 |
| --- | --- | --- |
| `main` `buffer` (no `accept-encoding`, server sends 10 KiB identity) | 20 058 | 20 308 |
| branch `buffer`, default (gzip sent, decompressed) | 11 107 | 11 549 |
| branch `buffer`, `decompress: false` (identity, as `main`) | 18 859 | 19 788 |
| branch `discard` (gzip sent, not decompressed) | 21 520 | 20 998 |

Decompressing costs about 40 µs of client CPU per 10 KiB response here (about 43 % fewer requests per second than `main` from one process). That is far below the 5 ms latency budget for API tests, but it caps how much load one generator process can produce. **Load tests should use `responseBody: 'discard'`**: the server still compresses (it does the work a real client causes) and the generator skips decompression, which here is slightly faster than `main`. Use `decompress: false` only to measure the server without compression. P0-26 should make `discard` the default for the load engine's client.

For 1 KiB bodies the modes are within noise of each other and of bare `node:http`. For 64 KiB bodies discard is about 10 % faster than `buffer` (no chunk array, no `Buffer.concat`, nothing left for the GC) and close to bare `node:http` buffering. For compressed responses discard also skips decompression, about 2.2× the request rate of `buffer`. Results from a dedicated 8-core machine (P0-12's harness, once `packages/perf` uses this engine in P0-26) are still needed for PERF-5 sign-off.

**P0-29 (load engine profile).** Two hot spots of this engine showed up under load and were removed without changing behaviour: a client now splits its base URL once and joins each request path with one URL parse instead of three (`baseUrlParts` / `resolveAgainst` in `url.ts`), and the transport passes `node:http` an options object (protocol, hostname, port, path, `auth`) instead of the `URL`, which made Node copy every URL property and merge it with the options per request. Same-process A/B on the 2-vCPU container, 8 in flight, median of 11 rounds, two runs: `get()` in discard mode went from +9.9 / +10.8 µs over bare `node:http` to +6.1 / +5.0 µs. Details and the engine-level numbers: `load-engine.md`, "Engine profile and optimisation (P0-29)".

## 7. Secret masking

- `maskHeaders`, `maskUrl` and `serializeRequest` are exported for logging middleware and reporters.
- Masked headers: `authorization` and `proxy-authorization` (scheme kept: `Bearer ***`), `cookie`, `set-cookie`, common API-key and token headers, any header whose name contains `token`, `secret`, `password`/`passwd`, `api-key`/`api_key`, `session`, `signature` or `credential`, and names from `maskHeaders` in the client options.
- Masked URL parts: all user info (`***:***@`, including a token used as the user name such as `https://ghp_…@github.com`), and the values of query parameters whose names match the same pattern or are exactly `key`, `sig`, `code`, `auth` or `jwt` (`?api_key=***`, `?key=***`). `res.url` and `res.redirects` stay raw for test code; log them with `maskUrl()` or `JSON.stringify(res)`.
- Where masking applies: `HttpRequestError.request` and messages, `RequestMetrics.url`, `res.request`, `JSON.stringify(res)` and `console.log(res)`, and `JSON.stringify` / `console.log` of the `PreparedRequest` middleware receives. Serialised responses and requests leave bodies out (they may hold tokens); only `bodyBytes` is reported. Reporters that want bodies will need a body-masking policy (follow-up).

## 8. Scope against API-1 and follow-ups

API-1 reads "REST client: all methods, headers, query, JSON/form/multipart, cookies, redirects, timeouts". P0-13 is "HTTP engine v0 (methods, headers, JSON bodies, timeouts, metrics hooks)". Not yet covered, proposed as roadmap tasks for `project-manager`:

| Follow-up | Requirement |
| --- | --- |
| ~~Form and multipart bodies~~ (done in P0-24, §4.1) | API-1 |
| ~~Cookie jar, per client / per session~~ (done in P0-24, §4.2); handing the jar to UI tests stays with the `api` fixture | API-1, API-8 |
| ~~`accept-encoding` and gzip/br/deflate/zstd decompression~~ (done in P0-24, §4.3) | API-1 |
| ~~Auth helpers as middleware: basic, bearer, API key, OAuth 2.0 client credentials~~ (P0-25, api-testing.md §2); auth code with PKCE (P0-25b) | API-2 |
| ~~Retry middleware (idempotent methods, `Retry-After`, backoff)~~ (done in P1-44, §4.7) | PRD architecture |
| ~~`expect(res).toHaveStatus()`, header, JSON-path and response-time matchers with retry~~ (P0-25, api-testing.md §3) | API-3 |
| ~~`toMatchSchema()` (JSON Schema)~~ (P0-25, api-testing.md §4); OpenAPI 3.x (P0-25b) | API-4 |
| ~~`api` fixture and `api.session` export~~ (P0-25, api-testing.md §5, §6); driver cookie support for UI tests (follow-up) | API-8 |
| Streaming responses (a max body size and a body-discard mode are done in P0-24, §4.4); HTTP/2 transport; proxy support (`HTTPS_PROXY`) | API-1, API-6, PERF-5 |
| Public-suffix list for the cookie jar (today only single-label domains are refused), if users need browser-equal cookie scoping | API-1 |
| HTTPS test in CI with a generated self-signed certificate (v0 verified HTTPS manually; CI tests use plain HTTP only) | API-1 |
| CommonJS build (P0-16) | PRD runtime |

## 9. Testing

Vitest tests in `packages/api/src/*.test.ts` start a local `node:http` server on `127.0.0.1:0` (`src/test-utils/server.ts`); no external network. They cover every method, base URL joining (base query, colon paths), query encoding, header merging, JSON/text/bytes bodies, charset decoding, large bodies, keep-alive reuse, refused and reset connections, timeouts in the response and body phases, abort, one timeout budget across redirect hops, no abort listeners or timers left behind, all redirect rules (301/302/303 POST→GET, 303 HEAD stays HEAD, 307/308, cross-origin credential stripping including mixed-case headers set by middleware), stale keep-alive socket retry (a raw `node:net` server that closes a connection when it is reused), `maxRedirects` validation, middleware order and retries, metrics records (per hop, failures, redirect failures, masking, throwing hooks), and masking in responses, errors, logs, prepared requests and redirect hops.

P0-24 added, each against a local `node:http` server started in the test (`startHandlerServer`), no sleeps:

- `url.test.ts`: the `query` regression with `%2F`, `+`, `%20`, raw spaces, unicode, `~`, a bare `flag` and a fragment, unit and against the server, base URL query included.
- `body.test.ts`: form encoding; multipart text and byte parts parsed back by a small test parser; name and file name escaping (no header injection); CR/LF content type refused; a new boundary per request and a redraw on collision (injected boundary source); streams with and without `size` (`content-length` vs chunked, also for `PUT`); a 64 MiB upload produced lazily, asserting the server receives data while less than a quarter has been produced; `size` mismatch and stream errors (`REQUEST_BODY`); one-shot stream vs stream factory on a 307; 303 dropping the body and framing headers; a server answering 413 mid-upload (stream destroyed); a server closing mid-upload (`NETWORK`, stream destroyed).
- `decode.test.ts`: gzip, zlib deflate, raw deflate, br, zstd (when Node has it), `gzip, br` chains, a compressed body arriving in 97-byte chunks, unknown codings, empty/HEAD/204 bodies, `decompress: false` per client, per request and via `extend`, user `accept-encoding`; corrupt and truncated gzip (`DECOMPRESSION`, status in metrics, secrets not in the message); a server closing mid-body with and without gzip (`NETWORK`); `maxBodySize` at the limit, over by `content-length` (connection closed server-side, agent empty), over while streaming, a gzip bomb, HEAD exemption, client default and per-request `0`, recovery on a new connection, validation; discard mode (counts, connection reuse, metrics, `text()`/`json()` errors, serialisation, no decompression, limit).
- `cookies.test.ts`: the jar's RFC 6265 rules with an injected clock (attributes, host-only vs Domain, refused domains, IP hosts, default path and path matching, ordering, Max-Age vs Expires, deletion, replacement, Secure from http, prefixes, SameSite, size accounting) and the client (off by default, login/logout, cookies set on a redirect hop, merging with a user `cookie` header, per-client and per-`extend` isolation, shared jars, no cookie values in responses, errors, metrics or jar logs).
