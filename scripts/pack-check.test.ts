import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { cleanDist } from './clean-dist.mjs';
import { checkTarball, importedPackages, manifestTargets, readTarball } from './pack-check.mjs';

/** One ustar header block; `prefix` is the ustar prefix field (the directory part of long names). */
function header(name: string, size: number, type: string, prefix = ''): Buffer {
  const block = Buffer.alloc(512);
  block.write(name.slice(0, 100), 0, 'utf8');
  block.write('0000644\0', 100);
  block.write(size.toString(8).padStart(11, '0') + '\0', 124);
  block.write(type, 156);
  block.write('ustar\u000000', 257);
  block.write(prefix.slice(0, 155), 345, 'utf8');
  block.write('        ', 148);
  let sum = 0;
  for (const byte of block) sum += byte;
  block.write(sum.toString(8).padStart(6, '0') + '\0 ', 148);
  return block;
}

/** A file body padded to whole 512-byte blocks. */
function body(data: Buffer): Buffer {
  return Buffer.concat([data, Buffer.alloc((512 - (data.length % 512)) % 512)]);
}

/**
 * A minimal ustar writer, enough for readTarball: regular files, with long names either in PAX
 * path records (`pax`) or split into the ustar prefix and name fields (`ustarPrefix`).
 */
function tgz(entries: Record<string, string>, { pax = false, ustarPrefix = false } = {}): Buffer {
  const blocks: Buffer[] = [];
  for (const [path, text] of Object.entries(entries)) {
    const name = `package/${path}`;
    if (ustarPrefix) {
      const slash = name.lastIndexOf('/');
      const data = Buffer.from(text);
      blocks.push(
        header(name.slice(slash + 1), data.length, '0', name.slice(0, slash)),
        body(data),
      );
      continue;
    }
    if (pax) {
      // "<length> path=<name>\n", where <length> counts the whole record, digits included.
      const record = ` path=${name}\n`;
      let length = record.length + 1;
      while (String(length).length + record.length !== length) length += 1;
      const data = Buffer.from(`${length}${record}`);
      blocks.push(header('PaxHeader', data.length, 'x'), body(data));
    }
    const data = Buffer.from(text);
    blocks.push(header(pax ? 'truncated' : name, data.length, '0'), body(data));
  }
  blocks.push(Buffer.alloc(1024));
  return gzipSync(Buffer.concat(blocks));
}

const dual = {
  import: { types: './dist/index.d.ts', default: './dist/index.js' },
  require: { types: './dist/index.d.cts', default: './dist/index.cjs' },
};

/** A well-formed package: dual entry, bin, inlined source map. */
function goodPackage(): Record<string, string> {
  return {
    'package.json': JSON.stringify({
      name: '@prismtest/demo',
      exports: { '.': dual, './package.json': './package.json' },
      main: './dist/index.js',
      types: './dist/index.d.ts',
      bin: { demo: './dist/bin.js' },
      sideEffects: ['./dist/index.js'],
    }),
    'README.md': '# demo',
    LICENSE: 'MIT',
    'dist/index.js': 'export const a = 1;\n//# sourceMappingURL=index.js.map',
    'dist/index.js.map': JSON.stringify({
      version: 3,
      sources: ['../src/index.ts'],
      sourcesContent: ['export const a = 1;'],
      mappings: '',
    }),
    'dist/index.cjs': "module.exports = require('./index.js');",
    'dist/index.d.ts': 'export declare const a = 1;',
    'dist/index.d.cts': 'export declare const a = 1;',
    'dist/bin.js': '#!/usr/bin/env node\nconsole.log(1);',
  };
}

const sources = new Set(['index.ts', 'bin.ts']);

function check(files: Record<string, string>, withSources = true): string[] {
  return checkTarball(readTarball(tgz(files)), withSources ? { sources } : {});
}

describe('readTarball', () => {
  it('reads files relative to the package root', () => {
    const files = readTarball(tgz({ 'package.json': '{}', 'dist/a/b.js': 'x' }));
    expect([...files.keys()]).toEqual(['package.json', 'dist/a/b.js']);
    expect(files.get('dist/a/b.js')?.toString()).toBe('x');
  });

  it('takes long names from PAX headers', () => {
    const long = `dist/${'deep/'.repeat(30)}file.js`;
    const files = readTarball(tgz({ [long]: 'y' }, { pax: true }));
    expect(files.get(long)?.toString()).toBe('y');
  });

  it('joins the ustar prefix and name fields of long names', () => {
    const long = `dist/${'nested/'.repeat(16)}file.js`;
    const files = readTarball(tgz({ [long]: 'z' }, { ustarPrefix: true }));
    expect([...files.keys()]).toEqual([long]);
    expect(files.get(long)?.toString()).toBe('z');
  });

  it.each(['L', 'K', 'S'])('refuses GNU entries of type %s', (type) => {
    const data = Buffer.from('package/dist/long-name.js');
    const tar = Buffer.concat([header('././@LongLink', data.length, type), body(data)]);
    expect(() => readTarball(gzipSync(Buffer.concat([tar, Buffer.alloc(1024)])))).toThrow(
      `Tar entry "././@LongLink" has GNU type "${type}"`,
    );
  });

  it('refuses a truncated archive', () => {
    const tar = Buffer.concat([header('package/dist/a.js', 2000, '0'), Buffer.alloc(512)]);
    expect(() => readTarball(gzipSync(tar))).toThrow(
      'Tar entry "package/dist/a.js" declares 2000 bytes, but the archive ends after 512: the tarball is truncated.',
    );
  });
});

describe('importedPackages', () => {
  it('finds static, dynamic and CommonJS imports, reduced to package names', () => {
    const text = [
      "import { a } from '@prismtest/core';",
      "import '@scope/side-effect/register';",
      "export * from 'lodash/fp';",
      'import {',
      '  b,',
      "} from 'multi-line';",
      "const lazy = () => import('@prismtest/web');",
      "const c = require('cjs-dep');",
      "import { readFile } from 'node:fs';",
      "import path from 'path';",
      "import { local } from './local.js';",
      "const d = await import('../up.js');",
    ].join('\n');
    expect(importedPackages(text)).toEqual([
      '@prismtest/core',
      '@scope/side-effect',
      'lodash',
      'multi-line',
      '@prismtest/web',
      'cjs-dep',
    ]);
  });

  it('ignores imports in TSDoc comments, line comments and error-message strings', () => {
    const text = [
      '/**',
      ' * @example',
      " * import { test } from 'prismtest';",
      ' */',
      "// import { x } from 'commented-out';",
      'throw new Error("call createApiClient() from \'prismtest/api\'.");',
    ].join('\n');
    expect(importedPackages(text)).toEqual([]);
  });

  // Imports the line-based scanner of the first version missed.
  it('finds import() of a template literal without substitutions', () => {
    expect(importedPackages('const m = await import(`left-pad`);')).toEqual(['left-pad']);
  });

  it('finds require.resolve()', () => {
    expect(importedPackages("const p = require.resolve('resolved/package.json');")).toEqual([
      'resolved',
    ]);
  });

  it('finds createRequire(…)(…), createRequire(…).resolve(…) and calls of its result', () => {
    const text = [
      "import { createRequire } from 'node:module';",
      "const a = createRequire(import.meta.url)('direct');",
      "const b = createRequire(new URL('.', import.meta.url)).resolve('resolved');",
      'const req = createRequire(import.meta.url);',
      "const c = req('named');",
    ].join('\n');
    expect(importedPackages(text)).toEqual(['direct', 'resolved', 'named']);
  });

  it('finds a require() after a comment on the same line', () => {
    expect(importedPackages("/* @__PURE__ */ require('pure');\n/** x */ import 'after';")).toEqual([
      'pure',
      'after',
    ]);
  });

  it('finds every export … from on one line', () => {
    expect(importedPackages("export * from 'one'; export { b } from 'two';")).toEqual([
      'one',
      'two',
    ]);
  });

  it('finds /// <reference types> directives', () => {
    const text = '/// <reference types="node" />\n/// <reference types="referenced" />\n';
    expect(importedPackages(text)).toEqual(['referenced']);
  });

  // Text the line-based scanner of the first version took for imports.
  it('ignores a require() in a comment after code', () => {
    expect(importedPackages("foo(); // see require('in-comment')")).toEqual([]);
  });

  it('ignores block comments whose lines do not start with *', () => {
    const text = ['/*', "import x from 'block';", "  require('block-too');", '*/'].join('\n');
    expect(importedPackages(text)).toEqual([]);
  });

  it('ignores import() and require() quoted in string literals', () => {
    expect(
      importedPackages(`const s = "run import('dq')"; const t = 'see require("sq")';`),
    ).toEqual([]);
  });

  it('ignores imports in template text, but not in its substitutions', () => {
    const text = [
      "const doc = `import x from 'tpl'; ${require('in-substitution')} require('tpl-too')`;",
      "const lazy = import(`${name}`); const nested = `${`${import('deep')}`}`;",
    ].join('\n');
    expect(importedPackages(text)).toEqual(['in-substitution', 'deep']);
  });

  it('ignores # subpath imports and URLs', () => {
    const text = [
      "import { x } from '#internal/x';",
      "const y = require('#y');",
      "import data from 'data:text/javascript,export default 1';",
      "const z = import('file:///tmp/z.js');",
    ].join('\n');
    expect(importedPackages(text)).toEqual([]);
  });

  it('reads regular expressions as such, and divisions as divisions', () => {
    const text = [
      "const quote = /['\"`]/g; import 'after-regex';",
      "const half = a / 2 / b; import 'after-division';",
      "const s = x.replace(/\\/\\*/, ''); require('after-escaped-regex');",
    ].join('\n');
    expect(importedPackages(text)).toEqual([
      'after-regex',
      'after-division',
      'after-escaped-regex',
    ]);
  });

  it('finds imports in declaration files', () => {
    const text = [
      "import type { A } from 'types-a';",
      "import fs = require('types-b');",
      "export declare function f(): typeof import('types-c').default;",
      "declare module 'augmented' {}",
    ].join('\n');
    expect(importedPackages(text)).toEqual(['types-a', 'types-b', 'types-c']);
  });
});

describe('manifestTargets', () => {
  it('lists exports conditions, main, types, bin and sideEffects', () => {
    expect(
      manifestTargets({
        exports: { '.': dual, './package.json': './package.json' },
        main: './dist/index.js',
        bin: './dist/bin.js',
        sideEffects: ['./dist/index.js'],
      }).map((target) => `${target.field}=${target.path}`),
    ).toEqual([
      'exports["."]["import"]["types"]=dist/index.d.ts',
      'exports["."]["import"]["default"]=dist/index.js',
      'exports["."]["require"]["types"]=dist/index.d.cts',
      'exports["."]["require"]["default"]=dist/index.cjs',
      'exports["./package.json"]=package.json',
      'main=dist/index.js',
      'bin=dist/bin.js',
      'sideEffects[0]=dist/index.js',
    ]);
  });
});

describe('checkTarball', () => {
  it('accepts a package with only dist/, package.json, README.md and LICENSE', () => {
    expect(check(goodPackage())).toEqual([]);
  });

  it('reports packages imported by dist/ files but not declared as dependencies', () => {
    const files = goodPackage();
    const pkg = JSON.parse(files['package.json'] ?? '{}');
    files['package.json'] = JSON.stringify({
      ...pkg,
      dependencies: { '@prismtest/core': '0.0.0' },
      peerDependencies: { peer: '*' },
      optionalDependencies: { optional: '*' },
    });
    files['dist/index.js'] =
      "import { a } from '@prismtest/core';\nimport 'peer';\nimport 'optional';\n" +
      "import { self } from '@prismtest/demo/sub';\n" +
      "export const web = () => import('@prismtest/web');\n//# sourceMappingURL=index.js.map";
    files['dist/index.d.ts'] = "export type { T } from 'types-only';";
    expect(check(files)).toEqual([
      '@prismtest/demo: dist/index.js imports @prismtest/web, which is not in dependencies, peerDependencies or optionalDependencies. Declare it in package.json, or users who install this package without it get "Cannot find package".',
      expect.stringContaining('dist/index.d.ts imports types-only, which is not in dependencies'),
    ]);
  });

  it('reports a tarball without package.json', () => {
    expect(check({ 'README.md': '' })).toEqual([
      '(unknown package): the tarball has no package.json.',
    ]);
  });

  it('requires README.md and LICENSE', () => {
    const files = goodPackage();
    delete files['README.md'];
    delete files.LICENSE;
    expect(check(files)).toEqual([
      expect.stringMatching(/^@prismtest\/demo: README\.md is missing from the tarball/),
      expect.stringMatching(/^@prismtest\/demo: LICENSE is missing from the tarball/),
    ]);
  });

  it('reports sources, configs and other files outside dist/', () => {
    const problems = check({ ...goodPackage(), 'src/index.ts': '', 'tsconfig.json': '{}' });
    expect(problems).toEqual([
      expect.stringContaining('ships src/index.ts, but only dist/'),
      expect.stringContaining('ships tsconfig.json, but only dist/'),
    ]);
  });

  it('reports test files and test utilities in dist/', () => {
    const problems = check(
      {
        ...goodPackage(),
        'dist/index.test.js': '',
        'dist/wait/fake.test-helper.js': '',
        'dist/test-utils/server.js': '',
      },
      false,
    );
    expect(problems).toEqual([
      '@prismtest/demo: ships test code dist/index.test.js. Exclude it in tsconfig.build.json and rebuild from a clean dist/.',
      expect.stringContaining('ships test code dist/wait/fake.test-helper.js'),
      expect.stringContaining('ships test code dist/test-utils/server.js'),
    ]);
  });

  it('reports exports, types and bin targets missing from the tarball', () => {
    const files = goodPackage();
    delete files['dist/index.cjs'];
    delete files['dist/bin.js'];
    expect(check(files)).toEqual([
      '@prismtest/demo: package.json exports["."]["require"]["default"] points at ./dist/index.cjs, which is not in the tarball.',
      '@prismtest/demo: package.json bin.demo points at ./dist/bin.js, which is not in the tarball.',
    ]);
  });

  it('reports a bin without a node shebang', () => {
    expect(check({ ...goodPackage(), 'dist/bin.js': 'console.log(1);' })).toEqual([
      '@prismtest/demo: bin.demo (./dist/bin.js) does not start with "#!/usr/bin/env node".',
    ]);
  });

  it('reports source maps whose sources are neither inlined nor shipped', () => {
    const files = {
      ...goodPackage(),
      'dist/index.d.ts': 'export declare const a = 1;\n//# sourceMappingURL=index.d.ts.map',
      'dist/index.d.ts.map': JSON.stringify({ version: 3, sources: ['../src/index.ts'] }),
    };
    expect(check(files)).toEqual([
      expect.stringContaining(
        'dist/index.d.ts.map points at ../src/index.ts, which is not in the tarball and not inlined',
      ),
    ]);
  });

  it('reports sourceMappingURL comments to missing maps and unreadable maps', () => {
    const files = goodPackage();
    files['dist/index.d.cts'] = 'export {};\n//# sourceMappingURL=index.d.ts.map';
    files['dist/bad.js.map'] = '{';
    expect(check(files, false)).toEqual([
      '@prismtest/demo: dist/index.d.cts has a sourceMappingURL to index.d.ts.map, which is not in the tarball.',
      '@prismtest/demo: dist/bad.js.map is not valid JSON.',
    ]);
  });

  it('reports stale build output whose source no longer exists', () => {
    const problems = check({ ...goodPackage(), 'dist/old.js': '', 'dist/notes.txt': '' });
    expect(problems).toEqual([
      expect.stringContaining(
        'ships dist/old.js, but src/old.ts does not exist: a stale build output',
      ),
      expect.stringContaining('ships dist/notes.txt, which the build does not produce'),
    ]);
  });
});

describe('cleanDist', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'clean-dist-'));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('removes dist/ of a package', () => {
    writeFileSync(join(dir, 'package.json'), '{}');
    mkdirSync(join(dir, 'dist', 'nested'), { recursive: true });
    writeFileSync(join(dir, 'dist', 'nested', 'stale.js'), '');
    expect(cleanDist(dir)).toBe(true);
    expect(existsSync(join(dir, 'dist'))).toBe(false);
    expect(cleanDist(dir)).toBe(false);
  });

  it('refuses a directory without package.json', () => {
    mkdirSync(join(dir, 'dist'));
    expect(() => cleanDist(dir)).toThrow(/has no package\.json; run clean-dist from a package/);
    expect(existsSync(join(dir, 'dist'))).toBe(true);
  });
});
