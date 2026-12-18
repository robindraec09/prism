/* global process */
// Smoke test of the built packages from an ES module (P0-30), the counterpart of
// smoke.test.cjs. It loads every published package through node_modules and `exports` with
// import() (the `import` condition, dist/index.js) and with a require() made by createRequire
// (the `require` condition, dist/index.cjs), and checks both give the same module.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { describe, it } from 'node:test';

import PACKAGES from './packages.cjs';

const require = createRequire(import.meta.url);

for (const [name, exportName] of Object.entries(PACKAGES)) {
  describe(name, () => {
    it('resolves import to the ES module entry', () => {
      const url = import.meta.resolve(name);
      assert.ok(url.endsWith('/dist/index.js'), url);
    });

    it('loads with import() and with require() from an ES module, as one module', async () => {
      const imported = await import(name);
      const required = require(name);
      assert.notEqual(imported[exportName], undefined);
      assert.equal(imported[exportName], required[exportName]);
      assert.deepEqual(Object.keys(imported).sort(), Object.keys(required).sort());
    });
  });
}

describe('prismtest/api (subpath export)', () => {
  it('resolves import to the ES module entry and shares one module with require()', async () => {
    assert.ok(import.meta.resolve('prismtest/api').endsWith('/dist/api.js'));
    const imported = await import('prismtest/api');
    assert.equal(imported.createHttpClient, require('prismtest/api').createHttpClient);
    assert.equal(imported.createHttpClient, (await import('@prismtest/api')).createHttpClient);
  });
});

describe('module-level state (dual-package hazard)', () => {
  it('shares the driver registry between import() and require() of @prismtest/core', async () => {
    const imported = await import('@prismtest/core');
    const required = require('@prismtest/core');
    const driver = { name: 'esm-smoke', platforms: ['web'], launch: async () => undefined };
    const unregister = imported.registerDriver('esm-smoke', driver);
    try {
      assert.ok(required.registeredDrivers().includes('esm-smoke'));
    } finally {
      unregister();
    }
    assert.ok(!required.registeredDrivers().includes('esm-smoke'));
  });

  it('gives prismtest (ESM) the same core as @prismtest/core (CommonJS)', async () => {
    const prism = await import('prismtest');
    assert.equal(prism.launch, require('@prismtest/core').launch);
    assert.equal(prism.registerSecret, require('@prismtest/core').registerSecret);
  });
});

describe('prismtest', () => {
  it('runs the prism CLI bin', () => {
    const pkgPath = require.resolve('prismtest/package.json');
    const pkg = require(pkgPath);
    const bin = join(dirname(pkgPath), pkg.bin.prism);
    const result = spawnSync(process.execPath, [bin, '--version'], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.trim(), pkg.version);
  });
});
