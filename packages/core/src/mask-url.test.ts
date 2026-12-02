import { describe, expect, it } from 'vitest';

import { SECRET_URL_PARAM_WORDS, maskUrl } from './index.js';

describe('maskUrl (protocol.md §11 rule 9)', () => {
  it('masks the userinfo', () => {
    expect(maskUrl('https://ada:s3cret@shop.example/login')).toBe('https://***@shop.example/login');
    expect(maskUrl('http://token@localhost:3000/')).toBe('http://***@localhost:3000/');
    // An "@" in the path or query is not userinfo.
    expect(maskUrl('https://shop.example/users/@ada?q=a@b')).toBe(
      'https://shop.example/users/@ada?q=a@b',
    );
  });

  it.each(SECRET_URL_PARAM_WORDS.map((word) => [word] as const))(
    'masks query values whose name contains %s, ignoring case',
    (word) => {
      expect(maskUrl(`https://a.example/?${word.toUpperCase()}=v&q=1`)).toBe(
        `https://a.example/?${word.toUpperCase()}=***&q=1`,
      );
    },
  );

  it('masks names that contain a secret word, and keeps other parameters', () => {
    expect(
      maskUrl(
        'https://s3.example/f?X-Amz-Signature=abc&access_token=t&apiKey=k&sessionid=s&page=2',
      ),
    ).toBe(
      'https://s3.example/f?X-Amz-Signature=***&access_token=***&apiKey=***&sessionid=***&page=2',
    );
  });

  it('masks PHPSESSID, password, passwd, pwd, signature and jwt', () => {
    expect(
      maskUrl(
        'https://a.example/?PHPSESSID=s&password=p&passwd=q&pwd=r&signature=g&id_jwt=j&lang=en',
      ),
    ).toBe(
      'https://a.example/?PHPSESSID=***&password=***&passwd=***&pwd=***&signature=***&id_jwt=***&lang=en',
    );
  });

  it('masks sid as a whole word only, so side and inside stay readable', () => {
    expect(maskUrl('https://a.example/?sid=1&user_sid=2&SID-v2=3&side=left&inside=1')).toBe(
      'https://a.example/?sid=***&user_sid=***&SID-v2=***&side=left&inside=1',
    );
  });

  it('splits pairs on ; as well as &, keeping each separator', () => {
    expect(maskUrl('https://a.example/p?q=1;token=t&page=2;jsessionid=s')).toBe(
      'https://a.example/p?q=1;token=***&page=2;jsessionid=***',
    );
  });

  it('does not mask secrets in the path', () => {
    expect(maskUrl('https://a.example/reset/abc123token?x=1')).toBe(
      'https://a.example/reset/abc123token?x=1',
    );
  });

  it('masks percent-encoded names and the fragment', () => {
    expect(maskUrl('https://a.example/cb?%74oken=x#access_token=y&state=z')).toBe(
      'https://a.example/cb?%74oken=***#access_token=***&state=z',
    );
  });

  it('leaves URLs without secrets unchanged, byte for byte', () => {
    for (const url of [
      'https://Shop.Example/Cart?Q=shoes&page=2#top',
      'about:blank',
      'file:///tmp/a.html',
      '/relative/path?x=1',
      'not a url',
    ]) {
      expect(maskUrl(url)).toBe(url);
    }
  });

  it('keeps parameters without a value and empty pairs', () => {
    expect(maskUrl('https://a.example/?token&&code=1')).toBe('https://a.example/?token&&code=***');
  });
});
