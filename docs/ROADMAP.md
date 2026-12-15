# Prism roadmap

Living task list. The `project-manager` agent keeps it current; humans approve changes to phases and gates. Requirement IDs refer to `docs/PRD.md`.

Status values: `todo` · `in-progress` · `review` · `blocked` · `done`

## Phases

| Phase | Focus | Estimate (2 part-time maintainers) | Gate to leave the phase |
| --- | --- | --- | --- |
| 0 | Foundations: core, driver interface, Chromium, runner, spikes | ~1 year | **Go / no-go:** spikes prove the iOS runner, cloud-farm approach and load-engine throughput are feasible |
| 1 | Web, Android, API | ~1.5 years | **Alpha:** reference suite green on web, Android and API |
| 2 | iOS + smart features (healing, visual, BDD) | ~1.5 years | **Beta:** one spec passes on web, Android and iOS |
| 3 | Performance + v1.0 (load engine, metrics, cloud farms, docs) | ~2 years | **v1.0:** all P0 requirements done, success metrics met |

Estimates assume no AI-agent speed-up; re-estimate at the end of phase 0.

## Phase 0 tasks

| ID | Task | Requirements | Agent | Depends on | Status |
| --- | --- | --- | --- | --- | --- |
| P0-01 | Monorepo tooling: pnpm workspaces, TypeScript strict, ESLint, Prettier, Vitest, CI on Linux/macOS/Windows | — | core-engineer | — | done |
| P0-01a | Commit `pnpm-lock.yaml` and switch CI to `pnpm install --frozen-lockfile` with pnpm caching. **Needs a human** (package installs are blocked in the agents' environment) | — | human | P0-01 | done |
| P0-02 | Design note: normalised UI tree and versioned host↔agent JSON protocol (`docs/design/protocol.md`) | CORE-2, AND-2, IOS-1 | core-engineer | — | done |
| P0-02a | Protocol follow-ups from final review: iOS hit test at the tap point (not `isHittable`); clickable/focusable filter in the Android `within` rule; let `checks.within` take a locator or define the refresh rule; settle before reading in-page rects; define swipe/scroll `direction` (finger vs content); add a normative capability list (incl. `locator.native.nspredicate`/`classchain`); resolve the §7.1 table vs schema conflict on `offset` for longPress/clear/setValue | CORE-5, HYB-2 | core-engineer | P0-02 | done |
| P0-03 | Driver interface types in `@prismtest/core` (session, find, actions, screenshot, tree) | CORE-1 | core-engineer | P0-01, P0-02 | done |
| P0-02b | Write the protocol decisions approved on 2026-11-30 into `docs/design/protocol.md` and `driver-interface.md`: locator rules L3 (innermost rule inside `and`/`or`, per-intersection text→name fallback) and L4 (no match → empty result on the host API; wire unchanged) from `locator-engine.md` P1–P3, with shared fixtures; web drivers MUST implement `find` for css and web xpath; new error code `navigation-failed` and `not-interactable` reason `not-editable` (schema, §6, core `errors.ts`) | CORE-2, CORE-3, WEB-1 | core-engineer | P0-04 | done |
| P0-04 | Locator engine v0: `by.role`, `by.text`, `by.testId`, `by.css`, platform overrides, on the normalised tree | CORE-2, CORE-3 | core-engineer | P0-03 | done |
| P0-05 | Auto-wait (visible, stable, enabled, unobscured) and retrying `expect` v0. Phase 0 cannot act on `off-screen` (scrollIntoView is phase 1): retry until timeout and say so in the error | CORE-5, CORE-6 | core-engineer | P0-03 | done |
| P0-06 | Chromium driver over CDP: launch, navigate, find, click, type, screenshot, headless | WEB-1 | web-driver-engineer | P0-03 | done |
| P0-06a | Chromium driver: switch the interim error codes to `navigation-failed` (network navigation errors) and `not-editable` (typing into a non-field) once P0-02b lands | WEB-1 | web-driver-engineer | P0-06, P0-02b | done |
| P0-06b | Chromium `find`/`tree` speed on large pages: avoid or cache `Accessibility.getFullAXTree` and the full snapshot for css/testId finds (find+tap is 48–58 ms on a 406-node page vs the < 50 ms PRD target; ~500 ms on an 8,000-node page) | WEB-1 | web-driver-engineer | P0-06 | done |
| P0-06c | Chromium `tree()` speed on large pages (~1.6 s on 8,000 nodes; role/text locators resolve on `tree()`): evaluate `Accessibility.queryAXTree` for role/name (needs core-engineer agreement, protocol §3.2); incremental closed-shadow-root cache so testId find on large pages drops from ~120 ms; `content-visibility: auto` text-only edge case. PR #33 delivers the faster `tree()`, the skipped-content fix and a `queryAXTree` proposal; it proposes moving the closed-root cache to P0-06d | WEB-1 | web-driver-engineer | P0-06b | done |
| P0-06d | Chromium incremental closed-shadow-root cache so testId find on large pages drops from ~90–110 ms (design and soundness requirements in PR #33). **Split proposed in PR #33, awaiting human approval** | WEB-1 | web-driver-engineer | P0-06c | todo (approved 2026-12-15) |
| P0-07 | Runner skeleton: `test()`, fixtures, hooks, retries, parallel workers; HTML + JUnit reporters. Split into P0-07a/P0-07b proposed in PR #31 | RUN-1, RUN-3 | core-engineer | P0-01 | done |
| P0-07a | Runner skeleton (`test()`, hooks, fixtures, retries, workers, sharding, reporter API, secret masking) + `@prismtest/reporter-junit` (PR #31, merged) | RUN-1, RUN-3 | core-engineer | P0-01 | done |
| P0-07b | HTML reporter on the P0-07a reporter API (PR #38, merged) | RUN-3 | core-engineer | P0-07a | done |
| P0-08 | CLI skeleton: `prism test`, `prism doctor` | EMU-5 | core-engineer | P0-07 | done |
| P0-09 | Spike: Android agent — instrumentation APK that dumps the UI tree and taps by coordinates over ADB | AND-1, AND-2 | android-engineer | P0-02 | done |
| P0-10 | Spike: iOS runner — start from an open-source XCTest agent, run on a simulator, dump tree and tap; verify the snapshot z-order assumptions of the provisional iOS hit test (`protocol.md` §9.2: navigation/tab bars incl. translucent ones, modal sheets, `accessibilityElements` reordering). **Needs a human with macOS + Xcode** | IOS-1, IOS-2 | ios-engineer | P0-02 | todo |
| P0-11 | Spike: cloud farms — document which providers allow custom on-device agents and which need the Appium/WebDriver adapter (`docs/design/cloud-farms.md`) | CLD-1 | project-manager | — | done |
| P0-12 | Spike: load-engine benchmark — Node HTTP client + worker threads against the 5,000 req/s target; write results to `docs/design/load-engine.md` | PERF-5 | perf-engineer | P0-01 | done |
| P0-13 | HTTP engine v0: shared request pipeline (methods, headers, JSON bodies, timeouts, metrics hooks) | API-1 | api-engineer | P0-01 | done |
| P0-14 | Docs site skeleton for prism.dev with quick-start placeholders | — | docs-writer | P0-01 | done |
| P0-15 | Contributor guide, code of conduct, issue and PR templates polished | — | docs-writer | — | done |
| P0-16 | CommonJS build alongside ESM for published packages (`require` export condition). Blocks the first npm publish | PRD runtime | core-engineer | P0-01 | done |
| P0-17 | Enforce ≥ 85% unit-test coverage on `core` in CI | PRD quality | core-engineer | P0-01 | done |
| P0-18 | User-facing `launch()` from config and a driver registry (CORE-1 entry point) | CORE-1, RUN-6 | core-engineer | P0-03, P0-04, P0-05 | done |
| P0-18a | `app` fixture end-to-end cleanup check (`packages/prismtest/src/cli.test.ts`) probes the browser PID with `process.kill(pid, 0)`, which can misreport after PID reuse on Windows (PR #61's Windows failure) and ignores child processes: assert that `browserProcess.exited` has settled (added in P0-27e) and/or the kill outcome is cleared | RUN-1, WEB-1 | core-engineer | P0-18, P0-27e | todo (approved 2026-12-15) |
| P0-19 | CI job for the Gradle project (`testDebugUnitTest`, `lintDebug`, assemble) and Gradle wrapper validation + `distributionSha256Sum` | AND-1 | android-engineer | P0-09 | done |
| P0-19a | Add the official `distributionSha256Sum` for `gradle-8.14.3-bin.zip` (gradle.org/release-checksums) and make `android-agent (gradle)` a required check. **Needs a human** | AND-1 | human | P0-19 | todo |
| P0-19b | Android agent lint warnings from the first real CI run: `SwitchIntDef` (UiAutomationDevice.kt:44), `DataExtractionRules`/`MissingApplicationIcon` (manifest); then `warningsAsErrors`. Dependency/targetSdk bumps after P0-20/P0-21; Gradle 9 deprecation (`kotlinOptions` → `compilerOptions`) | AND-1 | android-engineer | P0-19 | done |
| P0-19c | Android agent: raise `targetSdk` and upgrade AGP (clears the remaining AGP deprecations), then remove the `OldTargetApi` lint suppression added in P0-19b. Bump `uiautomator`-era leftovers if any | AND-1 | android-engineer | P0-19b, P0-21 | todo |
| P0-20 | Android agent licence (decided 2026-11-29): replace AndroidJUnitRunner (pulls EPL-1.0 junit) with a plain `Instrumentation` subclass in one APK. First patch protocol §4.3 (start command), then the agent and launcher | AND-1 | android-engineer | P0-09 | done |
| P0-21 | Run the P0-09 device procedure on an emulator (API 34 and 29) and record results in `docs/design/android-agent.md` §5. **Needs a human** | AND-1, AND-2, AND-3 | human | P0-09 | todo |
| P0-22 | Re-run the load benchmark on an 8-core machine with the target on a separate host; decide the < 1 ms overhead target. **Needs a human** | PERF-5 | human | P0-12 | todo |
| P0-23 | Cloud experiment E1: short AWS Device Farm and Google DDP trial running the P0-09 agent (`am instrument`, `adb forward`, hello/tree.get, latency). **Needs a human** for accounts and secrets | CLD-1 | android-engineer | P0-09, P0-11 | todo |
| P0-24 | HTTP engine follow-ups: form/multipart bodies, cookies, decompression, max body size / discard mode, `query` option must not re-encode a path query | API-1, PERF-5 | api-engineer | P0-13 | done |
| P0-25 | API testing layer: auth helpers, retrying assertions, schema validation, `api` fixture and session sharing with UI tests | API-2, API-3, API-4, API-8 | api-engineer | P0-13, P0-03 | in-progress (split into P0-25a/P0-25b) |
| P0-25a | API testing layer, first half: auth helpers (bearer, basic, API key, OAuth2 client credentials), retrying response assertions, JSON Schema validation, `api` fixture and `use.api` config, host-side session seam (`ApiSession`, `applySession`/`readSession`). **Split awaiting human approval** | API-2, API-3, API-4, API-8 | api-engineer | P0-13, P0-03, P0-24 | done |
| P0-25b | API testing layer, second half, part 1: driver cookie support so sessions move between `api` and `app` (optional `DriverSession` cookie methods in core, CDP `Storage.*` in web) and `app.signInWith` (rest of API-8). OpenAPI validation and OAuth2 PKCE moved to P0-25c. Crosses owners: core-engineer and web-driver-engineer for the driver part | API-2, API-4, API-8 | api-engineer (+ core-engineer, web-driver-engineer) | P0-25a, P0-18 | done |
| P0-25c | API testing layer, second half, part 2: OpenAPI 3.x request/response validation (rest of API-4) and OAuth2 authorization code with PKCE (rest of API-2) | API-2, API-4 | api-engineer | P0-25a | todo (split from P0-25b, awaiting approval) |
| P0-25d | Flaky api test: "retries requests that fail without a response" expected ≥ 2 requests within 60 ms against a closed port, which Windows refuses slowly; use a local server that drops connections at once and count them | API-3 | api-engineer | P0-25a | done |
| P0-25e | Mask every cookie value in reports, whatever its length (maintainer decision 2026-12-15: no unmasked cookie values). Values below the current secret thresholds can't be registered as global substrings without hiding common words (`true`, `1`) everywhere, so mask them wherever cookies appear: `Cookie`/`Set-Cookie` headers, `name=value` pairs of known cookie names, cookie lists in errors, reports and traces; keep long values masked everywhere as today | API-8, RUN-3 | core-engineer (+ api-engineer) | P0-25b | todo (approved 2026-12-15) |
| P0-26 | `packages/perf` skeleton: move the benchmark histogram in, worker-based engine on `@prismtest/api`, saturation warnings per `docs/design/load-engine.md` | PERF-1, PERF-3, PERF-5 | perf-engineer | P0-12, P0-13 | done |
| P0-26a | Make the `ArrivalExecutor` signal test independent of timing (flaky under load) | PERF-1 | perf-engineer | P0-26 | done |
| P0-26b | Load engine: arrivals due at the end of a run are dropped while a virtual user is idle after a generator stall (found in the P0-26a review) | PERF-1, PERF-3 | perf-engineer | P0-26 | todo (approved 2026-12-15) |
| P0-27 | Fix the flaky Chromium integration tests from P0-06a that turn CI red: `follows focus into same-origin frames and refuses cross-origin ones honestly` times out at 5 s on macOS (`main` run #78, PR #31); `leaves the Network domain off after navigate` counted 1 network event on Windows (PR #32); `navigates and captures a normalised tree` and `finds with css, xpath and testId` timed out at 5 s on Windows (docs-only PR #34), which points at cold browser start-up counting against the first tests. Find the race; do not raise timeouts or skip the tests to hide it | WEB-1 | web-driver-engineer | P0-06a | done |
| P0-27a | Chromium driver: a point tap into a cross-origin (out-of-process) iframe that is not yet taking input lands in the parent page. Guarantee input readiness for point targets (e.g. `Target.setAutoAttach` flatten, two-rAF wait per attached frame, hit-test check) and define in protocol what `settle` covers for point targets. The P0-27 test retry (on a detected `parent-pressed`) depends on this task | WEB-1, HYB-2 | web-driver-engineer | P0-27 | done |
| P0-27b | Chromium launcher: `kill()` sends SIGKILL to the process group and returns without waiting, so `close()` can resolve while a Chrome child is alive. Poll until the group is empty (bounded). Also from the P0-27 review: pass the per-test abort signal and a step budget on every shared-session call in `chromium.integration.test.ts`, and note that aborting frees the session queue, not Chrome | WEB-1 | web-driver-engineer | P0-27 | done |
| P0-27c | Chromium integration tests that tap a fresh cross-origin frame call the driver directly with its 1 s readiness budget and failed on a busy macOS runner (PR #54 run). Retry only the driver's retryable `not-taking-input` refusal, as core's `act` does, keeping "never pressed in the parent". Follow-up: `bench/actions.mjs` taps a fresh frame without that retry (review N5) | WEB-1, HYB-2 | web-driver-engineer | P0-27a | done |
| P0-27d | Chromium `navigate`: diagnose a first-navigation `net::ERR_ABORTED` (one Windows CI failure, PR #55) by reporting whether Chrome's network service restarted; a once-only retry is kept on branch `P0-27d-first-navigate-aborted` (draft PR #56, closed) until it recurs | WEB-1 | web-driver-engineer | P0-27 | done |
| P0-27e | Windows `close()`: a forced close ends the session's whole Chrome tree (`taskkill /T` while Node holds the browser handle) and waits for the browser's exit, within ~12 s; a creation-time-checked listing runs only when `taskkill` fails or for diagnosis | WEB-1 | web-driver-engineer | P0-27b | done |
| P0-27f | Unit tests of the OOPIF probe cleanup waited on a timer instead of the fake browser's answer (~1 in 50 under load); wait for the answer, bounded | WEB-1 | web-driver-engineer | P0-27a | done |
| P0-27g | Frame tap fixture answers 'focused' from the focus event a press caused, not one task after mousedown (a cross-process focus change could land in between), with blur diagnostics | WEB-1, HYB-2 | web-driver-engineer | P0-27c | done |
| P0-27h | Web test flakes: the redirect test arms its redirect after the find; find-partial runs with `--disable-renderer-accessibility` (an outside UI Automation client on Windows turns Chrome's accessibility engine on, which changes `tree()` for `content-visibility: auto` content). find-partial now reports which script rendered skipped content (root cause of the Windows failure not proven) | WEB-1 | web-driver-engineer | P0-27 | done |
| P0-27i | Find which focus change takes focus out of a fresh cross-origin frame right after a press (seen on macOS CI; P0-27g reports the blur) | WEB-1, HYB-2 | web-driver-engineer | P0-27g | todo (approved 2026-12-15) |
| P0-27j | Windows teardown: `taskkill /T` picks descendants by recorded parent PID without creation-time checks, so a process left by an earlier owner of the browser's PID could be ended; replace with a creation-time-checked tree walk fast enough for `close()` (native snapshot) | WEB-1 | web-driver-engineer | P0-27e | todo (approved 2026-12-15) |
| P0-27k | With Chrome's renderer accessibility on (an assistive technology, or `--force-renderer-accessibility`), `tree()` gives never-rendered `content-visibility: auto` text that `find` does not: make them agree (e.g. `--disable-renderer-accessibility` by default in headless, or align the text rule) and pin it with a test launched with accessibility forced on. Found in the P0-27h review | WEB-1 | web-driver-engineer | P0-27h | todo (approved 2026-12-15) |
| P0-27l | Windows real-process teardown tests: the run's first `Get-CimInstance` listing (cold WMI provider host) took over 30 s on a loaded runner and failed the first test (PR #71's run); warm it up in the suite's setup | WEB-1 | web-driver-engineer | P0-27e | done |
| P0-28 | Driver option schemas for `use` / `launch()`: each registered driver declares its option keys and types, so a typo in `use` (e.g. `headles`) fails with a "did you mean" instead of being ignored. From the P0-18 review | CORE-1, RUN-6 | core-engineer | P0-18 | done |
| P0-29 | Load engine performance: profile at 5,000/s (P0-26 engine costs ~1.5–1.7× the bare client and misses the < 1 ms p95 target on a 2-vCPU box): per-request cookie lookups, the per-exchange metrics record, per-iteration context; touched-range histogram flush. Then re-measure against P0-12 | PERF-5 | perf-engineer (+ api-engineer) | P0-26 | todo (approved 2026-12-14) |
| P0-30 | Packed-tarball smoke test before the first publish: `pnpm pack` each published package, install into a temp CommonJS and ESM project, run the `require`/`import`/`tsc` checks of `tests/cjs-smoke` there; clean `dist/` before build. From the P0-16 review | PRD runtime | core-engineer | P0-16 | todo (approved 2026-12-14) |
| P0-31 | CI action upgrades: GitHub forces the Node 20 actions (`actions/checkout`, `setup-node`, `pnpm/action-setup`, `setup-java`, `upload-artifact`, `gradle/actions/setup-gradle`, all `@v4`) onto Node 24 and marks `setup-java@v4` deprecated; move to current majors and keep the frozen-lockfile and Gradle wrapper checks. From the 2026-12-14 weekly check | — | core-engineer (+ android-engineer for the Gradle job) | P0-01, P0-19 | todo (proposed, awaiting approval) |

## Backlog for later phases

| ID | Task | Requirements | Agent | Phase | Status |
| --- | --- | --- | --- | --- | --- |
| B-01 | WebKit Inspector Protocol backend for iOS WKWebViews on the simulator (protocol risk R3); real-device webinspector path is separate (IOS-3) | HYB-1, HYB-2 | web-driver-engineer | 2 | proposed |
| B-02 | Android host driver on the shared driver interface (`@prismtest/android` export `android`), so `launch({ platform: 'android' })` works; P0-18 already registers the name and fails with "no driver yet" | AND-1, AND-2, CORE-1 | android-engineer | 1 | proposed |
| B-03 | Chromium frame targets: cross-origin frames inside cross-origin frames (gap left by P0-27a), frame-scoped find and actions | WEB-4, HYB-2 | web-driver-engineer | 1 | proposed |
| B-04 | `App` and protocol actions not in phase 0: swipe, scroll / scroll into view, keys, back/home, drag, select | CORE-4 | core-engineer | 1 | proposed |
| B-05 | Screenshot and UI tree dump on failure, attached to reports; trace viewer | CORE-9, RUN-3 | core-engineer | 1 | proposed |
| B-06 | Reuse one browser per worker with a fresh context per test (today the `app` fixture launches Chrome per test); cookie calls (P0-25b) must then pass the test's `browserContextId` | RUN-1, WEB-1 | core-engineer + web-driver-engineer | 1 | proposed |
| B-07 | Cookie jar public-suffix rules (`Domain=co.uk` is accepted today). The Mozilla list is MPL 2.0, not on the CLAUDE.md licence list: needs a licence decision or an opt-in user-supplied list | API-1 | api-engineer | 1 | proposed |
| B-08 | Plugin API beyond the driver registry: locators, actions, reporters, exporters, cloud providers, healing strategies | RUN-6 | core-engineer | 1 | proposed |
| B-09 | Cookies inside hybrid apps' WebViews for `app.signInWith` / session sharing (P0-25b makes the cookie methods web-only; native and hybrid drivers answer `unsupported`). Needs new agent commands, so a protocol minor version | API-8, HYB-2 | android-engineer + ios-engineer + core-engineer | 1 | proposed |
| B-10 | Coverage of code run in forked worker processes (`runner/worker-entry.ts`, `worker-main.ts` show 0% under V8 coverage, P0-17) | PRD quality | core-engineer | 1 | proposed |

## Needs a human

- [x] Create the GitHub repository and push this starter.
- [x] Merge P0-01 (PR #1).
- [x] Answer the protocol open questions (recorded in `docs/design/protocol.md` §14).
- [x] Merge P0-02 (PR #2) and the roadmap update (PR #3).
- [x] Open and merge the PRs for P0-03, P0-09, P0-11, P0-12 and P0-13 once CI passes (PRs #4, #5, #6, #8, #9).
- [x] Decide the Android agent licence approach: replace the runner (P0-20).
- [ ] Run the Android device procedure (P0-21), the 8-core benchmark (P0-22) and, later, cloud experiment E1 (P0-23).
- [x] P0-01a: commit `pnpm-lock.yaml` and switch CI to frozen installs (PR #11).
- [x] Keep protocol 1.0.0 for revision 4 (PR #12 merged). Still open: decide when the 1.0.0 draft period ends (`protocol.md` §15).
- [x] Approve locator rules L3/L4, required web `find`, and codes `navigation-failed`/`not-editable` (2026-11-30; written up in P0-02b).
- [x] Merge P0-04 (PR #16) and P0-06 (PR #17).
- [x] Merge the P0-04/P0-06 follow-ups (PRs #20, #19).
- [ ] Confirm the P0-02b refinements (PR #22, `protocol.md` §15 items marked "pending maintainer confirmation"): `or` provenance through a one-operand `and`/`within`/nested `or` (§3.3.1 rule 5); untargeted `type` with nothing focused → retryable `element-not-found` with `details.focused: null`; URL masking choices (substring words, whole-word `sid`, fragment pairs). Still open: `action.clear` on a non-field.
- [x] Merge P0-02b (PR #22), P0-06b (PR #23) and P0-19 (PR #21).
- [ ] P0-19a: add the Gradle `distributionSha256Sum`; make `android-agent (gradle)` a required check.
- [ ] Confirm P0-05 choices (PR #26): default timeouts (actions 10 s, `expect` 5 s); host-only error code `assertion-failed` / `PrismAssertionError` (protocol §6.3 note); `expect` strict for visible, lenient for hidden.
- [ ] P0-06a (PR #27): decide whether snapshot `raw.href` (with `include.raw`) is masked under §11 rule 9.
- [x] Merge P0-05 (PR #26), P0-06a (PR #27) and P0-20 (PR #28).
- [ ] Run P0-21 on a device (it now also verifies the plain-Instrumentation agent) and uninstall `io.prismtest.agent.test` from old spike devices.
- [x] Re-run or merge PRs #31 (P0-07a), #32 (P0-19b) and #33 (P0-06c) once CI is green and the reviewer has approved.
- [ ] P0-07a (PR #31): confirm the 30 s default test timeout, `only` per file, retries in the same worker, substring secret masking and the `.js`→`.ts` resolve hook in workers. (The P0-07a/P0-07b split was merged.)
- [ ] P0-06c (PR #33): decide on the `queryAXTree` proposal (protocol §3.2 + exporting core's matcher); approve the P0-06d split; accept the intended `tree()` output change (skipped `<details>`, `content-visibility: hidden`, `hidden=until-found` content now reports as hidden).
- [ ] P0-19a: required status checks need GitHub Pro or a public repository (branch protection API returns 403 on this private free repo). Decide which, or drop the "required check" part.
- [x] Approve new task P0-27 (flaky web tests on `main`) (merged in PR #35).
- [ ] Claim the npm organisation `prismtest`.
- [ ] Register the domain prism.dev (or a fallback such as prismtest.dev).
- [ ] Provide a macOS machine with Xcode for iOS work (P0-10).
- [ ] Provide an Android device or emulator setup for agent testing (needed for P0-21).
- [ ] P0-27a (PR #43): sign off protocol revision 7 (§7.1 settle for point targets and frames); confirm that a frame which never takes input fails as retryable `unstable` instead of pressing anyway.
- [ ] P0-18 (PR #44): confirm the config key name `use`.
- [ ] P0-24 (PR #45): confirm defaults: `maxBodySize` 0 (no limit), `accept-encoding` sent by default, discarded bodies not decompressed, SameSite stored but not enforced, no public-suffix list.
- [ ] Approve or decline proposed rows B-02 to B-10 and P0-25c (P0-25b, P0-28, P0-29, P0-30 approved 2026-12-14).
- [ ] Approve the P0-25a/P0-25b split (PR #50) and proposed rows P0-29 (load engine performance) and P0-30 (packed-tarball smoke test).
- [ ] P0-16 (PR #49): confirm that "CommonJS" means callers on Node ≥ 22.12 using Node's `require()` of ES modules (Jest's module registry and older Node get a clear error); if accepted, record it in the PRD. Approve the `pnpm test:dist` CI step.
- [ ] P0-15 (PR #48): approve `CODE_OF_CONDUCT.md` and fill in its enforcement contact; create labels `feature`, `P0`–`P2` and `area:*`.
- [ ] P0-25a (PR #50): confirm `use.api`, approve the `@cfworker/json-schema@4.1.1` dependency (MIT) and the `prismtest/api` subpath.
- [ ] P0-26 (PR #51): approve the run-wide schedule-lag warning and starting arrivals already due at the stop; the < 1 ms p95 overhead target is at risk until P0-29/P0-22.
- [x] **CI is not running.** Since 2026-12-08 14:19 UTC GitHub Actions refuses to start jobs: "recent account payments have failed or your spending limit needs to be increased" (PR #51, run #143). Fix billing or the spending limit in the account's *Billing & plans*, then re-run the CI on #48, #51 and `main`. Separately, macOS jobs on `main` (run #135) and #48 were cancelled after 15 min because no hosted macOS runner picked them up; re-run them, and decide whether macOS should run on every PR (macOS minutes cost 10× on private repos). (Resolved 2026-12-13: the repository was made public.)
- [ ] Approve or decline proposed row P0-31 (CI action upgrades).
- [ ] Delete stale remote branches (agents may not): all branches already merged into `main`, plus `ci-frozen-lockfile`, `wip/P0-08-cli-stale` and `wip/P0-27a-oopif-tap` (superseded by `P0-27a-oopif-tap`).
- [x] P0-25b (PR #59): confirm the cookie masking thresholds (values of 16+ characters, or 8+ under a secret-looking name, are registered as secrets; shorter session values stay readable in reports, though errors never show values). (Decided 2026-12-15: no unmasked cookie values; tracked as P0-25e.)
- [ ] P0-14 (PR #60): accept CC0-1.0 for `@iconify-json/simple-icons` (build-time only, pulled in by VitePress). (Hosting decided 2026-12-15: no hosting for now; the docs are built and previewed locally with `pnpm docs:build` / `pnpm docs:dev`.)
- [ ] P0-17 (PR #61): confirm lines + statements enforced at 85% (branches/functions reported only) and the dev-only BlueOak-1.0.0 / Python-2.0 licences already in the eslint tree.
- [x] Approve or decline proposed rows P0-18a, P0-26b, P0-27i, P0-27j, P0-27k. (Approved 2026-12-15.)
- [ ] Delete leftover snapshot branches `wip/P0-14-docs-site-leftover`, `wip/P0-25b-api-testing-2-leftover`, `wip/P0-27e-windows-close-leftover` and `wip/P0-28-driver-option-schemas-leftover` (older states of their PR branches, saved from stale worktrees) and `wip/P0-26-perf-wip2`.
- [ ] Plan phase 1 (agents can draft it with `plan-phase`) and re-estimate the phases (line 16): after the three PRs in review, the agent-only phase 0 work left is P0-06d, P0-14 to P0-17, P0-25, P0-26 and P0-28; the gate (P0-10, P0-21, P0-22, P0-23) needs humans.

## Log

| Date | Change |
| --- | --- |
| 2026-11-26 | Roadmap created from the PRD. |
| 2026-11-27 | P0-01 and P0-02 in review (branches pushed, reviewer approved with nits). Added P0-01a, P0-02a, P0-16, P0-17 and backlog item B-01 from review follow-ups. |
| 2026-11-27 | P0-01 merged (PR #1). Protocol questions answered by the maintainer. |
| 2026-11-29 | P0-02 merged (PR #2). P0-03, P0-09, P0-11, P0-12, P0-13 in review (reviewer approved). Added P0-18 to P0-26 from review follow-ups; extended P0-02a. |
| 2026-11-30 | Weekly check. P0-03 (PR #4), P0-13 (PR #5), P0-11 (PR #6), P0-09 (PR #8) and P0-12 (PR #9) merged; set to done. Roadmap PR #7 merged. CI on `main` green. No open issues to triage. Status report: `docs/status/2026-11-30.md`. |
| 2026-11-30 | P0-01a merged by the maintainer (PR #11). P0-02a in review (PR #12, reviewer approved with nits); P0-10 acceptance extended with the iOS hit-test z-order checks from that review. |
| 2026-11-30 | P0-02a merged (PR #12). P0-04 (PR #16) and P0-06 (PR #17) merged after two review rounds; their last review commits follow in PRs #20 and #19. Maintainer approved locator rules L3/L4, required web `find`, and codes `navigation-failed`/`not-editable`; added P0-02b to write them into the protocol, P0-06a to adopt the codes, P0-06b for find speed on large pages. |
| 2026-12-01 | P0-02b (PR #22), P0-06b (PR #23) and P0-19 (PR #21) in review; reviewer approved all three after two to three rounds, CI green. First real Android build passed (lint fixed: invisible characters in Kotlin). Added P0-06c (`tree()` speed, closed-root cache), P0-19a (Gradle checksum, human) and P0-19b (Android lint warnings). |
| 2026-12-02 | P0-06b (PR #23), P0-19 (PR #21), roadmap (PR #24) and P0-02b (PR #22) merged. Protocol is at revision 5; the Android agent now builds, tests and lints in CI. P0-02b refinements still await maintainer confirmation. |
| 2026-12-03 | P0-05 (PR #26), P0-06a (PR #27) and P0-20 (PR #28) in review; reviewer approved all three after two to three rounds, CI green on all five jobs. P0-20 moved the Android agent to one APK with a plain Instrumentation (protocol revision 6); the runtime classpath is Apache-2.0 only, enforced by a CI allowlist. |
| 2026-12-03 | P0-05 (PR #26), P0-06a (PR #27), P0-20 (PR #28, after merging main to resolve a protocol §15 changelog conflict with #26) and roadmap PR #29 merged. Protocol is at revision 6. |
| 2026-12-07 | Weekly check. Nothing merged since 2026-12-03. P0-07a (PR #31), P0-19b (PR #32) and P0-06c (PR #33) in review since 2026-12-03; added P0-07a/P0-07b and P0-06d rows for the splits the PRs propose (awaiting approval). CI on `main` red (run #78, macOS) from a flaky P0-06a test; the same flakes fail #31 (macOS) and #32 (Windows). Added P0-27 to fix them. No GitHub issues to triage. Status report: `docs/status/2026-12-07.md`. |
| 2026-12-07 | Added P0-19c (targetSdk/AGP after P0-21; referenced by the P0-19b lint suppression), P0-27a (OOPIF input readiness, required by the P0-27 test retry) and P0-27b (launcher `kill()` wait, test call budgets) from the reviews of PRs #32 and #35. |
| 2026-12-07 | Merged: P0-27 flaky Chromium tests (PR #35), P0-19b Android lint (PR #32), P0-06c faster `tree()` (PR #33), P0-07a runner + JUnit reporter (PR #31), weekly status #34 (via #36) and follow-up rows (PR #36). P0-07 stays in progress until P0-07b (HTML reporter). CI green on all five jobs after #35. |
| 2026-12-08 | Merged: P0-07b HTML reporter (PR #38), P0-27b Chrome shutdown wait (PR #40) and its macOS follow-up (PR #41, fork race in group kill), P0-08 `prism` CLI with `prism test` / `prism doctor` and the `prismtest` package (PR #39, also depends on reporter-html). P0-07 done with P0-07a/P0-07b. Agent sessions can now run `pnpm install`, so reviewers ran the real lint/test/build. Unreviewed WIP kept on `wip/P0-27a-oopif-tap` for P0-27a. |
| 2026-12-08 | Roadmap review. P0-27a (PR #43), P0-18 (PR #44) and P0-24 (PR #45) in review. Proposed P0-28 (driver option schemas) and backlog B-02 to B-08 from the P0-18, P0-24 and P0-27a hand-backs. Ticked stale "Needs a human" items; added decisions for the new PRs, branch cleanup and phase 1 planning. Every remaining phase 0 gate task needs a human. |
| 2026-12-08 | Merged: P0-27a OOPIF tap readiness (PR #43, protocol revision 7), P0-18 `launch()`, `App` and driver registry (PR #44), P0-24 HTTP engine follow-ups (PR #45). Each passed two reviewer rounds; CI green on all five jobs, including Node 26 after fixes for a removed Node flag (#44) and a runaway test loop (#45). |
| 2026-12-09 | P0-15 (PR #48), P0-16 (PR #49), P0-25a (PR #50) and P0-26 (PR #51) in review. Split P0-25 into P0-25a/P0-25b (awaiting approval). Proposed P0-29 (load engine performance; P0-26 misses the < 1 ms p95 target on 2 vCPUs) and P0-30 (packed-tarball smoke test before publish). |
| 2026-12-14 | Weekly check. Nothing merged and no new commits since 2026-12-09; PRs #48–#52 open 6 days. CI stopped starting jobs on 2026-12-08 (GitHub billing / spending limit), so #51 has no CI result; macOS jobs on `main` and #48 were cancelled for lack of a runner. Added that to "Needs a human" and proposed P0-31 (CI action upgrades). No GitHub issues to triage. Status report: `docs/status/2026-12-14.md`. |
| 2026-12-14 | Added P0-27c (PR #55): the fresh cross-origin frame tap tests retry the driver's readiness refusal like core's `act`, from a macOS failure on PR #54. |
| 2026-12-14 | Merged: P0-15 contributor guide (#48), P0-25a API testing layer (#50), P0-26 perf skeleton (#51), the fix for their combined breakage of `main` (#54), P0-16 CommonJS builds (#49, now also `prismtest/api` and `@prismtest/perf`), P0-27c frame-tap test budget (#55) and P0-27d `navigate` network-service diagnosis (#57; the once-only retry stays on branch `P0-27d-first-navigate-aborted`, draft #56 closed, until the failure recurs). The repository is public, so CI runs again; `main` is green. |
| 2026-12-14 | Maintainer approved P0-25b, P0-28, P0-29 and P0-30. In review: P0-25b part 1 (PR #59, split: OpenAPI + PKCE moved to new P0-25c), P0-14 docs site (PR #60), P0-17 coverage gate (PR #61), P0-28 option schemas (PR #62). Added backlog B-09 (hybrid WebView cookies) and B-10 (worker-process coverage). |
| 2026-12-15 | Picked up the open batch: reviews of PRs #59, #60, #62, #65, #67 (all approve with nits; fixes pushed). Added rows P0-18a, P0-25d, P0-26a, P0-26b, P0-27e to P0-27k for work in review or found in review. Opened P0-27f (PR #68) and P0-27h (PR #69) from an earlier session's branches. |
| 2026-12-15 | Merged: P0-25d api retry test (#70), P0-26a (#66), P0-27e Windows close (#65), P0-27f (#68), P0-27g (#67), P0-27h (#69), P0-25b part 1 cookies and `app.signInWith` (#59), P0-14 docs site (#60), roadmap (#63), P0-28 driver option schemas (#62, after a merge of `main` for #59) and P0-17 core coverage gate (#61, after a merge of `main` for #60). |
| 2026-12-15 | Maintainer decisions: approved P0-06d, P0-18a, P0-26b, P0-27i, P0-27j, P0-27k; no unmasked cookie values (new P0-25e); no docs hosting for now (local builds only); the human-only gate tasks (P0-10, P0-21, P0-22, P0-23) wait. P0-27l done (PR #72). P0-29 and P0-30 started. Deleting `wip/*` branches is approved but must be done by a maintainer (the agents' GitHub access cannot delete branches). |
