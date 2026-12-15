import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { docsBase, docsSiteUrl } from '../.vitepress/env.js';
import { checkDist, findExternalResources, hasPrefix } from '../scripts/check-dist.mjs';

const SITE = fileURLToPath(new URL('..', import.meta.url));

/** Folders the walk does not enter (besides any node_modules): VitePress's build output and cache. */
const PRUNED = new Set([join('.vitepress', 'dist'), join('.vitepress', 'cache')]);

function walk(dir: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name !== 'node_modules' && !PRUNED.has(relative(SITE, path))) {
        files.push(...walk(path));
      }
    } else if (entry.isFile()) {
      files.push(path);
    }
  }
  return files;
}

const posix = (path: string): string => path.split(sep).join('/');

/** The site's pages: every Markdown file except the excluded ones (config.mts `srcExclude`). */
const pages = walk(SITE)
  .map((file) => posix(relative(SITE, file)))
  .filter(
    (file) =>
      file.endsWith('.md') &&
      file !== 'README.md' &&
      !file.startsWith('examples/') &&
      !file.startsWith('test/') &&
      !file.startsWith('.vitepress/'),
  );

const examples = walk(join(SITE, 'examples')).map((file) => posix(relative(SITE, file)));

/**
 * `<<< @/path` snippet includes of a page, as paths relative to the site. The path ends before a
 * `#region`, a `{2-4}` line highlight or `{ts:line-numbers}`, a `[label]` or a space.
 */
function includesIn(text: string): string[] {
  return [...text.matchAll(/^<<< @\/([^\s#{[]+)/gm)].map((m) => m[1] ?? '');
}

function includesOf(page: string): string[] {
  return includesIn(readFileSync(join(SITE, page), 'utf8'));
}

/**
 * Fenced code blocks of a Markdown text: backtick or tilde fences of three or more characters,
 * closed by the same fence (so a ```` block may hold ``` lines).
 */
function fencedBlocks(text: string): { lang: string; code: string }[] {
  return [...text.matchAll(/^(`{3,}|~{3,})([\w-]*)[^\n]*\n([\s\S]*?)^\1[`~]*[ \t]*$/gm)].map(
    (m) => ({ lang: m[2] ?? '', code: m[3] ?? '' }),
  );
}

/**
 * Tags that run code or embed another page. Pages stay pure Markdown: VitePress compiles a page's
 * `<script setup>` or Vue code into its page chunk, which check-dist.mjs reads as content, not as
 * code (docs/design/docs-site.md §4).
 */
const ACTIVE_TAG = /<(script|iframe|object|embed)\b/gi;

/** `ACTIVE_TAG`s of a Markdown text outside fenced code blocks and inline code spans. */
function activeTagsIn(text: string): string[] {
  const prose = text
    .replace(/^(`{3,}|~{3,})[^\n]*\n[\s\S]*?^\1[`~]*[ \t]*$/gm, '')
    .replace(/(`+)(?!`)[\s\S]*?(?<!`)\1(?!`)/g, '');
  return [...prose.matchAll(ACTIVE_TAG)].map((m) => (m[1] ?? '').toLowerCase());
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
    for (const block of fencedBlocks(text)) {
      expect(
        /from\s+['"](?:prismtest|@prismtest\/)/.test(block.code),
        `${page}: move this ${block.lang || 'code'} block to examples/ and include it with <<< @/examples/…`,
      ).toBe(false);
    }
  });

  it.each(pages)('%s has no <script>, <iframe>, <object> or <embed>', (page) => {
    const text = readFileSync(join(SITE, page), 'utf8');
    expect(activeTagsIn(text), `${page}: pages must be pure Markdown`).toEqual([]);
  });

  it('finds active tags in prose but not in code blocks or inline code', () => {
    const text = [
      '# Page',
      '',
      '<script setup>',
      "onMounted(() => navigator.sendBeacon('https://www.google-analytics.com/collect'))",
      '</script>',
      '',
      'Video: <IFRAME src="https://video.example/x"></IFRAME> and <embed src="x.swf">.',
      '<object data="x.svg"></object>',
      '',
      'Write `<script src="app.js">` or ``a `<iframe>` b`` in prose.',
      '',
      '```html',
      '<script src="https://cdn.example/a.js"></script>',
      '```',
      '~~~~vue',
      '<script setup></script>',
      '~~~~',
    ].join('\n');
    expect(activeTagsIn(text)).toEqual(['script', 'iframe', 'embed', 'object']);
  });

  it('reads include paths without region, line-highlight or label suffixes', () => {
    const text = [
      '<<< @/examples/a.ts',
      '<<< @/examples/b.ts{2-4}',
      '<<< @/examples/c.ts{ts:line-numbers}',
      '<<< @/examples/d.ts#setup{1}',
      '<<< @/examples/e.ts [e.ts]',
    ].join('\n');
    expect(includesIn(text)).toEqual([
      'examples/a.ts',
      'examples/b.ts',
      'examples/c.ts',
      'examples/d.ts',
      'examples/e.ts',
    ]);
  });

  it('finds backtick, tilde and longer fences', () => {
    const text = [
      '~~~ts',
      "import { test } from 'prismtest';",
      '~~~',
      '````md',
      '```ts',
      "import { api } from 'prismtest/api';",
      '```',
      '````',
    ].join('\n');
    const blocks = fencedBlocks(text);
    expect(blocks.map((b) => b.lang)).toEqual(['ts', 'md']);
    expect(blocks[1]?.code).toContain("from 'prismtest/api'");
  });

  it('includes every example in some page', () => {
    const included = new Set(pages.flatMap(includesOf));
    expect(examples.filter((file) => !included.has(file))).toEqual([]);
  });

  // A string icon (`icon: 'github'`) makes VitePress fetch the icon from api.iconify.design when its
  // CSS does not load (docs/design/docs-site.md §4). Use `icon: { svg: '<svg…>' }`.
  it('uses only inline SVG socialLinks icons', () => {
    const config = readFileSync(join(SITE, '.vitepress/config.mts'), 'utf8').replace(
      /^\s*\/\/.*$/gm,
      '',
    );
    expect(config).toContain('socialLinks');
    expect(config).not.toMatch(/\bicon:\s*['"`]/);
    expect(config).toMatch(/\bicon:\s*\{\s*svg:/);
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

  it('finds srcset, poster, <object data> and loading hrefs in SVG', () => {
    const html = [
      '<img src="/a.png" srcset="/a-2x.png 2x, https://img.example/a-3x.png 3x">',
      '<video poster="https://img.example/p.jpg"></video>',
      '<object data="https://cdn.example/x.svg"></object>',
      '<div data-x="https://example.com/not-loaded"></div>',
    ].join('\n');
    expect(findExternalResources(html, '.html')).toEqual([
      'https://img.example/a-3x.png',
      'https://img.example/p.jpg',
      'https://cdn.example/x.svg',
    ]);
    const svg =
      '<svg xmlns="http://www.w3.org/2000/svg"><image href="https://img.example/i.png"/>' +
      '<use xlink:href="//cdn.example/s.svg#i"/><a href="https://example.com">x</a></svg>';
    expect(findExternalResources(svg, '.svg')).toEqual([
      'https://img.example/i.png',
      '//cdn.example/s.svg#i',
    ]);
  });

  it('finds any absolute URL in JavaScript, except strings that are never fetched', () => {
    expect(findExternalResources('fetch("https://x.algolia.net/1/indexes")', '.js')).toEqual([
      'https://x.algolia.net/1/indexes',
      'algolia.net',
    ]);
    expect(findExternalResources('const u = `https://api.example.com/v1/${id}`;', '.js')).toEqual([
      'https://api.example.com/v1/${id}',
    ]);
    const vue =
      'createElementNS("http://www.w3.org/2000/svg", t); new URL(x, "http://a.com");' +
      ' new URL(y, "http://a.com/base");' +
      ' warn(`https://vuejs.org/error-reference/#runtime-${n}`);';
    expect(findExternalResources(vue, '.js')).toEqual([]);
  });

  it.each(['http://a.com.evil.example/x', 'http://a.comcast.example/beacon'])(
    'does not let %s pass as the http://a.com allowlist entry',
    (url) => {
      expect(findExternalResources(`navigator.sendBeacon("${url}")`, '.js')).toEqual([url]);
    },
  );

  it('allows only the exact focus-trap and tabbable licence URLs', () => {
    const licences =
      '/*! focus-trap https://github.com/focus-trap/focus-trap/blob/master/LICENSE */' +
      '/*! tabbable https://github.com/focus-trap/tabbable/blob/master/LICENSE */';
    expect(findExternalResources(licences, '.js')).toEqual([]);
    expect(
      findExternalResources('fetch("https://github.com/focus-trap/x/raw/main/a.json")', '.js'),
    ).toEqual(['https://github.com/focus-trap/x/raw/main/a.json']);
  });

  it('finds markup with escaped quotes in JavaScript strings', () => {
    const js = 'const h = "<img src=\\"https://img.example/a.png\\">";';
    expect(findExternalResources(js, '.js')).toContain('https://img.example/a.png');
  });

  it('allows the social-icon fallback code but not other uses of its host', () => {
    const fallback =
      "s.style.setProperty('--icon', `url('https://api.iconify.design/simple-icons/${t.icon}.svg')`);";
    expect(findExternalResources(fallback, '.js')).toEqual([]);
    expect(findExternalResources('fetch("https://api.iconify.design/mdi.json")', '.js')).toEqual([
      'https://api.iconify.design/mdi.json',
      'api.iconify.design',
    ]);
  });

  it('treats page chunks as HTML: links and code samples are content', () => {
    const page =
      'const html = `<a href="https://github.com/x/y">repo</a><span>\'http://localhost:3000\'</span>' +
      '<img src="https://img.example/a.png">`;';
    expect(findExternalResources(page, 'page')).toEqual(['https://img.example/a.png']);
  });

  it('finds blocked hosts written as URLs in page chunks, but not hosts named in prose', () => {
    const beacon =
      "onMounted(() => navigator.sendBeacon('https://www.google-analytics.com/collect'));";
    expect(findExternalResources(beacon, 'page')).toEqual(['google-analytics.com']);
    expect(findExternalResources('fetch("//fonts.googleapis.com/css")', 'page')).toEqual([
      'fonts.googleapis.com',
    ]);
    const prose = 'const html = `<p>Prism never calls fonts.googleapis.com or algolia.net.</p>`;';
    expect(findExternalResources(prose, 'page')).toEqual([]);
  });

  it('finds any absolute URL in JSON', () => {
    expect(findExternalResources('{"a":"UByxrN_Z"}', '.json')).toEqual([]);
    expect(findExternalResources('{"icon":"https://cdn.example/i.svg"}', '.json')).toEqual([
      'https://cdn.example/i.svg',
    ]);
  });
});

describe('hasPrefix', () => {
  it('matches the whole URL or the prefix followed by /, ? or #', () => {
    for (const url of ['http://a.com', 'http://a.com/x', 'http://a.com?q', 'http://a.com#h']) {
      expect(hasPrefix(url, 'http://a.com'), url).toBe(true);
    }
    for (const url of ['http://a.com.evil.example/x', 'http://a.comcast.example/', 'http://a.co']) {
      expect(hasPrefix(url, 'http://a.com'), url).toBe(false);
    }
    expect(hasPrefix('http://www.w3.org/2000/svg', 'http://www.w3.org/')).toBe(true);
  });
});

describe('checkDist', () => {
  function dist(files: Record<string, string>): string {
    const dir = mkdtempSync(join(tmpdir(), 'prism-docs-dist-'));
    for (const [path, text] of Object.entries(files)) {
      mkdirSync(dirname(join(dir, path)), { recursive: true });
      writeFileSync(join(dir, path), text);
    }
    return dir;
  }

  it('passes a clean site', () => {
    const dir = dist({
      'index.html': '<a class="VPSocialLink" href="https://github.com/x/y"><svg></svg></a>',
      'assets/app.js': 'import "./chunks/theme.js";',
      'hashmap.json': '{"index.md":"abc"}',
    });
    expect(checkDist(dir)).toEqual([]);
    rmSync(dir, { recursive: true });
  });

  it('skips the search index, whose page text may name any host', () => {
    const dir = dist({
      'index.html': '<p>Prism does not use fonts.googleapis.com.</p>',
      'assets/chunks/@localSearchIndexroot.abc.js':
        'const e=\'{"text":"no fonts.googleapis.com, see https://example.com"}\';',
    });
    expect(checkDist(dir)).toEqual([]);
    rmSync(dir, { recursive: true });
  });

  it('fails on a string socialLinks icon, whose fallback calls api.iconify.design', () => {
    const dir = dist({
      'index.html':
        '<a class="VPSocialLink" href="https://github.com/x/y"><span class="vpi-social-github"></span></a>',
    });
    expect(checkDist(dir)).toEqual([
      expect.stringContaining('index.html: renders a string socialLinks icon'),
    ]);
    rmSync(dir, { recursive: true });
  });

  it('checks SVG and JSON files', () => {
    const dir = dist({
      'index.html': '',
      'logo.svg': '<svg><image href="https://img.example/i.png"/></svg>',
      'data.json': '{"u":"https://cdn.example/d"}',
    });
    expect(checkDist(dir).sort()).toEqual([
      'data.json: loads https://cdn.example/d from another host',
      'logo.svg: loads https://img.example/i.png from another host',
    ]);
    rmSync(dir, { recursive: true });
  });
});
