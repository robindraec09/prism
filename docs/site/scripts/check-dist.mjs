/* global console, process, URL */
// Checks the built docs site (P0-14) for resources loaded from other hosts. The site must not call
// third-party services (no telemetry, no CDN fonts, no icon API), so any such reference fails
// `pnpm docs:build`. Plain links (`<a href>`) are fine: the visitor chooses to follow them.
//
// What is checked, per file type (docs/design/docs-site.md §4):
//
// - HTML and SVG: `src`, `srcset`, `poster`, `<object data>`, `href` on elements that load what
//   they point at (`<link>`, `<image>`, `<use>`, `<feImage>`, `<script>`), CSS `url()` and
//   `@import`.
// - CSS: `url()` and `@import`.
// - Page chunks (`*.md.*.js`): the page's HTML as strings, so the HTML rules above. Their text
//   and code samples (`http://localhost:3000`) are content, not requests. Pages are pure Markdown
//   (test/site.test.ts fails on `<script>`, `<iframe>`, `<object>` or `<embed>` in a page), so a
//   page chunk holds no page code. As a backstop, a blocked host written as a URL (`//host`) fails
//   too; prose naming a host without a scheme does not.
// - Inline `<script>` in HTML (VitePress site data): the host blocklist below.
// - JavaScript: every absolute `http(s)://` or `//host` URL, except a short list of strings that
//   are never fetched (XML namespaces, a parsing base, error-message and licence links), plus the
//   HTML and CSS rules above for markup held in strings. An allowlist entry matches a whole URL, or
//   a URL that continues with `/`, `?` or `#` after it. A new URL fails the check until a person
//   decides it is safe, so the check errs on the strict side. Also a blocklist of tracker, font and
//   search hosts.
// - JSON: every absolute URL.
// - The local search index (`@localSearchIndex*.js`) is skipped: it is the pages' text, which is
//   data the browser searches, never fetches, and the pages themselves are checked.
//
// Usage: node scripts/check-dist.mjs [dist directory]. Default: .vitepress/dist next to this file.

import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { basename, extname, join, relative } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

/** Hosts of trackers, font CDNs, icon APIs and hosted search that must never appear in built code. */
const BLOCKED_HOSTS = [
  'fonts.googleapis.com',
  'fonts.gstatic.com',
  'google-analytics.com',
  'googletagmanager.com',
  'algolia.net',
  'algolianet.com',
  'insights.algolia.io',
  'api.iconify.design',
];

/**
 * URLs in the built JavaScript that are never requested. Each entry is a prefix and the reason; see
 * {@link hasPrefix} for how a URL matches one. Keep this list short and each entry as narrow as the
 * code allows; add to it only after reading the code that uses the string.
 */
const NEVER_FETCHED = [
  ['http://www.w3.org/', 'XML namespace identifiers (SVG, MathML, XLink) used by Vue'],
  ['http://a.com', 'dummy base for new URL() when VitePress parses relative links'],
  ['https://vuejs.org/error-reference/', 'link in Vue error messages'],
  ['https://github.com/focus-trap/focus-trap/blob/master/LICENSE', 'licence comment of focus-trap'],
  ['https://github.com/focus-trap/tabbable/blob/master/LICENSE', 'licence comment of tabbable'],
];

/**
 * VitePress's social-icon fallback (theme chunk, VPSocialLink.vue): when a `socialLinks` entry uses
 * a string icon (`icon: 'github'`) and its CSS does not load, the browser fetches the icon from
 * this host. Its code is always bundled, but it only runs on a `<span class="vpi-social-…">`, which
 * VitePress renders only for string icons. config.mts uses an inline SVG icon instead, and
 * {@link checkDist} fails if any built page still renders such a span.
 */
const ICON_FALLBACK = 'https://api.iconify.design/simple-icons/';

/**
 * True when `url` is `prefix`, or starts with it and continues with `/`, `?` or `#`, so
 * `http://a.com` matches `http://a.com/x` but not `http://a.com.evil.example/x` or
 * `http://a.comcast.example/`. A prefix that already ends in `/`, `?` or `#` has its boundary.
 *
 * @param {string} url
 * @param {string} prefix
 * @returns {boolean}
 */
export function hasPrefix(url, prefix) {
  if (!url.startsWith(prefix)) return false;
  if (url.length === prefix.length || /[/?#]$/.test(prefix)) return true;
  return '/?#'.includes(url.charAt(prefix.length));
}

/** An absolute URL to another host: `https:`, `http:` or protocol-relative `//`. */
const EXTERNAL = /^(?:https?:)?\/\//i;

/** Elements whose `href` loads the resource (rather than being a link the visitor follows). */
const LOADING_HREF = new Set(['link', 'image', 'use', 'feimage', 'script']);

/**
 * Resources referenced by HTML or SVG markup (also markup inside JavaScript strings, where quotes
 * may be escaped as `\"`).
 *
 * @param {string} text
 * @returns {string[]}
 */
function markupResources(text) {
  /** @type {string[]} */
  const found = [];
  // Every attribute of every tag: one tag may have several (`<img src srcset>`).
  const attr =
    /(?:^|\s)(src|srcset|poster|data|href|xlink:href)\s*=\s*(?:(\\?["'])(.*?)\2|([^\s"'\\>]+))/gis;
  for (const t of text.matchAll(/<([a-z][\w:-]*)\b([^>]*)>/gi)) {
    const tag = (t[1] ?? '').toLowerCase();
    for (const m of (t[2] ?? '').matchAll(attr)) {
      const name = (m[1] ?? '').toLowerCase();
      const value = m[3] ?? m[4] ?? '';
      if ((name === 'href' || name === 'xlink:href') && !LOADING_HREF.has(tag)) continue;
      if (name === 'data' && tag !== 'object') continue;
      // srcset: comma-separated candidates, each "url [descriptor]".
      const urls =
        name === 'srcset' ? value.split(',').map((c) => c.trim().split(/\s+/)[0] ?? '') : [value];
      for (const url of urls) if (EXTERNAL.test(url)) found.push(url);
    }
  }
  return found;
}

/**
 * Resources referenced by CSS: `@import` and `url()`.
 *
 * @param {string} text
 * @returns {string[]}
 */
function cssResources(text) {
  /** @type {string[]} */
  const found = [];
  for (const m of text.matchAll(/@import\s+(?:url\()?\s*["']?([^"')\s;]+)/gi)) {
    if (EXTERNAL.test(m[1] ?? '')) found.push(m[1] ?? '');
  }
  for (const m of text.matchAll(/url\(\s*\\?["'`]?([^"'`)\s\\]+)/gi)) {
    if (EXTERNAL.test(m[1] ?? '')) found.push(m[1] ?? '');
  }
  return found;
}

/**
 * Every absolute URL in `text`, up to the first character that cannot be part of one.
 *
 * @param {string} text
 * @returns {string[]}
 */
function absoluteUrls(text) {
  return [...text.matchAll(/(?:https?:)?\/\/[a-z0-9-]+(?:\.[a-z0-9-]+)+[^\s"'`<>)\\]*/gi)].map(
    (m) => m[0],
  );
}

/**
 * Absolute URLs in JavaScript, minus those known never to be fetched.
 *
 * @param {string} text
 * @returns {string[]}
 */
function scriptUrls(text) {
  return absoluteUrls(text)
    .filter((url) => /^https?:/i.test(url)) // `//x.y` alone is too often a comment or a regex
    .filter((url) => !NEVER_FETCHED.some(([prefix]) => hasPrefix(url, prefix ?? '')))
    .filter((url) => !hasPrefix(url, ICON_FALLBACK));
}

/**
 * @param {string} text
 * @returns {string[]}
 */
function blockedHosts(text) {
  return BLOCKED_HOSTS.filter((host) => text.includes(host) && !onlyIconFallback(text, host));
}

/**
 * Blocked hosts written as a URL or a protocol-relative reference (`//host`, `https://www.host/x`),
 * for page chunks, whose prose may name a host without a scheme.
 *
 * @param {string} text
 * @returns {string[]}
 */
function blockedHostUrls(text) {
  return BLOCKED_HOSTS.filter((host) => {
    const escaped = host.replaceAll('.', '\\.');
    return new RegExp(`//(?:[a-z0-9-]+\\.)*${escaped}(?![a-z0-9-])`, 'i').test(text);
  });
}

/**
 * True when every mention of `host` is the social-icon fallback, which {@link checkDist} handles.
 *
 * @param {string} text
 * @param {string} host
 * @returns {boolean}
 */
function onlyIconFallback(text, host) {
  return (
    host === 'api.iconify.design' && text.split(host).length === text.split(ICON_FALLBACK).length
  );
}

/**
 * Lists the resources that `text` loads from other hosts.
 *
 * @param {string} text - The content of a built file.
 * @param {string} kind - The file extension: `.html`, `.svg`, `.css`, `.js` or `.json`; or `page`
 *   for a page chunk (`*.md.*.js`), which holds the page's HTML and code samples as strings and
 *   gets the HTML rules and blocked hosts written as URLs, not the any-URL rule. Other kinds are not
 *   checked.
 * @returns {string[]} The external URLs (or blocked host names) found; empty when there are none.
 *
 * @example
 * findExternalResources('<script src="https://cdn.example/x.js"></script>', '.html');
 * // ['https://cdn.example/x.js']
 */
export function findExternalResources(text, kind) {
  /** @type {string[]} */
  const found = [];
  if (kind === '.html' || kind === '.svg') {
    found.push(...markupResources(text), ...cssResources(text));
    // Inline scripts hold VitePress's site data (config, including links such as the repository
    // and edit links), so they get the blocklist rather than the any-URL rule.
    for (const m of text.matchAll(/<script\b(?![^>]*\ssrc\s*=)[^>]*>([\s\S]*?)<\/script>/gi)) {
      found.push(...blockedHosts(m[1] ?? ''));
    }
  }
  if (kind === '.css') found.push(...cssResources(text), ...blockedHosts(text));
  if (kind === '.js' || kind === 'page') {
    found.push(...markupResources(text));
    found.push(...cssResources(text).filter((url) => !hasPrefix(url, ICON_FALLBACK)));
  }
  if (kind === '.js') found.push(...scriptUrls(text), ...blockedHosts(text));
  if (kind === 'page') found.push(...blockedHostUrls(text));
  if (kind === '.json') found.push(...absoluteUrls(text).filter((url) => /^https?:/i.test(url)));
  return [...new Set(found)];
}

/**
 * @param {string} dir
 * @returns {string[]}
 */
function filesIn(dir) {
  return readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name));
}

/** Kinds of file {@link findExternalResources} checks. */
const CHECKED = new Set(['.html', '.svg', '.css', '.js', '.json']);

/**
 * Checks every HTML, SVG, CSS, JavaScript and JSON file under `dist`.
 *
 * @param {string} dist - The built site.
 * @returns {string[]} One line per problem; empty when the site is clean.
 */
export function checkDist(dist) {
  if (!existsSync(join(dist, 'index.html'))) {
    return [`${dist} has no index.html. Run the docs build first: pnpm docs:build`];
  }
  /** @type {string[]} */
  const problems = [];
  for (const file of filesIn(dist)) {
    const kind = extname(file);
    if (!CHECKED.has(kind)) continue;
    const name = basename(file);
    if (name.startsWith('@localSearchIndex')) continue;
    const text = readFileSync(file, 'utf8');
    const as = kind === '.js' && /\.md\.[\w-]+(?:\.lean)?\.js$/.test(name) ? 'page' : kind;
    for (const url of findExternalResources(text, as)) {
      problems.push(`${relative(dist, file)}: loads ${url} from another host`);
    }
    if (kind === '.html' && /class=["']?vpi-social-/.test(text)) {
      problems.push(
        `${relative(dist, file)}: renders a string socialLinks icon, whose fallback loads it from ` +
          `${ICON_FALLBACK}. Give the link an inline SVG icon in .vitepress/config.mts`,
      );
    }
  }
  return problems;
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const dist = process.argv[2] ?? fileURLToPath(new URL('../.vitepress/dist', import.meta.url));
  const problems = checkDist(dist);
  if (problems.length > 0) {
    console.error(`The built docs site loads resources from other hosts:\n${problems.join('\n')}`);
    process.exit(1);
  }
  console.log(`check-dist: no external resources in ${dist}`);
}
