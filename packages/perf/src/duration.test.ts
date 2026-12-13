import { describe, expect, test } from 'vitest';

import { parseDuration } from './duration.js';

describe('parseDuration', () => {
  test.each([
    [250, 250],
    [0, 0],
    ['500ms', 500],
    ['30s', 30_000],
    ['1.5s', 1500],
    ['2m', 120_000],
    ['1h', 3_600_000],
    ['1m30s', 90_000],
    [' 10s ', 10_000],
  ])('%j -> %d ms', (input, ms) => {
    expect(parseDuration(input, 'duration')).toBe(ms);
  });

  test.each([-1, Number.NaN, Number.POSITIVE_INFINITY, '', '10', '10 s', 's', '5x', '1m 30s'])(
    'rejects %j',
    (input) => {
      expect(() => parseDuration(input, 'model.duration')).toThrow(/^model\.duration must be/);
    },
  );
});
