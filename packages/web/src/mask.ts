import { maskUrl } from '@prismtest/core';

/** Absolute URLs with an authority (`scheme://…`) inside free text, up to a delimiter. */
const URL_IN_TEXT = /\b[a-zA-Z][a-zA-Z0-9+.-]*:\/\/[^\s"'`<>()[\]{}]+/g;

/**
 * Masks every absolute URL found in free text with core's `maskUrl` (protocol.md §11 rule 9),
 * for text the driver does not build itself but passes into error messages: browser output,
 * and exception descriptions from the page (an invalid selector is quoted there, and it may
 * contain a URL with a token). URLs without `//` (`data:`, `mailto:`) are left as they are.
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
  return text.replace(URL_IN_TEXT, (url) => maskUrl(url));
}
