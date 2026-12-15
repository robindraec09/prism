// @ts-check
/**
 * Checks of a packed package tarball (P0-30), used by scripts/pack-smoke.mjs. Kept free of
 * side effects so scripts/pack-check.test.ts can test each rule on hand-made tarballs.
 * See docs/design/tooling.md, "Packed-tarball smoke test".
 */
import { Buffer } from 'node:buffer';
import { builtinModules } from 'node:module';
import { posix } from 'node:path';
import { gunzipSync } from 'node:zlib';

/**
 * Reads the regular files of a `.tgz` made by `npm pack` / `pnpm pack`. Paths lose the
 * leading `package/` directory, so they are relative to the package root. Throws on what it
 * cannot read faithfully: GNU long-name (`L`, `K`) and sparse (`S`) entries, and a truncated
 * archive (a file body shorter than its header's size).
 *
 * @example
 * ```js
 * const files = readTarball(readFileSync('prismtest-core-0.0.0.tgz'));
 * files.has('dist/index.js'); // true
 * ```
 * @param {Uint8Array} tgz Gzipped tar archive.
 * @returns {Map<string, Buffer>} File path to contents.
 */
export function readTarball(tgz) {
  const tar = gunzipSync(tgz);
  /** @type {Map<string, Buffer>} */
  const files = new Map();
  /** @type {string | undefined} */
  let paxPath;
  let offset = 0;
  while (offset + 512 <= tar.length) {
    const header = tar.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) break;
    const field = (/** @type {number} */ start, /** @type {number} */ length) =>
      header
        .subarray(start, start + length)
        .toString('utf8')
        .replace(/\0.*$/s, '');
    const size = parseInt(field(124, 12).trim() || '0', 8);
    const type = field(156, 1) || '0';
    const prefix = field(345, 155);
    const name = prefix ? `${prefix}/${field(0, 100)}` : field(0, 100);
    if (type === 'L' || type === 'K' || type === 'S') {
      throw new Error(
        `Tar entry "${name}" has GNU type "${type}" (long name, long link or sparse file), which ` +
          'this reader does not support; npm pack and pnpm pack write ustar with PAX headers.',
      );
    }
    if (offset + 512 + size > tar.length) {
      throw new Error(
        `Tar entry "${paxPath ?? name}" declares ${size} bytes, but the archive ends after ` +
          `${tar.length - offset - 512}: the tarball is truncated. Pack it again.`,
      );
    }
    const body = tar.subarray(offset + 512, offset + 512 + size);
    offset += 512 + Math.ceil(size / 512) * 512;
    if (type === 'x') {
      // PAX extended header: "<len> path=<value>\n" records; only the path matters here.
      const match = /(?:^|\n)\d+ path=([^\n]*)\n/.exec(body.toString('utf8'));
      paxPath = match?.[1];
      continue;
    }
    const path = paxPath ?? name;
    paxPath = undefined;
    if (type !== '0') continue;
    files.set(path.replace(/^[^/]+\//, ''), Buffer.from(body));
  }
  return files;
}

/**
 * @param {unknown} value
 * @returns {value is Record<string, unknown>}
 */
function isObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Every file path a package.json points at: `exports` targets (all conditions), `main`,
 * `types`, `bin` and the `sideEffects` list, each with the field it came from.
 *
 * @example
 * ```js
 * manifestTargets({ main: './dist/index.js', bin: { prism: './dist/bin.js' } });
 * // [{ field: 'main', path: 'dist/index.js' }, { field: 'bin.prism', path: 'dist/bin.js' }]
 * ```
 * @param {Record<string, unknown>} pkg Parsed package.json.
 * @returns {{ field: string, path: string }[]}
 */
export function manifestTargets(pkg) {
  /** @type {{ field: string, path: string }[]} */
  const targets = [];
  const add = (/** @type {string} */ field, /** @type {unknown} */ value) => {
    if (typeof value === 'string') targets.push({ field, path: posix.normalize(value) });
  };
  /** @type {(field: string, value: unknown) => void} */
  const walk = (field, value) => {
    if (isObject(value)) {
      for (const [key, inner] of Object.entries(value))
        walk(`${field}[${JSON.stringify(key)}]`, inner);
    } else if (Array.isArray(value)) {
      value.forEach((inner, index) => walk(`${field}[${index}]`, inner));
    } else {
      add(field, value);
    }
  };
  walk('exports', pkg.exports);
  add('main', pkg.main);
  add('types', pkg.types);
  if (typeof pkg.bin === 'string') add('bin', pkg.bin);
  else if (isObject(pkg.bin))
    for (const [name, path] of Object.entries(pkg.bin)) add(`bin.${name}`, path);
  if (Array.isArray(pkg.sideEffects)) {
    pkg.sideEffects.forEach((path, index) => add(`sideEffects[${index}]`, path));
  }
  return targets;
}

/** Static `import … from` / `export … from` (also the `} from '…'` line of a multi-line one). */
const STATIC_IMPORT =
  /^\s*(?:(?:import|export)\b[^'"]*?\bfrom|\}\s*from|import)\s*(['"])([^'"\s]+)\1/;
/** Dynamic `import('…')` and `require('…')` with a literal specifier. */
const DYNAMIC_IMPORT = /\b(?:import|require)\(\s*(['"])([^'"\s]+)\1\s*\)/g;
const BUILTINS = new Set(builtinModules);

/**
 * The packages a compiled `.js`, `.cjs`, `.d.ts` or `.d.cts` file imports: bare specifiers of
 * static imports and re-exports, `import()` and `require()`, reduced to the package name
 * (`@scope/name` or `name`). Relative paths and Node.js built-ins are left out, and so are
 * comment lines, where TSDoc examples import the package itself.
 *
 * @example
 * ```js
 * importedPackages("import { a } from '@prismtest/core/x';\nconst w = () => import('ws');");
 * // ['@prismtest/core', 'ws']
 * ```
 * @param {string} text File contents.
 * @returns {string[]} Package names, each once, in order of appearance.
 */
export function importedPackages(text) {
  /** @type {Set<string>} */
  const names = new Set();
  for (const line of text.split('\n')) {
    const trimmed = line.trimStart();
    if (trimmed.startsWith('*') || trimmed.startsWith('/*') || trimmed.startsWith('//')) continue;
    const specifiers = [...line.matchAll(DYNAMIC_IMPORT)].map((match) => match[2]);
    const staticMatch = STATIC_IMPORT.exec(line);
    if (staticMatch) specifiers.unshift(staticMatch[2]);
    for (const specifier of specifiers) {
      if (!specifier || specifier.startsWith('.') || specifier.startsWith('/')) continue;
      if (specifier.startsWith('node:') || BUILTINS.has(specifier)) continue;
      const parts = specifier.split('/');
      names.add(specifier.startsWith('@') ? parts.slice(0, 2).join('/') : String(parts[0]));
    }
  }
  return [...names];
}

/** Files allowed outside `dist/`. */
const TOP_LEVEL = /^(package\.json|README\.md|LICENSE)$/;
/** Test code that must never reach `dist/`, whatever the build config excludes. */
const TEST_FILE =
  /(^|\/)([^/]+\.(test|spec|test-helper)\.[^/]+|(test-utils|test-fixtures|__tests__)\/.*)$/;
/** A compiled file and the source it comes from: `dist/a/b.d.cts.map` → `a/b`. */
const COMPILED = /^dist\/(.+?)(\.d\.cts|\.d\.ts|\.cjs|\.js)(\.map)?$/;

/**
 * Checks the file list of one packed package. Returns one message per problem, each naming the
 * package, the file and what to do; an empty list means the tarball is as intended:
 *
 * - only `dist/**`, `package.json`, `README.md` and `LICENSE`, and all three of those present;
 * - no test files or test utilities in `dist/`;
 * - every `exports` target, `main`, `types`, `bin` and `sideEffects` entry is in the tarball,
 *   and each bin starts with a `#!/usr/bin/env node` line;
 * - every package a compiled file imports (also lazily, with `import()`) is the package itself
 *   or in its `dependencies`, `peerDependencies` or `optionalDependencies`, so it is installed
 *   with it, never only by chance through hoisting;
 * - every source map either inlines its sources or points at files in the tarball, and every
 *   `sourceMappingURL` comment points at a file in the tarball;
 * - with `sources`, every compiled file in `dist/` has a source file of the same name, so a stale
 *   file left over from a deleted source is caught even if `dist/` was not cleaned.
 *
 * @example
 * ```js
 * const problems = checkTarball(readTarball(tgz), { sources: new Set(['index.ts']) });
 * if (problems.length > 0) throw new Error(problems.join('\n'));
 * ```
 * @param {Map<string, Buffer>} files From {@link readTarball}.
 * @param {{ sources?: Set<string> }} [options] `sources`: paths under the package's `src/`
 *   (for example `runner/run.ts`).
 * @returns {string[]} Problems found; empty when the tarball is fine.
 */
export function checkTarball(files, options = {}) {
  /** @type {string[]} */
  const problems = [];
  const manifest = files.get('package.json');
  if (!manifest) return ['(unknown package): the tarball has no package.json.'];
  /** @type {Record<string, unknown>} */
  const pkg = JSON.parse(manifest.toString('utf8'));
  const name = String(pkg.name);
  const report = (/** @type {string} */ message) => problems.push(`${name}: ${message}`);

  for (const required of ['README.md', 'LICENSE']) {
    if (!files.has(required)) {
      report(
        `${required} is missing from the tarball. Add a ${required} next to its package.json` +
          (required === 'LICENSE'
            ? ' (pnpm pack copies the root LICENSE when there is none).'
            : '.'),
      );
    }
  }
  for (const path of files.keys()) {
    if (!path.startsWith('dist/') && !TOP_LEVEL.test(path)) {
      report(
        `ships ${path}, but only dist/, package.json, README.md and LICENSE may be published. ` +
          'Check "files" in package.json.',
      );
    } else if (path.startsWith('dist/') && TEST_FILE.test(path)) {
      report(
        `ships test code ${path}. Exclude it in tsconfig.build.json and rebuild from a clean dist/.`,
      );
    }
  }

  for (const { field, path } of manifestTargets(pkg)) {
    if (path === 'package.json') continue;
    const file = files.get(path);
    if (!file) {
      report(`package.json ${field} points at ./${path}, which is not in the tarball.`);
    } else if (
      field.startsWith('bin') &&
      !file.toString('utf8').startsWith('#!/usr/bin/env node')
    ) {
      report(`${field} (./${path}) does not start with "#!/usr/bin/env node".`);
    }
  }

  const declared = new Set([
    name,
    ...['dependencies', 'peerDependencies', 'optionalDependencies'].flatMap((field) => {
      const value = pkg[field];
      return isObject(value) ? Object.keys(value) : [];
    }),
  ]);
  for (const [path, contents] of files) {
    if (!path.startsWith('dist/') || !/\.(c?js|d\.c?ts)$/.test(path)) continue;
    for (const imported of importedPackages(contents.toString('utf8'))) {
      if (!declared.has(imported)) {
        report(
          `${path} imports ${imported}, which is not in dependencies, peerDependencies or ` +
            'optionalDependencies. Declare it in package.json, or users who install this ' +
            'package without it get "Cannot find package".',
        );
      }
    }
  }

  for (const [path, contents] of files) {
    if (path.endsWith('.map')) {
      /** @type {{ sources?: string[], sourcesContent?: (string | null)[], sourceRoot?: string }} */
      let map;
      try {
        map = JSON.parse(contents.toString('utf8'));
      } catch {
        report(`${path} is not valid JSON.`);
        continue;
      }
      (map.sources ?? []).forEach((source, index) => {
        if (typeof map.sourcesContent?.[index] === 'string') return;
        const target = posix.normalize(
          posix.join(posix.dirname(path), map.sourceRoot ?? '', source),
        );
        if (!files.has(target)) {
          report(
            `${path} points at ${source}, which is not in the tarball and not inlined. ` +
              'Build with "inlineSources" and without "declarationMap" (tsconfig.base.json).',
          );
        }
      });
    } else if (/\.(c?js|d\.c?ts)$/.test(path)) {
      const match = /\/\/# sourceMappingURL=(\S+)\s*$/.exec(contents.toString('utf8'));
      const url = match?.[1];
      if (url && !url.startsWith('data:')) {
        const target = posix.normalize(posix.join(posix.dirname(path), url));
        if (!files.has(target)) {
          report(`${path} has a sourceMappingURL to ${url}, which is not in the tarball.`);
        }
      }
    }
  }

  if (options.sources) {
    for (const path of files.keys()) {
      if (!path.startsWith('dist/')) continue;
      const match = COMPILED.exec(path);
      const stem = match?.[1];
      if (!stem) {
        report(`ships ${path}, which the build does not produce. Rebuild from a clean dist/.`);
      } else if (!options.sources.has(`${stem}.ts`)) {
        report(
          `ships ${path}, but src/${stem}.ts does not exist: a stale build output. ` +
            'Rebuild from a clean dist/ (the build script removes it first).',
        );
      }
    }
  }
  return problems;
}
