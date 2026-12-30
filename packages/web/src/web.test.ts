import { launch, registerDriver } from '@prismtest/core';
import { describe, expect, it } from 'vitest';

import { CHROMIUM_OPTIONS } from './driver.js';
import { FIREFOX_OPTIONS } from './firefox.js';
import { WEB_OPTIONS, web } from './web.js';

describe('the web driver', () => {
  it('declares browser and every option of both browser drivers', () => {
    expect(Object.keys(WEB_OPTIONS).sort()).toEqual(
      [
        ...new Set(['browser', ...Object.keys(CHROMIUM_OPTIONS), ...Object.keys(FIREFOX_OPTIONS)]),
      ].sort(),
    );
    expect(web.options).toBe(WEB_OPTIONS);
    expect(web.platforms).toEqual(['web']);
  });

  it('refuses an option of the other browser before launching anything', async () => {
    await expect(web.launch({ browser: 'firefox', noSandbox: true })).rejects.toMatchObject({
      code: 'invalid-request',
      details: { param: 'noSandbox', browser: 'firefox' },
    });
    const err = await web.launch({ prefs: { 'a.b': 1 } }).catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'invalid-request', details: { param: 'prefs' } });
    expect((err as Error).message).toContain("set browser: 'firefox'");
    expect((err as Error).message).toContain('chromium (the default)');
  });

  it('launches the browser it is asked for', async () => {
    // A missing executable fails in each driver's own words, before anything starts.
    await expect(
      web.launch({ browser: 'firefox', executablePath: '/nonexistent/firefox' }),
    ).rejects.toThrow('Could not start Firefox at /nonexistent/firefox');
    await expect(web.launch({ executablePath: '/nonexistent/chrome' })).rejects.toThrow(
      'Could not start the browser at /nonexistent/chrome',
    );
  });

  it('is checked by core launch(): an unknown browser and a typo are refused', async () => {
    const restore = registerDriver('web', web);
    try {
      await expect(launch({ platform: 'web', browser: 'safari' })).rejects.toMatchObject({
        code: 'invalid-request',
      });
      await expect(launch({ platform: 'web', browsr: 'firefox' })).rejects.toThrow(/browser/);
    } finally {
      restore();
    }
  });
});
