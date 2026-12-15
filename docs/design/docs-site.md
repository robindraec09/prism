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

VitePress 1.6.4 asks for `vite@^5.4.14`, and every Vite 5 release has open dev-server advisories (§6). The root `package.json` therefore overrides it: `"pnpm": { "overrides": { "vitepress>vite": "6.4.6" } }`. Vite 6 is inside the range of VitePress's Vue plugin (`@vitejs/plugin-vue@5`: `^5.0.0 || ^6.0.0`); `docs:build`, `docs:dev` and `docs:preview` work with it. The override is an exact version, not `^6.4.6`, for the same reason VitePress is pinned: VitePress 1.6.4 was released against Vite 5, so the Vite 6 it runs on is a combination nobody upstream tests. Only 6.4.6 has been checked here (build, dev server, preview, `check-dist.mjs`, `pnpm audit`), and with a range a lockfile refresh could move it to a later 6.x without anyone running those checks again. Bumping it is a one-line change in a reviewed PR that reruns them. Remove the override when VitePress itself moves to a patched Vite.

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
- Social icon: the GitHub link in the nav uses an inline SVG (`icon: { svg }`, the Octicons `mark-github` path, MIT). A string icon (`icon: 'github'`) would put the CC0 simple-icons SVG into `vp-icons.css`, and when that CSS does not load, VitePress's `VPSocialLink` sets the icon to `url('https://api.iconify.design/simple-icons/<name>.svg')`, a call to a third party. That fallback only runs on the `<span class="vpi-social-…">` VitePress renders for string icons. `test/site.test.ts` fails on a string icon in `config.mts`, and `check-dist.mjs` fails on any built page with that span.
- `scripts/check-dist.mjs` runs after every `docs:build` and fails when the built site would load something from another host. Plain links (`<a href>`, for example to GitHub) are allowed. Per file type:

| Files | What fails the check |
| --- | --- |
| HTML, SVG | An external URL in `src`, `srcset`, `poster`, `<object data>`, `href` on elements that load it (`<link>`, `<image>`, `<use>`, `<feImage>`, `<script>`), CSS `url()` or `@import`; a blocked host in an inline `<script>` |
| CSS | An external `url()` or `@import`; a blocked host |
| JavaScript | **Any** absolute `http(s)://` URL, except a short, commented list of strings that are never requested (XML namespaces, the `http://a.com` base VitePress uses to parse links, Vue error-reference and focus-trap licence links, and the social-icon fallback above); the HTML and CSS rules for markup in strings; a blocked host |
| Page chunks (`*.md.*.js`) | The HTML rules and a blocked host. They hold the page and its code samples as strings, so a sample's `http://localhost:3000` or a link to GitHub is content, not a request. A page can hold raw HTML, including a `<script>` whose code is not markup, so the blocklist catches a tracker or font host there; a page must not name a blocked host, even in prose |
| JSON | Any absolute URL |
| Search index (`@localSearchIndex*.js`) | Not checked: it is the pages' text, searched in the browser and never fetched, and the pages themselves are checked |

The blocked hosts are Google Fonts, Google Analytics, Tag Manager, Algolia and api.iconify.design. The JavaScript rule is strict on purpose: a new URL in a VitePress update fails the build until a person reads the code that uses it and either removes it or adds it to the list with a reason. It reads strings, not code paths, so a URL built at runtime from parts would pass; the theme has none today.

## 5. Base URL and hosting

The domain is not registered (a human item), so nothing in the config names it.

| Variable | Default | Use |
| --- | --- | --- |
| `PRISM_DOCS_BASE` | `/` | Path the site is served from. `/prism/` for a GitHub Pages project site; `/` for a custom domain. Must start and end with `/` |
| `PRISM_DOCS_SITE_URL` | unset | Public origin: scheme and host only, such as `https://prism.dev` or `https://robindraec09.github.io`. A path is an error; it goes in `PRISM_DOCS_BASE`. When set, the build writes `sitemap.xml` with absolute URLs under the origin plus the base: `https://example.org` and `/prism/` give `https://example.org/prism/guide/…`. When unset, no sitemap |

VitePress does not add `base` to the sitemap's `hostname`, so `config.mts` passes it `sitemapHostname()` from `.vitepress/env.ts`, which joins the two (`new URL(base, siteUrl)`); `test/site.test.ts` covers it.

Hosting is not chosen. Any static host works (the output is plain files). GitHub Pages is the obvious free option: a workflow would run `PRISM_DOCS_BASE=/prism/ pnpm docs:build` and upload `docs/site/.vitepress/dist`. That workflow is **not** added: enabling Pages and choosing a domain are human decisions. Links between pages are generated with the base, so they work under any base; `editLink` and repository links are absolute GitHub URLs.

**CI.** One step, `pnpm docs:build`, after `pnpm test:dist` in the `test` job, only on `ubuntu-latest` with `lts/*`. The site does not depend on the OS, so building it in all four matrix jobs would only cost minutes. It catches broken page links (`ignoreDeadLinks: false`), broken includes, VitePress config errors and external resources. All four matrix jobs still install the site's packages (VitePress, Vite, Vue, Shiki and their dependencies), because `pnpm install --frozen-lockfile` installs the whole workspace; the `pnpm typecheck` and `pnpm test` steps of every job also check the samples and the site tests. Filtering the install per job would save some seconds but make the jobs differ; not worth it today.

## 6. Dependency licences and advisories

`pnpm --filter @prismtest/docs-site licenses list` on the installed tree (development dependencies; nothing here ships to users):

| Licence | Packages |
| --- | --- |
| MIT | all others (157 packages, Vitest's tree included), among them vitepress, vite, vue, shiki, minisearch, @docsearch/js, esbuild, rollup, postcss |
| ISC | picocolors, @ungap/structured-clone, siginfo |
| BSD-2-Clause | entities |
| BSD-3-Clause | source-map-js; speakingurl 14.0.1 (pnpm lists it as "BSD" from the old `licenses` array in its `package.json`, whose `license` field says `BSD-3-Clause`; its LICENSE file is "The BSD 3-Clause License (BSD3)", Copyright (c) 2013-2017 Sascha Droste) |
| Apache-2.0 | typescript, expect-type |
| CC0-1.0 | @iconify-json/simple-icons |

`@iconify-json/simple-icons` is a hard dependency of VitePress 1.6.4 (its build loads the icon set to generate `vp-icons.css`), so it stays in the install, but **nothing from it reaches the built site**: the only icon is the inline Octicons SVG (§4), and `vp-icons.css` is empty. CC0-1.0 is a public-domain dedication, more permissive than MIT, but not on the CLAUDE.md list; a human should still confirm it is fine as a build-time-only dependency.

The GitHub mark is the Octicons `mark-github-16.svg` path (@primer/octicons 19.15.0, MIT, Copyright (c) 2025 GitHub Inc.); `config.mts` carries the notice.

**Advisories.** VitePress 1.6.4's own range resolves to vite 5.4.21 with esbuild 0.21.5, which `pnpm audit` flags (1 high, 7 moderate, 1 low): launch-editor on Windows (GHSA-587h-7wmj-h5pm, GHSA-698v-4r3x-3vcv, GHSA-r825-w8mm-5pxw, GHSA-v6wh-96g9-6wx3), `server.fs.allow`/`server.fs.deny` bypasses (GHSA-rq7h-c2jc-7f22, GHSA-fx2h-pf6j-xcff), optimized-deps `.map` path traversal (GHSA-4w7w-66w2-5vf9), cross-origin script execution through custom middleware (GHSA-9jrq-w75r-8gcw), and esbuild's dev server answering any website (GHSA-67mh-4wv8-2f99). All affect only the dev and preview servers (`docs:dev`, `docs:preview`); the built site ships none of this code. The override in §1 moves VitePress to vite 6.4.6 with esbuild 0.25, and `pnpm audit` no longer reports any of them. Keep the dev server bound to localhost anyway (the default; do not pass `--host` on a shared network).

## 7. Follow-ups

- Choose hosting and register prism.dev; then add a deploy workflow with the chosen `PRISM_DOCS_BASE` and `PRISM_DOCS_SITE_URL`.
- Fill in the guides as phase 1 and later features land; generate the CLI reference from the CLI's help text and an API reference from the TSDoc comments.
- Migration guides (Appium, Playwright, WebdriverIO, Postman, k6) in later phases.
- Run the samples against a small fixture app, not only typecheck them.
- Move to VitePress 2 once it is stable.
