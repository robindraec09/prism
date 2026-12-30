# Design note: Android agent spike (P0-09)

| | |
| --- | --- |
| Task | P0-09 Spike: Android agent; P0-20 single-APK instrumentation (licence); P1-27 snapshot cache, node targets and checks (§10) |
| Requirements | AND-1, AND-2 (also touches AND-3, HYB-1 groundwork, PERF-9 groundwork, PRD "UI speed") |
| Protocol | Implements a subset of protocol 1.0 (`docs/design/protocol.md`). P0-09 made no protocol changes; P0-20 changed the Android start command (§4.3, protocol revision 6) |
| Status | Spike scope built (CI, since P0-19) and **run on Android emulators, API 34 and API 29, in CI (P0-21, §5.1)**. Not yet run on a physical device. §6 lists what was verified offline during the spike; §7 the full procedure, of which §5.1 covers steps 2, 3, 7, 8 (latency part), 11 and 12 |
| Packages | `packages/android-agent` (Kotlin, Gradle), `packages/android` (TypeScript host side) |

## 1. What was built

### 1.1 Agent APK (`packages/android-agent`)

A Gradle (Kotlin DSL) Android project with one module, `agent`:

- **One APK** `io.prismtest.agent` (minSdk 29, targetSdk 37, compileSdk 37; built with AGP 9.5.3 and its built-in Kotlin on Gradle 9.9.4 since P0-19c): no activities, only the `INTERNET` permission (needed to open the loopback socket). It holds all agent code and has no third-party runtime dependencies (Kotlin stdlib only). Since P0-20 there is no separate test APK and no JUnit runner (§9).
- **Entry point** `io.prismtest.agent.PrismInstrumentation`, a plain `android.app.Instrumentation` declared in the APK's own manifest and started exactly as protocol §4.3 specifies (`am instrument -w ... io.prismtest.agent/io.prismtest.agent.PrismInstrumentation`). Its instrumentation thread:
  1. reads `prismToken` (required, ≥ 32 characters), `prismPort` (default 7100, 1..65535) and `prismIdleTimeoutMs` (default 30 min, positive) from the instrumentation arguments (Decision D4; `AgentConfig.kt`, unit-tested). A bad argument ends the run with `PRISM_AGENT_FAILED <reason>` (protocol §4.3 step 5);
  2. (P0-09 also set the UiAutomator `Configurator` timeouts to 0. The agent never used `UiDevice`, so P0-20 dropped the UiAutomator library; protocol §9.1 now requires the `Configurator` calls only from an agent that uses it);
  3. gets `UiAutomation` with `FLAG_DONT_SUPPRESS_ACCESSIBILITY_SERVICES` and adds `FLAG_RETRIEVE_INTERACTIVE_WINDOWS` (required for `getWindows()`, §2.7), `FLAG_REPORT_VIEW_IDS` (fills `testId`) and `FLAG_INCLUDE_NOT_IMPORTANT_VIEWS` (keeps layout nodes, as uncompressed `uiautomator dump` does);
  4. binds `127.0.0.1:<port>` and prints `PRISM_AGENT_READY port=<n> instance=<id> protocol=1.0.0` through `Instrumentation.sendStatus` (stream result). It also writes it to logcat (tag `PrismAgent`). The token is never printed or logged;
  5. serves until the idle timeout, then finishes the instrumentation (`RESULT_OK`, stream result `Prism agent stopped: <reason>`), or until the process is killed (`am force-stop io.prismtest.agent`).

Code structure. Everything above the `DeviceBackend` interface is plain Kotlin with no `android.*` imports, so it runs in JVM unit tests:

| File | Role |
| --- | --- |
| `AgentServer.kt` | HTTP/1.1 server on `java.net.ServerSocket`: keep-alive (`Keep-Alive: timeout=120`), gzip responses, 1 MiB body limit, at most 8 connections, idle shutdown. Applies the §11 checks to the headers **before** reading the body. No exception can escape a server thread (each thread body catches `Throwable` and logs it), because an uncaught exception would kill the instrumentation process. A host that disconnects mid-command only loses its answer. Unauthorised connections get 5 s for their headers, are closed after a 401/403, and the oldest one is evicted when all slots are taken, so other apps cannot lock the host out. Only an authorised connection gets the 120 s keep-alive. `accept()` failures back off up to 1 s |
| `Http.kt` | Request parser and response writer; `Security.hostAllowed` (Host hostname must be `127.0.0.1`, `localhost` or `[::1]`, any port) and `Security.tokenMatches` (constant time, `MessageDigest.isEqual`) |
| `Json.kt` | Minimal JSON reader/writer. Always writes `null` explicitly; depth limit 64 |
| `Protocol.kt` | Version parsing and negotiation (§5.1), `ProtocolError`, instance IDs (8 lower-case base32 characters), timestamps, typed parameter access that answers `invalid-request` naming the parameter (§5.2) |
| `Dispatcher.kt` | Envelope validation, the single-command executor with `busy` and `timeout` handling (§4.2, §6.3), sessions, and the commands |
| `TreeBuilder.kt`, `RoleMapper.kt` | Windows and nodes to the normalised tree (§2): synthetic `screen` and per-window nodes, role mapping (§2.3, §2.4), field sources (§2.5), DIP bounds (§2.6), `visible` and `onScreen` (§2.6.1), `webContent` pruning (§2.8), `raw` (§2.9), password masking, §3.4 text normalisation. Also records every emitted node for the snapshot cache (P1-27) |
| `SnapshotCache.kt` | P1-27: retained snapshots (protocol §7.2): per node its native reference, fingerprint, capture bounds, parent and path |
| `NodeTargets.kt` | P1-27: node targets: lookup (`stale-snapshot`), retargeting (§9.2), re-resolution (`stale-node`) and the one-shot checks of §9.2 in their precedence order (§10 below) |
| `AgentConfig.kt` | Instrumentation arguments (`AgentConfig.parse`) and the ready and failure lines (`AgentLines`); plain Kotlin, unit-tested |
| `PrismInstrumentation.kt` | The entry point (§9.2): lifecycle, `UiAutomation` connection, wiring, ready line |
| `UiAutomationDevice.kt` | The Android boundary: `getWindows()` (default display, sorted by layer), lazy `AccessibilityNodeInfo` adapters, display metrics and rotation, `waitForIdle`, and taps through `injectInputEvent` with its own `MotionEvent`s (§9.1) |

### 1.2 Protocol coverage

| Item | Status |
| --- | --- |
| `GET /version`, `GET /v1/health` | Implemented; answered on server threads, never blocked by the executor |
| `POST /v1/command` envelope | Implemented: `v`/`id`/`cmd`/`params` validation, `timeoutMs` (default 10 s), `timing { startedAt, durationMs }`, HTTP 200 for all protocol errors; 401/403/404/405/413 for transport errors |
| §11 security | Token on every request (401 with an empty body on mismatch); 403 for any `Origin` header and for non-loopback `Host` hostnames; binds 127.0.0.1 only; password values never sent; idle shutdown; no outbound connections |
| `hello` | Implemented: negotiation, `version-mismatch` with both ranges, capabilities `idle.signal`, `idle.noImplicit`, `state.focused`, `device` |
| `device.info` | Implemented (the host fills `serial`) |
| `session.start` / `session.stop` | Implemented without `app` (`app` answers `unsupported`; the host starts the app with adb in the spike). `settings.snapshotRetain` (P1-27, 1..64, default 4). Starting or stopping a session clears the snapshot cache. `session.stop` (and `session.start { replace: true }`) answers at once on the server thread. A command still running cannot be interrupted, but its waiter gets `cancelled` instead of the result (§4.2) |
| `tree.get` | Implemented: `maxDepth`, `maxNodes`, `filter.visibleOnly`, `include.raw` (default true), `webContent` (`prune` default / `include`), `settle`, consistent-snapshot retry (§9.1 guarantee 1, reported in the debug field `captureAttempts`). `filter.visibleOnly` drops an invisible node **with its subtree**. `root`, `since` and `delivery: "artifact"` answer `unsupported` |
| `action.tap` | **Point and node targets** (node targets since P1-27, §10), with optional `settle`, `offset` (node targets) and `checks` (`visible`, `enabled`, `onScreen`, `unobscured`, `stableMs`; node targets). `locator` targets answer `unsupported` until the agent advertises `find.agent` (P1-28). `checks.within` answers `invalid-request` with a node target and `unsupported` with a point target. Element checks do not apply to point targets (§7.1), so the other `checks` are accepted and ignored there. Points outside the screen answer `invalid-request` |
| Other 1.0 commands | Answer `unsupported` (known in 1.0 but not implemented); names outside 1.0 answer `unknown-command` |
| `/v1/events`, `/v1/artifacts` | Not implemented (404) |

### 1.3 Host side (`packages/android`)

- `Adb`: `child_process`-based wrapper (no dependencies) with `devices`, `install -r -t` (one APK since P0-20), `forward tcp:0 tcp:<port>` (adb picks the host port), `forward --remove`, `shell`, `force-stop` and `spawn`. Errors mask registered secrets.
- `buildInstrumentArgs` builds the §4.3 command. It refuses tokens outside the base64url alphabet, because `adb shell` joins arguments into one device shell line.
- `launchAgent`: generates the token (32 random bytes, base64url), installs the agent APK (optional; first a best-effort `adb uninstall io.prismtest.agent.test` removes the P0-09 spike's test APK), force-stops an old agent, starts `am instrument -w` with the `PrismInstrumentation` component, waits for the ready line (30 s default; handles plain and `-r` output; fails at once on `PRISM_AGENT_FAILED`; all output is masked), forwards the port, runs `hello`, checks that the `instanceId` matches the ready line, and fills `device.serial`. `stop()` stops the session, removes the forward and force-stops the agent.
- `AgentClient`: `node:http` with keep-alive and `Accept-Encoding: gzip`, sends `Authorization` and never `Origin`. Transport failures and timeouts (`timeoutMs` + 2 s grace) become `agent-crashed` (§6.3). It records round-trip time, wire bytes, JSON bytes and agent `timing` for each call.
- `spike.ts`: the measurement harness (§5).

The driver interface (P0-03) and the locator engine (P0-04) do not exist yet, so the host side is a launcher plus a client. `tree.ts` has a spike-only `findByTestId` for the find + tap measurement.

## 2. Choices made in the spike

1. **Own HTTP server and JSON code, no NanoHTTPD or Ktor.** The protocol needs a small HTTP/1.1 subset (Content-Length bodies, keep-alive, gzip). About 300 lines cover it, with no licence questions, no extra method-count or start-up cost, and full control of the §11 checks. The WebSocket upgrade for `/v1/events` (phase 1) will add roughly 150 lines (handshake plus text frames). Revisit if that grows.
2. **A `DeviceBackend` seam.** The protocol layer is tested on the JVM with fakes: password masking, roles, IDs, the `busy`/`timeout` rules and the §11 checks, over real sockets. Only `UiAutomationDevice.kt` needs a device.
3. **Read nodes lazily.** Each `A11yNode` getter reads one `AccessibilityNodeInfo` field when the mapper asks for it. The only IPC is `getChild()` (and `getLabeledBy()` when a label link is set) when the node is not in the prefetch cache.
4. **Children sorted by `getDrawingOrder()` (stable).** This follows §2.2 "back to front, then reading order". Equal orders keep the accessibility order.
5. **Fallback roles for unknown classes.** An editable node of an unknown class becomes `textbox`; a checkable plain `View` becomes `switch` (§2.4 row for Compose `Role.Switch`). Classes are matched by simple name, so AndroidX and Material variants map like the platform class.
6. **`expanded`** comes from the node's actions (`collapse` → true, `expand` → false); otherwise the field is omitted (it is optional).
7. **Window classification** (§2.7): `TYPE_INPUT_METHOD` → `keyboard`; application windows of `com.android.systemui`, the permission controller or the package installer → `window` with `raw.windowType: "system"`; an application window that does not cover the screen and sits above another application window → `dialog`; system, split-screen divider and magnification windows → `window` / `system`; accessibility overlays → `window` / `accessibilityOverlay`.
8. **Tap gesture**: down, 50 ms, up (one finger pointer, `TOOL_TYPE_FINGER`, source touchscreen), both injected synchronously (`injectInputEvent(ev, true)`), matching the ~50 ms in the §9.4 budget. The response comes after touch-up (§9.1 guarantee 3).

9. **Change detection for the consistent snapshot** uses each event's own `getEventTime()` (the `uptimeMillis` clock, the same one as the traversal start). An event raised during the traversal but delivered after it still triggers the retry.

## 3. Points for protocol follow-up (no change made)

These do not break 1.0 (consumers ignore unknown `raw` keys, §2.9), but they should be decided and written into `protocol.md`. F1 and F2 were written in by P1-02 (protocol 1.1.0, revision 8):

| # | Point | Proposal |
| --- | --- | --- |
| F1 | The agent adds fields the note does not list: `raw.layer` on window nodes, `raw.webContentPruned: true` on `webview` nodes whose children were pruned, and `captureAttempts` (1 or 2) on `tree.get` results | Add the two `raw` keys to the §2.9 Android row, and either define `captureAttempts` as an optional Snapshot field or move it into `timing` (minor). **Done in P1-02:** both `raw` keys in §2.9; `captureAttempts` is an optional Snapshot field since 1.1 (§2.1), so the agent needs no change |
| F2 | §2.2 says `text` is "normalised as in §3.4". The agent normalises `text` only; `name`, `value` and `hint` are sent as the platform reports them (blank strings become `null`, except an empty editable `value`, which stays `""`) | Confirm that only `text` is normalised on the wire and that matching normalises everything (patch). **Done in P1-02:** §2.2 says so, and the fixture `wire-normalisation.json` checks it |
| F3 | `AndroidJUnitRunner` brings `junit:junit` (EPL 1.0) and the androidx.test runner (Apache 2.0) into the instrumentation APK that Prism would ship. EPL 1.0 is not on the CLAUDE.md list (MIT, BSD, Apache 2.0, ISC). **Decided 2026-11-29: option (b). Done in P0-20 (§9)** | (a) Accept EPL 1.0 for the unmodified, test-only junit binary inside the instrumentation APK, with its licence notice. (b) Replace the runner with a plain `android.app.Instrumentation` subclass in a single APK (no JUnit, faster start). That changes the §4.3 start command and needs a protocol patch first |
| F4 | A command still running when its session stops cannot be interrupted on Android (UiAutomation calls are not cancellable). The executor stays busy until it returns | Implemented as §4.2 says for the waiter: it gets `cancelled`, never the result. Phase 1 may add interruption where a platform call allows it |

## 4. Known gaps (spike scope)

- ~~No snapshot cache, so no `node` targets, `stale-node` or `stale-snapshot` yet (§7.2).~~ Done in P1-27 (§10).
- ~~No `checks` evaluation.~~ Done in P1-27 for `action.tap` (§10); `checks.within` is still open. No `screen.screenshot`, no `element.find`, no events.
- `screen.insets` is not reported (it is optional).
- `AccessibilityNodeInfo` objects are not recycled. `recycle()` is a no-op from API 33, and on 29–32 the GC reclaims them. Measure memory over a long run (§7, step 9).
- One display only (§14 Q6).

## 5. Measurements

### 5.1 Results on emulators in CI (P0-21, 2026-12-22 to 2026-12-29)

**How.** The device procedure is scripted in `packages/android/src/device-check.ts` (README: "Run the device procedure") and runs in the `Android emulator` workflow (`.github/workflows/android-emulator.yml`): standard GitHub-hosted `ubuntu-latest` runners with KVM, `reactivecircus/android-emulator-runner` v2.38.0 (Apache-2.0, pinned by commit), `google_apis` x86_64 system images, `pixel_6` profile (1080x2400, 420 dpi: 411x914 dp at 2.625x), headless with `-gpu swiftshader_indirect`, **animations off** (the action's default). The app under test is Settings. Each latency series is 30 iterations after one warm-up; since `ef1bc35` the three `tree.get` variants are interleaved per iteration.

**Runs.** Every run of the final procedure, both API levels, all steps pass in each. "Job" is the job ID of API 34, then API 29. Job time includes the emulator boot: 4.5–5.5 min (API 34), 3.5–5.5 min (API 29).

| Run | Commit | Jobs (API 34; API 29) | Note |
| --- | --- | --- | --- |
| 50948954160 | `8e64df5` | 157283282817; 157283283285 | `tree.get` series measured on the "Network & internet" page (102 / 115 nodes), not the home; find + tap unaffected |
| 50949892181 | `11533e7` | 157286393741; 157286394311 | |
| 50950967654 | `11533e7` (`workflow_dispatch`) | 157289969664; 157289970754 | |
| 50953487851 | `0962ba4` | 157298516126; 157298515719 | |
| 52473197647 | `ef1bc35` (after the review fixes) | 162329591050; 162329590542 | Last code change; `tree.get` variants interleaved; target reported separately. Source of the "final run" latency table |
| 52474379360 | `9fb24e3` (docs only) | 162333435415; 162333435739 | Same code as `ef1bc35`. Later runs are not listed here; each job summary shows its own target result |

**Pass/fail per step** (both API levels, in every run above; the two logcat rows are separate steps since `ef1bc35`):

| Step | API 34 | API 29 | What is checked |
| --- | --- | --- | --- |
| Install the agent APK | pass | pass | `adb install -r -t agent-debug.apk` (after a best-effort uninstall of `io.prismtest.agent.test`) |
| Instrumentation listed | pass | pass | `pm list instrumentation` shows exactly `instrumentation:io.prismtest.agent/.PrismInstrumentation (target=io.prismtest.agent)` |
| Start without a token | pass | pass | `am instrument -w -r` prints `INSTRUMENTATION_RESULT: stream=PRISM_AGENT_FAILED missing or short instrumentation argument prismToken (need at least 32 characters)` and `INSTRUMENTATION_CODE: 0`, and exits at once |
| Start the plain-Instrumentation agent | pass | pass | `am instrument -w -e prismPort 7100 -e prismToken *** ...PrismInstrumentation`, ready line, `adb forward tcp:0 tcp:7100`, `hello` from the same instance. `Instrumentation.getUiAutomation()` works from the plain `Instrumentation` subclass (§9.2, "to confirm on a device") |
| Token never in logcat, after start | pass | pass | `adb logcat -d` right after the start (logcat buffer raised to 16M first) does not contain the token |
| `hello` fields | pass | pass | `apiLevel` equals `ro.build.version.sdk`, `emulator: true`, protocol 1.0, capabilities `idle.signal idle.noImplicit state.focused` |
| App under test kept running | pass | pass | Same Settings PID before and after the agent started |
| `tree.get` | pass | pass | `screen` root; windows: Settings `application`, SystemUI `system` (status bar; on API 29 also the navigation bar as a separate window); 166 nodes (API 34) and 179–183 nodes (API 29, varies by run) on the Settings home |
| Transport security (§11) | pass | pass | 401 without a token, 403 with `Origin`, 403 with `Host: evil.com`, 200 with the token; the only listening socket on 7100 is 127.0.0.1 |
| A tap | pass | pass | Tap the centre of "Network & internet" (point target); the "Network & internet" page must show "Airplane mode" |
| Find + tap, 30 times | pass | pass | Every counted tap opened the page; no iteration was interrupted. This step does **not** judge speed; the target below does |
| Token never in logcat, end of run | pass | pass | `adb logcat -d` at the end does not contain the token |
| Stop | pass | pass | `session.stop`, forward removed, `force-stop`; `pidof io.prismtest.agent` empty within 5 s (polled every 200 ms) |

**PRD target: native find + tap median < 300 ms on an emulator.** Find + tap is `tree.get` with settle (200/50), the host-side match and `action.tap` on the centre, timed together, 30 times per run.

| Run | API 34 median / p95 | API 29 median / p95 |
| --- | --- | --- |
| 50948954160 | 172.3 / 580.1 | 199.0 / 306.3 |
| 50949892181 | 238.7 / 671.4 | 216.9 / 325.0 |
| 50950967654 | 222.2 / 491.3 | 201.4 / 458.6 |
| 50953487851 | **355.7** / 666.5 | 200.7 / 525.9 |
| 52473197647 (final code) | 263.4 / 607.0 | 169.9 / 461.1 |
| 52474379360 | 139.8 / 474.5 | 158.1 / 366.7 |
| **Target met** | **5 of 6 runs** (medians 140–356) | **6 of 6 runs** (medians 158–217) |

**Verdict: met on API 29; not reliably met on API 34.** On API 34 the median missed the target in 1 of 6 runs (355.7 ms in run 50953487851), and three of the other five were within 80 ms of it (222–263 ms). The p95 is above 300 ms in every run on both API levels (306–671 ms). These are shared 4-vCPU runners without a GPU (`swiftshader_indirect`), so the misses may be the machine rather than the agent, but these runs do not show that. A device run, or an emulator on a quieter machine, has to settle it before the target can be called met.

**How the script reports the target.** Since `ef1bc35` the target is its own result, apart from the steps: a "Target" table in the job summary (`met`, or `MISSED`) and a `::warning::` annotation when missed. **A miss is a warning and does not fail the job**, because on these runners it would make the workflow flaky; `device-check.js --fail-on-target` makes a miss fail the run (for a device or a quiet machine).

**Other latency, final run 52473197647** (ms; median / p95 over 30; `tree.get` variants interleaved):

| Measurement | API 34 | API 29 | Budget (§9.4) |
| --- | --- | --- | --- |
| Agent start-up (`am instrument` to `hello`) | 2,614 | 4,351 | < 30 s (§9.5) |
| `tree.get` default, agent time | 31 / 201 | 26 / 226 | F = 150 for ≤ 1,000 nodes |
| `tree.get` default, round trip | 57 / 470 | 54 / 249 | |
| `tree.get` without `raw`, agent time | 26 / 228 | 25 / 65 | |
| `tree.get` with settle (200/50), agent time | 30 / 92 | 33 / 105 | S = 50 (settle cost) |
| `tree.get` size: nodes; gzip bytes (without `raw`) | 166; 6,436 (4,139) | 181; 6,705 (4,208) | |
| `action.tap`, agent time (includes the 50 ms gesture) | 123 / 239 | 99 / 135 | A = 120 |
| `action.tap`, round trip | 136 / 243 | 113 / 155 | |
| Transport (`tap` round trip − agent time, medians) | 13 | 13 | T = 5 |

**Across runs** (medians only; the run order of the table above):

| Measurement | API 34 | API 29 |
| --- | --- | --- |
| Agent start-up | 2,117; 2,870; 3,682; 4,594; 2,614 | 1,788; 2,178; 3,990; 3,343; 4,351 |
| `action.tap`, agent time | 114; 113; 113; 124; 123 | 115; 110; 130; 108; 99 |
| `tree.get` default, agent time (home screen; not run 50948954160) | 81; 108; 81; 31 | 15; 41; 28; 26 |

**Reading the numbers.**

- **The tails are noise-dominated.** The same series moves 2–4x between runs (`tree.get` default agent median on API 34: 31–108 ms). Treat all of these as upper bounds for a GPU-less shared runner.
- **`action.tap` sits around the A = 120 ms budget** (99–130 ms medians) although the gesture itself is only 50 ms. The other ~50–70 ms is spent in the agent around the gesture: reading the display metrics (`device.screen()`) and the two synchronous `injectInputEvent(ev, true)` calls. How it splits was not measured. Within find + tap, the tap is about half of the median, so it is the first thing to look at for the API 34 misses. Measure the split on a device before changing anything; if the injections dominate, inject the down event without waiting, or cache the display metrics.
- **`tree.get` on API 34 vs API 29**: API 34 was 2–6x slower in the earlier runs, but in the final, interleaved run the two were close (31 vs 26 ms). That gap is not an agent finding yet; the `getRoot(FLAG_PREFETCH_DESCENDANTS_HYBRID)` idea in §8 stays open until device numbers exist.
- Dropping `raw` cuts wire bytes by 36–37%; its effect on agent time is not consistent across runs.
- **The settle cost (S)**, read from the interleaved final run (settle minus default, medians): about 7 ms on API 29 and none on API 34, below the run-to-run noise. Within the S = 50 ms budget as far as these runs can tell; the earlier, non-interleaved runs are not used for this.

**API 29 vs API 34.** The agent behaves the same on API 29 (AND-3): every step passes, the tree has the same shape and roles, the security checks and the stop behave the same. The differences are in the platform, not the agent: API 29 reports the navigation bar as its own SystemUI window, and its Settings home loads suggestion cards after it is drawn (next list).

**What differed from the spike's expectations** (and is now handled or documented):

1. **Plain `am instrument -w` prints no `INSTRUMENTATION_CODE` line.** §7 step 2 expected `INSTRUMENTATION_CODE: 0` from the plain form; only `-r` prints it. With `-r` the code is 0 (`RESULT_CANCELED`) as designed, on both API levels.
2. **`netstat` would show the agent socket as IPv6.** A Java socket bound to 127.0.0.1 on these dual-stack images appears in `/proc/net/tcp6` as `::ffff:127.0.0.1`. That is still loopback only; the script decodes it.
3. **Stopping the agent with `am force-stop` makes `am instrument -w` print `INSTRUMENTATION_RESULT: shortMsg=Process crashed.`** and `INSTRUMENTATION_CODE: 0` (both API levels). Expected for a killed instrumentation, but it reads like a crash; the launcher logs it as instrumentation output only. A future `agent.stop` command (clean `finish`) would avoid it.
4. **Point taps race with late layout changes.** On API 29 the Settings home inserts its suggestion cards (for example "Set up email") after it is drawn and after a settled `tree.get` (settle 200/50). In two early runs a tap computed from the earlier snapshot landed on the card (opening Gmail's account setup) or on the Display row. The idle settle did not catch it because the change came later than the quiet window. This is the case that node targets with re-resolve and `checks` (protocol.md §7.1, §7.2, not yet implemented in the agent, §4) exist for; the script now waits for a layout that has not changed for 1 s before each timed find + tap, which matches the "static element" condition of the measurement. A run on a device should check whether real apps show the same late layout changes; if they do, the phase 0 find + tap numbers above are optimistic for such screens.
5. **The "Network & internet" page uses the same text as its title**, so the home entry alone does not identify the home screen; the script also requires "Airplane mode" to be absent.
6. **System ANR dialogs after boot** (P0-19c, run 52635654521, job 162884685877, API 34). About a minute after `sys.boot_completed`, the emulator showed "Pixel Launcher isn't responding" over Settings, so `tree.get` saw only the dialog and SystemUI, and every later Settings step failed. The launcher is a separate app the agent does not target or instrument. The same API 34 image passed in every earlier run, so this is emulator start-up, not the agent. The script now waits for boot (`sys.boot_completed`, boot animation stopped) and for the home screen to hold input focus steadily before it starts. Once the agent runs, it handles such a dialog only when it is for another package: it reads the package from the focused window (`Application Not Responding: <pkg>`) or the `ANR in` logcat line, taps "Wait", logs the reason, and lists the dialog in the job summary. It allows at most 3 per run, then the run fails. An ANR in Settings or in the agent, or one whose package cannot be identified, fails the run at once, so an ANR the agent causes is never hidden. The checks themselves are unchanged.

**Not covered by CI** (still for the device run in §7): password masking (step 4), the keyboard window (5), rotation (6), memory over 30 minutes and the idle timeout (9), interrupted `tree.get` (10), snapshot retry rate (14), a long `RecyclerView`, a WebView or Compose screen, and the Chromium accessibility cost below. CI also never ran on a physical device.

### 5.2 Method

P0-09 MUST report numbers against §9.4. `node packages/android/dist/spike.js` collects all of them except the Chromium cost, which needs the manual procedure below; `node packages/android/dist/device-check.js` collects the subset in §5.1 with pass/fail per step. Run on a quiet screen, 30 iterations after one warm-up.

| Measurement | How | Report |
| --- | --- | --- |
| Agent start | `startupMs`: measured inside `launchAgent` from spawning `am instrument` to the `hello` answer, without installs (`launchWithInstallMs` includes them) | Value; target < 30 s (§9.5), expect 1–3 s |
| `tree.get` size | `treeGet.*.nodeCount`, `jsonBytes`, `wireBytes` (gzip) for: default, `include.raw: false`, `webContent: "include"` | Median per variant on (a) Settings home, (b) a long `RecyclerView` (Settings → Apps → See all apps), (c) a WebView page, (d) a Compose screen if available |
| `tree.get` time | `agentMs` (agent `timing.durationMs`) and `roundTripMs` (host) | Median and p95. Compare with the full-traversal budget F = 150 ms for ≤ 1,000 nodes (§9.4) |
| Settle cost | `treeGet.settle50` minus `treeGet.default` on a quiet screen | Median; budget S = 50 ms |
| Snapshot retry rate | Share of `tree.get` results with `captureAttempts: 2` (in `tree.json` and in a short script over repeated calls), on a quiet screen and on a screen with a spinner | Percentage per screen |
| Tap latency | `--tap x,y` → `tap.agentMs` (includes the 50 ms gesture) and `tap.roundTripMs` | Median, p95; budget A = 120 ms (without re-resolve and checks, so it should come in well below) |
| Transport | `roundTripMs − agentMs` on `tap` | Median; budget T = 5 ms |
| Phase 0 find + tap | `--find-tap <testId>`: `tree.get` with settle, host-side match, tap the centre | Median and p95 of `findTap.totalMs` against the PRD target (median < 300 ms). Phase 0 has no formal budget (§9.4), but this is the number that tells whether the phase 1 one-round-trip path is needed early |
| Chromium accessibility cost (§2.8) | Manual, below | Frame-time and script-time deltas |

**Chromium accessibility cost.** Chromium builds its renderer accessibility tree while an accessibility client is active. The question is how much the agent's `UiAutomation` connection slows WebView pages.

1. Use a WebView app that loads a heavy page and calls `WebView.setWebContentsDebuggingEnabled(true)`, for example a minimal app that loads a long, script-heavy page.
2. **Is accessibility on at all?** With the agent running, `tree.get { webContent: "include" }` must show nodes under the `webview` node with `webContent: true`. If it shows none, the renderer tree is off and the cost is near zero; record that. Also run `adb shell dumpsys accessibility` with and without the agent.
3. **Frame time.** For each condition (A) agent stopped, (B) agent running and idle (`spike.js --hold-seconds 120`), (C) agent running with `tree.get { webContent: "include" }` every second (`--hold-seconds 120 --hold-tree-every-ms 1000`): run `adb shell dumpsys gfxinfo <pkg> reset`, scroll the page 20 times with `adb shell input swipe 500 1500 500 500 300`, then record the janky-frame percentage and the 50th/90th/99th frame-time percentiles from `adb shell dumpsys gfxinfo <pkg>`.
4. **Script time.** Attach DevTools (`adb forward tcp:9222 localabstract:webview_devtools_remote_<pid>`, find the target at `http://127.0.0.1:9222/json`). Time a DOM benchmark that inserts and then removes 10,000 nodes with `performance.now()`, 5 runs per condition A/B/C.
5. Report the deltas B−A and C−A. If B−A is above 10%, open a follow-up to study mitigations, for example connecting `UiAutomation` only while a command runs. That is not possible with an instrumentation-held connection today, so it would need a design change.

## 6. What was verified, and how

| Check | Result | Method |
| --- | --- | --- |
| Pure Kotlin agent code compiles | Yes | Kotlin 2.0.21 compiler embedded in the local Gradle 8.14.3 distribution (same Kotlin version as the build), JVM target 17 |
| Agent JVM unit tests (47) | All pass | Compiled with the same compiler and run by a minimal JUnit-compatible runner written for this check (real JUnit could not be downloaded). Gradle must re-run them with real JUnit: `./gradlew :agent:testDebugUnitTest` |
| P0-09: Android-facing Kotlin (`UiAutomationDevice.kt`, `PrismAgentEntry.kt`, removed in P0-20) compiles | Yes, **against hand-written stubs** of the Android and androidx.test classes it uses, written from the documented API. This catches Kotlin errors and inconsistencies, **not** wrong signatures or API levels. The real `android.jar`, AGP and Android Lint have not seen this code |
| Agent output matches the protocol schema | Yes | `hello`, `session.start`, `tree.get` (login screen; and a screen with a WebView, a list, a slider and a keyboard window), `action.tap`, an error response, `/version` and `/v1/health` produced by the real `Dispatcher` validated against `protocol.schema.json` (Draft 2020-12, Python `jsonschema`) |
| TypeScript typecheck | Clean | `tsc` 7.0 (the project pins ^5.6; no TS 7-only features used) with the repo's strict base config |
| TypeScript tests (33) | All pass | Run through a minimal Vitest-compatible shim (Vitest could not be installed). CI runs them with real Vitest |
| Prettier | Clean | `prettier --check .` (3.8) |
| ESLint | **Not run** | `typescript-eslint` is not installed in this environment; CI runs it |
| Gradle build, Android Lint, APK install, on-device behaviour, all timings | **Not verified** | No Android SDK, emulator or network |
| P0-20: pure Kotlin agent code and JVM tests (54, including `AgentConfigTest`) | All pass | Kotlin 2.0.21 compiler from the local Gradle 8.14.3 distribution with `-Werror`, run with the **real** JUnit 4.13.2 from the same distribution. CI's `testDebugUnitTest` is still the real check |
| P0-20: `PrismInstrumentation.kt` compiles | Yes, **against hand-written stubs** | Stubs of `Instrumentation`, `Activity`, `UiAutomation`, `Bundle`, `Log` and `Context`, compiled with `-Werror`. Real `android.jar`, AGP, the manifest merger and Lint: CI only |
| P0-20: TypeScript (`packages/android`) | Clean; 41 tests pass | tsc 7.0 typecheck, tests through the Vitest stand-in, Prettier, ESLint core rules on the emitted JS (`typescript-eslint` not installed; CI runs the real config) |

The TypeScript fixtures in `packages/android/src/fixtures` are real `Dispatcher` output from the JVM run above, not device recordings.

## 7. What the human run must confirm

Steps (details and commands in `packages/android/README.md`):

1. `cd packages/android-agent && ./gradlew :agent:testDebugUnitTest :agent:lintDebug :agent:assembleDebug`. Expect: the build succeeds, the unit tests pass and Lint reports no `NewApi` errors (CI runs the same tasks since P0-19). There is no `assembleDebugAndroidTest` any more (P0-20).
2. Boot an emulator with API 34 (main) and one with API 29 (minimum, AND-3). On a device that ran the P0-09 spike, remove the old test APK first: `adb uninstall io.prismtest.agent.test`.
   **Single-APK checks (P0-20):** after `adb install -r -t agent-debug.apk`, `adb shell pm list instrumentation` lists `instrumentation:io.prismtest.agent/.PrismInstrumentation (target=io.prismtest.agent)`. Start the agent by hand without a token (`adb shell am instrument -w -r io.prismtest.agent/io.prismtest.agent.PrismInstrumentation`): it must print `PRISM_AGENT_FAILED missing or short instrumentation argument prismToken ...` and `INSTRUMENTATION_CODE: 0`, and exit at once (without `-r`, `am` prints no code line; §5.1). With an app under test in the foreground, start the agent: the app must keep running (same PID in `adb shell pidof <pkg>` before and after), because the instrumentation targets the agent's own package.
3. Run `packages/android/scripts/run-spike.sh --iterations 30` with Settings open. Expect: the ready line appears, `hello` returns `apiLevel` and `emulator: true`, and `tree.json` shows `screen` → windows (status bar and navigation bar as `system`, Settings as `application`) → views with sensible roles and `testId`s.
4. Open a password field (for example Settings → Network → add Wi-Fi network → password). Run `tree.get` and confirm `value` and `text` are `null` and the typed characters appear nowhere in the JSON.
5. Show the keyboard (focus a text field). Confirm a `keyboard` window node.
6. Rotate the emulator to landscape. Confirm `screen.rotation` is 90 or 270, `width > height`, and a `--tap` at the centre of a visible button hits it. This checks the rotation sign in §2.1 and the DIP-to-pixel conversion in rotated mode.
7. Security: `curl` without the token gets 401; with `-H 'Origin: http://x'` gets 403; with `-H 'Host: evil.com'` gets 403. From the device, `adb shell netstat -tln` (or `ss -tln`) shows `127.0.0.1:7100` (or `::ffff:127.0.0.1:7100` under `tcp6`), not `0.0.0.0` or `::`.
8. Copy the measurements from `p0-09-results.json` into §5 of this note (or a results table in the PR), plus `--find-tap` on a static element and the Chromium procedure.
9. Leave the agent running for 30 minutes with `tree.get` every 2 s (`--hold-seconds 1800 --hold-tree-every-ms 2000`) and record the agent process memory (`adb shell dumpsys meminfo io.prismtest.agent`) at the start and end. Separately, start the agent by hand (README) with `-e prismIdleTimeoutMs 60000`, send one request, and confirm the instrumentation exits about a minute later, printing `Prism agent stopped: no request for 60000 ms` and `INSTRUMENTATION_CODE: -1`, and that the agent process is gone (`adb shell pidof io.prismtest.agent` prints nothing).
10. **Robustness:** start a long `tree.get` (a big screen, with `webContent: "include"`) with curl and press Ctrl-C before it answers; repeat 5 times. The agent must keep running (`/v1/health` answers, `PRISM_AGENT_READY` is not printed again, no crash in `adb logcat -d | grep -i -A5 FATAL`).
11. **Token never on the device log:** `adb logcat -d | grep -F "$TOKEN"` prints nothing (the host's own output is masked too).
12. **API 29:** repeat steps 3–7 on an API 29 emulator (AND-3).
13. **Wrapper integrity:** compare `sha256sum packages/android-agent/gradle/wrapper/gradle-wrapper.jar` (`7d3a4ac4de1c32b59bc6a4eb8ecb8e612ccd0cf1ae1e99f66902da64df296172` when generated) with https://services.gradle.org/distributions/gradle-8.14.3-wrapper.jar.sha256 (CI's `validate-wrappers` checks the jar on every run). Done in P0-19a: `gradle-wrapper.properties` now pins `distributionSha256Sum` to the official binary-only checksum of `gradle-8.14.3-bin.zip` from https://gradle.org/release-checksums/, so the wrapper refuses a distribution that does not match. P0-19c moved the pin to `gradle-9.9.4-bin.zip` with its official checksum `b2e9488498a2495d12f499d55c9a16fc48b1961ef051d384e13276e333de9f9b` (the `checksum` of 9.9.4 in https://services.gradle.org/versions/current); CI downloaded the distribution and the wrapper verified it. The wrapper jar is still the 8.14.3 one above: any official wrapper jar runs any distribution, and `validate-wrappers` accepts it.
14. **Snapshot retry rate:** record the `captureAttempts: 2` share on a quiet screen and on a spinner screen (§5).
15. ~~Decide F3 (EPL 1.0 in the instrumentation APK).~~ Decided 2026-11-29, done in P0-20 (§9).

## 8. Open questions and unknowns

- **Prefetch cost.** On API 29–32 each cache miss in `getChild()` prefetches up to about 50 descendants per IPC. Large trees (2,000+ nodes) may miss the §9.4 traversal budget. API 33+ offers `getRoot(FLAG_PREFETCH_DESCENDANTS_HYBRID)` with larger batches. Try it if the API 34 numbers are over budget.
- **`FLAG_INCLUDE_NOT_IMPORTANT_VIEWS`** roughly doubles node counts on view-based screens, but locators and healing need the layout nodes. Compare node counts and time with and without it in step 3, and decide in phase 1.
- **Consistent-snapshot retry**: any content-change event raised during traversal (by its event time) triggers one retry; `captureAttempts` shows when. A screen with a constant animation (a spinner) will always retry once and report `idle.settled: false`, doubling `tree.get` time. Measure on such a screen. If it is costly, ignore events from nodes outside the captured windows or limit the retry to structural changes.
- **Whether `UiAutomation` turns on Chromium's accessibility tree at all**: §5, step 2.

## 9. Licences and the single-APK entry point (P0-20)

### 9.1 Decision

F3 (§3) was decided on 2026-11-29: replace `AndroidJUnitRunner`, which pulls `junit:junit` (EPL 1.0) into the APK that Prism ships, with a plain `android.app.Instrumentation` subclass in one APK. Protocol §4.3 was patched first (revision 6): the start command is now `am instrument -w -e prismPort <port> -e prismToken <token> io.prismtest.agent/io.prismtest.agent.PrismInstrumentation`.

### 9.2 Design

- **Target package: the agent itself** (`android:targetPackage="${applicationId}"`, that is `io.prismtest.agent`). `UiAutomation` is a system-wide accessibility connection, so the agent sees and drives every window whatever the target is. Targeting the app under test instead would load the agent into that app's process: it would need the app's signing key, every agent start or `force-stop` would restart the app, and an app crash would take the agent down with it.
- **UiAutomation access.** `am instrument` hands the process a `UiAutomationConnection`, and `Instrumentation.getUiAutomation(flags)` (API 24+) wraps it. That is base-class behaviour, so a plain subclass gets the same connection `AndroidJUnitRunner` got (the runner extends `Instrumentation` and does not replace this). It returns `null` only when the instrumentation was started some other way (`Context.startInstrumentation`); the agent then fails with `PRISM_AGENT_FAILED`. The flags stay `FLAG_DONT_SUPPRESS_ACCESSIBILITY_SERVICES`; `UiAutomationDevice` adds the service-info flags as before. **To confirm on a device (P0-21).**
- **Threads.** `onCreate(arguments)` runs on the main thread while the process is being bound, so it must return quickly: it stores the arguments and calls `start()`, which runs `onStart()` on a new instrumentation thread (`AndroidJUnitRunner` does the same). `onStart()` must block for as long as the agent serves, because the instrumentation ends when it calls `finish()`, and `am instrument -w` waits exactly that long. `UiAutomation` does not need the main thread: since API 26 it delivers its callbacks and events on its own `HandlerThread`.
- **Lifecycle.** `onStart()` first runs the start-up part: it parses the arguments, connects `UiAutomation`, binds `127.0.0.1:<port>` and prints the ready line with `sendStatus` (stream result). Only a failure in that part ends with `finish(RESULT_CANCELED)` and the stream result `PRISM_AGENT_FAILED <reason>`: one line, at most 300 characters, with the token masked out, and the server stopped if it was already bound. After the ready line, `onStart()` blocks until the server stops, and every ending, including an unexpected error (reported by class name only), is `finish(RESULT_OK)` with `Prism agent stopped: <reason>`. `finish` disconnects `UiAutomation`, `am instrument -w` returns and the system kills the process. `onDestroy()` stops the server. The host stops the agent with `am force-stop io.prismtest.agent`, as before.

### 9.3 What ships, and its licences

The agent module declares no `implementation` dependencies. Its runtime classpath (`./gradlew :agent:dependencies --configuration debugRuntimeClasspath`, worked out from the build files; CI prints the real one; the first real CI run on PR #28 confirmed it) is:

| Artifact | Licence | Why it is there |
| --- | --- | --- |
| `org.jetbrains.kotlin:kotlin-stdlib:2.2.10` | Apache 2.0 | Added by AGP's built-in Kotlin (since P0-19c; 2.0.21 from the Kotlin Android plugin before) |
| `org.jetbrains:annotations:13.0` | Apache 2.0 | Dependency of `kotlin-stdlib` |

Removed in P0-20: `androidx.test:runner` and `androidx.test.ext:junit` (both Apache 2.0; through them came `junit:junit`, EPL 1.0, and `org.hamcrest:hamcrest-core`, BSD-3), `androidx.test.uiautomator:uiautomator` (Apache 2.0; used only for `Configurator`, which had no effect because the agent does not use `UiDevice`), the `androidTest` source set with `PrismAgentEntry`, `testInstrumentationRunner` and `testApplicationId`.

**JVM unit tests keep JUnit 4** (`testImplementation("junit:junit:4.13.2")`, EPL 1.0, with `hamcrest-core`, BSD-3). `testImplementation` is only on the unit-test classpath that `testDebugUnitTest` uses on the build machine. It is never packaged into the APK, so no EPL code ships. The CI job checks this with an **allowlist**: it reduces every `debugRuntimeClasspath` line to `group:artifact` and fails on anything other than `org.jetbrains.kotlin:kotlin-stdlib` and `org.jetbrains:annotations` (a `project` dependency fails too), and fails if Gradle fails. It then scans the built APK's dex for `Lorg/junit/`, `Lorg/hamcrest/` and `Landroidx/test/`, which also catches classes from file jars that have no coordinate, after checking that the dex holds `PrismInstrumentation`, so an unreadable dex cannot pass silently.

## 10. Snapshot cache, node targets and checks (P1-27)

Requirements AND-2 and CORE-5; protocol §7.1, §7.2 and §9.2. No protocol change: everything here is in 1.0, and node targets are not gated by a capability.

### 10.1 What the agent keeps

Every `tree.get` stores its snapshot in the cache (`SnapshotCache.kt`), keeping the last `snapshotRetain` (default 4, set by `session.start { settings: { snapshotRetain } }`). For each emitted node it keeps the `AccessibilityNodeInfo` adapter, the fingerprint of §7.2 (`role`, `testId`, `nativeType`, `text`, `name`), the bounds at capture, the parent's role (the role mapper's context rules need it), whether the node was clickable, its parent and its child-index path. Synthetic nodes keep the window ID (window nodes) or nothing (the screen). From P1-28, `element.find` results will be cached the same way.

### 10.2 Re-resolution

An action with `target: { node: { snapshotId, nodeId } }`:

1. **Lookup.** A malformed `snapshotId` or a `nodeId` that the snapshot does not have is `invalid-request` (a host bug). A snapshot of another `instanceId`, or one no longer in the cache (evicted, or from an ended session), is `stale-snapshot` (`details.retained` lists the cached IDs). `session.stop` and `session.start { replace: true }` clear the cache on the server thread and bump its generation; a `tree.get` that was still running when that happened reads the generation before it captures, and its snapshot is not cached, so it can't take one of the new session's `snapshotRetain` slots.
2. **Retargeting** (§9.2) on the cached tree: a node whose role is `text`, `image`, `generic` or `heading` and that was not clickable itself is replaced, for the checks, by its nearest ancestor whose role is a control or that was clickable. The tap point stays on the original node. `actedOn` reports the ancestor.
3. **Re-resolution** (§7.2) of the original node and, if different, the retargeted one: `refresh()` false, or the node's window no longer among `getWindows()`, is `stale-node` with `details.actual: null`; a recomputed fingerprint that differs is `stale-node` with `details.expected` and `actual`, and the message names the first field that changed. The window rule (a node whose window has gone is `stale-node`, even when `refresh()` succeeds) is written into protocol.md §7.2 as a clarification by P1-02 (#116); this note does not restate it as Android-only. A view of an activity that went to the back stack can still refresh, but a tap at its old place would hit whatever is drawn there now.
4. **Result.** A passing tap returns `at`, `durationMs`, `match` and, when retargeting chose an ancestor, `actedOn` (§7.1). `match` is the node the target named as the snapshot holds it, in the `Match` shape of protocol §10.1: the node without `children` and with `childCount`, its `path`, `siblingCount`, and `ancestors` from the root. The cache keeps the maps `tree.get` emitted, so nothing is copied for it.

### 10.3 Checks

Evaluated once, in the precedence order of §9.2, only for the checks the request sets:

| Check | Reason(s) | Android test |
| --- | --- | --- |
| `onScreen` | `off-screen` | The nearest scrollable ancestor (live `getParent()` chain) does not contain the node's bounds, or the node is not visible to the user inside such an ancestor (scrolled out of a `ScrollView`); or the node's bounds do not intersect the screen |
| `visible` | `not-visible`, `zero-size` | `isVisibleToUser()`; empty bounds |
| `enabled` | `disabled` | The node and every live ancestor are enabled; the message names a disabled ancestor |
| `unobscured` | `keyboard-covering` | The action point P lies in an input-method window drawn above the node's window |
| `unobscured` | `system-alert`, `obscured` | The topmost window at P (by layer; magnification overlays skipped) is not the node's window. `system-alert` when it is an application window of SystemUI, the permission controller or the package installer; `obscured` otherwise (another app, the status or navigation bar), naming the window |
| `unobscured` | `obscured` | In the node's window, the last-drawn visible clickable or focusable node containing P (children walked by `getDrawingOrder()`, only into nodes that contain P) is not the node, its descendant or its ancestor; the message names it |
| `stableMs` | `unstable` | Bounds of the original and the retargeted node sampled `stableMs` apart (at most 5,000 ms, else `invalid-request`). Sampled before the other checks, so they judge the latest state, but reported last. Skipped when the action's `settle` reached `settled: true` (§7.1). A node that disappears during the wait is `stale-node` |

Every `not-interactable` error is retryable and carries `details.reason`, `snapshotId`, `nodeId` (the node the checks ran on) and its current `bounds`; the window and node reasons also carry `details.point` and the `window` or the covering node (`by`).

**The action point** is `offset` from the original node's top-left, or the centre of its on-screen part. If there is no such point on the screen, the agent answers `not-interactable` / `off-screen` even when no check was asked for, because there is nowhere to tap.

### 10.4 Choices to confirm

1. **A clickable node is never retargeted**, even when its role is `generic`: §9.2 defines "actionable" for ancestors as a control role or `raw.clickable`, and the agent applies the same definition to the node itself. This rule is written into protocol.md §9.2 by P1-02 (#116), so it holds for every agent, not only this one. The web driver retargets by role only (it has no `clickable`).
2. **`system-alert` vs `obscured`** for system windows (above): status and navigation bars are `obscured`, dialogs of system packages are `system-alert`.
3. **Limits**: `snapshotRetain` at most 64 and `stableMs` at most 5,000 ms; larger values are `invalid-request` naming the parameter.

### 10.5 Tests

- JVM: `SnapshotCacheTest` (retention, eviction, paths and fingerprints recorded by `TreeBuilder`), `NodeTargetsTest` (taps, retargeting, every staleness case, each check and the precedence order), and `ChecksFixturesTest`, which replays the recorded exchanges in `packages/android/src/fixtures/checks/` against the real `Dispatcher`. The host runs the same files in `checks-fixtures.test.ts`.
- Emulator (`device-check.ts`, step "node target: tap with checks, then stale-node after the screen changes"): taps the Settings "Network & internet" entry by node target with every check, waits for the page, taps the same reference again and expects `stale-node`, then expects `stale-snapshot` after a new session.
- Emulator latency (`device-check.ts`, step "latency: find + node-target tap with all checks"): the same series as the point find + tap of §5.1 (`tree.get` with settle 200/50, host-side match), but the tap is a node target with every check, `stableMs: 0` after a settled snapshot and 50 ms otherwise (`nodeTapChecks`, protocol §9.3). It reports the find + tap median and p95 against the PRD target, and the agent time of `action.tap` with the checks (protocol §9.4 budgets about 120 ms for the action). Results are in §10.6.

### 10.6 Node-target tap latency on emulators

CI run 52776541822 (commit `3482f6e`), 30 iterations per series on the Settings home, Google APIs x86_64 emulators on GitHub's Linux runners. All values in ms. "Agent" is the agent's own time for `action.tap` (protocol `timing.durationMs`), which includes the tap gesture itself; "find + tap" is the host-side total from `tree.get` with settle to the tap result.

| Series | API 34 median | API 34 p95 | API 29 median | API 29 p95 |
| --- | --- | --- | --- | --- |
| Point tap: agent | 104.9 | 140.1 | 91.1 | 131.2 |
| Node-target tap with all checks: agent | 123.9 | 270.3 | 106.6 | 217.1 |
| Node-target tap with all checks: round trip | 130.1 | 343.8 | 116.6 | 224.6 |
| Find + point tap (PRD target: median < 300) | 131.8 | 166.5 | 110.3 | 153.2 |
| Find + node-target tap with all checks (PRD target: median < 300) | 175 | 710.5 | 172 | 465.2 |

Every snapshot settled, so every node-target tap ran with `stableMs: 0` (no stability sleep). The checks (re-resolution, the live ancestor walks and `topmostInteractiveAt`) add about 15–20 ms to the agent's median over a point tap, and the node-target median is close to protocol §9.4's budget of about 120 ms for the action. Both medians meet the PRD target on both API levels. The p95s are much wider than for point taps (worst single samples 900 ms on API 34 and 810 ms on API 29). The cause is not yet known: the shared CI emulators are noisy, and the point series ran on the same emulators right after. P1-28 (`element.find` on the agent) and the auto-wait work should measure it again and look at the tail before auto-wait depends on it.
