// @ts-check
/**
 * Building a cmd.exe command line for scripts/pack-smoke.mjs on Windows, where pnpm, npm and the
 * `.bin` shims are `.cmd` files that Node.js can only start through a shell. Kept free of side
 * effects so scripts/cmd-line.test.ts can test it on any OS.
 */

/** Characters cmd.exe treats specially outside double quotes, and whitespace. */
const NEEDS_QUOTES = /[\s"&|<>^()!,;=]/;

/**
 * Quotes one argument for a cmd.exe command line, so that both cmd.exe and the C runtime that
 * splits the arguments of the program it starts read it back unchanged:
 *
 * - an argument with spaces or cmd.exe metacharacters is put in double quotes;
 * - inside quotes, backslashes before the closing quote are doubled, because the C runtime
 *   reads `\"` as a literal quote (`"C:\dir\"` would swallow the closing quote);
 * - an argument cmd.exe would change even inside quotes is refused, with an error that says
 *   what to do: `%` (cmd.exe expands `%VAR%` in quotes too), `"` (no quoting survives both
 *   cmd.exe and the C runtime), and line breaks or NUL (cmd.exe ends the command there).
 *
 * @example
 * ```js
 * quoteForCmd('--version'); // '--version'
 * quoteForCmd('C:\\Users\\A B\\pack'); // '"C:\\Users\\A B\\pack"'
 * quoteForCmd('C:\\A B\\'); // '"C:\\A B\\\\"'
 * ```
 * @param {string} arg
 * @returns {string}
 */
export function quoteForCmd(arg) {
  const bad = /[%"\r\n\0]/.exec(arg);
  if (bad) {
    const shown = JSON.stringify(bad[0]);
    throw new Error(
      `Cannot pass ${JSON.stringify(arg)} to cmd.exe: it contains ${shown}, which cmd.exe ` +
        'changes even inside quotes. Use a path without it (for example set TEMP to a ' +
        'directory without "%"), or run on Linux or macOS.',
    );
  }
  if (arg !== '' && !NEEDS_QUOTES.test(arg)) return arg;
  return `"${arg.replace(/(\\+)$/, '$1$1')}"`;
}

/**
 * Joins a command and its arguments into one cmd.exe command line with {@link quoteForCmd}.
 *
 * @example
 * ```js
 * commandLine('npm', ['install', '--prefix', 'C:\\A B']); // 'npm install --prefix "C:\\A B"'
 * ```
 * @param {string} command
 * @param {string[]} args
 * @returns {string}
 */
export function commandLine(command, args) {
  return [command, ...args].map(quoteForCmd).join(' ');
}
