'use strict';
// Every published package, with one runtime export that the smoke tests compare between
// require() and import(). Shared by smoke.test.cjs, smoke.test.mjs and scripts/pack-smoke.mjs,
// which fails when a package under packages/ is missing here (P0-16, P0-30).
module.exports = {
  '@prismtest/core': 'launch',
  '@prismtest/api': 'createHttpClient',
  '@prismtest/perf': 'runLoadTest',
  '@prismtest/web': 'chromium',
  '@prismtest/android': 'Adb',
  '@prismtest/ios': 'RunnerClient',
  '@prismtest/reporter-html': 'htmlReporter',
  '@prismtest/reporter-junit': 'junitReporter',
  prismtest: 'defineConfig',
};
