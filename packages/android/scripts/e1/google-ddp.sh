#!/usr/bin/env bash
# Cloud experiment E1 (P0-23) on Google Developer Device Platform (device streaming, preview):
# reserves ONE remote physical Android device, which the `android` CLI connects to the local adb,
# runs the E1 probe against it, then disconnects and cancels the reservation.
# See docs/design/cloud-farms.md, "E1 runbook".
#
# Runs in the cloud-e1 workflow or on a maintainer's machine. Needs the Android CLI
# (`android`, signed in: `android auth login`), adb, Node.js 22.12+, and:
#   GCP_E1_PROJECT_ID   Google Cloud project with device streaming enabled and billing set up
#   E1_DDP_DEVICE       <codename>/<api> from `android device remote models`; when empty, the
#                       script lists the models and stops WITHOUT reserving anything
#   E1_APK              agent-debug.apk
#   E1_DIST             packages/android/dist (holds e1.js)
#   E1_OUT              output directory for e1-google-ddp.json
# Optional: E1_ITERATIONS (default 30).
#
# Cost cap: one reservation, never extended. A reservation starts at 15 minutes and ends by itself;
# the script also cancels it on every exit path once it knows the reservation ID.
# Never `set -x`: the CLI's output is printed, but no credential is passed on its command line.
set -euo pipefail

: "${GCP_E1_PROJECT_ID:?GCP_E1_PROJECT_ID is not set; nothing was reserved}"
: "${E1_APK:?E1_APK is not set}"
: "${E1_DIST:?E1_DIST is not set}"
: "${E1_OUT:?E1_OUT is not set}"
iterations=${E1_ITERATIONS:-30}
device=${E1_DDP_DEVICE:-}
project=$GCP_E1_PROJECT_ID
[ -f "$E1_APK" ] || { echo "Missing file: $E1_APK" >&2; exit 2; }
[ -f "$E1_DIST/e1.js" ] || { echo "Missing file: $E1_DIST/e1.js" >&2; exit 2; }
command -v android >/dev/null || { echo "Android CLI (android) not found; see the runbook" >&2; exit 2; }
command -v adb >/dev/null || { echo "adb not found" >&2; exit 2; }
mkdir -p "$E1_OUT"

# Gate 1: must be signed in. The documented sign-in is `android auth login` (browser). Whether the
# CLI accepts the workflow's federated Google credentials is unverified; if not, stop here, before
# any reservation.
if ! android auth status; then
  echo "::error::The Android CLI is not signed in, so nothing was reserved. Run this script on a machine where 'android auth login' was done (runbook, DDP step 6)."
  exit 3
fi

# Gate 2: no device chosen yet -> list what can be reserved and stop.
if [ -z "$device" ]; then
  echo "E1_DDP_DEVICE (workflow input ddp_device) is empty. Models you can reserve:"
  android device remote models --project="$project"
  echo "::notice::Nothing was reserved. Re-run with ddp_device set to one <codename>/<api> from the list (API 29 or later)."
  exit 0
fi
case "$device" in
  */*) ;;
  *) echo "E1_DDP_DEVICE must look like <codename>/<api>, got: $device" >&2; exit 2 ;;
esac

serials() { adb devices | awk 'NR > 1 && $2 == "device" { print $1 }' | sort; }
before=$(serials)

reservation=""
# shellcheck disable=SC2329 # invoked by the EXIT trap
cleanup() {
  local code=$?
  if [ -n "$reservation" ]; then
    android device remote disconnect "$reservation" --project="$project" || true
    if android device remote remove "$reservation" --project="$project"; then
      echo "Reservation cancelled."
    else
      echo "::warning::Could not cancel reservation $reservation; it ends by itself after its 15 minutes. Check 'android device remote list --project=$project'."
    fi
  else
    echo "::warning::Reservation ID unknown. Check 'android device remote list --project=$project' and remove any reservation left; it ends by itself after 15 minutes."
    android device remote list --project="$project" || true
  fi
  exit "$code"
}
trap cleanup EXIT
trap 'exit 130' INT TERM

echo "Reserving one device: $device (initial reservation 15 minutes, never extended)"
create_out=$(android device remote create "$device" --project="$project" 2>&1) || {
  echo "$create_out"
  echo "::error::Reservation failed."
  exit 1
}
echo "$create_out"
# The output format of `create` is not documented; take the first token that follows the word
# "reservation" (an ID such as abc123-...). If that fails, cleanup lists reservations instead.
reservation=$(printf '%s\n' "$create_out" \
  | grep -oiE 'reservation( id)?[^A-Za-z0-9]+[A-Za-z0-9][A-Za-z0-9_-]{5,}' \
  | head -1 | grep -oE '[A-Za-z0-9][A-Za-z0-9_-]{5,}$' || true)
echo "Reservation ID: ${reservation:-unknown}"

# The CLI forwards ADB to a local port in the background; wait for the new serial.
serial=""
for _ in $(seq 1 60); do
  serial=$(comm -13 <(printf '%s\n' "$before") <(serials) | head -1)
  [ -n "$serial" ] && break
  sleep 2
done
if [ -z "$serial" ]; then
  echo "::error::No new adb device appeared within 120 s."
  adb devices -l
  exit 1
fi
echo "Remote device on adb as $serial"
adb -s "$serial" shell getprop ro.build.version.sdk
adb -s "$serial" shell am start -a android.settings.SETTINGS
sleep 3

code=0
node "$E1_DIST/e1.js" probe --provider google-ddp --serial "$serial" \
  --agent-apk "$E1_APK" --iterations "$iterations" \
  --out "$E1_OUT/e1-google-ddp.json" || code=$?
adb -s "$serial" shell am force-stop io.prismtest.agent || true
exit "$code"
