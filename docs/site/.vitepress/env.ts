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
 * The public origin of the site: `PRISM_DOCS_SITE_URL`, or `undefined` when unset. When it is
 * set, the build writes a sitemap with absolute URLs.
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
  return value;
}
