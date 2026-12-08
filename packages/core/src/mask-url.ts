/**
 * Words that mark a query (or fragment) parameter as secret (protocol.md
 * §11 rule 9). A parameter is secret when its name, lower-cased, contains one
 * of them, so `access_token`, `X-Amz-Signature`, `apiKey`, `PHPSESSID`,
 * `password` and `id_jwt` are all masked. Words that another word already
 * covers are left out: `sess` covers `session`, `pass` covers `password` and
 * `passwd`, `sig` covers `signature`.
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
  'pass',
  'pwd',
  'auth',
  'sig',
  'sess',
  'code',
  'credential',
  'jwt',
] as const;

/**
 * Parameter names that are secret only as a whole word of the name
 * (protocol.md §11 rule 9): the name is split at every character that is not
 * a letter or digit, and a part must equal one of these. `sid` is matched
 * this way because as a substring it would hit common, harmless names such
 * as `side`, `inside` and `consider`; `sid`, `user_sid` and `sid-v2` are
 * masked, `side` is not.
 *
 * @example
 * ```ts
 * import { SECRET_URL_PARAM_NAMES } from '@prismtest/core';
 *
 * SECRET_URL_PARAM_NAMES.includes('sid'); // true
 * ```
 */
export const SECRET_URL_PARAM_NAMES = ['sid'] as const;

const secretNames: ReadonlySet<string> = new Set(SECRET_URL_PARAM_NAMES);

const MASK = '***';

function decodeName(name: string): string {
  try {
    return decodeURIComponent(name.replace(/\+/g, ' '));
  } catch {
    return name;
  }
}

/**
 * Whether a parameter (or environment variable) name marks its value as
 * secret, by {@link SECRET_URL_PARAM_WORDS} and {@link SECRET_URL_PARAM_NAMES}.
 * Internal: not exported from the package.
 */
export function isSecretParamName(name: string): boolean {
  return isSecretName(name);
}

function isSecretName(name: string): boolean {
  const lower = decodeName(name).toLowerCase();
  return (
    SECRET_URL_PARAM_WORDS.some((word) => lower.includes(word)) ||
    lower.split(/[^a-z0-9]+/).some((part) => secretNames.has(part))
  );
}

/**
 * Masks the values of secret `name=value` pairs in a query or fragment.
 * Pairs are separated by `&` or `;`, and each separator is kept as it was.
 */
function maskParams(params: string): string {
  return params.replace(/[^&;]+/g, (pair) => {
    const eq = pair.indexOf('=');
    if (eq < 0 || !isSecretName(pair.slice(0, eq))) return pair;
    return `${pair.slice(0, eq + 1)}${MASK}`;
  });
}

/**
 * Masks the secrets in a URL before it goes into an error message, a
 * `details.url` field, a log or a report (protocol.md §11 rule 9). Every
 * driver uses it, so all of them mask the same way.
 *
 * - The userinfo (`user:password@`) becomes `***@`.
 * - The value of every query parameter whose name contains, ignoring case,
 *   one of {@link SECRET_URL_PARAM_WORDS}, or has one of
 *   {@link SECRET_URL_PARAM_NAMES} as a whole word, becomes `***`. Pairs are
 *   separated by `&` or `;`. The same applies to `name=value` pairs in the
 *   fragment, where OAuth's implicit flow puts `access_token`.
 *
 * **Secrets in the path are not masked** (`/reset/<token>`, `/s/<key>`): a
 * path segment carries no name that says it is secret. Tests that put
 * secrets in paths must keep those URLs out of messages themselves.
 *
 * Everything else is returned exactly as given: the URL is not parsed and
 * re-serialised, so the host's case, the path and the encoding stay as the
 * test wrote them. Matching by substring masks a few harmless parameters too
 * (`author`, `zipcode`, `passenger`); that is deliberate, because a missed secret costs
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
