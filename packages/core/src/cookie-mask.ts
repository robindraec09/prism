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

/**
 * Characters of a cookie name: the RFC 6265 token characters except `'`. A
 * quote is a token character, but `util.inspect` prints strings in single
 * quotes (`'sid=7'`), so a name never starts or ends with one here. Right
 * before `name=`, a name character makes it part of a longer name (`xsid=` is
 * not `sid=`). Cookies whose name holds other characters (a `'`, a space, a
 * non-ASCII letter) are not masked as pairs in free text; only structurally.
 */
const NAME_CHARS = '!#$%&*+-.^_`|~0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
/**
 * Characters that, right after a value, make it part of a longer value (`sid=70` is not
 * `sid=7`). `&` is not one: it separates query parameters (`?sid=7&x=1`).
 */
const VALUE_CHARS =
  '!#$%*+-./:=?@^_`|~0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';

function charTable(chars: string): Uint8Array {
  const table = new Uint8Array(128);
  for (let i = 0; i < chars.length; i++) table[chars.charCodeAt(i)] = 1;
  return table;
}

const NAME_TABLE = charTable(NAME_CHARS);
const VALUE_TABLE = charTable(VALUE_CHARS);
const AMPERSAND = 38;

function isNameCode(code: number): boolean {
  return code >= 0 && code < 128 && NAME_TABLE[code] === 1;
}

function isValueChar(char: string): boolean {
  const code = char.charCodeAt(0);
  return code < 128 && VALUE_TABLE[code] === 1;
}

/** Whether `name` can be masked as a pair: a non-empty run of {@link NAME_CHARS}. */
export function isPairName(name: string): boolean {
  if (name === '') return false;
  for (let i = 0; i < name.length; i++) if (!isNameCode(name.charCodeAt(i))) return false;
  return true;
}

/** The values of one cookie name, and their distinct lengths, longest first. */
interface NameEntry {
  readonly values: Set<string>;
  readonly lengths: number[];
}

/**
 * Known cookie `name=value` pairs, and the masking of them in free text
 * (P0-25e). Adding a pair costs O(1) amortised (a hash insert, plus a sorted
 * insert into the few distinct value lengths of its name). {@link mask} scans
 * the text once: at every `=` it reads the name to its left, looks it up, and
 * tries that name's value lengths longest first, so its cost does not grow
 * with the number of pairs.
 *
 * @internal
 */
export class CookiePairSet {
  readonly #names = new Map<string, NameEntry>();
  #size = 0;
  #longestName = 0;
  #longestPair = 0;

  /**
   * Adds a pair; returns `false` when it is already known, the value is empty
   * or the mask, or the name cannot be matched in text (see {@link isPairName}).
   */
  add(name: string, value: string): boolean {
    if (value === '' || value === MASK || !isPairName(name)) return false;
    let entry = this.#names.get(name);
    if (entry?.values.has(value) === true) return false;
    if (entry === undefined) this.#names.set(name, (entry = { values: new Set(), lengths: [] }));
    entry.values.add(value);
    insertLength(entry.lengths, value.length);
    this.#size++;
    this.#longestName = Math.max(this.#longestName, name.length);
    this.#longestPair = Math.max(this.#longestPair, name.length + 1 + value.length);
    return true;
  }

  /** Number of pairs. */
  get size(): number {
    return this.#size;
  }

  /** Length of the longest `name=value`, 0 when there is none. */
  get longestPair(): number {
    return this.#longestPair;
  }

  /** The pairs, for {@link CookieFindings}. */
  *entries(): IterableIterator<readonly [string, ReadonlySet<string>]> {
    for (const [name, entry] of this.#names) yield [name, entry.values];
  }

  clear(): void {
    this.#names.clear();
    this.#size = 0;
    this.#longestName = 0;
    this.#longestPair = 0;
  }

  /**
   * Replaces the value of every known `name=value` pair in `text` with `***`.
   * A pair matches only as a whole: its name is the whole run of name
   * characters before `=` (`xsid=7` is not `sid=7`; after a `&`, the part
   * after it is tried too, for `?a=1&sid=7`), and the value is not followed
   * by a value character (`sid=70` is not `sid=7`). The longest matching
   * value wins.
   *
   * @param text - Free text.
   * @param partial - More text may follow (a stream in chunks): a pair at the
   *   very end is left for the caller to mask once it knows what follows.
   * @param before - The character that came right before `text` in its
   *   stream (`''` at the start), so a name at the start of `text` is known to
   *   be whole or not.
   */
  mask(text: string, partial = false, before = ''): string {
    if (this.#size === 0) return text;
    const previous = before === '' ? -1 : before.charCodeAt(before.length - 1);
    let out = '';
    let from = 0;
    let at = text.indexOf('=');
    while (at >= 0) {
      const start = at + 1;
      const length = this.#match(text, at, partial, previous);
      if (length > 0) {
        out += text.slice(from, start) + MASK;
        from = start + length;
        at = text.indexOf('=', from);
      } else {
        at = text.indexOf('=', start);
      }
    }
    return from === 0 ? text : out + text.slice(from);
  }

  /**
   * Length of the known value after the `=` at `at`, 0 when there is none.
   * `previous` is the code of the character before `text` (-1 for none).
   */
  #match(text: string, at: number, partial: boolean, previous: number): number {
    // Walk left over name characters, at most one more than the longest name.
    let begin = at;
    let ampersand = -1;
    while (begin > 0 && at - begin <= this.#longestName) {
      const code = text.charCodeAt(begin - 1);
      if (!isNameCode(code)) break;
      begin--;
      if (code === AMPERSAND && ampersand < 0) ampersand = begin;
    }
    const left = begin > 0 ? text.charCodeAt(begin - 1) : previous;
    if (!isNameCode(left)) {
      const length = this.#value(text, text.slice(begin, at), at + 1, partial);
      if (length > 0) return length;
    }
    // After a `&` (a query string), the name is what follows it.
    if (ampersand < 0 && begin === 0 && previous === AMPERSAND) ampersand = -2;
    if (ampersand === -1) return 0;
    const name = text.slice(ampersand === -2 ? 0 : ampersand + 1, at);
    return name === '' ? 0 : this.#value(text, name, at + 1, partial);
  }

  /** Length of the longest known value of `name` that starts at `start` as a whole value. */
  #value(text: string, name: string, start: number, partial: boolean): number {
    const entry = this.#names.get(name);
    if (entry === undefined) return 0;
    for (const length of entry.lengths) {
      const end = start + length;
      if (end > text.length || !entry.values.has(text.slice(start, end))) continue;
      const after = text.charAt(end);
      if (after === '' ? partial : isValueChar(after)) continue;
      return length;
    }
    return 0;
  }
}

/** Inserts `length` into `lengths` (distinct, longest first) unless it is there. */
function insertLength(lengths: number[], length: number): void {
  let low = 0;
  let high = lengths.length;
  while (low < high) {
    const mid = (low + high) >>> 1;
    const item = lengths[mid] as number;
    if (item === length) return;
    if (item > length) low = mid + 1;
    else high = mid;
  }
  lengths.splice(low, 0, length);
}

/** What {@link maskCookieData} found: the cookie names and values it masked. */
export class CookieFindings {
  readonly #pairs = new CookiePairSet();
  readonly #values = new Set<string>();

  /** Records a cookie; empty values and the mask itself are skipped. */
  add(name: string, value: string): void {
    if (value === '' || value === MASK || name === '') return;
    this.#pairs.add(name, value);
    this.#values.add(value);
  }

  get size(): number {
    return this.#values.size;
  }

  /**
   * Masks what was found in free text that quotes it: each `name=value` pair
   * (see {@link CookiePairSet.mask}), and each value where it is printed as a
   * `value` field (`value: '7'` as `util.inspect` prints it, for example in an
   * `AssertionError` diff, and `"value":"7"` as JSON does). The field form is
   * masked on any object, cookie or not: a `{ value: '7' }` beside a cookie
   * whose value is `7` is hidden too, which is the safe side. Other
   * occurrences, quoted or not, stay readable.
   */
  maskText(text: string): string {
    if (this.#values.size === 0 || text === '') return text;
    let out = this.#pairs.mask(text);
    if (!out.includes('value')) return out;
    for (const value of [...this.#values].sort((a, b) => b.length - a.length)) {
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

/**
 * Where one `Set-Cookie` value ends and the next begins when several are
 * joined in one string: a new line, or a comma followed by `name=` (as
 * `Headers.get('set-cookie')` joins them, `a=1; Path=/, b=2`). The comma in
 * `Expires=Wed, 21 Oct 2015 07:28:00 GMT` is not followed by `name=`, so it
 * stays inside its cookie.
 */
const SET_COOKIE_SEPARATOR = /(\r?\n|,(?=[ \t]*[!#$%&'*+\-.^_`|~0-9A-Za-z]+=))/;

/**
 * The value of a `Cookie` or `Set-Cookie` header with every cookie value
 * masked, names and attributes kept: `sid=***; theme=***` and
 * `sid=***; Path=/; HttpOnly`. Several `Set-Cookie` values may be joined by
 * new lines or by `, ` (as `Headers.get('set-cookie')` returns them). A
 * cookie without a name (`Cookie: 7`) becomes `***`. Header names are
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
 * maskCookieHeader('set-cookie', 'sid=7; Path=/, consent=true; Path=/');
 * // 'sid=***; Path=/, consent=***; Path=/'
 * ```
 *
 * @internal
 */
export function maskCookieHeader(name: string, value: string, found?: CookieFindings): string {
  const lower = name.toLowerCase();
  if (lower === 'set-cookie') {
    // split() with a capturing group keeps the separators at the odd indexes.
    return value
      .split(SET_COOKIE_SEPARATOR)
      .map((part, i) => {
        if (i % 2 === 1) return part;
        const semicolon = part.indexOf(';');
        const first = semicolon < 0 ? part : part.slice(0, semicolon);
        return maskPair(first, found) + (semicolon < 0 ? '' : part.slice(semicolon));
      })
      .join('');
  }
  if (lower === 'cookie') {
    return value
      .split(';')
      .map((pair) => maskPair(pair, found))
      .join(';');
  }
  return value;
}

/**
 * `name=value` with the value masked and the spacing kept; text without `=`
 * is a cookie without a name, so all of it but the spacing is masked. Linear:
 * no regular expression that could backtrack on long runs of spaces.
 */
function maskPair(pair: string, found: CookieFindings | undefined): string {
  const equals = pair.indexOf('=');
  if (equals < 0) {
    const trimmed = pair.trim();
    if (trimmed === '' || trimmed === MASK) return pair;
    const lead = pair.length - pair.trimStart().length;
    const trail = pair.length - pair.trimEnd().length;
    return pair.slice(0, lead) + MASK + pair.slice(pair.length - trail);
  }
  const value = pair.slice(equals + 1);
  found?.add(pair.slice(0, equals).trim(), value.trim());
  // Keep the spacing after the value (`a=1 ; b=2`) as it was.
  const trail = value.length - value.trimEnd().length;
  return `${pair.slice(0, equals)}=${MASK}${value.slice(value.length - trail)}`;
}

function isCookieHeaderName(key: unknown): key is string {
  if (typeof key !== 'string') return false;
  const lower = key.toLowerCase();
  return lower === 'cookie' || lower === 'set-cookie';
}

/**
 * A `cookie`/`set-cookie` header value masked: a string, or each string of a
 * list (`Set-Cookie` lines); anything else is walked like other data.
 */
function maskHeaderValue(
  key: string,
  item: unknown,
  found: CookieFindings | undefined,
  seen: WeakMap<object, unknown>,
): unknown {
  if (typeof item === 'string') return maskCookieHeader(key, item, found);
  if (Array.isArray(item) && !seen.has(item)) {
    const lines = item as unknown[];
    const masked = lines.map((line) =>
      typeof line === 'string' ? maskCookieHeader(key, line, found) : walk(line, found, seen),
    );
    const changed = masked.some((line, i) => line !== lines[i]);
    seen.set(item, changed ? masked : item);
    return changed ? masked : item;
  }
  return walk(item, found, seen);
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
 * becomes `***`, and the values of `cookie` and `set-cookie` headers are
 * masked with {@link maskCookieHeader}, wherever the headers are: properties
 * of plain objects and keys of `Map`s (any case), entries of `Headers`,
 * `[name, value]` tuples and Node.js raw header lists
 * (`['Cookie', 'sid=7', 'Host', 'x']`: a string after `cookie` or
 * `set-cookie` in any array). Walks arrays, plain objects and `Map`s; other
 * objects are kept, except cookie objects, which become plain copies, and
 * `Headers`, which become masked copies. An object met twice (or in a cycle)
 * maps to the same masked copy. Strings outside those places are not
 * touched: a JSON string of a cookie stays as it is (runner.md §7 lists the
 * limits). Returns `value` itself when nothing changed.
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
 * maskCookieData([['cookie', 'sid=7']]); // [['cookie', 'sid=***']]
 * ```
 *
 * @internal
 */
export function maskCookieData<T>(value: T, found?: CookieFindings): T {
  return walk(value, found, new WeakMap()) as T;
}

/**
 * `seen` maps each object already visited to its result (the masked copy, or
 * the object itself when nothing changed). A copy is recorded before its
 * children are walked, so a cycle ends at the copy and repeat visits return
 * it instead of the unmasked original.
 */
function walk(
  value: unknown,
  found: CookieFindings | undefined,
  seen: WeakMap<object, unknown>,
): unknown {
  if (typeof value !== 'object' || value === null) return value;
  if (seen.has(value)) return seen.get(value);
  if (Array.isArray(value)) {
    const items = value as unknown[];
    const out: unknown[] = [];
    seen.set(value, out);
    let changed = false;
    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      const key = items[i - 1];
      // A header value after its name: [name, value] tuples and raw header lists. Only a string
      // with `=` counts, so a list of header names (['cookie', 'accept']) stays readable.
      out[i] =
        isCookieHeaderName(key) && typeof item === 'string' && item.includes('=')
          ? maskCookieHeader(key, item, found)
          : walk(item, found, seen);
      if (out[i] !== item) changed = true;
    }
    return settle(value, out, changed, seen);
  }
  if (isCookieObject(value)) {
    found?.add(value.name, value.value);
    if (value.value === MASK) {
      seen.set(value, value);
      return value;
    }
    const copy: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) copy[key] = item;
    // Class instances keep their fields as own properties or getters; read the ones that matter.
    copy['name'] = value.name;
    copy['value'] = MASK;
    for (const field of COOKIE_FIELDS) {
      const item = (value as Record<string, unknown>)[field];
      if (!(field in copy) && item !== undefined) copy[field] = item;
    }
    seen.set(value, copy);
    return copy;
  }
  if (value instanceof Map) {
    const out = new Map<unknown, unknown>();
    seen.set(value, out);
    let changed = false;
    for (const [key, item] of value as Map<unknown, unknown>) {
      const clean = isCookieHeaderName(key)
        ? maskHeaderValue(key, item, found, seen)
        : walk(item, found, seen);
      if (clean !== item) changed = true;
      out.set(key, clean);
    }
    return settle(value, out, changed, seen);
  }
  if (typeof Headers === 'function' && value instanceof Headers) {
    // Iterating Headers yields each Set-Cookie on its own, so each is masked whole.
    const out = new Headers();
    let changed = false;
    for (const [key, item] of value) {
      const clean = isCookieHeaderName(key) ? maskCookieHeader(key, item, found) : item;
      if (clean !== item) changed = true;
      out.append(key, clean);
    }
    seen.set(value, changed ? out : value);
    return changed ? out : value;
  }
  const proto: unknown = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) {
    seen.set(value, value);
    return value;
  }
  const out = (proto === null ? Object.create(null) : {}) as Record<string, unknown>;
  seen.set(value, out);
  let changed = false;
  for (const [key, item] of Object.entries(value)) {
    const clean = isCookieHeaderName(key)
      ? maskHeaderValue(key, item, found, seen)
      : walk(item, found, seen);
    if (clean !== item) changed = true;
    out[key] = clean;
  }
  return settle(value, out, changed, seen);
}

/**
 * The result of a walked container: its copy when anything inside changed,
 * else the original, which then replaces the copy in `seen`. (A container in
 * a cycle always counts as changed: its children point at the copy.)
 */
function settle(
  value: object,
  copy: unknown,
  changed: boolean,
  seen: WeakMap<object, unknown>,
): unknown {
  if (changed) return copy;
  seen.set(value, value);
  return value;
}

/**
 * Makes `console.log` and `util.inspect` show `cookie` with its value as
 * `***`, by giving it a non-enumerable `util.inspect.custom` method. The
 * object is otherwise unchanged: code reads the real `value`, and
 * `JSON.stringify`, spreading and deep equality see the same fields as
 * before. Call it before freezing the object. Returns `cookie`.
 *
 * Only `util.inspect` of this very object is covered: the method is not
 * copied, so `JSON.stringify(cookie)`, a spread copy (`{ ...cookie }`) and
 * `structuredClone(cookie)` show the real value (runner.md §7, known limits).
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
