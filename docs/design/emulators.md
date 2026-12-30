# Design note: Android emulator management (P1-36)

| | |
| --- | --- |
| Task | P1-36 |
| Requirements | EMU-1 (list, create, boot, shut down, wipe Android emulators), EMU-5 (`prism doctor`) |
| Code | `packages/android/src/emulator.ts`, doctor checks in `packages/prismtest/src/doctor.ts` |
| Used by | P1-37 (`prism devices`, boot on demand from config, EMU-3) |

## 1. Approach

The `Emulators` class drives the SDK's own tools. No dependencies, no Appium, no downloads.

| Operation | How |
| --- | --- |
| list | Reads `<avd home>/*.ini` and each AVD's `config.ini` (no tool runs, so no Java). `list()` adds the running emulator from `adb devices` and `adb -s <serial> emu avd name` |
| create | `avdmanager create avd -n <name> -k <system image> [-d <device>] [--force]`, answering the "custom hardware profile" prompt with `no` on stdin. The image must be installed; Prism never runs `sdkmanager` or accepts licences |
| boot | `emulator -avd <name> -port <port> -no-boot-anim [-no-window -no-audio] [-wipe-data] [-no-snapshot] [-gpu <mode>]`, detached with its output in `<tmpdir>/prism-emulator-<name>-<port>.log`. Polls `adb devices` until the serial is `device`, then `getprop sys.boot_completed` until `1`. An AVD that is already running is returned, not started twice |
| shut down | `adb -s <serial> emu kill`, then polls until adb no longer lists it and, for emulators this instance started, the process has exited |
| wipe | Deletes the AVD's user data, cache, encryption key, SD-card overlay and Quick Boot snapshots (the next boot recreates them from the system image). Refused while the AVD runs. `boot(name, { wipeData: true })` is the emulator's own `-wipe-data` |
| delete | `avdmanager delete avd -n <name>`; refused while running |

**Locations.** SDK: `ANDROID_HOME`, else `ANDROID_SDK_ROOT` (`androidSdkRoot`, shared with adb lookup and the doctor). `avdmanager`: `cmdline-tools/latest/bin`, else the newest `cmdline-tools/<version>/bin`, else the legacy `tools/bin`. AVD home: `ANDROID_AVD_HOME`, `ANDROID_USER_HOME/avd`, `ANDROID_EMULATOR_HOME/avd`, `~/.android/avd`. Outside Windows, newer SDK tools use `$XDG_CONFIG_HOME/.android/avd` when `XDG_CONFIG_HOME` is set (GitHub's Linux runners set it; the first CI run found `avdmanager` writing there while Prism looked in `~/.android/avd`), so that directory is used when it exists and `~/.android/avd` does not. Whatever the result, every tool Prism runs gets it as `ANDROID_AVD_HOME`, so `avdmanager`, the emulator and `listAvds()` always use the same directory.

**Ports.** The first even console port from 5554 to 5682 that no listed emulator uses and where both it and the adb port (`port + 1`) can be bound on 127.0.0.1. The probe binds and closes, so two `boot()` calls in different processes can pick the same port between the probe and the emulator's own bind (a time-of-check race). That is acceptable while one process boots at a time; P1-37 (reuse across workers) needs a lock around port choice and boot.

**Boot timeout.** When `boot()` times out, it stops the emulator it started together with everything that emulator started: on Linux and macOS it signals the whole process group (the emulator is spawned detached, so it leads one, and qemu runs in it) with SIGTERM, then SIGKILL after 5 s; on Windows it runs `taskkill /PID <pid> /T /F`. It waits, bounded, until the processes are gone before it rejects with `BOOT_TIMEOUT`, so the console port and the AVD's lock files are free for the next `boot()`.

**Windows.** `avdmanager` is `avdmanager.bat`; Node refuses to spawn batch files without a shell (CVE-2024-27980). Batch files run as `cmd.exe /d /s /v:off /c ""file" "arg" …"` with every argument quoted, because batch files split unquoted arguments at `;`, which system-image package names contain. Arguments with `"` or `%` are refused. All other tools run without a shell. Names and packages are checked against `[A-Za-z0-9._-]` patterns before any tool runs.

**Lifetime.** Emulators are spawned detached and unreferenced, so they outlive the Node process; that is what lets P1-37 reuse a booted emulator across runs (EMU-3).

## 2. Doctor checks (EMU-5)

Three checks join the android group of `prism doctor` (table in `cli.md` §6): **Emulator** (`emulator -version`), **Acceleration** (`emulator -accel-check`, which reports KVM, Hypervisor.framework, WHPX or AEHD; without the emulator binary, Linux checks `/dev/kvm` access) and **System images** (installed images, and whether any matches the CPU: `x86_64`/`x86` on x64, `arm64-v8a` on arm64). Missing or unusable pieces are warnings, because real and cloud devices work without them: `prism doctor --require android` must not fail for a team that never runs an emulator, for example on a CI runner that has the SDK but no nested virtualization. Each warning carries a fix (for acceleration, one per OS). A check that fails only when an emulator is actually requested (P1-37's `use.device.avd`, or a future `--require emulator`) is left to P1-37.

## 3. Errors

`EmulatorError` with a stable `code` (`SDK_NOT_FOUND`, `TOOL_MISSING`, `INVALID_ARGUMENT`, `AVD_NOT_FOUND`, `AVD_EXISTS`, `AVD_RUNNING`, `SYSTEM_IMAGE_MISSING`, `NO_FREE_PORT`, `BOOT_FAILED`, `BOOT_TIMEOUT`, `SHUTDOWN_TIMEOUT`, `TOOL_FAILED`) and a `fix` hint. `BOOT_FAILED` includes the last lines of the emulator log.

## 4. Testing

- Unit tests (`emulator.test.ts`, every OS in the CI matrix): parsers and path rules for Linux, macOS and Windows, and the whole lifecycle against fake SDK tools on disk (`src/fixtures/fake-sdk.mjs`): shell-script wrappers at the real tool paths on Linux and macOS; on Windows `avdmanager.bat` at its real path (so the `cmd.exe` quoting runs) and `.cmd` wrappers for `emulator` and `adb` passed through the `tools` option, since an `.exe` cannot be faked.
- Doctor tests (`doctor.test.ts`): each check on each OS with injected commands, and the report lines.
- Emulator job (`android-emulator.yml`, `emulator lifecycle (API 34)`): `prism doctor --require android` passes, then `emulator-check.js` creates an AVD, boots it headless, writes a file under `/data`, shuts it down, wipes it, boots it again, checks the file is gone, and deletes the AVD.

Not covered by CI: macOS and Windows hosts with a real emulator (GitHub's macOS arm64 runners have no nested virtualization; Windows runners have no hypervisor for the emulator). The fake-tool tests cover the code paths there.
