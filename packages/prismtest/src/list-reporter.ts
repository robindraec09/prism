import {
  formatDuration,
  formatTestError,
  type Reporter,
  type RunError,
  type TestAttemptResult,
  type TestCaseInfo,
  type TestCaseResult,
} from '@prismtest/core';

/**
 * Options of {@link listReporter}.
 *
 * @example
 * ```ts
 * import { listReporter, type ListReporterOptions } from 'prismtest';
 *
 * const lines: string[] = [];
 * const options: ListReporterOptions = { write: (text) => lines.push(text), colors: false };
 * listReporter(options);
 * ```
 */
export interface ListReporterOptions {
  /** Where the report goes. Default: `process.stdout`. */
  readonly write?: (text: string) => void;
  /** Where stderr output written outside any test goes. Default: `process.stderr`. */
  readonly writeError?: (text: string) => void;
  /**
   * ANSI colours. Default: on when stdout is a TTY and `NO_COLOR` is not set,
   * or when `FORCE_COLOR` is set to something other than `0`.
   */
  readonly colors?: boolean;
}

function autoColors(): boolean {
  const force = process.env['FORCE_COLOR'];
  if (force !== undefined) return force !== '0' && force !== 'false';
  return process.stdout.isTTY === true && process.env['NO_COLOR'] === undefined;
}

const indent = (text: string, by: string) =>
  text
    .split('\n')
    .map((line) => (line === '' ? line : by + line))
    .join('\n');

/**
 * The console reporter of `prism test`: one line per test attempt, run
 * errors as they happen, then the failed and flaky tests with their errors
 * (`Expected:`/`Received:` for assertions) and captured output, then a
 * summary. Output written outside any test is passed through as it arrives.
 *
 * @param options - Where to write and whether to use colours.
 * @returns A reporter for `runTests`.
 *
 * @example
 * ```ts
 * import { listReporter, runTests } from 'prismtest';
 *
 * await runTests({ testDir: 'tests', reporters: [listReporter()] });
 * //   ✓ cart.test.ts › cart › adds an item (12ms)
 * //   ✘ cart.test.ts › cart › pays (5.0s)
 * //   …
 * //   1 failed, 1 passed (5.4s)
 * ```
 */
export function listReporter(options: ListReporterOptions = {}): Reporter {
  const write = options.write ?? ((text: string) => void process.stdout.write(text));
  const writeError = options.writeError ?? ((text: string) => void process.stderr.write(text));
  const colors = options.colors ?? autoColors();
  const paint = (code: number) => (text: string) =>
    colors ? `\u001b[${code}m${text}\u001b[39m` : text;
  const green = paint(32);
  const red = paint(31);
  const yellow = paint(33);
  const dim = (text: string) => (colors ? `\u001b[2m${text}\u001b[22m` : text);

  const tag = (project: string | undefined) => (project === undefined ? '' : `[${project}] `);
  const name = (test: TestCaseInfo) =>
    tag(test.project) + [test.relativeFile, ...test.titlePath].join(' › ');
  const symbol = (status: TestAttemptResult['status']) =>
    status === 'passed' ? green('✓') : status === 'skipped' ? dim('-') : red('✘');

  return {
    onBegin(info) {
      const files = `${info.files.length} test file${info.files.length === 1 ? '' : 's'}`;
      const workers = `${info.workers} worker${info.workers === 1 ? '' : 's'}`;
      const shard =
        info.shard === undefined ? '' : `, shard ${info.shard.current}/${info.shard.total}`;
      const projects =
        info.projects === undefined
          ? ''
          : ` in ${info.projects.length} project${info.projects.length === 1 ? '' : 's'} (${info.projects.join(', ')})`;
      write(`\nRunning ${files}${projects} with ${workers}${shard}\n\n`);
    },
    onTestEnd(test, attempt) {
      const retry = attempt.attempt > 0 ? yellow(` (retry #${attempt.attempt})`) : '';
      const time =
        attempt.status === 'skipped' ? '' : dim(` (${formatDuration(attempt.durationMs)})`);
      const timedOut = attempt.status === 'timedOut' ? red(' timed out') : '';
      write(`  ${symbol(attempt.status)} ${name(test)}${retry}${timedOut}${time}\n`);
    },
    onOutput(output) {
      // Output of a test is shown with its failure; the rest (imports, worker crashes) now.
      if (output.testId !== undefined) return;
      if (output.stream === 'stderr') writeError(output.text);
      else write(output.text);
    },
    onError(error) {
      write(
        `\n${red(`  ✘ ${errorTitle(error)}`)}\n${indent(formatTestError(error.error), '    ')}\n\n`,
      );
    },
    onEnd(result) {
      const failed = result.tests.filter((t) => t.outcome === 'failed');
      const flaky = result.tests.filter((t) => t.outcome === 'flaky');
      const details = [...failed, ...flaky];
      if (details.length > 0) write('\n');
      details.forEach((test, i) => write(describeTest(test, i + 1)));

      const { stats } = result;
      const parts = [
        stats.failed > 0 ? red(`${stats.failed} failed`) : '',
        stats.flaky > 0 ? yellow(`${stats.flaky} flaky`) : '',
        stats.passed > 0 || stats.total === 0 ? green(`${stats.passed} passed`) : '',
        stats.skipped > 0 ? dim(`${stats.skipped} skipped`) : '',
        result.errors.length > 0
          ? red(
              `${result.errors.length} error${result.errors.length === 1 ? '' : 's'} outside tests`,
            )
          : '',
      ].filter((p) => p !== '');
      // Each failure detail already ends with a blank line.
      const gap = details.length > 0 ? '' : '\n';
      write(`${gap}  ${parts.join(', ')} ${dim(`(${formatDuration(result.durationMs)})`)}\n`);
    },
  };

  function describeTest(test: TestCaseResult, n: number): string {
    const where =
      test.location === undefined ? '' : `:${test.location.line}:${test.location.column}`;
    const label = test.outcome === 'flaky' ? yellow(' (flaky: passed on a retry)') : '';
    const head = `  ${n}) ${tag(test.project)}${test.relativeFile}${where} › ${test.titlePath.join(' › ')}${label}\n`;
    const body = test.attempts
      .filter((a) => a.status === 'failed' || a.status === 'timedOut')
      .map((a) => {
        const title =
          test.attempts.length > 1
            ? `    ${dim(a.attempt === 0 ? 'First attempt' : `Retry #${a.attempt}`)}\n`
            : '';
        const errors = a.errors.map((e) => indent(formatTestError(e), '    ')).join('\n\n');
        const out = (stream: string, chunks: readonly string[]) =>
          chunks.length === 0
            ? ''
            : `\n\n    ${dim(`--- ${stream} ---`)}\n${indent(chunks.join('').replace(/\n$/, ''), '    ')}`;
        return `${title}${errors}${out('stdout', a.stdout)}${out('stderr', a.stderr)}\n`;
      })
      .join('\n');
    return `${head}\n${body}\n`;
  }
}

function errorTitle(error: RunError): string {
  const project = error.project === undefined ? '' : ` [${error.project}]`;
  return error.relativeFile === undefined
    ? `Error outside any test${project}`
    : `Error in${project} ${error.relativeFile}`;
}
