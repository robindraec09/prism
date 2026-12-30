import type { SerializedRequest } from './types.js';

/** The text that replaces a secret. */
export const MASK = '***';

const SENSITIVE_HEADERS: ReadonlySet<string> = new Set([
  'authorization',
  'proxy-authorization',
  'cookie',
  'set-cookie',
  'x-api-key',
  'api-key',
  'x-auth-token',
  'x-access-token',
  'x-csrf-token',
  'x-xsrf-token',
  'x-amz-security-token',
]);

// Header names and query keys that look like they carry a secret.
const SENSITIVE_NAME = /token|secret|passw(?:or)?d|api[-_]?key|session|signature|credential/i;

// Short query keys that carry secrets in common APIs (`?key=` Google, `?sig=` signed URLs,
// `?code=` OAuth). Matched exactly so that `keyword=` or `zipcode=` stay readable.
const SENSITIVE_QUERY_KEY = /^(?:key|sig|code|auth|jwt)$/i;

const QUERY_NAMES_KEY = Symbol.for('prismtest.api.secretQueryParams');
type GlobalWithQueryNames = typeof globalThis & { [QUERY_NAMES_KEY]?: Set<string> };

// Query names marked secret with registerSecretQueryParam(), lower-cased. One set per
// process, on globalThis, so a duplicated install of this package masks the same names.
const secretQueryNames: Set<string> = ((globalThis as GlobalWithQueryNames)[QUERY_NAMES_KEY] ??=
  new Set());

function isSensitiveQueryKey(key: string): boolean {
  return (
    SENSITIVE_NAME.test(key) ||
    SENSITIVE_QUERY_KEY.test(key) ||
    (secretQueryNames.size > 0 && secretQueryNames.has(key.toLowerCase()))
  );
}

/**
 * GraphQL over HTTP GET sends the operation's variables as JSON in the
 * `variables` query parameter (`api.graphql({ method: 'GET' })`). Returns
 * that JSON with the values of secret-named variables, at any depth,
 * replaced by `***`, or `undefined` when nothing needs masking (or the
 * value is not a JSON object).
 */
function maskGraphQLVariables(value: string): string | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    return undefined;
  }
  if (typeof parsed !== 'object' || parsed === null) return undefined;
  let changed = false;
  const walk = (node: unknown): unknown => {
    if (Array.isArray(node)) return node.map(walk);
    if (typeof node !== 'object' || node === null) return node;
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(node)) {
      if (isSensitiveQueryKey(k) && v !== null) {
        changed = true;
        out[k] = MASK;
      } else {
        out[k] = walk(v);
      }
    }
    return out;
  };
  const masked = walk(parsed);
  return changed ? JSON.stringify(masked) : undefined;
}

/**
 * Marks a query parameter name as secret for this process: from now on
 * {@link maskUrl} (and so request logs, `HttpRequestError` messages,
 * `res.request.url` and metrics URLs) replaces its value with `***`. Names
 * are compared case-insensitively. Use it for a key sent in a query
 * parameter whose name does not look secret (`?appid=`, `?access_key=`);
 * `apiKeyAuth({ query })` calls it for its parameter.
 *
 * @param name - The query parameter name.
 *
 * @example
 * ```ts
 * import { maskUrl, registerSecretQueryParam } from '@prismtest/api';
 *
 * registerSecretQueryParam('appid');
 * maskUrl('https://weather.test/v1?q=paris&appid=abc123'); // 'https://weather.test/v1?q=paris&appid=***'
 * ```
 */
export function registerSecretQueryParam(name: string): void {
  if (typeof name !== 'string' || name === '') {
    throw new TypeError('registerSecretQueryParam() needs a non-empty parameter name.');
  }
  secretQueryNames.add(name.toLowerCase());
}

/** Test helper: forgets the names added with registerSecretQueryParam(). @internal */
export function clearSecretQueryParamsForTest(): void {
  secretQueryNames.clear();
}

// Authorization schemes are kept so logs still show how a request authenticated.
const AUTH_SCHEME = /^([A-Za-z][A-Za-z0-9!#$%&'*+.^_`|~-]*)\s+\S/;

/** @internal */
export function isSensitiveHeader(name: string, extra: ReadonlySet<string> | undefined): boolean {
  return SENSITIVE_HEADERS.has(name) || extra?.has(name) === true || SENSITIVE_NAME.test(name);
}

/** @internal Whether a JSON property name looks like it holds a secret (`access_token`, `password`, …). */
export function isSensitiveName(name: string): boolean {
  return SENSITIVE_NAME.test(name);
}

function maskValue(name: string, value: string): string {
  if (name === 'authorization' || name === 'proxy-authorization') {
    const scheme = AUTH_SCHEME.exec(value);
    if (scheme) {
      return `${scheme[1]} ${MASK}`;
    }
  }
  return MASK;
}

/**
 * The value of a sensitive header in a readable masked form: the scheme of
 * `authorization` is kept (`Bearer ***`), and so are the cookie names and
 * attributes of `set-cookie` and `cookie` lines (`sid=***; Path=/; HttpOnly`).
 *
 * @internal
 */
export function maskHeaderValue(name: string, value: string): string {
  if (name === 'set-cookie') {
    return value
      .split('\n')
      .map((line) => line.replace(/^([^=;]*)=[^;]*/, `$1=${MASK}`))
      .join('\n');
  }
  if (name === 'cookie') {
    return value
      .split(';')
      .map((pair) => pair.replace(/^(\s*[^=]*)=.*$/, `$1=${MASK}`))
      .join(';');
  }
  return maskValue(name, value);
}

/**
 * Returns a copy of `headers` with secrets replaced by `***`. Header names are
 * lower-cased. Masked: `authorization` and `proxy-authorization` (the scheme
 * such as `Bearer` is kept), `cookie`, `set-cookie`, common API-key and token
 * headers, any name containing `token`, `secret`, `password`, `api-key`,
 * `session`, `signature` or `credential`, and any name in `extra`.
 *
 * @param headers - Headers to mask.
 * @param extra - More lower-case header names to mask.
 * @returns A new object; `headers` is not changed.
 *
 * @example
 * ```ts
 * import { maskHeaders } from '@prismtest/api';
 *
 * maskHeaders({ Authorization: 'Bearer eyJhbGci...', Accept: 'application/json' });
 * // { authorization: 'Bearer ***', accept: 'application/json' }
 * ```
 */
export function maskHeaders(
  headers: Readonly<Record<string, string | readonly string[] | undefined>>,
  extra?: ReadonlySet<string>,
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [rawName, rawValue] of Object.entries(headers)) {
    if (rawValue === undefined) {
      continue;
    }
    const name = rawName.toLowerCase();
    const value = typeof rawValue === 'string' ? rawValue : rawValue.join(', ');
    out[name] = isSensitiveHeader(name, extra) ? maskValue(name, value) : value;
  }
  return out;
}

/**
 * Returns `url` as a string with secrets replaced by `***`: all user info
 * (`user:password@`, including a token used as the user name, as in
 * `https://ghp_xxx@github.com`), and the values of query parameters whose
 * names look secret (`token`, `api_key`, `access_token`, `password`,
 * `signature`, ...), are exactly `key`, `sig`, `code`, `auth` or `jwt`, or
 * were marked with {@link registerSecretQueryParam}. In a GraphQL
 * `variables` parameter holding JSON (GraphQL over HTTP GET), the values of
 * variables with such names are masked at any depth, so
 * `?variables={"input":{"password":"pw"}}` keeps its other variables.
 *
 * @param url - The URL to mask.
 * @returns The masked URL.
 *
 * @example
 * ```ts
 * import { maskUrl } from '@prismtest/api';
 *
 * maskUrl('https://bob:hunter2@api.test/v1?api_key=abc&page=2');
 * // 'https://***:***@api.test/v1?api_key=***&page=2'
 * ```
 */
export function maskUrl(url: string | URL): string {
  const parsed = typeof url === 'string' ? new URL(url) : url;
  const userInfo = parsed.username !== '' || parsed.password !== '';
  if (!userInfo && parsed.search === '') {
    return parsed.href;
  }
  let sensitiveQuery = false;
  for (const [key, value] of parsed.searchParams) {
    if (
      isSensitiveQueryKey(key) ||
      (key === 'variables' && maskGraphQLVariables(value) !== undefined)
    ) {
      sensitiveQuery = true;
      break;
    }
  }
  if (!userInfo && !sensitiveQuery) {
    return parsed.href;
  }
  const copy = new URL(parsed.href);
  if (copy.username !== '') {
    copy.username = MASK;
  }
  if (copy.password !== '') {
    copy.password = MASK;
  }
  if (sensitiveQuery) {
    const params = new URLSearchParams();
    for (const [key, value] of copy.searchParams) {
      params.append(
        key,
        isSensitiveQueryKey(key)
          ? MASK
          : key === 'variables'
            ? (maskGraphQLVariables(value) ?? value)
            : value,
      );
    }
    copy.search = params.toString();
  }
  // Keep the mask readable if a URL serialiser percent-encodes "*".
  return copy.href.replaceAll('%2A%2A%2A', MASK);
}

/**
 * Returns the masked, body-free form of a request used in logs, errors and
 * reports. Use it in logging middleware.
 *
 * @param request - The request to serialise.
 * @param extra - More lower-case header names to mask.
 * @returns The serialised request.
 *
 * @example
 * ```ts
 * import { createHttpClient, serializeRequest, type Middleware } from '@prismtest/api';
 *
 * const log: Middleware = (req, next) => {
 *   console.log(JSON.stringify(serializeRequest(req)));
 *   return next(req);
 * };
 * ```
 */
export function serializeRequest(
  request: {
    readonly method: string;
    readonly url: URL;
    readonly headers: Readonly<Record<string, string>>;
    readonly name?: string | undefined;
    readonly attempt?: number | undefined;
  },
  extra?: ReadonlySet<string>,
): SerializedRequest {
  const out: SerializedRequest = {
    method: request.method,
    url: maskUrl(request.url),
    headers: maskHeaders(request.headers, extra),
  };
  if (request.name !== undefined) {
    out.name = request.name;
  }
  if (request.attempt !== undefined && request.attempt > 1) {
    out.attempt = request.attempt;
  }
  return out;
}
