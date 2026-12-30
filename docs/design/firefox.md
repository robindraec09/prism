# Design note: the Firefox driver over WebDriver BiDi

| | |
| --- | --- |
| Tasks | P1-21 (part 1: launcher, transport, session basics); P1-22 (tree and `find`), P1-23, P1-24 follow |
| Requirements | WEB-2 (Firefox over WebDriver BiDi) |
| Status | Draft, for review |
| Code | `packages/web/src/bidi/*.ts`, `firefox-launcher.ts`, `firefox-session.ts`, `firefox.ts`, `web.ts` |

## 1. Public API

```ts
// prism.config.ts: one suite, two browsers (projects come with P1-03)
export default defineConfig({ use: { platform: 'web', browser: 'firefox', headless: true } });
```

| Export of `@prismtest/web` | Purpose |
| --- | --- |
| `web`, `createWebDriver()` | The `web` platform: Chromium by default, Firefox with `browser: 'firefox'`. Declares `browser` plus every option of both drivers; an option of the other browser (`noSandbox` with Firefox, `prefs` with Chromium) is `invalid-request`. |
| `firefox`, `createFirefoxDriver()` | Firefox only; registered as platform `firefox`. Options: `executablePath`, `args`, `viewport`, `deviceScaleFactor`, `env`, `prefs`. |
| `findFirefox()`, `FIREFOX_PATH_ENV` | Discovery: the option, then `$PRISM_FIREFOX_PATH`, then standard locations (below). Nothing is downloaded. |
| `FirefoxSession` | The `DriverSession`; `browserProcess` exposes PID and profile for tests, as on `ChromiumSession`. |

Registry (launch.md §3): `web` → export `web`, `chromium` → `chromium`, `firefox` → `firefox`.

## 2. Launcher

- **Discovery.** macOS: `Firefox.app`, `Firefox Developer Edition.app`, `Firefox Nightly.app` in `/Applications` and `~/Applications`. Windows: `Mozilla Firefox`, `Firefox Developer Edition`, `Firefox Nightly` under `%PROGRAMFILES%`, `%PROGRAMFILES(X86)%`, `%LOCALAPPDATA%`. Linux: `firefox`, `firefox-esr` on `PATH`, then `/usr/lib/firefox`, `/usr/lib/firefox-esr`, `/usr/lib64/firefox`, `/opt/firefox`, and `/snap/bin/firefox` last.
- **Command line.** `--remote-debugging-port=0 --profile <tmp> --no-remote --new-instance [--headless] [--wait-for-browser] … about:blank`. Port 0 lets Firefox pick a free port; it prints `WebDriver BiDi listening on ws://127.0.0.1:<port>` on stderr, which the launcher reads (bounded by the launch timeout and by the process exiting). On Windows, `--wait-for-browser` keeps Firefox's launcher process alive until the browser process exits, so the process Prism spawned stays the root of the whole tree.
- **Profile.** A fresh temporary folder per session with a `user.js` (`firefoxPrefs()`): no first-run, default-browser, session-restore or quit prompts; no updates (of Firefox, add-ons or media plugins such as OpenH264), telemetry, studies, Normandy, remote settings, safe browsing, captive-portal checks, DNS prefetch or link prefetch; the telemetry and remote-settings servers are empty or a `data:` URL, so not even a DNS query leaves the machine; popups allowed; no slow-script or hang dialogs; downloads kept in the profile. `prefs` from the options are written after these. Environment: `MOZ_CRASHREPORTER_DISABLE=1` (no crash helper outliving the browser) and `MOZ_REMOTE_SETTINGS_DEVTOOLS=1` (release builds ignore `services.settings.server` without it, and would fetch remote settings in the background).
- **Snap.** A snap-packaged Firefox has a private `/tmp`, so the profile goes under `~/snap/firefox/common/prism`. Detected by path, link target or Ubuntu's `/usr/bin/firefox` wrapper script. Not exercised in CI (the runners have Mozilla's packages).
- **Teardown.** The Chromium launcher's process handling is now `spawnBrowserProcess(spec, attach)`, shared by both browsers: the browser leads its own process group on POSIX and `kill()` waits until the group is empty (P0-27b); on Windows the creation-time-checked tree walk with its profile-listing fallback (P0-27e, P0-27j, P0-27m, P0-27n, P0-38); the process-exit hook; profile removal. Only the arguments, the profile preparation and the channel differ. `close()` sends `browser.close` (Firefox quits, normally within about a second), closes the socket and calls `kill(5_000)`; a tree that does not clear is reported as the same `PRISM_BROWSER_SHUTDOWN` warning.

## 3. Transport and connection

- `WebSocketTransport` uses Node's built-in `WebSocket` (Node 22+), so there is no new dependency. It connects to `<endpoint>/session` (the BiDi-only endpoint, no WebDriver classic session) and then sends `session.new`.
- `BidiConnection` numbers commands from 1, correlates `success` and `error` answers by `id` in any order, routes `event` messages to listeners, and rejects every pending command with `BidiError` (`error: 'connection closed'`) when the socket closes. Messages it cannot parse or correlate (`id: null` errors, answers to commands given up) are ignored. A closed connection becomes `app-crashed` in the call gate, as a closed CDP pipe does.
- Unit tests use recorded Firefox 162 messages (`src/fixtures/firefox-162.bidi.json`).

## 4. Session (part 1)

| Member | BiDi | Notes |
| --- | --- | --- |
| launch | `session.new`, `browsingContext.getTree`, `browser.setDownloadBehavior { denied }`, `browsingContext.setViewport`, `script.evaluate` | Viewport 1280×720 unless `viewport: null`. Downloads denied (ignored by a Firefox without the command; the profile's prefs keep them inside the profile then). |
| `navigate` | `browsingContext.navigate { wait: 'complete' }` | Same outcomes as Chromium (protocol.md §6.3): HTTP errors and downloads succeed; Firefox gives up a 204/205 as `NS_BINDING_ABORTED`, so for `http(s)` URLs the session subscribes to `network.responseStarted` for its own tab during the call (about 20–40 ms) and unsubscribes before returning. `invalid argument`, `deniedPortAccess`, `NS_ERROR_MALFORMED_URI`, `NS_ERROR_UNKNOWN_PROTOCOL` → `invalid-request`; other errors → `navigation-failed` with Firefox's error name. BiDi has no command to stop a load. Neither `window.stop()` in the page nor a navigation to `about:blank` cancels a load that Firefox's parent process runs until it commits (`about:blank` commits in the content process); the integration test caught both on Linux. So when the call times out or is cancelled while the load runs, the session cancels it with `browsingContext.navigate` to an empty page, `data:text/html,` (`wait: 'none'`, not awaited), where Chromium sends `Page.stopLoading`. The difference: after a timed-out `navigate`, a Firefox tab shows that empty page, a Chromium tab the previous page. Either way a late response cannot replace the page under the next call. The next `navigate` waits for the empty page (at most 2 s), so the two cannot overtake each other. |
| `screenshot` | `browsingContext.captureScreenshot { origin: 'viewport' }` | JPEG quality 1–100 → 0–1; `region` → `clip: { type: 'box' }` (viewport DIP, like Chromium). |
| cookies | `storage.getCookies`, `storage.setCookie`, `storage.deleteCookies` | Default partition. A leading dot marks a domain cookie, as in CDP. `setCookie` takes one cookie, so `setCookies` reads the store first and undoes a batch Firefox refuses part of, or did not store. |
| `tree`, `tap` | — | `unsupported` until P1-22 and P1-23. `capabilities` is empty. |

## 5. CI

GitHub's hosted Ubuntu, macOS and Windows images ship Firefox (free runners, no service). The integration tests (`firefox.integration.test.ts`) run in the existing `test` matrix; with `CI` set, a missing Firefox fails the run instead of skipping it (`PRISM_REQUIRE_BROWSER=1` does the same locally, for the Chromium suites too). Besides the session calls, the suite checks that Firefox makes no connections of its own (every request goes to a recording proxy set through `prefs`; only the page's own request may arrive), that killing Firefox turns the next call into `app-crashed`, and that `close()` leaves no process: on POSIX the process group, on Windows the profile-matched process tree, which is first checked to hold more than one process.

The launch budget is 60 s (Chromium: 30 s): a cold first start on a busy runner took 16 to 29 s on Windows and Ubuntu. A failed launch names the step it stopped in (port, WebSocket, `session.new`, tab set-up), the time since the start and, when Firefox exited, its exit code or signal (`details.step`, `details.exit`).

Not covered by CI: the snap package (the runners' Firefox comes from Mozilla's packages, not the snap), so the snap profile location needs a manual check on an Ubuntu desktop.

## 6. Open points

- Supported versions: tested with Firefox 162 locally and the runners' current release. `storage.*` and `network.*` need a recent Firefox; ESR 128 and later should work, older ones are not tested.
- No new driver-interface member is needed for part 1.
- `prism doctor` does not report Firefox yet; a follow-up task is proposed for the roadmap.
