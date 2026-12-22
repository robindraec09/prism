# Load engine: benchmark spike (P0-12)

Requirement: PERF-5 (high-concurrency single-machine engine on worker threads). Non-functional
targets from the PRD: **≥ 5,000 req/s and 5,000 virtual users from one 8-core machine (simple
HTTP)**, **< 1 ms engine overhead on reported p95**, and **warn when the load machine saturates**.

Status: spike result (P0-12), input to the phase 0 go/no-go, plus the first engine built from it
in `packages/perf` (P0-26, see [Engine skeleton](#engine-skeleton-p0-26)), profiled and optimised
in P0-29 ([Engine profile and optimisation](#engine-profile-and-optimisation-p0-29)). The
reference benchmark for the 8-core sign-off, its workflow, runbook and interim 4-vCPU numbers are in
[Reference benchmark (P0-22)](#reference-benchmark-p0-22). Harness:
[`benchmarks/load-engine/`](../../benchmarks/load-engine/README.md). Raw results:
`benchmarks/load-engine/results/*.json` (file names carry the UTC date and host).

## TL;DR

- **Throughput and virtual users: go.** One worker thread on **one vCPU** sustained **5,000 req/s
  with 5,000 keep-alive virtual users** (1 s think time) using **~20 % of that core** (three runs,
  two hosts). From measured CPU cost (30–37 µs per request), a fully used core does about
  **27–33k req/s** with `node:http`. Extrapolated (not measured) to 8 cores: roughly 95k–115k
  req/s at a 50 % CPU budget, ~20× the target.
- **< 1 ms overhead on p95: NOT met on this hardware in the PRD scenario, under either reading.**
  With 5,000 VUs and 1 s think time the reported p95 was **1.95–3.40 ms**, against a loopback
  floor of ~0.05 ms (1 VU: p50 0.051 ms, p95 0.079 ms). A raw-socket reference client that uses the
  same VU loop and timers showed p95 0.82–1.46 ms in the same scenario, so the tail is mostly
  generator-side (timers, event-loop batching), i.e. engine overhead, not the target. Corrected
  (intended-start) latency in the open model is also above 1 ms with the cheap scheduler (p95
  1.55–1.73 ms). Only service time in the open model (p95 0.35–0.49 ms) and a core-burning spin
  scheduler (corrected p95 0.11–0.26 ms) were under 1 ms, and neither is the PRD scenario.
  **This is an open risk for the 8-core re-run**, with candidate fixes below.
- **Use `node:http`/`node:https` with a keep-alive `Agent`, not `fetch`,** for the load path.
  `fetch` (undici bundled in Node) costs 2.5–3× more CPU per request and could not hold 5,000 req/s
  in the open model on one core (two hosts).
- **Architecture:** coordinator main thread + workers, each with its own HTTP engine instance and
  a share of VUs/arrival rate. Size workers by busy request rate and requests in flight, not by
  open sockets (provisional limits below).
- **Histogram:** log-linear (HDR-style), integer µs, 3 significant digits, fixed 184 KiB, O(1)
  record, mergeable. Implemented and tested; moved to `packages/perf`.
- **Saturation warning:** generator saturated when, for 3 consecutive seconds in any worker,
  ELU > 0.85 **or** event-loop delay p99 > 20 ms **or** schedule lag p99 > 20 ms. Separately,
  arrivals queued at the in-flight cap mean "the target is slower than the arrival rate allows".

## Test hosts (read this before the numbers)

| | Host 1 | Host 2 |
| --- | --- | --- |
| CPU | Intel Xeon @ 2.10 GHz, KVM guest | Intel Xeon @ 2.30 GHz, KVM guest |
| Cores | 2 vCPUs, 1 thread per core | 2 vCPUs, 1 thread per core |
| Memory / OS | 8 GiB, Linux 6.18 x64 | 8 GiB, Linux 6.18 x64 |
| Node.js | v22.23.5 | v22.23.5 |
| Runs (UTC) | 2026-11-27 03:13–03:28: groups A–G | 2026-11-28 15:20: group H (first run, old harness); 15:31–15:34: C, D and H re-run with the review fixes |
| Files | `2026-11-27-2vcpu-xeon*.json` | `2026-11-28-2vcpu-xeon2.3-*.json` |

Caveats:

- **Neither host is the 8-core reference machine.** Per-core numbers are measured; anything for
  8 cores is **extrapolation** and is labelled as such.
- Both hosts are shared VMs; other agents may have been running builds at the same time. Two
  repetitions of groups A, C, D on host 1 are reported as `run 1 / run 2`. Throughput varied by up
  to ±35 % between runs (A http 1-worker: 25.6k vs 16.1k req/s; in run 2 the generator only got
  57 % of its core). **CPU µs per request varied ±10 % and is the basis for extrapolation.**
- Generator and target ran on the same host and talked over loopback, so loopback and target
  latency are inside every number. With `taskset` the generator was pinned to CPU 0 and the target
  to CPU 1 (groups A–E, G). Pinning does not stop other processes, kernel threads or interrupt
  handling from using the generator's CPU, so the generator was **not guaranteed** a whole core.
- µs/req counts the generator process's user + system CPU. Kernel network work that the kernel
  accounts to softirq context or `ksoftirqd` **may not be included**, so the true cost may be
  somewhat higher. This was not measured.
- Host 1 group D corrected-latency and schedule-lag numbers came from the first harness version.
  That version selected samples by completion time and dropped arrivals that had not finished.
  For the saturated cases (20k, 30k) they are **lower bounds**. Host 2 group D uses the fixed
  method and is the reference for open-model latency.

## Method

### Harness

| Part | Design |
| --- | --- |
| Target | `server.ts`, own process. `raw` = minimal HTTP/1.1 responder on `node:net` (counts `\r\n\r\n`, writes a canned 2-byte 200 response). It used 25–45 % of its core while the generator was saturated, so the generator was the bottleneck. `http` = plain `node:http` server (last row of A) for realism. Optional stall mode blocks its event loop 200 ms every 2 s. |
| Clients | `http`: `node:http` with `Agent({ keepAlive, maxSockets = VUs, scheduling: 'lifo' })`. `fetch`: global `fetch`, body read with `arrayBuffer()`. `raw`: a ~100-line `node:net` HTTP/1.1 client, **reference only**, to measure Node's socket I/O ceiling (Prism must not ship a second client). |
| Threads | `--threads 0` runs the load in the main thread; `--threads N` splits VUs and rate across N `worker_threads` and merges histograms (counts buffers are transferred, not copied). |
| Closed model | N VUs, each loops: request → read body → think time (`timers/promises` `setTimeout`). VU starts are staggered across one think period. Latency = end of body − request start. |
| Open model | Arrivals at fixed intended times `t_i = t_0 + i / rate`. A scheduler tick launches every arrival whose time has passed; at most `vus` in flight, the rest queue. Scheduler: `timer` = `setTimeout(1)` loop; `hybrid` = `setImmediate` spin when the next arrival is < 2 ms away. |
| Open-model samples | Selected by **intended time** in the window `[mStart, mEnd]`, so warm-up arrivals are excluded. **Service time** = end − actual send, completed requests only. **Corrected time** = end − intended send. **Schedule lag** = actual − intended send. When the window closes, every in-window arrival that has not completed is recorded in corrected time as `mEnd − intended` and counted as `unfinished`. That covers arrivals still in flight, still queued, or never generated because the scheduler fell behind. Queued and never-generated ones are also recorded in lag. With unfinished > 0, corrected percentiles are lower bounds. |
| Timing | `performance.now()` (monotonic, sub-µs) in the thread that does the I/O; never compared across threads. |
| Window | 2 s warm-up, then 8 s measured. The window starts when the warm-up timer actually fires in each thread. Throughput counts completions inside the window, so after a backlog it can exceed the arrival rate. `arrivals` reports the offered load. |
| CPU | Generator: `process.cpuUsage()` (all threads), sampled when the first thread starts measuring and when the last one stops. Target: sampled over IPC when the generator prints `MEASURE_START` / `MEASURE_END`, with a 2 s timeout (reported as NaN if the target does not answer). |
| Saturation signals | Per thread: `performance.eventLoopUtilization()` over the window; `monitorEventLoopDelay({ resolution: 10 })` p99/max minus the 10 ms resolution. The monitor is enabled from the start and only reset at the window start, because its first sample after `enable()` is bogus. |

### Histogram (precision)

Log-linear layout, the same idea as HdrHistogram with 3 significant digits:

- values are integer microseconds; 0–2,047 µs have one bucket each (**exact to 1 µs**);
- each power-of-two range above that is split into 1,024 sub-buckets, so a bucket is at most
  1/1,024 of its value wide (**relative error ≤ 0.098 %**, e.g. ±1 ms at 1 s);
- range 0 µs to 2³² − 1 µs (~71 min). Larger values are clamped and counted (`clamped`). NaN and
  ±Infinity are rejected and counted (`invalid`);
- 23,552 float64 counters = 184 KiB, fixed; `record()` is O(1) with no allocation;
- merge = element-wise add; percentile = highest value of the bucket holding rank
  `ceil(p/100 × n)`, so a percentile is never under-reported. p ≤ 0 returns min, p ≥ 100 max,
  NaN throws.

`packages/perf/src/histogram.test.ts` (Vitest; moved there from the harness in P0-26) checks:

- bucket contiguity and width over the full range;
- p50–p99.9 against an exact sort of 100k log-spread samples (within one bucket, never below);
- merge, clamping, p ≤ 0 and NaN percentiles, and rejection of non-finite values.

### Matrix

| Group | Question |
| --- | --- |
| A | CPU cost per request of each client (closed, 64 VUs, no think), main thread vs one worker |
| B | Cost and latency as busy connections per thread grow (1 → 5,000 VUs, no think) |
| C | **PRD scenario**: 5,000 VUs, 1 s think ≈ 5,000 req/s, one worker on one core |
| D | Open model at 5k/10k/20k/30k req/s; timer vs hybrid scheduler; fetch at 5k |
| E | Coordinated omission: target stalls 200 ms every 2 s; closed vs open |
| F | Worker scaling when generator and target share both CPUs |
| G | 5,000 req/s with 1,250 and 625 VUs per thread |
| H | PRD scenarios split over 2 workers (generator on both CPUs, target shares CPU 1) |

## Results

Notation: `run 1 / run 2`. Latency in ms. "Gen CPU" is % of one core. ELU and loop delay are the
worst thread.

### A. Client cost per request (host 1, one pinned core, 64 VUs, no think)

| Client | Thread | req/s | Gen CPU µs/req | Gen CPU % | p50 | p95 | p99 | Target CPU % |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| node:http | main | 28,242 / 24,718 | 31.6 / 30.3 | 88 / 75 | 1.97 / 2.08 | 3.77 / 5.53 | 6.32 / 10.2 | 31 / 32 |
| node:http | worker | 25,587 / 16,122 | 37.4 / 35.6 | 96 / 57 | 2.31 / 2.64 | 3.53 / 10.1 | 5.34 / 17.3 | 28 / 25 |
| fetch | main | 11,581 / 12,232 | 79.7 / 76.7 | 92 / 94 | 3.40 / 3.01 | 13.5 / 12.5 | 19.6 / 20.0 | 11 / 11 |
| fetch | worker | 11,359 / 8,805 | 81.3 / 94.4 | 92 / 83 | 3.33 / 4.24 | 13.2 / 17.7 | 20.2 / 32.3 | 10 / 9 |
| raw (reference) | main | 64,784 / 64,199 | 7.0 / 6.8 | 45 / 44 | 0.41 / 0.40 | 4.32 / 4.15 | 8.46 / 8.56 | 42 / 41 |
| node:http → node:http target | main | 29,856 / 29,668 | 31.8 / 32.2 | 95 / 96 | 2.02 / 2.05 | 3.15 / 3.33 | 5.04 / 5.01 | 51 / 54 |

- `node:http`: **30–37 µs CPU per request, i.e. 27–33k req/s per fully used core.** The best
  measured throughput was 28–30k req/s; lower values had less than a full core.
- `fetch`: **77–94 µs, 2.5–3× the cost of node:http.**
- Raw sockets: ~7 µs. Most of `node:http`'s cost is in the HTTP client layer (parser, agent,
  streams), not the socket I/O. The raw runs did not reach 100 % CPU (an earlier, overwritten
  pass reached 122k req/s at 90 %), so treat their req/s as a lower bound.
- Worker vs main thread: in every pass a worker used 3–15 % more CPU per request. A separate
  2 × 3-run check found 35.8–38.4 µs in a worker against 34.0–34.9 µs in the main thread. Raising
  the worker's young generation to 48 MB did not change this measurably. The cause is unknown; it
  does not affect the throughput decision.

### B. Busy connections per thread (host 1, one worker, one core, no think)

| VUs | req/s | µs/req | p50 | p95 | p99 | ELU | Loop delay p99 |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 1 | 15,961 | 40.1 | 0.051 | 0.079 | 0.236 | 0.58 | 1.1 |
| 16 | 14,565 | 33.3 | 0.50 | 3.83 | 7.80 | 0.69 | 21.9 |
| 256 | 28,515 | 28.1 | 7.23 | 18.7 | 29.8 | 0.99 | 23.6 |
| 1,000 | 25,800 | 37.5 | 38.5 | 59.9 | 74.7 | 1.00 | 53.9 |
| 5,000 | 18,057 | 54.2 | 272 | 339 | 355 | 1.00 | 2,683 |
| 5,000 (fetch) | 5,625 | 175.5 | 883 | 1,399 | 2,773 | 1.00 | 1,015 |

- With no think time a closed model always saturates the generator. Latency is then
  `VUs / throughput` (Little's law), i.e. client-side queueing, not target latency. These runs must
  trigger the saturation warning, and they do (ELU ≈ 1).
- With many **busy** connections in one thread, cost per request rises (28 → 54 µs from 256 to
  5,000). One libuv poll phase can then process tens of thousands of events, starving timers for
  seconds (loop delay 2.7 s). This is about requests in flight, not open sockets: group C keeps
  5,000 sockets open with ~5 requests in flight on average and stays healthy.
- At 1 VU the loopback round trip is 51 µs p50 / 79 µs p95: the floor the harness can resolve.

### C. PRD scenario: 5,000 VUs, 1 s think time, one worker on one core

| Client | Host / run | req/s | µs/req | Gen CPU % | p50 | p95 | p99 | max | ELU | Loop delay p99 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| node:http | 1 / run 1 | 4,999 | 37.8 | 19 | 0.36 | 1.95 | 3.35 | 8.2 | 0.18 | 2.1 |
| node:http | 1 / run 2 | 4,988 | 39.5 | 20 | 0.48 | 3.15 | 5.98 | 14.9 | 0.20 | 4.0 |
| node:http | 2 | 4,997 | 40.2 | 20 | 0.48 | 3.40 | 9.03 | 63.9 | 0.21 | 4.3 |
| fetch | 1 / run 1, run 2 | 4,823 / 4,725 | 106 / 105 | 51 / 50 | 5.0 / 22.2 | 76.9 / 233 | 206 / 289 | 235 / 359 | 0.52 / 0.56 | 26 / 70 |
| fetch | 2 | 4,940 | 119 | 59 | 6.3 | 47.0 | 70.7 | 94.8 | 0.59 | 30 |
| raw (reference) | 1 / run 1, run 2 | 4,997 / 4,999 | 17.6 / 18.4 | 9 / 9 | 0.14 / 0.14 | 0.84 / 1.46 | 5.40 / 4.20 | 13.8 / 7.9 | 0.07 / 0.08 | 1.0 / 1.7 |
| raw (reference) | 2 | 4,998 | 18.9 | 10 | 0.13 | 0.82 | 2.40 | 8.0 | 0.08 | 1.0 |

- Throughput and VUs: met, with ~80 % of one core to spare.
- **Overhead: not met.** p95 1.95–3.40 ms against a ~0.05–0.08 ms floor. The target used only
  6–8 % of its core, so the tail is generator-side. The raw client (same VU loop, timers and event
  loop, only the HTTP client swapped) still has p95 0.82–1.46 ms. So roughly half the tail comes
  from the VU/timer machinery and half from the `node:http` client layer, and both are engine
  overhead.
- `fetch` could not hold the rate (per-second throughput dipped to 3.6k) and its p95 was 47–233 ms.

### G. Same 5,000 req/s, fewer VUs per thread (host 1, one worker, one core)

| Client | VUs / think | req/s | µs/req | p50 | p95 | p99 |
| --- | --- | --- | --- | --- | --- | --- |
| node:http | 1,250 / 250 ms | 4,980 | 38.7 | 0.51 | 1.80 | 3.61 |
| node:http | 625 / 125 ms | 4,938 | 41.8 | 0.52 | 2.35 | 4.89 |
| raw (reference) | 1,250 / 250 ms | 4,985 | 17.4 | 0.41 | 1.86 | 3.79 |
| raw (reference) | 625 / 125 ms | 4,943 | 15.6 | 0.33 | 1.31 | 2.55 |

Fewer sockets per thread at the same request rate did not bring p95 under 1 ms. The tail follows
the request rate per thread and the timer-driven arrival pattern, not the socket count.

### H. 2 workers (host 2, generator on both vCPUs, target shares vCPU 1)

| Scenario | Run (UTC) | req/s | µs/req | p50 | p95 | p99 | ELU |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 5,000 VUs, think 1 s | 15:20 (old harness) | 4,997 | 55.8 | 0.26 | 1.35 | 4.07 | 0.13 |
| 5,000 VUs, think 1 s | 15:33 | 4,998 | 47.8 | 0.30 | 1.96 | 4.10 | 0.12 |
| open 5,000/s, timer: service | 15:20 / 15:33 | 5,000 / 5,001 | 68.3 / 63.2 | 0.16 / 0.15 | 0.48 / 0.42 | 1.87 / 1.31 | 0.15 / 0.13 |
| open 5,000/s, timer: corrected | 15:20 / 15:33 | | | | 1.68 / 1.55 | | |
| 2,000 VUs no think (max) | 15:20 / 15:33 | 40,139 / 45,868 | 34.7 / 32.5 | 47 / 39 | 97 / 77 | 132 / 105 | 1.00 |

On host 2, C with 1 worker (15:31) gave p95 3.40 ms, and H with 2 workers (15:33) gave 1.35 and
1.96 ms. That is one run against two, the target shared a vCPU in H, and both hosts are noisy. It
**suggests** that spreading the same load over more workers shortens the tail, but it does not show
cause. With 2 workers p95 was still above 1 ms. CPU per request at low load is higher with more
workers because each thread has fixed timer and loop costs; at this load that does not matter.

### D. Open model (host 2, fixed method; one worker, one core, max 2,000 in flight)

| Rate | Scheduler | Completed req/s | Arrivals in window | Unfinished | Gen CPU % | Service p50 / p95 / p99 | Corrected p50 / p95 / p99 | Lag p95 / p99 | Max queue | ELU | Loop delay p99 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| 5,000 | timer | 5,001 | 40,000 | 4 | 21 | 0.18 / **0.49** / 2.42 | 0.90 / **1.73** / 3.84 | 1.32 / 1.95 | 0 | 0.19 | 1.1 |
| 10,000 | timer | 10,000 | 80,000 | 12 | 34 | 0.28 / 11.5 / 61.7 | 1.25 / 23.5 / 102 | 7.5 / 36.7 | 0 | 0.36 | 15.5 |
| 20,000 | timer | 21,735 | 160,000 | 160 | 79 | 2.6 / 94.3 / 115 | 5.6 / 550 / 604 | 476 / 508 | 9,335 | **0.79** | 254 |
| 30,000 | timer | 19,604 | 240,000 | **139,780** | 99 | 96 / 170 / 194 | ≥ 3,133 / ≥ 4,547 / ≥ 4,637 | 4,477 / 4,571 | 154,363 | 1.00 | 2,746 |
| 5,000 | hybrid | 4,999 | 40,000 | 6 | **99** | 0.05 / 0.14 / 1.80 | 0.05 / **0.26** / 2.75 | 0.04 / 0.41 | 0 | 1.00 | 0.4 |
| 10,000 | hybrid | 9,999 | 80,000 | 11 | 97 | 0.05 / 2.51 / 14.9 | 0.05 / 3.15 / 22.6 | 0.56 / 5.23 | 0 | 1.00 | 3.0 |
| 5,000 | timer, fetch | 5,765 | 40,000 | 10 | 79 | 8.4 / 330 / 356 | 13.9 / 1,044 / 1,135 | 758 / 851 | 4,749 | 0.78 | 273 |

Host 1 (old method, two runs) agreed on service time at 5,000/s (p95 0.35–0.38 ms), corrected p95
at 5,000/s (1.56–1.57 ms) and the hybrid scheduler (corrected p95 0.11–0.13 ms). It was healthier
at 10,000/s (service p95 1.5–1.9 ms, corrected p95 4.3–5.0 ms, lag p99 5.7–5.8 ms). Its
saturated-case corrected numbers are lower bounds and are superseded by the table above.

- At 5,000/s the request path is cheap: **service p95 0.35–0.49 ms** for the full round trip at
  ~20 % of one core.
- The `setTimeout(1)` scheduler wakes at ≥ 1 ms granularity, so arrivals start late (lag p95
  ~1.3 ms) and **corrected p95 is 1.55–1.73 ms: over the 1 ms target**. The hybrid scheduler brings
  corrected p95 down to 0.11–0.26 ms but burns a whole core and pins ELU at 1, which hides real
  saturation from ELU.
- 10,000/s on one core is where the tail starts to break down on host 2 (corrected p99 102 ms), so
  ~10k req/s per worker is a reasonable provisional budget.
- **Coordinated omission in the generator itself:** at 30k/s the naive service time says
  p95 ≈ 170 ms. Users arriving on schedule waited **at least 4.5 s** (p95), and 58 % of the
  in-window arrivals had not even completed when the window closed. Completed throughput above
  the offered rate at 20k/s is the warm-up backlog draining.
- `fetch` could not sustain 5,000/s on one core (both hosts).

### E. Coordinated omission against a stalling target (host 1; 200 ms stall every 2 s = 10 % of the time)

| Model | req/s | p50 | p90 | p95 | p99 | max |
| --- | --- | --- | --- | --- | --- | --- |
| Closed, 16 VUs | 24,419 | 0.47 | 0.86 | **0.98** | **3.13** | 200.3 |
| Open, 2,000/s (service ≈ corrected) | 2,000 | 0.18 | 10.1 | **106** | **181** | 200.8 |

A user arriving during the stall waits up to 200 ms, and the stall covers 10 % of wall time, so p95
should be about 100 ms. The closed model reports p95 0.98 ms because its 16 VUs simply stop sending
during the stall; the open model reports the truth. **Closed-model results are unsafe for latency
SLOs, and Prism's docs and reports must say so.** Arrival-rate models should be the default for
latency thresholds.

### F. Worker scaling, generator and target sharing both vCPUs (host 1, 256 VUs)

| Workers | req/s | Gen CPU % | µs/req | Target CPU % | p95 |
| --- | --- | --- | --- | --- | --- |
| 1 | 23,899 | 98 | 41.0 | 28 | 15.3 |
| 2 | 52,015 | 142 | 27.3 | 42 | 8.9 |

Two workers delivered 2.2× one worker, using 1.42 cores plus 0.42 for the target. This is **weak
evidence** for linear scaling: one run, two vCPUs, and a target sharing them. The run did not show
a main-thread bottleneck, but scaling to 7 workers is not demonstrated.

## Extrapolation to 8 cores (not measured)

Assumptions:

- 7 workers on 7 cores, with the main thread and the OS on the remaining core;
- the target on another machine;
- the same per-request cost as above: 30–37 µs CPU for trivial `node:http` keep-alive GETs;
- linear scaling, which is only weakly supported (see F).

| Quantity | Estimate | Basis |
| --- | --- | --- |
| Max throughput, trivial HTTP | 7 × 27–33k ≈ **190k–230k req/s** at 100 % CPU; **95k–115k req/s** at a 50 % budget | A, F |
| CPU for 5,000 req/s + 5,000 VUs | ~0.2 core (≈ 3 % of the machine) | C |
| Headroom vs throughput target | ~20× (50 % budget) | |
| p95 overhead | **unknown**: faster cores and less contention may help, but the timer-driven tail seen here is a design issue, not just a speed issue | C, D, G, H |

Real-world cost will be higher. TLS adds encryption per request plus handshakes, and larger
bodies, JSON parsing, checks, user scenario code and the `packages/api` engine's own pipeline all
add cost. Even at 5–10× the measured per-request cost, 5,000 req/s needs 1–2 cores. **The
throughput and VU targets look reachable with margin. The overhead target is not reachable as
measured and needs the design changes below.**

## Findings

1. Throughput and VU targets: **reachable**. The PRD load was measured at one-fifth of one slow
   vCPU.
2. `node:http` is the right client for load and `fetch` is not. `fetch` costs 2.5–3× more CPU,
   collapses with thousands of busy connections, and failed 5k/s on one core on both hosts.
3. Overhead on reported p95: **not met in the PRD scenario** (1.95–3.40 ms). Generator timers, the
   event loop and the HTTP client layer each add to the tail. Under 1 ms was seen only for open-model
   service time and for a spin scheduler.
4. Saturation is visible in ELU, loop delay and schedule lag. **ELU alone is not enough**: the
   saturated 20k/s run on host 2 had ELU 0.79, while its lag p99 was 508 ms and loop delay p99
   254 ms.
5. Busy requests in flight per thread drive cost and timer starvation. Idle keep-alive sockets
   (5,000 per thread in C) did not.
6. Coordinated omission is real and large in both directions (target stalls, generator
   saturation). The open model with intended-time selection and censoring catches both.

## Recommendation

### Architecture (PERF-5)

- **Main thread = coordinator only.** It never sends requests. It owns the plan (stages, rates,
  VU counts), the live console summary, thresholds and the saturation monitor.
- **Workers:** size by work, not by sockets. Provisional formula:
  `W = clamp(max(ceil(peakRate / 10,000), ceil(peakInFlight / 1,000)), 1, availableParallelism() − 1)`.
  The user can override it. For closed models without a known rate, estimate `peakRate` from
  `VUs / (think time + expected latency)`. Both constants are provisional (from D and B on 2 vCPUs)
  and must be re-calibrated on 8 cores. With this formula the PRD scenario (5,000 req/s, ~5 in
  flight) gets one or two workers and raises no warning.
- Each worker runs its share of VUs or arrival rate (rate split evenly) and owns its own HTTP
  engine instance and connection pool. No shared state on the hot path.
- **Metrics transport:** every 1 s each worker posts a delta: per-request-name histograms (sparse,
  or the transferable `Float64Array`), counters, and its own ELU, loop delay and lag. Main merges
  these into the interval and cumulative histograms that drive the console, thresholds, time
  series and the HTML report.
- **Socket limits:** no warning on open sockets by default. 1,250 sockets per worker is
  **provisional** guidance until a think-time socket sweep (e.g. 1k/5k/10k/20k sockets at a fixed
  rate) has been run on 8 cores. Check `ulimit -n` and ephemeral ports at start-up instead.

### HTTP client

- Load scenarios **reuse the `packages/api` HTTP engine** (P0-13, reviewed on its own branch; this
  spike does not depend on it). For load, the engine must:
  - run on `node:http`/`node:https` with a keep-alive `Agent` (LIFO scheduling, `maxSockets` set by
    the load engine);
  - offer the load engine a low-overhead path: no allocation-heavy per-request middleware, and an
    optional or discardable body read;
  - provide timing hooks that take `performance.now()` at request write and at end of body.
- Do **not** use `fetch` for the load path. Do **not** build a second client; the raw client in the
  harness is a measurement reference only.
- The `node:http` layer accounts for roughly half of the p95 tail in C. If the 8-core re-run still
  misses the target after the scheduler changes, benchmark undici's lower-level `Pool`/`request` API
  (MIT) as an engine transport.

### Timing and histograms

- `performance.now()` in the worker that does the I/O; never compare timestamps across threads.
- Move the harness histogram (µs, 3 significant digits, ≤ 0.1 % error, 184 KiB, mergeable) into
  `packages/perf` as is. For per-second time series a 2-significant-digit variant (~1/10 the size)
  is enough.
- Open model: record service time, corrected time and schedule lag. Select samples by intended
  time, and censor unfinished arrivals at the end of each interval and run. Thresholds default to
  corrected time so coordinated omission cannot hide problems. Closed model: record service time
  and document that it is subject to coordinated omission.

### Reducing engine overhead (needed for the < 1 ms target)

- **Arrival scheduler:** timer-based by default, with **adaptive spinning** (`setImmediate`) only
  while the next arrival is < 1–2 ms away and the worker's rate is high enough (≥ ~2,000/s) that
  the loop is busy anyway. When spinning, base the saturation warning on lag and loop delay, or
  measure ELU of non-spin work only.
- **Closed VUs:** jitter think time by default (e.g. ±10 %) so VUs do not wake in batches, and
  consider driving think-time wake-ups from one scheduler per worker instead of one timer per VU.
- **Spread load:** keep the request rate per worker well below the ~10k/s where the tail breaks
  down. The 2-worker runs in H hint that this helps.
- Re-measure C, D and H on 8 cores after these changes. Accept the target only if the PRD scenario
  p95 minus the 1-VU floor is < 1 ms.

### Saturation warning (initial thresholds, to be re-calibrated on 8 cores)

Evaluated per worker every second; warn when a condition holds for 3 consecutive seconds.

**Generator saturated** (results are not trustworthy), when any of these holds:

| Signal | Warn when | Healthy runs here | Saturated runs here |
| --- | --- | --- | --- |
| Event-loop utilisation | > 0.85 | 0.07–0.38 | 0.69–1.00 (misses host 2 20k at 0.79, which lag catches) |
| Event-loop delay p99 (minus resolution) | > 20 ms | 1–6 ms (one 10k run: 15.5 ms) | 54–2,700 ms |
| Schedule lag p99 (open model) | > 20 ms | 0.4–5.8 ms (one 10k run: 36.7 ms) | 240–5,000 ms |
| Process CPU | > 90 % of W cores | | |

**Target slower than the arrival rate allows** (not a generator problem): arrivals queued at
the in-flight cap (`maxVUs`) while the generator signals above are healthy. The report should say
to raise `maxVUs` or accept that the system under test is saturated.

Also warn at the end of a run when completed throughput or arrivals fell short of the requested
rate, or when arrivals were still queued or never generated at the end of the window. Requests
merely in flight when the window closes are normal (3–12 in every healthy run here), so
`unfinished` alone warns only above about 0.1 % of arrivals. Report warnings in the console, the HTML report and as a flag in
exported metrics. The one 10k/s run that crossed the lag threshold on host 2 (lag p99 36.7 ms,
corrected p99 102 ms) is a run that should warn.

## Engine skeleton (P0-26)

`packages/perf` (`@prismtest/perf`, private, ESM) implements the architecture above for one load
model. Public API: `loadTest(options)` defines a test, `runLoadTest(module, options)` runs it.

| Part | What was built |
| --- | --- |
| Definition | `loadTest({ scenario, model, http?, data?, workers?, name?, maxCookiePairs? })` (`maxCookiePairs`: P0-35, below) returns a frozen, branded value (`Symbol.for`, so a duplicated install still matches). The scenario gets `{ api, vu: { id, iterations, state }, data, signal, sleep }`. `data` row = `data[(vu.id - 1) % length]` (PERF-1). |
| Loading | The coordinator and each worker **import the module** (default export or `exportName`), so scenarios, data and imported API flows are never serialised. Workers register the same `./x.js` → `./x.ts` resolve hook as the test runner and get `--experimental-strip-types` on Node 22.12–22.17. The coordinator's import is cached for the process: its model is what every worker runs. |
| Load model | `constant-arrival-rate` first, because arrival-rate models are the default for latency (finding 6, group E): `{ rate, duration, vus, gracefulStop = 30 s }`. Arrival `j` is due at `t0 + j / rate`; worker `i` of `W` takes arrivals `i, i + W, …`, so the total is exact and each worker runs `rate / W`. At most `vus` iterations run at once (split across workers); an arrival that finds every user busy waits in a FIFO queue. Users are created lazily and reused LIFO. |
| Scheduler | Timer-driven, one per worker: wakes at the next due arrival (Node timers: ≥ 1 ms) and starts everything due. Queued arrivals start from `setImmediate`, never from the finishing iteration's promise callback: a chain of synchronous iterations started from microtasks starved the end timer and the health samples (found by the saturation test). No adaptive spinning yet. |
| Stop | At `duration` (or `signal` abort), arrivals already due are still started; queued ones start on users that are idle at that moment, and only those that find every user busy are **dropped** (P0-26b: a user whose iteration ended in the same event-loop turn is idle, but the drain it schedules runs on the next turn, after generation has ended; before the fix, after a generator stall, arrivals queued behind it were dropped while it sat idle; tested with a frozen clock and metrics hooks, so the test does not depend on timing). Running iterations get `gracefulStop`; then they are **interrupted** (their `signal` aborts, and with it their requests in flight). Node timers have whole-ms resolution and fire up to ~1 ms early against `performance.now()` (a 20 ms timer measured 19.18 ms), so the end timer re-arms for the rest and generation ends at `max(now, t0 + duration)`: **every planned arrival is due** when the duration ends the run, and none starts before its time. Each worker reports how many arrivals were due (`arrivalsDue`, computed from the plan and the cutoff, independently of the scheduler loop); the coordinator uses the **whole plan** as `scheduled` unless the run was stopped through `signal`, so any shortfall counts as dropped, is reported as `missed` and warns (`dropped-iterations`, "never generated"). Invariant, tested (including 10,000/s × 30 ms and 2,000/s × 50 ms, 20–30 runs each): `started + dropped` = due arrivals, and each started iteration ends once as completed, failed or interrupted. A `signal` aborted before every worker is ready (or already aborted) terminates the workers and resolves at once as stopped with nothing scheduled (`elapsedMs` 0); a worker hanging on its module import cannot hold the run. `duration` and `gracefulStop` are capped at 2^31 − 1 ms (the longest Node timer). |
| HTTP | Each worker builds one root client with `createHttpClient({ ...http, responseBody: 'discard', agents, onMetrics })`; its own keep-alive `http`/`https` agents (`lifo`, `maxFreeSockets = max(256, vus)`, 4 s idle) unless the test passes `agents`. Each user gets `root.extend({ cookies: true })`, wrapped so that every request (also through `extend()`) carries an abort signal, and an interrupt aborts its requests in flight (they report status 0). Since P0-29: a request without a signal of its own carries the **user's** signal (one `AbortController` per user, aborted when one of its iterations is interrupted; the user is never reused after that), whichever iteration sent it and whether or not the scenario reads `signal`. The iteration's `signal` is created lazily, when the scenario reads `signal`, calls `sleep()` or passes a signal of its own to a request, so listeners a scenario adds die with the iteration. A request with its own signal (`AbortSignal.timeout(500)`, an `expect()` poll's fresh signal per attempt) gets `AbortSignal.any([own, scope])`, where the scope is the iteration's signal, or, for a request sent while no iteration of the user runs (fire-and-forget work an iteration left behind, such as a poll started with `setImmediate`), a per-gap controller created on first use and replaced when the next iteration starts. The scope is **never the user's signal**: `any()` registers the combined signal as a dependant of each source, and Node prunes those only after a garbage collection finds the combined signal unreachable (never while a request holds it), so a source that lives for the whole run grows by one dependant per request between collections and later `any()` calls on it slow down (P0-29 review B1 and round 2). Each own-signal request holds its scope until it settles (a count per scope on the user, empty on the common path); an interrupt aborts the user's signal and every scope still held. So **when a user is retired after an interrupt, every request it still has in flight is aborted**, also those left by earlier, finished iterations or sent between iterations, and the `signal` of an earlier iteration whose own-signal requests are still in flight is aborted with them (before P0-29 a request left by a finished iteration carried that iteration's signal and was left running). A request that hangs past its iteration keeps its abort listener on the user's signal until it settles, bounded by the request `timeout` (Node does not warn about many listeners on an `AbortSignal`). No second HTTP client. Workers get the host's Node flags only when flags must be added; then host flags Node rejects in workers (`ERR_WORKER_INVALID_EXEC_ARGV`: V8 and per-process flags such as `--max-old-space-size`, `--title`) are left out, and a worker that still cannot start rejects the run. |
| Metrics | Per worker, per interval (default 1 s): per request key (`name`, else method + URL without query; 100 keys, then `(other)`) a µs histogram of `timings.total`, count, failed (`error` or status ≥ 400 or no response), status counts; followed redirect hops are not counted. Per iteration: service time (actual start → end), **corrected time** (intended start → end; dropped/interrupted censored at the stop, flagged `correctedIsLowerBound`), **schedule lag** (actual − intended start, only for arrivals that found a free user, so it is generator lag, not queueing), counters and error messages (50 distinct). Deltas ship as sparse histograms (`Histogram.encode()`, non-zero counters only) and merge on the coordinator. Each histogram tracks the counters that became non-zero since its last reset, so `encode()` and `reset()` visit only those instead of all 23,552: a flush with 100 keys at 5,000 requests/interval went from **16.9 ms p50 (21–26 ms p95, 49 ms max) to 0.7 ms p50 (1.2–2.4 ms p95, 3.9 ms max)**, time the worker's event loop was blocked every interval (`node packages/perf/bench/flush.mjs`, same host as below, 2 runs each). With 1 key: 0.8–1.7 ms → 0.6 ms. |
| Result | `LoadResult`: `planned` (arrivals in the whole plan), `iterations` (with `scheduled`, `dropped` and `missed`), `http` (all requests), `requests` (per key), `errors`, `warnings`, per-worker `health`, `elapsedMs` (throughputs use it). Latencies in ms. |
| Saturation | Per worker per interval: ELU, event-loop delay p99 − 10 ms resolution (`monitorEventLoopDelay`, enabled before start and reset at start), schedule lag p99; process CPU over `W` cores on the coordinator. Process CPU is the **whole host process** (workers, coordinator and anything else running in it, such as a test runner or an in-process target server), so it can warn about load that is not the engine's. Thresholds and the 3-in-a-row rule as in the table above; each kind warns once per worker. **Added:** a run-wide schedule lag p99 above 20 ms warns `generator-saturated` at the end if nothing else did, because bursty saturation (10k/s on 1 worker below: lag p99 184 ms, max ELU 1) never held 3 intervals in a row. `vus-exhausted` = queued arrivals for 3 intervals while the generator was healthy. End of run: `dropped-iterations`, `interrupted-iterations`. Warnings do not fail the run (PERF-4). |

The design's "unfinished > 0.1 %" rule is not needed: the engine waits for in-flight iterations
(graceful stop) instead of censoring them at the window end, so only dropped or interrupted
iterations are censored, and any of them warns.

### Engine benchmark (P0-26, this repository's 2-vCPU agent container)

`node packages/perf/bench/engine.mjs` (built package): the scenario is one `GET /` named `get`,
`vus` 2,000, 10 s per run, target = the harness's `raw` server in its own process. Host: 2 vCPUs
(Intel Xeon @ 2.10 GHz, KVM guest), 8 GiB, Linux 6.18, Node v22.23.5, **not pinned** (generator
and target share both vCPUs), shared with other agents' jobs. Gen CPU = whole generator process
(coordinator + workers, user + system) per iteration, **including worker start-up**
(about 0.16 s CPU per run, measured with an idle run). Ranges span runs from three invocations;
the earlier runs predate the last two changes (due arrivals started at the stop instead of
dropped, schedule lag without queue waits), which removed false `dropped-iterations` warnings
(1–6 arrivals at the very end) and did not change the costs.

| Rate × workers | Iter/s | Gen CPU µs/iter | Service p50 / p95 / p99 | Corrected p50 / p95 / p99 | Lag p99 | Max ELU | Warnings |
| --- | --- | --- | --- | --- | --- | --- | --- |
| 1,000 × 1 | 999 | 299 | 0.30 / 0.87 / 4.7 | 0.98 / 2.27 / 7.6 | 3.2 | 0.37 | — |
| 5,000 × 1 (6 runs) | 4,997–4,999 | 78–94 | 0.32–0.46 / 1.67–9.4 / 10–117 | 1.19–1.36 / 3.3–13.4 / 18–146 | 8.7–56 | 0.53–0.73 | final code, 2 runs: 1 `generator-saturated` (run-wide lag 56 ms) |
| 5,000 × 2 (2 runs) | 4,997–4,998 | 123–142 | 0.30–0.34 / 1.37–3.4 / 8–59 | 1.17–1.24 / 3.7–6.9 / 17–107 | 8.4–43 | 0.67–1.0 | final code: `generator-saturated` (lag 43 ms) |
| 10,000 × 1 (2 runs) | 9,997 | 72–80 | 0.56–0.68 / 93–147 / 223–304 | 1.8–2.1 / 244–478 / 325–556 | 182–184 | 1.0 | `generator-saturated` (with the end-of-run rule) |
| 20,000 × 2 (2 runs) | 19,328–19,969 | 68–84 | 2.0–36 / 87–128 / 188–197 | 4.3–193 / 476 / 523–561 | 74–478 | 1.0 | `generator-saturated` on both workers |

Same box, same hour, P0-12 harness (bare `node:http`, open model, 1 worker, 5,000/s, 2,000 max
in flight, unpinned): 52.9 µs/req, service p95 0.54 ms.

Reading:

- **Throughput:** the engine holds 5,000 iterations/s on one worker of a 2-vCPU VM while sharing
  it with the target, and reaches ~20k/s on two workers, saturated. Nothing here is an 8-core
  number; PERF-5 sign-off stays with P0-22.
- **Cost:** ~80–90 µs per iteration at 5,000/s against ~53 µs for the bare harness today, i.e.
  **~1.5–1.7×** (`@prismtest/api` pipeline, per-user cookie jars, metrics hook, scenario
  context, start-up), at the limit of the "within ~1.5× raw `node:http`" risk budget above. At
  1,000/s the per-iteration cost is dominated by per-wake-up costs: a worker CPU profile showed
  ~0.5 s of JavaScript for 8,000 iterations while the process used ~2.3 s; the rest is kernel and
  thread wake-ups (a scenario without HTTP alone cost ~55 µs/iteration at 1,000/s).
- **Tail / overhead:** service p95 1.4–9 ms at 5,000/s against the harness's 0.54 ms on the same
  box. **The < 1 ms p95 target is not met by the engine on this host**, and the engine's tail is
  worse than the harness's. Part is host noise (the first run after the build is usually the worst;
  2 of 5 runs had bursts the end-of-run rule flagged), part is engine work on the hot path. Not yet
  profiled under load; follow-up below.
- **Warnings** fired on every clearly saturated run and on the noisy 5,000/s runs whose lag p99
  exceeded 20 ms; without the end-of-run rule the 10,000 × 1 run would not have warned.

#### Re-run after the P0-26 review fixes (2026-12-09)

Same host and command (`--runs 5000x1`, 10 s, 2,000 VUs, unpinned, Node v22.23.5). The PR head
before the fixes (`before`, 6740ac6, built to a separate directory) and after (`after`) ran
**interleaved**, 18 pairs over about 25 minutes, alternating which went first. The host was busier
than on the first pass (load average 1.5–2.7 from other agents' jobs), so every number is noisier
than in the table above; medians and ranges over the 18 runs of each build:

| Build | Iter/s | Dropped | Gen CPU µs/iter | Service p95 ms | Corrected p95 ms | Lag p99 ms |
| --- | --- | --- | --- | --- | --- | --- |
| before | 4,995–4,999 | 0 | 97 (78–115) | 8.6 (1.4–124) | 14.5 (2.8–221) | 54 (15–152) |
| after | 4,991–5,000 | 0 | 113 (96–125) | 24 (4.4–140) | 55 (7.5–277) | 86 (36–158) |

`after` was worse than the `before` run next to it in 15 of 18 pairs on CPU and 14 of 18 on
service p95, corrected p95 and lag p99: **a real regression of roughly 15 µs CPU per iteration
and a worse tail on this host**, not noise. What it comes from, as far as this host can tell:

- **Not the engine's JavaScript.** Worker and coordinator CPU profiles (`--cpu-prof`, 2 pairs)
  show the same non-idle JavaScript time before and after (1.80 / 1.30 s against 1.88 / 1.27 s
  per run) and no new hot function; the flush's `encode` (25 ms per run) is gone. Engine-only,
  with a fake client and no network (`ArrivalExecutor` + metrics, 20,000/s × 3 s, 4 interleaved
  pairs), the fixes cost **+0.9 µs/iteration** (5.9–6.3 → 6.8–7.2 µs).
- **Mostly the abortable request path (finding 5).** With the per-iteration `AbortController` kept
  but no signal passed to the requests (switched off in the built code), the gap mostly closed:
  passing the signal was worse in 7 of 9 interleaved pairs, by 1–15 µs. With a signal, the
  `@prismtest/api` transport adds and removes an abort listener per request whose closure holds
  the exchange's state. The worker's main-thread GC time rose by about 50 ms per run (~1 µs per
  iteration); the rest of the process CPU is not in the JavaScript profile, which points to V8's
  background GC threads competing with the target for the 2 vCPUs. That is a hypothesis, not
  measured.
- **Options**, for P0-29 (profiling, proposed in PR #52) to decide with 8-core numbers: one
  request signal per virtual user (the user is retired after an interrupt anyway) and a lazily
  created per-iteration signal for the scenario, which removes the per-iteration allocation; a
  cheaper abort hook in the transport (one listener per user that destroys that user's in-flight
  requests); or making in-flight aborts opt-in. Keep the current behaviour until then: without
  it, an interrupted iteration's requests keep their sockets and keep the target busy until the
  worker exits.
- The metrics flush no longer blocks the worker for ~17 ms per interval with 100 request keys
  (Metrics row above); with one key, as here, it took about 1 ms before and after, so it does not
  explain either build's tail.

## Engine profile and optimisation (P0-29)

Host: the same kind of 2-vCPU agent VM as above (Intel Xeon @ 2.30 GHz, KVM guest, 8 GiB, Linux
6.18, Node v22.23.5), **not the 8-core reference machine**, unpinned, generator and target sharing
both vCPUs, other jobs possible (load average 0.5–1.2 during the runs). `before` = `origin/main`
(b9b1e7a) built in a separate worktree, `after` = this branch; runs interleaved.

### Method

| Tool | What it measures |
| --- | --- |
| `node --cpu-prof` on `bench/engine.mjs --runs 5000x1` and on the P0-12 harness (`bench.ts --client http --threads 1 --model open --rate 5000 --vus 2000`) | Where the worker thread's time goes, per area (Node internals, `@prismtest/api`, `@prismtest/perf`, GC, native) |
| `node packages/perf/bench/request-path.mjs` (new) | CPU µs per request of each layer, one thread, against the P0-12 `raw` target in its own process. `closed`: 8 loops back to back (low noise, per-request cost only); `--mode rate`: 5,000/s with a timer scheduler (wake-ups included), minimal scheduler vs `ArrivalExecutor`. Rows in random order every round; also GC pause per request and longest pause (`gc` performance entries) |
| Same-process A/B | `request-path.mjs` rows built from both builds' `dist` in one process (scratch copy; the committed script runs one build), so both see the same host noise |
| `node packages/perf/bench/engine.mjs --runs 5000x1` | End to end, as in P0-26 (CPU includes the coordinator and worker start-up, about 3 µs per iteration at 50,000 iterations) |
| `node --trace-gc` | Scavenge and mark-compact pauses of the worker |

### Where the time went (before)

Worker thread, one profile each at 5,000/s for 10 s (sampling at 200 µs inflates absolute numbers;
read the differences). Non-idle time per iteration: **engine ~61 µs, harness ~42 µs**. The extra
~19 µs:

| Area | Engine − harness, µs/iteration | What |
| --- | --- | --- |
| native | +5.3 | `writeLatin1String` (socket write of the request head) +4.8; URL parsing (`parse`, `update`) |
| `@prismtest/api` JS | +5.2 | `prepare` (1.2), `resolveUrl` (1.0: three URL parses per request: the base copied, its query and hash cleared, then the joined URL), body finish and cleanup, metrics record |
| GC | +2.3 | |
| `node:internal/url` | +0.9 | `http.request(URL, …)` copies every URL property (`urlToHttpOptions`) and merges it with the options |
| timers | +1.5 | the per-request timeout timer, the agent's socket timeout |
| `node:net` | +1.1 | new connections opened during bursts (see Tail) |
| abort signal | +1.0 | `AbortController` per iteration, abort listener added and removed per request |
| `@prismtest/perf` JS | +1.7 | scheduler, context, metrics `record` |

Checked and **not** hot spots:

- **Cookie lookups:** `CookieJar.getCookieHeader` returns at once while a user's jar is empty
  (0.04 µs per request inclusive); `storeCookies` only runs with `set-cookie`. No change.
- **Per-exchange metrics record:** building the `RequestMetrics` object and the metrics hook
  (`reportExchange` + `ThreadMetrics.onRequest` + histogram `record`) cost ~0.8 µs per request.
  A pooled, reused record would change what hooks that keep a reference see (the api engine's
  contract), for at most a fraction of a µs. No change.
- **Histogram flush over touched ranges:** already done in the P0-26 review (each histogram
  tracks the counters that became non-zero; `bench/flush.mjs`: 0.7 ms p50 with 100 keys). The
  flush is ~0.1 % of the worker's time at 5,000/s with one key. No change.
- **Coordinator:** 87 ms of JavaScript in a 10 s run. No change.

Per layer, `request-path.mjs` closed mode, before: bare `node:http` (harness client) 32–38 µs;
the same with a `URL` object and the `accept-encoding` header **+5 µs**; `@prismtest/api`
`get()` in discard mode **+9 to +10 µs** over bare; metrics hook, per-user cookie jar and the
per-iteration signal another **+4 to +7 µs** together (each alone within noise).

### Changes

| Change | Package | Behaviour |
| --- | --- | --- |
| A client splits its base URL once (`baseUrlParts`) and joins each path with one URL parse (`resolveAgainst`) instead of three | `api` (`url.ts`, `client.ts`) | Same URL for every input (test compares with `resolveUrl` over bases with paths, queries, credentials, IPv6, and inputs that are paths, absolute URLs, `URL` objects, `files:batchDelete`) |
| The transport hands `node:http` an options object with the fields `ClientRequest` reads (protocol, hostname without IPv6 brackets, port, path + query, `auth` from URL credentials) instead of the `URL` | `api` (`transport.ts`) | Same request line, `Host` and `Authorization` (test: path, query, host and percent-encoded URL credentials as seen by the server) |
| `checkSingleBody` counts body options instead of allocating an array per request | `api` (`client.ts`) | Same error |
| One `AbortController` per virtual user for every request without a signal of its own (a user is retired after an interrupt, so one is enough); the iteration's own signal is created only when the scenario reads `signal`, calls `sleep()` or passes its own signal to a request. A request's own signal is combined with the iteration's signal, or between iterations with a per-gap controller, never the user's, and holds that scope until it settles (review B1 and round 2, below) | `perf` (`arrival.ts`) | `signal` is still per iteration and aborted by an interrupt, also when first read afterwards; requests without own signals are aborted on interrupt; the user's signal never becomes an `AbortSignal.any` source, also for fire-and-forget requests sent between iterations (tests). The context's `signal` is an own getter, so spreading and destructuring the context keep it. Retiring an interrupted user aborts every request it has in flight, whichever iteration sent it (HTTP row above; tests) |

**Review fix B1: own signals and `AbortSignal.any`.** The first version combined a request's own
signal with the user's long-lived signal. `AbortSignal.any()` adds the combined signal to each
source's dependants, and Node does not reliably prune them while the source lives (reviewer's
probes: 40,000 `any()` calls on one source, then GC: 39,999 dependants kept on Node 22.23 and 26.14; 90,000 calls on one
source took 38 s here, against 0.36 s for 60,000; with a fresh source per call, 400,000 took
4.9 s). A scenario passing a fresh signal per request (an `expect()` poll) would therefore pile
up dependants per user for the whole run. With one user, 10 own-signal requests per iteration at
2,000 iterations/s (fake client, 200,000 requests): before the fix the user's signal held 9,800 →
63,000 dependants (falling back at times when Node pruned some), after it **0**. The own signal is
now combined with the iteration's signal (created on first use, so a scenario without own
signals still allocates nothing per iteration), which dies with the iteration, as before P0-29.

Cost (`request-path.mjs`, same 2-vCPU VM but a much busier host than above: load average 6–7,
other jobs running; medians of 11 rounds, ranges overlap, so read only large differences): closed
mode `user+jar+user-signal` (the path for scenarios without own signals) 33 µs, `user+jar+iter-signal`
(pre-P0-29) 32 µs, `user+jar+own-signal` (fresh own signal + iteration signal + `any()` per
request) 44 µs, `bare` 21 µs. In rate mode at 5,000/s (5 rounds × 2 interleaved runs per build),
`exec+client+own-signal` cost 82–95 µs per request after the fix and 78–79 µs before, `exec+client`
79–82 / 62–71 µs; three more interleaved `exec+client` pairs gave before 86 / 84 / 72 µs, after
73 / 84 / 82 µs. Within this host's noise: no measured regression, and none expected (a request
without an own signal now takes one extra function call). The own-signal path costs
~10 µs more than a plain request (two signals, `any()`, more GC) in both builds; the fix does not
change that, it removes the growth over time.

**Review round 2: fire-and-forget own-signal requests.** After B1, a request with its own signal
sent while no iteration of the user ran still fell back to the user's signal, so a scenario that
leaves a poll running after its iteration (`setImmediate`, `void expect(...).toPass()`) piled up
dependants on it again (reviewer's probe: 39,780 after 4 s at 2,000 iterations/s with 20 requests
each). Such requests now get a per-gap scope, and every own-signal request holds its scope until it
settles, so an interrupt can abort them all without keeping a long-lived source. Probe (fake client
settling on `setImmediate`, one user, 2,000 iterations/s for 10 s, each leaving 50 own-signal
requests behind with `setImmediate`, two runs per build, Node 22.23, 2 vCPUs): before, up to
143,350–147,550 dependants on the user's signal, run 10.5 / 13.6 s, RSS 419–510 MB; after,
**0**, 10.0 / 10.0 s, RSS 254–279 MB. The same rule also made aborts uniform: before this fix an
interrupt aborted requests left by earlier iterations only if they had no own signal and their
iteration never read `signal`. Cost (`request-path.mjs`, same 2-vCPU VM, quieter host, load
average 0.7–2.8; builds alternated, medians per run): closed `user+jar+user-signal` 36.8 / 38.3 µs
after vs 37.6 / 36.2 before, `user+jar+own-signal` 48.4 / 47.8 vs 48.0 / 45.1, `bare` 29–30 in
both; rate mode at 5,000/s (3 rounds per run, 3 runs per build) `exec+client` 46.0 / 41.9 / 45.5
vs 42.7 / 46.8 / 47.6, `exec+client+own-signal` 63.6 / 53.6 / 59.3 vs 52.2 / 55.2 / 57.5. No
change on the path without own signals (it now calls one closure instead of a lookup); the
own-signal path may cost ~1–3 µs more (a `finally()` per request to release the scope), within
this host's noise.

The `@prismtest/api` changes cross into `api-engineer`'s package: they are internal (no public API
or behaviour change), and the load engine cannot avoid them because every load request goes
through that client (no second HTTP client). Its whole suite passes unchanged, plus the two tests
above.

Not changed, with reasons: the abort listener per request (one listener per signal shared by its
requests would leave a listener on a caller's signal after the request, which the api tests rule
out; ~0.7 µs); the per-request timeout timer (~0.5 µs; a coarse shared deadline timer is an api
design change); `accept-encoding` in discard mode (deliberate, `http-engine.md` §6).

### Results (before → after)

**Per request, same process A/B** (`request-path.mjs` closed, 8 in flight, 15,000 requests × 11
rounds, median CPU µs per request; two runs, the second on a busier host):

| Row | Run 1 | Run 2 |
| --- | --- | --- |
| bare `node:http` | 35.4 | 44.1 |
| api `get()` before → after | 45.3 → 41.5 (−3.8) | 54.9 → 49.1 (−5.8) |
| engine user path (hook, own jar, signal) before → after | 49.5 → 43.0 (−6.5) | 60.1 → 51.0 (−9.1) |
| engine user path over bare, before → after | +14.1 → **+7.6** | +16.0 → **+6.9** |

**End to end** (`engine.mjs --runs 5000x1`, 10 s, 2,000 VUs, 8 interleaved pairs, alternating
which build went first; median and range; harness = P0-12 bare client, 3 runs, same hour, CPU over
its measured window only):

| Build | Iter/s | Gen CPU µs/iter (incl. start-up) | Service p50 / p95 / p99 ms | Corrected p95 ms | Lag p99 ms | `generator-saturated` |
| --- | --- | --- | --- | --- | --- | --- |
| before | 4,998–4,999 | 87 (71–118) | 0.33 / 2.7 (1.4–8.7) / 23 (9.6–95) | 4.5 (2.7–13.6) | 21 (7.5–53) | 4 of 8 runs |
| after | 4,997–4,999 | **80** (66–90) | 0.28 / **1.47** (0.90–6.7) / 14 (9.1–106) | **2.8** (2.2–10.7) | **11** (6.1–52) | 2 of 8 runs |
| harness (bare `node:http`) | 4,999–5,000 | 49–60 | 0.26–0.30 / 0.58–0.70 / 1.2–1.7 | 1.8–2.0 | — | — |

`after` used less CPU than the `before` run next to it in 6 of 8 pairs. Without start-up (~3 µs),
the engine now costs **~1.35× the bare client** at 5,000/s (before ~1.5×).

**Max sustained rate, one worker** (2 runs each, interleaved): at 15,000/s offered, `before`
completed 10,600–11,700 iterations/s, `after` 12,300–12,400/s (both saturated, dropping). 10,000/s
on one worker held the rate in both but saturated (lag p99 155–310 ms). 20,000/s on 2 workers:
16,800–18,100/s before, 17,100–20,000/s after (one `after` run held it). These are 2-vCPU numbers
with the target on the same vCPUs.

### Tail: what is left

**The < 1 ms p95 target is still not met on this host** (service p95 median 1.47 ms, one run
0.90 ms; harness 0.58–0.70 ms). The remaining gap is not per-request JavaScript:

- In one thread with no workers (`request-path.mjs --mode rate`, 5,000/s, 4 s × 5 rounds) the
  engine's schedule lag p99 is ~2 ms and the longest GC pause ~5 ms; in the worker runs above it
  is 6–52 ms. The difference is the 2-vCPU host: worker, coordinator, V8's GC threads and the
  target compete for two vCPUs.
- **Runs are bimodal.** In good runs the worker's scavenges keep ~0.3 MB and pause ~1 ms; in bad
  runs (`--trace-gc`) each scavenge promotes ~3 MB that dies before the next mark-compact, and
  scavenges pause 3–9 ms. A stall lets arrivals pile up; with up to 2,000 VUs the engine then
  creates users and opens sockets for the burst, requests live longer, more survives each
  scavenge, and the next stall is longer. With `--vus 50` (3 runs) lag p99 stayed at 2.6–3.7 ms
  and service p99 at 5.9–7.5 ms, against 5–36 ms and 6.7–42 ms with 2,000 VUs in the runs next to
  them. The bare harness keeps no per-user objects and did not show this.
- What survives in the bad runs was not identified (a heap snapshot during a stall is the next
  step). Candidates: per-burst users (client, cookie jar, closures) and in-flight request state.

Options, to decide with 8-core numbers (P0-22): pre-create users up to the expected in-flight
count instead of on demand during a burst; a smaller default `vus` cap relative to the rate (the
cap mainly matters when the target is slow); the adaptive spinning scheduler (follow-up 2); and,
if the 8-core runs still miss the target, the undici `Pool` transport option above.

### Follow-ups from P0-26

1. ~~Profile the engine at 5,000/s~~ Done in P0-29 (above); remaining: identify what survives
   scavenges in the bimodal "bad" runs, and re-measure on 8 cores.
2. Adaptive spinning scheduler and think-time jitter (Reducing engine overhead, above).
3. Remaining load models (constant VUs, ramps, stages; stress, spike and soak presets; PERF-2).
4. Thresholds with exit codes (PERF-4), live console summary and HTML report with time series
   (PERF-6): the per-interval deltas are already there to build them on.
5. `prism load` CLI; `ulimit -n` and ephemeral-port checks at start-up; a ready timeout for
   workers whose module never finishes importing (an abort already ends such a run at once).
6. A 2-significant-digit histogram for per-key / per-second series (100 keys × 184 KiB per
   worker today), and re-calibrating the thresholds and worker-sizing constants on 8 cores (P0-22).
7. CommonJS build once P0-16 lands.

## Cookie-pair cap (P0-35)

`@prismtest/api`'s cookie jar registers every cookie it stores as a `name=value` pair in core's
process registry, so `sid=7` in an `expect()` failure message (and so in `LoadResult.errors`)
shows as `sid=***` (runner.md §7). A worker thread has its own `globalThis`, so each load worker
has its **own registry**. Until P0-35 those registries kept core's default cap of 10,000 pairs
and nothing listened for it: past 10,000 cookies per thread, new pairs were masked only where
they are structured data, silently.

| Part | What it does |
| --- | --- |
| Setting | `maxCookiePairs`, a whole number >= 1: `runLoadTest(module, { maxCookiePairs })` wins over `loadTest({ maxCookiePairs })`, default 10,000 (core's default, the same as the test runner's). Checked by `loadTest()` and by `runLoadTest` before any worker starts. Load tests do not read `prism.config.ts`; the future `prism load` command should pass the config's value as the `runLoadTest` option. |
| Workers | The coordinator puts the value in each worker's `workerData` (`WorkerInit.maxCookiePairs`). `worker-main.ts` calls core's internal `setCookiePairCap(limit, onReached)` at module start, before the scenario module is imported and before any jar exists, so every pair the thread registers is under the run's cap. |
| Reporting | No new message type. The cap listener only sets a variable; the next `interval` or `done` message of that worker carries `cookieCap: <limit>` once. The coordinator emits one Node.js process warning per run, code `PRISM_COOKIE_PAIR_CAP` (core's `COOKIE_PAIR_CAP_WARNING_CODE`), however many threads reach the cap. The text names `maxCookiePairs`, the cap, the worker count, what stays masked and where to raise it. It goes to stderr and `process.on('warning')`; it is not a `LoadResult.warnings` entry (those are about trustworthy numbers) and does not fail the run. The warning can arrive up to one metrics interval (default 1 s) after the thread hit the cap. |
| Cost | Nothing on the request path: `SecretRegistry.addCookie` is unchanged (it already compared the size with the cap on every new cookie), the listener runs once per thread, and each interval sample checks one variable. The coordinator does not import `@prismtest/core` (it would cost ~40 ms CPU and ~7 MB of heap at every start); it keeps a copy of the warning code, which the tests check against core's. |

Benchmark (2026-12-22, `node packages/perf/bench/engine.mjs --runs 5000x1`, 10 s, 2,000 VUs,
before = `origin/main` at `d122204`, after = this change, 8 interleaved pairs alternating which went
first; host: the same 2-vCPU Intel Xeon @ 2.10 GHz KVM container, Node v22.23.5, unpinned, **load
average 5.5–7.5 from other jobs** during the runs, so every run reported `generator-saturated` and
the latency percentiles (service p95 260–610 ms) measure the host, not the engine):

| Build | Iter/s | Gen CPU µs/iter, median (range) |
| --- | --- | --- |
| before | 4,904–4,999 | 115.0 (112.0–125.2) |
| after | 4,955–4,999 | 116.4 (100.9–136.4) |

No difference beyond the noise (after was lower in 3 of 8 pairs). The bench target sets no
cookies, so a second run used a scratch target that sets a new `sid` value on every response
(5,000/s, 10 s, 1 worker: 50,000 distinct pairs, so the default cap is reached after 10,000):
`before` never warned; `after` with the default warned once (`PRISM_COOKIE_PAIR_CAP`) and
`after` with `maxCookiePairs: 100_000` registered every pair and did not warn. In the first,
least loaded round, CPU per iteration was 119.5 (before), 118.1 (after, default) and 115.6 µs
(after, 100,000); later rounds ran at load average 7–11 and are not comparable. Re-check on the
8-core machine (P0-22).

## Reference benchmark (P0-22)

The PERF-5 sign-off needs the numbers from an **8-core generator with the target on a separate
host**. P0-22 adds a repeatable way to produce them: a reference script
(`benchmarks/load-engine/reference.ts`) and a manual workflow (`.github/workflows/benchmark.yml`)
that runs it with the target in its own job. Neither changes the engine.

### What it measures

Each repeat (default 3, interleaved, 10 s per run) runs, in this order:

| Step | Client | What it is for |
| --- | --- | --- |
| Floor | P0-12 harness, bare `node:http`, 1 VU, closed model, no think time, 5 s | Idle round trip of this generator + network + target: the baseline the overhead is measured against |
| Bare client at 5,000/s | Harness, open model, 5,000/s, 1 worker, max 2,000 in flight | What a minimal client gets at the PRD rate |
| Engine | `packages/perf/bench/engine.mjs` (real `runLoadTest` on `@prismtest/api`): 5,000/s on 1 and 2 workers, and 5,000/s per generator CPU on one worker per CPU (capped at 8: 40,000/s × 8 on the reference machine), max 2,000 VUs | The engine at the PRD rate, and its headroom |
| 5,000 VUs | Harness, closed model, 5,000 VUs, 1 s think time, 1 worker | The PRD's 5,000 virtual users. **Bare client only**: the engine has no constant-VUs model yet (PERF-2, follow-up 3) |

It writes `results.json` (every run), `host.txt` (host notes and `lscpu`) and `summary.md` (median
and range per step, plus the checks below) to `--out`, and adds the summary to the GitHub job
summary when it runs in Actions.

**Overhead on p95** is reported two ways, because the PRD does not fix the baseline:

- **vs the idle floor:** engine service p95 at 5,000/s on 1 worker − floor p95. This is the
  reading the summary checks against < 1 ms. It includes the target's queueing under load, so it is
  an upper bound on the engine's share.
- **vs the bare client:** engine p95 − bare-client p95 at the same rate: what the engine adds on top
  of `node:http`.

Corrected (intended-start) p95 and schedule lag p99 are reported too; the corrected reading is
discussed under the interim results.

### Workflow (`.github/workflows/benchmark.yml`)

`workflow_dispatch` only (it runs ~10 minutes and its numbers depend on the hardware). Inputs:

| Input | Default | Meaning |
| --- | --- | --- |
| `runner` | `ubuntu-latest` | Generator's runner: a label, or a JSON array of labels (`["self-hosted","linux","x64","bench-gen"]`) |
| `target-runner` | empty | Target's runner, same format. Empty = target on the generator's runner, pinned (see below) |
| `target-address` | empty | How the generator reaches the target runner. Empty = the target's first `hostname -I` address |
| `repeats`, `duration-ms` | `3`, `10000` | Repeats of the sequence, length of each run |
| `engine-runs` | empty | Engine runs as `<rate>x<workers>`; empty = the plan above |
| `node-version` | `lts/*` | Node.js for both jobs |

**Two hosts** (`target-runner` set): job `target` starts `server.ts --host 0.0.0.0 --impl raw` on
its runner, waits until it answers (`curl --retry`, up to ~60 s on a cold machine) and announces
its address by uploading an artifact named `bench-target-<attempt>--<address>--<port>`. Job
`bench` (no `needs`, so both run at once) builds the engine, polls this run's artifact list
(`ci-artifacts.ts`, REST API, `actions: read`) until the target is announced, waits until the
target answers, and runs `reference.ts --target-url`. When it ends (also on failure) it uploads
`bench-done-<attempt>`; the target job polls for it, prints the target's CPU time and stops. A job
cannot read another job's outputs while both run, which is why artifacts carry the signals. Every
name carries the run attempt (`github.run_attempt`): **Re-run all jobs** keeps listing the earlier
attempts' artifacts, and without it a re-run's target would stop on the old `bench-done` at once
and the generator could pick up a stale address. Results: artifact
`load-engine-reference-<run id>-<attempt>` (90 days); target notes:
`load-engine-reference-target-<run id>-<attempt>`.

**GitHub-hosted runners cannot be the two hosts.** Tried with `ubuntu-latest` for both (run
50945620749, jobs 157272206712 and 157272207161): discovery and the stop signal worked, but the
target's private address (`10.1.0.224:18080`) timed out from the generator for 120 s. Hosted runners
are isolated VMs that accept no inbound connections from each other. Two-host runs need two
self-hosted runners on one network (or networking a human sets up and pays for).

**One host** (`target-runner` empty): `reference.ts` starts the target itself and pins it with
`taskset` to the last CPU, the generator to the others (from 16 CPUs: generator 0–7, target 8+).
**This does not meet the "separate host" rule**, and on SMT machines the target's CPU can be a
hyperthread sibling of a generator CPU.

### Runbook: by hand on two 8-core machines

Two Linux machines on one network (same switch, VPC or availability zone), **generator with
8 physical cores** (record whether it has SMT), target with at least 2 cores. Nothing else running
on either.

1. On both: install Node.js LTS (22.18 or later runs the TypeScript files directly; on 22.12–22.17
   add `--experimental-strip-types` to every `node` command below) and enable pnpm
   (`corepack enable`). Clone the repository and check out the same commit.
2. Optional, both: `sudo cpupower frequency-set -g performance` (if available), so frequency
   scaling does not move the numbers.
3. Target machine:
   ```sh
   ulimit -n 65536
   node benchmarks/load-engine/server.ts --host 0.0.0.0 --port 18080 --impl raw
   ```
   Allow TCP 18080 from the generator only (firewall or security group). The target is one
   single-threaded process; check with `top` during the run that it stays well below 100 % of a
   core, or the numbers measure the target.
4. Generator machine:
   ```sh
   pnpm install --frozen-lockfile
   pnpm --filter "@prismtest/perf..." build
   ulimit -n 65536
   curl -s http://<target>:18080/        # prints "ok"
   node benchmarks/load-engine/reference.ts --target-url http://<target>:18080 \
     --out benchmarks/load-engine/results/$(date +%F)-8core-2host --note "<machines, network>"
   ```
   About 10 minutes. With a remote target the generator is not pinned and the engine runs include
   40,000/s on 8 workers.
5. Attach `summary.md` and `host.txt` (and `nproc`, `lscpu`, `node -v` of the target machine) to
   the P0-22 sign-off, and copy the summary table into this document.

Variant without a second machine (does **not** meet the separate-host rule): on one machine with
16 or more vCPUs, `node benchmarks/load-engine/reference.ts --out <dir>` pins the generator to CPUs
0–7 and the target to 8+. The P0-12 suite's worker-scaling groups remain available with
`suite.ts --max-threads 8` (Needs a human, item 1).

The same through Actions, once the workflow is on `main` (dispatch needs the file on the default
branch), with two self-hosted runners labelled `bench-gen` and `bench-target`:

```sh
gh workflow run benchmark.yml -f runner='["self-hosted","bench-gen"]' \
  -f target-runner='["self-hosted","bench-target"]'
```

### Interim results: GitHub-hosted 4-vCPU runners (interim, 4 vCPU, not the sign-off)

> **Interim, 4 vCPU, not the sign-off.** Free `ubuntu-latest` runners: 4 vCPUs = **2 physical
> cores × 2 SMT threads**, target on the **same host** (CPU 3) and generator on CPUs 0–2, so the
> target shares a physical core with part of the generator. Neither the 8-core nor the
> separate-host condition holds. Node v26.15.0 (`lts/*`), 3 repeats × 10 s, 2,000 VUs. The two
> runs got **different hardware**: hosted runners do not give a stable machine.

The runs used the workflow from this branch with a temporary `push` trigger (removed before
review); run 2 also had a temporary GC-trace step before the benchmark, which does not overlap it.

**Run 1** (run 50946329647, job 157274575181): AMD EPYC 7763, Linux 7.0.0-1024-azure, 16 GiB, idle
load average 0.71, idle fetch round trip 1.95 ms.

| Step | Rate /s | p50 | p95 | p99 | Corrected p95 | Lag p99 | Gen CPU µs | Warnings |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| Floor (1 VU) | 9,005 | 0.10 | 0.14 (0.13–0.15) | 0.17 | — | — | 95 | — |
| Bare client 5,000/s | 5,000 | 0.19 | 0.28 (0.27–0.29) | 0.45 | 1.47 | 1.32 | 48.7 | — |
| Engine 5,000/s × 1 | 4,999 | 0.29 | **0.63** (0.63–0.67) | 72 (70–74) | 1.92 | 45 (45–46) | 84.6 | 3 of 3 `generator-saturated` |
| Engine 5,000/s × 2 | 4,999 | 0.20 | 0.40 (0.39–0.40) | 1.77 | 1.61 | 2.75 | 124 | — |
| Engine 15,000/s × 3 | 14,991 | 0.56 | 85 (83–87) | 249 | 333 | 96 | 125 | 3 of 3 `generator-saturated` |
| Bare client, 5,000 VUs, 1 s think | 4,997 | 0.46 | 1.69 (1.29–1.71) | 3.66 | — | — | 58.4 | — |

**Run 2** (run 50949841639, job 157286237862): Intel Xeon 6975P-C, Linux 7.0.0-1021-aws, 15 GiB,
idle load average 0.36, idle fetch round trip 0.76 ms.

| Step | Rate /s | p50 | p95 | p99 | Corrected p95 | Lag p99 | Gen CPU µs | Warnings |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| Floor (1 VU) | 30,331 | 0.03 | 0.05 (0.05–0.06) | 0.06 | — | — | 26.2 | — |
| Bare client 5,000/s | 5,000 | 0.09 | 0.31 (0.30–0.32) | 0.49 | 1.39 | 1.33 | 26.9 | — |
| Engine 5,000/s × 1 | 4,999 | 0.12 | **0.38** (0.36–0.43) | 0.67 (0.66–0.77) | 1.54 | 1.66 | 44.5 | — |
| Engine 5,000/s × 2 | 4,999 | 0.10 | 0.34 (0.34–0.34) | 0.60 | 1.44 | 1.41 | 75.5 | — |
| Engine 15,000/s × 3 | 14,994 | 0.16 | 0.79 (0.70–0.79) | 44 (36–47) | 3.36 | 33 | 62.0 | 3 of 3 `generator-saturated` |
| Bare client, 5,000 VUs, 1 s think | 4,998 | 0.24 | 0.51 (0.47–0.52) | 1.12 | — | — | 30.7 | — |

No dropped iterations and no errors in either run (the bare client's 32–35 "dropped" are
arrivals unfinished at its window end, as in P0-12). Gen CPU for the engine includes worker
start-up; target CPU stayed at 5–20 % of its core during the 5,000/s steps.

| PERF-5 check | Run 1 (EPYC 7763) | Run 2 (Xeon 6975P-C) |
| --- | --- | --- |
| Engine holds 5,000/s, nothing dropped | yes (4,999/s) | yes (4,999/s) |
| Bare client holds 5,000 VUs, 1 s think | yes (4,997/s) | yes (4,998/s) |
| Engine p95 − floor p95 (< 1 ms?) | **0.49 ms** (met) | **0.33 ms** (met) |
| Engine p95 − bare-client p95 | 0.35 ms | 0.07 ms |
| Engine corrected p95 (< 1 ms?) | 1.92 ms (not met; bare client 1.47) | 1.54 ms (not met; bare client 1.39) |
| Saturation warnings at 5,000/s | all 1-worker runs | none |

Diagnostics on the same kinds of runner:

- **The run 1 tail is not start-up.** On another EPYC 7763 runner (run 50947667529, job
  157279064693) the engine runs went in the order 5,000 × 2, 5,000 × 1, 5,000 × 1: every 1-worker
  run, first or not, had service p99 34–41 ms and lag p99 26–30 ms and warned `generator-saturated`
  (6 of 6), while p95 stayed at 0.53–0.61 ms and max ELU was ~0.5 in most runs. 2-worker runs
  warned in 1 of 3.
- **Not GC on the Xeon runners.** `node --trace-gc` on `engine.mjs --runs 5000x1` (Xeon 6973P-C,
  run 50949290183; Xeon 6975P-C, run 50949841639; `--vus 2000` and `--vus 50`, 2 runs each): no
  scavenge or mark-compact pause ≥ 10 ms, 1–3 incremental mark-compacts at ~1 ms per 10 s; lag p99
  1.3–1.6 ms. A GC trace on an EPYC runner was not captured (runner assignment is random), so the
  EPYC stalls (~1 % of arrivals starting ≥ 28 ms late with the worker ~50 % busy) are **not
  explained**. Candidates: the SMT sibling shared with the target or the runner's other tenants,
  stalls the event loop does not see as busy time. The saturation warning did its job and flagged
  those runs.

### Assessment from the interim evidence

- **≥ 5,000 req/s: looks reachable with a wide margin.** One worker held 5,000 iterations/s on
  either runner using 22–42 % of one vCPU (44–85 µs per iteration, start-up included), and three
  workers on three SMT vCPUs held 15,000/s (saturated tail). An 8-core generator with a separate
  target needs one or two workers for the PRD rate; throughput is not the risk.
- **5,000 VUs: reachable for the bare client, not yet testable for the engine.** The harness held
  5,000 VUs with 1 s think at 4,996–5,000 req/s, p95 0.5–1.7 ms. The engine has no constant-VUs
  model (PERF-2), so the sign-off cannot show 5,000 engine VUs until it lands.
- **< 1 ms overhead on p95: looks reachable under the service-time reading, not under the
  corrected reading.** Engine p95 − floor p95 was 0.33 and 0.49 ms on 4 vCPUs shared with the
  target (engine service p95 0.38 and 0.63 ms, against 0.90–6.7 ms on 2 vCPUs in P0-29). Corrected
  (intended-start) p95 was 1.54–1.92 ms, but the bare harness's was 1.39–1.48 ms with the same
  kind of timer scheduler: Node timers fire on whole milliseconds, so that reading needs the
  spinning scheduler (follow-up 2) whatever the client. Which reading the PRD means is a human
  decision (Needs a human, item 2).
- **Risk: tail stability depends on the hardware.** On EPYC 7763 runners every 1-worker run had a
  p99 of 34–74 ms and warned, with p95 still under 1 ms; on Xeon runners none did. The 8-core
  sign-off should report p99 and warnings next to p95 and repeat at least 3 times.

### Needs a human (P0-22 sign-off)

1. **Provide the hardware**: two Linux machines on one network, the generator with 8 physical
   cores, either registered as self-hosted runners for this repository (for example labels
   `bench-gen` and `bench-target`) or used directly with the runbook above. GitHub's larger
   hosted runners cost money and, like the free ones, probably cannot reach each other without paid
   private networking (not tried). For a public repository, give self-hosted runners labels no
   other workflow uses, keep "require approval for fork pull request workflows" on, and prefer
   ephemeral runners: a self-hosted runner runs whatever job matches its labels.
2. **Run it**: after this workflow is merged, dispatch it with `runner` and `target-runner` set
   (command above), or follow the runbook by hand. Keep the defaults (3 repeats × 10 s).
3. **Decide the < 1 ms reading** (PRD owner): engine service p95 minus the idle floor (met on the
   interim runners) or corrected intended-start p95 (not met by the engine or a bare client
   without a spinning scheduler).
4. **Decide whether 5,000 VUs** can be signed off on the bare client now, or must wait for the
   engine's constant-VUs model (PERF-2).

## Risks

| Risk | Mitigation |
| --- | --- |
| **< 1 ms p95 overhead not met** (1.95–3.40 ms in the PRD scenario) | Scheduler and VU changes above, then re-measure on 8 cores; if it still fails, the PRD owner decides on the target (Needs a human) |
| Numbers come from noisy shared 2-vCPU VMs, with the target on the same host | Re-run on the 8-core machine with a separate target host (P0-22 workflow or runbook); interim 4-vCPU hosted-runner numbers vary with the runner's hardware |
| Linear worker scaling only weakly supported (one run, 2 vCPUs) | Group F/H with 1/2/4/8 workers on 8 cores (`--max-threads 8`) |
| TLS, real payloads and scenario code are not measured | Add HTTPS and JSON-body groups once the `packages/api` engine lands; budget 5–10× per-request cost |
| `packages/api` engine overhead is unknown | Run this suite against the engine once merged; it must stay within ~1.5× raw `node:http` CPU per request |
| Worker-sizing constants (10k req/s, 1,000 in flight, 1,250 sockets) are provisional | Calibrate on 8 cores, including a think-time socket sweep |
| File-descriptor limits (macOS default `ulimit -n` 256) and ephemeral ports | Check limits at start-up and warn with the fix; document `ulimit` |
| Worker threads cost 3–15 % more CPU per request than the main thread (cause unknown) | Investigate on 8 cores; does not change the throughput decision |
| Type stripping is only on by default from Node 22.18; the CI floor is 22.12 | The harness runs only in Vitest (histogram) in CI; the docs say to add `--experimental-strip-types` on older 22.x |

## Needs a human

1. Run the **reference benchmark** on an 8-core generator with the target on a second machine
   (see [Needs a human (P0-22 sign-off)](#needs-a-human-p0-22-sign-off) and the runbook there).
   For worker scaling, also run the suite on an **8-core (or larger) Linux machine**. For a single machine with 16 vCPUs:
   `node benchmarks/load-engine/suite.ts --gen-cpus 0-7 --srv-cpus 8-15 --all-cpus 0-15 --max-threads 8 --out results/<date>-8core.json`.
   Attach `nproc`, the `lscpu` model and `node -v`. Group H then exercises 8 workers on the PRD
   scenarios.
2. Treat **< 1 ms p95 engine overhead as an open risk**: it is not met on this hardware in the PRD
   scenario under either reading (service or corrected time). After the scheduler and VU changes
   land, re-measure on 8 cores. If it is still not met, the PRD owner decides whether to change the
   target or its definition (for example, p95 minus a measured idle floor, or open-model service
   time only).
3. Agree that closed-model latency is documented as prone to coordinated omission, and that
   arrival-rate models are the default for latency thresholds.
