import { describe, expect, test } from 'vitest';

import { isLoadTest, loadTest, resolveModel, type LoadModel } from './define.js';

const noop = (): undefined => undefined;
const model: LoadModel = { type: 'constant-arrival-rate', rate: 10, duration: '1s', vus: 2 };

describe('loadTest', () => {
  test('returns a frozen, branded definition', () => {
    const t = loadTest({ model, scenario: noop });
    expect(isLoadTest(t)).toBe(true);
    expect(Object.isFrozen(t)).toBe(true);
    expect(Object.isFrozen(t.options)).toBe(true);
    expect(isLoadTest({ options: t.options })).toBe(false);
    expect(isLoadTest(null)).toBe(false);
  });

  test.each([
    [{ model }, /needs a `scenario` function/],
    [{ model, scenario: noop, workers: 0 }, /workers must be an integer >= 1/],
    [{ model, scenario: noop, data: [] }, /`data` must be a non-empty array/],
    [{ model: { ...model, type: 'ramp' }, scenario: noop }, /Unknown load model type "ramp"/],
    [{ model, scenario: noop, maxCookiePairs: 0 }, /maxCookiePairs must be a whole number >= 1/],
    [{ model, scenario: noop, maxCookiePairs: 1.5 }, /maxCookiePairs must be a whole number >= 1/],
    [{ model, scenario: noop, maxCookiePairs: '5' }, /maxCookiePairs must be a whole number >= 1/],
  ])('rejects invalid options %#', (options, message) => {
    expect(() => loadTest(options as never)).toThrow(message);
  });
});

describe('resolveModel', () => {
  test('converts durations and applies the graceful stop default', () => {
    expect(resolveModel(model)).toEqual({
      type: 'constant-arrival-rate',
      rate: 10,
      durationMs: 1000,
      vus: 2,
      gracefulStopMs: 30_000,
    });
    expect(resolveModel({ ...model, gracefulStop: '2s' }).gracefulStopMs).toBe(2000);
    expect(resolveModel({ ...model, duration: 2 ** 31 - 1 }).durationMs).toBe(2 ** 31 - 1);
  });

  test.each([
    [{ rate: 0 }, /model\.rate must be/],
    [{ rate: Number.NaN }, /model\.rate must be/],
    [{ vus: 1.5 }, /model\.vus must be an integer/],
    [{ duration: 0 }, /model\.duration must be greater than 0/],
    [{ duration: 'soon' }, /model\.duration must be milliseconds/],
    [{ gracefulStop: -1 }, /model\.gracefulStop must be/],
    [{ duration: 2 ** 31 }, /model\.duration must be at most 2147483647 ms/],
    [{ duration: '600h' }, /model\.duration must be at most 2147483647 ms/],
    [{ gracefulStop: 2 ** 31 }, /model\.gracefulStop must be at most 2147483647 ms/],
  ])('rejects %j', (over, message) => {
    expect(() => resolveModel({ ...model, ...over } as LoadModel)).toThrow(message);
  });
});
