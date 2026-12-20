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

/**
 * @typedef {{ type: 'name' | 'punct' | 'string' | 'template' | 'regex' | 'number', value: string, pos: number }} Token
 * `string` is a quoted string or a template literal without substitutions (its value is the
 * text, escapes removed); `template` marks the start and end of a template literal with
 * substitutions, whose expressions are tokenized like any other code.
 */

/** Keywords after which a `/` starts a regular expression, not a division. */
const BEFORE_EXPRESSION = new Set([
  'return',
  'typeof',
  'instanceof',
  'in',
  'of',
  'new',
  'delete',
  'void',
  'throw',
  'case',
  'do',
  'else',
  'yield',
  'await',
  'extends',
]);
const NAME_START = /[A-Za-z_$#\u0080-￿]/;
const NAME_PART = /[\w$\u0080-￿]/;
/** `/// <reference types="…" />`, a triple-slash directive of a declaration file. */
const REFERENCE_TYPES = /^\/\/\/\s*<reference\s+types\s*=\s*(["'])([^"']*)\1/;

/**
 * Splits JavaScript or TypeScript declaration text into tokens, dropping comments and keeping
 * string and template contents out of the code, so text in comments and strings never looks like
 * an import. Specifiers of `/// <reference types>` directives are returned separately. A `/` is
 * read as a regular expression after an operator, `(`, `,`, `{`, `}`, `;` or a keyword such as
 * `return`; if no closing `/` follows on the same line, it is a division after all.
 *
 * @param {string} text
 * @returns {{ tokens: Token[], references: { value: string, pos: number }[] }}
 */
function tokenize(text) {
  /** @type {Token[]} */
  const tokens = [];
  /** @type {{ value: string, pos: number }[]} */
  const references = [];
  /** One entry per open template substitution `${`: the `{` opened inside it and not closed. */
  /** @type {number[]} */
  const substitutions = [];
  let i = 0;

  /** Reads template text from `i` up to the closing backtick or the next `${`. */
  const readTemplate = () => {
    let raw = '';
    while (i < text.length) {
      const char = text[i];
      if (char === '\\') {
        raw += text[i + 1] ?? '';
        i += 2;
      } else if (char === '`') {
        i += 1;
        return { raw, open: false };
      } else if (char === '$' && text[i + 1] === '{') {
        i += 2;
        return { raw, open: true };
      } else {
        raw += char;
        i += 1;
      }
    }
    return { raw, open: false };
  };

  /** Where a regular expression starting at `i` ends, or -1 if it does not end on its line. */
  const regexEnd = () => {
    let inClass = false;
    for (let j = i + 1; j < text.length; j += 1) {
      const char = text[j];
      if (char === '\n' || char === '\r') return -1;
      if (char === '\\') j += 1;
      else if (char === '[') inClass = true;
      else if (char === ']') inClass = false;
      else if (char === '/' && !inClass) {
        j += 1;
        while (j < text.length && NAME_PART.test(text[j] ?? '')) j += 1;
        return j;
      }
    }
    return -1;
  };

  const regexAllowed = () => {
    const previous = tokens.at(-1);
    if (!previous) return true;
    if (previous.type === 'name') return BEFORE_EXPRESSION.has(previous.value);
    return previous.type === 'punct' && previous.value !== ')' && previous.value !== ']';
  };

  while (i < text.length) {
    const char = /** @type {string} */ (text[i]);
    const pos = i;
    if (/\s/.test(char)) {
      i += 1;
    } else if (char === '/' && text[i + 1] === '/') {
      const end = text.indexOf('\n', i);
      i = end < 0 ? text.length : end;
      const reference = REFERENCE_TYPES.exec(text.slice(pos, i));
      if (reference?.[2]) references.push({ value: reference[2], pos });
    } else if (char === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2);
      i = end < 0 ? text.length : end + 2;
    } else if (char === '"' || char === "'") {
      let value = '';
      i += 1;
      while (i < text.length && text[i] !== char && text[i] !== '\n') {
        if (text[i] === '\\') {
          value += text[i + 1] ?? '';
          i += 2;
        } else {
          value += text[i];
          i += 1;
        }
      }
      i += 1;
      tokens.push({ type: 'string', value, pos });
    } else if (char === '`') {
      i += 1;
      const part = readTemplate();
      if (part.open) {
        tokens.push({ type: 'template', value: '`', pos });
        substitutions.push(0);
      } else {
        tokens.push({ type: 'string', value: part.raw, pos });
      }
    } else if (char === '}' && substitutions.at(-1) === 0) {
      // The end of a `${…}` substitution: back to the template text.
      substitutions.pop();
      i += 1;
      const part = readTemplate();
      if (part.open) substitutions.push(0);
      else tokens.push({ type: 'template', value: '`', pos: i - 1 });
    } else if (char === '/') {
      const end = regexAllowed() ? regexEnd() : -1;
      tokens.push(
        end < 0
          ? { type: 'punct', value: '/', pos }
          : { type: 'regex', value: text.slice(pos, end), pos },
      );
      i = end < 0 ? i + 1 : end;
    } else if (NAME_START.test(char)) {
      i += 1;
      while (i < text.length && NAME_PART.test(text[i] ?? '')) i += 1;
      tokens.push({ type: 'name', value: text.slice(pos, i), pos });
    } else if (/[0-9]/.test(char)) {
      i += 1;
      while (i < text.length && /[\w.]/.test(text[i] ?? '')) i += 1;
      tokens.push({ type: 'number', value: text.slice(pos, i), pos });
    } else {
      const value = text.startsWith('...', i) ? '...' : text.startsWith('?.', i) ? '?.' : char;
      if (substitutions.length > 0) {
        const last = substitutions.length - 1;
        if (value === '{') substitutions[last] = (substitutions[last] ?? 0) + 1;
        if (value === '}') substitutions[last] = (substitutions[last] ?? 0) - 1;
      }
      i += value.length;
      tokens.push({ type: 'punct', value, pos });
    }
  }
  return { tokens, references };
}

const BUILTINS = new Set(builtinModules);

/**
 * The packages a compiled `.js`, `.cjs`, `.d.ts` or `.d.cts` file imports, reduced to the
 * package name (`@scope/name` or `name`). It tokenizes the file, so imports quoted in comments
 * (TSDoc examples import the package itself), strings and template text never count, and finds:
 *
 * - `import … from '…'`, `import '…'`, `export … from '…'` (several on one line too) and
 *   `import x = require('…')`;
 * - `import('…')` and `` import(`…`) `` (with import attributes too), and `typeof import('…')`
 *   in declarations;
 * - `require('…')` and `require.resolve('…')`, also after a comment such as `/* @__PURE__ *\/`;
 * - `createRequire(…)('…')`, `createRequire(…).resolve('…')`, and calls of a name assigned
 *   `= createRequire(…)`;
 * - `/// <reference types="…" />`, except `types="node"` (Node.js's own types).
 *
 * Left out: relative and absolute paths, `#` subpath imports (the package's own `imports`
 * field), URLs (`node:`, `data:`, `file:`), Node.js built-ins, and specifiers that are not a
 * literal (`` import(`${name}`) ``, `require(name)`): those cannot be checked statically.
 * `declare module '…'` augmentations are not imports and are not reported. A package whose
 * types come from `@types/<pkg>` is reported as `<pkg>` (none do today).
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
  const { tokens, references } = tokenize(text);
  // `types="node"` names Node.js's own types, which count as built-in like `node:` imports.
  const found = references.filter((reference) => reference.value !== 'node');
  const is = (
    /** @type {number} */ k,
    /** @type {Token['type']} */ type,
    /** @type {string} */ value,
  ) => tokens[k]?.type === type && tokens[k]?.value === value;
  const isMember = (/** @type {number} */ k) => is(k - 1, 'punct', '.') || is(k - 1, 'punct', '?.');
  /** A call `(<literal>)` or `(<literal>, …)` starting at token k: the literal, if any. */
  const literalCall = (/** @type {number} */ k) => {
    const arg = tokens[k + 1];
    return is(k, 'punct', '(') &&
      arg?.type === 'string' &&
      (is(k + 2, 'punct', ')') || is(k + 2, 'punct', ','))
      ? arg
      : undefined;
  };
  /** `(<literal>)` or `.resolve(<literal>)` at token k. */
  const requireCall = (/** @type {number} */ k) =>
    literalCall(k) ??
    (is(k, 'punct', '.') && is(k + 1, 'name', 'resolve') ? literalCall(k + 2) : undefined);

  const requireNames = new Set(['require']);
  tokens.forEach((token, k) => {
    if (token.type === 'name' && is(k + 1, 'punct', '=') && is(k + 2, 'name', 'createRequire')) {
      requireNames.add(token.value);
    }
  });

  let inDeclaration = false;
  for (let k = 0; k < tokens.length; k += 1) {
    const token = /** @type {Token} */ (tokens[k]);
    if (token.type === 'punct' && token.value === ';') inDeclaration = false;
    if (token.type !== 'name') continue;
    const { value } = token;
    if ((value === 'import' || value === 'export') && !isMember(k)) {
      const dynamic = value === 'import' ? literalCall(k + 1) : undefined;
      const bare =
        value === 'import' && tokens[k + 1]?.type === 'string' ? tokens[k + 1] : undefined;
      if (dynamic ?? bare) found.push(/** @type {Token} */ (dynamic ?? bare));
      // `import.meta` and `import(…)` are expressions; anything else starts a declaration.
      else if (!is(k + 1, 'punct', '.') && !is(k + 1, 'punct', '(')) inDeclaration = true;
    } else if (value === 'from' && inDeclaration && tokens[k + 1]?.type === 'string') {
      found.push(/** @type {Token} */ (tokens[k + 1]));
      inDeclaration = false;
    } else if (requireNames.has(value) && !isMember(k)) {
      const arg = requireCall(k + 1);
      if (arg) found.push(arg);
    } else if (value === 'createRequire' && is(k + 1, 'punct', '(')) {
      let depth = 0;
      let end = k + 1;
      for (; end < tokens.length; end += 1) {
        if (is(end, 'punct', '(')) depth += 1;
        else if (is(end, 'punct', ')') && --depth === 0) break;
      }
      const arg = requireCall(end + 1);
      if (arg) found.push(arg);
    }
  }

  /** @type {Set<string>} */
  const names = new Set();
  for (const { value: specifier } of found.sort((a, b) => a.pos - b.pos)) {
    if (!specifier || /^[./#]/.test(specifier) || /^[a-z][a-z0-9+.-]*:/i.test(specifier)) continue;
    if (BUILTINS.has(specifier)) continue;
    const parts = specifier.split('/');
    names.add(specifier.startsWith('@') ? parts.slice(0, 2).join('/') : String(parts[0]));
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
