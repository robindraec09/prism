/* global console, process, URL */
// Checks the built docs site (P0-14) for resources loaded from other hosts: scripts, stylesheets,
// fonts, images and frames. The site must not call third-party services (no telemetry, no CDN
// fonts), so any such reference fails `pnpm docs:build`. Links (`<a href>`) are fine.
//
// Usage: node scripts/check-dist.mjs [dist directory]. Default: .vitepress/dist next to this file.

import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { extname, join, relative } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

/** Hosts of trackers and CDNs that must never appear in the built JavaScript. */
const BLOCKED_HOSTS = [
  'fonts.googleapis.com',
  'fonts.gstatic.com',
  'google-analytics.com',
  'googletagmanager.com',
  'algolia.net',
  'algolianet.com',
  'insights.algolia.io',
];

/** An absolute URL to another host: `https:`, `http:` or protocol-relative `//`. */
const EXTERNAL = /^(?:https?:)?\/\//i;

/**
 * Lists the resources that `text` loads from other hosts.
 *
 * @param {string} text - The content of a built file.
 * @param {'.html' | '.css' | '.js'} kind - The file type.
 * @returns {string[]} The external URLs (or blocked host names) found; empty when there are none.
 *
 * @example
 * findExternalResources('<script src="https://cdn.example/x.js"></script>', '.html');
 * // ['https://cdn.example/x.js']
 */
export function findExternalResources(text, kind) {
  /** @type {string[]} */
  const found = [];
  if (kind === '.html') {
    // src= on any element (script, img, iframe, source, …) and href= on <link>.
    for (const m of text.matchAll(/<(\w+)\b[^>]*?\s(src|href)\s*=\s*["']?([^"'\s>]+)/gi)) {
      const tag = (m[1] ?? '').toLowerCase();
      const attr = (m[2] ?? '').toLowerCase();
      const url = m[3] ?? '';
      if (attr === 'href' && tag !== 'link') continue;
      if (EXTERNAL.test(url)) found.push(url);
    }
  }
  if (kind === '.html' || kind === '.css') {
    for (const m of text.matchAll(/@import\s+(?:url\()?\s*["']?([^"')\s;]+)/gi)) {
      if (EXTERNAL.test(m[1] ?? '')) found.push(m[1] ?? '');
    }
    for (const m of text.matchAll(/url\(\s*["']?([^"')\s]+)/gi)) {
      if (EXTERNAL.test(m[1] ?? '')) found.push(m[1] ?? '');
    }
  }
  for (const host of BLOCKED_HOSTS) {
    if (text.includes(host)) found.push(host);
  }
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

/**
 * Checks every HTML, CSS and JavaScript file under `dist`.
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
    if (kind !== '.html' && kind !== '.css' && kind !== '.js') continue;
    for (const url of findExternalResources(readFileSync(file, 'utf8'), kind)) {
      problems.push(`${relative(dist, file)}: loads ${url} from another host`);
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
