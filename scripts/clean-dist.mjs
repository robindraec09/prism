// @ts-check
/* global console, process */
/**
 * Removes a package's `dist/` before its build (P0-30). Each published package's `build`
 * script runs it first, from the package directory:
 * `node ../../scripts/clean-dist.mjs && tsc -p tsconfig.build.json && node ../../scripts/build-cjs.mjs`.
 *
 * Without it, a source file that was deleted or renamed keeps its old `.js` and `.d.ts` in
 * `dist/`, and `pnpm pack` / `pnpm publish` would ship them. See docs/design/tooling.md,
 * "Packed-tarball smoke test".
 */
import { existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

/**
 * Deletes `<packageDir>/dist` if it exists. Refuses a directory without a package.json, so a
 * script run from the wrong place cannot delete an unrelated `dist/`.
 *
 * @example
 * ```js
 * cleanDist(process.cwd()); // removes ./dist
 * ```
 * @param {string} packageDir Directory holding the package's package.json.
 * @returns {boolean} Whether a `dist/` was removed.
 */
export function cleanDist(packageDir) {
  if (!existsSync(join(packageDir, 'package.json'))) {
    throw new Error(
      `${packageDir} has no package.json; run clean-dist from a package directory ` +
        '(its build script does: node ../../scripts/clean-dist.mjs).',
    );
  }
  const dist = join(packageDir, 'dist');
  if (!existsSync(dist)) return false;
  // Retries ride out a transient EBUSY/EPERM on Windows (an editor or virus scanner holding a file).
  rmSync(dist, { recursive: true, force: true, maxRetries: 3 });
  return true;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    cleanDist(process.cwd());
  } catch (error) {
    console.error(`clean-dist failed: ${error instanceof Error ? error.message : error}`);
    process.exitCode = 1;
  }
}
