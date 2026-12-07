import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { RunError, RunResult, TestCaseResult } from '@prismtest/core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { EXIT_CODES, exitCodeFor, runCli } from './main.js';

const base: RunResult = {
  status: 'passed',
  tests: [],
  errors: [],
  stats: { total: 0, passed: 0, failed: 0, flaky: 0, skipped: 0 },
  startTime: 0,
  durationMs: 1,
  testDir: '/repo',
  files: [],
  workers: 1,
};
const aTest = { id: 'a#0', outcome: 'failed' } as unknown as TestCaseResult;
const setupError: RunError = {
  error: { name: 'PrismError', code: 'invalid-request', message: 'No test files found in /repo' },
};
const crash: RunError = { error: { name: 'Error', message: 'worker exited' } };

describe('exitCodeFor', () => {
  it.each([
    ['passed (flaky included)', { status: 'passed' }, 0],
    ['failed tests', { status: 'failed', tests: [aTest] }, 1],
    ['a run error after tests', { status: 'failed', tests: [aTest], errors: [setupError] }, 1],
    ['a crash with no tests', { status: 'failed', errors: [crash] }, 1],
    ['no test files', { status: 'failed', errors: [setupError] }, 2],
    ['setup and crash errors', { status: 'failed', errors: [setupError, crash] }, 1],
  ] as const)('%s', (_name, patch, code) => {
    expect(exitCodeFor({ ...base, ...patch } as RunResult)).toBe(code);
  });

  it('has named codes', () => {
    expect(EXIT_CODES).toEqual({ ok: 0, failed: 1, usage: 2 });
  });
});

describe('runCli', () => {
  let dir = '';
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'prism-main-'));
  });
  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  async function cli(argv: string[], cwd = dir) {
    const out: string[] = [];
    const err: string[] = [];
    const code = await runCli(argv, {
      stdout: { write: (t) => out.push(t) },
      stderr: { write: (t) => err.push(t) },
      cwd,
      env: {},
    });
    return { code, out: out.join(''), err: err.join('') };
  }

  it('prints usage: to stderr with code 2 without a command, to stdout with --help', async () => {
    const none = await cli([]);
    expect(none.code).toBe(2);
    expect(none.err).toContain('Usage: prism <command>');
    for (const flag of ['--help', '-h', 'help']) {
      const help = await cli([flag]);
      expect(help.code).toBe(0);
      expect(help.out).toContain('Commands:\n  test');
    }
  });

  it('prints the version', async () => {
    const { code, out } = await cli(['--version']);
    expect(code).toBe(0);
    expect(out).toMatch(/^\d+\.\d+\.\d+/);
  });

  it('rejects an unknown command with code 2', async () => {
    const { code, err } = await cli(['tset']);
    expect(code).toBe(2);
    expect(err).toBe('Unknown command "tset". Prism has: test, doctor.\nRun "prism --help" for usage.\n');
  });

  it('prints the help of test and doctor', async () => {
    const test = await cli(['test', '--help']);
    expect(test.code).toBe(0);
    expect(test.out).toContain('Usage: prism test [options] [filters...]');
    const doctor = await cli(['doctor', '-h']);
    expect(doctor.code).toBe(0);
    expect(doctor.out).toContain('Usage: prism doctor [options]');
  });

  it('exits 2 on usage errors, before loading anything', async () => {
    const { code, err } = await cli(['test', '--workers', '0']);
    expect(code).toBe(2);
    expect(err).toMatch(/^Error: Option --workers must be a whole number >= 1/);
    expect(err).toContain('Run "prism test --help" for usage.');
    expect((await cli(['doctor', '--require', 'tv'])).code).toBe(2);
  });

  it('exits 2 on config errors, and on options runTests rejects', async () => {
    const bad = join(dir, 'bad');
    await mkdir(bad);
    await writeFile(join(bad, 'prism.config.mjs'), 'export default { reporters: ["xml"] };');
    const config = await cli(['test'], bad);
    expect(config.code).toBe(2);
    expect(config.err).toContain('reporters[0] is "xml"');
    expect(config.err).not.toContain('--help');

    const missing = await cli(['test', '--config', 'nope.mjs']);
    expect(missing.code).toBe(2);
    expect(missing.err).toContain('does not exist');

    const range = join(dir, 'range');
    await mkdir(range);
    await writeFile(join(range, 'prism.config.mjs'), 'export default { workerWatchdogMs: -1 };');
    const rejected = await cli(['test'], range);
    expect(rejected.code).toBe(2);
    expect(rejected.err).toContain('workerWatchdogMs must be a finite number');
  });

  it('exits 2 when no test file matches, and says why without the list reporter', async () => {
    const empty = join(dir, 'empty');
    await mkdir(empty);
    const listed = await cli(['test'], empty);
    expect(listed.code).toBe(2);
    expect(listed.out).toContain('No test files found in');
    const quiet = await cli(['test', '--reporter', 'junit'], empty);
    expect(quiet.code).toBe(2);
    expect(quiet.err).toContain('No test files found in');
  });
});
