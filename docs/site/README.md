# Docs site

Source of the Prism docs site (planned at prism.dev), built with [VitePress](https://vitepress.dev). Private workspace package `@prismtest/docs-site`; never published. Design: [docs/design/docs-site.md](../design/docs-site.md).

```sh
pnpm docs:dev       # local preview with live reload, http://localhost:5173
pnpm docs:build     # static site in docs/site/.vitepress/dist, then checks it has no external resources
pnpm docs:preview   # serve the built site
```

Run them from the repository root.

## Layout

| Path | What it holds |
| --- | --- |
| `index.md`, `guide/`, `quick-start/`, `reference/`, `project/` | Pages. The URL is the path without `.md` |
| `examples/` | Code samples, included in pages with `<<< @/examples/…` |
| `.vitepress/config.mts` | Title, nav, sidebar, search, base URL |
| `scripts/check-dist.mjs` | Fails the build when the built site would load something from another host (rules: `docs/design/docs-site.md` §4) |
| `test/site.test.ts` | Page checks, run by `pnpm test` |

## Rules

- **Samples are files.** Every code sample that imports Prism lives in `examples/` and is included with `<<< @/examples/…`. `pnpm typecheck` compiles `examples/` against the packages' sources, and `pnpm test` fails on an inline block that imports `prismtest` or on an example no page includes.
- **Planned is labelled.** A feature that does not exist yet goes in a `::: warning Planned` or `::: info` box, never in a sample.
- **Links to repository files** (CONTRIBUTING.md, the roadmap) use absolute GitHub URLs. Links between pages are relative to the site root (`/guide/configuration`). The build fails on a broken page link.
- **Add a page** to the sidebar in `.vitepress/config.mts`; `pnpm test` checks that every nav and sidebar link has a page.

## Base URL

The site builds for any host. Two environment variables, both optional:

| Variable | Default | Example |
| --- | --- | --- |
| `PRISM_DOCS_BASE` | `/` | `/prism/` for a GitHub Pages project site |
| `PRISM_DOCS_SITE_URL` | unset: no sitemap | `https://prism.dev`: also writes `sitemap.xml`. Origin only, no path: the sitemap URLs get `PRISM_DOCS_BASE` added, so `https://example.org` with `/prism/` lists `https://example.org/prism/…` |

```sh
PRISM_DOCS_BASE=/prism/ pnpm docs:build
```
