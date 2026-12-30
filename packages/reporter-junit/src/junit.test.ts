import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  runTests,
  type RunResult,
  type TestAttemptResult,
  type TestCaseResult,
} from '@prismtest/core';

import { escapeXml, junitReporter, toJUnitXml } from './junit.js';

const attempt = (over: Partial<TestAttemptResult> = {}): TestAttemptResult => ({
  attempt: 0,
  status: 'passed',
  durationMs: 1_500,
  startTime: Date.UTC(2026, 11, 3, 10, 0, 0),
  errors: [],
  workerIndex: 0,
  stdout: [],
  stderr: [],
  ...over,
});

const testCase = (over: Partial<TestCaseResult>): TestCaseResult => ({
  id: 'cart.test.ts#0',
  file: '/repo/tests/cart.test.ts',
  relativeFile: 'cart.test.ts',
  title: 'adds',
  titlePath: ['cart', 'adds'],
  location: { file: '/repo/tests/cart.test.ts', line: 7, column: 3 },
  retries: 0,
  timeoutMs: 30_000,
  outcome: 'passed',
  attempts: [attempt()],
  durationMs: 1_500,
  ...over,
});

const assertion = {
  name: 'PrismAssertionError',
  message: 'expect(testId="total").toHaveText("Paid") failed after 5.0s.\nSecond line.',
  code: 'assertion-failed',
  isAssertion: true,
  matcher: 'toHaveText',
  expected: "'Paid'",
  actual: "'Pending'",
  stack: 'PrismAssertionError: expect…\n    at t (file:///repo/tests/cart.test.ts:9:5)',
};

const result = (over: Partial<RunResult>): RunResult => ({
  status: 'failed',
  tests: [],
  errors: [],
  stats: { total: 0, passed: 0, failed: 0, flaky: 0, skipped: 0 },
  startTime: Date.UTC(2026, 11, 3, 10, 0, 0),
  durationMs: 4_321,
  testDir: '/repo/tests',
  files: [],
  workers: 1,
  ...over,
});

describe('toJUnitXml', () => {
  const xml = toJUnitXml(
    result({
      tests: [
        testCase({ attempts: [attempt({ stdout: ['hello <world>\n'] })] }),
        testCase({
          id: 'cart.test.ts#1',
          title: 'pays',
          titlePath: ['cart', 'pays'],
          outcome: 'failed',
          retries: 1,
          attempts: [
            attempt({ status: 'failed', errors: [assertion] }),
            attempt({ attempt: 1, status: 'failed', errors: [assertion] }),
          ],
          durationMs: 3_000,
        }),
        testCase({
          id: 'cart.test.ts#2',
          title: 'flaky',
          titlePath: ['flaky'],
          outcome: 'flaky',
          attempts: [
            attempt({
              status: 'timedOut',
              errors: [
                {
                  name: 'PrismError',
                  code: 'timeout',
                  message: 'Test "flaky" timed out after 30.0s.',
                },
              ],
              stdout: ['first try\n'],
            }),
            attempt({ attempt: 1 }),
          ],
        }),
        testCase({
          id: 'other.test.ts#0',
          relativeFile: 'other.test.ts',
          title: 'later',
          titlePath: ['later'],
          outcome: 'skipped',
          attempts: [attempt({ status: 'skipped', durationMs: 0 })],
          durationMs: 0,
        }),
        testCase({
          id: 'other.test.ts#1',
          relativeFile: 'other.test.ts',
          title: 'crashes',
          titlePath: ['crashes'],
          outcome: 'failed',
          attempts: [
            attempt({
              status: 'failed',
              errors: [{ name: 'TypeError', message: 'x is undefined' }],
            }),
          ],
        }),
      ],
      errors: [
        {
          file: '/repo/tests/broken.test.ts',
          relativeFile: 'broken.test.ts',
          error: { name: 'SyntaxError', message: 'Could not load the test file: Unexpected token' },
        },
        { error: { name: 'PrismError', message: 'A reporter failed: disk full' } },
      ],
    }),
    { suiteName: 'e2e' },
  );

  it('writes the root element with totals over all suites', () => {
    expect(xml.startsWith('<?xml version="1.0" encoding="UTF-8"?>\n')).toBe(true);
    expect(xml).toContain(
      '<testsuites name="e2e" tests="7" failures="1" errors="3" skipped="1" time="4.321" timestamp="2026-12-03T10:00:00">',
    );
  });

  it('writes one testsuite per file, with counts', () => {
    expect(xml).toMatch(
      /<testsuite name="cart\.test\.ts" tests="3" failures="1" errors="0" skipped="0" time="6\.000" timestamp="2026-12-03T10:00:00">/,
    );
    expect(xml).toContain(
      '<testsuite name="other.test.ts" tests="2" failures="0" errors="1" skipped="1"',
    );
  });

  it('writes a passing test with its location and escaped output', () => {
    expect(xml).toContain(
      '<testcase name="cart › adds" classname="cart.test.ts" time="1.500" file="cart.test.ts" line="7">',
    );
    expect(xml).toContain('<system-out>hello &lt;world&gt;\n</system-out>');
  });

  it('writes an assertion as <failure> with Expected and Received, and earlier attempts as rerunFailure', () => {
    expect(xml).toContain(
      '<failure message="expect(testId=&quot;total&quot;).toHaveText(&quot;Paid&quot;) failed after 5.0s." type="assertion-failed">',
    );
    expect(xml).toContain('Expected: &apos;Paid&apos;\nReceived: &apos;Pending&apos;');
    expect(xml).toContain('<rerunFailure message="expect(testId=');
    expect(xml).toContain('<property name="prism.outcome" value="failed"/>');
    expect(xml).toContain('<property name="prism.attempts" value="2"/>');
  });

  it('writes a flaky test as passed with a flakyError for the timed-out attempt', () => {
    const flaky = xml.slice(
      xml.indexOf('<testcase name="flaky"'),
      xml.indexOf('</testcase>', xml.indexOf('<testcase name="flaky"')),
    );
    expect(flaky).toContain(
      '<flakyError message="Test &quot;flaky&quot; timed out after 30.0s." type="timeout">',
    );
    expect(flaky).toContain('<stackTrace>Attempt 1 timed out.');
    expect(flaky).toContain('<system-out>first try\n</system-out>');
    expect(flaky).not.toContain('<failure');
    expect(flaky).not.toContain('<error');
  });

  it('writes skipped tests, non-assertion errors and run errors', () => {
    expect(xml).toContain('<skipped/>');
    expect(xml).toContain(
      '<error message="x is undefined" type="TypeError">TypeError: x is undefined</error>',
    );
    expect(xml).toContain('<testsuite name="broken.test.ts" tests="1" failures="0" errors="1"');
    expect(xml).toContain(
      '<testcase name="[run error]" classname="broken.test.ts" time="0.000" file="broken.test.ts">',
    );
    expect(xml).toContain('<testsuite name="Prism run" tests="1"');
  });
});

describe('toJUnitXml edge cases', () => {
  it('puts the first run of a failed test in <failure> and later runs in rerun elements', () => {
    const xml = toJUnitXml(
      result({
        tests: [
          testCase({
            outcome: 'failed',
            attempts: [
              attempt({ status: 'failed', errors: [assertion], stdout: ['run 1\n'] }),
              attempt({
                attempt: 1,
                status: 'failed',
                errors: [{ name: 'TypeError', message: 'x is undefined' }],
                stdout: ['run 2\n'],
              }),
            ],
          }),
        ],
      }),
    );
    expect(xml).toContain('failures="1" errors="0"');
    expect(xml.indexOf('<failure ')).toBeLessThan(xml.indexOf('<rerunError '));
    expect(xml).toContain('<rerunError message="x is undefined" type="TypeError">');
    // The testcase's own output is the first run's, like its <failure>.
    expect(xml).toContain('</rerunError>\n      <system-out>run 1\n</system-out>');
  });

  it('keeps counts and elements consistent for a failed test without attempts', () => {
    const xml = toJUnitXml(result({ tests: [testCase({ outcome: 'failed', attempts: [] })] }));
    expect(xml).toContain('tests="1" failures="0" errors="1"');
    expect(xml).toContain(
      '<error message="The test failed without a recorded attempt." type="Error">',
    );
  });

  it('writes hostname only when asked', () => {
    const run = result({ tests: [testCase({})] });
    expect(toJUnitXml(run)).not.toContain('hostname=');
    expect(toJUnitXml(run, { hostname: 'ci-runner-7' })).toContain('hostname="ci-runner-7"');
    expect(toJUnitXml(run, { hostname: true })).toMatch(/hostname="[^"]+"/);
  });
});

describe('toJUnitXml with projects (runner.md §5.3)', () => {
  const xml = toJUnitXml(
    result({
      projects: ['chromium', 'firefox'],
      tests: [
        testCase({ id: 'cart.test.ts#0@chromium', project: 'chromium' }),
        testCase({
          id: 'cart.test.ts#0@firefox',
          project: 'firefox',
          outcome: 'failed',
          attempts: [attempt({ status: 'failed', errors: [assertion] })],
        }),
      ],
      errors: [
        {
          project: 'firefox',
          relativeFile: 'broken.test.ts',
          error: { name: 'SyntaxError', message: 'Unexpected token' },
        },
      ],
    }),
  );

  it('writes one testsuite per project and file, named with the project', () => {
    expect(xml).toContain(
      '<testsuite name="chromium › cart.test.ts" tests="1" failures="0" errors="0" skipped="0"',
    );
    expect(xml).toContain(
      '<testsuite name="firefox › cart.test.ts" tests="1" failures="1" errors="0" skipped="0"',
    );
    expect(xml).toContain('<testsuite name="firefox › broken.test.ts" tests="1"');
  });

  it('puts the project into the class name of each test case and run error', () => {
    expect(xml).toContain('<testcase name="cart › adds" classname="chromium › cart.test.ts"');
    expect(xml).toContain('<testcase name="cart › adds" classname="firefox › cart.test.ts"');
    expect(xml).toContain('<testcase name="[run error]" classname="firefox › broken.test.ts"');
    // The file attribute stays the plain path, for tools that link to the source.
    expect(xml).not.toContain('file="chromium');
  });
});

describe('escapeXml', () => {
  it('escapes markup, strips ANSI colours and drops characters XML forbids', () => {
    const esc = String.fromCharCode(27);
    const nul = String.fromCharCode(0);
    expect(escapeXml(`<a href="x">&'</a>`)).toBe(
      '&lt;a href=&quot;x&quot;&gt;&amp;&apos;&lt;/a&gt;',
    );
    expect(escapeXml(`${esc}[31mred${esc}[0m`)).toBe('red');
    // Private parameters ("?") and non-letter final bytes ("~", "@") end a sequence too.
    expect(escapeXml(`${esc}[?25lhidden${esc}[1;2~ ${esc}[2@x`)).toBe('hidden x');
    // An unfinished sequence loses only the ESC.
    expect(escapeXml(`${esc}[12`)).toBe('[12');
    expect(escapeXml(`a${nul}b\tc\n`)).toBe('ab\tc\n');
    expect(escapeXml('emoji \u{1F600} lone \uD800 end')).toBe('emoji \u{1F600} lone  end');
  });
});

describe('junitReporter with a real multi-worker run', () => {
  const CORE = new URL('../../core/src/index.ts', import.meta.url).href;
  const SECRET = 'pw-Zx81-secret';
  let dir = '';
  let xml = '';

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'prism-junit-'));
    await writeFile(
      join(dir, 'a.test.mjs'),
      `import { PrismAssertionError, test } from '${CORE}';
test('flaky', (_, testInfo) => { if (testInfo.retry === 0) throw new Error('first'); });
test('asserts', () => {
  throw new PrismAssertionError({ message: 'toHaveCount failed.', matcher: 'toHaveCount', negated: false, expected: 3, actual: 2 });
});
`,
    );
    await writeFile(
      join(dir, 'b.test.mjs'),
      `import { act, test } from '${CORE}';
test('types a password', async () => {
  const session = { capabilities: new Set(), type: async () => ({}) };
  await act(session, undefined, { kind: 'type', text: '${SECRET}', secret: true });
  console.log('password is ${SECRET}');
  throw new Error('rejected ${SECRET}');
});
`,
    );
    const outputFile = join(dir, 'out', 'junit.xml');
    await runTests({
      testDir: dir,
      workers: 2,
      retries: 1,
      reporters: [junitReporter({ outputFile })],
    });
    xml = await readFile(outputFile, 'utf8');
  }, 60_000);

  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('writes expected/actual, flaky attempts and errors from the workers', () => {
    expect(xml).toContain('<testsuites name="Prism" tests="3" failures="1" errors="1" skipped="0"');
    expect(xml).toContain('Expected: 3\nReceived: 2');
    expect(xml).toContain('<flakyError message="first" type="Error">');
    expect(xml).toContain('<error message="rejected ***" type="Error">');
  });

  it('never contains text typed with secret: true', () => {
    expect(xml).toContain('password is ***');
    expect(xml).not.toContain(SECRET);
  });
});
