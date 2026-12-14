# Quick start: performance testing

Write a load test as a TypeScript function that uses the same HTTP client as your API tests.

::: warning Early skeleton
The load engine (`@prismtest/perf`) exists, with one load model: `constant-arrival-rate`. **Planned:** the `prism load` command, the `prismtest/perf` import, ramp and stage models, pass/fail thresholds with exit codes, a live console summary and an HTML report, and Core Web Vitals and mobile app metrics. The full feature set is planned for phase 3. Until then, run a load test from your own script, as below.
:::

## 1. Write a load test

<<< @/examples/perf/checkout.load.ts

- `model`: 200 iterations a second for one minute, using up to 100 virtual users.
- `scenario` runs once per iteration. Each virtual user has its own client and cookie jar.
- `data` rows are handed out per virtual user.
- `sleep` adds think time.
- Give requests a `name` so they are grouped in the results. Requests without one are grouped by method and URL.

Keep the module's top level free of side effects: every worker thread imports it.

## 2. Run it

<<< @/examples/perf/run.ts

`runLoadTest` splits the load across worker threads and merges their latency histograms.

- `result.requests[name]` holds the count, error rate, throughput and latency (min, mean, p50, p90, p95, p99, max) of each request name. `result.http` holds the same for all requests.
- `result.iterations.corrected` measures from the moment each iteration should have started, so a slow server cannot hide its own latency (no coordinated omission).
- `result.warnings` says when the load generator itself was the bottleneck: generator saturated, virtual users exhausted, iterations dropped or interrupted. Warnings do not fail the run.

Response bodies are discarded by default, to save CPU on the load generator. Pass `responseBody: 'buffer'` on a request whose body the scenario reads.
