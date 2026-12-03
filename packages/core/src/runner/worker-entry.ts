/**
 * Entry point of a runner worker process (runner.md §5). It registers the
 * resolve hook first and only then loads the worker, so the worker and the
 * test files it imports can use `./x.js` specifiers for `.ts` sources. Keep
 * this file free of relative static imports: they would load before the hook.
 */
import { register } from 'node:module';

/**
 * Resolve hook: a relative `./x.js` (`.mjs`, `.cjs`) import from a `.ts`
 * (`.mts`, `.cts`) file that does not exist is retried as `./x.ts`, the
 * convention of TypeScript's NodeNext resolution. Everything else is left to
 * Node. Registered from a `data:` URL so it needs no file of its own.
 *
 * Migration note: `module.register()` runs hooks on a separate thread. Node
 * 22.15+ and 23.5+ also have the synchronous, in-thread
 * `module.registerHooks()`; once the `engines` floor reaches 22.15, switch to
 * it (same `resolve` logic, called synchronously) to drop the hooks thread.
 */
const HOOKS = `
export async function resolve(specifier, context, next) {
  try {
    return await next(specifier, context);
  } catch (error) {
    const parent = context.parentURL ?? '';
    if (
      error?.code === 'ERR_MODULE_NOT_FOUND' &&
      /^\\.{1,2}\\//.test(specifier) &&
      /\\.[mc]?js$/.test(specifier) &&
      /^file:[^?#]*\\.[mc]?ts([?#].*)?$/.test(parent)
    ) {
      return next(specifier.replace(/\\.([mc]?)js$/, '.$1ts'), context);
    }
    throw error;
  }
}
`;

register(`data:text/javascript,${encodeURIComponent(HOOKS)}`);

// The same extension as this file: `.js` when built, `.ts` when run from sources.
const self = import.meta.url;
await import(self.endsWith('.ts') ? './worker-main.ts' : './worker-main.js');
