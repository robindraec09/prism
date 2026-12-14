/**
 * Where the docs site is served from, read from the environment so the site builds without its
 * final domain (P0-14). Used by `config.mts`; see docs/design/docs-site.md.
 */

type Env = Readonly<Record<string, string | undefined>>;

/**
 * The path the site is served from: `PRISM_DOCS_BASE`, default `/`.
 *
 * @example
 * ```ts
 * docsBase({ PRISM_DOCS_BASE: '/prism/' }); // '/prism/' (a GitHub Pages project site)
 * docsBase({}); // '/'
 * ```
 */
export function docsBase(env: Env): string {
  const value = env['PRISM_DOCS_BASE']?.trim() || '/';
  if (!value.startsWith('/') || !value.endsWith('/')) {
    throw new Error(
      `PRISM_DOCS_BASE must start and end with "/", but got ${JSON.stringify(value)}. ` +
        'For example: PRISM_DOCS_BASE=/prism/',
    );
  }
  return value;
}

/**
 * The public origin of the site (scheme and host, no path): `PRISM_DOCS_SITE_URL`, or `undefined`
 * when unset. The path comes from `PRISM_DOCS_BASE`; see {@link sitemapHostname}.
 *
 * @example
 * ```ts
 * docsSiteUrl({ PRISM_DOCS_SITE_URL: 'https://prism.dev' }); // 'https://prism.dev'
 * docsSiteUrl({}); // undefined
 * ```
 */
export function docsSiteUrl(env: Env): string | undefined {
  const value = env['PRISM_DOCS_SITE_URL']?.trim();
  if (!value) return undefined;
  if (!URL.canParse(value) || !/^https?:$/.test(new URL(value).protocol)) {
    throw new Error(
      `PRISM_DOCS_SITE_URL must be an absolute http(s) URL, but got ${JSON.stringify(value)}. ` +
        'For example: PRISM_DOCS_SITE_URL=https://prism.dev',
    );
  }
  const url = new URL(value);
  // A path here would be dropped by sitemapHostname, so say where it belongs instead.
  if (url.pathname !== '/' || url.search || url.hash) {
    throw new Error(
      `PRISM_DOCS_SITE_URL must be an origin without a path, but got ${JSON.stringify(value)}. ` +
        'Put the path in PRISM_DOCS_BASE. For example: ' +
        'PRISM_DOCS_SITE_URL=https://example.org PRISM_DOCS_BASE=/prism/',
    );
  }
  return value;
}

/**
 * The URL sitemap entries are resolved against: the site URL joined with the base path, or
 * `undefined` (no sitemap) when `PRISM_DOCS_SITE_URL` is unset. VitePress does not add `base` to
 * the sitemap's `hostname` itself, so without this a site served under `/prism/` would list
 * `https://example.org/guide/…` instead of `https://example.org/prism/guide/…`.
 *
 * @example
 * ```ts
 * sitemapHostname({ PRISM_DOCS_SITE_URL: 'https://example.org', PRISM_DOCS_BASE: '/prism/' });
 * // 'https://example.org/prism/'
 * sitemapHostname({}); // undefined
 * ```
 */
export function sitemapHostname(env: Env): string | undefined {
  const siteUrl = docsSiteUrl(env);
  return siteUrl === undefined ? undefined : new URL(docsBase(env), siteUrl).href;
}
