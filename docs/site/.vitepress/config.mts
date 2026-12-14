// VitePress config of the Prism docs site (P0-14). Design: docs/design/docs-site.md.
//
// The site must build and preview without its final domain, so nothing here hard-codes one:
//
// - PRISM_DOCS_BASE: the path the site is served from. Default `/` (local preview, a custom
//   domain such as prism.dev). For a GitHub Pages project site use `/prism/`.
// - PRISM_DOCS_SITE_URL: the public origin, for example `https://prism.dev`. Optional. When it is
//   set, the build also writes sitemap.xml with absolute URLs; when it is not, there is no sitemap.
//
// No telemetry: VitePress and Vite collect none and have no setting for it. The built site calls
// no third-party service: `useWebFonts: false` keeps the theme on its self-hosted Inter font (the
// default is false too, except in StackBlitz), and search is the offline `local` provider rather
// than Algolia. `pnpm docs:build` ends with scripts/check-dist.mjs, which fails on any external
// script, stylesheet, font or iframe in the built site.

import { defineConfig } from 'vitepress';

import { docsBase, docsSiteUrl } from './env.js';

const REPO = 'https://github.com/robindraec09/prism';

const hostname = docsSiteUrl(process.env);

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
    socialLinks: [{ icon: 'github', link: REPO }],
    editLink: {
      pattern: `${REPO}/edit/main/docs/site/:path`,
      text: 'Edit this page on GitHub',
    },
    footer: {
      message: 'Released under the MIT licence. Early development: nothing is on npm yet.',
    },
  },
});
