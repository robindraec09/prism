import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { docsBase, docsSiteUrl } from '../.vitepress/env.js';
import { findExternalResources } from '../scripts/check-dist.mjs';

const SITE = fileURLToPath(new URL('..', import.meta.url));

function walk(dir: string): string[] {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile())
    .map((e) => join(e.parentPath, e.name));
}

const posix = (path: string): string => path.split(sep).join('/');

/** The site's pages: every Markdown file except the excluded ones (config.mts `srcExclude`). */
const pages = walk(SITE)
  .map((file) => posix(relative(SITE, file)))
  .filter(
    (file) =>
      file.endsWith('.md') &&
      file !== 'README.md' &&
      !file.startsWith('node_modules/') &&
      !file.startsWith('examples/') &&
      !file.startsWith('test/') &&
      !file.startsWith('.vitepress/'),
  );

const examples = walk(join(SITE, 'examples')).map((file) => posix(relative(SITE, file)));

/** `<<< @/path` snippet includes of a page, as paths relative to the site. */
function includesOf(page: string): string[] {
  const text = readFileSync(join(SITE, page), 'utf8');
  return [...text.matchAll(/^<<< @\/(\S+?)(?:#\S+)?(?:\s.*)?$/gm)].map((m) => m[1] ?? '');
}

describe('docs pages', () => {
  it('finds the pages and the examples', () => {
    expect(pages).toContain('index.md');
    expect(pages).toContain('guide/getting-started.md');
    expect(examples.length).toBeGreaterThan(0);
  });

  it.each(pages)('%s includes only snippets that exist', (page) => {
    for (const path of includesOf(page)) {
      expect(existsSync(join(SITE, path)), `${page} includes missing ${path}`).toBe(true);
    }
  });

  // Inline code blocks are not typechecked; examples/ is (`pnpm typecheck`). So every sample that
  // imports Prism must be an include, or it could drift from the API unnoticed.
  it.each(pages)('%s has no inline code block that imports Prism', (page) => {
    const text = readFileSync(join(SITE, page), 'utf8');
    for (const block of text.matchAll(/^```(\w*)[^\n]*\n([\s\S]*?)^```/gm)) {
      expect(
        /from\s+['"](?:prismtest|@prismtest\/)/.test(block[2] ?? ''),
        `${page}: move this ${block[1] || 'code'} block to examples/ and include it with <<< @/examples/…`,
      ).toBe(false);
    }
  });

  it('includes every example in some page', () => {
    const included = new Set(pages.flatMap(includesOf));
    expect(examples.filter((file) => !included.has(file))).toEqual([]);
  });

  it('has a page for every nav and sidebar link', () => {
    const config = readFileSync(join(SITE, '.vitepress/config.mts'), 'utf8');
    const links = [...config.matchAll(/link: '(\/[^']*)'/g)].map((m) => m[1] ?? '');
    expect(links.length).toBeGreaterThan(5);
    for (const link of links) {
      const page = link === '/' ? 'index.md' : `${link.slice(1)}.md`;
      expect(pages, `config.mts links to ${link}`).toContain(page);
    }
  });
});

describe('docsBase', () => {
  it('defaults to /', () => {
    expect(docsBase({})).toBe('/');
    expect(docsBase({ PRISM_DOCS_BASE: '  ' })).toBe('/');
  });

  it('accepts a sub-path such as a GitHub Pages project site', () => {
    expect(docsBase({ PRISM_DOCS_BASE: '/prism/' })).toBe('/prism/');
  });

  it.each(['prism', '/prism', 'prism/'])('rejects %j with an example', (value) => {
    expect(() => docsBase({ PRISM_DOCS_BASE: value })).toThrow(
      `PRISM_DOCS_BASE must start and end with "/", but got "${value}". For example: PRISM_DOCS_BASE=/prism/`,
    );
  });
});

describe('docsSiteUrl', () => {
  it('is undefined when unset or empty, so the build writes no sitemap', () => {
    expect(docsSiteUrl({})).toBeUndefined();
    expect(docsSiteUrl({ PRISM_DOCS_SITE_URL: '' })).toBeUndefined();
  });

  it('returns an http(s) URL', () => {
    expect(docsSiteUrl({ PRISM_DOCS_SITE_URL: 'https://prism.dev' })).toBe('https://prism.dev');
  });

  it.each(['prism.dev', 'ftp://prism.dev'])('rejects %j with an example', (value) => {
    expect(() => docsSiteUrl({ PRISM_DOCS_SITE_URL: value })).toThrow(
      'For example: PRISM_DOCS_SITE_URL=https://prism.dev',
    );
  });
});

describe('findExternalResources', () => {
  it('finds scripts, stylesheets, images and frames from other hosts', () => {
    const html = [
      '<script src="https://cdn.example/a.js"></script>',
      '<link rel="stylesheet" href="//cdn.example/b.css">',
      '<img src="http://img.example/c.png">',
      '<iframe src="https://video.example/d"></iframe>',
    ].join('\n');
    expect(findExternalResources(html, '.html')).toEqual([
      'https://cdn.example/a.js',
      '//cdn.example/b.css',
      'http://img.example/c.png',
      'https://video.example/d',
    ]);
  });

  it('ignores local resources and plain links', () => {
    const html = [
      '<script type="module" src="/prism/assets/app.js"></script>',
      '<link rel="preload" href="/assets/inter.woff2">',
      '<a href="https://github.com/robindraec09/prism">GitHub</a>',
    ].join('\n');
    expect(findExternalResources(html, '.html')).toEqual([]);
  });

  it('finds CSS imports and fonts from other hosts', () => {
    const css =
      "@import url('https://fonts.googleapis.com/css2?family=Inter');\n" +
      '@font-face { src: url(https://fonts.example/x.woff2); }\n' +
      '.a { background: url(../img/local.png); }';
    expect(findExternalResources(css, '.css')).toEqual([
      'https://fonts.googleapis.com/css2?family=Inter',
      'https://fonts.example/x.woff2',
      'fonts.googleapis.com',
    ]);
  });

  it('finds tracker and search hosts in JavaScript', () => {
    expect(findExternalResources('fetch("https://x.algolia.net/1/indexes")', '.js')).toEqual([
      'algolia.net',
    ]);
    expect(findExternalResources('const repo = "https://github.com/x/y";', '.js')).toEqual([]);
  });
});
