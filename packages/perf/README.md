# @prismtest/perf

Prism's load engine (PERF-1, PERF-3, PERF-5): load scenarios are TypeScript functions that use the
same HTTP engine as API tests (`@prismtest/api`). A coordinator on the main thread splits the load
model across `worker_threads`, merges HDR-style latency histograms from every worker and warns
when the load generator itself saturates. Design and measurements:
[`docs/design/load-engine.md`](../../docs/design/load-engine.md).

Status: skeleton (P0-26). One load model (`constant-arrival-rate`); no reporters, thresholds or
CLI yet.

```ts
// checkout.load.ts
import { loadTest } from '@prismtest/perf';

export default loadTest({
  http: { baseURL: process.env.BASE_URL },
  model: { type: 'constant-arrival-rate', rate: 200, duration: '1m', vus: 100 },
  data: [{ user: 'ada' }, { user: 'bob' }], // per-user rows
  scenario: async ({ api, vu, data, sleep }) => {
    if (vu.iterations === 0) await api.post('/login', { form: data });
    await api.get('/products', { name: 'products' });
    await sleep('500ms'); // think time
  },
});
```

```ts
import { runLoadTest } from '@prismtest/perf';

const result = await runLoadTest(new URL('./checkout.load.ts', import.meta.url));
result.requests['products']?.latency.p95Ms; // per request name
result.iterations.corrected.p95Ms; // from the intended start: no coordinated omission
result.warnings; // generator saturated, VUs exhausted, dropped or interrupted iterations
```

- The coordinator and every worker **import the module**, so scenarios, data and shared API
  flows need no serialisation. Keep the module's top level free of side effects.
- Each virtual user has its own client (`extend({ cookies: true })`): sessions never leak between
  users. Response bodies are **discarded by default** (`responseBody: 'discard'`, no
  decompression); pass `responseBody: 'buffer'` on a request whose body the scenario reads.
- Every cookie a user's jar stores is registered for masking (`sid=***` in error messages such as
  `expect()` failures). Each worker thread keeps at most `maxCookiePairs` pairs (`loadTest()` or
  `runLoadTest` option, default 10,000); the first thread to reach it makes the run emit one
  `PRISM_COOKIE_PAIR_CAP` warning naming the setting.
- Requests are grouped by their `name` option, else by method and URL without the query. Give
  requests with ids in the path a `name`, or they are capped at 100 keys (the rest count as
  `(other)`).

## Benchmark

```sh
pnpm --filter @prismtest/perf build
node packages/perf/bench/engine.mjs --runs 5000x1,5000x2   # <rate>x<workers>
```

Starts the P0-12 target server (`benchmarks/load-engine/server.ts`) in its own process and runs
the engine against it.

```sh
pnpm --filter @prismtest/api --filter @prismtest/perf build
node packages/perf/bench/request-path.mjs                 # CPU µs per request of each layer
node packages/perf/bench/request-path.mjs --mode rate     # 5,000/s, engine scheduler vs minimal
```

`request-path.mjs` runs in one thread against the same target and prints CPU per request (and GC
pauses) for bare `node:http`, the `@prismtest/api` client, and the engine's per-user path; see
`docs/design/load-engine.md`, "Engine profile and optimisation (P0-29)".
