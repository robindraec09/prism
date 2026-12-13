<!-- One roadmap task per PR. See CONTRIBUTING.md. Branch name: <task-id>-short-name -->

## Task

Roadmap task: <!-- e.g. P0-06 (link the issue if there is one) -->
Requirements: <!-- e.g. WEB-1, CORE-5, or "—" -->

## What changed

<!-- 2–5 bullets. Name any package outside the task's scope that you touched, and why. -->

## How it was tested

<!-- Commands run, browsers/devices/emulators used, benchmark numbers if relevant.
     Say whether the real-browser tests ran or were skipped (no browser found). -->

## Checklist

- [ ] `pnpm typecheck && pnpm lint && pnpm format:check && pnpm test && pnpm build` pass
- [ ] `./gradlew testDebugUnitTest lintDebug assembleDebug` passes (only if `packages/android-agent` changed)
- [ ] Tests added or updated; none weakened or skipped
- [ ] Public APIs have TSDoc with an example
- [ ] No Playwright/Selenium/Puppeteer/WebdriverIO/Appium dependency (cloud fallback adapter excepted)
- [ ] New dependencies are MIT-compatible (MIT, BSD, Apache 2.0, ISC); licence named above
- [ ] Protocol changes are versioned and documented in `docs/design/protocol.md`
- [ ] Docs updated, or no user-facing change
- [ ] Reviewed by the `reviewer` agent

## Needs a human

<!-- Merging, publishing, secrets, accounts, signing, physical devices, PRD/licence/governance changes,
     spending — or "None" -->
