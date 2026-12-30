import {
  checkDriverOptions,
  launch,
  registerDriver,
  resolveDriver,
  type Driver,
} from '@prismtest/core';
import { describe, expect, it } from 'vitest';

import { chromium } from './driver.js';
import { firefox, type FirefoxLaunchOptions } from './firefox-driver.js';
import { web } from './web-driver.js';

describe('Firefox options schema (launch.md §9)', () => {
  it('declares every FirefoxLaunchOptions key', () => {
    const keys: Record<keyof FirefoxLaunchOptions, true> = {
      executablePath: true,
      args: true,
      viewport: true,
      deviceScaleFactor: true,
      env: true,
      prefs: true,
    };
    expect(Object.keys(firefox.options ?? {}).sort()).toEqual(Object.keys(keys).sort());
  });

  it('accepts valid options and rejects typos with a "did you mean"', () => {
    const options = {
      executablePath: '/usr/bin/firefox',
      viewport: null,
      prefs: { 'intl.accept_languages': 'de-DE', 'dom.max_script_run_time': 0 },
    };
    expect(checkDriverOptions(options, firefox)).toBe(options);
    expect(() => checkDriverOptions({ pref: {} }, firefox)).toThrow('Did you mean "prefs"?');
  });
});

describe('Firefox launch checks (no browser started)', () => {
  it('refuses apps, bad prefs and a cancelled launch before starting anything', async () => {
    await expect(firefox.launch({ app: { id: 'com.example' } })).rejects.toMatchObject({
      code: 'invalid-request',
      details: { param: 'app' },
    });
    await expect(
      firefox.launch({ prefs: { 'a.b': { nested: true } } as unknown as Record<string, string> }),
    ).rejects.toMatchObject({ code: 'invalid-request', details: { param: 'prefs["a.b"]' } });
    await expect(firefox.launch({ prefs: { 'a.b': Number.NaN } })).rejects.toMatchObject({
      code: 'invalid-request',
    });
    const controller = new AbortController();
    controller.abort();
    await expect(firefox.launch({ signal: controller.signal })).rejects.toMatchObject({
      code: 'cancelled',
    });
  });

  it('says which step failed when the browser exits before opening WebDriver BiDi', async () => {
    // Node refuses Firefox's flags and exits at once: a stand-in for a Firefox that dies early.
    const err = await firefox
      .launch({ executablePath: process.execPath, timeoutMs: 20_000 })
      .catch((e: unknown) => e);
    expect(err).toMatchObject({
      code: 'app-not-running',
      details: { step: 'waiting for Firefox to open its WebDriver BiDi port' },
    });
    expect((err as Error).message).toMatch(
      /Firefox exited before it opened its WebDriver BiDi port, while waiting for Firefox to open its WebDriver BiDi port, \d+ ms after the start\)\. It exited with code \d+/,
    );
  }, 30_000);

  it('names a missing executable it was given', async () => {
    const err = await firefox
      .launch({ executablePath: '/nonexistent/firefox' })
      .catch((e: unknown) => e);
    expect(err).toMatchObject({
      code: 'app-not-running',
      details: { executablePath: '/nonexistent/firefox' },
    });
  });
});

describe('web driver (browser option)', () => {
  it('declares both browsers’ options and `browser`', () => {
    const names = Object.keys(web.options ?? {});
    for (const key of [
      ...Object.keys(chromium.options ?? {}),
      ...Object.keys(firefox.options ?? {}),
    ]) {
      expect(names).toContain(key);
    }
    expect(names).toContain('browser');
    expect(() => checkDriverOptions({ browser: 'safari' }, web)).toThrow(/browser/);
  });

  it('refuses an option the chosen browser does not have, before starting anything', async () => {
    await expect(
      web.launch({ browser: 'firefox', noSandbox: true, testIdAttribute: 'data-test' }),
    ).rejects.toMatchObject({
      code: 'invalid-request',
      message:
        "`testIdAttribute`, `noSandbox` are Chromium options, but browser is 'firefox'. Remove them, or set browser to 'chromium'.",
      details: { browser: 'firefox' },
    });
    await expect(web.launch({ prefs: { a: 1 } })).rejects.toMatchObject({
      code: 'invalid-request',
      message:
        "`prefs` is a Firefox option, but browser is 'chromium'. Remove it, or set browser to 'firefox'.",
      details: { param: 'prefs', browser: 'chromium' },
    });
    await expect(web.launch({ browser: 'opera' as 'firefox' })).rejects.toMatchObject({
      code: 'invalid-request',
      details: { param: 'browser' },
    });
  });

  it('passes the other options to the chosen driver, without `browser`', async () => {
    const seen: unknown[] = [];
    const fake = (name: string): Driver<object> => ({
      name,
      platforms: ['web'],
      launch: (options) => {
        seen.push([name, options]);
        return Promise.reject(new Error('not launched in this test'));
      },
    });
    // The dispatcher calls the exported drivers' launch; stand in for them.
    const ff = firefox as { launch: Driver<object>['launch'] };
    const cr = chromium as { launch: Driver<object>['launch'] };
    const original = [ff.launch, cr.launch];
    ff.launch = fake('firefox').launch;
    cr.launch = fake('chromium').launch;
    try {
      await web
        .launch({ browser: 'firefox', headless: true, prefs: { a: 1 } })
        .catch(() => undefined);
      await web.launch({ headless: false, noSandbox: true }).catch(() => undefined);
    } finally {
      [ff.launch, cr.launch] = original as [Driver<object>['launch'], Driver<object>['launch']];
    }
    expect(seen).toEqual([
      ['firefox', { headless: true, prefs: { a: 1 } }],
      ['chromium', { headless: false, noSandbox: true }],
    ]);
  });

  it('is what launch({ platform: "web", browser }) reaches through the registry', async () => {
    const restore = registerDriver('web', web);
    try {
      expect(await resolveDriver('web')).toBe(web);
      await expect(
        launch({ platform: 'web', browser: 'firefox', noSandbox: true }),
      ).rejects.toThrow("`noSandbox` is a Chromium option, but browser is 'firefox'.");
    } finally {
      restore();
    }
  });
});
