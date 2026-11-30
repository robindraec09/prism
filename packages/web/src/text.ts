/**
 * Normalises node text as protocol.md §3.4 requires for `text`, `name` and `value` in snapshots:
 * Unicode NFC, zero-width characters removed, every white-space character (NBSP included)
 * turned into a space, runs collapsed, ends trimmed. Empty results become `null`.
 *
 * Case folding is not applied here: snapshots keep the original case and the locator engine
 * folds when it compares.
 *
 * @param value - Raw text, or `null`/`undefined`.
 * @returns The normalised text, or `null` when nothing is left.
 *
 * @example
 * ```ts
 * import { normaliseText } from './text.js'; // internal module
 *
 * normaliseText('  Sign\u00a0 in\u200b '); // 'Sign in'
 * normaliseText(' \n '); // null
 * ```
 */
export function normaliseText(value: string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  const out = value
    .normalize('NFC')
    .replace(/[\u200b\u2060\ufeff]/g, '')
    .replace(/[\s\u0085]+/gu, ' ')
    .trim();
  return out === '' ? null : out;
}

/**
 * The same normalisation as {@link normaliseText}, as JavaScript source for in-page scripts, so
 * the page and the host compute identical strings (node revalidation compares them).
 */
export const NORMALISE_TEXT_SOURCE = String.raw`function normaliseText(value) {
  if (value === null || value === undefined) return null;
  const out = String(value)
    .normalize('NFC')
    .replace(/[\u200b\u2060\ufeff]/g, '')
    .replace(/[\s\u0085]+/gu, ' ')
    .trim();
  return out === '' ? null : out;
}`;
