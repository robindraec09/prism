# Monorepo tooling (P0-01)

| Concern | Choice | Why |
| --- | --- | --- |
| Package manager | pnpm 9 workspaces, pinned by `packageManager` | Strict dependency isolation catches undeclared imports; CI reads the version from `package.json`. |
| Runtime | Node.js `>=22.12.0` (LTS); CI runs `lts/*` on all OSes plus `22.12.0` on Linux | Oldest maintained LTS line with `require(esm)`, which eases the planned CommonJS build. CI tests the `engines` floor. |
| Language | TypeScript 5, `tsconfig.base.json` extended per package and by a root `tsconfig.json` for root config files | `strict` plus `noUncheckedIndexedAccess`; `module`/`moduleResolution` `NodeNext`, target ES2023, `verbatimModuleSyntax`, declarations and source maps. Options these already imply are left out. |
| Build | `tsc -p tsconfig.build.json && node ../../scripts/build-cjs.mjs` per package → `dist/` | No bundler needed for libraries; tests are excluded from the build config. The second step adds the CommonJS entry and `.d.cts` declarations (see "CommonJS build" below). |
| Lint | ESLint 9 flat config + typescript-eslint `strict` and `stylistic` | `eslint-config-prettier` is applied last so ESLint never fights Prettier. Run once from the root (`pnpm lint`). |
| Format | Prettier 3 (single quotes, 100 cols, trailing commas, LF) | Markdown is ignored so human-owned docs (PRD, CLAUDE.md) and agent-edited roadmap files are never rewritten. `.gitattributes` forces LF so Windows CI agrees. |
| Tests | Vitest, one root config: `packages/*/src/**/*.test.ts`, `benchmarks/**/*.test.ts`, `scripts/**/*.test.ts` and `docs/site/test/**/*.test.ts` (docs site, P0-14) | Tests sit next to the code; mocks, env and globals are restored between tests. |

## Root scripts

`build` runs each package's script (`pnpm -r`). `typecheck` checks the root `tsconfig.json` (`vitest.config.ts`), then each package. `test`, `lint`, `format` and `format:check` run once from the root. Each package also has a `test` script that runs the root Vitest config filtered to that package (`pnpm --filter @prismtest/core test`), and declares the dev dependencies it imports (`vitest`, `@types/node`, `typescript`). CI runs install, typecheck, lint, format check, test and build on Linux, macOS and Windows. `test:coverage` runs core's tests with coverage and the 85% threshold (see "Coverage" below).

`docs:dev`, `docs:build` and `docs:preview` run the docs site (`docs/site`, P0-14) through `pnpm --filter @prismtest/docs-site`. `docs/site` is a private workspace package (listed in `pnpm-workspace.yaml` next to `packages/*` and `tests/*`) with no `build` script, so `pnpm build` skips it; its `typecheck` script runs as part of `pnpm typecheck`. The root `package.json` has one `pnpm.overrides` entry, `"vitepress>vite": "6.4.6"`, which moves VitePress off Vite 5 and its dev-server advisories. Details, including why the override is exact: [docs-site.md](docs-site.md).

`test:dist` runs the smoke test of the built packages (`tests/cjs-smoke`, below). It needs `pnpm build` first, so it is not part of `pnpm test`; CI runs it right after `pnpm build` on every OS and Node version in the matrix.

## CommonJS build (P0-16)

The PRD asks for "ESM + CommonJS". Every package that will be published (`prismtest`, `@prismtest/core`, `api`, `web`, `android`, `perf`, `reporter-html`, `reporter-junit`) has both, and so does the `prismtest/api` subpath export. The only ESM-only package is `tests/cjs-smoke`: private, never published, a test of the others. Packages and subpath exports added later follow the same recipe: the `exports` shape and `build` script below, and an entry in the smoke test.

**One implementation, two entries.** The code is compiled once, as ES modules. `dist/index.cjs` is a generated CommonJS entry that does `module.exports = require('./index.js')`, which relies on Node's `require(esm)`. That is unflagged from Node 22.12, which is exactly our `engines` floor. We chose this over a second `tsc` pass to CommonJS because:

- **No dual-package hazard.** `require(esm)` and `import` share Node's ES module cache, so a process that loads core both ways still has one driver registry, one secret registry and one `launch()` default. A second compiled copy would have split each module-level singleton in two (a driver registered through `require` invisible to a `launch()` loaded through `import`), and we would have had to move every such singleton onto `globalThis`, and keep doing so for each new one.
- **No CommonJS rewrites of ESM-only code.** core's runner locates its worker entry and source directory with `import.meta.url`, the worker entry uses top-level await, and the driver registry and config loader use real `import()` to load ES module drivers, configs and reporters. All of this keeps working unchanged for CommonJS callers, because it still runs as ESM.
- **Half the package size** and no new build dependency.

The cost is that the CommonJS entry needs a real `require(esm)`: Node 22.12 or later (guaranteed by `engines`), and not a loader that replaces `require` (Jest's module registry, for example). In those cases the entry throws an error that names the package, the Node version and the error code, and says to upgrade Node or use `import()`. `require(esm)` also refuses an ES module graph with top-level await (`ERR_REQUIRE_ASYNC_MODULE`): a package's main entry must never pull in a module with top-level await (core's worker entry has one, but is only ever a worker's entry point). The smoke test catches a regression. On Node 22.12.x exactly, `require(esm)` prints an `ExperimentalWarning` unless the `require()` call sits under `node_modules`; ours does once installed, so users do not see it (Node 22.13 and later never print it by default). In this workspace pnpm links the packages to their real paths, so the smoke test does print it on 22.12.

**Types.** TypeScript consumers with `module`/`moduleResolution` `node16` or `nodenext` pick types per condition. For `require` they get `dist/**/*.d.cts`: a copy of each `.d.ts` with relative `./x.js` specifiers rewritten to `./x.cjs`, so the declarations describe a CommonJS module and never trip TS1479 (a CommonJS file importing an ES module). Each `.d.cts` keeps the `.d.ts.map` comment, so go-to-definition still lands in the sources. `scripts/build-cjs.mjs` generates both the entries and the declarations from the package's `exports`, and refuses an `exports` entry that does not follow this shape:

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

**Smoke test** (`tests/cjs-smoke`, `pnpm test:dist`). A private CommonJS workspace package that depends on every published package, so it resolves them like a consumer does: through `node_modules` and `exports`. With `node --test` it checks, per package, that `require()` resolves to `index.cjs`, that `require()` and `import()` (from the CommonJS file) return the same objects, and that the dual entries ship; that core's driver and secret registries are shared between `require` and `import`, and that `prismtest` loaded with `require` uses the same core; and that the `prism` bin runs. Before that, `tsc` typechecks a CommonJS consumer (`consumer.cts`) and an ESM one (`consumer.mts`) under `node16` with `skipLibCheck: false`, which checks every published declaration file too. `scripts/build-cjs.test.ts` (part of `pnpm test`) unit-tests the generator, including the error the CommonJS entry throws.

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
