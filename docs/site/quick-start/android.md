# Quick start: Android

::: warning Planned: coming in phase 1
You cannot run Android tests with `prism test` yet. This page is a placeholder.
:::

## What is planned

- Native and hybrid (WebView) apps on Android 10 (API 29) and later, on emulators and real devices.
- Prism's own on-device agent (an APK built on UiAutomator), driven from Node.js over ADB. No Appium.
- The same tests as on the web: `app.tap(by.text('My orders'))` works on both.
- Emulator management from the CLI.

## What exists today

- The on-device agent (`packages/android-agent`) and the host-side ADB client (`packages/android`), as phase 0 spikes. The `android` platform name is registered, but its driver is not built yet, so `use: { platform: 'android' }` fails with a clear error.
- `prism doctor` already checks Java, the Android SDK, adb and connected devices:

```sh
npx prism doctor --require android
```

Follow progress on the [status page](/project/status).
