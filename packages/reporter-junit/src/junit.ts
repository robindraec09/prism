import { mkdir, writeFile } from 'node:fs/promises';
import { hostname } from 'node:os';
import { dirname, resolve } from 'node:path';

import {
  formatTestError,
  type Reporter,
  type RunError,
  type RunResult,
  type SerializedError,
  type TestAttemptResult,
  type TestCaseResult,
} from '@prismtest/core';

/**
 * Options of {@link junitReporter}.
 *
 * @example
 * ```ts
 * import type { JUnitReporterOptions } from '@prismtest/reporter-junit';
 *
 * const options: JUnitReporterOptions = { outputFile: 'reports/junit.xml', suiteName: 'e2e' };
 * ```
 */
export interface JUnitReporterOptions {
  /** Where to write the XML; relative paths are resolved from the current directory. Default: `test-results/junit.xml`. */
  readonly outputFile?: string;
  /** `name` of the root `<testsuites>` element. Default: `Prism`. */
  readonly suiteName?: string;
  /**
   * `hostname` attribute of each `<testsuite>`: `true` for this machine's
   * name, or a string. Off by default, because a report shared outside the
   * team should not reveal machine names.
   */
  readonly hostname?: boolean | string;
}

/**
 * A reporter that writes a JUnit XML file when the run ends (RUN-3), in the
 * Surefire flavour CI servers read: one `<testsuite>` per file, `<failure>`
 * for assertion failures and `<error>` for other errors (both with
 * `Expected:`/`Received:` for assertions), `<skipped/>`. As in Surefire, a
 * test that failed every attempt has its first run in `<failure>`/`<error>`
 * and later runs in `<rerunFailure>`/`<rerunError>`; a test that passed after
 * failing has its failed runs in `<flakyFailure>`/`<flakyError>`. With
 * runner projects, each suite is one project's file and its name and the
 * test case class names start with the project (`firefox › cart.test.ts`).
 * Text is already masked by the runner.
 *
 * @param options - Output file and root suite name.
 * @returns A reporter for `runTests({ reporters })`.
 *
 * @example
 * ```ts
 * import { runTests } from '@prismtest/core';
 * import { junitReporter } from '@prismtest/reporter-junit';
 *
 * await runTests({
 *   testDir: 'tests',
 *   reporters: [junitReporter({ outputFile: 'test-results/junit.xml' })],
 * });
 * ```
 */
export function junitReporter(options: JUnitReporterOptions = {}): Reporter {
  const outputFile = resolve(options.outputFile ?? 'test-results/junit.xml');
  return {
    async onEnd(result) {
      await mkdir(dirname(outputFile), { recursive: true });
      await writeFile(outputFile, toJUnitXml(result, options));
    },
  };
}

interface Suite {
  readonly name: string;
  readonly cases: string[];
  tests: number;
  failures: number;
  errors: number;
  skipped: number;
  durationMs: number;
  timestamp: number | undefined;
}

/**
 * Renders a run result as JUnit XML (see {@link junitReporter} for the
 * format). Useful for tools that build the file themselves.
 *
 * @param result - What `runTests` resolved with, or what `onEnd` received.
 * @param options - `suiteName` of the root element (default `Prism`) and `hostname` (off by default).
 * @returns The XML document, UTF-8, ending with a newline.
 *
 * @example
 * ```ts
 * import { runTests } from '@prismtest/core';
 * import { toJUnitXml } from '@prismtest/reporter-junit';
 *
 * const xml = toJUnitXml(await runTests({ testDir: 'tests' }), { suiteName: 'smoke' });
 * ```
 */
export function toJUnitXml(
  result: RunResult,
  options: Pick<JUnitReporterOptions, 'suiteName' | 'hostname'> = {},
): string {
  const suites = new Map<string, Suite>();
  const suiteFor = (name: string): Suite => {
    let suite = suites.get(name);
    if (suite === undefined) {
      suite = {
        name,
        cases: [],
        tests: 0,
        failures: 0,
        errors: 0,
        skipped: 0,
        durationMs: 0,
        timestamp: undefined,
      };
      suites.set(name, suite);
    }
    return suite;
  };
  for (const test of result.tests) {
    const suite = suiteFor(inProject(test.project, test.relativeFile));
    suite.tests++;
    suite.durationMs += test.durationMs;
    const first = test.attempts[0]?.startTime;
    if (first !== undefined && (suite.timestamp === undefined || first < suite.timestamp)) {
      suite.timestamp = first;
    }
    if (test.outcome === 'skipped') suite.skipped++;
    else if (test.outcome === 'failed') {
      // Counted from the same attempt the <failure>/<error> element shows: the first.
      if (isFailure(test.attempts[0]?.errors[0])) suite.failures++;
      else suite.errors++;
    }
    suite.cases.push(testCase(test));
  }
  for (const runError of result.errors) {
    const suite = suiteFor(inProject(runError.project, runError.relativeFile ?? 'Prism run'));
    suite.tests++;
    suite.errors++;
    suite.cases.push(runErrorCase(runError));
  }

  const totals = [...suites.values()].reduce(
    (t, s) => ({
      tests: t.tests + s.tests,
      failures: t.failures + s.failures,
      errors: t.errors + s.errors,
      skipped: t.skipped + s.skipped,
    }),
    { tests: 0, failures: 0, errors: 0, skipped: 0 },
  );
  const host =
    options.hostname === true
      ? hostname()
      : typeof options.hostname === 'string'
        ? options.hostname
        : undefined;
  const lines = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    `<testsuites${attrs({
      name: options.suiteName ?? 'Prism',
      ...totals,
      time: seconds(result.durationMs),
      timestamp: iso(result.startTime),
    })}>`,
  ];
  for (const suite of suites.values()) {
    lines.push(
      `  <testsuite${attrs({
        name: suite.name,
        tests: suite.tests,
        failures: suite.failures,
        errors: suite.errors,
        skipped: suite.skipped,
        time: seconds(suite.durationMs),
        timestamp: iso(suite.timestamp ?? result.startTime),
        ...(host === undefined ? {} : { hostname: host }),
      })}>`,
      ...suite.cases,
      '  </testsuite>',
    );
  }
  lines.push('</testsuites>', '');
  return lines.join('\n');
}

function testCase(test: TestCaseResult): string {
  const out = [
    `    <testcase${attrs({
      name: test.titlePath.join(' › '),
      classname: inProject(test.project, test.relativeFile),
      time: seconds(test.durationMs),
      file: test.relativeFile,
      ...(test.location === undefined ? {} : { line: test.location.line }),
    })}>`,
  ];
  if (test.attempts.length > 1) {
    out.push(
      '      <properties>',
      `        <property${attrs({ name: 'prism.outcome', value: test.outcome })}/>`,
      `        <property${attrs({ name: 'prism.attempts', value: test.attempts.length })}/>`,
      '      </properties>',
    );
  }
  const attempts = test.attempts;
  // The attempt the testcase itself describes: the first run of a failed test (Surefire),
  // otherwise the last one.
  let main: TestAttemptResult | undefined;
  let reruns: readonly TestAttemptResult[];
  let prefix = 'rerun';
  if (test.outcome === 'skipped') out.push('      <skipped/>');
  if (test.outcome === 'failed') {
    main = attempts[0];
    reruns = attempts.slice(1);
    if (main === undefined) {
      out.push(
        `      <error${attrs({ message: 'The test failed without a recorded attempt.', type: 'Error' })}>The runner recorded no attempt for this test; see the run errors.</error>`,
      );
    } else {
      out.push(problem(isFailure(main.errors[0]) ? 'failure' : 'error', main));
    }
  } else {
    main = attempts[attempts.length - 1];
    reruns = attempts.slice(0, -1);
    prefix = 'flaky';
  }
  for (const attempt of reruns) {
    const kind = isFailure(attempt.errors[0]) ? 'Failure' : 'Error';
    out.push(rerun(`${prefix}${kind}`, attempt));
  }
  if (main !== undefined) {
    if (main.stdout.length > 0) out.push(element('system-out', main.stdout.join(''), 6));
    if (main.stderr.length > 0) out.push(element('system-err', main.stderr.join(''), 6));
  }
  out.push('    </testcase>');
  return out.join('\n');
}

function runErrorCase(runError: RunError): string {
  return [
    `    <testcase${attrs({
      name: '[run error]',
      classname: inProject(runError.project, runError.relativeFile ?? 'Prism run'),
      time: '0.000',
      ...(runError.relativeFile === undefined ? {} : { file: runError.relativeFile }),
    })}>`,
    `      <error${attrs(problemAttrs(runError.error, 'error'))}>${text(formatTestError(runError.error))}</error>`,
    '    </testcase>',
  ].join('\n');
}

/**
 * The suite name and class name of a test or run error: the file, prefixed
 * with the project (`firefox › tests/cart.test.ts`) when the run has
 * projects, so the same file in two projects gives two suites.
 */
function inProject(project: string | undefined, name: string): string {
  return project === undefined ? name : `${project} › ${name}`;
}

function isFailure(error: SerializedError | undefined): boolean {
  return error?.isAssertion === true;
}

function problemAttrs(error: SerializedError | undefined, kind: string) {
  return {
    message: firstLine(error?.message ?? `The test failed with no ${kind} message.`),
    type: error?.code ?? error?.name ?? 'Error',
  };
}

/** The body of a `<failure>`/`<error>`: every error of the attempt. */
function errorsText(attempt: TestAttemptResult): string {
  const label =
    attempt.status === 'timedOut' ? `Attempt ${attempt.attempt + 1} timed out.\n\n` : '';
  return label + attempt.errors.map(formatTestError).join('\n\n');
}

function problem(kind: 'failure' | 'error', attempt: TestAttemptResult): string {
  return `      <${kind}${attrs(problemAttrs(attempt.errors[0], kind))}>${text(errorsText(attempt))}</${kind}>`;
}

/** Surefire's `<flakyFailure>`/`<rerunFailure>` and their `Error` forms. */
function rerun(tag: string, attempt: TestAttemptResult): string {
  const inner = [element('stackTrace', errorsText(attempt), 8)];
  if (attempt.stdout.length > 0) inner.push(element('system-out', attempt.stdout.join(''), 8));
  if (attempt.stderr.length > 0) inner.push(element('system-err', attempt.stderr.join(''), 8));
  return [
    `      <${tag}${attrs(problemAttrs(attempt.errors[0], 'error'))}>`,
    ...inner,
    `      </${tag}>`,
  ].join('\n');
}

function element(tag: string, body: string, indent: number): string {
  return `${' '.repeat(indent)}<${tag}>${text(body)}</${tag}>`;
}

function firstLine(message: string): string {
  const line = message.split('\n', 1)[0] ?? '';
  return line.length > 500 ? `${line.slice(0, 497)}...` : line;
}

function seconds(ms: number): string {
  return (Math.max(0, ms) / 1000).toFixed(3);
}

function iso(ms: number): string {
  // JUnit timestamps have no time zone suffix.
  return new Date(ms).toISOString().slice(0, 19);
}

function attrs(values: Readonly<Record<string, string | number>>): string {
  return Object.entries(values)
    .map(([key, value]) => ` ${key}="${escapeXml(String(value))}"`)
    .join('');
}

function text(value: string): string {
  return escapeXml(value);
}

const ESC = 27;

/**
 * Escapes XML special characters, removes ANSI colour sequences and drops
 * characters XML 1.0 does not allow (most control characters, lone
 * surrogates, U+FFFE and U+FFFF).
 */
export function escapeXml(value: string): string {
  let out = '';
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code === ESC && value.charAt(i + 1) === '[') {
      // CSI sequence (ECMA-48): ESC [, parameter and intermediate bytes 0x20-0x3F,
      // then one final byte 0x40-0x7E.
      let j = i + 2;
      while (j < value.length && value.charCodeAt(j) >= 0x20 && value.charCodeAt(j) <= 0x3f) j++;
      const final = value.charCodeAt(j);
      if (final >= 0x40 && final <= 0x7e) {
        i = j;
        continue;
      }
      // Not a complete sequence: drop the ESC only.
      continue;
    }
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        out += value.slice(i, i + 2);
        i++;
      }
      continue;
    }
    if (code >= 0xdc00 && code <= 0xdfff) continue;
    if (code < 0x20 && code !== 0x09 && code !== 0x0a && code !== 0x0d) continue;
    if (code === 0xfffe || code === 0xffff) continue;
    const c = value.charAt(i);
    if (c === '&') out += '&amp;';
    else if (c === '<') out += '&lt;';
    else if (c === '>') out += '&gt;';
    else if (c === '"') out += '&quot;';
    else if (c === "'") out += '&apos;';
    else out += c;
  }
  return out;
}
