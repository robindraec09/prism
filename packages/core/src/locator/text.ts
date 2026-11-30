import { PrismError } from '../driver/errors.js';
import { isRegexTextMatch, type TextMatch } from '../driver/locator.js';

/** U+200B zero-width space, U+2060 word joiner, U+FEFF BOM (protocol.md §3.4 step 2). */
const zeroWidth = /[\u200B\u2060\uFEFF]/gu;
/** Unicode `White_Space` (protocol.md §3.4 step 3). */
const whiteSpaceRun = /\p{White_Space}+/gu;

/**
 * Normalises a string as protocol.md §3.4 requires before any comparison:
 * Unicode NFC, zero-width characters removed, every Unicode `White_Space`
 * character (NBSP, U+2007, U+202F, tabs, newlines, …) turned into one space,
 * runs collapsed, ends trimmed.
 *
 * @param value - Any string, for example a node's `text` or a locator's text.
 * @returns The normalised string.
 *
 * @example
 * ```ts
 * import { normaliseText } from '@prismtest/core';
 *
 * normaliseText('  Sign\u00A0\u200Bin\n'); // 'Sign in'
 * ```
 */
export function normaliseText(value: string): string {
  return value.normalize('NFC').replace(zeroWidth, '').replace(whiteSpaceRun, ' ').trim();
}

const foldCache = new Map<number, string>();

function foldCodePoint(cp: number): string {
  const ch = String.fromCodePoint(cp);
  // U+0131 (dotless i) has no simple case folding (only Turkic T mappings),
  // but upper-then-lower would turn it into "i".
  if (cp === 0x131) return ch;
  const upper = ch.toUpperCase();
  if ([...upper].length === 1) {
    const lower = upper.toLowerCase();
    if ([...lower].length === 1) return lower;
  }
  const lower = ch.toLowerCase();
  return [...lower].length === 1 ? lower : ch;
}

/**
 * Locale-independent, one-to-one case folding for case-insensitive matching
 * (protocol.md §3.4). Each code point maps to exactly one code point, so
 * substring tests on folded strings are substring tests on the originals, and
 * no locale (Turkish dotted/dotless i) changes the result.
 *
 * JavaScript has no simple-case-folding API, so this maps each code point
 * through upper case then lower case, keeping it unchanged when either step
 * would produce more than one code point. Two strings fold to the same value
 * exactly when Unicode simple case folding (`CaseFolding.txt` status C and S)
 * makes them equal; the representative may differ (Cherokee folds to upper
 * case there and to lower case here), which never changes a comparison.
 *
 * @param value - A string, normally already passed through {@link normaliseText}.
 * @returns The folded string, with the same number of code points.
 *
 * @example
 * ```ts
 * import { foldCase } from '@prismtest/core';
 *
 * foldCase('ΟΔΟΣ') === foldCase('οδος'); // true: final sigma folds to σ
 * foldCase('Straße') === foldCase('STRASSE'); // false: simple folding keeps ß
 * ```
 */
export function foldCase(value: string): string {
  let out = '';
  for (const ch of value) {
    const cp = ch.codePointAt(0) ?? 0;
    if (cp < 0x80) {
      out += cp >= 0x41 && cp <= 0x5a ? String.fromCharCode(cp + 0x20) : ch;
      continue;
    }
    let folded = foldCache.get(cp);
    if (folded === undefined) {
      folded = foldCodePoint(cp);
      foldCache.set(cp, folded);
    }
    out += folded;
  }
  return out;
}

/**
 * A text match prepared once and tested against many node strings.
 *
 * @example
 * ```ts
 * import { compileTextMatch } from '@prismtest/core';
 *
 * const test: (s: string | null) => boolean = compileTextMatch({ text: 'sign in' });
 * ```
 */
export type TextMatcher = (value: string | null) => boolean;

/**
 * Prepares a {@link TextMatch} for testing node strings, following
 * protocol.md §3.4:
 *
 * - `{ text }`: both sides normalised, case-folded, substring.
 * - `{ text, exact: true }`: both sides normalised, whole string, case-sensitive.
 * - `{ regex }`: tested (not anchored) against the normalised node string; the
 *   pattern itself is used as written. The host runs any JavaScript pattern;
 *   only flag `i` (or none) is allowed.
 *
 * `null` node strings never match.
 *
 * @param match - The locator's text match.
 * @returns A function that tells whether a node string matches.
 * @throws PrismError `invalid-request` if the regex does not compile or has a
 *   flag other than `i`.
 *
 * @example
 * ```ts
 * import { compileTextMatch } from '@prismtest/core';
 *
 * const loose = compileTextMatch({ text: 'SIGN in' });
 * loose('Please sign\u00A0in'); // true
 * const exact = compileTextMatch({ text: 'Sign in', exact: true });
 * exact('sign in'); // false
 * const pattern = compileTextMatch({ regex: { source: '^Order #\\d+$' } });
 * pattern(' Order #1041 '); // true: node strings are normalised first
 * ```
 */
export function compileTextMatch(match: TextMatch): TextMatcher {
  if (isRegexTextMatch(match)) {
    const { source, flags = '' } = match.regex;
    if (flags !== '' && flags !== 'i') {
      throw new PrismError({
        code: 'invalid-request',
        message: `Regex /${source}/${String(flags)} uses flags "${String(flags)}", but locators allow only "i" (protocol.md §3.4). Remove the other flags.`,
        details: { regex: match.regex },
      });
    }
    let re: RegExp;
    try {
      re = new RegExp(source, flags);
    } catch (cause) {
      throw new PrismError({
        code: 'invalid-request',
        message: `Regex /${source}/${flags} does not compile: ${cause instanceof Error ? cause.message : String(cause)}. Fix the pattern.`,
        details: { regex: match.regex },
        cause,
      });
    }
    return (value) => value !== null && re.test(normaliseText(value));
  }
  const wanted = normaliseText(match.text);
  if (match.exact === true) {
    return (value) => value !== null && normaliseText(value) === wanted;
  }
  const folded = foldCase(wanted);
  return (value) => value !== null && foldCase(normaliseText(value)).includes(folded);
}
