'use strict';
/* global process */
// Smoke test of the built packages (P0-16): run after `pnpm build` by `pnpm test:dist`.
// This file is CommonJS on purpose. It loads every published package the way a consumer
// does, through node_modules and the package's `exports`: with require() (the `require`
// condition, dist/index.cjs) and with import() (the `import` condition, dist/index.js).
const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { readFileSync } = require('node:fs');
const { dirname, join, sep } = require('node:path');
const { describe, it } = require('node:test');

/** Each published package and one runtime export to compare between require and import. */
const PACKAGES = {
  '@prismtest/core': 'launch',
  '@prismtest/api': 'createHttpClient',
  '@prismtest/perf': 'runLoadTest',
  '@prismtest/web': 'chromium',
  '@prismtest/android': 'Adb',
  '@prismtest/reporter-html': 'htmlReporter',
  '@prismtest/reporter-junit': 'junitReporter',
  prismtest: 'defineConfig',
};

const distFile = (name) => ['', 'dist', name].join(sep);

for (const [name, exportName] of Object.entries(PACKAGES)) {
  describe(name, () => {
    it('resolves require() to the CommonJS entry', () => {
      assert.ok(require.resolve(name).endsWith(distFile('index.cjs')), require.resolve(name));
    });

    it('loads with require() and with import() from CommonJS, as one module', async () => {
      const required = require(name);
      const imported = await import(name);
      assert.equal(typeof required[exportName], typeof imported[exportName]);
      assert.notEqual(required[exportName], undefined);
      // The same object, not an equal copy: CommonJS and ESM share one implementation.
      assert.equal(required[exportName], imported[exportName]);
      assert.deepEqual(Object.keys(required).sort(), Object.keys(imported).sort());
    });

    it('exposes package.json and ships the dual entries', () => {
      const pkg = require(`${name}/package.json`);
      assert.equal(pkg.name, name);
      assert.equal(pkg.exports['.'].require.default, './dist/index.cjs');
      assert.equal(pkg.exports['.'].require.types, './dist/index.d.cts');
      assert.equal(pkg.exports['.'].import.default, './dist/index.js');
      assert.equal(pkg.exports['.'].import.types, './dist/index.d.ts');
      const dir = dirname(require.resolve(`${name}/package.json`));
      for (const file of ['index.js', 'index.cjs', 'index.d.ts', 'index.d.cts']) {
        assert.ok(readFileSync(join(dir, 'dist', file), 'utf8').length > 0, file);
      }
    });
  });
}

describe('prismtest/api (subpath export)', () => {
  it('resolves require() to the CommonJS entry and shares one module with import()', async () => {
    assert.ok(require.resolve('prismtest/api').endsWith(distFile('api.cjs')));
    const required = require('prismtest/api');
    const imported = await import('prismtest/api');
    assert.equal(required.createHttpClient, imported.createHttpClient);
    // It re-exports @prismtest/api, so both names reach the same function.
    assert.equal(required.createHttpClient, require('@prismtest/api').createHttpClient);
    const pkg = require('prismtest/package.json');
    assert.equal(pkg.exports['./api'].require.default, './dist/api.cjs');
    assert.equal(pkg.exports['./api'].require.types, './dist/api.d.cts');
  });
});

describe('module-level state (dual-package hazard)', () => {
  it('shares the driver registry between require() and import() of @prismtest/core', async () => {
    const required = require('@prismtest/core');
    const imported = await import('@prismtest/core');
    const driver = { name: 'cjs-smoke', platforms: ['web'], launch: async () => undefined };
    const unregister = required.registerDriver('cjs-smoke', driver);
    try {
      assert.ok(imported.registeredDrivers().includes('cjs-smoke'));
    } finally {
      unregister();
    }
    assert.ok(!imported.registeredDrivers().includes('cjs-smoke'));
  });

  it('shares the secret registry between require() and import() of @prismtest/core', async () => {
    const required = require('@prismtest/core');
    const imported = await import('@prismtest/core');
    required.registerSecret('cjs-smoke-secret-value');
    assert.ok(!imported.maskSecrets('token=cjs-smoke-secret-value').includes('cjs-smoke-secret'));
  });

  it('gives prismtest (CommonJS) the same core as @prismtest/core (ESM)', async () => {
    const imported = await import('@prismtest/core');
    assert.equal(require('prismtest').launch, imported.launch);
    assert.equal(require('prismtest').registerSecret, imported.registerSecret);
  });
});

describe('prismtest', () => {
  it('marks both entries as having side effects (importing it registers drivers)', () => {
    const pkg = require('prismtest/package.json');
    assert.deepEqual(pkg.sideEffects, ['./dist/index.js', './dist/index.cjs']);
  });

  it('runs the prism CLI bin', () => {
    const pkg = require('prismtest/package.json');
    const bin = join(dirname(require.resolve('prismtest/package.json')), pkg.bin.prism);
    const result = spawnSync(process.execPath, [bin, '--version'], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.trim(), pkg.version);
  });
});
