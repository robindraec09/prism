# Load engine: benchmark spike (P0-12)

Requirement: PERF-5 (high-concurrency single-machine engine on worker threads). Non-functional
targets from the PRD: **≥ 5,000 req/s and 5,000 virtual users from one 8-core machine (simple
HTTP)**, **< 1 ms engine overhead on reported p95**, and **warn when the load machine saturates**.

Status: spike result, input to the phase 0 go/no-go. Harness: [`benchmarks/load-engine/`](../../benchmarks/load-engine/README.md).
Raw results: `benchmarks/load-engine/results/*.json`.

## TL;DR

- **Go.** Node.js can meet the throughput and VU targets with a large margin. One worker thread on
  **one vCPU** sustained **5,000 req/s with 5,000 keep-alive virtual users** (1 s think time) at
  **~20 % of that core**. A fully busy core does **25–30k req/s** with `node:http`.
  Extrapolated (not measured) to 8 cores: roughly 100k+ req/s of trivial HTTP, i.e. ~20× the
  target. Real scenarios (TLS, JSON bodies, checks) cost more per request; the margin absorbs that.
- **Use `node:http`/`node:https` with a keep-alive `Agent`, not `fetch`,** for the load path.
  `fetch` (undici bundled in Node) costs 2.5–3× more CPU per request and degrades badly with
  thousands of connections: it could **not** hold 5,000 req/s in an open model on one core.
- **< 1 ms p95 overhead: met for request timing, not yet for scheduling.** At 5,000 req/s in the
  open model the whole round trip (generator + loopback + target) has p95 **0.35–0.38 ms**. But a
  `setTimeout(1)` arrival scheduler adds ~1.3 ms p95 of schedule lag, and closed VUs with think
  time showed p95 1.8–3.2 ms (a reference raw-socket client showed 0.8–1.9 ms under the same
  pattern, so most of it is not the HTTP client). This needs the scheduler design below and an
  8-core re-run before we can claim the target.
- **Architecture:** coordinator main thread + N worker threads (N ≈ cores − 1), each with its own
  HTTP engine instance and a share of VUs/arrival rate. Keep **≤ ~1,250 connections per worker**.
  Workers send per-interval histogram deltas to the main thread, which merges them.
- **Histogram:** log-linear (HDR-style), integer µs, 3 significant digits, fixed 184 KiB, O(1)
  record, mergeable. Implemented and tested in the harness; move it to `packages/perf`.
- **Saturation warning:** per worker, event-loop utilisation (ELU) > 0.85 for 3 s, or event-loop
  delay p99 > 20 ms, or (open model) schedule lag p99 > 5 ms / any queued arrivals. Calibrated on
  the runs below: healthy runs stayed at ELU ≤ 0.4, delay p99 ≤ 6 ms, lag p99 ≤ 6 ms; saturated runs
  were at ELU ≥ 0.9, delay p99 ≥ 50 ms, lag p99 ≥ 240 ms.

## Test machine (read this before the numbers)

| Item | Value |
| --- | --- |
| CPU | Intel Xeon @ 2.10 GHz (Sapphire Rapids family), KVM guest |
| Cores | **2 vCPUs** (`nproc` = 2), 1 thread per core |
| Memory | 8 GiB |
| OS | Linux 6.18 x64 |
| Node.js | v22.23.5 |
| Open files | `ulimit -n` 20000; ephemeral ports 32768–60999 |
| Dates | 2026-11-27 (groups A–G), 2026-11-29 (group H) |

Caveats:

- **This is not the 8-core reference machine.** Per-core numbers are measured; anything for 8 cores
  is **extrapolation** and is labelled as such.
- The machine is a shared VM; other agents were running builds at the same time. Two repetitions of
  groups A, C, D are reported as `run 1 / run 2`. Throughput varied up to ±35 % between runs (e.g.
  A http 1-worker: 25.6k vs 16.1k req/s, where run 2 only got 57 % of its core). **CPU µs per
  request is the stable metric** (±10 %) and is the basis for extrapolation.
- Generator and target share the host and talk over loopback. The generator was pinned to CPU 0
  and the target to CPU 1 with `taskset` (groups A–E, G), so the generator had one whole core.
- µs/req counts the generator process's user + system CPU. Some loopback kernel work is accounted
  to softirq and is not included, so the true cost is slightly higher.

## Method

### Harness

| Part | Design |
| --- | --- |
| Target | `server.ts`, own process, pinned to its own CPU. `raw` = minimal HTTP/1.1 responder on `node:net` (counts `\r\n\r\n`, writes a canned 2-byte 200 response). It uses 25–45 % of its core while the generator is saturated, so the generator is the bottleneck. `http` = plain `node:http` server (run A, last row) for realism. Optional stall mode blocks its event loop 200 ms every 2 s. |
| Clients | `http`: `node:http` with `Agent({ keepAlive, maxSockets = VUs, scheduling: 'lifo' })`. `fetch`: global `fetch`, body read with `arrayBuffer()`. `raw`: a ~100-line `node:net` HTTP/1.1 client, **reference only**, to measure Node's socket I/O ceiling (Prism must not ship a second client). |
| Threads | `--threads 0` runs the load in the main thread; `--threads N` splits VUs and rate across N `worker_threads` and merges histograms (counts buffers are transferred, not copied). |
| Closed model | N VUs, each loops: request → read body → think time (`timers/promises` `setTimeout`). VU starts are staggered across one think period. |
| Open model | Arrivals at fixed intended times `t_i = t_0 + i / rate`. A scheduler tick launches every arrival whose time has passed; at most `vus` in flight, the rest queue. Records **service time** (end − actual send), **corrected time** (end − intended send) and **schedule lag** (actual − intended send). Scheduler: `timer` = `setTimeout(1)` loop; `hybrid` = `setImmediate` spin when the next arrival is < 2 ms away. |
| Timing | `performance.now()` (monotonic, sub-µs) in the thread that does the I/O; never compared across threads. |
| Window | 2 s warm-up (discarded), then 8 s measured. The window starts when the warm-up timer actually fires. Only completions inside the window count. |
| Saturation signals | Per thread: `performance.eventLoopUtilization()` over the window; `monitorEventLoopDelay({ resolution: 10 })` p99/max minus the 10 ms resolution (the monitor is enabled from start and only reset at the window start, because its first sample after `enable()` is bogus). Process CPU via `process.cpuUsage()` (all threads). Target CPU via IPC. |

### Histogram (precision)

Log-linear layout, the same idea as HdrHistogram with 3 significant digits:

- values are integer microseconds; 0–2,047 µs have one bucket each (**exact to 1 µs**);
- each power-of-two range above that is split into 1,024 sub-buckets, so a bucket is at most
  1/1,024 of its value wide (**relative error ≤ 0.098 %**, e.g. ±1 ms at 1 s);
- range 0 µs to 2³² − 1 µs (~71 min), larger values are clamped and counted;
- 23,552 float64 counters = 184 KiB, fixed; `record()` is O(1) with no allocation;
- merge = element-wise add; percentile = highest value of the bucket holding rank
  `ceil(p/100 × n)`, so a percentile is never under-reported.

`histogram.test.ts` (Node's built-in test runner) checks bucket contiguity and width over the full
range, compares p50–p99.9 against an exact sort of 100k log-spread samples (within one bucket, never
below), and checks merge and clamping.

### Matrix

| Group | Question |
| --- | --- |
| A | CPU cost per request of each client (closed, 64 VUs, no think), main thread vs one worker |
| B | Cost and latency as connections per thread grow (1 → 5,000 VUs, no think) |
| C | **PRD scenario**: 5,000 VUs, 1 s think ≈ 5,000 req/s, one worker on one core |
| D | Open model at 5k/10k/20k/30k req/s; timer vs hybrid scheduler; fetch at 5k |
| E | Coordinated omission: target stalls 200 ms every 2 s; closed vs open |
| F | Worker scaling when generator and target share both CPUs |
| G | 5,000 req/s with 1,250 and 625 VUs per thread (what each of 4 or 8 workers would carry) |
| H | PRD scenarios split over 2 workers (generator on both CPUs, target shares CPU 1) |

## Results

Notation: `run 1 / run 2`. Latency in ms. "Gen CPU" is % of one core. ELU and loop delay are the
worst thread.

### A. Client cost per request (one pinned core, 64 VUs, no think)

| Client | Thread | req/s | Gen CPU µs/req | Gen CPU % | p50 | p95 | p99 | Target CPU % |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| node:http | main | 28,242 / 24,718 | 31.6 / 30.3 | 88 / 75 | 1.97 / 2.08 | 3.77 / 5.53 | 6.32 / 10.2 | 31 / 32 |
| node:http | worker | 25,587 / 16,122 | 37.4 / 35.6 | 96 / 57 | 2.31 / 2.64 | 3.53 / 10.1 | 5.34 / 17.3 | 28 / 25 |
| fetch | main | 11,581 / 12,232 | 79.7 / 76.7 | 92 / 94 | 3.40 / 3.01 | 13.5 / 12.5 | 19.6 / 20.0 | 11 / 11 |
| fetch | worker | 11,359 / 8,805 | 81.3 / 94.4 | 92 / 83 | 3.33 / 4.24 | 13.2 / 17.7 | 20.2 / 32.3 | 10 / 9 |
| raw (reference) | main | 64,784 / 64,199 | 7.0 / 6.8 | 45 / 44 | 0.41 / 0.40 | 4.32 / 4.15 | 8.46 / 8.56 | 42 / 41 |
| node:http → node:http target | main | 29,856 / 29,668 | 31.8 / 32.2 | 95 / 96 | 2.02 / 2.05 | 3.15 / 3.33 | 5.04 / 5.01 | 51 / 54 |

- `node:http`: **30–37 µs CPU per request → 27–33k req/s per fully used core.**
- `fetch`: **77–94 µs → 2.5–3× the cost of node:http.**
- Raw sockets: ~7 µs. Most of `node:http`'s cost is in the HTTP client layer (parser, agent,
  streams), not the socket I/O. The raw runs did not reach 100 % CPU (an earlier, overwritten
  pass reached 122k req/s at 90 %), so treat their req/s as a lower bound.
- Worker vs main thread: a worker was 3–15 % more CPU per request across all passes (A above, plus
  a separate 2 × 3-run check on 2026-11-27: 35.8–38.4 µs in a worker vs 34.0–34.9 µs in the main
  thread). Raising the worker's young generation to 48 MB did not change it measurably. It is
  small and does not affect the go decision; note it for the 8-core run.
- The node:http target used ~2× the CPU of the raw target but the generator stayed the bottleneck.

### B. Connections per thread (one worker, one core, no think)

| VUs | req/s | µs/req | p50 | p95 | p99 | ELU | Loop delay p99 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | 15,961 | 40.1 | 0.051 | 0.079 | 0.236 | 0.58 | 1.1 |
| 16 | 14,565 | 33.3 | 0.50 | 3.83 | 7.80 | 0.69 | 21.9 |
| 256 | 28,515 | 28.1 | 7.23 | 18.7 | 29.8 | 0.99 | 23.6 |
| 1,000 | 25,800 | 37.5 | 38.5 | 59.9 | 74.7 | 1.00 | 53.9 |
| 5,000 | 18,057 | 54.2 | 272 | 339 | 355 | 1.00 | 2,683 |
| 5,000 (fetch) | 5,625 | 175.5 | 883 | 1,399 | 2,773 | 1.00 | 1,015 |

- With no think time a closed model always saturates the generator; latency is then
  `VUs / throughput` (Little's law), i.e. client-side queueing, not target latency. Such runs must
  trigger the saturation warning, and they do (ELU ≈ 1).
- Cost per request rises with connections per thread (28 → 54 µs from 256 to 5,000), and with
  5,000 busy sockets one libuv poll phase can process tens of thousands of events, starving timers
  for **seconds** (loop delay 2.7 s). **Cap connections per worker at ~1,000–1,250.**
- At 1 VU the loopback round trip is 51 µs p50: the floor of what the harness can resolve.

### C. PRD scenario: 5,000 VUs, 1 s think time, one worker on one core

| Client | req/s | Per-second min–max | µs/req | Gen CPU % | p50 | p95 | p99 | max | ELU | Loop delay p99 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| node:http | 4,999 / 4,988 | 4,965–5,000 | 37.8 / 39.5 | **19 / 20** | 0.36 / 0.48 | 1.95 / 3.15 | 3.35 / 5.98 | 8.2 / 14.9 | 0.18 / 0.20 | 2.1 / 4.0 |
| fetch | 4,823 / 4,725 | 3,623–5,000 | 106 / 105 | 51 / 50 | 5.0 / 22.2 | 76.9 / 233 | 206 / 289 | 235 / 359 | 0.52 / 0.56 | 26 / 70 |
| raw (reference) | 4,997 / 4,999 | 4,977–5,012 | 17.6 / 18.4 | 9 / 9 | 0.14 / 0.14 | 0.84 / 1.46 | 5.40 / 4.20 | 13.8 / 7.9 | 0.07 / 0.08 | 1.0 / 1.7 |

The PRD load (5,000 VUs, 5,000 req/s) fits in **one fifth of one 2.1 GHz vCPU** with `node:http`.
`fetch` could not hold the rate (per-second throughput dipped to 3.6k) and its p95 was 77–233 ms.

### G. Same 5,000 req/s, fewer VUs per thread (one worker, one core)

| Client | VUs / think | req/s | µs/req | p50 | p95 | p99 |
| --- | --- | --- | --- | --- | --- | --- |
| node:http | 1,250 / 250 ms | 4,980 | 38.7 | 0.51 | 1.80 | 3.61 |
| node:http | 625 / 125 ms | 4,938 | 41.8 | 0.52 | 2.35 | 4.89 |
| raw (reference) | 1,250 / 250 ms | 4,985 | 17.4 | 0.41 | 1.86 | 3.79 |
| raw (reference) | 625 / 125 ms | 4,943 | 15.6 | 0.33 | 1.31 | 2.55 |

With think-time VUs the p95 is 1.3–3.2 ms for **both** clients. The raw reference shows that most of
that tail comes from the arrival pattern (timer-driven VUs wake in bursts) and the shared 2-vCPU
host, not from `node:http`. The `node:http` − raw difference ranged from −0.1 to +1.7 ms at p95.

### H. 2 workers (generator on both vCPUs; target shares vCPU 1)

| Scenario | req/s | µs/req | p50 | p95 | p99 | ELU |
| --- | --- | --- | --- | --- | --- | --- |
| 5,000 VUs, think 1 s | 4,997 | 55.8 | 0.26 | **1.35** | 4.07 | 0.13 |
| open 5,000/s, timer scheduler (service; corrected p95 1.68, lag p99 1.79) | 5,000 | 68.3 | 0.16 | 0.48 | 1.87 | 0.15 |
| 2,000 VUs no think (max) | 40,139 | 34.7 | 47.1 | 96.8 | 132 | 1.00 |

Splitting 5,000 VUs over 2 workers lowered p95 from 1.95–3.15 ms to 1.35 ms, despite the target
sharing a core. CPU per request at low load is higher with more workers (fixed per-thread timer and
loop costs spread over fewer requests); it is irrelevant at this load level.

### D. Open model (one worker, one core, max 2,000 in flight)

| Rate | Scheduler | Achieved | Gen CPU % | Service p50 / p95 / p99 | Corrected p95 / p99 | Lag p95 / p99 | Max queue | ELU |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 5,000 | timer | 5,000 / 5,000 | 20 / 21 | 0.18 / **0.35–0.38** / 1.0–1.3 | 1.56–1.57 / 2.3–2.7 | 1.28 / 1.47–1.55 | 0 | 0.18 |
| 10,000 | timer | 9,999 / 9,999 | 36 / 39 | 0.28–0.31 / 1.49–1.86 / 6.4–6.8 | 4.3–5.0 / 10.0–10.1 | 2.4–2.6 / 5.7–5.8 | 0 | 0.35–0.38 |
| 20,000 | timer | 21,233 / 20,791 | 95 / 70 | 76.8 / 127 / 179 (run 1) | 324–542 / 351–574 | 239–438 / 270–463 | 4,370–8,036 | 0.69–0.95 |
| 30,000 | timer | 20,026 / 17,980 | 93 / 99 | 99–108 / 140–141 / 165–168 | **3,766–4,235** / 3,863–4,358 | 4,073–4,985 / 4,190–5,079 | 126k–154k | 1.00 |
| 5,000 | hybrid | 4,999 / 4,999 | **99** | 0.04 / 0.09 / 0.55–1.09 | **0.11–0.13** / 1.5–2.1 | 0.001–0.004 / 0.4–0.7 | 0 | 1.00 |
| 10,000 | hybrid | 9,999 / 9,997 | 99 | 0.04 / 0.69–0.78 / 3.3–3.7 | 1.85–1.88 / 6.7–6.9 | 0.95–1.04 / 3.2–3.6 | 0 | 1.00 |
| 5,000 | timer, fetch | 5,603 / 5,338 | 63–66 | 0.5–1.1 / 201–375 / 282–496 | 337–893 / 510–953 | 53–496 / 126–543 | 85–2,692 | 0.60–0.64 |

- At 5,000 req/s the generator adds very little: **service p95 0.35–0.38 ms for the full round
  trip** at 20 % of one core.
- The `setTimeout(1)` scheduler wakes at ≥ 1 ms granularity, so arrivals start up to ~1.5 ms late
  (lag p95 1.3 ms). Corrected latency includes that lag: p95 1.56 ms. The hybrid scheduler removes
  the lag (corrected p95 0.11–0.13 ms) but burns a whole core and pins ELU at 1, which hides real
  saturation.
- **Coordinated omission in the generator itself:** at 30k/s (beyond one core) the naive service
  time says p95 ≈ 140 ms while users arriving on schedule would have waited **≈ 4 s** (queue of
  126k–154k arrivals). A tool that reports only service time under-reports by ~25× here. Achieved
  throughput above the target rate at 20k/s is the backlog from warm-up draining.
- `fetch` could not sustain 5,000/s on one core in the open model.

### E. Coordinated omission against a stalling target (200 ms stall every 2 s = 10 % of the time)

| Model | req/s | p50 | p90 | p95 | p99 | max |
| --- | --- | --- | --- | --- | --- | --- |
| Closed, 16 VUs | 24,419 | 0.47 | 0.86 | **0.98** | **3.13** | 200.3 |
| Open, 2,000/s (service ≈ corrected) | 2,000 | 0.18 | 10.1 | **106** | **181** | 200.8 |

A user arriving during the stall waits up to 200 ms, and the stall covers 10 % of wall time, so p95
should be ~100 ms. The closed model reports p95 0.98 ms because its 16 VUs simply stop sending
during the stall; the open model reports the truth. **Closed-model results are unsafe for latency
SLOs and Prism's docs and reports must say so**; arrival-rate models are the default for latency
thresholds.

### F. Worker scaling, generator and target sharing both vCPUs (256 VUs)

| Workers | req/s | Gen CPU % | µs/req | Target CPU % | p95 |
| --- | --- | --- | --- | --- | --- |
| 1 | 23,899 | 98 | 41.0 | 28 | 15.3 |
| 2 | 52,015 | 142 | 27.3 | 42 | 8.9 |

Two workers delivered 2.2× one worker, using 1.42 cores plus 0.42 for the target, i.e. the box was
CPU-bound. Workers scale with cores as expected; there is no shared bottleneck in the main thread.

## Extrapolation to 8 cores (not measured)

Assumptions: 7 workers on 7 cores, the main thread and OS on the remaining one; target on another
machine; same per-request cost as above (30–40 µs CPU for trivial `node:http` keep-alive GETs).

| Quantity | Estimate | Basis |
| --- | --- | --- |
| Max throughput, trivial HTTP | 7 × 25–30k ≈ **175k–210k req/s** at 100 % CPU; ~**90k–105k req/s** at a 50 % CPU budget | A, F |
| CPU for 5,000 req/s + 5,000 VUs | ~0.2 core (≈ 3 % of the machine) | C |
| Connections per worker for 5,000 VUs | 5,000 / 7 ≈ 715 | under the 1,000–1,250 cap from B |
| Headroom vs target | ~20× (50 % budget) | |

Real-world cost will be higher: TLS (encrypt/decrypt per request plus handshakes), larger bodies,
JSON parsing, checks and user scenario code, and the `packages/api` engine's own pipeline. Even at
5–10× the measured per-request cost, 5,000 req/s needs 1–2 cores. **The target looks reachable with
margin; this must be confirmed on the 8-core machine.**

## Findings

1. Throughput and VU targets: **reachable**, measured at one-fifth of one slow vCPU.
2. `node:http` is the right client for load; `fetch` is not (2.5–3× CPU, collapses with thousands
   of connections, failed 5k/s on one core).
3. Overhead on reported p95: the request path adds well under 1 ms at 5k/s (service p95 0.35 ms
   round trip). The arrival scheduler and timer-driven VUs add 1–2 ms of tail when measured from
   intended start. Fixable by design (below) but **not yet demonstrated < 1 ms end to end**.
4. Saturation is clearly visible in ELU, loop delay and schedule lag, and the healthy/saturated
   ranges are far apart, so a warning can be reliable.
5. Many connections in one thread hurt latency and timer accuracy long before CPU runs out of
   headroom; spread VUs over workers.
6. Coordinated omission is real and large in both directions (target stalls, generator saturation);
   the open model with intended-time latency catches both.

## Recommendation

### Architecture (PERF-5)

- **Main thread = coordinator only.** It never sends requests. It owns the plan (stages, rates,
  VU counts), the live console summary, thresholds and the saturation monitor.
- **Workers:** `W = min(availableParallelism() − 1, ceil(VUs / 1,000), …)` with at least 1 and a
  user override. Each worker runs its share of VUs or arrival rate (rate split evenly, as in the
  harness) and owns its own HTTP engine instance and connection pool. No shared state on the hot
  path.
- **Metrics transport:** every 1 s each worker posts a delta: per request-name histograms
  (sparse: only non-zero buckets, or the transferable `Float64Array`), counters and its own ELU /
  loop delay / lag. Main merges into the interval and cumulative histograms that drive the console,
  thresholds, time series and the HTML report.
- **Connection cap:** default `maxSockets` per worker = VUs in that worker, hard warning above
  1,250 sockets per worker.

### HTTP client

- Load scenarios **reuse the `packages/api` HTTP engine** (P0-13, reviewed on its own branch; this
  spike does not depend on it). For load, the engine must run on `node:http`/`node:https` with a
  keep-alive `Agent` (LIFO scheduling, `maxSockets` set by the load engine), and give the load
  engine a low-overhead path: no per-request allocation-heavy middleware, timing hooks that take
  `performance.now()` at request write and at end of body, body read optional/discardable.
- Do **not** use `fetch` for the load path. Do **not** build a second client: the raw client in the
  harness is a measurement reference only.
- If a future target needs more than ~25k req/s per core, benchmark undici's lower-level
  `Pool`/`request` API (MIT) as an engine transport before anything else.

### Timing and histograms

- `performance.now()` in the worker that does the I/O; never compare timestamps across threads.
- The harness histogram (µs, 3 significant digits, ≤ 0.1 % error, 184 KiB, mergeable) goes into
  `packages/perf` as is. For per-second time series a 2-significant-digit variant (~1/10 the size)
  is enough.
- Open model: record **service time**, **corrected time** (from intended start) and **schedule
  lag**; thresholds default to corrected time so coordinated omission cannot hide problems. Closed
  model: record service time and document that it is subject to coordinated omission.

### Arrival scheduler

- Default: timer scheduler, plus **adaptive spinning** only while the next arrival is < 1–2 ms away
  **and** the worker's rate is high enough (≥ ~2,000/s per worker) that the loop is busy anyway;
  sleep with `setTimeout` otherwise. Exclude spin time from the ELU used for saturation (measure
  ELU of the non-spin work, or base the warning on lag and loop delay when spinning).
- Jitter think time by default (e.g. ±10 %) so closed VUs do not wake in bursts.

### Saturation warning (initial thresholds, to be re-calibrated on 8 cores)

Evaluated per worker every second; warn when the condition holds for 3 consecutive seconds:

| Signal | Warn when | Healthy runs here | Saturated runs here |
| --- | --- | --- | --- |
| Event-loop utilisation | > 0.85 | 0.07–0.38 | 0.69–1.00 |
| Event-loop delay p99 (minus resolution) | > 20 ms | 1–6 ms | 54–2,700 ms |
| Schedule lag p99 (open model) | > 5 ms, or queue > 0 | 0.4–5.8 ms, queue 0 | 240–5,000 ms, queue 4k–154k |
| Process CPU | > 90 % of W cores | | |
| Sockets per worker | > 1,250 | | |

Also warn at the end of a run when the requested rate was not achieved. Report the warnings in the
console, the HTML report and as a flag in exported metrics.

## Risks

| Risk | Mitigation |
| --- | --- |
| Numbers come from a noisy shared 2-vCPU VM with the target on the same host | Re-run on the 8-core machine with a separate target host (below) |
| TLS, real payloads and scenario code are not measured | Add HTTPS and JSON-body groups once the `packages/api` engine lands; budget 5–10× per-request cost |
| `packages/api` engine overhead is unknown | Run this suite against the engine once merged; it must stay within ~1.5× raw `node:http` CPU per request |
| End-to-end p95 overhead < 1 ms not demonstrated | Adaptive scheduler + think-time jitter + VU spreading, then re-measure |
| Thousands of sockets: file-descriptor limits (macOS default `ulimit -n` 256), ephemeral ports | Check limits at start-up and warn with the fix; document `ulimit` |
| Worker threads cost 3–15 % more CPU per request than the main thread (cause unknown) | Investigate on 8 cores; does not change the decision |
| Type stripping is only default from Node 22.18; CI floor is 22.12 | The harness is not run in CI; docs say to add `--experimental-strip-types` on older 22.x |

## Needs a human

1. Run the suite on an **8-core (or larger) Linux machine**, ideally with the target on a second
   machine; for a single machine with 16 vCPUs:
   `node benchmarks/load-engine/suite.ts --gen-cpus 0-7 --srv-cpus 8-15 --all-cpus 0-15 --max-threads 8 --out results/<date>-8core.json`
   and attach `nproc`, `lscpu` model and `node -v`. Group H then exercises 8 workers on the PRD
   scenarios.
2. Decide whether "< 1 ms overhead on reported p95" means service time (met here) or corrected
   time from intended start (not yet met with the cheap scheduler). The PRD wording allows either.
3. Agree that closed-model latency is documented as coordinated-omission prone and arrival-rate
   models are the default for latency thresholds.
