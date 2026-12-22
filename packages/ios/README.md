# @prismtest/ios

Host side of the Prism iOS driver (macOS with Xcode only). Status: **P0-10 spike**. It contains:

- `Simctl`: `xcrun simctl` wrapper (list, pick an iPhone on iOS 16+, boot, terminate, app data container).
- `launchRunner`: starts the XCTest runner from [`packages/ios-runner`](../ios-runner) with
  `xcodebuild test-without-building`, passing the port and the per-launch token through
  `TEST_RUNNER_PRISM_*` environment variables (never on the command line), waits for `GET /version`,
  runs `hello`, and stops it again.
- `RunnerClient`: the protocol client (`hello`, `session.start`, `tree.get`, `action.tap`).
- `hitTest`: the provisional iOS hit test of `docs/design/protocol.md` §9.2, and `PROBES`, the
  z-order checks that compare it with UIKit.
- `spike.ts`: the measurement harness.

The driver interface (P0-03) for iOS comes in phase 2. Design and results:
[`docs/design/ios-runner.md`](../../docs/design/ios-runner.md).

## Run the spike

Needs macOS, Xcode 15 or later with an iOS 16+ simulator runtime, Node.js 22.12+, pnpm and
[XcodeGen](https://github.com/yonaskolb/XcodeGen) (`brew install xcodegen`). No Apple account,
certificate or signing: simulator builds are ad-hoc signed.

```sh
pnpm install --frozen-lockfile
pnpm --filter @prismtest/ios build
node packages/ios/dist/spike.js --project-dir packages/ios-runner --build --compare-quiescence
```

Options: `--udid <udid>` or `--device-name "iPhone 15"` (default: an available iPhone on the newest
iOS runtime), `--iterations 30`, `--skip-zorder`, `--out p0-10-results.json`, `--log p0-10-xcodebuild.log`,
`--summary <file>` (appends a Markdown summary). CI runs the same command in
`.github/workflows/ios-runner.yml`.
