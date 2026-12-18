import type { QueryParams } from './types.js';

// Only `scheme://...` counts as absolute, so paths such as `files:batchDelete` (Google
// APIs style custom methods) are joined to the base URL instead of parsed as a scheme.
const ABSOLUTE_URL = /^[a-z][a-z\d+.-]*:\/\//i;

/**
 * Resolves a request URL against an optional base URL. Unlike `new URL(path,
 * base)`, a path is appended to the base path: `http://h/api` + `/users`
 * gives `http://h/api/users`, not `http://h/users`. A query in the base URL
 * is kept and the path's query is appended to it. Only `scheme://...` is
 * absolute and used as it is; `files:batchDelete` is a path. Only `http:` and
 * `https:` are accepted.
 *
 * @internal
 */
export function resolveUrl(input: string | URL, base: URL | undefined): URL {
  return resolveAgainst(input, base === undefined ? undefined : baseUrlParts(base));
}

/**
 * A base URL split once into the parts {@link resolveAgainst} joins paths to, so a client does
 * not re-parse its base URL for every request (P0-29).
 *
 * @internal
 */
export interface BaseUrlParts {
  /** The base URL without query, fragment or trailing slashes. */
  readonly prefix: string;
  /** The base URL's query (`?a=1`), or `''`. */
  readonly query: string;
}

/** @internal Splits a base URL for {@link resolveAgainst}. */
export function baseUrlParts(base: URL): BaseUrlParts {
  const prefix = new URL(base.href);
  const query = prefix.search;
  prefix.search = '';
  prefix.hash = '';
  return { prefix: prefix.href.replace(/\/+$/, ''), query };
}

/**
 * {@link resolveUrl} with a base already split by {@link baseUrlParts}; same result.
 *
 * @internal
 */
export function resolveAgainst(input: string | URL, base: BaseUrlParts | undefined): URL {
  let url: URL;
  if (input instanceof URL) {
    url = new URL(input.href);
  } else if (ABSOLUTE_URL.test(input)) {
    url = new URL(input);
  } else if (base !== undefined) {
    const baseQuery = base.query;
    url = new URL(`${base.prefix}/${input.replace(/^\/+/, '')}`);
    if (baseQuery !== '') {
      // Keep the base URL's query (for example `?api-version=2024-01-01`) ahead of the
      // path's own. Raw strings are joined so neither part is re-encoded.
      url.search = url.search === '' ? baseQuery : `${baseQuery}&${url.search.slice(1)}`;
    }
  } else {
    throw new TypeError(
      `Cannot request the relative URL "${input}" without a base URL. ` +
        "Pass an absolute URL, or set createHttpClient({ baseURL: 'http://localhost:3000' }).",
    );
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new TypeError(
      `Unsupported URL protocol "${url.protocol}". Prism's HTTP engine supports http: and https:.`,
    );
  }
  return url;
}

/**
 * Encodes query or form parameters as `application/x-www-form-urlencoded`
 * (`a=1&b=x+y`). `null` and `undefined` values are skipped; arrays repeat the
 * key.
 *
 * @internal
 */
export function encodeParams(params: QueryParams): string {
  if (params instanceof URLSearchParams) {
    return params.toString();
  }
  const out = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value === null || value === undefined) {
      continue;
    }
    if (Array.isArray(value)) {
      for (const item of value as readonly (string | number | boolean)[]) {
        out.append(key, String(item));
      }
    } else {
      out.append(key, String(value));
    }
  }
  return out.toString();
}

/**
 * Appends query parameters to `url` in place. `null` and `undefined` values
 * are skipped; arrays repeat the key. The query already in the URL is kept
 * byte for byte: only the new parameters are encoded, then the two raw
 * strings are joined. (`url.searchParams.append` would re-serialise the whole
 * query, turning `%20` into `+`, `~` into `%7E` and `?flag` into `?flag=`,
 * which breaks signed URLs.)
 *
 * @internal
 */
export function appendQuery(url: URL, query: QueryParams): void {
  const added = encodeParams(query);
  if (added === '') {
    return;
  }
  const existing = url.search;
  url.search = existing === '' || existing === '?' ? added : `${existing.slice(1)}&${added}`;
}
