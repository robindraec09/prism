#!/usr/bin/env node
/**
 * The `prism` executable (`bin` in package.json points at the built
 * `dist/bin.js`). Everything happens in `main`; this only connects it to the
 * process.
 */
import { main } from './cli.js';

process.exitCode = await main(process.argv.slice(2));
