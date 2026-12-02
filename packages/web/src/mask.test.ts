import { describe, expect, it } from 'vitest';

import { maskUrlsIn } from './mask.js';

describe('maskUrlsIn', () => {
  it('masks every URL in free text with core’s maskUrl rules', () => {
    expect(
      maskUrlsIn(
        'GET https://ada:pw@shop.test/a?token=abc&next=/x failed; see http://h.test/?sid=1#access_token=t',
      ),
    ).toBe(
      'GET https://***@shop.test/a?token=***&next=/x failed; see http://h.test/?sid=***#access_token=***',
    );
  });

  it('stops at quotes, so a selector that quotes a URL is masked inside it', () => {
    expect(maskUrlsIn(`'a[href="https://shop.test/?apiKey=k1"]' is not a valid selector.`)).toBe(
      `'a[href="https://shop.test/?apiKey=***"]' is not a valid selector.`,
    );
  });

  it('leaves text without URLs alone', () => {
    expect(maskUrlsIn('token=abc is not a URL')).toBe('token=abc is not a URL');
  });
});
