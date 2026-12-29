import { CookiePairSet, type MaskOptions } from './cookie-mask.js';

const MASK = '***';

/**
 * Default of the most cookie `name=value` pairs a registry keeps (P0-25e;
 * `RunConfig.maxCookiePairs`, P0-32). Every cookie a jar stores is
 * registered too; past the cap, new pairs are no longer masked in
 * free text (structured cookie data still is) and the runner warns once.
 * Internal.
 */
export const DEFAULT_MAX_COOKIE_PAIRS = 10_000;

/**
 * The `code` of the Node.js process warning the runner emits, once per run,
 * when the run registers more cookie pairs than `maxCookiePairs` allows
 * (runner.md §7). Printed to stderr by default; observable with
 * `process.on('warning')`.
 *
 * @example
 * ```ts
 * import { COOKIE_PAIR_CAP_WARNING_CODE } from '@prismtest/core';
 *
 * process.on('warning', (w) => {
 *   if ((w as NodeJS.ErrnoException).code === COOKIE_PAIR_CAP_WARNING_CODE) console.log(w.message);
 * });
 * ```
 */
export const COOKIE_PAIR_CAP_WARNING_CODE = 'PRISM_COOKIE_PAIR_CAP';

/**
 * The text of the {@link COOKIE_PAIR_CAP_WARNING_CODE} warning: what
 * happened, what it means for reports, and the setting to change. Internal.
 */
export function cookiePairCapWarning(limit: number, workers: number): string {
  const n = limit.toLocaleString('en-US');
  const host = (limit * workers).toLocaleString('en-US');
  return `This run reached maxCookiePairs (${n}): each test worker keeps at most ${n} cookie name=value pairs for masking, and the runner, which masks the raw output of all ${workers} worker(s), at most ${host}. Cookies registered after that are masked in reports only where they are structured data (cookie objects, Cookie and Set-Cookie headers), not where their name=value appears in other printed text. If tests print such cookies, raise maxCookiePairs in prism.config.ts (or the runTests option), which costs memory.`;
}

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
  /** Cookie `name=value` pairs, masked whatever the value's length. */
  private readonly cookiePairs = new CookiePairSet();
  private readonly cookieListeners = new Set<(name: string, value: string) => void>();
  private maxCookiePairs = DEFAULT_MAX_COOKIE_PAIRS;
  private cookieCapReached = false;
  private readonly cookieCapListeners = new Set<(limit: number) => void>();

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

  /**
   * Adds a cookie: from now on its value is masked wherever it follows its
   * name as a `name=value` pair (`sid=7` becomes `sid=***`), whatever its
   * length, while the bare value elsewhere stays readable. Returns `false`
   * for a name outside the RFC 6265 token characters (and `'`, see
   * cookie-mask.ts), an empty value, a known pair or past the cap
   * ({@link setMaxCookiePairs}); the first new pair refused by the cap calls
   * the {@link onCookieCapReached} listeners. O(1) amortised: every virtual
   * user of a load test adds its cookies here.
   */
  addCookie(name: string, value: string): boolean {
    if (typeof name !== 'string' || typeof value !== 'string') return false;
    if (this.cookiePairs.size >= this.maxCookiePairs) {
      if (!this.cookieCapReached && this.cookiePairs.accepts(name, value)) {
        this.cookieCapReached = true;
        for (const listener of this.cookieCapListeners) listener(this.maxCookiePairs);
      }
      return false;
    }
    if (!this.cookiePairs.add(name, value)) return false;
    for (const listener of this.cookieListeners) listener(name, value);
    return true;
  }

  /** Calls `listener` for every secret added from now on. */
  onAdd(listener: (secret: string) => void): void {
    this.listeners.add(listener);
  }

  /** Calls `listener` for every cookie pair added from now on (see {@link addCookie}). */
  onAddCookie(listener: (name: string, value: string) => void): void {
    this.cookieListeners.add(listener);
  }

  /**
   * Sets the most cookie pairs kept (default {@link DEFAULT_MAX_COOKIE_PAIRS});
   * a whole number >= 0, checked by the caller (`runTests`). Pairs already kept
   * stay when it is lowered.
   */
  setMaxCookiePairs(limit: number): void {
    if (!Number.isInteger(limit) || limit < 0) {
      throw new RangeError(`maxCookiePairs must be a whole number >= 0, got ${String(limit)}`);
    }
    this.maxCookiePairs = limit;
  }

  /**
   * Calls `listener` once, with the cap, when {@link addCookie} first refuses
   * a new pair because the registry holds `maxCookiePairs` pairs.
   */
  onCookieCapReached(listener: (limit: number) => void): void {
    this.cookieCapListeners.add(listener);
  }

  /**
   * Masks every secret and cookie pair in the strings of `value` (see
   * {@link maskSecrets}). With `partial`, text may continue after each
   * string (a chunk of a stream), so a cookie pair at its very end is not
   * masked yet: whether `sid=7` is the cookie depends on what follows.
   * `before` is text already emitted right before a chunk, so a name at its
   * start is known to be whole (`x` + `sid=7` is `xsid=7`) and a pair split
   * after its `=` is still found; `restart` marks a chunk that starts a new
   * piece of output (see `CookiePairSet.mask`).
   */
  mask<T>(value: T, options: MaskOptions = {}): T {
    if (this.ordered.length === 0 && this.cookiePairs.size === 0) return value;
    const ordered = this.ordered;
    const pairs = this.cookiePairs;
    const maskOne = (text: string): string => {
      const out = maskString(text, ordered);
      return pairs.size === 0 ? out : pairs.mask(out, options);
    };
    return walk(value, maskOne, new WeakMap()) as T;
  }

  /**
   * Length of the longest text that can be masked (a secret, or a cookie pair
   * with the character after it that decides whether it matches, plus one),
   * 0 when there is none (for maskers of split output).
   */
  get maxLength(): number {
    const pair = this.cookiePairs.longestPair;
    return Math.max(this.ordered[0]?.length ?? 0, pair === 0 ? 0 : pair + 2);
  }

  /** Forgets every secret and pair, and resets the cap to its default. Listeners stay. */
  clear(): void {
    this.secrets.clear();
    this.ordered = [];
    this.cookiePairs.clear();
    this.maxCookiePairs = DEFAULT_MAX_COOKIE_PAIRS;
    this.cookieCapReached = false;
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
 * Registers a cookie for this process (P0-25e): from now on
 * {@link maskSecrets} masks its value where it follows its name as a
 * `name=value` pair (`sid=7; Path=/` becomes `sid=***; Path=/`), whatever
 * the value's length. The bare value elsewhere is left alone, so a cookie
 * `consent=true` does not hide the word "true" in a report. Core's
 * `registerCookieSecrets` calls it for the cookies it does not register as
 * secrets; `@prismtest/api`'s cookie jar calls it for every cookie it
 * stores. A run keeps at most `maxCookiePairs` pairs (default 10,000; the
 * runner warns once when a run reaches it). The pair is matched as
 * written: a URL-encoded or decoded form of the value is not linked to it.
 *
 * @param name - The cookie name: RFC 6265 token characters except `'`. Other
 *   names are ignored, and only structural masking covers those cookies.
 * @param value - The cookie value; an empty value is ignored.
 *
 * @example
 * ```ts
 * import { maskSecrets, registerCookiePair } from '@prismtest/core';
 *
 * registerCookiePair('consent', 'true');
 * maskSecrets('cookie consent=true; flag true'); // 'cookie consent=***; flag true'
 * ```
 *
 * @internal
 */
export function registerCookiePair(name: string, value: string): void {
  global.addCookie(name, value);
}

/**
 * Sets the most cookie pairs this process's registry keeps (default
 * 10,000) and, with `onReached`, calls it once, with the cap, when the
 * registry first refuses a new pair because it is full. Every worker
 * thread has its own registry: `@prismtest/perf` calls this in each load
 * worker with the load test's `maxCookiePairs` (P0-35); the test runner
 * sets its workers' cap through its own `init` message.
 *
 * @param limit - A whole number >= 0 (a `RangeError` otherwise).
 * @param onReached - Called at most once per process, from the
 *   `registerCookiePair` call that hit the cap.
 *
 * @example
 * ```ts
 * import { setCookiePairCap } from '@prismtest/core';
 *
 * setCookiePairCap(50_000, (limit) => console.warn(`cookie pair cap ${limit} reached`));
 * ```
 *
 * @internal
 */
export function setCookiePairCap(limit: number, onReached?: (limit: number) => void): void {
  global.setMaxCookiePairs(limit);
  if (onReached !== undefined) global.onCookieCapReached(onReached);
}

/**
 * Replaces every registered secret (see {@link registerSecret}) with `***`
 * inside the strings of `value`, walking arrays and plain objects, and the
 * value of every registered cookie pair (see {@link registerCookiePair})
 * where it follows its name (`sid=***`) and, in JSON text, the `value` of an
 * object whose `name` is a registered cookie name
 * (`{"name":"sid","value":"***"}`). Keys,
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

/**
 * `seen` maps each object already visited to its result, recorded before its
 * children are walked: a cycle ends at the copy, and an object met twice gets
 * the same masked copy both times, never the unmasked original.
 */
function walk(
  value: unknown,
  maskOne: (text: string) => string,
  seen: WeakMap<object, unknown>,
): unknown {
  if (typeof value === 'string') return maskOne(value);
  if (typeof value !== 'object' || value === null) return value;
  if (seen.has(value)) return seen.get(value);
  let out: unknown[] | Record<string, unknown>;
  let changed = false;
  if (Array.isArray(value)) {
    const items = value as unknown[];
    const list: unknown[] = [];
    seen.set(value, list);
    for (const item of items) {
      const clean = walk(item, maskOne, seen);
      if (clean !== item) changed = true;
      list.push(clean);
    }
    out = list;
  } else {
    const proto: unknown = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) {
      seen.set(value, value);
      return value;
    }
    const record = (proto === null ? Object.create(null) : {}) as Record<string, unknown>;
    seen.set(value, record);
    for (const [key, item] of Object.entries(value)) {
      const clean = walk(item, maskOne, seen);
      if (clean !== item) changed = true;
      record[key] = clean;
    }
    out = record;
  }
  // Nothing changed (and no cycle, whose members point at the copy): the original stands.
  if (changed) return out;
  seen.set(value, value);
  return value;
}

/** Test helper: forgets every secret in the global registry. Not exported from the package. */
export function clearSecretsForTest(): void {
  global.clear();
}
