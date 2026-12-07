const MASK = '***';

/**
 * Shortest secret that is masked: 4 characters. Shorter text (a 2-digit
 * code, a single letter) would also hide unrelated words in every later
 * report, which makes failures unreadable; it is ignored instead. Auto-wait
 * still masks short typed text in its own errors (auto-wait.md §2.3).
 *
 * @example
 * ```ts
 * import { MIN_SECRET_LENGTH } from '@prismtest/core';
 *
 * MIN_SECRET_LENGTH; // 4
 * ```
 */
export const MIN_SECRET_LENGTH = 4;

/**
 * A set of secrets and the masking that uses them. The process has one
 * global registry ({@link registerSecret}); the runner's host keeps one per
 * run. Internal: not exported from the package.
 */
export class SecretRegistry {
  private readonly secrets = new Set<string>();
  private ordered: string[] = [];
  private readonly listeners = new Set<(secret: string) => void>();

  /** Adds `text`; returns `false` when it is too short or already known. */
  add(text: string): boolean {
    if (typeof text !== 'string' || text === '' || this.secrets.has(text)) return false;
    if (text.length < MIN_SECRET_LENGTH) {
      if (process.env['PRISM_DEBUG']) {
        process.stderr.write(
          `prism: a secret of ${text.length} character(s) is not masked in reports; secrets shorter than ${MIN_SECRET_LENGTH} characters would hide unrelated text.\n`,
        );
      }
      return false;
    }
    this.secrets.add(text);
    // Longer first, so a secret that contains another is hidden whole.
    this.ordered = [...this.secrets].sort((a, b) => b.length - a.length);
    for (const listener of this.listeners) listener(text);
    return true;
  }

  /** Calls `listener` for every secret added from now on. */
  onAdd(listener: (secret: string) => void): void {
    this.listeners.add(listener);
  }

  /** Masks every secret in the strings of `value` (see {@link maskSecrets}). */
  mask<T>(value: T): T {
    if (this.ordered.length === 0) return value;
    return walk(value, this.ordered, new WeakSet()) as T;
  }

  /** Length of the longest secret, 0 when there is none (for maskers of split output). */
  get maxLength(): number {
    return this.ordered[0]?.length ?? 0;
  }

  clear(): void {
    this.secrets.clear();
    this.ordered = [];
  }
}

const GLOBAL_KEY = Symbol.for('prismtest.secrets');

type GlobalWithSecrets = typeof globalThis & { [GLOBAL_KEY]?: SecretRegistry };

/**
 * One registry per process, kept on `globalThis` like the test collector, so
 * every copy of `@prismtest/core` loaded in a worker (ESM and CommonJS, or a
 * duplicated install) registers and masks the same secrets.
 */
const global: SecretRegistry = ((globalThis as GlobalWithSecrets)[GLOBAL_KEY] ??=
  new SecretRegistry());

/** The process-wide registry behind {@link registerSecret}. Internal. */
export function globalSecrets(): SecretRegistry {
  return global;
}

/**
 * Registers `text` as a secret for this process: from now on
 * {@link maskSecrets} replaces it with `***`. The runner masks the free text
 * a worker reports (error messages, stacks and details, captured output),
 * and `act()` registers the text of every `type` action with `secret: true`
 * or into a password field, so passwords typed in a test never appear in a
 * report.
 *
 * Text shorter than {@link MIN_SECRET_LENGTH} (4) characters is ignored
 * (set `PRISM_DEBUG=1` to see a note when that happens). Masking applies to
 * what is reported after the call: output a test printed before the secret
 * was registered is not masked. Register secrets you know in advance with
 * the runner's `secrets` option instead.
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
  global.add(text);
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
  return global.mask(value);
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

/** Test helper: forgets every secret in the global registry. Not exported from the package. */
export function clearSecretsForTest(): void {
  global.clear();
}
