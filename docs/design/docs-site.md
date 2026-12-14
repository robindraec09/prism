# Design note: docs site (P0-14)

| | |
| --- | --- |
| Task | P0-14 |
| Requirements | Goal 8 (clear docs); PRD overview (docs at prism.dev) |
| Status | Draft, for review |
| Code | `docs/site/` (private workspace package `@prismtest/docs-site`) |

## 1. Generator: VitePress 1.6.4 (MIT)

| Option | Licence | For | Against |
| --- | --- | --- | --- |
| **VitePress 1.6.4** | MIT | Markdown first; one dev dependency; built-in offline search; snippet includes from files (`<<< @/examples/x.ts`), which lets every sample be typechecked; no telemetry; maintained by the Vue/Vite team | Vite 5 underneath (VitePress 2 with Vite 6+ is still alpha) |
| Astro Starlight | MIT | Rich docs theme, i18n | Astro collects **anonymous telemetry by default** (opt out with `astro telemetry disable` or `ASTRO_TELEMETRY_DISABLED=1`, per machine); more dependencies |
| Docusaurus | MIT | Versioned docs, large ecosystem | React and webpack/rspack; heavy install and slow builds for a skeleton |
| MkDocs Material | MIT | Mature | Python toolchain in a pnpm monorepo |

VitePress fits a small, Markdown-only site whose samples must compile. The pinned version is the current stable release (published 2025-08-05). We pin it exactly so the lockfile and the site do not move under us.

## 2. Package and scripts

`docs/site` is a workspace package (`pnpm-workspace.yaml`), private and never published. It depends on `prismtest` and `@prismtest/perf` (workspace) so its samples resolve like a user's would, and on `vitepress`, `typescript`, `vitest` and `@types/node` for development.

| Script (root) | What it does | In CI |
| --- | --- | --- |
| `pnpm docs:dev` | VitePress dev server with live reload | no |
| `pnpm docs:build` | `vitepress build`, then `scripts/check-dist.mjs` | yes, one job (§5) |
| `pnpm docs:preview` | Serves the built site | no |
| `pnpm typecheck` | Also runs the package's `typecheck`: `tsc` over `examples/`, `.vitepress/*.ts`, `scripts/`, `test/` | yes |
| `pnpm test` | Also runs `docs/site/test/*.test.ts` (milliseconds) | yes |

The package has no `build` script, so `pnpm build` (`pnpm -r --if-present build`) does not build the site. The VitePress build takes about 10 s and is not needed by any other package.

## 3. Samples compile against the current API

- Every code sample that imports Prism is a file in `docs/site/examples/`, included in a page with `<<< @/examples/...`.
- `docs/site/tsconfig.json` maps `prismtest`, `prismtest/api` and `@prismtest/*` to the packages' **sources** (like the packages' own tsconfigs), so `pnpm typecheck` checks the samples without `pnpm build` first. A renamed or removed export fails CI.
- `test/site.test.ts` fails when a page has an inline fenced block that imports `prismtest` or `@prismtest/*` (it would escape the typecheck), when an include points at a missing file, when an example is not used by any page, and when a nav or sidebar link has no page.
- Samples are typechecked, not run: they target an app at `localhost:3000` that does not exist in CI. Running them against a fixture app is a possible follow-up.
- Features that do not exist yet are described in text inside a "Planned" box, never in a sample.

## 4. No telemetry, no third-party calls

- VitePress and Vite collect no telemetry and have no setting for it (checked in the 1.6.4 sources: no telemetry code or endpoint).
- Fonts: the default theme ships Inter as local `.woff2` files. Its `fonts.css` also has a Google Fonts `@import` that VitePress strips unless `useWebFonts` is on; the default is off except in StackBlitz, and `config.mts` sets `useWebFonts: false` explicitly.
- Search: `provider: 'local'` (MiniSearch, MIT). The index is built at build time and searched in the browser. Algolia DocSearch is a dependency of VitePress but is only loaded when configured, and it is not.
- `scripts/check-dist.mjs` runs after every `docs:build` and fails when a built HTML, CSS or JS file loads a script, stylesheet, font, image or frame from another host, or names a known tracker or search host (Google Fonts, Google Analytics, Tag Manager, Algolia). Plain links (`<a href>`, for example to GitHub) are allowed.

## 5. Base URL and hosting

The domain is not registered (a human item), so nothing in the config names it.

| Variable | Default | Use |
| --- | --- | --- |
| `PRISM_DOCS_BASE` | `/` | Path the site is served from. `/prism/` for a GitHub Pages project site; `/` for a custom domain. Must start and end with `/` |
| `PRISM_DOCS_SITE_URL` | unset | Public origin. When set, the build writes `sitemap.xml` with absolute URLs; when unset, no sitemap |

Hosting is not chosen. Any static host works (the output is plain files). GitHub Pages is the obvious free option: a workflow would run `PRISM_DOCS_BASE=/prism/ pnpm docs:build` and upload `docs/site/.vitepress/dist`. That workflow is **not** added: enabling Pages and choosing a domain are human decisions. Links between pages are generated with the base, so they work under any base; `editLink` and repository links are absolute GitHub URLs.

**CI.** One step, `pnpm docs:build`, after `pnpm test:dist` in the `test` job, only on `ubuntu-latest` with `lts/*`. The site does not depend on the OS, so building it in all four matrix jobs would only cost minutes. It catches broken page links (`ignoreDeadLinks: false`), broken includes, VitePress config errors and external resources.

## 6. Dependency licences

`pnpm --filter @prismtest/docs-site licenses list` on the installed tree (development dependencies; nothing here ships to users):

| Licence | Packages |
| --- | --- |
| MIT | all others (157 packages, Vitest's tree included), among them vitepress, vite, vue, shiki, minisearch, @docsearch/js, esbuild, rollup, postcss |
| ISC | picocolors, @ungap/structured-clone, siginfo |
| BSD-2-Clause | entities |
| BSD-3-Clause | source-map-js, speakingurl (its `package.json` says "BSD"; its LICENSE file is BSD 3-Clause) |
| Apache-2.0 | typescript, expect-type |
| **CC0-1.0** | @iconify-json/simple-icons (icon data, used for the GitHub link in the nav) |

CC0-1.0 is a public-domain dedication, more permissive than MIT, but it is not on the CLAUDE.md list (MIT, BSD, Apache 2.0, ISC). It is a required dependency of VitePress and only reaches the built site as the GitHub icon's SVG. **A human should confirm it is acceptable.**

## 7. Follow-ups

- Choose hosting and register prism.dev; then add a deploy workflow with the chosen `PRISM_DOCS_BASE` and `PRISM_DOCS_SITE_URL`.
- Fill in the guides as phase 1 and later features land; generate the CLI reference from the CLI's help text and an API reference from the TSDoc comments.
- Migration guides (Appium, Playwright, WebdriverIO, Postman, k6) in later phases.
- Run the samples against a small fixture app, not only typecheck them.
- Move to VitePress 2 once it is stable.
