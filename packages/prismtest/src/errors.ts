/**
 * A mistake in how `prism` was called or configured: an unknown option, an
 * invalid value, a broken config file, a reporter that cannot be loaded. The
 * CLI prints its message without a stack trace and exits with code 2.
 *
 * @example
 * ```ts
 * import { UsageError } from './errors.js'; // internal module
 *
 * throw new UsageError('--workers must be a whole number >= 1, but got "abc". For example: --workers 4.');
 * ```
 */
export class UsageError extends Error {
  override readonly name = 'UsageError';
}

/**
 * Levenshtein distance, for "did you mean" hints.
 *
 * @example
 * ```ts
 * editDistance('retry', 'retries'); // 3
 * ```
 */
export function editDistance(a: string, b: string): number {
  let previous = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const row = [i];
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      row.push(
        Math.min((previous[j] ?? 0) + 1, (row[j - 1] ?? 0) + 1, (previous[j - 1] ?? 0) + cost),
      );
    }
    previous = row;
  }
  return previous[b.length] ?? 0;
}

/**
 * The closest of `known` to `input`, if it is close enough to be a typo
 * (edit distance at most 40% of the longer word, and at least 2).
 *
 * @example
 * ```ts
 * suggest('retry', ['retries', 'workers']); // 'retries'
 * suggest('zzz', ['retries']); // undefined
 * ```
 */
export function suggest(input: string, known: readonly string[]): string | undefined {
  let best: string | undefined;
  let bestDistance = Infinity;
  for (const candidate of known) {
    const d = editDistance(input.toLowerCase(), candidate.toLowerCase());
    if (d < bestDistance) {
      best = candidate;
      bestDistance = d;
    }
  }
  if (best === undefined) return undefined;
  const allowed = Math.max(2, Math.ceil(Math.max(input.length, best.length) * 0.4));
  return bestDistance <= allowed ? best : undefined;
}

/** `' Did you mean "x"?'`, or `''`. */
export function didYouMean(input: string, known: readonly string[], prefix = ''): string {
  const match = suggest(input, known);
  return match === undefined ? '' : ` Did you mean "${prefix}${match}"?`;
}
