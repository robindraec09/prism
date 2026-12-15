// @ts-check
/* global console, process */
/**
 * Packed-tarball smoke test (P0-30), run as `pnpm test:pack`. It tests what `pnpm publish`
 * would upload, not the workspace:
 *
 * 1. removes every published package's `dist/` and runs `pnpm build`;
 * 2. runs `pnpm pack` for each package under `packages/` that has a package.json, and checks
 *    each tarball's file list (scripts/pack-check.mjs);
 * 3. installs all tarballs with npm into two fresh projects outside the workspace, one
 *    CommonJS and one ESM, with `overrides` so the packages' dependencies on each other also
 *    resolve to the tarballs (third-party dependencies come from the registry);
 * 4. in each project runs the tests/cjs-smoke checks (`tsc` of a consumer under `node16`,
 *    `node --test` of the require/import identity and singleton checks) and `prism --version`
 *    through the installed bin.
 *
 * Options: `--keep` keeps the temporary directory and prints its path.
 * See docs/design/tooling.md, "Packed-tarball smoke test".
 */
import { spawnSync } from 'node:child_process';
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

import { checkTarball, readTarball } from './pack-check.mjs';

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const smokeDir = join(root, 'tests', 'cjs-smoke');
const keep = process.argv.includes('--keep');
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
  const result = spawnSync(command, args, {
    cwd,
    env: env ?? process.env,
    encoding: 'utf8',
    // pnpm, npm and .bin shims are .cmd files on Windows.
    shell: isWindows,
    maxBuffer: 64 * 1024 * 1024,
  });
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
 * Creates one consumer project and installs the tarballs into it.
 *
 * @param {string} dir
 * @param {'commonjs' | 'module'} type
 * @param {Record<string, string>} tarballs Package name to absolute .tgz path.
 */
function createProject(dir, type, tarballs) {
  mkdirSync(dir, { recursive: true });
  /** @type {Record<string, string>} */
  const specs = {};
  for (const [name, path] of Object.entries(tarballs)) specs[name] = `file:${path}`;
  writeFileSync(
    join(dir, 'package.json'),
    JSON.stringify(
      {
        name: `prism-pack-smoke-${type}`,
        private: true,
        type,
        dependencies: specs,
        // Dependencies between the packages (prismtest → @prismtest/core, …) resolve to the
        // tarballs too, never to the registry or the workspace.
        overrides: specs,
      },
      null,
      2,
    ),
  );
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
  run('npm', ['install', '--prefer-offline', '--no-audit', '--no-fund', '--loglevel=error'], {
    cwd: dir,
    env: npmEnv(),
    what: `npm install of the tarballs (${type} project)`,
  });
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
    if (lstatSync(path).isSymbolicLink() || !realpathSync(path).startsWith(project)) {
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
  run(process.execPath, [tsc, '-p', 'tsconfig.json'], {
    cwd: dir,
    what: `tsc of the ${type} consumer (node16)`,
  });
  run(process.execPath, ['--test', 'smoke.test.js'], {
    cwd: dir,
    what: `require/import identity and singleton checks (${type} project)`,
  });
  const out = run(
    join(dir, 'node_modules', '.bin', isWindows ? 'prism.cmd' : 'prism'),
    ['--version'],
    {
      cwd: dir,
      what: `prism --version through the installed bin (${type} project)`,
    },
  );
  if (out.trim() !== version) {
    throw new SmokeError(`prism --version printed "${out.trim()}", expected "${version}".`);
  }
  // Loading from node_modules must be silent, even on Node 22.12 where require(esm) from
  // outside node_modules prints an ExperimentalWarning (docs/design/tooling.md).
  const loader =
    type === 'commonjs' ? "require('prismtest')" : "import('prismtest').then(() => undefined)";
  const result = spawnSync(process.execPath, ['-e', loader], { cwd: dir, encoding: 'utf8' });
  if (result.status !== 0 || result.stderr.trim() !== '') {
    throw new SmokeError(
      `Loading prismtest in the ${type} project was not silent (exit ${result.status}):\n${result.stderr}`,
    );
  }
}

function main() {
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

  for (const { dir } of packages) rmSync(join(dir, 'dist'), { recursive: true, force: true });
  run('pnpm', ['build'], { cwd: root, what: 'pnpm build from a clean dist/' });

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
      createProject(dir, type, tarballs);
      checkInstalled(dir, names);
      testProject(dir, type, version);
    }
    const seconds = ((Date.now() - started) / 1000).toFixed(1);
    console.log(
      `pack-smoke: passed for ${names.join(', ')} on Node.js ${process.version} (${seconds}s)`,
    );
  } finally {
    if (keep) console.log(`pack-smoke: kept ${temp}`);
    else rmSync(temp, { recursive: true, force: true });
  }
}

try {
  main();
} catch (error) {
  console.error(error instanceof SmokeError ? `pack-smoke failed: ${error.message}` : error);
  process.exitCode = 1;
}
