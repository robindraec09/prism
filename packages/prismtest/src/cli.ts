#!/usr/bin/env node
/**
 * The `prism` bin. npm and pnpm run it through `node` on every OS (on Windows
 * through the `prism.cmd`/`prism.ps1` shims they generate from the shebang).
 * Signals are left to `runTests`, which cancels the run on Ctrl+C, lets the
 * reporters finish, then ends the process with the same signal (cli.md §2).
 */
import { runCli } from './main.js';

process.exitCode = await runCli(process.argv.slice(2));
