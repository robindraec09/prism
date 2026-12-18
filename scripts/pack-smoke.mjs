// @ts-check
/* global console, process */
/**
 * Packed-tarball smoke test (P0-30), run as `pnpm test:pack`. It tests what `pnpm publish`
 * would upload, not the workspace:
 *
 * 1. removes every published package's `dist/` and runs `pnpm build` (skipped with
 *    `--no-build`, for CI, which has just built);
 * 2. runs `pnpm pack` for each package under `packages/` that has a package.json, and checks
 *    each tarball's file list (scripts/pack-check.mjs);
 * 3. installs all tarballs with npm into two fresh projects outside the workspace, one
 *    CommonJS and one ESM, with `overrides` so the packages' dependencies on each other also
 *    resolve to the tarballs (third-party dependencies come from the registry);
 * 4. in each project runs the tests/cjs-smoke checks (`tsc` of a consumer under `node16`,
 *    `node --test` of the require/import identity and singleton checks) and `prism --version`
 *    through the installed bin;
 * 5. installs each tarball alone, with nothing else in the project's `dependencies` (the others
 *    only through `overrides`, nested, without hoisting), and loads each of its entries with
 *    `require` and `import()`: a dependency between the packages that is used but not declared
 *    fails here.
 *
 * Consumer commands run without NODE_PATH and NODE_OPTIONS (and other NODE_* variables but
 * NODE_EXTRA_CA_CERTS), so nothing resolves through global directories or is silenced by flags.
 *
 * Written for Linux, macOS and Windows; CI runs it on Linux only, so macOS and Windows are untested.
 *
 * Options: `--keep` keeps the temporary directory and prints its path; `--no-build` packs the
 * existing `dist/` instead of cleaning and rebuilding it (run `pnpm build` first).
 * See docs/design/tooling.md, "Packed-tarball smoke test".
 */
import { spawn, spawnSync } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { dirname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

import { commandLine } from './cmd-line.mjs';
import { checkTarball, importedPackages, readTarball } from './pack-check.mjs';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const smokeDir = join(root, 'tests', 'cjs-smoke');
const keep = process.argv.includes('--keep');
const noBuild = process.argv.includes('--no-build');
const isWindows = process.platform === 'win32';

class SmokeError extends Error {}

/**
 * Runs a command and throws with its output when it fails.
 *
 * @param {string} command
 * @param {string[]} args
 * @param {{ cwd: string, env?: NodeJS.ProcessEnv, what: string }} options
 * @returns {string} Standard output.
 */
function run(command, args, { cwd, env, what }) {
  const started = Date.now();
  const options = {
    cwd,
    env: env ?? process.env,
    encoding: /** @type {const} */ ('utf8'),
    maxBuffer: 64 * 1024 * 1024,
  };
  // pnpm, npm and .bin shims are .cmd files on Windows, which need a shell. Pass it one quoted
  // command line (paths may hold spaces; Node.js deprecates args together with `shell`).
  const result = isWindows
    ? spawnSync(commandLine(command, args), { ...options, shell: true })
    : spawnSync(command, args, options);
  return finish(command, args, { cwd, what, started }, result);
}

/**
 * Like {@link run}, without blocking, so independent installs can run side by side.
 *
 * @param {string} command
 * @param {string[]} args
 * @param {{ cwd: string, env?: NodeJS.ProcessEnv, what: string }} options
 * @returns {Promise<string>} Standard output.
 */
function runAsync(command, args, { cwd, env, what }) {
  const started = Date.now();
  const options = { cwd, env: env ?? process.env };
  const child = isWindows
    ? spawn(commandLine(command, args), { ...options, shell: true })
    : spawn(command, args, options);
  let stdout = '';
  let stderr = '';
  child.stdout.setEncoding('utf8').on('data', (chunk) => (stdout += chunk));
  child.stderr.setEncoding('utf8').on('data', (chunk) => (stderr += chunk));
  return new Promise((resolve, reject) => {
    /** @type {Error | undefined} */
    let error;
    child.on('error', (err) => (error = err));
    child.on('close', (status, signal) => {
      try {
        resolve(
          finish(command, args, { cwd, what, started }, { status, signal, stdout, stderr, error }),
        );
      } catch (failure) {
        reject(failure);
      }
    });
  });
}

/**
 * Logs a finished command, or throws with its output when it failed.
 *
 * @param {string} command
 * @param {string[]} args
 * @param {{ cwd: string, what: string, started: number }} context
 * @param {{ status: number | null, signal: NodeJS.Signals | null, stdout: string, stderr: string, error?: Error }} result
 * @returns {string} Standard output.
 */
function finish(command, args, { cwd, what, started }, result) {
  const seconds = ((Date.now() - started) / 1000).toFixed(1);
  if (result.status !== 0) {
    throw new SmokeError(
      `${what} failed (${[command, ...args].join(' ')} in ${cwd}, exit ${result.status ?? result.signal}):\n` +
        `${result.stdout ?? ''}${result.stderr ?? ''}${result.error ? String(result.error) : ''}`,
    );
  }
  console.log(`pack-smoke: ${what} (${seconds}s)`);
  return result.stdout;
}

/** @returns {{ dir: string, name: string }[]} Every package under packages/ with a package.json. */
function publishedPackages() {
  return readdirSync(join(root, 'packages'), { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => join(root, 'packages', entry.name))
    .filter((dir) => existsSync(join(dir, 'package.json')))
    .map((dir) => ({ dir, name: String(readJson(join(dir, 'package.json')).name) }));
}

/** @param {string} path */
function readJson(path) {
  return JSON.parse(readFileSync(path, 'utf8'));
}

/** @param {string} dir @returns {Set<string>} Paths of the files under dir, with `/`. */
function filesUnder(dir) {
  return new Set(
    readdirSync(dir, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => relative(dir, join(entry.parentPath, entry.name)).split(sep).join('/')),
  );
}

/**
 * The environment for npm: without the npm_* variables pnpm sets for its own scripts (package
 * fields, lifecycle, pnpm-only settings that npm warns about), but with network settings.
 */
function npmEnv() {
  const keepConfig =
    /^npm_config_(registry|https?_proxy|proxy|noproxy|no_proxy|cafile|ca|strict_ssl|userconfig|cache)$/i;
  /** @type {NodeJS.ProcessEnv} */
  const env = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (/^npm_/i.test(key) && !keepConfig.test(key)) continue;
    if (/^pnpm_/i.test(key)) continue;
    env[key] = value;
  }
  return {
    ...env,
    npm_config_audit: 'false',
    npm_config_fund: 'false',
    npm_config_update_notifier: 'false',
  };
}

/**
 * The environment for the consumer commands (tsc, node --test, the bin, loading the packages):
 * without NODE_PATH, which lets CommonJS `require` fall back to global directories, without
 * NODE_OPTIONS (which could preload modules or hide warnings) and without other NODE_*
 * variables, such as NODE_NO_WARNINGS, apart from NODE_EXTRA_CA_CERTS; and without the npm_* and
 * pnpm_* variables of the pnpm script. Proxy and CA variables stay.
 */
function consumerEnv() {
  /** @type {NodeJS.ProcessEnv} */
  const env = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (/^NODE_/i.test(key) && key.toUpperCase() !== 'NODE_EXTRA_CA_CERTS') continue;
    if (/^(npm|pnpm)_/i.test(key)) continue;
    env[key] = value;
  }
  return env;
}

/**
 * Writes a project's package.json and installs it with npm.
 *
 * @param {string} dir
 * @param {Record<string, unknown>} manifest
 * @param {string[]} flags Extra `npm install` flags.
 * @param {string} what
 * @returns {Promise<string>}
 */
function npmInstall(dir, manifest, flags, what) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'package.json'), JSON.stringify(manifest, null, 2));
  return runAsync(
    'npm',
    ['install', '--prefer-offline', '--no-audit', '--no-fund', '--loglevel=error', ...flags],
    { cwd: dir, env: npmEnv(), what },
  );
}

/** @param {Record<string, string>} tarballs @returns {Record<string, string>} npm specs. */
function fileSpecs(tarballs) {
  /** @type {Record<string, string>} */
  const specs = {};
  for (const [name, path] of Object.entries(tarballs)) specs[name] = `file:${path}`;
  return specs;
}

/**
 * Creates one consumer project and installs the tarballs into it.
 *
 * @param {string} dir
 * @param {'commonjs' | 'module'} type
 * @param {Record<string, string>} tarballs Package name to absolute .tgz path.
 */
async function createProject(dir, type, tarballs) {
  mkdirSync(dir, { recursive: true });
  // The smoke test files, renamed so the project's "type" decides their module format.
  const cjs = type === 'commonjs';
  copyFileSync(join(smokeDir, cjs ? 'consumer.cts' : 'consumer.mts'), join(dir, 'consumer.ts'));
  copyFileSync(
    join(smokeDir, cjs ? 'smoke.test.cjs' : 'smoke.test.mjs'),
    join(dir, 'smoke.test.js'),
  );
  copyFileSync(join(smokeDir, 'packages.cjs'), join(dir, 'packages.cjs'));
  writeFileSync(
    join(dir, 'tsconfig.json'),
    JSON.stringify(
      {
        // Same options as tests/cjs-smoke (node16, skipLibCheck off). Node's types come from the
        // workspace, so the project needs nothing but the tarballs.
        extends: join(smokeDir, 'tsconfig.json'),
        compilerOptions: { typeRoots: [join(root, 'node_modules', '@types')] },
        files: ['consumer.ts'],
      },
      null,
      2,
    ),
  );
  const specs = fileSpecs(tarballs);
  await npmInstall(
    dir,
    {
      name: `prism-pack-smoke-${type}`,
      private: true,
      type,
      dependencies: specs,
      // Dependencies between the packages (prismtest → @prismtest/core, …) resolve to the
      // tarballs too, never to the registry or the workspace.
      overrides: specs,
    },
    [],
    `npm install of the tarballs (${type} project)`,
  );
}

/**
 * Installs one package's tarball alone, in a CommonJS project whose `dependencies` hold only that
 * package. The others are reachable only through its declared dependencies (`overrides` point
 * them at the tarballs), and `--install-strategy=nested` keeps npm from hoisting them to the
 * project's node_modules.
 *
 * @param {string} dir
 * @param {string} name
 * @param {Record<string, string>} tarballs Package name to absolute .tgz path.
 * @returns {Promise<string>}
 */
function installIsolated(dir, name, tarballs) {
  const specs = fileSpecs(tarballs);
  return npmInstall(
    dir,
    {
      name: 'prism-pack-smoke-isolated',
      private: true,
      type: 'commonjs',
      dependencies: { [name]: specs[name] },
      overrides: specs,
    },
    ['--install-strategy=nested'],
    `npm install of ${name} alone`,
  );
}

/**
 * Tests a package installed by {@link installIsolated}: every package its compiled files import
 * (also lazily) is installed where Node.js finds it ({@link checkReachable}), every entry of its
 * `exports` loads with `require` and `import()`, silently (no require(esm) ExperimentalWarning
 * on Node 22.12), and for prismtest `prism --version` runs. A package that uses another without
 * declaring it fails here.
 *
 * @param {string} dir
 * @param {string} name
 * @param {string} version Expected `prism --version` output.
 */
function testIsolated(dir, name, version) {
  const installed = join(dir, 'node_modules', ...name.split('/'));
  if (lstatSync(installed).isSymbolicLink()) {
    throw new SmokeError(
      `${name} in ${dir} is a link to ${realpathSync(installed)}, not its tarball.`,
    );
  }
  checkReachable(dir, installed);
  /** @type {Record<string, unknown>} */
  const exportsMap = readJson(join(installed, 'package.json')).exports ?? { '.': null };
  const entries = Object.keys(exportsMap)
    .filter((key) => key !== './package.json')
    .map((key) => (key === '.' ? name : `${name}/${key.slice(2)}`));
  writeFileSync(
    join(dir, 'load.cjs'),
    [
      "'use strict';",
      `const entries = ${JSON.stringify(entries)};`,
      'for (const entry of entries) require(entry);',
      '(async () => {',
      '  for (const entry of entries) await import(entry);',
      '})().catch((error) => {',
      '  console.error(error);',
      '  process.exitCode = 1;',
      '});',
      '',
    ].join('\n'),
  );
  const started = Date.now();
  const result = spawnSync(process.execPath, ['load.cjs'], {
    cwd: dir,
    env: consumerEnv(),
    encoding: 'utf8',
  });
  if (result.status !== 0 || result.stderr.trim() !== '') {
    throw new SmokeError(
      `Loading ${entries.join(', ')} with only ${name} in dependencies failed or was not silent ` +
        `(exit ${result.status}). A package it uses may be missing from its dependencies:\n` +
        result.stderr,
    );
  }
  console.log(
    `pack-smoke: require and import of ${entries.join(', ')} with only ${name} installed ` +
      `(${((Date.now() - started) / 1000).toFixed(1)}s)`,
  );
  if (name === 'prismtest') checkBin(dir, `${name} alone`, version);
}

/**
 * Checks that every package each compiled file of an installed package imports (also lazily,
 * with `import()`, which loading the entries does not reach) can be found from that file the way
 * Node.js looks it up: in a `node_modules` directory of the file's folder or one above it.
 *
 * @param {string} dir Project directory.
 * @param {string} installed Directory of the installed package.
 */
function checkReachable(dir, installed) {
  const name = String(readJson(join(installed, 'package.json')).name);
  /** @type {string[]} */
  const missing = [];
  for (const file of filesUnder(join(installed, 'dist'))) {
    if (!/\.(c?js|d\.c?ts)$/.test(file)) continue;
    const path = join(installed, 'dist', file);
    for (const imported of importedPackages(readFileSync(path, 'utf8'))) {
      if (imported === name) continue;
      let folder = dirname(path);
      let found = false;
      for (;;) {
        if (existsSync(join(folder, 'node_modules', ...imported.split('/'), 'package.json'))) {
          found = true;
          break;
        }
        const parent = dirname(folder);
        if (parent === folder || !parent.startsWith(dir)) break;
        folder = parent;
      }
      if (!found) missing.push(`dist/${file} imports ${imported}`);
    }
  }
  if (missing.length > 0) {
    throw new SmokeError(
      `With only ${name} in dependencies, these imports find no installed package ` +
        `(declare them in its package.json dependencies):\n- ${missing.join('\n- ')}`,
    );
  }
}

/**
 * Runs `prism --version` through the project's installed bin.
 *
 * @param {string} dir
 * @param {string} label
 * @param {string} version
 */
function checkBin(dir, label, version) {
  const out = run(
    join(dir, 'node_modules', '.bin', isWindows ? 'prism.cmd' : 'prism'),
    ['--version'],
    {
      cwd: dir,
      env: consumerEnv(),
      what: `prism --version through the installed bin (${label})`,
    },
  );
  if (out.trim() !== version) {
    throw new SmokeError(`prism --version printed "${out.trim()}", expected "${version}".`);
  }
}

/**
 * Checks that every package is installed from its tarball into the project (a real directory,
 * not a link to the workspace) and that there is exactly one copy of each.
 *
 * @param {string} dir
 * @param {string[]} names
 */
function checkInstalled(dir, names) {
  /** @type {Map<string, string[]>} */
  const copies = new Map();
  /** @param {string} modules */
  const scan = (modules) => {
    if (!existsSync(modules)) return;
    for (const entry of readdirSync(modules)) {
      const scoped = entry.startsWith('@');
      const candidates = scoped
        ? readdirSync(join(modules, entry)).map((inner) => join(modules, entry, inner))
        : [join(modules, entry)];
      for (const path of candidates) {
        const manifest = join(path, 'package.json');
        if (!existsSync(manifest)) continue;
        const name = String(readJson(manifest).name);
        copies.set(name, [...(copies.get(name) ?? []), path]);
        scan(join(path, 'node_modules'));
      }
    }
  };
  scan(join(dir, 'node_modules'));
  const project = realpathSync(dir);
  for (const name of names) {
    const found = copies.get(name) ?? [];
    if (found.length !== 1) {
      throw new SmokeError(
        `${name} is installed ${found.length} times in ${dir} (${found.join(', ')}); ` +
          'expected exactly one copy from its tarball.',
      );
    }
    const path = /** @type {string} */ (found[0]);
    if (lstatSync(path).isSymbolicLink() || !realpathSync(path).startsWith(project + sep)) {
      throw new SmokeError(
        `${name} in ${dir} is a link to ${realpathSync(path)}, not its tarball.`,
      );
    }
  }
}

/**
 * Runs the consumer checks in one project.
 *
 * @param {string} dir
 * @param {'commonjs' | 'module'} type
 * @param {string} version Expected `prism --version` output.
 */
function testProject(dir, type, version) {
  const tsc = join(root, 'node_modules', 'typescript', 'bin', 'tsc');
  const env = consumerEnv();
  run(process.execPath, [tsc, '-p', 'tsconfig.json'], {
    cwd: dir,
    env,
    what: `tsc of the ${type} consumer (node16)`,
  });
  run(process.execPath, ['--test', 'smoke.test.js'], {
    cwd: dir,
    env,
    what: `require/import identity and singleton checks (${type} project)`,
  });
  checkBin(dir, `${type} project`, version);
  // Loading must be silent. In the CommonJS project this checks that require(esm) from under
  // node_modules prints no ExperimentalWarning on Node 22.12 (docs/design/tooling.md); import()
  // never prints it, so the ESM project only checks for other output.
  const loader =
    type === 'commonjs' ? "require('prismtest')" : "import('prismtest').then(() => undefined)";
  const result = spawnSync(process.execPath, ['-e', loader], { cwd: dir, env, encoding: 'utf8' });
  if (result.status !== 0 || result.stderr.trim() !== '') {
    throw new SmokeError(
      `Loading prismtest in the ${type} project was not silent (exit ${result.status}):\n${result.stderr}`,
    );
  }
}

async function main() {
  const started = Date.now();
  const packages = publishedPackages();
  const require = createRequire(import.meta.url);
  /** @type {Record<string, string>} */
  const smokeList = require(join(smokeDir, 'packages.cjs'));
  const names = packages.map((pkg) => pkg.name);
  const missing = names.filter((name) => !(name in smokeList));
  const extra = Object.keys(smokeList).filter((name) => !names.includes(name));
  if (missing.length > 0 || extra.length > 0) {
    throw new SmokeError(
      'tests/cjs-smoke/packages.cjs must list exactly the packages under packages/. ' +
        (missing.length > 0 ? `Add: ${missing.join(', ')}. ` : '') +
        (extra.length > 0 ? `Remove: ${extra.join(', ')}.` : ''),
    );
  }

  if (noBuild) {
    const unbuilt = packages.filter(({ dir }) => !existsSync(join(dir, 'dist')));
    if (unbuilt.length > 0) {
      throw new SmokeError(
        `--no-build, but ${unbuilt.map((pkg) => pkg.name).join(', ')} ha${unbuilt.length === 1 ? 's' : 've'} no dist/. ` +
          'Run pnpm build first, or drop --no-build to build from a clean dist/.',
      );
    }
    console.log('pack-smoke: --no-build, packing the existing dist/ (pnpm build cleans it)');
  } else {
    for (const { dir } of packages) rmSync(join(dir, 'dist'), { recursive: true, force: true });
    run('pnpm', ['build'], { cwd: root, what: 'pnpm build from a clean dist/' });
  }

  const temp = mkdtempSync(join(realpathSync(tmpdir()), 'prism-pack-smoke-'));
  try {
    /** @type {Record<string, string>} */
    const tarballs = {};
    /** @type {string[]} */
    const problems = [];
    let version = '';
    for (const { dir, name } of packages) {
      const destination = join(temp, 'tarballs');
      const out = run('pnpm', ['pack', '--json', '--pack-destination', destination], {
        cwd: dir,
        what: `pnpm pack ${name}`,
      });
      const filename = String(JSON.parse(out).filename);
      tarballs[name] = filename;
      const files = readTarball(readFileSync(filename));
      problems.push(...checkTarball(files, { sources: filesUnder(join(dir, 'src')) }));
      if (name === 'prismtest') version = String(readJson(join(dir, 'package.json')).version);
    }
    if (problems.length > 0) {
      const shown = problems.slice(0, 25);
      const more =
        problems.length > shown.length ? `\n- … and ${problems.length - shown.length} more` : '';
      throw new SmokeError(
        `The packed tarballs have ${problems.length} problem(s):\n- ${shown.join('\n- ')}${more}`,
      );
    }
    console.log(`pack-smoke: file lists of ${packages.length} tarballs are as intended`);

    for (const type of /** @type {const} */ (['commonjs', 'module'])) {
      const dir = join(temp, type === 'commonjs' ? 'cjs-project' : 'esm-project');
      await createProject(dir, type, tarballs);
      checkInstalled(dir, names);
      testProject(dir, type, version);
    }
    const isolatedDir = (/** @type {string} */ name) =>
      join(temp, 'isolated', name.replace(/[@/]/g, '_'));
    // The installs are independent: run them side by side, then test one by one. Wait for all of
    // them even when one fails, so none is still writing to the temporary directory when it is
    // removed, and report every failure.
    const installs = await Promise.allSettled(
      names.map((name) => installIsolated(isolatedDir(name), name, tarballs)),
    );
    const failed = installs.flatMap((result) =>
      result.status === 'rejected' ? [/** @type {unknown} */ (result.reason)] : [],
    );
    if (failed.length === 1) throw failed[0];
    if (failed.length > 1) {
      throw new SmokeError(
        `${failed.length} of ${names.length} installs of a package alone failed:\n\n` +
          failed
            .map((error) => (error instanceof Error ? error.message : String(error)))
            .join('\n\n'),
      );
    }
    for (const name of names) testIsolated(isolatedDir(name), name, version);
    const seconds = ((Date.now() - started) / 1000).toFixed(1);
    console.log(
      `pack-smoke: passed for ${names.join(', ')} on Node.js ${process.version} (${seconds}s)`,
    );
  } finally {
    if (keep) console.log(`pack-smoke: kept ${temp}`);
    else rmSync(temp, { recursive: true, force: true, maxRetries: 3 });
  }
}

main().catch((error) => {
  console.error(error instanceof SmokeError ? `pack-smoke failed: ${error.message}` : error);
  process.exitCode = 1;
});
