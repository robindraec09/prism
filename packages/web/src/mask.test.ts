import { PrismError } from '@prismtest/core';
import { describe, expect, it } from 'vitest';

import { maskError, maskUrlsIn } from './mask.js';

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

  it('keeps brackets inside a URL and gives back an unbalanced closing one', () => {
    expect(maskUrlsIn('https://x/(a)?token=s')).toBe('https://x/(a)?token=***');
    expect(maskUrlsIn('(see https://x/(a)?token=s)')).toBe('(see https://x/(a)?token=***)');
    expect(maskUrlsIn('a[href=https://x/?key=k]')).toBe('a[href=https://x/?key=***]');
    expect(maskUrlsIn('{https://x/?pwd=p}')).toBe('{https://x/?pwd=***}');
  });

  it('leaves text without URLs alone', () => {
    expect(maskUrlsIn('token=abc is not a URL')).toBe('token=abc is not a URL');
  });
});

describe('maskError', () => {
  it('masks the message and every string in details, keeping code, reason and retryable', () => {
    const err = new PrismError({
      code: 'not-interactable',
      reason: 'not-editable',
      message: 'Link "https://shop.test/?token=t1" is not a text field.',
      details: {
        found: { role: 'link', nativeType: 'a', name: 'https://shop.test/?token=t1' },
        locator: {
          kind: 'or',
          of: [{ kind: 'css', selector: 'a[href="https://u:p@shop.test/?sig=s1"]' }],
        },
        count: 2,
      },
    });
    const masked = maskError(err);
    expect(masked).toMatchObject({
      code: 'not-interactable',
      reason: 'not-editable',
      retryable: false,
      message: 'Link "https://shop.test/?token=***" is not a text field.',
      details: {
        found: { name: 'https://shop.test/?token=***' },
        locator: { of: [{ selector: 'a[href="https://***@shop.test/?sig=***"]' }] },
        count: 2,
      },
    });
    expect(JSON.stringify(masked.details)).not.toMatch(/t1|u:p|s1/);
  });

  it('returns the same error when there is nothing to mask', () => {
    const err = new PrismError({
      code: 'element-not-found',
      message: 'No match.',
      details: { locator: { kind: 'css', selector: 'button' } },
    });
    expect(maskError(err)).toBe(err);
  });
});
