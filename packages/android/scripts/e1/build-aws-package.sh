#!/usr/bin/env bash
# Cloud experiment E1 (P0-23): builds the AWS Device Farm test package from an already built
# @prismtest/android dist/ and agent APK. No network, no credentials.
#
# Usage: build-aws-package.sh <agent-debug.apk> <packages/android/dist> <out-dir>
# Writes <out-dir>/prism-e1-aws-test-package.zip: one `npm pack` tarball whose package/ holds
# dist/ and agent-debug.apk (the layout aws-testspec.yml expects).
set -euo pipefail

if [ "$#" -ne 3 ]; then
  echo "Usage: $0 <agent-debug.apk> <dist-dir> <out-dir>" >&2
  exit 2
fi
apk=$1
dist=$2
out=$3
[ -f "$apk" ] || { echo "Agent APK not found: $apk" >&2; exit 2; }
[ -f "$dist/e1.js" ] || { echo "$dist/e1.js not found; run pnpm --filter @prismtest/android build" >&2; exit 2; }

mkdir -p "$out"
out=$(cd "$out" && pwd)
stage=$(mktemp -d)
trap 'rm -rf "$stage"' EXIT

mkdir -p "$stage/pkg"
cp -R "$dist" "$stage/pkg/dist"
cp "$apk" "$stage/pkg/agent-debug.apk"
# Only the built JavaScript and the APK: no sources, no maps of local paths, no .env files.
find "$stage/pkg/dist" -type f ! -name '*.js' ! -name '*.cjs' -delete
cat > "$stage/pkg/package.json" <<'JSON'
{
  "name": "prism-e1-host",
  "version": "0.0.0",
  "private": true,
  "description": "Prism cloud experiment E1 host probe (P0-23)",
  "license": "MIT",
  "type": "module",
  "files": ["dist", "agent-debug.apk"]
}
JSON

(cd "$stage/pkg" && npm pack --silent --pack-destination "$stage" >/dev/null)
rm -f "$out/prism-e1-aws-test-package.zip"
(cd "$stage" && zip -q "$out/prism-e1-aws-test-package.zip" ./*.tgz)
echo "Test package: $out/prism-e1-aws-test-package.zip"
unzip -l "$out/prism-e1-aws-test-package.zip"
tar -tzf "$stage"/*.tgz
