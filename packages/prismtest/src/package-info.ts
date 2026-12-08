import { readFileSync } from 'node:fs';

/** `name`, `version` and `engines.node` of the prismtest package. */
export interface PackageInfo {
  readonly name: string;
  readonly version: string;
  /** The `engines.node` range, for example `>=22.12.0`. */
  readonly nodeRange: string;
}

let cached: PackageInfo | undefined;

/**
 * Reads prismtest's own package.json (one directory up from `src/` and from
 * `dist/`, so it works from sources and when built).
 *
 * @example
 * ```ts
 * packageInfo().version; // '0.0.0'
 * ```
 */
export function packageInfo(): PackageInfo {
  if (cached !== undefined) return cached;
  const raw = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
    name?: string;
    version?: string;
    engines?: { node?: string };
  };
  cached = {
    name: raw.name ?? 'prismtest',
    version: raw.version ?? '0.0.0',
    nodeRange: raw.engines?.node ?? '>=22.12.0',
  };
  return cached;
}
