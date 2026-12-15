import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { cleanDist } from './clean-dist.mjs';
import { checkTarball, manifestTargets, readTarball } from './pack-check.mjs';

/** A minimal ustar writer, enough for readTarball: regular files, optional PAX path records. */
function tgz(entries: Record<string, string>, { pax = false } = {}): Buffer {
  const blocks: Buffer[] = [];
  const header = (name: string, size: number, type: string): Buffer => {
    const block = Buffer.alloc(512);
    block.write(name.slice(0, 100), 0, 'utf8');
    block.write('0000644\0', 100);
    block.write(size.toString(8).padStart(11, '0') + '\0', 124);
    block.write(type, 156);
    block.write('ustar\u000000', 257);
    block.write('        ', 148);
    let sum = 0;
    for (const byte of block) sum += byte;
    block.write(sum.toString(8).padStart(6, '0') + '\0 ', 148);
    return block;
  };
  const body = (data: Buffer): Buffer =>
    Buffer.concat([data, Buffer.alloc((512 - (data.length % 512)) % 512)]);
  for (const [path, text] of Object.entries(entries)) {
    const name = `package/${path}`;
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
