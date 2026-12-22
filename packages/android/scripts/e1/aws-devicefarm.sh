#!/usr/bin/env bash
# Cloud experiment E1 (P0-23) on AWS Device Farm: uploads the agent APK, the host test package
# and the test spec, schedules one run on ONE Android device, waits, downloads the probe report
# and deletes the uploads. See docs/design/cloud-farms.md, "E1 runbook".
#
# Needs AWS credentials in the environment (the workflow gets short-lived ones through GitHub
# OIDC) and:
#   AWS_E1_DEVICEFARM_PROJECT_ARN  Device Farm project (us-west-2)
#   E1_APK                         agent-debug.apk (uploaded as the app; also inside the package)
#   E1_TEST_PACKAGE                prism-e1-aws-test-package.zip (build-aws-package.sh)
#   E1_OUT                         output directory for e1-aws-device-farm.json and aws-run.json
# Optional:
#   E1_JOB_TIMEOUT_MINUTES         device-minute cap for the job, default 15 (the cost cap)
#   E1_QUEUE_TIMEOUT_MINUTES       extra wait for a free device, default 30
#
# Fail-safe rules: exits before any AWS call when a variable is missing; never prints
# credentials, ARNs or pre-signed URLs (they are masked in GitHub logs and passed to curl on
# stdin); stops the run on any exit before it completed; deletes its uploads. Never `set -x`.
set -euo pipefail

: "${AWS_E1_DEVICEFARM_PROJECT_ARN:?AWS_E1_DEVICEFARM_PROJECT_ARN is not set; nothing was run}"
: "${E1_APK:?E1_APK is not set}"
: "${E1_TEST_PACKAGE:?E1_TEST_PACKAGE is not set}"
: "${E1_OUT:?E1_OUT is not set}"
job_timeout=${E1_JOB_TIMEOUT_MINUTES:-15}
queue_timeout=${E1_QUEUE_TIMEOUT_MINUTES:-30}
case "$job_timeout" in '' | *[!0-9]*) echo "E1_JOB_TIMEOUT_MINUTES must be a number" >&2; exit 2 ;; esac
case "$queue_timeout" in '' | *[!0-9]*) echo "E1_QUEUE_TIMEOUT_MINUTES must be a number" >&2; exit 2 ;; esac
if [ "$job_timeout" -lt 5 ] || [ "$job_timeout" -gt 30 ]; then
  echo "E1_JOB_TIMEOUT_MINUTES must be between 5 and 30 (cost cap, see the runbook)" >&2
  exit 2
fi
here=$(cd "$(dirname "$0")" && pwd)
spec="$here/aws-testspec.yml"
for f in "$E1_APK" "$E1_TEST_PACKAGE" "$spec"; do
  [ -f "$f" ] || { echo "Missing file: $f" >&2; exit 2; }
done
command -v aws >/dev/null || { echo "aws CLI not found" >&2; exit 2; }
command -v jq >/dev/null || { echo "jq not found" >&2; exit 2; }
mkdir -p "$E1_OUT"

# Device Farm exists only in us-west-2.
export AWS_REGION=us-west-2 AWS_DEFAULT_REGION=us-west-2 AWS_PAGER=""

mask() {
  if [ -n "${GITHUB_ACTIONS:-}" ] && [ -n "$1" ]; then echo "::add-mask::$1"; fi
}
mask "$AWS_E1_DEVICEFARM_PROJECT_ARN"
project=$AWS_E1_DEVICEFARM_PROJECT_ARN

df() { aws devicefarm "$@" --output json; }

# curl with the URL on stdin, so a pre-signed URL never appears in argv or in error messages.
curl_url() {
  local url=$1
  shift
  printf 'url = "%s"\n' "$url" | curl --config - -sS --fail --retry 3 "$@"
}

uploads=()
run_arn=""
run_done=false
# shellcheck disable=SC2329 # invoked by the EXIT trap
cleanup() {
  local code=$?
  if [ -n "$run_arn" ] && [ "$run_done" != true ]; then
    echo "Stopping the run so it cannot use more device minutes."
    df stop-run --arn "$run_arn" >/dev/null || echo "::warning::stop-run failed; stop the run in the Device Farm console."
  fi
  for u in "${uploads[@]}"; do
    df delete-upload --arn "$u" >/dev/null || echo "::warning::could not delete an upload; delete it in the console."
  done
  exit "$code"
}
trap cleanup EXIT
trap 'exit 130' INT TERM

# upload <name> <type> <file>: writes the upload ARN to $E1_OUT/.arn once processing succeeded.
# Called directly, not in $(...), so the `uploads` list used by cleanup is kept.
upload() {
  local json arn url status
  json=$(df create-upload --project-arn "$project" --name "$1" --type "$2")
  arn=$(jq -r '.upload.arn' <<<"$json")
  url=$(jq -r '.upload.url' <<<"$json")
  mask "$arn"
  mask "$url"
  uploads+=("$arn")
  curl_url "$url" -T "$3" -o /dev/null
  for _ in $(seq 1 60); do
    json=$(df get-upload --arn "$arn")
    status=$(jq -r '.upload.status' <<<"$json")
    case "$status" in
      SUCCEEDED)
        printf '%s' "$arn" >"$E1_OUT/.arn"
        return 0
        ;;
      FAILED)
        echo "Upload $1 ($2) failed processing: $(jq -r '.upload.message // .upload.metadata // ""' <<<"$json")" >&2
        return 1
        ;;
    esac
    sleep 5
  done
  echo "Upload $1 did not finish processing in 5 minutes" >&2
  return 1
}

echo "Uploading the agent APK as the app"
upload agent-debug.apk ANDROID_APP "$E1_APK"
app_arn=$(cat "$E1_OUT/.arn")
echo "Uploading the test package"
upload prism-e1-aws-test-package.zip APPIUM_NODE_TEST_PACKAGE "$E1_TEST_PACKAGE"
pkg_arn=$(cat "$E1_OUT/.arn")
echo "Uploading the test spec"
upload prism-e1-testspec.yml APPIUM_NODE_TEST_SPEC "$spec"
spec_arn=$(cat "$E1_OUT/.arn")
rm -f "$E1_OUT/.arn"

# Exactly one device: an Android 10+ phone that is highly available, picked by Device Farm.
selection=$(jq -n '{
  filters: [
    { attribute: "PLATFORM", operator: "EQUALS", values: ["ANDROID"] },
    { attribute: "OS_VERSION", operator: "GREATER_THAN_OR_EQUALS", values: ["10"] },
    { attribute: "FORM_FACTOR", operator: "EQUALS", values: ["PHONE"] },
    { attribute: "AVAILABILITY", operator: "EQUALS", values: ["HIGHLY_AVAILABLE"] }
  ],
  maxDevices: 1
}')
echo "Scheduling one run (job timeout ${job_timeout} min)"
json=$(df schedule-run \
  --project-arn "$project" \
  --app-arn "$app_arn" \
  --name "prism-e1-${GITHUB_RUN_ID:-local}" \
  --device-selection-configuration "$selection" \
  --test "$(jq -n --arg p "$pkg_arn" --arg s "$spec_arn" \
    '{type: "APPIUM_NODE", testPackageArn: $p, testSpecArn: $s}')" \
  --execution-configuration "jobTimeoutMinutes=$job_timeout,videoCapture=false")
run_arn=$(jq -r '.run.arn' <<<"$json")
mask "$run_arn"

deadline=$(($(date +%s) + (job_timeout + queue_timeout) * 60))
status=""
while :; do
  json=$(df get-run --arn "$run_arn")
  status=$(jq -r '.run.status' <<<"$json")
  echo "$(date -u +%H:%M:%S) run status: $status"
  [ "$status" = COMPLETED ] && break
  if [ "$(date +%s)" -gt "$deadline" ]; then
    echo "::error::Run not completed within $((job_timeout + queue_timeout)) minutes; stopping it."
    exit 1
  fi
  sleep 30
done
run_done=true

# Run metadata without ARNs or account data (the artifact may be public).
jq '{
  provider: "aws-device-farm",
  status: .run.status,
  result: .run.result,
  resultCode: .run.resultCode,
  created: .run.created,
  deviceMinutes: .run.deviceMinutes,
  counters: .run.counters,
  jobTimeoutMinutes: .run.jobTimeoutMinutes
}' <<<"$json" >"$E1_OUT/aws-run.json"
cat "$E1_OUT/aws-run.json"

jobs_json=$(df list-jobs --arn "$run_arn")
job_arn=$(jq -r '.jobs[0].arn // empty' <<<"$jobs_json")
mask "$job_arn"
jq '{ device: (.jobs[0].device | { name, model, os, platform, formFactor }) , result: .jobs[0].result }' \
  <<<"$jobs_json" >"$E1_OUT/aws-job.json" || true
if [ -z "$job_arn" ]; then
  echo "::error::The run has no job; see the Device Farm console."
  exit 1
fi

arts=$(df list-artifacts --arn "$job_arn" --type FILE)
url=$(jq -r '[.artifacts[] | select(.type == "CUSTOMER_ARTIFACT")][0].url // empty' <<<"$arts")
if [ -z "$url" ]; then
  echo "::error::No customer artifacts; the probe did not run. See the TESTSPEC_OUTPUT log in the console."
  exit 1
fi
mask "$url"
tmp=$(mktemp -d)
curl_url "$url" -o "$tmp/customer-artifacts.zip"
unzip -q -o "$tmp/customer-artifacts.zip" -d "$tmp/x"
report=$(find "$tmp/x" -name 'e1-aws-device-farm.json' | head -1)
if [ -z "$report" ]; then
  echo "::error::e1-aws-device-farm.json not in the customer artifacts."
  exit 1
fi
cp "$report" "$E1_OUT/e1-aws-device-farm.json"
rm -rf "$tmp"
echo "Report: $E1_OUT/e1-aws-device-farm.json"
jq -e '.ok == true' "$E1_OUT/e1-aws-device-farm.json" >/dev/null
