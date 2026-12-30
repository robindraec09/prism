# @prismtest/web

Prism's web driver. Phase 0 (P0-06, WEB-1): Chromium, Chrome and Edge over the Chrome DevTools
Protocol, spoken directly over `--remote-debugging-pipe`. Phase 1 (P1-21 onwards, WEB-2):
Firefox over WebDriver BiDi, on Node's built-in `WebSocket` (see "Firefox" below). No
Playwright, Puppeteer, Selenium, chromedriver or geckodriver, no WebSocket library, no runtime
dependencies besides `@prismtest/core`.

```ts
import { chromium } from '@prismtest/web';

const session = await chromium.launch({ headless: true });
await session.navigate?.('https://example.com');
const found = await session.find?.({ kind: 'css', selector: 'a' });
const link = found?.matches[0];
if (found && link) await session.tap({ node: { snapshotId: found.snapshotId, nodeId: link.node.id } });
const png = await session.screenshot();
await session.close();
```

Tests normally reach this through core (`launch()`, locators, auto-wait), not directly.

## Which browser runs

1. The `executablePath` launch option.
2. The `PRISM_CHROMIUM_PATH` environment variable.
3. The first of Chrome, Chromium and Edge in their standard install locations (macOS
   `/Applications` and `~/Applications`, Windows program folders, Linux `PATH`,
   `/opt/google/chrome`, `/snap/bin`).

Nothing is downloaded. Every session gets a fresh temporary profile, removed on `close()`. On
Linux as root (containers) `--no-sandbox` is added automatically.

## Firefox (WebDriver BiDi, P1-21)

```ts
import { firefox, web } from '@prismtest/web';

const session = await firefox.launch({ headless: true });
// or: await web.launch({ browser: 'firefox', headless: true });
await session.navigate?.('https://example.com');
const png = await session.screenshot();
await session.close();
```

In a config: `use: { platform: 'web', browser: 'firefox' }`, or `platform: 'firefox'`. The `web`
driver launches Chromium by default and refuses, before starting anything, an option the
chosen browser does not have (Chromium's `noSandbox`, `testIdAttribute` and `snapshotRetain`
until P1-22, Firefox's `prefs`).

**Which Firefox runs.** The `executablePath` option, then `PRISM_FIREFOX_PATH`, then the first
of Firefox, ESR, Developer Edition and Nightly in their standard locations (macOS
`/Applications` and `~/Applications`, Windows program folders, Linux `PATH`,
`/usr/lib/firefox`, `/opt/firefox`). Ubuntu's snap package is skipped (it cannot open a profile
in `/tmp`); install Firefox from Mozilla's tarball or APT repository there, or point
`PRISM_FIREFOX_PATH` at one. Nothing is downloaded.

**Launch.** Firefox starts with `--remote-debugging-port=0 --profile <tmp> --no-remote
--new-instance` (plus `--headless`; `--wait-for-browser` on Windows, so the process the driver
started stays the root of Firefox's tree), and prints `WebDriver BiDi listening on ws://…` on
stderr. The driver opens `<that address>/session` with Node's `WebSocket`, sends `session.new`,
takes the first tab (`browsingContext.getTree`), subscribes to
`browsingContext.contextDestroyed` only, and sets the viewport (`browsingContext.setViewport`,
1280×720 by default, `deviceScaleFactor` as `devicePixelRatio`). The temporary profile
(`prism-firefox-*`) gets a `user.js` with `FIREFOX_PREFS` and the `prefs` option on top. They
turn off first-run pages, updates (Firefox, add-ons, media plugins), telemetry and health
reports, remote settings, Safe Browsing, captive-portal and connectivity checks, speculative
connections and the translations pop-up, allow popups, and save downloads without asking into
the profile's `downloads/` folder, removed at `close()`. The environment gets
`MOZ_CRASHREPORTER_DISABLE=1` and `MOZ_REMOTE_SETTINGS_DEVTOOLS=1` (without the latter, release
builds ignore the remote settings preference and fetch from Mozilla at start-up). A test
launches Firefox with every request routed to a recording proxy and checks that it makes none
of its own.

The default launch budget (`timeoutMs`) is 60 s, twice Chromium's: Firefox's first start on a
machine took 20 to 29 s on GitHub's ubuntu runners while other test files ran (later starts:
1 to 5 s). A launch that fails says which step it was in (`details.step`: waiting for the BiDi
port, connecting, starting the session, setting up the tab) and how long after the start.

| `DriverSession` member | How (Firefox) |
| --- | --- |
| `navigate` | Refuses schemes a page does not load, then `browsingContext.navigate` with `wait: 'complete'`. Firefox's `NS_BINDING_ABORTED` (a 204/205 response) counts as "the page stays"; `invalid argument`, a blocked port, a malformed URL or an unknown scheme are `invalid-request`; other `NS_ERROR_*` texts are `navigation-failed` with `details.errorText`. A call that times out mid-load sends `window.stop()` |
| `screenshot` | `browsingContext.captureScreenshot` (PNG, or JPEG with `quality / 100`; a region as a `box` clip in viewport CSS pixels). `scale` is `devicePixelRatio`, read in the driver's own sandbox (`prism`) |
| `getCookies`, `setCookies`, `clearCookies` | `storage.getCookies`, `storage.setCookie` (one per cookie), `storage.deleteCookies` (by name, domain and path). `setCookies` is all or nothing: a refused cookie or one missing on read-back undoes the batch. Firefox refuses a domain cookie on `localhost`, so a domain cookie for a single-label host is stored host-only, as Chrome stores it |
| `close` | `browser.close`, then the same process-tree teardown as Chromium (process group on POSIX, creation-time-checked tree walk on Windows) and the profile's removal |
| `tree`, `tap` | `unsupported` until P1-22 (tree, `find`) and P1-23 (actions) |

Differences from the Chromium driver, for now: no response status without network events, so
a load Firefox aborts for another reason than a 204/205 also counts as "the page stays";
downloads are saved into the profile instead of being refused; capabilities are
`idle.noImplicit` only.

**CI.** GitHub's hosted runner images have Firefox installed (ubuntu: Mozilla's package at
`/usr/bin/firefox`, not the snap; macOS: `/Applications/Firefox.app`; Windows:
`C:\Program Files\Mozilla Firefox`), so the `test` jobs of `ci.yml` run
`firefox.integration.test.ts` on all three OSes with no setup step. Like the Chromium tests, they
are skipped without a browser locally and fail in CI (`CI` set) or with
`PRISM_REQUIRE_BROWSER=1`.

## What the driver does

| `DriverSession` member | How |
| --- | --- |
| `tree` | `DOMSnapshot.captureSnapshot` (structure, layout, styles; no DOM rects) joined with `Accessibility.getFullAXTree` (roles, names, states), mapped to the normalised tree of `docs/design/protocol.md` §2. The scroll and client sizes that `scrollable` needs are read in the page for the few elements with a scrolling `overflow` (P0-06c) |
| `find` | `css` (`querySelectorAll`), `xpath` (`document.evaluate`) and `testId` evaluated in the page, optionally below a `scope` node, without a full snapshot: one walk of the page numbers the nodes, then only the matches and their ancestors get DOM facts, `DOM.describeNode` and `Accessibility.getPartialAXTree`, through the same field rules as `tree()` (see below). Other kinds answer `unsupported` so core's locator engine (P0-04) matches them on `tree()` |
| `tap` | One-shot checks in the page (§9.2: off-screen, not-visible, zero-size, disabled, obscured via `elementFromPoint` through shadow roots, unstable), retargeting, staleness check (§7.2), input readiness (below), then `Input.dispatchMouseEvent` |
| `type`, `pressKey` | `Input.dispatchKeyEvent` per character (`method: 'keys'`) into text fields (§7.4: text-like `<input>` types, `<textarea>`, contenteditable elements and a contenteditable `body`); `replace` selects the current value first. With a target, editability is checked with the tap's other checks, before the click. Without one, the focused element is found from the top document's `activeElement` through open shadow roots and same-origin frames. The field's window and the field are focused before the first key, so typing works on a page that never had focus |
| `navigate` | Refuses schemes a page does not load (see below) before sending anything, then `Page.navigate` and a wait for that navigation's `load`. The `Network` domain is on only until `Page.navigate` answers, to see the main document's status (a 204/205 is told apart from a real abort that way). If the call times out or is cancelled before `Page.navigate` answers, the driver sends `Page.stopLoading` first, so the session is usable at once |
| `screenshot` | `Page.captureScreenshot` (PNG or JPEG, optional DIP region) |
| `waitForIdle`, `settle` | DOM quiet for `quietMs` (MutationObserver), up to `maxWaitMs` |
| `close` | `Browser.close`, then kills the process tree, waits (bounded) until it is gone and removes the profile (see below) |

If the page navigates while a call runs (a redirect, a reload), `tree`, `find`,
`waitForIdle` and `screenshot` run again on the new document within the call's budget; an
action answers retryable `stale-node` (node targets) or `stale-snapshot` (locator targets), and
core's auto-wait re-resolves.

A call that times out or is cancelled stops waiting, but script already running inside the
page (a settle wait, a stability sample, an input event being handled) runs to completion.

**What `close()` waits for (P0-27b).** The browser runs as the leader of its own process group
(POSIX). `close()` sends `Browser.close`, gives the browser 2 s to exit, then sends SIGKILL to
the whole group. SIGKILL only starts the teardown, so `close()` then polls (5 ms, doubling up
to 50 ms) until no live member of the group is left. Each poll sends SIGKILL to the group
again: one group kill can miss a child that the browser is forking at that moment (macOS gives
no guarantee against this), and the next poll kills it. The group is gone when the kill answers
ESRCH, or when every member left is a zombie, read from `/proc` on Linux and from
`ps -A -o pid= -o pgid= -o stat=` elsewhere, run without blocking and only once the browser
process itself has exited (in a container whose PID 1 does not reap orphans,
exited renderers stay zombies). If the members cannot be listed, the group existing counts as
alive. The wait is bounded (3 s, internal; a plain monotonic bound on POSIX).

On Windows there are no process groups. `close()` ends the browser's tree with a
creation-time-checked tree walk (P0-27j), one Windows PowerShell run that reads the kernel's
process list with a single native call (`NtQuerySystemInformation`, through a P/Invoke method
emitted at run time, no compiler) instead of WMI. A process belongs to the tree if its
recorded parent is the browser's PID and it was created while that PID was the browser's
(between just before the launch and Node's sight of the browser's exit, each widened by 50 ms
for clock granularity), or if its parent is a live process of the tree and it was created
after that parent. Each is ended through a handle whose creation time matched the snapshot,
opened with only the rights that needs (terminate, limited query, synchronize); then the walk
waits on those handles for them to exit (up to 2 s), closes the handles, snapshots again (up to
three passes), and reports what its last snapshot still shows. A process that refuses to be
ended because it is already exiting (Chrome's job object ends its sandboxed processes once the
browser has gone), or that cannot be opened at all, is waited for: the walk snapshots again
until it has left, within the same 2 s. (`Get-Process`, which the walk used before, reports
such exiting processes as gone or exited while they still have threads, so it was no proof
that they had left.) `close()` reports the browser cleared only when Node has
seen it exit and that last snapshot shows nothing of its tree. A process that has exited but
that some program still holds a handle to stays in Windows' process table with no threads; it
is not running, so it does not count.

- If the browser exits on its own within the grace (the usual case after `Browser.close`, or
  once its CDP pipe is closed), its exit proves nothing about its other processes: Chrome's
  browser process exits before its network service, GPU process and renderers, and a Windows
  CI run found five of them alive after a clean exit (P0-27m). The walk runs without
  blocking and never ends anything through the browser's PID, which Windows may have given
  to another program by now; a process created under that PID after Node saw the browser
  exit is not taken.
- If the browser has to be killed, the walk runs while Node still holds the browser's process
  handle and blocks the event loop until it is done, so the PID cannot change hands meanwhile.
  It ends the browser first (so it cannot start or restart children), then its tree. Then
  `close()` ends the browser through Node's handle too and waits until Node has seen it exit
  (3 s, on a clock that does not count time the event loop was blocked, at most 5 s of it).
- If the walk does not report (PowerShell blocked or timed out), `close()` falls back to the
  listing of P0-27e: it reads the process table with `Get-CimInstance Win32_Process`, and
  anything besides the browser that still names the temporary profile folder (Chrome passes
  `--user-data-dir` to every child), or was started by such a process, is ended by a second
  PowerShell run, which opens each process, checks that its creation time matches the listing
  and ends it through that same handle. It then waits for the processes to exit and lists
  again, at most two such runs. That second run emits no P/Invoke method (it is also the
  fallback for when AMSI blocks the walk): it opens processes with the same limited rights
  through the `kernel32` declarations that .NET Framework ships for its own `Process` class,
  found by reflection. A process it cannot open, or that is already exiting, is waited for
  until it has gone. What it cannot end is reported as left (`cleared: false`), never as
  cleared.

Set `PRISM_DEBUG_WINDOWS_CLOSE=1` to also list by profile folder after every close (with
longer bounds) and, after a clean exit, get a warning with code `PRISM_WINDOWS_CLOSE_DEBUG`
naming (and ending) what still named the profile.

**PID reuse (Windows).** Before P0-27j, `taskkill /T` picked the processes to end by their
recorded parent PID alone, so a process still running from an earlier, exited owner of the
browser's PID could have been ended. The walk leaves such a process alone, since it was created
before the browser. Two limits remain. The window comes from Node's wall clock and the
kernel's creation times, so a system clock step during the session can shift it by up to the
step; when the wall clock has moved more than 1 s against Node's monotonic clock since the
launch, `close()` also lists by profile folder. And a process whose parent in the tree (other than the browser) had already exited when
it was looked at is not reached; Chrome starts all of its processes from the browser process.

**Timing on Windows.** A close makes one PowerShell run: well under 1 s when PowerShell starts
warm, more when it starts cold. A forced close (the browser did not exit within the grace)
blocks the event loop for that run (at most 5 s), then waits for the browser (at most 3 s).
The clean-exit walk and any fallback listings end within 8 s of the start of the teardown; a
cold start that does not fit makes `close()` report `cleared: false` with a warning that the
children were not checked. So the teardown takes at most 8 s after the grace (plus up to 5 s
only while the event loop is blocked); with the driver's `Browser.close` (2 s) and grace (2 s),
a session's `close()` stays within about 12 s, inside the runner's teardown limit (the test's
timeout). With `PRISM_DEBUG_WINDOWS_CLOSE=1`, a listing may take 20 s more. Sessions closed at
once start one PowerShell each.

**PowerShell blocked (Windows).** Where AppLocker or WDAC blocks `powershell.exe`, the walk and
the listing fail (usually at once): `close()` still ends the browser through its handle and
resolves with `cleared: false` and a `PRISM_BROWSER_SHUTDOWN` warning that the processes could
not be checked, and nothing hangs. Under Constrained Language Mode the walk can neither emit
its native call nor use reflection: it reads the table through `Get-CimInstance` (slower when
WMI starts cold) and opens processes with `Get-Process`, which asks for full access. A process
it cannot open is not ended there, and one it reports exited may still be exiting: both are
waited for until they have left (Chrome's job object ends its sandboxed processes once the
browser has gone). Both the walk and the fallback listing under this mode are covered by
Windows CI tests with real Chrome. The scripts are passed with `-EncodedCommand`, to which
the PowerShell execution policy does not apply, so `ExecutionPolicy` settings do not block
them.

**Antivirus and EDR (Windows).** The walk runs a hidden `powershell.exe -EncodedCommand` that
emits P/Invoke methods at run time, once per `close()`: `NtQuerySystemInformation` from
`ntdll.dll` to read the process table, and `OpenProcess`, `GetProcessTimes`,
`TerminateProcess`, `WaitForSingleObject` and `CloseHandle` from `kernel32.dll` to open, check,
end and wait for processes of other programs' trees. Security products (AMSI, EDR) watch for
exactly that pattern, and ending processes from encoded PowerShell is the part most likely to
alert, so on a managed machine a close may raise a security alert, or AMSI may block the
script ("This script contains malicious content and has been blocked by your antivirus
software"). Prism ends only the browser's own processes, each checked by creation time. When
the script is blocked, the walk prints no result, `close()` falls back to the
`Get-CimInstance` listing by profile folder (slower, and `cleared: false` with a warning if
WMI is too slow to answer within the budget), and nothing hangs. To avoid the emitted pattern
altogether, set `PRISM_WINDOWS_PROCESS_SNAPSHOT=cim` (any case; other values are ignored with
a `PRISM_WINDOWS_PROCESS_SNAPSHOT` warning): the walk then reads the table with
`Get-CimInstance` and opens processes through .NET Framework's own `kernel32` declarations
(`OpenProcess`, `GetProcessTimes`, `TerminateProcess`, found by reflection), with the same
limited rights and waits as the native walk. It is slower, especially on a cold start, and is followed by a
listing by profile folder, since CIM gives creation times in local time, which can be an
hour off around a daylight-saving change. That still calls `OpenProcess` and
`TerminateProcess` on other processes, which some products may watch too. A helper that needs
no PowerShell is a possible follow-up.

If the bound expires, or (Windows) neither the walk nor the listing could read the process
table, so the children were not checked, `close()` still resolves, so it never hangs, and emits a Node
process warning with code `PRISM_BROWSER_SHUTDOWN` (exported as `SHUTDOWN_WARNING_CODE`)
naming what was left (PIDs).
Warnings print to stderr by default and can be observed with `process.on('warning')`.
The process-exit hook that kills browsers a test run forgot to close cannot wait (only
synchronous work runs at exit), so it only sends the kill. On Windows that is one blocking tree
walk for all the browsers still running (one PowerShell run, at most 5 s in all, not waiting
for exits), then each browser through its handle (alone, if the walk fails). The same walk
also ends what is left of browsers that exited on their own but whose `close()` never ran or
did not report them cleared: their children may outlive them (P0-27m). As in `close()`, only
processes created under such a browser's PID between its launch and its exit are taken.

**Limit: Chrome's crash handler (Linux, macOS).** `chrome_crashpad_handler` runs in a process group of its own,
so `close()` neither kills nor waits for it; it exits by itself within about 2 s of the
browser. No launch flag stopped it on Chrome for Testing 153 (Linux): it starts with
`--disable-breakpad` (already among Prism's flags) and also with `--disable-crash-reporter`
added, so that flag is not added.
On Linux its database is outside the profile (`~/.config/<channel>/Crash Reports`). On macOS
Chrome keeps it in `<profile>/Crashpad`, so a late write can race the profile's removal
and leave that folder behind; such a profile is removed again by the process-exit hook. On
Windows the handler is a child of the browser, so `close()`'s tree walk ends it with the rest
(or the fallback listing does, by its profile folder on the command line).

**The driver owns the CDP `Network` domain** of its page session. It turns the domain on and
off around each `navigate` and assumes nothing else does: code that enables `Network` on the
same session (a future network capture, WEB-5, or a test that reaches into the connection)
must coordinate with `navigate`, or its events stop after the next navigation.

## Error codes

The driver answers with the codes of protocol revision 5 (§6.3, §7.4). Every URL in a message
or in `details` goes through core's `maskUrl` first (§11 rule 9): userinfo becomes `***@` and
secret query and fragment parameters become `***`. Every error a session call rejects with
passes through one place that masks the URLs in its message and in every string of its
`details`, so URLs quoted by a locator (`details.locator.selector`), a node name
(`details.found.name`), a fingerprint or an exception from the page are masked too, as is
browser output in a launch error. Snapshots are not masked: `raw.href` (with
`include.raw`) keeps the link as the page has it.

| Situation | Code | Notes |
| --- | --- | --- |
| `navigate` fails on the network or the load fails: DNS, refused or reset connection, TLS, a real abort | `navigation-failed` (not retryable) | `details.url` (masked), `details.errorText` from Chrome (`net::ERR_CONNECTION_REFUSED`, …). The message says to check that the server is running and the base URL |
| `navigate` to a URL whose scheme a page does not load: anything but `http`, `https`, `file`, `data`, `about`, `blob`, `filesystem`, `view-source` and the browser's own (`chrome`, `chrome-untrusted`, `devtools`, `edge`). That includes `mailto:` and `ftp:`, which Chromium would hand to the operating system (possibly opening another app), `javascript:`, which it would run in the page, and `localhost:3000/` without `http://` | `invalid-request`, before anything is sent to the browser | `details.url` (masked), `details.scheme` |
| `navigate` to a malformed URL, a scheme the browser rejects (`ERR_INVALID_URL`, `ERR_UNKNOWN_URL_SCHEME`, `ERR_DISALLOWED_URL_SCHEME`) or a blocked port (`ERR_UNSAFE_PORT`) | `invalid-request` | `details.url` (masked), `details.errorText` |
| `navigate` runs out of time, or is cancelled | `timeout` (not retryable), or `cancelled` | A navigation still waiting for the server is stopped (`Page.stopLoading`) |
| `navigate` gets an HTTP error status (404, 500), including Chrome's own page for one without a body (`ERR_HTTP_RESPONSE_CODE_FAILURE`) | success | The page loaded; `navigate` waits for its `load` |
| `navigate` to a download, or to a 204/205 response (both `ERR_ABORTED`) | success, at once | The page stays in place. Downloads are refused (`Browser.setDownloadBehavior` `deny`), so nothing is written to disk |
| `tap` or `type` at a point (or a node's action point) over a cross-origin frame that does not take input yet (P0-27a, protocol.md §7.1) | `not-interactable`, reason `unstable` (retryable) | `details.frame: 'not-taking-input'`, `details.point`. Only after the readiness wait: what `settle.maxWaitMs` left after the idle wait (one probe if nothing is left), else 1 s; also when the page keeps navigating that long. The probe moves the pointer; nothing is pressed |
| `type` into a target that is not a text field, or with no target while the focused element is not one | `not-interactable`, reason `not-editable` (not retryable) | `details.found`: `{ role, nativeType, name }`. Checked before the click and before the other checks |
| `type` into a disabled text field | `not-interactable`, reason `disabled` (retryable) | Whatever the requested checks, at its place in the §9.2 order |
| `type` into a read-only text field (`readonly`, `aria-readonly="true"`) | `not-interactable`, reason `disabled` (retryable) | `details.readOnly: true`; the message says read-only |
| `type` with no target while nothing has focus (`activeElement` is null, or a `body` that is not contenteditable) | `element-not-found` (retryable) | `details.focused: null`; no locator |
| `type` with no target while focus is inside a cross-origin frame | `unsupported` (not retryable) | `details.feature: 'cross-origin-frame'`. §7.4 counts such a frame as focused and has the driver check and type through the frame's own context; this driver does not attach to frame targets yet (WEB-4), so it cannot check the element and does not type blind |
| `type` with no target while focus is inside a closed shadow root (`activeElement` is the host of a closed root) | `unsupported` (not retryable) | `details.feature: 'closed-shadow-root'`: page script cannot read the focused element, so the driver cannot check it |
| No browser found at launch | `unsupported` | `details.feature: 'browser'`, `details.searched` |
| Browser would not start | `app-not-running` | |
| Browser started but closed its DevTools pipe before answering (P0-27p) | `app-not-running` | See below. `details.exit`: `{ code, signal, afterMs }`, or `null` if it was still running; `details.installationChange` when its files changed |

**A browser that exits during startup (P0-27p).** When the browser closes its DevTools pipe
before the first answer, the launch waits (up to 1 s, ending as soon as both happen) for the
process to exit and for its stderr to end, then says in the error how it ended (exit code or
signal, and how many milliseconds after the spawn), that it printed nothing or what it
printed, and whether its installation changed on disk since just before the spawn: the
executable, and for a macOS app bundle its `Info.plist` version and its frameworks' version
folders (a symlink to the executable is resolved first). A change most likely means an update
replaced the browser in place while it started. On POSIX it also lists, from `ps`, other
running copies of the same executable (not their `--type=` child processes) and updater
processes (GoogleUpdater, Keystone, Microsoft AutoUpdate, matched on the program's file name),
with their PIDs and how long they have run only: no command-line argument of another process
ever goes into the message, since arguments can hold tokens. A cancel or the launch deadline
during this wait is answered at once, without these details. There is no retry: the launch
fails with that reason.

## Phase 0 limits

- One tab, main frame only: an `iframe` is a leaf node; frames are not searched (WEB-4).
  `type` without a target does follow focus into same-origin frames; focus in a cross-origin
  frame gives `unsupported` (see above).
- `css` and `xpath` do not pierce shadow roots (WEB-4). `tree()` and `testId` do include
  open shadow trees.
- `settle` and `waitForIdle` watch DOM mutations of the document only, not inside shadow roots.
- Dialogs are not handled: an open `alert()`, `confirm()` or `prompt()` blocks page script,
  so calls time out until it is closed (WEB-4).
- No downloads, uploads or network interception yet (WEB-4, WEB-5). Downloads are refused.
- `tree()` fetches the whole accessibility tree each time: about 35 ms on a 400-node page and
  about 1.3 s on an 8,000-node page, most of it inside Chrome (see "Where `tree()` spends its
  time"). `find` does not (P0-06b).

## How `find` stays fast (P0-06b)

`find` (and `tap`/`type` with a locator target) answers from the page instead of from a full
`DOMSnapshot.captureSnapshot` + `Accessibility.getFullAXTree`, so its cost follows the number
of matches, not the size of the page:

1. One page script evaluates the locator and walks the normalised tree once (flat tree for open
   shadow roots, as the snapshot does) to get document order, the scope check and `searched`.
2. The driver applies `filter` and `nth` (`filter.enabled` fetches one partial accessibility
   node per candidate) and cuts to `max`.
3. A second script returns the selected matches and their ancestors with their DOM facts;
   `DOM.describeNode` and `Accessibility.getPartialAXTree` per element add backend IDs, roles,
   names and states. A third computes their text once the roles are known.

The result is a *partial snapshot*: it has a normal snapshot ID, counts toward
`snapshotRetain`, and holds the matches and their ancestors, so node refs, the staleness check,
scopes, retargeting and `ancestors` work as with `tree()`. Fields come from the same rules
(`elementRole`/`elementNode` in `tree.ts`); an integration test checks that every element on a
page full of edge cases gets exactly the node `tree()` gives it. `find` is not cut at 5,000
nodes: it searches the whole page (`truncated: false`).

Page script cannot see closed shadow roots, so `find` falls back to a full snapshot when:

- a `testId` find runs on a document that has a closed shadow root anywhere (scripted or
  declarative). A test ID inside a closed tree is found, and counts for `total`, `nth` and
  `searched`, exactly as in `tree()`. To know, a `testId` find checks the subtrees added since
  the last find, and reads the whole DOM with `DOM.describeNode` (`depth: -1`, `pierce`, no DOM
  agent) only when it cannot be sure (see "Incremental closed-root check" below). The whole
  read costs about 5 ms on a 400-node page and 90 ms on an 8,000-node page;
- a match's ancestor chain has a closed shadow root (`css` and `xpath` cannot match inside
  closed trees, as before);
- a scope cannot be reached from the page.

The page can change between the round trips of a find. The first script starts a
`MutationObserver` (document and open shadow roots: child lists and `slot` attributes), and
the later ones also check that candidates are still connected where the walk found them. If
anything moved, the driver asks again, up to three times, then answers from a full snapshot.
A changing page never makes `find` fail.

`filter.enabled` is decided in the page when it is certain (no `:disabled` element, no
`aria-disabled` attribute and no custom element on the candidate or its ancestors, since
custom elements can set `ariaDisabled` through `ElementInternals`, which page script cannot
read; or `aria-disabled="true"` on the candidate itself); only the other candidates get a
partial accessibility node. Bounds are rounded as the snapshot rounds them (enclosing
rectangle in 1/64 px).

Content that `content-visibility` skips (an off-screen `auto` section, a closed `<details>`,
`hidden="until-found"`) has no box on either path. The page scripts never measure it or read
its style, because that makes Chrome lay it out, and later `tree()` calls would see it.
`checkVisibility()` is only called with `contentVisibilityAuto: true`; without that option it
lays the content out as well.

Chrome keeps the layout objects of content it rendered once and skips now (a `<details>` opened
and closed again, an element switched to `content-visibility: hidden`), and `DOMSnapshot`
reports their old boxes and text. Since P0-06c `tree()` gives content that a closed `<details>`
or `content-visibility: hidden` (also `hidden="until-found"`) skips no box and no text, whatever
was rendered before, as `find` does; before, `tree()` called such content visible. The `open`
attribute alone does not decide: CSS can keep a closed `<details>` showing its content
(`::details-content { content-visibility: visible }`, a closing transition with
`allow-discrete`), so `tree()` asks the page about the first laid-out child of each closed
`<details>`, and `find` asks its children. A closed `<details>` whose content is text only is
treated as skipped.

**`content-visibility: auto` stays approximate on both paths (no sound fix found).** Whether
Chrome skips an `auto` element's content right now is not visible to page script without
laying it out, and `DOMSnapshot` reports stale layout for content that was rendered once and is
now far away. So:

- a text-only `auto` element (no child element with a box) is treated by `find` as skipped when
  it is more than half a viewport away from the visible area, Chrome's rule for content never
  rendered;
- content of an `auto` element that was rendered once and is now far away is skipped for `find`
  (`checkVisibility`) but keeps its old box, text and `scrollable` in `tree()`, as before
  P0-06c (`scrollable` is measured for it, as the DOM rects did);
- skipped `auto` content that was never rendered has no text and no box on both paths, also
  when the browser's own accessibility mode is on (an assistive technology is running, or
  `--force-renderer-accessibility`). In that mode Chrome gives such content layout objects for
  its accessibility tree without laying them out; `DOMSnapshot` reports each with an empty box
  at the top-left corner of the viewport, and `tree()` treats an `auto` element whose layout
  objects below it all look like that as skipping its content (P0-27k; before, `tree()` gave
  that text and `find` did not). Nothing in it counts as scrollable, and `tree()` does not
  measure it (that would lay it out).
- Chrome's page content extraction for AI features (`AnnotatedPageContentExtraction`, `Glic`)
  lays out skipped `auto` content about a second after each page load settles, with no script
  involved; that content then counts as rendered once (see above). The launcher turns both
  features off (P0-27k). In a profile the launcher owns that changes nothing a test can see
  (Gemini in Chrome and the AI page-content features are not used there), and it saves that
  second of background layout per load, which also keeps page timings steadier. A
  `--disable-features` or `--enable-features` in `args` is merged into the launcher's flags
  (Chrome obeys only the last copy of each); a feature named in `--enable-features` is taken out
  of the launcher's list. A browser the driver did not launch may still run the extraction.
  This is also the likely cause of P0-27h's Windows failure: the same symptom appeared 7 times
  in 10 under load on Linux and went away with the two features off, but no Windows run has
  confirmed it yet.

Options checked that do not work: the `contentvisibilityautostatechange` event (fires after the
state changed, and a forced layout such as `DOMSnapshot`'s changes the state first), paint
order in `DOMSnapshot` (unchanged for stale content), and falling back to a full snapshot
whenever skipped `auto` content is involved (sound, but most finds on the long pages that use
`content-visibility: auto` would then cost a full snapshot).

**Cost of the closed-root check.** Until P0-06d, a `testId` find on a large page cost about
95–120 ms instead of about 15 ms, because of the whole-DOM `DOM.describeNode` that keeps it
exact. Since P0-06d the check reads only what was added since the last find (table below);
`css` and `xpath` finds never pay it.

Median latency, headless Chrome 153 on a 2-core Linux container (`pnpm --filter
@prismtest/web bench`, 30 iterations):

| Call | 406 nodes, before | after | 8,006 nodes, before | after |
| --- | --- | --- | --- | --- |
| `find(css)` | 47.4 ms | 4.8 ms | 1560 ms | 57.2 ms (2,001 matches) |
| `find(css)`, `filter.enabled` | 46.3 ms | 6.0 ms | 1767 ms | 49.7 ms |
| `find(testId)` | 37.7 ms | 13.0 ms | 1446 ms | 116.3 ms |
| `find(testId)` + `tap(node)` | 47.2 ms | 17.0 ms | 1416 ms | 123.7 ms |
| `find(css)` + `tap(node)` | 44.1 ms | 16.7 ms | 1407 ms | 33.3 ms |
| `tap(testId locator)` | 50.0 ms | 17.2 ms | 1378 ms | 127.5 ms |
| `tree()` | 39–52 ms | 44–54 ms (unchanged) | 1344–1649 ms | 1595–1771 ms (unchanged) |

`testId` rows include the closed-shadow-root check above, before P0-06d.

P0-06d, the incremental closed-root check. Median of 50, Chrome for Testing 158 headless on a
2-core Linux container, `BENCH_PAGES=small,large pnpm --filter @prismtest/web bench`; the two
builds were run one after the other, twice (run 1 / run 2):

| Call | 406 nodes, before | after | 8,006 nodes, before | after |
| --- | --- | --- | --- | --- |
| `find(testId)` | 10.1 / 9.9 ms | 4.5 / 5.9 ms | 92.6 / 96.4 ms | 10.3 / 12.1 ms |
| `find(testId)`, last row | 9.7 / 9.1 ms | 4.1 / 5.0 ms | 95.8 / 98.7 ms | 12.1 / 13.0 ms |
| `find(testId)` after adding a row | 10.8 / 9.9 ms | 5.2 / 10.5 ms | 102.4 / 102.0 ms | 15.9 / 17.1 ms |
| `find(testId)` + `tap(node)` | 16.8 / 32.6 ms | 16.5 / 17.0 ms | 100.1 / 108.4 ms | 30.9 / 30.5 ms |
| `tap(testId locator)` | 17.0 / 17.3 ms | 16.7 / 16.8 ms | 100.1 / 100.4 ms | 30.7 / 32.9 ms |
| `find(css)` (unchanged) | 4.6 / 5.0 ms | 3.8 / 7.2 ms | 39.8 / 41.7 ms | 39.4 / 43.5 ms |

The "after adding a row" row appends one element before each find, so the find describes one
added subtree (it includes the 0.1–0.3 ms `Runtime.evaluate` that adds it). A tap costs one or
two 16.7 ms frames (see below), which is why `find` + `tap` lands at about 31 ms. A page that
keeps a closed shadow root is answered from a full snapshot, as before (about 1.4 s on the
large page, unchanged).

Follow-ups for `find`:

- The walk calls `MutationObserver.observe` once per open shadow root it meets, on every
  find. That is cheap for a few roots but grows with pages built from many shadow hosts;
  measure on such a page, and observe shadow roots lazily if it shows.

## Where `tree()` spends its time (P0-06c)

Measured on the 8,006-node bench page (headless Chrome 153, 2-core Linux container):

| Part | Time | Notes |
| --- | --- | --- |
| `Accessibility.getFullAXTree` | 1.1–1.4 s, 10.7 MB | Inside Chrome: about 870 ms building 30,010 accessibility nodes (10,001 `StaticText` and 10,001 `InlineTextBox` among them, which the driver does not use) and about 220 ms serialising them. No CDP option leaves those out; `Accessibility.enable` does not make it faster |
| `DOMSnapshot.captureSnapshot` with DOM rects | 225–275 ms | About 120 ms without DOM rects: the offset, scroll and client rects of every node cost as much as the rest |
| JSON parsing in Node | about 60 ms | Both answers |
| Mapping (`buildSnapshot`) | 35–60 ms | Not worth a rewrite |

Both captures run one after the other on the page's main thread, so dropping the DOM rects
saves most of their cost. `tree()` now captures without them and reads `scrollWidth`,
`clientWidth`, `scrollHeight` and `clientHeight` only for elements with a scrolling
`overflow`: one `DOM.resolveNode` each, then one `Runtime.callFunctionOn`, queued behind the
accessibility tree. That costs about 75 µs per scroll container (2,000 cost about 150 ms,
more than the rects), so after a capture that found more than 200, the next capture asks for
DOM rects again, and goes back to none below 100. The first `tree()` on such a page pays for
the reads; later ones cost what they did before P0-06c.

The sizes are read after `DOMSnapshot` answers, not atomically with it: a page that changes a
scroll container in between reports its newer sizes, as the accessibility tree, a separate
command too, already reports a slightly later page than `DOMSnapshot`.

The read runs in an isolated world (`Page.createIsolatedWorld`), so page script that redefines
`scrollHeight`, `checkVisibility` or `Array.prototype.map` changes nothing, and each call uses
an object group of its own. An integration test checks on several pages (scroll containers in
open and closed shadow roots, a `textarea`, a list box, the recorded fixture page, the
8,000-node page cut at 5,000 nodes and not, 300 scroll containers, a hostile page, scroll
containers in `content-visibility: auto` content rendered once and scrolled away) that the
snapshot is exactly the one built from a capture with DOM rects.

Median of 30 (`pnpm --filter @prismtest/web bench`, `main` and this branch run back to back;
the container was about 1.3 times slower than for the P0-06b table). `scrollers` is the
8,006-node page with every row a scroll container. The `find` and `tap` rows do not change by
design and show the noise of the machine:

| Call | 406 nodes, before | after | 8,006 nodes, before | after | `scrollers`, before | after |
| --- | --- | --- | --- | --- | --- | --- |
| `tree()` | 62.2 ms | 54.5 ms | 1915 ms | 1716 ms | 1880 ms | 2033 ms |
| `find(css)` | 5.2 ms | 8.5 ms | 58.0 ms | 70.9 ms | 75.7 ms | 66.4 ms |
| `find(testId)` | 15.3 ms | 15.2 ms | 149.4 ms | 159.9 ms | 171.4 ms | 164.6 ms |
| `tap(testId locator)` | 33.3 ms | 33.3 ms | 159.3 ms | 197.3 ms | 174.1 ms | 197.1 ms |
| `find(testId)` + `tap(node)` | 33.3 ms | 33.2 ms | 168.8 ms | 185.7 ms | 201.3 ms | 191.1 ms |
| `find(css)` + `tap(node)` | 17.1 ms | 16.6 ms | 33.4 ms | 33.8 ms | 49.4 ms | 47.3 ms |

Back-to-back runs on this machine vary by about 10 %. Alternating `tree()` calls of both
versions in one process (20 each, order swapped every call) gave: 8,006 nodes 1999 ms before,
1826 ms after; `scrollers` 1979 ms before, 2001 ms after (DOM rects from the second call on;
the first call took 2324 ms).

The rest of `tree()` on large pages is Chrome's accessibility tree. Role and text locators
resolve on `tree()` (core's matcher, protocol §3.2), so they cost about as much.

## Role and name in the browser: `queryAXTree` (P0-06c prototype, not used)

`node bench/query-ax.mjs` (after a build) measures `Accessibility.queryAXTree` and prints where
its answers differ from core's matcher on `tree()`. The driver does not use it: role and text
still answer `unsupported`, so core matches them on `tree()`.

| Page | `tree()` | `queryAXTree` role | role + name | one `<li>` subtree |
| --- | --- | --- | --- | --- |
| 406 nodes | 33–90 ms | 16–22 ms | 16 ms | 17 ms |
| 8,006 nodes | 1.2–1.6 s | 700–980 ms | 730–900 ms | 17 ms |

`queryAXTree` waits for a frame (16.7 ms at least) and walks the whole accessibility tree below
its node, so on a whole page it saves less than half of `tree()`, and on a large page it stays
far from 50 ms. Scoped to a small subtree it is cheap.

Gaps against core's matcher (all shown by the script's `gaps` page):

- **Roles:** Chrome's roles, not the protocol's. `cell` needs `cell`, `gridcell`,
  `columnheader` and `rowheader`; `image` needs `img` and `image`; `grid`, `dialog`,
  `menuitem`, `option`, `listbox` and `document` also map from several Chrome roles. Roles that
  come from the parent (`listitem` for a generic child of a list, `tab` for a button in a
  tablist) are not there at all.
- **Hidden nodes:** nodes without a usable accessibility node (`display: none`,
  `aria-hidden`) are in `tree()` with their implicit role and count for `total`, `nth` and
  `searched`; `queryAXTree` does not return them.
- **Names:** `accessibleName` is an exact, case-sensitive match on the raw name; core matches
  after §3.4 normalisation, case-insensitive substring by default, or a regex. A driver would
  query by role only and match names itself.
- **`text`, the `text` → `name` fallback, the innermost rule, `and`/`or`/`within`, filters:**
  none exist in the browser; they need the matches' subtrees and the whole pool.
- **Frames:** it crosses into same-process iframes, which `tree()` keeps as leaves.

Proposal for core-engineer and the maintainer (nothing changed):

**The decision for the maintainer: hidden nodes.** Every role has an implicit mapping, so any
role locator can match a node `queryAXTree` never returns (`display: none`, `aria-hidden`,
`visibility: hidden`), and those count for `total`, `nth` and `searched`. A rule like "answer
`unsupported` when the locator could match such a node" would therefore always apply. There
are two real options:

- **A. Change core:** role locators match only nodes with a usable accessibility node (what
  assistive technology sees), on every platform. Then the browser's answer is complete. This
  changes `by.role` results today (a `display: none` button no longer matches without
  `filter.visible`), so it is a protocol change (§3.3) with conformance fixtures, not a driver
  detail.
- **B. Keep core's rule, and the driver proves there is no hidden match:** after
  `queryAXTree`, a DOM walk in the page counts the elements whose implicit or explicit role
  maps to the requested role and that have no usable accessibility node; only when that
  count is zero is the browser's answer complete. The walk costs about 4 ms per 8,000
  elements (the `find` walk), cannot see closed shadow roots (which then need the full
  `tree()`), and parent-derived roles (`listitem`, `tab`) need the walk to know the parent's
  role, so they stay on `tree()`.

Either way, also needed:

1. Protocol §3.2 wording: "A web backend MAY resolve a `role` leaf (with or without `name`)
   through `Accessibility.queryAXTree` on the scope's subtree, querying every Chromium role
   that maps to the requested protocol role. It MUST drop results inside frames the context
   does not include (`queryAXTree` descends into same-process iframes), MUST then apply name
   matching, `filter`, the innermost rule and `nth` with the canonical matcher on a partial
   snapshot of the candidates and their ancestors, and MUST answer `unsupported` for a locator
   that holds a `text` leaf, a parent-derived role, or (option B) when hidden candidates exist."
2. Core: export the canonical matcher so a driver can run it on a partial snapshot (matches,
   ancestors, subtree text) with the same results as `findInSnapshot`, plus a conformance
   fixture that runs both on the same page.
3. Where it pays: `within(scope, role …)` with a small scope (17 ms against a full `tree()`),
   and role locators on small and medium pages (about 3 times faster). On whole large pages
   the browser's accessibility tree stays the cost; a scoped `tree({ root })` that fetches only
   the subtree's accessibility nodes would help there more.

## Incremental closed-root check (P0-06d)

A `testId` find has to know whether the document has a closed shadow root anywhere. Since
P0-06d it answers from what changed since the last find, and reads the whole DOM only when it
cannot be sure. The code is in `src/closed-roots.ts`.

**How it works.**

- Before the first navigation, the launcher installs two scripts with
  `Page.addScriptToEvaluateOnNewDocument` (no `runImmediately`). They run in every new
  document of the tab, in every frame (`about:blank`, `srcdoc` and sandboxed frames too),
  before page script. A frame's contexts are made lazily, but always before any script can
  use the frame's realm:
  - one in the driver's isolated world (`prism`), which holds the document's state;
  - a hook in the main world.
- The hook wraps `Element.prototype.attachShadow` in a `Proxy`. After each attach it
  dispatches an event on the host (composed; the type holds a random per-session secret).
  Events cross realms, so an attach through a frame's `attachShadow` on an element of the main
  document reaches the main document's listener. The isolated world decides from the host: an
  open root (`host.shadowRoot` in the isolated world) is observed at once; any other attach
  (closed, or out of sight) marks the document dirty.
- The hook is written so page script running later cannot break it or slip past it:
  - it runs in strict mode, so `Error.prepareStackTrace` call sites give no hook function or
    receiver;
  - it captures every built-in it uses at call time while it installs;
  - the objects it hands to the engine (the `Proxy` handlers, the `Event` init dictionary,
    property descriptors) have a `null` prototype, so a getter or a trap added to
    `Object.prototype` (`get`, `bubbles`) can neither stop its events nor expose the
    unwrapped method.
- The isolated world runs a `MutationObserver` (child lists, subtree) on the document and on
  every open shadow root. A document observer does not see inside shadow roots. Open roots are
  found by the hook, by walking every added subtree, and by walking the whole document at each
  whole-DOM read. Records are taken at the next find.
- Each `testId` find calls the check in the isolated world, alongside the page walk.
  - **Dirty** (or not proven clean): the driver reads the whole DOM. The check first starts
    observing and drops the records, and the read comes after it, so nothing falls between.
  - **Clean:** the driver describes only the outermost added subtrees that are still in the
    document, each with `DOM.describeNode` (`depth: -1`, `pierce`). An unchanged page costs
    one call. The answer goes back to the page with the next check, tagged with the check's
    generation. The document stays clean only if that generation is still current (nothing
    marked it dirty since) and no closed root was found.

**When it reads the whole DOM.** The whole-DOM read is the fallback, so these cases are as
exact as before P0-06d:

| Case | Why |
| --- | --- |
| First find in a document, and the find after a closed root was found | Nothing proven yet |
| A closed attach, or an attach out of sight | The hook marked the document dirty |
| `document.readyState` is `loading` (a check then never counts) | The HTML parser attaches declarative roots (at the template's start tag) after it inserted the host, without a mutation record |
| A `stream*HTML*` method (`streamAppendHTMLUnsafe` and friends) ran, for the rest of the document | The streaming parser attaches declarative roots after it inserted the host, without a record (Chrome 158). The hook wraps every `stream*` method of the DOM prototypes and taints the documents it can reach |
| A child frame may be parsing (see "Frames" below); a check then never counts | That frame's parser can attach a declarative root to a node page script moved into the page; the page's `readyState` does not show it |
| For the rest of the document: `document.open`, `write` or `writeln` on another document starts a parser (that document is not loading, or has no browsing context), or `window.open` runs | A script-opened parser in a frame's document, or in a removed frame's document, which can still parse declarative roots, attaches roots to the nodes it inserted wherever they are. No CDP event shows such parsers. `window.open` is a page-side tripwire before the popup target appears |
| More than 512 added elements, or more than 64 outermost added subtrees, since the last find | The page added too much to describe it piece by piece |
| The isolated listener is gone (`document.open()` erases listeners) | A probe event at each check finds out; the listeners are added again |
| A document that existed before the scripts were installed (the launcher's initial `about:blank`) | Page script may hold the original `attachShadow` |
| For the rest of the session: another page target appears (`Target.setDiscoverTargets`), such as a popup with or without an opener, or another tab | Its realms never ran the hook, and `window.opener` or a named target lets them reach the page. In Chrome 158 the popup's `targetCreated` event arrives before the answer to the command that opened it, so the check after it already reads the whole DOM. Frames, workers, worklets and Chrome's own WebUI (`browser_ui` targets such as the omnibox popup, which Chrome creates at launch on CI) do not count: none of them can reach the page's DOM |
| For the whole session: launch flags that may load extensions, or scripts that could not be installed | Extensions' isolated worlds never run the hook. The flag test is deliberately broad: any flag that mentions extensions counts, and only the exact `--disable-extensions` (already a launcher default) is exempt |

**Frames.** The driver follows every child frame from CDP events, because page script cannot:

- `window.frames` leaves out iframes inside shadow trees;
- a frame's contexts are made lazily, so a frame with no script of its own never runs the
  isolated-world script while it parses. A first version that had each frame register itself
  with the top document missed a same-origin frame loading from the network.

How it works:

- **Which sessions.** The launcher's page session auto-attaches to frame targets
  (`Target.setAutoAttach`, `waitForDebuggerOnStart`), and each child session auto-attaches to
  its own frame targets. A frame target stays paused until frame and lifecycle events are on
  in its session, and it counts as parsing from the moment it is attached. This covers a frame
  of the page's origin inside a cross-site frame (A > B > A), which is a target of its own
  that page script can reach through `frames[0].frames[0]`. Other auto-attached targets
  (workers) are resumed and detached at once.
- **The auto-attach setting is pinned.** `Target.setAutoAttach` replaces a session's whole
  setting. Any other code that calls it on the page session or on a frame target's session
  (WEB-4 frame or worker support, for example) must send `autoAttach: true`,
  `waitForDebuggerOnStart: true` and `flatten: true`, and no `filter` (see the limits below).
  Without `waitForDebuggerOnStart`, frame targets run before their frame events are on, and
  the check can miss a parser.
- **When a frame may be parsing.** Each frame's state is that of its latest event:
  - may be parsing: `Page.frameAttached`, `Page.frameStartedLoading`, a child
    `Page.frameNavigated`, or the `init` and `commit` lifecycle events;
  - done: the `DOMContentLoaded` lifecycle event of the frame's latest document,
    `Page.frameStoppedLoading`, or `Page.frameDetached`. The latest document is the
    `loaderId` that the frame's latest `init`, `commit` or `frameNavigated` named (P0-27o), so
    a late `DOMContentLoaded` from the frame's previous document does not end it. An event
    without a `loaderId` keeps the one its session named last; a `DOMContentLoaded` without
    one ends the frame.

  A frame belongs to the session that last started it. Only that session's events end it,
  because when a frame moves between processes, the old process's `frameDetached` (reason
  `swap`) or stop can arrive after the new one's start. A cross-site frame that navigates to
  the page's site therefore counts from the moment it commits in the page's process
  (`frameAttached`, `init`, `frameNavigated`).
- **Clearing.** A main-frame commit forgets every frame: a frame still loading in the old
  document gets no other event. A detached child session forgets its frames.

Declarative roots made by `setHTMLUnsafe`, `appendHTMLUnsafe` and `Document.parseHTMLUnsafe`
are attached in a fragment before it is inserted, so the insertion's record covers them.
`moveBefore` produces records too. A cross-site frame that navigates to the page's site runs
in the page's process, where the hook runs.

**Tests.** Each soundness rule has a real-Chrome test in `closed-roots.integration.test.ts`.
Each test first gets the document clean (checked with the cache's counters). Then it puts a
closed root holding a test ID into the page in the way the cache could miss, and expects the
find to count it:

- a root attached after the first find;
- a host attached while detached, then inserted;
- a host removed and added again;
- declarative roots from the parser and from `setHTMLUnsafe`;
- a streaming append split across two writes;
- open roots attached later, inside an added subtree, or present at load;
- attaches through `about:blank`, `srcdoc` and sandboxed frame realms, and from a cross-site
  frame that navigated to the page's site;
- `document.open()` with a declarative root, and with an attach through a frame realm;
- a find while the document is loading;
- a host inserted by a frame's parser and moved into the page:
  - while the frame loads from the network;
  - while a cross-site frame loads after navigating to the page's site;
  - while a frame of the page's origin inside a cross-site frame loads;
  - by a script-opened parser in the frame's document;
  - by a script-opened parser in a removed frame's document;
- `Object.prototype` getters and `Proxy` traps added by the page (`bubbles`, `get`);
- stack-trace access to the hook (`Error.prepareStackTrace`);
- many added subtrees (both limits);
- the initial `about:blank`;
- a popup's realm (the cache then stays off);
- a page that navigated away while a frame was loading, and a page whose src-less, `srcdoc`,
  same-origin and cross-site frames have loaded (both must become clean again).

Each rule was also checked by breaking it on purpose. Each of these makes its test fail when
removed:

- the loading rule;
- frame tracking: auto-attach, session ownership, the main-commit clear, and keeping to round
  1's three events (started, stopped, detached) each fail a frame test. `frameAttached`, `init`
  and child `frameNavigated` each cover the cross-site-to-same-site case on their own, so
  removing just one of them fails nothing;
- the parser-start taint;
- the stream hook and the attach hook;
- the popup rule;
- the three ways open roots are observed;
- the overflow limit;
- the `null` prototypes and strict mode.

Three rules are defence in depth that no test can tell apart:

- `document.open()`: the document's mutation observer keeps working, so the records of the
  rewritten content already cover what the erased listener misses;
- the hook's hello: the isolated world ignores a document where its script ran but the hook did
  not. That can only happen if a navigation commits between the two install commands, or where
  page script cannot run at all;
- the `window.open` tripwire: the popup's target event already arrives first.

**Limits.**

- The hook changes what page script can see:
  - `Element.prototype.attachShadow.toString()` gives `function () { [native code] }` instead
    of `function attachShadow() { [native code] }`, and the same goes for the `stream*`
    methods. `name` and `length` are kept;
  - each attach dispatches one event that page script cannot listen for (unknown type).
- Not covered, as before P0-06d (the whole-DOM read would see these, the cache does not):
  - realms the session cannot hook: extensions' isolated worlds (Prism launches with
    `--disable-extensions`; Chrome for Testing still runs two component extension service
    workers, which have no DOM);
  - other DevTools clients attached to the same browser.
- Android WebViews reuse the CDP attach code without the launcher, so they keep the
  whole-DOM read.
- Any other `page` target turns the check off for the rest of the session, including pages
  Chrome prerenders (speculation rules) or keeps for a prerender: on sites that prerender,
  every `testId` find goes back to the whole-DOM read (about 90 ms on 8,000 nodes).
- Out-of-process frames are paused when they start, until the driver has turned on their frame
  events (one round trip; at most 2 s if the browser does not answer). The page's workers and
  worklets are attached too, and resumed and let go at once, so each starts one round trip
  later than without the check. A `Target.setAutoAttach` filter that leaves them out does not
  work: in Chrome 158 a worker the filter excludes still waits for a debugger and never runs.
  The 2 s bound is a Node timer, and the setup and resume are sent from Node, so while the
  test's own Node event loop is blocked (a long synchronous computation), new frames and
  workers in the page wait for it.
- Memory held between finds, per document:
  - up to 512 added elements, kept alive until the next find even if the page removed them;
  - the observer's registrations on open shadow roots;
  - the IDs of frames that may be parsing, and the frame targets' sessions, per browser
    session.
- Each cross-site frame now costs a few CDP commands when it is attached, and while any frame
  loads (ads included), `testId` finds read the whole DOM.

A tap costs one or two 16.7 ms frames: input events are delivered on the next frame, so a
short `find` before it often fits in the same frame.

### Input readiness of out-of-process frames (P0-27a)

A cross-origin iframe runs in its own renderer, and Chromium routes input to it only once it
has the frame's hit-test data. Until then (often the first frames after `load`) a press over
the frame reaches the page that holds it, on the `<iframe>` element. Neither the frame's script
having run nor two of its animation frames guarantee the route (P0-27 measured 1 press in 200
in the parent after two frames). So before pressing at a point, the driver checks the route
itself, in the isolated world:

1. `elementFromPoint` at the point (through open shadow roots, and into same-origin frames)
   finds whether a frame whose document page script cannot read is drawn there. For a node
   target, the check script already reports this, so a node tap with no such frame pays nothing;
   a point tap pays one `Runtime.evaluate`.
2. If one is, a capturing `mousemove` listener goes on the window of the document holding the
   frame, the mouse moves to the point, and the listener says whether the move reached that
   document. Readiness is read from the absence of that event, so every probe is a real
   movement: when the pointer is already on the point (a retry, a second tap at the same point)
   or its position is unknown, it first steps 1 px off the point, before the listener is armed.
   A frame that takes input may therefore see one extra `mousemove` 1 px from the point. If it did not, the browser routed it into the frame, and the press follows without
   another move. If it did, the driver waits two animation frames and checks again, within what
   `settle.maxWaitMs` left (1 s without `settle`), and then fails as `not-interactable`/`unstable`.

Limits of the probe:

- **False "ready".** A page `mousemove` listener on the holding window, in the capture phase,
  added before the probe's and calling `stopImmediatePropagation()`, keeps the probe from seeing
  the move. The driver then presses at once, where the browser routes the press: as before
  P0-27a, into the parent page if the frame is not taking input yet.
- **No isolated world.** The probe runs only in the driver's isolated world, where page script
  cannot fake or hide its events. If `Page.createIsolatedWorld` fails (other than through a
  navigation), the driver does not probe in the page's main world: readiness is unknown and it
  presses as before P0-27a. Failing as `unstable` instead would fail every point tap on that
  page, with or without a frame, since the driver cannot even tell whether a frame is there.
- **`settle` on a page that never goes idle.** The idle wait then uses all of
  `settle.maxWaitMs`, and readiness gets a single probe: a frame not taking input at that
  moment fails the attempt as `unstable`, and core's auto-wait tries again. There is no floor,
  so the action never waits longer than `settle.maxWaitMs` allows (protocol.md §9.1).
- **A page that keeps navigating** (a redirect loop) during a point tap's probe fails as
  `unstable` once the readiness budget is spent; each new document gets a fresh probe until then.
- **Sandboxed frames** without `allow-same-origin` count as cross-origin even in the same
  process (page script cannot read them): they cost one probe, which passes at once.

Why not `Target.setAutoAttach` with per-frame sessions and a two-frame wait inside the frame:
that is the condition P0-27 found necessary but not sufficient, and the move above observes the
browser's routing decision directly, which the press then gets. It also needs neither frame
targets nor the DOM agent (`DOM.getNodeForLocation`). Not covered: an out-of-process frame
inside another out-of-process frame (only the outer one is checked; frame targets come with
WEB-4), and a frame whose first document has not committed yet.

### Focus leaving a fresh cross-origin frame (P0-27i, open)

On macOS CI (PR #59, before P0-27g), a press that focused the input of a fresh cross-origin
frame was followed, within a task, by the input losing focus. Nothing on Linux reproduces it:
no failure in 93 fresh-frame taps under load (6 busy loops on 2 cores), with the top page kept
busy, with focus moved into a same-origin frame before navigating, or with the press timed to
Chrome's page content extraction a second after load. The driver sends no focus command; its
press is `mouseMoved` then `mousePressed`/`mouseReleased`, and `type` with no target stops
before focusing anything when focus is in a cross-origin frame. So the cause is a focus change
inside Chrome. The likeliest one is a late page focus. After a navigation the new top document
can start without focus (`document.hasFocus()` false) and gets it from the browser shortly
afterwards. On Linux that comes about 20 ms after load, or with the first mouse move, so before
the press. If it arrives after the press, the top page's renderer may focus its own frame
before it learns that the frame took focus. That window-activation step is asynchronous on
macOS. The browser then moves focus back out of the frame.

The integration tests record what is needed to tell. The `/xframe` fixtures keep a focus
timeline of both documents: window focus and blur, `focusin`/`focusout`, visibility,
`pagehide`, the frame's load, `mousedown` and its input's focus and blur, each with its
`document.hasFocus()`. The tests merge it with the driver's CDP commands since the navigation,
by wall-clock time, each tagged with its session (`page`, `browser`, or `child <id>` for a
frame's own session), along with frame targets attaching and detaching. The P0-27c test fails
with it in the message. The P0-27a loop logs it
(`[chromium.integration] P0-27i: …`) whenever a fresh frame's input loses focus after its press,
or the press answer is not `focused`, without failing. Reading a failure:

| Timeline after `frame input focus (in press)` | Cause | Next step |
| --- | --- | --- |
| `top window focus`, then `frame input blur, relatedTarget=null`, then possibly `top focusin` (top had `hasFocus=false` at `top loaded`) | Late page focus, as above | Give the page focus before pressing into a cross-origin frame (for example `Emulation.setFocusEmulationEnabled` for headless sessions); needs a design note, since it changes `document.hasFocus()` for pages |
| `top window blur` with `top hasFocus=false`, then `frame input blur` | The whole page lost focus (another window or tab) | Find what opened or activated another window in the run |
| a driver command, then `top focusin <element>` and `frame input blur` | The driver or the test moved focus | Fix that command |
| `frame pagehide` or a second `frame loaded` | The frame navigated or reloaded | Find what navigated it |

In `/xframe/nested` the same-origin `srcdoc` frame between the two records nothing itself:
focus moving into it shows only as `top focusin IFRAME`, which is not the "driver or test
moved focus" row unless a driver command comes right before it.

## Scripts

- `pnpm --filter @prismtest/web test`: unit tests (recorded CDP fixtures, fake transport) and
  the real-browser integration test, which is skipped with a message when no browser is found.
- `pnpm --filter @prismtest/web bench`: action latency against a local browser (after `build`).
- `node packages/web/bench/query-ax.mjs`: the `queryAXTree` prototype (after `build`).
- `node packages/web/scripts/record-fixture.mjs`: re-records `src/fixtures/fixture-page.cdp.json`
  from `scripts/fixture-page.html` (after `build`).
