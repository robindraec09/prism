/**
 * Registers the drivers `prismtest` ships with (launch.md §3). Core registers
 * the same names, but imports the packages from its own location, which some
 * package managers (pnpm) do not link; `prismtest` depends on them, so it can
 * import them. Still lazy: nothing is imported until a test launches.
 */
import { registerDriver } from '@prismtest/core';

const web = {
  packageName: '@prismtest/web',
  exportName: 'chromium',
  importModule: () => import('@prismtest/web'),
} as const;

/** Registers `web`, `chromium` and `android`. Runs once, when `prismtest` is imported. */
export function registerBundledDrivers(): void {
  registerDriver('web', web);
  registerDriver('chromium', web);
  registerDriver('android', {
    packageName: '@prismtest/android',
    exportName: 'android',
    importModule: () => import('@prismtest/android'),
  });
}
