import assert from 'node:assert';
import { inspect } from 'node:util';

import { describe, expect, it } from 'vitest';

import {
  CookieFindings,
  CookiePairSet,
  hideCookieValueInInspect,
  maskCookieData,
  maskCookieHeader,
  maskJsonCookieValues,
} from './cookie-mask.js';
import { doublingRatio } from './growth.test-helper.js';
import { serializeError } from './runner/serialize.js';

/**
 * Time limit of a test that measures growth with {@link doublingRatio}: it times dozens of
 * runs, and CI's coverage run is several times slower than a plain run. It is not the check;
 * the ratio is.
 */
const GROWTH_TIMEOUT = 30_000;

/**
 * {@link doublingRatio} options for a linear check: under 3 passes (linear is about 2,
 * quadratic about 4). It takes 3 rounds, and up to 10 when a busy runner has not yet given
 * both sizes a fast run.
 */
const LINEAR = { attempts: 10, below: 3 } as const;

/** `build`, remembered per size, so a growth check times the work and not the input. */
function sized<T>(build: (size: number) => T): (size: number) => T {
  const made = new Map<number, T>();
  return (size) => {
    let value = made.get(size);
    if (value === undefined) made.set(size, (value = build(size)));
    return value;
  };
}

function pairSet(...pairs: [string, string][]): CookiePairSet {
  const set = new CookiePairSet();
  for (const [name, value] of pairs) set.add(name, value);
  return set;
}

describe('CookiePairSet.mask', () => {
  const pairs = pairSet(['sid', '7'], ['consent', 'true'], ['tk', 'a1b']);

  it('masks a known name=value pair whatever the length of the value', () => {
    expect(pairs.mask('cookie: sid=7; consent=true; tk=a1b')).toBe(
      'cookie: sid=***; consent=***; tk=***',
    );
    expect(pairs.mask("'sid=7' (sid=7) ?sid=7&x=1 sid=7")).toBe(
      "'sid=***' (sid=***) ?sid=***&x=1 sid=***",
    );
  });

  it('leaves the bare value, other values and longer names alone', () => {
    const text = 'expected true, got 7; sid=70 sid=7.5 xsid=7 consent=truer consent=false tk:a1b';
    expect(pairs.mask(text)).toBe(text);
    expect(pairs.mask('sid=a=7 a==sid=7 ==7')).toBe('sid=a=7 a==sid=***' + ' ==7');
  });

  it('prefers the longest value of a name', () => {
    expect(pairSet(['sid', '7'], ['sid', '70']).mask('sid=70 and sid=7')).toBe(
      'sid=*** and sid=***',
    );
    // The longer value does not fit at the end; the shorter one still matches.
    expect(pairSet(['sid', '7'], ['sid', '7;x']).mask('a sid=7;')).toBe('a sid=***;');
  });

  it('reads the name after a & in a query string', () => {
    expect(pairs.mask('/p?a=1&sid=7&b=2 x&sid=7')).toBe('/p?a=1&sid=***&b=2 x&sid=***');
    expect(pairs.mask('/p?a=1&xsid=7')).toBe('/p?a=1&xsid=7');
  });

  it('masks a value followed by trailing punctuation', () => {
    for (const [text, masked] of [
      ['Expected cookie sid=7.', 'Expected cookie sid=***.'],
      ['sid=7.\n', 'sid=***.\n'],
      ['sid=7/', 'sid=***/'],
      ['sid=7=', 'sid=***='],
      ['go to /p?sid=7?', 'go to /p?sid=***?'],
      ['sid=7: ok, sid=7!) sid=7..."', 'sid=***: ok, sid=***!) sid=***..."'],
      ['`sid=7` |sid=7| sid=7_', '`sid=***` |sid=***| sid=***_'],
    ]) {
      expect(pairs.mask(text as string)).toBe(masked);
    }
    // Punctuation inside a longer value is part of it.
    for (const text of ['sid=7.5', 'sid=7/x', 'sid=7=a', 'sid=7.:x', 'sid=7%20', 'sid=7-b']) {
      expect(pairs.mask(text)).toBe(text);
    }
  });

  it('reads the name after punctuation that is also a name character', () => {
    for (const p of ['`', '|', '#', '*', '-', '+', '!', '~', '^', '.', '$', '%']) {
      expect(pairs.mask(`${p}sid=7${p === '.' ? ';' : p}`), p).toMatch(/^.sid=\*\*\*/);
    }
    expect(pairs.mask('x.sid=7 a.b-sid=7')).toBe('x.sid=*** a.b-sid=***');
    // Letters, digits and `_` before the name still make it a longer name.
    expect(pairs.mask('xsid=7 1sid=7 _sid=7')).toBe('xsid=7 1sid=7 _sid=7');
  });

  it('reads the text emitted before, and a restart after a flush', () => {
    expect(pairs.mask('sid=7;', { before: 'x' })).toBe('sid=7;');
    expect(pairs.mask('sid=7;', { before: ' ' })).toBe('sid=***;');
    expect(pairs.mask('sid=7;', { before: 'a=1&' })).toBe('sid=***;');
    // A pair cut after its `=`: the name is in the text before.
    expect(pairs.mask('7; x', { before: 'note sid=' })).toBe('***; x');
    expect(pairs.mask('=7; x', { before: 'note sid' })).toBe('=***; x');
    // A new piece of output: a name may start right there.
    expect(pairs.mask('sid=7;', { before: 'x', restart: true })).toBe('sid=***;');
  });

  it('leaves a value at the very end of a partial chunk for later', () => {
    expect(pairs.mask('a sid=7', { partial: true })).toBe('a sid=7');
    expect(pairs.mask('a sid=7;', { partial: true })).toBe('a sid=***;');
    // Trailing punctuation at the end: masked now (it may go on as sid=7.5: the safe side).
    expect(pairs.mask('a sid=7.', { partial: true })).toBe('a sid=***.');
  });

  it("accepts only names it can find in text: token characters without '", () => {
    const set = new CookiePairSet();
    expect(set.add("it's", '7')).toBe(false);
    expect(set.add('bad name', '7')).toBe(false);
    expect(set.add('', '7')).toBe(false);
    expect(set.add('sid', '')).toBe(false);
    expect(set.add('sid', '***')).toBe(false);
    expect(set.add('sid', '7')).toBe(true);
    expect(set.add('sid', '7')).toBe(false);
    expect(set.size).toBe(1);
    expect(set.longestPair).toBe('sid=7'.length);
  });

  it(
    'adds 10,000 values of one name, and masks 1 MB with 10,000 names, in linear time',
    () => {
      // Before P0-25e's review fixes: about 2 s to add, and about 10 s to mask (each name
      // searched through the whole text: names x text). Now both take a few milliseconds.
      // Both are checked by how they grow (P0-34, P0-37): fixed bounds failed when a shared
      // CI runner stalled. Linear is about 2x per doubling, the old code about 4x.
      const addValues = (n: number): CookiePairSet => {
        const set = new CookiePairSet();
        for (let i = 0; i < n; i++) set.add('sid', `v${i}`);
        return set;
      };
      // The growth checks come first, so slow code fails there before the full-size runs.
      expect(doublingRatio(addValues, 5_000, LINEAR)).toBeLessThan(LINEAR.below);
      expect(addValues(10_000).mask('sid=v9999; sid=v10000')).toBe('sid=***; sid=v10000');

      // n names and 2n log lines of 50-odd characters: 10,000 names make 1 MB. Names and
      // text grow together, so masking that costs names x text grows about 4x.
      const logs = sized((n) => {
        const names = pairSet(
          ...Array.from({ length: n }, (_, i): [string, string] => [`c${i}`, `v${i}`]),
        );
        const line = (i: number) => `[vu ${i}] GET /orders/${i} 200, cookie c${i % n}=v${i % n}\n`;
        return { names, text: Array.from({ length: 2 * n }, (_, i) => line(i)).join('') };
      });
      const maskLogs = (n: number): void => {
        const { names, text } = logs(n);
        if (names.mask(text).includes('=v')) throw new Error(`unmasked at ${n}`);
      };
      expect(doublingRatio(maskLogs, 500, LINEAR)).toBeLessThan(LINEAR.below);
      const { names, text } = logs(10_000);
      expect(text.length).toBeGreaterThan(1_000_000);
      expect(names.mask(text)).not.toMatch(/=v\d/);
    },
    GROWTH_TIMEOUT,
  );
});

describe('cookies printed as JSON text (P0-33)', () => {
  const pairs = pairSet(['sid', '7'], ['consent', 'true']);
  const known = (name: string): boolean => name === 'sid' || name === 'consent';

  it('masks the value of a compact JSON cookie object whose name is a known cookie name', () => {
    expect(pairs.mask('got {"name":"sid","value":"7"} back')).toBe(
      'got {"name":"sid","value":"***"} back',
    );
    // Any value of a known name: one past the cap, or set after the pair was registered.
    expect(pairs.mask('{"name":"sid","value":"8","domain":"localhost","path":"/"}')).toBe(
      '{"name":"sid","value":"***","domain":"localhost","path":"/"}',
    );
    // Either member order, and a CDP cookie list as JSON.stringify prints it.
    expect(pairs.mask('{"value":"7","name":"sid"}')).toBe('{"value":"***","name":"sid"}');
    const list = JSON.stringify([
      { name: 'sid', value: '7', httpOnly: true },
      { name: 'consent', value: 'true' },
    ]);
    expect(pairs.mask(list)).toBe(
      '[{"name":"sid","value":"***","httpOnly":true},{"name":"consent","value":"***"}]',
    );
  });

  it('masks pretty-printed JSON, and the string of a BiDi value object', () => {
    const pretty = JSON.stringify(
      { cookies: [{ name: 'sid', value: '7', domain: 'localhost' }], note: 'value' },
      null,
      2,
    );
    expect(pairs.mask(pretty)).toBe(pretty.replace('"value": "7"', '"value": "***"'));
    expect(pairs.mask(`{\n\t"name" : "sid" ,\r\n\t"value" :\t"7"\n}`)).toBe(
      `{\n\t"name" : "sid" ,\r\n\t"value" :\t"***"\n}`,
    );
    const bidi = JSON.stringify({ name: 'sid', value: { type: 'string', value: '7' } }, null, 2);
    expect(pairs.mask(bidi)).not.toContain('"7"');
    expect(pairs.mask(bidi)).toContain('"type": "string"');
  });

  it('masks values with escapes whole, and leaves other objects, keys and members alone', () => {
    expect(pairs.mask(JSON.stringify({ name: 'sid', value: 'a"b\\c' }))).toBe(
      '{"name":"sid","value":"***"}',
    );
    const others = [
      // Not a known cookie name.
      '{"name":"theme","value":"dark"}',
      // `name` is a key of a nested object, or a value under another key.
      '{"user":{"name":"sid"},"value":"7"}',
      '{"label":"name","value":"7","title":"sid"}',
      // A value that is not a string; a name in an array.
      '{"name":"sid","value":7}',
      '["name","sid","value","7"]',
      // Keys must be written exactly.
      '{"Name":"sid","Value":"7"}',
    ];
    for (const text of others) expect(pairs.mask(text)).toBe(text);
    expect(pairs.mask('{"name":"sid","value":"***"}')).toBe('{"name":"sid","value":"***"}');
  });

  it('reads JSON inside free text: quotes and braces in prose, and broken JSON, do not hide it', () => {
    expect(pairs.mask('he said "hi, then {"name":"sid","value":"7"}')).toBe(
      'he said "hi, then {"name":"sid","value":"***"}',
    );
    // A string that runs into a line break was not JSON: the scan starts over after it.
    expect(pairs.mask('fn() { "open\n{"name":"sid","value":"7"}')).toBe(
      'fn() { "open\n{"name":"sid","value":"***"}',
    );
    expect(pairs.mask('} ] {"name":"sid","value":"7"} } {"name":"sid","value":"8"}')).toBe(
      '} ] {"name":"sid","value":"***"} } {"name":"sid","value":"***"}',
    );
    // An object cut off at the end of the text still has its value masked once both are seen.
    expect(pairs.mask('{"name":"sid","value":"7","dom')).toBe('{"name":"sid","value":"***","dom');
    // util.inspect's form is not JSON: still a documented limit (runner.md §7).
    expect(pairs.mask("{ name: 'sid', value: '7' }")).toBe("{ name: 'sid', value: '7' }");
  });

  it('is not thrown off by a stray quote in an earlier brace on the same line (review of #87)', () => {
    // What console.log({ msg: 'say "hi' }, JSON.stringify(cookie)) prints.
    expect(pairs.mask(`{ msg: 'say "hi' } {"name":"sid","value":"7"}`)).toBe(
      `{ msg: 'say "hi' } {"name":"sid","value":"***"}`,
    );
    expect(pairs.mask('log {a "b} {"name":"sid","value":"7"}')).toBe(
      'log {a "b} {"name":"sid","value":"***"}',
    );
    // Shaped like JSON at first, then not: the scan starts again after the last string it read.
    expect(pairs.mask('{"msg": say "hi} {"name":"sid","value":"7"}')).toBe(
      '{"msg": say "hi} {"name":"sid","value":"***"}',
    );
    expect(pairs.mask('{"a" x {"name":"sid","value":"7"}')).toBe(
      '{"a" x {"name":"sid","value":"***"}',
    );
    // Real JSON with numbers, literals, arrays and escaped quotes is followed.
    const json = JSON.stringify({ msg: 'say "hi', n: -1.5e3, ok: true, x: null, list: [1, {}] });
    expect(pairs.mask(`${json} {"name":"sid","value":"7"}`)).toBe(
      `${json} {"name":"sid","value":"***"}`,
    );
    expect(pairs.mask(JSON.stringify({ a: [1, null, { name: 'sid', value: '7' }] }))).toBe(
      '{"a":[1,null,{"name":"sid","value":"***"}]}',
    );
  });

  it('follows exactly 64 levels of nesting: members of an object around deeper text are not read', () => {
    // The cookie's own object is level 1, its `deep` member adds `levels` more. Up to 64 in
    // all the scan reads past the nesting to the cookie's value; at 65 it drops the objects
    // (and starts again inside them), so a value after the deep member is not read, unless
    // the look-ahead reaches it: the padding puts it more than 256 characters on. Without the
    // cap both would be masked: this pins the cap, not just the time.
    const pad = 'x'.repeat(300);
    const around = (levels: number) =>
      `{"name":"sid","deep":${'{"a":'.repeat(levels)}1${'}'.repeat(levels)},"pad":"${pad}","value":"7"}`;
    expect(pairs.mask(around(63))).toBe(around(63).replace('"7"', '"***"'));
    expect(pairs.mask(around(64))).toBe(around(64));
    // A cookie that is itself deeper than the cap is still found: the scan restarts inside.
    const inside = (levels: number) =>
      '{"a":'.repeat(levels) + '{"name":"sid","value":"7"}' + '}'.repeat(levels);
    expect(pairs.mask(`${inside(70)} {"name":"sid","value":"8"}`)).not.toMatch(/"value":"[78]"/);
  });

  // Brace-heavy text: before the cap and the check of what follows a brace, about 140 MB and
  // 0.5 s for 1 MB. Each unit, and how many make the smaller of the two timed sizes.
  it.each([
    ['{', 10_000],
    ['{"a":', 4_000],
    ['{"', 3_000],
    // Every object fails after a known name, so each looks ahead for its value (bounded).
    ['{"name":"sid",#', 800],
  ])(
    'stays linear on brace-heavy text: %j (this checks time only; the cap is pinned above)',
    (unit, size) => {
      // Checked by how the time grows (P0-37): a 1,000 ms bound on 1 MB failed at 1,005 ms
      // and 1,027 ms on CI's coverage run, where it takes about 1 s. Linear is about 2x per
      // doubling; a look-ahead or brace check that scans to the end of the text, about 4x.
      const marks = '"name" "value" ';
      const text = sized((n) => marks + unit.repeat(n));
      const scan = (n: number): void => {
        if (maskJsonCookieValues(text(n), known) !== text(n)) throw new Error(`changed at ${n}`);
      };
      expect(doublingRatio(scan, size, LINEAR)).toBeLessThan(LINEAR.below);
      // About 1 MB still comes back unchanged (not timed).
      const large = marks + unit.repeat(Math.ceil(1_000_000 / unit.length));
      expect(maskJsonCookieValues(large, known)).toBe(large);
    },
    GROWTH_TIMEOUT,
  );

  it('masks an object with 100,000 value members before its name (no call-stack overflow)', () => {
    const text = `{${'"value":"v",'.repeat(100_000)}"name":"sid"}`;
    const masked = maskJsonCookieValues(text, known);
    expect(masked).toBe(`{${'"value":"***",'.repeat(100_000)}"name":"sid"}`);
  });

  it('masks the value after a JSONC comment, NaN, Infinity or a no-break space (re-review of #87)', () => {
    const cases: [string, string][] = [
      ['{\n  "name": "sid", // session\n  "value": "7"\n}', '"value": "***"'],
      ['{"name":"sid", /* c */ "value":"7"}', '"value":"***"'],
      ['{"name":"sid","expires":Infinity,"value":"7"}', '"value":"***"'],
      ['{"name":"sid","expires":-Infinity,"size":NaN,"value":"7"}', '"value":"***"'],
      ['{"name":"sid",\u00a0"value":"7"}', '"value":"***"'],
      ['\ufeff{"name":"sid","value":"7"}', '"value":"***"'],
    ];
    for (const [text, masked] of cases) {
      expect(pairs.mask(text)).toContain(masked);
      expect(pairs.mask(text)).not.toContain('"7"');
    }
    // The look-ahead after a token that is not JSON is bounded (256 characters) and needs a
    // known name read first; an unknown name keeps its value.
    const far = `{"name":"sid", // ${'x'.repeat(300)}\n "value":"7"}`;
    expect(pairs.mask(far)).toBe(far);
    expect(pairs.mask('{"name":"theme", // c\n "value":"7"}')).toBe(
      '{"name":"theme", // c\n "value":"7"}',
    );
  });

  it('looks past other "value" matches, and into nested members, after a token that is not JSON', () => {
    const cases: [string, string][] = [
      // A comment that mentions the key before the real member.
      ['{"name":"sid", // "value": none yet\n "value":"7"}', '"value":"***"'],
      ['{"name":"sid" /* "value": 1 */, "value":"7"}', '"value":"***"'],
      // The BiDi form after a comment: the outer "value" is followed by `{`.
      [
        '{"name":"sid", // c\n "value":{"type":"string","value":"7"}}',
        '"value":{"type":"string","value":"***"}',
      ],
      // A duplicate key already masked before the real value.
      ['{"name":"sid", # "value":"***", "value":"7"}', '"value":"***", "value":"***"'],
      // The token that is not JSON is inside a nested member object of the cookie.
      ['{"name":"sid","attrs":{"a":1 // c\n},"value":"7"}', '"value":"***"'],
    ];
    for (const [text, masked] of cases) {
      expect(pairs.mask(text)).toContain(masked);
      expect(pairs.mask(text)).not.toContain('"7"');
    }
    // A "value" in a comment, or in an unrelated object, before the real member: every match
    // in the window is masked, so the real value is too (re-review 3 of #87).
    for (const text of [
      '{"name":"sid", // was "value": "x"\n "value":"7"}',
      '{"name":"sid", /* "value":"old" */ "value":"7"}',
      '{"name":"sid","list":[{"name":"theme" # "value":"dark"}],"value":"7"}',
    ]) {
      expect(pairs.mask(text)).not.toMatch(/"(x|old|dark|7)"/);
    }
    // The safe side: the window ignores object boundaries, so a later object's value goes too.
    expect(pairs.mask('{"name":"sid" #} {"name":"theme","value":"dark"}')).toBe(
      '{"name":"sid" #} {"name":"theme","value":"***"}',
    );
  });

  it('leaves the value readable when a token that is not JSON comes before the name (documented limit)', () => {
    // The name is not known yet when the scan drops the object (runner.md §7, known limits).
    const before = '{"value":"7", // c\n "name":"sid"}';
    expect(pairs.mask(before)).toBe(before);
  });

  it('leaves pretty-printed JSON with a prefix on every line readable (documented limit)', () => {
    // What a prefixed child-process or docker compose log prints: the `{` is followed by a
    // prefix, not by `"`, so it is not read as JSON (runner.md §7, known limits).
    const prefixed = '[w1] {\n[w1]   "name": "sid",\n[w1]   "value": "7"\n[w1] }';
    expect(pairs.mask(prefixed)).toBe(prefixed);
  });

  it('needs both keys in the text, and a known name', () => {
    expect(maskJsonCookieValues('{"name":"sid"}', known)).toBe('{"name":"sid"}');
    expect(maskJsonCookieValues('{"value":"7"}', known)).toBe('{"value":"7"}');
    expect(maskJsonCookieValues('{"name":"sid","value":"7"}', () => false)).toBe(
      '{"name":"sid","value":"7"}',
    );
    expect(new CookiePairSet().mask('{"name":"sid","value":"7"}')).toBe(
      '{"name":"sid","value":"7"}',
    );
  });

  it(
    'masks 1 MB of JSON cookie lines with 10,000 names in linear time',
    () => {
      // A few milliseconds. Checked by how it grows (P0-37), not by a fixed bound: n names
      // and 2n lines, growing together, so a name lookup that searched every name would
      // grow about 4x per doubling instead of 2x.
      const logs = sized((n) => {
        const names = pairSet(
          ...Array.from({ length: n }, (_, i): [string, string] => [`c${i}`, `v${i}`]),
        );
        const line = (i: number) =>
          `[vu ${i}] ${JSON.stringify({ name: `c${i % n}`, value: `x${i}`, path: '/' })}\n`;
        return { names, text: Array.from({ length: 2 * n }, (_, i) => line(i)).join('') };
      });
      const maskLogs = (n: number): void => {
        const { names, text } = logs(n);
        if (names.mask(text).includes('"value":"x')) throw new Error(`unmasked at ${n}`);
      };
      expect(doublingRatio(maskLogs, 250, LINEAR)).toBeLessThan(LINEAR.below);
      const { names, text } = logs(10_000);
      expect(text.length).toBeGreaterThan(1_000_000);
      expect(names.mask(text)).not.toMatch(/"value":"x\d/);
    },
    GROWTH_TIMEOUT,
  );
});

describe('maskCookieHeader', () => {
  it('masks every value of a Cookie header and keeps the names', () => {
    expect(maskCookieHeader('Cookie', 'sid=7; consent=true; tk=a1b')).toBe(
      'sid=***; consent=***; tk=***',
    );
  });

  it('masks the value of each Set-Cookie line and keeps the attributes', () => {
    expect(
      maskCookieHeader('set-cookie', 'sid=7; Path=/; HttpOnly\nconsent=true; Max-Age=60'),
    ).toBe('sid=***; Path=/; HttpOnly\nconsent=***; Max-Age=60');
  });

  it('masks Set-Cookie values joined with ", " but not the comma of an Expires date', () => {
    expect(
      maskCookieHeader(
        'set-cookie',
        'sid=7; Path=/; Expires=Wed, 21 Oct 2015 07:28:00 GMT, consent=true; Path=/,tk=a1b',
      ),
    ).toBe('sid=***; Path=/; Expires=Wed, 21 Oct 2015 07:28:00 GMT, consent=***; Path=/,tk=***');
    expect(maskCookieHeader('set-cookie', 'a=1\r\nb=2')).toBe('a=***\r\nb=***');
  });

  it('masks a cookie without a name, and keeps the spacing', () => {
    expect(maskCookieHeader('cookie', '7')).toBe('***');
    expect(maskCookieHeader('cookie', ' 7 ; sid = 8 ;')).toBe(' *** ; sid =*** ;');
    expect(maskCookieHeader('set-cookie', '7; Path=/')).toBe('***; Path=/');
    expect(maskCookieHeader('cookie', '')).toBe('');
  });

  it(
    'takes linear time on long values without "="',
    () => {
      // The former pattern /^(\s*[^=]*)=(.*)$/ backtracked: about 6 s for 100 KB of spaces,
      // 0.3 s for 20 KB. Now well under 1 ms. Checked by how it grows (P0-37): a 200 ms bound
      // can fail on a stalled runner (P0-34 saw 407 ms for 1 ms of work). The backtracking
      // pattern grows about 4x per doubling.
      const values = sized((n) => [' '.repeat(n), `${' '.repeat(n)}x`] as const);
      const maskSpaces = (n: number): void => {
        const [blank, tail] = values(n);
        if (maskCookieHeader('cookie', blank) !== blank) throw new Error(`changed at ${n}`);
        if (!maskCookieHeader('set-cookie', tail).endsWith('***'))
          throw new Error(`unmasked at ${n}`);
      };
      expect(doublingRatio(maskSpaces, 20_000, LINEAR)).toBeLessThan(LINEAR.below);
      const spaces = ' '.repeat(100_000);
      expect(maskCookieHeader('cookie', spaces)).toBe(spaces);
      expect(maskCookieHeader('set-cookie', spaces)).toBe(spaces);
      expect(maskCookieHeader('cookie', `${spaces}x`)).toBe(`${spaces}***`);
    },
    GROWTH_TIMEOUT,
  );

  it('leaves other headers alone and records what it masked', () => {
    expect(maskCookieHeader('accept', 'text/html')).toBe('text/html');
    const found = new CookieFindings();
    maskCookieHeader('cookie', 'sid=7', found);
    expect(found.maskText("sid=7 value: '7' '7' 7")).toBe("sid=*** value: '***' '7' 7");
  });
});

describe('maskCookieData', () => {
  it('masks cookie objects and lists, CDP cookies included, whatever the length', () => {
    const cookies = [
      { name: 'sid', value: '7', domain: 'localhost', httpOnly: true },
      { name: 'consent', value: 'true', domain: 'localhost', path: '/', size: 11, session: true },
      { name: 'q', value: 'true' },
    ];
    expect(maskCookieData({ cookies })).toEqual({
      cookies: [
        { name: 'sid', value: '***', domain: 'localhost', httpOnly: true },
        {
          name: 'consent',
          value: '***',
          domain: 'localhost',
          path: '/',
          size: 11,
          session: true,
        },
        // Not a cookie: a { name, value } pair without any cookie field (a form field, an option).
        { name: 'q', value: 'true' },
      ],
    });
    expect(cookies[0]?.value).toBe('7');
  });

  it('masks Cookie and Set-Cookie header values of header objects, in any case', () => {
    expect(
      maskCookieData({
        headers: { Cookie: 'sid=7', 'set-cookie': ['tk=a1b; Path=/'], accept: 'true' },
        'Set-Cookie': 'consent=true',
        note: 'true',
      }),
    ).toEqual({
      headers: { Cookie: 'sid=***', 'set-cookie': ['tk=***; Path=/'], accept: 'true' },
      'Set-Cookie': 'consent=***',
      note: 'true',
    });
  });

  it('turns cookie class instances into masked plain copies and keeps other instances', () => {
    class Stored {
      readonly name: string;
      readonly value: string;
      readonly domain: string;
      constructor(name: string, value: string, domain: string) {
        this.name = name;
        this.value = value;
        this.domain = domain;
      }
    }
    const date = new Date(0);
    expect(maskCookieData([new Stored('sid', '7', 'localhost'), date])).toEqual([
      { name: 'sid', value: '***', domain: 'localhost' },
      date,
    ]);
  });

  it('returns the value itself when there is no cookie, and copes with cycles', () => {
    const plain = { a: ['true', 1], b: { name: 'x', value: 'y' } };
    expect(maskCookieData(plain)).toBe(plain);
    const cyclic: Record<string, unknown> = { cookie: 'sid=7' };
    cyclic['self'] = cyclic;
    const out = maskCookieData(cyclic) as Record<string, unknown>;
    expect(out['cookie']).toBe('sid=***');
    expect(out['self']).toBe(out);
  });

  it('masks an object met twice both times, and a cookie inside a cycle', () => {
    const c = { name: 'sid', value: '7', domain: 'localhost' };
    const twice = maskCookieData([c, c]);
    expect(twice).toEqual([
      { name: 'sid', value: '***', domain: 'localhost' },
      { name: 'sid', value: '***', domain: 'localhost' },
    ]);
    expect(twice[1]).toBe(twice[0]);
    const nested = maskCookieData({ first: c, all: [c], headers: { cookie: 'a=1' } });
    expect(inspect(nested)).not.toMatch(/'7'|a=1/);

    const ring: Record<string, unknown> = { cookies: [c] };
    ring['ring'] = { back: ring, cookie: c };
    const masked = maskCookieData(ring);
    expect(inspect(masked, { depth: 5 })).not.toContain("'7'");
    const inner = masked['ring'] as Record<string, unknown>;
    expect(inner['back']).toBe(masked);
    expect(inner['cookie']).toBe((masked['cookies'] as unknown[])[0]);
  });

  it('masks cookies in Maps, Headers, header tuples and raw header lists', () => {
    const c = { name: 'sid', value: '7', path: '/' };
    const map = maskCookieData(
      new Map<string, unknown>([
        ['sid', c],
        ['Cookie', 'tk=a1b'],
        ['set-cookie', ['consent=true; Path=/']],
        ['note', 'true'],
      ]),
    );
    expect([...map]).toEqual([
      ['sid', { name: 'sid', value: '***', path: '/' }],
      ['Cookie', 'tk=***'],
      ['set-cookie', ['consent=***; Path=/']],
      ['note', 'true'],
    ]);

    const headers = new Headers([
      ['cookie', 'sid=7'],
      ['accept', 'true'],
    ]);
    headers.append('set-cookie', 'a=1; Path=/');
    headers.append('set-cookie', 'b=2; Expires=Wed, 21 Oct 2015 07:28:00 GMT');
    const maskedHeaders = maskCookieData(headers);
    expect(maskedHeaders).toBeInstanceOf(Headers);
    expect(maskedHeaders.get('cookie')).toBe('sid=***');
    expect(maskedHeaders.get('accept')).toBe('true');
    expect(maskedHeaders.getSetCookie()).toEqual([
      'a=***; Path=/',
      'b=***; Expires=Wed, 21 Oct 2015 07:28:00 GMT',
    ]);
    expect(headers.get('cookie')).toBe('sid=7');
    const noCookie = new Headers({ accept: 'true' });
    expect(maskCookieData(noCookie)).toBe(noCookie);

    expect(
      maskCookieData({
        tuples: [
          ['cookie', 'sid=7'],
          ['Set-Cookie', 'consent=true; Path=/'],
          ['accept', 'sid=7'],
        ],
        raw: ['Host', 'x', 'Cookie', 'tk=a1b', 'Accept', '*/*'],
        names: ['accept', 'cookie', 'set-cookie', 'host'],
        odd: ['cookie', 'accept', 'x'],
      }),
    ).toEqual({
      tuples: [
        ['cookie', 'sid=***'],
        ['Set-Cookie', 'consent=***; Path=/'],
        ['accept', 'sid=7'],
      ],
      raw: ['Host', 'x', 'Cookie', 'tk=***', 'Accept', '*/*'],
      // Looks like a header list: the value after set-cookie is masked (the safe side).
      names: ['accept', 'cookie', 'set-cookie', '***'],
      // Not a header list (odd length): only a value with "=" counts.
      odd: ['cookie', 'accept', 'x'],
    });
  });

  it('masks header values without "=" and Set-Cookie lists in tuples and raw lists', () => {
    expect(maskCookieData([['cookie', '7']])).toEqual([['cookie', '***']]);
    expect(maskCookieData(['Cookie', '7', 'Host', 'x'])).toEqual(['Cookie', '***', 'Host', 'x']);
    expect(maskCookieData(['cookie', 'accept'])).toEqual(['cookie', '***']);
    // Object.entries(res.headers): a Set-Cookie list as the tuple's value.
    expect(
      maskCookieData(Object.entries({ 'set-cookie': ['sid=7; Path=/', 'tk=a1b'], via: 'x' })),
    ).toEqual([
      ['set-cookie', ['sid=***; Path=/', 'tk=***']],
      ['via', 'x'],
    ]);
    expect(maskCookieData(['Set-Cookie', ['sid=7']])).toEqual(['Set-Cookie', ['sid=***']]);
    expect(maskCookieData(['x', 'Set-Cookie', ['sid=7']])).toEqual([
      'x',
      'Set-Cookie',
      ['sid=***'],
    ]);
  });

  it('masks BiDi cookies and CDP cookies that only have a url', () => {
    const found = new CookieFindings();
    expect(
      maskCookieData(
        [
          {
            name: 'sid',
            value: { type: 'string', value: '7' },
            domain: 'localhost',
            size: 4,
          },
          { name: 'tk', value: 'a1b', url: 'http://localhost/' },
        ],
        found,
      ),
    ).toEqual([
      { name: 'sid', value: { type: 'string', value: '***' }, domain: 'localhost', size: 4 },
      { name: 'tk', value: '***', url: 'http://localhost/' },
    ]);
    expect(found.maskText("value: '7' tk=a1b")).toBe("value: '***' tk=***");
  });

  it('walks objects under a cookie key that are not header strings', () => {
    expect(
      maskCookieData({ cookie: { name: 'sid', value: '7', domain: 'x' }, Cookie: [{ n: 1 }] }),
    ).toEqual({ cookie: { name: 'sid', value: '***', domain: 'x' }, Cookie: [{ n: 1 }] });
  });

  it('does not reach into JSON strings or name-to-value Maps (documented limits)', () => {
    const json = JSON.stringify({ name: 'sid', value: '7', domain: 'x' });
    expect(maskCookieData({ body: json })).toEqual({ body: json });
    const byName = new Map([['sid', '7']]);
    expect(maskCookieData(byName)).toBe(byName);
  });
});

describe('serializeError with an object met twice', () => {
  it('masks a cookie that deepStrictEqual quotes twice in actual', () => {
    const c = { name: 'sid', value: '7', domain: 'localhost' };
    let error: unknown;
    try {
      assert.deepStrictEqual({ first: c, all: [c] }, {});
    } catch (e) {
      error = e;
    }
    const s = serializeError(error);
    expect(s.actual).not.toContain("'7'");
    expect(s.actual).toContain("value: '***'");
    expect(s.message).not.toContain("'7'");
  });
});

describe('CookieFindings.maskText', () => {
  it('masks pairs and printed value fields, not the word elsewhere', () => {
    const found = new CookieFindings();
    maskCookieData([{ name: 'consent', value: 'true', domain: 'localhost' }], found);
    expect(
      found.maskText(
        `value: 'true', value: "true", {"value":"true"}, consent=true; ok: 'true', "true", ok is true`,
      ),
    ).toBe(
      `value: '***', value: "***", {"value":"***"}, consent=***; ok: 'true', "true", ok is true`,
    );
  });

  it('masks a printed value field on any object, cookie or not (the safe side)', () => {
    const found = new CookieFindings();
    found.add('sid', '7');
    expect(found.maskText('{ id: 3, value: \'7\' } { value: "7" } {"value": "7"} \'7\'')).toBe(
      '{ id: 3, value: \'***\' } { value: "***" } {"value": "***"} \'7\'',
    );
  });

  it('masks value fields in backticks and as util.inspect escapes them', () => {
    const found = new CookieFindings();
    for (const value of ['7', 'a\\b', `it's"x`, "it's"]) found.add('c', value);
    const text = [
      'value: `7`',
      `value: ${inspect('a\\b')}`,
      `value: ${inspect(`it's"x`)}`,
      `value: ${inspect("it's")}`,
      `"value":${JSON.stringify('a\\b')}`,
    ].join(' ');
    expect(found.maskText(text)).toBe(
      'value: `***` value: \'***\' value: `***` value: "***" "value":"***"',
    );
  });

  it('does nothing when nothing was found', () => {
    expect(new CookieFindings().maskText("'true'")).toBe("'true'");
  });
});

describe('hideCookieValueInInspect', () => {
  it('masks the value in util.inspect only', () => {
    const sid = hideCookieValueInInspect({ name: 'sid', value: '7', domain: 'localhost' });
    expect(inspect(sid)).toBe("{ name: 'sid', value: '***', domain: 'localhost' }");
    expect(inspect([Object.freeze(sid)])).toContain("value: '***'");
    expect(sid.value).toBe('7');
    expect(JSON.stringify(sid)).toBe('{"name":"sid","value":"7","domain":"localhost"}');
    expect(Object.keys(sid)).toEqual(['name', 'value', 'domain']);
    expect(sid).toEqual({ name: 'sid', value: '7', domain: 'localhost' });
    expect(inspect({ ...sid })).toContain("value: '7'");
  });

  it('leaves a frozen object as it is', () => {
    const frozen = Object.freeze({ name: 'sid', value: '7', domain: 'localhost' });
    expect(hideCookieValueInInspect(frozen)).toBe(frozen);
  });
});
