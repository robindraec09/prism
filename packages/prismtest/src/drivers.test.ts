import { registerDriver, resolveDriver, type Driver } from '@prismtest/core';
import { chromium, firefox, web } from '@prismtest/web';
import { describe, expect, it } from 'vitest';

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
    // `chromium` and `firefox` still held core's built-in entries, so prismtest pointed them at
    // its own import.
    const bundled = await import('@prismtest/web');
    expect(await resolveDriver('chromium')).toBe(bundled.chromium);
    expect(await resolveDriver('firefox')).toBe(bundled.firefox);
  });

  it('declare no option names within near-miss distance of each other (launch.md §9.3)', async () => {
    // Lenient mode never takes a key another loaded driver declares for a typo, so a shared
    // use must not depend on which bundled packages are loaded yet. The typo rule of §9.3:
    // equal but for case, or 1 edit (names up to 6 letters) or 2 edits (longer names) apart.
    const names = (driver: Driver<never>): string[] =>
      Object.entries(driver.options ?? {}).flatMap(([key, entry]) => {
        if (key !== 'app') return [key];
        const type = typeof entry === 'object' && 'type' in entry ? entry.type : entry;
        return typeof type === 'object' && 'object' in type
          ? Object.keys(type.object).map((k) => `app.${k}`)
          : [];
      });
    // The exports registerBundledDrivers points at; @prismtest/android has no driver export yet.
    const androidModule: Record<string, unknown> = await import('@prismtest/android');
    const bundled = [web, chromium, firefox, androidModule['android']].filter(
      (d): d is Driver<never> => d !== undefined,
    );
    const close: string[] = [];
    for (const [i, a] of bundled.entries()) {
      for (const b of bundled.slice(i + 1)) {
        for (const x of names(a)) {
          for (const y of names(b)) {
            if (x === y) continue; // the same option of two drivers is not a typo
            const limit = Math.max(x.length, y.length) <= 6 ? 1 : 2;
            if (editDistance(x.toLowerCase(), y.toLowerCase()) <= limit) {
              close.push(`${a.name} ${x} ~ ${b.name} ${y}`);
            }
          }
        }
      }
    }
    expect(close).toEqual([]);
    expect(names(chromium)).toContain('viewport');
    expect(names(firefox)).toContain('prefs');
    expect(names(web)).toEqual(expect.arrayContaining(['browser', 'prefs', 'noSandbox']));
    expect(editDistance('viewport', 'viewprot')).toBe(2);
  });
});

/** Levenshtein distance, for the test above. */
function editDistance(a: string, b: string): number {
  let row = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++) {
      next[j] = Math.min(
        (row[j] ?? 0) + 1,
        (next[j - 1] ?? 0) + 1,
        (row[j - 1] ?? 0) + (a[i - 1] === b[j - 1] ? 0 : 1),
      );
    }
    row = next;
  }
  return row[b.length] ?? 0;
}
