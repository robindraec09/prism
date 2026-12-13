import { describe, expect, it } from 'vitest';

import { formatJsonPath, getJsonPath, parseJsonPath } from './json-path.js';

describe('parseJsonPath', () => {
  it('parses dots, indexes, negative indexes and quoted keys', () => {
    expect(parseJsonPath('$')).toEqual([]);
    expect(parseJsonPath('')).toEqual([]);
    expect(parseJsonPath('$.items[0].id')).toEqual(['items', 0, 'id']);
    expect(parseJsonPath('items[-1]')).toEqual(['items', -1]);
    expect(parseJsonPath("$['content-type']")).toEqual(['content-type']);
    expect(parseJsonPath('$["a.b"][2]')).toEqual(['a.b', 2]);
    expect(parseJsonPath("$['it\\'s']")).toEqual(["it's"]);
    expect(parseJsonPath('$.a-b.$c._d')).toEqual(['a-b', '$c', '_d']);
    expect(parseJsonPath('[0].x')).toEqual([0, 'x']);
  });

  it('rejects malformed paths with a message that shows the syntax', () => {
    for (const [path, why] of [
      ['$.', 'expected a name after "." at character 2'],
      ['$.a[', 'expected an index or a quoted key after "[" at character 4'],
      ["$['a", 'unterminated quoted key at character 2'],
      ['$..a', 'expected a name after "." at character 2'],
      ['$.a[*]', 'expected an index or a quoted key'],
      ['$a', 'unexpected "a" at character 2'],
    ] as const) {
      expect(() => parseJsonPath(path)).toThrow(
        `Invalid JSON path ${JSON.stringify(path)}: ${why}`,
      );
    }
    expect(() => parseJsonPath('$.')).toThrow("for example '$.items[0].id'");
  });
});

describe('getJsonPath', () => {
  const body = {
    items: [
      { id: 'a', 'unit-price': 5 },
      { id: 'b', 'unit-price': 7 },
    ],
    total: null,
  };

  it('reads values, null included', () => {
    expect(getJsonPath(body, '$.items[1].id')).toEqual({ found: true, value: 'b' });
    expect(getJsonPath(body, "items[-1]['unit-price']")).toEqual({ found: true, value: 7 });
    expect(getJsonPath(body, '$.total')).toEqual({ found: true, value: null });
    expect(getJsonPath(body, '$')).toEqual({ found: true, value: body });
    expect(getJsonPath(body, ['items', 0, 'id'])).toEqual({ found: true, value: 'a' });
  });

  it('reports the deepest path that exists when a step is missing', () => {
    expect(getJsonPath(body, '$.items[5].id')).toEqual({ found: false, existing: '$.items' });
    expect(getJsonPath(body, '$.items[-3]')).toEqual({ found: false, existing: '$.items' });
    expect(getJsonPath(body, '$.total.x')).toEqual({ found: false, existing: '$.total' });
    expect(getJsonPath(body, '$.missing')).toEqual({ found: false, existing: '$' });
    // Keys only on objects, indexes only on arrays, own properties only.
    expect(getJsonPath(body, '$.items.length')).toEqual({ found: false, existing: '$.items' });
    expect(getJsonPath({ a: { 0: 'x' } }, '$.a[0]')).toEqual({ found: false, existing: '$.a' });
    expect(getJsonPath({}, '$.toString')).toEqual({ found: false, existing: '$' });
  });

  it('formats paths for messages', () => {
    expect(formatJsonPath([])).toBe('$');
    expect(formatJsonPath(['items', 0, 'unit-price', "it's"])).toBe(
      "$.items[0]['unit-price']['it\\'s']",
    );
  });
});
