// Loaded with `--import` into test workers (see hooks.ts). Uses the synchronous in-thread
// `module.registerHooks()` where Node has it (22.15+), else `module.register()`.
import * as nodeModule from 'node:module';
import { URL } from 'node:url';

import { load, resolve } from './api-source-hooks.mjs';

if (typeof nodeModule.registerHooks === 'function') {
  nodeModule.registerHooks({ resolve, load });
} else {
  nodeModule.register(new URL('./api-source-hooks.mjs', import.meta.url));
}
