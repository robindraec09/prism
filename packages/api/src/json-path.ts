import { PrismError } from '@prismtest/core';

/** One step of a parsed JSON path: an object key or an array index. */
export type JsonPathSegment = string | number;

/**
 * Where a JSON path led: the value when every step existed, otherwise the
 * deepest path that did exist.
 */
export type JsonPathResult =
  | { readonly found: true; readonly value: unknown }
  | { readonly found: false; readonly existing: string };

const NAME = /^[^.[\]\s'"]+/;

function invalidPath(path: string, why: string): PrismError {
  return new PrismError({
    code: 'invalid-request',
    message:
      `Invalid JSON path ${JSON.stringify(path)}: ${why}. ` +
      "Use dots and brackets, for example '$.items[0].id', 'items[-1]' or \"$['content-type']\".",
    retryable: false,
    details: { path },
  });
}

/**
 * Parses the JSON path subset Prism's assertions use: an optional `$` root,
 * `.name` steps, `[0]` array indexes (negative ones count from the end:
 * `[-1]` is the last item) and quoted keys for names with dots or other
 * special characters (`['content-type']`, `["a.b"]`, with `\'`, `\"` and
 * `\\` escapes). The first step may leave out the dot (`items[0].id`).
 * Filters, wildcards and recursive descent (`..`) are not supported.
 *
 * @param path - The path, for example `$.items[0].id`.
 * @returns The steps, for example `['items', 0, 'id']`; `[]` for `$` or `''`.
 * @throws PrismError `invalid-request` for a malformed path.
 *
 * @example
 * ```ts
 * import { parseJsonPath } from '@prismtest/api';
 *
 * parseJsonPath("$.items[-1]['unit-price']"); // ['items', -1, 'unit-price']
 * ```
 */
export function parseJsonPath(path: string): JsonPathSegment[] {
  if (typeof path !== 'string') {
    throw invalidPath(String(path), 'a path must be a string');
  }
  const out: JsonPathSegment[] = [];
  let i = 0;
  if (path.startsWith('$')) i = 1;
  let first = true;
  while (i < path.length) {
    const c = path.charAt(i);
    if (c === '.') {
      const name = NAME.exec(path.slice(i + 1))?.[0];
      if (name === undefined)
        throw invalidPath(path, `expected a name after "." at character ${i + 1}`);
      out.push(name);
      i += 1 + name.length;
    } else if (c === '[') {
      const rest = path.slice(i + 1);
      const index = /^(-?\d+)\]/.exec(rest);
      if (index?.[1] !== undefined) {
        out.push(Number(index[1]));
        i += 1 + index[0].length;
      } else if (rest.startsWith("'") || rest.startsWith('"')) {
        const quote = rest.charAt(0);
        let key = '';
        let j = 1;
        for (; j < rest.length; j++) {
          const ch = rest.charAt(j);
          if (ch === '\\' && j + 1 < rest.length) {
            key += rest.charAt(++j);
          } else if (ch === quote) {
            break;
          } else {
            key += ch;
          }
        }
        if (rest.charAt(j) !== quote || rest.charAt(j + 1) !== ']') {
          throw invalidPath(path, `unterminated quoted key at character ${i + 1}`);
        }
        out.push(key);
        i += 1 + j + 2;
      } else {
        throw invalidPath(
          path,
          `expected an index or a quoted key after "[" at character ${i + 1}`,
        );
      }
    } else if (first && !path.startsWith('$')) {
      const name = NAME.exec(path.slice(i))?.[0];
      if (name === undefined)
        throw invalidPath(path, `unexpected ${JSON.stringify(c)} at character ${i + 1}`);
      out.push(name);
      i += name.length;
    } else {
      throw invalidPath(path, `unexpected ${JSON.stringify(c)} at character ${i + 1}`);
    }
    first = false;
  }
  return out;
}

/**
 * Formats path steps the way assertion messages show them: `$`, `$.items[0]`,
 * `$['content-type']`.
 *
 * @param segments - Steps, as {@link parseJsonPath} returns them.
 * @returns The path text.
 *
 * @example
 * ```ts
 * import { formatJsonPath } from '@prismtest/api';
 *
 * formatJsonPath(['items', 0, 'unit-price']); // "$.items[0]['unit-price']"
 * ```
 */
export function formatJsonPath(segments: readonly JsonPathSegment[]): string {
  let out = '$';
  for (const s of segments) {
    if (typeof s === 'number') out += `[${s}]`;
    else if (/^[A-Za-z_$][\w$]*$/.test(s)) out += `.${s}`;
    else out += `['${s.replace(/\\/g, '\\\\').replace(/'/g, "\\'")}']`;
  }
  return out;
}

/**
 * Reads the value at a JSON path (see {@link parseJsonPath} for the syntax).
 * Indexes apply only to arrays and keys only to objects (own properties), so
 * `$.items.length` is not found.
 *
 * @param value - A parsed JSON value, for example `res.json()`.
 * @param path - The path, or steps from {@link parseJsonPath}.
 * @returns `{ found: true, value }`, or `{ found: false, existing }` with
 *   the deepest path that existed.
 * @throws PrismError `invalid-request` for a malformed path.
 *
 * @example
 * ```ts
 * import { getJsonPath } from '@prismtest/api';
 *
 * getJsonPath({ items: [{ id: 'a' }] }, '$.items[0].id'); // { found: true, value: 'a' }
 * getJsonPath({ items: [] }, '$.items[0].id'); // { found: false, existing: '$.items' }
 * ```
 */
export function getJsonPath(
  value: unknown,
  path: string | readonly JsonPathSegment[],
): JsonPathResult {
  const segments = typeof path === 'string' ? parseJsonPath(path) : path;
  let current: unknown = value;
  for (let i = 0; i < segments.length; i++) {
    const s = segments[i] as JsonPathSegment;
    if (typeof s === 'number') {
      if (!Array.isArray(current)) return notFound(segments, i);
      const index = s < 0 ? current.length + s : s;
      if (index < 0 || index >= current.length) return notFound(segments, i);
      current = current[index] as unknown;
    } else {
      if (
        typeof current !== 'object' ||
        current === null ||
        Array.isArray(current) ||
        !Object.prototype.hasOwnProperty.call(current, s)
      ) {
        return notFound(segments, i);
      }
      current = (current as Record<string, unknown>)[s];
    }
  }
  return { found: true, value: current };
}

function notFound(segments: readonly JsonPathSegment[], i: number): JsonPathResult {
  return { found: false, existing: formatJsonPath(segments.slice(0, i)) };
}
