import { describe, expect, it } from 'vitest';

import { PrismError, compileTextMatch, foldCase, normaliseText } from '../index.js';

describe('normaliseText', () => {
  it.each<[string, string, string]>([
    ['trims and collapses spaces', '  Sign   in  ', 'Sign in'],
    ['turns NBSP, U+2007, U+202F into spaces', 'a\u00A0b\u2007c\u202Fd', 'a b c d'],
    ['turns tabs, newlines and U+0085 into spaces', 'a\tb\nc\r\nd\u0085e', 'a b c d e'],
    ['removes zero-width space, word joiner and BOM', '\uFEFFSi\u200Bgn\u2060 in', 'Sign in'],
    ['applies NFC', 'Café', 'Café'],
    ['keeps an empty string empty', ' \u00A0 ', ''],
  ])('%s', (_name, input, expected) => {
    expect(normaliseText(input)).toBe(expected);
  });
});

describe('foldCase', () => {
  it('folds ASCII', () => {
    expect(foldCase('Sign IN 42')).toBe('sign in 42');
  });

  it.each<[string, string, string]>([
    ['final sigma', 'ΟΔΟΣ', 'οδος'],
    ['final sigma vs medial sigma', 'ς', 'σ'],
    ['micro sign and Greek mu', 'µ', 'μ'],
    ['long s', 'ſ', 's'],
    ['Kelvin sign', 'K', 'k'],
    ['capital sharp s (status S)', 'ẞ', 'ß'],
    ['titlecase digraph', 'ǅ', 'ǆ'],
    ['Greek beta symbol', 'ϐ', 'β'],
    ['Cherokee (folds to upper case in Unicode)', 'ᏸ', 'Ᏸ'],
    ['Cherokee small letter A', 'ꭰ', 'Ꭰ'],
    ['Cyrillic', 'ПРИВЕТ', 'привет'],
  ])('treats %s as equal', (_name, a, b) => {
    expect(foldCase(a)).toBe(foldCase(b));
  });

  it.each<[string, string, string]>([
    ['dotless i and i (no Turkic special cases)', 'ı', 'i'],
    ['dotted capital I and i', 'İ', 'i'],
    ['sharp s and "ss" (no full folding)', 'ß', 'ss'],
  ])('keeps %s apart', (_name, a, b) => {
    expect(foldCase(a)).not.toBe(foldCase(b));
  });

  it('maps each code point to exactly one code point', () => {
    const input = 'İßŉǰΐﬀ𐐀Ab';
    expect([...foldCase(input)]).toHaveLength([...input].length);
  });

  it('folds astral letters (Deseret)', () => {
    expect(foldCase('\u{10400}')).toBe('\u{10428}');
  });
});

describe('compileTextMatch', () => {
  it('defaults to a case-insensitive substring on normalised strings', () => {
    const m = compileTextMatch({ text: '  SIGN\u00A0in ' });
    expect(m('Please sign in now')).toBe(true);
    expect(m('Sign\u200B\nIn')).toBe(true);
    expect(m('Sign up')).toBe(false);
  });

  it('never matches null', () => {
    expect(compileTextMatch({ text: 'a' })(null)).toBe(false);
    expect(compileTextMatch({ text: 'a', exact: true })(null)).toBe(false);
    expect(compileTextMatch({ regex: { source: '.*' } })(null)).toBe(false);
  });

  it('exact compares the whole normalised string, case-sensitively', () => {
    const m = compileTextMatch({ text: 'Sign in', exact: true });
    expect(m(' Sign\u00A0in\n')).toBe(true);
    expect(m('sign in')).toBe(false);
    expect(m('Sign in now')).toBe(false);
  });

  it('exact: false behaves like the default', () => {
    expect(compileTextMatch({ text: 'sign', exact: false })('Sign in')).toBe(true);
  });

  it('tests regexes, unanchored, against the normalised node string', () => {
    expect(compileTextMatch({ regex: { source: 'order #\\d+' } })('My Order #12')).toBe(false);
    expect(compileTextMatch({ regex: { source: 'order #\\d+', flags: 'i' } })('My Order #12')).toBe(
      true,
    );
    expect(compileTextMatch({ regex: { source: '^Order #\\d+$' } })('\u00A0Order #1041 ')).toBe(
      true,
    );
    expect(compileTextMatch({ regex: { source: 'a b' } })('a\u00A0\u00A0b')).toBe(true);
  });

  it('is stateless across calls', () => {
    const m = compileTextMatch({ regex: { source: 'a' } });
    expect([m('a'), m('a'), m('a')]).toEqual([true, true, true]);
  });

  it('rejects a regex that does not compile, saying why', () => {
    expect(() => compileTextMatch({ regex: { source: '(' } })).toThrow(PrismError);
    expect(() => compileTextMatch({ regex: { source: '(' } })).toThrow(/does not compile/);
  });

  it('rejects flags other than i', () => {
    const bad = { regex: { source: 'a', flags: 'g' } } as unknown as Parameters<
      typeof compileTextMatch
    >[0];
    expect(() => compileTextMatch(bad)).toThrow(/allow only "i"/);
  });
});
