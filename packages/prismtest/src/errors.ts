/**
 * A mistake in how `prism` was called or configured: bad flags, a config file
 * that is missing, fails to load or holds invalid values, an unknown or
 * missing reporter. The CLI prints the message and exits with code 2
 * (cli.md §2).
 *
 * @example
 * ```ts
 * import { CliError } from 'prismtest';
 *
 * throw new CliError('usage', 'Option --workers must be a whole number >= 1, but got "0".');
 * ```
 */
export class CliError extends Error {
  /** `usage` errors also point at `--help`; `config` errors do not. */
  readonly kind: 'usage' | 'config';

  constructor(kind: 'usage' | 'config', message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'CliError';
    this.kind = kind;
  }
}

/**
 * `true` for a {@link CliError}, also one from another copy of `prismtest`.
 *
 * @example
 * ```ts
 * import { isCliError } from 'prismtest';
 *
 * try {
 *   await loadConfig({ cwd: process.cwd() });
 * } catch (error) {
 *   if (isCliError(error)) console.error(error.message);
 * }
 * ```
 */
export function isCliError(error: unknown): error is CliError {
  return (
    error instanceof CliError ||
    (error instanceof Error &&
      error.name === 'CliError' &&
      ((error as { kind?: unknown }).kind === 'usage' ||
        (error as { kind?: unknown }).kind === 'config'))
  );
}
