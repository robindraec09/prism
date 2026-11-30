/**
 * Words that mark a query (or fragment) parameter as secret (protocol.md
 * §11 rule 9). A parameter is secret when its name, lower-cased, contains one
 * of them, so `access_token`, `X-Amz-Signature`, `apiKey` and `sessionid`
 * are all masked.
 *
 * @example
 * ```ts
 * import { SECRET_URL_PARAM_WORDS } from '@prismtest/core';
 *
 * SECRET_URL_PARAM_WORDS.includes('token'); // true
 * ```
 */
export const SECRET_URL_PARAM_WORDS = [
  'token',
  'key',
  'secret',
  'password',
  'passwd',
  'auth',
  'sig',
  'signature',
  'session',
  'code',
  'credential',
] as const;

const MASK = '***';

function decodeName(name: string): string {
  try {
    return decodeURIComponent(name.replace(/\+/g, ' '));
  } catch {
    return name;
  }
}

function isSecretName(name: string): boolean {
  const lower = decodeName(name).toLowerCase();
  return SECRET_URL_PARAM_WORDS.some((word) => lower.includes(word));
}

/** Masks the values of secret `name=value` pairs in a query or fragment. */
function maskParams(params: string): string {
  return params
    .split('&')
    .map((pair) => {
      const eq = pair.indexOf('=');
      if (eq < 0 || !isSecretName(pair.slice(0, eq))) return pair;
      return `${pair.slice(0, eq + 1)}${MASK}`;
    })
    .join('&');
}

/**
 * Masks the secrets in a URL before it goes into an error message, a
 * `details.url` field, a log or a report (protocol.md §11 rule 9). Every
 * driver uses it, so all of them mask the same way.
 *
 * - The userinfo (`user:password@`) becomes `***@`.
 * - The value of every query parameter whose name contains, ignoring case,
 *   one of {@link SECRET_URL_PARAM_WORDS} becomes `***`. The same applies to
 *   `name=value` pairs in the fragment, where OAuth's implicit flow puts
 *   `access_token`.
 *
 * Everything else is returned exactly as given: the URL is not parsed and
 * re-serialised, so the host's case, the path and the encoding stay as the
 * test wrote them. Matching by substring masks a few harmless parameters too
 * (`author`, `zipcode`); that is deliberate, because a missed secret costs
 * more than a masked value. Strings that are not URLs are masked the same
 * way, as far as they have these parts.
 *
 * @param url - The URL as the test or the browser gave it.
 * @returns The URL with secrets replaced by `***`.
 *
 * @example
 * ```ts
 * import { maskUrl } from '@prismtest/core';
 *
 * maskUrl('https://ada:s3cret@shop.example/login?next=/cart&token=abc#access_token=xyz');
 * // 'https://***@shop.example/login?next=/cart&token=***#access_token=***'
 * ```
 */
export function maskUrl(url: string): string {
  let rest = url;
  let fragment = '';
  const hash = rest.indexOf('#');
  if (hash >= 0) {
    fragment = `#${maskParams(rest.slice(hash + 1))}`;
    rest = rest.slice(0, hash);
  }
  let query = '';
  const question = rest.indexOf('?');
  if (question >= 0) {
    query = `?${maskParams(rest.slice(question + 1))}`;
    rest = rest.slice(0, question);
  }
  // Userinfo: between "//" and the last "@" of the authority.
  const authority = /^([a-zA-Z][a-zA-Z0-9+.-]*:)?\/\/([^/]*)/.exec(rest);
  if (authority !== null) {
    const host = authority[2] ?? '';
    const at = host.lastIndexOf('@');
    if (at >= 0) {
      const start = (authority[1] ?? '').length + 2;
      rest = `${rest.slice(0, start)}${MASK}${rest.slice(start + at)}`;
    }
  }
  return `${rest}${query}${fragment}`;
}
