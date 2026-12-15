import { inspect } from 'node:util';

/**
 * Cookie masking where cookies are structured data (P0-25e): every cookie
 * value, whatever its length, becomes `***` when a cookie object, a cookie
 * list or a `Cookie`/`Set-Cookie` header is turned into text. Unlike a
 * registered secret (`registerSecret`), a short value such as `true` is not
 * masked as a bare substring, so the same word elsewhere in a report stays
 * readable. Internal: `maskCookieHeader`, `maskCookieData` and
 * `hideCookieValueInInspect` are exported from the package as `@internal`
 * helpers for drivers and `@prismtest/api`.
 */

const MASK = '***';

/** Characters that, right before `name=`, make it part of a longer name (`xsid=` is not `sid=`). */
const NAME_CHAR = /[A-Za-z0-9!#$%&*+.^_`|~-]/;
/**
 * Characters that, right after a value, make it part of a longer value (`sid=70` is not
 * `sid=7`). `&` is not one: it separates query parameters (`?sid=7&x=1`).
 */
const VALUE_CHAR = /[A-Za-z0-9!#$%*+./:=?@^_`|~-]/;

/** Cookie names and the values seen for each, longest value first. */
export type CookiePairs = ReadonlyMap<string, readonly string[]>;

/**
 * Replaces the value of every `name=value` pair in `text` whose name and
 * value are a known cookie (`pairs`) with `***`. A pair matches only as a
 * whole: not after a name character (`xsid=7`) and not before a value
 * character (`sid=70`), so `sid=7` hides `7` there and nowhere else. With
 * `partial`, more text may follow (a stream split in chunks), so a pair at
 * the very end is left for the caller to mask once it knows what follows.
 *
 * @internal
 */
export function maskCookiePairs(text: string, pairs: CookiePairs, partial = false): string {
  let out = text;
  for (const [name, values] of pairs) {
    const prefix = `${name}=`;
    let at = out.indexOf(prefix);
    if (at < 0) continue;
    let result = '';
    let from = 0;
    while (at >= 0) {
      const start = at + prefix.length;
      if (at === 0 || !NAME_CHAR.test(out.charAt(at - 1))) {
        for (const value of values) {
          if (!out.startsWith(value, start)) continue;
          const after = out.charAt(start + value.length);
          if (after === '' ? partial : VALUE_CHAR.test(after)) continue;
          result += out.slice(from, start) + MASK;
          from = start + value.length;
          break;
        }
      }
      at = out.indexOf(prefix, start);
    }
    out = result + out.slice(from);
  }
  return out;
}

/** What {@link maskCookieData} found: the cookie names and values it masked. */
export class CookieFindings {
  readonly #pairs = new Map<string, Set<string>>();

  /** Records a cookie; empty values and the mask itself are skipped. */
  add(name: string, value: string): void {
    if (value === '' || value === MASK || name === '') return;
    let values = this.#pairs.get(name);
    if (values === undefined) this.#pairs.set(name, (values = new Set()));
    values.add(value);
  }

  get size(): number {
    return this.#pairs.size;
  }

  /**
   * Masks what was found in free text that quotes it: each `name=value` pair
   * (see {@link maskCookiePairs}), and each value where it is printed as a
   * cookie object's `value` field (`value: '7'` as `util.inspect` prints it,
   * for example in an `AssertionError` diff, and `"value":"7"` as JSON
   * does). Other occurrences, quoted or not, stay readable.
   */
  maskText(text: string): string {
    if (this.#pairs.size === 0 || text === '') return text;
    const pairs = new Map<string, string[]>();
    const values = new Set<string>();
    for (const [name, list] of this.#pairs) {
      pairs.set(name, sortLongestFirst(list));
      for (const value of list) values.add(value);
    }
    let out = maskCookiePairs(text, pairs);
    if (!out.includes('value')) return out;
    for (const value of sortLongestFirst(values)) {
      for (const [before, after] of VALUE_FIELD_FORMS) {
        const needle = `${before}${value}${after}`;
        if (out.includes(needle)) out = out.split(needle).join(`${before}${MASK}${after}`);
      }
    }
    return out;
  }
}

/** How `util.inspect` and `JSON.stringify` print a cookie object's `value` field. */
const VALUE_FIELD_FORMS: readonly (readonly [string, string])[] = [
  ["value: '", "'"],
  ['value: "', '"'],
  ['"value":"', '"'],
  ['"value": "', '"'],
];

function sortLongestFirst(values: Iterable<string>): string[] {
  return [...values].sort((a, b) => b.length - a.length);
}

/**
 * The value of a `Cookie` or `Set-Cookie` header with every cookie value
 * masked, names and attributes kept: `sid=***; theme=***` and
 * `sid=***; Path=/; HttpOnly` (one `Set-Cookie` per line). Header names are
 * compared case-insensitively; other headers are returned as they are.
 *
 * @param name - The header name.
 * @param value - The header value.
 * @param found - Collects the masked cookies (optional).
 * @returns The masked value.
 *
 * @example
 * ```ts
 * import { maskCookieHeader } from '@prismtest/core';
 *
 * maskCookieHeader('Cookie', 'sid=7; consent=true'); // 'sid=***; consent=***'
 * maskCookieHeader('set-cookie', 'sid=7; Path=/; HttpOnly'); // 'sid=***; Path=/; HttpOnly'
 * ```
 *
 * @internal
 */
export function maskCookieHeader(name: string, value: string, found?: CookieFindings): string {
  const lower = name.toLowerCase();
  if (lower === 'set-cookie') {
    return value
      .split('\n')
      .map((line) =>
        line.replace(/^([^=;]*)=([^;]*)/, (_, n: string, v: string) => {
          found?.add(n.trim(), v.trim());
          return `${n}=${MASK}`;
        }),
      )
      .join('\n');
  }
  if (lower === 'cookie') {
    return value
      .split(';')
      .map((pair) =>
        pair.replace(/^(\s*[^=]*)=(.*)$/, (_, n: string, v: string) => {
          found?.add(n.trim(), v.trim());
          return `${n}=${MASK}`;
        }),
      )
      .join(';');
  }
  return value;
}

const COOKIE_FIELDS = ['domain', 'path', 'hostOnly', 'expires', 'secure', 'httpOnly', 'sameSite'];

/**
 * Whether `value` is a cookie object: a string `name` and `value` plus at
 * least one cookie field (`domain`, `path`, `hostOnly`, `expires`,
 * `secure`, `httpOnly`, `sameSite`). `SessionCookie`s, CDP and BiDi cookies
 * and `@prismtest/api`'s jar cookies all qualify; a `{ name, value }` form
 * field does not.
 */
function isCookieObject(value: object): value is { name: string; value: string } {
  const v = value as { name?: unknown; value?: unknown };
  return (
    typeof v.name === 'string' &&
    typeof v.value === 'string' &&
    COOKIE_FIELDS.some((field) => field in value)
  );
}

/**
 * Masks cookie values inside structured data before it is shown: in every
 * cookie object (see `SessionCookie`; CDP and jar cookies too) `value`
 * becomes `***`, and the values of `cookie` and `set-cookie` properties
 * (header objects, any case) are masked with {@link maskCookieHeader}.
 * Walks arrays and plain objects; other objects are kept, except cookie
 * objects, which become plain copies. Strings outside those places are not
 * touched. Returns `value` itself when nothing changed.
 *
 * @param value - Data about to be printed (an error's `expected`, `actual`, `details`).
 * @param found - Collects the masked cookies, to mask them in the error's message too.
 * @returns The masked data.
 *
 * @example
 * ```ts
 * import { maskCookieData } from '@prismtest/core';
 *
 * maskCookieData([{ name: 'consent', value: 'true', domain: 'localhost' }]);
 * // [{ name: 'consent', value: '***', domain: 'localhost' }]
 * maskCookieData({ 'set-cookie': 'sid=7; Path=/', note: 'true' });
 * // { 'set-cookie': 'sid=***; Path=/', note: 'true' }
 * ```
 *
 * @internal
 */
export function maskCookieData<T>(value: T, found?: CookieFindings): T {
  return walk(value, found, new WeakSet()) as T;
}

function walk(value: unknown, found: CookieFindings | undefined, seen: WeakSet<object>): unknown {
  if (typeof value !== 'object' || value === null || seen.has(value)) return value;
  seen.add(value);
  if (Array.isArray(value)) {
    const out = value.map((item) => walk(item, found, seen));
    return out.some((item, i) => item !== value[i]) ? out : value;
  }
  if (isCookieObject(value)) {
    found?.add(value.name, value.value);
    if (value.value === MASK) return value;
    const copy: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) copy[key] = item;
    // Class instances keep their fields as own properties or getters; read the ones that matter.
    copy['name'] = value.name;
    copy['value'] = MASK;
    for (const field of COOKIE_FIELDS) {
      const item = (value as Record<string, unknown>)[field];
      if (!(field in copy) && item !== undefined) copy[field] = item;
    }
    return copy;
  }
  const proto: unknown = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return value;
  let changed = false;
  const out: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value)) {
    let clean: unknown;
    const lower = key.toLowerCase();
    if ((lower === 'cookie' || lower === 'set-cookie') && typeof item === 'string') {
      clean = maskCookieHeader(lower, item, found);
    } else if (lower === 'set-cookie' && Array.isArray(item)) {
      const lines = item as unknown[];
      const masked = lines.map((line) =>
        typeof line === 'string' ? maskCookieHeader(lower, line, found) : line,
      );
      clean = masked.some((line, i) => line !== lines[i]) ? masked : item;
    } else {
      clean = walk(item, found, seen);
    }
    if (clean !== item) changed = true;
    out[key] = clean;
  }
  return changed ? out : value;
}

/**
 * Makes `console.log` and `util.inspect` show `cookie` with its value as
 * `***`, by giving it a non-enumerable `util.inspect.custom` method. The
 * object is otherwise unchanged: code reads the real `value`, and
 * `JSON.stringify`, spreading and deep equality see the same fields as
 * before. Call it before freezing the object. Returns `cookie`.
 *
 * @param cookie - A cookie object (`SessionCookie` or alike).
 * @returns The same object.
 *
 * @example
 * ```ts
 * import { hideCookieValueInInspect } from '@prismtest/core';
 *
 * const sid = hideCookieValueInInspect({ name: 'sid', value: '7', domain: 'localhost' });
 * console.log(sid); // { name: 'sid', value: '***', domain: 'localhost' }
 * sid.value; // '7'
 * ```
 *
 * @internal
 */
export function hideCookieValueInInspect<T extends { readonly value: string }>(cookie: T): T {
  if (Object.isExtensible(cookie)) {
    Object.defineProperty(cookie, inspect.custom, {
      value(this: T, depth: number, options: object): string {
        return inspect({ ...this, value: MASK }, { ...options, depth });
      },
      enumerable: false,
      configurable: true,
      writable: false,
    });
  }
  return cookie;
}
