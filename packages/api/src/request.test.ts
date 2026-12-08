import { inspect } from 'node:util';

import { describe, expect, it } from 'vitest';

import { lowerCaseHeaders, PreparedRequestImpl, withChanges } from './request.js';
import type { PreparedRequest } from './types.js';

const init = (): PreparedRequest => ({
  method: 'GET',
  url: new URL('http://h/a'),
  headers: { authorization: 'Bearer t', 'x-tenant': 'acme' },
  body: undefined,
  timeout: 1000,
  redirect: 'follow',
  maxRedirects: 5,
  signal: undefined,
  name: undefined,
  tags: {},
  maxBodySize: 0,
  responseBody: 'buffer',
  decompress: true,
});

describe('PreparedRequestImpl.with', () => {
  it('returns a copy that keeps the masking settings', () => {
    const req = new PreparedRequestImpl(init(), new Set(['x-tenant']));
    const hop = req.with({ url: new URL('http://h/b'), method: 'HEAD' });
    expect(hop).toBeInstanceOf(PreparedRequestImpl);
    expect(hop.url.href).toBe('http://h/b');
    expect(hop.method).toBe('HEAD');
    expect(req.url.href).toBe('http://h/a');
    expect(JSON.stringify(hop)).toBe(
      '{"method":"HEAD","url":"http://h/b","headers":{"authorization":"Bearer ***","x-tenant":"***"}}',
    );
    expect(inspect(hop)).not.toContain('acme');
  });

  it('withChanges copies plain objects as plain objects', () => {
    const plain = init();
    const copy = withChanges(plain, { method: 'POST' });
    expect(copy.method).toBe('POST');
    expect(plain.method).toBe('GET');
    expect(copy).not.toBeInstanceOf(PreparedRequestImpl);
  });
});

describe('lowerCaseHeaders', () => {
  it('returns the same object when names are already lower-case', () => {
    const headers = { a: '1' };
    expect(lowerCaseHeaders(headers)).toBe(headers);
  });

  it('lower-cases names, last duplicate wins', () => {
    expect(
      lowerCaseHeaders({ 'content-length': '1', 'Content-Length': '9', Authorization: 'x' }),
    ).toEqual({
      'content-length': '9',
      authorization: 'x',
    });
  });
});
