/**
 * A duration: milliseconds as a number, or a string with a unit (`'500ms'`, `'30s'`, `'2m'`,
 * `'1h'`, or combined: `'1m30s'`).
 *
 * @example
 * ```ts
 * const d: Duration = '2m30s';
 * ```
 */
export type Duration = number | string;

const UNIT_MS: Readonly<Record<string, number>> = { ms: 1, s: 1000, m: 60_000, h: 3_600_000 };
const PART = /(\d+(?:\.\d+)?)(ms|s|m|h)/gy;

/**
 * Converts a {@link Duration} to milliseconds. Throws a `RangeError` naming `what` for a negative,
 * non-finite or unparsable value.
 *
 * @example
 * ```ts
 * parseDuration('1m30s', 'duration'); // 90000
 * parseDuration(250, 'duration'); // 250
 * ```
 */
export function parseDuration(value: Duration, what: string): number {
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value < 0) {
      throw new RangeError(
        `${what} must be a finite number of milliseconds >= 0, but got ${String(value)}.`,
      );
    }
    return value;
  }
  const text = typeof value === 'string' ? value.trim() : '';
  let ms = 0;
  let end = 0;
  PART.lastIndex = 0;
  for (let m = PART.exec(text); m !== null; m = PART.exec(text)) {
    ms += Number(m[1]) * (UNIT_MS[m[2] ?? ''] ?? Number.NaN);
    end = PART.lastIndex;
  }
  if (text === '' || end !== text.length || !Number.isFinite(ms)) {
    throw new RangeError(
      `${what} must be milliseconds or a string such as '500ms', '30s', '2m' or '1m30s', but got ${JSON.stringify(value)}.`,
    );
  }
  return ms;
}
