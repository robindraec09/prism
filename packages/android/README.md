# @prismtest/android

Host side of the Prism Android driver (Node.js). Status: **P0-09 spike**. It contains:

- `src/adb.ts`: a dependency-free `adb` wrapper (`child_process`), command builders and output parsers.
- `src/launcher.ts`: installs the on-device agent APK (`packages/android-agent`, one APK) and starts its `PrismInstrumentation` with a per-launch token, waits for its ready line, runs `adb forward tcp:0 tcp:7100` and performs `hello`.
- `src/client.ts`: protocol client (`/version`, `/v1/health`, `hello`, `session.*`, `tree.get`, `action.tap`) on `node:http` with keep-alive and gzip.
- `src/spike.ts`: the P0-09 measurement harness.
- `src/device-check.ts`: the P0-09 device procedure as a script with pass/fail per step (P0-21). CI runs it on API 34 and API 29 emulators (`.github/workflows/android-emulator.yml`).
- `src/emulator.ts`: emulator management (P1-36, EMU-1): list, create, boot (headless, waits for `sys.boot_completed`), shut down, wipe and delete AVDs with the SDK's `emulator`, `avdmanager` and `adb`. `src/emulator-check.ts` runs the whole lifecycle on a real SDK (CI job `emulator lifecycle`). Design: `docs/design/emulators.md`.
- `src/e1.ts` and `scripts/e1/`: cloud experiment E1 (P0-23). They run the P0-09 start-up stage by stage on one AWS Device Farm or Google DDP device. The runbook is in `docs/design/cloud-farms.md` §4. They need accounts and secrets that only a maintainer can create.

The driver interface (P0-03) is not implemented yet.

## Manage emulators

```ts
import { Emulators } from '@prismtest/android';

const emulators = new Emulators(); // uses ANDROID_HOME
await emulators.create({ name: 'prism-34', systemImage: 'system-images;android-34;google_apis;x86_64', device: 'pixel_6' });
const emu = await emulators.boot('prism-34'); // headless; resolves when sys.boot_completed is 1
console.log(emu.serial); // emulator-5554
await emulators.shutdown(emu.serial);
await emulators.wipe('prism-34'); // factory reset; next boot starts clean
```

The system image must be installed first (`sdkmanager "system-images;android-34;google_apis;x86_64"`); Prism never downloads SDK packages or accepts licences. `prism doctor` checks the emulator binary, hardware acceleration and installed system images.

## Run the spike on an emulator

Prerequisites: JDK 17 or 21, Android SDK with `platform-tools` and an emulator image of API 29 or later, `ANDROID_HOME` set, Node.js 22.12+, pnpm.

```sh
# 1. Boot an emulator (any API 29+ image), for example:
$ANDROID_HOME/emulator/emulator -avd Pixel_API_34 -no-snapshot-load &
adb wait-for-device

# 2. Build the agent APK (from the repository root).
cd packages/android-agent
./gradlew :agent:testDebugUnitTest :agent:assembleDebug
cd ../..

# 3. Build this package.
pnpm install
pnpm --filter @prismtest/android build

# 4. Put a screen on the emulator, for example Settings.
adb shell am start -a android.settings.SETTINGS

# 5. Run the harness: installs the agent APK, starts the agent, measures, stops it.
node packages/android/dist/spike.js \
  --agent-apk packages/android-agent/agent/build/outputs/apk/debug/agent-debug.apk \
  --iterations 30 --dump-tree packages/android/.spike-out/tree.json \
  --out packages/android/.spike-out/p0-09-results.json
```

`packages/android/.spike-out/` is gitignored, so tree dumps (which contain whatever is on screen) are never committed by accident. Leave out `--agent-apk` to skip installing. When installing, the launcher first removes the P0-09 spike's old test APK (`adb uninstall io.prismtest.agent.test`, errors ignored). `startupMs` in the report covers `am instrument` to the `hello` answer only; `launchWithInstallMs` includes the installs.

`scripts/run-spike.sh` runs steps 2, 3 and 5. Add `--find-tap <testId>` to measure find + tap end to end. Pick a `testId` from `.spike-out/tree.json` whose tap does not change the screen (for example a static title). Add `--tap x,y` to measure bare taps at a point in DIP, and `--serial <serial>` when more than one device is attached.

## Run the device procedure (P0-21)

`device-check.js` runs the P0-09 device procedure on the Settings app of the connected device or emulator and reports each step as pass or fail: install the agent APK, check `pm list instrumentation`, check that a start without a token fails with `PRISM_AGENT_FAILED` and `INSTRUMENTATION_CODE: 0`, start the agent (ready line, `adb forward`, `hello`), check the app under test kept running, `tree.get`, the transport security checks (401 without a token, 403 for `Origin` and a foreign `Host`, listening on 127.0.0.1 only), a tap that must open the "Network & internet" page, latency series (`tree.get`, find + tap), the token never in logcat, and stop. It exits non-zero when a step fails.

```sh
(cd packages/android-agent && ./gradlew :agent:assembleDebug)
pnpm --filter @prismtest/android build
node packages/android/dist/device-check.js \
  --agent-apk packages/android-agent/agent/build/outputs/apk/debug/agent-debug.apk \
  --iterations 30 --out packages/android/.spike-out/device-check.json [--summary summary.md] [--serial <serial>]
```

The PRD speed target (median find + tap below 300 ms) is reported in its own table as met or **MISSED**. A miss is a warning (CI prints a `::warning::` annotation) and does not fail the run, because shared CI emulators are noisy; add `--fail-on-target` to make it fail. It restarts the Settings task between taps, so do not run it on a device where that matters. To run it in CI by hand: **Actions → Android emulator → Run workflow**.

## Start the agent by hand

```sh
TOKEN=$(node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))")
adb install -r -t packages/android-agent/agent/build/outputs/apk/debug/agent-debug.apk
adb shell am instrument -w -e prismPort 7100 -e prismToken "$TOKEN" \
  io.prismtest.agent/io.prismtest.agent.PrismInstrumentation &
# Wait for: PRISM_AGENT_READY port=7100 instance=<id> protocol=1.0.0
# (PRISM_AGENT_FAILED <reason> means it could not start, for example a short token.)
PORT=$(adb forward tcp:0 tcp:7100)
curl -s -H "Authorization: Bearer $TOKEN" http://127.0.0.1:$PORT/version
curl -s -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"v":"1.0","id":"r-1","cmd":"session.start","params":{}}' http://127.0.0.1:$PORT/v1/command
# Use the session from the answer:
curl -s --compressed -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"v":"1.0","id":"r-2","cmd":"tree.get","session":"<session>","params":{}}' http://127.0.0.1:$PORT/v1/command
curl -s -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{"v":"1.0","id":"r-3","cmd":"action.tap","session":"<session>","params":{"target":{"point":{"x":180,"y":400}}}}' \
  http://127.0.0.1:$PORT/v1/command
# Stop:
adb shell am force-stop io.prismtest.agent; adb forward --remove tcp:$PORT
```

The token shows up in your shell history and in `ps` on the host. That is fine for a manual check. Prism itself masks it in all logs (protocol.md §11.4).
