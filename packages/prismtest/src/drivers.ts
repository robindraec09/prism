/**
 * Registers the drivers `prismtest` ships with (launch.md §3). Core registers
 * the same names, but imports the packages from its own location, which some
 * package managers (pnpm) do not link; `prismtest` depends on them, so it can
 * import them. Still lazy: nothing is imported until a test launches. A name
 * a plugin registered before `prismtest` was imported is left alone.
 */
import { replaceBuiltinDriver } from '@prismtest/core';

/**
 * The keys of the Chromium driver's options schema, listed here so lenient
 * checks of launch defaults know them without importing `@prismtest/web`
 * (launch.md §9.3). `drivers.test.ts` checks they equal `chromium.options`.
 */
export const CHROMIUM_OPTION_NAMES: readonly string[] = [
  'executablePath',
  'args',
  'viewport',
  'deviceScaleFactor',
  'testIdAttribute',
  'noSandbox',
  'env',
  'snapshotRetain',
];

/**
 * The keys of the Android driver's options schema. None yet: `@prismtest/android` exports no
 * driver until P0-03. `drivers.test.ts` checks this once it does.
 */
export const ANDROID_OPTION_NAMES: readonly string[] = [];

const web = {
  packageName: '@prismtest/web',
  exportName: 'chromium',
  importModule: () => import('@prismtest/web'),
  optionNames: CHROMIUM_OPTION_NAMES,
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
    optionNames: ANDROID_OPTION_NAMES,
  });
}
