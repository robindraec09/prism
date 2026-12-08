/**
 * Registers the drivers `prismtest` ships with (launch.md §3). Core registers
 * the same names, but imports the packages from its own location, which some
 * package managers (pnpm) do not link; `prismtest` depends on them, so it can
 * import them. Still lazy: nothing is imported until a test launches. A name
 * a plugin registered before `prismtest` was imported is left alone.
 */
import { replaceBuiltinDriver } from '@prismtest/core';

const web = {
  packageName: '@prismtest/web',
  exportName: 'chromium',
  importModule: () => import('@prismtest/web'),
} as const;

/**
 * Registers `web`, `chromium` and `android` where they still hold core's
 * built-in entries. Runs once, when `prismtest` is imported.
 */
export function registerBundledDrivers(): void {
  replaceBuiltinDriver('web', web);
  replaceBuiltinDriver('chromium', web);
  replaceBuiltinDriver('android', {
    packageName: '@prismtest/android',
    exportName: 'android',
    importModule: () => import('@prismtest/android'),
  });
}
