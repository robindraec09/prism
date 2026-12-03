const MASK = '***';

const secrets = new Set<string>();

/**
 * Registers `text` as a secret for this process: from now on
 * {@link maskSecrets} replaces it with `***`. The runner masks everything a
 * worker sends to reporters (titles, errors, captured output), and `act()`
 * registers the text of every `type` action with `secret: true` or into a
 * password field, so passwords typed in a test never appear in a report.
 *
 * Empty strings are ignored. Secrets stay registered until the process ends.
 *
 * @param text - The secret, for example a token read from the environment.
 *
 * @example
 * ```ts
 * import { maskSecrets, registerSecret } from '@prismtest/core';
 *
 * registerSecret(process.env.API_TOKEN ?? '');
 * maskSecrets(`Authorization: Bearer ${process.env.API_TOKEN}`); // 'Authorization: Bearer ***'
 * ```
 */
export function registerSecret(text: string): void {
  if (typeof text === 'string' && text !== '') secrets.add(text);
}

/**
 * Replaces every registered secret (see {@link registerSecret}) with `***`
 * inside the strings of `value`, walking arrays and plain objects. Keys,
 * numbers and booleans are never changed, and other objects (class
 * instances, `Error`s) are returned as they are; serialise errors first.
 * Longer secrets are masked first, so a secret that contains another is
 * hidden whole. Returns `value` itself when nothing changed.
 *
 * @param value - A string, or a JSON-like value holding strings.
 * @returns The value with every secret masked.
 *
 * @example
 * ```ts
 * import { maskSecrets, registerSecret } from '@prismtest/core';
 *
 * registerSecret('hunter2');
 * maskSecrets({ message: 'login failed for hunter2' }); // { message: 'login failed for ***' }
 * ```
 */
export function maskSecrets<T>(value: T): T {
  if (secrets.size === 0) return value;
  const ordered = [...secrets].sort((a, b) => b.length - a.length);
  return walk(value, ordered, new WeakSet()) as T;
}

function maskString(text: string, ordered: readonly string[]): string {
  let out = text;
  for (const secret of ordered) {
    if (out.includes(secret)) out = out.split(secret).join(MASK);
  }
  return out;
}

function walk(value: unknown, ordered: readonly string[], seen: WeakSet<object>): unknown {
  if (typeof value === 'string') return maskString(value, ordered);
  if (typeof value !== 'object' || value === null || seen.has(value)) return value;
  seen.add(value);
  if (Array.isArray(value)) {
    const out = value.map((item) => walk(item, ordered, seen));
    return out.some((item, i) => item !== value[i]) ? out : value;
  }
  const proto: unknown = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return value;
  let changed = false;
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) {
    const clean = walk(item, ordered, seen);
    if (clean !== item) changed = true;
    out[key] = clean;
  }
  return changed ? out : value;
}

/** Test helper: forgets every registered secret. Not exported from the package. */
export function clearSecretsForTest(): void {
  secrets.clear();
}
