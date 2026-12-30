/**
 * Registers the drivers `prismtest` ships with (launch.md §3). Core registers
 * the same names, but imports the packages from its own location, which some
 * package managers (pnpm) do not link; `prismtest` depends on them, so it can
 * import them. Still lazy: nothing is imported until a test launches. A name
 * a plugin registered before `prismtest` was imported is left alone.
 */
import { replaceBuiltinDriver } from '@prismtest/core';

/** `@prismtest/web`'s export `exportName`, imported from `prismtest`'s own dependencies. */
function webExport(exportName: 'web' | 'chromium' | 'firefox') {
  return {
    packageName: '@prismtest/web',
    exportName,
    importModule: () => import('@prismtest/web'),
  };
}

/**
 * Registers `web`, `chromium`, `firefox` and `android` where they still hold
 * core's built-in entries. Runs once, when `prismtest` is imported.
 */
export function registerBundledDrivers(): void {
  replaceBuiltinDriver('web', webExport('web'));
  replaceBuiltinDriver('chromium', webExport('chromium'));
  replaceBuiltinDriver('firefox', webExport('firefox'));
  replaceBuiltinDriver('android', {
    packageName: '@prismtest/android',
    exportName: 'android',
    importModule: () => import('@prismtest/android'),
  });
}
