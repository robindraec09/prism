import { checkDriverOptions, launch, registerDriver } from '@prismtest/core';
import { describe, expect, it } from 'vitest';

import { chromium, type ChromiumLaunchOptions } from './driver.js';

describe('Chromium options schema (launch.md §9)', () => {
  it('declares every ChromiumLaunchOptions key', () => {
    // The mapped type in driver.ts makes a missing key a type error; this pins the list.
    const keys: Record<keyof ChromiumLaunchOptions, true> = {
      executablePath: true,
      channel: true,
      args: true,
      viewport: true,
      deviceScaleFactor: true,
      testIdAttribute: true,
      noSandbox: true,
      env: true,
      snapshotRetain: true,
    };
    expect(Object.keys(chromium.options ?? {}).sort()).toEqual(Object.keys(keys).sort());
  });

  it('accepts valid options, viewport: null included', () => {
    const options = {
      headless: true,
      executablePath: '/usr/bin/chromium',
      args: ['--lang=de'],
      viewport: { width: 390, height: 844 },
      deviceScaleFactor: 2.5,
      testIdAttribute: 'data-test',
      noSandbox: true,
      env: { TZ: 'UTC' },
      snapshotRetain: 8,
    };
    expect(checkDriverOptions(options, chromium)).toBe(options);
    expect(checkDriverOptions({ channel: 'msedge' }, chromium)).toEqual({ channel: 'msedge' });
    expect(() => checkDriverOptions({ viewport: null }, chromium)).not.toThrow();
  });

  it('rejects typos with a "did you mean", and wrong types with an example', () => {
    expect(() =>
      checkDriverOptions({ executablepath: '/usr/bin/chromium' }, chromium, {
        name: 'use',
        platform: 'web',
      }),
    ).toThrow(
      'use.executablepath is not an option of platform "web" (@prismtest/web). Did you mean "executablePath"?',
    );
    expect(() => checkDriverOptions({ testIdAttr: 'data-test' }, chromium)).toThrow(
      'Did you mean "testIdAttribute"?',
    );
    expect(() => checkDriverOptions({ viewport: { width: 1280 } }, chromium)).toThrow(
      'options.viewport.height is required. For example: viewport: { width: 1280, height: 720 }.',
    );
    expect(() => checkDriverOptions({ args: '--lang=de' }, chromium)).toThrow(
      "options.args must be an array of strings, but got a string. For example: args: ['--lang=de'].",
    );
    expect(() => checkDriverOptions({ env: { API_TOKEN: 1 } }, chromium)).toThrow(
      'options.env.API_TOKEN must be a string, but got a whole number.',
    );
  });

  it('rejects an unknown channel, listing the known ones', () => {
    expect(() => checkDriverOptions({ channel: 'edge' }, chromium)).toThrow(
      /options\.channel must be one of .*"msedge"/,
    );
  });

  it('launch() rejects a channel with an executablePath, and an unknown channel, before any browser starts', async () => {
    await expect(
      chromium.launch({ channel: 'msedge', executablePath: '/usr/bin/chromium' }),
    ).rejects.toMatchObject({
      code: 'invalid-request',
      message: expect.stringContaining('Set either channel or executablePath, not both'),
      details: { param: 'channel' },
    });
    await expect(
      chromium.launch({ channel: 'edge' as ChromiumLaunchOptions['channel'] }),
    ).rejects.toMatchObject({
      code: 'invalid-request',
      message: expect.stringContaining("channel must be one of 'chrome', 'msedge'"),
    });
  });

  it('launch() rejects a typo before any browser starts', async () => {
    const restore = registerDriver('web', chromium);
    try {
      await expect(launch({ platform: 'web', headles: true })).rejects.toThrow(
        'launch() options.headles is not an option of platform "web" (@prismtest/web). Did you mean "headless"?',
      );
    } finally {
      restore();
    }
  });
});
