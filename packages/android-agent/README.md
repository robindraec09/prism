# Prism Android agent (`io.prismtest.agent`)

On-device agent for the Prism Android driver: one APK with its own instrumentation (`io.prismtest.agent/io.prismtest.agent.PrismInstrumentation`, a plain `android.app.Instrumentation`; no test APK, no JUnit runner) that serves the host<->agent protocol (`docs/design/protocol.md`) on `127.0.0.1:7100` of the device. Status: **P0-09 spike**. See `docs/design/android-agent.md` for what it does, what it does not do yet, and what still needs verifying on a device.

This is a Gradle project, not a pnpm package: the JavaScript tooling (pnpm, ESLint, Prettier, Vitest) ignores it.

## Layout

| Path | What |
| --- | --- |
| `agent/src/main/kotlin/io/prismtest/agent/` | The agent. Everything except `UiAutomationDevice.kt` and `PrismInstrumentation.kt` is plain Kotlin (HTTP server, JSON, protocol, tree mapping) with no Android imports, so it runs in JVM unit tests |
| `agent/src/main/kotlin/.../UiAutomationDevice.kt` | The Android boundary: windows and nodes from `UiAutomation`, taps through `injectInputEvent` |
| `agent/src/main/kotlin/.../PrismInstrumentation.kt` | The entry point: a plain `Instrumentation` that connects `UiAutomation`, serves until stopped, then finishes |
| `agent/src/main/AndroidManifest.xml` | Declares the `<instrumentation>` (target package: the agent itself) |
| `agent/src/test/kotlin/` | JVM unit tests (JUnit 4, `testImplementation` only, never in the APK) |

## Build and test

Needs JDK 17+ and the Android SDK (`ANDROID_HOME` or `local.properties` with `sdk.dir`).

```sh
./gradlew :agent:testDebugUnitTest          # JVM unit tests
./gradlew :agent:lintDebug                  # Android Lint (checks API levels against minSdk 29)
./gradlew :agent:assembleDebug
```

Output: `agent/build/outputs/apk/debug/agent-debug.apk`, the only APK the device needs.

## Licences

The APK ships only the Kotlin standard library (`kotlin-stdlib` and `org.jetbrains:annotations`, both Apache 2.0). JUnit 4 (EPL 1.0) is a `testImplementation` dependency for the JVM unit tests and never ships; CI fails if a test framework reaches the APK's runtime classpath. See `docs/design/android-agent.md` §9.

To start it on a device, see `packages/android/README.md`.

## Instrumentation arguments

| Argument | Default | Meaning |
| --- | --- | --- |
| `prismToken` | required, at least 32 characters | Bearer token every request must carry (protocol.md §11) |
| `prismPort` | `7100` | Loopback port to bind |
| `prismIdleTimeoutMs` | `1800000` (30 min) | Stop after this long without an authorised request |

A missing or invalid argument, or any other start-up failure, ends the run at once with `PRISM_AGENT_FAILED <reason>`; this line never appears after the ready line (the reason never contains the token).
