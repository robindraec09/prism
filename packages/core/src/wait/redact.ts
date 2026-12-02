import { PrismError, isPrismError } from '../driver/errors.js';

const MASK = '***';

/**
 * Replaces `secret` with `***` inside every string of `value`, walking
 * arrays and plain objects. Keys, numbers, booleans and `null` are never
 * touched, so the shape stays intact whatever the secret is (`"10"`, `"a"`).
 * Returns `value` itself when nothing changed.
 */
export function redactValue<T>(value: T, secret: string | undefined): T {
  if (secret === undefined || secret === '') return value;
  return walk(value, secret, new WeakSet()) as T;
}

function walk(value: unknown, secret: string, seen: WeakSet<object>): unknown {
  if (typeof value === 'string') {
    return value.includes(secret) ? value.split(secret).join(MASK) : value;
  }
  if (typeof value !== 'object' || value === null || seen.has(value)) return value;
  seen.add(value);
  if (Array.isArray(value)) {
    const out = value.map((item) => walk(item, secret, seen));
    return out.some((item, i) => item !== value[i]) ? out : value;
  }
  const proto: unknown = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return value;
  let changed = false;
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) {
    const clean = walk(item, secret, seen);
    if (clean !== item) changed = true;
    out[key] = clean;
  }
  return changed ? out : value;
}

/**
 * Masks `secret` in a thrown value. A `PrismError` is rebuilt from its
 * redacted wire form; any other `Error` becomes a plain `Error` with the
 * same name and a redacted message and stack. With a secret, `cause` is
 * always dropped, because it may hold the secret in a form this cannot see.
 * Without a secret, the value is returned unchanged.
 */
export function redactError(error: unknown, secret: string | undefined): unknown {
  if (secret === undefined || secret === '') return error;
  if (isPrismError(error)) {
    const wire = redactValue(error.toJSON(), secret);
    return new PrismError({
      code: wire.code,
      message: wire.message,
      retryable: wire.retryable,
      details: wire.details ?? {},
    });
  }
  if (error instanceof Error) {
    const clean = new Error(redactValue(error.message, secret));
    clean.name = error.name;
    if (error.stack !== undefined) clean.stack = redactValue(error.stack, secret);
    return clean;
  }
  return typeof error === 'string' ? redactValue(error, secret) : new Error(MASK);
}
