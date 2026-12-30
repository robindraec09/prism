#!/usr/bin/env bash
# Installs the reference app on the one connected device or emulator, launches its home screen and
# a deep link, and checks that each starts and keeps running (P1-49 acceptance: "installs on API 29
# and 34 emulators"). Uninstalls it again at the end, so later steps start from a clean device.
#
# Usage: install-check.sh <path to app-debug.apk>
set -euo pipefail

apk="${1:?usage: install-check.sh <app-debug.apk>}"
pkg=io.prismtest.reference
adb="${ADB:-adb}"

fail() {
  echo "::error::reference app: $*"
  exit 1
}

# Starts an intent with `am start -W`, which waits for the launch, then checks the result and that
# the process is alive a moment later (a crash on start would kill it).
start_and_check() {
  local what="$1"
  shift
  local out
  out=$("$adb" shell am start -W "$@" 2>&1) || fail "am start failed for $what: $out"
  echo "$out"
  if ! grep -q 'Status: ok' <<<"$out"; then
    fail "$what did not start: $out"
  fi
  sleep 2
  if [ -z "$("$adb" shell pidof "$pkg" | tr -d '\r')" ]; then
    fail "$what started, but the process is gone (crash on start?)"
  fi
  echo "ok: $what"
}

"$adb" wait-for-device
echo "Device API level: $("$adb" shell getprop ro.build.version.sdk | tr -d '\r')"
"$adb" install -r "$apk"
grep -q -x "package:$pkg" <<<"$("$adb" shell pm list packages "$pkg" | tr -d '\r')" || fail "not installed"

start_and_check "home screen" -n "$pkg/.MainActivity"
start_and_check "Compose deep link" -a android.intent.action.VIEW -d 'prismref://compose/carousel'
start_and_check "WebView screen" -a android.intent.action.VIEW -d 'prismref://web'

"$adb" shell am force-stop "$pkg"
"$adb" uninstall "$pkg" >/dev/null
echo "Reference app installed and started."
