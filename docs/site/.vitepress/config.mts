// VitePress config of the Prism docs site (P0-14). Design: docs/design/docs-site.md.
//
// The site must build and preview without its final domain, so nothing here hard-codes one:
//
// - PRISM_DOCS_BASE: the path the site is served from. Default `/` (local preview, a custom
//   domain such as prism.dev). For a GitHub Pages project site use `/prism/`.
// - PRISM_DOCS_SITE_URL: the public origin, scheme and host only, for example `https://prism.dev`.
//   Optional. When it is set, the build also writes sitemap.xml with absolute URLs under the origin
//   plus PRISM_DOCS_BASE (`https://example.org` + `/prism/` lists `https://example.org/prism/…`);
//   when it is not, there is no sitemap. A path in it is an error: the path goes in PRISM_DOCS_BASE.
//
// No telemetry: VitePress and Vite collect none and have no setting for it. The built site calls
// no third-party service: `useWebFonts: false` keeps the theme on its self-hosted Inter font (the
// default is false too, except in StackBlitz), and search is the offline `local` provider rather
// than Algolia. `pnpm docs:build` ends with scripts/check-dist.mjs, which fails when the built
// site would load anything from another host.

import { defineConfig } from 'vitepress';

import { docsBase, sitemapHostname } from './env.js';

const REPO = 'https://github.com/robindraec09/prism';

// VitePress does not add `base` to the sitemap hostname, so sitemapHostname joins them.
const hostname = sitemapHostname(process.env);

// The GitHub mark from Octicons (`mark-github-16.svg`, @primer/octicons 19.15.0),
// Copyright (c) 2025 GitHub Inc., MIT licence: https://github.com/primer/octicons/blob/main/LICENSE
//
// An inline SVG, not `icon: 'github'`: a string icon pulls its SVG from @iconify-json/simple-icons
// (CC0) into vp-icons.css, and when that CSS does not load VitePress fetches the icon from
// api.iconify.design, a third-party call. scripts/check-dist.mjs fails on a string icon.
const GITHUB_ICON =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16" aria-hidden="true">' +
  '<path d="M8 0c4.42 0 8 3.58 8 8a8.013 8.013 0 0 1-5.45 7.59c-.4.08-.55-.17-.55-.38 0-.27.01-1.13.01-2.2 0-.75-.25-1.23-.54-1.48 1.78-.2 3.65-.88 3.65-3.95 0-.88-.31-1.59-.82-2.15.08-.2.36-1.02-.08-2.12 0 0-.67-.22-2.2.82-.64-.18-1.32-.27-2-.27-.68 0-1.36.09-2 .27-1.53-1.03-2.2-.82-2.2-.82-.44 1.1-.16 1.92-.08 2.12-.51.56-.82 1.28-.82 2.15 0 3.06 1.86 3.75 3.64 3.95-.23.2-.44.55-.51 1.07-.46.21-1.61.55-2.33-.66-.15-.24-.6-.83-1.23-.82-.67.01-.27.38.01.53.34.19.73.9.82 1.13.16.45.68 1.31 2.69.94 0 .67.01 1.3.01 1.49 0 .21-.15.45-.55.38A7.995 7.995 0 0 1 0 8c0-4.42 3.58-8 8-8Z"/></svg>';

export default defineConfig({
  title: 'Prism',
  description: 'One open-source TypeScript tool for UI, API and performance testing.',
  lang: 'en-GB',
  useWebFonts: false,
  base: docsBase(process.env),
  // Pages are the Markdown files of this folder. These are not pages.
  srcExclude: ['README.md', 'examples/**', 'test/**'],
  // Broken links fail the build. Links to repository files use absolute GitHub URLs.
  ignoreDeadLinks: false,
  ...(hostname === undefined ? {} : { sitemap: { hostname } }),
  themeConfig: {
    nav: [
      { text: 'Guide', link: '/guide/getting-started' },
      { text: 'Quick starts', link: '/quick-start/web' },
      { text: 'Reference', link: '/reference/cli' },
      { text: 'Status', link: '/project/status' },
    ],
    sidebar: [
      {
        text: 'Introduction',
        items: [
          { text: 'What is Prism?', link: '/' },
          { text: 'Getting started', link: '/guide/getting-started' },
          { text: 'Configuration', link: '/guide/configuration' },
        ],
      },
      {
        text: 'Quick starts',
        items: [
          { text: 'Web UI', link: '/quick-start/web' },
          { text: 'Android', link: '/quick-start/android' },
          { text: 'iOS', link: '/quick-start/ios' },
          { text: 'API testing', link: '/quick-start/api' },
          { text: 'Performance testing', link: '/quick-start/performance' },
        ],
      },
      {
        text: 'Reference',
        items: [{ text: 'CLI', link: '/reference/cli' }],
      },
      {
        text: 'Project',
        items: [
          { text: 'Status and roadmap', link: '/project/status' },
          { text: 'Contributing', link: '/project/contributing' },
        ],
      },
    ],
    search: { provider: 'local' },
    socialLinks: [{ icon: { svg: GITHUB_ICON }, link: REPO, ariaLabel: 'GitHub' }],
    editLink: {
      pattern: `${REPO}/edit/main/docs/site/:path`,
      text: 'Edit this page on GitHub',
    },
    footer: {
      message: 'Released under the MIT licence. Early development: nothing is on npm yet.',
    },
  },
});
