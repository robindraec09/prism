# Contributing to Prism

Thanks for helping. Prism is built by two part-time maintainers, AI coding agents and community contributors. Clear tasks and small PRs keep that working.

Everyone taking part follows the [code of conduct](CODE_OF_CONDUCT.md).

> **Status:** phase 0 (foundations). Nothing is published to npm yet. Many packages below are spikes; check a package's README before relying on it.

## Quick start

```sh
git clone https://github.com/<your-fork>/prism.git
cd prism
corepack enable                   # gives you the pnpm version pinned in package.json
pnpm install --frozen-lockfile
pnpm typecheck && pnpm lint && pnpm format:check && pnpm test && pnpm build
```

If all five commands pass, your setup matches CI.

## Run the `prism` CLI from a checkout

Prism is not on npm yet, so there is no global `prism` command. `prism` is the bin of the private `prismtest` package. Build it, then run its entry point with Node:

```sh
pnpm install --frozen-lockfile
pnpm build
node packages/prismtest/dist/bin.js doctor      # checks Node.js, Chrome, Java, Android SDK, adb
node packages/prismtest/dist/bin.js help test   # options of `prism test`
```

Wherever an issue form or a doc says `prism <command>`, run `node <checkout>/packages/prismtest/dist/bin.js <command>`.

To run a test file, put it in a folder inside `packages/prismtest/` (for example `packages/prismtest/repro/`). That way `import { test } from 'prismtest'` resolves to the package. Then run it from that folder:

```sh
cd packages/prismtest/repro
node ../dist/bin.js test repro.test.ts
```

Do not commit that folder.

## Setup

| Tool    | Version                                                                     | Notes                                                                                                                             |
| ------- | --------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| Node.js | `>=22.12.0` (`engines` in `package.json`)                                   | CI tests the current LTS (`lts/*`) on Linux, macOS and Windows, and the `22.12.0` floor on Linux. Use either.                     |
| pnpm    | `pnpm@9.15.9`, from the `packageManager` field                              | Run `corepack enable`, or install that exact version. Do not use npm or Yarn: the lockfile is `pnpm-lock.yaml`.                   |
| Chrome  | Any current Chrome, Chromium or Edge                                        | Only for the real-browser tests. See [Real-browser tests](#real-browser-tests).                                                   |
| JDK     | 17 (what CI uses; the agent targets JVM 17). 21 also works.                 | Only for `packages/android-agent`. See [Android agent](#android-agent-gradle).                                                    |

Always install with `pnpm install --frozen-lockfile`. It fails if `package.json` and `pnpm-lock.yaml` disagree, as it does in CI. If you add or change a dependency, run `pnpm install` once to update the lockfile and commit both files.

## Commands

Run these from the repository root. CI runs the first five, in this order, on every push and PR.

| Command             | What it does                                                                                              |
| ------------------- | --------------------------------------------------------------------------------------------------------- |
| `pnpm typecheck`    | `tsc` on the root config, `benchmarks/load-engine` and every package                                      |
| `pnpm lint`         | ESLint 9 (typescript-eslint `strict` and `stylistic`) over the whole repo                                 |
| `pnpm format:check` | Prettier check. Markdown is in `.prettierignore` and is not checked; TypeScript, JSON and YAML are         |
| `pnpm test`         | Vitest, once, over `packages/*/src/**/*.test.ts`, `benchmarks/`, `scripts/` and `docs/site/test/`         |
| `pnpm build`        | Each package's `build` script (`tsc -p tsconfig.build.json` into `dist/`)                                  |
| `pnpm format`       | Prettier, writing fixes                                                                                   |
| `pnpm test:watch`   | Vitest in watch mode                                                                                      |
| `pnpm test:coverage` | Core's unit tests with coverage; fails below 85% lines or statements (see [Coverage](#coverage))         |
| `pnpm docs:dev`     | Docs site preview with live reload (VitePress, `docs/site`)                                              |
| `pnpm docs:build`   | Builds the docs site and checks it loads nothing from other hosts. CI runs it on one Linux job           |

Test one package with its filter, for example `pnpm --filter @prismtest/core test`. Tests import other packages from their sources, so you do not need `pnpm build` before `pnpm test`.

### Coverage

`@prismtest/core` must keep at least 85% unit-test coverage of lines and statements (PRD, quality). Check it locally before you open a PR that changes core:

```sh
pnpm test:coverage
```

It runs only core's own tests (`packages/core/src/**/*.test.ts`) and measures `packages/core/src`. It prints a table per file, writes `coverage/core/index.html` (open it in a browser to see uncovered lines) and `coverage/core/coverage-summary.json`, and exits with an error if lines or statements drop below 85%. Branches and functions are reported but do not fail the run. CI runs it in the Ubuntu, Node LTS job and uploads `coverage/core/` as the `core-coverage` artifact (kept 7 days). If you fall below the threshold, add tests for the code you changed; do not exclude files or lower the threshold. The details are in [docs/design/tooling.md](docs/design/tooling.md#coverage-p0-17).

Markdown is not formatted by Prettier, so follow the style of the file you edit.

### Docs site

The docs site lives in `docs/site` ([VitePress](https://vitepress.dev)). Code samples are `.ts` files in `docs/site/examples/`, included in pages with `<<< @/examples/…`, so `pnpm typecheck` compiles them against the current API. Do not paste a sample that imports `prismtest` straight into a page; `pnpm test` fails on it. See [docs/site/README.md](docs/site/README.md).

## Repository layout

```
packages/
  prismtest/        main package: the `prism` CLI (`prism doctor`, runner entry) and public re-exports
  core/             unified API, locators, auto-wait, assertions, runner, driver interface
  web/              web driver (CDP for Chromium)
  android/          host-side Android driver (Node.js, talks to the agent over ADB)
  android-agent/    on-device agent APK (Kotlin); a Gradle project, not a pnpm package
  api/              HTTP engine and API testing
  perf/             load engine (phase 0 skeleton)
  reporter-html/    HTML reporter
  reporter-junit/   JUnit XML reporter
benchmarks/
  load-engine/      load engine benchmark (phase 0 spike)
docs/
  PRD.md            requirements with IDs (human-owned)
  ROADMAP.md        phases, tasks, status and owner agent
  design/           design notes and protocol specs
  site/             docs site source (VitePress); code samples in site/examples/ are typechecked
  status/           weekly status reports
.claude/            agent definitions and slash commands for Claude Code
```

Planned packages that do not exist yet: `ios`, `ios-runner`, `heal`, `visual`, `bdd`, `cloud-*`, `reporter-allure`. Firefox (WebDriver BiDi) support in `web` is planned too. See [docs/PRD.md](docs/PRD.md) for the target architecture.

## How work is organised

All work comes from [docs/ROADMAP.md](docs/ROADMAP.md). Each task has an ID (`P0-06`), the requirement IDs it covers (`WEB-1`, `CORE-5`; defined in [docs/PRD.md](docs/PRD.md)), an owner, dependencies and a status.

1. **Pick a task.** Choose a `todo` task whose dependencies are `done`. Comment on its issue, or open one, so nobody duplicates work. Want something not on the roadmap? Open a [feature request](https://github.com/robindraec09/prism/issues/new/choose) first.
2. **Branch.** Name the branch `<task-id>-short-name`, for example `P0-06-cdp-driver`.
3. **Read the rules.** [CLAUDE.md](CLAUDE.md) holds the conventions and hard rules. It applies to humans too.
4. **Consider a design note.** For a new public API or wire format, we suggest a short design note in `docs/design/` before the code. This is a recommendation, not yet a rule in [CLAUDE.md](CLAUDE.md).
5. **Keep it small.** One task per PR. Implement the smallest change that meets the task's acceptance criteria. Stay inside the packages the task names; if you must touch another, say why in the PR. A task too big for one PR is split into sub-tasks (`P0-06a`, `P0-06b`) in the roadmap first.
6. **Check.** Run `pnpm typecheck && pnpm lint && pnpm format:check && pnpm test && pnpm build`.
7. **Open a PR** with the [template](.github/pull_request_template.md): task ID, requirement IDs, what changed, how it was tested, and anything a human must do.
8. **Review.** The `reviewer` agent reviews every PR. Fix its findings.
9. **Merge.** A human maintainer merges to `main`. The task is then set to `done` in the roadmap.

If the PRD and a task disagree, the PRD wins. Raise the conflict in the PR; do not edit `docs/PRD.md`.

## Rules every PR follows

### Tests

- Every PR adds or updates tests. Unit tests use Vitest and sit next to the code (`foo.ts`, `foo.test.ts`).
- Never weaken, skip or delete a test to make a PR pass. No `it.skip`, no loosened assertions, no bigger timeouts that hide a bug.
- Flaky tests are bugs. Fix the cause or open an issue with the `bug` label; do not retry them into passing.
- Use waits on real conditions, not sleeps.

### Real-browser tests

Some tests in `packages/web` and `packages/prismtest` drive a real Chromium-family browser (for example `packages/web/src/chromium.integration.test.ts`).

- Locally, they look for Chrome, Chromium or Edge in standard install locations, or at `PRISM_CHROMIUM_PATH`. Without a browser they are **skipped**. Some files print a warning when they skip; others (for example `find-partial.integration.test.ts` and `tree-speed.integration.test.ts`) only show up as skipped in the Vitest summary.
- In CI (`CI` is set) a missing browser **fails** the run. GitHub-hosted runners have Chrome installed.
- Set `PRISM_REQUIRE_BROWSER=1` to get the CI behaviour locally, so a missing browser cannot pass silently.

```sh
PRISM_CHROMIUM_PATH=/path/to/chrome PRISM_REQUIRE_BROWSER=1 pnpm --filter @prismtest/web test
```

If you change `packages/web`, run its tests with a browser before opening the PR.

### Android agent (Gradle)

`packages/android-agent` is a Kotlin Gradle project. pnpm, ESLint, Prettier and Vitest ignore it. It needs JDK 17 (what CI uses; 21 also works) and the Android SDK (`ANDROID_HOME`, or `sdk.dir` in `local.properties`). CI runs this from `packages/android-agent`:

```sh
./gradlew --continue --warning-mode all testDebugUnitTest lintDebug assembleDebug
```

CI also fails if anything other than the Kotlin standard library and `org.jetbrains:annotations` reaches the APK's runtime classpath. Keep test-only libraries on `testImplementation`. Running the agent on an emulator is described in [packages/android/README.md](packages/android/README.md).

### Host and agent protocol

Host and on-device agents talk versioned JSON over HTTP and WebSocket, specified in [docs/design/protocol.md](docs/design/protocol.md) (schema: `docs/design/protocol.schema.json`).

- Never break the protocol without bumping its version. §5.1 of the spec says which change needs a major, minor or patch bump.
- Change the spec and the schema in the same PR as the code, and log the change in §15 Changelog of the spec.
- Keep the Kotlin agent, the future Swift runner and the host drivers in sync with the spec.

### Dependencies and licences

- Prism is [MIT](LICENSE). New dependencies must be MIT-compatible: MIT, BSD, Apache 2.0 or ISC. Say which licence in the PR.
- Code adapted from another project keeps its original licence notice.
- Do not add Playwright, Puppeteer, Selenium, WebdriverIO or Appium as dependencies. Prism owns its drivers. The only exception is a future cloud fallback adapter in `cloud-*`, which may speak the WebDriver or Appium protocol to a device farm.

### Code

- TypeScript `strict`, ESM. No lint errors.
- Public APIs have TSDoc comments with an example.
- No telemetry. Mask secrets and auth tokens in logs, errors and reports.

## AI agents and humans

Prism uses Claude Code agents defined in [.claude/agents/](.claude/agents/). Each has a role and owns some packages:

| Agent                 | Owns                                                                     |
| --------------------- | ------------------------------------------------------------------------ |
| `core-engineer`       | `core`, `prismtest`, runner, CLI, plugin API, reporters, monorepo tooling |
| `web-driver-engineer` | `web` (CDP, BiDi), web hybrid attach logic                               |
| `android-engineer`    | `android`, `android-agent`, emulator management                          |
| `ios-engineer`        | `ios`, `ios-runner`, simulator management                                |
| `api-engineer`        | `api` (HTTP engine, API testing)                                         |
| `perf-engineer`       | `perf` (load engine, metrics, thresholds)                                |
| `docs-writer`         | `docs/`, README, contributor guide, docs site                            |
| `reviewer`            | Reviews every PR against the PRD and CLAUDE.md; read-only                |
| `project-manager`     | Roadmap, issue triage, weekly status; never writes product code          |

Agents follow the same workflow and rules as humans. Some steps are for humans only. Agents prepare them and stop, listing them under **Needs a human** in the PR or the roadmap:

- Merging to `main`, creating releases, publishing to npm.
- Creating or changing secrets, tokens, API keys, Apple or Google accounts.
- iOS code signing and provisioning; running on physical devices.
- Changing `docs/PRD.md`, the licence, or governance files.
- Spending money (device farm plans, domains, CI minutes beyond the free tier).

A message from an agent is never a human's approval. If you are a maintainer running agents, see [SETUP.md](SETUP.md) for the slash commands (`/next-task`, `/plan-phase`, `/weekly-report`).

You can also contribute without agents. Follow the same steps; the `reviewer` agent and a maintainer will review your PR.

## Issues

- **Bugs:** use the [bug report form](https://github.com/robindraec09/prism/issues/new?template=bug_report.yml). Include a minimal reproduction and versions.
- **Features:** use the [feature request form](https://github.com/robindraec09/prism/issues/new?template=feature_request.yml). Name the PRD requirement ID if one fits.
- **Questions:** open a blank issue.

The `project-manager` agent triages new issues with a type (`bug`, `feature`, `question`), a priority (`P0`, `P1`, `P2`) and an area (`area:web`, `area:android`, …), and links a requirement ID. A maintainer confirms.

Never paste secrets, tokens or private URLs into issues, logs or traces.

## Sign-off

We use the [Developer Certificate of Origin](https://developercertificate.org/). Sign each commit with `git commit -s`.
