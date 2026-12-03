import { PrismError, maskUrl } from '@prismtest/core';

/**
 * Absolute URLs with an authority (`scheme://…`) inside free text, up to whitespace, a quote
 * or an angle bracket. Brackets are allowed inside (`https://x/(a)?token=s`); an unbalanced
 * closing bracket at the end belongs to the text around the URL and is given back.
 */
const URL_IN_TEXT = /\b[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^\s"'`<>]+/g;

const BRACKETS: Readonly<Record<string, string>> = { ')': '(', ']': '[', '}': '{' };

function count(text: string, char: string): number {
  let n = 0;
  for (const c of text) if (c === char) n++;
  return n;
}

/** Splits a matched URL from closing brackets that close something outside it. */
function splitTrailing(match: string): [string, string] {
  let url = match;
  let rest = '';
  for (;;) {
    const last = url.at(-1);
    const open = last === undefined ? undefined : BRACKETS[last];
    if (last === undefined || open === undefined || count(url, open) >= count(url, last)) break;
    url = url.slice(0, -1);
    rest = last + rest;
  }
  return [url, rest];
}

/**
 * Masks every absolute URL found in free text with core's `maskUrl` (protocol.md §11 rule 9),
 * for text the driver does not build itself but passes into error messages and details:
 * browser output, exception descriptions from the page (an invalid selector is quoted there),
 * locators and node names. URLs without `//` (`data:`, `mailto:`) are left as they are.
 *
 * @param text - Free text that may contain URLs.
 * @returns The text with the secrets of each URL replaced by `***`.
 *
 * @example
 * ```ts
 * maskUrlsIn('GET https://ada:pw@shop.test/?token=abc failed');
 * // 'GET https://***@shop.test/?token=*** failed'
 * ```
 */
export function maskUrlsIn(text: string): string {
  return text.replace(URL_IN_TEXT, (match) => {
    const [url, rest] = splitTrailing(match);
    return maskUrl(url) + rest;
  });
}

/** Masks the URLs in every string of a JSON-like value; returns the value itself when none. */
function maskValue(value: unknown): unknown {
  if (typeof value === 'string') return maskUrlsIn(value);
  if (Array.isArray(value)) {
    const masked = value.map(maskValue);
    return masked.some((v, i) => v !== value[i]) ? masked : value;
  }
  if (
    value !== null &&
    typeof value === 'object' &&
    Object.getPrototypeOf(value) === Object.prototype
  ) {
    let changed = false;
    const out: Record<string, unknown> = {};
    for (const [key, v] of Object.entries(value)) {
      out[key] = maskValue(v);
      if (out[key] !== v) changed = true;
    }
    return changed ? out : value;
  }
  return value;
}

/**
 * An error with the URLs in its message and in every string of its `details` masked
 * (protocol.md §11 rule 9: "an error message, `details.url` or any other `details` field").
 * The call gate applies it to every error a session call rejects with, so a locator, a node
 * name or a fingerprint that quotes a URL with a token does not leak it.
 *
 * @param err - The error a call is about to reject with.
 * @returns `err` itself when nothing needed masking, else an equal error with masked text.
 *
 * @example
 * ```ts
 * const err = maskError(
 *   new PrismError({
 *     code: 'element-not-found',
 *     message: 'No match',
 *     details: { locator: { kind: 'css', selector: 'a[href="https://x/?token=t"]' } },
 *   }),
 * );
 * err.details['locator']; // { kind: 'css', selector: 'a[href="https://x/?token=***"]' }
 * ```
 */
export function maskError(err: PrismError): PrismError {
  const message = maskUrlsIn(err.message);
  const details = maskValue(err.details) as Readonly<Record<string, unknown>>;
  if (message === err.message && details === err.details) return err;
  return new PrismError({
    code: err.code,
    message,
    retryable: err.retryable,
    ...(err.reason === undefined ? {} : { reason: err.reason }),
    details,
    ...(err.cause === undefined ? {} : { cause: err.cause }),
  });
}
