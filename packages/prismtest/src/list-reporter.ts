import {
  formatDuration,
  formatTestError,
  type Reporter,
  type RunResult,
  type TestAttemptResult,
  type TestCaseInfo,
  type TestCaseResult,
} from '@prismtest/core';

/**
 * Where the list reporter writes: `process.stdout`/`process.stderr` or
 * anything with a `write(text)` method.
 *
 * @example
 * ```ts
 * import type { TextSink } from 'prismtest';
 *
 * const lines: string[] = [];
 * const sink: TextSink = { write: (text) => lines.push(text) };
 * ```
 */
export interface TextSink {
  write(text: string): unknown;
  readonly isTTY?: boolean;
}

/**
 * Options of {@link listReporter}.
 *
 * @example
 * ```ts
 * import type { ListReporterOptions } from 'prismtest';
 *
 * const options: ListReporterOptions = { color: false };
 * ```
 */
export interface ListReporterOptions {
  /**
   * Colour the marks and the summary. Default: on when `stdout` is a TTY and
   * `NO_COLOR` is not set; `FORCE_COLOR` (other than `0`) turns it on.
   */
  readonly color?: boolean;
  /** Default: `process.stdout`. */
  readonly stdout?: TextSink;
  /** Where test output written to stderr goes. Default: `process.stderr`. */
  readonly stderr?: TextSink;
  /** Environment used to decide on colour. Default: `process.env`. */
  readonly env?: Readonly<Record<string, string | undefined>>;
}

const SEP = ' > ';

/**
 * The console reporter of `prism test` (cli.md §4): one line per finished
 * attempt, test output passed through as it arrives, then the errors of
 * failed and flaky tests, run errors and a summary. ASCII only, so every
 * console shows it correctly.
 *
 * @param options - Colour and output streams.
 * @returns A reporter for `runTests`.
 *
 * @example
 * ```ts
 * import { listReporter, runTests } from 'prismtest';
 *
 * await runTests({ testDir: 'tests', reporters: [listReporter()] });
 * //   ok    cart.test.ts > cart > adds an item (12ms)
 * //   FAIL  cart.test.ts > cart > pays (5.0s)
 * // ...
 * // 1 passed, 1 failed (5.3s)
 * ```
 */
export function listReporter(options: ListReporterOptions = {}): Reporter {
  const out = options.stdout ?? process.stdout;
  const err = options.stderr ?? process.stderr;
  const env = options.env ?? process.env;
  const color = options.color ?? useColor(out, env);
  const paint = (code: string, text: string) => (color ? `\u001b[${code}m${text}\u001b[0m` : text);
  const green = (t: string) => paint('32', t);
  const red = (t: string) => paint('31', t);
  const yellow = (t: string) => paint('33', t);
  const dim = (t: string) => paint('2', t);
  const bold = (t: string) => paint('1', t);
  // Output can end without a newline; keep our lines on their own.
  let atLineStart = true;
  const line = (text: string) => {
    out.write(`${atLineStart ? '' : '\n'}${text}\n`);
    atLineStart = true;
  };

  const mark = (test: TestCaseInfo, attempt: TestAttemptResult): string => {
    switch (attempt.status) {
      case 'passed':
        return attempt.attempt > 0 ? yellow('flaky') : green('ok   ');
      case 'skipped':
        return dim('skip ');
      default:
        return attempt.attempt < test.retries ? yellow('retry') : red('FAIL ');
    }
  };

  return {
    onBegin(info) {
      const files = `${info.files.length} test file${info.files.length === 1 ? '' : 's'}`;
      const workers = `${info.workers} worker${info.workers === 1 ? '' : 's'}`;
      const shard =
        info.shard === undefined ? '' : `, shard ${info.shard.current}/${info.shard.total}`;
      if (info.files.length > 0) line(`Running ${files} with ${workers}${shard}\n`);
    },
    onTestEnd(test, attempt) {
      const retry = attempt.attempt > 0 ? dim(` (retry ${attempt.attempt})`) : '';
      const time = attempt.status === 'skipped' ? '' : dim(` (${formatDuration(attempt.durationMs)})`);
      line(`  ${mark(test, attempt)} ${title(test)}${retry}${time}`);
    },
    onOutput(output) {
      if (output.text === '') return;
      if (output.stream === 'stderr') {
        err.write(output.text);
      } else {
        out.write(output.text);
        atLineStart = output.text.endsWith('\n');
      }
    },
    onEnd(result) {
      const failed = result.tests.filter((t) => t.outcome === 'failed');
      const flaky = result.tests.filter((t) => t.outcome === 'flaky');
      let n = 0;
      for (const [label, tests] of [
        ['Failed', failed],
        ['Flaky', flaky],
      ] as const) {
        if (tests.length === 0) continue;
        line('');
        line(bold(`${label} (${tests.length}):`));
        for (const test of tests) {
          n++;
          line('');
          line(`  ${n}) ${title(test)}${location(test)}`);
          for (const attempt of test.attempts) {
            const first = attempt.errors[0];
            if (first === undefined) continue;
            const which =
              test.attempts.length > 1 ? `Attempt ${attempt.attempt + 1}` : 'Error';
            line('');
            line(indent(`${which}${attempt.status === 'timedOut' ? ' (timed out)' : ''}:`, 5));
            for (const error of attempt.errors) line(indent(formatTestError(error), 5));
          }
        }
      }
      if (result.errors.length > 0) {
        line('');
        line(bold(`Errors outside tests (${result.errors.length}):`));
        for (const runError of result.errors) {
          line('');
          const where = runError.relativeFile === undefined ? '' : `${runError.relativeFile}: `;
          line(indent(`${where}${formatTestError(runError.error)}`, 2));
        }
      }
      line('');
      line(summary(result, { green, red, yellow, dim }));
    },
  };
}

function summary(
  result: RunResult,
  c: Record<'green' | 'red' | 'yellow' | 'dim', (t: string) => string>,
): string {
  const { passed, failed, flaky, skipped, total } = result.stats;
  const parts: string[] = [];
  if (passed > 0) parts.push(c.green(`${passed} passed`));
  if (flaky > 0) parts.push(c.yellow(`${flaky} flaky`));
  if (failed > 0) parts.push(c.red(`${failed} failed`));
  if (skipped > 0) parts.push(c.dim(`${skipped} skipped`));
  if (total === 0) parts.push('no tests ran');
  if (result.errors.length > 0) {
    parts.push(c.red(`${result.errors.length} error${result.errors.length === 1 ? '' : 's'}`));
  }
  return `${parts.join(', ')} ${c.dim(`(${formatDuration(result.durationMs)})`)}`;
}

function title(test: TestCaseInfo): string {
  return [test.relativeFile, ...test.titlePath].join(SEP);
}

function location(test: TestCaseResult): string {
  return test.location === undefined
    ? ''
    : ` (${test.relativeFile}:${test.location.line}:${test.location.column})`;
}

function indent(text: string, spaces: number): string {
  const pad = ' '.repeat(spaces);
  return text
    .split('\n')
    .map((l) => (l === '' ? l : pad + l))
    .join('\n');
}

function useColor(out: TextSink, env: Readonly<Record<string, string | undefined>>): boolean {
  const force = env['FORCE_COLOR'];
  if (force !== undefined && force !== '' && force !== '0' && force !== 'false') return true;
  if (env['NO_COLOR'] !== undefined && env['NO_COLOR'] !== '') return false;
  return out.isTTY === true;
}
