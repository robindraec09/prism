# Load-engine benchmark (P0-12)

Spike harness that measures whether a Node.js load generator can meet the PRD targets
(≥ 5,000 req/s and 5,000 virtual users from one 8-core machine, < 1 ms engine overhead on p95).
Method, results and recommendation: [`docs/design/load-engine.md`](../../docs/design/load-engine.md).

No dependencies. TypeScript files run directly on Node ≥ 22.18 (type stripping is on by default);
on Node 22.12–22.17 add `--experimental-strip-types`.

| File                | Purpose                                                                                        |
| ------------------- | ---------------------------------------------------------------------------------------------- |
| `histogram.ts`      | Moved to `packages/perf/src/histogram.ts` (P0-26); the harness imports it from there           |
| `histogram.test.ts` | Moved to `packages/perf/src/histogram.test.ts`                                                 |
| `server.ts`         | Target: `raw` (minimal node:net responder) or `http` (node:http), optional stalls              |
| `clients.ts`        | Clients under test: `http` (node:http Agent), `fetch` (bundled undici), `raw` (reference only) |
| `load.ts`           | Closed model (VUs + think time) and open model (arrival rate, CO-corrected latency)            |
| `worker.ts`         | worker_threads entry                                                                           |
| `bench.ts`          | One run: `node bench.ts --client http --threads 1 --model open --rate 5000 --vus 2000`         |
| `suite.ts`          | Full matrix, pins generator/target CPUs with `taskset`, writes `results/*.json`                |
| `reference.ts`      | P0-22 reference benchmark (floor, bare client, engine, 5,000 VUs); local or remote target      |
| `reference-lib.ts`  | Pure helpers for `reference.ts` (CPU split, run plan, summary, PERF-5 checks); tested          |
| `ci-artifacts.ts`   | Lets the two jobs of `.github/workflows/benchmark.yml` find each other through run artifacts  |

Full suite (about 5 minutes):

```sh
node benchmarks/load-engine/suite.ts --out results/$(date +%F)-$(nproc)cpu.json
# 8+ core machine, generator on 8 cores, target on the rest:
node benchmarks/load-engine/suite.ts --gen-cpus 0-7 --srv-cpus 8-15 --all-cpus 0-15 --max-threads 8 --out results/<name>.json
```

Reference benchmark for the PERF-5 sign-off (P0-22; runbook and interim numbers in
[`docs/design/load-engine.md`](../../docs/design/load-engine.md#reference-benchmark-p0-22)):

```sh
pnpm --filter "@prismtest/perf..." build
# target on another machine (the sign-off layout):
node benchmarks/load-engine/server.ts --host 0.0.0.0 --port 18080 --impl raw   # on the target host
node benchmarks/load-engine/reference.ts --target-url http://<target-host>:18080 --out <dir>
# target on this machine, pinned to its own CPUs (not the sign-off layout):
node benchmarks/load-engine/reference.ts --out <dir>
```
