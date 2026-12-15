import { registerDriver, resolveDriver, type Driver } from '@prismtest/core';
import { describe, expect, it } from 'vitest';
import { ANDROID_OPTION_NAMES, CHROMIUM_OPTION_NAMES } from './drivers.js';

describe('bundled drivers', () => {
  it('importing prismtest after a plugin keeps the plugin driver, and points the other names at prismtest', async () => {
    // `import './my-driver.js'; import { test } from 'prismtest';`: ES modules evaluate the plugin first.
    const plugin: Driver<never> = {
      name: '@acme/my-web',
      platforms: ['web'],
      launch: () => Promise.reject(new Error('not launched in this test')),
    };
    registerDriver('web', plugin);
    await import('./index.js');

    expect(await resolveDriver('web')).toBe(plugin);
    // `chromium` still held core's built-in entry, so prismtest pointed it at its own import.
    const { chromium } = await import('@prismtest/web');
    expect(await resolveDriver('chromium')).toBe(chromium);
  });

  it('lists the option names of each bundled driver, equal to its schema (launch.md §9.3)', async () => {
    const { chromium } = await import('@prismtest/web');
    expect([...CHROMIUM_OPTION_NAMES].sort()).toEqual(Object.keys(chromium.options ?? {}).sort());
    // @prismtest/android exports no driver yet (P0-03); once it does, its schema must match.
    const android = (await import('@prismtest/android')) as { android?: Driver<never> };
    expect([...ANDROID_OPTION_NAMES].sort()).toEqual(
      Object.keys(android.android?.options ?? {}).sort(),
    );
  });
});
