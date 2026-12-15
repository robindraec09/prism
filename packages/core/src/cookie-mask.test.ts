import { inspect } from 'node:util';

import { describe, expect, it } from 'vitest';

import {
  CookieFindings,
  hideCookieValueInInspect,
  maskCookieData,
  maskCookieHeader,
  maskCookiePairs,
} from './cookie-mask.js';

describe('maskCookiePairs', () => {
  const pairs = new Map([
    ['sid', ['7']],
    ['consent', ['true']],
    ['tk', ['a1b']],
  ]);

  it('masks a known name=value pair whatever the length of the value', () => {
    expect(maskCookiePairs('cookie: sid=7; consent=true; tk=a1b', pairs)).toBe(
      'cookie: sid=***; consent=***; tk=***',
    );
    expect(maskCookiePairs("'sid=7' (sid=7) ?sid=7&x=1 sid=7", pairs)).toBe(
      "'sid=***' (sid=***) ?sid=***&x=1 sid=***",
    );
  });

  it('leaves the bare value, other values and longer names alone', () => {
    const text = 'expected true, got 7; sid=70 sid=7.5 xsid=7 consent=truer consent=false tk:a1b';
    expect(maskCookiePairs(text, pairs)).toBe(text);
  });

  it('prefers the longest value of a name', () => {
    expect(maskCookiePairs('sid=70 and sid=7', new Map([['sid', ['70', '7']]]))).toBe(
      'sid=*** and sid=***',
    );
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
    expect((maskCookieData(cyclic) as Record<string, unknown>)['cookie']).toBe('sid=***');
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

  it('leaves a pair at the end of a partial chunk for later', () => {
    const pairs = new Map([['sid', ['7']]]);
    expect(maskCookiePairs('a sid=7', pairs, true)).toBe('a sid=7');
    expect(maskCookiePairs('a sid=7;', pairs, true)).toBe('a sid=***;');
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
