import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { buildCjs, cjsEntries, cjsEntry, toCjsDeclaration } from './build-cjs.mjs';

const dual = {
  import: { types: './dist/index.d.ts', default: './dist/index.js' },
  require: { types: './dist/index.d.cts', default: './dist/index.cjs' },
};

describe('toCjsDeclaration', () => {
  it('rewrites relative .js specifiers in imports, re-exports and import types', () => {
    const input = [
      "export { a } from './a.js';",
      "export * from '../b/index.js';",
      "export type { C } from './c.js';",
      "import type { D } from './d.js';",
      "import './side-effect.js';",
      'export declare function f(): import("./e.js").E;',
      'export declare const g: typeof import("./g.js");',
    ].join('\n');
    expect(toCjsDeclaration(input)).toBe(
      [
        "export { a } from './a.cjs';",
        "export * from '../b/index.cjs';",
        "export type { C } from './c.cjs';",
        "import type { D } from './d.cjs';",
        "import './side-effect.cjs';",
        'export declare function f(): import("./e.cjs").E;',
        'export declare const g: typeof import("./g.cjs");',
      ].join('\n'),
    );
  });

  it('leaves package specifiers, comments and the source map comment alone', () => {
    const input = [
      "import type { Driver } from '@prismtest/core';",
      "import type { Stream } from 'node:stream';",
      '/**',
      " * import { mapAxRole } from './tree.js'; // internal module",
      ' */',
      "// import { x } from './x.js';",
      '//# sourceMappingURL=index.d.ts.map',
    ].join('\n');
    expect(toCjsDeclaration(input)).toBe(input);
  });
});

describe('cjsEntries', () => {
  it('reads each subpath with a require condition', () => {
    expect(cjsEntries({ '.': dual, './package.json': './package.json' })).toEqual([
      { subpath: '.', cjs: './dist/index.cjs', esm: './dist/index.js' },
    ]);
  });

  it('explains a missing exports map or require condition', () => {
    expect(() => cjsEntries(undefined)).toThrow('package.json has no "exports" map.');
    expect(() => cjsEntries({ '.': { import: './dist/index.js' } })).toThrow(
      'no "require" condition',
    );
  });

  it('explains an entry that does not follow the dual-build layout', () => {
    expect(() => cjsEntries({ '.': { import: './dist/index.js', require: './x.cjs' } })).toThrow(
      /exports\["\."\] needs "import" and "require" objects\. Expected \{ import:/,
    );
    const mismatched = { ...dual, require: { ...dual.require, types: './dist/index.d.ts' } };
    expect(() => cjsEntries({ '.': mismatched })).toThrow(
      'exports["."] does not match the dual-build layout.',
    );
  });
});

describe('cjsEntry and buildCjs', () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'prism-build-cjs-'));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('writes a CommonJS entry that require()s the ES module build, and .d.cts files', async () => {
    await mkdir(join(dir, 'dist', 'sub'), { recursive: true });
    await writeFile(
      join(dir, 'package.json'),
      JSON.stringify({ name: '@acme/pkg', type: 'module', exports: { '.': dual } }),
    );
    await writeFile(join(dir, 'dist', 'index.js'), "export { answer } from './sub/a.js';\n");
    await writeFile(join(dir, 'dist', 'sub', 'a.js'), 'export const answer = 42;\n');
    await writeFile(join(dir, 'dist', 'index.d.ts'), "export { answer } from './sub/a.js';\n");
    await writeFile(join(dir, 'dist', 'sub', 'a.d.ts'), 'export declare const answer = 42;\n');

    expect(await buildCjs(dir)).toEqual({ name: '@acme/pkg', entries: 1, declarations: 2 });

    const required = createRequire(join(dir, 'noop.js'))('./dist/index.cjs') as { answer: number };
    expect(required.answer).toBe(42);
    expect(await readFile(join(dir, 'dist', 'index.d.cts'), 'utf8')).toBe(
      "export { answer } from './sub/a.cjs';\n",
    );
    expect(await readFile(join(dir, 'dist', 'sub', 'a.d.cts'), 'utf8')).toBe(
      'export declare const answer = 42;\n',
    );
  });

  it.each(['ERR_REQUIRE_ESM', 'ERR_REQUIRE_ASYNC_MODULE'])(
    'explains %s: what failed, why, and what to do',
    async (code) => {
      // A CommonJS stand-in for the ES module build that fails the way require(esm) does.
      await writeFile(join(dir, 'package.json'), '{"type":"commonjs"}');
      await writeFile(
        join(dir, 'index.js'),
        `throw Object.assign(new Error('boom'), { code: ${JSON.stringify(code)} });`,
      );
      await writeFile(join(dir, 'index.cjs'), cjsEntry('@acme/pkg', './index.js'));

      let thrown: unknown;
      try {
        createRequire(join(dir, 'noop.js'))('./index.cjs');
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(Error);
      const error = thrown as Error;
      expect(error.message).toContain('@acme/pkg could not be loaded with require()');
      expect(error.message).toContain(`Node.js 22.12 or later; this is Node.js ${process.version}`);
      expect(error.message).toContain(code);
      expect(error.message).toContain('load the package with import() or from an ES module');
      expect((error.cause as { code?: string }).code).toBe(code);
    },
  );

  it('rethrows other errors unchanged', async () => {
    await writeFile(join(dir, 'package.json'), '{"type":"commonjs"}');
    await writeFile(join(dir, 'index.js'), "throw new TypeError('broken module');");
    await writeFile(join(dir, 'index.cjs'), cjsEntry('@acme/pkg', './index.js'));
    expect(() => createRequire(join(dir, 'noop.js'))('./index.cjs')).toThrow(
      new TypeError('broken module'),
    );
  });
});
