/**
 * Entry point of a load-engine worker thread. It registers a resolve hook first and only then
 * loads the worker, so load test modules written in TypeScript can use `./x.js` specifiers for
 * `.ts` sources (TypeScript's NodeNext convention, as in the test runner, runner.md §5.1). Keep
 * this file free of relative static imports: they would load before the hook.
 */
import * as nodeModule from 'node:module';

function shouldRetryAsTs(error: unknown, specifier: string, parentURL: string | undefined) {
  return (
    (error as { code?: unknown } | null)?.code === 'ERR_MODULE_NOT_FOUND' &&
    /^\.{1,2}\//.test(specifier) &&
    /\.[mc]?js$/.test(specifier) &&
    /^file:[^?#]*\.[mc]?ts([?#].*)?$/.test(parentURL ?? '')
  );
}

const asTs = (specifier: string) => specifier.replace(/\.([mc]?)js$/, '.$1ts');

interface ResolveContext {
  readonly parentURL?: string;
}
type NextResolve = (specifier: string, context: ResolveContext) => unknown;
type RegisterHooks = (hooks: {
  resolve: (specifier: string, context: ResolveContext, next: NextResolve) => unknown;
}) => unknown;

const registerHooks = (nodeModule as { registerHooks?: RegisterHooks }).registerHooks;

if (typeof registerHooks === 'function') {
  // Synchronous, in-thread hooks (Node 22.15+, 23.5+); `module.register()` is deprecated there.
  registerHooks({
    resolve(specifier, context, next) {
      try {
        return next(specifier, context);
      } catch (error) {
        if (shouldRetryAsTs(error, specifier, context.parentURL)) {
          return next(asTs(specifier), context);
        }
        throw error;
      }
    },
  });
} else {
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
  nodeModule.register(`data:text/javascript,${encodeURIComponent(HOOKS)}`);
}

// The same extension as this file: `.js` when built, `.ts` when run from sources.
const self = import.meta.url;
await import(self.endsWith('.ts') ? './worker-main.ts' : './worker-main.js');
