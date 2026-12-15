import { fileURLToPath } from 'node:url';
import { inspect } from 'node:util';

import { CookieFindings, maskCookieData } from '../cookie-mask.js';
import { HOST_ERROR_CODES } from '../driver/errors.js';
import { globalSecrets, type SecretRegistry } from '../secrets.js';
import type { SerializedError } from './types.js';

const INSPECT = { depth: 4, breakLength: Infinity, maxArrayLength: 50, maxStringLength: 2_000 };

/** This directory, as a URL and as a path: stack frames inside it are the runner's own. */
const RUNNER_DIR_URL = new URL('.', import.meta.url).href;
const RUNNER_DIR = fileURLToPath(RUNNER_DIR_URL);

/** Drops stack frames of the runner itself; they say nothing about the test. */
function trimStack(stack: string): string {
  return stack
    .split('\n')
    .filter(
      (line) =>
        !/^\s+at /.test(line) || !(line.includes(RUNNER_DIR_URL) || line.includes(RUNNER_DIR)),
    )
    .join('\n');
}

/**
 * Turns anything thrown into a {@link SerializedError} that can cross the
 * worker/host boundary, with registered secrets masked in its free text.
 * Assertion errors (`PrismAssertionError`, Node's `AssertionError`) keep
 * `expected`/`actual` as `util.inspect` text. Cookie values in `details`,
 * `expected` and `actual` (cookie objects, `cookie`/`set-cookie` headers) are
 * masked whatever their length, and so are those values in the message and
 * stack where they appear as `name=value` or quoted (P0-25e).
 */
export function serializeError(
  error: unknown,
  secrets: SecretRegistry = globalSecrets(),
): SerializedError {
  return maskSerializedError(toSerialized(error), secrets);
}

/**
 * Masks secrets in the free text of an error only: `message`, `stack`,
 * `details`, `expected` and `actual`. `name`, `code` and the flags are
 * vocabulary that reporters and the runner act on, so they stay intact
 * whatever the secret is.
 */
export function maskSerializedError(
  error: SerializedError,
  secrets: SecretRegistry = globalSecrets(),
): SerializedError {
  const out: { -readonly [K in keyof SerializedError]: SerializedError[K] } = {
    ...error,
    message: secrets.mask(error.message),
  };
  if (error.stack !== undefined) out.stack = secrets.mask(error.stack);
  if (error.details !== undefined) out.details = secrets.mask(error.details);
  if (error.expected !== undefined) out.expected = secrets.mask(error.expected);
  if (error.actual !== undefined) out.actual = secrets.mask(error.actual);
  return out;
}

function toSerialized(error: unknown): SerializedError {
  if (typeof error !== 'object' || error === null || !('message' in error)) {
    return {
      name: 'Error',
      message: `A value that is not an Error was thrown: ${inspect(error, INSPECT)}. Throw an Error so the report can show a stack.`,
    };
  }
  const e = error as Record<string, unknown> & { message: unknown; stack?: unknown };
  // The class name tells subclasses apart (PrismAssertionError keeps PrismError's `name`);
  // a plain Error keeps a `name` that code set on purpose (for example `TimeoutError`).
  const ctor: unknown = (error as { constructor?: { name?: unknown } }).constructor?.name;
  const name =
    typeof ctor === 'string' && ctor !== '' && ctor !== 'Error' && ctor !== 'Object'
      ? ctor
      : typeof e['name'] === 'string'
        ? e['name']
        : 'Error';
  const out: {
    -readonly [K in keyof SerializedError]: SerializedError[K];
  } = { name, message: String(e.message) };
  if (typeof e.stack === 'string') out.stack = trimStack(e.stack);
  const cause = e['cause'];
  if (cause instanceof Error) {
    out.stack = `${out.stack ?? `${name}: ${out.message}`}\nCaused by: ${cause.stack === undefined ? `${cause.name}: ${cause.message}` : trimStack(cause.stack)}`;
  }
  if (typeof e['code'] === 'string') out.code = e['code'];
  if (typeof e['retryable'] === 'boolean') out.retryable = e['retryable'];
  // Cookies in the error's data (cookie objects, Cookie/Set-Cookie headers) are shown with
  // every value masked, whatever its length (P0-25e); `cookies` collects them for the message.
  const cookies = new CookieFindings();
  const details = e['details'];
  if (typeof details === 'object' && details !== null) {
    out.details = maskCookieData(jsonSafe(details), cookies) as Record<string, unknown>;
  }
  const isAssertion = out.code === HOST_ERROR_CODES.ASSERTION_FAILED || name === 'AssertionError';
  if (isAssertion) {
    out.isAssertion = true;
    const matcher = e['matcher'] ?? e['operator'];
    if (typeof matcher === 'string') out.matcher = matcher;
    if (typeof e['negated'] === 'boolean') out.negated = e['negated'];
    if ('expected' in e) out.expected = inspect(maskCookieData(e['expected'], cookies), INSPECT);
    if ('actual' in e) out.actual = inspect(maskCookieData(e['actual'], cookies), INSPECT);
  }
  if (cookies.size > 0) {
    // The message quotes the same data (an AssertionError diff does): mask those cookies there,
    // as `name=value` pairs and quoted values only, so unrelated words stay readable.
    out.message = cookies.maskText(out.message);
    if (out.stack !== undefined) out.stack = cookies.maskText(out.stack);
  }
  return out;
}

/** A JSON round trip that survives cycles, `bigint`s and functions. */
function jsonSafe(value: unknown): unknown {
  const seen = new WeakSet<object>();
  try {
    return JSON.parse(
      JSON.stringify(value, (_key, v: unknown) => {
        if (typeof v === 'bigint') return `${v}n`;
        if (typeof v === 'function') return `[Function ${v.name || 'anonymous'}]`;
        if (typeof v === 'object' && v !== null) {
          if (seen.has(v)) return '[Circular]';
          seen.add(v);
        }
        return v;
      }) ?? 'null',
    ) as unknown;
  } catch {
    return { unserializable: inspect(value, INSPECT) };
  }
}

/**
 * Renders a {@link SerializedError} as text for reports: the message, then
 * `Expected:` and `Received:` lines for assertion errors, then the stack
 * frames. Reporters share it so every report shows the same thing.
 *
 * @param error - An error from a test result or a run error.
 * @returns Plain text (no colours).
 *
 * @example
 * ```ts
 * import { formatTestError } from '@prismtest/core';
 *
 * formatTestError({
 *   name: 'PrismAssertionError',
 *   message: 'expect(testId="total").toHaveText("Paid") failed after 5.0s.',
 *   code: 'assertion-failed',
 *   isAssertion: true,
 *   expected: "'Paid'",
 *   actual: "'Pending'",
 * });
 * // PrismAssertionError: expect(testId="total").toHaveText("Paid") failed after 5.0s.
 * //
 * // Expected: 'Paid'
 * // Received: 'Pending'
 * ```
 */
export function formatTestError(error: SerializedError): string {
  const lines = [`${error.name}: ${error.message}`];
  if (error.expected !== undefined || error.actual !== undefined) {
    lines.push('');
    if (error.expected !== undefined) {
      lines.push(`Expected: ${error.negated === true ? 'not ' : ''}${error.expected}`);
    }
    if (error.actual !== undefined) lines.push(`Received: ${error.actual}`);
  }
  const frames = stackFrames(error.stack);
  if (frames !== '') lines.push('', frames);
  return lines.join('\n');
}

/** The stack without its leading "Name: message" lines (they repeat the message). */
function stackFrames(stack: string | undefined): string {
  if (stack === undefined) return '';
  const all = stack.split('\n');
  const first = all.findIndex((line) => /^\s+at /.test(line));
  return first < 0 ? '' : all.slice(first).join('\n');
}
