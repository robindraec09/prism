# Cloud device farms: own agents or Appium/WebDriver adapter (P0-11)

Task: P0-11 (spike). Requirement: CLD-1, input to CLD-2 and CLD-3. Owner: `project-manager`.
Facts are **as of 2026-11-27**, taken from the provider pages listed under [Sources](#sources). Decisive claims were re-checked on the same date during review. **§1 is the summary**: short answer, verdict table and gate input. Anything not stated on an opened page is marked **unverified**.

## 1. Summary

### 1.1 What an own-agent session needs

The PRD decision says Prism uses **its own agents where a farm allows them** and a **WebDriver/Appium compatibility adapter as the fallback, on farms only**. The protocol (`protocol.md` §4.3, §4.4, §11) needs three things for an own-agent session:

1. installing and starting our instrumentation APK (`am instrument`) or XCTest runner (`xcodebuild test-without-building`) on the device;
2. a host→device path to the agent's loopback port: `adb forward` on Android, usbmux on iOS;
3. no remote agent binding and no outbound connections from the agent (`protocol.md` §11.1, §11.7, resolved question Q12).

### 1.2 Short answer

No farm offers this on its **public, self-serve** plans. An own-agent session is possible, or may be, in one of two ways:

- **Remote device:** the farm bridges a real device to the user's machine as if it were plugged in over USB, giving local `adb` or usbmux.
  - At **BrowserStack and Sauce Labs** this is **Enterprise / private-device only** (documented).
  - At Kobiton, HeadSpin and Perfecto a bridge is documented, but the required plan is **unverified**.
  - At Google's Developer Device Platform it is pay-as-you-go but in preview. Local `adb` is documented; `adb forward` is **unverified**.
- **Remote host:** the farm runs our Node host on a machine wired to the device. In AWS Device Farm custom test environments, Android host ADB access and installing extra APKs are documented; `adb forward` is **unverified**.

Every farm in CLD-2 (BrowserStack, Sauce Labs, LambdaTest) needs the **Appium/WebDriver adapter** for ordinary accounts. **The adapter is therefore what CLD-2 actually needs. Own agents are an upgrade path, not the default.**

### 1.3 Verdict table

Legend: **Own agents feasible**: both protocol paths (install/start, plus `adb forward` or usbmux) are documented. **Partly feasible**: only on some plans, platforms or OS versions, or one link is unverified. **Adapter needed**: no documented host→device path, so use the Appium/WebDriver fallback.

| Provider / product | Android own agent | iOS own agent | Appium endpoint for fallback | Verdict | Evidence |
| --- | --- | --- | --- | --- | --- |
| **BrowserStack App Automate**, public devices | No. ADB limited to an allowlist through a custom executor; no `adb forward` | No | Yes (Appium, plus Espresso, XCUITest, Flutter, Detox on Android only, Maestro) | **Adapter needed** | [frameworks][bs-fw], [adb allowlist][bs-adb], [Maestro][bs-maestro] |
| **BrowserStack**, private devices (Custom Device Lab, Enterprise) | Tunnel documented: local `adb` and `adb forward`. But the tunnel exists only inside an App Automate Appium session, whose UiAutomator2 server may hold the UiAutomation connection our agent needs (§2.1) | `iproxy` documented (macOS); iOS 17+ unverified | Yes. The tunnel is anchored to an App Automate Appium session | **Own agents partly feasible, unverified**. Needs an anchor session that does not use UiAutomation; Enterprise only | [device tunneling][bs-tunnel], [tunnel + Appium][bs-tunnel-appium] |
| **BrowserStack App Live** (manual) | ADB shell tab, allowlisted commands only | No | n/a | Not an automation target | [App Live adb FAQ][bs-live-faq], [App Live adb][bs-live-adb] |
| **Sauce Labs Real Device Cloud**, public or self-serve | `adb shell` through `mobile:shell` only | No | Yes (Appium; Espresso and XCUITest through `saucectl`) | **Adapter needed** | [adb shell GA][sl-shell], [Espresso/XCUITest][sl-ex] |
| **Sauce Labs**, private devices (Enterprise: Real Device Access API / vUSB) | Yes. `access-api-connect` + `adb connect`; `adb forward` supported, `adb reverse` not | Partly. usbmuxd bridge (root, macOS or Linux); Xcode does not work on iOS 17+, libimobiledevice does | Yes, hosted or local Appium | **Own agents partly feasible** (Android yes; iOS ≤ 16 only via Xcode; Enterprise only) | [connect ADB/Xcode][sl-connect], [Access API][sl-api], [vUSB][sl-vusb], [local Appium][sl-local] |
| **Sauce Labs** emulators and simulators | No ADB bridge documented (**unverified**) | No | Yes (Espresso on emulators; XCUITest on simulators in beta) | **Adapter needed** | [Espresso/XCUITest][sl-ex] |
| **LambdaTest**, now **TestMu AI** (incl. HyperExecute) | No. ADB through a `lambda-adb` executor allowlist; manual ADB shell tab (private devices add `am instrument`); no local `adb` or `adb forward` documented | No | Yes (Appium, Espresso, XCUITest, Flutter, Detox and Maestro on HyperExecute) | **Adapter needed**. Whether HyperExecute containers get ADB is **unverified** | [rebrand][lt-rebrand], [frameworks][lt-mobile], [adb executor][lt-adb], [ADB shell][lt-shell], [tunnel][lt-tunnel], [HyperExecute][lt-hyex] |
| **AWS Device Farm**, custom test environment | Partly. Host has "ADB access to the device"; extra APKs are installed as "Extra Apps"; `adb shell` shown; `adb forward` **unverified** | Partly. macOS host with Xcode and a generated `.xctestrun`; host→device port forwarding **unverified** | Yes. Appium 2/3 on the host, plus a managed Appium endpoint (Nov 2025) | **Own agents partly feasible on Android (remote host; `adb forward` unverified)**; iOS partly | [custom env][aws-custom], [software][aws-sw], [test spec][aws-spec], [env vars][aws-env], [Maestro blog][aws-maestro], [Appium endpoint][aws-appium] |
| **Firebase Test Lab** | Batch instrumentation only (`am instrument -e` args, custom runner class); no host link during the run | Batch XCTest only | No | **Neither**. Also **deprecated, shutting down 2027-09-30** | [overview][ftl-overview], [gcloud flags][ftl-gcloud], [XCTest][ftl-xctest], [migration][ftl-migrate] |
| **Google Developer Device Platform** (Test Lab successor, preview) | Partly. Device Streaming connects remote physical devices to local `adb` (ADB over SSL); `adb forward` **unverified** | Not yet ("coming soon") | No | **Own agents partly feasible on Android (remote device; `adb forward` unverified)**; preview, billing required | [overview][ddp-overview], [android device remote][ddp-cli], [device streaming][ddp-stream], [migration FAQ][ftl-faq] |
| **Kobiton** | Yes per docs. virtualUSB exposes devices to local `adb` and Android Studio; `adb forward` not mentioned | Yes per docs. Xcode over virtualUSB; iOS 17.0–17.3 unsupported | Yes (Appium; vUSB and Appium sessions can combine) | **Own agents partly feasible**. Plan **unverified**; no video or device logs in vUSB sessions | [start debugging][kb-start], [set up][kb-setup] |
| **HeadSpin** | Yes. `hs connect` gives local `adb` (≥ 1.0.41); `adb forward` not mentioned | Yes per docs (Xcode, XCTest); iOS 17 "full toolset" not available | Yes (**unverified** in detail) | **Own agents partly feasible**. Plan and pricing **unverified** | [remote debugging][hs-debug], [hs tunnel][hs-tunnel] |
| **TestingBot** | No ADB access documented | No | Yes (Appium, Espresso, XCUITest, Maestro; Mobilewright through Appium) | **Adapter needed**. Free open-source plan includes real devices | [app automate][tb-app], [open source][tb-oss], [Mobilewright][tb-mw] |
| **Perfecto** | Yes per docs. DevTunnel gives `adb`, opened from the manual testing view | Yes per docs (`idevice_id`, Xcode) | Yes (**unverified** in detail) | **Own agents partly feasible**. Use during automated sessions and licence **unverified** | [DevTunnel][pf-devtunnel], [connect][pf-connect] |

No row reaches "own agents feasible" under the legend: every own-agent path has at least one unverified link or a plan restriction.

### 1.4 Gate input (phase-0 go/no-go)

The phase-0 gate asks whether the cloud-farm approach is feasible. Input from this spike:

| Path | Status as of 2026-11-27 | What would verify it |
| --- | --- | --- |
| **Own agents, Android** | Possibly feasible on **AWS Device Farm (remote host)** and **Google DDP (remote device, preview)** without an Enterprise contract. In both, local or host `adb` is documented but **`adb forward` to the agent is unverified**. On Sauce Labs it is feasible but Enterprise private devices only. On BrowserStack it is Enterprise only and blocked by the anchor-session question. | **Experiment E1**: a short paid trial on DDP and on AWS (inside the 1,000 free trial minutes). Install the P0-09 spike agent APK, start it with `am instrument`, `adb forward` to its port, run `hello` and one `tree.get`, and record round-trip latency. **Depends on P0-09** and on a human creating the accounts and secrets. |
| **Own agents, iOS** | Not feasible today on any farm: every bridge has an iOS 17+ gap, and AWS host→device forwarding is undocumented. | Revisit after P0-10. |
| **Appium/WebDriver fallback** | **Feasible everywhere**: every farm in scope exposes an Appium endpoint except Firebase Test Lab (shutting down) and DDP. | Covered by the CLD-2 work. A smoke test on TestingBot's OSS plan, once a human has created the account and secrets. |

**Suggested gate reading:** the cloud-farm approach is **feasible through the fallback**. Own agents on farms are a **conditional go**, pending E1. A negative E1 does not block the gate, because the PRD decision already names the fallback for farms that do not allow own agents.

## 2. Per-provider notes

### 2.1 BrowserStack

- **Frameworks:** App Automate supports "Appium, Espresso, XCUITest, Flutter and Detox (only Android)" ([FAQ][bs-fw]), plus Maestro on Android and iOS through a build API ([Maestro][bs-maestro]). Mobilewright is in beta ([Mobilewright][bs-mw]).
- **Own instrumentation:** Espresso runs accept up to five custom `instrumentationOptions` key/value pairs ([custom Espresso options][bs-espresso]). That would carry our port and token, but the host has no path back to the agent on public devices.
- **ADB:** Appium runs without `relaxed-security`, so `mobile: shell` is unsupported. A `browserstack_executor` `adbShell` runs only allowlisted commands (`settings`, `dumpsys`, `getprop`, …). "Currently, we support only those adb commands that have been mentioned in this guide." ([adb commands][bs-adb]). App Live has its own allowlisted ADB shell ([App Live adb][bs-live-adb]).
- **Device tunneling (Enterprise, Custom Device Lab only):** re-checked on 2026-11-27. "This feature is exclusively available for Custom Device Lab to ensure stability and security." "The device tunnel is anchored to a BrowserStack App Automate session." "You must include the `deviceTunnel: "true"` capability in your Appium configuration." Port forwarding is managed "with `adb forward` for android, and `iproxy` for iOS devices" ([getting started][bs-tunnel]). The integration guide says "Device Tunnel provides raw ADB and USB access to a remote device", and has a local Appium server install "the UiAutomator2 server APKs over the tunnel" ([Appium integration][bs-tunnel-appium]).
- **Anchor-session conflict (unverified, blocking):** on Android only one process can hold the UiAutomation connection. If the anchoring App Automate session starts a UiAutomator2 server, our agent's `am instrument` (UiAutomator-based) would fight over it or fail. Neither page says whether the anchor session starts UiAutomator2, whether an Espresso or idle session can anchor the tunnel, or whether `xcodebuild` works over it on iOS 17+. BrowserStack mode A therefore stays **unverified until there is an anchor session that does not use UiAutomation** (open question 3b).
- **Local testing tunnel:** BrowserStack Local runs device→host (the device reaches the user's network). Using it for the agent would mean the agent dials out, which `protocol.md` §11.7 forbids. Not used.
- **Status and artifacts (CLD-3):** REST `PUT /app-automate/sessions/{id}.json` sets `passed` or `failed` with a reason. `GET` returns `video_url`, `appium_logs_url` and `device_logs_url`, plus text, device, Appium and network (HAR) log endpoints ([sessions API][bs-sessions]).
- **Pricing for OSS:** A 2018 post offers open-source projects "free, unlimited access to all BrowserStack products … and App Automate", with 5 users/parallels ([blog][bs-oss]). Whether the programme still exists in 2026 is **unverified**. Applying needs a human.

### 2.2 Sauce Labs

- **Frameworks:** Appium; Espresso (real devices and emulators) and XCUITest (real devices; simulators beta) through `saucectl` ([Espresso/XCUITest][sl-ex], [saucectl CLI][sl-cli]). `saucectl` `testOptions` pass arbitrary `am instrument -e` pairs, `suites[].timeout` sets the suite timeout, real devices cap tests at 90 minutes, and `sauce.tunnel` attaches Sauce Connect ([Espresso config][sl-espresso]).
- **ADB shell:** `mobile:shell` has been GA since 2024-04-30 ([changelog][sl-shell]). It is command execution, not a port path.
- **Real Device Access API (Enterprise only):** "direct access to Sauce Labs' real device cloud" over HTTP/WebSocket. It covers sessions, app install, ADB shell, HTTP proxying, a hosted Appium server, MJPEG video and log sockets. "The Access API is available on Enterprise plans only." ([intro][sl-api]).
- **Connect page, re-checked 2026-11-27** ([connect][sl-connect]): marked "Enterprise Plans only". Low-level device access "is available on private devices only".
  - **Android:** `access-api-connect <session>` then `adb connect localhost:7001`. `adb forward` works: "This forwards localhost:40000 on your machine to port 50000 on the device". "adb reverse (device-to-host forwarding) is not supported".
  - **iOS:** replaces `/var/run/usbmuxd` (root, macOS or Linux). "On iOS 17+, libimobiledevice tools work but Xcode does not."
  - **HTTP forward:** a forward to `…/device/proxy/http/localhost/8100` exposes WDA for local Appium. Whether other device ports can be reached is **unverified** ([local Appium][sl-local]).
- **vUSB:** the same idea, Enterprise plus private devices, iOS 17 not supported. Its page was last updated 2025-05-26 ([vUSB][sl-vusb]).
- **Consequence for Prism:** Android own agents work on Enterprise private devices with the unchanged `protocol.md` §4.3 flow. The Access API session is a raw device reservation, not an Appium session, so the UiAutomation conflict in §2.1 is avoided as long as the Access API's hosted Appium server is not started in that session. iOS own agents need a way to launch the XCTest runner without Xcode on iOS 17+ (for example the CoreDevice/`devicectl` path, or a provider XCUITest run plus HTTP forward). That is **unverified** and belongs with the P0-10 iOS spike.
- **Status and artifacts:** `saucectl` reports results in the Sauce UI ([Espresso/XCUITest][sl-ex]). How Access API sessions appear on the dashboard (video, pass/fail) is **unverified** beyond the live video and log sockets.
- **OSS plan:** "Open Sauce" could not be confirmed, because the old announcement URL now redirects to a generic page. **Unverified.**

### 2.3 LambdaTest (TestMu AI since 2026-01-12)

- LambdaTest "rebranded to TestMu AI on January 12, 2026". "All existing LambdaTest logins, scripts, capabilities, and integrations continue to work", with the "Same API endpoints" ([rebrand][lt-rebrand]). Appium still uses `mobile-hub.lambdatest.com/wd/hub` ([real devices][lt-real]).
- **Frameworks:** Appium, Espresso and XCUITest ([mobile][lt-mobile]). The docs index also lists Flutter, Detox on HyperExecute, and Espresso/XCUITest on HyperExecute ([docs index][lt-llms]). The HyperExecute pages themselves could not be opened (see [blocked pages](#blocked-pages)).
- **ADB:** `driver.execute_script("lambda-adb", …)` runs a fixed list of commands. Private devices add `pm`, `am`, `setprop`; `adb forward` is not listed ([ADB commands][lt-adb]). The manual ADB Shell tab is allowlisted, and private devices add `am instrument` ([ADB shell][lt-shell]). No local ADB bridge is documented.
- **Tunnel:** cloud→local only, for reaching internal apps ([tunnel][lt-tunnel]).
- **HyperExecute:** "connects to the server nearest the device pool, deploys one container per parallelization slot" ([blog][lt-hyex]). Whether those containers have ADB or usbmux to real devices (an AWS-style remote host) is **unverified** and the most promising open question for this provider.
- **Mobilewright driver (beta):** the farm runs a third-party, non-Appium TypeScript framework, "Nothing is installed on the device apart from your app" ([Mobilewright][lt-mw]).
- **OSS:** 10 parallel HyperExecute sessions for open-source projects (post updated 2025-04-17). Real devices are not mentioned and current status is **unverified** ([blog][lt-oss]).

### 2.4 AWS Device Farm

- **Custom mode is the recommended mode.** The YAML test spec "gets converted to a shell script which gets executed on the test host machine" ([custom env][aws-custom], [migration][aws-migrate]). Phases are `install`, `pre_test`, `test` and `post_test`, and a non-zero exit in `test` fails the run ([test spec][aws-spec]).
- **Hosts:** `amazon_linux_2023` / `amazon_linux_2` for Android, with Platform-Tools (`adb`) and `$ANDROID_HOME`. `macos_tahoe` / `macos_sequoia` for iOS, with Xcode 16–27. `devicefarm-cli use node 24|22|…` selects Node, and `npm` is included ([software][aws-sw], [env vars][aws-env]).
- **Android own agent: partly feasible, `adb forward` unverified.** Re-checked 2026-11-27 in the 2026-11-06 Maestro post ([Maestro blog][aws-maestro]):
  - "AWS Device Farm provisions a real Android device and an Amazon Linux 2023 test host with ADB access to the device."
  - Maestro's driver APKs are uploaded as Extra Apps, and "AWS Device Farm installs these on the device before the test begins". So our agent APK (a single APK since P0-20) can be installed the same way. Starting them with `am instrument` from the test spec is not shown and is part of E1.
  - The test spec runs `adb shell appops set …`.
  - Neither the post nor the [extra files page][aws-files] shows `adb forward` or `adb install` from the test spec.

  Maestro, like Prism, pairs a host CLI with on-device driver APKs, which suggests a host↔device port path exists. That is **inference, not documented** (the post does not say how Maestro reaches its driver). If it holds, Prism ships the test project as the test package and runs `npx prism test` in the `test` phase. This is **remote-host mode**: the user's machine only uploads and collects. Experiment E1 (§1.4) checks it.
- **iOS own agent: partly feasible, unverified.** The macOS host "dynamically connect[s] to iOS devices". `$DEVICEFARM_XCUITESTRUN_FILE` is generated from the uploaded app and test package ([iOS hosts][aws-ios], [XCUITest env][aws-xcui]). Shipping our runner as the XCUITest package looks possible. Whether the host can reach the runner's loopback port (usbmux/`iproxy`), and how Device Farm signs the runner, is not documented.
- **Fallback:** Appium 2/3 on the host ([software][aws-sw]). Since 2025-11-21 there is also a managed Appium endpoint for interactive runs from a local machine ([announcement][aws-appium]). Remote access sessions can "Connect to an Appium Endpoint"; ADB is not mentioned ([remote access][aws-remote]).
- **Limits:** a 150-minute hard limit per automated run and per remote session; 4-minute limit per Appium command; video and device logs capped at 1 GB each; custom-mode artifacts 1 GB cumulative; 4 GB per run ([limits][aws-limits]).
- **Artifacts and status (CLD-3):** files in `$DEVICEFARM_LOG_DIR` come back as "Customer Artifacts" through `ListArtifacts`. Custom mode live-streams client logs and video ([test spec][aws-spec], [custom env][aws-custom]). Pass/fail is the exit code of the `test` phase.
- **Pricing:** first 1,000 device minutes free (one-time), then $0.17 per device minute. Unmetered slots cost $250 per slot per month; private devices start at $200 per month ([pricing][aws-pricing]). No OSS programme found.

### 2.5 Firebase Test Lab and Google Developer Device Platform

- **Test Lab:** Android instrumentation, Robo and Game Loop; iOS XCTest ([overview][ftl-overview], [XCTest][ftl-xctest]). `--environment-variables` are passed as `am instrument -e` extras, `--test-runner-class` is allowed, and runs are limited to 45 min (physical) or 60 min (virtual) ([gcloud][ftl-gcloud]). Runs are batch-only with no host link, so Prism could only run a self-contained suite on the device, which the protocol does not support. The Spark plan gives 10 virtual and 5 physical runs per day; Blaze costs $5 per physical and $1 per virtual device hour ([pricing][ftl-pricing]). **Test Lab "will be fully shut down as of September 30, 2027"** ([migration][ftl-migrate]). **Do not target it.**
- **Developer Device Platform (preview):** includes "Device Streaming API: … remote physical and virtual Android devices, including ADB access". iOS is "coming soon", and a paid Google Cloud account is required ([overview][ddp-overview]).
  - **Connecting (re-checked 2026-11-27):** `android device remote create <codename>/<api>` "reserves physical Android devices hosted in Google data centers and connects them to adb on your machine, so that you can install, run, and debug apps on real hardware you don't have" ([CLI][ddp-cli]). The Android Studio guide says devices connect "using an ADB over SSL connection", and "the tools you use every day over ADB work seamlessly with device streaming" ([device streaming][ddp-stream]). Neither page mentions `adb forward` or `am instrument`, so both are **unverified**, and E1 checks them.
  - **Pricing:** matches Test Lab until 2027-04-30. Pricing after that date is not published, and billing is required ([FAQ][ftl-faq]). The Android Studio page still says streaming is "available to you to try at no cost" on the Spark plan ([device streaming][ddp-stream]). The two pages disagree, so the current free allowance is **unverified**.

### 2.6 Optional providers

- **Kobiton:** virtualUSB makes devices appear in Android Studio and Xcode. iOS 15–16 and 17.4+ are supported, 17.0–17.3 are not. "Video, device logs, and Session Explorer are not available for virtualUSB sessions" ([start debugging][kb-start]). Requires admin rights and runs on macOS 12+, Windows 10+ and Linux (CLI only). Plan requirements are not stated ([set up][kb-setup]).
- **HeadSpin:** `hs connect -t <token> SELECTOR` exposes devices to local `adb` and Xcode. iOS 17 lacks the full toolset ([remote debugging][hs-debug]). `hs tunnel` runs device→local network ([hs tunnel][hs-tunnel]). Devices can also be brought in as BYOD ([BYOD][hs-byod]). Plans are not stated.
- **TestingBot:** Appium, Espresso, XCUITest, Maestro, real devices plus emulators and simulators, EU datacentre, with a tunnel. No ADB access is documented ([app automate][tb-app]).
  - The **free open-source plan** includes real devices and app automation, with no monthly cap and 2 parallel sessions. It requires a public repo with an OSI licence, non-commercial and active ([open source][tb-oss]). **Eligibility criteria are verified; whether Prism qualifies must be confirmed by a human applying.**
  - Its Mobilewright driver runs over Appium sessions on TestingBot's hub ([Mobilewright][tb-mw]), the same design as Prism's fallback.
- **Perfecto:** DevTunnel lets you use Perfecto devices "as if they were connected … over USB": `adb` (with `-s`) on Android, `idevice_id` / Xcode on iOS. It is opened from the Manual Testing view ([DevTunnel][pf-devtunnel], [connect][pf-connect]). Automated-session use and licensing are **unverified**.

## 3. What this means for Prism

### 3.1 Three integration modes

| Mode | How the agent is reached | Providers (as of this note) | Impact |
| --- | --- | --- | --- |
| **A. Remote device** (own agents) | The farm's bridge gives the **local** host an `adb` serial or a usbmux device; Prism runs the unchanged `protocol.md` §4.3/§4.4 flow (`am instrument`, `adb forward`, usbmux) | Sauce Labs (Enterprise private devices, Android); Google DDP (Android, `adb forward` unverified); BrowserStack (Enterprise, anchor-session conflict unverified); Kobiton, HeadSpin, Perfecto (plans unverified) | No protocol change. The agent still binds `127.0.0.1` and the token is still required. Round trips are slower than the local budget in `protocol.md` §9.4 |
| **B. Remote host** (own agents) | Prism's Node host and runner run **on the farm's host** next to the device; the local CLI uploads a bundle and fetches results | AWS Device Farm custom environment (Android, `adb forward` unverified; iOS unverified); maybe HyperExecute (unverified) | No protocol change, but it **affects core**: CORE-1 `launch()` must work for a run started remotely, the runner must work headless in a farm job, and reports from several farm jobs must be merged into one report. This **needs a `core-engineer` design note and a human decision** before any CLD-2 work on mode B |
| **C. WebDriver fallback** (adapter) | Prism's `cloud-*` adapter speaks W3C WebDriver/Appium HTTP to the farm hub (UiAutomator2 / XCUITest drivers) | Every farm with Appium: BrowserStack, Sauce Labs, LambdaTest, TestingBot, AWS (managed endpoint), Kobiton, HeadSpin, Perfecto | Separate backend. Maps page-source XML to the normalised tree (`protocol.md` §2, §3.5) and runs actionability checks host-side; lower fidelity and slower |

This confirms Q12. **None of the modes needs remote agent binding**, because every own-agent path considered ends in `adb forward` or usbmux to the device's loopback. `protocol.md` §11.8 can be closed as "not needed". If E1 fails, Prism falls back to mode C on those farms; it does not reopen remote agent binding, and `protocol.md` §11.8 stays closed. Device→host tunnels (BrowserStack Local, Sauce Connect, LambdaTest tunnel, `hs tunnel`) would need the agent to dial out, against `protocol.md` §11.7. Keep that rejected.

### 3.2 What the CLD-1 interface must support

1. **Capability discovery per provider, plan and device:** which modes (A/B/C) are available, platforms, OS versions, real or virtual, private or public. It must also be able to report "mode A available only on private devices" ahead of time, not fail at run time.
2. **Allocate / release:** device selection by name, OS version and ID, or by pool; region (Sauce US/EU, AWS region); queueing and wait timeouts; keep-alive or idle limits (Sauce sessions time out, AWS has a 150-minute hard limit).
3. **Upload:** app under test (`.apk`/`.aab`/`.ipa`). For mode A/B, also the Prism agent APK or the iOS runner (once per agent version, cached by hash). For mode B, a test-project bundle built from an **explicit allowlist** (configured test files, config and lockfile). It **excludes** `.env*`, credentials files, `.git`, `node_modules` caches and anything matching the secret patterns, and Prism prints the bundle manifest before uploading.
4. **Connect, returning one of:** `{ kind: 'adb', serial }`, `{ kind: 'usbmux', udid, socketPath }`, `{ kind: 'webdriver', url, capabilities }`, or `{ kind: 'remote-host', jobId }`. The Android and iOS drivers then reuse their local code for the first two kinds. The bridge process (e.g. `access-api-connect`, `hs connect`, `android device remote`) is started and owned by the adapter.
5. **Run:** mode B submits a job (e.g. a Device Farm test spec that runs `npx prism test`) and streams logs. Modes A and C run in-process.
6. **Fetch artifacts:** provider video, device logs and Appium logs (BrowserStack `video_url`, AWS `ListArtifacts`). Prism's own trace and video too, because some bridges record nothing (Kobiton vUSB: no video or device logs).
7. **Report status (CLD-3):** pass/fail plus reason, per session (BrowserStack `PUT …/sessions/{id}.json`; AWS through the `test` phase exit code; Sauce `saucectl` results).
8. **Secrets:** provider usernames, access keys and tokens come from env or config and are masked like the agent token (`protocol.md` §11.4). Masking covers:
   - local logs and reports;
   - **logs streamed from or stored on the farm** (mode B job output, AWS customer artifacts);
   - **credentials embedded in WebDriver hub URLs** (`https://user:key@hub…`, mode C) wherever a URL is logged, traced or shown in errors.

   Bridges that need root or admin (Sauce iOS, Kobiton, BrowserStack) must be called out in `prism doctor`.

### 3.3 Recommendation

1. **Build mode C (WebDriver fallback) first for CLD-2.** It is the only path that works on all three named providers (BrowserStack, Sauce Labs, LambdaTest) without an Enterprise contract. Order: **BrowserStack → Sauce Labs → LambdaTest**. Use **TestingBot's free OSS plan** as the CI test bed, the only free real-device programme whose terms were verified. A human must confirm Prism's eligibility, create the account and add the CI secrets. Apply to BrowserStack's OSS programme too (human action; current status unverified).
2. **Run experiment E1 (§1.4) after P0-09**, then, if it passes, **build mode A for Android** against **Google Developer Device Platform** (pay-as-you-go, no sales contact, plain `adb`). The same code then serves **Sauce Labs Enterprise private devices** (Access API, not an Appium session) and, if their plans allow, Kobiton/HeadSpin/Perfecto, because they all end in a local `adb` serial. Only the bridge start/stop differs. BrowserStack is **not** in this list until open question 3b is answered.
3. **Mode B with AWS Device Farm (Android)** is the "own agents in CI at scale" option: no tunnel and 1,000 free trial minutes. It starts only after E1 passes on AWS and the `core-engineer` design for remote runs (§3.1) has been approved by a human.
4. **iOS own agents on farms: defer.** Every bridge has an iOS 17+ gap (Sauce: no Xcode over usbmux; HeadSpin: no full toolset; Kobiton: 17.0–17.3 unsupported). AWS iOS host→device forwarding is undocumented. Revisit after P0-10 proves how our runner is launched and reached on a real device. Until then iOS on farms uses mode C.
5. **Propose a PRD change (human decision).** CLD-2 should read: "BrowserStack, Sauce Labs, LambdaTest via the WebDriver adapter; own agents on AWS Device Farm (remote host, subject to E1) and on Android remote-device bridges (Google DDP subject to E1, Sauce Labs private devices)". This **adds two providers to CLD-2: AWS Device Farm and Google Developer Device Platform**. Drop Firebase Test Lab from any future list (shutdown 2027-09-30).

### 3.4 Risks

| Risk | Impact | Response |
| --- | --- | --- |
| Own-agent paths are Enterprise/private-device only at BrowserStack and Sauce Labs, and undocumented at LambdaTest | Most users get mode C, so the fallback's fidelity defines the farm experience | Treat mode C as a first-class backend with its own tests; document the fidelity gaps (actionability checks, tree from page source) |
| BrowserStack's tunnel exists only inside an App Automate Appium session; on Android its UiAutomator2 server may hold the single UiAutomation connection our agent's `am instrument` needs | BrowserStack mode A may be impossible even on Enterprise | Keep BrowserStack on mode C; ask BrowserStack for an anchor session that does not use UiAutomation (open question 3b). Sauce Access API and DDP are not affected (raw device reservations), as long as the Access API's hosted Appium server is not started |
| `adb forward` to the agent is unverified on DDP and AWS | The two contract-free own-agent paths may fail | Experiment E1 before any mode A/B build work |
| iOS 17+ CoreDevice traffic is not carried by farm usbmux bridges | No iOS own agents on farms for current devices | Depends on P0-10; keep iOS on mode C |
| Latency over bridges | The `protocol.md` §9.4 find+tap budget (local emulator) will not hold remotely | Measure in E1; use `delivery: artifact` and gzip (`protocol.md` §4.1); give remote timeouts their own defaults |
| Mode B moves the runner onto a farm host | Changes CORE-1 `launch()`, the runner and report merging; risk of uploading secrets | `core-engineer` design plus human decision first; allowlisted bundle with secret exclusion and masking of farm-side logs (§3.2) |
| Google DDP is in preview (Pre-GA terms, "limited support"); pricing after 2027-04-30 is not published, and billing is required | The mode A reference provider may change or become expensive | Keep the bridge layer provider-neutral so Sauce or others can stand in; re-check pricing before CLD-2 planning |
| Provider churn (LambdaTest rebrand, Firebase shutdown) | Adapters rot | One package per provider (`cloud-*`), contract tests against recorded responses, an "as of" date in docs |
| Terms of service for running custom instrumentation on shared devices | Account bans | Ask each provider before shipping mode A/B (open question 3a) |
| No provider video in some bridge sessions (Kobiton vUSB) | CLD-3 gap | Prism records its own video (`screenrecord`) and attaches it to the report |
| Cost: no verified free tier except TestingBot OSS (eligibility to be confirmed) and AWS trial minutes | Maintainers cannot test every provider | Human decision on budget; mock adapters in CI, real runs before releases |

### 3.5 Open questions for the maintainers

1. Approve the CLD-2 change in §3.3 item 5, which adds AWS Device Farm and Google DDP? (The PRD is human-only.)
2. Which accounts can we get, and who creates the secrets?
   - TestingBot OSS: criteria verified, Prism's eligibility not yet confirmed.
   - BrowserStack OSS: current status unverified.
   - AWS: trial minutes for E1.
   - Google Cloud billing for DDP (E1).
   - Any Enterprise contact at Sauce Labs or BrowserStack for private-device testing?
3. Should we ask the providers the following?
   - (a) Are custom instrumentation and XCTest bundles that open a loopback HTTP server allowed?
   - (b) BrowserStack: can a device tunnel be anchored to a session that does not use UiAutomation (an Espresso, XCUITest or idle session), so our agent's `am instrument` can hold UiAutomation? Until then BrowserStack mode A is unverified.
   - (c) LambdaTest: do HyperExecute containers get ADB to real devices?
   - (d) Sauce Labs: can the HTTP forward reach ports other than 8100?
4. Do we want a "Prism on farm" partnership route like the Mobilewright drivers that BrowserStack, TestMu AI and TestingBot shipped in 2026? This is a later, non-engineering decision.
5. Confirm that `protocol.md` §11.8 (opt-in remote binding) can be closed as "not needed" per §3.1 above.
6. Mode B: should `core-engineer` write a design note on remote runs (CORE-1 `launch()`, headless runner, report merging, bundle allowlist) before CLD-2 planning?

## 4. E1 runbook (P0-23)

Task: P0-23, approved by the maintainer on 2026-12-22. Requirement: CLD-1. Owner: `android-engineer`. Facts in this section are **as of 2026-12-22**. **Status: prepared, never run.** No account, secret or cloud resource exists for it yet, and nothing in this repository has called AWS or Google.

E1 answers one question per provider: **can the host reach our own agent on a farm device?** The probe runs the P0-09 start-up procedure one stage at a time and records which stage worked and how long it took. Stages: install the agent APK, `am instrument` up to the ready line, `adb forward tcp:0 tcp:7100`, `hello`, `session.start`, 30 × `tree.get` and 30 × `device.info`. A failed stage is recorded with its (masked) error, and the later stages are marked skipped, so a negative result still says which link broke.

| Piece | Path |
| --- | --- |
| Probe (Node, no dependencies): `e1.js probe` writes the report, `e1.js report` fills the results table (§5) | `packages/android/src/e1.ts` (tests: `e1.test.ts`) |
| AWS Device Farm: builds the test package, uploads, runs one device, downloads the report, deletes the uploads | `packages/android/scripts/e1/build-aws-package.sh`, `aws-devicefarm.sh`, `aws-testspec.yml` |
| Google DDP: reserves one device, runs the probe, cancels the reservation | `packages/android/scripts/e1/google-ddp.sh` |
| Workflow (manual only) | `.github/workflows/cloud-e1.yml` |

### 4.1 Mode per provider

- **AWS Device Farm, mode B (remote host).** Device Farm installs the agent APK, then runs the custom test spec on its Amazon Linux 2023 host next to the device. The host runs `node dist/e1.js probe --serial $DEVICEFARM_DEVICE_UDID` and writes the report to `$DEVICEFARM_LOG_DIR`, which comes back as a customer artifact ([test spec][aws-spec], [env vars][aws-env]). Device selection is a filter with `maxDevices: 1`: one Android 10+ phone, highly available, picked by Device Farm. No device pool has to be created.
- **Google DDP, mode A (remote device).** `android device remote create <codename>/<api>` reserves one physical device and connects it to the local adb. The CLI "starts a background process that forwards ADB traffic to a local port" ([remote device][ddp-remote]). The probe then runs on the GitHub runner, or on the maintainer's machine, against that serial.

### 4.2 Fail-safe design

- The workflow runs **only on `workflow_dispatch`**: never on push, pull request or schedule.
- Every job that can see a secret uses the GitHub environment **`cloud-e1`**. The maintainer protects it with required reviewers, so each such job waits for approval. Approvals are per job, and pending jobs can be approved together.
- A **gate job** checks that the secrets exist (presence only, never their values) and that the `accept_cost` input is ticked. Otherwise it prints a notice and every other job is skipped: no build and no cloud call. The scripts also exit before any cloud call when a variable is missing.
- **No static cloud keys.** AWS and Google credentials are short-lived (1 hour at most), obtained through GitHub OIDC, and scoped to this repository and the `cloud-e1` environment.
- **Nothing secret is printed.** The scripts never use `set -x`. ARNs, the job and run IDs and the pre-signed S3 URLs are masked with `::add-mask::`, and URLs reach `curl` on stdin, not on its command line. The agent token is masked as in the P0-09 launcher. The uploaded artifacts hold only the probe report and run metadata without ARNs or account IDs, because the repository is public. The Device Farm test-host log (`TESTSPEC_OUTPUT`) is **not** copied into the artifact; read it in the console.
- **Bounded spend.** AWS: `jobTimeoutMinutes=15` (the script refuses values outside 5–30), the run is stopped by `stop-run` on any exit before it completed, and the job's timeout is 60 minutes. DDP: one reservation, never extended (it starts at 15 minutes and ends by itself). The script cancels it on every exit path once it knows the reservation ID, and the job's timeout is 30 minutes. `concurrency: cloud-e1` allows one E1 run at a time and never cancels one in progress.

### 4.3 Exact steps: GitHub (once)

1. Merge this PR. The environment below allows `main` only, so the workflow cannot run from a branch.
2. Settings → Environments → **New environment** `cloud-e1`:
   - **Required reviewers:** the maintainer. Tick "Prevent self-review" only if a second maintainer exists.
   - **Deployment branches and tags:** "Selected branches and tags", add `main`.
3. Add the **environment secrets** below once the provider steps have produced their values. Either use Settings → Environments → `cloud-e1` → Add secret, or run `gh secret set <NAME> --env cloud-e1 --repo robindraec09/prism` (it prompts for the value, so the value stays out of shell history).

| GitHub secret (environment `cloud-e1`) | Value comes from | Sensitive? |
| --- | --- | --- |
| `AWS_E1_ROLE_ARN` | AWS step 4: `arn:aws:iam::<ACCOUNT_ID>:role/prism-e1-devicefarm` | Low (holds the account ID); kept secret so it is masked |
| `AWS_E1_DEVICEFARM_PROJECT_ARN` | AWS step 5: the project ARN | Low; masked |
| `GCP_E1_PROJECT_ID` | DDP step 1 | Low; masked |
| `GCP_E1_WORKLOAD_IDENTITY_PROVIDER` | DDP step 5: `projects/<PROJECT_NUMBER>/locations/global/workloadIdentityPools/github/providers/prism` | Low; masked |
| `GCP_E1_SERVICE_ACCOUNT` | DDP step 3: `prism-e1@<PROJECT_ID>.iam.gserviceaccount.com` | Low; masked |

None of these are passwords or keys: OIDC means there is no long-lived credential to leak. Do **not** create `AWS_ACCESS_KEY_ID`/`AWS_SECRET_ACCESS_KEY` or a service-account JSON key for E1.

### 4.4 Exact steps: AWS Device Farm

Device Farm exists only in **us-west-2**. Run these with an administrator profile in the AWS account that will pay. Every value in `<…>` is a placeholder.

1. **Account.** Create or choose the AWS account. Device Farm trial minutes apply once per account ([pricing][aws-pricing]).
2. **Budget alert** (before anything else). This alerts; it does not stop spending.

   ```sh
   aws budgets create-budget --account-id <ACCOUNT_ID> \
     --budget '{"BudgetName":"prism-e1","BudgetLimit":{"Amount":"10","Unit":"USD"},"TimeUnit":"MONTHLY","BudgetType":"COST"}' \
     --notifications-with-subscribers '[
       {"Notification":{"NotificationType":"ACTUAL","ComparisonOperator":"GREATER_THAN","Threshold":50,"ThresholdType":"PERCENTAGE"},
        "Subscribers":[{"SubscriptionType":"EMAIL","Address":"<maintainer email>"}]},
       {"Notification":{"NotificationType":"ACTUAL","ComparisonOperator":"GREATER_THAN","Threshold":100,"ThresholdType":"PERCENTAGE"},
        "Subscribers":[{"SubscriptionType":"EMAIL","Address":"<maintainer email>"}]}]'
   ```

   Console alternative: Billing and Cost Management → Budgets → Create budget → "Monthly cost budget", 10 USD, your email. Budget alerts lag actual usage by hours, so the job timeouts above are the real cap.
3. **GitHub OIDC provider** (once per account; skip if `aws iam list-open-id-connect-providers` already shows `token.actions.githubusercontent.com`):

   ```sh
   aws iam create-open-id-connect-provider \
     --url https://token.actions.githubusercontent.com --client-id-list sts.amazonaws.com
   ```

4. **Role for the workflow**, trusted only from this repository's `cloud-e1` environment. Save as `trust.json`:

   ```json
   {
     "Version": "2012-10-17",
     "Statement": [
       {
         "Effect": "Allow",
         "Principal": {
           "Federated": "arn:aws:iam::<ACCOUNT_ID>:oidc-provider/token.actions.githubusercontent.com"
         },
         "Action": "sts:AssumeRoleWithWebIdentity",
         "Condition": {
           "StringEquals": {
             "token.actions.githubusercontent.com:aud": "sts.amazonaws.com",
             "token.actions.githubusercontent.com:sub": "repo:robindraec09/prism:environment:cloud-e1"
           }
         }
       }
     ]
   }
   ```

   Then save the **minimum permissions** as `policy.json`. These are the eight Device Farm calls the script makes, limited to the E1 project's resources:

   ```json
   {
     "Version": "2012-10-17",
     "Statement": [
       {
         "Sid": "PrismE1DeviceFarm",
         "Effect": "Allow",
         "Action": [
           "devicefarm:CreateUpload",
           "devicefarm:GetUpload",
           "devicefarm:DeleteUpload",
           "devicefarm:ScheduleRun",
           "devicefarm:GetRun",
           "devicefarm:StopRun",
           "devicefarm:ListJobs",
           "devicefarm:ListArtifacts"
         ],
         "Resource": [
           "arn:aws:devicefarm:us-west-2:<ACCOUNT_ID>:project:<PROJECT_ID>",
           "arn:aws:devicefarm:us-west-2:<ACCOUNT_ID>:*:<PROJECT_ID>/*",
           "arn:aws:devicefarm:us-west-2::device:*"
         ]
       }
     ]
   }
   ```

   ```sh
   aws iam create-role --role-name prism-e1-devicefarm \
     --assume-role-policy-document file://trust.json --max-session-duration 3600
   aws iam put-role-policy --role-name prism-e1-devicefarm \
     --policy-name prism-e1-devicefarm --policy-document file://policy.json
   ```

   `<PROJECT_ID>` is the UUID at the end of the project ARN from step 5, so create the project first and attach the policy afterwards. **Unverified:** whether Device Farm authorises every one of these calls at the resource level as written. If a call is denied (the error names the action), widen only that action's `Resource` to `"*"`, keeping the action list as it is, and note it in the results.
5. **Project** with a default job timeout of 15 minutes:

   ```sh
   aws devicefarm create-project --region us-west-2 --name prism-e1 --default-job-timeout-minutes 15
   ```

   The `project.arn` it prints is `AWS_E1_DEVICEFARM_PROJECT_ARN`, and its last segment is `<PROJECT_ID>` for step 4.
6. Add `AWS_E1_ROLE_ARN` and `AWS_E1_DEVICEFARM_PROJECT_ARN` to the `cloud-e1` environment (§4.3).

**Run it locally instead (optional).** With an AWS profile holding the same permissions, build as the workflow's `build` job does, then run:

```sh
AWS_PROFILE=<profile> AWS_E1_DEVICEFARM_PROJECT_ARN=<arn> \
E1_APK=e1-bundle/agent-debug.apk E1_TEST_PACKAGE=e1-bundle/prism-e1-aws-test-package.zip \
E1_OUT=packages/android/.spike-out/e1 packages/android/scripts/e1/aws-devicefarm.sh
```

### 4.5 Exact steps: Google Developer Device Platform

DDP is in preview and needs a paid Google Cloud account with billing ([overview][ddp-overview]). The documented sign-in for the Android CLI is **`android auth login` in a browser**. The page mentions no service accounts or non-interactive use ([remote device][ddp-remote]). **So whether the workflow's federated credentials work is unverified.** The workflow tries them and stops *before reserving anything* if `android auth status` fails. In that case, use the local run in step 7, which is the documented path.

1. **Project and billing:**

   ```sh
   gcloud projects create <PROJECT_ID>                  # or reuse a project
   gcloud billing projects link <PROJECT_ID> --billing-account=<BILLING_ACCOUNT_ID>
   gcloud services enable devicestreaming.googleapis.com testing.googleapis.com \
     iamcredentials.googleapis.com sts.googleapis.com --project=<PROJECT_ID>
   ```

   The first two APIs are the ones the DDP page names. The other two are needed for workload identity federation.
2. **Budget alert** (alerts only; it does not cap spending):

   ```sh
   gcloud billing budgets create --billing-account=<BILLING_ACCOUNT_ID> \
     --display-name=prism-e1 --budget-amount=10USD \
     --filter-projects=projects/<PROJECT_ID> \
     --threshold-rule=percent=0.5 --threshold-rule=percent=1.0
   ```

   Console alternative: Billing → Budgets & alerts → Create budget, scope it to the project, 10 USD, alerts at 50% and 100%. Alerts go to the billing account's administrators by email.
3. **Service account with the minimum roles** that the DDP page lists for the Android CLI: Device Streaming Admin and Service Usage Consumer ([remote device][ddp-remote]):

   ```sh
   gcloud iam service-accounts create prism-e1 --project=<PROJECT_ID> --display-name="Prism E1"
   for role in roles/devicestreaming.admin roles/serviceusage.serviceUsageConsumer; do
     gcloud projects add-iam-policy-binding <PROJECT_ID> \
       --member="serviceAccount:prism-e1@<PROJECT_ID>.iam.gserviceaccount.com" --role="$role"
   done
   ```

   For a local run (step 7), give the maintainer's own Google account the same two roles instead.
4. **Workload identity pool**, limited to this repository and the `cloud-e1` environment:

   ```sh
   gcloud iam workload-identity-pools create github --project=<PROJECT_ID> \
     --location=global --display-name="GitHub Actions"
   gcloud iam workload-identity-pools providers create-oidc prism --project=<PROJECT_ID> \
     --location=global --workload-identity-pool=github \
     --issuer-uri=https://token.actions.githubusercontent.com \
     --attribute-mapping="google.subject=assertion.sub,attribute.repository=assertion.repository,attribute.environment=assertion.environment" \
     --attribute-condition="assertion.repository=='robindraec09/prism' && assertion.environment=='cloud-e1'"
   gcloud iam service-accounts add-iam-policy-binding \
     prism-e1@<PROJECT_ID>.iam.gserviceaccount.com --project=<PROJECT_ID> \
     --role=roles/iam.workloadIdentityUser \
     --member="principalSet://iam.googleapis.com/projects/<PROJECT_NUMBER>/locations/global/workloadIdentityPools/github/attribute.repository/robindraec09/prism"
   ```

5. `GCP_E1_WORKLOAD_IDENTITY_PROVIDER` is `projects/<PROJECT_NUMBER>/locations/global/workloadIdentityPools/github/providers/prism` (`gcloud projects describe <PROJECT_ID> --format='value(projectNumber)'` prints the number). Add it, `GCP_E1_SERVICE_ACCOUNT` and `GCP_E1_PROJECT_ID` to the `cloud-e1` environment (§4.3).
6. **Pick the device.** The workflow's `ddp_device` input takes `<codename>/<api>`, with API 29 or later. Leave it empty on the first run: the job then only prints `android device remote models` and reserves nothing. Or run that command locally after `android auth login`.
7. **Local run** (the documented sign-in; use it if the workflow stops at `android auth status`). Install the Android CLI ([remote device][ddp-remote]): `curl -fsSL https://dl.google.com/android/cli/latest/linux_x86_64/install.sh | bash` (macOS: `darwin_arm64` or `darwin_x86_64`). Then:

   ```sh
   android auth login
   cd packages/android-agent && ./gradlew :agent:assembleDebug && cd ../..
   pnpm install --frozen-lockfile && pnpm --filter @prismtest/android build
   GCP_E1_PROJECT_ID=<PROJECT_ID> E1_DDP_DEVICE=<codename>/<api> \
   E1_APK=packages/android-agent/agent/build/outputs/apk/debug/agent-debug.apk \
   E1_DIST=packages/android/dist E1_OUT=packages/android/.spike-out/e1 \
   packages/android/scripts/e1/google-ddp.sh
   node packages/android/dist/e1.js report packages/android/.spike-out/e1/e1-*.json
   ```

   `packages/android/.spike-out/` is gitignored.

### 4.6 Running the workflow

Actions → "Cloud experiment E1 (manual)" → Run workflow on `main`:

- `provider`: `both`, `aws-device-farm` or `google-ddp`;
- `accept_cost`: tick it, after reading §4.7. Unticked, nothing runs;
- `ddp_device`: empty on the first run (lists models only), then one `<codename>/<api>`;
- `iterations`: 30 (default) or 10.

Approve the pending `cloud-e1` jobs. The `report` job writes the §5 table to the run summary and to the `e1-results` artifact. Copy it into §5 with the answers to the questions there.

### 4.7 Cost

| Item | Price as of 2026-12-22 | Expected per E1 run | Cap per E1 run |
| --- | --- | --- | --- |
| AWS Device Farm, metered device minutes | First 1,000 device minutes free (one-time trial "for a limited time", normally 250), then **$0.17 per device minute** ([pricing][aws-pricing], opened 2026-12-22) | About 5 device minutes, an estimate (install, test spec set-up, about 60 short requests), so **$0 inside the trial and about $0.85 after it** | `jobTimeoutMinutes=15`: **$2.55** |
| Google DDP, one physical device reservation | Not published on the DDP pricing page: it says "pay-per-minute" and points to the product page ([DDP pricing][ddp-pricing], opened 2026-12-22). As of 2026-11-27, the Test Lab FAQ said DDP pricing matches Test Lab until 2027-04-30, that is **$5 per physical device hour** ([FAQ][ftl-faq], [Test Lab pricing][ftl-pricing]). **Verify on the pricing page** before the run | One 15-minute reservation: **about $1.25** if the Test Lab rate applies, or $0 if the monthly physical-device minute quota the remote-device page mentions covers it ([remote device][ddp-remote]) | 15 minutes, never extended. If the CLI bills a minimum of more than 15 minutes, the cap is that minimum |
| GitHub Actions | Standard runners are free for public repositories | $0 | — |
| AWS Budgets, Cloud Billing budgets | **Verify on the pricing page** | $0 expected for one budget each (not checked) | — |

**Cost cap for the experiment:** 10 USD per provider per month, enforced by the job timeouts per run and watched by the budget alerts. A complete E1 (one run per provider, plus one retry each) stays below about **$8** worst case after the AWS trial (2 × $2.55 + 2 × $1.25). Expected: about **$1.25** while the AWS trial minutes last (DDP only), about **$2.10** after.

The product page with DDP prices (`https://cloud.google.com/products/developer-device-platform#pricing`) could not be opened while preparing this note. Check it before the first DDP run and correct this table in the results PR.

### 4.8 Known risks of the prepared run (unverified until it runs)

| Risk | What happens | Fallback |
| --- | --- | --- |
| Device Farm rejects the agent APK as `ANDROID_APP` (an instrumentation APK has no launcher activity) | The upload fails processing; the script prints the reason and deletes the uploads. No device minutes are used | Upload any small open-source launcher APK as the app. The probe still installs the agent from the test package with `adb install -r -t` |
| Device Farm's custom mode does not accept `APPIUM_NODE` with a package that has no Appium dependency | The run errors early | Use another custom-mode test type; record it in §5 |
| `adb forward` blocked on either farm | The report shows `adbForward: failed` and the error. **This is a valid E1 result** (§1.4) | Mode C for that provider (§3.1) |
| Android CLI does not accept federated credentials in CI | The DDP job stops at `android auth status` before reserving | Local run, §4.5 step 7 |
| `android device remote create` prints the reservation ID in a format the script does not parse | The script prints `android device remote list` and warns; the reservation ends after 15 minutes | Remove it by hand: `android device remote remove <id> --project=<PROJECT_ID>` |
| The Android CLI installs to a directory not on `PATH` in CI | The job stops at `android -V` before reserving | Add the directory to the workflow and re-run |

## 5. E1 results (template)

To be filled after the run. Paste the table that `e1.js report` printed (workflow summary or `e1-results` artifact) and answer the questions. Do not paste customer-artifact URLs, ARNs or account IDs.

**Run:** `<date>`, workflow run `<link>` or "local", commit `<sha>`, by `<maintainer>`.

| Measurement | aws-device-farm | google-ddp |
| --- | --- | --- |
| Date (UTC) | | |
| Device | | |
| Agent | | |
| Install agent APK (`adb install -r -t`) | | |
| `am instrument` to ready line | | |
| `adb forward tcp:0 tcp:7100` | | |
| `hello` | | |
| `session.start` | | |
| `tree.get` series | | |
| `device.info` series | | |
| `tree.get` round trip, median / p95 ms | | |
| `tree.get` agent time, median / p95 ms | | |
| `tree.get` transport, median / p95 ms | | |
| `tree.get` nodes / wire bytes, median | | |
| `device.info` round trip, median / p95 ms | | |
| `device.info` transport, median / p95 ms | | |
| Iterations per series | | |
| Verdict | | |

| Question | aws-device-farm | google-ddp |
| --- | --- | --- |
| Device minutes billed (AWS: `aws-run.json` `deviceMinutes.metered`; DDP: billing report) and cost | | |
| Did the reservation or run end cleanly (no leftover reservation, run `COMPLETED`)? | | |
| Anything the runbook got wrong (permissions widened, APK workaround, CLI path)? | | |
| Transport median compared with the local budget T = 5 ms (`protocol.md` §9.4) | | |

**Outcome for the gate (§1.4):** for each provider, one of: *own agent works* (every stage `ok`, so mode A or B can be planned for CLD-2), *blocked at `<stage>`* (that provider uses mode C), or *not run* (why). Update the §1.3 verdict table and §1.4 to match, citing this section.

## Sources

Pages opened for this note (2026-11-27; decisive pages re-opened during review the same day). For §4, `aws-pricing`, `ddp-overview` and `ddp-cli` were re-opened on 2026-12-22, and `ddp-remote` and `ddp-pricing` were added:

**BrowserStack**

- `bs-fw`: <https://browserstack.com/support/faq/app-automate/basics-app-automate/what-test-automation-frameworks-are-supported-by-browserstack-app-automate>
- `bs-adb`: <https://www.browserstack.com/docs/app-automate/appium/advanced-features/adb-commands>
- `bs-maestro`: <https://www.browserstack.com/docs/app-automate/maestro/references/supported-commands>
- `bs-mw`: <https://www.browserstack.com/docs/app-automate/mobilewright/overview>
- `bs-espresso`: <https://browserstack.com/docs/app-automate/espresso/custom-espresso-options>
- `bs-tunnel`: <https://www.browserstack.com/docs/custom-device-lab/app-automate/appium/device-tunneling/getting-started>
- `bs-tunnel-appium`: <https://www.browserstack.com/docs/custom-device-lab/device-tunnel/appium-integration>
- `bs-live-faq`: <https://browserstack.com/support/faq/app-live/features-app-live/does-browserstack-support-adb-commands-on-app-live-devices>
- `bs-live-adb`: <https://www.browserstack.com/docs/app-live/adb-commands>
- `bs-sessions`: <https://browserstack.com/docs/app-automate/api-reference/appium/sessions>
- `bs-oss`: <https://www.browserstack.com/blog/supporting-open-source-to-drive-community-innovation/>

**Sauce Labs**

- `sl-connect`: <https://docs.saucelabs.com/mobile-apps/real-device-access-api/connect-adb-and-xcode-to-remote-devices/>
- `sl-api`: <https://docs.saucelabs.com/mobile-apps/real-device-access-api/real-device-access-api-introduction/>
- `sl-local`: <https://docs.saucelabs.com/mobile-apps/real-device-access-api/real-device-access-api-local-appium/>
- `sl-vusb`: <https://docs.saucelabs.com/mobile-apps/features/virtual-usb/>
- `sl-shell`: <https://changelog.saucelabs.com/en/now-available-android-debug-bridge-adb-shell-support>
- `sl-ex`: <https://docs.saucelabs.com/mobile-apps/automated-testing/espresso-xcuitest>
- `sl-espresso`: <https://docs.saucelabs.com/mobile-apps/automated-testing/espresso-xcuitest/espresso/>
- `sl-cli`: <https://docs.saucelabs.com/dev/cli/espresso-xcuitest/>

**LambdaTest / TestMu AI**

- `lt-rebrand`: <https://www.testmuai.com/lambdatest-is-now-testmuai/>
- `lt-mobile`: <https://www.testmuai.com/intl/en-in/mobile-app-testing/>
- `lt-real`: <https://www.testmuai.com/support/docs/app-testing-on-real-devices/>
- `lt-llms`: <https://www.testmuai.com/support/docs/llms.txt>
- `lt-adb`: <https://www.testmuai.com/support/docs/adb-commands-support.md>
- `lt-shell`: <https://www.testmuai.com/support/docs/real-device-adb-shell.md>
- `lt-tunnel`: <https://www.testmuai.com/support/docs/testmu-tunnel.md>
- `lt-mw`: <https://www.testmuai.com/support/docs/mobilewright-overview/>
- `lt-hyex`: <https://www.testmuai.com/blog/accelerate-mobile-testing-with-hyperexecute-parallelization/>
- `lt-oss`: <https://www.testmuai.com/blog/lambdatest-loves-open-source/>

**AWS Device Farm**

- `aws-custom`: <https://docs.aws.amazon.com/devicefarm/latest/developerguide/custom-test-environments.html>
- `aws-sw`: <https://docs.aws.amazon.com/devicefarm/latest/developerguide/custom-test-environments-hosts-software.html>
- `aws-spec`: <https://docs.aws.amazon.com/devicefarm/latest/developerguide/custom-test-environment-test-spec.html>
- `aws-env`: <https://docs.aws.amazon.com/devicefarm/latest/developerguide/custom-test-environment-env-common.html>
- `aws-xcui`: <https://docs.aws.amazon.com/devicefarm/latest/developerguide/custom-test-environment-test-types-xcode-ui-env.html>
- `aws-ios`: <https://docs.aws.amazon.com/ja_jp/devicefarm/latest/developerguide/custom-test-environments-hosts-ios.html>
- `aws-migrate`: <https://docs.aws.amazon.com/devicefarm/latest/developerguide/custom-test-environment-migration.html>
- `aws-files`: <https://docs.aws.amazon.com/devicefarm/latest/developerguide/custom-test-environments-extending-files.html>
- `aws-maestro`: <https://aws.amazon.com/blogs/devops/run-maestro-tests-on-real-android-devices-using-aws-device-farm/>
- `aws-appium`: <https://aws.amazon.com/about-aws/whats-new/2025/11/aws-device-farm-managed-appium-endpoint>
- `aws-remote`: <https://docs.aws.amazon.com/devicefarm/latest/developerguide/remote-access.html>
- `aws-limits`: <https://docs.aws.amazon.com/devicefarm/latest/developerguide/limits.html>
- `aws-pricing`: <https://aws.amazon.com/device-farm/pricing/>

**Firebase Test Lab / Google Developer Device Platform**

- `ftl-overview`: <https://firebase.google.com/docs/test-lab/overview>
- `ftl-gcloud`: <https://docs.cloud.google.com/sdk/gcloud/reference/beta/firebase/test/android/run>
- `ftl-xctest`: <https://firebase.google.com/docs/test-lab/ios/run-xctest>
- `ftl-pricing`: <https://firebase.google.com/docs/test-lab/usage-quotas-pricing>
- `ftl-migrate`: <https://firebase.google.com/docs/test-lab/migrate>
- `ftl-faq`: <https://firebase.google.com/docs/test-lab/migrate-faq>
- `ddp-overview`: <https://docs.cloud.google.com/developer-device-platform/overview>
- `ddp-cli`: <https://developer.android.com/tools/agents/android-cli/commands/device_remote>
- `ddp-stream`: <https://developer.android.com/studio/run/android-device-streaming>
- `ddp-remote` (opened 2026-12-22, for §4): <https://docs.cloud.google.com/developer-device-platform/device-streaming/android-remote-device>
- `ddp-pricing` (opened 2026-12-22, for §4): <https://docs.cloud.google.com/developer-device-platform/pricing>

**Kobiton, HeadSpin, TestingBot, Perfecto**

- `kb-start`: <https://docs.kobiton.com/debugging/start-debugging>
- `kb-setup`: <https://docs.kobiton.com/debugging/set-up-virtualusb>
- `hs-debug`: <https://headspin.io/docs/remote-debugging>
- `hs-tunnel`: <https://headspin.io/docs/hs-tunnel>
- `hs-byod`: <https://www.headspin.io/docs/byod>
- `tb-app`: <https://testingbot.com/support/app-automate>
- `tb-oss`: <https://testingbot.com/open-source>
- `tb-mw`: <https://testingbot.com/support/app-automate/mobilewright>
- `pf-devtunnel`: <https://help.perfecto.io/perfecto-help/content/perfecto/advanced/devtunnel___debug_on_real_perfecto_devices.htm>
- `pf-connect`: <https://help.perfecto.io/perfecto-help/content/perfecto/advanced/connect_to_a_perfecto_device_through_devtunnel.htm>

**Also consulted (not cited in the text; nothing relevant beyond the cited pages)**

- <https://docs.aws.amazon.com/devicefarm/latest/developerguide/custom-test-environment-example.html> (Appium examples only; no `adb` or `xcodebuild` commands)
- <https://docs.aws.amazon.com/devicefarm/latest/developerguide/custom-test-environments-extending.html>
- <https://docs.aws.amazon.com/ja_jp/devicefarm/latest/developerguide/test-types-android-instrumentation.md>
- <https://docs.cloud.google.com/developer-device-platform/device-streaming> (no `adb` command details)

### Blocked pages

These pages could not be opened during research, so their content is **not** used above:

- https://www.browserstack.com/docs/private-devices/app-automate/appium/device-tunneling/getting-started (the custom-device-lab copy was used instead)
- <https://www.testmuai.com/support/docs/getting-started-with-espresso-testing/>
- <https://www.testmuai.com/support/docs/hyperexecute-espresso-testing.md>
- <https://www.testmuai.com/support/docs/hyperexecute-appium-testing.md>
- <https://www.testmuai.com/support/docs/app-testing-apis.md>
- <https://www.testmuai.com/support/docs/espresso-agent-skills/>
- https://saucelabs.com/resources/blog/announcing-open-sauce-free-unlimited-testing-for-open-source-projects (now redirects to a generic page)

[bs-fw]: https://browserstack.com/support/faq/app-automate/basics-app-automate/what-test-automation-frameworks-are-supported-by-browserstack-app-automate
[bs-adb]: https://www.browserstack.com/docs/app-automate/appium/advanced-features/adb-commands
[bs-maestro]: https://www.browserstack.com/docs/app-automate/maestro/references/supported-commands
[bs-mw]: https://www.browserstack.com/docs/app-automate/mobilewright/overview
[bs-espresso]: https://browserstack.com/docs/app-automate/espresso/custom-espresso-options
[bs-tunnel]: https://www.browserstack.com/docs/custom-device-lab/app-automate/appium/device-tunneling/getting-started
[bs-live-faq]: https://browserstack.com/support/faq/app-live/features-app-live/does-browserstack-support-adb-commands-on-app-live-devices
[bs-live-adb]: https://www.browserstack.com/docs/app-live/adb-commands
[bs-sessions]: https://browserstack.com/docs/app-automate/api-reference/appium/sessions
[bs-oss]: https://www.browserstack.com/blog/supporting-open-source-to-drive-community-innovation/
[sl-connect]: https://docs.saucelabs.com/mobile-apps/real-device-access-api/connect-adb-and-xcode-to-remote-devices/
[sl-api]: https://docs.saucelabs.com/mobile-apps/real-device-access-api/real-device-access-api-introduction/
[sl-local]: https://docs.saucelabs.com/mobile-apps/real-device-access-api/real-device-access-api-local-appium/
[sl-vusb]: https://docs.saucelabs.com/mobile-apps/features/virtual-usb/
[sl-shell]: https://changelog.saucelabs.com/en/now-available-android-debug-bridge-adb-shell-support
[sl-ex]: https://docs.saucelabs.com/mobile-apps/automated-testing/espresso-xcuitest
[sl-espresso]: https://docs.saucelabs.com/mobile-apps/automated-testing/espresso-xcuitest/espresso/
[lt-rebrand]: https://www.testmuai.com/lambdatest-is-now-testmuai/
[lt-mobile]: https://www.testmuai.com/intl/en-in/mobile-app-testing/
[lt-real]: https://www.testmuai.com/support/docs/app-testing-on-real-devices/
[lt-llms]: https://www.testmuai.com/support/docs/llms.txt
[lt-adb]: https://www.testmuai.com/support/docs/adb-commands-support.md
[lt-shell]: https://www.testmuai.com/support/docs/real-device-adb-shell.md
[lt-tunnel]: https://www.testmuai.com/support/docs/testmu-tunnel.md
[lt-mw]: https://www.testmuai.com/support/docs/mobilewright-overview/
[lt-hyex]: https://www.testmuai.com/blog/accelerate-mobile-testing-with-hyperexecute-parallelization/
[lt-oss]: https://www.testmuai.com/blog/lambdatest-loves-open-source/
[aws-custom]: https://docs.aws.amazon.com/devicefarm/latest/developerguide/custom-test-environments.html
[aws-sw]: https://docs.aws.amazon.com/devicefarm/latest/developerguide/custom-test-environments-hosts-software.html
[aws-spec]: https://docs.aws.amazon.com/devicefarm/latest/developerguide/custom-test-environment-test-spec.html
[aws-env]: https://docs.aws.amazon.com/devicefarm/latest/developerguide/custom-test-environment-env-common.html
[aws-xcui]: https://docs.aws.amazon.com/devicefarm/latest/developerguide/custom-test-environment-test-types-xcode-ui-env.html
[aws-ios]: https://docs.aws.amazon.com/ja_jp/devicefarm/latest/developerguide/custom-test-environments-hosts-ios.html
[aws-migrate]: https://docs.aws.amazon.com/devicefarm/latest/developerguide/custom-test-environment-migration.html
[aws-maestro]: https://aws.amazon.com/blogs/devops/run-maestro-tests-on-real-android-devices-using-aws-device-farm/
[aws-appium]: https://aws.amazon.com/about-aws/whats-new/2025/11/aws-device-farm-managed-appium-endpoint
[aws-remote]: https://docs.aws.amazon.com/devicefarm/latest/developerguide/remote-access.html
[aws-limits]: https://docs.aws.amazon.com/devicefarm/latest/developerguide/limits.html
[aws-pricing]: https://aws.amazon.com/device-farm/pricing/
[ftl-overview]: https://firebase.google.com/docs/test-lab/overview
[ftl-gcloud]: https://docs.cloud.google.com/sdk/gcloud/reference/beta/firebase/test/android/run
[ftl-xctest]: https://firebase.google.com/docs/test-lab/ios/run-xctest
[ftl-pricing]: https://firebase.google.com/docs/test-lab/usage-quotas-pricing
[ftl-migrate]: https://firebase.google.com/docs/test-lab/migrate
[ftl-faq]: https://firebase.google.com/docs/test-lab/migrate-faq
[ddp-overview]: https://docs.cloud.google.com/developer-device-platform/overview
[ddp-cli]: https://developer.android.com/tools/agents/android-cli/commands/device_remote
[kb-start]: https://docs.kobiton.com/debugging/start-debugging
[kb-setup]: https://docs.kobiton.com/debugging/set-up-virtualusb
[hs-debug]: https://headspin.io/docs/remote-debugging
[hs-tunnel]: https://headspin.io/docs/hs-tunnel
[hs-byod]: https://www.headspin.io/docs/byod
[tb-app]: https://testingbot.com/support/app-automate
[tb-oss]: https://testingbot.com/open-source
[tb-mw]: https://testingbot.com/support/app-automate/mobilewright
[pf-devtunnel]: https://help.perfecto.io/perfecto-help/content/perfecto/advanced/devtunnel___debug_on_real_perfecto_devices.htm
[pf-connect]: https://help.perfecto.io/perfecto-help/content/perfecto/advanced/connect_to_a_perfecto_device_through_devtunnel.htm
[bs-tunnel-appium]: https://www.browserstack.com/docs/custom-device-lab/device-tunnel/appium-integration
[sl-cli]: https://docs.saucelabs.com/dev/cli/espresso-xcuitest/
[aws-files]: https://docs.aws.amazon.com/devicefarm/latest/developerguide/custom-test-environments-extending-files.html
[ddp-stream]: https://developer.android.com/studio/run/android-device-streaming
[ddp-remote]: https://docs.cloud.google.com/developer-device-platform/device-streaming/android-remote-device
[ddp-pricing]: https://docs.cloud.google.com/developer-device-platform/pricing
