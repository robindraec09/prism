import assert from 'node:assert';
import { inspect } from 'node:util';

import { describe, expect, it } from 'vitest';

import {
  CookieFindings,
  CookiePairSet,
  hideCookieValueInInspect,
  maskCookieData,
  maskCookieHeader,
} from './cookie-mask.js';
import { serializeError } from './runner/serialize.js';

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

  it('takes the character before the text into account', () => {
    expect(pairs.mask('sid=7;', false, 'x')).toBe('sid=7;');
    expect(pairs.mask('sid=7;', false, ' ')).toBe('sid=***;');
    expect(pairs.mask('sid=7;', false, '&')).toBe('sid=***;');
  });

  it('leaves a pair at the end of a partial chunk for later', () => {
    expect(pairs.mask('a sid=7', true)).toBe('a sid=7');
    expect(pairs.mask('a sid=7;', true)).toBe('a sid=***;');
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

  it('adds 10,000 values of one name and masks 1 MB with 10,000 names in bounded time', () => {
    // Before P0-25e's review fixes: about 2 s to add, and about 10 s to mask (quadratic).
    // Now both take a few milliseconds; the bounds leave room for slow CI machines.
    let start = performance.now();
    const values = new CookiePairSet();
    for (let i = 0; i < 10_000; i++) values.add('sid', `v${i}`);
    expect(performance.now() - start).toBeLessThan(250);

    const names = new CookiePairSet();
    for (let i = 0; i < 10_000; i++) names.add(`c${i}`, `v${i}`);
    const line = (i: number) =>
      `[vu ${i}] GET /orders/${i} 200, cookie c${i % 10_000}=v${i % 10_000}\n`;
    const text = Array.from({ length: 20_000 }, (_, i) => line(i)).join('');
    expect(text.length).toBeGreaterThan(1_000_000);
    start = performance.now();
    const masked = names.mask(text);
    expect(performance.now() - start).toBeLessThan(1_000);
    expect(masked).not.toMatch(/=v\d/);
    expect(values.mask('sid=v9999; sid=v10000')).toBe('sid=***; sid=v10000');
  });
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

  it('takes linear time on long values without "="', () => {
    // The former pattern /^(\s*[^=]*)=(.*)$/ backtracked: about 6 s for 100 KB of spaces.
    const spaces = ' '.repeat(100_000);
    const start = performance.now();
    expect(maskCookieHeader('cookie', spaces)).toBe(spaces);
    expect(maskCookieHeader('set-cookie', spaces)).toBe(spaces);
    expect(maskCookieHeader('cookie', `${spaces}x`)).toBe(`${spaces}***`);
    expect(performance.now() - start).toBeLessThan(200);
  });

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
      }),
    ).toEqual({
      tuples: [
        ['cookie', 'sid=***'],
        ['Set-Cookie', 'consent=***; Path=/'],
        ['accept', 'sid=7'],
      ],
      raw: ['Host', 'x', 'Cookie', 'tk=***', 'Accept', '*/*'],
      // A list of header names is not a list of headers: nothing after a name has a "=".
      names: ['accept', 'cookie', 'set-cookie', 'host'],
    });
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
