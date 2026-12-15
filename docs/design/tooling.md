# Monorepo tooling (P0-01)

| Concern | Choice | Why |
| --- | --- | --- |
| Package manager | pnpm 9 workspaces, pinned by `packageManager` | Strict dependency isolation catches undeclared imports; CI reads the version from `package.json`. |
| Runtime | Node.js `>=22.12.0` (LTS); CI runs `lts/*` on all OSes plus `22.12.0` on Linux | Oldest maintained LTS line with `require(esm)`, which eases the planned CommonJS build. CI tests the `engines` floor. |
| Language | TypeScript 5, `tsconfig.base.json` extended per package and by a root `tsconfig.json` for root config files | `strict` plus `noUncheckedIndexedAccess`; `module`/`moduleResolution` `NodeNext`, target ES2023, `verbatimModuleSyntax`, declarations and source maps with inlined sources (no declaration maps: they would point at `src/`, which is not published; P0-30). Options these already imply are left out. |
| Build | `node ../../scripts/clean-dist.mjs && tsc -p tsconfig.build.json && node ../../scripts/build-cjs.mjs` per package → `dist/` | No bundler needed for libraries; tests are excluded from the build config. The first step removes `dist/`, so output of a deleted or renamed source never lingers there and gets published (P0-30). The last step adds the CommonJS entry and `.d.cts` declarations (see "CommonJS build" below). |
| Lint | ESLint 9 flat config + typescript-eslint `strict` and `stylistic` | `eslint-config-prettier` is applied last so ESLint never fights Prettier. Run once from the root (`pnpm lint`). |
| Format | Prettier 3 (single quotes, 100 cols, trailing commas, LF) | Markdown is ignored so human-owned docs (PRD, CLAUDE.md) and agent-edited roadmap files are never rewritten. `.gitattributes` forces LF so Windows CI agrees. |
| Tests | Vitest, one root config: `packages/*/src/**/*.test.ts`, `benchmarks/**/*.test.ts`, `scripts/**/*.test.ts` and `docs/site/test/**/*.test.ts` (docs site, P0-14) | Tests sit next to the code; mocks, env and globals are restored between tests. |

## Root scripts

`build` runs each package's script (`pnpm -r`). `typecheck` checks the root `tsconfig.json` (`vitest.config.ts`), then each package. `test`, `lint`, `format` and `format:check` run once from the root. Each package also has a `test` script that runs the root Vitest config filtered to that package (`pnpm --filter @prismtest/core test`), and declares the dev dependencies it imports (`vitest`, `@types/node`, `typescript`). CI runs install, typecheck, lint, format check, test and build on Linux, macOS and Windows. `test:coverage` runs core's tests with coverage and the 85% threshold (see "Coverage" below).

`docs:dev`, `docs:build` and `docs:preview` run the docs site (`docs/site`, P0-14) through `pnpm --filter @prismtest/docs-site`. `docs/site` is a private workspace package (listed in `pnpm-workspace.yaml` next to `packages/*` and `tests/*`) with no `build` script, so `pnpm build` skips it; its `typecheck` script runs as part of `pnpm typecheck`. The root `package.json` has one `pnpm.overrides` entry, `"vitepress>vite": "6.4.6"`, which moves VitePress off Vite 5 and its dev-server advisories. Details, including why the override is exact: [docs-site.md](docs-site.md).

`test:dist` runs the smoke test of the built packages (`tests/cjs-smoke`, below). It needs `pnpm build` first, so it is not part of `pnpm test`; CI runs it right after `pnpm build` on every OS and Node version in the matrix.

`test:pack` runs the packed-tarball smoke test (`scripts/pack-smoke.mjs`, see "Packed-tarball smoke test" below). It builds by itself, from a clean `dist/` (`pnpm test:pack --no-build` packs the existing `dist/` instead, for CI right after `pnpm build`), and needs npm (shipped with Node.js) and the registry for third-party dependencies.

## CommonJS build (P0-16)

The PRD asks for "ESM + CommonJS". Every package that will be published (`prismtest`, `@prismtest/core`, `api`, `web`, `android`, `perf`, `reporter-html`, `reporter-junit`) has both, and so does the `prismtest/api` subpath export. The only ESM-only package is `tests/cjs-smoke`: private, never published, a test of the others. Packages and subpath exports added later follow the same recipe: the `exports` shape and `build` script below, and an entry in the smoke test.

**One implementation, two entries.** The code is compiled once, as ES modules. `dist/index.cjs` is a generated CommonJS entry that does `module.exports = require('./index.js')`, which relies on Node's `require(esm)`. That is unflagged from Node 22.12, which is exactly our `engines` floor. We chose this over a second `tsc` pass to CommonJS because:

- **No dual-package hazard.** `require(esm)` and `import` share Node's ES module cache, so a process that loads core both ways still has one driver registry, one secret registry and one `launch()` default. A second compiled copy would have split each module-level singleton in two (a driver registered through `require` invisible to a `launch()` loaded through `import`), and we would have had to move every such singleton onto `globalThis`, and keep doing so for each new one.
- **No CommonJS rewrites of ESM-only code.** core's runner locates its worker entry and source directory with `import.meta.url`, the worker entry uses top-level await, and the driver registry and config loader use real `import()` to load ES module drivers, configs and reporters. All of this keeps working unchanged for CommonJS callers, because it still runs as ESM.
- **Half the package size** and no new build dependency.

The cost is that the CommonJS entry needs a real `require(esm)`: Node 22.12 or later (guaranteed by `engines`), and not a loader that replaces `require` (Jest's module registry, for example). In those cases the entry throws an error that names the package, the Node version and the error code, and says to upgrade Node or use `import()`. `require(esm)` also refuses an ES module graph with top-level await (`ERR_REQUIRE_ASYNC_MODULE`): a package's main entry must never pull in a module with top-level await (core's worker entry has one, but is only ever a worker's entry point). The smoke test catches a regression. On Node 22.12.x exactly, `require(esm)` prints an `ExperimentalWarning` unless the `require()` call sits under `node_modules`; ours does once installed, so users do not see it (Node 22.13 and later never print it by default). In this workspace pnpm links the packages to their real paths, so the smoke test does print it on 22.12.

**Types.** TypeScript consumers with `module`/`moduleResolution` `node16` or `nodenext` pick types per condition. For `require` they get `dist/**/*.d.cts`: a copy of each `.d.ts` with relative `./x.js` specifiers rewritten to `./x.cjs`, so the declarations describe a CommonJS module and never trip TS1479 (a CommonJS file importing an ES module). There are no declaration maps (P0-30): they would point at `src/*.ts`, which the packages do not ship, so go-to-definition lands in the `.d.ts`/`.d.cts` files, which keep the TSDoc. `scripts/build-cjs.mjs` generates both the entries and the declarations from the package's `exports`, and refuses an `exports` entry that does not follow this shape:

```json
"exports": {
  ".": {
    "import": { "types": "./dist/index.d.ts", "default": "./dist/index.js" },
    "require": { "types": "./dist/index.d.cts", "default": "./dist/index.cjs" }
  },
  "./package.json": "./package.json"
},
"main": "./dist/index.js",
"types": "./dist/index.d.ts",
```

`main` and `types` are fallbacks for tools that ignore `exports`; `main` points at the ES module entry, which both `import` and (through `require(esm)`) `require` can load. `./package.json` is exported so tools can read the version. `sideEffects` stays `false` everywhere except `prismtest`, whose import registers its bundled drivers: it lists both `./dist/index.js` and `./dist/index.cjs`.

**The `prism` CLI** (`prismtest`'s `bin`, `dist/bin.js`) is an ES module that Node runs directly, so it is the same whether the project around it is CommonJS or ESM. User test files, configs and reporters may be either; the runner loads them with `import()`.

**Smoke test** (`tests/cjs-smoke`, `pnpm test:dist`). A private CommonJS workspace package that depends on every published package, so it resolves them like a consumer does: through `node_modules` and `exports`. The list of published packages, each with one runtime export to compare, is `tests/cjs-smoke/packages.cjs`. With `node --test` it checks, per package, that `require()` resolves to `index.cjs`, that `require()` and `import()` (from the CommonJS file) return the same objects, and that the dual entries ship; that core's driver and secret registries are shared between `require` and `import`, and that `prismtest` loaded with `require` uses the same core; and that the `prism` bin runs. `smoke.test.mjs` does the same from an ES module (`import()` and `createRequire`). Before that, `tsc` typechecks a CommonJS consumer (`consumer.cts`) and an ESM one (`consumer.mts`) under `node16` with `skipLibCheck: false`, which checks every published declaration file too. `scripts/build-cjs.test.ts` (part of `pnpm test`) unit-tests the generator, including the error the CommonJS entry throws.

## Packed-tarball smoke test (P0-30)

`test:dist` loads `dist/` through workspace links, so it cannot see what `pnpm publish` would leave out or add. `pnpm test:pack` (`scripts/pack-smoke.mjs`) tests the tarballs themselves, before the first publish:

1. **Clean build.** Removes every published package's `dist/` and runs `pnpm build`. Each package's `build` script also starts with `scripts/clean-dist.mjs`, so a human running `pnpm build && pnpm publish` gets the same guarantee. With `--no-build` the script skips this step and packs the existing `dist/` (it fails if a package has none); that is safe after `pnpm build`, which cleans each `dist/` itself.
2. **Pack.** `pnpm pack` in every directory under `packages/` that has a package.json (today `prismtest`, `@prismtest/core`, `api`, `web`, `android`, `perf`, `reporter-html`, `reporter-junit`; `android-agent` is a Gradle project). The list is derived, then compared with `tests/cjs-smoke/packages.cjs`: a new package that is not in the smoke tests fails. `pnpm pack` rewrites `workspace:*` to the version, like `pnpm publish`, and copies the root `LICENSE` into packages that have none.
3. **File list** (`scripts/pack-check.mjs`, unit-tested in `scripts/pack-check.test.ts` on hand-made tarballs; read with `node:zlib` and a small tar reader, no new dependency). Each tarball may hold only `dist/**`, `package.json`, `README.md` and `LICENSE`, and must hold all three. No test code in `dist/` (`*.test.*`, `*.test-helper.*`, `test-utils/`, `test-fixtures/`). Every `exports` target (all conditions), `main`, `types`, `bin` and `sideEffects` entry must be in the tarball, and each bin must start with `#!/usr/bin/env node`. Every source map must inline its sources or point at files in the tarball, and every `sourceMappingURL` must point at a file in the tarball. Every compiled file in `dist/` must have a `src/` file of the same name, which catches stale output even if `dist/` was not cleaned. Every package that a compiled file (`.js`, `.cjs`, `.d.ts`, `.d.cts`) imports, statically, with `import()` or with `require()`, must be the package itself or in its `dependencies`, `peerDependencies` or `optionalDependencies` (comment lines, where TSDoc examples import packages, are skipped). Each problem names the package and the file. The tar reader refuses GNU long-name and sparse entries (`L`, `K`, `S`; npm and pnpm write ustar with PAX headers) and a truncated archive.
4. **Install.** Two fresh projects in the OS temp directory, outside the workspace: one `"type": "commonjs"`, one `"type": "module"`. `npm install` (`--prefer-offline`) puts every tarball in `dependencies` as `file:<tgz>`, and the same specs in `overrides`, so the packages' dependencies on each other also resolve to the tarballs, never to the workspace or the registry. Only third-party dependencies (`@cfworker/json-schema`) come from the registry; with a warm npm cache the run is offline. The script then checks that each package is installed exactly once, as a real directory inside the project (one copy of core, not a link).
5. **Consumer checks**, reusing `tests/cjs-smoke` as is. The CommonJS project gets `consumer.cts` as `consumer.ts` and `smoke.test.cjs` as `smoke.test.js`; the ESM project gets `consumer.mts` and `smoke.test.mjs` the same way, so the project's `type` decides their module format. In each: `tsc` with the options of `tests/cjs-smoke/tsconfig.json` (`node16`, `skipLibCheck: false`; Node's types come from the workspace), `node --test` (the `require`/`import` identity and singleton checks), `prism --version` through `node_modules/.bin/prism`, and loading `prismtest` must print nothing to stderr. Only the CommonJS project's `require('prismtest')` shows that `require(esm)` from under `node_modules` gives no `ExperimentalWarning` on Node 22.12 (see "CommonJS build"); the ESM project's `import()` never prints it, so there the check only catches other output.
6. **Each package alone.** Every tarball is installed again into its own CommonJS project whose `dependencies` hold only that package; the other tarballs appear only in `overrides`, and npm runs with `--install-strategy=nested`, so nothing is hoisted to the project's `node_modules`. In the projects of steps 4 and 5 every tarball is a direct dependency, which would hide a package that uses another without declaring it. Here: every package a compiled file imports (also lazily, like `prismtest`'s `import('@prismtest/web')`, which loading never reaches) must be in a `node_modules` folder Node.js searches from that file; every `exports` entry (`prismtest` and `prismtest/api`, …) must load with `require()` and `import()` and print nothing; for `prismtest`, `prism --version` runs. The eight installs run side by side.

Every consumer command (`tsc`, `node --test`, the bin, the loads) runs without `NODE_PATH`, without `NODE_OPTIONS` and without other `NODE_*` variables except `NODE_EXTRA_CA_CERTS`, so CommonJS `require` cannot fall back to global folders and no flag such as `--no-warnings` hides output. The script runs on Linux, macOS and Windows (on Windows the `.cmd` shims get a quoted command line, so paths with spaces work); CI runs it on Linux.

The temporary directory is removed afterwards; `node scripts/pack-smoke.mjs --keep` keeps it and prints its path. npm runs without the `npm_*` variables pnpm sets for its scripts, apart from registry, proxy and CA settings.

**What it found** (fixed in P0-30): every `.js.map` and `.d.ts.map` pointed at `../src/*.ts`, which is not published (now `inlineSources`, no declaration maps), and `@prismtest/core` had no README.

**CI.** One step, `pnpm test:pack --no-build`, after `pnpm build` and `test:dist` on the two Linux jobs (`lts/*` and the `22.12.0` floor), about 20 s each (the build before it already cleans `dist/`, so the step does not build again). Not on macOS or Windows: the tarballs do not depend on the OS, and `test:dist` already loads the same `dist/` there. The floor job matters because only a real install under `node_modules` shows how Node 22.12 treats `require(esm)`. Packages stay `"private": true`; publishing is a human action.

## Coverage (P0-17)

The PRD asks for "≥ 85% unit coverage on core". `pnpm test:coverage` measures it and CI enforces it.

**Tool.** `@vitest/coverage-v8` (MIT), pinned to exactly the installed Vitest version (`3.2.7`): the package declares an exact peer dependency on `vitest`, and Vitest warns that running mixed versions is not supported. Bump the two together. V8 coverage needs no instrumentation step and maps results back to the TypeScript sources through source maps. Its new transitive dependencies are MIT, ISC, BSD-3-Clause, Apache-2.0 and BlueOak-1.0.0 (isaacs' `glob` helpers; the lockfile already had a BlueOak package, `minimatch@11`, through typescript-eslint); all are dev-only and never ship.

**Config.** `vitest.coverage.config.ts` takes the root `vitest.config.ts` and changes two things:

- `test.include` is only `packages/core/src/**/*.test.ts`. Other packages' tests import core's sources too (through the `@prismtest/core` alias), and would otherwise count core code as covered by, say, a web driver or perf test. Core's own tests are what count. Real-browser and other slow integration tests live in other packages, so they neither slow nor distort the measurement.
- `test.coverage` measures every `.ts` file under `packages/core/src`, including files no test imports (they count as uncovered). Excluded, and nothing else:
  - `**/*.test.ts`: the tests themselves.
  - `**/*.test-helper.ts`: test utilities (for example `wait/fake-session.test-helper.ts`), only imported by tests and never built.

  Type-only modules (`driver/driver.ts`, `driver/open-string.ts`, `runner/types.ts`, `runner/messages.ts`) stay in: they compile to no statements, so they do not change the totals (the table shows them as 0%), and if one ever gains runtime code it is measured without anyone remembering to update a list. There is no generated code in core's sources; `dist/` is outside the `include`.

**Thresholds.** The PRD does not name a metric. Lines and statements must each be at least 85%; branches and functions are printed but do not fail the run. *A human to confirm*: whether branches (currently about 91%) should be enforced too.

**Known gap.** `runner/worker-entry.ts` and `runner/worker-main.ts` run in the runner's worker processes, which `runner/run.test.ts` starts for real. The V8 provider only sees the Vitest worker, not child processes, so these files show 0% although the tests exercise them end to end. They stay in the measurement (about 250 lines, roughly 5 points of the total), which makes the reported number conservative. Collecting child-process coverage (`NODE_V8_COVERAGE` and a merge step) is a possible follow-up.

**Reports.** `text` (the table in the terminal and CI log), `json-summary` and `html`, in `coverage/core/` (git-ignored, Prettier- and ESLint-ignored).

**CI.** The `test` job on Ubuntu with Node `lts/*` is the coverage job (a matrix `include` adds `coverage: true` to that combination; the job name, and so the required check, does not change). There, `pnpm test` is replaced by two steps that together run each test exactly once: `pnpm test:coverage` (core's tests, with coverage and thresholds), then `vitest run --exclude 'packages/core/**'` (every other test, with the root config, without coverage). The second step also runs when the first fails, so one run shows every failure. Then `coverage/core/` is uploaded as the `core-coverage` artifact, kept 7 days. The other three jobs run `pnpm test` as before. No external coverage service is used: no tokens, nothing leaves CI.

## Follow-ups

- Commit `pnpm-lock.yaml` (needs a working registry), then use `pnpm install --frozen-lockfile` and pnpm caching in CI.
- Coverage of core's worker processes (see "Coverage", known gap).
- Type-aware lint rules (`recommendedTypeChecked` with `projectService`), and typechecking `eslint.config.js`, once there is more code.
