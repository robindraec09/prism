import { describe, expect, it } from 'vitest';

import { normaliseText, NORMALISE_TEXT_SOURCE } from './text.js';

const cases: [string | null | undefined, string | null][] = [
  ['Sign in', 'Sign in'],
  ['  Sign \n\t in  ', 'Sign in'],
  ['Sign\u00a0in', 'Sign in'],
  ['Sign\u202fin\u2007now', 'Sign in now'],
  ['Si\u200bgn\u2060 in\ufeff', 'Sign in'],
  ['Cafe\u0301', 'Caf\u00e9'],
  ['line\u0085break', 'line break'],
  [' \n ', null],
  ['', null],
  [null, null],
  [undefined, null],
];

describe('normaliseText (protocol.md §3.4)', () => {
  it.each(cases)('normalises %j to %j', (input, expected) => {
    expect(normaliseText(input)).toBe(expected);
  });

  it('keeps case; the locator engine folds case when it compares', () => {
    expect(normaliseText('SIGN in')).toBe('SIGN in');
  });

  it('has an in-page twin that gives the same results', () => {
    const inPage = new Function(`${NORMALISE_TEXT_SOURCE}; return normaliseText;`)() as (
      v: unknown,
    ) => string | null;
    for (const [input, expected] of cases) expect(inPage(input)).toBe(expected);
  });
});
