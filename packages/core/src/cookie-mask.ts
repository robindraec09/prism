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

function isNameCode(code: number): boolean {
  return code >= 0 && code < 128 && NAME_TABLE[code] === 1;
}

/** Name characters that are not letters, digits or `_`: a name may start after one. */
function isNamePunctuation(code: number): boolean {
  return isNameCode(code) && code !== 95 && !isAlphanumeric(code);
}

function isAlphanumeric(code: number): boolean {
  return (code >= 48 && code <= 57) || (code >= 65 && code <= 90) || (code >= 97 && code <= 122);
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

  /** Whether {@link add} would add the pair: a valid name and value, not known yet. */
  accepts(name: string, value: string): boolean {
    if (value === '' || value === MASK || !isPairName(name)) return false;
    return this.#names.get(name)?.values.has(value) !== true;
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
   * The name is read from the run of name characters before `=`: the whole
   * run (`xsid=7` is not `sid=7`), or else the part after the last
   * punctuation in it (`?a=1&sid=7`, `` `sid=7` ``, `x.sid=7`, `#sid=7`: the
   * safe side, so `a.sid=7` is masked too). The value must not go on: it is
   * followed by the end, or by a character that cannot be part of a value,
   * or by punctuation (`sid=7.`, `sid=7/`, `` `sid=7` ``) and then one of
   * those (`sid=70` and `sid=7.5` are not `sid=7`). The longest matching
   * value wins.
   * Then masks JSON cookie objects of a known name, whatever their value
   * (see {@link maskJsonCookieValues}).
   *
   * @param text - Free text.
   * @param options - `partial`: more text may follow (a stream in chunks), so
   *   a value at the very end is left for the caller to mask once it knows
   *   what follows (a value followed by trailing punctuation at the end is
   *   masked at once). `before`: text that came right before `text` and was
   *   already emitted, read only to find names that start in it (`note sid=`
   *   then `7;`). `restart`: `text` starts a new piece of output, so a name
   *   may also begin exactly there, even after a name character in `before`.
   */
  mask(text: string, options: MaskOptions = {}): string {
    if (this.#size === 0) return text;
    const before = options.before ?? '';
    const partial = options.partial === true;
    const full = before + text;
    const offset = before.length;
    const boundary = options.restart === true && offset > 0 ? offset : -1;
    let out = '';
    let from = offset;
    // An `=` at the end of `before` may still have its value in `text`.
    let at = full.indexOf('=', Math.max(0, offset - 1));
    while (at >= 0) {
      const start = at + 1;
      const length = this.#match(full, at, partial, boundary);
      if (length > 0) {
        out += full.slice(from, start) + MASK;
        from = start + length;
        at = full.indexOf('=', from);
      } else {
        at = full.indexOf('=', start);
      }
    }
    const masked = from === offset ? text : out + full.slice(from);
    return maskJsonCookieValues(masked, (name) => this.#names.has(name));
  }

  /**
   * Length of the known value after the `=` at `at`, 0 when there is none.
   * `boundary` is where a new piece of output starts (-1 for none).
   */
  #match(text: string, at: number, partial: boolean, boundary: number): number {
    // Walk left over name characters, at most one more than the longest name.
    let begin = at;
    let cut = -1;
    while (begin > 0 && at - begin <= this.#longestName) {
      const code = text.charCodeAt(begin - 1);
      if (!isNameCode(code)) break;
      begin--;
      if (cut < 0 && isNamePunctuation(code)) cut = begin + 1;
    }
    if (begin === 0 || !isNameCode(text.charCodeAt(begin - 1))) {
      const length = this.#value(text, text.slice(begin, at), at + 1, partial);
      if (length > 0) return length;
    }
    for (const from of [cut, boundary]) {
      if (from <= begin || from >= at) continue;
      const length = this.#value(text, text.slice(from, at), at + 1, partial);
      if (length > 0) return length;
    }
    return 0;
  }

  /** Length of the longest known value of `name` that starts at `start` as a whole value. */
  #value(text: string, name: string, start: number, partial: boolean): number {
    const entry = this.#names.get(name);
    if (entry === undefined) return 0;
    for (const length of entry.lengths) {
      const end = start + length;
      if (end > text.length || !entry.values.has(text.slice(start, end))) continue;
      if (valueEndsAt(text, end, partial)) return length;
    }
    return 0;
  }
}

/**
 * What a {@link JsonFrame} expects next: a key (or the end of an object), the
 * `:` after a key, a value (or the end of an array), the rest of a number or
 * literal, or what follows a value (`,` or the end).
 */
type JsonExpect = 'key' | 'colon' | 'value' | 'bare' | 'after';

/** An object or array that {@link maskJsonCookieValues} is inside. */
interface JsonFrame {
  readonly array: boolean;
  expect: JsonExpect;
  /** The member's key, when it is `name` or `value`. */
  key: 'name' | 'value' | undefined;
  /** The string of the object's `name` member. */
  name: string | undefined;
  /** Where the strings of its `value` members are, as [start, end) without the quotes. */
  values: number[];
  /** The object whose `value` member this object is (a BiDi `{ type, value }`). */
  readonly owner: JsonFrame | undefined;
  /** Whether a value of this object was masked. */
  masked: boolean;
}

/** How far past a token that is not JSON a cookie object's `"value"` member is looked for. */
const VALUE_LOOKAHEAD = 256;

/** Deepest nesting {@link maskJsonCookieValues} follows; deeper text is not read as JSON. */
const MAX_JSON_DEPTH = 64;

/**
 * Masks the `value` of every JSON object in `text` whose `name` is a known
 * cookie name (P0-33): `{"name":"sid","value":"7"}`, compact or
 * pretty-printed, in either member order, becomes
 * `{"name":"sid","value":"***"}`, whatever the value; so does the string
 * `value` of a BiDi value object (`"value":{"type":"string","value":"7"}`).
 * Free text around the JSON is fine. Only string members count, with the
 * keys written exactly `"name"` and `"value"`. Costs one `includes` per
 * text, and a scan from the first `{` only when both keys occur.
 *
 * The text is not JSON as a whole, so the scan only follows what is shaped
 * like JSON: a `{` opens an object only when the next character that is not
 * white space is `"` or `}` (so `{ msg: 'say "hi' }` from `util.inspect` is
 * skipped), and inside one every token must be where JSON puts it (a key, a
 * `:`, a value, a `,`). On anything else, a raw line break in a string
 * included (JSON never has one), the scan drops the objects it is in and
 * starts again right after the last string it read, or after the character
 * it stopped at, looking for the next `{`. So a stray quote cannot swallow
 * a later object; when it drops objects one of which has a known `name` and no masked
 * value yet, it first masks a `"value": "…"` member within the next 256 characters (a
 * JSONC comment before it, for example). `NaN`, `Infinity`, the no-break space and a
 * BOM are accepted. It follows at most 64 levels of nesting.
 *
 * @internal
 */
export function maskJsonCookieValues(text: string, isName: (name: string) => boolean): string {
  if (!text.includes('"value"') || !text.includes('"name"')) return text;
  const spans: number[] = [];
  const stack: JsonFrame[] = [];
  const settle = (f: JsonFrame): void => {
    if (f.name === undefined || f.values.length === 0 || !isName(f.name)) return;
    // One push per index: spreading 100,000 members would overflow the call stack.
    for (const index of f.values) spans.push(index);
    f.masked = true;
    f.values = [];
  };
  /** Whether the `{` at `at` starts a JSON object: `"` or `}` follows, after white space. */
  const opensObject = (at: number): boolean => {
    let k = at + 1;
    while (k < text.length && isJsonSpace(text.charCodeAt(k))) k++;
    const next = text.charCodeAt(k);
    return next === 34 || next === 125;
  };
  /** Opens an object or array at `at` in `parent`, or returns `false` (too deep, or not JSON). */
  const open = (at: number, parent: JsonFrame | undefined): boolean => {
    const array = text.charCodeAt(at) === 91;
    if (stack.length >= MAX_JSON_DEPTH || (!array && !opensObject(at))) return false;
    if (parent !== undefined) parent.expect = 'after';
    const owner = !array && parent?.key === 'value' && !parent.array ? parent : undefined;
    stack.push({
      array,
      expect: array ? 'value' : 'key',
      key: undefined,
      name: undefined,
      values: [],
      owner,
      masked: false,
    });
    return true;
  };
  /**
   * When an object the scan is in (the innermost first, or the object a BiDi value object
   * belongs to) has a known `name` and no masked value yet, masks the string of every
   * `"value": "…"` that starts within {@link VALUE_LOOKAHEAD} characters of `at`: the scan
   * cannot tell one in a comment from the real member, so it masks both (the safe side). A
   * BiDi `"value": {` is passed over and its own `"value"` masked. Bounded: the window is fixed, the
   * stack is at most {@link MAX_JSON_DEPTH} deep, and the scan stops at the first string
   * that does not end, so a run of failures stays linear. It ignores object boundaries: a
   * `"value"` of a later object in the window is masked too (the safe side).
   */
  const maskValueAhead = (at: number): void => {
    let cookie: JsonFrame | undefined;
    for (let d = stack.length - 1; d >= 0 && cookie === undefined; d--) {
      const f = stack[d] as JsonFrame;
      if (f.array) continue;
      const c = f.owner ?? f;
      if (!c.masked && c.name !== undefined && isName(c.name)) cookie = c;
    }
    if (cookie === undefined) return;
    const window = text.slice(at, at + VALUE_LOOKAHEAD);
    // End of the last string masked: a match inside it is not a member of its own.
    let after = at;
    for (let key = window.indexOf('"value"'); key >= 0; key = window.indexOf('"value"', key + 1)) {
      if (at + key < after) continue;
      let k = at + key + 7;
      while (k < text.length && isJsonSpace(text.charCodeAt(k))) k++;
      if (text.charCodeAt(k) !== 58 /* : */) continue;
      k++;
      while (k < text.length && isJsonSpace(text.charCodeAt(k))) k++;
      if (text.charCodeAt(k) !== 34) continue;
      const end = jsonStringEnd(text, k + 1);
      if (end < 0) return; // A string that does not end: nothing after it is a member.
      after = end + 1;
      if (text.slice(k + 1, end) === MASK) continue;
      // Every match: the scan cannot tell a comment from the real member, so mask both.
      spans.push(k + 1, end);
      cookie.masked = true;
    }
  };
  // Where the last string read started (or the `{` of the outermost object, before any):
  // a scan that goes wrong starts again right after it.
  let lastString = -1;
  let i = text.indexOf('{');
  while (i >= 0 && i < text.length) {
    const top = stack[stack.length - 1];
    if (top === undefined) {
      // Outside any object only a `{` that opens a JSON object matters.
      if (text.charCodeAt(i) !== 123) i = text.indexOf('{', i);
      if (i < 0) break;
      if (open(i, undefined)) lastString = i;
      i++;
      continue;
    }
    const code = text.charCodeAt(i);
    let ok = true;
    if (isJsonSpace(code)) {
      if (top.expect === 'bare') top.expect = 'after';
    } else if (code === 34 /* " */) {
      const end = jsonStringEnd(text, i + 1);
      if (end === -2) break; // The text ends inside a string.
      lastString = i;
      if (end < 0 || (top.expect !== 'key' && top.expect !== 'value')) {
        ok = false;
      } else if (top.expect === 'key') {
        const content = text.slice(i + 1, end);
        top.key = content === 'name' || content === 'value' ? content : undefined;
        top.expect = 'colon';
        i = end;
      } else {
        if (!top.array && top.key !== undefined) {
          const content = text.slice(i + 1, end);
          if (top.key === 'name') {
            top.name = content;
            settle(top);
          } else {
            const cookie = top.owner ?? top;
            if (content !== MASK) cookie.values.push(i + 1, end);
            settle(cookie);
          }
        }
        top.expect = 'after';
        i = end;
      }
    } else if (code === 58 /* : */) {
      ok = top.expect === 'colon';
      top.expect = 'value';
    } else if (code === 44 /* , */) {
      ok = top.expect === 'after' || top.expect === 'bare';
      top.expect = top.array ? 'value' : 'key';
      top.key = undefined;
    } else if (code === 125 /* } */ || code === 93 /* ] */) {
      const array = code === 93;
      ok =
        top.array === array &&
        (top.expect === 'after' ||
          top.expect === 'bare' ||
          (array ? top.expect === 'value' : top.expect === 'key'));
      if (ok) stack.pop();
    } else if (code === 123 /* { */ || code === 91 /* [ */) {
      ok = top.expect === 'value' && open(i, top);
    } else if (isJsonBare(code)) {
      ok = top.expect === 'value' || top.expect === 'bare';
      top.expect = 'bare';
    } else {
      ok = false;
    }
    if (!ok) {
      // A cookie object of a known name whose value comes after something that is not JSON
      // (a JSONC comment, an odd character): mask the "value" member just ahead.
      maskValueAhead(i);
      // Not JSON after all: forget these objects and look again after the last string read.
      // lastString is at or after the `{` this attempt began with, so the scan moves on.
      stack.length = 0;
      i = lastString + 1;
      continue;
    }
    i++;
  }
  if (spans.length === 0) return text;
  const order: number[] = [];
  for (let k = 0; k < spans.length; k += 2) order.push(k);
  order.sort((a, b) => (spans[a] as number) - (spans[b] as number));
  let out = '';
  let from = 0;
  for (const k of order) {
    const begin = spans[k] as number;
    if (begin < from) continue; // Inside a value already masked (a rescan).
    out += text.slice(from, begin) + MASK;
    from = spans[k + 1] as number;
  }
  return out + text.slice(from);
}

/** JSON white space (space, tab, line feed, carriage return), the no-break space and a BOM. */
function isJsonSpace(code: number): boolean {
  // Plus the no-break space and the byte order mark, which pasted or generated text has.
  return (
    code === 32 || code === 9 || code === 10 || code === 13 || code === 0xa0 || code === 0xfeff
  );
}

/** A character of a JSON number or of `true`, `false`, `null`, `NaN`, `Infinity`. */
function isJsonBare(code: number): boolean {
  return (
    (code >= 48 && code <= 57) ||
    code === 45 ||
    code === 43 ||
    code === 46 ||
    (code >= 97 && code <= 122) ||
    code === 69 ||
    // NaN and Infinity, which JavaScript prints where JSON would have null.
    code === 73 ||
    code === 78
  );
}

/**
 * Index of the `"` that closes the JSON string whose content starts at
 * `start`; -1 when a line break comes first (not JSON), -2 when the text
 * ends first.
 */
function jsonStringEnd(text: string, start: number): number {
  for (let i = start; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code === 34) return i;
    if (code === 92 /* \\ */) i++;
    else if (code === 10 || code === 13) return -1;
  }
  return -2;
}

/** Options of {@link CookiePairSet.mask}. */
export interface MaskOptions {
  readonly partial?: boolean;
  readonly before?: string;
  readonly restart?: boolean;
}

/**
 * Whether a value ends at `end`: the text ends there (and is not `partial`),
 * the next character cannot be part of a value, or a run of punctuation
 * follows (any value character but a letter or a digit: `sid=7.`, `sid=7/`,
 * `` `sid=7` ``, `|sid=7|`) and then the end or such a character. `sid=7.5`
 * and `sid=7%20` go on.
 */
function valueEndsAt(text: string, end: number, partial: boolean): boolean {
  if (end === text.length) return !partial;
  if (!isValueChar(text.charAt(end))) return true;
  let i = end;
  while (i < text.length && isTrailing(text.charCodeAt(i))) i++;
  if (i === end) return false;
  // Punctuation up to the end of a partial chunk: masked now, the safe side.
  return i === text.length || !isValueChar(text.charAt(i));
}

/** A value character that is not a letter or a digit. */
function isTrailing(code: number): boolean {
  return code < 128 && VALUE_TABLE[code] === 1 && !isAlphanumeric(code);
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
   * `AssertionError` diff, in any of its quotes and escaped as it escapes, and
   * `"value":"7"` as JSON does). The field form is
   * masked on any object, cookie or not: a `{ value: '7' }` beside a cookie
   * whose value is `7` is hidden too, which is the safe side. Other
   * occurrences, quoted or not, stay readable.
   */
  maskText(text: string): string {
    if (this.#values.size === 0 || text === '') return text;
    let out = this.#pairs.mask(text);
    if (!out.includes('value')) return out;
    for (const value of [...this.#values].sort((a, b) => b.length - a.length)) {
      for (const quoted of quotedForms(value)) {
        const masked = `${quoted.charAt(0)}${MASK}${quoted.charAt(quoted.length - 1)}`;
        for (const prefix of VALUE_FIELD_PREFIXES) {
          const needle = prefix + quoted;
          if (out.includes(needle)) out = out.split(needle).join(prefix + masked);
        }
      }
    }
    return out;
  }
}

/** How `util.inspect` and `JSON.stringify` start a `value` field. */
const VALUE_FIELD_PREFIXES = ['value: ', '"value":', '"value": '];

/**
 * The ways a value is printed in quotes: as is between `'`, `"` and `` ` ``,
 * as `util.inspect` prints it (it picks the quote and escapes `\`, quotes and
 * control characters: `'a\\b'`), and as JSON.
 */
function quotedForms(value: string): Set<string> {
  return new Set([
    `'${value}'`,
    `"${value}"`,
    `\`${value}\``,
    inspect(value),
    JSON.stringify(value),
  ]);
}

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

const COOKIE_FIELDS = [
  'domain',
  'path',
  'url',
  'hostOnly',
  'expires',
  'secure',
  'httpOnly',
  'sameSite',
];

interface CookieLike {
  name: string;
  value: string | { value: string };
}

/**
 * Whether `value` is a cookie object: a string `name`, a `value` that is a
 * string or a BiDi `{ type, value }` with a string `value`, plus at least one
 * cookie field (`domain`, `path`, `url`, `hostOnly`, `expires`, `secure`,
 * `httpOnly`, `sameSite`). `SessionCookie`s, CDP cookies (also the
 * `setCookies` form with only a `url`), BiDi cookies and `@prismtest/api`'s
 * jar cookies all qualify; a `{ name, value }` form field does not.
 */
function isCookieObject(value: object): value is CookieLike {
  const v = value as { name?: unknown; value?: unknown };
  const inner = v.value;
  return (
    typeof v.name === 'string' &&
    (typeof inner === 'string' ||
      (typeof inner === 'object' &&
        inner !== null &&
        typeof (inner as { value?: unknown }).value === 'string')) &&
    COOKIE_FIELDS.some((field) => field in value)
  );
}

function cookieValue(cookie: CookieLike): string {
  return typeof cookie.value === 'string' ? cookie.value : cookie.value.value;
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
    // A [name, value] tuple or a raw header list: even length, a string at every even index.
    const headerList =
      items.length % 2 === 0 && items.every((item, i) => i % 2 === 1 || typeof item === 'string');
    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      const key = items[i - 1];
      // A header value after its name. In a header list every value after a cookie header name
      // is masked, `=` or not (['cookie', '7']); elsewhere a string with `=`, or a list of
      // Set-Cookie lines. The safe side: ['cookie', 'accept'] shows as ['cookie', '***'].
      const isValue =
        isCookieHeaderName(key) &&
        ((headerList && i % 2 === 1) ||
          Array.isArray(item) ||
          (typeof item === 'string' && item.includes('=')));
      out[i] = isValue ? maskHeaderValue(key, item, found, seen) : walk(item, found, seen);
      if (out[i] !== item) changed = true;
    }
    return settle(value, out, changed, seen);
  }
  if (isCookieObject(value)) {
    const raw = cookieValue(value);
    found?.add(value.name, raw);
    if (raw === MASK) {
      seen.set(value, value);
      return value;
    }
    const copy: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) copy[key] = item;
    // Class instances keep their fields as own properties or getters; read the ones that matter.
    copy['name'] = value.name;
    // A BiDi network.Cookie keeps its value as { type: 'string' | 'base64', value }.
    copy['value'] = typeof value.value === 'string' ? MASK : { ...value.value, value: MASK };
    for (const field of COOKIE_FIELDS) {
      const item = (value as unknown as Record<string, unknown>)[field];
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
